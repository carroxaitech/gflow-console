"""Google 多账号管理路由（邮箱建档、独立启用开关、续期、移除）。"""
from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Query

from ..schemas import ProfileToggleBody
from ..security import require_admin, validate_profile_name
from ..services import cli_ops
from ..services.account_pool import account_pool

router = APIRouter(prefix="/api", tags=["accounts"], dependencies=[Depends(require_admin)])


@router.get("/profiles")
async def profiles(refresh: bool = Query(default=False)) -> dict[str, Any]:
    try:
        snap = await cli_ops.profiles_snapshot(force_refresh=refresh)
    except cli_ops.CliError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    rows = snap.get("profiles") or []
    names = [str(r.get("name") or "") for r in rows if isinstance(r, dict) and r.get("name")]
    states = await account_pool.get_states(names)
    enriched = []
    for r in rows:
        if not isinstance(r, dict):
            continue
        name = str(r.get("name") or "")
        st = states.get(name, {})
        enriched.append(
            {
                **r,
                "enabled": st.get("enabled", True),
                "disabled_reason": st.get("disabled_reason", ""),
                "disabled_at": st.get("disabled_at"),
                "pool_last_used_at": st.get("last_used_at"),
                "last_error": st.get("last_error", ""),
            }
        )
    return {"profiles": enriched, "cached_at": snap.get("cached_at")}


@router.post("/profiles/enable-all")
async def enable_all_profiles() -> dict[str, Any]:
    names = await account_pool.list_available_profile_names()
    states = await account_pool.get_states(names)
    re_enabled: list[str] = []
    for name in names:
        if not states.get(name, {}).get("enabled", True):
            await account_pool.set_enabled(name, True)
            re_enabled.append(name)
    return {"ok": True, "enabled": re_enabled, "count": len(re_enabled)}


@router.patch("/profiles/{name}/toggle")
async def toggle_profile(name: str, body: ProfileToggleBody) -> dict[str, Any]:
    try:
        safe_name = validate_profile_name(name)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    entry = await account_pool.set_enabled(
        safe_name,
        body.enabled,
        reason="" if body.enabled else "已手动关闭",
    )
    return {"ok": True, "profile": safe_name, **entry}


@router.delete("/profiles/{name}")
async def delete_profile(name: str) -> dict[str, Any]:
    try:
        safe_name = validate_profile_name(name)
        res = await cli_ops.logout_profile(safe_name)
        await account_pool.remove_account(safe_name)
        return res
    except (ValueError, cli_ops.CliError) as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.post("/profiles/{name}/renew")
async def renew_profile(name: str) -> Any:
    try:
        return await cli_ops.renew_profiles(False, name)
    except (ValueError, cli_ops.CliError) as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.post("/profiles/renew-all")
async def renew_all_profiles() -> Any:
    try:
        return await cli_ops.renew_profiles(True, None)
    except cli_ops.CliError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
