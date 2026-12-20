// @ts-nocheck
/**
 * 端口转发运行时管理器（常驻 ssh2 连接 + 本地/远程转发 + 最小 SOCKS5 服务）。
 *
 * 运行时状态通过 globalThis.__nebula_forwards__ 单例保存（多个 Next.js route bundle 共享）：
 *   { entries: Map<ruleId, Entry>, autoStartAttempted: boolean }
 *
 * 导出：
 *   ensureAutoStartForwards()
 *   startForward(id)
 *   stopForward(id)
 *   restartForward(id)
 *   reloadForward(id)
 *   getForwardStatus(id)
 *   listForwardStatuses()
 *   forgetForwardRuntime(id)
 *   shutdownAllForwards()
 */
import net from "node:net";
import { Client } from "ssh2";
import { connectSsh, describeSshError } from "../server/ssh.mjs";
import { getHostConnectionConfig } from "../server/ssh.mjs";
import { getForwardRule, allForwardRules } from "./rules.mjs";

const GLOBAL_KEY = "__nebula_forwards__";
const SSH_READY_TIMEOUT_MS = 15000;
const LISTEN_TIMEOUT_MS = 8000;

function runtime() {
  const g = /** @type {any} */ (globalThis);
  if (!g[GLOBAL_KEY]) {
    g[GLOBAL_KEY] = { entries: new Map(), autoStartAttempted: false, autoStartPromise: null };
  }
  return g[GLOBAL_KEY];
}

function newEntry(rule) {
  return {
    id: rule.id,
    rule,
    status: /** @type {"stopped" | "starting" | "running" | "error"} */ ("stopped"),
    error: "",
    lastError: "",
    startedAt: /** @type {string | undefined} */ (undefined),
    connectionCount: 0,
    bytesIn: 0,
    bytesOut: 0,
    sshConnected: false,
    /** @type {any} */ client: null,
    /** @type {any} */ server: null,
    /** @type {Set<any>} */ sockets: new Set(),
    remoteListen: /** @type {{ host: string, port: number } | null} */ (null),
    /** @type {((info: any, accept: any, reject: any) => void) | null} */ remoteConnHandler: null,
    stopping: false,
    lifecycle: 0,
    /** @type {Promise<any> | null} */ startPromise: null,
    /** @type {Set<() => void>} */ cancelHooks: new Set(),
  };
}

function portErrorCode(err) {
  return err && typeof err === "object" ? String(err.code || "") : "";
}

function friendlyListenError(err, host, port) {
  const code = portErrorCode(err);
  if (code === "EADDRINUSE") return `监听地址 ${host}:${port} 已被占用，请更换端口或先停止占用该端口的程序`;
  if (code === "EACCES") return `无权限监听 ${host}:${port}（1024 以下端口通常需要管理员权限）`;
  if (code === "EADDRNOTAVAIL") return `无法绑定监听地址 ${host}（本机不存在该地址）`;
  if (code === "ENOTFOUND" || code === "EAI_AGAIN") return `无法解析监听地址 ${host}`;
  return `监听 ${host}:${port} 失败：${err instanceof Error ? err.message : String(err)}`;
}

function hostsOverlap(a, b) {
  const norm = (v) => {
    const s = String(v || "127.0.0.1").trim().toLowerCase().replace(/^\[|\]$/g, "");
    if (s === "0.0.0.0" || s === "::" || s === "localhost") return "*";
    return s;
  };
  const x = norm(a);
  const y = norm(b);
  return x === y || x === "*" || y === "*";
}

/** 清理一个 entry 的所有底层资源（不改变外部传入的 entry 引用） */
async function releaseResources(entry, reason) {
  entry.cancelHooks.forEach((fn) => {
    try {
      fn();
    } catch {
      /* ignore */
    }
  });
  entry.cancelHooks.clear();

  const server = entry.server;
  entry.server = null;
  if (server) {
    try {
      server.removeAllListeners("connection");
      server.close();
    } catch {
      /* ignore */
    }
  }

  for (const sock of entry.sockets) {
    try {
      sock.destroy();
    } catch {
      /* ignore */
    }
  }
  entry.sockets.clear();

  const client = entry.client;
  entry.client = null;
  if (client) {
    try {
      client.removeAllListeners("tcp connection");
      client.removeAllListeners("close");
      client.removeAllListeners("error");
      client.removeAllListeners("end");
      if (entry.remoteListen) {
        try {
          client.unforwardIn(entry.remoteListen.host, entry.remoteListen.port, () => {});
        } catch {
          /* ignore */
        }
      }
      client.end();
    } catch {
      /* ignore */
    }
  }
  entry.remoteListen = null;
  entry.remoteConnHandler = null;
  entry.sshConnected = false;
  entry.stopping = true;
  if (reason) entry.lastError = reason;
}

