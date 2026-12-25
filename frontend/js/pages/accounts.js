/** 账号与模型页（默认首页）：邮箱直建账号、独立轮询开关、429/空额停用状态与可用模型 */
import { api } from "../api.js";
import { fetchOverview, store } from "../store.js";
import { $, esc, formatTime, normalizeCredits, normalizeModels } from "../utils.js";
import { icon } from "../icons.js";
import { toast } from "../ui/toast.js";
import { closeModal, confirmDialog, openModal } from "../ui/modal.js";
import { openFlowConsentModal } from "../ui/remoteFlow.js";

function profileBadge(row) {
  const st = row.status || {};
  const healthy =
    typeof st === "object" &&
    Object.keys(st).length > 0 &&
    !st.error &&
    !["fail", "error", "unauthenticated", "expired"].includes(String(st.status || "").toLowerCase()) &&
    !row.status_error;
  const present =
    row.session === "present" ||
    row.has_session === true ||
    row.session_present === true ||
    row.cookies_present === true;
  if (healthy) return `<span class="badge badge-ok">已验证</span>`;
  if (present) return `<span class="badge badge-warn">待复验</span>`;
  return `<span class="badge badge-danger">未登录</span>`;
}

function pushClipboardToVnc(iframe, text) {
  if (!text) return false;
  try {
    const doc = iframe?.contentDocument;
    const area = doc?.getElementById("noVNC_clipboard_text");
    if (!area) return false;
    area.value = text;
    area.dispatchEvent(new Event("change", { bubbles: true }));
    area.dispatchEvent(new Event("input", { bubbles: true }));
    return true;
  } catch {
    return false;
  }
}

function pollSession(sid, onTick, onDone) {
  let stopped = false;
  const timer = setInterval(async () => {
    if (stopped) return;
    try {
      const state = await api(`/api/sessions/${sid}`);
      onTick(state);
      if (["success", "failed", "timeout", "cancelled"].includes(state.status)) {
        stopped = true;
        clearInterval(timer);
        onDone(state);
      }
    } catch {
      /* ignore transient poll error */
    }
  }, 2500);
  return () => {
    stopped = true;
    clearInterval(timer);
  };
}

