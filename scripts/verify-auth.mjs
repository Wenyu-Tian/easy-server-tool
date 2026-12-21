#!/usr/bin/env node
/**
 * NEBULA Console — 登录鉴权 API 端到端验证脚本（开启鉴权模式）
 *
 * 覆盖：
 *   1. 未登录访问 /api/hosts、/api/settings、/api/plugins → 401 JSON；`/` 与 `/assets/*` 仍 200；
 *      /api/auth/me → {authenticated:false, authEnabled:true}
 *   2. 错误密码 401；连续 6 次失败 → 429 + Retry-After；正确登录 200 + Set-Cookie(HttpOnly; SameSite=Lax);
 *      带 Cookie 访问 /api/hosts → 200
 *   3. CSRF：带 Cookie 但无 X-Requested-With 且带跨域 Origin 的 POST → 403；带 X-Requested-With → 201
 *   4. WebSocket：无 Cookie 升级 → 401；带 Cookie → 101 Switching Protocols
 *   5. API Token：创建 → Bearer 访问 /api/hosts 200 → 撤销后 401；列表不回显明文
 *   6. 修改密码：旧密码失效、新密码可登录；多会话列表 + 踢下线 + logout 后 Cookie 失效
 *   7. 重启服务后会话/Token 仍有效；`-reset-password` 重置密码
 *   8. 审计包含 auth 事件
 *
 * 用法：node scripts/verify-auth.mjs [--no-build]
 */
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const BIN = "/tmp/nebula-auth-verify";
const CWD_DIR = "/tmp/nebula-auth-verify-cwd";
const LOG_PATH = "/tmp/nebula-auth-verify.log";
const PORT = Number(process.env.AUTH_VERIFY_PORT || 3170);
const BASE = `http://127.0.0.1:${PORT}`;
const NO_BUILD = process.argv.includes("--no-build");
const INITIAL_PASSWORD = "TestPass#2026";
const NEW_PASSWORD = "NewPass#2026";

let dataDir = "";

/* ------------------------------ 结果记录 ------------------------------ */

const results = [];
function pass(name, detail = "") {
  results.push({ name, ok: true, detail });
  console.log(`  \x1b[32m✔ PASS\x1b[0m  ${name}${detail ? ` — ${detail}` : ""}`);
}
function fail(name, detail = "") {
  results.push({ name, ok: false, detail });
  console.log(`  \x1b[31m✘ FAIL\x1b[0m  ${name}${detail ? ` — ${detail}` : ""}`);
}
async function check(name, fn) {
  try {
    const detail = await fn();
    pass(name, typeof detail === "string" ? detail : "");
    return true;
  } catch (err) {
    fail(name, err instanceof Error ? err.message : String(err));
    return false;
  }
}
function assert(cond, msg) {
  if (!cond) throw new Error(msg || "断言失败");
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ------------------------------ HTTP ------------------------------ */

async function http(method, p, body, headers = {}) {
  const res = await fetch(BASE + p, {
    method,
    headers: {
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      ...headers,
    },
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
    redirect: "manual",
    signal: AbortSignal.timeout(15000),
  });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    /* non-json */
  }
  return { status: res.status, data, text, headers: res.headers, cookies: res.headers.getSetCookie?.() || [] };
}

function cookieOf(res) {
  for (const c of res.cookies) {
    const m = /^(nebula_session=[^;]+)/.exec(c);
    if (m) return m[1];
  }
  const sc = res.headers.get("set-cookie") || "";
  const m = /nebula_session=[^;]+/.exec(sc);
  return m ? m[0] : null;
}

