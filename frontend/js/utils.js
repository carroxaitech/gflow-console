/** 通用格式化、转义、ANSI 清理与上游数据规整工具 */

export const $ = (sel, root = document) => root.querySelector(sel);
export const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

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

/** 剥离 PTY 终端输出中的 ANSI 控制转义序列，避免浏览器文本区出现乱码 */
export function stripAnsi(str) {
  return String(str ?? "")
    .replace(/\x1B\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\x1B\][^\x07]*(\x07|\x1B\\)/g, "")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n");
}

/** 渲染可折叠的原始 JSON 排查区（替代裸奔 pre） */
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
    return { total: 0, profiles: [], byProfile };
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
  return { total, profiles: rows, byProfile };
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

/** 从 MCP 生成结果中提取可在页面预览的输出文件相对路径列表 */
export function extractGeneratedMedia(result) {
  const candidates = [];
  const seen = new Set();

  function addPath(val) {
    if (typeof val !== "string" || !val.trim()) return;
    let p = val.trim().replace(/\\/g, "/");
    // 识别共享输出目录前缀 /data/shared-out/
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

/** 生成表单常用参数的中文友好映射与分组配置 */
export const FIELD_META = {
  prompt: { label: "提示词（Prompt）", group: "core", span2: true, order: 1, placeholder: "描述画面主体、光线、构图或镜头运动…" },
  mode: { label: "生成模式", group: "core", order: 2 },
  provider: { label: "生成渠道", group: "core", order: 3, help: "flow 用账号积分，gemini 用 API Key" },
  model: { label: "模型", group: "core", order: 4 },
  aspect: { label: "画幅比例", group: "core", order: 5 },
  duration: { label: "视频时长（秒）", group: "core", order: 6, help: "免费账号上限 10 秒，留空使用默认" },
  resolution: { label: "清晰度 / 分辨率", group: "core", order: 7 },
  count: { label: "生成数量", group: "core", order: 8 },
  max_credits: { label: "积分上限", group: "core", order: 9, placeholder: "例如 20", help: "超出此预算时拒绝执行" },
  reference_images: { label: "参考图路径", group: "core", span2: true, order: 10, help: "每行一个图片路径，可由上方上传区填入" },
  initial_frame: { label: "首帧图片", group: "core", order: 11 },
  end_frame: { label: "尾帧图片（可选）", group: "core", order: 12 },

  profile: { label: "执行档案", group: "hidden", order: 99 },
  wait: { label: "同步等待结果", group: "advanced", order: 50 },
  project: { label: "项目 ID", group: "advanced", order: 51 },
  project_name: { label: "项目名称", group: "advanced", order: 52 },
  out_file: { label: "自定义输出文件名", group: "advanced", order: 53, placeholder: "留空自动命名" },
  reference_entities: { label: "角色实体 ID 列表", group: "advanced", order: 54 },
  reference_entity_names: { label: "角色显示名列表", group: "advanced", order: 55 },
  tools: { label: "提示词工具（JSON 数组）", group: "advanced", span2: true, order: 56 },
  instructions: { label: "附加指令列表", group: "advanced", span2: true, order: 57 },
  ui_mode: { label: "界面模式（ui_mode）", group: "advanced", order: 58 },
  thinking_level: { label: "思考深度（thinking_level）", group: "advanced", order: 59 },
  browser_visibility: { label: "浏览器模式", group: "advanced", order: 60 },
};