/** SSH 意外断开：标记 error，释放本地资源，不崩溃 */
function handleSshDrop(entry, lifecycle, message) {
  if (entry.lifecycle !== lifecycle) return;
  if (entry.stopping) return;
  const msg = message || "SSH 连接已断开";
  const server = entry.server;
  entry.server = null;
  if (server) {
    try {
      server.removeAllListeners("connection");
      server.close();
    } catch {
      /* ignore */
    }
  }
  for (const sock of entry.sockets) {
    try {
      sock.destroy();
    } catch {
      /* ignore */
    }
  }
  entry.sockets.clear();
  entry.remoteListen = null;
  entry.remoteConnHandler = null;
  entry.sshConnected = false;
  const client = entry.client;
  entry.client = null;
  if (client) {
    try {
      client.removeAllListeners("tcp connection");
      client.removeAllListeners("close");
      client.end();
    } catch {
      /* ignore */
    }
  }
  entry.status = "error";
  entry.error = msg;
  entry.lastError = msg;
  entry.startedAt = undefined;
}

function attachClientGuards(client, entry, lifecycle) {
  client.on("error", (err) => {
    handleSshDrop(entry, lifecycle, `SSH 连接错误：${describeSshError(err)}`);
  });
  client.on("close", () => {
    handleSshDrop(entry, lifecycle, "SSH 连接已断开，转发已停止");
  });
  client.on("end", () => {
    handleSshDrop(entry, lifecycle, "SSH 连接已断开，转发已停止");
  });
}

/** 在本地监听 host:port，带超时与友好错误 */
function listenServer(server, host, port) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        server.close();
      } catch {
        /* ignore */
      }
      reject(new Error(`监听 ${host}:${port} 超时`));
    }, LISTEN_TIMEOUT_MS);
    const onError = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      server.removeListener("listening", onListening);
      reject(new Error(friendlyListenError(err, host, port)));
    };
    const onListening = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      server.removeListener("error", onError);
      resolve(undefined);
    };
    server.once("error", onError);
    server.once("listening", onListening);
    try {
      server.listen({ host, port, exclusive: true });
    } catch (err) {
      onError(err);
    }
  });
}

/** 双向管道 + 字节计数 */
function pipePair(entry, local, remote) {
  entry.sockets.add(local);
  entry.sockets.add(remote);
  const cleanup = () => {
    entry.sockets.delete(local);
    entry.sockets.delete(remote);
    try {
      local.destroy();
    } catch {
      /* ignore */
    }
    try {
      remote.destroy();
    } catch {
      /* ignore */
    }
  };
  local.on("data", (chunk) => {
    entry.bytesIn += chunk.length;
  });
  remote.on("data", (chunk) => {
    entry.bytesOut += chunk.length;
  });
  local.on("error", cleanup);
  remote.on("error", cleanup);
  local.on("close", cleanup);
  remote.on("close", cleanup);
  local.pipe(remote);
  remote.pipe(local);
  if (typeof remote.resume === "function") remote.resume();
}

function cleanRemoteAddr(addr) {
  let s = String(addr || "127.0.0.1");
  if (s.startsWith("::ffff:")) s = s.slice(7);
  if (s === "::1") s = "127.0.0.1";
  return s;
}

/* ------------------------------ SOCKS5（本地动态转发） ------------------------------ */

