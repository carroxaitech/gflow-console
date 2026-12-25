/** 轻量级前端共享状态：缓存总览数据、工具 Schema、已传参考图以及跨页面持久化的生成任务 */
import { api, callMcp } from "./api.js";

const listeners = new Set();

export const store = {
  authed: false,
  version: "0.2.0",
  section: "overview",

  profiles: [],
  creditsRaw: null,
  modelsRaw: null,
  serviceInfo: null,
  activeSessions: [],

  toolsList: [],
  toolSchemas: {},
  toolsLoaded: false,

  // 已上传参考图（跨标签页/页面保留）
  uploads: [],

  // 生成页状态（切去其他菜单再切回来不丢失任务与结果）
  generateTab: "image",
  selectedProfile: "",
  jobs: {
    image: { running: false, startedAt: 0, elapsedMs: 0, args: null, result: null, error: null },
    video: { running: false, startedAt: 0, elapsedMs: 0, args: null, result: null, error: null },
  },
  recentOutputs: [],
};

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
  store.modelsRaw = null;
  store.serviceInfo = null;
  store.activeSessions = [];
  store.toolsLoaded = false;
  store.toolsList = [];
  store.toolSchemas = {};
  notify();
}

export async function fetchOverview(force = false) {
  const data = await api(`/api/overview${force ? "?refresh=1" : ""}`);
  store.profiles = Array.isArray(data.profiles) ? data.profiles : [];
  store.creditsRaw = data.credits ?? null;
  store.modelsRaw = data.models ?? null;
  store.serviceInfo = data.service ?? null;
  store.activeSessions = Array.isArray(data.active_sessions) ? data.active_sessions : [];
  notify();
  return data;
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
