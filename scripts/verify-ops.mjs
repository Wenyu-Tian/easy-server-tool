#!/usr/bin/env node
/**
 * NEBULA 终端控制台 — Worker E 运维功能端到端验证
 * 覆盖：端口转发（本地 -L / 动态 SOCKS5 -D / 远程 -R / 错误场景）与批量执行（成功 / 非零退出码 / 超时 / 取消 / 审计 / 历史）。
 *
 * 用法：
 *   node scripts/verify-ops.mjs                 # 自动构建并启动 PORT=3100 的服务，验证后关闭
 *   node scripts/verify-ops.mjs --no-build      # 跳过 next build（使用已有 .next）
 *   node scripts/verify-ops.mjs --no-start --base-url http://127.0.0.1:3100
 *   node scripts/verify-ops.mjs --keep-server   # 验证结束后保留服务
 *   node scripts/verify-ops.mjs --skip-build    # 同 --no-build
 *
 * 环境变量：PORT（默认 3100）、SKIP_BUILD=1、KEEP_SERVER=1
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import http from "node:http";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

/* ------------------------------ 参数 ------------------------------ */
const args = process.argv.slice(2);
const opts = {
  port: Number(process.env.PORT || 3100),
  noBuild: args.includes("--no-build") || args.includes("--skip-build") || process.env.SKIP_BUILD === "1",
  noStart: args.includes("--no-start"),
  keepServer: args.includes("--keep-server") || process.env.KEEP_SERVER === "1",
  baseUrl: process.env.BASE_URL || "",
};
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--base-url" && args[i + 1]) opts.baseUrl = args[++i];
  else if (args[i].startsWith("--base-url=")) opts.baseUrl = args[i].slice("--base-url=".length);
  else if (args[i] === "--port" && args[i + 1]) opts.port = Number(args[++i]);
  else if (args[i].startsWith("--port=")) opts.port = Number(args[i].slice("--port=".length));
}
if (!opts.baseUrl) opts.baseUrl = `http://127.0.0.1:${opts.port}`;
opts.baseUrl = opts.baseUrl.replace(/\/+$/, "");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ------------------------------ 结果记录 ------------------------------ */
const results = [];
function record(name, ok, detail) {
  results.push({ name, ok, detail });
  const icon = ok ? "\x1b[32m✔ PASS\x1b[0m" : "\x1b[31m✘ FAIL\x1b[0m";
  console.log(`  ${icon}  ${name}${detail ? ` — ${detail}` : ""}`);
}
function assert(cond, message) {
  if (!cond) throw new Error(message || "断言失败");
}
async function step(name, fn) {
  try {
    const detail = await fn();
    record(name, true, typeof detail === "string" ? detail : "");
    return { ok: true, value: detail };
  } catch (err) {
    record(name, false, err instanceof Error ? err.message : String(err));
    return { ok: false, error: err };
  }
}

/* ------------------------------ HTTP 辅助 ------------------------------ */
async function apiRequest(method, urlPath, body) {
  const res = await fetch(opts.baseUrl + urlPath, {
    method,
    headers: body !== undefined ? { "Content-Type": "application/json" } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  return { status: res.status, data, text };
}

/* ------------------------------ 端口/进程辅助 ------------------------------ */
function isPortOpen(port, host = "127.0.0.1", timeout = 800) {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host });
    const done = (ok) => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeout);
    socket.once("connect", () => done(true));
    socket.once("timeout", () => done(false));
    socket.once("error", () => done(false));
  });
}

async function waitPortClosed(port, host = "127.0.0.1", timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!(await isPortOpen(port, host, 300))) return true;
    await sleep(120);
  }
  return !(await isPortOpen(port, host, 300));
}

async function waitForServer(baseUrl, timeoutMs = 90000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(baseUrl + "/api/forward/status", { signal: AbortSignal.timeout(3000) });
      if (res.status < 500) return true;
    } catch {
      /* retry */
    }
    await sleep(500);
  }
  return false;
}

function runCmd(cmd, args, { env, cwd = ROOT, allowFail = false } = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { cwd, env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => {
      out += d.toString();
    });
    child.stderr.on("data", (d) => {
      err += d.toString();
    });
    child.on("close", (code) => {
      if (code !== 0 && !allowFail) {
        console.error(`[cmd] ${cmd} ${args.join(" ")} 失败（退出码 ${code}）\n${out.slice(-1500)}\n${err.slice(-1500)}`);
      }
      resolve({ code, stdout: out, stderr: err });
    });
    child.on("error", (e) => resolve({ code: -1, stdout: out, stderr: String(e) }));
  });
}

let serverProc = null;

async function startServer() {
  if (opts.noStart) return;
  const base = new URL(opts.baseUrl);
  const port = Number(base.port || opts.port);
  if (await isPortOpen(port, base.hostname)) {
    console.log(`[server] ${base.hostname}:${port} 已有服务在运行，直接复用`);
    return;
  }
  if (!opts.noBuild) {
    console.log("[server] 正在构建（next build）…");
    const build = await runCmd("npx", ["next", "build"], { env: { PORT: String(port) } });
    if (build.code !== 0) throw new Error("next build 失败，请先修复构建错误");
  } else if (!fs.existsSync(path.join(ROOT, ".next", "BUILD_ID"))) {
    console.log("[server] .next 不存在，正在构建（next build）…");
    const build = await runCmd("npx", ["next", "build"], { env: { PORT: String(port) } });
    if (build.code !== 0) throw new Error("next build 失败，请先修复构建错误");
  }
  console.log(`[server] 启动生产服务 PORT=${port} …`);
  serverProc = spawn("node", ["server.mjs"], {
    cwd: ROOT,
    env: { ...process.env, NODE_ENV: "production", PORT: String(port), HOST: base.hostname },
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });
  serverProc.stdout.on("data", (d) => {
    if (process.env.DEBUG_SERVER) process.stdout.write(`[server] ${d}`);
  });
  serverProc.stderr.on("data", (d) => {
    const s = d.toString();
    if (process.env.DEBUG_SERVER || /error|Error|失败/.test(s)) process.stderr.write(`[server:err] ${s}`);
  });
  const ok = await waitForServer(opts.baseUrl, 60000);
  if (!ok) throw new Error("服务启动超时");
  console.log(`[server] 服务已就绪：${opts.baseUrl}`);
}

