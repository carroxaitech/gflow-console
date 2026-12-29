"""多账号池管理、Round-Robin 轮询与 429/空额自动重试停用切换引擎。

核心策略：
1. 每个账号拥有独立 enabled 开关（持久化至 /data/console-state/account_pool.json），新账号默认开启；
2. 未显式指定账号时，从全部 enabled=true 的账号中按 Round-Robin 轮询调度；
3. 当某账号遇到 429 限流、每日额度用尽或积分耗尽时：
   - 对当前账号先短暂退避后自动重试 1 次；
   - 若重试仍失败，则自动关闭该账号（记录 disabled_reason / disabled_at），
     不向调用方返回错误，无缝切换到池中下一个已启用账号继续执行；
4. 遇到单号并发锁（Profile locked）时不关闭该号，直接顺延尝试下一个空闲的已启用账号。
"""
from __future__ import annotations

import asyncio
import json
import logging
import os
import re
import time
from collections.abc import Awaitable, Callable
from pathlib import Path
from typing import Any

from ..config import settings
from . import cli_ops, media
from .mcp_client import UpstreamError, mcp_client

logger = logging.getLogger(__name__)

_UPLOAD_CONSENT_RE = re.compile(
    r"(upload[\s_-]*consent|flow-upload-consent-dialog|"
    r"accept\s+its\s+upload\s+terms|upload-terms\s+consent)",
    re.IGNORECASE,
)
_QUOTA_OR_429_RE = re.compile(
    r"(\b429\b|too\s+many\s+requests|rate[\s_-]?limit|resource[\s_-]?exhausted|"
    r"quota[\s_-]*(exceeded|exhausted|reached|depleted|limit)|"
    r"out\s+of\s+quota|model\s+quota|daily[\s_-]?limit|limit[\s_-]?(reached|exceeded)|"
    r"insufficient[\s_-]?credits?|out\s+of\s+credits?|no\s+credits?|"
    r"not\s+enough\s+credits?|0\s+credits?|credits?\s+exhausted)",
    re.IGNORECASE,
)
_AUTH_DEAD_RE = re.compile(
    r"(unauthenticated|session\s+expired|not\s+logged\s+in|no\s+session|login\s+required)",
    re.IGNORECASE,
)
_LOCKED_RE = re.compile(
    r"(profile\s+locked|is\s+locked|locked\s+by|already\s+running)",
    re.IGNORECASE,
)


def classify_error(message: str) -> tuple[str, str]:
    """将上游错误文本分类为 (kind, 中文停用原因)。仅检查真实错误主体，忽略末尾建议文案。"""
    raw = str(message or "")
    # 剥离 mcp_client 拼接的「（建议：...）」提示段，避免建议里的泛化词误伤分类器
    text = raw.split("（建议：", 1)[0]
    if _UPLOAD_CONSENT_RE.search(text):
        return "upload_consent", "首次上传图片需在 Google Flow 完成一次性版权确认"
    if _LOCKED_RE.search(text):
        return "locked", "账号忙碌中"
    if _QUOTA_OR_429_RE.search(text):
        if re.search(r"\b429\b|too\s+many\s+requests|rate[\s_-]?limit", text, re.I):
            return "quota_or_429", "触发 429 限流（重试 1 次后自动关闭）"
        return "quota_or_429", "额度或积分已耗尽（重试 1 次后自动关闭）"
    if _AUTH_DEAD_RE.search(text):
        return "auth_dead", "登录态失效（重试 1 次后自动关闭）"
    return "other", ""