function handleSocks5Connection(socket, client, entry) {
  entry.sockets.add(socket);
  let stage = /** @type {"greeting" | "request" | "connecting" | "done" | "failed"} */ ("greeting");
  let pending = Buffer.alloc(0);

  const closeSocket = () => {
    entry.sockets.delete(socket);
  };
  socket.on("close", closeSocket);
  socket.on("error", () => {
    try {
      socket.destroy();
    } catch {
      /* ignore */
    }
    closeSocket();
  });

  const sendFail = (rep) => {
    if (stage === "failed" || stage === "done") return;
    stage = "failed";
    try {
      socket.write(Buffer.from([0x05, rep, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
    } catch {
      /* ignore */
    }
    try {
      socket.end();
      setTimeout(() => socket.destroy(), 200).unref?.();
    } catch {
      /* ignore */
    }
  };

  const onData = (chunk) => {
    if (stage === "connecting" || stage === "done" || stage === "failed") return;
    pending = Buffer.concat([pending, chunk]);

    if (stage === "greeting") {
      if (pending.length < 2) return;
      if (pending[0] !== 0x05) return sendFail(0x01);
      const nmethods = pending[1];
      if (pending.length < 2 + nmethods) return;
      const methods = pending.subarray(2, 2 + nmethods);
      pending = pending.subarray(2 + nmethods);
      let hasNoAuth = false;
      for (let i = 0; i < nmethods; i++) if (methods[i] === 0x00) hasNoAuth = true;
      if (!hasNoAuth) return sendFail(0xff);
      socket.write(Buffer.from([0x05, 0x00]));
      stage = "request";
    }

    if (stage === "request") {
      if (pending.length < 4) return;
      if (pending[0] !== 0x05) return sendFail(0x01);
      const cmd = pending[1];
      const atyp = pending[3];
      if (cmd !== 0x01) return sendFail(0x07); // 仅支持 CONNECT
      let host = "";
      let addrTotal = 0; // 从偏移 4 开始的地址+端口字节数
      if (atyp === 0x01) {
        addrTotal = 4 + 2;
        if (pending.length < 4 + addrTotal) return;
        host = `${pending[4]}.${pending[5]}.${pending[6]}.${pending[7]}`;
      } else if (atyp === 0x03) {
        if (pending.length < 5) return;
        const dlen = pending[4];
        addrTotal = 1 + dlen + 2;
        if (pending.length < 4 + addrTotal) return;
        host = pending.subarray(5, 5 + dlen).toString("utf8");
      } else if (atyp === 0x04) {
        addrTotal = 16 + 2;
        if (pending.length < 4 + addrTotal) return;
        const parts = [];
        for (let i = 0; i < 16; i += 2) parts.push(pending.subarray(4 + i, 6 + i).toString("hex"));
        host = parts.join(":");
      } else {
        return sendFail(0x08); // 不支持的地址类型
      }
      const port = pending.readUInt16BE(4 + addrTotal - 2);
      const leftover = pending.subarray(4 + addrTotal);
      pending = Buffer.alloc(0);
      if (!host || !port) return sendFail(0x01);

      stage = "connecting";
      socket.removeListener("data", onData);
      socket.pause();

      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        sendFail(0x04);
      }, 12000);
      timer.unref?.();

      try {
        client.forwardOut(cleanRemoteAddr(socket.remoteAddress), socket.remotePort || 0, host, port, (err, stream) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (err || !stream) {
            sendFail(0x05);
            return;
          }
          if (!entry.sockets.has(socket) || entry.stopping) {
            try {
              stream.close();
            } catch {
              /* ignore */
            }
            try {
              socket.destroy();
            } catch {
              /* ignore */
            }
            return;
          }
          stage = "done";
          entry.connectionCount += 1;
          try {
            socket.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
          } catch {
            /* ignore */
          }
          if (leftover.length) {
            try {
              stream.write(leftover);
            } catch {
              /* ignore */
            }
          }
          pipePair(entry, socket, stream);
          socket.resume();
        });
      } catch {
        clearTimeout(timer);
        sendFail(0x05);
      }
    }
  };

  socket.on("data", onData);
}

/* ------------------------------ 启动 / 停止 ------------------------------ */

function defaultStatus(id) {
  return {
    id,
    running: false,
    status: "stopped",
    connectionCount: 0,
    bytesIn: 0,
    bytesOut: 0,
    sshConnected: false,
  };
}

function statusOf(entry) {
  const out = {
    id: entry.id,
    running: entry.status === "running",
    status: entry.status,
    connectionCount: entry.connectionCount || 0,
    bytesIn: entry.bytesIn || 0,
    bytesOut: entry.bytesOut || 0,
    sshConnected: Boolean(entry.sshConnected),
  };
  if (entry.error) out.error = entry.error;
  if (entry.lastError) out.lastError = entry.lastError;
  if (entry.startedAt) out.startedAt = entry.startedAt;
  return out;
}

