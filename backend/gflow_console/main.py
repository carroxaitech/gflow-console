"""gflow-console FastAPI 应用入口（精简核心版 v0.4.0）。"""
from __future__ import annotations

import logging
from contextlib import asynccontextmanager

from fastapi import FastAPI, Request
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles

from . import __version__
from .config import settings
from .routers import (
    accounts,
    auth,
    connect,
    generate,
    mcp_proxy,
    media,
    openai_gateway,
    overview,
    sessions,
)
from .services.docker_api import docker_client
from .services.mcp_client import mcp_client
from .services.sessions import session_manager

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s %(levelname)s [%(name)s] %(message)s",
)
logger = logging.getLogger("gflow_console")


@asynccontextmanager
async def lifespan(_app: FastAPI):
    missing = settings.require()
    if missing:
        logger.warning("检测到缺失的必要环境变量: %s", ", ".join(missing))
    await mcp_client.startup()
    await docker_client.startup()
    await sessions.startup_proxy_client()
    await session_manager.startup()
    logger.info("gflow-console %s 启动完成", __version__)
    try:
        yield
    finally:
        await session_manager.shutdown()
        await sessions.shutdown_proxy_client()
        await docker_client.shutdown()
        await mcp_client.shutdown()
        logger.info("gflow-console 已优雅关闭")


app = FastAPI(
    title="gflow-console",
    version=__version__,
    docs_url=None,
    redoc_url=None,
    lifespan=lifespan,
)


@app.exception_handler(openai_gateway.OpenAIGatewayError)
async def openai_gateway_error_handler(
    _request: Request, exc: openai_gateway.OpenAIGatewayError
) -> JSONResponse:
    return JSONResponse(
        status_code=exc.status,
        content={"error": {"message": exc.message, "type": exc.err_type, "code": exc.code}},
    )


@app.exception_handler(Exception)
async def unhandled_exception_handler(_request: Request, exc: Exception) -> JSONResponse:
    logger.exception("未捕获的服务端异常: %s", exc)
    return JSONResponse(
        status_code=500,
        content={"detail": "服务器内部错误，请查看容器日志获取详情"},
    )


app.include_router(auth.router)
app.include_router(overview.router)
app.include_router(generate.router)
app.include_router(media.router)
app.include_router(accounts.router)
app.include_router(sessions.router)
app.include_router(connect.router)
app.include_router(openai_gateway.router)
app.include_router(mcp_proxy.router)


@app.api_route("/", methods=["GET", "HEAD"])
async def index() -> FileResponse:
    return FileResponse(
        settings.frontend_dir / "index.html",
        headers={"Cache-Control": "no-store"},
    )


if settings.frontend_dir.exists():
    app.mount(
        "/static",
        StaticFiles(directory=str(settings.frontend_dir)),
        name="static",
    )