function stopServer() {
  if (!serverProc) return;
  if (opts.keepServer) {
    console.log("[server] --keep-server 已指定，保留服务进程");
    return;
  }
  try {
    process.kill(-serverProc.pid, "SIGTERM");
  } catch {
    try {
      serverProc.kill("SIGTERM");
    } catch {
      /* ignore */
    }
  }
  serverProc = null;
  console.log("[server] 已停止服务");
}

/* ------------------------------ 本地 HTTP echo 服务 ------------------------------ */
const echoServers = [];

function startEchoServer(port, label) {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const body = Buffer.concat(chunks).toString("utf8");
        const payload = JSON.stringify({
          ok: true,
          label,
          method: req.method,
          url: req.url,
          body,
          ts: Date.now(),
        });
        res.writeHead(200, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) });
        res.end(payload);
      });
    });
    server.once("error", (err) => reject(err));
    server.listen(port, "127.0.0.1", () => {
      echoServers.push(server);
      resolve(server);
    });
  });
}

function stopEchoServers() {
  for (const s of echoServers.splice(0)) {
    try {
      s.close();
    } catch {
      /* ignore */
    }
  }
}

async function httpGetVia(port, urlPath = "/", host = "127.0.0.1") {
  return new Promise((resolve, reject) => {
    const req = http.request({ host, port, path: urlPath, method: "GET", timeout: 6000 }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("timeout", () => {
      req.destroy(new Error("HTTP 请求超时"));
    });
    req.on("error", reject);
    req.end();
  });
}

/* ------------------------------ 最小 SOCKS5 客户端（CONNECT） ------------------------------ */
function socks5Connect(socksPort, destHost, destPort, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: "127.0.0.1", port: socksPort });
    let stage = "greeting";
    let buf = Buffer.alloc(0);
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      socket.destroy();
      reject(new Error("SOCKS5 握手超时"));
    }, timeoutMs);
    const fail = (msg) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      reject(new Error(msg));
    };
    socket.on("error", (err) => fail(`SOCKS5 连接错误：${err.message}`));
    socket.on("connect", () => {
      socket.write(Buffer.from([0x05, 0x01, 0x00])); // VER=5, NMETHODS=1, NO AUTH
    });
    socket.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (stage === "greeting") {
        if (buf.length < 2) return;
        if (buf[0] !== 0x05 || buf[1] !== 0x00) return fail(`SOCKS5 方法协商失败：0x${buf[0].toString(16)} 0x${buf[1].toString(16)}`);
        buf = buf.subarray(2);
        stage = "reply";
        // CONNECT，域名类型（ATYP=3）以同时测试域名分支；若 destHost 是 IP 则用 IPv4
        const isIp4 = /^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(destHost);
        let req;
        if (isIp4) {
          const parts = destHost.split(".").map((n) => Number(n));
          req = Buffer.from([0x05, 0x01, 0x00, 0x01, ...parts, (destPort >> 8) & 0xff, destPort & 0xff]);
        } else {
          const hostBuf = Buffer.from(destHost, "utf8");
          req = Buffer.concat([Buffer.from([0x05, 0x01, 0x00, 0x03, hostBuf.length]), hostBuf, Buffer.from([(destPort >> 8) & 0xff, destPort & 0xff])]);
        }
        socket.write(req);
      }
      if (stage === "reply") {
        if (buf.length < 4) return;
        if (buf[0] !== 0x05) return fail("SOCKS5 响应版本错误");
        if (buf[1] !== 0x00) return fail(`SOCKS5 CONNECT 被拒绝（REP=0x${buf[1].toString(16)}）`);
        const atyp = buf[3];
        let need = 4;
        if (atyp === 0x01) need = 4 + 4 + 2;
        else if (atyp === 0x04) need = 4 + 16 + 2;
        else if (atyp === 0x03) need = 4 + 1 + buf[4] + 2;
        if (buf.length < need) return;
        const leftover = buf.subarray(need);
        settled = true;
        clearTimeout(timer);
        socket.removeAllListeners("data");
        socket.removeAllListeners("error");
        resolve({ socket, leftover });
      }
    });
  });
}

function httpGetThroughSocket(socket, leftover, hostHeader) {
  return new Promise((resolve, reject) => {
    let data = Buffer.alloc(0);
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      socket.destroy();
      reject(new Error("经 SOCKS5 的 HTTP 请求超时"));
    }, 6000);
    socket.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    socket.on("data", (chunk) => {
      data = Buffer.concat([data, chunk]);
    });
    const req = `GET /via-socks HTTP/1.1\r\nHost: ${hostHeader}\r\nConnection: close\r\n\r\n`;
    socket.write(req);
    if (leftover && leftover.length) socket.unshift(leftover);
    socket.on("end", () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const text = data.toString("utf8");
      const idx = text.indexOf("\r\n\r\n");
      const head = idx >= 0 ? text.slice(0, idx) : text;
      const body = idx >= 0 ? text.slice(idx + 4) : "";
      resolve({ head, body });
    });
    socket.on("close", () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const text = data.toString("utf8");
      const idx = text.indexOf("\r\n\r\n");
      const head = idx >= 0 ? text.slice(0, idx) : text;
      const body = idx >= 0 ? text.slice(idx + 4) : "";
      resolve({ head, body });
    });
  });
}

