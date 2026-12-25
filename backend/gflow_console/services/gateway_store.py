"""OpenAI 兼容网关的 API Key 持久化存储与 HMAC 媒体签名工具。

API Key 存放在挂载卷 /data/console-state/api_keys.json（位于 /data/gflow 之外，
不污染上游数据目录且容器重建后持久保留）。
"""
from __future__ import annotations

import asyncio
import hashlib
import hmac
import json
import os
import secrets
import time
from pathlib import Path
from typing import Any

from ..config import settings
from ..security import validate_profile_name


def sign_media_rel(rel: str) -> str:
    """为共享输出目录中的文件相对路径生成确定性 HMAC 签名。"""
    mac = hmac.new(
        settings.session_secret.encode("utf-8"),
        f"gflow-media:{rel}".encode("utf-8"),
        hashlib.sha256,
    )
    return mac.hexdigest()[:24]


def verify_media_sig(rel: str, sig: str) -> bool:
    if not sig or not rel:
        return False
    return hmac.compare_digest(sign_media_rel(rel), sig)


class GatewayKeyStore:
    """单机并发安全的 JSON 文件密钥库。"""

    def __init__(self) -> None:
        self._lock = asyncio.Lock()
        self._cache: list[dict[str, Any]] | None = None

    @property
    def _file_path(self) -> Path:
        return settings.console_state_dir / "api_keys.json"

    def _load_sync(self) -> list[dict[str, Any]]:
        path = self._file_path
        if not path.exists():
            return []
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
            if isinstance(data, list):
                return [item for item in data if isinstance(item, dict) and item.get("id")]
        except Exception:
            pass
        return []

    def _save_sync(self, items: list[dict[str, Any]]) -> None:
        path = self._file_path
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp = path.with_suffix(".json.tmp")
        tmp.write_text(json.dumps(items, ensure_ascii=False, indent=2), encoding="utf-8")
        try:
            os.chmod(tmp, 0o600)
        except OSError:
            pass
        os.replace(tmp, path)

    async def _ensure_loaded(self) -> list[dict[str, Any]]:
        if self._cache is None:
            self._cache = await asyncio.to_thread(self._load_sync)
        return self._cache

    async def list_keys(self) -> list[dict[str, Any]]:
        async with self._lock:
            items = await self._ensure_loaded()
            return [dict(row) for row in items]

    async def create_key(
        self,
        *,
        name: str,
        profile: str = "",
        allow_video: bool = False,
        default_max_credits: int | None = None,
    ) -> dict[str, Any]:
        clean_profile = validate_profile_name(profile) if profile.strip() else ""
        clean_name = name.strip()
        if not clean_name:
            raise ValueError("密钥名称不能为空")
        record = {
            "id": f"gk_{secrets.token_hex(6)}",
            "name": clean_name,
            "key": f"sk-gflow-{secrets.token_urlsafe(30)}",
            "profile": clean_profile,
            "allow_video": bool(allow_video),
            "default_max_credits": default_max_credits,
            "enabled": True,
            "created_at": int(time.time()),
            "last_used_at": None,
            "request_count": 0,
        }
        async with self._lock:
            items = await self._ensure_loaded()
            items.insert(0, record)
            await asyncio.to_thread(self._save_sync, items)
        return dict(record)

    async def update_key(
        self,
        key_id: str,
        *,
        name: str | None = None,
        profile: str | None = None,
        allow_video: bool | None = None,
        default_max_credits: int | None = None,
        clear_max_credits: bool = False,
        enabled: bool | None = None,
    ) -> dict[str, Any] | None:
        async with self._lock:
            items = await self._ensure_loaded()
            target = next((row for row in items if row.get("id") == key_id), None)
            if target is None:
                return None
            if name is not None:
                clean = name.strip()
                if not clean:
                    raise ValueError("密钥名称不能为空")
                target["name"] = clean
            if profile is not None:
                target["profile"] = validate_profile_name(profile) if profile.strip() else ""
            if allow_video is not None:
                target["allow_video"] = bool(allow_video)
            if clear_max_credits:
                target["default_max_credits"] = None
            elif default_max_credits is not None:
                target["default_max_credits"] = default_max_credits
            if enabled is not None:
                target["enabled"] = bool(enabled)
            await asyncio.to_thread(self._save_sync, items)
            return dict(target)

    async def delete_key(self, key_id: str) -> bool:
        async with self._lock:
            items = await self._ensure_loaded()
            before = len(items)
            items[:] = [row for row in items if row.get("id") != key_id]
            if len(items) == before:
                return False
            await asyncio.to_thread(self._save_sync, items)
            return True

    async def authenticate(self, bearer_token: str) -> dict[str, Any] | None:
        token = (bearer_token or "").strip()
        if not token:
            return None
        async with self._lock:
            items = await self._ensure_loaded()
            matched: dict[str, Any] | None = None
            for row in items:
                stored = str(row.get("key") or "")
                if stored and hmac.compare_digest(stored, token):
                    matched = row
                    break
            if matched is None or not matched.get("enabled", True):
                return None
            matched["request_count"] = int(matched.get("request_count") or 0) + 1
            matched["last_used_at"] = int(time.time())
            await asyncio.to_thread(self._save_sync, items)
            return dict(matched)


gateway_keys = GatewayKeyStore()
