/** 应用总入口（精简 4 核心页面版 v0.4.0） */
import { api, setUnauthorizedHandler } from "./api.js";
import { getRunningJob, resetSessionState, store, subscribe } from "./store.js";
import { $, $$, formatElapsed } from "./utils.js";
import { hydrateIcons, icon } from "./icons.js";
import { toast } from "./ui/toast.js";
import { closeModal, confirmDialog } from "./ui/modal.js";
import { closeLightbox } from "./ui/lightbox.js";

import { renderAccounts } from "./pages/accounts.js";
import { renderMcp } from "./pages/mcp.js";
import { renderCanvas } from "./pages/canvas.js";
import { renderGateway } from "./pages/gateway.js";

const ROUTES = {
  accounts: { title: "账号与模型", sub: "", render: renderAccounts },
  mcp: { title: "MCP 接入", sub: "", render: renderMcp },
  canvas: { title: "创作画布", sub: "", render: renderCanvas },
  gateway: { title: "API 网关", sub: "", render: renderGateway },
};

let pageCleanup = null;
let navSeq = 0;

function applyTheme(theme) {
  const next = theme === "light" ? "light" : "dark";
  document.documentElement.setAttribute("data-theme", next);
  try {
    localStorage.setItem("gflow_theme", next);
  } catch {
    /* ignore */
  }
  const btn = $("#theme-toggle");
  if (btn) btn.innerHTML = icon(next === "dark" ? "sun" : "moon");
}

function toggleTheme() {
  const cur = document.documentElement.getAttribute("data-theme") || "dark";
  applyTheme(cur === "dark" ? "light" : "dark");
}

function setSidebarOpen(open) {
  $("#sidebar")?.classList.toggle("open", open);
  const overlay = $("#sidebar-overlay");
  if (overlay) overlay.hidden = !open;
}

function syncChrome() {
  const dot = $("#service-fab-dot");
  const txt = $("#service-fab-text");
  if (store.serviceInfo && dot && txt) {
    const up = Boolean(store.serviceInfo.serve_running);
    dot.className = `status-dot ${up ? "ok" : "bad"}`;
    txt.textContent = up ? "上游运行中" : "上游未运行";
  }

  const accBadge = $("#nav-accounts-badge");
  if (accBadge) {
    accBadge.textContent = String(store.profiles.length);
    accBadge.hidden = !store.authed;
  }

  const running = getRunningJob();
  const pill = $("#running-job-pill");
  const navDot = $("#nav-gen-dot");
  if (navDot) navDot.hidden = !running;
  if (pill) {
    pill.hidden = !running;
    if (running) {
      $("#running-job-text").textContent = `${running.label} · ${formatElapsed(running.job.elapsedMs)}`;
    }
  }
}

async function refreshServiceStatus() {
  try {
    store.serviceInfo = await api("/api/service/info");
    syncChrome();
  } catch {
    /* ignore */
  }
}

