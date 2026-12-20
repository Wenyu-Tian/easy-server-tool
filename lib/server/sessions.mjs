// @ts-check
/**
 * 活动会话注册表（供终端 WebSocket 网关写入，供 /api/sessions 与仪表盘读取）。
 * 通过 globalThis 共享，避免 Next.js 路由 bundle 与自定义服务器模块实例不一致。
 */
const GLOBAL_KEY = "__nebula_active_sessions__";

function registry() {
  const g = /** @type {any} */ (globalThis);
  if (!g[GLOBAL_KEY]) g[GLOBAL_KEY] = new Map();
  return g[GLOBAL_KEY];
}

export function registerActiveSession(session) {
  registry().set(session.id, session);
  return session;
}

export function unregisterActiveSession(id) {
  registry().delete(id);
}

export function getActiveSession(id) {
  return registry().get(id) || null;
}

export function listActiveSessions() {
  return Array.from(registry().values()).map((s) => ({
    id: s.id,
    hostId: s.hostId,
    hostName: s.hostName,
    host: s.host,
    port: s.port,
    username: s.username,
    title: s.title,
    startedAt: s.startedAt,
    status: s.status || "connected",
    bytesIn: s.bytesIn || 0,
    bytesOut: s.bytesOut || 0,
    clientIp: s.clientIp,
    connectedAt: s.connectedAt,
  }));
}

/** 请求关闭某个活动会话（例如用户在会话记录里删除/终止） */
export function closeActiveSession(id, reason = "管理员终止会话") {
  const s = registry().get(id);
  if (!s) return false;
  try {
    if (typeof s.close === "function") s.close(reason);
  } catch {
    /* ignore */
  }
  return true;
}

export function countActiveSessions() {
  return registry().size;
}
