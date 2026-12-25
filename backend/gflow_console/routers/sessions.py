"""一次性远程登录会话路由与 noVNC HTTP/WS 代理。"""
from __future__ import annotations

import asyncio
import mimetypes
from typing import Any

import httpx
import websockets
from fastapi import APIRouter, Depends, HTTPException, Request, Response, WebSocket

from ..schemas import LoginSessionBody, OpenFlowSessionBody
from ..security import is_ws_authed, require_admin, validate_subpath
from ..services.docker_api import DockerError
from ..services.sessions import InteractiveSession, SessionError, session_manager

router = APIRouter(prefix="/api/sessions", tags=["sessions"])

_vnc_http_client: httpx.AsyncClient | None = None


async def startup_proxy_client() -> None:
    global _vnc_http_client
    if _vnc_http_client is None or _vnc_http_client.is_closed:
        _vnc_http_client = httpx.AsyncClient(
            limits=httpx.Limits(max_connections=32, max_keepalive_connections=10),
            timeout=httpx.Timeout(30.0, connect=5.0),
            follow_redirects=False,
        )


async def shutdown_proxy_client() -> None:
    global _vnc_http_client
    if _vnc_http_client is not None and not _vnc_http_client.is_closed:
        await _vnc_http_client.aclose()
    _vnc_http_client = None


def _get_proxy_client() -> httpx.AsyncClient:
    global _vnc_http_client
    if _vnc_http_client is None or _vnc_http_client.is_closed:
        _vnc_http_client = httpx.AsyncClient(
            limits=httpx.Limits(max_connections=32, max_keepalive_connections=10),
            timeout=httpx.Timeout(30.0, connect=5.0),
            follow_redirects=False,
        )
    return _vnc_http_client


def _session_or_404(sid: str) -> InteractiveSession:
    try:
        return session_manager.get(sid)
    except SessionError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc


@router.get("/active", dependencies=[Depends(require_admin)])
async def active_sessions() -> dict[str, Any]:
    return {"sessions": session_manager.list_active()}


@router.post("/login", dependencies=[Depends(require_admin)])
async def start_login_session(body: LoginSessionBody) -> dict[str, Any]:
    email = (body.email or body.account or body.profile).strip()
    try:
        sess = await session_manager.start_login(email)
        return sess.public()
    except SessionError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    except DockerError as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc


@router.post("/open-flow", dependencies=[Depends(require_admin)])
async def start_open_flow_session(body: OpenFlowSessionBody) -> dict[str, Any]:
    try:
        sess = await session_manager.start_open_flow(body.profile.strip())
        return sess.public()
    except SessionError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    except DockerError as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc


@router.get("/{sid}", dependencies=[Depends(require_admin)])
async def get_session(sid: str) -> dict[str, Any]:
    return _session_or_404(sid).public()


@router.delete("/{sid}", dependencies=[Depends(require_admin)])
async def cancel_session(sid: str) -> dict[str, Any]:
    try:
        sess = await session_manager.cancel(sid)
        return sess.public()
    except SessionError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc


def _vnc_closed_html(title: str, detail: str = "") -> Response:
    safe_title = title.replace("<", "&lt;").replace(">", "&gt;")
    safe_detail = detail.replace("<", "&lt;").replace(">", "&gt;")
    html = (
        "<!doctype html><html lang='zh-CN'><head><meta charset='utf-8'/>"
        "<style>body{margin:0;height:100vh;display:grid;place-items:center;"
        "background:#0b0f17;color:#e2e8f0;font:14px/1.6 -apple-system,'PingFang SC',sans-serif;}"
        ".box{text-align:center;max-width:420px;padding:24px;}"
        "h3{margin:0 0 8px;font-size:16px;}p{margin:0;color:#94a3b8;font-size:13px;}</style>"
        f"</head><body><div class='box'><h3>{safe_title}</h3>"
        f"<p>{safe_detail}</p></div></body></html>"
    )
    return Response(content=html, status_code=200, media_type="text/html")


