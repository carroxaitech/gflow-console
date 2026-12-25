"""健康检查与管理员认证路由。"""
from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import JSONResponse

from .. import __version__
from ..config import settings
from ..schemas import LoginBody
from ..security import (
    COOKIE_NAME,
    client_ip,
    is_cookie_secure,
    make_session_cookie,
    rate_limiter,
    require_admin,
    verify_password,
    verify_session_cookie,
)

router = APIRouter(prefix="/api", tags=["auth"])


@router.get("/auth/status")
async def auth_status(request: Request) -> dict[str, Any]:
    """返回当前浏览器登录态（恒定 200，避免登录页产生浏览器 401 控制台报错）。"""
    authed = verify_session_cookie(request.cookies.get(COOKIE_NAME))
    return {"authenticated": authed, "version": __version__}


@router.get("/health")
async def health() -> dict[str, Any]:
    missing = settings.require()
    return {
        "ok": not missing,
        "version": __version__,
        "missing_env": missing,
    }


@router.post("/auth/login")
async def admin_login(body: LoginBody, request: Request) -> JSONResponse:
    key = client_ip(request)
    if not rate_limiter.allowed(key):
        wait = rate_limiter.retry_after_sec(key)
        raise HTTPException(
            status_code=429,
            detail=f"失败次数过多，请等待约 {wait} 秒后再试",
            headers={"Retry-After": str(wait)},
        )
    if not verify_password(body.password, settings.admin_password_hash):
        rate_limiter.record_failure(key)
        raise HTTPException(status_code=401, detail="管理员密码错误")
    rate_limiter.record_success(key)
    resp = JSONResponse({"ok": True, "version": __version__})
    resp.set_cookie(
        COOKIE_NAME,
        make_session_cookie(),
        max_age=settings.session_ttl_sec,
        httponly=True,
        secure=is_cookie_secure(request),
        samesite="lax",
        path="/",
    )
    return resp


@router.post("/auth/logout")
async def admin_logout() -> JSONResponse:
    resp = JSONResponse({"ok": True})
    resp.delete_cookie(COOKIE_NAME, path="/")
    return resp


@router.get("/auth/me", dependencies=[Depends(require_admin)])
async def me() -> dict[str, Any]:
    return {"ok": True, "admin": True, "version": __version__}
