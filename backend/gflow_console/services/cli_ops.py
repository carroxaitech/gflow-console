"""本地 gflow CLI 账号运维封装（仅保留多账号管理与版本查询）。"""
from __future__ import annotations

import asyncio
import json
import os
import time
from typing import Any

from ..config import settings
from ..security import validate_profile_name
from .mcp_client import mcp_client

_profiles_cache: dict[str, Any] | None = None
_profiles_cached_at: float = 0.0
_profiles_lock = asyncio.Lock()


class CliError(RuntimeError):
    def __init__(self, message: str, exit_code: int | None = None) -> None:
        super().__init__(message)
        self.exit_code = exit_code


def invalidate_profiles_cache() -> None:
    global _profiles_cache, _profiles_cached_at
    _profiles_cache = None
    _profiles_cached_at = 0.0


def _env() -> dict[str, str]:
    env = dict(os.environ)
    env["GFLOW_CLI_HOME"] = settings.gflow_home
    env["HOME"] = "/tmp"
    env["GFLOW_CLI_UPDATE_CHECK"] = "false"
    env["GFLOW_CLI_TELEMETRY"] = "0"
    return env


async def run_gflow(
    args: list[str],
    timeout: float = 180.0,
    stdin_text: str | None = None,
) -> tuple[int, str, str]:
    proc = await asyncio.create_subprocess_exec(
        "gflow",
        *args,
        stdin=asyncio.subprocess.PIPE if stdin_text is not None else None,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
        env=_env(),
    )
    try:
        out_b, err_b = await asyncio.wait_for(
            proc.communicate(stdin_text.encode("utf-8") if stdin_text is not None else None),
            timeout=timeout,
        )
    except asyncio.TimeoutError:
        try:
            proc.kill()
        except ProcessLookupError:
            pass
        try:
            await asyncio.wait_for(proc.wait(), timeout=5.0)
        except Exception:
            pass
        raise CliError(f"命令 gflow {' '.join(args[:2])} 执行超时（>{timeout:.0f}s）")
    return (
        proc.returncode or 0,
        out_b.decode("utf-8", "replace"),
        err_b.decode("utf-8", "replace"),
    )


def _parse_json_maybe(text: str) -> Any:
    text = text.strip()
    if not text:
        return None
    try:
        return json.loads(text)
    except json.JSONDecodeError:
        for open_ch, close_ch in (("{", "}"), ("[", "]")):
            start = text.find(open_ch)
            end = text.rfind(close_ch)
            if start >= 0 and end > start:
                try:
                    return json.loads(text[start : end + 1])
                except json.JSONDecodeError:
                    continue
        return None


async def run_gflow_json(args: list[str], timeout: float = 180.0) -> Any:
    code, out, err = await run_gflow([*args, "--json"], timeout=timeout)
    parsed = _parse_json_maybe(out)
    if parsed is not None:
        return parsed
    if code != 0:
        raise CliError((err or out).strip()[:2000], exit_code=code)
    return {"raw": out.strip()[:2000]}


async def auth_list() -> Any:
    return await run_gflow_json(["auth", "list"], timeout=60)


async def auth_status(profile: str) -> Any:
    """优先调用上游 MCP gflow_auth_status（零积分、结构化 JSON），失败时降级到 CLI。"""
    safe_profile = validate_profile_name(profile)
    try:
        return await mcp_client.call_tool(
            "gflow_auth_status", {"profile": safe_profile}, timeout_sec=60.0
        )
    except Exception:
        code, out, err = await run_gflow(["auth", "status", "--profile", safe_profile], timeout=120)
        text = (out or err).strip()
        parsed = _parse_json_maybe(text)
        if parsed is not None:
            return parsed
        if code != 0:
            raise CliError(text[:1000] or f"auth status 失败（exit {code}）", exit_code=code)
        return {"status": "authenticated", "profile": safe_profile, "raw": text[:500]}


async def profiles_snapshot(force_refresh: bool = False) -> dict[str, Any]:
    """并发探测全部档案状态，并附带短 TTL 内存缓存。"""
    global _profiles_cache, _profiles_cached_at
    now = time.time()
    if (
        not force_refresh
        and _profiles_cache is not None
        and now - _profiles_cached_at < settings.profiles_cache_ttl_sec
    ):
        return _profiles_cache

    async with _profiles_lock:
        now = time.time()
        if (
            not force_refresh
            and _profiles_cache is not None
            and now - _profiles_cached_at < settings.profiles_cache_ttl_sec
        ):
            return _profiles_cache

        listing = await auth_list()
        items = listing if isinstance(listing, list) else (listing.get("profiles") or [])
        sem = asyncio.Semaphore(3)

        async def probe(item: dict[str, Any]) -> dict[str, Any]:
            row = dict(item)
            name = row.get("name") or row.get("profile")
            if name:
                row["name"] = str(name)
                async with sem:
                    try:
                        row["status"] = await auth_status(str(name))
                    except Exception as exc:
                        row["status_error"] = str(exc)[:300]
            return row

        valid_items = [item for item in items if isinstance(item, dict)]
        enriched = list(await asyncio.gather(*(probe(item) for item in valid_items)))
        snapshot = {"profiles": enriched, "cached_at": int(time.time())}
        _profiles_cache = snapshot
        _profiles_cached_at = time.time()
        return snapshot


async def use_profile(name: str) -> dict[str, Any]:
    safe_name = validate_profile_name(name)
    code, out, err = await run_gflow(["auth", "use", safe_name], timeout=60)
    if code != 0:
        raise CliError((err or out).strip()[:1000], exit_code=code)
    invalidate_profiles_cache()
    return {"ok": True, "profile": safe_name, "output": out.strip()[:500]}


async def logout_profile(name: str) -> dict[str, Any]:
    safe_name = validate_profile_name(name)
    code, out, err = await run_gflow(
        ["auth", "logout", "--profile", safe_name, "--yes"], timeout=120
    )
    if code != 0:
        raise CliError((err or out).strip()[:1000], exit_code=code)
    invalidate_profiles_cache()
    return {"ok": True, "profile": safe_name, "output": out.strip()[:500]}


async def renew_profiles(all_profiles: bool, profile: str | None) -> Any:
    args = ["auth", "renew"]
    if all_profiles:
        args.append("--all")
    if profile:
        safe_profile = validate_profile_name(profile)
        args += ["--profile", safe_profile]
    result = await run_gflow_json(args, timeout=600)
    invalidate_profiles_cache()
    return result


async def gflow_version() -> str:
    try:
        code, out, _ = await run_gflow(["--version"], timeout=30)
        if code == 0 and out.strip():
            return out.strip().splitlines()[0][:120]
    except Exception:
        pass
    return "unknown"
