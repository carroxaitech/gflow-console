/** 创作画布页（v0.6.0）：可视化强联动画布（Prompt 优先 + 模型能力约束 + 图槽一体化 + 草稿持久化 + 作品管理） */
import { api } from "../api.js";
import {
  fetchModels,
  fetchProfiles,
  fetchTools,
  runGenerationJob,
  saveCanvasDraft,
  store,
  subscribe,
} from "../store.js";
import {
  $,
  CLASSIC_IMAGE_ASPECTS,
  cleanModelLabel,
  esc,
  estimateVideoCredits,
  extractGeneratedMedia,
  formatBytes,
  formatElapsed,
  formatTime,
  getModelCapabilities,
  isFlowAvailableModel,
  normalizeCredits,
  normalizeModels,
  primaryModelId,
} from "../utils.js";
import { icon } from "../icons.js";
import { toast } from "../ui/toast.js";
import { confirmDialog } from "../ui/modal.js";
import { openLightbox } from "../ui/lightbox.js";
import { openFlowConsentModal } from "../ui/remoteFlow.js";

function aspectPreviewSize(ratio) {
  const [w, h] = String(ratio).split(":").map(Number);
  if (!w || !h) return { w: 12, h: 12 };
  if (w >= h) {
    const bw = 14;
    const bh = Math.max(6, Math.round((bw * h) / w));
    return { w: bw, h: bh };
  }
  const bh = 14;
  const bw = Math.max(6, Math.round((bh * w) / h));
  return { w: bw, h: bh };
}

