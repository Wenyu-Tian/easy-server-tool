/**
 * 单个终端标签页的 WebSocket 会话客户端。
 * 负责与 /ws/terminal 通信、心跳延迟测量、断线状态、自动重连标记，并缓存尚未 attach 的输出。
 */

export type ConnectionState = "idle" | "connecting" | "connected" | "disconnected" | "error";

export interface SessionMeta {
  sessionId: string | null;
  state: ConnectionState;
  hostId: string;
}

export interface HostLite {
  id: string;
  name: string;
  host: string;
  port: number;
  username: string;
}

export interface SessionClientEvents {
  onState: (state: ConnectionState, message?: string, error?: string) => void;
  onReady: (info: { sessionId: string; startedAt: string; host: HostLite }) => void;
  onData: (data: string) => void;
  onExit: (info: { reason?: string; code?: number; signal?: string }) => void;
  onLatency: (ms: number) => void;
  onHeartbeat?: (info: HeartbeatInfo | null, lastAt: number, count: number) => void;
}

type WsOutgoing =
  | { type: "input"; data: string }
  | { type: "resize"; cols: number; rows: number }
  | { type: "ping"; ts: number }
  | { type: "disconnect" };

export interface HeartbeatInfo {
  sshKeepaliveMs: number;
  shellIntervalMs: number;
  wsPingMs: number;
  lastAt?: number;
  count?: number;
}

type WsIncoming =
  | { type: "ready"; sessionId: string; startedAt: string; host: HostLite; heartbeat?: HeartbeatInfo }
  | { type: "heartbeat"; ts: number; count: number; intervalMs: number }
  | { type: "status"; status: string; message?: string }
  | { type: "data"; data: string }
  | { type: "exit"; reason?: string; code?: number; signal?: string }
  | { type: "error"; message: string }
  | { type: "pong"; ts: number; serverTs?: number };

const REPLAY_LIMIT = 256 * 1024;

export class SessionClient {
  readonly tabId: string;
  hostId: string;
  host: HostLite | null = null;
  serverSessionId: string | null = null;
  state: ConnectionState = "idle";
  lastError: string | null = null;
  lastMessage: string | null = null;
  cols = 120;
  rows = 32;
  latencyMs: number | null = null;
  connectedAt: number | null = null;
  heartbeat: HeartbeatInfo | null = null;
  lastHeartbeatAt: number | null = null;
  heartbeatCount = 0;
  private ws: WebSocket | null = null;
  private events: SessionClientEvents;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private intentionalClose = false;
  private replayBuffer: string[] = [];
  private replaySize = 0;
  private attached = false;
  private inputQueue: string[] = [];
  /** 用于在 React 中区分不同的连接尝试 */
  private generation = 0;

  constructor(tabId: string, hostId: string, events: SessionClientEvents) {
    this.tabId = tabId;
    this.hostId = hostId;
    this.events = events;
  }

  private metaListeners = new Set<(meta: SessionMeta) => void>();

  /** 更新事件处理器（终端组件重新渲染/卸载重挂时调用） */
  setHandlers(events: SessionClientEvents) {
    this.events = events;
  }

  /** 订阅会话元信息变化（状态 / 服务端会话 ID），返回取消订阅函数 */
  subscribeMeta(fn: (meta: SessionMeta) => void): () => void {
    this.metaListeners.add(fn);
    fn(this.meta());
    return () => {
      this.metaListeners.delete(fn);
    };
  }

  meta(): SessionMeta {
    return { sessionId: this.serverSessionId, state: this.state, hostId: this.hostId };
  }

  private notifyMeta() {
    const m = this.meta();
    for (const fn of this.metaListeners) {
      try {
        fn(m);
      } catch {
        /* ignore */
      }
    }
  }

  /** 终端实例挂载后调用：回放连接建立前收到的输出并允许直接写入 */
  attach() {
    this.attached = true;
    if (this.replayBuffer.length > 0) {
      const buffered = this.replayBuffer.join("");
      this.replayBuffer = [];
      this.replaySize = 0;
      if (buffered) this.events.onData(buffered);
    }
  }

  /** 终端实例卸载时调用 */
  detach() {
    this.attached = false;
  }

