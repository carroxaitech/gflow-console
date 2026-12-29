"""创作画布调用与参考图上传管理路由（支持一键将已有成图转为参考图）。"""
from __future__ import annotations

import asyncio
import logging
import mimetypes
import secrets
import shutil
from pathlib import Path
from typing import Any

from fastapi import APIRouter, Depends, File, HTTPException, UploadFile
from fastapi.responses import FileResponse

from ..config import settings
from ..schemas import McpCallBody, OutputRefBody
from ..security import require_admin, sanitize_filename
from ..services import media
from ..services.account_pool import account_pool
from ..services.mcp_client import UpstreamError, mcp_client

logger = logging.getLogger(__name__)
router = APIRouter(prefix="/api", tags=["generate"], dependencies=[Depends(require_admin)])

_ALLOWED_IMAGE_EXTS = {".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp", ".avif"}
_CHUNK_SIZE = 64 * 1024


async def _tool_accepts_profile(tool_name: str) -> bool:
    try:
        tools_res = await mcp_client.list_tools()
        for t in tools_res.get("tools") or []:
            if isinstance(t, dict) and t.get("name") == tool_name:
                props = (t.get("inputSchema") or {}).get("properties") or {}
                return "profile" in props
    except Exception:
        pass
    return tool_name in ("gflow_generate_image", "gflow_generate_video")


@router.post("/mcp/call")
async def mcp_call(body: McpCallBody) -> Any:
    args = dict(body.arguments or {})

    async def _invoke(call_args: dict[str, Any]) -> Any:
        use_pool = (
            await _tool_accepts_profile(body.tool)
            and call_args.get("provider") != "gemini"
            and not call_args.get("all_profiles")
        )
        if use_pool:
            pool_args = dict(call_args)
            pinned = str(pool_args.pop("profile", "") or "").strip()
            if pinned.lower() == "default":
                pinned = ""
            result, _used_profile = await account_pool.call_tool_with_failover(
                body.tool, pool_args, pinned_profile=pinned or None
            )
            return result
        res = await mcp_client.call_tool(body.tool, call_args)
        return await media.rename_generated_outputs(body.tool, call_args, res)

    try:
        return await _invoke(args)
    except UpstreamError as exc:
        # 新版 Flow 对 Veo / 部分账号不渲染时长控件，若误带 duration 且零扣费报错则自动去掉 duration 重试一次
        if (
            body.tool == "gflow_generate_video"
            and args.get("duration") is not None
            and "renders no duration control" in str(exc).lower()
        ):
            logger.warning(
                "gflow_generate_video 当前模型/账号不支持自定义时长(%s)，自动移除 duration 重试",
                args.get("duration"),
            )
            retry_args = dict(args)
            retry_args.pop("duration", None)
            try:
                return await _invoke(retry_args)
            except UpstreamError as exc2:
                exc = exc2
        status = 502 if exc.status is None or exc.status >= 500 else exc.status
        logger.warning("mcp_call 失败 tool=%s status=%s: %s", body.tool, status, exc)
        raise HTTPException(status_code=status, detail=str(exc)) from exc


@router.post("/uploads")
async def upload_file(file: UploadFile = File(...)) -> dict[str, Any]:
    safe_name = sanitize_filename(file.filename or "upload.png")
    ext = Path(safe_name).suffix.lower()
    if ext not in _ALLOWED_IMAGE_EXTS:
        raise HTTPException(
            status_code=400,
            detail=f"不支持的图片格式（{ext or '无后缀'}），仅允许 PNG / JPG / WebP / GIF / BMP / AVIF",
        )

    await asyncio.to_thread(settings.input_dir.mkdir, parents=True, exist_ok=True)
    stored_name = f"{secrets.token_hex(6)}_{safe_name}"
    target = settings.input_dir / stored_name

    total = 0
    try:
        with target.open("wb") as fh:
            while True:
                chunk = await file.read(_CHUNK_SIZE)
                if not chunk:
                    break
                total += len(chunk)
                if total > settings.max_upload_bytes:
                    raise HTTPException(
                        status_code=413,
                        detail=f"文件超过大小限制（最大 {settings.max_upload_bytes // (1024 * 1024)} MB）",
                    )
                await asyncio.to_thread(fh.write, chunk)
    except HTTPException:
        try:
            target.unlink(missing_ok=True)
        except OSError:
            pass
        raise
    finally:
        await file.close()

    if total == 0:
        try:
            target.unlink(missing_ok=True)
        except OSError:
            pass
        raise HTTPException(status_code=400, detail="上传文件为空")

    mime, _ = mimetypes.guess_type(stored_name)
    return {
        "stored": stored_name,
        "name": safe_name,
        "path": str(target),
        "url": f"/api/uploads/{stored_name}",
        "bytes": total,
        "mime": mime or "application/octet-stream",
    }


@router.post("/uploads/from-output")
async def upload_from_output(body: OutputRefBody) -> dict[str, Any]:
    """将共享输出目录中的历史成图复制到参考图输入目录，方便画布一键垫图二创。"""
    try:
        src = media.resolve_output_file(body.rel)
    except (ValueError, FileNotFoundError) as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    if src.suffix.lower() not in _ALLOWED_IMAGE_EXTS:
        raise HTTPException(status_code=400, detail="仅支持将图片文件作为参考图")

    await asyncio.to_thread(settings.input_dir.mkdir, parents=True, exist_ok=True)
    safe_name = sanitize_filename(src.name)
    stored_name = f"{secrets.token_hex(6)}_{safe_name}"
    dst = settings.input_dir / stored_name
    await asyncio.to_thread(shutil.copy2, src, dst)
    stat = await asyncio.to_thread(dst.stat)
    mime, _ = mimetypes.guess_type(stored_name)
    return {
        "stored": stored_name,
        "name": safe_name,
        "path": str(dst),
        "url": f"/api/uploads/{stored_name}",
        "bytes": stat.st_size,
        "mime": mime or "application/octet-stream",
    }


@router.get("/uploads/{stored_name}")
async def get_uploaded_file(stored_name: str) -> FileResponse:
    try:
        target = media.resolve_input_file(stored_name)
    except (ValueError, FileNotFoundError) as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    return FileResponse(target, headers={"Cache-Control": "private, max-age=3600"})


@router.delete("/uploads/{stored_name}")
async def delete_uploaded_file(stored_name: str) -> dict[str, Any]:
    try:
        target = media.resolve_input_file(stored_name)
    except (ValueError, FileNotFoundError) as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    await asyncio.to_thread(target.unlink, True)
    return {"ok": True, "stored": stored_name}
