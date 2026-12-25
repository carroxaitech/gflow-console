# gflow-console

**English** | [简体中文](README.zh-CN.md)

A lightweight, non-invasive web management console, multi-account round-robin pool, and OpenAI / New-API compatible gateway for **[ffroliva/gflow-cli](https://github.com/ffroliva/gflow-cli)** (the Google Flow MCP server powering Veo 3.1 / Omni video and Nano Banana image generation).

> **Zero upstream code modification.** `gflow-console` runs alongside an existing `gflow serve` deployment and integrates strictly through upstream's MCP Streamable HTTP API, shared Docker volumes, and one-off Chrome containers.
>
> **Tested upstream pin:** `gflow-cli == 0.122.0` (multi-architecture neutral: ARM64 & x86_64).

---

## Architecture Overview

```text
Web Browser / CLI MCP Clients / New-API & OpenAI SDK
                         │
              HTTPS + WebSocket (Nginx)
                         │
                         ▼
         ┌───────────────────────────────┐
         │   gflow-console (:8010)       │
         │  • Web Console UI (4 pages)   │
         │  • Smart Round-Robin /mcp     │
         │  • OpenAI /v1 Gateway         │
         │  • noVNC Proxy (HTTP + WS)    │
         └──────┬────────────────┬───────┘
                │                │
    MCP HTTP    │                │ Docker Socket (one-off containers
  (:8000/mcp)   │                │ for remote Chrome sign-in / consent)
                ▼                ▼
   ┌────────────────────┐   ┌──────────────────────────┐
   │  gflow serve       │   │ gflow-login-* /          │
   │  (upstream :8000)  │   │ gflow-open-* (noVNC+Xvfb)│
   └─────────┬──────────┘   └─────────────┬────────────┘
             └───────────┬────────────────┘
                         ▼
        Shared Volumes: /data (profiles), /data/shared-in, /data/shared-out
```

---

## Core Capabilities

1. **Accounts & Models**
   - Add multiple Google accounts directly by email via an embedded remote Chrome window (noVNC + CJK/Emoji fonts + clipboard helper). Passwords and 2FA are entered directly into Google; the console never handles Google credentials.
   - Independent enable/disable switch per account and automatic **Round-Robin** scheduling.
   - **Auto-failover on `429` / exhausted credits**: retries once on the failing account, automatically disables it with a reason, and seamlessly switches to the next healthy account without returning errors to callers.
   - On-demand remote Flow browser session (`gflow auth open`) to complete Google Flow's one-time image upload consent per account.
   - Live Flow credit balances and available image/video model catalog.
2. **MCP Connect**
   - Exposes a drop-in smart round-robin MCP endpoint (`POST /mcp`) using the same Bearer token.
   - One-click copyable CLI commands (with token included) for **Claude Code**, **Codex CLI**, **Gemini CLI**, **Cursor / Antigravity / generic Streamable HTTP MCP**, and **cURL**.
3. **Creative Canvas**
   - Dynamic image (`gflow_generate_image`) and video (`gflow_generate_video`) forms generated from upstream's live MCP JSON Schema.
   - Automatic video mode (`t2v` / `i2v` / `r2v`) and model-duration field coupling, drag-and-drop reference image upload, and an integrated history gallery with one-click reference reuse.
4. **OpenAI / New-API Gateway (`/v1`)**
   - Issues managed `sk-gflow-...` API keys with per-key account binding (or round-robin pool), video permission toggle, and credit cap.
   - Compatible with `GET /v1/models`, `POST /v1/images/generations`, `POST /v1/images/edits`, and `POST /v1/chat/completions` (including SSE streaming returning Markdown image links).

---

## How to Connect with Upstream `gflow-cli`

### Step 1: Prepare the Upstream `gflow serve` Deployment

`gflow-console` requires a running upstream `gflow serve` container on the same host and Docker network. You can build the upstream image using the included [`deploy/Dockerfile.gflow`](deploy/Dockerfile.gflow) (includes Chrome, Xvfb, x11vnc, noVNC, Noto CJK fonts, and clipboard tools).

Ensure your upstream `gflow serve` container mounts the shared input/output directories and exports two environment variables so the console can pass uploaded reference images in and serve generated files out:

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

> **Ubuntu 24.04 Chrome sandbox note:** Because Chrome runs inside a non-root container (`1001:1001`), set `kernel.apparmor_restrict_unprivileged_userns=0` on the host (persist it in `/etc/sysctl.d/99-gflow-apparmor-userns.conf`) if your host defaults to `1`.

### Step 2: Configure & Start `gflow-console`

1. Copy `.env.example` to `.env`:
   ```sh
   cp .env.example .env
   ```
2. Fill the required values in `.env`:
   - `GFLOW_CLI_DAEMON_TOKEN`: **must exactly match** the upstream `gflow serve` token.
   - `ADMIN_PASSWORD_HASH`: generate with `python3 scripts/gen_admin_hash.py` (Docker Compose interpolates `$`, so **double every `$` to `$$`** in `.env`).
   - `SESSION_SECRET`: random 32+ byte hex string (`openssl rand -hex 32`).
   - `DOCKER_GID`: host Docker group ID (`stat -c %g /var/run/docker.sock`) so non-root uid `1001` can access the socket.
   - Adjust `UPSTREAM_MCP_URL`, `DOCKER_NETWORK`, and host directory paths (`GFLOW_AUTH_HOST_DIR`, `GFLOW_DEPLOY_HOST_DIR`, `SHARED_IN_HOST_DIR`, `SHARED_OUT_HOST_DIR`) to match your upstream deployment.
3. Build, start, and verify:
   ```sh
   docker compose build
   docker compose up -d
   CONSOLE_URL=http://127.0.0.1:8010 sh scripts/smoke.sh
   ```

### Step 3: Reverse Proxy (Nginx Example)

`gflow-console` binds to `127.0.0.1:8010` by default. Put a TLS-terminating reverse proxy in front of it. Make sure **WebSocket upgrade** is enabled for embedded noVNC sessions and **long timeouts** are set for image/video generation:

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

### Step 4: Connect Your Clients

- **MCP Clients (Claude Code / Codex / Gemini / Cursor)**
  - Point clients to `https://console.example.com/mcp` with `Authorization: Bearer <GFLOW_CLI_DAEMON_TOKEN>`.
  - Requests routed through `gflow-console`'s `/mcp` automatically use the multi-account round-robin pool with `429`/quota failover. Open the **MCP Connect** page in the UI to copy ready-to-run commands.
- **New-API / OpenAI-Compatible Clients**
  - Create an API key (`sk-gflow-...`) on the **API Gateway** page.
  - **New-API channel Base URL**: `https://console.example.com` (without `/v1`).
  - **OpenAI SDK / Cherry Studio / ChatBox Base URL**: `https://console.example.com/v1`.
  - **Models**: copy the comma-separated model list (e.g. `nano2,nano2-lite,nano3`) directly from the UI.

---

## Environment Variables

| Variable | Required | Default | Description |
|---|---|---|---|
| `GFLOW_CLI_DAEMON_TOKEN` | Yes | — | Shared Bearer token matching upstream `gflow serve` |
| `ADMIN_PASSWORD_HASH` | Yes | — | PBKDF2-SHA256 admin hash (`$` doubled as `$$` in `.env`) |
| `SESSION_SECRET` | Yes | — | HMAC signing secret for admin session cookies |
| `UPSTREAM_MCP_URL` | No | `http://gflow-app-serve-1:8000/mcp` | Upstream `gflow serve` MCP URL on the Docker network |
| `PUBLIC_MCP_URL` | No | `https://<host>/mcp` | External MCP URL shown in CLI copy snippets |
| `PUBLIC_API_BASE_URL` | No | `https://<host>/v1` | External `/v1` base URL shown on the API Gateway page |
| `CONSOLE_PORT` | No | `8010` | Loopback port exposed on host (`127.0.0.1`) |
| `CONSOLE_STATE_DIR` | No | `/data/console-state` | Persistent dir for API keys and account pool state |
| `SESSION_TTL_SEC` | No | `43200` | Admin session lifetime in seconds |
| `COOKIE_SECURE` | No | `auto` | `auto` / `true` / `false` for session cookie `Secure` flag |
| `TOOL_TIMEOUT_SEC` | No | `1800` | Timeout in seconds for upstream generation calls |
| `LOGIN_TIMEOUT_SEC` | No | `600` | Max duration for one-off remote Chrome sessions |
| `MAX_UPLOAD_MB` | No | `32` | Max size per uploaded reference image |
| `GFLOW_IMAGE` | No | `gflow-cli:local` | Docker image used for one-off login/consent containers |
| `GFLOW_SERVE_CONTAINER` | No | `gflow-app-serve-1` | Upstream container name for status & restart action |
| `DOCKER_NETWORK` | No | `gflow-app_default` | Shared Docker network connecting console, serve & one-off containers |
| `DOCKER_GID` | No | `989` | Host `docker` group ID for `/var/run/docker.sock` access |
| `GFLOW_AUTH_HOST_DIR` | No | `/data/gflow-app/auth` | Host path mounted to `/data` (upstream profiles parent) |
| `GFLOW_DEPLOY_HOST_DIR` | No | `/data/gflow-console/deploy` | Host path of `deploy/` mounted into one-off containers |
| `SHARED_IN_HOST_DIR` | No | `/data/gflow-app/shared-in` | Host path mounted to `/data/shared-in` |
| `SHARED_OUT_HOST_DIR` | No | `/data/gflow-app/shared-out` | Host path mounted to `/data/shared-out` |

---

## Project Layout

```text
.
├── backend/gflow_console/
│   ├── main.py              # FastAPI app entrypoint & static frontend hosting
│   ├── config.py            # Environment-driven runtime configuration
│   ├── security.py          # PBKDF2 auth, signed cookies, rate limit & validators
│   ├── schemas.py           # Pydantic request schemas
│   ├── routers/             # auth, overview, accounts, generate, media, sessions, connect, openai_gateway, mcp_proxy
│   └── services/            # mcp_client, account_pool, gateway_store, docker_api, cli_ops, sessions, media
├── frontend/                # Zero-build native ES Modules + CSS (4 core views)
├── deploy/                  # Dockerfile.gflow, entrypoint.sh, login-run.sh, open-flow-run.sh
├── scripts/                 # gen_admin_hash.py, smoke.sh
├── Dockerfile
├── docker-compose.yml
└── .env.example
```

---

## Upgrading Upstream `gflow-cli`

1. Update the pinned `gflow-cli` version in both [`Dockerfile`](Dockerfile) and [`deploy/Dockerfile.gflow`](deploy/Dockerfile.gflow).
2. Rebuild and recreate the upstream `gflow serve` container and `gflow-console`.
3. Canvas parameter forms automatically adapt to upstream's live MCP tool schemas.

---

## Security Notice

- Mounting `/var/run/docker.sock` grants effective host-root privileges. Deploy `gflow-console` **only on a personal / single-admin server**, keep port `8010` bound to `127.0.0.1`, and never expose it to untrusted administrators.
- Never commit `.env` or `/data/console-state/` (`api_keys.json`).

---

## License

[MIT](LICENSE)
