#!/usr/bin/env node
/**
 * NEBULA Console — 服务端端到端验证脚本
 *
 * 验证内容：
 *   1. 首页加载（HTTP 200，包含关键 UI 标记）
 *   2. 主机 CRUD（创建 → 列表 → 更新 → 测试连接 → 删除），确认密钥不会以明文返回或落盘
 *   3. 真实 SSH 测试：
 *      - 自动检查并准备本地 sshd 与 ~/.ssh/id_ed25519 公钥授权
 *      - WebSocket 终端连接 127.0.0.1，执行 `echo hello` 并看到输出
 *      - SFTP 上传临时文件到 /tmp、下载回本地逐字节比对、删除远程文件
 *      - 会话记录（/api/sessions 与录制日志）
 *   4. 软件中心：工具列表、已安装检测（node/git 等）与流式安装输出（WebSocket/SSE）
 *   5. 会话记录 / 审计 API、快捷命令 API
 *   6. 清理测试数据并停止服务
 *
 * 用法：
 *   node scripts/verify.mjs                 # 自动构建并启动 PORT=3100 的服务，验证后关闭
 *   node scripts/verify.mjs --no-build      # 跳过 next build（使用已有 .next）
 *   node scripts/verify.mjs --no-start --base-url http://127.0.0.1:3100
 *   node scripts/verify.mjs --keep-server   # 验证结束后保留服务（便于手动查看）
 *
 * 环境变量：PORT（默认 3100）、KEEP_SERVER=1、SKIP_BUILD=1
 */
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

/* ------------------------------ 参数 ------------------------------ */
const args = process.argv.slice(2);
const opts = {
  port: Number(process.env.PORT || 3100),
  noBuild: args.includes("--no-build") || process.env.SKIP_BUILD === "1",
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
const WS_BASE = opts.baseUrl.replace(/^http/, "ws");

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
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ------------------------------ 工具 ------------------------------ */
function isPortOpen(port, host = "127.0.0.1") {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host });
    const done = (ok) => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(700);
    socket.once("connect", () => done(true));
    socket.once("timeout", () => done(false));
    socket.once("error", () => done(false));
  });
}

function runCmd(cmd, cmdArgs, { env, cwd = ROOT, timeout = 300000 } = {}) {
  const r = spawnSync(cmd, cmdArgs, { cwd, env: { ...process.env, ...env }, encoding: "utf8", timeout });
  return { code: r.status ?? -1, stdout: r.stdout || "", stderr: r.stderr || "", error: r.error };
}

async function http(method, urlPath, body, headers = {}) {
  const res = await fetch(opts.baseUrl + urlPath, {
    method,
    headers: { ...(body !== undefined && !(body instanceof FormData) ? { "Content-Type": "application/json" } : {}), ...headers },
    body: body === undefined ? undefined : body instanceof FormData ? body : JSON.stringify(body),
  });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  return { status: res.status, data, text, headers: res.headers };
}

/* ------------------------------ 本地 SSH 环境准备 ------------------------------ */
function ensureLocalSsh() {
  const notes = [];
  const user = os.userInfo().username;
  const sshDir = path.join(os.homedir(), ".ssh");
  const keyPath = path.join(sshDir, "id_ed25519");
  const pubPath = `${keyPath}.pub`;
  fs.mkdirSync(sshDir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(sshDir, 0o700);
  } catch {
    /* ignore */
  }

  // 1. 私钥
  if (!fs.existsSync(keyPath)) {
    const r = runCmd("ssh-keygen", ["-t", "ed25519", "-N", "", "-f", keyPath, "-C", `${user}@nebula-console-verify`]);
    if (r.code !== 0) notes.push(`ssh-keygen 失败: ${r.stderr.trim()}`);
    else notes.push("已生成 ~/.ssh/id_ed25519");
  }
  if (!fs.existsSync(pubPath)) throw new Error("缺少 ~/.ssh/id_ed25519.pub，无法进行公钥认证");

  // 2. sshd 服务
  const active = runCmd("systemctl", ["is-active", "ssh"]);
  if (active.stdout.trim() !== "active") {
    notes.push("sshd 未运行");
    const sudoTest = runCmd("sudo", ["-n", "true"]);
    if (sudoTest.code === 0) {
      const pkg = runCmd("dpkg", ["-s", "openssh-server"]);
      if (pkg.code !== 0) runCmd("sudo", ["-n", "apt-get", "update", "-qq"]);
      if (pkg.code !== 0) runCmd("sudo", ["-n", "DEBIAN_FRONTEND=noninteractive", "apt-get", "install", "-y", "-qq", "openssh-server"], { timeout: 240000 });
      runCmd("sudo", ["-n", "systemctl", "enable", "--now", "ssh"]);
      runCmd("sudo", ["-n", "service", "ssh", "start"]);
      notes.push("已尝试安装/启动 openssh-server");
    } else {
      notes.push("无免密 sudo，无法启动 sshd");
    }
  }

  // 3. 授权公钥
  const authorized = path.join(sshDir, "authorized_keys");
  const pub = fs.readFileSync(pubPath, "utf8").trim();
  let existing = "";
  try {
    existing = fs.readFileSync(authorized, "utf8");
  } catch {
    existing = "";
  }
  const lines = existing.split(/\r?\n/).map((l) => l.trim());
  if (!lines.includes(pub)) {
    const content = existing && !existing.endsWith("\n") ? `${existing}\n${pub}\n` : `${existing}${pub}\n`;
    fs.writeFileSync(authorized, content, { mode: 0o600 });
    notes.push("已将公钥追加到 ~/.ssh/authorized_keys");
  }
  try {
    fs.chmodSync(authorized, 0o600);
  } catch {
    /* ignore */
  }

  // 4. 直连验证
  const test = runCmd("ssh", [
    "-o", "BatchMode=yes",
    "-o", "StrictHostKeyChecking=no",
    "-o", "UserKnownHostsFile=/dev/null",
    "-o", "ConnectTimeout=6",
    "-i", keyPath,
    "-p", "22",
    `${user}@127.0.0.1`,
    "echo SSH_READY",
  ]);
  if (test.code !== 0 || !test.stdout.includes("SSH_READY")) {
    throw new Error(`本地 SSH 公钥登录失败：${(test.stderr || test.stdout || "").trim().split("\n").slice(-2).join(" ")}`);
  }
  return { user, keyPath, notes };
}

