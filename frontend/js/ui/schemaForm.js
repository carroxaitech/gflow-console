/** 基于上游 MCP 实时 JSON Schema 的动态表单构建器
 *
 * 核心能力：
 * 1. 正确解包 Pydantic/JSON Schema 的 anyOf 可空联合类型（修复原版无法识别数组与整数的问题）；
 * 2. 结合实时 /api/models 列表，为 model / aspect / duration / mode 提供友好选项与芯片；
 * 3. 智能拆分「核心参数」与「高级选项（折叠）」，并内置中文友好标签；
 * 4. 暴露 setFieldValue / appendToArrayField 以联动拖拽上传的参考图。
 */
import { $, esc, FIELD_META } from "../utils.js";

/** 解包 JSON Schema 中的 anyOf / oneOf（去除 null 分支） */
export function unwrapSchemaProp(prop) {
  if (!prop || typeof prop !== "object") return { type: "string" };
  if (Array.isArray(prop.anyOf) || Array.isArray(prop.oneOf)) {
    const branches = (prop.anyOf || prop.oneOf).filter(
      (b) => b && b.type !== "null",
    );
    const primary = branches[0] || {};
    return {
      ...primary,
      description: prop.description ?? primary.description,
      title: prop.title ?? primary.title,
      default: prop.default !== undefined ? prop.default : primary.default,
      nullable: true,
    };
  }
  return { ...prop, nullable: false };
}

function resolveFieldType(name, unwrapped) {
  if (Array.isArray(unwrapped.enum)) {
    return { kind: "enum", options: unwrapped.enum };
  }
  if (unwrapped.type === "boolean") {
    return { kind: "boolean" };
  }
  if (unwrapped.type === "integer" || unwrapped.type === "number") {
    return {
      kind: "number",
      integer: unwrapped.type === "integer",
      min: unwrapped.minimum,
      max: unwrapped.maximum,
    };
  }
  if (unwrapped.type === "array") {
    const itemType = unwrapped.items?.type;
    if (itemType === "object") return { kind: "json-array" };
    return { kind: "string-array" };
  }
  if (unwrapped.type === "object") {
    return { kind: "json-object" };
  }
  if (/prompt|description/i.test(name)) {
    return { kind: "textarea" };
  }
  return { kind: "text" };
}

function getDynamicChoices(toolName, fieldName, modelsCtx) {
  const isVideo = toolName.includes("video");
  if (fieldName === "mode" && isVideo) {
    return [
      { value: "t2v", label: "t2v · 文生视频" },
      { value: "i2v", label: "i2v · 图生视频 / 首尾帧" },
      { value: "r2v", label: "r2v · 参考图生视频" },
    ];
  }
  if (fieldName === "model") {
    const list = isVideo ? modelsCtx.videoModels : modelsCtx.imageModels;
    if (list?.length) {
      return list.map((m) => {
        const alias = Array.isArray(m.aliases) && m.aliases[0] ? m.aliases[0] : m.name;
        const label = m.label ? `${m.label} (${alias})` : `${m.name} (${alias})`;
        return { value: alias, label };
      });
    }
  }
  if (fieldName === "aspect") {
    const list = isVideo ? modelsCtx.videoAspects : modelsCtx.imageAspects;
    if (list?.length) {
      return list.map((a) => ({ value: a.ratio, label: a.ratio }));
    }
  }
  if (fieldName === "duration" && isVideo) {
    const durs = new Set();
    for (const m of modelsCtx.videoModels || []) {
      for (const d of m.durations || []) durs.add(d);
    }
    const sorted = [...durs].sort((a, b) => a - b);
    if (sorted.length) {
      return sorted.map((d) => ({ value: String(d), label: `${d} 秒` }));
    }
  }
  if (fieldName === "browser_visibility") {
    return [
      { value: "auto", label: "auto（默认自动）" },
      { value: "headed", label: "headed（可见窗口）" },
      { value: "headless", label: "headless（无头模式）" },
    ];
  }
  return null;
}

