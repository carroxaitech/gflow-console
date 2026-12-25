/** 按需触发的远程 Google Flow 浏览器弹窗（用于完成一次性图片/视频上传版权确认） */
import { api } from "../api.js";
import { $, esc } from "../utils.js";
import { closeModal, openModal } from "./modal.js";
import { toast } from "./toast.js";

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

/** 打开指定已登录账号的远程 Flow 浏览器窗口 */
export async function openFlowConsentModal(profile, { existingSession = null, onDone } = {}) {
  let sess = existingSession;
  if (!sess) {
    toast(`正在为 ${profile} 启动远程 Google Flow…`, "info");
    try {
      sess = await api("/api/sessions/open-flow", {
        method: "POST",
        body: JSON.stringify({ profile }),
      });
    } catch (err) {
      toast(err.message, "bad");
      return;
    }
  }

  let stopPoll = null;
  let closed = false;

  const modal = openModal({
    title: `完成上传版权确认 · ${profile}`,
    wide: true,
    allowFullscreen: true,
    closable: false,
    bodyHtml: `
      <div class="alert alert-info" style="margin-bottom:10px">
        <strong>每账号仅需 1 次（不扣积分）：</strong>
        1. 打开或新建任意项目 → 2. 点上传图片并选择 <code>consent-sample.png</code> → 3. 点<strong>「同意 / Confirm」</strong>后关闭本窗口。
      </div>
      <div class="stack">
        <iframe id="open-flow-vnc" class="vnc-frame" allow="clipboard-read; clipboard-write" title="远程 Google Flow 画面"></iframe>
        <div class="row-between">
          <div class="row">
            <span class="spinner sm" id="open-flow-spin"></span>
            <span id="open-flow-status" class="text-sm">正在连接远程 Google Flow…</span>
          </div>
          <div class="row">
            <button type="button" id="open-flow-reload" class="btn btn-sm btn-subtle">重载画面</button>
            <button type="button" id="open-flow-finish" class="btn btn-sm btn-primary">已完成并关闭</button>
          </div>
        </div>
      </div>
    `,
    onClose: () => {
      if (stopPoll) stopPoll();
    },
  });

  const vncUrl = sess.vnc_path || `/api/sessions/${sess.id}/vnc/vnc.html?autoconnect=1&resize=scale`;
  const frame = $("#open-flow-vnc", modal);
  frame.src = vncUrl;

  $("#open-flow-reload", modal).onclick = () => {
    frame.src = vncUrl;
  };

  async function finishAndClose(callDelete) {
    if (closed) return;
    closed = true;
    if (stopPoll) stopPoll();
    frame.src = "about:blank";
    if (callDelete) {
      const btn = $("#open-flow-finish", modal);
      if (btn) {
        btn.disabled = true;
        btn.textContent = "正在关闭…";
      }
      try {
        await api(`/api/sessions/${sess.id}`, { method: "DELETE" });
      } catch {
        /* ignore */
      }
    }
    closeModal(true);
    toast(`账号 ${profile} 远程浏览器已关闭，可直接重新生成`, "good");
    if (typeof onDone === "function") onDone();
  }

  $("#open-flow-finish", modal).onclick = () => finishAndClose(true);

  stopPoll = pollSession(
    sess.id,
    (state) => {
      const el = $("#open-flow-status", modal);
      if (el) {
        el.textContent =
          state.status === "running"
            ? `已连接（${profile}），确认后点击右侧关闭`
            : state.detail || `状态：${state.status}`;
      }
    },
    (state) => {
      $("#open-flow-spin", modal)?.setAttribute("hidden", "");
      if (state.status === "failed" || state.status === "timeout") {
        const msg = state.detail || state.status;
        toast(`远程 Flow 启动失败：${msg}`, "bad");
        const el = $("#open-flow-status", modal);
        if (el) el.textContent = `启动失败：${msg}`;
        const btn = $("#open-flow-finish", modal);
        if (btn) {
          btn.textContent = "关闭窗口";
          btn.className = "btn btn-sm btn-subtle";
          btn.onclick = () => finishAndClose(false);
        }
        return;
      }
      finishAndClose(false);
    },
  );
}