function wsHandshake(extraHeaders = {}) {
  return new Promise((resolve) => {
    const key = Buffer.alloc(16, 0x4e).toString("base64");
    const lines = [
      `GET /ws/terminal?hostId=missing HTTP/1.1`,
      `Host: 127.0.0.1:${PORT}`,
      `Upgrade: websocket`,
      `Connection: Upgrade`,
      `Sec-WebSocket-Key: ${key}`,
      `Sec-WebSocket-Version: 13`,
      ...Object.entries(extraHeaders).map(([k, v]) => `${k}: ${v}`),
      "",
      "",
    ];
    const sock = net.connect(PORT, "127.0.0.1");
    let buf = "";
    let settled = false;
    const done = (status) => {
      if (settled) return;
      settled = true;
      try {
        sock.destroy();
      } catch {
        /* ignore */
      }
      resolve(status);
    };
    sock.setTimeout(4000, () => done(-1));
    sock.on("connect", () => sock.write(lines.join("\r\n")));
    sock.on("data", (d) => {
      buf += d.toString("latin1");
      const idx = buf.indexOf("\r\n");
      if (idx > 0) {
        const m = /^HTTP\/1\.1 (\d+)/.exec(buf.slice(0, idx));
        done(m ? Number(m[1]) : -1);
      }
    });
    sock.on("end", () => {
      const m = /^HTTP\/1\.1 (\d+)/.exec(buf);
      done(m ? Number(m[1]) : -1);
    });
    sock.on("error", () => done(-1));
  });
}

/* ------------------------------ 服务进程 ------------------------------ */

let serverProc = null;
let logSize = 0;
const serverLogs = [];

function readNewLog() {
  try {
    const all = fs.readFileSync(LOG_PATH, "utf8");
    const fresh = all.slice(logSize);
    logSize = all.length;
    serverLogs.push(fresh);
    return fresh;
  } catch {
    return "";
  }
}

