"""运行时配置，统一从环境变量加载。"""
from __future__ import annotations

import os
from pathlib import Path


def _get(name: str, default: str = "") -> str:
    return os.environ.get(name, default).strip()


def _get_int(name: str, default: int, minimum: int = 1) -> int:
    raw = _get(name, str(default))
    try:
        val = int(raw)
    except ValueError:
        return default
    return max(minimum, val)


def _get_float(name: str, default: float, minimum: float = 1.0) -> float:
    raw = _get(name, str(default))
    try:
        val = float(raw)
    except ValueError:
        return default
    return max(minimum, val)


class Settings:
    """管理台运行时配置（单实例）。"""

    def __init__(self) -> None:
        self.upstream_mcp_url = _get(
            "UPSTREAM_MCP_URL", "http://gflow-app-serve-1:8000/mcp"
        )
        self.daemon_token = _get("GFLOW_CLI_DAEMON_TOKEN")
        self.admin_password_hash = _get("ADMIN_PASSWORD_HASH")
        self.session_secret = _get("SESSION_SECRET")
        self.session_ttl_sec = _get_int("SESSION_TTL_SEC", 43200, minimum=300)
        # auto: HTTPS / X-Forwarded-Proto=https 时自动启用 Secure；true/false 可显式强制
        self.cookie_secure = _get("COOKIE_SECURE", "auto").lower()

        self.gflow_home = _get("GFLOW_CLI_HOME", "/data/gflow")
        self.console_state_dir = Path(_get("CONSOLE_STATE_DIR", "/data/console-state"))
        self.output_dir = Path(_get("OUTPUT_DIR", "/data/shared-out"))
        self.input_dir = Path(_get("INPUT_DIR", "/data/shared-in"))
        self.public_mcp_url = _get("PUBLIC_MCP_URL", "")
        self.public_api_base_url = _get("PUBLIC_API_BASE_URL", "")
        self.frontend_dir = Path(
            _get("FRONTEND_DIR", str(Path(__file__).resolve().parents[2] / "frontend"))
        )

        # 宿主机路径，仅用于创建一次性登录/确认容器时的 bind mount
        self.auth_host_dir = _get("GFLOW_AUTH_HOST_DIR", "/data/gflow-app/auth")
        self.deploy_host_dir = _get("GFLOW_DEPLOY_HOST_DIR", "/data/gflow-console/deploy")
        self.shared_in_host_dir = _get("SHARED_IN_HOST_DIR", "/data/gflow-app/shared-in")

        self.gflow_image = _get("GFLOW_IMAGE", "gflow-cli:local")
        self.serve_container = _get("GFLOW_SERVE_CONTAINER", "gflow-app-serve-1")
        self.docker_network = _get("DOCKER_NETWORK", "gflow-app_default")
        self.docker_sock = _get("DOCKER_SOCK", "/var/run/docker.sock")

        self.tool_timeout_sec = _get_float("TOOL_TIMEOUT_SEC", 1800.0, minimum=10.0)
        self.login_timeout_sec = _get_int("LOGIN_TIMEOUT_SEC", 600, minimum=60)
        self.max_upload_bytes = _get_int("MAX_UPLOAD_MB", 32, minimum=1) * 1024 * 1024
        self.tools_cache_ttl_sec = _get_int("TOOLS_CACHE_TTL_SEC", 300, minimum=10)
        self.profiles_cache_ttl_sec = _get_int("PROFILES_CACHE_TTL_SEC", 20, minimum=5)
        self.credits_cache_ttl_sec = _get_int("CREDITS_CACHE_TTL_SEC", 120, minimum=15)

    def require(self) -> list[str]:
        missing: list[str] = []
        if not self.daemon_token:
            missing.append("GFLOW_CLI_DAEMON_TOKEN")
        if not self.admin_password_hash:
            missing.append("ADMIN_PASSWORD_HASH")
        if not self.session_secret:
            missing.append("SESSION_SECRET")
        return missing


settings = Settings()
