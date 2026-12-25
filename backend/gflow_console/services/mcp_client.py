"""精简 MCP Streamable-HTTP 客户端（原生 JSON-RPC over HTTP/SSE）。

复用长连接 httpx.AsyncClient，统一封装 initialize -> notifications/initialized
握手与会话释放，并提供 tools/list 内存缓存。不依赖任何特定版本官方 MCP SDK。
"""
from __future__ import annotations

import asyncio
import json
import logging
import time
from typing import Any

import httpx

from .. import __version__
from ..config import settings

logger = logging.getLogger(__name__)


class UpstreamError(RuntimeError):
    def __init__(self, message: str, status: int | None = None) -> None:
        super().__init__(message)
        self.status = status


class McpClient:
    """管理台到上游 gflow serve 的 MCP 客户端。"""

    def __init__(self) -> None:
        self._client: httpx.AsyncClient | None = None
        self._tools_cache: dict[str, Any] | None = None
        self._tools_cached_at: float = 0.0
        self._tools_lock = asyncio.Lock()

    def _ensure_client(self) -> httpx.AsyncClient:
        if self._client is None or self._client.is_closed:
            self._client = httpx.AsyncClient(
                limits=httpx.Limits(max_connections=32, max_keepalive_connections=12),
                timeout=httpx.Timeout(settings.tool_timeout_sec, connect=15.0),
            )
        return self._client

    async def startup(self) -> None:
        self._ensure_client()

    async def shutdown(self) -> None:
        if self._client is not None and not self._client.is_closed:
            await self._client.aclose()
        self._client = None

    def invalidate_tools_cache(self) -> None:
        self._tools_cache = None
        self._tools_cached_at = 0.0

    @staticmethod
    def _headers(session_id: str | None = None) -> dict[str, str]:
        headers = {
            "Authorization": f"Bearer {settings.daemon_token}",
            "Content-Type": "application/json",
            "Accept": "application/json, text/event-stream",
        }
        if session_id:
            headers["Mcp-Session-Id"] = session_id
        return headers

    @staticmethod
    def _parse_sse_json(text: str) -> dict[str, Any] | None:
        """从 SSE 或 JSON 响应体中解析最后一条 JSON-RPC 对象。"""
        found: dict[str, Any] | None = None
        for line in text.splitlines():
            stripped = line.strip()
            if stripped.startswith("data:"):
                payload = stripped[5:].strip()
                if payload and payload != "[DONE]":
                    try:
                        obj = json.loads(payload)
                    except json.JSONDecodeError:
                        continue
                    if isinstance(obj, dict):
                        found = obj
        if found is None and text.strip().startswith("{"):
            try:
                obj = json.loads(text)
                if isinstance(obj, dict):
                    found = obj
            except json.JSONDecodeError:
                pass
        return found

    @staticmethod
    def _tool_result_to_python(result: Any) -> Any:
        """将 MCP tools/call 结果规整为原生 Python 数据结构。"""
        if not isinstance(result, dict):
            return result
        structured = result.get("structuredContent")
        if structured is not None:
            return structured
        texts: list[str] = []
        for block in result.get("content") or []:
            if isinstance(block, dict) and block.get("type") == "text":
                texts.append(str(block.get("text", "")))
        joined = "\n".join(texts).strip()
        if joined:
            try:
                return json.loads(joined)
            except json.JSONDecodeError:
                return {"text": joined}
        return result

    async def _rpc(
        self,
        method: str,
        params: dict[str, Any] | None,
        session_id: str | None,
        req_id: int | None,
        timeout: httpx.Timeout,
    ) -> tuple[dict[str, Any] | None, str | None]:
        body: dict[str, Any] = {"jsonrpc": "2.0", "method": method}
        if req_id is not None:
            body["id"] = req_id
        if params is not None:
            body["params"] = params

        client = self._ensure_client()
        resp = await client.post(
            settings.upstream_mcp_url,
            json=body,
            headers=self._headers(session_id),
            timeout=timeout,
        )
        new_session = resp.headers.get("mcp-session-id") or session_id
        if resp.status_code == 401:
            raise UpstreamError("上游 MCP 拒绝了 daemon token，请检查两端 .env 令牌是否一致", status=401)
        if resp.status_code >= 400 and req_id is not None:
            raise UpstreamError(
                f"上游 MCP 返回 HTTP {resp.status_code}: {resp.text[:500]}",
                status=resp.status_code,
            )
        if req_id is None:
            return None, new_session
        message = self._parse_sse_json(resp.text)
        if message is None:
            raise UpstreamError(f"上游返回空响应或无法解析: {resp.text[:500]}")
        return message, new_session

    async def _close_session(self, session_id: str | None) -> None:
        if not session_id:
            return
        try:
            client = self._ensure_client()
            await client.delete(
                settings.upstream_mcp_url,
                headers=self._headers(session_id),
                timeout=httpx.Timeout(5.0, connect=3.0),
            )
        except Exception:
            pass

    async def _run_session(
        self,
        method: str,
        params: dict[str, Any],
        timeout: httpx.Timeout,
    ) -> dict[str, Any]:
        session_id: str | None = None
        try:
            _, session_id = await self._rpc(
                "initialize",
                {
                    "protocolVersion": "2025-03-26",
                    "capabilities": {},
                    "clientInfo": {"name": "gflow-console", "version": __version__},
                },
                None,
                1,
                httpx.Timeout(30.0, connect=15.0),
            )
            await self._rpc(
                "notifications/initialized",
                None,
                session_id,
                None,
                httpx.Timeout(15.0, connect=10.0),
            )
            message, session_id = await self._rpc(method, params, session_id, 2, timeout)
        except UpstreamError:
            raise
        except (httpx.HTTPError, asyncio.TimeoutError) as exc:
            raise UpstreamError(f"上游 MCP 不可达或超时: {exc}") from exc
        finally:
            await self._close_session(session_id)

        if message is None:
            raise UpstreamError("上游 MCP 未返回有效消息")
        if "error" in message:
            err = message["error"]
            detail = err.get("message", err) if isinstance(err, dict) else err
            raise UpstreamError(f"MCP 错误: {detail}")
        return message

    @staticmethod
    def _extract_rfc9457_error(payload: Any) -> tuple[str, int | None] | None:
        """从上游 gflow-cli RFC 9457 错误体中提取可读消息与 HTTP 状态码。"""
        if not isinstance(payload, dict):
            return None
        err = payload.get("error")
        if isinstance(err, dict) and (payload.get("status") in ("error", "failed") or "detail" in err or "title" in err):
            title = str(err.get("title") or "").strip()
            detail = str(err.get("detail") or err.get("message") or "").strip()
            remediation = str(err.get("remediation") or err.get("remediation_hint") or "").strip()
            msg = f"{title}: {detail}" if title and detail else (detail or title or str(err))
            if remediation and remediation not in msg:
                msg = f"{msg}（建议：{remediation}）"
            code = err.get("status")
            http_status = int(code) if isinstance(code, int) and 400 <= code < 600 else None
            return msg[:2000], http_status
        return None

    async def call_tool(
        self,
        name: str,
        arguments: dict[str, Any] | None = None,
        timeout_sec: float | None = None,
    ) -> Any:
        """调用单个上游 MCP 工具并返回结构化结果。"""
        effective_timeout = timeout_sec or settings.tool_timeout_sec
        timeout = httpx.Timeout(effective_timeout, connect=15.0)
        message = await self._run_session(
            "tools/call",
            {"name": name, "arguments": arguments or {}},
            timeout,
        )
        result = message.get("result")
        payload = self._tool_result_to_python(result)
        is_err = isinstance(result, dict) and bool(result.get("isError"))
        rfc_err = self._extract_rfc9457_error(payload)
        if rfc_err is not None:
            msg, http_status = rfc_err
            raise UpstreamError(msg, status=http_status)
        if is_err:
            detail = payload.get("text", payload) if isinstance(payload, dict) else payload
            raise UpstreamError(str(detail)[:2000])
        return payload

    async def list_tools(self, force_refresh: bool = False) -> dict[str, Any]:
        """获取上游工具清单与参数 Schema，默认启用内存 TTL 缓存。"""
        now = time.time()
        if (
            not force_refresh
            and self._tools_cache is not None
            and now - self._tools_cached_at < settings.tools_cache_ttl_sec
        ):
            return self._tools_cache

        async with self._tools_lock:
            now = time.time()
            if (
                not force_refresh
                and self._tools_cache is not None
                and now - self._tools_cached_at < settings.tools_cache_ttl_sec
            ):
                return self._tools_cache
            timeout = httpx.Timeout(30.0, connect=15.0)
            message = await self._run_session("tools/list", {}, timeout)
            result = message.get("result", {})
            if not isinstance(result, dict):
                result = {"tools": []}
            self._tools_cache = result
            self._tools_cached_at = time.time()
            logger.info("已刷新上游 MCP 工具列表，共 %d 个", len(result.get("tools") or []))
            return result


mcp_client = McpClient()
