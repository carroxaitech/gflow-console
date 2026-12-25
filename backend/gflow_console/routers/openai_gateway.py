"""New-API / OpenAI 兼容网关路由（/v1/*）。

仅使用管理台签发的独立 API Key（Authorization: Bearer sk-gflow-...）鉴权，
与管理员控制台会话完全隔离。支持：
- GET  /v1/models
- POST /v1/images/generations
- POST /v1/images/edits
- POST /v1/chat/completions（兼容 New-API / Cherry Studio 等对话出图，含流式保活与多模态垫图）
- GET  /v1/media/{sig}/{rel:path}（HMAC 签名公开媒体访问）
"""
from __future__ import annotations

import asyncio
import base64
import json
import mimetypes
import re
import secrets
import time
from pathlib import Path
from typing import Any
from urllib.parse import quote

import httpx
from fastapi import APIRouter, Depends, File, Form, HTTPException, Request, UploadFile
from fastapi.responses import FileResponse, JSONResponse, StreamingResponse

from ..config import settings
from ..security import sanitize_filename, validate_subpath
from ..services import media
from ..services.account_pool import account_pool
from ..services.gateway_store import gateway_keys, sign_media_rel, verify_media_sig
from ..services.mcp_client import UpstreamError, mcp_client
from .connect import extract_model_ids, resolve_public_origin

router = APIRouter(prefix="/v1", tags=["openai-gateway"])

_models_cache: dict[str, Any] | None = None
_models_cached_at: float = 0.0
_models_lock = asyncio.Lock()

_KNOWN_RATIOS: list[tuple[str, float]] = [
    ("1:1", 1.0),
    ("16:9", 16 / 9),
    ("9:16", 9 / 16),
    ("4:3", 4 / 3),
    ("3:4", 3 / 4),
    ("3:2", 3 / 2),
    ("2:3", 2 / 3),
    ("5:4", 5 / 4),
    ("4:5", 4 / 5),
    ("21:9", 21 / 9),
]
_SIZE_MAP = {
    "1024x1024": "1:1",
    "512x512": "1:1",
    "2048x2048": "1:1",
    "1792x1024": "16:9",
    "1920x1080": "16:9",
    "1280x720": "16:9",
    "1024x1792": "9:16",
    "1080x1920": "9:16",
    "720x1280": "9:16",
    "1536x1024": "3:2",
    "1024x1536": "2:3",
    "1024x768": "4:3",
    "768x1024": "3:4",
}
_DATA_URI_RE = re.compile(r"^data:image/([a-zA-Z0-9.+-]+);base64,(.+)$", re.DOTALL)
_ALLOWED_EXTS = {".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp", ".avif"}


class OpenAIGatewayError(Exception):
    def __init__(self, status: int, message: str, err_type: str = "invalid_request_error", code: str | None = None) -> None:
        super().__init__(message)
        self.status = status
        self.message = message
        self.err_type = err_type
        self.code = code


def _openai_error(status: int, message: str, err_type: str = "invalid_request_error", code: str | None = None) -> JSONResponse:
    return JSONResponse(
        status_code=status,
        content={"error": {"message": message, "type": err_type, "code": code}},
    )


async def require_api_key(request: Request) -> dict[str, Any]:
    auth = request.headers.get("authorization", "")
    token = ""
    if auth.lower().startswith("bearer "):
        token = auth[7:].strip()
    elif request.headers.get("x-api-key"):
        token = request.headers.get("x-api-key", "").strip()
    record = await gateway_keys.authenticate(token)
    if record is None:
        raise OpenAIGatewayError(401, "无效或已禁用的 API Key", "authentication_error", "invalid_api_key")
    return record


async def _get_catalog() -> dict[str, list[dict[str, Any]]]:
    global _models_cache, _models_cached_at
    now = time.time()
    if _models_cache is not None and now - _models_cached_at < 300:
        return _models_cache
    async with _models_lock:
        now = time.time()
        if _models_cache is not None and now - _models_cached_at < 300:
            return _models_cache
        raw = await mcp_client.call_tool("gflow_list_models", {}, timeout_sec=30.0)
        _models_cache = extract_model_ids(raw)
        _models_cached_at = time.time()
        return _models_cache


