"""共享输出目录异步扫描与安全文件解析（服务画布作品墙与签名媒体输出）。"""
from __future__ import annotations

import asyncio
import logging
import mimetypes
import re
import secrets
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

from ..config import settings
from ..security import validate_subpath

logger = logging.getLogger(__name__)
_CN_TZ = timezone(timedelta(hours=8))

_MODEL_SLUG_ALIASES = {
    "narwhal": "nano2",
    "nano2.1": "nano2",
    "nano21": "nano2",
    "nano-2.1": "nano2",
    "harbor_seal": "nano2-lite",
    "beluga_thinking_med": "nano3",
    "nano-3": "nano3",
    "omni_1_2_flash": "omni-1.2-flash",
    "omni-1.2": "omni-1.2-flash",
    "veo_3_1_lite": "veo-lite",
    "veo_lite": "veo-lite",
}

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


async def delete_output_file(rel: str) -> str:
    target = resolve_output_file(rel)
    await asyncio.to_thread(target.unlink)
    return target.name


def _normalize_model_slug(tool: str, args: dict[str, Any], result: Any) -> str:
    raw = str(args.get("model") or "").strip()
    if not raw and isinstance(result, dict):
        params = result.get("params")
        if isinstance(params, dict):
            raw = str(params.get("model") or "").strip()
    if not raw:
        raw = "veo-lite" if "video" in tool else "nano2"
    low = raw.lower()
    if low in _MODEL_SLUG_ALIASES:
        return _MODEL_SLUG_ALIASES[low]
    slug = re.sub(r"[^a-z0-9._-]+", "-", low).strip("._-")
    return slug[:32] or ("video" if "video" in tool else "image")


def _extract_result_output_paths(result: Any) -> list[tuple[str, Path]]:
    """按出现顺序提取 result 中位于共享输出目录的真实文件 (raw_str, resolved_path)。"""
    root = settings.output_dir.resolve()
    root_posix = root.as_posix().rstrip("/") + "/"
    found: list[tuple[str, Path]] = []
    seen_paths: set[Path] = set()

    def try_add(val: str) -> None:
        cleaned = val.strip().replace("\\", "/")
        if not cleaned:
            return
        rel = ""
        if cleaned.startswith(root_posix):
            rel = cleaned[len(root_posix) :]
        elif "/data/shared-out/" in cleaned:
            rel = cleaned.split("/data/shared-out/", 1)[1]
        elif not cleaned.startswith("/") and _classify_ext(Path(cleaned).suffix) != "other":
            rel = cleaned
        if not rel:
            return
        try:
            target = resolve_output_file(rel)
        except Exception:
            return
        if target in seen_paths:
            return
        seen_paths.add(target)
        found.append((val, target))

    def walk(node: Any, depth: int = 0) -> None:
        if node is None or depth > 6:
            return
        if isinstance(node, str):
            try_add(node)
        elif isinstance(node, list):
            for item in node:
                walk(item, depth + 1)
        elif isinstance(node, dict):
            for k, v in node.items():
                if isinstance(v, str) and re.search(r"file|path|output|saved|local|video|image", str(k), re.I):
                    try_add(v)
                elif isinstance(v, (list, dict)):
                    walk(v, depth + 1)

    walk(result)
    return found


def _rewrite_paths_in_result(node: Any, path_map: dict[str, str], depth: int = 0) -> Any:
    if depth > 8 or not path_map:
        return node
    if isinstance(node, str):
        if node in path_map:
            return path_map[node]
        norm = node.replace("\\", "/")
        if norm in path_map:
            return path_map[norm]
        return node
    if isinstance(node, list):
        return [_rewrite_paths_in_result(v, path_map, depth + 1) for v in node]
    if isinstance(node, dict):
        return {k: _rewrite_paths_in_result(v, path_map, depth + 1) for k, v in node.items()}
    return node


def _rename_generated_outputs_sync(tool: str, args: dict[str, Any], result: Any) -> Any:
    if tool not in ("gflow_generate_image", "gflow_generate_video"):
        return result
    if str(args.get("out_file") or "").strip():
        return result

    items = _extract_result_output_paths(result)
    if not items:
        return result

    model_slug = _normalize_model_slug(tool, args, result)
    ts = datetime.now(_CN_TZ).strftime("%Y%m%d_%H%M%S")
    root = settings.output_dir.resolve()
    multi = len(items) > 1
    path_map: dict[str, str] = {}

    for idx, (raw_str, src) in enumerate(items, start=1):
        if src.name.lower().startswith(f"{model_slug}_"):
            continue
        ext = src.suffix.lower()
        stem_clean = re.sub(r"[^a-zA-Z0-9]", "", src.stem)
        short_id = stem_clean[:8].lower() if len(stem_clean) >= 6 else secrets.token_hex(4)
        batch_suffix = f"_{idx}" if multi else ""
        candidate = src.with_name(f"{model_slug}_{ts}_{short_id}{batch_suffix}{ext}")
        while candidate.exists():
            candidate = src.with_name(f"{model_slug}_{ts}_{short_id}_{secrets.token_hex(2)}{batch_suffix}{ext}")
        src.rename(candidate)

        old_rel = src.relative_to(root).as_posix()
        new_rel = candidate.relative_to(root).as_posix()
        old_abs = src.as_posix()
        new_abs = candidate.as_posix()
        path_map[raw_str] = raw_str.replace(old_rel, new_rel) if old_rel in raw_str else new_abs
        path_map[old_abs] = new_abs
        path_map[old_rel] = new_rel
        path_map[f"/data/shared-out/{old_rel}"] = f"/data/shared-out/{new_rel}"

    return _rewrite_paths_in_result(result, path_map)


async def rename_generated_outputs(tool: str, args: dict[str, Any], result: Any) -> Any:
    """将默认 UUID 命名的生成结果安全重命名为 <模型名>_<YYYYMMDD_HHMMSS>_<8位ID>.<原后缀>。"""
    try:
        return await asyncio.to_thread(_rename_generated_outputs_sync, tool, args, result)
    except Exception as exc:
        logger.warning("生成结果重命名跳过 tool=%s: %s", tool, exc)
        return result
