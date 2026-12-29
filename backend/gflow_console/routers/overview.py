"""核心状态聚合、模型发现、积分缓存与精简上游服务控制路由。"""
from __future__ import annotations

import asyncio
import time
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Query

from .. import __version__
from ..config import settings
from ..schemas import RestartBody
from ..security import require_admin, validate_profile_name
from ..services import cli_ops
from ..services.account_pool import account_pool
from ..services.docker_api import DockerError, docker_client
from ..services.mcp_client import UpstreamError, mcp_client
from ..services.sessions import session_manager

router = APIRouter(prefix="/api", tags=["overview"], dependencies=[Depends(require_admin)])

_credits_cache: Any = None
_credits_cached_at: float = 0.0
_credits_lock = asyncio.Lock()


def _credits_cache_fresh() -> bool:
    return (
        _credits_cache is not None
        and (time.time() - _credits_cached_at) < settings.credits_cache_ttl_sec
    )


async def _fetch_all_credits(*, force_refresh: bool = False) -> Any:
    global _credits_cache, _credits_cached_at
    if not force_refresh and _credits_cache_fresh():
        return _credits_cache
    async with _credits_lock:
        if not force_refresh and _credits_cache_fresh():
            return _credits_cache
        res = await mcp_client.call_tool(
            "gflow_get_credits", {"all_profiles": True}, timeout_sec=60.0
        )
        _credits_cache = res
        _credits_cached_at = time.time()
        return res


def _merge_profile_credit_into_cache(profile: str, single_res: Any) -> None:
    """将单号积分查询结果合并回内存全量积分缓存，避免刷新单号后数据回退。"""
    global _credits_cache, _credits_cached_at
    if not isinstance(single_res, dict):
        return
    entry = dict(single_res)
    entry.setdefault("profile", profile)
    if not isinstance(_credits_cache, dict):
        return
    list_key = "profiles" if isinstance(_credits_cache.get("profiles"), list) else (
        "results" if isinstance(_credits_cache.get("results"), list) else None
    )
    if not list_key:
        return
    rows = [dict(r) if isinstance(r, dict) else r for r in _credits_cache[list_key]]
    replaced = False
    for idx, row in enumerate(rows):
        if isinstance(row, dict) and (row.get("profile") or row.get("name") or row.get("profile_name")) == profile:
            rows[idx] = {**row, **entry}
            replaced = True
            break
    if not replaced:
        rows.append(entry)
    updated = dict(_credits_cache)
    updated[list_key] = rows
    if "total_credits" in updated:
        updated["total_credits"] = sum(
            int(r["credits"])
            for r in rows
            if isinstance(r, dict) and isinstance(r.get("credits"), (int, float))
        )
    _credits_cache = updated
    _credits_cached_at = time.time()


async def _safe_service_brief() -> dict[str, Any]:
    version = await cli_ops.gflow_version()
    info: dict[str, Any] = {
        "console_version": __version__,
        "gflow_version": version,
        "serve_container": settings.serve_container,
        "serve_running": False,
        "serve_status": "unknown",
    }
    try:
        inspect = await docker_client.inspect_container(settings.serve_container)
        state = inspect.get("State") or {}
        info["serve_running"] = bool(state.get("Running"))
        info["serve_status"] = state.get("Status") or "unknown"
        info["serve_image"] = (inspect.get("Config") or {}).get("Image")
    except Exception as exc:
        info["serve_error"] = str(exc)[:300]
    return info


@router.get("/overview")
async def overview(
    refresh: bool = Query(default=False),
    include_credits: bool = Query(default=True),
) -> dict[str, Any]:
    """聚合账号状态、可用模型与服务状态；支持 include_credits=0 实现首页秒开、积分异步加载。"""

    async def _get_credits_and_profiles() -> tuple[Any, Any]:
        cred: Any = _credits_cache
        prof: Any = None
        if include_credits:
            try:
                cred = await _fetch_all_credits(force_refresh=refresh)
            except Exception as exc:
                cred = exc
        try:
            prof = await cli_ops.profiles_snapshot(force_refresh=refresh)
        except Exception as exc:
            prof = exc
        return cred, prof

    async def _get_models() -> Any:
        return await mcp_client.call_tool("gflow_list_models", {}, timeout_sec=30.0)

    (cred_res, prof_res), model_res, svc_res = await asyncio.gather(
        _get_credits_and_profiles(),
        _get_models(),
        _safe_service_brief(),
        return_exceptions=True,
    )

    raw_profiles = prof_res.get("profiles", []) if isinstance(prof_res, dict) else []
    names = [str(r.get("name") or "") for r in raw_profiles if isinstance(r, dict) and r.get("name")]
    pool_states = await account_pool.get_states(names)
    enriched_profiles = []
    for r in raw_profiles:
        if not isinstance(r, dict):
            continue
        name = str(r.get("name") or "")
        st = pool_states.get(name, {})
        enriched_profiles.append(
            {
                **r,
                "enabled": st.get("enabled", True),
                "disabled_reason": st.get("disabled_reason", ""),
                "disabled_at": st.get("disabled_at"),
                "pool_last_used_at": st.get("last_used_at"),
                "last_error": st.get("last_error", ""),
            }
        )

    return {
        "profiles": enriched_profiles,
        "profiles_error": str(prof_res) if isinstance(prof_res, Exception) else None,
        "credits": cred_res if not isinstance(cred_res, Exception) else None,
        "credits_error": str(cred_res) if isinstance(cred_res, Exception) else None,
        "credits_cached_at": int(_credits_cached_at) if _credits_cached_at else None,
        "credits_stale": not _credits_cache_fresh(),
        "models": model_res if not isinstance(model_res, Exception) else None,
        "models_error": str(model_res) if isinstance(model_res, Exception) else None,
        "service": svc_res if isinstance(svc_res, dict) else {},
        "active_sessions": session_manager.list_active(),
    }


@router.get("/tools")
async def upstream_tools(refresh: bool = Query(default=False)) -> Any:
    try:
        return await mcp_client.list_tools(force_refresh=refresh)
    except UpstreamError as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc


@router.get("/credits")
async def credits(
    refresh: bool = Query(default=False),
    profile: str | None = Query(default=None),
) -> Any:
    if profile:
        try:
            safe_profile = validate_profile_name(profile)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        try:
            res = await mcp_client.call_tool(
                "gflow_get_credits", {"profile": safe_profile}, timeout_sec=60.0
            )
            _merge_profile_credit_into_cache(safe_profile, res)
            return res
        except UpstreamError as exc:
            raise HTTPException(status_code=502, detail=str(exc)) from exc

    try:
        return await _fetch_all_credits(force_refresh=refresh)
    except UpstreamError as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc


@router.get("/models")
async def models() -> Any:
    try:
        return await mcp_client.call_tool("gflow_list_models", {}, timeout_sec=30.0)
    except UpstreamError as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc


@router.get("/service/info")
async def service_info() -> dict[str, Any]:
    return await _safe_service_brief()


@router.post("/service/restart")
async def restart_service(body: RestartBody) -> dict[str, Any]:
    if not body.confirm:
        raise HTTPException(status_code=400, detail="请确认重启操作")
    try:
        await docker_client.restart_container(settings.serve_container)
        mcp_client.invalidate_tools_cache()
        return {"ok": True}
    except DockerError as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc
