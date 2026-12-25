/** 精简弹窗与确认对话框组件（支持防误关与全屏切换） */
import { $, esc } from "../utils.js";
import { icon } from "../icons.js";

let currentModalCleanup = null;
let currentModalClosable = true;

export function closeModal(force = false) {
  if (!force && !currentModalClosable) return false;
  if (typeof currentModalCleanup === "function") {
    const fn = currentModalCleanup;
    currentModalCleanup = null;
    try {
      fn();
    } catch {
      /* ignore */
    }
  }
  const root = $("#modal-root");
  if (root) root.innerHTML = "";
  currentModalClosable = true;
  return true;
}

export function openModal({
  title = "",
  bodyHtml = "",
  footerHtml = "",
  wide = false,
  closable = true,
  allowFullscreen = false,
  onClose = null,
}) {
  closeModal(true);
  currentModalClosable = closable;
  currentModalCleanup = onClose;

  const root = $("#modal-root");
  root.innerHTML = `
    <div class="modal-backdrop">
      <div class="modal${wide ? " wide" : ""}" role="dialog" aria-modal="true">
        <div class="modal-head">
          <h2>${esc(title)}</h2>
          <div class="row">
            ${allowFullscreen ? `<button type="button" class="icon-btn" id="modal-fs-btn" title="切换全屏">${icon("expand")}</button>` : ""}
            ${closable ? `<button type="button" class="icon-btn" id="modal-close-btn" title="关闭">${icon("close")}</button>` : ""}
          </div>
        </div>
        <div class="modal-body">${bodyHtml}</div>
        ${footerHtml ? `<div class="modal-foot">${footerHtml}</div>` : ""}
      </div>
    </div>
  `;

  const backdrop = $(".modal-backdrop", root);
  const modal = $(".modal", root);
  if (closable) {
    backdrop.addEventListener("mousedown", (e) => {
      if (e.target === backdrop) closeModal();
    });
    const closeBtn = $("#modal-close-btn", modal);
    if (closeBtn) closeBtn.onclick = () => closeModal();
  }
  const fsBtn = $("#modal-fs-btn", modal);
  if (fsBtn) {
    fsBtn.onclick = () => modal.classList.toggle("fullscreen");
  }
  return modal;
}

export function confirmDialog({
  title = "请确认操作",
  bodyText = "",
  confirmLabel = "确认",
  danger = false,
}) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      closeModal(true);
      resolve(val);
    };
    const modal = openModal({
      title,
      bodyHtml: `<p class="text-sm">${esc(bodyText)}</p>`,
      footerHtml: `
        <button type="button" class="btn btn-subtle" id="cf-no">取消</button>
        <button type="button" class="btn ${danger ? "btn-danger" : "btn-primary"}" id="cf-yes">${esc(confirmLabel)}</button>
      `,
      onClose: () => {
        if (!settled) {
          settled = true;
          resolve(false);
        }
      },
    });
    $("#cf-no", modal).onclick = () => finish(false);
    $("#cf-yes", modal).onclick = () => finish(true);
  });
}

window.addEventListener("keydown", (e) => {
  if (e.key !== "Escape") return;
  if ($("#lightbox-root")?.innerHTML) {
    $("#lightbox-root").innerHTML = "";
    return;
  }
  if ($("#modal-root")?.innerHTML && currentModalClosable) {
    closeModal();
  }
});
