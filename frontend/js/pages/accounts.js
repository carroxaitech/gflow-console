/** 账号与模型页（默认首页）：非阻塞秒开 + 异步积分刷新 + 主动上传确认 + 模型能力说明与直达画布 */
import { api } from "../api.js";
import {
  fetchCredits,
  fetchOverview,
  fetchSingleProfileCredit,
  saveCanvasDraft,
  store,
  subscribe,
} from "../store.js";
import {
  $,
  cleanModelLabel,
  esc,
  formatTime,
  getModelCapabilities,
  isFlowAvailableModel,
  normalizeCredits,
  normalizeModels,
  primaryModelId,
} from "../utils.js";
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
            如需使用垫图或图生视频，可顺手完成 Flow 一次性上传确认（后续也可随时在账号卡片上点击「上传确认」）。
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
        toast("请直接粘贴到左侧输入框后点「发送到远程」", "warn");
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

export async function renderAccounts(main, { force = false, navigate } = {}) {
  main.innerHTML = `
    <div class="grid-3">
      ${Array(3).fill(`<div class="kpi-card"><div class="skeleton" style="height:14px;width:50%"></div><div class="skeleton" style="height:28px;width:40%"></div></div>`).join("")}
    </div>
    <div class="card"><div class="skeleton" style="height:140px;width:100%"></div></div>
  `;

  let data;
  try {
    // 非阻塞首屏加载：先立即拿到账号列表与模型，积分走异步独立拉取
    data = await fetchOverview(force, { includeCredits: false });
  } catch (err) {
    main.innerHTML = `<div class="alert alert-danger">数据加载失败：${esc(err.message)}</div>`;
    return;
  }

  let modelTab = "image";
  let unsubscribe = null;
  const models = normalizeModels(data.models);
  const flowImageModels = models.imageModels.filter(isFlowAvailableModel);
  const flowVideoModels = models.videoModels.filter(isFlowAvailableModel);
  const activeSessions = data.active_sessions || [];

  function renderCreditsSummaryIntoDom() {
    const credits = normalizeCredits(store.creditsRaw);
    const valEl = $("#acc-credits-val", main);
    const footEl = $("#acc-credits-foot", main);
    const refreshBtn = $("#acc-credits-refresh", main);

    if (refreshBtn) {
      refreshBtn.disabled = store.creditsLoading;
      refreshBtn.textContent = store.creditsLoading ? "查询中…" : "刷新积分";
    }

    if (valEl) {
      if (store.creditsLoading && !credits.hasData) {
        valEl.innerHTML = `<span class="row" style="gap:8px;font-size:16px;font-weight:550;color:var(--muted)"><span class="spinner sm"></span><span>查询中…</span></span>`;
      } else if (store.creditsError && !credits.hasData) {
        valEl.textContent = "查询异常";
      } else if (credits.hasData) {
        valEl.textContent = credits.total.toLocaleString();
      } else {
        valEl.textContent = "—";
      }
    }

    if (footEl) {
      if (store.creditsError) {
        footEl.textContent = store.creditsError;
      } else if (store.creditsLoading && credits.hasData) {
        footEl.textContent = "正在后台更新最新积分…";
      } else if (store.creditsCachedAt) {
        footEl.textContent = `更新于 ${formatTime(store.creditsCachedAt)}`;
      } else {
        footEl.textContent = "视频按次消耗，图片走每日免费额度";
      }
    }

    main.querySelectorAll("[data-profile-credit]").forEach((el) => {
      const pname = el.dataset.profileCredit;
      const cred = credits.byProfile.get(pname);
      if (cred && typeof cred.credits === "number") {
        el.textContent = `${cred.credits.toLocaleString()} 分`;
      } else if (store.creditsLoading) {
        el.innerHTML = `<span class="text-xs muted">查询中…</span>`;
      } else if (cred?.error) {
        el.innerHTML = `<span class="text-xs text-warn" title="${esc(cred.error)}">异常</span>`;
      } else {
        el.textContent = "—";
      }
    });
  }

  function renderProfileCards() {
    const profiles = store.profiles || [];
    const credits = normalizeCredits(store.creditsRaw);
    const enabledCount = profiles.filter((p) => p.enabled !== false).length;
    const disabledCount = profiles.length - enabledCount;

    const kpiAcc = $("#acc-enabled-val", main);
    if (kpiAcc) kpiAcc.textContent = `${enabledCount} / ${profiles.length}`;
    const enableAllBtn = $("#enable-all-acc", main);
    if (enableAllBtn) enableAllBtn.hidden = disabledCount === 0;

    const listEl = $("#acc-profile-list", main);
    if (!listEl) return;

    if (!profiles.length) {
      listEl.innerHTML = `<div class="empty-state">
        <div class="empty-icon">${icon("users")}</div>
        <strong>尚未添加 Google 账号</strong>
        <button type="button" class="btn btn-primary" id="empty-add-btn">${icon("plus")}<span>添加账号</span></button>
      </div>`;
      $("#empty-add-btn", main)?.addEventListener("click", () => openLoginModal(rerender));
      return;
    }

    listEl.innerHTML = `<div class="grid-2">
      ${profiles
        .map((p) => {
          const cred = credits.byProfile.get(p.name);
          const displayEmail = p.google_account || p.email || cred?.email || p.name;
          const enabled = p.enabled !== false;
          const creditHtml =
            cred && typeof cred.credits === "number"
              ? `${esc(cred.credits.toLocaleString())} 分`
              : store.creditsLoading
                ? `<span class="text-xs muted">查询中…</span>`
                : "—";
          return `
            <article class="profile-card" data-pcard="${esc(p.name)}" style="${enabled ? "" : "opacity:0.82"}">
              <div class="row-between">
                <div class="row" style="min-width:0;flex:1">
                  <div class="profile-avatar">${esc(displayEmail.slice(0, 2).toUpperCase())}</div>
                  <div style="min-width:0">
                    <div class="row" style="gap:6px">
                      <strong style="word-break:break-all">${esc(displayEmail)}</strong>
                    </div>
                    <div class="row" style="gap:6px;margin-top:4px">
                      ${profileBadge(p)}
                      <span class="badge ${enabled ? "badge-accent" : "badge-warn"}" data-pstate="${esc(p.name)}">${enabled ? "参与轮询" : "已停用"}</span>
                      ${p.pool_last_used_at ? `<span class="text-xs muted tabular">最近调度 ${formatTime(p.pool_last_used_at)}</span>` : ""}
                    </div>
                  </div>
                </div>
                <div class="row" style="gap:10px;flex-shrink:0">
                  <div style="text-align:right">
                    <div class="row" style="justify-content:flex-end;gap:4px">
                      <span class="text-xs muted">Flow 积分</span>
                      <button type="button" class="icon-btn" style="width:20px;height:20px;padding:3px;border:none;background:transparent" data-act="refresh-credit" data-name="${esc(p.name)}" data-email="${esc(displayEmail)}" title="单独刷新此账号积分">${icon("refresh")}</button>
                    </div>
                    <div class="tabular" style="font-size:17px;font-weight:700" data-profile-credit="${esc(p.name)}">${creditHtml}</div>
                  </div>
                  <label class="switch" title="${enabled ? "点击停用（移出轮询池）" : "点击启用（重新加入轮询池）"}">
                    <input type="checkbox" data-toggle-acc="${esc(p.name)}" data-email="${esc(displayEmail)}" ${enabled ? "checked" : ""} />
                    <span class="switch-track"></span>
                  </label>
                </div>
              </div>
              ${
                !enabled && p.disabled_reason
                  ? `<div class="alert alert-warn text-xs stack" style="gap:6px">
                      <div>${esc(p.disabled_reason)}${p.disabled_at ? `（${formatTime(p.disabled_at)}）` : ""}</div>
                      ${
                        p.last_error
                          ? `<details class="fold" style="background:transparent">
                              <summary style="padding:4px 8px;font-size:11px">查看原始错误</summary>
                              <div class="fold-body" style="padding:8px"><pre style="font-size:11px">${esc(p.last_error)}</pre></div>
                            </details>`
                          : ""
                      }
                    </div>`
                  : ""
              }
              ${p.status_error ? `<div class="text-xs text-danger">${esc(p.status_error)}</div>` : ""}
              <div class="row" style="padding-top:10px;border-top:1px solid var(--border);gap:8px">
                <button type="button" class="btn btn-sm btn-subtle" data-act="renew" data-name="${esc(p.name)}" data-email="${esc(displayEmail)}">续期</button>
                <button type="button" class="btn btn-sm btn-subtle" data-act="consent" data-name="${esc(p.name)}" data-email="${esc(displayEmail)}" title="打开远程 Google Flow 完成图片上传版权确认">上传确认</button>
                <span class="spacer"></span>
                <button type="button" class="btn btn-sm btn-danger" data-act="delete" data-name="${esc(p.name)}" data-email="${esc(displayEmail)}">移除账号</button>
              </div>
            </article>
          `;
        })
        .join("")}
    </div>`;

    bindProfileEvents();
  }

  function renderModelList() {
    if (data.models_error) {
      return `<div class="alert alert-danger">模型查询失败：${esc(data.models_error)}</div>`;
    }
    const kind = modelTab;
    const list = kind === "image" ? flowImageModels : flowVideoModels;
    const aspects = kind === "image" ? models.imageAspects : models.videoAspects;

    const cards = list
      .map((m) => {
        const primaryId = primaryModelId(m);
        const cap = getModelCapabilities(kind, m, models);
        return `
          <div class="model-card">
            <div class="row-between">
              <div style="min-width:0">
                <strong>${esc(cleanModelLabel(m))}</strong>
                <div class="mono text-xs muted">模型 ID：<code>${esc(primaryId)}</code></div>
              </div>
              <div class="row" style="gap:5px;flex-shrink:0">
                <span class="badge badge-accent">${esc(cap.badge)}</span>
                <button type="button" class="btn btn-sm btn-subtle" data-use-model="${esc(primaryId)}" data-use-kind="${kind}">去画布使用</button>
              </div>
            </div>
            <div class="text-xs muted">${esc(cap.summary)}</div>
            <div class="row" style="gap:6px">
              <span class="badge badge-ok">${esc(cap.costText)}</span>
              <span class="badge">参考图上限 ${cap.refCap} 张</span>
              ${cap.supportsResolution ? `<span class="badge badge-info">分辨率 ${cap.resolutions.join(" / ")}</span>` : ""}
              ${cap.supportsDuration ? `<span class="badge badge-info">时长 ${cap.durations[0]}~${cap.durations[cap.durations.length - 1]}s</span>` : ""}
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

    return `<div class="grid-2">${cards || `<p class="muted text-sm">暂无可用模型</p>`}</div>${aspectsHtml}`;
  }

  const profiles = store.profiles || [];
  const enabledCount = profiles.filter((p) => p.enabled !== false).length;
  const activeBanner = activeSessions.length
    ? `<div class="alert alert-info row-between">
        <span>检测到正在运行的远程浏览器会话（${esc(activeSessions[0].profile)}）。</span>
        <button type="button" class="btn btn-sm btn-primary" id="acc-reattach">继续窗口</button>
      </div>`
    : "";

  main.innerHTML = `
    ${activeBanner}

    <div class="grid-3">
      <div class="kpi-card">
        <div class="kpi-top"><span>已启用账号</span><span class="kpi-icon">${icon("users")}</span></div>
        <div class="kpi-val" id="acc-enabled-val">${enabledCount} / ${profiles.length}</div>
        <div class="kpi-foot">轮询池自动故障转移</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-top">
          <span>总可用积分</span>
          <button type="button" id="acc-credits-refresh" class="btn btn-sm btn-subtle" style="height:24px;padding:0 8px;font-size:11.5px">刷新积分</button>
        </div>
        <div class="kpi-val" id="acc-credits-val">—</div>
        <div class="kpi-foot" id="acc-credits-foot">正在加载积分…</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-top"><span>Flow 可用模型</span><span class="kpi-icon">${icon("cpu")}</span></div>
        <div class="kpi-val">${flowImageModels.length + flowVideoModels.length}</div>
        <div class="kpi-foot">图片 ${flowImageModels.length} · 视频 ${flowVideoModels.length}</div>
      </div>
    </div>

    <section class="card">
      <div class="card-head">
        <div>
          <div class="card-title">账号列表</div>
          <div class="card-sub">遇 429 或额度耗尽自动切换下一启用账号；垫图前可点「上传确认」完成 Flow 一次性授权</div>
        </div>
        <div class="row">
          <button type="button" id="enable-all-acc" class="btn btn-sm btn-subtle" ${profiles.some((p) => p.enabled === false) ? "" : "hidden"}>全部启用</button>
          ${profiles.length ? `<button type="button" id="renew-all" class="btn btn-sm btn-subtle">全部续期</button>` : ""}
          <button type="button" id="add-account" class="btn btn-sm btn-primary">${icon("plus")}<span>添加账号</span></button>
        </div>
      </div>
      <div id="acc-profile-list"></div>
    </section>

    <section class="card">
      <div class="card-head">
        <div class="card-title">Flow 可用模型</div>
        <div class="tabs" id="acc-model-tabs">
          <button type="button" class="tab-btn active" data-mtab="image">${icon("image")}<span>图片模型 (${flowImageModels.length})</span></button>
          <button type="button" class="tab-btn" data-mtab="video">${icon("video")}<span>视频模型 (${flowVideoModels.length})</span></button>
        </div>
      </div>
      <div id="acc-model-body">${renderModelList()}</div>
    </section>
  `;

  const rerender = () => renderAccounts(main, { force: true, navigate });

  function bindModelActions() {
    $("#acc-model-body", main).querySelectorAll("[data-use-model]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const kind = btn.dataset.useKind === "video" ? "video" : "image";
        const modelId = btn.dataset.useModel;
        store.generateTab = kind;
        store.canvasDraft[kind].model = modelId;
        if (kind === "image" && !modelId.includes("nano3")) {
          store.canvasDraft.image.resolution = "";
        }
        if (kind === "video" && !modelId.includes("omni")) {
          store.canvasDraft.video.resolution = "";
        }
        saveCanvasDraft();
        if (typeof navigate === "function") navigate("canvas");
      });
    });
  }

  function bindProfileEvents() {
    // 独立开关：原地乐观更新，不再全页阻塞刷新积分
    main.querySelectorAll("[data-toggle-acc]").forEach((inp) => {
      inp.addEventListener("change", async () => {
        const name = inp.dataset.toggleAcc;
        const email = inp.dataset.email || name;
        const enabled = inp.checked;
        inp.disabled = true;
        try {
          const res = await api(`/api/profiles/${encodeURIComponent(name)}/toggle`, {
            method: "PATCH",
            body: JSON.stringify({ enabled }),
          });
          const row = store.profiles.find((p) => p.name === name);
          if (row) {
            row.enabled = enabled;
            row.disabled_reason = res.disabled_reason || "";
            row.disabled_at = res.disabled_at || null;
            row.last_error = res.last_error || "";
          }
          toast(`已${enabled ? "启用" : "停用"}账号 ${email}`, "good", 2000);
          renderProfileCards();
          renderCreditsSummaryIntoDom();
        } catch (err) {
          toast(err.message, "bad");
          inp.checked = !enabled;
          inp.disabled = false;
        }
      });
    });

    main.querySelectorAll("[data-act]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const name = btn.dataset.name;
        const email = btn.dataset.email || name;
        const act = btn.dataset.act;

        if (act === "consent") {
          openFlowConsentModal(name, { onDone: rerender });
          return;
        }

        if (act === "refresh-credit") {
          btn.disabled = true;
          const creditEl = main.querySelector(`[data-profile-credit="${CSS.escape(name)}"]`);
          if (creditEl) creditEl.innerHTML = `<span class="text-xs muted">查询中…</span>`;
          try {
            await fetchSingleProfileCredit(name);
            toast(`已刷新 ${email} 积分`, "good", 1800);
          } catch (err) {
            toast(`刷新积分失败：${err.message}`, "bad");
          } finally {
            btn.disabled = false;
            renderCreditsSummaryIntoDom();
          }
          return;
        }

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
            store.profiles = store.profiles.filter((p) => p.name !== name);
            toast(`已移除账号 ${email}`, "good");
            renderProfileCards();
            renderCreditsSummaryIntoDom();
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

  renderProfileCards();
  renderCreditsSummaryIntoDom();
  bindModelActions();

  $("#add-account", main).onclick = () => openLoginModal(rerender);
  $("#acc-reattach", main)?.addEventListener("click", () => {
    const s = activeSessions[0];
    if (s?.kind === "open") {
      openFlowConsentModal(s.profile, { existingSession: s, onDone: rerender });
    } else {
      openLoginModal(rerender, s);
    }
  });

  $("#acc-credits-refresh", main).onclick = () => {
    fetchCredits({ force: true })
      .then(() => toast("积分已更新", "good", 1800))
      .catch((err) => toast(`积分刷新失败：${err.message}`, "bad"));
  };

  $("#enable-all-acc", main)?.addEventListener("click", async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    try {
      const res = await api("/api/profiles/enable-all", { method: "POST" });
      for (const p of store.profiles) {
        p.enabled = true;
        p.disabled_reason = "";
        p.disabled_at = null;
        p.last_error = "";
      }
      toast(`已重新启用 ${res.count || 0} 个账号`, "good");
      renderProfileCards();
      renderCreditsSummaryIntoDom();
    } catch (err) {
      toast(err.message, "bad");
    } finally {
      btn.disabled = false;
    }
  });

  $("#acc-model-tabs", main).addEventListener("click", (e) => {
    const btn = e.target.closest("[data-mtab]");
    if (!btn) return;
    modelTab = btn.dataset.mtab;
    main.querySelectorAll("[data-mtab]").forEach((b) => b.classList.toggle("active", b === btn));
    $("#acc-model-body", main).innerHTML = renderModelList();
    bindModelActions();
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

  unsubscribe = subscribe(() => {
    if (!document.body.contains(main)) {
      unsubscribe?.();
      return;
    }
    renderCreditsSummaryIntoDom();
  });

  // 后台异步拉取积分（不阻塞页面交互）
  if (profiles.length && (force || data.credits_stale || !store.creditsRaw)) {
    fetchCredits({ force }).catch(() => {
      /* 错误状态由 renderCreditsSummaryIntoDom 展示 */
    });
  }

  return () => unsubscribe?.();
}
