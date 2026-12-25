"""共享输出目录异步扫描与安全文件解析（服务画布作品墙与签名媒体输出）。"""
from __future__ import annotations

import asyncio
import mimetypes
from pathlib import Path
from typing import Any

from ..config import settings
from ..security import validate_subpath

_IMAGE_EXTS = {".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp", ".avif"}
_VIDEO_EXTS = {".mp4", ".mov", ".webm", ".m4v", ".mkv"}


def _classify_ext(ext: str) -> str:
    lower = ext.lower()
    if lower in _IMAGE_EXTS:
        return "image"
    if lower in _VIDEO_EXTS:
        return "video"
    return "other"


def _scan_output_files_sync(limit: int = 200) -> list[dict[str, Any]]:
    root = settings.output_dir
    if not root.exists():
        return []
    out: list[dict[str, Any]] = []
    for path in root.rglob("*"):
        if not path.is_file():
            continue
        try:
            stat = path.stat()
        except OSError:
            continue
        ext = path.suffix.lower()
        kind = _classify_ext(ext)
        if kind == "other":
            continue
        mime, _ = mimetypes.guess_type(path.name)
        out.append(
            {
                "name": path.name,
                "rel": path.relative_to(root).as_posix(),
                "kind": kind,
                "ext": ext.lstrip("."),
                "mime": mime or "application/octet-stream",
                "bytes": stat.st_size,
                "mtime": int(stat.st_mtime),
            }
        )
    out.sort(key=lambda row: row["mtime"], reverse=True)
    return out[:limit]


async def list_output_files(
    *,
    kind: str | None = None,
    query: str | None = None,
    limit: int = 200,
) -> list[dict[str, Any]]:
    files = await asyncio.to_thread(_scan_output_files_sync, limit)
    if kind in ("image", "video"):
        files = [f for f in files if f["kind"] == kind]
    if query:
        q = query.strip().lower()
        if q:
            files = [f for f in files if q in f["name"].lower() or q in f["rel"].lower()]
    return files


def resolve_output_file(rel: str) -> Path:
    clean_rel = validate_subpath(rel)
    if not clean_rel:
        raise ValueError("文件路径不能为空")
    root = settings.output_dir.resolve()
    target = (root / clean_rel).resolve()
    if root not in target.parents:
        raise ValueError("路径越界，拒绝访问")
    if not target.is_file():
        raise FileNotFoundError(clean_rel)
    return target


def resolve_input_file(stored_name: str) -> Path:
    clean_name = validate_subpath(stored_name)
    if not clean_name or "/" in clean_name:
        raise ValueError("非法上传文件名")
    root = settings.input_dir.resolve()
    target = (root / clean_name).resolve()
    if target.parent != root:
        raise ValueError("路径越界，拒绝访问")
    if not target.is_file():
        raise FileNotFoundError(clean_name)
    return target
