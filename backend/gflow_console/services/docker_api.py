"""基于 Unix Domain Socket 的精简 Docker Engine API 客户端。

仅暴露管理台所需的最小接口集合：一次性登录/确认容器的生命周期管理、
残留容器回收与上游 gflow serve 容器状态检查及重启。
"""
from __future__ import annotations

import json
import logging
from typing import Any
from urllib.parse import quote

import httpx

from ..config import settings

logger = logging.getLogger(__name__)


class DockerError(RuntimeError):
    pass


class DockerClient:
    """复用 UDS 连接的轻量 Docker API 客户端。"""

    def __init__(self) -> None:
        self._client: httpx.AsyncClient | None = None

    def _ensure_client(self) -> httpx.AsyncClient:
        if self._client is None or self._client.is_closed:
            transport = httpx.AsyncHTTPTransport(uds=settings.docker_sock)
            self._client = httpx.AsyncClient(
                transport=transport,
                base_url="http://docker",
                timeout=httpx.Timeout(60.0, connect=10.0),
            )
        return self._client

    async def startup(self) -> None:
        self._ensure_client()

    async def shutdown(self) -> None:
        if self._client is not None and not self._client.is_closed:
            await self._client.aclose()
        self._client = None

    async def _request(
        self,
        method: str,
        path: str,
        body: Any = None,
        params: dict[str, Any] | None = None,
    ) -> Any:
        try:
            client = self._ensure_client()
            resp = await client.request(method, path, json=body, params=params)
        except Exception as exc:
            raise DockerError(f"无法连接 Docker Socket: {exc}") from exc
        if resp.status_code >= 400:
            raise DockerError(
                f"Docker API {method} {path} 返回 {resp.status_code}: {resp.text[:500]}"
            )
        if not resp.content:
            return {}
        try:
            return resp.json()
        except Exception:
            return {"raw": resp.text[:500]}

    async def create_container(self, name: str, spec: dict[str, Any]) -> str:
        data = await self._request("POST", "/containers/create", body=spec, params={"name": name})
        cid = data.get("Id") or data.get("id")
        if not cid:
            raise DockerError(f"创建容器失败: {data}")
        return str(cid)

    async def start_container(self, cid: str) -> None:
        await self._request("POST", f"/containers/{quote(cid, safe='')}/start")

    async def inspect_container(self, cid: str) -> dict[str, Any]:
        data = await self._request("GET", f"/containers/{quote(cid, safe='')}/json")
        return data if isinstance(data, dict) else {}

    async def stop_container(self, cid: str, timeout_sec: int = 10) -> None:
        try:
            await self._request(
                "POST",
                f"/containers/{quote(cid, safe='')}/stop",
                params={"t": timeout_sec},
            )
        except DockerError:
            pass

    async def remove_container(self, cid: str) -> None:
        try:
            await self._request(
                "DELETE",
                f"/containers/{quote(cid, safe='')}",
                params={"force": "true"},
            )
        except DockerError:
            pass

    async def restart_container(self, cid: str) -> None:
        await self._request(
            "POST",
            f"/containers/{quote(cid, safe='')}/restart",
            params={"t": 15},
        )

    async def list_containers(
        self,
        *,
        all_containers: bool = True,
        label_filters: list[str] | None = None,
    ) -> list[dict[str, Any]]:
        params: dict[str, Any] = {"all": "1" if all_containers else "0"}
        if label_filters:
            params["filters"] = json.dumps({"label": label_filters})
        data = await self._request("GET", "/containers/json", params=params)
        return data if isinstance(data, list) else []

    async def cleanup_session_containers(self) -> int:
        """清理上次运行遗留的 gflow-console 一次性会话容器。"""
        try:
            containers = await self.list_containers(
                all_containers=True,
                label_filters=["gflow-console.session"],
            )
        except DockerError as exc:
            logger.warning("启动清理残留会话容器失败（跳过）: %s", exc)
            return 0
        removed = 0
        for item in containers:
            cid = item.get("Id")
            if not cid:
                continue
            await self.stop_container(cid, timeout_sec=5)
            await self.remove_container(cid)
            removed += 1
        if removed:
            logger.info("已自动回收 %d 个遗留的交互会话容器", removed)
        return removed

    async def container_logs(self, cid: str, tail: int = 40) -> str:
        try:
            client = self._ensure_client()
            resp = await client.get(
                f"/containers/{quote(cid, safe='')}/logs",
                params={"stdout": 1, "stderr": 1, "tail": tail},
            )
            raw = resp.content
            if not raw:
                return ""
            # 剥离 Docker 非 TTY 日志的 8 字节多路复用帧头
            if len(raw) >= 8 and raw[0] in (1, 2) and raw[1:4] == b"\x00\x00\x00":
                parts: list[str] = []
                idx = 0
                while idx + 8 <= len(raw):
                    size = int.from_bytes(raw[idx + 4 : idx + 8], "big")
                    chunk = raw[idx + 8 : idx + 8 + size]
                    parts.append(chunk.decode("utf-8", "replace"))
                    if len(chunk) < size:
                        break
                    idx += 8 + size
                text = "".join(parts)
            else:
                text = raw.decode("utf-8", "replace")
            return text.strip()[-1500:]
        except Exception:
            return ""

    async def container_ip(self, cid: str, network: str) -> str:
        info = await self.inspect_container(cid)
        networks = (info.get("NetworkSettings") or {}).get("Networks") or {}
        entry = networks.get(network) or {}
        ip = entry.get("IPAddress")
        if not ip and networks:
            for net_info in networks.values():
                if isinstance(net_info, dict) and net_info.get("IPAddress"):
                    ip = net_info["IPAddress"]
                    break
        if not ip:
            raise DockerError("容器尚未分配到网络 IP")
        return str(ip)


def one_off_spec(
    *,
    image: str,
    cmd: list[str],
    env: dict[str, str],
    binds: list[str],
    labels: dict[str, str],
    tty: bool = False,
) -> dict[str, Any]:
    """构造一次性登录/确认容器配置（非 root + Chrome 沙箱所需能力）。"""
    env_merged = dict(env)
    env_merged.setdefault("HOME", "/tmp")
    spec: dict[str, Any] = {
        "Image": image,
        "Cmd": cmd,
        "Env": [f"{k}={v}" for k, v in env_merged.items()],
        "Labels": labels,
        "User": "1001:1001",
        "ExposedPorts": {"6080/tcp": {}, "6081/tcp": {}},
        "HostConfig": {
            "Binds": binds,
            "NetworkMode": settings.docker_network,
            "AutoRemove": False,
            "CapAdd": ["SYS_ADMIN"],
            "SecurityOpt": ["seccomp=unconfined", "apparmor=unconfined"],
            "ShmSize": 1024 * 1024 * 1024,
        },
    }
    if tty:
        spec["Tty"] = True
        spec["OpenStdin"] = True
        # gflow auth open 通过捕获 KeyboardInterrupt (SIGINT) 优雅关闭 Chrome 并释放档案锁
        spec["StopSignal"] = "SIGINT"
    return spec


docker_client = DockerClient()
