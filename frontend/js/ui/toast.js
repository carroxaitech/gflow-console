/** Toast 通知组件 */
import { $, esc } from "../utils.js";

export function toast(message, kind = "info", durationMs = null) {
  const root = $("#toast-root");
  if (!root) return;
  const el = document.createElement("div");
  el.className = `toast ${kind}`;
  el.innerHTML = `
    <span>${esc(message)}</span>
    <button type="button" class="toast-close" aria-label="关闭通知">×</button>
  `;
  const remove = () => {
    if (el.parentNode) el.remove();
  };
  el.querySelector(".toast-close").onclick = remove;
  root.appendChild(el);
  const ttl = durationMs ?? (kind === "bad" ? 8000 : 4200);
  if (ttl > 0) setTimeout(remove, ttl);
}
