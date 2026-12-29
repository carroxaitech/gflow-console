/** 轻量级前端共享状态：缓存总览数据、异步积分、工具 Schema、画布草稿与跨页面持久化任务 */
import { api, callMcp } from "./api.js";

const DRAFT_STORAGE_KEY = "gflow_canvas_draft_v1";
const listeners = new Set();

function defaultCanvasDraft() {
  return {
    image: {
      prompt: "",
      model: "nano2",
      aspect: "1:1",
      resolution: "",
      count: 1,
      refs: [],
      thinking_level: "",
      ui_mode: "",
      project_name: "",
      out_file: "",
    },
    video: {
      prompt: "",
      mode: "t2v",
      model: "omni-1.2-flash",
      aspect: "16:9",
      duration: 6,
      resolution: "",
      count: 1,
      initialFrame: null,
      endFrame: null,
      refs: [],
      max_credits: "",
      ui_mode: "",
      project_name: "",
      out_file: "",
    },
  };
}

function loadCanvasDraft() {
  const base = defaultCanvasDraft();
  try {
    const raw = sessionStorage.getItem(DRAFT_STORAGE_KEY);
    if (!raw) return base;
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object") {
      if (parsed.image && typeof parsed.image === "object") {
        base.image = { ...base.image, ...parsed.image };
        if (!Array.isArray(base.image.refs)) base.image.refs = [];
      }
      if (parsed.video && typeof parsed.video === "object") {
        base.video = { ...base.video, ...parsed.video };
        if (!Array.isArray(base.video.refs)) base.video.refs = [];
      }
    }
  } catch {
    /* ignore storage parse error */
  }
  return base;
}

export const store = {
  authed: false,
  version: "0.6.1",
  section: "accounts",

  profiles: [],
  creditsRaw: null,
  creditsLoading: false,
  creditsError: "",
  creditsCachedAt: 0,
  modelsRaw: null,
  serviceInfo: null,
  activeSessions: [],

  toolsList: [],
  toolSchemas: {},
  toolsLoaded: false,

  // 已上传参考图历史（兼容引用）
  uploads: [],

  // 生成页状态（切去其他菜单或刷新页面不丢失草稿、任务与结果）
  generateTab: "image",
  selectedProfile: "",
  canvasDraft: loadCanvasDraft(),
  jobs: {
    image: { running: false, startedAt: 0, elapsedMs: 0, args: null, result: null, error: null },
    video: { running: false, startedAt: 0, elapsedMs: 0, args: null, result: null, error: null },
  },
  recentOutputs: [],
};

let creditsPromise = null;

export function saveCanvasDraft() {
  try {
    sessionStorage.setItem(DRAFT_STORAGE_KEY, JSON.stringify(store.canvasDraft));
  } catch {
    /* ignore quota error */
  }
}