function openLoginModal(rerender, existingSession = null) {
  let stopPoll = null;

  const modal = openModal({
    title: "添加 Google 账号",
    wide: true,
    allowFullscreen: true,
    closable: !existingSession,
    bodyHtml: `
      <div class="steps-bar">
        <span class="step-item ${existingSession ? "done" : "active"}" data-st="1">1. 输入邮箱</span>
        <span class="step-item ${existingSession ? "active" : ""}" data-st="2">2. 远程登录</span>
        <span class="step-item" data-st="3">3. 完成验证</span>
      </div>

      <div id="login-setup" ${existingSession ? "hidden" : ""}>
        <div class="field">
          <label class="field-label" for="new-email">Google 邮箱<span class="field-req">*</span></label>
          <input
            id="new-email"
            name="gflow_new_google_email"
            type="text"
            autocomplete="off"
            spellcheck="false"
            placeholder="yourname@gmail.com"
          />
        </div>
        <div class="row" style="margin-top:14px">
          <button type="button" id="start-login" class="btn btn-primary">打开远程浏览器</button>
          <button type="button" id="abort-setup" class="btn btn-subtle">取消</button>
        </div>
      </div>

      <div id="login-stage" class="stack" ${existingSession ? "" : "hidden"}>
        <div id="vnc-clip-bar" class="row" style="gap:8px;padding:8px 10px;border:1px solid var(--border);border-radius:var(--radius-md);background:var(--surface-2)">
          <input id="vnc-clip-input" type="text" autocomplete="off" placeholder="在此粘贴文本发送到远程，再按 Ctrl+V" style="flex:1;min-width:200px" />
          <button type="button" id="vnc-clip-send" class="btn btn-sm btn-primary">发送到远程</button>
          <button type="button" id="vnc-clip-sys" class="btn btn-sm btn-subtle">同步剪贴板</button>
        </div>
        <iframe id="login-vnc" class="vnc-frame" allow="clipboard-read; clipboard-write" title="远程 Chrome 登录画面"></iframe>
        <div id="login-verifying" class="preview-stage" style="min-height:200px" hidden>
          <span class="spinner" style="width:28px;height:28px;border-width:3px"></span>
          <strong>正在验证登录状态…</strong>
        </div>
        <div id="login-done" class="preview-stage" style="min-height:200px" hidden>
          <strong id="login-done-title">账号已添加</strong>
          <p class="text-xs muted" style="max-width:440px">
            如需使用垫图或图生视频，可顺手完成 Flow 一次性上传确认。
          </p>
          <div class="row" style="margin-top:8px;gap:8px">
            <button type="button" id="login-do-consent" class="btn btn-primary">顺手完成上传确认</button>
            <button type="button" id="login-just-finish" class="btn btn-subtle">完成</button>
          </div>
        </div>
        <div id="login-footer" class="row-between">
          <div class="row">
            <span class="spinner sm" id="login-spin"></span>
            <span id="session-status" class="text-sm">正在连接远程浏览器…</span>
          </div>
          <div class="row">
            <button type="button" id="vnc-reload" class="btn btn-sm btn-subtle">重载画面</button>
            <button type="button" id="cancel-login" class="btn btn-sm btn-danger">取消登录</button>
          </div>
        </div>
      </div>
    `,
    onClose: () => {
      if (stopPoll) stopPoll();
    },
  });

  function attachSession(sess) {
    $("#login-setup", modal).hidden = true;
    $("#login-stage", modal).hidden = false;
    modal.querySelector('[data-st="1"]')?.classList.replace("active", "done");
    modal.querySelector('[data-st="2"]')?.classList.add("active");
    const vncUrl = sess.vnc_path || `/api/sessions/${sess.id}/vnc/vnc.html?autoconnect=1&resize=scale`;
    const frame = $("#login-vnc", modal);
    const clipBar = $("#vnc-clip-bar", modal);
    const clipInput = $("#vnc-clip-input", modal);
    const verifyingBox = $("#login-verifying", modal);
    const reloadBtn = $("#vnc-reload", modal);
    frame.src = vncUrl;

    function syncText(text) {
      if (!text) {
        toast("剪贴板内容为空", "warn");
        return;
      }
      if (pushClipboardToVnc(frame, text)) {
        toast("已同步到远程剪贴板，请在远程浏览器按 Ctrl+V 粘贴", "good");
      } else {
        toast("远程画面尚未连接就绪，请稍候再试", "warn");
      }
    }

    $("#vnc-clip-send", modal).onclick = () => {
      const val = clipInput.value;
      if (!val) return;
      syncText(val);
      clipInput.value = "";
    };
    clipInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        $("#vnc-clip-send", modal).click();
      }
    });
    $("#vnc-clip-sys", modal).onclick = async () => {
      try {
        syncText(await navigator.clipboard.readText());
      } catch {
        toast("请直接粘贴到左侧输入框后点「发送到远程剪贴板」", "warn");
        clipInput.focus();
      }
    };
    reloadBtn.onclick = () => {
      frame.src = vncUrl;
    };

    function hideVnc(verifying) {
      if (!frame.hidden) {
        frame.hidden = true;
        frame.src = "about:blank";
      }
      if (clipBar) clipBar.hidden = true;
      if (reloadBtn) reloadBtn.hidden = true;
      if (verifyingBox) verifyingBox.hidden = !verifying;
    }

    stopPoll = pollSession(
      sess.id,
      (state) => {
        const el = $("#session-status", modal);
        if (el) el.textContent = state.detail || `状态：${state.status}`;
        if (state.status === "verifying") {
          modal.querySelector('[data-st="2"]')?.classList.replace("active", "done");
          modal.querySelector('[data-st="3"]')?.classList.add("active");
          hideVnc(true);
        }
      },
      (state) => {
        $("#login-spin", modal)?.setAttribute("hidden", "");
        hideVnc(false);
        if (state.status === "success") {
          toast(`账号 ${sess.profile} 已添加并开启轮询`, "good");
          modal.querySelector('[data-st="3"]')?.classList.replace("active", "done");
          $("#login-footer", modal)?.setAttribute("hidden", "");
          const doneBox = $("#login-done", modal);
          const doneTitle = $("#login-done-title", modal);
          if (doneTitle) doneTitle.textContent = `账号 ${sess.profile} 已添加并开启轮询`;
          if (doneBox) {
            doneBox.hidden = false;
            $("#login-just-finish", modal).onclick = () => {
              closeModal(true);
              rerender();
            };
            $("#login-do-consent", modal).onclick = () => {
              closeModal(true);
              rerender();
              openFlowConsentModal(sess.profile);
            };
          } else {
            closeModal(true);
            rerender();
          }
        } else if (state.status !== "cancelled") {
          toast(`登录未完成：${state.detail || state.status}`, "bad");
          const btn = $("#cancel-login", modal);
          if (btn) {
            btn.textContent = "关闭窗口";
            btn.className = "btn btn-sm btn-subtle";
            btn.onclick = () => closeModal(true);
          }
        }
      },
    );

    $("#cancel-login", modal).onclick = async () => {
      if (stopPoll) stopPoll();
      try {
        await api(`/api/sessions/${sess.id}`, { method: "DELETE" });
      } catch {
        /* ignore */
      }
      closeModal(true);
      rerender();
    };
  }

  if (existingSession) {
    attachSession(existingSession);
    return;
  }

  const emailInput = $("#new-email", modal);
  emailInput.focus();
  emailInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      $("#start-login", modal).click();
    }
  });

  $("#abort-setup", modal).onclick = () => closeModal(true);
  $("#start-login", modal).onclick = async () => {
    const email = emailInput.value.trim();
    if (!email || !email.includes("@")) {
      toast("请输入有效的 Google 邮箱地址", "bad");
      return;
    }
    const btn = $("#start-login", modal);
    btn.disabled = true;
    btn.innerHTML = `<span class="spinner sm"></span><span>启动中…</span>`;
    try {
      const sess = await api("/api/sessions/login", {
        method: "POST",
        body: JSON.stringify({ email }),
      });
      closeModal(true);
      openLoginModal(rerender, sess);
    } catch (err) {
      toast(err.message, "bad");
      btn.disabled = false;
      btn.textContent = "打开远程浏览器";
    }
  };
}

