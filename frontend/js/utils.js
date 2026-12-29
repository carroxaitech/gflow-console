/** 通用格式化、转义、模型能力规则与上游数据规整工具 */

export const $ = (sel, root = document) => root.querySelector(sel);
export const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

export const CLASSIC_IMAGE_ASPECTS = ["1:1", "16:9", "9:16", "4:3", "3:4"];

export function maskSecret(secret) {
  if (!secret) return "未配置";
  if (secret.length <= 12) return "••••••••••••";
  return `${secret.slice(0, 10)}••••••••••••${secret.slice(-4)}`;
}

export async function copyToClipboard(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    ta.remove();
    return ok;
  }
}

export function esc(value) {
  return String(value ?? "").replace(/[&<>"']/g, (c) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  })[c]);
}

export function shortJson(value, limit = 6000) {
  const text = typeof value === "string" ? value : JSON.stringify(value, null, 2);
  if (!text) return "";
  return text.length > limit ? `${text.slice(0, limit)}\n…（内容过长已截断）` : text;
}

export function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KiB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(2)} MiB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GiB`;
}

export function formatTime(ts) {
  if (!ts) return "—";
  let date;
  if (typeof ts === "number") {
    date = new Date(ts > 1e12 ? ts : ts * 1000);
  } else {
    date = new Date(ts);
  }
  if (Number.isNaN(date.getTime())) return String(ts);
  const pad = (v) => String(v).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function formatElapsed(ms) {
  const sec = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return m > 0 ? `${m}分${String(s).padStart(2, "0")}秒` : `${s}秒`;
}

export function stripAnsi(str) {
  return String(str ?? "")
    .replace(/\x1B\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\x1B\][^\x07]*(\x07|\x1B\\)/g, "")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n");
}

export function rawJsonFold(data, label = "查看原始响应数据（JSON）") {
  return `
    <details class="fold">
      <summary>${esc(label)}</summary>
      <div class="fold-body"><pre>${esc(shortJson(data, 12000))}</pre></div>
    </details>
  `;
}

/** 从各种可能的上游积分响应结构中规整出统一摘要与档案余额映射 */
export function normalizeCredits(raw) {
  const byProfile = new Map();
  let total = null;
  if (!raw || typeof raw !== "object") {
    return { total: 0, hasData: false, profiles: [], byProfile };
  }
  if (typeof raw.total_credits === "number") {
    total = raw.total_credits;
  }
  const list = Array.isArray(raw.profiles)
    ? raw.profiles
    : Array.isArray(raw.results)
      ? raw.results
      : Array.isArray(raw)
        ? raw
        : raw.profile || raw.name
          ? [raw]
          : [];
  const rows = [];
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const name = item.profile || item.name || item.profile_name || "";
    const credits =
      typeof item.credits === "number"
        ? item.credits
        : typeof item.balance === "number"
          ? item.balance
          : typeof item.remaining === "number"
            ? item.remaining
            : null;
    const row = {
      name,
      credits,
      tier: item.tier || item.plan || item.subscription || "",
      email: item.email || item.google_account || "",
      error: item.error || item.message || (item.status === "error" ? "查询失败" : ""),
      raw: item,
    };
    rows.push(row);
    if (name) byProfile.set(name, row);
  }
  if (total === null) {
    total = rows.reduce((sum, r) => sum + (typeof r.credits === "number" ? r.credits : 0), 0);
  }
  return { total, hasData: rows.length > 0 || typeof raw.total_credits === "number", profiles: rows, byProfile };
}

/** 规整 /api/models 响应为图片模型、视频模型与比例选项 */
export function normalizeModels(raw) {
  if (!raw || typeof raw !== "object") {
    return { imageModels: [], imageAspects: [], videoModels: [], videoAspects: [], videoTiers: [] };
  }
  const img = raw.image || {};
  const vid = raw.video || {};
  return {
    imageModels: Array.isArray(img.models) ? img.models : [],
    imageAspects: Array.isArray(img.aspects) ? img.aspects : [],
    videoModels: Array.isArray(vid.models) ? vid.models : [],
    videoAspects: Array.isArray(vid.aspects) ? vid.aspects : [],
    videoTiers: Array.isArray(vid.tiers) ? vid.tiers : [],
  };
}

/** 判断模型在当前 Flow 账号下是否真正可用（过滤仅 Gemini API 或已过期停用模型） */
export function isModelRetired(model) {
  if (!model?.retires_on) return false;
  const dt = new Date(`${model.retires_on}T23:59:59Z`);
  return !Number.isNaN(dt.getTime()) && dt.getTime() < Date.now();
}

const UNOFFERED_FLOW_MODELS = new Set([
  "veo_3_1_lite_lower_priority",
  "veo-lite-lp",
  "veo_lite_lp",
  "lite_lp",
  "lower_priority",
]);

export function isFlowAvailableModel(model) {
  if (!model) return false;
  if (Array.isArray(model.providers) && model.providers.length && !model.providers.includes("flow")) {
    return false;
  }
  if (isModelRetired(model)) return false;
  const names = [model.name, ...(Array.isArray(model.aliases) ? model.aliases : [])]
    .map((x) => String(x || "").toLowerCase());
  if (names.some((n) => UNOFFERED_FLOW_MODELS.has(n))) return false;
  return true;
}

export function primaryModelId(model) {
  if (!model) return "";
  return Array.isArray(model.aliases) && model.aliases[0] ? model.aliases[0] : model.name || "";
}

const VIDEO_MODEL_LABELS = {
  omni_1_2_flash: "Omni 1.2 Flash",
  veo_3_1_lite: "Veo 3.1 Lite",
  veo_3_1_lite_lower_priority: "Veo 3.1 Lite（低优先级）",
};

export function cleanModelLabel(model) {
  if (!model) return "";
  if (model.label) {
    const cleaned = String(model.label).replace(/\s*\(labs last showed[^)]*\)/i, "").trim();
    if (cleaned) return cleaned;
  }
  const key = String(model.name || "").toLowerCase();
  if (VIDEO_MODEL_LABELS[key]) return VIDEO_MODEL_LABELS[key];
  return String(model.name || "");
}

/** 根据上游 gflow-cli 源码规则，返回各模型在 Flow 下的真实参数能力与成本说明 */
export function getModelCapabilities(kind, modelOrId, modelsCtx = null) {
  let modelObj = typeof modelOrId === "object" ? modelOrId : null;
  const idLower = String(modelObj ? primaryModelId(modelObj) : modelOrId || "").toLowerCase();

  if (!modelObj && modelsCtx) {
    const list = kind === "video" ? modelsCtx.videoModels || [] : modelsCtx.imageModels || [];
    modelObj = list.find((m) => {
      const names = [m.name, ...(m.aliases || [])].map((x) => String(x).toLowerCase());
      return names.includes(idLower);
    }) || null;
  }

  const key = String(modelObj ? primaryModelId(modelObj) : idLower).toLowerCase();
  const rawName = String(modelObj?.name || "").toLowerCase();

  if (kind === "image") {
    const isNano3 = key.includes("nano3") || key.includes("nano-3") || rawName.includes("beluga_thinking");
    const isLite = key.includes("lite") || rawName.includes("harbor_seal");
    return {
      id: modelObj ? primaryModelId(modelObj) : idLower || "nano2",
      label: modelObj ? cleanModelLabel(modelObj) : idLower || "Nano Banana 2.1",
      refCap: typeof modelObj?.ref_cap === "number" ? modelObj.ref_cap : isNano3 ? 14 : isLite ? 3 : 10,
      supportsResolution: isNano3,
      resolutions: isNano3 ? ["1k", "2k"] : [],
      supportsThinking: true,
      costText: "每日免费额度（0 积分）",
      badge: isNano3 ? "支持 1k/2k" : isLite ? "轻量快速" : "默认推荐",
      summary: isNano3
        ? "支持 1k / 2k 原生分辨率与深度思考，参考图上限较高"
        : isLite
          ? "轻量出图更快，参考图上限 3 张"
          : "画质与速度均衡，走高速直连路线",
    };
  }

  // video
  const isOmni = key.includes("omni") || rawName.includes("omni");
  const isLowerPrio = key.includes("-lp") || rawName.includes("lower_priority");
  const durations = Array.isArray(modelObj?.durations) && modelObj.durations.length
    ? modelObj.durations
    : isOmni
      ? [3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15]
      : [4, 6, 8];

  return {
    id: modelObj ? primaryModelId(modelObj) : idLower || "omni-1.2-flash",
    label: modelObj
      ? cleanModelLabel(modelObj)
      : isOmni
        ? "Omni 1.2 Flash"
        : isLowerPrio
          ? "Veo 3.1 Lite (低优先级)"
          : "Veo 3.1 Lite",
    refCap: typeof modelObj?.ref_cap === "number" ? modelObj.ref_cap : isOmni ? 7 : 3,
    supportsDuration: isOmni,
    durations,
    endFrameMaxDuration: isOmni ? 10 : null,
    supportsResolution: isOmni,
    resolutions: isOmni ? ["360p", "720p"] : [],
    costText: isOmni ? "3~30 积分/条（按时长与分辨率）" : "约 10 积分/条",
    badge: isOmni ? "可调时长/清晰度" : isLowerPrio ? "低优先级" : "稳定默认",
    summary: isOmni
      ? "支持 3~15 秒（含尾帧上限 10 秒）及 360p / 720p，参考图上限 7 张"
      : isLowerPrio
        ? "低优先级队列，固定默认时长与画质，参考图上限 3 张"
        : "Flow 经典默认视频模型，固定默认时长与画质，参考图上限 3 张",
  };
}

/** 估算视频单次提交的参考积分（基于上游 api/model_catalog.py 实测表） */
export function estimateVideoCredits({ model, duration, resolution, count = 1 }) {
  const n = Math.max(1, Math.min(4, Number(count) || 1));
  const key = String(model || "").toLowerCase();
  if (key.includes("omni")) {
    const sec = Math.max(3, Math.min(15, Number(duration) || 6));
    const perSec = resolution === "360p" ? 1 : 3;
    return {
      credits: sec * perSec * n,
      note: `${resolution === "360p" ? "360p 省积分" : "720p 默认"} · ${sec}s × ${n}`,
    };
  }
  return {
    credits: 10 * n,
    note: `约 10 积分/条 × ${n}`,
  };
}

/** 从 MCP 生成结果中提取可在页面预览的输出文件相对路径列表 */
export function extractGeneratedMedia(result) {
  const candidates = [];
  const seen = new Set();

  function addPath(val) {
    if (typeof val !== "string" || !val.trim()) return;
    let p = val.trim().replace(/\\/g, "/");
    const marker = "/data/shared-out/";
    const idx = p.indexOf(marker);
    let rel = "";
    if (idx >= 0) {
      rel = p.slice(idx + marker.length);
    } else if (!p.startsWith("/") && /\.(png|jpg|jpeg|webp|gif|mp4|mov|webm|m4v)$/i.test(p)) {
      rel = p;
    }
    if (!rel || seen.has(rel)) return;
    seen.add(rel);
    const isVideo = /\.(mp4|mov|webm|m4v)$/i.test(rel);
    const isImage = /\.(png|jpg|jpeg|webp|gif|avif)$/i.test(rel);
    if (!isVideo && !isImage) return;
    candidates.push({
      rel,
      name: rel.split("/").pop(),
      kind: isVideo ? "video" : "image",
      url: `/api/media/file?rel=${encodeURIComponent(rel)}`,
      downloadUrl: `/api/media/file?rel=${encodeURIComponent(rel)}&download=1`,
    });
  }

  function walk(node, depth = 0) {
    if (!node || depth > 5) return;
    if (typeof node === "string") {
      addPath(node);
      return;
    }
    if (Array.isArray(node)) {
      node.forEach((v) => walk(v, depth + 1));
      return;
    }
    if (typeof node === "object") {
      for (const [k, v] of Object.entries(node)) {
        if (/file|path|output|saved|local|video|image/i.test(k)) {
          walk(v, depth + 1);
        } else if (typeof v === "object") {
          walk(v, depth + 1);
        }
      }
    }
  }

  walk(result);
  return candidates;
}

/** 保留常用字段中文映射供辅助组件使用 */
export const FIELD_META = {
  prompt: { label: "提示词（Prompt）", group: "core", span2: true, order: 1, placeholder: "描述画面主体、光线、构图或镜头运动…" },
  mode: { label: "生成模式", group: "core", order: 2 },
  model: { label: "模型", group: "core", order: 4 },
  aspect: { label: "画幅比例", group: "core", order: 5 },
  duration: { label: "视频时长（秒）", group: "core", order: 6 },
  resolution: { label: "清晰度 / 分辨率", group: "core", order: 7 },
  count: { label: "生成数量", group: "core", order: 8 },
  max_credits: { label: "积分上限", group: "advanced", order: 50 },
  thinking_level: { label: "思考深度", group: "advanced", order: 51 },
  ui_mode: { label: "界面模式", group: "advanced", order: 52 },
  project_name: { label: "项目名称", group: "advanced", order: 53 },
  out_file: { label: "自定义输出文件名", group: "advanced", order: 54 },
};