async function doStart(rule) {
  const rt = runtime();
  let entry = rt.entries.get(rule.id);
  if (!entry) {
    entry = newEntry(rule);
    rt.entries.set(rule.id, entry);
  }
  entry.lifecycle += 1;
  const lifecycle = entry.lifecycle;
  entry.rule = rule;
  entry.stopping = false;
  entry.status = "starting";
  entry.error = "";
  entry.lastError = "";
  entry.startedAt = undefined;
  entry.connectionCount = 0;
  entry.bytesIn = 0;
  entry.bytesOut = 0;
  entry.sshConnected = false;
  entry.client = null;
  entry.server = null;
  entry.remoteListen = null;
  entry.remoteConnHandler = null;

  try {
    // 1) 建立常驻 SSH 连接
    let client;
    try {
      const creds = getHostConnectionConfig(rule.hostId);
      client = await connectSsh(creds, SSH_READY_TIMEOUT_MS);
    } catch (err) {
      if (err && err.code === "HOST_NOT_FOUND") throw new Error("所选 SSH 主机不存在，请重新选择");
      throw new Error(describeSshError(err));
    }
    if (entry.lifecycle !== lifecycle || entry.stopping) {
      try {
        client.end();
      } catch {
        /* ignore */
      }
      return statusOf(entry);
    }
    entry.client = client;
    entry.sshConnected = true;
    attachClientGuards(client, entry, lifecycle);

    // 2) 根据类型建立转发
    if (rule.type === "local") {
      const server = net.createServer((socket) => {
        if (entry.stopping || entry.lifecycle !== lifecycle || !entry.client) {
          socket.destroy();
          return;
        }
        entry.sockets.add(socket);
        const removeSock = () => entry.sockets.delete(socket);
        socket.on("close", removeSock);
        socket.on("error", () => {
          removeSock();
          try {
            socket.destroy();
          } catch {
            /* ignore */
          }
        });
        const srcIP = cleanRemoteAddr(socket.remoteAddress);
        const srcPort = socket.remotePort || 0;
        try {
          entry.client.forwardOut(srcIP, srcPort, rule.targetHost || "127.0.0.1", Number(rule.targetPort), (err, stream) => {
            if (err || !stream) {
              try {
                socket.destroy();
              } catch {
                /* ignore */
              }
              return;
            }
            if (entry.stopping || entry.lifecycle !== lifecycle) {
              try {
                stream.close();
              } catch {
                /* ignore */
              }
              socket.destroy();
              return;
            }
            entry.connectionCount += 1;
            pipePair(entry, socket, stream);
          });
        } catch {
          try {
            socket.destroy();
          } catch {
            /* ignore */
          }
        }
      });
      server.on("error", (err) => {
        if (entry.lifecycle !== lifecycle || entry.stopping) return;
        handleSshDrop(entry, lifecycle, friendlyListenError(err, rule.listenHost, rule.listenPort));
      });
      entry.server = server;
      await listenServer(server, rule.listenHost, Number(rule.listenPort));
    } else if (rule.type === "dynamic") {
      const server = net.createServer((socket) => {
        if (entry.stopping || entry.lifecycle !== lifecycle || !entry.client) {
          socket.destroy();
          return;
        }
        handleSocks5Connection(socket, entry.client, entry);
      });
      server.on("error", (err) => {
        if (entry.lifecycle !== lifecycle || entry.stopping) return;
        handleSshDrop(entry, lifecycle, friendlyListenError(err, rule.listenHost, rule.listenPort));
      });
      entry.server = server;
      await listenServer(server, rule.listenHost, Number(rule.listenPort));
    } else if (rule.type === "remote") {
      const listenHost = rule.listenHost || "127.0.0.1";
      const listenPort = Number(rule.listenPort);
      const targetHost = rule.targetHost || "127.0.0.1";
      const targetPort = Number(rule.targetPort);
      await new Promise((resolve, reject) => {
        let settled = false;
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          reject(new Error(`远程端口转发请求超时（${listenHost}:${listenPort}）`));
        }, LISTEN_TIMEOUT_MS);
        timer.unref?.();
        try {
          client.forwardIn(listenHost, listenPort, (err) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            if (err) {
              const msg = String(err.message || err);
              if (/not permitted|administratively prohibited|open failed|forward/i.test(msg)) {
                reject(
                  new Error(
                    `远程主机拒绝监听 ${listenHost}:${listenPort}（可能端口被占用，或 sshd 未开启 AllowTcpForwarding / GatewayPorts）`,
                  ),
                );
              } else {
                reject(new Error(`远程端口转发失败：${describeSshError(err)}`));
              }
            } else resolve(undefined);
          });
        } catch (err) {
          clearTimeout(timer);
          reject(err instanceof Error ? err : new Error(String(err)));
        }
      });
      entry.remoteListen = { host: listenHost, port: listenPort };
      const onTcp = (info, accept, reject) => {
        if (entry.stopping || entry.lifecycle !== lifecycle) {
          try {
            reject?.();
          } catch {
            /* ignore */
          }
          return;
        }
        let channel;
        try {
          channel = accept();
        } catch {
          return;
        }
        if (!channel) return;
        const upstream = net.connect({ host: targetHost, port: targetPort });
        let connected = false;
        upstream.once("connect", () => {
          connected = true;
          if (entry.stopping || entry.lifecycle !== lifecycle) {
            upstream.destroy();
            try {
              channel.close();
            } catch {
              /* ignore */
            }
            return;
          }
          entry.connectionCount += 1;
          pipePair(entry, channel, upstream);
        });
        upstream.once("error", () => {
          if (!connected) {
            try {
              channel.close();
            } catch {
              /* ignore */
            }
          }
          try {
            upstream.destroy();
          } catch {
            /* ignore */
          }
        });
        channel.on("error", () => {
          try {
            upstream.destroy();
          } catch {
            /* ignore */
          }
        });
        channel.on("close", () => {
          try {
            upstream.destroy();
          } catch {
            /* ignore */
          }
        });
      };
      entry.remoteConnHandler = onTcp;
      client.on("tcp connection", onTcp);
    } else {
      throw new Error("不支持的转发类型");
    }

    if (entry.lifecycle !== lifecycle || entry.stopping) {
      await releaseResources(entry, "");
      entry.status = "stopped";
      entry.stopping = false;
      return statusOf(entry);
    }
    entry.status = "running";
    entry.startedAt = new Date().toISOString();
    entry.error = "";
    return statusOf(entry);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (entry.lifecycle === lifecycle) {
      await releaseResources(entry, msg);
      entry.status = "error";
      entry.error = msg;
      entry.lastError = msg;
      entry.startedAt = undefined;
      entry.stopping = false;
    }
    throw Object.assign(new Error(msg), { forwardStatus: statusOf(entry) });
  }
}

