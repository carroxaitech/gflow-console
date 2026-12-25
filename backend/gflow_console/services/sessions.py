"""一次性远程 Chrome Google 登录会话管理。"""
from __future__ import annotations

import asyncio
import logging
import os
import secrets
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from ..config import settings
from ..security import validate_email_address, validate_profile_name
from . import cli_ops
from .account_pool import account_pool
from .docker_api import docker_client, one_off_spec

logger = logging.getLogger(__name__)

_ACTIVE_STATUSES = ("starting", "running", "verifying")
_MAX_HISTORY = 20
_HISTORY_TTL_SEC = 3600


class SessionError(RuntimeError):
    pass


@dataclass
class InteractiveSession:
    sid: str
    profile: str
    kind: str = "login"  # login|open
    account: str = ""
    container_id: str = ""
    container_name: str = ""
    ip: str = ""
    status: str = "starting"  # starting|running|verifying|success|failed|cancelled|timeout
    detail: str = ""
    created_at: float = field(default_factory=time.time)
    finished_at: float | None = None

    def public(self) -> dict[str, Any]:
        return {
            "id": self.sid,
            "kind": self.kind,
            "profile": self.profile,
            "account": self.account,
            "status": self.status,
            "detail": self.detail,
            "created_at": int(self.created_at),
            "finished_at": int(self.finished_at) if self.finished_at else None,
            "vnc_path": f"/api/sessions/{self.sid}/vnc/vnc.html?autoconnect=1&resize=scale",
        }