@router.get("/{sid}/vnc/{path:path}", dependencies=[Depends(require_admin)])
async def vnc_http_proxy(sid: str, path: str, request: Request) -> Response:
    sess = _session_or_404(sid)
    if sess.status not in ("starting", "running"):
        if not path or path.endswith(".html"):
            title = "远程浏览器已关闭" if sess.status != "verifying" else "正在复验登录状态…"
            return _vnc_closed_html(title, sess.detail or "请等待自动完成或关闭当前窗口。")
        raise HTTPException(status_code=410, detail="会话已结束")
    if not sess.ip:
        raise HTTPException(status_code=503, detail="会话容器尚未就绪")
    try:
        sub = validate_subpath(path) or "vnc.html"
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    url = f"http://{sess.ip}:6080/{sub}"
    if request.url.query:
        url = f"{url}?{request.url.query}"

    client = _get_proxy_client()
    upstream_resp: httpx.Response | None = None
    last_err: Exception | None = None
    for attempt in range(5):
        if sess.status not in ("starting", "running"):
            break
        try:
            upstream_resp = await client.get(url)
            break
        except httpx.HTTPError as exc:
            last_err = exc
            if attempt < 4:
                await asyncio.sleep(0.4)
    if upstream_resp is None:
        if sub.endswith(".html"):
            if sess.status not in ("starting", "running"):
                return _vnc_closed_html("远程浏览器已关闭", sess.detail or "会话已结束。")
            return _vnc_closed_html("远程浏览器画面正在启动中…", "如数秒后仍未出现画面，请点击「重载画面」。")
        raise HTTPException(status_code=502, detail=f"远程浏览器画面服务暂未就绪: {last_err}")

    content_type = upstream_resp.headers.get("content-type")
    if not content_type:
        guessed, _ = mimetypes.guess_type(sub)
        content_type = guessed or "application/octet-stream"

    out_headers: dict[str, str] = {}
    if "cache-control" in upstream_resp.headers:
        out_headers["Cache-Control"] = upstream_resp.headers["cache-control"]
    if "location" in upstream_resp.headers:
        out_headers["Location"] = upstream_resp.headers["location"]

    return Response(
        content=upstream_resp.content,
        status_code=upstream_resp.status_code,
        media_type=content_type.split(";", 1)[0].strip(),
        headers=out_headers,
    )


async def _proxy_ws(
    client_ws: WebSocket,
    upstream_url: str,
    requested_subprotocols: list[str] | None = None,
) -> None:
    upstream = None
    last_err: Exception | None = None
    connect_kwargs: dict[str, Any] = {"max_size": None, "open_timeout": 5}
    if requested_subprotocols:
        connect_kwargs["subprotocols"] = requested_subprotocols
    for attempt in range(6):
        try:
            upstream = await websockets.connect(upstream_url, **connect_kwargs)
            break
        except Exception as exc:
            last_err = exc
            if attempt < 5:
                await asyncio.sleep(0.5)
    if upstream is None:
        try:
            await client_ws.accept()
            await client_ws.send_text(f"[console] 无法连接会话通道: {last_err}\r\n")
            await client_ws.close(code=1011)
        except Exception:
            pass
        return

    chosen = upstream.subprotocol
    await client_ws.accept(subprotocol=chosen if chosen in (requested_subprotocols or []) else None)

    async def to_upstream() -> None:
        try:
            while True:
                msg = await client_ws.receive()
                if msg["type"] == "websocket.disconnect":
                    break
                if msg.get("bytes") is not None:
                    await upstream.send(msg["bytes"])
                elif msg.get("text") is not None:
                    await upstream.send(msg["text"])
        except Exception:
            pass
        finally:
            try:
                await upstream.close()
            except Exception:
                pass

    async def to_client() -> None:
        try:
            async for item in upstream:
                if isinstance(item, bytes):
                    await client_ws.send_bytes(item)
                else:
                    await client_ws.send_text(str(item))
        except Exception:
            pass

    await asyncio.gather(to_upstream(), to_client(), return_exceptions=True)
    try:
        await client_ws.close()
    except Exception:
        pass


@router.websocket("/{sid}/vnc/websockify")
async def vnc_ws_proxy(websocket: WebSocket, sid: str) -> None:
    if not is_ws_authed(websocket):
        await websocket.close(code=4401)
        return
    try:
        sess = session_manager.get(sid)
    except SessionError:
        await websocket.close(code=4404)
        return
    raw_proto = websocket.headers.get("sec-websocket-protocol", "")
    subprotocols = [p.strip() for p in raw_proto.split(",") if p.strip()]
    await _proxy_ws(websocket, f"ws://{sess.ip}:6080/websockify", subprotocols)