def _resolve_model(
    requested: str | None,
    catalog: dict[str, list[dict[str, Any]]],
    *,
    allow_video: bool,
) -> tuple[str, str]:
    """返回 (kind: 'image'|'video', upstream_model_alias)。"""
    raw = (requested or "").strip()
    img_models = catalog.get("image") or []
    vid_models = catalog.get("video") or []

    default_img = next((m["id"] for m in img_models if m.get("default")), None) or (
        img_models[0]["id"] if img_models else "nano2"
    )
    if not raw or raw.lower() in ("gpt-image-1", "dall-e-3", "dall-e-2", "default"):
        return "image", default_img

    low = raw.lower()
    for m in img_models:
        candidates = [m["id"], m.get("upstream_name") or "", *(m.get("aliases") or [])]
        if any(str(c).lower() == low for c in candidates if c):
            return "image", m["id"]

    for m in vid_models:
        candidates = [m["id"], m.get("upstream_name") or "", *(m.get("aliases") or [])]
        if any(str(c).lower() == low for c in candidates if c):
            if not allow_video:
                raise PermissionError(
                    f"当前 API Key 未开启视频模型（{m['id']}）调用权限，请在管理台「接入与 API」中启用"
                )
            return "video", m["id"]

    # 未知模型名按图片模型原样透传给上游（兼容上游升级新增模型）
    return "image", raw


def _size_to_aspect(size: str | None, fallback: str = "1:1") -> str:
    if not size:
        return fallback
    s = str(size).strip().lower()
    if re.match(r"^\d+:\d+$", s):
        return s
    if s in _SIZE_MAP:
        return _SIZE_MAP[s]
    m = re.match(r"^(\d+)\s*[x×]\s*(\d+)$", s)
    if m:
        w, h = int(m.group(1)), int(m.group(2))
        if w > 0 and h > 0:
            ratio = w / h
            best = min(_KNOWN_RATIOS, key=lambda kv: abs(kv[1] - ratio))
            return best[0]
    return fallback


def _extract_output_files(result: Any) -> list[dict[str, Any]]:
    """从上游 MCP 结果提取实际落盘在共享输出目录中的文件清单。"""
    root = settings.output_dir.resolve()
    root_posix = root.as_posix().rstrip("/") + "/"
    found: list[dict[str, Any]] = []
    seen: set[str] = set()

    def try_add(text: str) -> None:
        cleaned = text.strip().replace("\\", "/")
        if not cleaned:
            return
        rel = ""
        if cleaned.startswith(root_posix):
            rel = cleaned[len(root_posix) :]
        elif "/data/shared-out/" in cleaned:
            rel = cleaned.split("/data/shared-out/", 1)[1]
        elif not cleaned.startswith("/") and re.search(r"\.(png|jpg|jpeg|webp|gif|avif|mp4|mov|webm|m4v)$", cleaned, re.I):
            rel = cleaned
        if not rel or rel in seen:
            return
        try:
            target = media.resolve_output_file(rel)
        except Exception:
            return
        seen.add(rel)
        is_video = target.suffix.lower() in (".mp4", ".mov", ".webm", ".m4v")
        found.append(
            {
                "rel": rel,
                "path": target,
                "name": target.name,
                "kind": "video" if is_video else "image",
            }
        )

    def walk(node: Any, depth: int = 0) -> None:
        if node is None or depth > 6:
            return
        if isinstance(node, str):
            try_add(node)
        elif isinstance(node, list):
            for item in node:
                walk(item, depth + 1)
        elif isinstance(node, dict):
            for v in node.values():
                walk(v, depth + 1)

    walk(result)
    return found


def _signed_media_url(origin: str, rel: str) -> str:
    sig = sign_media_rel(rel)
    return f"{origin}/v1/media/{sig}/{quote(rel, safe='/')}"


async def _save_temp_ref_bytes(raw: bytes, ext: str = ".png") -> Path:
    if len(raw) > settings.max_upload_bytes:
        raise ValueError(f"参考图超过大小限制（{settings.max_upload_bytes // (1024 * 1024)} MB）")
    if ext not in _ALLOWED_EXTS:
        ext = ".png"
    await asyncio.to_thread(settings.input_dir.mkdir, parents=True, exist_ok=True)
    target = settings.input_dir / f"gw_{secrets.token_hex(8)}{ext}"
    await asyncio.to_thread(target.write_bytes, raw)
    return target


