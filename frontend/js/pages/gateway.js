/** API 网关页：将可用模型提取为 New-API / OpenAI 兼容三件套（URL + Key + Model） */
import { api } from "../api.js";
import { fetchProfiles, store } from "../store.js";
import { $, copyToClipboard, esc, formatTime, maskSecret } from "../utils.js";
import { icon } from "../icons.js";
import { toast } from "../ui/toast.js";
import { closeModal, confirmDialog, openModal } from "../ui/modal.js";

function buildExamples(baseUrl, apiKey, modelId) {
  const key = apiKey || "sk-gflow-请先在上方创建密钥";
  const model = modelId || "nano2";
  return {
    newapi: {
      title: "New-API 渠道填法",
      text: `渠道类型：OpenAI\n代理地址（Base URL）：${baseUrl.replace(/\/v1$/, "")}\n  （若客户端要求带 /v1，则填：${baseUrl}）\n密钥（Key）：${key}\n模型列表：${model}\n\n已支持：GET /v1/models · POST /v1/images/generations · POST /v1/images/edits · POST /v1/chat/completions`,
    },
    curlImg: {
      title: "cURL 文生图（/v1/images/generations）",
      text: `curl -sS "${baseUrl}/images/generations" \\\n  -H "Authorization: Bearer ${key}" \\\n  -H "Content-Type: application/json" \\\n  -d '{"model":"${model}","prompt":"A minimalist ceramic cup on a bright desk, studio lighting","size":"16:9","n":1,"response_format":"url"}'`,
    },
    curlChat: {
      title: "cURL 对话出图（/v1/chat/completions）",
      text: `curl -sS "${baseUrl}/chat/completions" \\\n  -H "Authorization: Bearer ${key}" \\\n  -H "Content-Type: application/json" \\\n  -d '{"model":"${model}","messages":[{"role":"user","content":"画一只戴墨镜的橘猫在海边冲浪"}],"stream":false}'`,
    },
    python: {
      title: "Python OpenAI SDK",
      text: `from openai import OpenAI\n\nclient = OpenAI(base_url="${baseUrl}", api_key="${key}")\nresp = client.images.generate(model="${model}", prompt="Cyberpunk night market in rain", size="1792x1024")\nprint(resp.data[0].url)`,
    },
  };
}

