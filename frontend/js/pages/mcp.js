/** MCP 接入页：一键复制各 CLI 添加命令（含真实 URL 与 Key） */
import { api } from "../api.js";
import { $, copyToClipboard, esc, maskSecret } from "../utils.js";
import { icon } from "../icons.js";
import { toast } from "../ui/toast.js";

function buildSnippets(mcpUrl, token, claudeScope) {
  const safeToken = token || "<YOUR_GFLOW_DAEMON_TOKEN>";
  return {
    claude: {
      title: "Claude Code CLI",
      desc: "",
      cmd: `claude mcp add --transport http -s ${claudeScope} gflow ${mcpUrl} --header "Authorization: Bearer ${safeToken}"`,
      masked: `claude mcp add --transport http -s ${claudeScope} gflow ${mcpUrl} --header "Authorization: Bearer <TOKEN>"`,
      tip: "添加后可执行 claude mcp list 检查连接状态。",
    },
    codex: {
      title: "Codex CLI",
      desc: "配置文件：~/.codex/config.toml",
      cmd: `[mcp_servers.gflow]\nurl = "${mcpUrl}"\nhttp_headers = { Authorization = "Bearer ${safeToken}" }`,
      masked: `[mcp_servers.gflow]\nurl = "${mcpUrl}"\nhttp_headers = { Authorization = "Bearer <TOKEN>" }`,
      psCmd: `$cfg = "$HOME\\.codex\\config.toml"; New-Item -ItemType Directory -Force (Split-Path $cfg) | Out-Null; Add-Content -Path $cfg -Value "\`n[mcp_servers.gflow]\`nurl = \`"${mcpUrl}\`"\`nhttp_headers = { Authorization = \`"Bearer ${safeToken}\`" }\`n"`,
      bashCmd: `mkdir -p ~/.codex && cat <<'EOF' >> ~/.codex/config.toml\n\n[mcp_servers.gflow]\nurl = "${mcpUrl}"\nhttp_headers = { Authorization = "Bearer ${safeToken}" }\nEOF`,
    },
    gemini: {
      title: "Gemini CLI",
      desc: "",
      cmd: `gemini mcp add --transport http gflow ${mcpUrl} -H "Authorization: Bearer ${safeToken}"`,
      masked: `gemini mcp add --transport http gflow ${mcpUrl} -H "Authorization: Bearer <TOKEN>"`,
      jsonReal: JSON.stringify(
        { mcpServers: { gflow: { httpUrl: mcpUrl, headers: { Authorization: `Bearer ${safeToken}` } } } },
        null,
        2,
      ),
      jsonMasked: JSON.stringify(
        { mcpServers: { gflow: { httpUrl: mcpUrl, headers: { Authorization: "Bearer <TOKEN>" } } } },
        null,
        2,
      ),
    },
    generic: {
      title: "Antigravity / Cursor / Cherry Studio / 通用 MCP",
      desc: "",
      cmd: JSON.stringify(
        { mcpServers: { gflow: { url: mcpUrl, type: "http", headers: { Authorization: `Bearer ${safeToken}` } } } },
        null,
        2,
      ),
      masked: JSON.stringify(
        { mcpServers: { gflow: { url: mcpUrl, type: "http", headers: { Authorization: "Bearer <TOKEN>" } } } },
        null,
        2,
      ),
    },
    curl: {
      title: "cURL 测试",
      desc: "",
      cmd: `curl -sS -X POST "${mcpUrl}" \\\n  -H "Authorization: Bearer ${safeToken}" \\\n  -H "Content-Type: application/json" \\\n  -H "Accept: application/json, text/event-stream" \\\n  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"curl-check","version":"1.0"}}}'`,
      masked: `curl -sS -X POST "${mcpUrl}" \\\n  -H "Authorization: Bearer <TOKEN>" \\\n  -H "Content-Type: application/json" \\\n  -H "Accept: application/json, text/event-stream" \\\n  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"curl-check","version":"1.0"}}}'`,
    },
  };
}