async def _extract_chat_prompt_and_refs(messages: list[Any]) -> tuple[str, list[Path]]:
    """从 OpenAI messages 中提取最后一条用户消息的文本提示词及多模态参考图。"""
    if not isinstance(messages, list) or not messages:
        raise ValueError("messages 不能为空")

    user_msg = None
    for msg in reversed(messages):
        if isinstance(msg, dict) and msg.get("role") == "user":
            user_msg = msg
            break
    if user_msg is None:
        user_msg = messages[-1] if isinstance(messages[-1], dict) else {}

    content = user_msg.get("content")
    texts: list[str] = []
    ref_paths: list[Path] = []

    if isinstance(content, str):
        texts.append(content.strip())
    elif isinstance(content, list):
        for part in content:
            if not isinstance(part, dict):
                continue
            ptype = part.get("type")
            if ptype == "text" and part.get("text"):
                texts.append(str(part["text"]).strip())
            elif ptype == "image_url":
                img_obj = part.get("image_url")
                url = img_obj.get("url") if isinstance(img_obj, dict) else (img_obj if isinstance(img_obj, str) else "")
                if not url:
                    continue
                m = _DATA_URI_RE.match(url.strip())
                if m:
                    subtype = m.group(1).lower().replace("jpeg", "jpg")
                    raw = base64.b64decode(m.group(2))
                    ref_paths.append(await _save_temp_ref_bytes(raw, f".{subtype}"))
                elif url.startswith(("http://", "https://")):
                    async with httpx.AsyncClient(timeout=30.0, follow_redirects=True) as client:
                        resp = await client.get(url)
                        resp.raise_for_status()
                        ct = resp.headers.get("content-type", "")
                        ext = mimetypes.guess_extension(ct.split(";")[0].strip()) or ".png"
                        ref_paths.append(await _save_temp_ref_bytes(resp.content, ext))

    prompt = "\n".join(t for t in texts if t).strip()
    if not prompt:
        raise ValueError("未在用户消息中找到有效的提示词文本")
    return prompt, ref_paths


def _cleanup_temp_files(paths: list[Path]) -> None:
    for p in paths:
        try:
            p.unlink(missing_ok=True)
        except OSError:
            pass


@router.get("/models")
async def list_openai_models(key_rec: dict[str, Any] = Depends(require_api_key)) -> dict[str, Any]:
    try:
        catalog = await _get_catalog()
    except UpstreamError as exc:
        return _openai_error(502, str(exc), "upstream_error")  # type: ignore[return-value]

    now = int(time.time())
    data: list[dict[str, Any]] = []
    for m in catalog.get("image") or []:
        data.append(
            {
                "id": m["id"],
                "object": "model",
                "created": now,
                "owned_by": "google-flow",
                "gflow_type": "image",
                "gflow_label": m.get("label"),
            }
        )
    if key_rec.get("allow_video"):
        for m in catalog.get("video") or []:
            data.append(
                {
                    "id": m["id"],
                    "object": "model",
                    "created": now,
                    "owned_by": "google-flow",
                    "gflow_type": "video",
                    "gflow_label": m.get("label"),
                }
            )
    return {"object": "list", "data": data}


@router.post("/images/generations")
async def images_generations(
    request: Request,
    key_rec: dict[str, Any] = Depends(require_api_key),
) -> JSONResponse:
    try:
        body = await request.json()
    except Exception:
        return _openai_error(400, "请求体必须是合法 JSON")

    prompt = str(body.get("prompt") or "").strip()
    if not prompt:
        return _openai_error(400, "缺少必填字段 prompt")

    try:
        catalog = await _get_catalog()
        kind, model_id = _resolve_model(body.get("model"), catalog, allow_video=False)
    except PermissionError as exc:
        return _openai_error(403, str(exc), "permission_error")
    except UpstreamError as exc:
        return _openai_error(502, str(exc), "upstream_error")

    if kind != "image":
        return _openai_error(400, "/v1/images/generations 仅支持图片模型")

    count = max(1, min(int(body.get("n") or 1), 4))
    aspect = _size_to_aspect(body.get("aspect") or body.get("size"), fallback="1:1")
    response_format = str(body.get("response_format") or "url").lower()

    args: dict[str, Any] = {
        "prompt": prompt,
        "model": model_id,
        "aspect": aspect,
        "count": count,
        "wait": True,
    }
    if body.get("resolution"):
        args["resolution"] = str(body["resolution"])
    if body.get("provider") in ("flow", "gemini"):
        args["provider"] = body["provider"]

    try:
        if args.get("provider") == "gemini":
            result = await mcp_client.call_tool("gflow_generate_image", args)
        else:
            result, _ = await account_pool.call_tool_with_failover(
                "gflow_generate_image",
                args,
                pinned_profile=key_rec.get("profile") or None,
            )
    except UpstreamError as exc:
        return _openai_error(502, str(exc), "upstream_error")

    files = _extract_output_files(result)
    if not files:
        return _openai_error(502, f"上游已完成调用但未发现输出图片文件: {str(result)[:400]}", "upstream_error")

    origin = resolve_public_origin(request)
    items: list[dict[str, Any]] = []
    for f in files:
        if response_format == "b64_json":
            raw = await asyncio.to_thread(f["path"].read_bytes)
            items.append(
                {
                    "b64_json": base64.b64encode(raw).decode("ascii"),
                    "revised_prompt": prompt,
                }
            )
        else:
            items.append(
                {
                    "url": _signed_media_url(origin, f["rel"]),
                    "revised_prompt": prompt,
                }
            )

    return JSONResponse({"created": int(time.time()), "data": items})