class SessionManager:
    def __init__(self) -> None:
        self._sessions: dict[str, InteractiveSession] = {}
        self._lock = asyncio.Lock()
        self._watchers: dict[str, asyncio.Task[None]] = {}

    @staticmethod
    def _cleanup_singleton_locks_sync(
        profile: str | None = None,
        *,
        dead_hostnames: set[str] | None = None,
        alive_hostnames: set[str] | None = None,
    ) -> int:
        """清理已退出一次性容器残留的 Chrome SingletonLock，防止后续报 Profile locked。"""
        base = Path(settings.gflow_home)
        if not base.is_dir():
            return 0
        dirs = [base / f"profile_{profile}"] if profile else list(base.glob("profile_*"))
        removed = 0
        for pdir in dirs:
            lock_path = pdir / "SingletonLock"
            if not lock_path.is_symlink() and not lock_path.exists():
                continue
            target = ""
            try:
                target = os.readlink(lock_path) if lock_path.is_symlink() else ""
            except OSError:
                target = ""
            host_part = target.rsplit("-", 1)[0] if "-" in target else ""
            should_clean = False
            if dead_hostnames and host_part and host_part in dead_hostnames:
                should_clean = True
            elif alive_hostnames is not None and (not host_part or host_part not in alive_hostnames):
                should_clean = True
            if should_clean:
                for fname in ("SingletonLock", "SingletonCookie", "SingletonSocket"):
                    try:
                        (pdir / fname).unlink(missing_ok=True)
                    except OSError:
                        pass
                removed += 1
                logger.info("已清理档案 %s 残留的 Chrome SingletonLock (target=%s)", pdir.name, target)
        return removed

    async def cleanup_orphan_singleton_locks(self, profile: str | None = None) -> int:
        try:
            running = await docker_client.list_containers(all_containers=False)
            alive: set[str] = set()
            for item in running:
                cid = str(item.get("Id") or "")
                if len(cid) >= 12:
                    alive.add(cid[:12])
        except Exception:
            return 0
        return await asyncio.to_thread(
            self._cleanup_singleton_locks_sync, profile, alive_hostnames=alive
        )

    async def startup(self) -> None:
        await docker_client.cleanup_session_containers()
        await self.cleanup_orphan_singleton_locks()

    async def shutdown(self) -> None:
        for sid in list(self._sessions.keys()):
            sess = self._sessions.get(sid)
            if sess and sess.status in _ACTIVE_STATUSES:
                try:
                    await self.cancel(sid)
                except Exception:
                    pass

    def _prune_history(self) -> None:
        now = time.time()
        finished = [s for s in self._sessions.values() if s.status not in _ACTIVE_STATUSES]
        for sess in finished:
            if sess.finished_at and now - sess.finished_at > _HISTORY_TTL_SEC:
                self._sessions.pop(sess.sid, None)
        remaining = [s for s in self._sessions.values() if s.status not in _ACTIVE_STATUSES]
        if len(remaining) > _MAX_HISTORY:
            remaining.sort(key=lambda s: s.finished_at or s.created_at)
            for sess in remaining[: len(remaining) - _MAX_HISTORY]:
                self._sessions.pop(sess.sid, None)

    def _active(self) -> InteractiveSession | None:
        for sess in self._sessions.values():
            if sess.status in _ACTIVE_STATUSES:
                return sess
        return None

    def list_active(self) -> list[dict[str, Any]]:
        return [s.public() for s in self._sessions.values() if s.status in _ACTIVE_STATUSES]

    async def start_login(self, email: str) -> InteractiveSession:
        try:
            clean_email = validate_email_address(email)
        except ValueError as exc:
            raise SessionError(str(exc)) from exc

        # 启动前核对是否已有该邮箱的账号，防止打开已登录目录导致窗口秒关
        try:
            listing = await cli_ops.auth_list()
            items = listing if isinstance(listing, list) else (listing.get("profiles") or [])
            for item in items:
                if not isinstance(item, dict):
                    continue
                existing_name = str(item.get("name") or item.get("profile") or "").strip().lower()
                existing_mail = str(item.get("google_account") or item.get("email") or "").strip().lower()
                if clean_email in (existing_name, existing_mail) and item.get("cookies_present", True):
                    raise SessionError(
                        f"邮箱 {clean_email} 已在账号列表中，无需重复添加（如需重新登录请先在列表中移除该账号）"
                    )
        except SessionError:
            raise
        except Exception:
            pass

        async with self._lock:
            self._prune_history()
            if self._active() is not None:
                raise SessionError("已有正在进行中的登录会话，请先完成或取消当前会话")
            sess = InteractiveSession(
                sid=secrets.token_hex(12),
                profile=clean_email,
                account=clean_email,
            )
            self._sessions[sess.sid] = sess
        try:
            await self._launch(
                sess,
                cmd=["sh", "/opt/deploy/login-run.sh"],
                env_extra={
                    "GFLOW_PROFILE": clean_email,
                    "GFLOW_ACCOUNT": clean_email,
                },
            )
        except Exception:
            async with self._lock:
                self._sessions.pop(sess.sid, None)
            raise
        self._watchers[sess.sid] = asyncio.create_task(self._watch_login(sess))
        return sess

    async def start_open_flow(self, profile: str) -> InteractiveSession:
        """用已登录账号的保存态打开远程 Chrome 访问 Google Flow（用于一次性上传版权确认等人工操作）。"""
        try:
            safe_profile = validate_profile_name(profile)
        except ValueError as exc:
            raise SessionError(str(exc)) from exc

        async with self._lock:
            self._prune_history()
            if self._active() is not None:
                raise SessionError("已有正在进行中的远程浏览器会话，请先完成或关闭当前会话")
            sess = InteractiveSession(
                sid=secrets.token_hex(12),
                profile=safe_profile,
                kind="open",
                account=safe_profile,
                detail="正在打开 Google Flow 远程浏览器…",
            )
            self._sessions[sess.sid] = sess
        try:
            await self._launch(
                sess,
                cmd=["sh", "/opt/deploy/open-flow-run.sh"],
                env_extra={"GFLOW_PROFILE": safe_profile},
            )
        except Exception:
            async with self._lock:
                self._sessions.pop(sess.sid, None)
            raise
        self._watchers[sess.sid] = asyncio.create_task(self._watch_open(sess))
        return sess

    async def _launch(
        self, sess: InteractiveSession, cmd: list[str], env_extra: dict[str, str]
    ) -> None:
        prefix = "gflow-open" if sess.kind == "open" else "gflow-login"
        name = f"{prefix}-{sess.sid[:8]}"
        binds = [
            f"{settings.auth_host_dir}:/data",
            f"{settings.deploy_host_dir}:/opt/deploy:ro",
        ]
        spec = one_off_spec(
            image=settings.gflow_image,
            cmd=cmd,
            env=env_extra,
            binds=binds,
            labels={"gflow-console.session": sess.sid, "gflow-console.kind": sess.kind},
            tty=(sess.kind == "open"),
        )
        cid = ""
        try:
            cid = await docker_client.create_container(name, spec)
            sess.container_id = cid
            sess.container_name = name
            await docker_client.start_container(cid)
            for _ in range(30):
                await asyncio.sleep(0.5)
                try:
                    sess.ip = await docker_client.container_ip(cid, settings.docker_network)
                    break
                except Exception:
                    continue
            if not sess.ip:
                raise SessionError("会话容器启动后未能获取到 Docker 网络 IP")
            sess.status = "running"
        except Exception:
            if cid:
                await docker_client.stop_container(cid, timeout_sec=5)
                await docker_client.remove_container(cid)
            raise

    def get(self, sid: str) -> InteractiveSession:
        sess = self._sessions.get(sid)
        if sess is None:
            raise SessionError("会话不存在或已过期")
        return sess

    async def cancel(self, sid: str) -> InteractiveSession:
        async with self._lock:
            sess = self.get(sid)
            if sess.status not in _ACTIVE_STATUSES:
                return sess
            sess.status = "cancelled"
            sess.detail = "已取消"
            sess.finished_at = time.time()
            task = self._watchers.pop(sid, None)
            cid = sess.container_id
        if task:
            task.cancel()
        if cid:
            await docker_client.stop_container(cid, timeout_sec=8)
            await docker_client.remove_container(cid)
            await asyncio.to_thread(
                self._cleanup_singleton_locks_sync,
                sess.profile,
                dead_hostnames={cid[:12]},
            )
        return sess

    async def _wait_exit(self, sess: InteractiveSession, timeout_sec: int) -> int | None:
        deadline = time.time() + timeout_sec
        while time.time() < deadline:
            if sess.status == "cancelled":
                return None
            try:
                info = await docker_client.inspect_container(sess.container_id)
            except Exception:
                await asyncio.sleep(2)
                continue
            state = info.get("State") or {}
            if not state.get("Running"):
                code = state.get("ExitCode")
                return int(code) if isinstance(code, int) else 1
            await asyncio.sleep(2)
        return None

    async def _finish(self, sess: InteractiveSession, status: str, detail: str) -> None:
        if sess.status == "cancelled":
            return
        sess.status = status
        sess.finished_at = time.time()
        self._watchers.pop(sess.sid, None)
        if sess.container_id:
            if status in ("failed", "timeout"):
                logs = await docker_client.container_logs(sess.container_id)
                if logs:
                    last_line = next(
                        (ln.strip() for ln in reversed(logs.splitlines()) if ln.strip()),
                        "",
                    )
                    if last_line:
                        detail = f"{detail} | 容器日志: {last_line[:240]}"
            await docker_client.stop_container(sess.container_id, timeout_sec=8)
            await docker_client.remove_container(sess.container_id)
            await asyncio.to_thread(
                self._cleanup_singleton_locks_sync,
                sess.profile,
                dead_hostnames={sess.container_id[:12]},
            )
        sess.detail = detail[:900]
        if status == "success":
            await account_pool.set_enabled(sess.profile, True)
            cli_ops.invalidate_profiles_cache()

    async def _watch_login(self, sess: InteractiveSession) -> None:
        try:
            code = await self._wait_exit(sess, settings.login_timeout_sec + 120)
            if sess.status == "cancelled":
                return
            if code is None:
                await self._finish(sess, "timeout", "登录窗口已超时自动关闭")
                return
            if code != 0:
                note = "登录进程异常退出"
                if code == 38:
                    note = "实际登录的 Google 账号与预期邮箱不一致"
                await self._finish(sess, "failed", f"{note}（exit {code}）")
                return
            sess.status = "verifying"
            sess.detail = "远程浏览器已关闭，正在复验 Google Flow 登录态…"
            status = await cli_ops.auth_status(sess.profile)
            st_val = str(status.get("status", "")).lower() if isinstance(status, dict) else ""
            ok = isinstance(status, dict) and st_val not in (
                "fail",
                "error",
                "unauthenticated",
                "expired",
                "invalid",
            )
            if ok:
                await self._finish(sess, "success", "Google 登录完成且档案验证通过")
            else:
                await self._finish(
                    sess,
                    "failed",
                    f"登录窗口已关闭，但档案状态复验未通过（{st_val or 'unknown'}）",
                )
        except asyncio.CancelledError:
            return
        except Exception as exc:
            await self._finish(sess, "failed", str(exc)[:300])

    async def _watch_open(self, sess: InteractiveSession) -> None:
        try:
            code = await self._wait_exit(sess, settings.login_timeout_sec + 120)
            if sess.status == "cancelled":
                return
            if code is None:
                await self._finish(sess, "timeout", "远程浏览器会话已超时自动关闭")
                return
            if code != 0:
                await self._finish(sess, "failed", f"远程 Flow 浏览器异常退出（exit {code}）")
                return
            await self._finish(sess, "success", "远程 Flow 窗口已关闭，可继续使用该账号")
        except asyncio.CancelledError:
            return
        except Exception as exc:
            await self._finish(sess, "failed", str(exc)[:300])


session_manager = SessionManager()