export async function renderGateway(main, { force = false } = {}) {
  main.innerHTML = `<div class="card"><div class="row"><span class="spinner"></span><span class="muted">正在加载 API 网关配置…</span></div></div>`;

  let info;
  try {
    const [connRes] = await Promise.all([
      api("/api/connect/info"),
      fetchProfiles(force).catch(() => []),
    ]);
    info = connRes;
  } catch (err) {
    main.innerHTML = `<div class="alert alert-danger">加载 API 网关配置失败：${esc(err.message)}</div>`;
    return;
  }

  const gw = info.gateway || {};
  let keys = Array.isArray(gw.keys) ? gw.keys : [];
  let selectedKeyId = keys.find((k) => k.enabled)?.id || keys[0]?.id || "";
  let exampleTab = "newapi";
  const revealed = new Set();

  const imgModels = gw.models?.image || [];
  const vidModels = gw.models?.video || [];
  const imgCsv = imgModels.map((m) => m.id).join(",");
  const allCsv = [...imgModels, ...vidModels].map((m) => m.id).join(",");

  async function doCopy(text, msg) {
    await copyToClipboard(text);
    toast(msg, "good", 2200);
  }

  function activeKey() {
    return keys.find((k) => k.id === selectedKeyId) || keys[0] || null;
  }

  function openCreateModal() {
    const profileOpts = (store.profiles || [])
      .map((p) => {
        const label = p.google_account || p.email || p.name;
        return `<option value="${esc(p.name)}">${esc(label)}${p.enabled === false ? "（已停用）" : ""}</option>`;
      })
      .join("");

    const modal = openModal({
      title: "新建 API Key",
      bodyHtml: `
        <div class="stack">
          <div class="field">
            <label class="field-label" for="ck-name">密钥名称<span class="field-req">*</span></label>
            <input id="ck-name" type="text" placeholder="例如 New-API / Cherry Studio" />
          </div>
          <div class="field">
            <label class="field-label" for="ck-profile">调度账号</label>
            <select id="ck-profile">
              <option value="">自动轮询</option>
              ${profileOpts}
            </select>
          </div>
          <div class="row-between" style="padding:10px 12px;border:1px solid var(--border);border-radius:var(--radius-md);background:var(--bg)">
            <div>
              <div class="text-sm" style="font-weight:550">允许视频模型</div>
              <div class="field-help">默认仅开放图片模型</div>
            </div>
            <label class="switch">
              <input id="ck-video" type="checkbox" />
              <span class="switch-track"></span>
            </label>
          </div>
          <div class="field">
            <label class="field-label" for="ck-credits">视频单次积分上限（可选）</label>
            <input id="ck-credits" type="number" min="0" placeholder="例如 20" />
          </div>
        </div>
      `,
      footerHtml: `
        <button type="button" class="btn btn-subtle" id="ck-cancel">取消</button>
        <button type="button" class="btn btn-primary" id="ck-save">生成密钥</button>
      `,
    });

    $("#ck-cancel", modal).onclick = () => closeModal(true);
    $("#ck-save", modal).onclick = async () => {
      const name = $("#ck-name", modal).value.trim();
      if (!name) {
        toast("请填写密钥名称", "bad");
        return;
      }
      const btn = $("#ck-save", modal);
      btn.disabled = true;
      try {
        const rawCredits = $("#ck-credits", modal).value.trim();
        const created = await api("/api/connect/keys", {
          method: "POST",
          body: JSON.stringify({
            name,
            profile: $("#ck-profile", modal).value,
            allow_video: $("#ck-video", modal).checked,
            default_max_credits: rawCredits === "" ? null : Number(rawCredits),
          }),
        });
        keys.unshift(created);
        selectedKeyId = created.id;
        revealed.add(created.id);
        toast(`已生成密钥：${created.name}`, "good");
        closeModal(true);
        render();
      } catch (err) {
        toast(err.message, "bad");
        btn.disabled = false;
      }
    };
  }

  function render() {
    const cur = activeKey();
    const sampleModel = imgModels[0]?.id || "nano2";
    const maskedKey = cur ? (revealed.has(cur.id) ? cur.key : maskSecret(cur.key)) : "";
    const examples = buildExamples(gw.base_url, maskedKey, sampleModel);
    const ex = examples[exampleTab] || examples.newapi;

    main.innerHTML = `
      <section class="card">
        <div class="card-head">
          <div class="card-title">OpenAI / New-API 接入</div>
          <button type="button" id="gw-new-key" class="btn btn-sm btn-primary">${icon("plus")}<span>新建 API Key</span></button>
        </div>

        <div class="stack">
          <div class="grid-2">
            <div class="field">
              <label class="field-label">Base URL</label>
              <div class="row" style="gap:6px">
                <input type="text" readonly class="mono" value="${esc(gw.base_url)}" style="flex:1" />
                <button type="button" class="btn btn-sm btn-subtle" id="copy-base-url">${icon("copy")}<span>复制</span></button>
              </div>
              <div class="field-help">New-API 渠道代理填 <code>${esc(gw.origin)}</code>；OpenAI SDK 填 <code>${esc(gw.base_url)}</code></div>
            </div>

            <div class="field">
              <label class="field-label">API Key</label>
              <div class="row" style="gap:6px">
                <select id="gw-key-select" style="flex:1">
                  ${
                    keys.length
                      ? keys
                          .map(
                            (k) =>
                              `<option value="${esc(k.id)}" ${k.id === cur?.id ? "selected" : ""}>${esc(k.name)}（${maskSecret(k.key)}）${k.enabled ? "" : " [已禁用]"}</option>`,
                          )
                          .join("")
                      : `<option value="">请先点击右上角「新建 API Key」</option>`
                  }
                </select>
                <button type="button" class="btn btn-sm btn-primary" id="copy-cur-key" ${cur ? "" : "disabled"}>${icon("copy")}<span>复制 Key</span></button>
              </div>
            </div>
          </div>

          <div class="grid-2">
            <div class="field">
              <label class="field-label">
                <span>图片模型（逗号分隔，直贴 New-API）</span>
                <span class="badge badge-ok">${imgModels.length} 个</span>
              </label>
              <div class="row" style="gap:6px">
                <input type="text" readonly class="mono" value="${esc(imgCsv || "nano2")}" style="flex:1" />
                <button type="button" class="btn btn-sm btn-subtle" id="copy-img-models">${icon("copy")}<span>复制</span></button>
              </div>
            </div>

            <div class="field">
              <label class="field-label">
                <span>全部模型（含视频）</span>
                <span class="badge badge-info">${imgModels.length + vidModels.length} 个</span>
              </label>
              <div class="row" style="gap:6px">
                <input type="text" readonly class="mono" value="${esc(allCsv || imgCsv || "nano2")}" style="flex:1" />
                <button type="button" class="btn btn-sm btn-subtle" id="copy-all-models">${icon("copy")}<span>复制</span></button>
              </div>
            </div>
          </div>
        </div>
      </section>

      <section class="card">
        <div class="card-head">
          <div class="card-title">密钥列表（${keys.length}）</div>
        </div>
        ${
          keys.length
            ? `<div class="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>名称</th>
                      <th>API Key</th>
                      <th>绑定账号</th>
                      <th>权限</th>
                      <th>调用</th>
                      <th>启用</th>
                      <th style="text-align:right">操作</th>
                    </tr>
                  </thead>
                  <tbody>
                    ${keys
                      .map((k) => {
                        const shown = revealed.has(k.id);
                        return `
                          <tr>
                            <td><strong>${esc(k.name)}</strong><div class="text-xs muted tabular">${formatTime(k.created_at)}</div></td>
                            <td>
                              <div class="row" style="gap:6px;flex-wrap:nowrap">
                                <code class="mono" style="font-size:11.5px">${esc(shown ? k.key : maskSecret(k.key))}</code>
                                <button type="button" class="icon-btn" style="width:26px;height:26px;padding:4px" data-kact="reveal" data-kid="${esc(k.id)}" title="${shown ? "隐藏" : "显示"}">${icon(shown ? "eyeOff" : "eye")}</button>
                                <button type="button" class="icon-btn" style="width:26px;height:26px;padding:4px" data-kact="copy" data-kid="${esc(k.id)}" title="复制">${icon("copy")}</button>
                              </div>
                            </td>
                            <td class="text-xs">${esc(k.profile || "自动轮询")}</td>
                            <td><span class="badge ${k.allow_video ? "badge-info" : "badge-accent"}">${k.allow_video ? "图+视频" : "仅图片"}</span></td>
                            <td class="text-xs tabular">${k.request_count || 0} 次</td>
                            <td>
                              <label class="switch">
                                <input type="checkbox" data-kact="toggle" data-kid="${esc(k.id)}" ${k.enabled ? "checked" : ""} />
                                <span class="switch-track"></span>
                              </label>
                            </td>
                            <td style="text-align:right">
                              <div class="row" style="justify-content:flex-end;gap:6px">
                                <button type="button" class="btn btn-sm btn-subtle" data-kact="video" data-kid="${esc(k.id)}">${k.allow_video ? "关视频" : "开视频"}</button>
                                <button type="button" class="btn btn-sm btn-danger" data-kact="del" data-kid="${esc(k.id)}">删除</button>
                              </div>
                            </td>
                          </tr>
                        `;
                      })
                      .join("")}
                  </tbody>
                </table>
              </div>`
            : `<div class="empty-state">
                <div class="empty-icon">${icon("key")}</div>
                <strong>尚未创建 API Key</strong>
                <p class="text-sm">创建密钥后即可配置到 New-API 或 OpenAI 客户端</p>
                <button type="button" id="gw-empty-create" class="btn btn-primary">${icon("plus")}<span>立即生成密钥</span></button>
              </div>`
        }
      </section>

      <section class="card">
        <div class="card-head">
          <div class="card-title">调用示例</div>
          <div class="chips" id="gw-ex-chips">
            <button type="button" class="chip ${exampleTab === "newapi" ? "active" : ""}" data-ex="newapi">New-API</button>
            <button type="button" class="chip ${exampleTab === "curlImg" ? "active" : ""}" data-ex="curlImg">cURL 生图</button>
            <button type="button" class="chip ${exampleTab === "curlChat" ? "active" : ""}" data-ex="curlChat">cURL 对话出图</button>
            <button type="button" class="chip ${exampleTab === "python" ? "active" : ""}" data-ex="python">Python SDK</button>
          </div>
        </div>
        <div class="row-between" style="margin-bottom:8px">
          <span class="text-xs muted">${esc(ex.title)}</span>
          <button type="button" class="btn btn-sm btn-primary" id="copy-gw-ex">${icon("copy")}<span>复制示例（含 Key）</span></button>
        </div>
        <pre>${esc(ex.text)}</pre>
      </section>
    `;

    $("#gw-new-key", main).onclick = openCreateModal;
    $("#gw-empty-create", main)?.addEventListener("click", openCreateModal);
    $("#copy-base-url", main).onclick = () => doCopy(gw.base_url, "已复制 Base URL");
    $("#copy-img-models", main).onclick = () => doCopy(imgCsv, "已复制图片模型列表");
    $("#copy-all-models", main).onclick = () => doCopy(allCsv, "已复制全部模型列表");
    $("#gw-key-select", main).onchange = (e) => {
      selectedKeyId = e.target.value;
      render();
    };
    $("#copy-cur-key", main)?.addEventListener("click", () => {
      const k = activeKey();
      if (k) doCopy(k.key, `已复制密钥 ${k.name}`);
    });
    $("#gw-ex-chips", main).addEventListener("click", (e) => {
      const btn = e.target.closest("[data-ex]");
      if (!btn) return;
      exampleTab = btn.dataset.ex;
      render();
    });
    $("#copy-gw-ex", main).onclick = () => {
      const k = activeKey();
      const real = buildExamples(gw.base_url, k?.key || "", sampleModel);
      doCopy((real[exampleTab] || real.newapi).text, "已复制完整示例（含真实 Key）");
    };

    main.querySelectorAll("[data-kact]").forEach((el) => {
      const act = el.dataset.kact;
      const kid = el.dataset.kid;
      const target = keys.find((k) => k.id === kid);
      if (!target) return;

      if (act === "toggle") {
        el.onchange = async () => {
          try {
            const upd = await api(`/api/connect/keys/${encodeURIComponent(kid)}`, {
              method: "PATCH",
              body: JSON.stringify({ enabled: el.checked }),
            });
            Object.assign(target, upd);
            toast(`已${upd.enabled ? "启用" : "禁用"} ${target.name}`, "good");
            render();
          } catch (err) {
            toast(err.message, "bad");
            el.checked = !el.checked;
          }
        };
        return;
      }

      el.onclick = async () => {
        if (act === "reveal") {
          if (revealed.has(kid)) revealed.delete(kid);
          else revealed.add(kid);
          render();
        } else if (act === "copy") {
          doCopy(target.key, `已复制密钥 ${target.name}`);
        } else if (act === "video") {
          try {
            const upd = await api(`/api/connect/keys/${encodeURIComponent(kid)}`, {
              method: "PATCH",
              body: JSON.stringify({ allow_video: !target.allow_video }),
            });
            Object.assign(target, upd);
            toast(`已${upd.allow_video ? "开启" : "关闭"}视频模型权限`, "good");
            render();
          } catch (err) {
            toast(err.message, "bad");
          }
        } else if (act === "del") {
          const ok = await confirmDialog({
            title: "删除 API Key",
            bodyText: `确定删除密钥「${target.name}」吗？`,
            confirmLabel: "删除",
            danger: true,
          });
          if (!ok) return;
          try {
            await api(`/api/connect/keys/${encodeURIComponent(kid)}`, { method: "DELETE" });
            keys = keys.filter((x) => x.id !== kid);
            if (selectedKeyId === kid) selectedKeyId = keys[0]?.id || "";
            toast("已删除密钥", "good");
            render();
          } catch (err) {
            toast(err.message, "bad");
          }
        }
      };
    });
  }

  render();
}
