"""智能轮询 MCP Streamable-HTTP 代理（/mcp）。

外部 AI CLI（Claude Code / Codex / Gemini CLI / Cursor / Antigravity）接入此地址：
- 鉴权方式与上游一致：Authorization: Bearer <GFLOW_CLI_DAEMON_TOKEN>；
- 对支持 profile 参数且未显式锁定单号的 tools/call，自动通过多账号池轮询执行，
  遇到 429 或额度耗尽时先重试 1 次，失败则自动关闭该账号并无缝切换下一个开启账号，
  终端全程无感知、不直接收到单号 429 报错。
"""
from __future__ import annotations

import hmac
import json
import secrets
from typing import Any

from fastapi import APIRouter, Request, Response
from fastapi.responses import JSONResponse

from .. import __version__
from ..config import settings
from ..services import media
from ..services.account_pool import account_pool
from ..services.mcp_client import UpstreamError, mcp_client

router = APIRouter(tags=["mcp-proxy"])


def _check_daemon_auth(request: Request) -> bool:
    if not settings.daemon_token:
        return False
    auth = request.headers.get("authorization", "")
    if not auth.lower().startswith("bearer "):
        return False
    token = auth[7:].strip()
    return bool(token) and hmac.compare_digest(token, settings.daemon_token)


def _rpc_result(req_id: Any, result: Any, headers: dict[str, str] | None = None) -> JSONResponse:
    return JSONResponse(
        content={"jsonrpc": "2.0", "id": req_id, "result": result},
        headers=headers or {},
    )


def _rpc_error(req_id: Any, code: int, message: str, status_code: int = 200) -> JSONResponse:
    return JSONResponse(
        status_code=status_code,
        content={"jsonrpc": "2.0", "id": req_id, "error": {"code": code, "message": message}},
    )


async def _tool_supports_profile(tool_name: str) -> bool:
    try:
        tools_res = await mcp_client.list_tools()
        for t in tools_res.get("tools") or []:
            if isinstance(t, dict) and t.get("name") == tool_name:
                props = (t.get("inputSchema") or {}).get("properties") or {}
                return "profile" in props
    except Exception:
        pass
    return tool_name in ("gflow_generate_image", "gflow_generate_video")


@router.post("/mcp")
async def mcp_streamable_http(request: Request) -> Response:
    if not _check_daemon_auth(request):
        return JSONResponse(status_code=401, content={"detail": "invalid or missing bearer token"})

    try:
        payload = await request.json()
    except Exception:
        return _rpc_error(None, -32700, "Parse error", status_code=400)

    if not isinstance(payload, dict):
        return _rpc_error(None, -32600, "Invalid Request", status_code=400)

    method = str(payload.get("method") or "")
    req_id = payload.get("id")
    params = payload.get("params") if isinstance(payload.get("params"), dict) else {}
    session_id = request.headers.get("mcp-session-id") or secrets.token_hex(16)
    resp_headers = {"Mcp-Session-Id": session_id}

    # JSON-RPC Notification（无 id）
    if req_id is None:
        return Response(status_code=202, headers=resp_headers)

    if method == "initialize":
        proto = str(params.get("protocolVersion") or "2025-03-26")
        return _rpc_result(
            req_id,
            {
                "protocolVersion": proto,
                "capabilities": {"tools": {"listChanged": False}},
                "serverInfo": {"name": "gflow-console-pool", "version": __version__},
            },
            headers=resp_headers,
        )

    if method == "ping":
        return _rpc_result(req_id, {}, headers=resp_headers)

    if method == "tools/list":
        try:
            tools_res = await mcp_client.list_tools()
            return _rpc_result(req_id, tools_res, headers=resp_headers)
        except UpstreamError as exc:
            return _rpc_error(req_id, -32603, str(exc))

    if method == "tools/call":
        tool_name = str(params.get("name") or "").strip()
        args = dict(params.get("arguments") or {}) if isinstance(params.get("arguments"), dict) else {}
        if not tool_name:
            return _rpc_error(req_id, -32602, "missing tool name")
        try:
            use_pool = (
                await _tool_supports_profile(tool_name)
                and args.get("provider") != "gemini"
                and not args.get("all_profiles")
            )
            if use_pool:
                pinned = str(args.pop("profile", "") or "").strip()
                if pinned.lower() == "default":
                    pinned = ""
                data, _used = await account_pool.call_tool_with_failover(
                    tool_name, args, pinned_profile=pinned or None
                )
            else:
                data = await mcp_client.call_tool(tool_name, args)
                data = await media.rename_generated_outputs(tool_name, args, data)

            text = data if isinstance(data, str) else json.dumps(data, ensure_ascii=False)
            result_obj: dict[str, Any] = {
                "content": [{"type": "text", "text": text}],
                "isError": False,
            }
            if isinstance(data, dict):
                result_obj["structuredContent"] = data
            return _rpc_result(req_id, result_obj, headers=resp_headers)
        except UpstreamError as exc:
            return _rpc_result(
                req_id,
                {
                    "content": [{"type": "text", "text": str(exc)}],
                    "isError": True,
                },
                headers=resp_headers,
            )

    return _rpc_error(req_id, -32601, f"Method not found: {method}")


@router.delete("/mcp")
async def mcp_close_session(request: Request) -> Response:
    if not _check_daemon_auth(request):
        return JSONResponse(status_code=401, content={"detail": "invalid or missing bearer token"})
    return Response(status_code=200)