  connect(cols?: number, rows?: number) {
    if (cols) this.cols = cols;
    if (rows) this.rows = rows;
    this.cleanupSocket();
    this.intentionalClose = false;
    this.generation += 1;
    const gen = this.generation;
    this.lastError = null;
    this.lastMessage = "正在建立安全隧道…";
    this.latencyMs = null;
    this.setState("connecting");

    const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
    const url = `${proto}//${window.location.host}/ws/terminal?hostId=${encodeURIComponent(this.hostId)}&cols=${this.cols}&rows=${this.rows}`;
    let ws: WebSocket;
    try {
      ws = new WebSocket(url);
    } catch (err) {
      this.fail(err instanceof Error ? err.message : "无法创建 WebSocket 连接");
      return;
    }
    this.ws = ws;

    ws.onopen = () => {
      if (gen !== this.generation) return;
      this.lastMessage = "隧道已建立，等待远程 Shell 就绪…";
      this.setState("connecting");
      this.startPing();
      // 发送最新的窗口尺寸
      this.rawSend({ type: "resize", cols: this.cols, rows: this.rows });
      // 把 attach 前用户输入（罕见）发出去
      if (this.inputQueue.length) {
        for (const data of this.inputQueue.splice(0)) this.rawSend({ type: "input", data });
      }
    };

    ws.onmessage = (ev) => {
      if (gen !== this.generation) return;
      let msg: WsIncoming;
      try {
        msg = JSON.parse(String(ev.data)) as WsIncoming;
      } catch {
        return;
      }
      switch (msg.type) {
        case "ready": {
          this.serverSessionId = msg.sessionId;
          this.host = msg.host;
          this.connectedAt = Date.now();
          this.heartbeat = msg.heartbeat || null;
          this.lastHeartbeatAt = this.connectedAt;
          this.heartbeatCount = 0;
          this.events.onHeartbeat?.(this.heartbeat, this.lastHeartbeatAt, 0);
          this.lastMessage = null;
          this.lastError = null;
          this.setState("connected");
          this.notifyMeta();
          this.events.onReady({ sessionId: msg.sessionId, startedAt: msg.startedAt, host: msg.host });
          break;
        }
        case "data": {
          this.pushData(msg.data);
          break;
        }
        case "pong": {
          const rtt = Math.max(0, Math.round(Date.now() - msg.ts));
          this.latencyMs = rtt;
          this.events.onLatency(rtt);
          break;
        }
        case "heartbeat": {
          this.lastHeartbeatAt = msg.ts || Date.now();
          this.heartbeatCount = msg.count || this.heartbeatCount + 1;
          this.events.onHeartbeat?.(this.heartbeat, this.lastHeartbeatAt, this.heartbeatCount);
          break;
        }
        case "status": {
          if (msg.message && msg.status === "connecting") {
            this.lastMessage = msg.message;
            if (this.state === "connecting") this.setState("connecting");
          }
          break;
        }
        case "error": {
          this.lastError = msg.message || "连接出错";
          break;
        }
        case "exit": {
          this.stopPing();
          this.events.onExit({ reason: msg.reason, code: msg.code, signal: msg.signal });
          if (this.state !== "error") {
            this.intentionalClose = true;
            this.setState("disconnected", msg.reason || "会话已结束");
          }
          break;
        }
      }
    };

    ws.onerror = () => {
      if (gen !== this.generation) return;
      if (!this.lastError) this.lastError = "无法连接到终端服务，请确认控制台服务正在运行";
    };

    ws.onclose = (ev) => {
      if (gen !== this.generation) return;
      this.stopPing();
      if (this.intentionalClose) return;
      if (ev.code === 4404) {
        this.lastError = this.lastError || "主机不存在或已被删除";
        this.setState("error", undefined, this.lastError);
        return;
      }
      if (ev.code === 4400) {
        this.lastError = this.lastError || "会话请求参数无效";
        this.setState("error", undefined, this.lastError);
        return;
      }
      if (this.lastError) {
        this.setState("error", undefined, this.lastError);
      } else if (this.state !== "disconnected") {
        this.setState("disconnected", "连接已断开");
      }
    };
  }

  reconnect() {
    this.connect(this.cols, this.rows);
  }

  /** 主动断开（保留标签，便于重连） */
  disconnect() {
    this.intentionalClose = true;
    this.stopPing();
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.rawSend({ type: "disconnect" });
    }
    this.cleanupSocket();
    this.setState("disconnected", "已断开连接");
  }

  /** 彻底销毁（关闭标签或页面卸载） */
  dispose() {
    this.intentionalClose = true;
    this.stopPing();
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      try {
        this.rawSend({ type: "disconnect" });
      } catch {
        /* ignore */
      }
    }
    this.cleanupSocket();
  }

  sendInput(data: string) {
    if (!data) return;
    if (this.ws && this.ws.readyState === WebSocket.OPEN && this.state === "connected") {
      this.rawSend({ type: "input", data });
    } else if (this.state === "connecting") {
      this.inputQueue.push(data);
    }
  }

  /** 发送一行命令（appendEnter 为 false 时只写入不回车） */
  sendCommand(command: string, appendEnter = true) {
    if (!appendEnter) {
      this.sendInput(command);
      return;
    }
    const clean = command.replace(/\r?\n$/, "");
    this.sendInput(`${clean}\r`);
  }

  resize(cols: number, rows: number) {
    if (!Number.isFinite(cols) || !Number.isFinite(rows) || cols < 2 || rows < 1) return;
    if (cols === this.cols && rows === this.rows) return;
    this.cols = cols;
    this.rows = rows;
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.rawSend({ type: "resize", cols, rows });
    }
  }

  private pushData(data: string) {
    if (this.attached) {
      this.events.onData(data);
      return;
    }
    this.replayBuffer.push(data);
    this.replaySize += data.length;
    while (this.replaySize > REPLAY_LIMIT && this.replayBuffer.length > 1) {
      const removed = this.replayBuffer.shift();
      this.replaySize -= removed ? removed.length : 0;
    }
  }

  private rawSend(msg: WsOutgoing) {
    try {
      this.ws?.send(JSON.stringify(msg));
    } catch {
      /* socket closing */
    }
  }

  private startPing() {
    this.stopPing();
    this.pingTimer = setInterval(() => {
      if (this.ws && this.ws.readyState === WebSocket.OPEN) {
        this.rawSend({ type: "ping", ts: Date.now() });
      }
    }, 8000);
  }

  private stopPing() {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
  }

  private cleanupSocket() {
    const ws = this.ws;
    this.ws = null;
    if (!ws) return;
    ws.onopen = null;
    ws.onmessage = null;
    ws.onerror = null;
    ws.onclose = null;
    try {
      ws.close();
    } catch {
      /* ignore */
    }
  }

  private setState(state: ConnectionState, message?: string, error?: string) {
    this.state = state;
    this.lastMessage = message ?? null;
    if (error) this.lastError = error;
    this.events.onState(state, message, error);
    this.notifyMeta();
  }

  private fail(error: string) {
    this.lastError = error;
    this.setState("error", undefined, error);
  }
}