/* ------------------------------ 主流程 ------------------------------ */
async function main() {
  console.log("\n══════════ NEBULA 运维功能验证（端口转发 + 批量执行）══════════\n");
  await startServer();

  const createdHostIds = [];
  const createdRuleIds = [];
  const createdExecIds = [];
  const auditIdsBefore = new Set();

  // 读取现有主机，避免误删
  const hostsRes = await apiRequest("GET", "/api/hosts");
  const existingHostIds = new Set((hostsRes.data?.hosts || []).map((h) => h.id));
  // 记录现有审计事件 id
  try {
    const auditRes = await apiRequest("GET", "/api/audit?limit=200");
    for (const ev of auditRes.data?.events || []) auditIdsBefore.add(ev.id);
  } catch {
    /* ignore */
  }

  // 准备 SSH 私钥
  const keyPath = path.join(os.homedir(), ".ssh", "id_ed25519");
  let privateKey = "";
  try {
    privateKey = fs.readFileSync(keyPath, "utf8");
  } catch {
    privateKey = "";
  }

  /* ---------- 准备：创建测试主机 ---------- */
  let hostA = null;
  let hostB = null;
  await step("准备：创建测试 SSH 主机（ubuntu@127.0.0.1）", async () => {
    assert(privateKey, "未找到 ~/.ssh/id_ed25519 私钥");
    const r1 = await apiRequest("POST", "/api/hosts", {
      name: "E2E-转发测试主机",
      host: "127.0.0.1",
      port: 22,
      username: "ubuntu",
      authType: "privateKey",
      privateKey,
      group: "E2E-运维验证",
      notes: "Worker E verify-ops.mjs 临时主机",
    });
    assert(r1.status === 201 && r1.data?.host?.id, `创建主机 A 失败：HTTP ${r1.status} ${r1.text.slice(0, 200)}`);
    hostA = r1.data.host;
    createdHostIds.push(hostA.id);
    const r2 = await apiRequest("POST", "/api/hosts", {
      name: "E2E-批量测试主机B",
      host: "127.0.0.1",
      port: 22,
      username: "ubuntu",
      authType: "privateKey",
      privateKey,
      group: "E2E-运维验证",
      notes: "Worker E verify-ops.mjs 第二台测试主机（同地址，不同标签）",
    });
    assert(r2.status === 201 && r2.data?.host?.id, `创建主机 B 失败：HTTP ${r2.status}`);
    hostB = r2.data.host;
    createdHostIds.push(hostB.id);
    return `主机 A=${hostA.id}（${hostA.name}），主机 B=${hostB.id}（${hostB.name}）`;
  });

  if (!hostA) {
    record("后续测试", false, "测试主机创建失败，无法继续");
    await cleanup({ createdRuleIds, createdHostIds, createdExecIds, auditIdsBefore, existingHostIds });
    return finish();
  }

  /* ---------- 启动本地 echo 服务 ---------- */
  let echoOk = false;
  await step("准备：启动本地 HTTP echo 服务（18082 / 18085）", async () => {
    await startEchoServer(18082, "echo-18082");
    await startEchoServer(18085, "echo-18085");
    echoOk = true;
    return "18082 与 18085 已就绪";
  });

  /* ============================================================
   * 1. 本地转发 -L
   * ============================================================ */
  let localRule = null;
  await step("本地转发 -L：创建规则（127.0.0.1:18081 → ubuntu@127.0.0.1 → 127.0.0.1:18082）", async () => {
    const r = await apiRequest("POST", "/api/forward/rules", {
      name: "E2E-本地转发-Web",
      type: "local",
      hostId: hostA.id,
      listenHost: "127.0.0.1",
      listenPort: 18081,
      targetHost: "127.0.0.1",
      targetPort: 18082,
      autoStart: false,
      notes: "verify-ops 自动创建",
    });
    assert(r.status === 201 && r.data?.rule?.id, `创建失败：HTTP ${r.status} ${r.text.slice(0, 300)}`);
    localRule = r.data.rule;
    createdRuleIds.push(localRule.id);
    assert(localRule.type === "local" && localRule.listenPort === 18081 && localRule.hostName === hostA.name, "规则字段不符合预期");
    return `id=${localRule.id}, status=${localRule.status}`;
  });

  await step("本地转发 -L：启动并转发 HTTP 请求", async () => {
    assert(localRule, "规则未创建");
    const st = await apiRequest("POST", `/api/forward/rules/${localRule.id}/start`);
    assert(st.status === 200 && st.data?.status?.status === "running", `启动失败：HTTP ${st.status} ${st.text.slice(0, 300)}`);
    assert(st.data.status.running === true && st.data.status.sshConnected === true, "启动后 running/sshConnected 应为 true");
    let lastErr = "";
    for (let i = 0; i < 10; i++) {
      try {
        const res = await httpGetVia(18081, "/via-local");
        const json = JSON.parse(res.body);
        assert(res.status === 200 && json.ok === true && json.label === "echo-18082" && json.url === "/via-local", `响应异常：${res.body.slice(0, 200)}`);
        lastErr = "";
        break;
      } catch (e) {
        lastErr = e instanceof Error ? e.message : String(e);
        await sleep(200);
      }
    }
    assert(!lastErr, `经本地转发请求失败：${lastErr}`);
    // 再发几次以累计流量与连接数
    for (let i = 0; i < 3; i++) await httpGetVia(18081, `/again-${i}`);
    await sleep(400);
    const status = await apiRequest("GET", "/api/forward/status");
    const s = (status.data?.statuses || []).find((x) => x.id === localRule.id);
    assert(s, "status 接口缺少该规则");
    assert(s.status === "running" && s.running === true, `status 应为 running，实际 ${s.status}`);
    assert(s.connectionCount >= 1, `connectionCount 应 ≥ 1，实际 ${s.connectionCount}`);
    assert(s.bytesIn > 0 && s.bytesOut > 0, `bytesIn/bytesOut 应增长，实际 in=${s.bytesIn} out=${s.bytesOut}`);
    return `echo 响应正确；connectionCount=${s.connectionCount}, bytesIn=${s.bytesIn}, bytesOut=${s.bytesOut}`;
  });

  await step("本地转发 -L：重启后仍可用", async () => {
    assert(localRule, "规则未创建");
    const r = await apiRequest("POST", `/api/forward/rules/${localRule.id}/restart`);
    assert(r.status === 200 && r.data?.status?.status === "running", `重启失败：HTTP ${r.status} ${r.text.slice(0, 200)}`);
    const res = await httpGetVia(18081, "/after-restart");
    const json = JSON.parse(res.body);
    assert(json.ok === true, "重启后转发不可用");
    return "restart 成功";
  });

  await step("本地转发 -L：停止后端口关闭（连接被拒绝）", async () => {
    assert(localRule, "规则未创建");
    const st = await apiRequest("POST", `/api/forward/rules/${localRule.id}/stop`);
    assert(st.status === 200 && st.data?.status?.status === "stopped", `停止失败：HTTP ${st.status} ${st.text.slice(0, 200)}`);
    const closed = await waitPortClosed(18081);
    assert(closed, "停止后 18081 仍可连接");
    let rejected = false;
    try {
      await httpGetVia(18081, "/should-fail");
    } catch (e) {
      rejected = /ECONNREFUSED|连接|refused/i.test(String(e?.message || e)) || e?.code === "ECONNREFUSED";
    }
    assert(rejected, "停止后请求未被拒绝");
    const status = await apiRequest("GET", "/api/forward/status");
    const s = (status.data?.statuses || []).find((x) => x.id === localRule.id);
    assert(s && s.status === "stopped" && s.running === false, "停止后状态应为 stopped");
    return "端口已关闭，状态 stopped";
  });

  /* ============================================================
   * 2. 动态 SOCKS5 -D
   * ============================================================ */
  let socksRule = null;
  await step("动态 SOCKS5 -D：创建规则（127.0.0.1:18083 → socks5 → 127.0.0.1:18082）", async () => {
    const r = await apiRequest("POST", "/api/forward/rules", {
      name: "E2E-动态SOCKS5",
      type: "dynamic",
      hostId: hostA.id,
      listenHost: "127.0.0.1",
      listenPort: 18083,
      autoStart: false,
      notes: "verify-ops 自动创建",
    });
    assert(r.status === 201 && r.data?.rule?.id, `创建失败：HTTP ${r.status} ${r.text.slice(0, 300)}`);
    socksRule = r.data.rule;
    createdRuleIds.push(socksRule.id);
    assert(socksRule.type === "dynamic" && socksRule.targetHost === undefined, "dynamic 规则不应包含目标地址");
    const st = await apiRequest("POST", `/api/forward/rules/${socksRule.id}/start`);
    assert(st.status === 200 && st.data?.status?.status === "running", `启动失败：HTTP ${st.status} ${st.text.slice(0, 300)}`);
    return `id=${socksRule.id}`;
  });

  await step("动态 SOCKS5 -D：SOCKS5 握手（IPv4 ATYP）并发起 HTTP GET", async () => {
    assert(socksRule, "规则未创建");
    const { socket, leftover } = await socks5Connect(18083, "127.0.0.1", 18082);
    const res = await httpGetThroughSocket(socket, leftover, "127.0.0.1:18082");
    let json;
    try {
      json = JSON.parse(res.body);
    } catch {
      throw new Error(`响应不是 JSON：${res.body.slice(0, 200)}`);
    }
    assert(/ 200 /.test(res.head.split("\r\n")[0] || ""), `HTTP 状态非 200：${res.head.split("\r\n")[0]}`);
    assert(json.ok === true && json.label === "echo-18082" && json.url === "/via-socks", `响应内容不符：${res.body.slice(0, 200)}`);
    return "SOCKS5 CONNECT（IPv4）→ HTTP echo 成功";
  });

  await step("动态 SOCKS5 -D：域名 ATYP 分支（localhost → 127.0.0.1:18082）", async () => {
    assert(socksRule, "规则未创建");
    const { socket, leftover } = await socks5Connect(18083, "localhost", 18082);
    const res = await httpGetThroughSocket(socket, leftover, "localhost:18082");
    const json = JSON.parse(res.body);
    assert(json.ok === true && json.label === "echo-18082", "域名分支响应异常");
    return "ATYP=0x03 域名分支成功";
  });

  await step("动态 SOCKS5 -D：status 显示连接数/流量增长，停止后释放端口", async () => {
    assert(socksRule, "规则未创建");
    await sleep(300);
    const status = await apiRequest("GET", "/api/forward/status");
    const s = (status.data?.statuses || []).find((x) => x.id === socksRule.id);
    assert(s && s.status === "running" && s.connectionCount >= 2 && s.bytesIn > 0 && s.bytesOut > 0, `状态异常：${JSON.stringify(s)}`);
    const st = await apiRequest("POST", `/api/forward/rules/${socksRule.id}/stop`);
    assert(st.status === 200 && st.data?.status?.status === "stopped", "停止失败");
    const closed = await waitPortClosed(18083);
    assert(closed, "停止后 18083 仍可连接");
    return `connectionCount=${s.connectionCount}, bytesIn=${s.bytesIn}, bytesOut=${s.bytesOut}；已停止`;
  });

  /* ============================================================
   * 3. 远程转发 -R
   * ============================================================ */
  let remoteRule = null;
  await step("远程转发 -R：创建规则（SSH 主机监听 127.0.0.1:18084 → 本机 127.0.0.1:18085）", async () => {
    const r = await apiRequest("POST", "/api/forward/rules", {
      name: "E2E-远程转发",
      type: "remote",
      hostId: hostA.id,
      listenHost: "127.0.0.1",
      listenPort: 18084,
      targetHost: "127.0.0.1",
      targetPort: 18085,
      autoStart: false,
      notes: "verify-ops 自动创建",
    });
    assert(r.status === 201 && r.data?.rule?.id, `创建失败：HTTP ${r.status} ${r.text.slice(0, 300)}`);
    remoteRule = r.data.rule;
    createdRuleIds.push(remoteRule.id);
    const st = await apiRequest("POST", `/api/forward/rules/${remoteRule.id}/start`);
    if (st.status !== 200 || st.data?.status?.status !== "running") {
      throw new Error(`远程转发启动失败（可能 sshd 未允许转发）：HTTP ${st.status} ${(st.data?.error || st.text).slice(0, 300)}`);
    }
    return `id=${remoteRule.id}`;
  });

  let remoteAvailable = false;
  await step("远程转发 -R：curl 远端监听端口得到本机 echo 响应", async () => {
    assert(remoteRule, "规则未创建");
    let lastErr = "";
    for (let i = 0; i < 12; i++) {
      try {
        const res = await httpGetVia(18084, "/via-remote");
        const json = JSON.parse(res.body);
        assert(res.status === 200 && json.ok === true && json.label === "echo-18085" && json.url === "/via-remote", `响应异常：${res.body.slice(0, 200)}`);
        lastErr = "";
        break;
      } catch (e) {
        lastErr = e instanceof Error ? e.message : String(e);
        await sleep(200);
      }
    }
    assert(!lastErr, `经远程转发请求失败：${lastErr}`);
    await sleep(300);
    const status = await apiRequest("GET", "/api/forward/status");
    const s = (status.data?.statuses || []).find((x) => x.id === remoteRule.id);
    assert(s && s.status === "running" && s.connectionCount >= 1 && s.bytesIn > 0 && s.bytesOut > 0, `状态异常：${JSON.stringify(s)}`);
    remoteAvailable = true;
    return `echo 响应正确；connectionCount=${s.connectionCount}, bytesIn=${s.bytesIn}, bytesOut=${s.bytesOut}`;
  });

  await step("远程转发 -R：停止后远端监听端口关闭", async () => {
    assert(remoteRule, "规则未创建");
    const st = await apiRequest("POST", `/api/forward/rules/${remoteRule.id}/stop`);
    assert(st.status === 200 && st.data?.status?.status === "stopped", "停止失败");
    if (remoteAvailable) {
      const closed = await waitPortClosed(18084, "127.0.0.1", 4000);
      assert(closed, "停止后 18084 仍可连接（unforwardIn 未生效）");
    }
    return remoteAvailable ? "18084 已关闭" : "未启动成功，跳过端口检查";
  });

  /* ============================================================
   * 4. 错误场景
   * ============================================================ */
  await step("错误场景：重复端口启动第二条规则 → 友好中文错误且 status=error、服务不崩溃", async () => {
    assert(localRule, "本地规则未创建");
    // 确保第一条本地规则在运行
    const start1 = await apiRequest("POST", `/api/forward/rules/${localRule.id}/start`);
    assert(start1.status === 200 && start1.data?.status?.status === "running", "重新启动第一条规则失败");
    const r2 = await apiRequest("POST", "/api/forward/rules", {
      name: "E2E-端口冲突规则",
      type: "local",
      hostId: hostA.id,
      listenHost: "127.0.0.1",
      listenPort: 18081,
      targetHost: "127.0.0.1",
      targetPort: 18082,
      autoStart: false,
    });
    assert(r2.status === 201 && r2.data?.rule?.id, `创建冲突规则失败：HTTP ${r2.status}`);
    const conflictRule = r2.data.rule;
    createdRuleIds.push(conflictRule.id);
    const st = await apiRequest("POST", `/api/forward/rules/${conflictRule.id}/start`);
    assert(st.status === 400, `应返回 400，实际 ${st.status}`);
    const errMsg = String(st.data?.error || "");
    assert(/占用|已被|端口/.test(errMsg), `错误信息应为友好中文提示，实际：${errMsg}`);
    const ruleAfter = st.data?.rule || (await apiRequest("GET", `/api/forward/rules/${conflictRule.id}`)).data?.rule;
    assert(ruleAfter && ruleAfter.status === "error", `冲突规则状态应为 error，实际 ${ruleAfter?.status}`);
    assert(ruleAfter.error && /占用|已被|端口/.test(ruleAfter.error), "规则应保存错误信息");
    // 服务仍正常
    const health = await apiRequest("GET", "/api/forward/status");
    assert(health.status === 200, "冲突后服务状态接口应仍正常");
    // 第一条规则仍可用
    const res = await httpGetVia(18081, "/still-ok");
    assert(JSON.parse(res.body).ok === true, "冲突后原规则不应受影响");
    // 清理两条
    await apiRequest("POST", `/api/forward/rules/${conflictRule.id}/stop`);
    return `error="${errMsg}"`;
  });

  await step("错误场景：不存在的 hostId → 400 中文错误", async () => {
    const r = await apiRequest("POST", "/api/forward/rules", {
      name: "E2E-无效主机",
      type: "local",
      hostId: "host_does_not_exist_xyz",
      listenHost: "127.0.0.1",
      listenPort: 18099,
      targetHost: "127.0.0.1",
      targetPort: 80,
    });
    assert(r.status === 400, `应返回 400，实际 ${r.status}`);
    assert(typeof r.data?.error === "string" && /[\u4e00-\u9fff]/.test(r.data.error), `应为中文错误信息，实际：${r.data?.error}`);
    return `HTTP 400: ${r.data.error}`;
  });

  await step("错误场景：端口范围校验（0 / 70000）→ 400 中文错误", async () => {
    for (const bad of [0, 70000]) {
      const r = await apiRequest("POST", "/api/forward/rules", {
        name: `E2E-非法端口-${bad}`,
        type: "local",
        hostId: hostA.id,
        listenHost: "127.0.0.1",
        listenPort: bad,
        targetHost: "127.0.0.1",
        targetPort: 80,
      });
      assert(r.status === 400 && /端口/.test(String(r.data?.error || "")), `端口 ${bad} 应返回 400 端口错误，实际 ${r.status} ${r.data?.error}`);
    }
    return "0 与 70000 均被拒绝";
  });

  await step("错误场景：物理端口被占用（EADDRINUSE）→ 友好中文错误、状态 error", async () => {
    // 18082 已被脚本自身占用
    const r = await apiRequest("POST", "/api/forward/rules", {
      name: "E2E-物理端口占用",
      type: "local",
      hostId: hostA.id,
      listenHost: "127.0.0.1",
      listenPort: 18082,
      targetHost: "127.0.0.1",
      targetPort: 18085,
    });
    assert(r.status === 201 && r.data?.rule?.id, "创建规则失败");
    const rid = r.data.rule.id;
    createdRuleIds.push(rid);
    const st = await apiRequest("POST", `/api/forward/rules/${rid}/start`);
    assert(st.status === 400, `应返回 400，实际 ${st.status}`);
    const errMsg = String(st.data?.error || "");
    assert(/占用/.test(errMsg), `应提示端口被占用，实际：${errMsg}`);
    const ruleAfter = (await apiRequest("GET", `/api/forward/rules/${rid}`)).data?.rule;
    assert(ruleAfter?.status === "error", `状态应为 error，实际 ${ruleAfter?.status}`);
    return `error="${errMsg}"`;
  });

  await step("规则编辑：PATCH 修改名称/自动启动开关并持久化", async () => {
    assert(localRule, "本地规则未创建");
    const r = await apiRequest("PATCH", `/api/forward/rules/${localRule.id}`, {
      name: "E2E-本地转发-Web（已编辑）",
      autoStart: true,
      notes: "编辑后的备注",
    });
    assert(r.status === 200 && r.data?.rule?.name === "E2E-本地转发-Web（已编辑）", `更新失败：HTTP ${r.status} ${r.text.slice(0, 200)}`);
    assert(r.data.rule.autoStart === true, "autoStart 未更新");
    const got = await apiRequest("GET", `/api/forward/rules/${localRule.id}`);
    assert(got.data?.rule?.autoStart === true && got.data?.rule?.notes === "编辑后的备注", "更新未持久化");
    // 恢复 autoStart=false 以免影响其他测试
    await apiRequest("PATCH", `/api/forward/rules/${localRule.id}`, { autoStart: false });
    return "PATCH 与 GET 一致";
  });

  // 停止本地规则
  if (localRule) {
    await apiRequest("POST", `/api/forward/rules/${localRule.id}/stop`).catch(() => {});
  }

  /* ============================================================
   * 5. 批量执行
   * ============================================================ */
  await step("批量执行：输入校验（空 hostIds / 空命令 / 不存在主机）→ 400 中文错误", async () => {
    const r1 = await apiRequest("POST", "/api/batch/run", { hostIds: [], command: "echo hi" });
    assert(r1.status === 400 && /主机/.test(String(r1.data?.error || "")), `空主机应 400，实际 ${r1.status} ${r1.data?.error}`);
    const r2 = await apiRequest("POST", "/api/batch/run", { hostIds: [hostA.id], command: "   " });
    assert(r2.status === 400 && /命令/.test(String(r2.data?.error || "")), `空命令应 400，实际 ${r2.status} ${r2.data?.error}`);
    const r3 = await apiRequest("POST", "/api/batch/run", { hostIds: ["host_nope_123"], command: "echo hi" });
    assert(r3.status === 400 && /不存在/.test(String(r3.data?.error || "")), `不存在主机应 400，实际 ${r3.status} ${r3.data?.error}`);
    return "三类校验均通过";
  });

  async function runAndWait(payload, waitMs = 30000) {
    const start = await apiRequest("POST", "/api/batch/run", payload);
    assert(start.status === 202 && start.data?.executionId, `启动批量执行失败：HTTP ${start.status} ${start.text.slice(0, 300)}`);
    const id = start.data.executionId;
    createdExecIds.push(id);
    const deadline = Date.now() + waitMs;
    let exec = null;
    while (Date.now() < deadline) {
      const r = await apiRequest("GET", `/api/batch/executions/${id}`);
      assert(r.status === 200 && r.data?.execution, `查询执行详情失败：HTTP ${r.status}`);
      exec = r.data.execution;
      if (exec.status !== "running") return exec;
      await sleep(250);
    }
    throw new Error("等待批量执行完成超时");
  }

  await step("批量执行：两台主机执行 `echo batch-ok && hostname && uname -s` → 均 success、exitCode 0", async () => {
    const exec = await runAndWait({
      hostIds: [hostA.id, hostB.id],
      command: "echo batch-ok && hostname && uname -s",
      timeoutMs: 15000,
      concurrency: 4,
    });
    assert(exec.status === "done", `任务状态应为 done，实际 ${exec.status}`);
    assert(exec.total === 2 && exec.finished === 2, `total/finished 应为 2/2，实际 ${exec.total}/${exec.finished}`);
    for (const r of exec.results) {
      assert(r.status === "success", `${r.hostName} 状态应为 success，实际 ${r.status} (${r.error || ""})`);
      assert(r.exitCode === 0, `${r.hostName} exitCode 应为 0，实际 ${r.exitCode}`);
      assert(r.stdout.includes("batch-ok"), `${r.hostName} stdout 缺少 batch-ok：${r.stdout.slice(0, 200)}`);
      assert(/Linux/.test(r.stdout), `${r.hostName} stdout 缺少 uname -s 输出`);
      assert(typeof r.durationMs === "number" && r.durationMs >= 0, "durationMs 缺失");
      assert(r.hostName && r.host, "hostName/host 缺失");
    }
    assert(exec.results[0].hostName === hostA.name && exec.results[1].hostName === hostB.name, "结果顺序/主机名不符");
    return `2/2 success；stdout=${JSON.stringify(exec.results[0].stdout.trim().slice(0, 80))}；耗时 ${exec.durationMs}ms`;
  });

  await step("批量执行：`exit 3` → 退出码 3 记为 error/失败", async () => {
    const exec = await runAndWait({ hostIds: [hostA.id, hostB.id], command: "echo before-exit; exit 3", timeoutMs: 10000 });
    assert(exec.status === "done", `任务状态应为 done，实际 ${exec.status}`);
    for (const r of exec.results) {
      assert(r.status === "error", `${r.hostName} 状态应为 error，实际 ${r.status}`);
      assert(r.exitCode === 3, `${r.hostName} exitCode 应为 3，实际 ${r.exitCode}`);
      assert(r.stdout.includes("before-exit"), "退出前输出应保留");
      assert(r.error && /3/.test(r.error), `应包含退出码说明，实际：${r.error}`);
    }
    return "两台均 error，exitCode=3";
  });

  await step("批量执行：`sleep 5` + timeoutMs=1000 → timeout 状态", async () => {
    const t0 = Date.now();
    const exec = await runAndWait({ hostIds: [hostA.id, hostB.id], command: "sleep 5", timeoutMs: 1000, concurrency: 2 }, 15000);
    const elapsed = Date.now() - t0;
    assert(exec.status === "done", `任务状态应为 done，实际 ${exec.status}`);
    for (const r of exec.results) {
      assert(r.status === "timeout", `${r.hostName} 状态应为 timeout，实际 ${r.status}`);
      assert(r.error && /超时/.test(r.error), `应说明超时，实际：${r.error}`);
    }
    assert(elapsed < 4500, `超时应在约 1s 内生效，实际总耗时 ${elapsed}ms`);
    return `两台均 timeout；总耗时 ${elapsed}ms`;
  });

  await step("批量执行：stderr 与混合输出被正确采集", async () => {
    const exec = await runAndWait({ hostIds: [hostA.id], command: "echo out-line; echo err-line >&2; exit 2", timeoutMs: 10000 });
    const r = exec.results[0];
    assert(r.status === "error" && r.exitCode === 2, `应为 error/2，实际 ${r.status}/${r.exitCode}`);
    assert(r.stdout.includes("out-line"), "stdout 应包含 out-line");
    assert(r.stderr.includes("err-line"), "stderr 应包含 err-line");
    return `stdout/stderr 均捕获`;
  });

  await step("批量执行：取消接口可用（sleep 3 + cancel）", async () => {
    // 用 1 台主机并发 1，确保正在执行时取消
    const start = await apiRequest("POST", "/api/batch/run", { hostIds: [hostA.id, hostB.id], command: "sleep 3; echo done", timeoutMs: 15000, concurrency: 1 });
    assert(start.status === 202 && start.data?.executionId, "启动失败");
    const id = start.data.executionId;
    createdExecIds.push(id);
    await sleep(300);
    const c = await apiRequest("POST", `/api/batch/executions/${id}/cancel`);
    assert(c.status === 200 && c.data?.ok === true, `取消失败：HTTP ${c.status} ${c.text.slice(0, 200)}`);
    const deadline = Date.now() + 8000;
    let exec = null;
    while (Date.now() < deadline) {
      const r = await apiRequest("GET", `/api/batch/executions/${id}`);
      exec = r.data?.execution;
      if (exec && exec.status !== "running") break;
      await sleep(150);
    }
    assert(exec && exec.status === "canceled", `任务状态应为 canceled，实际 ${exec?.status}`);
    const pendingOrInterrupted = exec.results.filter((r) => r.status !== "success");
    assert(pendingOrInterrupted.length >= 1, "取消后至少有一台不应成功执行");
    const second = exec.results[1];
    assert(second.status === "error" && /取消/.test(second.error || ""), `第二台应因取消而未执行：${JSON.stringify(second).slice(0, 200)}`);
    return `status=canceled；结果：${exec.results.map((r) => `${r.hostName}=${r.status}`).join(", ")}`;
  });

  await step("批量执行：历史列表包含摘要且不含完整 stdout", async () => {
    const r = await apiRequest("GET", "/api/batch/executions?limit=10");
    assert(r.status === 200 && Array.isArray(r.data?.executions), "历史接口异常");
    assert(r.data.executions.length >= 4, `历史至少应有 4 条，实际 ${r.data.executions.length}`);
    const summary = r.data.executions.find((e) => e.id === createdExecIds[0]);
    assert(summary, "历史中找不到刚才的执行");
    assert(summary.total === 2 && summary.counts && summary.counts.success === 2, `摘要计数异常：${JSON.stringify(summary.counts)}`);
    assert(!("results" in summary) || !summary.results?.[0]?.stdout || summary.results[0].stdout === undefined, "摘要不应包含完整 stdout");
    assert(Array.isArray(summary.hosts) && summary.hosts.length === 2, "摘要应包含 hosts 列表");
    // 落盘历史文件
    const histFile = path.join(ROOT, "data", "batch-history.json");
    assert(fs.existsSync(histFile), "data/batch-history.json 未生成");
    const disk = JSON.parse(fs.readFileSync(histFile, "utf8"));
    assert(Array.isArray(disk.executions) && disk.executions.length >= 1, "历史文件内容异常");
    return `共 ${r.data.executions.length} 条历史，data/batch-history.json 已落盘`;
  });

  await step("审计：转发启动/停止/失败与批量执行均写入审计日志", async () => {
    await sleep(300);
    const r = await apiRequest("GET", "/api/audit?limit=200");
    assert(r.status === 200 && Array.isArray(r.data?.events), "审计接口异常");
    const fresh = r.data.events.filter((e) => !auditIdsBefore.has(e.id));
    const forwardEvents = fresh.filter((e) => e.type === "forward" || /转发/.test(e.message || ""));
    const batchEvents = fresh.filter((e) => e.type === "command" && /批量执行/.test(e.message || ""));
    const errorEvents = fresh.filter((e) => e.type === "error" && /转发/.test(e.message || ""));
    assert(forwardEvents.length >= 3, `转发审计事件应 ≥3，实际 ${forwardEvents.length}`);
    assert(batchEvents.length >= 3, `批量执行审计事件应 ≥3，实际 ${batchEvents.length}`);
    assert(errorEvents.length >= 1, `应有转发失败审计事件，实际 ${errorEvents.length}`);
    const sample = batchEvents[0];
    assert(sample.meta && sample.meta.executionId && sample.meta.hostCount === 2, `批量审计 meta 异常：${JSON.stringify(sample.meta).slice(0, 200)}`);
    return `转发事件 ${forwardEvents.length} 条，批量事件 ${batchEvents.length} 条，失败事件 ${errorEvents.length} 条`;
  });

  /* ---------- 清理 ---------- */
  await cleanup({ createdRuleIds, createdHostIds, createdExecIds, auditIdsBefore, existingHostIds });
  return finish();
}