export async function renderCanvas(main, { force = false, navigate } = {}) {
  main.innerHTML = `<div class="card"><div class="row"><span class="spinner"></span><span class="muted">正在准备创作画布…</span></div></div>`;

  const [, , , mediaRes] = await Promise.allSettled([
    fetchTools(force),
    fetchModels(force),
    fetchProfiles(force),
    api("/api/media"),
  ]);

  const modelsCtx = normalizeModels(store.modelsRaw);
  const flowImageModels = modelsCtx.imageModels.filter(isFlowAvailableModel);
  const flowVideoModels = modelsCtx.videoModels.filter(isFlowAvailableModel);
  let galleryFiles = mediaRes.status === "fulfilled" ? mediaRes.value.files || [] : [];
  let galleryFilter = "all";
  let unsubscribe = null;

  function ensureDraftModelsValid() {
    const imgIds = flowImageModels.map(primaryModelId);
    if (imgIds.length && !imgIds.includes(store.canvasDraft.image.model)) {
      store.canvasDraft.image.model = imgIds.includes("nano2") ? "nano2" : imgIds[0];
    }
    const vidIds = flowVideoModels.map(primaryModelId);
    if (vidIds.length && !vidIds.includes(store.canvasDraft.video.model)) {
      store.canvasDraft.video.model = vidIds.includes("omni-1.2-flash") ? "omni-1.2-flash" : vidIds[0];
    }
    // 清理不匹配当前模型的残留字段
    const imgCap = getModelCapabilities("image", store.canvasDraft.image.model, modelsCtx);
    if (!imgCap.supportsResolution) store.canvasDraft.image.resolution = "";
    const vidCap = getModelCapabilities("video", store.canvasDraft.video.model, modelsCtx);
    if (!vidCap.supportsResolution) store.canvasDraft.video.resolution = "";
    if (
      vidCap.supportsDuration &&
      store.canvasDraft.video.mode === "i2v" &&
      store.canvasDraft.video.endFrame &&
      Number(store.canvasDraft.video.duration) > 10
    ) {
      store.canvasDraft.video.duration = 10;
    }
  }
  ensureDraftModelsValid();

  function currentTool() {
    return store.generateTab === "video" ? "gflow_generate_video" : "gflow_generate_image";
  }

  function renderProfileSelect() {
    const profiles = store.profiles || [];
    const credits = normalizeCredits(store.creditsRaw);
    const enabledList = profiles.filter((p) => p.enabled !== false);
    const disabledList = profiles.filter((p) => p.enabled === false);
    const ordered = [...enabledList, ...disabledList];
    const opts = ordered
      .map((p) => {
        const label = p.google_account || p.email || p.name;
        const cred = credits.byProfile.get(p.name);
        const credPart = cred && typeof cred.credits === "number" ? ` · ${cred.credits}分` : "";
        const suffix = p.enabled === false ? "（已停用）" : credPart;
        return `<option value="${esc(p.name)}" ${p.name === store.selectedProfile ? "selected" : ""}>${esc(label)}${esc(suffix)}</option>`;
      })
      .join("");
    return `<option value="" ${!store.selectedProfile ? "selected" : ""}>自动轮询（${enabledList.length} 个可用）</option>${opts}`;
  }

  async function uploadFileObj(file) {
    const fd = new FormData();
    fd.append("file", file);
    return api("/api/uploads", { method: "POST", body: fd });
  }

  async function attachFilesToTarget(fileList, targetSlot = "auto") {
    const kind = store.generateTab;
    const files = [...fileList].filter((f) => f && f.type.startsWith("image/"));
    if (!files.length) {
      toast("请选择图片文件（PNG / JPG / WebP 等）", "warn");
      return;
    }
    const cap = getModelCapabilities(kind, store.canvasDraft[kind].model, modelsCtx);

    for (const file of files) {
      try {
        const res = await uploadFileObj(file);
        assignUploadedItem(res, targetSlot, cap);
        toast(`已添加：${res.name}`, "good", 1800);
      } catch (err) {
        toast(`上传失败：${err.message}`, "bad");
      }
    }
    saveCanvasDraft();
    renderStudioPanel();
  }

  function assignUploadedItem(item, targetSlot, cap) {
    const kind = store.generateTab;
    if (kind === "image") {
      const refs = store.canvasDraft.image.refs;
      if (refs.length >= cap.refCap) {
        toast(`当前模型 ${cap.label} 参考图上限为 ${cap.refCap} 张，已超出上限`, "warn");
      }
      refs.push(item);
      return;
    }

    // video
    const vd = store.canvasDraft.video;
    if (targetSlot === "initial") {
      vd.mode = "i2v";
      vd.initialFrame = item;
      return;
    }
    if (targetSlot === "end") {
      vd.mode = "i2v";
      vd.endFrame = item;
      if (Number(vd.duration) > 10) {
        vd.duration = 10;
        toast("含尾帧时时长上限为 10 秒，已自动调整为 10 秒", "info", 2800);
      }
      return;
    }
    if (targetSlot === "ref" || vd.mode === "r2v") {
      vd.mode = "r2v";
      if (vd.refs.length >= cap.refCap) {
        toast(`当前模型 ${cap.label} 参考图上限为 ${cap.refCap} 张`, "warn");
      }
      vd.refs.push(item);
      return;
    }
    // t2v 或 i2v 默认进入 i2v
    vd.mode = "i2v";
    if (!vd.initialFrame) {
      vd.initialFrame = item;
    } else if (!vd.endFrame) {
      vd.endFrame = item;
      if (Number(vd.duration) > 10) {
        vd.duration = 10;
        toast("含尾帧时时长上限为 10 秒，已自动调整为 10 秒", "info", 2800);
      }
    } else {
      vd.initialFrame = item;
      toast("首尾帧均已有图，已替换首帧", "info", 2200);
    }
  }

  async function useOutputAsReference(rel) {
    try {
      const res = await api("/api/uploads/from-output", {
        method: "POST",
        body: JSON.stringify({ rel }),
      });
      const kind = store.generateTab;
      const cap = getModelCapabilities(kind, store.canvasDraft[kind].model, modelsCtx);
      assignUploadedItem(res, "auto", cap);
      saveCanvasDraft();
      renderStudioPanel();
      toast(
        kind === "video" && store.canvasDraft.video.mode === "i2v"
          ? `已加入视频首尾帧：${res.name}`
          : `已设为参考图：${res.name}`,
        "good",
      );
    } catch (err) {
      toast(err.message, "bad");
    }
  }

  function removeUploadFromServer(item) {
    if (item?.stored) {
      api(`/api/uploads/${encodeURIComponent(item.stored)}`, { method: "DELETE" }).catch(() => {});
    }
  }

  function buildSummaryText() {
    const kind = store.generateTab;
    const d = store.canvasDraft[kind];
    const cap = getModelCapabilities(kind, d.model, modelsCtx);
    if (kind === "image") {
      const parts = [cap.label, d.aspect];
      if (cap.supportsResolution && d.resolution) parts.push(d.resolution);
      parts.push(`${d.count} 张`);
      if (d.refs.length) parts.push(`${d.refs.length} 张参考图`);
      parts.push("每日免费额度");
      return parts.join(" · ");
    }
    const modeLabel = d.mode === "i2v" ? "首尾帧" : d.mode === "r2v" ? "多图参考" : "文生视频";
    const parts = [cap.label, modeLabel, d.aspect];
    if (cap.supportsDuration) parts.push(`${d.duration}s`);
    if (cap.supportsResolution) parts.push(d.resolution || "720p");
    if (d.count > 1) parts.push(`${d.count} 条`);
    const est = estimateVideoCredits({
      model: d.model,
      duration: d.duration,
      resolution: d.resolution,
      count: d.count,
    });
    parts.push(`预估 ≈ ${est.credits} 积分`);
    return parts.join(" · ");
  }

  function renderStudioPanel() {
    const panel = $("#cv-studio-panel", main);
    if (!panel) return;
    ensureDraftModelsValid();
    const kind = store.generateTab;
    const isVideo = kind === "video";
    const d = store.canvasDraft[kind];
    const cap = getModelCapabilities(kind, d.model, modelsCtx);
    const modelList = isVideo ? flowVideoModels : flowImageModels;

    // 画幅列表
    const allImageAspects = modelsCtx.imageAspects.length
      ? modelsCtx.imageAspects.map((a) => a.ratio)
      : CLASSIC_IMAGE_ASPECTS;
    const classicAspects = CLASSIC_IMAGE_ASPECTS.filter((r) => allImageAspects.includes(r));
    const extraAspects = allImageAspects.filter((r) => !CLASSIC_IMAGE_ASPECTS.includes(r));
    const isExtraAspect = !isVideo && extraAspects.includes(d.aspect);

    // 视频时长上限（含尾帧强制 <= 10s）
    const hasEndFrame = isVideo && d.mode === "i2v" && Boolean(d.endFrame);
    const maxDur = hasEndFrame ? 10 : 15;
    const durQuick = [4, 6, 8, 10, 12, 15];
    const estCredits = isVideo
      ? estimateVideoCredits({ model: d.model, duration: d.duration, resolution: d.resolution, count: d.count })
      : null;

    // 图片/视频参考图 HTML
    let mediaSlotHtml = "";
    if (!isVideo) {
      const overCap = d.refs.length > cap.refCap;
      mediaSlotHtml = `
        <div class="field">
          <div class="field-label">
            <span>参考图（可选 · 支持拖拽或 Ctrl+V 粘贴）</span>
            <span class="badge ${overCap ? "badge-danger" : ""}">${d.refs.length} / ${cap.refCap} 张</span>
          </div>
          <div id="cv-ref-drop" class="dropzone" data-slot="ref" tabindex="0">
            <div class="dropzone-title">点击、拖拽或粘贴图片到此作为参考图</div>
            <div class="dropzone-sub">也可在右侧作品墙一键点击「设为参考图」</div>
          </div>
          ${
            d.refs.length
              ? `<div class="upload-strip">
                  ${d.refs
                    .map(
                      (u, idx) => `
                      <div class="upload-thumb">
                        <button type="button" class="upload-remove" data-rm-ref="${idx}" title="移除">×</button>
                        <img src="${esc(u.url)}" alt="${esc(u.name)}" loading="lazy" />
                        <div class="upload-thumb-meta">
                          <div class="upload-thumb-name" title="${esc(u.name)}">${esc(u.name)}</div>
                        </div>
                      </div>`,
                    )
                    .join("")}
                </div>`
              : ""
          }
        </div>
      `;
    } else if (d.mode === "i2v") {
      const renderSlot = (slotKey, title, requiredHint, item) => `
        <div class="frame-slot">
          <div class="row-between">
            <span class="text-xs" style="font-weight:600">${title}</span>
            <span class="text-xs muted">${requiredHint}</span>
          </div>
          ${
            item
              ? `<div class="frame-slot-preview">
                  <img src="${esc(item.url)}" alt="${esc(item.name)}" />
                  <button type="button" class="upload-remove" data-rm-frame="${slotKey}" title="移除">×</button>
                </div>
                <div class="row-between">
                  <span class="text-xs muted" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:130px" title="${esc(item.name)}">${esc(item.name)}</span>
                  <button type="button" class="mini-tag" data-pick-slot="${slotKey}">替换</button>
                </div>`
              : `<div class="frame-slot-drop" data-slot="${slotKey}" tabindex="0">
                  <span class="text-xs" style="font-weight:550">点击或拖拽上传</span>
                  <span class="text-xs muted">${slotKey === "initial" ? "决定视频起始画面" : "可选 · 控制结尾画面"}</span>
                </div>`
          }
        </div>
      `;
      mediaSlotHtml = `
        <div class="field">
          <div class="field-label">
            <span>首尾帧图片</span>
            ${
              d.initialFrame || d.endFrame
                ? `<button type="button" class="link-btn text-xs" id="cv-swap-frames">互换首尾帧</button>`
                : `<span class="text-xs muted">首帧必填，尾帧可选</span>`
            }
          </div>
          <div class="frame-slots">
            ${renderSlot("initial", "首帧图片", "必填", d.initialFrame)}
            ${renderSlot("end", "尾帧图片", "可选 · 时长≤10s", d.endFrame)}
          </div>
        </div>
      `;
    } else if (d.mode === "r2v") {
      const overCap = d.refs.length > cap.refCap;
      mediaSlotHtml = `
        <div class="field">
          <div class="field-label">
            <span>参考图片（必填 · 至少 1 张）</span>
            <span class="badge ${overCap ? "badge-danger" : ""}">${d.refs.length} / ${cap.refCap} 张</span>
          </div>
          <div id="cv-ref-drop" class="dropzone" data-slot="ref" tabindex="0">
            <div class="dropzone-title">点击、拖拽或粘贴多张参考图到此</div>
            <div class="dropzone-sub">用于角色、道具或风格一致性参考</div>
          </div>
          ${
            d.refs.length
              ? `<div class="upload-strip">
                  ${d.refs
                    .map(
                      (u, idx) => `
                      <div class="upload-thumb">
                        <button type="button" class="upload-remove" data-rm-ref="${idx}" title="移除">×</button>
                        <img src="${esc(u.url)}" alt="${esc(u.name)}" loading="lazy" />
                        <div class="upload-thumb-meta">
                          <div class="upload-thumb-name" title="${esc(u.name)}">${esc(u.name)}</div>
                        </div>
                      </div>`,
                    )
                    .join("")}
                </div>`
              : ""
          }
        </div>
      `;
    }

    panel.innerHTML = `
      <input id="cv-hidden-file" type="file" accept="image/*" hidden />

      <!-- 1. 提示词最优先 -->
      <div class="field">
        <div class="field-label">
          <span>提示词<span class="field-req">*</span></span>
          <div class="row" style="gap:10px">
            <span class="text-xs muted">Ctrl + Enter 快速生成</span>
            ${d.prompt ? `<button type="button" class="link-btn text-xs" id="cv-clear-prompt">清空</button>` : ""}
          </div>
        </div>
        <textarea
          id="cv-prompt"
          rows="4"
          placeholder="${
            isVideo
              ? "描述画面主体、动作、镜头运动、光线氛围（支持中英文）…"
              : "描述画面主体、构图、光线、风格细节（支持中英文，可直接 Ctrl+V 粘贴参考图）…"
          }"
        >${esc(d.prompt)}</textarea>
      </div>

      ${
        isVideo
          ? `
        <!-- 2. 视频模式分段 -->
        <div class="field">
          <div class="field-label"><span>生成模式</span></div>
          <div class="tabs" id="cv-video-modes" style="width:100%">
            <button type="button" class="tab-btn ${d.mode === "t2v" ? "active" : ""}" style="flex:1;justify-content:center" data-vmode="t2v">文生视频</button>
            <button type="button" class="tab-btn ${d.mode === "i2v" ? "active" : ""}" style="flex:1;justify-content:center" data-vmode="i2v">首尾帧 / 图生</button>
            <button type="button" class="tab-btn ${d.mode === "r2v" ? "active" : ""}" style="flex:1;justify-content:center" data-vmode="r2v">多图参考</button>
          </div>
        </div>`
          : ""
      }

      <!-- 3. 模型选择（仅展示 Flow 可用模型） -->
      <div class="field">
        <div class="field-label">
          <span>模型</span>
          <span class="text-xs muted">${esc(cap.costText)}</span>
        </div>
        <div class="model-picker" id="cv-model-picker">
          ${modelList
            .map((m) => {
              const id = primaryModelId(m);
              const mCap = getModelCapabilities(kind, m, modelsCtx);
              return `
                <button type="button" class="model-option ${d.model === id ? "active" : ""}" data-model="${esc(id)}">
                  <span class="model-option-title">${esc(cleanModelLabel(m))}</span>
                  <span class="model-option-sub">${esc(mCap.badge)} · 参考≤${mCap.refCap}</span>
                </button>`;
            })
            .join("")}
        </div>
        <div class="cv-cap-bar">
          <span>${esc(cap.summary)}</span>
        </div>
      </div>

      <!-- 4. 画幅比例 + 生成数量 -->
      <div class="form-grid">
        <div class="field ${!isVideo ? "form-span-2" : ""}">
          <div class="field-label">
            <span>画幅比例</span>
            ${!isVideo && isExtraAspect ? `<span class="badge badge-warn">扩展比例（浏览器路由较慢）</span>` : ""}
          </div>
          <div class="row" style="gap:6px">
            ${
              isVideo
                ? ["16:9", "9:16"]
                    .map((r) => {
                      const sz = aspectPreviewSize(r);
                      return `<button type="button" class="chip aspect-chip ${d.aspect === r ? "active" : ""}" data-aspect="${r}">
                        <span class="aspect-box" style="width:${sz.w}px;height:${sz.h}px"></span>
                        <span>${r} ${r === "16:9" ? "横屏" : "竖屏"}</span>
                      </button>`;
                    })
                    .join("")
                : `${classicAspects
                    .map((r) => {
                      const sz = aspectPreviewSize(r);
                      return `<button type="button" class="chip aspect-chip ${d.aspect === r ? "active" : ""}" data-aspect="${r}">
                        <span class="aspect-box" style="width:${sz.w}px;height:${sz.h}px"></span>
                        <span>${r}</span>
                      </button>`;
                    })
                    .join("")}
                    ${
                      extraAspects.length
                        ? `<select id="cv-extra-aspect" style="width:auto;height:30px;padding:0 10px;font-size:12px" title="扩展画幅比例">
                            <option value="" ${!isExtraAspect ? "selected" : ""}>更多比例…</option>
                            ${extraAspects.map((r) => `<option value="${r}" ${d.aspect === r ? "selected" : ""}>${r}（扩展）</option>`).join("")}
                          </select>`
                        : ""
                    }`
            }
          </div>
        </div>

        <div class="field">
          <div class="field-label">
            <span>生成数量</span>
            ${isVideo && d.count > 1 ? `<span class="text-xs text-warn">${d.count} 倍积分</span>` : ""}
          </div>
          <div class="seg-group" id="cv-count-group">
            ${[1, 2, 3, 4]
              .map((n) => `<button type="button" class="seg-btn ${Number(d.count) === n ? "active" : ""}" data-count="${n}">${n}</button>`)
              .join("")}
          </div>
        </div>

        ${
          cap.supportsResolution
            ? `
          <div class="field">
            <div class="field-label"><span>清晰度 / 分辨率</span></div>
            <div class="seg-group" id="cv-res-group">
              <button type="button" class="seg-btn ${!d.resolution ? "active" : ""}" data-res="">默认</button>
              ${cap.resolutions
                .map(
                  (r) =>
                    `<button type="button" class="seg-btn ${d.resolution === r ? "active" : ""}" data-res="${r}">${r}${r === "360p" ? " 省分" : ""}</button>`,
                )
                .join("")}
            </div>
          </div>`
            : ""
        }
      </div>

      ${
        isVideo && cap.supportsDuration
          ? `
        <!-- 视频时长（仅 Omni 显示，自动联动尾帧 10s 上限） -->
        <div class="field">
          <div class="field-label">
            <span>视频时长：<strong class="tabular">${d.duration} 秒</strong></span>
            <span class="text-xs ${hasEndFrame ? "text-warn" : "muted"}">
              ${hasEndFrame ? "已设置尾帧，上限自动锁定 10 秒" : "支持 3 ~ 15 秒"}
            </span>
          </div>
          <div class="chips" id="cv-dur-chips">
            ${durQuick
              .map(
                (sec) =>
                  `<button type="button" class="chip ${Number(d.duration) === sec ? "active" : ""}" data-dur="${sec}" ${sec > maxDur ? "disabled title='含尾帧时上限 10 秒'" : ""}>${sec}s</button>`,
              )
              .join("")}
          </div>
          <div class="range-row">
            <span class="text-xs muted tabular">3s</span>
            <input id="cv-dur-range" type="range" min="3" max="${maxDur}" step="1" value="${Math.min(maxDur, Math.max(3, Number(d.duration) || 6))}" />
            <span class="text-xs muted tabular">${maxDur}s</span>
          </div>
        </div>`
          : ""
      }

      <!-- 5. 统一可视化图槽 -->
      ${mediaSlotHtml}

      <!-- 6. 精简高级选项 -->
      <details class="fold">
        <summary>高级选项</summary>
        <div class="fold-body">
          <div class="form-grid">
            ${
              !isVideo
                ? `
              <div class="field">
                <label class="field-label" for="cv-adv-thinking">思考深度</label>
                <select id="cv-adv-thinking">
                  <option value="" ${!d.thinking_level ? "selected" : ""}>默认</option>
                  <option value="low" ${d.thinking_level === "low" ? "selected" : ""}>low（快速）</option>
                  <option value="medium" ${d.thinking_level === "medium" ? "selected" : ""}>medium（均衡）</option>
                  <option value="high" ${d.thinking_level === "high" ? "selected" : ""}>high（深度）</option>
                </select>
              </div>`
                : `
              <div class="field">
                <label class="field-label" for="cv-adv-credits">单次积分上限（可选）</label>
                <input id="cv-adv-credits" type="number" min="0" value="${esc(d.max_credits)}" placeholder="当前预估约 ${estCredits?.credits || 10} 积分" />
              </div>`
            }
            <div class="field">
              <label class="field-label" for="cv-adv-uimode">界面路由模式</label>
              <select id="cv-adv-uimode">
                <option value="" ${!d.ui_mode ? "selected" : ""}>默认（auto）</option>
                <option value="classic" ${d.ui_mode === "classic" ? "selected" : ""}>classic（经典编辑器）</option>
                ${!isVideo ? `<option value="agentic" ${d.ui_mode === "agentic" ? "selected" : ""}>agentic（智能编排）</option>` : ""}
              </select>
            </div>
            <div class="field">
              <label class="field-label" for="cv-adv-project">Flow 项目名称（可选）</label>
              <input id="cv-adv-project" type="text" value="${esc(d.project_name)}" placeholder="留空自动分配项目" />
            </div>
            <div class="field">
              <label class="field-label" for="cv-adv-outfile">自定义输出文件名（可选）</label>
              <input id="cv-adv-outfile" type="text" value="${esc(d.out_file)}" placeholder="留空自动命名" />
            </div>
          </div>
        </div>
      </details>

      <!-- 7. 提交摘要栏 -->
      <div class="cv-submit-bar">
        <span class="text-xs muted" id="cv-summary-text">${esc(buildSummaryText())}</span>
        <button type="button" id="cv-submit" class="btn btn-primary btn-lg"></button>
      </div>
    `;

    bindStudioEvents();
    renderStage();
  }

  function bindStudioEvents() {
    const panel = $("#cv-studio-panel", main);
    if (!panel) return;
    const kind = store.generateTab;
    const d = store.canvasDraft[kind];

    const promptEl = $("#cv-prompt", panel);
    promptEl?.addEventListener("input", () => {
      d.prompt = promptEl.value;
      saveCanvasDraft();
    });
    promptEl?.addEventListener("keydown", (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
        e.preventDefault();
        $("#cv-submit", panel)?.click();
      }
    });
    promptEl?.addEventListener("paste", (e) => {
      const files = [...(e.clipboardData?.files || [])].filter((f) => f.type.startsWith("image/"));
      if (files.length) {
        e.preventDefault();
        attachFilesToTarget(files, "auto");
      }
    });

    $("#cv-clear-prompt", panel)?.addEventListener("click", () => {
      d.prompt = "";
      saveCanvasDraft();
      renderStudioPanel();
      $("#cv-prompt", main)?.focus();
    });

    $("#cv-video-modes", panel)?.addEventListener("click", (e) => {
      const btn = e.target.closest("[data-vmode]");
      if (!btn) return;
      store.canvasDraft.video.mode = btn.dataset.vmode;
      saveCanvasDraft();
      renderStudioPanel();
      renderGallery();
    });

    $("#cv-model-picker", panel)?.addEventListener("click", (e) => {
      const btn = e.target.closest("[data-model]");
      if (!btn) return;
      d.model = btn.dataset.model;
      saveCanvasDraft();
      renderStudioPanel();
    });

    panel.querySelectorAll("[data-aspect]").forEach((btn) => {
      btn.addEventListener("click", () => {
        d.aspect = btn.dataset.aspect;
        saveCanvasDraft();
        renderStudioPanel();
      });
    });

    $("#cv-extra-aspect", panel)?.addEventListener("change", (e) => {
      if (e.target.value) {
        d.aspect = e.target.value;
        saveCanvasDraft();
        renderStudioPanel();
      }
    });

    $("#cv-count-group", panel)?.addEventListener("click", (e) => {
      const btn = e.target.closest("[data-count]");
      if (!btn) return;
      d.count = Number(btn.dataset.count);
      saveCanvasDraft();
      renderStudioPanel();
    });

    $("#cv-res-group", panel)?.addEventListener("click", (e) => {
      const btn = e.target.closest("[data-res]");
      if (!btn) return;
      d.resolution = btn.dataset.res;
      saveCanvasDraft();
      renderStudioPanel();
    });

    $("#cv-dur-chips", panel)?.addEventListener("click", (e) => {
      const btn = e.target.closest("[data-dur]");
      if (!btn || btn.disabled) return;
      store.canvasDraft.video.duration = Number(btn.dataset.dur);
      saveCanvasDraft();
      renderStudioPanel();
    });

    const durRange = $("#cv-dur-range", panel);
    durRange?.addEventListener("input", () => {
      store.canvasDraft.video.duration = Number(durRange.value);
      saveCanvasDraft();
      renderStudioPanel();
    });

    // 文件选择与拖拽上传
    const hiddenFile = $("#cv-hidden-file", panel);
    let pendingSlot = "auto";

    function triggerFilePick(slot) {
      pendingSlot = slot;
      hiddenFile.multiple = slot === "ref";
      hiddenFile.click();
    }

    hiddenFile?.addEventListener("change", async () => {
      if (hiddenFile.files?.length) {
        await attachFilesToTarget(hiddenFile.files, pendingSlot);
        hiddenFile.value = "";
      }
    });

    panel.querySelectorAll("[data-slot]").forEach((zone) => {
      const slot = zone.dataset.slot;
      zone.addEventListener("click", () => triggerFilePick(slot));
      zone.addEventListener("dragover", (e) => {
        e.preventDefault();
        zone.classList.add("dragover");
      });
      zone.addEventListener("dragleave", () => zone.classList.remove("dragover"));
      zone.addEventListener("drop", async (e) => {
        e.preventDefault();
        zone.classList.remove("dragover");
        if (e.dataTransfer?.files?.length) {
          await attachFilesToTarget(e.dataTransfer.files, slot);
        }
      });
    });

    panel.querySelectorAll("[data-pick-slot]").forEach((btn) => {
      btn.addEventListener("click", () => triggerFilePick(btn.dataset.pickSlot));
    });

    panel.querySelectorAll("[data-rm-ref]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const idx = Number(btn.dataset.rmRef);
        const [removed] = d.refs.splice(idx, 1);
        removeUploadFromServer(removed);
        saveCanvasDraft();
        renderStudioPanel();
      });
    });

    panel.querySelectorAll("[data-rm-frame]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const slot = btn.dataset.rmFrame;
        if (slot === "initial") {
          removeUploadFromServer(store.canvasDraft.video.initialFrame);
          store.canvasDraft.video.initialFrame = null;
        } else {
          removeUploadFromServer(store.canvasDraft.video.endFrame);
          store.canvasDraft.video.endFrame = null;
        }
        saveCanvasDraft();
        renderStudioPanel();
      });
    });

    $("#cv-swap-frames", panel)?.addEventListener("click", () => {
      const vd = store.canvasDraft.video;
      const tmp = vd.initialFrame;
      vd.initialFrame = vd.endFrame;
      vd.endFrame = tmp;
      if (vd.endFrame && Number(vd.duration) > 10) vd.duration = 10;
      saveCanvasDraft();
      renderStudioPanel();
    });

    // 高级字段同步
    $("#cv-adv-thinking", panel)?.addEventListener("change", (e) => {
      store.canvasDraft.image.thinking_level = e.target.value;
      saveCanvasDraft();
    });
    $("#cv-adv-credits", panel)?.addEventListener("input", (e) => {
      store.canvasDraft.video.max_credits = e.target.value;
      saveCanvasDraft();
    });
    $("#cv-adv-uimode", panel)?.addEventListener("change", (e) => {
      d.ui_mode = e.target.value;
      saveCanvasDraft();
    });
    $("#cv-adv-project", panel)?.addEventListener("input", (e) => {
      d.project_name = e.target.value;
      saveCanvasDraft();
    });
    $("#cv-adv-outfile", panel)?.addEventListener("input", (e) => {
      d.out_file = e.target.value;
      saveCanvasDraft();
    });

    $("#cv-submit", panel)?.addEventListener("click", handleSubmit);
  }

  async function handleSubmit() {
    const kind = store.generateTab;
    const tool = currentTool();
    const d = store.canvasDraft[kind];
    const cap = getModelCapabilities(kind, d.model, modelsCtx);

    const prompt = String(d.prompt || "").trim();
    if (!prompt) {
      toast("请先输入提示词", "bad");
      $("#cv-prompt", main)?.focus();
      return;
    }

    const args = {
      prompt,
      model: d.model,
      aspect: d.aspect,
      count: Math.max(1, Math.min(4, Number(d.count) || 1)),
      wait: true,
    };

    if (kind === "image") {
      args.provider = "flow";
      if (cap.supportsResolution && d.resolution) args.resolution = d.resolution;
      if (d.refs.length) {
        if (d.refs.length > cap.refCap) {
          toast(`当前模型 ${cap.label} 最多支持 ${cap.refCap} 张参考图，请先移除多余图片`, "bad");
          return;
        }
        args.reference_images = d.refs.map((u) => u.path);
      }
      if (d.thinking_level) args.thinking_level = d.thinking_level;
    } else {
      args.mode = d.mode || "t2v";
      if (cap.supportsResolution && d.resolution) args.resolution = d.resolution;
      if (cap.supportsDuration && d.duration) {
        const dur = Number(d.duration);
        if (d.mode === "i2v" && d.endFrame && dur > 10) {
          toast("含尾帧时时长上限为 10 秒，请调低时长或移除尾帧", "bad");
          return;
        }
        args.duration = dur;
      }
      if (d.mode === "i2v") {
        if (!d.initialFrame?.path) {
          toast("首尾帧模式请先上传首帧图片（或在作品墙点击「设为首帧」）", "bad");
          return;
        }
        args.initial_frame = d.initialFrame.path;
        if (d.endFrame?.path) args.end_frame = d.endFrame.path;
      } else if (d.mode === "r2v") {
        if (!d.refs.length) {
          toast("多图参考模式请先上传至少 1 张参考图", "bad");
          return;
        }
        if (d.refs.length > cap.refCap) {
          toast(`当前模型 ${cap.label} 最多支持 ${cap.refCap} 张参考图`, "bad");
          return;
        }
        args.reference_images = d.refs.map((u) => u.path);
      }
      if (d.max_credits !== "" && d.max_credits !== null && d.max_credits !== undefined) {
        const mc = Number(d.max_credits);
        if (Number.isNaN(mc) || mc < 0) {
          toast("积分上限必须是非负整数", "bad");
          return;
        }
        args.max_credits = Math.floor(mc);
      }
    }

    if (d.ui_mode) args.ui_mode = d.ui_mode;
    if (String(d.project_name || "").trim()) args.project_name = String(d.project_name).trim();
    if (String(d.out_file || "").trim()) args.out_file = String(d.out_file).trim();
    if (store.selectedProfile) args.profile = store.selectedProfile;

    try {
      await runGenerationJob(kind, tool, args);
      toast(`${kind === "video" ? "视频" : "图片"}生成完成`, "good");
      refreshGallery();
    } catch (err) {
      toast(`生成失败：${err.message}`, "bad");
    }
  }

  async function refreshGallery() {
    try {
      const res = await api("/api/media");
      galleryFiles = res.files || [];
      renderGallery();
    } catch {
      /* ignore */
    }
  }

  function renderStage() {
    const stage = $("#cv-stage", main);
    const btn = $("#cv-submit", main);
    if (!stage) return;
    const kind = store.generateTab;
    const job = store.jobs[kind];

    if (btn) {
      btn.disabled = job.running;
      btn.innerHTML = job.running
        ? `<span class="spinner sm"></span><span>生成中（${formatElapsed(job.elapsedMs)}）…</span>`
        : `${icon("sparkles")}<span>${kind === "video" ? "生成视频" : "生成图片"}</span>`;
    }

    if (job.running) {
      const snippet = job.args?.prompt ? String(job.args.prompt).slice(0, 90) : "";
      stage.innerHTML = `
        <div class="preview-stage">
          <span class="spinner" style="width:30px;height:30px;border-width:3px"></span>
          <strong>正在生成${kind === "video" ? "视频" : "图片"}…</strong>
          <span class="badge badge-accent tabular">${formatElapsed(job.elapsedMs)}</span>
          ${snippet ? `<p class="text-xs muted" style="max-width:380px">${esc(snippet)}${job.args.prompt.length > 90 ? "…" : ""}</p>` : ""}
          <p class="text-xs muted">切换页面不会中断生成</p>
        </div>
      `;
      return;
    }

    if (job.error) {
      const needsConsent =
        /首次上传图片需在 Google Flow 完成一次性版权确认|upload-terms|upload consent|flow-upload-consent-dialog/i.test(
          job.error,
        );
      if (needsConsent) {
        const match = job.error.match(/账号\s+([^\s]+)\s+首次上传图片/);
        let consentTargets = [];
        if (match && match[1]) {
          consentTargets = match[1].split(/[、,，]/).map((s) => s.trim()).filter(Boolean);
        }
        if (!consentTargets.length) {
          consentTargets = store.selectedProfile
            ? [store.selectedProfile]
            : (store.profiles || []).filter((p) => p.enabled !== false).map((p) => p.name);
        }
        stage.innerHTML = `
          <div class="alert alert-danger stack" style="gap:10px">
            <div>生成失败：${esc(job.error)}</div>
            <div class="row" style="flex-wrap:wrap;gap:8px">
              ${consentTargets
                .map(
                  (p) =>
                    `<button type="button" class="btn btn-sm btn-primary" data-open-consent="${esc(p)}">打开远程 Flow 完成 ${esc(p)} 确认</button>`,
                )
                .join("")}
            </div>
          </div>
        `;
        stage.querySelectorAll("[data-open-consent]").forEach((el) => {
          el.addEventListener("click", () => openFlowConsentModal(el.dataset.openConsent));
        });
        return;
      }
      stage.innerHTML = `<div class="alert alert-danger">生成失败：${esc(job.error)}</div>`;
      return;
    }

    if (job.result) {
      const files = extractGeneratedMedia(job.result);
      const refBtnLabel =
        store.generateTab === "video" && store.canvasDraft.video.mode !== "r2v" ? "设为首帧" : "垫图";
      if (files.length) {
        stage.innerHTML = `
          <div class="stack">
            <div class="row-between">
              <span class="badge badge-ok">生成完成 · ${formatElapsed(job.elapsedMs)}</span>
              ${job.args?.prompt ? `<button type="button" class="btn btn-sm btn-subtle" id="cv-reuse-args">回填此参数</button>` : ""}
            </div>
            <div class="preview-media-list">
              ${files
                .map(
                  (f, i) => `
                  <div class="preview-media-card">
                    ${
                      f.kind === "video"
                        ? `<video src="${esc(f.url)}" controls playsinline preload="metadata"></video>`
                        : `<img src="${esc(f.url)}" alt="${esc(f.name)}" data-st-lb="${i}" style="cursor:zoom-in" />`
                    }
                    <div class="preview-media-bar">
                      <span class="text-xs mono" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(f.name)}</span>
                      <div class="row" style="gap:6px;flex-shrink:0">
                        ${f.kind === "image" ? `<button type="button" class="btn btn-sm btn-subtle" data-st-ref="${esc(f.rel)}">${refBtnLabel}</button>` : ""}
                        <a class="btn btn-sm btn-primary" href="${esc(f.downloadUrl)}" download>下载</a>
                      </div>
                    </div>
                  </div>
                `,
                )
                .join("")}
            </div>
          </div>
        `;
        stage.querySelectorAll("[data-st-lb]").forEach((el) => {
          el.addEventListener("click", () => {
            const f = files[Number(el.dataset.stLb)];
            if (f) openLightbox(f);
          });
        });
        stage.querySelectorAll("[data-st-ref]").forEach((el) => {
          el.addEventListener("click", () => useOutputAsReference(el.dataset.stRef));
        });
        $("#cv-reuse-args", stage)?.addEventListener("click", () => {
          const d = store.canvasDraft[kind];
          if (job.args.prompt) d.prompt = job.args.prompt;
          if (job.args.model) d.model = job.args.model;
          if (job.args.aspect) d.aspect = job.args.aspect;
          if (job.args.count) d.count = job.args.count;
          if (job.args.resolution) d.resolution = job.args.resolution;
          if (kind === "video" && job.args.duration) d.duration = job.args.duration;
          saveCanvasDraft();
          renderStudioPanel();
          toast("已回填上次生成的提示词与参数", "good", 1800);
        });
        return;
      }
      stage.innerHTML = `<div class="alert alert-ok">生成完成，请在下方作品墙查看最新文件。</div>`;
      return;
    }

    stage.innerHTML = `
      <div class="preview-stage">
        <div class="empty-icon">${icon(kind === "video" ? "video" : "image")}</div>
        <strong>${kind === "video" ? "视频画布" : "图片画布"}</strong>
        <p class="text-xs muted">在左侧输入提示词，按 Ctrl + Enter 或点击生成</p>
      </div>
    `;
  }

  function renderGallery() {
    const titleEl = $("#cv-gallery-title", main);
    if (titleEl) titleEl.textContent = `历史作品墙（${galleryFiles.length}）`;
    const box = $("#cv-gallery", main);
    if (!box) return;
    const filtered = galleryFiles.filter((f) => galleryFilter === "all" || f.kind === galleryFilter);
    if (!filtered.length) {
      box.innerHTML = `<p class="text-sm muted" style="padding:8px 0">暂无历史作品</p>`;
      return;
    }
    const imgActionLabel =
      store.generateTab === "video" && store.canvasDraft.video.mode !== "r2v" ? "设为首帧" : "设为参考图";

    box.innerHTML = `
      <div class="media-grid">
        ${filtered
          .map((f, idx) => {
            const url = `/api/media/file?rel=${encodeURIComponent(f.rel)}`;
            const dlUrl = `/api/media/file?rel=${encodeURIComponent(f.rel)}&download=1`;
            return `
              <article class="media-card">
                <div class="media-thumb" data-gidx="${idx}">
                  ${
                    f.kind === "video"
                      ? `<video src="${url}" muted preload="metadata"></video><span class="media-type-tag">视频</span>`
                      : `<img src="${url}" alt="${esc(f.name)}" loading="lazy" /><span class="media-type-tag">图片</span>`
                  }
                </div>
                <div class="media-card-body">
                  <div class="media-card-name" title="${esc(f.name)}">${esc(f.name)}</div>
                  <div class="row-between text-xs muted tabular">
                    <span>${formatBytes(f.bytes)}</span>
                    <span>${formatTime(f.mtime)}</span>
                  </div>
                  <div class="row" style="gap:5px">
                    ${
                      f.kind === "image"
                        ? `<button type="button" class="btn btn-sm btn-subtle" style="flex:1" data-gref="${esc(f.rel)}">${imgActionLabel}</button>`
                        : `<button type="button" class="btn btn-sm btn-subtle" style="flex:1" data-gidx="${idx}">播放</button>`
                    }
                    <a class="btn btn-sm btn-primary" href="${dlUrl}" download>下载</a>
                    <button type="button" class="icon-btn" style="width:30px;height:30px;padding:6px" data-gdel="${esc(f.rel)}" data-gname="${esc(f.name)}" title="删除作品">${icon("trash")}</button>
                  </div>
                </div>
              </article>
            `;
          })
          .join("")}
      </div>
    `;

    box.querySelectorAll("[data-gidx]").forEach((el) => {
      el.addEventListener("click", () => {
        const f = filtered[Number(el.dataset.gidx)];
        if (!f) return;
        openLightbox({
          url: `/api/media/file?rel=${encodeURIComponent(f.rel)}`,
          downloadUrl: `/api/media/file?rel=${encodeURIComponent(f.rel)}&download=1`,
          name: f.name,
          kind: f.kind === "video" ? "video" : "image",
          meta: `${formatBytes(f.bytes)} · ${formatTime(f.mtime)}`,
        });
      });
    });
    box.querySelectorAll("[data-gref]").forEach((el) => {
      el.addEventListener("click", () => useOutputAsReference(el.dataset.gref));
    });
    box.querySelectorAll("[data-gdel]").forEach((el) => {
      el.addEventListener("click", async () => {
        const rel = el.dataset.gdel;
        const name = el.dataset.gname || rel;
        const ok = await confirmDialog({
          title: "删除历史作品",
          bodyText: `确定永久删除「${name}」吗？此操作无法撤销。`,
          confirmLabel: "删除",
          danger: true,
        });
        if (!ok) return;
        el.disabled = true;
        try {
          await api(`/api/media/file?rel=${encodeURIComponent(rel)}`, { method: "DELETE" });
          galleryFiles = galleryFiles.filter((x) => x.rel !== rel);
          toast(`已删除 ${name}`, "good", 1800);
          renderGallery();
        } catch (err) {
          toast(`删除失败：${err.message}`, "bad");
          el.disabled = false;
        }
      });
    });
  }

  main.innerHTML = `
    ${
      !store.profiles.length
        ? `<div class="alert alert-warn row-between">
            <span>尚未登录 Google 账号，请先在「账号与模型」页添加账号。</span>
            <button type="button" class="btn btn-sm btn-primary" id="cv-go-accounts">去添加账号</button>
          </div>`
        : ""
    }

    <div class="row-between">
      <div class="tabs" id="cv-tabs">
        <button type="button" class="tab-btn ${store.generateTab === "image" ? "active" : ""}" data-gtab="image">${icon("image")}<span>图片生成</span></button>
        <button type="button" class="tab-btn ${store.generateTab === "video" ? "active" : ""}" data-gtab="video">${icon("video")}<span>视频生成</span></button>
      </div>
      <div class="row">
        <span class="text-xs muted">执行账号</span>
        <select id="cv-profile" style="width:auto;min-width:190px">${renderProfileSelect()}</select>
      </div>
    </div>

    <div class="studio-grid">
      <section class="card stack" id="cv-studio-panel"></section>

      <div class="stack">
        <section class="card">
          <div class="card-head" style="margin-bottom:10px">
            <div class="card-title">当前画布</div>
          </div>
          <div id="cv-stage"></div>
        </section>

        <section class="card">
          <div class="card-head" style="margin-bottom:10px">
            <div class="card-title" id="cv-gallery-title">历史作品墙（${galleryFiles.length}）</div>
            <div class="chips" id="cv-g-chips">
              <button type="button" class="chip active" data-gf="all">全部</button>
              <button type="button" class="chip" data-gf="image">图片</button>
              <button type="button" class="chip" data-gf="video">视频</button>
            </div>
          </div>
          <div id="cv-gallery"></div>
        </section>
      </div>
    </div>
  `;

  renderStudioPanel();
  renderGallery();

  $("#cv-go-accounts", main)?.addEventListener("click", () => navigate("accounts"));
  $("#cv-profile", main).addEventListener("change", (e) => {
    store.selectedProfile = e.target.value;
  });

  $("#cv-tabs", main).addEventListener("click", (e) => {
    const btn = e.target.closest("[data-gtab]");
    if (!btn) return;
    store.generateTab = btn.dataset.gtab;
    main.querySelectorAll("[data-gtab]").forEach((b) => b.classList.toggle("active", b === btn));
    renderStudioPanel();
    renderGallery();
  });

  $("#cv-g-chips", main).addEventListener("click", (e) => {
    const btn = e.target.closest("[data-gf]");
    if (!btn) return;
    galleryFilter = btn.dataset.gf;
    main.querySelectorAll("[data-gf]").forEach((b) => b.classList.toggle("active", b === btn));
    renderGallery();
  });

  unsubscribe = subscribe(() => {
    if (!document.body.contains(main)) {
      unsubscribe?.();
      return;
    }
    const sel = $("#cv-profile", main);
    if (sel) sel.innerHTML = renderProfileSelect();
    renderStage();
  });

  return () => unsubscribe?.();
}