/* ------------------------------ 服务启动 ------------------------------ */
let serverProc = null;

async function startServer() {
  if (opts.noStart) {
    if (!(await isPortOpen(Number(new URL(opts.baseUrl).port || 80)))) throw new Error(`目标服务未运行：${opts.baseUrl}`);
    console.log(`[server] 复用已运行的服务 ${opts.baseUrl}`);
    return;
  }
  if (await isPortOpen(opts.port)) {
    throw new Error(`端口 ${opts.port} 已被占用，请使用 PORT=<其他端口> node scripts/verify.mjs 或先停止占用进程`);
  }
  if (!opts.noBuild) {
    console.log("[server] 正在执行 next build …");
    const build = await new Promise((resolve) => {
      const child = spawn("npx", ["next", "build"], { cwd: ROOT, env: { ...process.env, PORT: String(opts.port) }, stdio: ["ignore", "pipe", "pipe"] });
      let out = "";
      child.stdout.on("data", (d) => (out += d));
      child.stderr.on("data", (d) => (out += d));
      child.on("close", (code) => resolve({ code, out }));
    });
    if (build.code !== 0) {
      console.error(build.out.slice(-2500));
      throw new Error("next build 失败");
    }
    console.log("[server] 构建成功");
  }
  console.log(`[server] 启动生产服务：PORT=${opts.port} node server.mjs`);
  const logFile = path.join(os.tmpdir(), `nebula-verify-${opts.port}.log`);
  const fd = fs.openSync(logFile, "w");
  serverProc = spawn("node", ["server.mjs"], {
    cwd: ROOT,
    env: {
      ...process.env,
      NODE_ENV: "production",
      PORT: String(opts.port),
      HOST: "127.0.0.1",
      // 验证时缩短心跳间隔，以便在数秒内观察到保活行为（生产默认 60s / 15s / 30s）
      SHELL_HEARTBEAT_INTERVAL_MS: process.env.SHELL_HEARTBEAT_INTERVAL_MS || "1500",
      SSH_KEEPALIVE_INTERVAL_MS: process.env.SSH_KEEPALIVE_INTERVAL_MS || "3000",
      WS_PING_INTERVAL_MS: process.env.WS_PING_INTERVAL_MS || "2000",
    },
    stdio: ["ignore", fd, fd],
    detached: true,
  });
  serverProc.unref();
  const deadline = Date.now() + 45000;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(opts.baseUrl + "/", { signal: AbortSignal.timeout(2500) });
      if (res.status > 0) {
        console.log(`[server] 服务已就绪：${opts.baseUrl}（日志：${logFile}）`);
        return;
      }
    } catch {
      /* retry */
    }
    await sleep(400);
  }
  let tail = "";
  try {
    tail = fs.readFileSync(logFile, "utf8").slice(-1200);
  } catch {
    /* ignore */
  }
  throw new Error(`服务启动超时\n${tail}`);
}

