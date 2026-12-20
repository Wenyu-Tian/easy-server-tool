// @ts-check
/**
 * 终端 WebSocket 网关：/ws/terminal?hostId=<id>&cols=120&rows=32
 *
 * 安全设计：
 * - 客户端只能传 hostId，凭据始终由服务端根据 hostId 解密获取，绝不下发密钥；
 * - 会话 ID 由服务端生成并登记在活动会话表中；
 * - 浏览器标签/连接断开后立即结束远程 PTY 通道并回收会话；空闲超时自动关闭。
 */
import crypto from "node:crypto";
import { WebSocketServer } from "ws";
import { getHostConnectionConfig, connectSsh, describeSshError } from "../lib/server/ssh.mjs";
import {
  upsertSession,
  saveSessionOutput,
  getSettings,
  updateHostStatus,
  deleteSessionOutput,
} from "../lib/server/store.mjs";
import { registerActiveSession, unregisterActiveSession } from "../lib/server/sessions.mjs";
import { emitAudit } from "../lib/server/auditBus.mjs";

const IDLE_TIMEOUT_MS = Number(process.env.SESSION_IDLE_TIMEOUT_MS || 30 * 60 * 1000);
const RECORD_LIMIT = Number(process.env.SESSION_RECORD_LIMIT || 200000);
const MAX_INPUT_FRAME = 1024 * 1024;

function nowIso() {
  return new Date().toISOString();
}

function safeSend(ws, payload) {
  if (ws.readyState === ws.OPEN) {
    try {
      ws.send(JSON.stringify(payload));
    } catch {
      /* ignore */
    }
  }
}

function audit(event) {
  emitAudit(event);
}

/**
 * @param {import("node:http").Server} httpServer
 */
export function attachTerminalGateway(httpServer) {
  /** @type {import("ws").WebSocketServer} */
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_INPUT_FRAME });

  httpServer.on("upgrade", (req, socket, head) => {
    let pathname = "";
    try {
      pathname = new URL(req.url || "/", "http://localhost").pathname;
    } catch {
      pathname = "";
    }
    if (pathname !== "/ws/terminal") return; // 交给 Next.js 自己的 upgrade handler（HMR 等）
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit("connection", ws, req);
    });
  });

  wss.on("connection", (ws, req) => {
    handleConnection(ws, req).catch((err) => {
      safeSend(ws, { type: "error", message: describeSshError(err) });
      try {
        ws.close(1011, "internal error");
      } catch {
        /* ignore */
      }
    });
  });

  return wss;
}

/**
 * @param {import("ws").WebSocket} ws
 * @param {import("node:http").IncomingMessage} req
 */
