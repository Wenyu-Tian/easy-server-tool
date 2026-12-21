#!/usr/bin/env node
/**
 * NEBULA 端口转发（local -L / remote -R / dynamic SOCKS5 -D）端到端验证脚本
 *
 * 用法：
 *   node scripts/verify-forward.mjs
 *   node scripts/verify-forward.mjs --no-start --base-url http://127.0.0.1:3196
 *   node scripts/verify-forward.mjs --bin /tmp/nebula-p --port 3196 --data-dir /tmp/nebula-p-data
 *
 * 默认行为：构建产物 /tmp/nebula-p 存在时使用它，否则使用 NEBULA_BIN 或 go build 到临时目录；
 * 以全新 DATA_DIR 启动服务，创建 127.0.0.1 SSH 主机（ubuntu + ~/.ssh/id_ed25519），
 * 起本地 HTTP echo 服务（18082 双栈 + 18085），验证：
 *   - 参数校验（端口 0/70000、hostId 不存在、dynamic 忽略 target、名称超长等）
 *   - local -L 转发、状态统计、停止后端口释放
 *   - dynamic -D SOCKS5（IPv4 / 域名 / IPv6 / 拒绝非无认证方法）
 *   - remote -R 转发（SSH 主机 127.0.0.1 监听 18084 → 本地 18085）
 *   - 端口冲突、EADDRINUSE、sshd 拒绝远程监听、SSH 认证失败的中文错误
 *   - 编辑运行中规则自动重启、删除运行中规则释放端口、restart
 *   - autoStart 规则在服务重启后自动启动
 *   - 审计事件（forward / connect / disconnect / error）
 * 全部使用 Node 内置模块（node:net / node:http / node:child_process）。
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

/* ------------------------------ 参数 ------------------------------ */
function parseArgs(argv) {
  const o = {
    port: Number(process.env.VERIFY_FORWARD_PORT || 3196),
    dataDir: process.env.VERIFY_FORWARD_DATA_DIR || "/tmp/nebula-p-data",
    bin: process.env.NEBULA_BIN || "/tmp/nebula-p",
    noStart: false,
    baseUrl: "",
  };
  for (const a of argv) {
    if (a === "--no-start") o.noStart = true;
    else if (a.startsWith("--port=")) o.port = Number(a.slice(7));
    else if (a.startsWith("--data-dir=")) o.dataDir = a.slice(11);
    else if (a.startsWith("--bin=")) o.bin = a.slice(6);
    else if (a.startsWith("--base-url=")) o.baseUrl = a.slice(11);
  }
  if (!o.baseUrl) o.baseUrl = `http://127.0.0.1:${o.port}`;
  o.baseUrl = o.baseUrl.replace(/\/+$/, "");
  return o;
}
const opts = parseArgs(process.argv.slice(2));