function getHashSection() {
  const raw = (location.hash || "").replace(/^#/, "").trim();
  return raw in ROUTES ? raw : "accounts";
}

async function navigate(section, { force = false, updateHash = true } = {}) {
  const seq = ++navSeq;
  const key = section in ROUTES ? section : "accounts";
  store.section = key;
  if (updateHash && location.hash !== `#${key}`) {
    history.pushState(null, "", `#${key}`);
  }

  setSidebarOpen(false);
  $$("#nav .nav-item").forEach((b) => b.classList.toggle("active", b.dataset.section === key));

  const meta = ROUTES[key];
  $("#topbar-title").textContent = meta.title;
  const subEl = $("#topbar-subtitle");
  if (subEl) {
    subEl.textContent = meta.sub || "";
    subEl.hidden = !meta.sub;
  }

  if (typeof pageCleanup === "function") {
    try {
      pageCleanup();
    } catch {
      /* ignore */
    }
    pageCleanup = null;
  }

  const main = $("#main");
  const host = document.createElement("div");
  host.className = "stack";
  host.style.gap = "20px";
  main.replaceChildren(host);

  try {
    const cleanup = await meta.render(host, { force, navigate: (s) => navigate(s) });
    if (seq !== navSeq) {
      if (typeof cleanup === "function") cleanup();
      return;
    }
    if (typeof cleanup === "function") pageCleanup = cleanup;
  } catch (err) {
    if (seq === navSeq) {
      host.innerHTML = `<div class="alert alert-danger">页面渲染异常：${err.message}</div>`;
    }
  }
  if (seq === navSeq) syncChrome();
}

function showLogin(expiredNotice = false) {
  closeModal(true);
  closeLightbox();
  resetSessionState();
  $("#app-view").hidden = true;
  $("#login-view").hidden = false;
  const errEl = $("#login-error");
  if (expiredNotice) {
    errEl.textContent = "会话已过期，请重新登录。";
    errEl.hidden = false;
  } else {
    errEl.hidden = true;
  }
  $("#login-password").value = "";
  $("#login-password").focus();
}

function showApp(version) {
  store.authed = true;
  if (version) {
    store.version = version;
    const bv = $("#brand-version");
    if (bv) bv.textContent = `v${version}`;
  }
  $("#login-view").hidden = true;
  $("#app-view").hidden = false;
  refreshServiceStatus();
  navigate(getHashSection(), { updateHash: false });
}

function bindGlobalEvents() {
  hydrateIcons(document);
  applyTheme(document.documentElement.getAttribute("data-theme") || "dark");

  const pwdInput = $("#login-password");
  const togglePwdBtn = $("#toggle-pwd-btn");
  let pwdVisible = false;
  togglePwdBtn.innerHTML = icon("eye");
  togglePwdBtn.onclick = () => {
    pwdVisible = !pwdVisible;
    pwdInput.type = pwdVisible ? "text" : "password";
    togglePwdBtn.innerHTML = icon(pwdVisible ? "eyeOff" : "eye");
  };

  $("#mobile-menu-btn").innerHTML = icon("menu");
  $("#mobile-menu-btn").onclick = () => setSidebarOpen(true);
  $("#sidebar-overlay").onclick = () => setSidebarOpen(false);
  $("#theme-toggle").onclick = toggleTheme;
  $("#login-theme-toggle").onclick = toggleTheme;

  $("#nav").addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-section]");
    if (btn) navigate(btn.dataset.section);
  });

  $("#topbar-refresh").onclick = () => {
    refreshServiceStatus();
    navigate(store.section, { force: true, updateHash: false });
    toast("已刷新", "info", 1600);
  };

  $("#running-job-pill").onclick = () => navigate("canvas");

  // 右下角重启上游服务按钮
  $("#service-fab-restart").onclick = async () => {
    const ok = await confirmDialog({
      title: "重启上游 gflow 服务",
      bodyText: "将重启上游 gflow serve 容器（令牌与账号不受影响，进行中的生成任务会中断）。",
      confirmLabel: "确认重启",
      danger: true,
    });
    if (!ok) return;
    const btn = $("#service-fab-restart");
    btn.disabled = true;
    btn.textContent = "重启中…";
    try {
      await api("/api/service/restart", { method: "POST", body: JSON.stringify({ confirm: true }) });
      toast("已发送上游重启指令", "good");
      setTimeout(() => {
        refreshServiceStatus();
        btn.disabled = false;
        btn.textContent = "重启上游";
      }, 3000);
    } catch (err) {
      toast(err.message, "bad");
      btn.disabled = false;
      btn.textContent = "重启上游";
    }
  };

  window.addEventListener("hashchange", () => {
    if (store.authed) navigate(getHashSection(), { updateHash: false });
  });

  $("#login-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const errEl = $("#login-error");
    const submitBtn = $("#login-submit");
    errEl.hidden = true;
    submitBtn.disabled = true;
    submitBtn.textContent = "登录中…";
    try {
      const res = await api("/api/auth/login", {
        method: "POST",
        body: JSON.stringify({ password: pwdInput.value }),
        skipAuthRedirect: true,
      });
      showApp(res?.version);
    } catch (err) {
      errEl.textContent = err.message;
      errEl.hidden = false;
    } finally {
      submitBtn.disabled = false;
      submitBtn.textContent = "登录控制台";
    }
  });

  $("#logout-btn").addEventListener("click", async () => {
    try {
      await api("/api/auth/logout", { method: "POST", skipAuthRedirect: true });
    } catch {
      /* ignore */
    }
    showLogin(false);
  });

  setUnauthorizedHandler(() => {
    if (store.authed) showLogin(true);
  });

  subscribe(syncChrome);
}

async function boot() {
  bindGlobalEvents();
  try {
    const status = await api("/api/auth/status", { skipAuthRedirect: true });
    if (status?.authenticated) {
      showApp(status?.version);
    } else {
      showLogin(false);
    }
  } catch {
    showLogin(false);
  }
}

boot();