@router.post("/images/edits")
async def images_edits(
    request: Request,
    prompt: str = Form(...),
    image: list[UploadFile] = File(...),
    model: str | None = Form(default=None),
    n: int = Form(default=1),
    size: str | None = Form(default=None),
    response_format: str = Form(default="url"),
    key_rec: dict[str, Any] = Depends(require_api_key),
) -> JSONResponse:
    clean_prompt = prompt.strip()
    if not clean_prompt:
        return _openai_error(400, "缺少必填字段 prompt")

    temp_paths: list[Path] = []
    try:
        for upload in image:
            safe_name = sanitize_filename(upload.filename or "ref.png")
            ext = Path(safe_name).suffix.lower() or ".png"
            raw = await upload.read()
            await upload.close()
            if not raw:
                continue
            temp_paths.append(await _save_temp_ref_bytes(raw, ext))
        if not temp_paths:
            return _openai_error(400, "请至少上传一张有效参考图片")

        catalog = await _get_catalog()
        _, model_id = _resolve_model(model, catalog, allow_video=False)
        args: dict[str, Any] = {
            "prompt": clean_prompt,
            "model": model_id,
            "aspect": _size_to_aspect(size, fallback="1:1"),
            "count": max(1, min(int(n or 1), 4)),
            "reference_images": [str(p) for p in temp_paths],
            "wait": True,
        }
        result, _ = await account_pool.call_tool_with_failover(
            "gflow_generate_image",
            args,
            pinned_profile=key_rec.get("profile") or None,
        )
        files = _extract_output_files(result)
        if not files:
            return _openai_error(502, "上游未返回可读取的输出图片", "upstream_error")

        origin = resolve_public_origin(request)
        fmt = response_format.lower()
        items: list[dict[str, Any]] = []
        for f in files:
            if fmt == "b64_json":
                b = await asyncio.to_thread(f["path"].read_bytes)
                items.append({"b64_json": base64.b64encode(b).decode("ascii"), "revised_prompt": clean_prompt})
            else:
                items.append({"url": _signed_media_url(origin, f["rel"]), "revised_prompt": clean_prompt})
        return JSONResponse({"created": int(time.time()), "data": items})
    except ValueError as exc:
        return _openai_error(400, str(exc))
    except UpstreamError as exc:
        return _openai_error(502, str(exc), "upstream_error")
    finally:
        _cleanup_temp_files(temp_paths)


def _format_chat_markdown(files: list[dict[str, Any]], origin: str, fallback_result: Any) -> str:
    if not files:
        return f"已完成生成，但未在输出目录定位到媒体文件。\n\n```json\n{json.dumps(fallback_result, ensure_ascii=False, indent=2)[:1500]}\n```"
    lines: list[str] = []
    for idx, f in enumerate(files, 1):
        url = _signed_media_url(origin, f["rel"])
        if f["kind"] == "video":
            lines.append(f"视频 {idx}：[点击预览 / 下载 {f['name']}]({url})")
        else:
            lines.append(f"![generated-{idx}]({url})")
    return "\n\n".join(lines)


