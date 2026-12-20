// @ts-check
/**
 * SSH / SFTP 连接工具。
 * - getHostConnectionConfig(hostId): 返回带明文凭据的连接配置（仅服务端使用）
 * - testHostConnection(hostId | config, timeoutMs): 测试连通性
 * - withSsh(config, fn): 建立一次性 SSH 连接，执行回调后自动关闭
 */
import { Client } from "ssh2";
import { getHostCredentials } from "./store.mjs";

/**
 * 将主机凭据转换为 ssh2 连接配置
 * @param {{host: string, port: number, username: string, password?: string, privateKey?: string, passphrase?: string}} creds
 * @param {number} [readyTimeout]
 */
export function buildSshConfig(creds, readyTimeout = 15000) {
  const kaInterval = Number(process.env.SSH_KEEPALIVE_INTERVAL_MS);
  const kaCount = Number(process.env.SSH_KEEPALIVE_COUNT_MAX);
  /** @type {any} */
  const cfg = {
    host: creds.host,
    port: Number(creds.port) || 22,
    username: creds.username,
    readyTimeout,
    // 传输层心跳保活：ssh2 每隔 keepaliveInterval 发送 keepalive@openssh.com 全局请求，
    // 连续 keepaliveCountMax 次无响应则判定连接死亡并触发 error(level=client-timeout)。
    keepaliveInterval: Number.isFinite(kaInterval) && kaInterval >= 0 ? kaInterval : 15000,
    keepaliveCountMax: Number.isFinite(kaCount) && kaCount > 0 ? kaCount : 5,
    tryKeyboard: true,
  };
  if (creds.privateKey) {
    cfg.privateKey = creds.privateKey;
    if (creds.passphrase) cfg.passphrase = creds.passphrase;
  } else if (creds.password) {
    cfg.password = creds.password;
  }
  return cfg;
}

/** 按主机 ID 获取连接配置（解密凭据）。失败抛出带中文说明的错误。 */
export function getHostConnectionConfig(hostId) {
  const creds = getHostCredentials(hostId);
  if (!creds) throw Object.assign(new Error("主机不存在"), { code: "HOST_NOT_FOUND" });
  if (creds.authType === "password" && !creds.password) {
    throw new Error("该主机未保存密码，请编辑主机补充凭据");
  }
  if (creds.authType === "privateKey" && !creds.privateKey) {
    throw new Error("该主机未保存私钥，请编辑主机补充凭据");
  }
  return creds;
}

/** 把底层错误翻译成友好的中文提示 */
export function describeSshError(err) {
  const msg = String(err?.message || err || "");
  const code = err?.code || "";
  const level = err?.level || "";
  if (level === "client-authentication" || /authentication methods failed|All configured authentication methods failed/i.test(msg)) {
    return "认证失败：用户名、密码或私钥不正确";
  }
  if (code === "ENOTFOUND" || /getaddrinfo ENOTFOUND/i.test(msg)) return "无法解析主机地址（DNS 解析失败）";
  if (code === "ECONNREFUSED" || /ECONNREFUSED/i.test(msg)) return "连接被拒绝：目标端口未开放或 SSH 服务未运行";
  if (code === "EHOSTUNREACH" || /EHOSTUNREACH/i.test(msg)) return "主机不可达：请检查网络或 IP 地址";
  if (code === "ETIMEDOUT" || /Timed out while waiting for handshake|ETIMEDOUT/i.test(msg)) {
    return "连接超时：目标主机无响应，请检查地址、端口或防火墙";
  }
  if (code === "ECONNRESET" || /ECONNRESET/i.test(msg)) return "连接被远端重置";
  if (/Cannot parse privateKey|bad decrypt|Encrypted private key detected/i.test(msg)) {
    return "私钥格式无效或私钥密码（passphrase）不正确";
  }
  if (/HOST_NOT_FOUND/.test(String(err?.code || "")) || msg === "主机不存在") return "主机不存在";
  if (/decrypt|解密/.test(msg)) return msg;
  return msg || "未知连接错误";
}

/**
 * 建立 SSH 连接并返回已就绪的 ssh2 Client
 * @param {any} credsOrConfig 主机凭据对象，或已构建好的 ssh2 配置
 * @param {number} [readyTimeout]
 */