async function handleConnection(ws, req) {
  /** @type {URL} */
  let url;
  try {
    url = new URL(req.url || "/ws/terminal", "http://localhost");
  } catch {
    ws.close(4400, "bad request");
    return;
  }
  const hostId = url.searchParams.get("hostId") || "";
  let cols = parseInt(url.searchParams.get("cols") || "120", 10);
  let rows = parseInt(url.searchParams.get("rows") || "32", 10);
  if (!Number.isFinite(cols) || cols < 2 || cols > 500) cols = 120;
  if (!Number.isFinite(rows) || rows < 1 || rows > 200) rows = 32;

  if (!hostId || !/^[a-zA-Z0-9_-]{1,64}$/.test(hostId)) {
    safeSend(ws, { type: "error", message: "缺少或非法的主机标识 hostId" });
    ws.close(4400, "missing hostId");
    return;
  }

  let creds;
  try {
    creds = getHostConnectionConfig(hostId);
  } catch (err) {
    const message = describeSshError(err);
    safeSend(ws, { type: "error", message });
    ws.close(4404, "host not found");
    return;
  }

  const sessionId = `sess_${crypto.randomBytes(8).toString("hex")}`;
  const startedAt = nowIso();
  const clientIp =
    /** @type {string | undefined} */ (req.headers["x-forwarded-for"]?.toString().split(",")[0]?.trim()) ||
    req.socket.remoteAddress ||
    undefined;
  const baseSession = {
    id: sessionId,
    hostId,
    hostName: creds.name,
    host: creds.host,
    port: creds.port,
    username: creds.username,
    title: `${creds.username}@${creds.name}`,
    startedAt,
    status: /** @type {const} */ ("connecting"),
    bytesIn: 0,
    bytesOut: 0,
    clientIp,
  };

  upsertSession({ ...baseSession });

  safeSend(ws, { type: "status", status: "connecting", message: `正在连接 ${creds.username}@${creds.host}:${creds.port} …` });

  let sshClient = null;
  let stream = null;
  let closed = false;
  let recorded = "";
  let recordedChars = 0;
  let truncated = false;
  const recordingEnabled = getSettings().recordingEnabled !== false;
  let idleTimer = null;

  const state = {
    ...baseSession,
    status: "connected",
    connectedAt: undefined,
    close: (/** @type {string} */ reason) => shutdown(reason, true),
  };

  function armIdleTimer() {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      shutdown("空闲超时，会话已自动断开", true);
    }, IDLE_TIMEOUT_MS);
    if (typeof idleTimer.unref === "function") idleTimer.unref();
  }

  let lastPersist = Date.now();
  function persist(extra = {}) {
    lastPersist = Date.now();
    try {
      upsertSession({
        ...baseSession,
        status: state.status,
        connectedAt: state.connectedAt,
        bytesIn: state.bytesIn,
        bytesOut: state.bytesOut,
        ...extra,
      });
    } catch {
      /* ignore */
    }
  }

  /**
   * @param {string} reason
   * @param {boolean} [notify]
   */
  function shutdown(reason, notify = false) {
    if (closed) return;
    closed = true;
    if (idleTimer) clearTimeout(idleTimer);
    unregisterActiveSession(sessionId);
    const endedAt = nowIso();
    const finalStatus = state.status === "error" ? "error" : "closed";
    state.status = finalStatus;
    persist({ status: finalStatus, endedAt, closeReason: reason });
    if (recordingEnabled) {
      if (recordedChars > 0) saveSessionOutput(sessionId, recorded, truncated);
      else deleteSessionOutput(sessionId);
    }
    try {
      if (stream) stream.end();
    } catch {
      /* ignore */
    }
    try {
      if (sshClient) sshClient.end();
    } catch {
      /* ignore */
    }
    if (notify) {
      safeSend(ws, { type: "exit", reason });
      try {
        ws.close(1000, "closed");
      } catch {
        /* ignore */
      }
    }
    const durationSec = Math.max(0, Math.round((Date.now() - new Date(startedAt).getTime()) / 1000));
    audit({
      type: "disconnect",
      message: `终端会话已断开：${creds.name}（${creds.username}@${creds.host}:${creds.port}）— ${reason}`,
      hostId,
      hostName: creds.name,
      meta: { sessionId, durationSec, bytesIn: state.bytesIn, bytesOut: state.bytesOut, reason },
    });
  }

  ws.on("close", () => shutdown("客户端断开连接"));
  ws.on("error", () => shutdown("WebSocket 连接异常"));
  ws.on("pong", () => armIdleTimer());

  ws.on("message", (raw) => {
    if (closed) return;
    armIdleTimer();
    let msg;
    try {
      msg = JSON.parse(raw.toString("utf8"));
    } catch {
      return;
    }
    if (!msg || typeof msg !== "object") return;
    if (msg.type === "input") {
      if (typeof msg.data !== "string" || !stream) return;
      const data = msg.data;
      state.bytesIn += Buffer.byteLength(data, "utf8");
      try {
        stream.write(data);
      } catch {
        /* stream closed */
      }
    } else if (msg.type === "resize") {
      const c = Number(msg.cols);
      const r = Number(msg.rows);
      if (Number.isFinite(c) && Number.isFinite(r) && c >= 2 && c <= 500 && r >= 1 && r <= 200) {
        cols = Math.floor(c);
        rows = Math.floor(r);
        try {
          stream?.setWindow(rows, cols, 0, 0);
        } catch {
          /* ignore */
        }
      }
    } else if (msg.type === "ping") {
      safeSend(ws, { type: "pong", ts: msg.ts ?? Date.now(), serverTs: Date.now() });
    } else if (msg.type === "disconnect") {
      shutdown("用户主动断开");
    }
  });

  armIdleTimer();
  audit({
    type: "connect",
    message: `发起终端连接：${creds.name}（${creds.username}@${creds.host}:${creds.port}）`,
    hostId,
    hostName: creds.name,
    meta: { sessionId },
  });

  let client;
  try {
    client = await connectSsh(creds, 15000);
  } catch (err) {
    const message = describeSshError(err);
    state.status = "error";
    updateHostStatus(hostId, "offline", message);
    persist({ status: "error", endedAt: nowIso(), closeReason: message });
    safeSend(ws, { type: "error", message });
    safeSend(ws, { type: "status", status: "error", message });
    audit({ type: "error", message: `终端连接失败：${creds.name} — ${message}`, hostId, hostName: creds.name, meta: { sessionId } });
    try {
      ws.close(1011, "ssh connect failed");
    } catch {
      /* ignore */
    }
    closed = true;
    if (idleTimer) clearTimeout(idleTimer);
    return;
  }
  sshClient = client;

  if (closed) {
    try {
      client.end();
    } catch {
      /* ignore */
    }
    return;
  }

  state.connectedAt = nowIso();
  state.status = "connected";
  updateHostStatus(hostId, "online");
  registerActiveSession(state);
  persist();

  client.on("close", () => {
    if (!closed) shutdown("远端主机已关闭连接");
  });
  client.on("error", (err) => {
    safeSend(ws, { type: "error", message: describeSshError(err) });
  });

  client.shell(
    {
      term: "xterm-256color",
      cols,
      rows,
      width: 0,
      height: 0,
      env: { TERM: "xterm-256color", COLORTERM: "truecolor", LANG: process.env.LC_ALL || "en_US.UTF-8" },
    },
    (err, s) => {
      if (err) {
        const message = `无法启动远程 Shell：${describeSshError(err)}`;
        state.status = "error";
        persist({ status: "error", endedAt: nowIso(), closeReason: message });
        safeSend(ws, { type: "error", message });
        shutdown(message, true);
        return;
      }
      if (closed) {
        try {
          s.end();
        } catch {
          /* ignore */
        }
        return;
      }
      stream = s;
      s.on("data", (chunk) => {
        const text = chunk.toString("utf8");
        state.bytesOut += chunk.length;
        if (recordingEnabled && recordedChars < RECORD_LIMIT) {
          const remaining = RECORD_LIMIT - recordedChars;
          const piece = text.length > remaining ? text.slice(0, remaining) : text;
          recorded += piece;
          recordedChars += piece.length;
          if (text.length > remaining) truncated = true;
        } else if (recordingEnabled && text.length > 0) {
          truncated = true;
        }
        safeSend(ws, { type: "data", data: text });
        if (Date.now() - lastPersist > 5000) persist();
      });
      s.stderr?.on("data", (chunk) => {
        const text = chunk.toString("utf8");
        state.bytesOut += chunk.length;
        safeSend(ws, { type: "data", data: text });
      });
      s.on("close", (code, signal) => {
        safeSend(ws, {
          type: "exit",
          code: typeof code === "number" ? code : undefined,
          signal: typeof signal === "string" ? signal : undefined,
          reason: `远程 Shell 已退出（退出码 ${code ?? "-"}）`,
        });
        shutdown(`远程 Shell 已退出（退出码 ${code ?? "-"}）`, true);
      });
      s.on("error", () => {
        /* close 事件会处理 */
      });

      safeSend(ws, {
        type: "ready",
        sessionId,
        startedAt: state.connectedAt,
        host: {
          id: creds.id,
          name: creds.name,
          host: creds.host,
          port: creds.port,
          username: creds.username,
        },
      });
      safeSend(ws, { type: "status", status: "connected" });
      audit({
        type: "session",
        message: `终端会话已建立：${creds.name}（${creds.username}@${creds.host}:${creds.port}）`,
        hostId,
        hostName: creds.name,
        meta: { sessionId, cols, rows },
      });
    },
  );
}