/** 启动转发规则；返回运行时状态 */
export async function startForward(id) {
  const rt = runtime();
  const rule = getForwardRule(id);
  if (!rule) throw Object.assign(new Error("转发规则不存在"), { code: "NOT_FOUND", status: 404 });
  if (rule.enabled === false) throw new Error("规则已禁用，请先启用后再启动");

  const existing = rt.entries.get(id);
  if (existing) {
    if (existing.status === "running" && existing.client) return statusOf(existing);
    if (existing.status === "starting" && existing.startPromise) {
      await existing.startPromise.catch(() => {});
      return getForwardStatus(id);
    }
  }

  // 端口冲突检测（local / dynamic 本地监听；remote 同主机同端口）
  // 冲突时同样把该规则标记为 error 并记录 lastError，方便前端直接展示原因
  let conflictMsg = "";
  for (const other of rt.entries.values()) {
    if (other.id === id) continue;
    if (other.status !== "running" && other.status !== "starting") continue;
    if (rule.type === "remote" || other.rule.type === "remote") {
      if (rule.type === "remote" && other.rule.type === "remote") {
        if (other.rule.hostId === rule.hostId && other.rule.listenPort === rule.listenPort && hostsOverlap(other.rule.listenHost, rule.listenHost)) {
          conflictMsg = `远程转发端口 ${rule.listenHost}:${rule.listenPort} 已被规则「${other.rule.name}」占用`;
          break;
        }
      }
      continue;
    }
    if (other.rule.listenPort === rule.listenPort && hostsOverlap(other.rule.listenHost, rule.listenHost)) {
      conflictMsg = `监听端口 ${rule.listenHost}:${rule.listenPort} 已被规则「${other.rule.name}」占用，请更换端口或先停止该规则`;
      break;
    }
  }

  let entry = rt.entries.get(id);
  if (!entry) {
    entry = newEntry(rule);
    rt.entries.set(id, entry);
  }
  entry.rule = rule;

  if (conflictMsg) {
    entry.lifecycle += 1;
    await releaseResources(entry, conflictMsg);
    entry.status = "error";
    entry.error = conflictMsg;
    entry.lastError = conflictMsg;
    entry.startedAt = undefined;
    entry.stopping = false;
    throw Object.assign(new Error(conflictMsg), { forwardStatus: statusOf(entry) });
  }
  let resolvePromise;
  const p = new Promise((r) => {
    resolvePromise = r;
  });
  entry.startPromise = p;
  try {
    const out = await doStart(rule);
    return out;
  } finally {
    if (entry.startPromise === p) entry.startPromise = null;
    try {
      resolvePromise?.();
    } catch {
      /* ignore */
    }
  }
}

