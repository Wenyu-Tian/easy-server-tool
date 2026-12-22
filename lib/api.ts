/** 轻量前端 fetch 封装，统一错误信息 */

export class ApiRequestError extends Error {
  status: number;
  code?: string;
  constructor(message: string, status: number, code?: string) {
    super(message);
    this.name = "ApiRequestError";
    this.status = status;
    this.code = code;
  }
}

/** 触发全局未登录事件（由 App 监听并回到登录页）。 */
export function notifyUnauthorized(): void {
  if (typeof window !== "undefined" && typeof window.dispatchEvent === "function") {
    window.dispatchEvent(new CustomEvent("nebula:unauthorized"));
  }
}

function isAuthEndpoint(url: string): boolean {
  return url.startsWith("/api/auth/login") || url.startsWith("/api/auth/me");
}

export async function api<T>(url: string, init?: RequestInit): Promise<T> {
  let res: Response;
  try {
    res = await fetch(url, {
      ...init,
      credentials: init?.credentials ?? "same-origin",
      headers: {
        "X-Requested-With": "XMLHttpRequest",
        ...(init?.body && !(init.body instanceof FormData) ? { "Content-Type": "application/json" } : {}),
        ...(init?.headers || {}),
      },
    });
  } catch {
    throw new ApiRequestError("网络请求失败，请检查控制台服务是否在线", 0);
  }
  const text = await res.text();
  let data: unknown = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
  }
  if (!res.ok) {
    if (res.status === 401 && !isAuthEndpoint(url)) {
      notifyUnauthorized();
      throw new ApiRequestError("未登录或会话已过期", 401);
    }
    const message =
      data && typeof data === "object" && "error" in data && typeof (data as { error?: unknown }).error === "string"
        ? (data as { error: string }).error
        : `请求失败（HTTP ${res.status}）`;
    const code =
      data && typeof data === "object" && "code" in data && typeof (data as { code?: unknown }).code === "string"
        ? (data as { code: string }).code
        : undefined;
    throw new ApiRequestError(message, res.status, code);
  }
  return data as T;
}

export function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return "发生未知错误";
}

/** 把服务端错误格式化为包含 endpoint/状态码/错误码的可读消息，便于 UI 展示真实错误。 */
export function describeEndpointError(err: unknown, endpoint?: string): string {
  if (!err || typeof err !== "object") return endpoint ? `${endpoint} 请求失败` : "请求失败";
  const e = err as { status?: unknown; code?: unknown; message?: unknown };
  const status = typeof e.status === "number" ? e.status : 0;
  const code = typeof e.code === "string" ? e.code : "";
  const msg = typeof e.message === "string" ? e.message : err instanceof Error ? err.message : "请求失败";
  const parts: string[] = [];
  if (endpoint) parts.push(endpoint);
  if (status) parts.push(`HTTP ${status}`);
  if (code) parts.push(code);
  if (msg && msg !== `请求失败（HTTP ${status}）`) parts.push(msg);
  return parts.join(" · ");
}
