// @ts-check
/** 路由处理程序的通用辅助函数 */

export function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...headers },
  });
}

export function errorJson(message, status = 400) {
  return json({ error: message }, status);
}

/** 安全读取 JSON 请求体 */
export async function readJsonBody(request) {
  try {
    const text = await request.text();
    if (!text) return { ok: true, data: {} };
    const data = JSON.parse(text);
    if (!data || typeof data !== "object" || Array.isArray(data)) return { ok: false, error: "请求体必须是 JSON 对象" };
    return { ok: true, data };
  } catch {
    return { ok: false, error: "请求体不是合法的 JSON" };
  }
}

export function clientIpFromRequest(request) {
  const fwd = request.headers.get("x-forwarded-for");
  if (fwd) return fwd.split(",")[0].trim();
  return request.headers.get("x-real-ip") || undefined;
}