async function cleanup({ createdRuleIds, createdHostIds, createdExecIds, auditIdsBefore, existingHostIds }) {
  console.log("\n────────── 清理测试数据 ──────────");
  // 停止并删除测试规则
  for (const id of createdRuleIds) {
    try {
      await apiRequest("POST", `/api/forward/rules/${id}/stop`);
    } catch {
      /* ignore */
    }
    try {
      await apiRequest("DELETE", `/api/forward/rules/${id}`);
    } catch {
      /* ignore */
    }
  }
  // 删除测试主机
  for (const id of createdHostIds) {
    if (existingHostIds && existingHostIds.has(id)) continue;
    try {
      await apiRequest("DELETE", `/api/hosts/${id}`);
    } catch {
      /* ignore */
    }
  }
  // 从审计日志中移除本次测试产生的事件（逐条通过 API 无法删除单条，直接清理 data/audit.json 中本次新增的 id）
  try {
    const auditFile = path.join(ROOT, "data", "audit.json");
    if (fs.existsSync(auditFile) && auditIdsBefore) {
      // 通过 API 读取最新事件以拿到完整列表
      const r = await apiRequest("GET", "/api/audit?limit=200");
      const events = r.data?.events || [];
      const keep = events.filter((e) => auditIdsBefore.has(e.id));
      if (keep.length !== events.length) {
        // 写入后再通知服务失效缓存：通过 API 无法精确删除，故仅在服务停止后处理
        // 这里把需要移除的 id 记录下来，由 stopServer 之后在 main 外层处理
        cleanup.pendingAuditRemove = events.filter((e) => !auditIdsBefore.has(e.id)).map((e) => e.id);
      }
    }
  } catch {
    /* ignore */
  }
  // 从 batch-history.json 中移除本次测试产生的执行
  const histFile = path.join(ROOT, "data", "batch-history.json");
  try {
    if (fs.existsSync(histFile)) {
      const execSet = new Set(createdExecIds || []);
      // 也移除主机 meta 含 E2E 的主机历史
      const hostNameSet = new Set(["E2E-转发测试主机", "E2E-批量测试主机B"]);
      const raw = JSON.parse(fs.readFileSync(histFile, "utf8"));
      const list = Array.isArray(raw?.executions) ? raw.executions : [];
      const next = list.filter((e) => {
        if (execSet.has(e.id)) return false;
        if (/E2E-|batch-ok|before-exit|sleep 5|out-line/.test(e.command || "")) return false;
        if ((e.results || []).some((r) => hostNameSet.has(r.hostName))) return false;
        return true;
      });
      if (next.length !== list.length) {
        if (next.length === 0) fs.rmSync(histFile, { force: true });
        else fs.writeFileSync(histFile, JSON.stringify({ version: 1, executions: next }, null, 2));
      }
    }
  } catch (err) {
    console.warn("[cleanup] 清理 batch-history 失败：", err instanceof Error ? err.message : err);
  }
  // 数据文件中的规则：若 forwards.json 中已无规则则删除文件
  try {
    const fFile = path.join(ROOT, "data", "forwards.json");
    if (fs.existsSync(fFile)) {
      const raw = JSON.parse(fs.readFileSync(fFile, "utf8"));
      const list = Array.isArray(raw?.rules) ? raw.rules : [];
      if (list.length === 0) fs.rmSync(fFile, { force: true });
    }
  } catch {
    /* ignore */
  }
  stopEchoServers();
  console.log("  测试规则 / 主机 / 临时 HTTP 服务已清理");
}