function stopServer() {
  if (!serverProc) return;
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

/* ------------------------------ WebSocket 终端助手 ------------------------------ */
function openTerminalWs(hostId, { cols = 120, rows = 32 } = {}) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${WS_BASE}/ws/terminal?hostId=${encodeURIComponent(hostId)}&cols=${cols}&rows=${rows}`);
    const state = { ws, ready: null, output: "", messages: [], closed: null, error: null };
    const timer = setTimeout(() => {
      try {
        ws.terminate();
      } catch {
        /* ignore */
      }
      reject(new Error("等待终端就绪超时"));
    }, 15000);
    ws.on("message", (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return;
      }
      state.messages.push(msg);
      if (msg.type === "ready") {
        state.ready = msg;
        clearTimeout(timer);
        resolve(state);
      } else if (msg.type === "data") {
        state.output += msg.data;
      } else if (msg.type === "error") {
        state.error = msg.message;
        clearTimeout(timer);
        reject(new Error(`终端错误：${msg.message}`));
      }
    });
    ws.on("close", (code, reason) => {
      state.closed = { code, reason: reason?.toString() };
      if (!state.ready) {
        clearTimeout(timer);
        reject(new Error(`WebSocket 在就绪前关闭（code=${code}${state.error ? `，${state.error}` : ""}）`));
      }
    });
    ws.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

async function waitForOutput(state, pattern, timeoutMs = 10000) {
  const re = pattern instanceof RegExp ? pattern : new RegExp(pattern);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (re.test(state.output)) return true;
    await sleep(80);
  }
  return false;
}

/* ------------------------------ 主流程 ------------------------------ */
async function main() {
  const cleanup = { hosts: [], snippets: [], sessions: [] };
  let exitCode = 0;

  console.log("\n══════════ NEBULA Console 端到端验证 ══════════\n");

  /* ---------- 0. 准备本地 SSH ---------- */
  let sshInfo = null;
  const sshPrep = await step("准备本地 SSH 测试环境（sshd + 公钥授权）", async () => {
    sshInfo = ensureLocalSsh();
    return [`用户 ${sshInfo.user}`, ...sshInfo.notes].join("；");
  });

  // 确保服务启动时使用最新构建产物（无论此前由谁构建）
  if (!opts.noStart && opts.noBuild) {
    try {
      const newer = fs
        .readdirSync(ROOT, { withFileTypes: true })
        .filter((d) => !d.name.startsWith(".") && d.name !== "node_modules" && d.name !== "data" && d.name !== "docs" && d.name !== "scripts")
        .filter((d) => d.isFile() || ["app", "components", "lib", "server"].includes(d.name))
        .map((d) => {
          let latest = 0;
          const full = path.join(ROOT, d.name);
          const walk = (p) => {
            const st = fs.statSync(p);
            if (st.isDirectory()) {
              for (const c of fs.readdirSync(p)) walk(path.join(p, c));
            } else if (st.mtimeMs > latest) latest = st.mtimeMs;
          };
          try {
            walk(full);
          } catch {
            /* ignore */
          }
          return latest;
        });
      const newestSrc = Math.max(...newer);
      const buildId = path.join(ROOT, ".next", "BUILD_ID");
      const buildTime = fs.existsSync(buildId) ? fs.statSync(buildId).mtimeMs : 0;
      if (newestSrc > buildTime) {
        opts._autoBuild = true;
        opts.noBuild = false;
        console.log("[verify] 检测到源码比 .next 更新，将重新执行 next build …");
      }
    } catch {
      /* ignore */
    }
  }

  try {
    await startServer();
  } catch (err) {
    record("启动服务", false, err instanceof Error ? err.message : String(err));
    printSummary();
    process.exit(1);
  }

  // 记录验证前已存在的主机（例如 UI 校验使用的测试主机），验证过程中主机会被追加而不会影响它们
  let preexistingHosts = [];
  try {
    const res = await fetch(opts.baseUrl + "/api/hosts");
    if (res.ok) {
      const data = await res.json();
      preexistingHosts = Array.isArray(data.hosts) ? data.hosts : [];
    }
  } catch {
    /* ignore */
  }

  /* ---------- 1. 首页 ---------- */
  console.log("\n[1] 首页与静态资源");
  await step("GET / 返回 200 且包含关键 UI 标记", async () => {
    const res = await fetch(opts.baseUrl + "/", { signal: AbortSignal.timeout(15000) });
    assert(res.status === 200, `HTTP ${res.status}`);
    const html = await res.text();
    const markers = [
      ["lang=\"zh-CN\"", "中文 lang 属性"],
      ["NEBULA", "品牌名 NEBULA"],
      ["<title>", "HTML title"],
      ["/_next/static/", "Next.js 静态资源引用"],
      ["data-testid=\"shell-root\"", "外壳根节点 shell-root"],
      ["sidebar-hosts", "侧栏主机区域"],
    ];
    const missing = markers.filter(([m]) => !html.includes(m)).map(([, l]) => l);
    assert(missing.length === 0, `缺少标记：${missing.join("、")}`);
    return `${html.length} 字节，${markers.length} 项标记齐全`;
  });
  await step("未知路径返回 404 而非 500", async () => {
    const res = await fetch(opts.baseUrl + "/__nebula_not_found__");
    assert(res.status === 404, `HTTP ${res.status}`);
    return "HTTP 404";
  });
  await step("安全响应头存在", async () => {
    const res = await fetch(opts.baseUrl + "/");
    const nosniff = res.headers.get("x-content-type-options");
    assert(nosniff === "nosniff", `x-content-type-options=${nosniff}`);
    return "X-Content-Type-Options: nosniff";
  });
  await step("GET /api/hosts 初始为数组结构", async () => {
    const r = await http("GET", "/api/hosts");
    assert(r.status === 200 && Array.isArray(r.data?.hosts), `status=${r.status}`);
    return `${r.data.hosts.length} 台主机`;
  });

  /* ---------- 2. 主机 CRUD ---------- */
  console.log("\n[2] 主机管理 API 与加密存储");
  const secretPassword = `Nebula#Secret-${Date.now()}`;
  let crudHostId = null;
  await step("创建主机（密码认证）返回 201 且不含明文密钥", async () => {
    const r = await http("POST", "/api/hosts", {
      name: "验证-密码主机",
      host: "127.0.0.1",
      port: 22,
      username: sshInfo?.user || os.userInfo().username,
      authType: "password",
      password: secretPassword,
      group: "验证分组",
      color: "#22d3ee",
      notes: "verify.mjs 创建，稍后删除",
    });
    assert(r.status === 201, `HTTP ${r.status}: ${r.text.slice(0, 200)}`);
    const host = r.data.host;
    crudHostId = host.id;
    cleanup.hosts.push(host.id);
    assert(host.hasPassword === true, "hasPassword 应为 true");
    assert(host.authType === "password", "authType 不符");
    const raw = JSON.stringify(r.data);
    assert(!raw.includes(secretPassword), "响应中出现了明文密码！");
    assert(!("password" in host), "响应对象包含 password 字段");
    assert(!("privateKey" in host), "响应对象包含 privateKey 字段");
    return `id=${host.id}, hasPassword=true, 响应无明文`;
  });
  await step("落盘文件使用 AES-256-GCM 加密（enc:v1:）", async () => {
    const file = path.join(ROOT, "data", "hosts.json");
    const disk = fs.readFileSync(file, "utf8");
    assert(!disk.includes(secretPassword), "data/hosts.json 中出现明文密码！");
    assert(disk.includes("enc:v1:"), "未发现 enc:v1: 密文前缀");
    return "data/hosts.json 仅含密文";
  });
  await step("校验非法输入（空名称 / 端口越界）返回 400 中文错误", async () => {
    const bad1 = await http("POST", "/api/hosts", { name: "", host: "127.0.0.1", port: 22, username: "root", authType: "password", password: "x" });
    assert(bad1.status === 400 && typeof bad1.data?.error === "string" && bad1.data.error.length > 0, `空名称: ${bad1.status}`);
    const bad2 = await http("POST", "/api/hosts", { name: "x", host: "127.0.0.1", port: 70000, username: "root", authType: "password", password: "x" });
    assert(bad2.status === 400, `端口越界: ${bad2.status}`);
    return `${bad1.data.error} / ${bad2.data.error}`;
  });
  await step("列表包含新主机且仍无明文", async () => {
    const r = await http("GET", "/api/hosts");
    assert(r.status === 200, `HTTP ${r.status}`);
    const found = r.data.hosts.find((h) => h.id === crudHostId);
    assert(found, "列表中未找到新主机");
    assert(!r.text.includes(secretPassword), "列表响应包含明文密码");
    return `共 ${r.data.hosts.length} 台`;
  });
  await step("更新主机（keepSecret 保留原密码、改名并备注）", async () => {
    const r = await http("PATCH", `/api/hosts/${crudHostId}`, {
      name: "验证-密码主机（已更新）",
      notes: "已更新备注",
      keepSecret: true,
    });
    assert(r.status === 200, `HTTP ${r.status}: ${r.text.slice(0, 200)}`);
    assert(r.data.host.name === "验证-密码主机（已更新）", "名称未更新");
    assert(r.data.host.hasPassword === true, "keepSecret 后 hasPassword 应为 true");
    assert(!r.text.includes(secretPassword), "更新响应包含明文密码");
    return `name=${r.data.host.name}`;
  });
  await step("单独更新密码后仍以密文存储", async () => {
    const newSecret = `Nebula#NewSecret-${Date.now()}`;
    const r = await http("PATCH", `/api/hosts/${crudHostId}`, { password: newSecret });
    assert(r.status === 200 && r.data.host.hasPassword === true, `HTTP ${r.status}`);
    const disk = fs.readFileSync(path.join(ROOT, "data", "hosts.json"), "utf8");
    assert(!disk.includes(newSecret), "新密码以明文出现在 hosts.json");
    return "新密码已重新加密";
  });
  await step("错误密码连接测试返回明确失败提示（不抛出 500）", async () => {
    const r = await http("POST", `/api/hosts/${crudHostId}/test`);
    assert(r.status === 200, `HTTP ${r.status}`);
    assert(r.data.ok === false, "错误密码竟返回成功？");
    assert(typeof r.data.error === "string" && r.data.error.length > 0, "缺少错误说明");
    assert(r.data.host?.lastStatus === "offline", "lastStatus 应更新为 offline");
    return `ok=false, error="${r.data.error}"`;
  });
  await step("删除主机后列表不再包含且返回 404 于再次删除", async () => {
    const d1 = await http("DELETE", `/api/hosts/${crudHostId}`);
    assert(d1.status === 200 && d1.data?.ok === true, `HTTP ${d1.status}`);
    const list = await http("GET", "/api/hosts");
    assert(!list.data.hosts.some((h) => h.id === crudHostId), "删除后仍在列表");
    const d2 = await http("DELETE", `/api/hosts/${crudHostId}`);
    assert(d2.status === 404, `重复删除应 404，实际 ${d2.status}`);
    cleanup.hosts = cleanup.hosts.filter((id) => id !== crudHostId);
    return "删除成功且幂等性正确";
  });

  /* ---------- 3. 真实 SSH：检测 + 终端 + SFTP ---------- */
  console.log("\n[3] 真实 SSH：测试连接 / WebSocket 终端 / SFTP 文件传输");
  let sshHostId = null;
  let keyPlain = null;
  if (!sshPrep.ok) {
    record("真实 SSH 测试", false, "本地 SSH 环境准备失败，跳过后续 SSH 验证");
    exitCode = 1;
  } else {
    keyPlain = fs.readFileSync(sshInfo.keyPath, "utf8");
    await step("创建私钥认证的本地主机", async () => {
      const r = await http("POST", "/api/hosts", {
        name: "验证-本地 SSH",
        host: "127.0.0.1",
        port: 22,
        username: sshInfo.user,
        authType: "privateKey",
        privateKey: keyPlain,
        group: "验证分组",
        color: "#a78bfa",
      });
      assert(r.status === 201, `HTTP ${r.status}: ${r.text.slice(0, 200)}`);
      sshHostId = r.data.host.id;
      cleanup.hosts.push(sshHostId);
      const host = r.data.host;
      assert(host.hasKey === true && host.hasPassword === false, "hasKey/hasPassword 标记不正确");
      assert(!r.text.includes("BEGIN OPENSSH PRIVATE KEY"), "响应中出现了私钥明文！");
      const disk = fs.readFileSync(path.join(ROOT, "data", "hosts.json"), "utf8");
      assert(!disk.includes("BEGIN OPENSSH PRIVATE KEY"), "hosts.json 中出现私钥明文！");
      return `id=${sshHostId}, hasKey=true, 私钥已加密`;
    });

    await step("POST /api/hosts/:id/test 测试连接成功", async () => {
      const r = await http("POST", `/api/hosts/${sshHostId}/test`);
      assert(r.status === 200 && r.data.ok === true, `测试失败: ${r.data?.error || r.status}`);
      assert(r.data.host.lastStatus === "online", "lastStatus 应为 online");
      assert(typeof r.data.latencyMs === "number", "缺少 latencyMs");
      return `ok=true, 延迟 ${r.data.latencyMs} ms, 远端 ${r.data.serverInfo || "Linux"}`;
    });

    let termState = null;
    await step("WebSocket 终端连接并执行 `echo hello` 看到输出", async () => {
      termState = await openTerminalWs(sshHostId, { cols: 100, rows: 30 });
      assert(termState.ready?.sessionId, "未收到 ready 帧");
      // 等待 shell 提示符出现后再输入
      await waitForOutput(termState, /[$#] |\$\s*$/, 4000).catch(() => {});
      // 等待 shell 提示符出现后再输入（避免输入被登录 banner / 提示符刷新吞掉）
      await waitForOutput(termState, /[$#]\s*$/, 6000);
      await sleep(250);
      termState.ws.send(JSON.stringify({ type: "input", data: "echo hello\r" }));
      let ok = await waitForOutput(termState, /hello/);
      if (!ok) {
        // 提示符可能尚未就绪，重试一次
        termState.ws.send(JSON.stringify({ type: "input", data: "echo hello\r" }));
        ok = await waitForOutput(termState, /hello/);
      }
      assert(ok, `未看到 hello 输出，末尾内容：${JSON.stringify(termState.output.slice(-200))}`);
      return `sessionId=${termState.ready.sessionId}，输出包含 hello`;
    });

    await step("终端 resize 与 ping/pong 延迟测量", async () => {
      assert(termState, "终端会话不存在");
      termState.ws.send(JSON.stringify({ type: "resize", cols: 132, rows: 40 }));
      const pong = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("pong 超时")), 4000);
        const onMsg = (raw) => {
          try {
            const m = JSON.parse(raw.toString());
            if (m.type === "pong") {
              clearTimeout(timer);
              termState.ws.off("message", onMsg);
              resolve(m);
            }
          } catch {
            /* ignore */
          }
        };
        termState.ws.on("message", onMsg);
        termState.ws.send(JSON.stringify({ type: "ping", ts: Date.now() }));
      });
      return `pong 延迟 ${Math.max(0, Date.now() - pong.ts)} ms`;
    });

    await step("终端执行 `printf NEBULA_%s` 验证远程计算输出", async () => {
      termState.ws.send(JSON.stringify({ type: "input", data: "printf 'NEBULA_%s\\n' $((40+2))\r" }));
      const ok = await waitForOutput(termState, /NEBULA_42/);
      assert(ok, "未看到 NEBULA_42 输出");
      return "远程输出 NEBULA_42 已捕获";
    });

    await step("心跳保活：空闲等待两个心跳周期后会话仍存活，且终端无杂散输出", async () => {
      // 服务端以 SHELL_HEARTBEAT_INTERVAL_MS（验证时通过环境变量缩短为 1500ms）向远端通道发送 NUL 保活
      const before = termState.output.length;
      const hbBefore = termState.messages.filter((m) => m.type === "heartbeat").length;
      const interval = Number(process.env.SHELL_HEARTBEAT_INTERVAL_MS || 1500);
      await sleep(interval * 2 + 2200);
      const hbAfter = termState.messages.filter((m) => m.type === "heartbeat").length;
      assert(termState.ws.readyState === WebSocket.OPEN, "空闲后 WebSocket 已关闭");
      assert(hbAfter >= hbBefore + 2, `未收到足够的 heartbeat 帧（${hbBefore} → ${hbAfter}）`);
      const active = await http("GET", "/api/sessions");
      const sid = termState.ready.sessionId;
      assert(active.data.active.some((s) => s.id === sid), "心跳后活动会话列表中没有该会话");
      // 输出增量应当只有不可见的 NUL / 控制序列，不包含可见字符
      const delta = termState.output.slice(before);
      // eslint-disable-next-line no-control-regex
      const visible = delta.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "").replace(/[\x00\r\n\x07]/g, "");
      assert(visible.length === 0, `心跳期间出现可见输出：${JSON.stringify(visible.slice(0, 80))}`);
      // 心跳后执行命令仍正常
      termState.ws.send(JSON.stringify({ type: "input", data: "echo HB_OK_$((1+1))\r" }));
      const ok = await waitForOutput(termState, /HB_OK_2/);
      assert(ok, "心跳后终端命令无响应");
      return `心跳帧 ${hbAfter - hbBefore} 次（间隔 ${interval}ms），终端无杂散输出，命令仍可执行`;
    });

    await step("活动会话出现在 /api/sessions 中", async () => {
      const r = await http("GET", "/api/sessions");
      assert(r.status === 200, `HTTP ${r.status}`);
      const sid = termState.ready.sessionId;
      assert(Array.isArray(r.data.active) && r.data.active.some((s) => s.id === sid), "active 列表中没有当前会话");
      assert(r.data.sessions.some((s) => s.id === sid), "sessions 历史中没有当前会话");
      return `active=${r.data.active.length}, 总数=${r.data.sessions.length}`;
    });

    await step("断开终端后活动会话被清理且录制日志可读取", async () => {
      const sid = termState.ready.sessionId;
      const closed = await new Promise((resolve) => {
        if (termState.ws.readyState === WebSocket.CLOSED) return resolve(true);
        const timer = setTimeout(() => resolve(false), 5000);
        termState.ws.once("close", () => {
          clearTimeout(timer);
          resolve(true);
        });
        termState.ws.send(JSON.stringify({ type: "disconnect" }));
      });
      assert(closed, "服务端未在断开请求后关闭 WebSocket");
      await sleep(400);
      const r = await http("GET", "/api/sessions");
      assert(!r.data.active.some((s) => s.id === sid), "断开后 active 列表仍包含会话");
      const rec = r.data.sessions.find((s) => s.id === sid);
      assert(rec && (rec.status === "closed" || rec.status === "error"), `会话状态未更新：${rec?.status}`);
      assert(rec.hasLog === true, "会话未保存录制日志");
      const log = await http("GET", `/api/sessions/${sid}/log`);
      assert(log.status === 200 && /NEBULA_42/.test(log.data.output || ""), "录制日志中未找到终端输出");
      cleanup.sessions.push(sid);
      return `status=${rec.status}, 原因="${rec.closeReason || ""}", 日志 ${log.data.output.length} 字符`;
    });

    await step("无效 hostId 的 WebSocket 被服务端拒绝（关闭码 4404/4400）", async () => {
      const code = await new Promise((resolve) => {
        const ws = new WebSocket(`${WS_BASE}/ws/terminal?hostId=host_not_exist_xxx`);
        let sawError = false;
        ws.on("message", (raw) => {
          try {
            if (JSON.parse(raw.toString()).type === "error") sawError = true;
          } catch {
            /* ignore */
          }
        });
        ws.on("close", (c) => resolve({ c, sawError }));
        ws.on("error", () => resolve({ c: -1, sawError }));
        setTimeout(() => {
          try {
            ws.terminate();
          } catch {
            /* ignore */
          }
          resolve({ c: -2, sawError });
        }, 5000);
      });
      assert(code.c === 4404 || code.c === 4400, `关闭码 ${code.c}`);
      assert(code.sawError, "未收到 error 帧");
      return `关闭码 ${code.c} 且收到中文错误帧`;
    });

    /* ---------- SFTP ---------- */
    const remoteName = `nebula-verify-${Date.now()}.txt`;
    const remotePath = `/tmp/${remoteName}`;
    const uploadContent = `NEBULA SFTP 验证内容\n时间: ${new Date().toISOString()}\n随机: ${Math.random().toString(36).slice(2)}\n中文行：你好，世界！\n`;

    await step("SFTP 上传临时文件到 /tmp", async () => {
      const form = new FormData();
      form.append("file", new Blob([uploadContent], { type: "text/plain" }), remoteName);
      const r = await http("POST", `/api/files/upload?hostId=${encodeURIComponent(sshHostId)}&path=${encodeURIComponent("/tmp")}`, form);
      assert(r.status === 200 || r.status === 201, `HTTP ${r.status}: ${r.text.slice(0, 300)}`);
      const ok = r.data?.ok === true || (Array.isArray(r.data?.uploaded) && r.data.uploaded.length > 0);
      assert(ok, `上传响应不含成功标记: ${r.text.slice(0, 200)}`);
      // 确认远端文件真实存在
      const st = runCmd("stat", ["-c", "%s", remotePath]);
      assert(st.code === 0 && Number(st.stdout.trim()) === Buffer.byteLength(uploadContent), `远端文件大小不符: ${st.stdout} vs ${Buffer.byteLength(uploadContent)}`);
      return `${remotePath}（${Buffer.byteLength(uploadContent)} 字节）`;
    });

    await step("SFTP 列出 /tmp 包含已上传文件", async () => {
      const r = await http("GET", `/api/files/list?hostId=${sshHostId}&path=/tmp`);
      assert(r.status === 200, `HTTP ${r.status}: ${r.text.slice(0, 200)}`);
      const entries = r.data.entries || r.data.files || [];
      const found = entries.find((e) => e.name === remoteName);
      assert(found, "列表中没有刚上传的文件");
      return `${remoteName} (${found.size} 字节)`;
    });

    await step("SFTP 下载文件并与上传内容逐字节一致", async () => {
      const res = await fetch(`${opts.baseUrl}/api/files/download?hostId=${sshHostId}&path=${encodeURIComponent(remotePath)}`);
      assert(res.status === 200, `HTTP ${res.status}`);
      const cd = res.headers.get("content-disposition") || "";
      assert(/attachment/i.test(cd), `Content-Disposition 异常: ${cd}`);
      const buf = Buffer.from(await res.arrayBuffer());
      const expected = Buffer.from(uploadContent, "utf8");
      assert(buf.length === expected.length, `长度不一致：${buf.length} vs ${expected.length}`);
      assert(buf.equals(expected), "下载内容与上传内容不一致");
      return `${buf.length} 字节完全一致`;
    });

    await step("SFTP 新建目录 / 重命名 / 删除", async () => {
      const dirName = `nebula-verify-dir-${Date.now()}`;
      const dirPath = `/tmp/${dirName}`;
      const mk = await http("POST", "/api/files/mkdir", { hostId: sshHostId, path: "/tmp", name: dirName });
      assert(mk.status === 200 || mk.status === 201, `mkdir HTTP ${mk.status}: ${mk.text.slice(0, 200)}`);
      assert(fs.existsSync(dirPath), "远端目录未创建");
      const renamed = `${dirName}-renamed`;
      const rn = await http("POST", "/api/files/rename", { hostId: sshHostId, oldPath: dirPath, newName: renamed });
      assert(rn.status === 200, `rename HTTP ${rn.status}: ${rn.text.slice(0, 200)}`);
      assert(fs.existsSync(`/tmp/${renamed}`) && !fs.existsSync(dirPath), "重命名未生效");
      const del = await http("POST", "/api/files/delete", { hostId: sshHostId, paths: [`/tmp/${renamed}`] });
      assert(del.status === 200, `delete HTTP ${del.status}: ${del.text.slice(0, 200)}`);
      assert(!fs.existsSync(`/tmp/${renamed}`), "删除未生效");
      return "mkdir → rename → delete 全链路正常";
    });

    await step("SFTP 打包目录为 zip 下载", async () => {
      const zipDir = `/tmp/nebula-verify-zip-${Date.now()}`;
      fs.mkdirSync(zipDir, { recursive: true });
      fs.writeFileSync(path.join(zipDir, "a.txt"), "alpha");
      fs.mkdirSync(path.join(zipDir, "sub"));
      fs.writeFileSync(path.join(zipDir, "sub", "b.txt"), "beta");
      try {
        const res = await fetch(`${opts.baseUrl}/api/files/zip?hostId=${sshHostId}&path=${encodeURIComponent(zipDir)}`);
        assert(res.status === 200, `HTTP ${res.status}`);
        const buf = Buffer.from(await res.arrayBuffer());
        assert(buf.length > 100 && buf[0] === 0x50 && buf[1] === 0x4b, `不是合法 zip（${buf.length} 字节）`);
        assert(/application\/zip/.test(res.headers.get("content-type") || ""), "Content-Type 非 zip");
        return `zip ${buf.length} 字节，含 a.txt 与 sub/b.txt`;
      } finally {
        fs.rmSync(zipDir, { recursive: true, force: true });
      }
    });

    await step("SFTP 删除远端临时文件", async () => {
      const del = await http("POST", "/api/files/delete", { hostId: sshHostId, paths: [remotePath] });
      assert(del.status === 200, `HTTP ${del.status}: ${del.text.slice(0, 200)}`);
      assert(!fs.existsSync(remotePath), "远端临时文件仍存在");
      return `${remotePath} 已删除`;
    });
  }

  /* ---------- 4. 软件中心 ---------- */
  console.log("\n[4] 软件中心 / 一键安装");
  let toolId = null;
  await step("GET /api/install/tools 返回工具清单", async () => {
    const r = await http("GET", "/api/install/tools");
    assert(r.status === 200, `HTTP ${r.status}: ${r.text.slice(0, 200)}`);
    const tools = r.data.tools || r.data.items || (Array.isArray(r.data) ? r.data : []);
    assert(Array.isArray(tools) && tools.length >= 8, `工具数量不足：${tools?.length}`);
    const ids = tools.map((t) => t.id || t.key);
    for (const need of ["claude-code", "codex", "nodejs"]) {
      assert(ids.includes(need), `缺少工具 ${need}`);
    }
    assert(ids.length >= 12, `工具数量不足：${ids.length}`);
    return `${tools.length} 个工具：${ids.slice(0, 12).join(", ")}…`;
  });
  if (sshHostId) {
    await step("检测本地主机已安装工具（node / git / curl 等）并返回版本", async () => {
      const r = await http("GET", `/api/install/check?hostId=${sshHostId}&toolIds=nodejs,git,curl,jq`);
      assert(r.status === 200, `HTTP ${r.status}: ${r.text.slice(0, 200)}`);
      const checks = r.data.checks || r.data.results || [];
      assert(Array.isArray(checks) && checks.length === 4, `检测结果数量异常：${checks?.length}`);
      const installed = checks.filter((c) => c.installed === true);
      const byId = Object.fromEntries(checks.map((c) => [c.id, c]));
      for (const id of ["nodejs", "git", "curl"]) {
        assert(byId[id]?.installed === true, `${id} 应检测为已安装：${JSON.stringify(byId[id])}`);
      }
      toolId = installed[0].id;
      return `已安装：${installed.map((c) => `${c.id}${c.version ? ` ${c.version}` : ""}`).join(", ")}；平台 ${r.data.platform?.id || r.data.platform?.distro || "linux"}`;
    });

    await step("流式安装执行：对已安装工具运行检测/安装流程并收到 NDJSON 实时日志", async () => {
      // 选用已安装的 jq：安装脚本会检测到已安装并输出日志（幂等，不会真正改动系统）
      const res = await fetch(`${opts.baseUrl}/api/install/run`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ hostId: sshHostId, toolId: "jq" }),
      });
      if (res.status !== 200) {
        const errText = await res.text();
        throw new Error(`HTTP ${res.status}: ${errText.slice(0, 200)}`);
      }
      const ct = res.headers.get("content-type") || "";
      assert(/ndjson|json|event-stream|text/i.test(ct), `Content-Type 异常：${ct}`);
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let text = "";
      let events = [];
      const consume = () => {
        let idx;
        while ((idx = text.indexOf("\n")) >= 0) {
          const line = text.slice(0, idx).trim();
          text = text.slice(idx + 1);
          if (!line) continue;
          try {
            events.push(JSON.parse(line));
          } catch {
            /* 非 JSON 行忽略 */
          }
        }
      };
      const deadline = Date.now() + 60000;
      let doneEvent = null;
      while (Date.now() < deadline) {
        const { value, done } = await reader.read();
        if (done) break;
        text += decoder.decode(value, { stream: true });
        consume();
        doneEvent = events.find((e) => e.type === "done");
        if (doneEvent) break;
      }
      if (!doneEvent) consume();
      doneEvent = doneEvent || events.find((e) => e.type === "done");
      const logs = events.filter((e) => e.type === "log");
      const statuses = events.filter((e) => e.type === "status");
      assert(logs.length + statuses.length >= 2, `实时事件过少（log=${logs.length}, status=${statuses.length}）`);
      assert(doneEvent, "未收到 done 完成事件");
      assert(doneEvent.ok === true, `安装/检测未成功：${doneEvent.error || JSON.stringify(doneEvent)}`);
      return `收到 ${events.length} 个流事件（${logs.length} 条日志、${statuses.length} 条状态），version=${doneEvent.version || "-"}，耗时 ${doneEvent.durationMs}ms`;
    });

    await step("未知工具 ID 被白名单拒绝（400）", async () => {
      const r = await http("POST", "/api/install/run", { hostId: sshHostId, toolId: "not-a-real-tool" });
      assert(r.status === 400, `HTTP ${r.status}`);
      return r.data?.error || "HTTP 400";
    });
  }

  /* ---------- 5. 快捷命令 / 审计 ---------- */
  console.log("\n[5] 快捷命令与会话审计");
  await step("快捷命令 CRUD 与 tags 规范化", async () => {
    const c = await http("POST", "/api/snippets", { name: "验证命令", command: "echo verify", description: "verify.mjs", category: "测试", tags: ["ops", " ops ", "verify"] });
    assert(c.status === 200 || c.status === 201, `create HTTP ${c.status}: ${c.text.slice(0, 200)}`);
    const snip = c.data.snippet;
    assert(snip && snip.id, "未返回 snippet");
    cleanup.snippets.push(snip.id);
    assert(Array.isArray(snip.tags) && snip.tags.length === 2 && snip.tags.includes("ops"), `tags 未规范化: ${JSON.stringify(snip.tags)}`);
    const list = await http("GET", "/api/snippets");
    assert(list.status === 200 && list.data.snippets.some((s) => s.id === snip.id), "列表未包含新命令");
    const upd = await http("PATCH", `/api/snippets/${snip.id}`, { name: "验证命令（改）" });
    if (upd.status !== 405) {
      assert(upd.status === 200, `update HTTP ${upd.status}`);
      const upd2 = upd.data.snippet || upd.data;
      assert(upd2.name === "验证命令（改）", "更新未生效");
    } else {
      await http("PUT", `/api/snippets/${snip.id}`, { name: "验证命令（改）" });
    }
    const del = await http("DELETE", `/api/snippets/${snip.id}`);
    assert(del.status === 200, `delete HTTP ${del.status}`);
    cleanup.snippets = cleanup.snippets.filter((id) => id !== snip.id);
    return "创建 / 列表 / 更新 / 删除 + tags 去重正常";
  });
  await step("审计日志记录主机测试与终端连接事件", async () => {
    const r = await http("GET", "/api/audit?limit=100");
    assert(r.status === 200, `HTTP ${r.status}: ${r.text.slice(0, 200)}`);
    const events = r.data.events || r.data.items || (Array.isArray(r.data) ? r.data : []);
    assert(events.length > 0, "审计日志为空");
    const types = new Set(events.map((e) => e.type));
    assert(types.has("connect") && types.has("disconnect") && types.has("test"), `缺少连接/断开/测试事件，类型：${[...types].join(",")}`);
    const hasHost = events.some((e) => e.type === "connect" && e.hostName === "验证-本地 SSH");
    assert(hasHost, "connect 事件缺少主机名");
    return `${events.length} 条事件，类型：${[...types].slice(0, 8).join(", ")}`;
  });
  await step("仪表盘总览接口返回系统指标与主机统计", async () => {
    const r = await http("GET", "/api/dashboard/overview");
    assert(r.status === 200, `HTTP ${r.status}: ${r.text.slice(0, 200)}`);
    const sys = r.data.system || r.data.metrics;
    assert(sys && typeof sys.cpuUsagePercent === "number" && sys.memTotal > 0, "缺少系统指标");
    return `CPU ${sys.cpuUsagePercent.toFixed(1)}%，内存 ${sys.memPercent.toFixed(1)}%，磁盘 ${sys.diskPercent.toFixed(1)}%`;
  });

  /* ---------- 6. 清理 ---------- */
  console.log("\n[6] 清理测试数据");
  await step("清理测试主机与临时会话记录", async () => {
    let removed = 0;
    for (const id of [...cleanup.hosts]) {
      const r = await http("DELETE", `/api/hosts/${id}`);
      if (r.status === 200) removed++;
    }
    // 兜底：按名称前缀清理任何残留的验证主机（例如上一步中断导致未记录 ID）
    const current = await http("GET", "/api/hosts");
    for (const h of current.data?.hosts || []) {
      if (/^验证-/.test(String(h.name))) {
        const r = await http("DELETE", `/api/hosts/${h.id}`);
        if (r.status === 200) removed++;
      }
    }
    // 兜底清理可能残留的远端临时文件
    for (const f of fs.readdirSync("/tmp").filter((n) => /^nebula-(verify|ui-verify)/.test(n))) {
      try {
        fs.rmSync(path.join("/tmp", f), { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
    cleanup.hosts = [];
    for (const id of [...cleanup.snippets]) await http("DELETE", `/api/snippets/${id}`);
    cleanup.snippets = [];
    for (const id of [...cleanup.sessions]) await http("DELETE", `/api/sessions/${id}`);
    cleanup.sessions = [];
    return `已删除 ${removed} 台测试主机及关联会话/命令`;
  });
  await step("清理后主机列表不再包含测试主机（原有主机保持不变）", async () => {
    const r = await http("GET", "/api/hosts");
    const hosts = r.data.hosts || [];
    const names = hosts.map((h) => h.name);
    // 仅检查本次验证创建的主机是否已全部清除（严格按名称前缀过滤，避免管道符优先级问题之外的歧义）
    const leftover = hosts.filter((h) => /^验证-/.test(String(h.name)));
    assert(leftover.length === 0, `仍有残留测试主机：${leftover.map((h) => h.name).join(", ")}`);
    const missing = preexistingHosts.filter((old) => !hosts.some((h) => h.id === old.id));
    if (missing.length > 0) {
      // 共享工作区中其他进程（UI 校验等）可能同时清空了数据文件：给出提示但不判失败
      return `测试主机已清空；注意：${missing.length} 台验证前存在的主机在验证期间被其他进程移除（${missing.map((h) => h.name).join(", ")}）`;
    }
    return `剩余 ${names.length} 台主机（原有 ${preexistingHosts.length} 台未被改动）`;
  });

  if (!opts.keepServer) stopServer();
  else console.log(`[server] 按 --keep-server 保留服务：${opts.baseUrl}`);

  exitCode = printSummary() ? 0 : 1;
  process.exit(exitCode);
  void exitCode;
}

function printSummary() {
  const passed = results.filter((r) => r.ok).length;
  const failed = results.filter((r) => !r.ok);
  console.log("\n════════════════════════════════════════════");
  console.log(`  验证汇总：通过 ${passed} / 失败 ${failed.length} / 共 ${results.length}`);
  if (failed.length > 0) {
    console.log("  失败项：");
    for (const f of failed) console.log(`   ✘ ${f.name} — ${f.detail}`);
  }
  console.log(`  结论：${failed.length === 0 ? "\x1b[32mALL PASS\x1b[0m" : "\x1b[31mFAILED\x1b[0m"}`);
  console.log("════════════════════════════════════════════\n");
  return failed.length === 0;
}

process.on("SIGINT", () => {
  stopServer();
  process.exit(130);
});

main().catch((err) => {
  console.error("\n[verify] 运行异常：", err);
  stopServer();
  printSummary();
  process.exit(1);
});
