"""核心状态聚合、模型发现与精简上游服务控制路由。"""
from __future__ import annotations

import asyncio
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Query

from .. import __version__
from ..config import settings
from ..schemas import RestartBody
from ..security import require_admin
from ..services import cli_ops
from ..services.account_pool import account_pool
from ..services.docker_api import DockerError, docker_client
from ..services.mcp_client import UpstreamError, mcp_client
from ..services.sessions import session_manager

router = APIRouter(prefix="/api", tags=["overview"], dependencies=[Depends(require_admin)])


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
async def overview(refresh: bool = Query(default=False)) -> dict[str, Any]:
    """一次聚合账号状态、积分余额、可用模型与服务状态；避免对同一档案并发持锁冲突。"""

    async def _get_credits_and_profiles() -> tuple[Any, Any]:
        cred: Any = None
        prof: Any = None
        try:
            cred = await mcp_client.call_tool(
                "gflow_get_credits", {"all_profiles": True}, timeout_sec=60.0
            )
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
            }
        )

    return {
        "profiles": enriched_profiles,
        "profiles_error": str(prof_res) if isinstance(prof_res, Exception) else None,
        "credits": cred_res if not isinstance(cred_res, Exception) else None,
        "credits_error": str(cred_res) if isinstance(cred_res, Exception) else None,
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
async def credits() -> Any:
    try:
        return await mcp_client.call_tool("gflow_get_credits", {"all_profiles": True}, timeout_sec=60.0)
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
