"""管理台「接入与 API」配置路由：MCP 令牌回显（仅管理员）、API Key 增删改查。"""
from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Request

from ..config import settings
from ..schemas import ApiKeyCreateBody, ApiKeyUpdateBody
from ..security import require_admin
from ..services.gateway_store import gateway_keys
from ..services.mcp_client import mcp_client

router = APIRouter(
    prefix="/api/connect",
    tags=["connect"],
    dependencies=[Depends(require_admin)],
)


def resolve_public_origin(request: Request) -> str:
    if settings.public_api_base_url:
        base = settings.public_api_base_url.rstrip("/")
        if base.endswith("/v1"):
            base = base[:-3]
        return base
    proto = request.headers.get("x-forwarded-proto", "").split(",")[0].strip() or request.url.scheme
    host = request.headers.get("x-forwarded-host", "").split(",")[0].strip() or request.headers.get("host") or request.url.netloc
    return f"{proto}://{host}".rstrip("/")


_UNOFFERED_FLOW_MODELS = {
    "veo_3_1_lite_lower_priority",
    "veo-lite-lp",
    "veo_lite_lp",
}


def _is_flow_model_usable(item: dict[str, Any]) -> bool:
    providers = item.get("providers")
    if isinstance(providers, list) and providers and "flow" not in providers:
        return False
    retires_on = item.get("retires_on")
    if isinstance(retires_on, str) and retires_on:
        from datetime import date
        try:
            if date.fromisoformat(retires_on) < date.today():
                return False
        except ValueError:
            pass
    names = [str(item.get("name") or "").lower()]
    if isinstance(item.get("aliases"), list):
        names.extend(str(a).lower() for a in item["aliases"])
    if any(n in _UNOFFERED_FLOW_MODELS for n in names):
        return False
    return True


def extract_model_ids(models_raw: Any) -> dict[str, list[dict[str, Any]]]:
    """从上游 gflow_list_models 结果中提取规范的 Flow 可用 OpenAI 渠道模型 ID 清单。"""
    image_list: list[dict[str, Any]] = []
    video_list: list[dict[str, Any]] = []
    if isinstance(models_raw, dict):
        for item in (models_raw.get("image") or {}).get("models") or []:
            if not isinstance(item, dict) or not _is_flow_model_usable(item):
                continue
            aliases = item.get("aliases") if isinstance(item.get("aliases"), list) else []
            canonical = str(aliases[0]) if aliases else str(item.get("name") or "")
            if canonical:
                image_list.append(
                    {
                        "id": canonical,
                        "upstream_name": item.get("name"),
                        "label": item.get("label") or canonical,
                        "aliases": aliases,
                        "default": bool(item.get("default")),
                        "retires_on": item.get("retires_on"),
                    }
                )
        for item in (models_raw.get("video") or {}).get("models") or []:
            if not isinstance(item, dict) or not _is_flow_model_usable(item):
                continue
            aliases = item.get("aliases") if isinstance(item.get("aliases"), list) else []
            canonical = str(aliases[0]) if aliases else str(item.get("name") or "")
            if canonical:
                video_list.append(
                    {
                        "id": canonical,
                        "upstream_name": item.get("name"),
                        "label": item.get("label") or item.get("name") or canonical,
                        "aliases": aliases,
                        "max_duration": item.get("max_duration"),
                        "retires_on": item.get("retires_on"),
                    }
                )
    return {"image": image_list, "video": video_list}


@router.get("/info")
async def connect_info(request: Request) -> dict[str, Any]:
    """聚合返回 MCP 接入参数（含真实令牌）与 OpenAI 兼容网关配置及密钥列表。"""
    origin = resolve_public_origin(request)
    models_raw: Any = None
    try:
        models_raw = await mcp_client.call_tool("gflow_list_models", {}, timeout_sec=30.0)
    except Exception:
        models_raw = None

    models_summary = extract_model_ids(models_raw)
    keys = await gateway_keys.list_keys()
    return {
        "mcp": {
            "url": f"{origin}/mcp",
            "upstream_url": settings.public_mcp_url,
            "pool_enabled": True,
            "token": settings.daemon_token,
            "serve_container": settings.serve_container,
        },
        "gateway": {
            "base_url": f"{origin}/v1",
            "origin": origin,
            "models": models_summary,
            "keys": keys,
        },
    }


@router.post("/keys")
async def create_api_key(body: ApiKeyCreateBody) -> dict[str, Any]:
    try:
        return await gateway_keys.create_key(
            name=body.name,
            profile=body.profile,
            allow_video=body.allow_video,
            default_max_credits=body.default_max_credits,
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.patch("/keys/{key_id}")
async def update_api_key(key_id: str, body: ApiKeyUpdateBody) -> dict[str, Any]:
    try:
        updated = await gateway_keys.update_key(
            key_id,
            name=body.name,
            profile=body.profile,
            allow_video=body.allow_video,
            default_max_credits=body.default_max_credits,
            clear_max_credits=body.clear_max_credits,
            enabled=body.enabled,
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    if updated is None:
        raise HTTPException(status_code=404, detail="API Key 不存在")
    return updated


@router.delete("/keys/{key_id}")
async def delete_api_key(key_id: str) -> dict[str, Any]:
    ok = await gateway_keys.delete_key(key_id)
    if not ok:
        raise HTTPException(status_code=404, detail="API Key 不存在")
    return {"ok": True, "id": key_id}
