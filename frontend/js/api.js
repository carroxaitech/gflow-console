/** 统一 HTTP 请求封装与全局 401 会话过期拦截 */

let unauthorizedHandler = null;

export function setUnauthorizedHandler(fn) {
  unauthorizedHandler = fn;
}

export class ApiError extends Error {
  constructor(message, status, payload = null) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.payload = payload;
  }
}

export async function api(path, options = {}) {
  const { skipAuthRedirect = false, ...fetchOpts } = options;
  const headers = new Headers(fetchOpts.headers || {});
  if (!(fetchOpts.body instanceof FormData) && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }
  const resp = await fetch(path, {
    credentials: "same-origin",
    ...fetchOpts,
    headers,
  });

  let data = null;
  const ct = resp.headers.get("content-type") || "";
  if (ct.includes("application/json")) {
    try {
      data = await resp.json();
    } catch {
      data = null;
    }
  } else {
    const text = await resp.text().catch(() => "");
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = { detail: text };
      }
    }
  }

  if (resp.status === 401 && !skipAuthRedirect && unauthorizedHandler) {
    unauthorizedHandler();
  }

  if (!resp.ok) {
    const detail = (data && (data.detail || data.message)) || `请求失败（HTTP ${resp.status}）`;
    throw new ApiError(
      typeof detail === "string" ? detail : JSON.stringify(detail),
      resp.status,
      data,
    );
  }
  return data;
}

export async function callMcp(tool, args = {}) {
  return api("/api/mcp/call", {
    method: "POST",
    body: JSON.stringify({ tool, arguments: args }),
  });
}
