"""请求/响应 Pydantic 模型（v0.5.0 多账号开关轮询 + 邮箱直建版）。"""
from __future__ import annotations

from typing import Any

from pydantic import BaseModel, Field


class LoginBody(BaseModel):
    password: str = Field(..., min_length=1)


class McpCallBody(BaseModel):
    tool: str = Field(..., min_length=1, max_length=128)
    arguments: dict[str, Any] = Field(default_factory=dict)


class ProfileToggleBody(BaseModel):
    enabled: bool


class RestartBody(BaseModel):
    confirm: bool = False


class LoginSessionBody(BaseModel):
    email: str = Field(default="", max_length=128)
    profile: str = Field(default="", max_length=128)
    account: str = Field(default="", max_length=128)


class OpenFlowSessionBody(BaseModel):
    profile: str = Field(..., min_length=1, max_length=128)


class OutputRefBody(BaseModel):
    rel: str = Field(..., min_length=1, max_length=512)


class ApiKeyCreateBody(BaseModel):
    name: str = Field(..., min_length=1, max_length=64)
    profile: str = Field(default="", max_length=128)
    allow_video: bool = False
    default_max_credits: int | None = Field(default=None, ge=0, le=100000)


class ApiKeyUpdateBody(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=64)
    profile: str | None = Field(default=None, max_length=128)
    allow_video: bool | None = None
    default_max_credits: int | None = Field(default=None, ge=0, le=100000)
    clear_max_credits: bool = False
    enabled: bool | None = None