export async function renderMcp(main) {
  main.innerHTML = `<div class="card"><div class="row"><span class="spinner"></span><span class="muted">正在加载 MCP 接入参数…</span></div></div>`;

  let info;
  try {
    info = await api("/api/connect/info");
  } catch (err) {
    main.innerHTML = `<div class="alert alert-danger">加载 MCP 配置失败：${esc(err.message)}</div>`;
    return;
  }

  const mcp = info.mcp || {};
  let cliTab = "claude";
  let claudeScope = "user";
  let showToken = false;

  async function doCopy(text, msg) {
    await copyToClipboard(text);
    toast(msg, "good", 2200);
  }

  function render() {
    const snippets = buildSnippets(mcp.url, mcp.token, claudeScope);
    const cur = snippets[cliTab] || snippets.claude;

    main.innerHTML = `
      <section class="card">
        <div class="card-head">
          <div class="card-title">MCP 端点与令牌</div>
          <button type="button" id="toggle-mcp-token" class="btn btn-sm btn-subtle">
            <span class="btn-icon">${icon(showToken ? "eyeOff" : "eye")}</span>
            <span>${showToken ? "隐藏明文" : "显示明文"}</span>
          </button>
        </div>

        <div class="grid-2">
          <div class="field">
            <label class="field-label">MCP 地址</label>
            <div class="row" style="gap:6px">
              <input type="text" readonly class="mono" value="${esc(mcp.url || "")}" style="flex:1" />
              <button type="button" class="btn btn-sm btn-subtle" id="copy-mcp-url">${icon("copy")}<span>复制</span></button>
            </div>
          </div>
          <div class="field">
            <label class="field-label">Bearer Token</label>
            <div class="row" style="gap:6px">
              <input type="text" readonly class="mono" value="${esc(showToken ? mcp.token : maskSecret(mcp.token))}" style="flex:1" />
              <button type="button" class="btn btn-sm btn-primary" id="copy-mcp-token">${icon("copy")}<span>复制 Key</span></button>
            </div>
          </div>
        </div>
      </section>

      <section class="card">
        <div class="card-head">
          <div class="card-title">CLI 添加命令</div>
          <div class="chips" id="mcp-cli-chips">
            <button type="button" class="chip ${cliTab === "claude" ? "active" : ""}" data-cli="claude">Claude Code</button>
            <button type="button" class="chip ${cliTab === "codex" ? "active" : ""}" data-cli="codex">Codex CLI</button>
            <button type="button" class="chip ${cliTab === "gemini" ? "active" : ""}" data-cli="gemini">Gemini CLI</button>
            <button type="button" class="chip ${cliTab === "generic" ? "active" : ""}" data-cli="generic">Cursor / Antigravity / 通用</button>
            <button type="button" class="chip ${cliTab === "curl" ? "active" : ""}" data-cli="curl">cURL</button>
          </div>
        </div>

        <div class="stack">
          ${
            cur.desc || cliTab === "claude"
              ? `<div class="row-between">
                  <span class="text-xs muted">${esc(cur.desc)}</span>
                  ${
                    cliTab === "claude"
                      ? `<div class="chips" id="claude-scope">
                          <button type="button" class="chip ${claudeScope === "user" ? "active" : ""}" data-sc="user">全局 (-s user)</button>
                          <button type="button" class="chip ${claudeScope === "local" ? "active" : ""}" data-sc="local">当前项目 (-s local)</button>
                        </div>`
                      : ""
                  }
                </div>`
              : ""
          }

          <div class="row-between">
            <strong class="text-sm">${esc(cur.title)}</strong>
            <button type="button" class="btn btn-sm btn-primary" id="copy-cli-real">${icon("copy")}<span>复制命令（含 Key）</span></button>
          </div>
          <pre>${esc(showToken ? cur.cmd : cur.masked)}</pre>

          ${
            cliTab === "codex"
              ? `<div class="row" style="gap:8px">
                  <button type="button" class="btn btn-sm btn-subtle" id="copy-codex-ps">${icon("terminal")}<span>复制 PowerShell 一键写入命令</span></button>
                  <button type="button" class="btn btn-sm btn-subtle" id="copy-codex-bash">${icon("terminal")}<span>复制 Bash 一键写入命令</span></button>
                </div>`
              : ""
          }
          ${
            cliTab === "gemini"
              ? `<div class="stack" style="gap:6px">
                  <div class="row-between">
                    <span class="text-xs muted">或写入 <code>~/.gemini/settings.json</code>：</span>
                    <button type="button" class="btn btn-sm btn-subtle" id="copy-gemini-json">${icon("copy")}<span>复制 JSON</span></button>
                  </div>
                  <pre>${esc(showToken ? cur.jsonReal : cur.jsonMasked)}</pre>
                </div>`
              : ""
          }
          ${cur.tip ? `<div class="text-xs muted">${esc(cur.tip)}</div>` : ""}
        </div>
      </section>
    `;

    $("#toggle-mcp-token", main).onclick = () => {
      showToken = !showToken;
      render();
    };
    $("#copy-mcp-url", main).onclick = () => doCopy(mcp.url, "已复制 MCP 地址");
    $("#copy-mcp-token", main).onclick = () => doCopy(mcp.token, "已复制 Bearer Token");
    $("#copy-cli-real", main).onclick = () => doCopy(cur.cmd, `已复制 ${cur.title} 命令（含真实 Key）`);
    $("#copy-codex-ps", main)?.addEventListener("click", () => doCopy(cur.psCmd, "已复制 PowerShell 一键写入命令"));
    $("#copy-codex-bash", main)?.addEventListener("click", () => doCopy(cur.bashCmd, "已复制 Bash 一键写入命令"));
    $("#copy-gemini-json", main)?.addEventListener("click", () => doCopy(cur.jsonReal, "已复制 Gemini JSON 配置"));

    $("#mcp-cli-chips", main).addEventListener("click", (e) => {
      const btn = e.target.closest("[data-cli]");
      if (!btn) return;
      cliTab = btn.dataset.cli;
      render();
    });
    $("#claude-scope", main)?.addEventListener("click", (e) => {
      const btn = e.target.closest("[data-sc]");
      if (!btn) return;
      claudeScope = btn.dataset.sc;
      render();
    });
  }

  render();
}
