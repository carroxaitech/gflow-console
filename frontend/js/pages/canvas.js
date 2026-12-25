/** 创作画布页（第 3 项）：图片为主的一体化画布（无繁琐确认弹窗 + 集成作品墙 + 一键垫图二创） */
import { api } from "../api.js";
import {
  fetchModels,
  fetchProfiles,
  fetchTools,
  runGenerationJob,
  store,
  subscribe,
} from "../store.js";
import {
  $,
  esc,
  extractGeneratedMedia,
  formatBytes,
  formatElapsed,
  formatTime,
  normalizeModels,
} from "../utils.js";
import { icon } from "../icons.js";
import { toast } from "../ui/toast.js";
import { buildSchemaForm } from "../ui/schemaForm.js";
import { openLightbox } from "../ui/lightbox.js";
import { openFlowConsentModal } from "../ui/remoteFlow.js";

export async function renderCanvas(main, { force = false, navigate } = {}) {
  main.innerHTML = `<div class="card"><div class="row"><span class="spinner"></span><span class="muted">正在准备创作画布…</span></div></div>`;

  const [, , , mediaRes] = await Promise.allSettled([
    fetchTools(force),
    fetchModels(force),
    fetchProfiles(force),
    api("/api/media"),
  ]);

  const modelsCtx = normalizeModels(store.modelsRaw);
  let galleryFiles = mediaRes.status === "fulfilled" ? mediaRes.value.files || [] : [];
  let galleryFilter = "all";
  let formCtrl = null;
  let unsubscribe = null;

  function currentTool() {
    return store.generateTab === "video" ? "gflow_generate_video" : "gflow_generate_image";
  }

  function renderProfileSelect() {
    const profiles = store.profiles || [];
    const opts = profiles
      .map((p) => {
        const label = p.google_account || p.email || p.name;
        const suffix = p.enabled === false ? "（已停用）" : "";
        return `<option value="${esc(p.name)}" ${p.name === store.selectedProfile ? "selected" : ""}>${esc(label)}${suffix}</option>`;
      })
      .join("");
    return `<option value="" ${!store.selectedProfile ? "selected" : ""}>自动轮询</option>${opts}`;
  }

  function renderUploadStrip() {
    const strip = $("#cv-upload-strip", main);
    if (!strip) return;
    if (!store.uploads.length) {
      strip.innerHTML = "";
      return;
    }
    const isVideo = store.generateTab === "video";
    strip.innerHTML = store.uploads
      .map(
        (u, idx) => `
        <div class="upload-thumb" data-uidx="${idx}">
          <button type="button" class="upload-remove" data-uact="remove" title="移除">×</button>
          <img src="${esc(u.url)}" alt="${esc(u.name)}" loading="lazy" />
          <div class="upload-thumb-meta">
            <div class="upload-thumb-name" title="${esc(u.name)}">${esc(u.name)}</div>
            <div class="upload-thumb-acts">
              <button type="button" class="mini-tag" data-uact="ref">+ 参考图</button>
              ${isVideo ? `<button type="button" class="mini-tag" data-uact="init">首帧</button><button type="button" class="mini-tag" data-uact="end">尾帧</button>` : ""}
            </div>
          </div>
        </div>
      `,
      )
      .join("");
  }

  function applyUploadedImageToForm(path) {
    if (!formCtrl) return;
    if (store.generateTab === "video") {
      const mode = formCtrl.getFieldValue("mode") || "t2v";
      if (mode === "r2v") {
        formCtrl.setFieldValue("initial_frame", "");
        formCtrl.setFieldValue("end_frame", "");
        formCtrl.appendArrayValue("reference_images", path);
      } else {
        // 默认视频垫图自动切入 i2v，避免与 reference_images 互斥冲突
        formCtrl.setFieldValue("mode", "i2v");
        formCtrl.setFieldValue("reference_images", []);
        if (!formCtrl.getFieldValue("initial_frame")) {
          formCtrl.setFieldValue("initial_frame", path);
        } else {
          formCtrl.setFieldValue("end_frame", path);
        }
      }
      return;
    }
    if (formCtrl.hasField("reference_images")) {
      formCtrl.appendArrayValue("reference_images", path);
    }
  }

  async function useOutputAsReference(rel) {
    try {
      const res = await api("/api/uploads/from-output", {
        method: "POST",
        body: JSON.stringify({ rel }),
      });
      store.uploads.push(res);
      applyUploadedImageToForm(res.path);
      renderUploadStrip();
      toast(`已设为参考图：${res.name}`, "good");
    } catch (err) {
      toast(err.message, "bad");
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
      stage.innerHTML = `
        <div class="preview-stage">
          <span class="spinner" style="width:30px;height:30px;border-width:3px"></span>
          <strong>正在生成${kind === "video" ? "视频" : "图片"}…</strong>
          <span class="badge badge-accent tabular">${formatElapsed(job.elapsedMs)}</span>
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
          el.addEventListener("click", () => {
            openFlowConsentModal(el.dataset.openConsent);
          });
        });
        return;
      }
      stage.innerHTML = `<div class="alert alert-danger">生成失败：${esc(job.error)}</div>`;
      return;
    }

    if (job.result) {
      const files = extractGeneratedMedia(job.result);
      if (files.length) {
        stage.innerHTML = `
          <div class="stack">
            <div class="row-between">
              <span class="badge badge-ok">生成完成 · ${formatElapsed(job.elapsedMs)}</span>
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
                        ${f.kind === "image" ? `<button type="button" class="btn btn-sm btn-subtle" data-st-ref="${esc(f.rel)}">垫图</button>` : ""}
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
        return;
      }
      stage.innerHTML = `<div class="alert alert-ok">生成完成，请在下方作品墙查看最新文件。</div>`;
      return;
    }

    stage.innerHTML = `
      <div class="preview-stage">
        <div class="empty-icon">${icon(kind === "video" ? "video" : "image")}</div>
        <strong>${kind === "video" ? "视频画布" : "图片画布"}</strong>
        <p class="text-xs muted">输入提示词后点击生成</p>
      </div>
    `;
  }

  function renderGallery() {
    const box = $("#cv-gallery", main);
    if (!box) return;
    const filtered = galleryFiles.filter((f) => galleryFilter === "all" || f.kind === galleryFilter);
    if (!filtered.length) {
      box.innerHTML = `<p class="text-sm muted" style="padding:8px 0">暂无历史作品</p>`;
      return;
    }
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
                  <div class="row" style="gap:6px">
                    ${f.kind === "image" ? `<button type="button" class="btn btn-sm btn-subtle" style="flex:1" data-gref="${esc(f.rel)}">设为参考图</button>` : `<button type="button" class="btn btn-sm btn-subtle" style="flex:1" data-gidx="${idx}">播放</button>`}
                    <a class="btn btn-sm btn-primary" href="${dlUrl}" download>下载</a>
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
  }

  function mountForm() {
    const tool = currentTool();
    formCtrl = buildSchemaForm($("#cv-form", main), {
      toolName: tool,
      schema: store.toolSchemas[tool] || {},
      modelsCtx,
    });
    renderUploadStrip();
    renderStage();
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
        <button type="button" class="tab-btn ${store.generateTab === "image" ? "active" : ""}" data-gtab="image">${icon("image")}<span>图片画布</span></button>
        <button type="button" class="tab-btn ${store.generateTab === "video" ? "active" : ""}" data-gtab="video">${icon("video")}<span>视频生成</span></button>
      </div>
      <div class="row">
        <span class="text-xs muted">执行账号</span>
        <select id="cv-profile" style="width:auto;min-width:156px">${renderProfileSelect()}</select>
      </div>
    </div>

    <div class="studio-grid">
      <div class="stack">
        <section class="card">
          <div class="card-head" style="margin-bottom:10px">
            <div class="card-title">参考图（可选）</div>
            <input id="cv-file-input" type="file" accept="image/*" multiple hidden />
          </div>
          <div id="cv-dropzone" class="dropzone" tabindex="0">
            <div class="dropzone-title">点击或拖拽图片到此上传</div>
            <div class="dropzone-sub">支持多图，或从作品墙「设为参考图」</div>
          </div>
          <div id="cv-upload-strip" class="upload-strip"></div>
        </section>

        <section class="card">
          <div class="card-head" style="margin-bottom:10px">
            <div class="card-title" id="cv-form-title">${store.generateTab === "video" ? "视频参数" : "图片参数"}</div>
          </div>
          <div id="cv-form"></div>
          <div class="row" style="justify-content:flex-end;margin-top:16px;padding-top:12px;border-top:1px solid var(--border)">
            <button type="button" id="cv-submit" class="btn btn-primary btn-lg"></button>
          </div>
        </section>
      </div>

      <div class="stack">
        <section class="card">
          <div class="card-head" style="margin-bottom:10px">
            <div class="card-title">当前画布</div>
          </div>
          <div id="cv-stage"></div>
        </section>

        <section class="card">
          <div class="card-head" style="margin-bottom:10px">
            <div class="card-title">历史作品墙（${galleryFiles.length}）</div>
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

  mountForm();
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
    $("#cv-form-title", main).textContent = store.generateTab === "video" ? "视频参数" : "图片参数";
    mountForm();
  });

  $("#cv-g-chips", main).addEventListener("click", (e) => {
    const btn = e.target.closest("[data-gf]");
    if (!btn) return;
    galleryFilter = btn.dataset.gf;
    main.querySelectorAll("[data-gf]").forEach((b) => b.classList.toggle("active", b === btn));
    renderGallery();
  });

  const dropzone = $("#cv-dropzone", main);
  const fileInput = $("#cv-file-input", main);

  async function handleFiles(fileList) {
    for (const file of [...fileList]) {
      const fd = new FormData();
      fd.append("file", file);
      try {
        const res = await api("/api/uploads", { method: "POST", body: fd });
        store.uploads.push(res);
        applyUploadedImageToForm(res.path);
        toast(`已上传参考图：${res.name}`, "good", 2200);
      } catch (err) {
        toast(`上传失败：${err.message}`, "bad");
      }
    }
    renderUploadStrip();
  }

  dropzone.addEventListener("click", () => fileInput.click());
  fileInput.addEventListener("change", async () => {
    if (fileInput.files?.length) {
      await handleFiles(fileInput.files);
      fileInput.value = "";
    }
  });
  dropzone.addEventListener("dragover", (e) => {
    e.preventDefault();
    dropzone.classList.add("dragover");
  });
  dropzone.addEventListener("dragleave", () => dropzone.classList.remove("dragover"));
  dropzone.addEventListener("drop", async (e) => {
    e.preventDefault();
    dropzone.classList.remove("dragover");
    if (e.dataTransfer?.files?.length) await handleFiles(e.dataTransfer.files);
  });

  $("#cv-upload-strip", main).addEventListener("click", (e) => {
    const btn = e.target.closest("[data-uact]");
    if (!btn) return;
    const idx = Number(btn.closest("[data-uidx]")?.dataset.uidx);
    const item = store.uploads[idx];
    if (!item) return;
    const act = btn.dataset.uact;
    if (act === "remove") {
      store.uploads.splice(idx, 1);
      formCtrl?.removeArrayValue("reference_images", item.path);
      if (formCtrl?.getFieldValue("initial_frame") === item.path) formCtrl.setFieldValue("initial_frame", "");
      if (formCtrl?.getFieldValue("end_frame") === item.path) formCtrl.setFieldValue("end_frame", "");
      api(`/api/uploads/${encodeURIComponent(item.stored)}`, { method: "DELETE" }).catch(() => {});
      renderUploadStrip();
    } else if (act === "ref") {
      if (store.generateTab === "video") {
        formCtrl?.setFieldValue("mode", "r2v");
        formCtrl?.setFieldValue("initial_frame", "");
        formCtrl?.setFieldValue("end_frame", "");
      }
      formCtrl?.appendArrayValue("reference_images", item.path);
      toast(store.generateTab === "video" ? "已切换为 r2v 并加入参考图" : "已加入参考图", "good", 1800);
    } else if (act === "init") {
      formCtrl?.setFieldValue("mode", "i2v");
      formCtrl?.setFieldValue("reference_images", []);
      formCtrl?.setFieldValue("initial_frame", item.path);
      toast("已切换为 i2v 并设为首帧", "good", 1800);
    } else if (act === "end") {
      formCtrl?.setFieldValue("mode", "i2v");
      formCtrl?.setFieldValue("reference_images", []);
      formCtrl?.setFieldValue("end_frame", item.path);
      toast("已切换为 i2v 并设为尾帧", "good", 1800);
    }
  });

  $("#cv-submit", main).addEventListener("click", async () => {
    const kind = store.generateTab;
    const tool = currentTool();
    let args;
    try {
      args = formCtrl.read();
    } catch (err) {
      toast(err.message, "bad");
      return;
    }
    const errMsg = formCtrl.validate(args);
    if (errMsg) {
      toast(errMsg, "bad");
      return;
    }
    const schemaProps = (store.toolSchemas[tool] || {}).properties || {};
    if (store.selectedProfile && "profile" in schemaProps && args.provider !== "gemini") {
      args.profile = store.selectedProfile;
    }

    // 视频模式提交前自动按 mode 清理互斥字段，彻底杜绝 Mutually Exclusive Arguments 报错
    if (kind === "video") {
      const mode = args.mode || "t2v";
      args.mode = mode;
      if (mode === "t2v") {
        delete args.initial_frame;
        delete args.end_frame;
        delete args.reference_images;
      } else if (mode === "i2v") {
        delete args.reference_images;
        if (!args.initial_frame && store.uploads.length) {
          args.initial_frame = store.uploads[0].path;
        }
        if (!args.initial_frame) {
          toast("图生视频（i2v）请先上传图片或点击作品墙「设为参考图」作为首帧", "bad");
          return;
        }
      } else if (mode === "r2v") {
        delete args.initial_frame;
        delete args.end_frame;
        if ((!args.reference_images || !args.reference_images.length) && store.uploads.length) {
          args.reference_images = store.uploads.map((u) => u.path);
        }
        if ((!args.reference_images || !args.reference_images.length) && !args.reference_entities) {
          toast("参考生视频（r2v）请先上传至少一张参考图", "bad");
          return;
        }
      }
    }

    try {
      await runGenerationJob(kind, tool, args);
      toast(`${kind === "video" ? "视频" : "图片"}生成完成`, "good");
      refreshGallery();
    } catch (err) {
      toast(`生成失败：${err.message}`, "bad");
    }
  });

  unsubscribe = subscribe(() => {
    if (!document.body.contains(main)) {
      unsubscribe?.();
      return;
    }
    renderStage();
  });

  return () => unsubscribe?.();
}