async function flushAuditCleanup() {
  // 服务停止后清理本次新增审计事件（若服务仍在运行则保留，因审计缓存不会感知外部修改）
  const ids = cleanup.pendingAuditRemove;
  if (!ids || ids.length === 0) return;
  if (serverProc && !opts.noStart) {
    // 服务即将停止，直接操作文件
  }
  try {
    const auditFile = path.join(ROOT, "data", "audit.json");
    if (!fs.existsSync(auditFile)) return;
    const raw = JSON.parse(fs.readFileSync(auditFile, "utf8"));
    const list = Array.isArray(raw?.events) ? raw.events : [];
    const remove = new Set(ids);
    const next = list.filter((e) => !remove.has(e.id));
    if (next.length !== list.length) {
      fs.writeFileSync(auditFile, JSON.stringify({ version: 1, events: next }, null, 2));
      console.log(`  已清理本次验证新增的审计事件 ${list.length - next.length} 条`);
    }
  } catch (err) {
    console.warn("[cleanup] 清理审计失败：", err instanceof Error ? err.message : err);
  }
}

function finish() {
  const passed = results.filter((r) => r.ok).length;
  const failed = results.filter((r) => !r.ok).length;
  console.log("\n══════════ 验证摘要 ══════════");
  for (const r of results) {
    console.log(`  ${r.ok ? "\x1b[32mPASS\x1b[0m" : "\x1b[31mFAIL\x1b[0m"}  ${r.name}${r.detail ? ` — ${r.detail}` : ""}`);
  }
  console.log(`\n总计：${passed} 通过，${failed} 失败，共 ${results.length} 项\n`);
  return failed === 0 ? 0 : 1;
}

let exitCode = 1;
try {
  exitCode = await main();
} catch (err) {
  console.error("\n[verify-ops] 未捕获错误：", err);
  record("未捕获异常", false, err instanceof Error ? err.message : String(err));
  stopEchoServers();
  try {
    await cleanup({ createdRuleIds: [], createdHostIds: [], createdExecIds: [], auditIdsBefore: null, existingHostIds: null });
  } catch {
    /* ignore */
  }
  exitCode = 1;
} finally {
  stopServer();
  if (opts.keepServer && serverProc) {
    console.log("[server] --keep-server 已指定，跳过审计文件清理（服务仍在运行）");
  } else {
    if (serverProc !== null) await sleep(300);
    await flushAuditCleanup();
  }
}
process.exit(exitCode);