export function connectSsh(credsOrConfig, readyTimeout = 15000) {
  return new Promise((resolve, reject) => {
    let cfg;
    try {
      // 兼容直接传入主机 ID 字符串（内部通过 getHostConnectionConfig 解密凭据）
      const source = typeof credsOrConfig === "string" ? getHostConnectionConfig(credsOrConfig) : credsOrConfig;
      cfg = source && source.readyTimeout !== undefined && !source.authType ? source : buildSshConfig(source, readyTimeout);
    } catch (err) {
      reject(new Error(describeSshError(err)));
      return;
    }
    const client = new Client();
    let settled = false;
    const cleanup = () => {
      client.removeListener("ready", onReady);
      client.removeListener("error", onError);
      client.removeListener("keyboard-interactive", onKeyboard);
      client.removeListener("close", onClose);
    };
    const onReady = () => {
      if (settled) return;
      settled = true;
      cleanup();
      // 连接建立后避免未监听的 error 事件导致进程崩溃
      client.on("error", () => {});
      resolve(client);
    };
    const onError = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      try {
        client.end();
      } catch {
        /* ignore */
      }
      reject(new Error(describeSshError(err)));
    };
    const onClose = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error("连接在建立前被关闭"));
    };
    const onKeyboard = (name, instructions, lang, prompts, finish) => {
      // 某些服务器要求 keyboard-interactive；尝试用密码回答
      const answers = prompts.map(() => cfg.password || "");
      finish(answers);
    };
    client.on("keyboard-interactive", onKeyboard);
    client.once("ready", onReady);
    client.once("error", onError);
    client.once("close", onClose);
    try {
      client.connect(cfg);
    } catch (err) {
      onError(err);
    }
  });
}

/**
 * 测试 SSH 连接（并顺便执行 uname 获取远端信息）
 * @param {string | any} hostOrCreds 主机 ID 或凭据对象
 * @param {number} [timeoutMs]
 */
export async function testHostConnection(hostOrCreds, timeoutMs = 10000) {
  const started = Date.now();
  let creds;
  try {
    creds = typeof hostOrCreds === "string" ? getHostConnectionConfig(hostOrCreds) : hostOrCreds;
  } catch (err) {
    return { ok: false, error: describeSshError(err), latencyMs: Date.now() - started };
  }
  let client;
  try {
    client = await connectSsh(creds, timeoutMs);
    const latencyMs = Date.now() - started;
    let banner = "";
    try {
      const r = await execSshCommand(client, "uname -sr 2>/dev/null || echo unknown", 4000);
      banner = typeof r?.stdout === "string" ? r.stdout : "";
    } catch {
      banner = "";
    }
    return {
      ok: true,
      latencyMs,
      serverInfo: banner.trim().split("\n")[0] || undefined,
      fingerprint: undefined,
    };
  } catch (err) {
    return { ok: false, error: describeSshError(err), latencyMs: Date.now() - started };
  } finally {
    if (client) {
      try {
        client.end();
      } catch {
        /* ignore */
      }
    }
  }
}

/**
 * 在已连接的 Client 上执行命令并收集完整输出
 * @param {any} client
 * @param {string} command
 * @param {number} [timeoutMs]
 * @param {{ cwd?: string, env?: Record<string,string>, maxBytes?: number }} [options]
 */
export function execSshCommand(client, command, timeoutMs = 15000, options = {}) {
  return new Promise((resolve, reject) => {
    /** @type {any} */
    const opts = {};
    if (options.cwd) opts.cwd = options.cwd;
    if (!client || typeof client.exec !== "function") {
      return reject(new Error("SSH 连接不可用"));
    }
    // 注意：ssh2 的 Client 在同一连接上可以并发发起多个 exec 通道，但 Channel 不支持在单个 exec 请求的
    // 回调返回前复用同一个回调以外的状态；这里为每次调用独立注册即可。真正需要注意的是：
    // 某些服务器在并发 exec 时可能串行处理，因此超时时间应足够宽松。
    try {
      client.exec(command, opts, (err, stream) => {
      if (err) return reject(err);
      // 立即关闭通道的标准输入（发送 EOF）：部分命令（如无参数的 `node`、`cat`）会读取 stdin，
      // 若不发送 EOF 会一直阻塞直到超时。
      try {
        stream.end();
      } catch {
        /* ignore */
      }
      let stdout = "";
      let stderr = "";
      const max = options.maxBytes || 2 * 1024 * 1024;
      let done = false;
      const timer = setTimeout(() => {
        if (done) return;
        done = true;
        try {
          stream.close();
        } catch {
          /* ignore */
        }
        reject(new Error("命令执行超时"));
      }, timeoutMs);
      stream.on("data", (d) => {
        if (stdout.length < max) stdout += d.toString("utf8");
      });
      stream.stderr.on("data", (d) => {
        if (stderr.length < max) stderr += d.toString("utf8");
      });
      stream.on("close", (code) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve({ code: typeof code === "number" ? code : 0, stdout, stderr });
      });
      stream.on("error", (e) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        reject(e);
      });
      });
    } catch (e) {
      reject(e);
    }
  });
}

/**
 * 建立一次性连接执行回调
 * @template T
 * @param {string | any} hostOrCreds
 * @param {(client: any) => Promise<T>} fn
 * @param {number} [timeoutMs]
 * @returns {Promise<T>}
 */
export async function withSsh(hostOrCreds, fn, timeoutMs = 15000) {
  const creds = typeof hostOrCreds === "string" ? getHostConnectionConfig(hostOrCreds) : hostOrCreds;
  const client = await connectSsh(creds, timeoutMs);
  try {
    return await fn(client);
  } finally {
    try {
      client.end();
    } catch {
      /* ignore */
    }
  }
}