export function buildSchemaForm(container, { toolName, schema, modelsCtx = {} }) {
  const props = (schema && schema.properties) || {};
  const required = new Set((schema && schema.required) || []);
  const entries = Object.entries(props);

  if (!entries.length) {
    container.innerHTML = `
      <div class="alert alert-warn">
        暂未获取到上游工具 <code>${esc(toolName)}</code> 的参数定义，请点右上角「刷新」或检查上游服务状态。
      </div>
    `;
    return {
      read: () => ({}),
      setFieldValue: () => {},
      appendArrayValue: () => {},
      validate: () => "未加载到工具参数定义",
    };
  }

  const coreFields = [];
  const advFields = [];

  for (const [name, rawProp] of entries) {
    const meta = FIELD_META[name] || {};
    if (meta.group === "hidden") continue;
    const isCore = required.has(name) || meta.group === "core";
    const item = {
      name,
      rawProp,
      unwrapped: unwrapSchemaProp(rawProp),
      meta,
      order: meta.order ?? (required.has(name) ? 10 : 70),
      required: required.has(name),
    };
    if (isCore) coreFields.push(item);
    else advFields.push(item);
  }
  coreFields.sort((a, b) => a.order - b.order);
  advFields.sort((a, b) => a.order - b.order);

  container.innerHTML = `
    <div class="form-grid" data-part="core"></div>
    ${
      advFields.length
        ? `
      <details class="fold" style="margin-top:14px">
        <summary>高级选项（${advFields.length} 项）</summary>
        <div class="fold-body">
          <div class="form-grid" data-part="advanced"></div>
        </div>
      </details>`
        : ""
    }
  `;

  const coreEl = $('[data-part="core"]', container);
  const advEl = $('[data-part="advanced"]', container);
  const readers = [];
  const setters = new Map();

  function renderField(targetEl, item) {
    const { name, unwrapped, meta, required: isReq } = item;
    const spec = resolveFieldType(name, unwrapped);
    const dynamicChoices = getDynamicChoices(toolName, name, modelsCtx);
    const labelText = meta.label || unwrapped.title || name;
    const helpText = meta.help || "";
    const defaultVal = unwrapped.default;

    const wrap = document.createElement("div");
    wrap.className = `field${meta.span2 || spec.kind === "textarea" || spec.kind === "json-array" ? " form-span-2" : ""}`;
    wrap.dataset.field = name;

    const labelHtml = `
      <label class="field-label">
        <span>${esc(labelText)}${isReq ? `<span class="field-req">*</span>` : ""}</span>
        <span class="mono text-xs muted">${esc(name)}</span>
      </label>
    `;

    if (spec.kind === "boolean") {
      const checked = defaultVal === true;
      wrap.innerHTML = `
        <div class="row-between" style="padding:8px 11px;border:1px solid var(--border);border-radius:var(--radius-md);background:var(--bg)">
          <div>
            <div class="text-sm" style="font-weight:550">${esc(labelText)} <span class="mono text-xs muted">${esc(name)}</span></div>
            ${helpText ? `<div class="field-help">${esc(helpText)}</div>` : ""}
          </div>
          <label class="switch">
            <input type="checkbox" name="${esc(name)}" ${checked ? "checked" : ""} />
            <span class="switch-track"></span>
          </label>
        </div>
      `;
      const input = wrap.querySelector("input");
      readers.push(() => {
        if (name === "wait") return [name, input.checked];
        return input.checked !== Boolean(defaultVal) ? [name, input.checked] : null;
      });
      setters.set(name, (v) => { input.checked = Boolean(v); });
    } else if (spec.kind === "enum" || dynamicChoices) {
      const opts = spec.kind === "enum"
        ? spec.options.map((o) => ({ value: String(o), label: String(o) }))
        : dynamicChoices;
      const defaultStr = defaultVal !== null && defaultVal !== undefined ? String(defaultVal) : "";
      wrap.innerHTML = `
        ${labelHtml}
        <select name="${esc(name)}">
          <option value="">（使用上游默认${defaultStr ? `：${esc(defaultStr)}` : ""}）</option>
          ${opts.map((o) => `<option value="${esc(o.value)}" ${o.value === defaultStr ? "selected" : ""}>${esc(o.label)}</option>`).join("")}
        </select>
        ${helpText ? `<div class="field-help">${esc(helpText)}</div>` : ""}
      `;
      const select = wrap.querySelector("select");
      readers.push(() => {
        const val = select.value;
        if (!val) return null;
        if (spec.kind === "number") return [name, Number(val)];
        return [name, val];
      });
      setters.set(name, (v) => { select.value = v ?? ""; });
    } else if (spec.kind === "string-array") {
      wrap.innerHTML = `
        ${labelHtml}
        <textarea name="${esc(name)}" rows="2" style="min-height:64px" placeholder="${esc(meta.placeholder || "每行填写一个路径或值")}"></textarea>
        ${helpText ? `<div class="field-help">${esc(helpText)}</div>` : ""}
      `;
      const ta = wrap.querySelector("textarea");
      readers.push(() => {
        const lines = ta.value.split(/\n/).map((s) => s.trim()).filter(Boolean);
        return lines.length ? [name, lines] : null;
      });
      setters.set(name, (v) => {
        ta.value = Array.isArray(v) ? v.join("\n") : String(v ?? "");
      });
    } else if (spec.kind === "json-array" || spec.kind === "json-object") {
      wrap.innerHTML = `
        ${labelHtml}
        <textarea name="${esc(name)}" class="mono" rows="2" style="min-height:68px" placeholder='${spec.kind === "json-array" ? '[{"name": "creative-director"}]' : "{}"}'></textarea>
        ${helpText ? `<div class="field-help">${esc(helpText)}</div>` : ""}
      `;
      const ta = wrap.querySelector("textarea");
      readers.push(() => {
        const raw = ta.value.trim();
        if (!raw) return null;
        try {
          return [name, JSON.parse(raw)];
        } catch {
          throw new Error(`字段 ${labelText}（${name}）不是合法的 JSON 格式`);
        }
      });
      setters.set(name, (v) => {
        ta.value = typeof v === "string" ? v : JSON.stringify(v, null, 2);
      });
    } else if (spec.kind === "textarea") {
      wrap.innerHTML = `
        ${labelHtml}
        <textarea name="${esc(name)}" rows="4" placeholder="${esc(meta.placeholder || "")}"></textarea>
        ${helpText ? `<div class="field-help">${esc(helpText)}</div>` : ""}
      `;
      const ta = wrap.querySelector("textarea");
      readers.push(() => {
        const v = ta.value.trim();
        return v ? [name, v] : null;
      });
      setters.set(name, (v) => { ta.value = String(v ?? ""); });
    } else if (spec.kind === "number") {
      const defAttr = defaultVal !== null && defaultVal !== undefined ? String(defaultVal) : "";
      wrap.innerHTML = `
        ${labelHtml}
        <input name="${esc(name)}" type="number" step="${spec.integer ? "1" : "any"}"
          ${spec.min !== undefined ? `min="${spec.min}"` : ""}
          ${spec.max !== undefined ? `max="${spec.max}"` : ""}
          value="${esc(defAttr)}"
          placeholder="${esc(meta.placeholder || "")}" />
        ${helpText ? `<div class="field-help">${esc(helpText)}</div>` : ""}
      `;
      const inp = wrap.querySelector("input");
      readers.push(() => {
        if (inp.value === "") return null;
        const num = Number(inp.value);
        if (Number.isNaN(num)) throw new Error(`字段 ${labelText} 必须为数字`);
        return [name, num];
      });
      setters.set(name, (v) => { inp.value = v ?? ""; });
    } else {
      const defAttr = defaultVal !== null && defaultVal !== undefined ? String(defaultVal) : "";
      wrap.innerHTML = `
        ${labelHtml}
        <input name="${esc(name)}" type="text" value="${esc(defAttr)}" placeholder="${esc(meta.placeholder || "")}" />
        ${helpText ? `<div class="field-help">${esc(helpText)}</div>` : ""}
      `;
      const inp = wrap.querySelector("input");
      readers.push(() => {
        const v = inp.value.trim();
        return v ? [name, v] : null;
      });
      setters.set(name, (v) => { inp.value = String(v ?? ""); });
    }

    targetEl.appendChild(wrap);
  }

  coreFields.forEach((f) => renderField(coreEl, f));
  if (advEl) advFields.forEach((f) => renderField(advEl, f));

  // 视频模式联动：按 t2v / i2v / r2v 显隐对应图片字段，避免互斥参数报错；按所选模型联动合法时长
  function syncVideoModeFields() {
    if (!toolName.includes("video")) return;
    const modeSel = container.querySelector('select[name="mode"]');
    const mode = modeSel?.value || "t2v";
    const initWrap = container.querySelector('[data-field="initial_frame"]');
    const endWrap = container.querySelector('[data-field="end_frame"]');
    const refWrap = container.querySelector('[data-field="reference_images"]');
    if (initWrap) initWrap.hidden = mode !== "i2v";
    if (endWrap) endWrap.hidden = mode !== "i2v";
    if (refWrap) refWrap.hidden = mode !== "r2v";
  }

  function syncVideoDurationChoices() {
    if (!toolName.includes("video")) return;
    const modelSel = container.querySelector('select[name="model"]');
    const durSel = container.querySelector('select[name="duration"]');
    const durWrap = container.querySelector('[data-field="duration"]');
    if (!durSel) return;
    const chosenModel = (modelSel?.value || "").toLowerCase();
    const isOmni = chosenModel.includes("omni");
    if (!isOmni) {
      // 新版 Flow 仅对 Omni 1.2 Flash 渲染时长滑块；Veo 与默认模型传 duration 会触发配置报错
      durSel.value = "";
      if (durWrap) durWrap.hidden = true;
      return;
    }
    if (durWrap) durWrap.hidden = false;
    const matched = (modelsCtx.videoModels || []).find((m) => {
      const names = [m.name, ...(m.aliases || [])].map((x) => String(x).toLowerCase());
      return names.includes(chosenModel);
    });
    const allowed = matched?.durations?.length ? matched.durations : [3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15];
    const prev = durSel.value;
    durSel.innerHTML = `<option value="">（使用上游默认）</option>${allowed.map((d) => `<option value="${d}">${d} 秒</option>`).join("")}`;
    if (prev && allowed.map(String).includes(prev)) durSel.value = prev;
  }

  if (toolName.includes("video")) {
    container.querySelector('select[name="mode"]')?.addEventListener("change", syncVideoModeFields);
    container.querySelector('select[name="model"]')?.addEventListener("change", syncVideoDurationChoices);
    syncVideoModeFields();
    syncVideoDurationChoices();
  }

  return {
    read() {
      const pairs = [];
      for (const fn of readers) {
        const entry = fn();
        if (entry) pairs.push(entry);
      }
      return Object.fromEntries(pairs);
    },
    validate(args) {
      for (const reqKey of required) {
        if (args[reqKey] === undefined || args[reqKey] === "" || args[reqKey] === null) {
          const label = FIELD_META[reqKey]?.label || reqKey;
          return `请填写必填项：${label}`;
        }
      }
      return null;
    },
    getFieldValue(fieldName) {
      const el = container.querySelector(`[name="${CSS.escape(fieldName)}"]`);
      return el ? el.value : "";
    },
    setFieldValue(fieldName, value) {
      const fn = setters.get(fieldName);
      if (fn) {
        fn(value);
        if (fieldName === "mode") syncVideoModeFields();
        if (fieldName === "model") syncVideoDurationChoices();
      }
    },
    appendArrayValue(fieldName, path) {
      const ta = container.querySelector(`textarea[name="${CSS.escape(fieldName)}"]`);
      if (!ta) return false;
      const lines = ta.value.split(/\n/).map((s) => s.trim()).filter(Boolean);
      if (!lines.includes(path)) lines.push(path);
      ta.value = lines.join("\n");
      return true;
    },
    removeArrayValue(fieldName, path) {
      const ta = container.querySelector(`textarea[name="${CSS.escape(fieldName)}"]`);
      if (!ta) return;
      const lines = ta.value.split(/\n/).map((s) => s.trim()).filter((x) => x && x !== path);
      ta.value = lines.join("\n");
    },
    hasField(fieldName) {
      return setters.has(fieldName);
    },
  };
}