@router.post("/chat/completions")
async def chat_completions(
    request: Request,
    key_rec: dict[str, Any] = Depends(require_api_key),
):
    try:
        body = await request.json()
    except Exception:
        return _openai_error(400, "请求体必须是合法 JSON")

    temp_paths: list[Path] = []
    try:
        prompt, temp_paths = await _extract_chat_prompt_and_refs(body.get("messages") or [])
        catalog = await _get_catalog()
        kind, model_id = _resolve_model(
            body.get("model"),
            catalog,
            allow_video=bool(key_rec.get("allow_video")),
        )
    except PermissionError as exc:
        _cleanup_temp_files(temp_paths)
        return _openai_error(403, str(exc), "permission_error")
    except ValueError as exc:
        _cleanup_temp_files(temp_paths)
        return _openai_error(400, str(exc))
    except UpstreamError as exc:
        _cleanup_temp_files(temp_paths)
        return _openai_error(502, str(exc), "upstream_error")

    origin = resolve_public_origin(request)
    is_stream = bool(body.get("stream", False))
    req_id = f"chatcmpl-{secrets.token_hex(12)}"
    created = int(time.time())

    async def execute_generation() -> str:
        try:
            if kind == "video":
                args: dict[str, Any] = {
                    "prompt": prompt,
                    "model": model_id,
                    "mode": "r2v" if temp_paths else "t2v",
                    "aspect": _size_to_aspect(body.get("aspect") or body.get("size"), fallback="9:16"),
                    "wait": True,
                }
                if temp_paths:
                    args["reference_images"] = [str(p) for p in temp_paths]
                if key_rec.get("default_max_credits") is not None:
                    args["max_credits"] = key_rec["default_max_credits"]
                res, _ = await account_pool.call_tool_with_failover(
                    "gflow_generate_video",
                    args,
                    pinned_profile=key_rec.get("profile") or None,
                )
            else:
                args = {
                    "prompt": prompt,
                    "model": model_id,
                    "aspect": _size_to_aspect(body.get("aspect") or body.get("size"), fallback="1:1"),
                    "count": 1,
                    "wait": True,
                }
                if temp_paths:
                    args["reference_images"] = [str(p) for p in temp_paths]
                res, _ = await account_pool.call_tool_with_failover(
                    "gflow_generate_image",
                    args,
                    pinned_profile=key_rec.get("profile") or None,
                )
            files = _extract_output_files(res)
            return _format_chat_markdown(files, origin, res)
        finally:
            _cleanup_temp_files(temp_paths)

    if not is_stream:
        try:
            md_content = await execute_generation()
        except UpstreamError as exc:
            return _openai_error(502, str(exc), "upstream_error")
        return JSONResponse(
            {
                "id": req_id,
                "object": "chat.completion",
                "created": created,
                "model": model_id,
                "choices": [
                    {
                        "index": 0,
                        "message": {"role": "assistant", "content": md_content},
                        "finish_reason": "stop",
                    }
                ],
                "usage": {"prompt_tokens": 0, "completion_tokens": 0, "total_tokens": 0},
            }
        )

    async def sse_stream():
        # 先发角色帧建立 SSE 流，长任务期间每 8 秒发送注释保活
        first_chunk = {
            "id": req_id,
            "object": "chat.completion.chunk",
            "created": created,
            "model": model_id,
            "choices": [{"index": 0, "delta": {"role": "assistant", "content": ""}, "finish_reason": None}],
        }
        yield f"data: {json.dumps(first_chunk, ensure_ascii=False)}\n\n"

        task = asyncio.create_task(execute_generation())
        try:
            while not task.done():
                try:
                    await asyncio.wait_for(asyncio.shield(task), timeout=8.0)
                except asyncio.TimeoutError:
                    yield ": keep-alive\n\n"
            content_out = task.result()
        except Exception as exc:
            content_out = f"生成失败：{exc}"

        body_chunk = {
            "id": req_id,
            "object": "chat.completion.chunk",
            "created": created,
            "model": model_id,
            "choices": [{"index": 0, "delta": {"content": content_out}, "finish_reason": None}],
        }
        end_chunk = {
            "id": req_id,
            "object": "chat.completion.chunk",
            "created": created,
            "model": model_id,
            "choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}],
        }
        yield f"data: {json.dumps(body_chunk, ensure_ascii=False)}\n\n"
        yield f"data: {json.dumps(end_chunk, ensure_ascii=False)}\n\n"
        yield "data: [DONE]\n\n"

    return StreamingResponse(
        sse_stream(),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )


@router.get("/media/{sig}/{rel:path}")
async def signed_media_file(sig: str, rel: str) -> FileResponse:
    """基于 HMAC 签名的公开媒体输出（供 New-API / 聊天客户端直接展示成图与视频）。"""
    try:
        clean_rel = validate_subpath(rel)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    if not verify_media_sig(clean_rel, sig):
        raise HTTPException(status_code=403, detail="媒体访问签名无效")
    try:
        target = media.resolve_output_file(clean_rel)
    except (ValueError, FileNotFoundError) as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    return FileResponse(target, headers={"Cache-Control": "public, max-age=86400"})