/** 停止转发规则；返回运行时状态 */
export async function stopForward(id) {
  const rt = runtime();
  const entry = rt.entries.get(id);
  if (!entry) return defaultStatus(id);
  entry.lifecycle += 1;
  entry.stopping = true;
  // 等待正在进行的启动流程感知 lifecycle 变化
  if (entry.startPromise) {
    try {
      await Promise.race([entry.startPromise, new Promise((r) => setTimeout(r, 3000))]);
    } catch {
      /* ignore */
    }
  }
  await releaseResources(entry, "");
  entry.status = "stopped";
  entry.error = "";
  entry.startedAt = undefined;
  entry.connectionCount = 0;
  entry.bytesIn = 0;
  entry.bytesOut = 0;
  entry.stopping = false;
  return statusOf(entry);
}

/** 重启转发规则 */
export async function restartForward(id) {
  const rule = getForwardRule(id);
  if (!rule) throw Object.assign(new Error("转发规则不存在"), { code: "NOT_FOUND", status: 404 });
  await stopForward(id);
  return startForward(id);
}

/**
 * 规则被编辑后重新加载：
 * - 若正在运行或启动中，自动停止并以新配置重启
 * - 否则仅清理旧运行时条目（返回默认 stopped 状态）
 */
export async function reloadForward(id) {
  const rt = runtime();
  const rule = getForwardRule(id);
  if (!rule) {
    await forgetForwardRuntime(id);
    return defaultStatus(id);
  }
  const entry = rt.entries.get(id);
  const wasActive = entry && (entry.status === "running" || entry.status === "starting" || entry.sshConnected || entry.client);
  await stopForward(id);
  rt.entries.get(id) && (rt.entries.get(id).rule = rule);
  if (wasActive && rule.enabled !== false) {
    return startForward(id);
  }
  if (entry) entry.rule = rule;
  return getForwardStatus(id);
}

/** 获取单条规则状态（无运行时条目 → stopped） */
export function getForwardStatus(id) {
  const entry = runtime().entries.get(id);
  if (!entry) return defaultStatus(id);
  return statusOf(entry);
}

/** 列出所有运行时条目状态 */
export function listForwardStatuses() {
  const out = [];
  for (const entry of runtime().entries.values()) out.push(statusOf(entry));
  return out;
}

/** 彻底移除运行时条目（删除规则时调用；先停止） */
export async function forgetForwardRuntime(id) {
  await stopForward(id);
  runtime().entries.delete(id);
}

/** 停止所有转发（测试/关闭时使用） */
export async function shutdownAllForwards() {
  const rt = runtime();
  const ids = Array.from(rt.entries.keys());
  for (const id of ids) {
    try {
      await stopForward(id);
    } catch {
      /* ignore */
    }
  }
  rt.entries.clear();
}

/**
 * 惰性自动启动：每个进程只尝试一次，启动所有 enabled && autoStart 的规则。
 * 单条失败只记录 status=error，不影响其他规则，也不抛错。
 */
export async function ensureAutoStartForwards() {
  const rt = runtime();
  if (rt.autoStartAttempted) return rt.autoStartPromise || Promise.resolve([]);
  rt.autoStartAttempted = true;
  const promise = (async () => {
    const rules = allForwardRules().filter((r) => r.enabled !== false && r.autoStart);
    const started = [];
    for (const rule of rules) {
      try {
        await startForward(rule.id);
        started.push(rule.id);
      } catch (err) {
        console.warn(`[forward] 自动启动规则「${rule.name}」失败：`, err instanceof Error ? err.message : err);
      }
    }
    return started;
  })();
  rt.autoStartPromise = promise;
  try {
    return await promise;
  } finally {
    // 保留结果供后续调用复用
  }
}