class AccountPool:
    def __init__(self) -> None:
        self._lock = asyncio.Lock()
        self._state: dict[str, Any] | None = None

    @property
    def _file_path(self) -> Path:
        return settings.console_state_dir / "account_pool.json"

    def _load_sync(self) -> dict[str, Any]:
        path = self._file_path
        if not path.exists():
            return {"cursor": 0, "accounts": {}}
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
            if isinstance(data, dict):
                return {
                    "cursor": int(data.get("cursor") or 0),
                    "accounts": data.get("accounts") if isinstance(data.get("accounts"), dict) else {},
                }
        except Exception:
            pass
        return {"cursor": 0, "accounts": {}}

    def _save_sync(self, state: dict[str, Any]) -> None:
        path = self._file_path
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp = path.with_suffix(".json.tmp")
        tmp.write_text(json.dumps(state, ensure_ascii=False, indent=2), encoding="utf-8")
        try:
            os.chmod(tmp, 0o600)
        except OSError:
            pass
        os.replace(tmp, path)

    async def _ensure_state(self) -> dict[str, Any]:
        if self._state is None:
            self._state = await asyncio.to_thread(self._load_sync)
        return self._state

    def _default_entry(self) -> dict[str, Any]:
        return {
            "enabled": True,
            "disabled_reason": "",
            "disabled_at": None,
            "last_used_at": None,
            "last_error": "",
        }

    async def get_states(self, profile_names: list[str]) -> dict[str, dict[str, Any]]:
        """确保每个已知档案都有开关状态，并返回副本映射。"""
        async with self._lock:
            state = await self._ensure_state()
            accounts: dict[str, dict[str, Any]] = state["accounts"]
            changed = False
            for name in profile_names:
                if name and name not in accounts:
                    accounts[name] = self._default_entry()
                    changed = True
            if changed:
                await asyncio.to_thread(self._save_sync, state)
            return {
                name: dict(accounts.get(name) or self._default_entry())
                for name in profile_names
                if name
            }

    async def set_enabled(
        self,
        profile: str,
        enabled: bool,
        *,
        reason: str = "",
        last_error: str = "",
    ) -> dict[str, Any]:
        async with self._lock:
            state = await self._ensure_state()
            accounts: dict[str, dict[str, Any]] = state["accounts"]
            entry = dict(accounts.get(profile) or self._default_entry())
            entry["enabled"] = bool(enabled)
            if enabled:
                entry["disabled_reason"] = ""
                entry["disabled_at"] = None
                entry["last_error"] = ""
            else:
                entry["disabled_reason"] = reason or "已手动关闭"
                entry["disabled_at"] = int(time.time())
                if last_error:
                    entry["last_error"] = last_error[:300]
            accounts[profile] = entry
            await asyncio.to_thread(self._save_sync, state)
            return dict(entry)

    async def remove_account(self, profile: str) -> None:
        async with self._lock:
            state = await self._ensure_state()
            if profile in state["accounts"]:
                state["accounts"].pop(profile, None)
                await asyncio.to_thread(self._save_sync, state)

    async def record_success(self, profile: str) -> None:
        async with self._lock:
            state = await self._ensure_state()
            entry = dict(state["accounts"].get(profile) or self._default_entry())
            entry["last_used_at"] = int(time.time())
            entry["last_error"] = ""
            state["accounts"][profile] = entry
            await asyncio.to_thread(self._save_sync, state)

    async def _next_round_robin_order(self, available: list[str]) -> list[str]:
        async with self._lock:
            state = await self._ensure_state()
            accounts: dict[str, dict[str, Any]] = state["accounts"]
            changed = False
            enabled_list: list[str] = []
            for name in available:
                if name not in accounts:
                    accounts[name] = self._default_entry()
                    changed = True
                if accounts[name].get("enabled", True):
                    enabled_list.append(name)
            if not enabled_list:
                if changed:
                    await asyncio.to_thread(self._save_sync, state)
                return []
            start = int(state.get("cursor") or 0) % len(enabled_list)
            state["cursor"] = (start + 1) % len(enabled_list)
            await asyncio.to_thread(self._save_sync, state)
            return enabled_list[start:] + enabled_list[:start]

    async def list_available_profile_names(self) -> list[str]:
        try:
            listing = await cli_ops.auth_list()
        except Exception:
            return []
        items = listing if isinstance(listing, list) else (listing.get("profiles") or [])
        names: list[str] = []
        for item in items:
            if isinstance(item, dict):
                n = item.get("name") or item.get("profile")
                if n:
                    names.append(str(n))
        return names

    async def call_tool_with_failover(
        self,
        tool: str,
        arguments: dict[str, Any] | None = None,
        *,
        pinned_profile: str | None = None,
        retry_delay_sec: float = 2.0,
        invoker: Callable[[str, dict[str, Any]], Awaitable[Any]] | None = None,
    ) -> tuple[Any, str]:
        """按多账号池轮询执行上游工具；遇 429/空额重试 1 次后自动关停该号并无缝切换下一号。"""
        call_fn = invoker or (lambda name, args: mcp_client.call_tool(name, args))
        base_args = dict(arguments or {})

        explicit = (pinned_profile or "").strip()
        if explicit:
            candidates = [explicit]
            auto_mode = False
        else:
            all_names = await self.list_available_profile_names()
            if not all_names:
                raise UpstreamError("尚未添加任何 Google 账号，请先在管理台「账号与模型」中登录账号")
            candidates = await self._next_round_robin_order(all_names)
            if not candidates:
                raise UpstreamError("账号池中所有账号均已关闭（可能因 429 或额度耗尽自动停用），请在管理台重新开启或添加新账号")
            auto_mode = True

        attempts_log: list[str] = []
        consent_profiles: list[str] = []

        for idx, profile in enumerate(candidates):
            call_args = {**base_args, "profile": profile}
            try:
                result = await call_fn(tool, call_args)
                await self.record_success(profile)
                result = await media.rename_generated_outputs(tool, call_args, result)
                return result, profile
            except Exception as exc:
                err_text = str(exc)
                kind, disable_reason = classify_error(err_text)

                if kind == "upload_consent":
                    # 上传版权确认并非额度耗尽，绝不关停账号；若池中还有其他账号则顺延尝试
                    consent_profiles.append(profile)
                    attempts_log.append(f"{profile}: 需完成首次上传版权确认")
                    if auto_mode and idx + 1 < len(candidates):
                        logger.info("账号 %s 尚未完成 Flow 上传版权确认，顺延尝试下一个账号", profile)
                        continue
                    joined = "、".join(consent_profiles)
                    raise UpstreamError(
                        f"账号 {joined} 首次上传图片需在 Google Flow 完成一次性版权确认（每账号仅需 1 次，确认后永久生效）。",
                        status=412,
                    ) from exc

                if kind == "locked" and auto_mode and idx + 1 < len(candidates):
                    logger.info("账号 %s 正在执行其他任务，顺延切换下一个账号", profile)
                    attempts_log.append(f"{profile}: 忙碌顺延")
                    continue

                if kind in ("quota_or_429", "auth_dead"):
                    logger.warning(
                        "账号 %s 调用 %s 遇到 %s，%.1fs 后重试 1 次: %s",
                        profile,
                        tool,
                        kind,
                        retry_delay_sec,
                        err_text[:200],
                    )
                    if retry_delay_sec > 0:
                        await asyncio.sleep(retry_delay_sec)
                    try:
                        result = await call_fn(tool, call_args)
                        await self.record_success(profile)
                        result = await media.rename_generated_outputs(tool, call_args, result)
                        return result, profile
                    except Exception as retry_exc:
                        retry_text = str(retry_exc)
                        retry_kind, retry_reason = classify_error(retry_text)
                        if retry_kind in ("quota_or_429", "auth_dead"):
                            final_reason = retry_reason or disable_reason
                            logger.warning(
                                "账号 %s 重试仍失败，自动关闭该账号并切换下一个: %s",
                                profile,
                                final_reason,
                            )
                            await self.set_enabled(
                                profile,
                                False,
                                reason=final_reason,
                                last_error=retry_text,
                            )
                            attempts_log.append(f"{profile}: {final_reason}")
                            if auto_mode:
                                continue
                            raise UpstreamError(f"账号 {profile} {final_reason}: {retry_text[:300]}") from retry_exc
                        raise UpstreamError(retry_text) from retry_exc

                # 非限流/非空额类业务错误（如提示词违规、参数错误）不关闭账号，直接返回
                if isinstance(exc, UpstreamError):
                    raise
                raise UpstreamError(err_text) from exc

        summary = "；".join(attempts_log) if attempts_log else "无可用账号"
        raise UpstreamError(f"账号池中全部已启用账号均调用失败（{summary}）")


account_pool = AccountPool()
