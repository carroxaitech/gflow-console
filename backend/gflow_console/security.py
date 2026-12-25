"""安全基础组件：管理员密码哈希、签名会话、登录限速、输入路径校验。"""
from __future__ import annotations

import base64
import hashlib
import hmac
import os
import re
import time
from pathlib import Path

from fastapi import HTTPException, Request, WebSocket

from .config import settings

COOKIE_NAME = "gflow_console_session"
_ITERATIONS = 600_000
_PROFILE_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._@+-]{0,95}$")
_EMAIL_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$")
_SAFE_FILENAME_RE = re.compile(r"[^A-Za-z0-9._-]+")


def hash_password(password: str) -> str:
    salt = os.urandom(16)
    dk = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt, _ITERATIONS)
    return "pbkdf2-sha256$%d$%s$%s" % (
        _ITERATIONS,
        base64.b64encode(salt).decode("ascii"),
        base64.b64encode(dk).decode("ascii"),
    )


def verify_password(password: str, stored: str) -> bool:
    try:
        scheme, iters, salt_b64, dk_b64 = stored.split("$", 3)
        if scheme != "pbkdf2-sha256":
            return False
        salt = base64.b64decode(salt_b64)
        expected = base64.b64decode(dk_b64)
        dk = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt, int(iters))
        return hmac.compare_digest(dk, expected)
    except Exception:
        return False


def _sign(payload: str) -> str:
    mac = hmac.new(
        settings.session_secret.encode("utf-8"),
        payload.encode("utf-8"),
        hashlib.sha256,
    )
    return base64.urlsafe_b64encode(mac.digest()).decode("ascii").rstrip("=")


def make_session_cookie() -> str:
    exp = str(int(time.time()) + settings.session_ttl_sec)
    payload = f"admin.{exp}"
    return f"{payload}.{_sign(payload)}"


def verify_session_cookie(value: str | None) -> bool:
    if not value:
        return False
    parts = value.split(".")
    if len(parts) != 3 or parts[0] != "admin":
        return False
    payload = f"{parts[0]}.{parts[1]}"
    if not hmac.compare_digest(parts[2], _sign(payload)):
        return False
    try:
        return int(parts[1]) >= int(time.time())
    except ValueError:
        return False


def is_cookie_secure(request: Request) -> bool:
    mode = settings.cookie_secure
    if mode == "true":
        return True
    if mode == "false":
        return False
    proto = request.headers.get("x-forwarded-proto", "").split(",")[0].strip().lower()
    if proto:
        return proto == "https"
    return request.url.scheme == "https"


def client_ip(request: Request) -> str:
    forwarded = request.headers.get("x-forwarded-for", "")
    if forwarded:
        return forwarded.split(",")[0].strip()
    return request.client.host if request.client else "unknown"


async def require_admin(request: Request) -> None:
    if not verify_session_cookie(request.cookies.get(COOKIE_NAME)):
        raise HTTPException(status_code=401, detail="需要管理员登录")


def is_ws_authed(websocket: WebSocket) -> bool:
    return verify_session_cookie(websocket.cookies.get(COOKIE_NAME))


def validate_profile_name(name: str) -> str:
    cleaned = (name or "").strip()
    if not _PROFILE_RE.match(cleaned) or ".." in cleaned:
        raise ValueError(
            "账号名不合法：请使用有效的 Google 邮箱或以字母/数字开头的档案名"
        )
    return cleaned


def validate_email_address(email: str) -> str:
    cleaned = (email or "").strip().lower()
    if not _EMAIL_RE.match(cleaned) or ".." in cleaned:
        raise ValueError("请输入有效的 Google 邮箱地址（例如 user@gmail.com）")
    return cleaned


def sanitize_filename(name: str) -> str:
    base = Path(name or "upload.bin").name
    cleaned = _SAFE_FILENAME_RE.sub("_", base).strip("._")
    return (cleaned or "upload.bin")[:120]


def validate_subpath(path: str) -> str:
    """校验代理或文件相对路径，阻止路径穿越。"""
    normalized = (path or "").replace("\\", "/").lstrip("/")
    segments = [seg for seg in normalized.split("/") if seg != ""]
    for seg in segments:
        if seg in (".", ".."):
            raise ValueError("非法路径片段")
    return "/".join(segments)


class LoginRateLimiter:
    """滑动窗口登录限速器（默认 10 分钟内最多 5 次失败），自动淘汰过期键。"""

    def __init__(self, max_failures: int = 5, window_sec: int = 600, max_keys: int = 2048) -> None:
        self.max_failures = max_failures
        self.window_sec = window_sec
        self.max_keys = max_keys
        self._failures: dict[str, list[float]] = {}
        self._last_prune: float = time.time()

    def _prune(self, now: float) -> None:
        if now - self._last_prune < 60 and len(self._failures) < self.max_keys:
            return
        cutoff = now - self.window_sec
        stale = [k for k, stamps in self._failures.items() if not stamps or stamps[-1] <= cutoff]
        for k in stale:
            self._failures.pop(k, None)
        if len(self._failures) > self.max_keys:
            # 极端洪泛情况下按最老时间戳淘汰
            ordered = sorted(self._failures.items(), key=lambda kv: kv[1][-1] if kv[1] else 0.0)
            for k, _ in ordered[: len(self._failures) - self.max_keys]:
                self._failures.pop(k, None)
        self._last_prune = now

    def _recent(self, key: str) -> list[float]:
        now = time.time()
        self._prune(now)
        cutoff = now - self.window_sec
        stamps = [t for t in self._failures.get(key, []) if t > cutoff]
        if stamps:
            self._failures[key] = stamps
        else:
            self._failures.pop(key, None)
        return stamps

    def allowed(self, key: str) -> bool:
        return len(self._recent(key)) < self.max_failures

    def retry_after_sec(self, key: str) -> int:
        stamps = self._recent(key)
        if len(stamps) < self.max_failures:
            return 0
        return max(1, int(self.window_sec - (time.time() - stamps[0])))

    def record_failure(self, key: str) -> None:
        stamps = self._recent(key)
        stamps.append(time.time())
        self._failures[key] = stamps

    def record_success(self, key: str) -> None:
        self._failures.pop(key, None)


rate_limiter = LoginRateLimiter()
