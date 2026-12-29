"""画布作品墙文件列表与 Range 媒体流路由。"""
from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Query
from fastapi.responses import FileResponse

from ..security import require_admin
from ..services import media

router = APIRouter(prefix="/api", tags=["media"], dependencies=[Depends(require_admin)])


@router.get("/media")
async def list_media(
    kind: str | None = Query(default=None),
    q: str | None = Query(default=None),
) -> dict[str, Any]:
    files = await media.list_output_files(kind=kind, query=q)
    return {"files": files}


@router.get("/media/file")
async def media_file(
    rel: str = Query(..., min_length=1),
    download: bool = Query(default=False),
) -> FileResponse:
    try:
        target = media.resolve_output_file(rel)
    except (ValueError, FileNotFoundError) as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    headers = {"Cache-Control": "private, max-age=300"}
    if download:
        return FileResponse(target, filename=target.name, headers=headers)
    return FileResponse(target, headers=headers)


@router.delete("/media/file")
async def delete_media_file(rel: str = Query(..., min_length=1)) -> dict[str, Any]:
    try:
        name = await media.delete_output_file(rel)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail="文件不存在或已被删除") from exc
    except OSError as exc:
        raise HTTPException(status_code=500, detail=f"删除文件失败：{exc}") from exc
    return {"ok": True, "rel": rel, "name": name}
