/** 轻量前端 fetch 封装，统一错误信息 */

export class ApiRequestError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = "ApiRequestError";
    this.status = status;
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
    throw new ApiRequestError(message, res.status);
  }
  return data as T;
}

export function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return "发生未知错误";
}