/* ------------------------------ 报告 ------------------------------ */
const results = [];
function record(name, ok, detail = "") {
  results.push({ name, ok, detail });
  console.log(`  ${ok ? "✓ PASS" : "✗ FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
}
async function check(name, fn) {
  try {
    const detail = await fn();
    record(name, true, typeof detail === "string" ? detail : "");
    return true;
  } catch (err) {
    record(name, false, err instanceof Error ? err.message : String(err));
    return false;
  }
}
function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ------------------------------ HTTP helpers ------------------------------ */
function httpRequest(url, { method = "GET", headers = {}, body, timeoutMs = 20000 } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const payload = body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body);
    const h = { ...headers };
    if (payload !== undefined && !h["Content-Type"]) h["Content-Type"] = "application/json";
    if (payload !== undefined) h["Content-Length"] = Buffer.byteLength(payload);
    const req = http.request(
      { hostname: u.hostname, port: u.port || 80, path: u.pathname + u.search, method, headers: { Connection: "close", ...h }, agent: false, timeout: timeoutMs },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let data = null;
          try {
            data = JSON.parse(text);
          } catch {
            data = null;
          }
          resolve({ status: res.statusCode, headers: res.headers, text, data });
        });
      },
    );
    req.on("timeout", () => req.destroy(new Error("请求超时")));
    req.on("error", reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

async function api(method, p, body, extra = {}) {
  const res = await httpRequest(`${opts.baseUrl}${p}`, { method, body, ...extra });
  return res;
}

async function httpGetOk(url, timeoutMs = 8000) {
  const res = await httpRequest(url, { timeoutMs });
  return res;
}

function tcpConnect(port, host = "127.0.0.1", timeoutMs = 1500) {
  return new Promise((resolve, reject) => {
    const s = net.connect({ host, port });
    const timer = setTimeout(() => {
      s.destroy();
      reject(new Error("连接超时"));
    }, timeoutMs);
    s.once("connect", () => {
      clearTimeout(timer);
      s.end();
      resolve(true);
    });
    s.once("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}
async function expectPortRefused(port, host = "127.0.0.1") {
  try {
    await tcpConnect(port, host, 1500);
  } catch {
    return true;
  }
  throw new Error(`端口 ${host}:${port} 仍可连接（预期已关闭）`);
}
async function waitPort(port, host = "127.0.0.1", timeoutMs = 8000) {
  const end = Date.now() + timeoutMs;
  let last;
  while (Date.now() < end) {
    try {
      await tcpConnect(port, host, 500);
      return true;
    } catch (e) {
      last = e;
      await sleep(150);
    }
  }
  throw last || new Error(`端口 ${host}:${port} 未就绪`);
}

/* ------------------------------ echo servers ------------------------------ */
function startEchoServer(port, host = "::") {
  return new Promise((resolve, reject) => {
    const srv = http.createServer((req, res) => {
      const body = `nebula-echo-ok ${req.method} ${req.url} via-port-${port}`;
      res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8", Connection: "close", "Content-Length": Buffer.byteLength(body) });
      res.end(body);
    });
    srv.once("error", reject);
    srv.listen({ port, host, ipv6Only: false }, () => resolve(srv));
  });
}

/* ------------------------------ SOCKS5 ------------------------------ */
function socks5HandshakeAndGet(socksPort, atyp, destHost, destPort, httpPath = "/socks") {
  return new Promise((resolve, reject) => {
    const sock = net.connect({ host: "127.0.0.1", port: socksPort });
    let buf = Buffer.alloc(0);
    let stage = "greeting";
    const timer = setTimeout(() => {
      sock.destroy();
      reject(new Error("SOCKS5 测试超时"));
    }, 10000);
    const finish = (err, val) => {
      clearTimeout(timer);
      sock.destroy();
      if (err) reject(err);
      else resolve(val);
    };
    sock.on("error", (e) => finish(e));
    sock.on("connect", () => {
      sock.write(Buffer.from([0x05, 0x01, 0x00]));
    });
    sock.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (stage === "greeting") {
        if (buf.length < 2) return;
        if (buf[0] !== 0x05 || buf[1] !== 0x00) return finish(new Error(`SOCKS5 协商失败: ${buf.subarray(0, 2).toString("hex")}`));
        buf = buf.subarray(2);
        stage = "connect";
        const req = [0x05, 0x01, 0x00];
        if (atyp === 0x01) {
          req.push(0x01, ...destHost.split(".").map(Number));
        } else if (atyp === 0x03) {
          const d = Buffer.from(destHost, "utf8");
          req.push(0x03, d.length, ...d);
        } else if (atyp === 0x04) {
          // 仅支持简单 IPv6 文本（如 ::1）使用 net.isIP 校验后展开
          const parts = expandIPv6(destHost);
          req.push(0x04, ...parts);
        } else {
          return finish(new Error("unsupported atyp"));
        }
        req.push((destPort >> 8) & 0xff, destPort & 0xff);
        sock.write(Buffer.from(req));
      } else if (stage === "connect") {
        if (buf.length < 10) return;
        if (buf[0] !== 0x05) return finish(new Error("SOCKS5 回复版本错误"));
        if (buf[1] !== 0x00) return finish(new Error(`SOCKS5 CONNECT 失败 rep=0x${buf[1].toString(16)}`));
        buf = buf.subarray(10);
        stage === "connect" && (stage = "http");
        stage = "http";
        sock.write(
          Buffer.from(`GET ${httpPath} HTTP/1.1\r\nHost: ${destHost}:${destPort}\r\nConnection: close\r\n\r\n`, "utf8"),
        );
        checkHttp();
      } else {
        checkHttp();
      }
    });
    function checkHttp() {
      const text = buf.toString("utf8");
      if (text.includes("nebula-echo-ok")) {
        finish(null, text);
      }
    }
  });
}

function expandIPv6(addr) {
  // 支持 "::1" 与完整 8 段
  let full = addr;
  if (addr.includes("::")) {
    const [l, r] = addr.split("::");
    const lp = l ? l.split(":") : [];
    const rp = r ? r.split(":") : [];
    const zeros = new Array(8 - lp.length - rp.length).fill("0");
    full = [...lp, ...zeros, ...rp].join(":");
  }
  const parts = full.split(":");
  assert(parts.length === 8, `IPv6 地址无效: ${addr}`);
  const out = [];
  for (const p of parts) {
    const n = parseInt(p, 16);
    out.push((n >> 8) & 0xff, n & 0xff);
  }
  return out;
}

function socks5MethodRejected(socksPort) {
  return new Promise((resolve, reject) => {
    const sock = net.connect({ host: "127.0.0.1", port: socksPort });
    let buf = Buffer.alloc(0);
    const timer = setTimeout(() => {
      sock.destroy();
      reject(new Error("SOCKS5 协商测试超时"));
    }, 6000);
    sock.on("connect", () => sock.write(Buffer.from([0x05, 0x01, 0x02]))); // username/password method only
    sock.on("data", (c) => {
      buf = Buffer.concat([buf, c]);
      if (buf.length < 2) return;
      clearTimeout(timer);
      sock.destroy();
      if (buf[0] === 0x05 && buf[1] === 0xff) resolve(true);
      else reject(new Error(`预期拒绝 0xff，实际 ${buf.subarray(0, 2).toString("hex")}`));
    });
    sock.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    sock.on("close", () => {
      if (buf.length === 0) {
        clearTimeout(timer);
        reject(new Error("连接被直接关闭且无回复"));
      }
    });
  });
}

function socks5ConnectReply(socksPort, atyp, destHost, destPort) {
  return new Promise((resolve, reject) => {
    const sock = net.connect({ host: "127.0.0.1", port: socksPort });
    let buf = Buffer.alloc(0);
    let stage = "greeting";
    const timer = setTimeout(() => {
      sock.destroy();
      reject(new Error("SOCKS5 测试超时"));
    }, 10000);
    const done = (err, val) => {
      clearTimeout(timer);
      sock.destroy();
      if (err) reject(err);
      else resolve(val);
    };
    sock.on("error", (e) => done(e));
    sock.on("connect", () => sock.write(Buffer.from([0x05, 0x01, 0x00])));
    sock.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (stage === "greeting") {
        if (buf.length < 2) return;
        if (buf[0] !== 0x05 || buf[1] !== 0x00) return done(new Error("SOCKS5 协商失败"));
        buf = buf.subarray(2);
        stage = "connect";
        const req = [0x05, 0x01, 0x00];
        if (atyp === 0x01) req.push(0x01, ...destHost.split(".").map(Number));
        else if (atyp === 0x03) {
          const d = Buffer.from(destHost, "utf8");
          req.push(0x03, d.length, ...d);
        } else if (atyp === 0x04) req.push(0x04, ...expandIPv6(destHost));
        else req.push(atyp);
        req.push((destPort >> 8) & 0xff, destPort & 0xff);
        sock.write(Buffer.from(req));
      } else if (stage === "connect") {
        if (buf.length < 10) return;
        done(null, { ver: buf[0], rep: buf[1] });
      }
    });
  });
}

/* ------------------------------ 服务进程 ------------------------------ */
let serverProc = null;
let serverLog = "";
function startServer() {
  return new Promise((resolve, reject) => {
    const logPath = path.join(opts.dataDir, "server.log");
    fs.mkdirSync(opts.dataDir, { recursive: true });
    const out = fs.openSync(logPath, "a");
    const proc = spawn(opts.bin, [], {
      env: { ...process.env, DATA_DIR: opts.dataDir, PORT: String(opts.port), HOST: "127.0.0.1", NEBULA_AUTH_DISABLED: "1" },
      stdio: ["ignore", out, out],
    });
    serverProc = proc;
    proc.once("exit", (code, sig) => {
      if (serverProc === proc) serverProc = null;
      try {
        serverLog = fs.readFileSync(logPath, "utf8").slice(-2000);
      } catch {}
      void code;
      void sig;
    });
    proc.once("error", reject);
    (async () => {
      const end = Date.now() + 15000;
      while (Date.now() < end) {
        if (proc.exitCode !== null) return reject(new Error(`服务进程提前退出 (code=${proc.exitCode})`));
        try {
          const res = await httpRequest(`${opts.baseUrl}/api/health`, { timeoutMs: 1000 });
          if (res.status === 200) return resolve(proc);
        } catch {}
        await sleep(150);
      }
      reject(new Error("等待服务启动超时"));
    })();
  });
}
async function stopServer() {
  if (!serverProc) return;
  const proc = serverProc;
  serverProc = null;
  await new Promise((resolve) => {
    const t = setTimeout(() => {
      try {
        proc.kill("SIGKILL");
      } catch {}
      resolve();
    }, 5000);
    proc.once("exit", () => {
      clearTimeout(t);
      resolve();
    });
    try {
      proc.kill("SIGTERM");
    } catch {
      clearTimeout(t);
      resolve();
    }
  });
}

/* ------------------------------ 主流程 ------------------------------ */
const createdRules = [];
const createdHosts = [];
let echo82 = null;
let echo85 = null;
let extraListener = null;
let failed = false;

async function cleanup() {
  for (const id of [...createdRules].reverse()) {
    try {
      await httpRequest(`${opts.baseUrl}/api/forward/rules/${encodeURIComponent(id)}`, { method: "DELETE", timeoutMs: 3000 });
    } catch {}
  }
  for (const id of [...createdHosts].reverse()) {
    try {
      await httpRequest(`${opts.baseUrl}/api/hosts/${encodeURIComponent(id)}`, { method: "DELETE", timeoutMs: 3000 });
    } catch {}
  }
  for (const s of [echo82, echo85]) {
    if (s) {
      try {
        s.close();
        s.closeAllConnections?.();
      } catch {}
    }
  }
  if (extraListener) {
    try {
      extraListener.close();
    } catch {}
  }
  if (!opts.noStart) {
    await stopServer();
    try {
      const logPath = path.join(opts.dataDir, "server.log");
      if (fs.existsSync(logPath)) {
        const log = fs.readFileSync(logPath, "utf8");
        if (log.includes("DATA RACE")) record("服务运行时数据竞争（-race 日志）", false, "server.log 中发现 DATA RACE");
        else if (log.includes("panic:")) record("服务进程 panic 检查", false, "server.log 中发现 panic");
      }
    } catch {}
    try {
      fs.rmSync(opts.dataDir, { recursive: true, force: true });
    } catch {}
  }
}
process.on("SIGINT", async () => {
  await cleanup();
  process.exit(130);
});

async function main() {
  console.log("== NEBULA 端口转发验证 ==");
  console.log(`base=${opts.baseUrl} bin=${opts.bin} dataDir=${opts.dataDir}`);

  // 0. 准备 / 启动服务
  if (!opts.noStart) {
    try {
      fs.rmSync(opts.dataDir, { recursive: true, force: true });
    } catch {}
    if (!fs.existsSync(opts.bin)) {
      throw new Error(`未找到二进制 ${opts.bin}，请先 go build -o ${opts.bin} ./cmd/nebula`);
    }
    await startServer();
  } else {
    const h = await httpRequest(`${opts.baseUrl}/api/health`, { timeoutMs: 3000 });
    assert(h.status === 200, "目标服务不可用");
  }

  // 1. 本地 echo 服务
  echo82 = await startEchoServer(18082, "::");
  echo85 = await startEchoServer(18085, "127.0.0.1");
  const echoRes = await httpGetOk("http://127.0.0.1:18082/ping");
  assert(echoRes.status === 200 && echoRes.text.includes("nebula-echo-ok"), "echo 服务未就绪");

  // 2. 创建 SSH 主机
  let hostId = "";
  await check("创建本机 SSH 主机（ubuntu + id_ed25519）", async () => {
    const keyPath = path.join(os.homedir(), ".ssh", "id_ed25519");
    const privateKey = fs.readFileSync(keyPath, "utf8");
    const res = await api("POST", "/api/hosts", {
      name: "forward-verify-ssh",
      host: "127.0.0.1",
      port: 22,
      username: "ubuntu",
      authType: "privateKey",
      privateKey,
    });
    assert(res.status === 201 && res.data?.host?.id, `创建主机失败: ${res.status} ${res.text}`);
    hostId = res.data.host.id;
    createdHosts.push(hostId);
    const t = await api("POST", `/api/hosts/${hostId}/test`);
    assert(t.status === 200 && t.data?.result?.ok !== false && (t.data?.ok !== false), `SSH 测试失败: ${t.text}`);
    return hostId;
  });
  assert(hostId, "主机创建失败，终止测试");

  // 3. 校验错误场景
  await check("规则校验：缺少主机 / 不存在 hostId / 端口 0 / 端口 70000 / 非法类型 / 名称超长 → 400 中文错误", async () => {
    const cases = [
      [{ name: "a", type: "local", listenPort: 18081, targetPort: 18082 }, "主机"],
      [{ name: "a", type: "local", hostId: "host_doesnotexist", listenPort: 18081, targetPort: 18082 }, "主机"],
      [{ name: "a", type: "local", hostId, listenPort: 0, targetPort: 18082 }, "端口"],
      [{ name: "a", type: "local", hostId, listenPort: 70000, targetPort: 18082 }, "端口"],
      [{ name: "a", type: "local", hostId, listenPort: 18081, targetPort: 70000 }, "端口"],
      [{ name: "a", type: "bogus", hostId, listenPort: 18081, targetPort: 18082 }, "类型"],
      [{ name: "x".repeat(61), type: "local", hostId, listenPort: 18081, targetPort: 18082 }, "60"],
      [{ name: "a", type: "local", hostId, listenPort: 18081, targetPort: 18082, listenHost: "bad host" }, "监听地址"],
    ];
    for (const [body, expect] of cases) {
      const res = await api("POST", "/api/forward/rules", body);
      assert(res.status === 400, `预期 400，实际 ${res.status}: ${res.text}`);
      assert(res.data && typeof res.data.error === "string" && res.data.error.includes(expect), `错误信息不含「${expect}」: ${res.text}`);
      assert(!/not implemented/i.test(res.text), "返回 not implemented");
    }
    return `${cases.length} 个校验用例`;
  });

  await check("动态规则忽略 target 字段（dynamic 无需 target）", async () => {
    const res = await api("POST", "/api/forward/rules", {
      name: "dynamic-ignore-target",
      type: "dynamic",
      hostId,
      listenHost: "127.0.0.1",
      listenPort: 18089,
      targetHost: "10.0.0.1",
      targetPort: 9999,
    });
    assert(res.status === 201, `预期 201，实际 ${res.status}: ${res.text}`);
    createdRules.push(res.data.rule.id);
    assert(res.data.rule.targetHost === undefined, "dynamic 规则不应包含 targetHost");
    assert(res.data.rule.targetPort === undefined, "dynamic 规则不应包含 targetPort");
    assert(res.data.rule.enabled === true, "enabled 默认应为 true");
    assert(res.data.rule.listenHost === "127.0.0.1", "listenHost 默认应为 127.0.0.1");
    const del = await api("DELETE", `/api/forward/rules/${res.data.rule.id}`);
    assert(del.status === 200 && del.data?.ok === true, "删除失败");
    return res.data.rule.id;
  });

  await check("不存在规则 GET/PATCH/start/stop/restart/DELETE → 404", async () => {
    const id = "fwd_0000000000000000";
    for (const [m, p, b] of [
      ["GET", `/api/forward/rules/${id}`],
      ["PATCH", `/api/forward/rules/${id}`, { name: "x" }],
      ["POST", `/api/forward/rules/${id}/start`],
      ["POST", `/api/forward/rules/${id}/stop`],
      ["POST", `/api/forward/rules/${id}/restart`],
      ["DELETE", `/api/forward/rules/${id}`],
    ]) {
      const res = await api(m, p, b);
      assert(res.status === 404, `${m} ${p} 预期 404，实际 ${res.status}: ${res.text}`);
      assert(res.data?.error, "缺少 error");
    }
    return "6 个接口";
  });

  // 4. local -L
  let localRuleId = "";
  await check("local -L：创建规则 127.0.0.1:18081 → 127.0.0.1:18082", async () => {
    const res = await api("POST", "/api/forward/rules", {
      name: "verify-local",
      type: "local",
      hostId,
      listenHost: "127.0.0.1",
      listenPort: 18081,
      targetHost: "127.0.0.1",
      targetPort: 18082,
    });
    assert(res.status === 201, `创建失败: ${res.status} ${res.text}`);
    localRuleId = res.data.rule.id;
    createdRules.push(localRuleId);
    assert(res.data.rule.id.startsWith("fwd_") && res.data.rule.id.length === 20, `ID 格式错误: ${res.data.rule.id}`);
    assert(res.data.rule.status === "stopped", `新建规则状态应为 stopped，实际 ${res.data.rule.status}`);
    return localRuleId;
  });

  if (localRuleId) {
    await check("local -L：start 后 running / sshConnected，curl 127.0.0.1:18081 成功", async () => {
      const st = await api("POST", `/api/forward/rules/${localRuleId}/start`);
      assert(st.status === 200, `start 失败: ${st.status} ${st.text}`);
      assert(st.data.status?.status === "running" && st.data.status?.running === true, `状态非 running: ${st.text}`);
      assert(st.data.status?.sshConnected === true, "sshConnected 应为 true");
      assert(st.data.rule?.status === "running", "rule.status 应为 running");
      const res = await httpGetOk("http://127.0.0.1:18081/hello");
      assert(res.status === 200 && res.text.includes("nebula-echo-ok") && res.text.includes("/hello"), `转发请求失败: ${res.status} ${res.text.slice(0, 120)}`);
      return res.text;
    });

    await check("local -L：/api/forward/status 显示 running、connectionCount≥1、bytes 增长", async () => {
      await sleep(300);
      const res = await api("GET", "/api/forward/status");
      assert(res.status === 200, `status 失败: ${res.status}`);
      assert(Array.isArray(res.data.statuses) && Array.isArray(res.data.rules) && res.data.generatedAt, "响应字段缺失");
      const r = res.data.rules.find((x) => x.id === localRuleId);
      const s = res.data.statuses.find((x) => x.id === localRuleId);
      assert(r, "rules 中缺少规则");
      assert(s, "statuses 中缺少规则");
      assert(r.status === "running" && r.running === true, `状态非 running: ${JSON.stringify(r)}`);
      assert(r.connectionCount >= 1, `connectionCount=${r.connectionCount}`);
      assert(r.bytesIn > 0 && r.bytesOut > 0, `bytesIn=${r.bytesIn} bytesOut=${r.bytesOut}`);
      assert(r.startedAt, "缺少 startedAt");
      assert(s.connectionCount >= 1 && s.bytesIn > 0, "statuses 统计未同步");
      return `connections=${r.connectionCount} in=${r.bytesIn} out=${r.bytesOut}`;
    });

    await check("local -L：规则端口冲突 → 400 中文错误 + status=error", async () => {
      const c = await api("POST", "/api/forward/rules", {
        name: "verify-local-conflict",
        type: "local",
        hostId,
        listenPort: 18081,
        targetPort: 18082,
      });
      assert(c.status === 201, `创建冲突规则失败: ${c.text}`);
      const cid = c.data.rule.id;
      createdRules.push(cid);
      const st = await api("POST", `/api/forward/rules/${cid}/start`);
      assert(st.status === 400, `预期 400，实际 ${st.status}: ${st.text}`);
      assert(st.data.error && st.data.error.includes("占用"), `错误不含「占用」: ${st.text}`);
      assert(st.data.status?.status === "error", `status 应为 error: ${st.text}`);
      assert(st.data.rule?.status === "error" && st.data.rule?.error, `rule 应带 error: ${st.text}`);
      const g = await api("GET", `/api/forward/rules/${cid}`);
      assert(g.data.rule.status === "error" && g.data.rule.error.includes("占用"), "GET 未保留 error 状态");
      const del = await api("DELETE", `/api/forward/rules/${cid}`);
      assert(del.status === 200, "删除冲突规则失败");
      return st.data.error;
    });

    await check("local -L：OS 端口被占用（EADDRINUSE）→ 400 中文错误", async () => {
      extraListener = net.createServer();
      await new Promise((resolve, reject) => {
        extraListener.once("error", reject);
        extraListener.listen(18086, "127.0.0.1", resolve);
      });
      const c = await api("POST", "/api/forward/rules", {
        name: "verify-eaddrinuse",
        type: "local",
        hostId,
        listenPort: 18086,
        targetPort: 18082,
      });
      assert(c.status === 201, `创建失败: ${c.text}`);
      const cid = c.data.rule.id;
      createdRules.push(cid);
      const st = await api("POST", `/api/forward/rules/${cid}/start`);
      assert(st.status === 400, `预期 400，实际 ${st.status}: ${st.text}`);
      assert(st.data.error && st.data.error.includes("已被占用"), `错误不含「已被占用」: ${st.text}`);
      assert(st.data.status?.status === "error", "status 应为 error");
      // 清理：删除规则并释放占用
      await api("DELETE", `/api/forward/rules/${cid}`);
      await new Promise((r) => extraListener.close(r));
      extraListener = null;
      return st.data.error;
    });

    await check("local -L：编辑运行中规则自动停止并按新配置重启", async () => {
      const p = await api("PATCH", `/api/forward/rules/${localRuleId}`, { name: "verify-local-renamed", notes: "edited" });
      assert(p.status === 200, `PATCH 失败: ${p.status} ${p.text}`);
      assert(p.data.rule.name === "verify-local-renamed", "名称未更新");
      assert(p.data.rule.status === "running", `编辑后应自动重启为 running，实际 ${p.data.rule.status} ${p.data.rule.error || ""}`);
      assert(p.data.rule.listenPort === 18081 && p.data.rule.targetPort === 18082, "部分更新丢失字段");
      const res = await httpGetOk("http://127.0.0.1:18081/after-edit");
      assert(res.status === 200 && res.text.includes("/after-edit"), "重启后转发不可用");
      return "running after PATCH";
    });

    await check("local -L：stop 后连接被拒绝、状态 stopped", async () => {
      const st = await api("POST", `/api/forward/rules/${localRuleId}/stop`);
      assert(st.status === 200, `stop 失败: ${st.text}`);
      assert(st.data.status?.status === "stopped" && st.data.status?.running === false, `状态非 stopped: ${st.text}`);
      assert(st.data.rule?.status === "stopped", "rule.status 非 stopped");
      await expectPortRefused(18081);
      const g = await api("GET", `/api/forward/rules/${localRuleId}`);
      assert(g.data.rule.status === "stopped" && g.data.rule.connectionCount === 0, "停止后状态/计数未重置");
      return "stopped";
    });

    await check("local -L：restart 接口使规则恢复运行", async () => {
      const st = await api("POST", `/api/forward/rules/${localRuleId}/restart`);
      assert(st.status === 200 && st.data.status?.status === "running", `restart 失败: ${st.text}`);
      const res = await httpGetOk("http://127.0.0.1:18081/restarted");
      assert(res.status === 200 && res.text.includes("/restarted"), "restart 后不可用");
      return "running";
    });

    await check("local -L：删除运行中的规则会停止并释放端口 → {ok:true,id}", async () => {
      assert(await tcpConnect(18081), "删除前端口应可连接");
      const del = await api("DELETE", `/api/forward/rules/${localRuleId}`);
      assert(del.status === 200 && del.data?.ok === true && del.data?.id === localRuleId, `删除失败: ${del.text}`);
      await expectPortRefused(18081);
      const g = await api("GET", `/api/forward/rules/${localRuleId}`);
      assert(g.status === 404, "删除后仍可获取规则");
      createdRules.splice(createdRules.indexOf(localRuleId), 1);
      return "port released";
    });
  }

  // 5. dynamic -D (SOCKS5)
  let dynamicRuleId = "";
  await check("dynamic -D：创建 127.0.0.1:18083 并启动", async () => {
    const c = await api("POST", "/api/forward/rules", {
      name: "verify-dynamic",
      type: "dynamic",
      hostId,
      listenHost: "127.0.0.1",
      listenPort: 18083,
    });
    assert(c.status === 201, `创建失败: ${c.text}`);
    dynamicRuleId = c.data.rule.id;
    createdRules.push(dynamicRuleId);
    const st = await api("POST", `/api/forward/rules/${dynamicRuleId}/start`);
    assert(st.status === 200 && st.data.status?.status === "running", `start 失败: ${st.text}`);
    return dynamicRuleId;
  });
  if (dynamicRuleId) {
    await check("dynamic -D：SOCKS5 无认证协商 + CONNECT IPv4 127.0.0.1:18082 + HTTP GET 成功", async () => {
      const text = await socks5HandshakeAndGet(18083, 0x01, "127.0.0.1", 18082, "/socks-ipv4");
      assert(text.includes("nebula-echo-ok") && text.includes("/socks-ipv4"), `响应异常: ${text.slice(0, 120)}`);
      return "IPv4 CONNECT OK";
    });
    await check("dynamic -D：SOCKS5 CONNECT 域名（ATYP 0x03）127.0.0.1:18082 成功", async () => {
      const text = await socks5HandshakeAndGet(18083, 0x03, "127.0.0.1", 18082, "/socks-domain");
      assert(text.includes("nebula-echo-ok") && text.includes("/socks-domain"), `响应异常: ${text.slice(0, 120)}`);
      return "domain CONNECT OK";
    });
    await check("dynamic -D：SOCKS5 CONNECT IPv6（ATYP 0x04）::1:18082 成功", async () => {
      let ipv6Ok = false;
      try {
        await tcpConnect(18082, "::1", 1000);
        ipv6Ok = true;
      } catch {
        ipv6Ok = false;
      }
      if (!ipv6Ok) {
        // 本机无 IPv6 回环：仍验证 ATYP 0x04 被正确解析（应返回 CONNECT 失败 0x05，而非 0x08 不支持地址类型）
        const rep = await socks5ConnectReply(18083, 0x04, "::1", 18082);
        assert(rep.ver === 0x05 && rep.rep === 0x05, `IPv6 ATYP 解析异常: rep=0x${rep.rep.toString(16)}`);
        return "skip（本机 IPv6 回环不可用，已验证 ATYP 0x04 解析并返回 0x05）";
      }
      const text = await socks5HandshakeAndGet(18083, 0x04, "::1", 18082, "/socks-ipv6");
      assert(text.includes("nebula-echo-ok") && text.includes("/socks-ipv6"), `响应异常: ${text.slice(0, 120)}`);
      return "IPv6 CONNECT OK";
    });
    await check("dynamic -D：拒绝非无认证方法（仅提供 0x02 → 0xff）", async () => {
      await socks5MethodRejected(18083);
      return "rejected";
    });
    await check("dynamic -D：状态显示 running、connectionCount≥1、bytes 增长", async () => {
      await sleep(250);
      const res = await api("GET", "/api/forward/status");
      const r = res.data.rules.find((x) => x.id === dynamicRuleId);
      assert(r && r.status === "running", `状态异常: ${JSON.stringify(r)}`);
      assert(r.connectionCount >= 1, `connectionCount=${r.connectionCount}`);
      assert(r.bytesIn > 0 && r.bytesOut > 0, `bytesIn=${r.bytesIn} bytesOut=${r.bytesOut}`);
      return `connections=${r.connectionCount} in=${r.bytesIn} out=${r.bytesOut}`;
    });
    await check("dynamic -D：stop 后 18083 连接被拒绝", async () => {
      const st = await api("POST", `/api/forward/rules/${dynamicRuleId}/stop`);
      assert(st.status === 200 && st.data.status?.status === "stopped", `stop 失败: ${st.text}`);
      await expectPortRefused(18083);
      await api("DELETE", `/api/forward/rules/${dynamicRuleId}`);
      createdRules.splice(createdRules.indexOf(dynamicRuleId), 1);
      return "stopped";
    });
  }

  // 6. remote -R
  let remoteRuleId = "";
  await check("remote -R：创建 127.0.0.1:18084 → 127.0.0.1:18085 并启动", async () => {
    const c = await api("POST", "/api/forward/rules", {
      name: "verify-remote",
      type: "remote",
      hostId,
      listenHost: "127.0.0.1",
      listenPort: 18084,
      targetHost: "127.0.0.1",
      targetPort: 18085,
    });
    assert(c.status === 201, `创建失败: ${c.text}`);
    remoteRuleId = c.data.rule.id;
    createdRules.push(remoteRuleId);
    const st = await api("POST", `/api/forward/rules/${remoteRuleId}/start`);
    assert(st.status === 200 && st.data.status?.status === "running", `start 失败: ${st.text}`);
    return remoteRuleId;
  });
  if (remoteRuleId) {
    await check("remote -R：curl 127.0.0.1:18084 经 SSH 转发到 18085 成功", async () => {
      const res = await httpGetOk("http://127.0.0.1:18084/remote-forward");
      assert(res.status === 200 && res.text.includes("nebula-echo-ok") && res.text.includes("via-port-18085"), `响应异常: ${res.status} ${res.text.slice(0, 120)}`);
      return res.text;
    });
    await check("remote -R：状态 running、connectionCount≥1、bytes 增长", async () => {
      await sleep(250);
      const res = await api("GET", "/api/forward/status");
      const r = res.data.rules.find((x) => x.id === remoteRuleId);
      assert(r && r.status === "running" && r.sshConnected === true, `状态异常: ${JSON.stringify(r)}`);
      assert(r.connectionCount >= 1, `connectionCount=${r.connectionCount}`);
      assert(r.bytesIn > 0 && r.bytesOut > 0, `bytesIn=${r.bytesIn} bytesOut=${r.bytesOut}`);
      return `connections=${r.connectionCount} in=${r.bytesIn} out=${r.bytesOut}`;
    });
    await check("remote -R：stop 后 18084 关闭", async () => {
      const st = await api("POST", `/api/forward/rules/${remoteRuleId}/stop`);
      assert(st.status === 200 && st.data.status?.status === "stopped", `stop 失败: ${st.text}`);
      await expectPortRefused(18084);
      await api("DELETE", `/api/forward/rules/${remoteRuleId}`);
      createdRules.splice(createdRules.indexOf(remoteRuleId), 1);
      return "stopped";
    });
  }

  await check("remote -R：远程端口被占用时 sshd 拒绝 → 400 中文原因", async () => {
    extraListener = net.createServer();
    await new Promise((resolve, reject) => {
      extraListener.once("error", reject);
      extraListener.listen(18088, "127.0.0.1", resolve);
    });
    const c = await api("POST", "/api/forward/rules", {
      name: "verify-remote-denied",
      type: "remote",
      hostId,
      listenHost: "127.0.0.1",
      listenPort: 18088,
      targetHost: "127.0.0.1",
      targetPort: 18085,
    });
    assert(c.status === 201, `创建失败: ${c.text}`);
    const rid = c.data.rule.id;
    createdRules.push(rid);
    const st = await api("POST", `/api/forward/rules/${rid}/start`);
    assert(st.status === 400, `预期 400，实际 ${st.status}: ${st.text}`);
    assert(st.data.error && (st.data.error.includes("远程主机拒绝监听") || st.data.error.includes("远程端口转发")), `错误不够友好: ${st.text}`);
    assert(st.data.status?.status === "error" && st.data.rule?.error, "未记录 error 状态");
    await api("DELETE", `/api/forward/rules/${rid}`);
    createdRules.splice(createdRules.indexOf(rid), 1);
    await new Promise((r) => extraListener.close(r));
    extraListener = null;
    return st.data.error;
  });

  // 7. SSH 认证失败中文原因
  await check("SSH 认证失败 → 400「认证失败」中文原因", async () => {
    const h = await api("POST", "/api/hosts", {
      name: "forward-verify-bad-auth",
      host: "127.0.0.1",
      port: 22,
      username: "ubuntu",
      authType: "password",
      password: "definitely-wrong-password",
    });
    assert(h.status === 201, `创建错误凭据主机失败: ${h.text}`);
    const badHostId = h.data.host.id;
    createdHosts.push(badHostId);
    const c = await api("POST", "/api/forward/rules", {
      name: "verify-bad-auth",
      type: "local",
      hostId: badHostId,
      listenPort: 18090,
      targetPort: 18082,
    });
    assert(c.status === 201, `创建规则失败: ${c.text}`);
    const rid = c.data.rule.id;
    createdRules.push(rid);
    const st = await api("POST", `/api/forward/rules/${rid}/start`);
    assert(st.status === 400, `预期 400，实际 ${st.status}: ${st.text}`);
    assert(st.data.error && st.data.error.includes("认证失败"), `错误不含「认证失败」: ${st.text}`);
    assert(st.data.status?.status === "error", "status 应为 error");
    await api("DELETE", `/api/forward/rules/${rid}`);
    createdRules.splice(createdRules.indexOf(rid), 1);
    return st.data.error;
  });

  // 8. autoStart + 服务重启
  let autoRuleId = "";
  await check("autoStart：创建规则（端口 18087 → 18082）并重启服务后自动启动", async () => {
    const c = await api("POST", "/api/forward/rules", {
      name: "verify-autostart",
      type: "local",
      hostId,
      listenPort: 18087,
      targetHost: "127.0.0.1",
      targetPort: 18082,
      autoStart: true,
    });
    assert(c.status === 201, `创建失败: ${c.text}`);
    autoRuleId = c.data.rule.id;
    createdRules.push(autoRuleId);
    assert(c.data.rule.autoStart === true, "autoStart 未保存");
    if (opts.noStart) {
      // 外部服务：仅调用 start 验证配置可用性
      const st = await api("POST", `/api/forward/rules/${autoRuleId}/start`);
      assert(st.status === 200 && st.data.status?.status === "running", `start 失败: ${st.text}`);
      return "无重启模式（外部服务）已手动启动";
    }
    await stopServer();
    await expectPortRefused(18087);
    await startServer();
    // 首次调用 /api/forward/rules 确保 autoStart 规则已启动
    const list = await api("GET", "/api/forward/rules");
    assert(list.status === 200, `列表失败: ${list.status}`);
    const r = list.data.rules.find((x) => x.id === autoRuleId);
    assert(r, "重启后规则丢失（未持久化）");
    if (!(r.status === "running" && r.running === true && r.sshConnected === true)) {
      let diag = "";
      try { const h = await api("GET", "/api/health"); diag += "health=" + h.text.trim(); } catch {}
      try { diag += " log=" + fs.readFileSync(path.join(opts.dataDir, "server.log"), "utf8").slice(-800); } catch {}
      console.error("AUTOSTART DIAG:", diag);
    }
    assert(r.status === "running" && r.running === true && r.sshConnected === true, `autoStart 未自动启动: ${JSON.stringify(r)}`);
    const res = await httpGetOk("http://127.0.0.1:18087/auto");
    assert(res.status === 200 && res.text.includes("/auto"), "autoStart 转发不可用");
    return "running after restart";
  });

  await check("GET /api/forward/rules 每条规则附带状态字段（合并结构）", async () => {
    const list = await api("GET", "/api/forward/rules");
    assert(list.status === 200 && Array.isArray(list.data.rules), "列表结构错误");
    for (const r of list.data.rules) {
      for (const k of ["id", "name", "type", "hostId", "hostName", "listenHost", "listenPort", "autoStart", "enabled", "createdAt", "updatedAt", "status", "running", "connectionCount", "bytesIn", "bytesOut", "sshConnected"]) {
        assert(k in r, `规则缺少字段 ${k}: ${JSON.stringify(r)}`);
      }
    }
    return `${list.data.rules.length} 条规则`;
  });

  // 9. 审计
  await check("审计事件：forward / connect / disconnect / error 均已写入", async () => {
    const res = await api("GET", "/api/audit?limit=200");
    assert(res.status === 200 && Array.isArray(res.data.events), "审计接口异常");
    const events = res.data.events;
    const types = new Set(events.map((e) => e.type));
    for (const t of ["forward", "connect", "disconnect", "error"]) {
      assert(types.has(t), `缺少审计类型 ${t}`);
    }
    const createEv = events.find((e) => e.type === "forward" && e.meta?.action === "create");
    assert(createEv && createEv.hostId && createEv.meta?.ruleId && createEv.meta?.listen, "forward create 审计缺少 meta");
    const startEv = events.find((e) => e.type === "connect" && e.meta?.action === "start");
    assert(startEv && startEv.meta?.ruleId && startEv.meta?.type, "connect start 审计缺少 meta");
    const failEv = events.find((e) => e.type === "error" && e.meta?.action === "start-failed");
    assert(failEv && failEv.meta?.ruleId, "error 审计缺少 meta");
    const stopEv = events.find((e) => e.type === "disconnect" && e.meta?.action === "stop");
    assert(stopEv && stopEv.meta?.ruleId, "disconnect 审计缺少 meta");
    return `${events.filter((e) => ["forward", "connect", "disconnect", "error"].includes(e.type)).length} 条相关事件`;
  });

  // 10. 主机删除联动停止转发
  await check("删除主机时停止其转发规则（stopAllForHost）", async () => {
    if (opts.noStart) return "skip（外部服务）";
    // 删除 autoStart 规则避免干扰；再为临时主机建一条运行规则后删除主机
    if (autoRuleId) {
      await api("DELETE", `/api/forward/rules/${autoRuleId}`);
      createdRules.splice(createdRules.indexOf(autoRuleId), 1);
      autoRuleId = "";
    }
    const h = await api("POST", "/api/hosts", {
      name: "forward-verify-temp-host",
      host: "127.0.0.1",
      port: 22,
      username: "ubuntu",
      authType: "privateKey",
      privateKey: fs.readFileSync(path.join(os.homedir(), ".ssh", "id_ed25519"), "utf8"),
    });
    assert(h.status === 201, "创建临时主机失败");
    const tempHostId = h.data.host.id;
    createdHosts.push(tempHostId);
    const c2 = await api("POST", "/api/forward/rules", {
      name: "verify-host-delete-2",
      type: "local",
      hostId: tempHostId,
      listenPort: 18092,
      targetHost: "127.0.0.1",
      targetPort: 18082,
    });
    const rid2 = c2.data.rule.id;
    createdRules.push(rid2);
    const st2 = await api("POST", `/api/forward/rules/${rid2}/start`);
    assert(st2.status === 200 && st2.data.status?.status === "running", `start 失败: ${st2.text}`);
    assert(await tcpConnect(18092), "端口未监听");
    const del = await api("DELETE", `/api/hosts/${tempHostId}`);
    assert(del.status === 200, `删除主机失败: ${del.text}`);
    createdHosts.splice(createdHosts.indexOf(tempHostId), 1);
    await expectPortRefused(18092);
    const g = await api("GET", `/api/forward/rules/${rid2}`);
    assert(g.data.rule.status === "stopped", `删除主机后规则应为 stopped，实际 ${g.data.rule.status}`);
    await api("DELETE", `/api/forward/rules/${rid2}`);
    createdRules.splice(createdRules.indexOf(rid2), 1);
    return "stopped + port released";
  });

  console.log("\n== 清理 ==");
  await cleanup();
}

main()
  .catch((err) => {
    failed = true;
    console.error("\n验证异常终止:", err instanceof Error ? err.stack || err.message : String(err));
    if (serverLog) console.error("最近服务日志:\n" + serverLog);
  })
  .finally(async () => {
    try {
      await cleanup();
    } catch {}
    const passed = results.filter((r) => r.ok).length;
    const failedCount = results.filter((r) => !r.ok).length;
    const skipped = results.filter((r) => r.ok && String(r.detail).startsWith("skip")).length;
    console.log(`\n== 摘要: ${passed} passed, ${failedCount} failed${skipped ? `, ${skipped} skipped` : ""} ==`);
    for (const r of results) {
      if (!r.ok) console.log(`  FAILED: ${r.name} — ${r.detail}`);
    }
    process.exit(failed || failedCount > 0 ? 1 : 0);
  });
