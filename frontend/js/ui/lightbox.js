/** 媒体灯箱全屏预览组件（支持图片与视频播放及下载） */
import { $, esc } from "../utils.js";
import { icon } from "../icons.js";

export function closeLightbox() {
  const root = $("#lightbox-root");
  if (root) root.innerHTML = "";
}

export function openLightbox({ url, downloadUrl, name = "", kind = "image", meta = "" }) {
  const root = $("#lightbox-root");
  const mediaEl =
    kind === "video"
      ? `<video src="${esc(url)}" controls autoplay playsinline></video>`
      : `<img src="${esc(url)}" alt="${esc(name)}" />`;
  root.innerHTML = `
    <div class="lightbox-backdrop">
      <div class="lightbox-bar">
        <div>
          <strong>${esc(name || "预览")}</strong>
          ${meta ? `<span class="muted text-xs" style="margin-left:10px">${esc(meta)}</span>` : ""}
        </div>
        <div class="row">
          ${downloadUrl ? `<a class="btn btn-sm btn-primary" href="${esc(downloadUrl)}" download>${icon("download")}<span>下载原文件</span></a>` : ""}
          <button type="button" class="icon-btn" id="lb-close" title="关闭 (ESC)">${icon("close")}</button>
        </div>
      </div>
      <div class="lightbox-stage">${mediaEl}</div>
    </div>
  `;
  $("#lb-close", root).onclick = closeLightbox;
  $(".lightbox-stage", root).addEventListener("click", (e) => {
    if (e.target === e.currentTarget) closeLightbox();
  });
}