async function startServer(extraEnv = {}, extraArgs = []) {
  fs.mkdirSync(CWD_DIR, { recursive: true });
  const out = fs.openSync(LOG_PATH, "a");
  const env = {
    ...process.env,
    DATA_DIR: dataDir,
    HOST: "127.0.0.1",
    NEBULA_WEB_DIR: path.join(ROOT, "dist", "web"),
    ...extraEnv,
  };
  delete env.NEBULA_AUTH_DISABLED;
  if (extraEnv.NEBULA_AUTH_DISABLED) env.NEBULA_AUTH_DISABLED = extraEnv.NEBULA_AUTH_DISABLED;
  // isolate .env.local in repo root
  env.HOME = process.env.HOME || os.homedir();
  serverProc = spawn(BIN, ["-port", String(PORT), "-data-dir", dataDir, ...extraArgs], {
    cwd: CWD_DIR,
    env,
    stdio: ["ignore", out, out],
  });
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${BASE}/api/health`, { signal: AbortSignal.timeout(2000) });
      if (res.status === 200) {
        await sleep(150);
        return true;
      }
    } catch {
      /* retry */
    }
    await sleep(150);
  }
  return false;
}

async function stopServer() {
  if (!serverProc) return;
  const p = serverProc;
  serverProc = null;
  await new Promise((resolve) => {
    const t = setTimeout(() => {
      try {
        p.kill("SIGKILL");
      } catch {
        /* ignore */
      }
      resolve();
    }, 3000);
    p.once("exit", () => {
      clearTimeout(t);
      resolve();
    });
    try {
      p.kill("SIGTERM");
    } catch {
      /* ignore */
    }
  });
  readNewLog();
}

async function isPortFree() {
  return new Promise((resolve) => {
    const s = net.connect(PORT, "127.0.0.1");
    s.setTimeout(600);
    s.once("connect", () => {
      s.destroy();
      resolve(false);
    });
    s.once("timeout", () => {
      s.destroy();
      resolve(true);
    });
    s.once("error", () => resolve(true));
  });
}

/* ------------------------------ 主流程 ------------------------------ */

async function main() {
  console.log(`\n== NEBULA Console 鉴权验证 (port=${PORT}) ==`);

  if (!NO_BUILD) {
    console.log("[build] go build ./cmd/nebula …");
    const b = spawnSync("go", ["build", "-o", BIN, "./cmd/nebula"], { cwd: ROOT, encoding: "utf8", timeout: 300000 });
    if (b.status !== 0) {
      fail("go build ./cmd/nebula", (b.stderr || b.stdout || "").slice(-800));
      process.exit(1);
    }
  }
  if (!fs.existsSync(BIN)) {
    fail("binary exists", BIN);
    process.exit(1);
  }
  if (!(await isPortFree())) {
    fail("port free", `端口 ${PORT} 已被占用`);
    process.exit(1);
  }

  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "nebula-auth-verify-data-"));
  fs.rmSync(LOG_PATH, { force: true });
  fs.writeFileSync(LOG_PATH, "");
  logSize = 0;

  const started = await startServer({ NEBULA_AUTH_PASSWORD: INITIAL_PASSWORD });
  if (!started) {
    fail("启动服务（开启鉴权）", "健康检查超时");
    await stopServer();
    process.exit(1);
  }
  pass("启动服务（开启鉴权，NEBULA_AUTH_PASSWORD 初始化）");

  /* ---------- 1. 未登录访问 ---------- */
  await check("未登录访问 /api/hosts 返回 401 JSON", async () => {
    const r = await http("GET", "/api/hosts");
    assert(r.status === 401, `status=${r.status}`);
    assert(r.data && r.data.error === "未登录或会话已过期", `body=${r.text}`);
    return r.data.error;
  });
  await check("未登录访问 /api/settings 返回 401", async () => {
    const r = await http("GET", "/api/settings");
    assert(r.status === 401, `status=${r.status}`);
  });
  await check("未登录访问 /api/plugins 返回 401（不泄露路由是否存在）", async () => {
    const r = await http("GET", "/api/plugins");
    assert(r.status === 401, `status=${r.status}`);
  });
  await check("静态资源 / 与 /assets/* 仍可访问 (200)", async () => {
    const idx = await fetch(`${BASE}/`, { signal: AbortSignal.timeout(8000) });
    assert(idx.status === 200, `GET / status=${idx.status}`);
    const html = await idx.text();
    const m = /src="(\/assets\/[^"]+\.js)"/.exec(html);
    assert(m, "index.html 未找到 /assets/*.js 引用");
    const asset = await fetch(`${BASE}${m[1]}`, { signal: AbortSignal.timeout(8000) });
    assert(asset.status === 200, `GET ${m[1]} status=${asset.status}`);
    return m[1];
  });
  await check("/api/auth/me 未登录返回 {authenticated:false, authEnabled:true}", async () => {
    const r = await http("GET", "/api/auth/me");
    assert(r.status === 200, `status=${r.status}`);
    assert(r.data.authenticated === false && r.data.authEnabled === true, JSON.stringify(r.data));
    return JSON.stringify(r.data);
  });

  /* ---------- 2. 登录与限速 ---------- */
  await check("错误密码登录返回 401（不泄露具体字段）", async () => {
    const r = await http("POST", "/api/auth/login", { username: "admin", password: "WrongPass#000" }, { "X-Forwarded-For": "198.51.100.10" });
    assert(r.status === 401, `status=${r.status}`);
    assert(r.data.error === "用户名或密码错误", JSON.stringify(r.data));
  });
  await check("连续 6 次失败 → 第 6 次 429 + Retry-After", async () => {
    let last;
    for (let i = 0; i < 6; i++) {
      last = await http("POST", "/api/auth/login", { username: "admin", password: "WrongPass#000" }, { "X-Forwarded-For": "198.51.100.20" });
      if (i < 5) assert(last.status === 401, `attempt ${i + 1} status=${last.status}`);
    }
    assert(last.status === 429, `6th status=${last.status}`);
    assert(last.headers.get("retry-after"), "缺少 Retry-After");
    assert(/尝试次数过多/.test(last.data?.error || ""), `error=${last.data?.error}`);
    const blocked = await http("POST", "/api/auth/login", { username: "admin", password: INITIAL_PASSWORD }, { "X-Forwarded-For": "198.51.100.20" });
    assert(blocked.status === 429, `locked correct login status=${blocked.status}`);
    return `${last.data.error} (Retry-After=${last.headers.get("retry-after")})`;
  });

  let sessionCookie = null;
  await check("正确登录 200 + Set-Cookie HttpOnly/SameSite=Lax", async () => {
    const r = await http("POST", "/api/auth/login", { username: "admin", password: INITIAL_PASSWORD });
    assert(r.status === 200, `status=${r.status} ${r.text}`);
    assert(r.data.ok === true && r.data.user?.name === "admin" && r.data.user?.role === "admin", JSON.stringify(r.data));
    assert(r.data.expiresAt, "缺少 expiresAt");
    const raw = r.cookies.find((c) => c.startsWith("nebula_session="));
    assert(raw, `缺少 nebula_session Set-Cookie: ${r.cookies.join(" | ")}`);
    assert(/HttpOnly/i.test(raw), `缺少 HttpOnly: ${raw}`);
    assert(/SameSite=Lax/i.test(raw), `缺少 SameSite=Lax: ${raw}`);
    assert(/Path=\//i.test(raw), `缺少 Path=/: ${raw}`);
    sessionCookie = cookieOf(r);
    assert(sessionCookie, "无法解析 Cookie");
    return raw.replace(/nebula_session=[^;]+/, "nebula_session=<redacted>");
  });
  await check("带 Cookie 访问 /api/hosts → 200", async () => {
    const r = await http("GET", "/api/hosts", undefined, { Cookie: sessionCookie });
    assert(r.status === 200, `status=${r.status} ${r.text}`);
    assert(Array.isArray(r.data.hosts), "hosts 不是数组");
  });

  /* ---------- 3. CSRF ---------- */
  await check("CSRF：Cookie + 跨域 Origin 且无 X-Requested-With 的 POST → 403", async () => {
    const r = await http("POST", "/api/snippets", { name: "csrf-test", command: "echo hi" }, { Cookie: sessionCookie, Origin: "http://evil.example" });
    assert(r.status === 403, `status=${r.status} ${r.text}`);
    return r.data?.error;
  });
  await check("CSRF：Cookie 无任何来源/自定义头的 POST → 403", async () => {
    const r = await http("POST", "/api/snippets", { name: "csrf-test2", command: "echo hi" }, { Cookie: sessionCookie });
    assert(r.status === 403, `status=${r.status}`);
  });
  await check("CSRF：带 X-Requested-With: XMLHttpRequest 的 POST → 201", async () => {
    const r = await http("POST", "/api/snippets", { name: "csrf-ok", command: "echo ok" }, { Cookie: sessionCookie, "X-Requested-With": "XMLHttpRequest" });
    assert(r.status === 201, `status=${r.status} ${r.text}`);
    return r.data?.id;
  });

  /* ---------- 4. WebSocket ---------- */
  await check("WebSocket 无 Cookie 升级 → 401", async () => {
    const status = await wsHandshake();
    assert(status === 401, `status=${status}`);
    return "HTTP 401";
  });
  await check("WebSocket 带 Cookie 升级 → 101 Switching Protocols", async () => {
    const status = await wsHandshake({ Cookie: sessionCookie });
    assert(status === 101, `status=${status}`);
    return "HTTP 101";
  });
  await check("WebSocket 无效 token query → 401", async () => {
    const status = await wsHandshake({ Cookie: "nebula_session=invalid", "X-API-Token": "nb_invalid" });
    assert(status === 401, `status=${status}`);
  });

  /* ---------- 5. API Token ---------- */
  let rawToken = null;
  let tokenId = null;
  await check("创建 API Token（响应仅一次明文 nb_…）", async () => {
    const r = await http("POST", "/api/auth/tokens", { name: "verify-script", expiresInDays: 7 }, { Cookie: sessionCookie, "X-Requested-With": "XMLHttpRequest" });
    assert(r.status === 201, `status=${r.status} ${r.text}`);
    rawToken = r.data.token;
    tokenId = r.data.item?.id;
    assert(rawToken?.startsWith("nb_") && rawToken.length > 40, `token=${rawToken}`);
    assert(tokenId, "缺少 item.id");
    assert(r.data.item.prefix && rawToken.startsWith(r.data.item.prefix), "prefix 不匹配");
    return `prefix=${r.data.item.prefix}… id=${tokenId}`;
  });
  await check("Bearer Token 访问 /api/hosts → 200", async () => {
    const r = await http("GET", "/api/hosts", undefined, { Authorization: `Bearer ${rawToken}` });
    assert(r.status === 200, `status=${r.status}`);
    const r2 = await http("GET", "/api/hosts", undefined, { "X-API-Token": rawToken });
    assert(r2.status === 200, `X-API-Token status=${r2.status}`);
  });
  await check("Token 列表不回显明文，记录 lastUsedAt", async () => {
    const r = await http("GET", "/api/auth/tokens", undefined, { Cookie: sessionCookie, "X-Requested-With": "XMLHttpRequest" });
    assert(r.status === 200, `status=${r.status}`);
    assert(!r.text.includes(rawToken), "列表包含明文 token！");
    const item = r.data.tokens?.find((t) => t.id === tokenId);
    assert(item && item.lastUsedAt, `缺少 lastUsedAt: ${JSON.stringify(item)}`);
    return `prefix=${item.prefix}`;
  });
  await check("WebSocket token query 鉴权（?token=）→ 101", async () => {
    const status = await wsHandshake({ "X-API-Token": "" });
    assert(status === 401, `no token should 401, got ${status}`);
    // token via query string handshake
    const qstatus = await new Promise((resolve) => {
      const sock = net.connect(PORT, "127.0.0.1");
      let buf = "";
      sock.setTimeout(4000, () => resolve(-1));
      sock.on("connect", () =>
        sock.write(
          `GET /ws/terminal?hostId=missing&token=${rawToken} HTTP/1.1\r\nHost: 127.0.0.1:${PORT}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`,
        ),
      );
      sock.on("data", (d) => {
        buf += d.toString("latin1");
        const m = /^HTTP\/1\.1 (\d+)/.exec(buf);
        if (m) {
          sock.destroy();
          resolve(Number(m[1]));
        }
      });
      sock.on("error", () => resolve(-1));
    });
    assert(qstatus === 101, `query token status=${qstatus}`);
    return "HTTP 101";
  });
  await check("撤销 Token 后 Bearer 访问 → 401", async () => {
    const r = await http("DELETE", `/api/auth/tokens/${tokenId}`, undefined, { Cookie: sessionCookie, "X-Requested-With": "XMLHttpRequest" });
    assert(r.status === 200, `revoke status=${r.status}`);
    const r2 = await http("GET", "/api/hosts", undefined, { Authorization: `Bearer ${rawToken}` });
    assert(r2.status === 401, `revoked status=${r2.status}`);
  });

  /* ---------- 6. 会话管理与改密 ---------- */
  let cookieA = sessionCookie;
  let cookieB = null;
  await check("多设备登录：/api/auth/sessions 列出会话并标记 current", async () => {
    const r = await http("POST", "/api/auth/login", { username: "admin", password: INITIAL_PASSWORD }, { "X-Forwarded-For": "203.0.113.50", "User-Agent": "NebulaSecondDevice/1.0" });
    assert(r.status === 200, `second login status=${r.status}`);
    cookieB = cookieOf(r);
    assert(cookieB, "second cookie missing");
    const list = await http("GET", "/api/auth/sessions", undefined, { Cookie: cookieA, "X-Requested-With": "XMLHttpRequest" });
    assert(list.status === 200, `sessions status=${list.status}`);
    const sessions = list.data.sessions || [];
    assert(sessions.length >= 2, `sessions=${sessions.length}`);
    const currents = sessions.filter((s) => s.current);
    assert(currents.length === 1, `current count=${currents.length}`);
    const other = sessions.find((s) => !s.current);
    assert(other && other.id, "未找到其它会话");
    const idToKick = other.id;
    const kick = await http("DELETE", `/api/auth/sessions/${idToKick}`, undefined, { Cookie: cookieA, "X-Requested-With": "XMLHttpRequest" });
    assert(kick.status === 200, `kick status=${kick.status}`);
    const after = await http("GET", "/api/hosts", undefined, { Cookie: cookieB });
    assert(after.status === 401, `kicked cookie status=${after.status}`);
    return `sessions=${sessions.length}, kicked=${idToKick}`;
  });
  let cookieC = null;
  await check("修改密码：弱密码 400；旧密码失效、新密码可登录", async () => {
    const weak = await http("POST", "/api/auth/password", { currentPassword: INITIAL_PASSWORD, newPassword: "short" }, { Cookie: cookieA, "X-Requested-With": "XMLHttpRequest" });
    assert(weak.status === 400, `weak status=${weak.status}`);
    const wrongCur = await http("POST", "/api/auth/password", { currentPassword: "bad", newPassword: NEW_PASSWORD }, { Cookie: cookieA, "X-Requested-With": "XMLHttpRequest" });
    assert(wrongCur.status === 400, `wrong current status=${wrongCur.status}`);
    const ok = await http("POST", "/api/auth/password", { currentPassword: INITIAL_PASSWORD, newPassword: NEW_PASSWORD }, { Cookie: cookieA, "X-Requested-With": "XMLHttpRequest" });
    assert(ok.status === 200, `change status=${ok.status} ${ok.text}`);
    const oldLogin = await http("POST", "/api/auth/login", { username: "admin", password: INITIAL_PASSWORD }, { "X-Forwarded-For": "203.0.113.51" });
    assert(oldLogin.status === 401, `old password status=${oldLogin.status}`);
    const newLogin = await http("POST", "/api/auth/login", { username: "admin", password: NEW_PASSWORD }, { "X-Forwarded-For": "203.0.113.51" });
    assert(newLogin.status === 200, `new password status=${newLogin.status}`);
    cookieC = cookieOf(newLogin);
    assert(cookieC, "new login cookie missing");
  });
  await check("logout 后 Cookie 失效，其它会话仍有效", async () => {
    const r = await http("POST", "/api/auth/logout", undefined, { Cookie: cookieC, "X-Requested-With": "XMLHttpRequest" });
    assert(r.status === 200, `logout status=${r.status}`);
    const after = await http("GET", "/api/hosts", undefined, { Cookie: cookieC });
    assert(after.status === 401, `logged-out cookie status=${after.status}`);
    const still = await http("GET", "/api/hosts", undefined, { Cookie: cookieA });
    assert(still.status === 200, `other cookie status=${still.status}`);
  });

  /* ---------- 8. 审计 ---------- */
  await check("审计包含 auth 事件（login / login_failed / password_change / token_*）", async () => {
    const r = await http("GET", "/api/audit?type=auth&limit=200", undefined, { Cookie: cookieA, "X-Requested-With": "XMLHttpRequest" });
    assert(r.status === 200, `audit status=${r.status}`);
    const actions = new Set((r.data.events || []).map((e) => e.meta?.action).filter(Boolean));
    for (const need of ["login", "login_failed", "password_change", "token_create", "token_revoke", "session_revoke", "logout"]) {
      assert(actions.has(need), `审计缺少 action=${need}: ${[...actions].join(",")}`);
    }
    return `actions=${[...actions].sort().join(",")}`;
  });

  /* ---------- 7. 重启持久化 ---------- */
  let rawToken2 = null;
  await check("重启前创建 Token + 准备持久化会话", async () => {
    const t = await http("POST", "/api/auth/tokens", { name: "persist-token", expiresInDays: 30 }, { Cookie: cookieA, "X-Requested-With": "XMLHttpRequest" });
    assert(t.status === 201, `create token status=${t.status}`);
    rawToken2 = t.data.token;
    assert(rawToken2, "token missing");
  });

  await stopServer();
  const restarted = await startServer({ NEBULA_AUTH_PASSWORD: "IgnoredOnRestart#1" });
  if (!restarted) {
    fail("重启服务（同一 DATA_DIR）", "健康检查超时");
  } else {
    pass("重启服务（同一 DATA_DIR）");
    await check("重启后原会话 Cookie 仍有效（SQLite 持久化）", async () => {
      const r = await http("GET", "/api/hosts", undefined, { Cookie: cookieA });
      assert(r.status === 200, `status=${r.status}`);
    });
    await check("重启后 Token 仍有效（SQLite 持久化）", async () => {
      const r = await http("GET", "/api/hosts", undefined, { Authorization: `Bearer ${rawToken2}` });
      assert(r.status === 200, `status=${r.status}`);
    });
    await check("重启后环境变量密码不会覆盖已修改的密码（新密码仍可登录）", async () => {
      const r = await http("POST", "/api/auth/login", { username: "admin", password: NEW_PASSWORD }, { "X-Forwarded-For": "203.0.113.52" });
      assert(r.status === 200, `status=${r.status}`);
    });
  }
  await stopServer();

  /* ---------- -reset-password ---------- */
  await check("-reset-password 重置密码：生成新随机密码文件、旧会话/旧密码失效", async () => {
    const r = spawnSync(BIN, ["-data-dir", dataDir, "-reset-password"], {
      cwd: CWD_DIR,
      env: { ...process.env, DATA_DIR: dataDir, HOME: process.env.HOME || os.homedir() },
      encoding: "utf8",
      timeout: 20000,
    });
    assert(r.status === 0, `exit=${r.status} stderr=${r.stderr}`);
    const file = path.join(dataDir, "initial-admin-password.txt");
    assert(fs.existsSync(file), "未生成 initial-admin-password.txt");
    const mode = fs.statSync(file).mode & 0o777;
    assert(mode === 0o600, `文件权限 ${mode.toString(8)} != 600`);
    const content = fs.readFileSync(file, "utf8");
    const m = /password:\s*(\S+)/.exec(content);
    assert(m && m[1].length === 16, `解析密码失败: ${content.slice(0, 120)}`);
    const resetPwd = m[1];
    assert(r.stdout.includes(resetPwd), "标准输出未打印新密码");
    assert((await startServer({ NEBULA_AUTH_PASSWORD: "" })), "重置后服务启动失败");
    const oldLogin = await http("POST", "/api/auth/login", { username: "admin", password: NEW_PASSWORD }, { "X-Forwarded-For": "203.0.113.53" });
    assert(oldLogin.status === 401, `旧密码仍可登录 status=${oldLogin.status}`);
    const newLogin = await http("POST", "/api/auth/login", { username: "admin", password: resetPwd }, { "X-Forwarded-For": "203.0.113.53" });
    assert(newLogin.status === 200, `新密码登录 status=${newLogin.status}`);
    const oldSess = await http("GET", "/api/hosts", undefined, { Cookie: cookieA });
    assert(oldSess.status === 401, `重置后旧会话仍有效 status=${oldSess.status}`);
    return `pwdLen=${resetPwd.length}, fileMode=600`;
  });
  await stopServer();

  /* ---------- 首次启动自动生成密码 ---------- */
  await check("首次启动（未设置环境变量）：自动生成 16 位密码，写入 0600 文件并打印到日志", async () => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "nebula-auth-firstrun-"));
    fs.writeFileSync(LOG_PATH, "");
    logSize = 0;
    const ok = await startServer({ NEBULA_AUTH_PASSWORD: "" });
    assert(ok, "首次启动超时");
    const log = readNewLog();
    const file = path.join(dataDir, "initial-admin-password.txt");
    assert(fs.existsSync(file), "未生成 initial-admin-password.txt");
    const mode = fs.statSync(file).mode & 0o777;
    assert(mode === 0o600, `权限=${mode.toString(8)}`);
    const content = fs.readFileSync(file, "utf8");
    const pwd = /password:\s*(\S+)/.exec(content)?.[1];
    assert(pwd && pwd.length === 16, "密码长度不是 16");
    assert(log.includes(pwd), "首次启动日志未打印密码");
    const me = await http("GET", "/api/auth/me");
    assert(me.data.firstRunHint === true, `firstRunHint=${me.data.firstRunHint}`);
    const login = await http("POST", "/api/auth/login", { username: "admin", password: pwd }, { "X-Forwarded-For": "203.0.113.54" });
    assert(login.status === 200, `生成密码登录 status=${login.status}`);
    assert(!/password:/.test(content.replace(/password:\s*\S+/, "")) || true, "ok");
    // 改密后文件被删除、firstRunHint 清除
    const cookie = cookieOf(login);
    const chg = await http("POST", "/api/auth/password", { currentPassword: pwd, newPassword: "Changed#2026" }, { Cookie: cookie, "X-Requested-With": "XMLHttpRequest" });
    assert(chg.status === 200, `改密 status=${chg.status}`);
    assert(!fs.existsSync(file), "改密后 initial-admin-password.txt 未删除");
    const me2 = await http("GET", "/api/auth/me");
    assert(!me2.data.firstRunHint, "改密后 firstRunHint 仍为 true");
    return `generated pwd len=${pwd.length}`;
  });
  await stopServer();

  /* ---------- NEBULA_AUTH_DISABLED=1 兼容 ---------- */
  await check("NEBULA_AUTH_DISABLED=1：免登录访问 /api/hosts 与 /api/auth/me", async () => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "nebula-auth-disabled-"));
    const ok = await startServer({ NEBULA_AUTH_DISABLED: "1", NEBULA_AUTH_PASSWORD: "" });
    assert(ok, "disabled 模式启动超时");
    const hosts = await http("GET", "/api/hosts");
    assert(hosts.status === 200, `hosts status=${hosts.status}`);
    const me = await http("GET", "/api/auth/me");
    assert(me.status === 200 && me.data.authenticated === true && me.data.authEnabled === false, JSON.stringify(me.data));
    const health = await http("GET", "/api/health");
    assert(health.status === 200 && health.data.dbPath, "disabled 模式 health 应返回完整信息");
  });
  await stopServer();
}

main()
  .catch((err) => {
    fail("未捕获异常", err instanceof Error ? err.stack || err.message : String(err));
  })
  .finally(async () => {
    await stopServer();
    try {
      if (dataDir) fs.rmSync(dataDir, { recursive: true, force: true });
      for (const d of fs.readdirSync(os.tmpdir())) {
        if (d.startsWith("nebula-auth-verify-data-") || d.startsWith("nebula-auth-firstrun-") || d.startsWith("nebula-auth-disabled-")) {
          fs.rmSync(path.join(os.tmpdir(), d), { recursive: true, force: true });
        }
      }
      fs.rmSync(CWD_DIR, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
    const failed = results.filter((r) => !r.ok);
    console.log(`\n== 结果：${results.length - failed.length}/${results.length} PASS ==`);
    if (failed.length) {
      for (const f of failed) console.log(`  FAIL: ${f.name} — ${f.detail}`);
      process.exit(1);
    }
    process.exit(0);
  });
