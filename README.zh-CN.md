# gflow-console

[English](README.md) | **简体中文**

**[ffroliva/gflow-cli](https://github.com/ffroliva/gflow-cli)**（Google Flow MCP 服务，支持 Veo 3.1 / Omni 视频生成与 Nano Banana 图片生成）的轻量级、非侵入式 Web 管理台、多账号轮询池与 OpenAI / New-API 兼容网关。

> **零修改上游源码。** `gflow-console` 与已部署的 `gflow serve` 并行运行，仅通过上游 MCP Streamable HTTP 接口、共享 Docker 目录及一次性 Chrome 容器完成对接。
>
> **已验证上游版本：** `gflow-cli == 0.122.0`（多架构中立，原生支持 ARM64 与 x86_64）。

---

## 架构拓扑

```text
浏览器 / CLI MCP 客户端 / New-API 与 OpenAI SDK
                         │
              HTTPS + WebSocket (Nginx)
                         │
                         ▼
         ┌───────────────────────────────┐
         │   gflow-console (:8010)       │
         │  • Web 管理台（4 大核心页）    │
         │  • 智能轮询 /mcp 代理端点      │
         │  • OpenAI /v1 兼容网关        │
         │  • noVNC 远程浏览器代理        │
         └──────┬────────────────┬───────┘
                │                │
    MCP HTTP    │                │ Docker Socket（一次性容器，用于
  (:8000/mcp)   │                │ 远程 Chrome 登录与上传确认）
                ▼                ▼
   ┌────────────────────┐   ┌──────────────────────────┐
   │  gflow serve       │   │ gflow-login-* /          │
   │  (上游服务 :8000)   │   │ gflow-open-* (noVNC+Xvfb)│
   └─────────┬──────────┘   └─────────────┬────────────┘
             └───────────┬────────────────┘
                         ▼
       共享卷：/data（账号档案）、/data/shared-in、/data/shared-out
```

---

## 核心能力

1. **账号与模型**
   - 直接输入 Google 邮箱即可在弹窗内启动远程 Chrome 完成登录（内置 noVNC、Noto 中文字体/Emoji、剪贴板粘贴助手）。密码与二次验证均直接提交给 Google，管理台不经手任何 Google 凭证。
   - 每个账号支持独立启停开关与 **Round-Robin 自动轮询**。
   - **`429` / 空额自动故障转移**：遇到限流或积分耗尽时先对当前账号重试 1 次，仍失败则自动关闭该账号并记录原因，同时无缝切换至下一个可用账号，不向终端调用方直接报错。
   - 支持按需启动远程 Flow 浏览器（`gflow auth open`），完成 Google Flow 每账号一次性的图片上传版权确认。
   - 实时展示全部账号 Flow 积分余额与可用图片/视频模型清单。
2. **MCP 接入**
   - 内置智能轮询 MCP 代理端点（`POST /mcp`），沿用同一把 Bearer Token。
   - 一键生成并复制含真实 Key 的添加命令，覆盖 **Claude Code**、**Codex CLI**、**Gemini CLI**、**Cursor / Antigravity / 通用 Streamable HTTP MCP** 与 **cURL**。
3. **创作画布**
   - 基于上游 MCP 实时 JSON Schema 动态构建图片（`gflow_generate_image`）与视频（`gflow_generate_video`）参数表单。
   - 自动联动视频模式（`t2v` / `i2v` / `r2v`）互斥图片字段与模型时长选项；支持拖拽上传参考图、内置历史作品墙预览/下载与一键「设为参考图」二创。
4. **API 网关（OpenAI / New-API 兼容 `/v1`）**
   - 签发可独立管理的 `sk-gflow-...` API Key，支持绑定指定账号或自动轮询、视频权限开关、单次积分上限保护。
   - 兼容 `GET /v1/models`、`POST /v1/images/generations`、`POST /v1/images/edits`、`POST /v1/chat/completions`（含 SSE 流式返回 Markdown 图片链接）。

---

## 如何对接上游 `gflow-cli`

### 第一步：准备上游 `gflow serve` 服务

`gflow-console` 需要与上游 `gflow serve` 容器运行在同一台宿主机和同一个 Docker 网络中。可使用本仓库附带的 [`deploy/Dockerfile.gflow`](deploy/Dockerfile.gflow) 构建上游镜像（已内置 Chrome、Xvfb、x11vnc、noVNC、Noto CJK 字体及剪贴板同步工具）。

请确保上游 `gflow serve` 容器挂载了共享输入/输出目录，并配置以下两个环境变量，以便管理台传递参考图并读取生成结果：

```yaml
services:
  serve:
    image: gflow-cli:local
    container_name: gflow-app-serve-1
    user: "1001:1001"
    cap_add:
      - SYS_ADMIN
    security_opt:
      - seccomp=unconfined
      - apparmor=unconfined
    shm_size: "1gb"
    environment:
      HOME: /tmp
      GFLOW_CLI_HOME: /data/gflow
      GFLOW_CLI_DAEMON_TOKEN: "${GFLOW_CLI_DAEMON_TOKEN}"
      GFLOW_CLI_OUTPUT_DIR: /data/shared-out
      GFLOW_CLI_MCP_INPUT_DIRS: /data/shared-in
    volumes:
      - /data/gflow-app/auth:/data
      - /data/gflow-app/shared-in:/data/shared-in
      - /data/gflow-app/shared-out:/data/shared-out
    ports:
      - "127.0.0.1:8000:8000"
```

> **Ubuntu 24.04 Chrome 沙箱提示：** 因容器内以非 root（`1001:1001`）启动 Chrome，若宿主机默认限制非特权 userns，请执行 `sysctl -w kernel.apparmor_restrict_unprivileged_userns=0` 并写入 `/etc/sysctl.d/99-gflow-apparmor-userns.conf` 持久化。

### 第二步：配置并启动 `gflow-console`

1. 复制环境变量模板：
   ```sh
   cp .env.example .env
   ```
2. 填写 `.env` 必填项：
   - `GFLOW_CLI_DAEMON_TOKEN`：**必须与上游 `gflow serve` 的令牌完全一致**。
   - `ADMIN_PASSWORD_HASH`：运行 `python3 scripts/gen_admin_hash.py` 生成（因 Docker Compose 会对 `.env` 中的 `$` 做变量插值，**需把每个 `$` 双写为 `$$`**）。
   - `SESSION_SECRET`：随机 32 字节以上十六进制密钥（`openssl rand -hex 32`）。
   - `DOCKER_GID`：宿主机 docker 组 GID（`stat -c %g /var/run/docker.sock`），供非 root 容器访问 Docker socket。
   - 按实际部署路径核对 `UPSTREAM_MCP_URL`、`DOCKER_NETWORK`、`GFLOW_AUTH_HOST_DIR`、`GFLOW_DEPLOY_HOST_DIR`、`SHARED_IN_HOST_DIR`、`SHARED_OUT_HOST_DIR`。
3. 构建、启动并执行冒烟验证：
   ```sh
   docker compose build
   docker compose up -d
   CONSOLE_URL=http://127.0.0.1:8010 sh scripts/smoke.sh
   ```

### 第三步：配置 Nginx 反向代理

管理台默认仅监听 `127.0.0.1:8010`，请在前置反向代理配置 HTTPS。务必开启 **WebSocket 升级头**（供内嵌 noVNC 使用）并拉长读写超时（供图片/视频生成等待）：

```nginx
map $http_upgrade $connection_upgrade {
    default upgrade;
    ''      close;
}

server {
    listen 443 ssl http2;
    server_name console.example.com;

    client_max_body_size 50m;

    location / {
        proxy_pass http://127.0.0.1:8010;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $connection_upgrade;
        proxy_read_timeout 1800s;
        proxy_send_timeout 1800s;
        proxy_buffering off;
    }
}
```

### 第四步：客户端接入

- **各 CLI 接入 MCP（Claude Code / Codex / Gemini / Cursor）**
  - 地址填 `https://console.example.com/mcp`，鉴权头为 `Authorization: Bearer <GFLOW_CLI_DAEMON_TOKEN>`。
  - 经由管理台 `/mcp` 代理后即可自动享受多账号轮询与 `429`/空额自动切号。登录管理台后在 **「MCP 接入」** 页可直接一键复制完整命令行。
- **New-API / OpenAI 客户端接入**
  - 在管理台 **「API 网关」** 页创建 `sk-gflow-...` 密钥。
  - **New-API 渠道代理地址**：填 `https://console.example.com`（不带 `/v1`）。
  - **OpenAI SDK / Cherry Studio / ChatBox Base URL**：填 `https://console.example.com/v1`。
  - **模型列表**：直接在页面复制逗号分隔的模型 ID（如 `nano2,nano2-lite,nano3`）。

---

## 环境变量说明

| 变量名 | 必填 | 默认值 | 说明 |
|---|---|---|---|
| `GFLOW_CLI_DAEMON_TOKEN` | 是 | — | 与上游 `gflow serve` 对齐的共享 Bearer 令牌 |
| `ADMIN_PASSWORD_HASH` | 是 | — | PBKDF2-SHA256 管理员密码哈希（`.env` 中 `$` 需双写为 `$$`） |
| `SESSION_SECRET` | 是 | — | 管理员会话 Cookie HMAC 签名密钥 |
| `UPSTREAM_MCP_URL` | 否 | `http://gflow-app-serve-1:8000/mcp` | Docker 内网上游 `gflow serve` MCP 地址 |
| `PUBLIC_MCP_URL` | 否 | `https://<host>/mcp` | 「MCP 接入」页展示的公网 MCP 地址 |
| `PUBLIC_API_BASE_URL` | 否 | `https://<host>/v1` | 「API 网关」页展示的公网 `/v1` 地址 |
| `CONSOLE_PORT` | 否 | `8010` | 宿主机回环监听端口（`127.0.0.1`） |
| `CONSOLE_STATE_DIR` | 否 | `/data/console-state` | 持久化 API Key 与账号轮询池状态的目录 |
| `SESSION_TTL_SEC` | 否 | `43200` | 管理员登录态有效期（秒） |
| `COOKIE_SECURE` | 否 | `auto` | 会话 Cookie `Secure` 属性策略（`auto`/`true`/`false`） |
| `TOOL_TIMEOUT_SEC` | 否 | `1800` | 上游生成工具单次调用超时（秒） |
| `LOGIN_TIMEOUT_SEC` | 否 | `600` | 一次性远程 Chrome 会话最长存活时间（秒） |
| `MAX_UPLOAD_MB` | 否 | `32` | 单张参考图最大上传体积（MB） |
| `GFLOW_IMAGE` | 否 | `gflow-cli:local` | 一次性登录/确认容器使用的镜像名 |
| `GFLOW_SERVE_CONTAINER` | 否 | `gflow-app-serve-1` | 上游服务容器名（用于状态检测与重启） |
| `DOCKER_NETWORK` | 否 | `gflow-app_default` | 管理台、上游服务与一次性容器共享的 Docker 网络 |
| `DOCKER_GID` | 否 | `989` | 宿主机 `docker` 组 GID（访问 `/var/run/docker.sock`） |
| `GFLOW_AUTH_HOST_DIR` | 否 | `/data/gflow-app/auth` | 挂载至 `/data` 的宿主机账号档案父目录 |
| `GFLOW_DEPLOY_HOST_DIR` | 否 | `/data/gflow-console/deploy` | 挂载至一次性容器的 `deploy/` 脚本目录 |
| `SHARED_IN_HOST_DIR` | 否 | `/data/gflow-app/shared-in` | 挂载至 `/data/shared-in` 的参考图输入目录 |
| `SHARED_OUT_HOST_DIR` | 否 | `/data/gflow-app/shared-out` | 挂载至 `/data/shared-out` 的生成输出目录 |

---

## 目录结构

```text
.
├── backend/gflow_console/
│   ├── main.py              # FastAPI 入口与静态前端托管
│   ├── config.py            # 环境变量配置加载
│   ├── security.py          # PBKDF2 认证、签名 Cookie、登录限速与参数校验
│   ├── schemas.py           # Pydantic 请求模型
│   ├── routers/             # auth / overview / accounts / generate / media / sessions / connect / openai_gateway / mcp_proxy
│   └── services/            # mcp_client / account_pool / gateway_store / docker_api / cli_ops / sessions / media
├── frontend/                # 无构建步骤原生 ES Modules + CSS（4 核心页）
├── deploy/                  # Dockerfile.gflow、entrypoint.sh、login-run.sh、open-flow-run.sh
├── scripts/                 # gen_admin_hash.py、smoke.sh
├── Dockerfile
├── docker-compose.yml
└── .env.example
```

---

## 升级上游 `gflow-cli`

1. 同步修改 [`Dockerfile`](Dockerfile) 与 [`deploy/Dockerfile.gflow`](deploy/Dockerfile.gflow) 中固定的 `gflow-cli` 版本号；
2. 重新构建并重启上游 `gflow serve` 与 `gflow-console` 容器；
3. 画布表单会自动跟随上游最新的 MCP 工具参数 Schema，无需手动改表单代码。

---

## 安全提示

- 挂载 `/var/run/docker.sock` 等同于宿主机 root 权限。本管理台**仅限单管理员个人服务器部署**，请保持 `8010` 仅绑定 `127.0.0.1`，切勿向不可信用户开放管理台权限。
- 切勿将 `.env` 或 `/data/console-state/`（含 `api_keys.json`）提交到公开代码仓库。

---

## 开源协议

[MIT](LICENSE)