export function subscribe(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function notify() {
  for (const fn of listeners) {
    try {
      fn(store);
    } catch {
      /* ignore listener errors */
    }
  }
}

export function resetSessionState() {
  store.authed = false;
  store.profiles = [];
  store.creditsRaw = null;
  store.creditsLoading = false;
  store.creditsError = "";
  store.creditsCachedAt = 0;
  store.modelsRaw = null;
  store.serviceInfo = null;
  store.activeSessions = [];
  store.toolsLoaded = false;
  store.toolsList = [];
  store.toolSchemas = {};
  creditsPromise = null;
  notify();
}

export async function fetchOverview(force = false, { includeCredits = false } = {}) {
  const params = new URLSearchParams();
  params.set("include_credits", includeCredits ? "1" : "0");
  if (force) params.set("refresh", "1");
  const data = await api(`/api/overview?${params.toString()}`);
  store.profiles = Array.isArray(data.profiles) ? data.profiles : [];
  if (data.credits !== null && data.credits !== undefined) {
    store.creditsRaw = data.credits;
    store.creditsError = "";
  } else if (data.credits_error) {
    store.creditsError = data.credits_error;
  }
  if (data.credits_cached_at) store.creditsCachedAt = data.credits_cached_at;
  store.modelsRaw = data.models ?? null;
  store.serviceInfo = data.service ?? null;
  store.activeSessions = Array.isArray(data.active_sessions) ? data.active_sessions : [];
  notify();
  return data;
}

export async function fetchCredits({ force = false } = {}) {
  if (creditsPromise && !force) return creditsPromise;
  store.creditsLoading = true;
  store.creditsError = "";
  notify();
  const req = api(`/api/credits${force ? "?refresh=1" : ""}`)
    .then((res) => {
      store.creditsRaw = res;
      store.creditsError = "";
      store.creditsCachedAt = Math.floor(Date.now() / 1000);
      return res;
    })
    .catch((err) => {
      store.creditsError = err.message || String(err);
      throw err;
    })
    .finally(() => {
      store.creditsLoading = false;
      if (creditsPromise === req) creditsPromise = null;
      notify();
    });
  creditsPromise = req;
  return req;
}

export async function fetchSingleProfileCredit(profile) {
  const res = await api(`/api/credits?profile=${encodeURIComponent(profile)}&refresh=1`);
  if (res && typeof res === "object") {
    const entry = { ...res, profile: res.profile || profile };
    if (store.creditsRaw && typeof store.creditsRaw === "object") {
      const listKey = Array.isArray(store.creditsRaw.profiles)
        ? "profiles"
        : Array.isArray(store.creditsRaw.results)
          ? "results"
          : null;
      if (listKey) {
        const rows = store.creditsRaw[listKey].map((r) => ({ ...r }));
        const idx = rows.findIndex((r) => (r.profile || r.name || r.profile_name) === profile);
        if (idx >= 0) rows[idx] = { ...rows[idx], ...entry };
        else rows.push(entry);
        const next = { ...store.creditsRaw, [listKey]: rows };
        if (typeof next.total_credits === "number") {
          next.total_credits = rows.reduce(
            (sum, r) => sum + (typeof r.credits === "number" ? r.credits : 0),
            0,
          );
        }
        store.creditsRaw = next;
      } else {
        store.creditsRaw = { profiles: [entry] };
      }
    } else {
      store.creditsRaw = { profiles: [entry] };
    }
    store.creditsCachedAt = Math.floor(Date.now() / 1000);
    notify();
  }
  return res;
}

export async function fetchProfiles(force = false) {
  const data = await api(`/api/profiles${force ? "?refresh=1" : ""}`);
  store.profiles = Array.isArray(data.profiles) ? data.profiles : [];
  notify();
  return store.profiles;
}

export async function fetchTools(force = false) {
  if (store.toolsLoaded && !force) return store.toolSchemas;
  const data = await api(`/api/tools${force ? "?refresh=1" : ""}`);
  const list = data.tools || data.result?.tools || [];
  store.toolsList = list;
  const map = {};
  for (const t of list) {
    if (t && t.name) map[t.name] = t.inputSchema || {};
  }
  store.toolSchemas = map;
  store.toolsLoaded = true;
  notify();
  return store.toolSchemas;
}

export async function fetchModels(force = false) {
  if (store.modelsRaw && !force) return store.modelsRaw;
  store.modelsRaw = await api("/api/models");
  notify();
  return store.modelsRaw;
}

/** 托管式同步生成任务执行器：切页不丢失计时、状态与结果 */
export async function runGenerationJob(kind, tool, args) {
  const job = store.jobs[kind];
  if (job.running) {
    throw new Error("当前已有同类任务正在生成中，请稍候");
  }
  job.running = true;
  job.startedAt = Date.now();
  job.elapsedMs = 0;
  job.args = args;
  job.result = null;
  job.error = null;
  notify();

  const timer = setInterval(() => {
    if (!job.running) return;
    job.elapsedMs = Date.now() - job.startedAt;
    notify();
  }, 1000);

  try {
    const result = await callMcp(tool, args);
    job.result = result;
    job.elapsedMs = Date.now() - job.startedAt;
    store.recentOutputs.unshift({
      kind,
      tool,
      at: Date.now(),
      elapsedMs: job.elapsedMs,
      prompt: args.prompt || "",
      args: { ...args },
      result,
    });
    if (store.recentOutputs.length > 10) store.recentOutputs.length = 10;
    return result;
  } catch (err) {
    job.error = err.message || String(err);
    job.elapsedMs = Date.now() - job.startedAt;
    throw err;
  } finally {
    clearInterval(timer);
    job.running = false;
    notify();
  }
}

export function getRunningJob() {
  if (store.jobs.image.running) return { kind: "image", label: "图片生成中", job: store.jobs.image };
  if (store.jobs.video.running) return { kind: "video", label: "视频生成中", job: store.jobs.video };
  return null;
}