export async function renderAccounts(main, { force = false } = {}) {
  main.innerHTML = `
    <div class="grid-3">
      ${Array(3).fill(`<div class="kpi-card"><div class="skeleton" style="height:14px;width:50%"></div><div class="skeleton" style="height:28px;width:40%"></div></div>`).join("")}
    </div>
    <div class="card"><div class="skeleton" style="height:140px;width:100%"></div></div>
  `;

  let data;
  try {
    data = await fetchOverview(force);
  } catch (err) {
    main.innerHTML = `<div class="alert alert-danger">数据加载失败：${esc(err.message)}</div>`;
    return;
  }

  const profiles = store.profiles || [];
  const credits = normalizeCredits(data.credits);
  const models = normalizeModels(data.models);
  const activeSessions = data.active_sessions || [];

  const enabledCount = profiles.filter((p) => p.enabled !== false).length;
  let modelTab = "image";

  const activeBanner = activeSessions.length
    ? `<div class="alert alert-info row-between">
        <span>检测到正在运行的登录会话（${esc(activeSessions[0].profile)}）。</span>
        <button type="button" class="btn btn-sm btn-primary" id="acc-reattach">继续登录窗口</button>
      </div>`
    : "";

  const accountCards = profiles.length
    ? `<div class="grid-2">
        ${profiles
          .map((p) => {
            const cred = credits.byProfile.get(p.name);
            const displayEmail = p.google_account || p.email || cred?.email || p.name;
            const enabled = p.enabled !== false;
            const creditStr =
              cred && typeof cred.credits === "number" ? `${cred.credits.toLocaleString()} 分` : "—";
            return `
              <article class="profile-card" style="${enabled ? "" : "opacity:0.78"}">
                <div class="row-between">
                  <div class="row" style="min-width:0;flex:1">
                    <div class="profile-avatar">${esc(displayEmail.slice(0, 2).toUpperCase())}</div>
                    <div style="min-width:0">
                      <div class="row" style="gap:6px">
                        <strong style="word-break:break-all">${esc(displayEmail)}</strong>
                      </div>
                      <div class="row" style="gap:6px;margin-top:4px">
                        ${profileBadge(p)}
                        <span class="badge ${enabled ? "badge-accent" : "badge-warn"}">${enabled ? "参与轮询" : "已停用"}</span>
                        ${p.pool_last_used_at ? `<span class="text-xs muted tabular">最近调度 ${formatTime(p.pool_last_used_at)}</span>` : ""}
                      </div>
                    </div>
                  </div>
                  <div class="row" style="gap:12px;flex-shrink:0">
                    <div style="text-align:right">
                      <div class="text-xs muted">Flow 积分</div>
                      <div class="tabular" style="font-size:17px;font-weight:700">${esc(creditStr)}</div>
                    </div>
                    <label class="switch" title="${enabled ? "点击停用（移出轮询池）" : "点击启用（重新加入轮询池）"}">
                      <input type="checkbox" data-toggle-acc="${esc(p.name)}" ${enabled ? "checked" : ""} />
                      <span class="switch-track"></span>
                    </label>
                  </div>
                </div>
                ${
                  !enabled && p.disabled_reason
                    ? `<div class="alert alert-warn text-xs">${esc(p.disabled_reason)}${p.disabled_at ? `（${formatTime(p.disabled_at)}）` : ""}</div>`
                    : ""
                }
                ${p.status_error ? `<div class="text-xs text-danger">${esc(p.status_error)}</div>` : ""}
                <div class="row" style="padding-top:10px;border-top:1px solid var(--border);gap:8px">
                  <button type="button" class="btn btn-sm btn-subtle" data-act="renew" data-name="${esc(p.name)}">续期</button>
                  <span class="spacer"></span>
                  <button type="button" class="btn btn-sm btn-danger" data-act="delete" data-name="${esc(p.name)}" data-email="${esc(displayEmail)}">移除账号</button>
                </div>
              </article>
            `;
          })
          .join("")}
      </div>`
    : `<div class="empty-state">
        <div class="empty-icon">${icon("users")}</div>
        <strong>尚未添加 Google 账号</strong>
        <button type="button" class="btn btn-primary" id="empty-add-btn">${icon("plus")}<span>添加账号</span></button>
      </div>`;

  function renderModelList() {
    if (data.models_error) {
      return `<div class="alert alert-danger">模型查询失败：${esc(data.models_error)}</div>`;
    }
    const list = modelTab === "image" ? models.imageModels : models.videoModels;
    const aspects = modelTab === "image" ? models.imageAspects : models.videoAspects;
    const cards = list
      .map((m) => {
        const aliases = Array.isArray(m.aliases) ? m.aliases : [];
        const primaryId = aliases[0] || m.name;
        const durs = Array.isArray(m.durations) ? m.durations : [];
        return `
          <div class="model-card">
            <div class="row-between">
              <div>
                <strong>${esc(m.label || m.name)}</strong>
                <div class="mono text-xs muted">模型 ID：<code>${esc(primaryId)}</code></div>
              </div>
              <div class="row" style="gap:5px">
                ${m.retires_on ? `<span class="badge badge-warn">停用日 ${esc(m.retires_on)}</span>` : `<span class="badge badge-ok">可用</span>`}
              </div>
            </div>
            <div class="row" style="gap:6px">
              ${typeof m.ref_cap === "number" ? `<span class="badge">参考图上限 ${m.ref_cap}</span>` : ""}
              ${durs.length ? `<span class="badge">时长 ${durs[0]}~${durs[durs.length - 1]}s</span>` : ""}
              ${aliases.length > 1 ? `<span class="text-xs muted">别名：${aliases.slice(1).map((a) => `<code>${esc(a)}</code>`).join(" ")}</span>` : ""}
            </div>
          </div>
        `;
      })
      .join("");

    const aspectsHtml = aspects.length
      ? `<div class="row" style="margin-top:12px;gap:6px">
          <span class="text-xs muted">支持画幅：</span>
          ${aspects.map((a) => `<span class="badge tabular">${esc(a.ratio)}</span>`).join("")}
        </div>`
      : "";

    return `<div class="grid-2">${cards || `<p class="muted text-sm">暂无模型</p>`}</div>${aspectsHtml}`;
  }

  main.innerHTML = `
    ${activeBanner}

    <div class="grid-3">
      <div class="kpi-card">
        <div class="kpi-top"><span>已启用账号</span><span class="kpi-icon">${icon("users")}</span></div>
        <div class="kpi-val">${enabledCount} / ${profiles.length}</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-top"><span>总可用积分</span><span class="kpi-icon">${icon("coins")}</span></div>
        <div class="kpi-val">${data.credits_error ? "异常" : credits.total.toLocaleString()}</div>
        ${data.credits_error ? `<div class="kpi-foot">${esc(data.credits_error)}</div>` : ""}
      </div>
      <div class="kpi-card">
        <div class="kpi-top"><span>可用模型</span><span class="kpi-icon">${icon("cpu")}</span></div>
        <div class="kpi-val">${models.imageModels.length + models.videoModels.length}</div>
        <div class="kpi-foot">图片 ${models.imageModels.length} · 视频 ${models.videoModels.length}</div>
      </div>
    </div>

    <section class="card">
      <div class="card-head">
        <div>
          <div class="card-title">账号列表</div>
          <div class="card-sub">遇 429 或额度耗尽自动切换下一启用账号</div>
        </div>
        <div class="row">
          ${profiles.length ? `<button type="button" id="renew-all" class="btn btn-sm btn-subtle">全部续期</button>` : ""}
          <button type="button" id="add-account" class="btn btn-sm btn-primary">${icon("plus")}<span>添加账号</span></button>
        </div>
      </div>
      ${accountCards}
    </section>

    <section class="card">
      <div class="card-head">
        <div class="card-title">可用模型</div>
        <div class="tabs" id="acc-model-tabs">
          <button type="button" class="tab-btn active" data-mtab="image">${icon("image")}<span>图片模型 (${models.imageModels.length})</span></button>
          <button type="button" class="tab-btn" data-mtab="video">${icon("video")}<span>视频模型 (${models.videoModels.length})</span></button>
        </div>
      </div>
      <div id="acc-model-body">${renderModelList()}</div>
    </section>
  `;

  const rerender = () => renderAccounts(main, { force: true });
  $("#add-account", main).onclick = () => openLoginModal(rerender);
  $("#empty-add-btn", main)?.addEventListener("click", () => openLoginModal(rerender));
  $("#acc-reattach", main)?.addEventListener("click", () => {
    const s = activeSessions[0];
    if (s?.kind === "open") {
      openFlowConsentModal(s.profile, { existingSession: s, onDone: rerender });
    } else {
      openLoginModal(rerender, s);
    }
  });

  $("#acc-model-tabs", main).addEventListener("click", (e) => {
    const btn = e.target.closest("[data-mtab]");
    if (!btn) return;
    modelTab = btn.dataset.mtab;
    main.querySelectorAll("[data-mtab]").forEach((b) => b.classList.toggle("active", b === btn));
    $("#acc-model-body", main).innerHTML = renderModelList();
  });

  // 独立账号启停开关
  main.querySelectorAll("[data-toggle-acc]").forEach((inp) => {
    inp.addEventListener("change", async () => {
      const name = inp.dataset.toggleAcc;
      const enabled = inp.checked;
      inp.disabled = true;
      try {
        await api(`/api/profiles/${encodeURIComponent(name)}/toggle`, {
          method: "PATCH",
          body: JSON.stringify({ enabled }),
        });
        toast(`已${enabled ? "开启" : "停用"}账号 ${name}`, "good", 2200);
        rerender();
      } catch (err) {
        toast(err.message, "bad");
        inp.checked = !enabled;
        inp.disabled = false;
      }
    });
  });

  $("#renew-all", main)?.addEventListener("click", async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    btn.textContent = "续期中…";
    try {
      await api("/api/profiles/renew-all", { method: "POST" });
      toast("全部账号续期完成", "good");
      rerender();
    } catch (err) {
      toast(err.message, "bad");
      btn.disabled = false;
      btn.textContent = "全部续期";
    }
  });

  main.querySelectorAll("[data-act]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const name = btn.dataset.name;
      const email = btn.dataset.email || name;
      const act = btn.dataset.act;
      if (act === "delete") {
        const ok = await confirmDialog({
          title: `移除账号 · ${email}`,
          bodyText: `确定移除账号「${email}」的登录数据吗？移除后可随时重新登录。`,
          confirmLabel: "确认移除",
          danger: true,
        });
        if (!ok) return;
        btn.disabled = true;
        try {
          await api(`/api/profiles/${encodeURIComponent(name)}`, { method: "DELETE" });
          toast(`已移除账号 ${email}`, "good");
          rerender();
        } catch (err) {
          toast(err.message, "bad");
          btn.disabled = false;
        }
        return;
      }

      if (act === "renew") {
        const old = btn.textContent;
        btn.disabled = true;
        btn.textContent = "续期中…";
        try {
          await api(`/api/profiles/${encodeURIComponent(name)}/renew`, { method: "POST" });
          toast(`账号 ${email} 续期完成`, "good");
          rerender();
        } catch (err) {
          toast(err.message, "bad");
          btn.disabled = false;
          btn.textContent = old;
        }
      }
    });
  });
}
