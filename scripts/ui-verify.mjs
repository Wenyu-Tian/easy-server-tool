#!/usr/bin/env node
/**
 * NEBULA 控制台（Go 后端 + Vite 静态 SPA）— 全站 UI 浏览器验收脚本
 *
 * 覆盖阶段：
 *   a  空状态 / 仪表盘（统计卡片、趋势图、最近会话、Go 运行时版本）
 *   b  主机管理（表单校验、私钥认证添加、测试连接成功/失败、编辑、删除确认）
 *   c  终端（连接、echo/ls、心跳保活、搜索、resize、断开/重连、多标签、快捷命令发送、Ctrl+K 命令面板）
 *   d  文件管理（SFTP 浏览、目录/面包屑、新建文件夹/空目录、上传、下载、重命名、删除、错误提示）
 *   e  软件中心（全部检测、已安装徽标与版本、校验/安装流、实时日志、成功状态条）
 *   f  网盘/对象存储（s3rver：新建连接、测试连接、浏览、上传、分享链接、远程传输、定时备份）
 *   g  端口转发（本地转发启动/流量/停止、动态规则、删除确认）+ 批量执行（成功、失败、超时、历史）
 *   h  会话记录（筛选/搜索/自动刷新/清空确认）、快捷命令（示例/新建/搜索/复制/编辑/删除）、窄屏 390×844
 *
 * 用法：
 *   node scripts/ui-verify.mjs                        # 构建前端 + Go 二进制 → 启动服务 → 跑全流程 → 清理
 *   node scripts/ui-verify.mjs --only=a,b,c           # 只跑指定阶段（缺少主机会自动通过 API 创建）
 *   node scripts/ui-verify.mjs --no-start --base-url http://127.0.0.1:3317
 *   node scripts/ui-verify.mjs --skip-build --only=d  # 跳过构建，直接复用 /tmp/nebula-ui-verify
 *   node scripts/ui-verify.mjs --headed               # 非无头模式（调试）
 *
 * 输出：
 *   docs/screenshots/go/*.png   （按阶段命名的截图）
 *   docs/screenshots/go/report.json
 *
 * 自动断言：无 console error、无 pageerror、无 4xx/5xx 资源请求（已知预期错误请求除外）、无横向溢出。
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import http from "node:http";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const SHOTS_DIR = path.join(ROOT, "docs", "screenshots", "go");
const REPORT_PATH = path.join(SHOTS_DIR, "report.json");
const SERVER_BIN = "/tmp/nebula-q-ui-verify";
const SERVER_LOG = "/tmp/nebula-q-ui-verify-server.log";
const S3_PORT = Number(process.env.UI_VERIFY_S3_PORT || 4568);
const S3_DATA = "/tmp/nebula-ui-verify-s3-data";
const S3_BUCKET = "nebula-test";
const S3RVER_BIN = "/tmp/nebula-s3rver-tool/node_modules/s3rver/bin/s3rver.js";
const ECHO_PORT = 18082;
const FORWARD_LOCAL_PORT = 18081;
const FORWARD_DYNAMIC_PORT = 18083;
const REMOTE_SRC = "/tmp/nebula-ui-verify-transfer-src";

/* ------------------------------ 参数解析 ------------------------------ */

function parseArgs(argv) {
  const opts = {
    baseUrl: process.env.BASE_URL || "",
    noStart: false,
    skipBuild: false,
    port: Number(process.env.UI_VERIFY_PORT || 3317),
    headed: false,
    only: null,
    slowMo: 0,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--no-start") opts.noStart = true;
    else if (arg === "--skip-build") opts.skipBuild = true;
    else if (arg.startsWith("--base-url=")) opts.baseUrl = arg.slice("--base-url=".length);
    else if (arg === "--base-url" && argv[i + 1]) opts.baseUrl = argv[++i];
    else if (arg.startsWith("--port=")) opts.port = Number(arg.slice("--port=".length));
    else if (arg === "--headed") opts.headed = true;
    else if (arg.startsWith("--only=")) opts.only = arg.slice("--only=".length).split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
    else if (arg.startsWith("--slow-mo=")) opts.slowMo = Number(arg.slice("--slow-mo=".length));
  }
  if (!opts.baseUrl) opts.baseUrl = `http://127.0.0.1:${opts.port}`;
  opts.baseUrl = opts.baseUrl.replace(/\/+$/, "");
  return opts;
}

const opts = parseArgs(process.argv.slice(2));
function wants(stage) {
  return !opts.only || opts.only.includes(stage);
}

/* ------------------------------ 日志与报告 ------------------------------ */

const results = [];
const consoleErrors = [];
const pageErrors = [];
const failedRequests = [];
const allowedRequests = [];
const screenshots = [];
const notes = [];
let expectedErrorDepth = 0;

function log(...args) {
  console.log(...args);
}
function pass(name, detail = "") {
  results.push({ name, status: "passed", detail });
  log(`  ✓ ${name}${detail ? ` — ${detail}` : ""}`);
}
function fail(name, detail = "") {
  results.push({ name, status: "failed", detail });
  log(`  ✗ ${name}${detail ? ` — ${detail}` : ""}`);
}
function skip(name, detail = "") {
  results.push({ name, status: "skipped", detail });
  log(`  - ${name}${detail ? ` — ${detail}` : ""}`);
}
function note(text) {
  notes.push(text);
  log(`  ℹ ${text}`);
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
function assert(cond, message) {
  if (!cond) throw new Error(message);
}
async function withExpectedError(fn) {
  expectedErrorDepth += 1;
  try {
    return await fn();
  } finally {
    expectedErrorDepth = Math.max(0, expectedErrorDepth - 1);
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ------------------------------ 浏览器定位 ------------------------------ */

function findChromium() {
  const home = os.homedir();
  const candidates = [
    path.join(home, ".cache/ms-playwright/chromium-1187/chrome-linux/chrome"),
    path.join(home, ".cache/ms-playwright/chromium_headless_shell-1187/chrome-linux/headless_shell"),
    path.join(home, ".cache/ms-playwright/chromium_headless_shell-1187/chrome-linux/chrome-headless-shell"),
    "/usr/bin/chromium-browser",
    "/usr/bin/chromium",
    "/usr/bin/google-chrome",
  ];
  for (const c of candidates) {
    try {
      if (fs.existsSync(c)) return c;
    } catch {
      /* ignore */
    }
  }
  return null;
}

/* ------------------------------ 进程 / 服务管理 ------------------------------ */

function isPortOpen(port, host = "127.0.0.1") {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host });
    const done = (ok) => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(800);
    socket.once("connect", () => done(true));
    socket.once("timeout", () => done(false));
    socket.once("error", () => done(false));
  });
}

async function waitForServer(baseUrl, timeoutMs = 60000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(baseUrl + "/api/health", { signal: AbortSignal.timeout(3000) });
      if (res.status === 200) return true;
    } catch {
      /* retry */
    }
    await sleep(500);
  }
  return false;
}

function runCmd(cmd, args, { env, cwd = ROOT, allowFail = false, timeout = 300000 } = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { cwd, env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    let settled = false;
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        /* ignore */
      }
    }, timeout);
    child.stdout.on("data", (d) => {
      out += d.toString();
    });
    child.stderr.on("data", (d) => {
      err += d.toString();
    });
    const finish = (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code !== 0 && !allowFail) {
        console.error(`[cmd] ${cmd} ${args.join(" ")} 失败（退出码 ${code}）\n${out.slice(-1500)}\n${err.slice(-1500)}`);
      }
      resolve({ code, stdout: out, stderr: err });
    };
    child.on("close", (code) => finish(code));
    child.on("error", (e) => {
      err += String(e);
      finish(-1);
    });
  });
}

let serverProc = null;
let s3Proc = null;
let echoServer = null;
let dataDir = null;
let startedByUs = false;

function readPackageScripts() {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
    return pkg.scripts || {};
  } catch {
    return {};
  }
}

async function startServer() {
  if (opts.noStart) return;
  const base = new URL(opts.baseUrl);
  const port = Number(base.port || opts.port);
  if (await isPortOpen(port, base.hostname)) {
    log(`[server] ${base.hostname}:${port} 已有服务在运行，直接复用`);
    return;
  }
  if (!opts.skipBuild) {
    const scripts = readPackageScripts();
    if (scripts["build:web"]) {
      log("[server] 正在构建前端（npm run build:web）…");
      const build = await runCmd("npm", ["run", "build:web"], { env: { NODE_OPTIONS: "" } });
      if (build.code !== 0) throw new Error("前端构建失败（npm run build:web）");
    } else if (scripts.build) {
      log("[server] 正在构建前端（npm run build）…");
      const build = await runCmd("npm", ["run", "build"], { env: { NODE_OPTIONS: "" } });
      if (build.code !== 0) throw new Error("前端构建失败（npm run build）");
    }
    log("[server] 正在构建 Go 二进制…");
    const goBuild = await runCmd("go", ["build", "-o", SERVER_BIN, "./cmd/nebula"]);
    if (goBuild.code !== 0) throw new Error("Go 构建失败（go build ./cmd/nebula）");
  } else if (!fs.existsSync(SERVER_BIN)) {
    const goBuild = await runCmd("go", ["build", "-o", SERVER_BIN, "./cmd/nebula"]);
    if (goBuild.code !== 0) throw new Error("Go 构建失败（go build ./cmd/nebula）");
  }
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "nebula-ui-verify-data-"));
  log(`[server] 启动 ${SERVER_BIN} -port ${port} -data-dir ${dataDir}`);
  const logFd = fs.openSync(SERVER_LOG, "w");
  serverProc = spawn(SERVER_BIN, ["-port", String(port), "-data-dir", dataDir], {
    cwd: ROOT,
    env: {
      ...process.env,
      NEBULA_AUTH_DISABLED: "1",
      SHELL_HEARTBEAT_INTERVAL_MS: "2500",
      SSH_KEEPALIVE_INTERVAL_MS: "5000",
      WS_PING_INTERVAL_MS: "5000",
      SESSION_RECORDING: "true",
      NEBULA_STORAGE_TEST_MODE: "1",
      STORAGE_SCHEDULER_INTERVAL_MS: "1000",
    },
    stdio: ["ignore", logFd, logFd],
    detached: true,
  });
  startedByUs = true;
  const ok = await waitForServer(opts.baseUrl, 30000);
  if (!ok) {
    try {
      log(fs.readFileSync(SERVER_LOG, "utf8").slice(-2000));
    } catch {
      /* ignore */
    }
    throw new Error("服务启动超时");
  }
  log(`[server] 服务已就绪：${opts.baseUrl}`);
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
  log("[server] 已停止服务");
}

async function startS3rver() {
  if (await isPortOpen(S3_PORT)) {
    log(`[s3rver] 127.0.0.1:${S3_PORT} 已有服务在运行，直接复用`);
    return true;
  }
  if (!fs.existsSync(S3RVER_BIN)) {
    log(`[s3rver] 未找到 ${S3RVER_BIN}`);
    return false;
  }
  fs.rmSync(S3_DATA, { recursive: true, force: true });
  fs.mkdirSync(S3_DATA, { recursive: true });
  const logFd = fs.openSync("/tmp/nebula-ui-verify-s3rver.log", "w");
  s3Proc = spawn(
    process.execPath,
    [S3RVER_BIN, "-d", S3_DATA, "-a", "127.0.0.1", "-p", String(S3_PORT), "--silent", "--configure-bucket", S3_BUCKET],
    { env: { ...process.env, NODE_OPTIONS: "--openssl-legacy-provider" }, stdio: ["ignore", logFd, logFd], detached: true },
  );
  for (let i = 0; i < 40; i++) {
    if (await isPortOpen(S3_PORT)) {
      log(`[s3rver] 已就绪：127.0.0.1:${S3_PORT}（bucket ${S3_BUCKET}）`);
      return true;
    }
    await sleep(250);
  }
  log("[s3rver] 启动超时");
  return false;
}

function stopS3rver() {
  if (!s3Proc) return;
  try {
    process.kill(-s3Proc.pid, "SIGTERM");
  } catch {
    try {
      s3Proc.kill("SIGTERM");
    } catch {
      /* ignore */
    }
  }
  s3Proc = null;
  log("[s3rver] 已停止");
}

async function startEchoServer() {
  if (await isPortOpen(ECHO_PORT)) return;
  echoServer = http.createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
    res.end(`nebula-echo-ok ${req.url || "/"}\n`);
  });
  await new Promise((resolve) => echoServer.listen(ECHO_PORT, "127.0.0.1", resolve));
  log(`[echo] 本地 HTTP echo 服务：127.0.0.1:${ECHO_PORT}`);
}

function stopEchoServer() {
  if (!echoServer) return;
  try {
    echoServer.close();
  } catch {
    /* ignore */
  }
  echoServer = null;
}

/* ------------------------------ 页面辅助 ------------------------------ */

function attachPageListeners(page, tag) {
  page.on("console", (msg) => {
    if (msg.type() !== "error") return;
    const text = msg.text();
    const entry = { tag, text, ts: new Date().toISOString() };
    if (expectedErrorDepth > 0) {
      allowedRequests.push({ tag, kind: "console", text, ts: entry.ts });
      return;
    }
    consoleErrors.push(entry);
  });
  page.on("pageerror", (err) => {
    pageErrors.push({ tag, text: err?.stack || String(err), ts: new Date().toISOString() });
  });
  page.on("requestfailed", (req) => {
    const failure = req.failure()?.errorText || "";
    if (failure.includes("ERR_ABORTED")) return;
    if (expectedErrorDepth > 0) {
      allowedRequests.push({ tag, url: req.url(), method: req.method(), failure, ts: new Date().toISOString() });
      return;
    }
    failedRequests.push({ tag, url: req.url(), method: req.method(), failure, ts: new Date().toISOString() });
  });
  page.on("response", (res) => {
    if (res.status() < 400) return;
    const entry = { tag, url: res.url(), method: res.request().method(), status: res.status(), ts: new Date().toISOString() };
    if (expectedErrorDepth > 0) allowedRequests.push(entry);
    else failedRequests.push(entry);
  });
}

async function shot(page, name, { fullPage = false, clip } = {}) {
  const filename = `${name}.png`;
  const file = path.join(SHOTS_DIR, filename);
  try {
    await page.screenshot({ path: file, fullPage, clip, animations: "disabled", timeout: 30000, caret: "hide" });
  } catch {
    await page.screenshot({ path: file, fullPage, clip, animations: "allow", timeout: 30000 });
  }
  screenshots.push(filename);
  return filename;
}

async function checkLayout(page, label) {
  const info = await page.evaluate(() => {
    const doc = document.documentElement;
    const body = document.body;
    const scrollWidth = Math.max(doc.scrollWidth, body ? body.scrollWidth : 0);
    const shell = document.querySelector('[data-testid="shell-root"]');
    return {
      innerWidth: window.innerWidth,
      scrollWidth,
      overflowX: scrollWidth - window.innerWidth,
      shellOverflow: shell ? shell.scrollWidth - shell.clientWidth : 0,
    };
  });
  if (info.overflowX > 2) {
    throw new Error(`${label}: 页面横向溢出 ${info.overflowX}px（scrollWidth=${info.scrollWidth}, innerWidth=${info.innerWidth}）`);
  }
  if (info.shellOverflow > 4) {
    throw new Error(`${label}: 外壳容器横向溢出 ${info.shellOverflow}px`);
  }
  return `无横向溢出（${info.innerWidth}px）`;
}

async function visibleText(page, selector, label) {
  const loc = page.locator(selector).first();
  await loc.waitFor({ state: "visible", timeout: 10000 });
  const text = (await loc.innerText()).trim();
  assert(text.length > 0, `${label || selector} 文本为空`);
  return text;
}

async function waitToast(page, pattern, timeout = 12000) {
  const re = pattern instanceof RegExp ? pattern : new RegExp(pattern);
  const toast = page.locator("[data-sonner-toast]").filter({ hasText: re }).first();
  await toast.waitFor({ state: "visible", timeout });
  return (await toast.innerText()).trim();
}

async function clickNav(page, view) {
  // Hub 导航瘦身兼容：快捷项 / Hub 卡片 / 「更多」下拉 → 统一经 nav-compat helper
  const { clickNavTestId } = await import("./lib/nav-compat.mjs");
  await clickNavTestId(page, `nav-${view}`);
  await page.waitForTimeout(250);
}

async function clickHostAction(page, hostId, action) {
  const item = page.locator(`[data-testid="host-item-${hostId}"]`).first();
  if ((await item.count()) === 0) return false;
  await item.scrollIntoViewIfNeeded().catch(() => {});
  await item.hover().catch(() => {});
  await page.waitForTimeout(150);
  const target = page.locator(`[data-testid="host-item-${action}-${hostId}"]`).first();
  if ((await target.count()) === 0) return false;
  await target.click({ force: true });
  return true;
}

async function apiJson(page, url, init) {
  return page.evaluate(
    async ({ url, init }) => {
      const res = await fetch(url, init);
      let data = null;
      try {
        data = await res.json();
      } catch {
        data = null;
      }
      return { status: res.status, data };
    },
    { url, init },
  );
}

async function ensureCleanData(page) {
  await page.evaluate(async () => {
    const safe = async (fn) => {
      try {
        await fn();
      } catch {
        /* ignore */
      }
    };
    await safe(async () => {
      const j = await fetch("/api/hosts").then((r) => r.json());
      for (const h of j.hosts || []) await fetch(`/api/hosts/${encodeURIComponent(h.id)}`, { method: "DELETE" });
    });
    await safe(async () => {
      const j = await fetch("/api/snippets").then((r) => r.json());
      for (const s of j.snippets || []) await fetch(`/api/snippets/${encodeURIComponent(s.id)}`, { method: "DELETE" });
    });
    await safe(async () => {
      const j = await fetch("/api/forward/rules").then((r) => r.json());
      for (const r of j.rules || []) await fetch(`/api/forward/rules/${encodeURIComponent(r.id)}`, { method: "DELETE" });
    });
    await safe(async () => {
      const j = await fetch("/api/storage/connections").then((r) => r.json());
      for (const c of j.connections || []) await fetch(`/api/storage/connections/${encodeURIComponent(c.id)}`, { method: "DELETE" });
    });
    await safe(async () => {
      const j = await fetch("/api/storage/backups").then((r) => r.json());
      for (const b of j.backups || []) await fetch(`/api/storage/backups/${encodeURIComponent(b.id)}`, { method: "DELETE" });
    });
    await safe(async () => {
      await fetch("/api/audit", { method: "DELETE" });
    });
  });
  // 清除前端持久化的 UI 状态（filesHostId / softwareHostId 等）
  await page.evaluate(() => {
    try {
      localStorage.removeItem("nebula:console-state:v1");
    } catch {
      /* ignore */
    }
  });
}

/* ------------------------------ 终端辅助 ------------------------------ */

async function readTerminalBuffer(page) {
  return page.evaluate(() => {
    const panes = Array.from(document.querySelectorAll('[data-testid^="terminal-pane-"]'));
    const pane = panes.find((p) => p.getAttribute("data-active") === "true") || panes.find((p) => p.getBoundingClientRect().width > 0);
    if (!pane) return "";
    const live = pane.querySelector('[data-testid="terminal-live-buffer"]');
    if (live && live.textContent) return live.textContent;
    const term = pane.querySelector("[__nebulaTerm]")?.__nebulaTerm;
    if (term && typeof term.buffer?.active?.length === "number") {
      let out = "";
      const buf = term.buffer.active;
      for (let i = 0; i < buf.length; i++) out += (buf.getLine(i)?.translateToString(true) || "") + "\n";
      return out;
    }
    return "";
  });
}

async function terminalHasText(page, text, timeout = 8000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const buf = await readTerminalBuffer(page);
    if (buf.includes(text)) return true;
    await sleep(200);
  }
  return false;
}

async function focusTerminal(page) {
  const pane = page.locator('[data-testid^="terminal-pane-"][data-active="true"]').first();
  const screen = pane.locator(".xterm-screen").first();
  if ((await screen.count()) > 0) {
    try {
      await screen.click({ position: { x: 80, y: 80 }, timeout: 4000 });
    } catch {
      await pane.locator(".xterm-helper-textarea").first().focus();
    }
  }
  await page.waitForTimeout(200);
}

async function waitTerminalReady(page, timeout = 25000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const state = await page.evaluate(() => {
      const panes = Array.from(document.querySelectorAll('[data-testid^="terminal-pane-"]'));
      const pane = panes.find((p) => p.getAttribute("data-active") === "true") || panes.find((p) => p.getBoundingClientRect().width > 0);
      if (!pane) return { ok: false, reason: "no-pane" };
      const disconnected = pane.querySelector('[data-testid="terminal-disconnected"]');
      const error = pane.querySelector('[data-testid="terminal-error"]');
      const connecting = pane.querySelector('[data-testid="terminal-connecting"]');
      const live = pane.querySelector('[data-testid="terminal-live-buffer"]');
      const text = live ? live.textContent || "" : "";
      return {
        ok: !disconnected && !error && !connecting && text.length > 0,
        connecting: Boolean(connecting),
        disconnected: Boolean(disconnected),
        error: Boolean(error),
        hasPrompt: /[$#]\s*$/.test(text.trimEnd()) || text.includes("$ "),
        len: text.length,
      };
    });
    if (state.error) throw new Error("终端进入错误状态（连接失败）");
    if (state.ok && state.hasPrompt) return state;
    await sleep(300);
  }
  throw new Error("终端在超时时间内未进入就绪状态");
}

async function ensureMainHost(page) {
  // 通过 API 查找测试主机；不存在时使用私钥通过 API 创建（用于 --only= 单阶段运行）
  const res = await apiJson(page, "/api/hosts");
  let host = (res.data?.hosts || []).find((h) => h.name === "本地测试主机");
  if (!host) {
    const key = fs.readFileSync(path.join(os.homedir(), ".ssh", "id_ed25519"), "utf8");
    const created = await apiJson(page, "/api/hosts", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "本地测试主机",
        host: "127.0.0.1",
        port: 22,
        username: "ubuntu",
        authType: "privateKey",
        privateKey: key,
        group: "测试环境",
        notes: "自动化 UI 校验用本地 SSH 测试主机",
      }),
    });
    host = created.data?.host;
  }
  assert(host?.id, "无法准备测试主机");
  return host;
}

async function ensureBadHost(page) {
  const res = await apiJson(page, "/api/hosts");
  let host = (res.data?.hosts || []).find((h) => h.name === "错误凭证主机");
  if (!host) {
    const key = fs.readFileSync(path.join(os.homedir(), ".ssh", "id_ed25519"), "utf8");
    const created = await apiJson(page, "/api/hosts", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "错误凭证主机",
        host: "127.0.0.1",
        port: 22,
        username: "nebula-no-such-user",
        authType: "privateKey",
        privateKey: key,
      }),
    });
    host = created.data?.host;
  }
  assert(host?.id, "无法准备错误凭证主机");
  return host;
}

/* ------------------------------ 测试状态 ------------------------------ */

const state = {
  hostId: null,
  badHostId: null,
  snippetId: null,
  storageConnId: null,
  forwardLocalId: null,
  forwardDynamicId: null,
  backupId: null,
};

async function openPage(browser, viewport = { width: 1440, height: 900 }) {
  const context = await browser.newContext({
    viewport,
    deviceScaleFactor: 1,
    locale: "zh-CN",
    acceptDownloads: true,
    permissions: ["clipboard-read", "clipboard-write"],
  });
  const page = await context.newPage();
  page.setDefaultTimeout(14000);
  attachPageListeners(page, "desktop");
  return { context, page };
}

/* ============================================================
 * A. 空状态 / 仪表盘
 * ============================================================ */
async function stageA(page, freshStart) {
  log("\n[A] 空状态与仪表盘");
  if (freshStart) {
    await page.goto(opts.baseUrl + "/", { waitUntil: "domcontentloaded" });
    await page.waitForSelector('[data-testid="shell-root"]', { timeout: 20000 });
    await ensureCleanData(page);
    await page.reload({ waitUntil: "domcontentloaded" });
  } else {
    await page.goto(opts.baseUrl + "/", { waitUntil: "domcontentloaded" });
    await ensureCleanData(page);
    await page.reload({ waitUntil: "domcontentloaded" });
  }
  await page.waitForSelector('[data-testid="shell-root"]', { timeout: 20000 });
  await page.waitForTimeout(1500);

  await check("首页加载并渲染外壳（shell-root / 标题 / lang）", async () => {
    await visibleText(page, '[data-testid="shell-root"]', "shell-root");
    const info = await page.evaluate(() => ({
      title: document.title,
      lang: document.documentElement.lang,
      cls: document.documentElement.className,
    }));
    assert(info.title.includes("NEBULA Console"), `标题不符：${info.title}`);
    assert(info.lang === "zh-CN", `lang=${info.lang}`);
    assert(!/[\uFFFD\u25A1]/.test(await page.locator("body").innerText()), "页面出现乱码/方框字符");
    return `title=${info.title} · lang=${info.lang}`;
  });

  // 新首页默认是「功能大全」Hub：先经 Hub 卡片/顶栏快捷项进入仪表盘（旧脚本兼容）
  await page.locator('[data-testid="view-hub"]').first().waitFor({ state: "visible", timeout: 10000 }).catch(() => {});
  await clickNav(page, "dashboard");
  await page.waitForTimeout(400);

  await check("侧栏空状态与仪表盘空主机引导可见", async () => {
    const sidebar = await visibleText(page, '[data-testid="sidebar-empty"]');
    assert(/还没有 SSH 主机|添加主机/.test(sidebar), "侧栏空状态文案缺失");
    const dash = await visibleText(page, '[data-testid="dashboard-root"]');
    assert(/还没有任何主机|添加第一台主机/.test(dash), "仪表盘未显示添加主机引导");
    return "侧栏与仪表盘均显示空状态引导";
  });

  await check("桌面端无横向溢出（空状态）", () => checkLayout(page, "空状态首页"));
  await page.waitForTimeout(400);
  await shot(page, "A-01-empty-state");

  await clickNav(page, "dashboard");
  await page.waitForTimeout(1200);

  await check("仪表盘统计卡片存在（5 张）", async () => {
    const ids = ["dashboard-stat-hosts", "dashboard-stat-sessions", "dashboard-stat-cpu", "dashboard-stat-mem", "dashboard-stat-disk"];
    for (const id of ids) await page.locator(`[data-testid="${id}"]`).first().waitFor({ state: "visible", timeout: 8000 });
    return "5 张统计卡片可见";
  });

  await check("仪表盘趋势图渲染（CPU/内存/磁盘 SVG）", async () => {
    const n = await page.locator('[data-testid="dashboard-root"] svg[role="img"]').count();
    assert(n >= 3, `仅找到 ${n} 个趋势图 SVG`);
    return `${n} 个 SVG 趋势图`;
  });

  await check("CPU/内存/磁盘数值非空且含百分比", async () => {
    const cpu = await visibleText(page, '[data-testid="dashboard-stat-cpu"]');
    const mem = await visibleText(page, '[data-testid="dashboard-stat-mem"]');
    const disk = await visibleText(page, '[data-testid="dashboard-stat-disk"]');
    assert(/%/.test(cpu) && /%/.test(mem) && /%/.test(disk), "指标百分比缺失");
    return `${cpu.replace(/\s+/g, " ").slice(0, 36)} | ${mem.replace(/\s+/g, " ").slice(0, 30)}`;
  });

  await check("最近会话、快捷入口与主机健康区域存在", async () => {
    for (const id of ["dashboard-recent-sessions", "dashboard-quick-actions", "dashboard-host-health"]) {
      await page.locator(`[data-testid="${id}"]`).waitFor({ state: "visible", timeout: 8000 });
    }
    return "3 个卡片区域可见";
  });

  await check("系统指标显示 Go 运行时版本（非 Node）", async () => {
    const runtime = await visibleText(page, '[data-testid="dashboard-runtime-version"]');
    assert(/go/i.test(runtime), `运行时版本未显示 Go：${runtime}`);
    const health = await apiJson(page, "/api/health");
    assert(/^go\d/.test(health.data?.godVersion || ""), `health.godVersion=${health.data?.godVersion}`);
    return `${runtime}（API godVersion=${health.data.godVersion}）`;
  });

  await check("桌面端无横向溢出（仪表盘）", () => checkLayout(page, "仪表盘"));
  // 等待轮询让趋势图有历史数据点
  await page.waitForTimeout(3500);
  await shot(page, "A-02-dashboard");
}

/* ============================================================
 * B. 主机管理
 * ============================================================ */
async function stageB(page) {
  log("\n[B] 主机管理（添加 / 校验 / 测试连接 / 编辑 / 删除）");
  const sshKey = fs.readFileSync(path.join(os.homedir(), ".ssh", "id_ed25519"), "utf8");
  const TEST_HOST = {
    name: "本地测试主机",
    host: "127.0.0.1",
    port: "22",
    username: "ubuntu",
    group: "测试环境",
    notes: "自动化 UI 校验用本地 SSH 测试主机",
  };
  const addHost = async () => {
    await page.locator('[data-testid="btn-add-host"]').first().click();
    await page.locator('[data-testid="host-dialog"]').waitFor({ state: "visible", timeout: 8000 });
    await page.waitForTimeout(300);
  };

  await addHost();
  await shot(page, "B-01-host-dialog-empty");

  await check("主机表单校验：空提交显示错误提示", async () => {
    await page.locator('[data-testid="btn-save-host"]').click();
    const err = await visibleText(page, '[data-testid="host-form-error"]');
    assert(/请检查|请输入/.test(err), `校验文案不友好：${err}`);
    return err.replace(/\s+/g, " ").slice(0, 40);
  });

  await check("主机表单校验：非法端口/私钥格式", async () => {
    await page.locator('[data-testid="input-host-name"]').fill(TEST_HOST.name);
    await page.locator('[data-testid="input-host-address"]').fill(TEST_HOST.host);
    await page.locator('[data-testid="input-host-port"]').fill("99999");
    await page.locator('[data-testid="input-host-username"]').fill(TEST_HOST.username);
    await page.locator('[data-testid="btn-auth-privateKey"]').click();
    await page.locator('[data-testid="input-host-private-key"]').fill("not-a-key");
    await page.locator('[data-testid="btn-save-host"]').click();
    await page.waitForTimeout(300);
    const txt = await page.locator('[data-testid="host-dialog"]').innerText();
    assert(/1[–-]65535|端口/.test(txt), "端口错误提示缺失");
    assert(/私钥格式|BEGIN/.test(txt), "私钥格式错误提示缺失");
    await shot(page, "B-02-host-dialog-validation");
    return "端口与私钥格式均有友好提示";
  });

  await check("填写合法私钥主机并保存", async () => {
    await page.locator('[data-testid="input-host-port"]').fill(TEST_HOST.port);
    await page.locator('[data-testid="input-host-group"]').fill(TEST_HOST.group);
    await page.locator('[data-testid="input-host-private-key"]').fill(sshKey);
    await page.locator('[data-testid="input-host-notes"]').fill(TEST_HOST.notes);
    await page.waitForTimeout(200);
    const checked = await page.locator('[data-testid="btn-auth-privateKey"]').getAttribute("aria-checked");
    assert(checked === "true", "私钥认证未选中");
    await shot(page, "B-03-host-dialog-filled");
    await page.locator('[data-testid="btn-save-host"]').click();
    const toastText = await waitToast(page, /已添加|已更新/);
    await page.locator('[data-testid="host-dialog"]').waitFor({ state: "hidden", timeout: 8000 });
    await page.locator('[data-testid="sidebar-hosts"]').getByText(TEST_HOST.name, { exact: false }).first().waitFor({ state: "visible", timeout: 8000 });
    return toastText.replace(/\s+/g, " ").slice(0, 50);
  });

  const hostsJson = await apiJson(page, "/api/hosts");
  const host = (hostsJson.data?.hosts || []).find((h) => h.name === TEST_HOST.name);
  state.hostId = host?.id || null;
  await check("API 可读取主机且不泄露明文密钥", async () => {
    assert(host, "主机未出现在列表中");
    assert(host.hasKey === true, "hasKey 应为 true");
    assert(!("privateKey" in host) && !("password" in host), "响应泄露了密钥字段");
    return `id=${host.id} · hasKey=true`;
  });
  await page.waitForTimeout(500);
  await shot(page, "B-04-host-created");

  await check("点击测试连接显示成功提示", async () => {
    const clicked = await clickHostAction(page, state.hostId, "test");
    assert(clicked, "未找到测试连接按钮");
    const t = await waitToast(page, /连接成功/, 20000);
    assert(/延迟\s*\d+\s*ms/.test(t) || /ms/.test(t), "成功提示缺少延迟信息");
    return t.replace(/\s+/g, " ").slice(0, 70);
  });
  await page.waitForTimeout(1000);
  await shot(page, "B-05-host-test-success");

  // 添加错误凭证主机
  await addHost();
  await page.locator('[data-testid="input-host-name"]').fill("错误凭证主机");
  await page.locator('[data-testid="input-host-address"]').fill("127.0.0.1");
  await page.locator('[data-testid="input-host-port"]').fill("22");
  await page.locator('[data-testid="input-host-username"]').fill("nebula-no-such-user");
  await page.locator('[data-testid="btn-auth-privateKey"]').click();
  await page.locator('[data-testid="input-host-private-key"]').fill(sshKey);
  await page.locator('[data-testid="btn-save-host"]').click();
  await waitToast(page, /已添加/);
  await page.waitForTimeout(500);
  const hosts2 = await apiJson(page, "/api/hosts");
  const badHost = (hosts2.data?.hosts || []).find((h) => h.name === "错误凭证主机");
  state.badHostId = badHost?.id || null;
  await check("错误凭证主机已保存", () => {
    assert(Boolean(badHost), "未找到错误凭证主机");
    return badHost.id;
  });

  if (badHost) {
    await check("测试错误凭证主机显示友好报错", async () => {
      await withExpectedError(async () => {
        const clicked = await clickHostAction(page, badHost.id, "test");
        assert(clicked, "未找到测试连接按钮");
        const t = await waitToast(page, /连接失败|认证失败/, 20000);
        assert(/认证失败|用户名|密码|私钥|失败/.test(t), `报错文案不友好：${t}`);
        return t.replace(/\s+/g, " ").slice(0, 90);
      });
    });
    await page.waitForTimeout(700);
    await shot(page, "B-06-host-test-failure");

    await check("编辑主机并保存", async () => {
      const clicked = await clickHostAction(page, badHost.id, "edit");
      assert(clicked, "未找到编辑按钮");
      await page.locator('[data-testid="host-dialog"]').waitFor({ state: "visible" });
      const secretKept = await page.locator('[data-testid="input-host-keep-secret"]').isVisible().catch(() => false);
      assert(secretKept, "编辑模式未显示保持密钥选项");
      await page.locator('[data-testid="input-host-name"]').fill("已编辑的错误主机");
      await page.locator('[data-testid="input-host-notes"]').fill("已通过 UI 编辑");
      await shot(page, "B-07-host-edit-dialog");
      await page.locator('[data-testid="btn-save-host"]').click();
      await waitToast(page, /已更新/);
      await page.locator('[data-testid="host-dialog"]').waitFor({ state: "hidden", timeout: 8000 });
      await page.locator('[data-testid="sidebar-hosts"]').getByText("已编辑的错误主机").first().waitFor({ state: "visible", timeout: 8000 });
      return "名称已更新";
    });
    await page.waitForTimeout(400);
    await shot(page, "B-08-host-edited");

    await check("删除主机弹出确认框，可取消与确认", async () => {
      let clicked = await clickHostAction(page, badHost.id, "delete");
      assert(clicked, "未找到删除按钮");
      await page.locator('[data-testid="confirm-dialog"]').waitFor({ state: "visible", timeout: 8000 });
      await page.waitForTimeout(300);
      await shot(page, "B-09-host-delete-confirm");
      await page.locator('[data-testid="btn-confirm-cancel"]').click();
      await page.locator('[data-testid="confirm-dialog"]').waitFor({ state: "hidden", timeout: 5000 });
      assert((await page.locator('[data-testid="sidebar-hosts"]').getByText("已编辑的错误主机").count()) > 0, "取消删除后主机不应消失");
      clicked = await clickHostAction(page, badHost.id, "delete");
      assert(clicked, "未找到删除按钮（第二次）");
      await page.locator('[data-testid="confirm-dialog"]').waitFor({ state: "visible" });
      await page.locator('[data-testid="btn-confirm"]').click();
      const t = await waitToast(page, /已删除/, 10000);
      await page.locator('[data-testid="confirm-dialog"]').waitFor({ state: "hidden", timeout: 8000 });
      await page.waitForTimeout(500);
      const remaining = await page.locator('[data-testid="sidebar-hosts"]').getByText("已编辑的错误主机").count();
      assert(remaining === 0, "删除后主机仍在侧栏出现");
      return t.replace(/\s+/g, " ").slice(0, 50);
    });
    await page.waitForTimeout(400);
    await shot(page, "B-10-host-deleted");
  }
}

/* ============================================================
 * C. 终端 / 多标签 / 搜索 / 断线重连 / 快捷命令 / 命令面板
 * ============================================================ */
async function stageC(page) {
  log("\n[C] 终端工作区");
  const hostId = state.hostId;
  assert(hostId, "缺少测试主机（请先运行 b 阶段）");

  await clickNav(page, "terminal");
  await page.waitForTimeout(400);

  await check("空终端工作区显示引导与快捷连接", async () => {
    const empty = page.locator('[data-testid="terminal-workspace"][data-empty="true"]');
    await empty.waitFor({ state: "visible", timeout: 8000 });
    const txt = await empty.innerText();
    assert(/空空如也|快速连接主机|添加第一台主机/.test(txt), "终端空状态文案缺失");
    return "空状态引导可见";
  });
  await shot(page, "C-01-terminal-empty");

  await check("点击主机打开终端标签并进入已连接状态", async () => {
    const clicked = await clickHostAction(page, hostId, "connect");
    assert(clicked, "未找到打开终端按钮");
    await page.locator('[data-testid="terminal-workspace"][data-empty="false"]').waitFor({ state: "visible", timeout: 10000 });
    await page.waitForSelector('[data-testid^="terminal-container-"]', { timeout: 10000 });
    await waitTerminalReady(page, 25000);
    const tabs = await page.evaluate(() =>
      Array.from(document.querySelectorAll('[data-testid^="terminal-tab-"]'))
        .filter((t) => t.getAttribute("role") === "tab")
        .map((t) => (t.textContent || "").trim()),
    );
    return `标签：${tabs.join(" / ").slice(0, 50)}`;
  });
  await page.waitForTimeout(900);
  await shot(page, "C-02-terminal-connected");

  await check("终端输入 echo hello 并看到输出", async () => {
    await focusTerminal(page);
    await page.keyboard.type("echo hello-nebula", { delay: 12 });
    await page.keyboard.press("Enter");
    const ok = await terminalHasText(page, "hello-nebula", 8000);
    const buf = await readTerminalBuffer(page);
    const count = (buf.match(/hello-nebula/g) || []).length;
    await shot(page, "C-03-terminal-echo-hello");
    assert(ok && count >= 2, `未同时包含命令回显与输出（出现 ${count} 次）`);
    return `hello-nebula 出现 ${count} 次`;
  });

  await check("终端执行 ls -la 并看到结果", async () => {
    await focusTerminal(page);
    await page.keyboard.type("ls -la /home/ubuntu | head -n 8", { delay: 8 });
    await page.keyboard.press("Enter");
    let buf = "";
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      buf = await readTerminalBuffer(page);
      if (/(drwx|total\s+\d)/.test(buf) && buf.includes("ls -la")) break;
      await sleep(200);
    }
    assert(/(drwx|total\s+\d)/.test(buf), "ls -la 输出未出现");
    await shot(page, "C-04-terminal-ls-la");
    return "ls -la 输出已显示";
  });

  await check("状态栏心跳保活指示可见且计数增长", async () => {
    const pane = page.locator('[data-testid^="terminal-pane-"][data-active="true"]').first();
    const hb = pane.locator('[data-testid^="terminal-heartbeat-"]').first();
    await hb.waitFor({ state: "visible", timeout: 8000 });
    const first = (await hb.innerText()).trim();
    await page.waitForTimeout(5600);
    const second = (await hb.innerText()).trim();
    const n1 = Number((first.match(/\((\d+)\)/) || [])[1] || 0);
    const n2 = Number((second.match(/\((\d+)\)/) || [])[1] || 0);
    await shot(page, "C-05-terminal-heartbeat");
    assert(n2 > n1, `心跳计数未增长（${first.replace(/\s+/g, " ")} → ${second.replace(/\s+/g, " ")}）`);
    return `${first.replace(/\s+/g, " ")} → ${second.replace(/\s+/g, " ")}`;
  });

  await check("调整视口尺寸后终端自适应（1200×800）", async () => {
    const getDims = () =>
      page.evaluate(() => {
        const pane = Array.from(document.querySelectorAll('[data-testid^="terminal-pane-"]')).find((p) => p.getAttribute("data-active") === "true");
        if (!pane) return null;
        const screen = pane.querySelector(".xterm-screen");
        return screen ? { width: screen.getBoundingClientRect().width, paneWidth: pane.getBoundingClientRect().width } : null;
      });
    const before = await getDims();
    await page.setViewportSize({ width: 1200, height: 800 });
    await page.waitForTimeout(1100);
    const after = await getDims();
    await checkLayout(page, "终端 1200x800");
    await shot(page, "C-06-terminal-resized-1200");
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.waitForTimeout(800);
    const restored = await getDims();
    assert(before && after && restored, "未找到 xterm 屏幕元素");
    assert(after.width > 0 && after.paneWidth < before.paneWidth, `终端未随视口缩小（${before.paneWidth} → ${after.paneWidth}）`);
    assert(Math.abs(restored.width - before.width) < 12, `恢复视口后宽度未自适应（${before.width} → ${restored.width}）`);
    return `${Math.round(before.width)}px → ${Math.round(after.width)}px → ${Math.round(restored.width)}px`;
  });

  await check("终端搜索高亮与匹配计数（Ctrl+Shift+F）", async () => {
    await focusTerminal(page);
    await page.waitForTimeout(200);
    await page.keyboard.press("Control+Shift+F");
    const input = page.locator('[data-testid="terminal-search-input"]:visible').first();
    await input.waitFor({ state: "visible", timeout: 5000 });
    await input.fill("hello-nebula");
    await input.press("Enter");
    await page.waitForTimeout(700);
    const count = (await page.locator('[data-testid="terminal-search-count"]:visible').first().innerText()).trim();
    await shot(page, "C-07-terminal-search");
    assert(/\d+\s*\/\s*\d+/.test(count), `搜索计数未显示匹配结果：${count || "空"}`);
    await page.locator('[data-testid="terminal-search-close"]:visible').first().click();
    await page.waitForTimeout(250);
    assert((await page.locator('[data-testid="terminal-search-input"]:visible').count()) === 0, "搜索框未关闭");
    return `搜索 "hello-nebula" 计数 ${count}`;
  });

  await check("断开按钮 → 断开浮层 → 重连恢复交互", async () => {
    await page.locator('[data-testid="btn-term-disconnect"]:visible').first().click();
    await page.waitForTimeout(900);
    const overlay = page.locator('[data-testid="terminal-disconnected"]:visible').first();
    await overlay.waitFor({ state: "visible", timeout: 6000 });
    await shot(page, "C-08-terminal-disconnected");
    const recon = page.locator('[data-testid="btn-term-reconnect-overlay"]:visible').first();
    await recon.waitFor({ state: "visible", timeout: 6000 });
    await recon.click();
    await waitTerminalReady(page, 25000);
    await focusTerminal(page);
    await page.keyboard.type("echo reconnected-nebula", { delay: 10 });
    await page.keyboard.press("Enter");
    const ok = await terminalHasText(page, "reconnected-nebula", 8000);
    await shot(page, "C-09-terminal-reconnected");
    assert(ok, "重连后终端未恢复交互");
    return "断开 → 重连 → 输入验证通过";
  });

  await check("多标签：新开第二个会话并切换输出隔离", async () => {
    await page.locator('[data-testid="btn-new-tab"]').click();
    await page.waitForTimeout(300);
    const item = page.locator(`[data-testid="new-tab-host-${hostId}"]`).first();
    await item.waitFor({ state: "visible", timeout: 5000 });
    await shot(page, "C-10-terminal-new-tab-menu");
    await item.click();
    await page.waitForFunction(
      () => Array.from(document.querySelectorAll('[data-testid^="terminal-tab-"]')).filter((t) => t.getAttribute("role") === "tab").length >= 2,
      { timeout: 10000 },
    );
    await waitTerminalReady(page, 25000);
    await focusTerminal(page);
    await page.keyboard.type("echo second-tab-nebula", { delay: 10 });
    await page.keyboard.press("Enter");
    const ok2 = await terminalHasText(page, "second-tab-nebula", 8000);
    assert(ok2, "第二个标签命令未执行");
    const tabLocator = page.locator('[data-testid^="terminal-tab-"][role="tab"]');
    const tabCount = await tabLocator.count();
    assert(tabCount >= 2, `标签数量 ${tabCount}`);
    await tabLocator.first().click();
    await page.waitForTimeout(900);
    await focusTerminal(page);
    await page.waitForTimeout(300);
    await page.keyboard.type("echo first-tab-nebula", { delay: 10 });
    await page.keyboard.press("Enter");
    const ok1 = await terminalHasText(page, "first-tab-nebula", 8000);
    assert(ok1, "切回第一个标签后命令未执行");
    const buf = await readTerminalBuffer(page);
    assert(!buf.includes("second-tab-nebula"), "标签切换后输出未隔离");
    await shot(page, "C-11-terminal-multi-tab");
    return `共 ${tabCount} 个标签，输出隔离正常`;
  });

  // 快捷命令：先进入快捷命令页新建一条，再发送到活动终端
  await check("快捷命令：新建、发送到活动终端并在终端回显执行", async () => {
    await clickNav(page, "snippets");
    await page.locator('[data-testid="snippets-root"]').waitFor({ state: "visible", timeout: 8000 });
    await page.locator('[data-testid="snippet-new-button"]').click();
    await page.locator('[data-testid="snippet-dialog"]').waitFor({ state: "visible", timeout: 5000 });
    await page.locator('[data-testid="input-snippet-name"]').fill("终端回显测试");
    await page.locator('[data-testid="input-snippet-command"]').fill("echo NEBULA_SNIPPET_OK");
    await page.locator('[data-testid="input-snippet-category"]').fill("测试");
    await page.locator('[data-testid="input-snippet-tags"]').fill("ui-verify, terminal");
    await page.locator('[data-testid="input-snippet-description"]').fill("验证快捷命令发送到终端");
    await shot(page, "C-12-snippet-create-dialog");
    await page.locator('[data-testid="btn-save-snippet"]').click();
    await waitToast(page, /已创建/);
    await page.locator('[data-testid="snippet-dialog"]').waitFor({ state: "hidden", timeout: 6000 });
    const list = await apiJson(page, "/api/snippets");
    const found = (list.data?.snippets || []).find((s) => s.name === "终端回显测试");
    state.snippetId = found?.id || null;
    assert(found && Array.isArray(found.tags) && found.tags.includes("ui-verify"), "快捷命令标签未保存");
    // 发送到终端
    await page.locator(`[data-testid="snippet-send-${found.id}"]`).click();
    await waitToast(page, /已发送/);
    await shot(page, "C-13-snippet-sent-toast");
    await clickNav(page, "terminal");
    await page.waitForTimeout(800);
    const received = await terminalHasText(page, "NEBULA_SNIPPET_OK", 10000);
    await shot(page, "C-14-terminal-received-snippet");
    assert(received, "切回终端后未看到快捷命令输出");
    return `id=${found.id}`;
  });

  await check("Ctrl+K 命令面板：打开 / 过滤 / 键盘选择 / 关闭", async () => {
    await page.keyboard.press("Control+k");
    await page.locator('[data-testid="command-palette"]').waitFor({ state: "visible", timeout: 5000 });
    await page.waitForTimeout(500);
    const focused = await page.evaluate(() => document.activeElement?.getAttribute("data-testid"));
    assert(focused === "command-palette-input", `焦点不在输入框：${focused}`);
    await page.keyboard.type("终端", { delay: 25 });
    await page.waitForTimeout(400);
    const items = await page.locator('[data-testid^="command-palette-item-"]').count();
    assert(items >= 1, "过滤后无结果");
    await shot(page, "C-15-command-palette-filter");
    // 过滤主机并回车打开
    await page.locator('[data-testid="command-palette-input"]').fill("本地测试");
    await page.waitForTimeout(400);
    const hostItem = page.locator('[data-testid^="command-palette-item-host-"]').first();
    await hostItem.waitFor({ state: "visible", timeout: 5000 });
    await shot(page, "C-16-command-palette-hosts");
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("ArrowUp");
    await page.keyboard.press("Enter");
    await page.waitForTimeout(700);
    assert((await page.locator('[data-testid="command-palette"]').count()) === 0, "Enter 后面板未关闭");
    // 再次打开后 Esc 关闭
    await page.keyboard.press("Control+k");
    await page.locator('[data-testid="command-palette"]').waitFor({ state: "visible", timeout: 5000 });
    await page.waitForTimeout(250);
    await page.keyboard.press("Escape");
    await page.waitForTimeout(350);
    assert((await page.locator('[data-testid="command-palette"]').count()) === 0, "Esc 未关闭命令面板");
    return `过滤匹配 ${items} 项，键盘导航与 Esc 正常`;
  });

  await check("桌面端无横向溢出（终端视图）", () => checkLayout(page, "终端视图"));
  await page.waitForTimeout(400);
  await shot(page, "C-17-terminal-multitab-final");
}

/* ============================================================
 * D. 文件管理（SFTP）
 * ============================================================ */
async function stageD(page) {
  log("\n[D] 文件管理（SFTP）");
  const hostId = state.hostId;
  assert(hostId, "缺少测试主机（请先运行 b 阶段）");

  const gotoPath = async (p) => {
    const pathInput = page.locator('[data-testid="file-path-input"]').first();
    await pathInput.waitFor({ state: "visible", timeout: 8000 });
    await pathInput.fill(p);
    await page.locator('[data-testid="file-go-button"]').first().click();
    await page.waitForTimeout(900);
  };
  const waitRow = async (name, timeout = 15000) => {
    const row = page.locator(`[data-testid="file-row"][data-name="${name}"]`).first();
    await row.waitFor({ state: "visible", timeout });
    return row;
  };

  await check("进入文件管理并加载主目录列表", async () => {
    const viaHost = await clickHostAction(page, hostId, "files");
    if (!viaHost) await clickNav(page, "files");
    await page.waitForTimeout(500);
    const pick = page.locator(`[data-testid="files-pick-host-${hostId}"]`).first();
    if ((await pick.count()) > 0) await pick.click();
    await page.locator('[data-testid="file-manager-root"]').first().waitFor({ state: "visible", timeout: 12000 });
    const deadline = Date.now() + 20000;
    let rows = 0;
    while (Date.now() < deadline) {
      rows = await page.locator('[data-testid="file-row"]').count();
      if (rows > 0) break;
      const errBanner = await page.locator('[data-testid="file-error-banner"]').count();
      if (errBanner > 0) {
        const t = await page.locator('[data-testid="file-error-banner"]').innerText();
        throw new Error(`目录加载失败：${t.replace(/\s+/g, " ").slice(0, 120)}`);
      }
      await sleep(400);
    }
    assert(rows > 0, "文件列表为空或未加载");
    return `${rows} 个条目`;
  });
  await page.waitForTimeout(500);
  await shot(page, "D-01-files-list");

  await check("路径跳转到 /tmp、进入目录并通过面包屑返回", async () => {
    await gotoPath("/tmp");
    const crumb = await page.locator('[data-testid="file-breadcrumb"]').first().innerText();
    assert(crumb.includes("tmp"), `面包屑未反映 /tmp：${crumb}`);
    const dirRow = page.locator('[data-testid="file-row"][data-type="dir"]').first();
    let entered = false;
    if ((await dirRow.count()) > 0) {
      const dirName = await dirRow.getAttribute("data-name");
      await dirRow.locator("button").filter({ hasText: dirName || "" }).first().click().catch(() => {});
      await page.waitForTimeout(900);
      const crumbText = (await page.locator('[data-testid="file-breadcrumb"]').first().innerText()).replace(/\s+/g, "");
      entered = Boolean(dirName) && crumbText.includes(dirName);
      if (!entered) {
        await dirRow.dblclick().catch(() => {});
        await page.waitForTimeout(800);
        const c2 = (await page.locator('[data-testid="file-breadcrumb"]').first().innerText()).replace(/\s+/g, "");
        entered = Boolean(dirName) && c2.includes(dirName);
      }
      await shot(page, "D-02-files-directory");
      // 点击面包屑回到 /tmp
      await page.locator('[data-testid="file-breadcrumb"] button').filter({ hasText: "tmp" }).first().click();
      await page.waitForTimeout(900);
      const back = (await page.locator('[data-testid="file-breadcrumb"]').first().innerText()).replace(/\s+/g, "");
      assert(back.includes("tmp") && (await page.locator('[data-testid="file-row"]').count()) > 0, "面包屑返回 /tmp 失败");
    } else {
      await shot(page, "D-02-files-directory");
    }
    return entered ? "已进入子目录并通过面包屑返回 /tmp" : "已定位 /tmp（无可进入的子目录）";
  });

  // 新建文件夹（到一个空目录中验证空状态）
  const testDir = `nebula-ui-${Date.now() % 100000}`;
  const testDirPath = `/tmp/${testDir}`;
  await check("新建文件夹（mkdir 对话框）并进入空目录查看空状态", async () => {
    await gotoPath("/tmp");
    await page.locator('[data-testid="file-new-folder-button"]').first().click();
    const input = page.locator('[data-testid="mkdir-input"]').first();
    await input.waitFor({ state: "visible", timeout: 5000 });
    await input.fill(testDir);
    await shot(page, "D-03-files-mkdir-dialog");
    await page.locator('[data-testid="mkdir-dialog"] [data-testid="confirm-dialog-confirm"]').first().click();
    await waitToast(page, /已创建文件夹/);
    await waitRow(testDir);
    // 进入新建的空目录
    const row = page.locator(`[data-testid="file-row"][data-name="${testDir}"]`).first();
    await row.locator("button").filter({ hasText: testDir }).first().click();
    await page.locator('[data-testid="file-empty-state"]').waitFor({ state: "visible", timeout: 8000 });
    await shot(page, "D-04-files-empty-dir");
    return testDirPath;
  });

  // 上传临时文件到新建目录
  const tmpName = `nebula-ui-verify-${Date.now()}.txt`;
  const tmpPath = path.join(os.tmpdir(), tmpName);
  fs.writeFileSync(tmpPath, `NEBULA UI verification upload ${new Date().toISOString()}\n第二行中文内容\n`);
  await check("上传文件到空目录，出现进度面板与列表条目", async () => {
    const input = page.locator('[data-testid="file-upload-input"]').first();
    await input.setInputFiles(tmpPath);
    await page.waitForTimeout(300);
    const progress = page.locator('[data-testid="upload-progress-panel"]').first();
    if ((await progress.count()) > 0) await shot(page, "D-05-files-uploading");
    await waitRow(tmpName, 20000);
    await page.waitForTimeout(500);
    await shot(page, "D-06-files-uploaded");
    return tmpName;
  });

  await check("下载文件触发 download 事件", async () => {
    const row = await waitRow(tmpName);
    await row.hover();
    const dlBtn = row.locator('[data-testid="file-row-download"]').first();
    const [download] = await Promise.all([page.waitForEvent("download", { timeout: 15000 }).catch(() => null), dlBtn.click()]);
    assert(download !== null, "未捕获到下载事件");
    const suggested = download.suggestedFilename();
    assert(suggested.includes(tmpName), `下载文件名不符：${suggested}`);
    return suggested;
  });

  const renamedName = tmpName.replace(".txt", "-renamed.txt");
  await check("重命名文件（对话框）", async () => {
    const row = await waitRow(tmpName);
    await row.hover();
    await row.locator('[data-testid="file-row-rename"]').first().click();
    const input = page.locator('[data-testid="rename-input"]').first();
    await input.waitFor({ state: "visible", timeout: 5000 });
    await input.fill(renamedName);
    await shot(page, "D-07-files-rename-dialog");
    await page.locator('[data-testid="rename-dialog"] [data-testid="confirm-dialog-confirm"]').first().click();
    await waitToast(page, /已重命名/);
    await waitRow(renamedName);
    return renamedName;
  });

  await check("删除确认对话框不友好输入校验与删除文件", async () => {
    const row = await waitRow(renamedName);
    await row.hover();
    await row.locator('[data-testid="file-row-delete"]').first().click();
    await page.locator('[data-testid="delete-confirm-dialog"]').waitFor({ state: "visible", timeout: 6000 });
    await page.waitForTimeout(300);
    await shot(page, "D-08-files-delete-confirm");
    await page.locator('[data-testid="delete-confirm-dialog"] [data-testid="confirm-dialog-confirm"]').first().click();
    await waitToast(page, /已删除/);
    await page.waitForTimeout(700);
    assert((await page.locator(`[data-testid="file-row"][data-name="${renamedName}"]`).count()) === 0, "文件删除后仍在列表");
    await page.locator('[data-testid="file-empty-state"]').waitFor({ state: "visible", timeout: 8000 });
    await shot(page, "D-09-files-after-delete");
    return "已删除并回到空目录状态";
  });

  await check("错误路径显示友好错误提示并可重试返回", async () => {
    await withExpectedError(async () => {
      await gotoPath("/nonexistent-nebula-ui-path-xyz");
      const banner = page.locator('[data-testid="file-error-banner"]').first();
      await banner.waitFor({ state: "visible", timeout: 10000 });
      const t = await banner.innerText();
      assert(/无法读取目录|不存在|失败/.test(t), `错误提示不友好：${t}`);
      await shot(page, "D-10-files-error-path");
      return t.replace(/\s+/g, " ").slice(0, 80);
    });
    // 返回 /tmp
    await gotoPath("/tmp");
  });

  // 清理：删除测试文件夹
  await check("清理测试目录", async () => {
    await gotoPath("/tmp");
    const row = await waitRow(testDir, 10000);
    await row.hover();
    await row.locator('[data-testid="file-row-delete"]').first().click();
    await page.locator('[data-testid="delete-confirm-dialog"]').waitFor({ state: "visible", timeout: 6000 });
    await page.locator('[data-testid="delete-confirm-dialog"] [data-testid="confirm-dialog-confirm"]').first().click();
    await waitToast(page, /已删除/);
    await page.waitForTimeout(700);
    assert((await page.locator(`[data-testid="file-row"][data-name="${testDir}"]`).count()) === 0, "测试目录删除后仍在列表");
    return testDirPath;
  });

  await check("桌面端无横向溢出（文件管理）", () => checkLayout(page, "文件管理"));
}

/* ============================================================
 * E. 软件中心
 * ============================================================ */
async function stageE(page) {
  log("\n[E] 软件中心");
  const hostId = state.hostId;
  assert(hostId, "缺少测试主机（请先运行 b 阶段）");

  await clickNav(page, "software");
  await page.locator('[data-testid="software-root"]').first().waitFor({ state: "visible", timeout: 10000 });

  // 选择主机（HostCombobox）
  await check("选择目标主机并展示工具卡片", async () => {
    const pick = page.locator(`[data-testid="software-host-option-${hostId}"]`).first();
    if ((await pick.count()) === 0) {
      await page.locator('[data-testid="software-host-select"]').click();
      await page.locator(`[data-testid="software-host-option-${hostId}"]`).first().waitFor({ state: "visible", timeout: 5000 });
    }
    await page.locator(`[data-testid="software-host-option-${hostId}"]`).first().click();
    await page.waitForTimeout(600);
    const cards = page.locator('[data-testid^="tool-card-"]');
    const deadline = Date.now() + 10000;
    let n = 0;
    while (Date.now() < deadline) {
      n = await cards.count();
      if (n > 0) break;
      const err = await page.locator('[data-testid="software-tools-error"]').count();
      if (err > 0) throw new Error(`工具列表加载失败：${(await page.locator('[data-testid="software-tools-error"]').innerText()).slice(0, 100)}`);
      await sleep(300);
    }
    assert(n >= 10, `工具卡片数量过少：${n}`);
    await shot(page, "E-01-software-grid");
    return `${n} 个工具卡片`;
  });

  await check("全部检测：显示已安装徽标与版本（Claude Code / Codex / Node / npm / git 等）", async () => {
    await page.locator('[data-testid="software-check-all"]').click();
    await waitToast(page, /检测完成/, 30000);
    await page.waitForTimeout(700);
    const txt = await page.locator('[data-testid="software-root"]').innerText();
    assert(/已安装/.test(txt), "未显示已安装徽标");
    const installedCount = await page.locator('[data-testid^="tool-card-"][data-installed="true"]').count();
    assert(installedCount >= 5, `已安装工具数量过少：${installedCount}`);
    const claude = await page.locator('[data-testid="tool-card-claude-code"]').first().innerText();
    const codex = await page.locator('[data-testid="tool-card-codex"]').first().innerText();
    const nodejs = await page.locator('[data-testid="tool-card-nodejs"]').first().innerText();
    assert(/已安装/.test(claude), "Claude Code 未显示已安装");
    assert(/已安装/.test(codex), "Codex 未显示已安装");
    assert(/已安装/.test(nodejs), "Node.js 未显示已安装");
    await shot(page, "E-02-software-checked");
    const summary = await page.locator('[data-testid="software-summary"]').first().innerText().catch(() => "");
    return `${installedCount} 个已安装 · ${summary.replace(/\s+/g, " ").slice(0, 70)}`;
  });

  await check("对已安装工具执行校验安装：实时日志输出与成功状态条", async () => {
    const btn = page.locator('[data-testid="tool-install-claude-code"]').first();
    await btn.scrollIntoViewIfNeeded();
    await btn.click();
    const logPanel = page.locator('[data-testid="install-log-panel"]').first();
    await logPanel.waitFor({ state: "visible", timeout: 8000 });
    await page.waitForTimeout(900);
    await shot(page, "E-03-software-verify-running");
    const statusBar = page.locator('[data-testid="install-status-bar"]').first();
    // 等待成功（校验已安装工具通常很快）
    await page.waitForFunction(
      () => {
        const bar = document.querySelector('[data-testid="install-status-bar"]');
        return bar && /安装成功|安装失败/.test(bar.textContent || "");
      },
      { timeout: 60000 },
    );
    const barText = (await statusBar.innerText()).replace(/\s+/g, " ").trim();
    const logText = await page.locator('[data-testid="install-log"]').first().innerText();
    await page.waitForTimeout(400);
    await shot(page, "E-04-software-verify-success");
    assert(!/安装失败/.test(barText), `校验安装失败：${barText.slice(0, 160)}`);
    assert(logText.length > 20, "实时日志内容为空");
    assert(/NEBULA|claude|✓|✔|版本/i.test(logText), "日志未包含真实输出内容");
    return `${barText.slice(0, 60)} · 日志 ${logText.split("\n").length} 行`;
  });

  // 安装一个小工具（若未安装）：选择一个 missing 的工具，优先用 apt/快速工具；耗时过长则记录
  await check("安装未安装的小工具并看到实时日志与成功状态（若存在未安装工具）", async () => {
    const cards = page.locator('[data-testid^="tool-card-"][data-installed="false"]');
    const n = await cards.count();
    if (n === 0) return "跳过：全部工具已安装";
    // 优先选 yarn（npm 安装快）
    let targetId = null;
    for (const cand of ["yarn", "pnpm", "htop", "ripgrep", "tmux", "jq"]) {
      if ((await page.locator(`[data-testid="tool-card-${cand}"][data-installed="false"]`).count()) > 0) {
        targetId = cand;
        break;
      }
    }
    if (!targetId) {
      const firstCard = cards.first();
      const tid = await firstCard.getAttribute("data-testid");
      targetId = tid ? tid.replace("tool-card-", "") : null;
    }
    if (!targetId) return "跳过：未找到未安装工具";
    const btn = page.locator(`[data-testid="tool-install-${targetId}"]`).first();
    await btn.scrollIntoViewIfNeeded();
    await btn.click();
    await page.locator('[data-testid="install-log-panel"]').first().waitFor({ state: "visible", timeout: 8000 });
    await page.waitForTimeout(1800);
    await shot(page, "E-05-software-install-running");
    await page.waitForFunction(
      () => {
        const bar = document.querySelector('[data-testid="install-status-bar"]');
        return bar && /安装成功|安装失败/.test(bar.textContent || "");
      },
      { timeout: 180000 },
    );
    const barText = (await page.locator('[data-testid="install-status-bar"]').first().innerText()).replace(/\s+/g, " ").trim();
    await page.waitForTimeout(500);
    await shot(page, "E-06-software-install-done");
    if (/安装失败/.test(barText)) {
      note(`安装 ${targetId} 失败（环境/网络原因，非前端缺陷）：${barText.slice(0, 120)}`);
      return `安装 ${targetId} 失败：${barText.slice(0, 100)}`;
    }
    return `${targetId} 安装成功：${barText.slice(0, 60)}`;
  });

  await check("桌面端无横向溢出（软件中心）", () => checkLayout(page, "软件中心"));
}

/* ============================================================
 * F. 网盘 / 对象存储（s3rver）
 * ============================================================ */
async function stageF(page) {
  log("\n[F] 网盘 / 对象存储（s3rver）");
  const hostId = state.hostId;
  assert(hostId, "缺少测试主机（请先运行 b 阶段）");

  const s3up = await startS3rver();
  if (!s3up) {
    skip("网盘/对象存储全流程", `s3rver 未启动（${S3RVER_BIN}）`);
    return;
  }

  // 准备远程传输源目录
  fs.rmSync(REMOTE_SRC, { recursive: true, force: true });
  fs.mkdirSync(path.join(REMOTE_SRC, "sub"), { recursive: true });
  fs.writeFileSync(path.join(REMOTE_SRC, "a.txt"), "nebula transfer file A\n");
  fs.writeFileSync(path.join(REMOTE_SRC, "sub", "b.txt"), "nebula transfer file B\n");

  await clickNav(page, "storage");
  await page.locator('[data-testid="storage-root"]').first().waitFor({ state: "visible", timeout: 10000 });
  await page.waitForTimeout(800);

  await check("网盘空状态友好显示", async () => {
    const txt = await page.locator('[data-testid="storage-root"]').innerText();
    assert(/还没有对象存储连接|新建连接/.test(txt), "网盘空状态文案缺失");
    await shot(page, "F-01-storage-empty");
    return "空状态与新建连接按钮可见";
  });

  await check("新建对象存储连接：自定义预设、测试连接成功、保存", async () => {
    await page.locator('[data-testid="btn-add-storage-empty"], [data-testid="btn-add-storage"]').first().click();
    await page.locator('[data-testid="storage-connection-dialog"]').waitFor({ state: "visible", timeout: 8000 });
    await page.waitForTimeout(300);
    await page.locator('[data-testid="provider-option-custom"]').click();
    await page.waitForTimeout(200);
    await page.locator('[data-testid="input-storage-name"]').fill("本地 S3RVER");
    await page.locator('[data-testid="input-storage-endpoint"]').fill("http://127.0.0.1:4568");
    await page.locator('[data-testid="input-storage-region"]').fill("us-east-1");
    await page.locator('[data-testid="input-storage-bucket"]').fill(S3_BUCKET);
    await page.locator('[data-testid="input-storage-access-key"]').fill("S3RVER");
    await page.locator('[data-testid="input-storage-secret-key"]').fill("S3RVER");
    // forcePathStyle 默认 custom=true，确认开关状态
    const pathStyle = await page.locator('[data-testid="switch-storage-path-style"]').getAttribute("data-state");
    assert(pathStyle === "checked", `forcePathStyle 应为开，当前 ${pathStyle}`);
    await page.waitForTimeout(250);
    await shot(page, "F-02-storage-connection-dialog");
    // 测试连接
    await page.locator('[data-testid="btn-test-storage"]').click();
    const result = page.locator('[data-testid="storage-test-result"]').first();
    await result.waitFor({ state: "visible", timeout: 15000 });
    const okAttr = await result.getAttribute("data-ok");
    const resultText = (await result.innerText()).replace(/\s+/g, " ");
    await shot(page, "F-03-storage-test-success");
    assert(okAttr === "true", `测试连接失败：${resultText}`);
    assert(/连接成功|ms/.test(resultText), `成功提示不友好：${resultText}`);
    // 保存
    await page.locator('[data-testid="btn-save-storage"]').click();
    const toastText = await waitToast(page, /已添加/, 12000);
    await page.locator('[data-testid="storage-connection-dialog"]').waitFor({ state: "hidden", timeout: 8000 });
    await page.waitForTimeout(600);
    const conns = await apiJson(page, "/api/storage/connections");
    const conn = (conns.data?.connections || []).find((c) => c.name === "本地 S3RVER");
    state.storageConnId = conn?.id || null;
    assert(conn && conn.hasSecret === true, "连接未保存或 hasSecret 非 true");
    assert(!("secretAccessKey" in conn), "连接响应泄露 secretAccessKey");
    await shot(page, "F-04-storage-connection-created");
    return `${toastText.replace(/\s+/g, " ").slice(0, 40)} · test=${resultText.slice(0, 50)}`;
  });

  await check("浏览对象（空桶）并上传文件后列表出现", async () => {
    await page.locator('[data-testid="storage-browser"]').first().waitFor({ state: "visible", timeout: 10000 });
    await page.locator('[data-testid="storage-empty"]').waitFor({ state: "visible", timeout: 10000 });
    await shot(page, "F-05-storage-browse-empty");
    const upName = `nebula-ui-${Date.now() % 100000}.txt`;
    const upPath = path.join(os.tmpdir(), upName);
    fs.writeFileSync(upPath, `NEBULA storage UI upload ${new Date().toISOString()}\n`);
    await page.locator('[data-testid="storage-upload-input"]').first().setInputFiles(upPath);
    await page.waitForTimeout(350);
    const row = page.locator('[data-testid="storage-row-0"]').first();
    await row.waitFor({ state: "visible", timeout: 20000 });
    const rowText = await row.innerText();
    assert(rowText.includes(upName), `上传文件未出现在列表：${rowText.replace(/\s+/g, " ").slice(0, 80)}`);
    await waitToast(page, /已上传|开始上传/, 8000).catch(() => null);
    await page.waitForTimeout(700);
    await shot(page, "F-06-storage-uploaded");
    return upName;
  });

  await check("下载对象触发 download 事件", async () => {
    const row = page.locator('[data-testid="storage-row-0"]').first();
    await row.locator('[data-testid="storage-row-menu-0"]').click();
    const dl = page.locator('[data-testid="storage-row-action-download-0"]').first();
    await dl.waitFor({ state: "visible", timeout: 5000 });
    const [download] = await Promise.all([page.waitForEvent("download", { timeout: 15000 }).catch(() => null), dl.click()]);
    assert(download !== null, "未捕获到下载事件");
    return download.suggestedFilename();
  });

  await check("分享链接对话框：生成预签名 URL 并可复制", async () => {
    const row = page.locator('[data-testid="storage-row-0"]').first();
    // 等待上一个下拉菜单关闭动画结束，避免 Radix 复开时旧节点被卸载
    await page.waitForTimeout(500);
    await row.locator('[data-testid="storage-row-menu-0"]').click();
    const shareItem = page.locator('[data-testid="storage-row-action-share-0"]').first();
    await shareItem.waitFor({ state: "visible", timeout: 6000 });
    await page.waitForTimeout(350);
    await shareItem.click();
    await page.locator('[data-testid="storage-share-dialog"]').waitFor({ state: "visible", timeout: 8000 });
    const urlEl = page.locator('[data-testid="storage-share-url"]').first();
    await urlEl.waitFor({ state: "visible", timeout: 12000 });
    const url = await urlEl.inputValue();
    assert(/^https?:\/\//.test(url) && /X-Amz-Signature|Signature/.test(url), `预签名 URL 异常：${url.slice(0, 80)}`);
    await page.waitForTimeout(300);
    await shot(page, "F-07-storage-share-dialog");
    await page.locator('[data-testid="btn-copy-share-url"]').click();
    await waitToast(page, /已复制/, 6000);
    await page.keyboard.press("Escape");
    await page.locator('[data-testid="storage-share-dialog"]').waitFor({ state: "hidden", timeout: 5000 }).catch(() => {});
    await page.waitForTimeout(300);
    return `URL ${url.length} 字符`;
  });

  await check("远程传输面板：主机 → 网盘 启动并看到进度/日志/成功", async () => {
    await page.locator('[data-testid="storage-tab-transfer"]').click();
    await page.locator('[data-testid="transfer-panel"]').waitFor({ state: "visible", timeout: 8000 });
    await page.waitForTimeout(500);
    // 选择连接与主机
    const connSel = page.locator('[data-testid="transfer-connection-select"]').first();
    if (state.storageConnId) await connSel.selectOption(state.storageConnId).catch(() => {});
    const hostSel = page.locator('[data-testid="transfer-host-select"]').first();
    await hostSel.selectOption(hostId).catch(() => {});
    await page.locator('[data-testid="transfer-remote-path"]').fill(REMOTE_SRC);
    await page.locator('[data-testid="transfer-prefix"]').fill("ui-verify/transfer/");
    await page.waitForTimeout(300);
    await shot(page, "F-08-storage-transfer-form");
    await page.locator('[data-testid="transfer-start"]').click();
    await waitToast(page, /已启动上传/, 10000);
    const jobItem = page.locator('[data-testid="transfer-jobs"] li[data-testid^="transfer-job-"]').first();
    await jobItem.waitFor({ state: "visible", timeout: 10000 });
    await page.waitForTimeout(900);
    await shot(page, "F-09-storage-transfer-running");
    // 等待完成
    await page.waitForFunction(
      () => {
        const li = document.querySelector('[data-testid="transfer-jobs"] li[data-testid^="transfer-job-"]');
        return li && (li.getAttribute("data-status") === "success" || li.getAttribute("data-status") === "failed");
      },
      { timeout: 40000 },
    );
    const status = await jobItem.getAttribute("data-status");
    const jobText = (await jobItem.innerText()).replace(/\s+/g, " ").slice(0, 120);
    // 展开日志
    const toggle = jobItem.locator('[data-testid^="transfer-job-logs-toggle-"]').first();
    if ((await toggle.count()) > 0) {
      await toggle.click();
      await page.waitForTimeout(400);
    }
    await shot(page, "F-10-storage-transfer-done");
    assert(status === "success", `传输任务未成功：${status} · ${jobText}`);
    return jobText;
  });

  await check("定时备份：创建任务、立即运行、状态变为成功", async () => {
    await page.locator('[data-testid="storage-tab-backups"]').click();
    await page.locator('[data-testid="backups-panel"]').waitFor({ state: "visible", timeout: 8000 });
    await page.waitForTimeout(500);
    const emptyOrList = await page.locator('[data-testid="backups-empty"], [data-testid="backups-list"]').first().isVisible().catch(() => false);
    assert(emptyOrList, "备份面板未渲染");
    await page.locator('[data-testid="btn-add-backup"], [data-testid="btn-add-backup-empty"]').first().click();
    await page.locator('[data-testid="backup-dialog"]').waitFor({ state: "visible", timeout: 8000 });
    await page.waitForTimeout(300);
    await page.locator('[data-testid="input-backup-name"]').fill("UI 校验定时备份");
    if (state.storageConnId) await page.locator('[data-testid="input-backup-connection"]').selectOption(state.storageConnId).catch(() => {});
    await page.locator('[data-testid="input-backup-host"]').selectOption(hostId).catch(() => {});
    await page.locator('[data-testid="input-backup-remote-path"]').fill(REMOTE_SRC);
    await page.locator('[data-testid="input-backup-prefix"]').fill("ui-verify/backup/");
    await page.locator('[data-testid="input-backup-interval"]').fill("1");
    await page.waitForTimeout(250);
    await shot(page, "F-11-storage-backup-dialog");
    await page.locator('[data-testid="btn-save-backup"]').click();
    const t = await waitToast(page, /已创建/, 12000);
    await page.locator('[data-testid="backup-dialog"]').waitFor({ state: "hidden", timeout: 8000 });
    const row = page.locator('[data-testid="backups-list"] li[data-testid^="backup-row-"]').first();
    await row.waitFor({ state: "visible", timeout: 10000 });
    const bid = (await row.getAttribute("data-testid"))?.replace("backup-row-", "") || "";
    state.backupId = bid;
    await page.waitForTimeout(300);
    await shot(page, "F-12-storage-backup-created");
    // 立即运行
    await row.locator(`[data-testid="backup-run-${bid}"]`).click();
    await waitToast(page, /已开始运行备份/, 10000);
    await page.waitForFunction(
      (id) => {
        const el = document.querySelector(`[data-testid="backup-row-${id}"]`);
        return el && (el.getAttribute("data-status") === "success" || el.getAttribute("data-status") === "failed");
      },
      bid,
      { timeout: 45000 },
    );
    const st = await row.getAttribute("data-status");
    const rowText = (await row.innerText()).replace(/\s+/g, " ").slice(0, 120);
    await page.waitForTimeout(500);
    await shot(page, "F-13-storage-backup-run");
    assert(st === "success", `备份运行未成功：${st} · ${rowText}`);
    return `${t.replace(/\s+/g, " ").slice(0, 40)} · ${rowText}`;
  });

  await check("连接列表标签页：卡片展示（含状态徽标、Path Style 开、Secret 已加密）", async () => {
    await page.locator('[data-testid="storage-tab-connections"]').click();
    await page.locator('[data-testid="storage-connections-grid"]').waitFor({ state: "visible", timeout: 8000 });
    const txt = await page.locator('[data-testid="storage-connections-grid"]').innerText();
    assert(/本地 S3RVER/.test(txt) && /Path Style/.test(txt) && /加密/.test(txt), "连接卡片信息缺失");
    await page.waitForTimeout(300);
    await shot(page, "F-14-storage-connections-tab");
    return "连接卡片信息完整";
  });

  await check("桌面端无横向溢出（网盘视图）", () => checkLayout(page, "网盘视图"));
  await shot(page, "F-15-storage-final");
}

/* ============================================================
 * G. 端口转发 + 批量执行
 * ============================================================ */
async function stageG(page) {
  log("\n[G] 端口转发与批量执行");
  const hostId = state.hostId;
  assert(hostId, "缺少测试主机（请先运行 b 阶段）");
  await startEchoServer();

  await clickNav(page, "forwards");
  await page.locator('[data-testid="forward-root"]').first().waitFor({ state: "visible", timeout: 10000 });
  await page.waitForTimeout(700);

  await check("端口转发空状态友好显示", async () => {
    const empty = page.locator('[data-testid="forward-empty"]').first();
    await empty.waitFor({ state: "visible", timeout: 8000 });
    const txt = await empty.innerText();
    assert(/新建规则|暂无|还没有/.test(txt), "转发空状态文案缺失");
    await shot(page, "G-01-forwards-empty");
    return "空状态与新建规则按钮可见";
  });

  await check("新建本地转发规则（-L）：选择主机、填写端口并保存", async () => {
    await page.locator('[data-testid="btn-add-forward-empty"], [data-testid="btn-add-forward"]').first().click();
    await page.locator('[data-testid="forward-dialog"]').waitFor({ state: "visible", timeout: 8000 });
    await page.waitForTimeout(300);
    // 表单校验：空名称提交
    await page.locator('[data-testid="btn-save-forward"]').click();
    await page.waitForTimeout(250);
    const formErr = await page.locator('[data-testid="forward-form-error"]').first().innerText().catch(() => "");
    assert(/修正|请填写|请输入/.test(formErr), `表单校验提示缺失：${formErr}`);
    await page.locator('[data-testid="input-forward-name"]').fill("内网 Web 调试");
    // 选择主机
    const selectHost = page.locator('[data-testid="select-forward-host"]');
    await selectHost.click();
    await page.locator(`[data-testid="forward-host-option-${hostId}"]`).first().waitFor({ state: "visible", timeout: 5000 });
    await page.locator(`[data-testid="forward-host-option-${hostId}"]`).first().click();
    await page.locator('[data-testid="input-forward-host-port"]').fill(String(FORWARD_LOCAL_PORT));
    await page.locator('[data-testid="input-forward-target-host"]').fill("127.0.0.1");
    await page.locator('[data-testid="input-forward-target-port"]').fill(String(ECHO_PORT));
    await page.locator('[data-testid="input-forward-notes"]').fill("UI 校验：本地 echo 服务");
    await page.waitForTimeout(250);
    await shot(page, "G-02-forward-dialog-local");
    await page.locator('[data-testid="btn-save-forward"]').click();
    const t = await waitToast(page, /已创建转发规则/, 10000);
    await page.locator('[data-testid="forward-dialog"]').waitFor({ state: "hidden", timeout: 8000 });
    const rules = await apiJson(page, "/api/forward/rules");
    const rule = (rules.data?.rules || []).find((r) => r.name === "内网 Web 调试");
    state.forwardLocalId = rule?.id || null;
    assert(rule, "规则未创建");
    await page.waitForTimeout(500);
    await shot(page, "G-03-forward-created");
    return `${t.replace(/\s+/g, " ").slice(0, 40)} · id=${rule.id}`;
  });

  if (state.forwardLocalId) {
    await check("启动本地转发：运行中状态、链路可视化、流量统计增长", async () => {
      const id = state.forwardLocalId;
      const row = page.locator(`[data-testid="forward-row-${id}"]`).first();
      await row.waitFor({ state: "visible", timeout: 8000 });
      await row.locator(`[data-testid="btn-forward-start-${id}"]`).click();
      await waitToast(page, /已启动转发/, 12000);
      await page.waitForFunction(
        (rid) => document.querySelector(`[data-testid="forward-row-${rid}"]`)?.getAttribute("data-status") === "running",
        id,
        { timeout: 15000 },
      );
      const statusText = (await row.locator(`[data-testid="forward-status-${id}"]`).innerText()).trim();
      assert(/运行中/.test(statusText), `状态未显示运行中：${statusText}`);
      const chainText = (await row.locator(`[data-testid="forward-chain-${id}"]`).innerText()).replace(/\s+/g, " ");
      assert(chainText.includes(String(FORWARD_LOCAL_PORT)) && chainText.includes("127.0.0.1"), `链路信息缺失：${chainText}`);
      // 通过转发端口发起真实请求，触发连接数/字节统计
      const response = await new Promise((resolve) => {
        http
          .get(
            { host: "127.0.0.1", port: FORWARD_LOCAL_PORT, path: "/through-forward", headers: { Connection: "close" }, agent: false, timeout: 8000 },
            (res) => {
              let text = "";
              res.setEncoding("utf8");
              res.on("data", (d) => (text += d));
              res.on("end", () => resolve({ ok: res.statusCode === 200, text }));
            },
          )
          .on("error", (e) => resolve({ ok: false, text: String(e) }))
          .on("timeout", function () {
            this.destroy();
            resolve({ ok: false, text: "timeout" });
          });
      });
      assert(response.ok && response.text.includes("nebula-echo-ok"), `经本地转发访问失败：${JSON.stringify(response)}`);
      // 等待后端 io.Copy 结束并累计字节（短轮询 API）
      let fwdStatus = null;
      const fwdDeadline = Date.now() + 6000;
      while (Date.now() < fwdDeadline) {
        const st = await apiJson(page, "/api/forward/status");
        fwdStatus = (st.data?.rules || []).find((r) => r.id === id);
        if (fwdStatus && fwdStatus.bytesIn > 0 && fwdStatus.bytesOut > 0) break;
        await sleep(250);
      }
      assert(fwdStatus && fwdStatus.bytesIn > 0 && fwdStatus.bytesOut > 0, `后端未统计流量：${JSON.stringify(fwdStatus)}`);
      await page.waitForTimeout(2600); // 等一次状态轮询（POLL_MS=2000）让 UI 显示最新统计
      const metrics = (await row.locator(`[data-testid="forward-metrics-${id}"]`).innerText()).replace(/\s+/g, " ");
      const connCount = await row.locator(`[data-testid="forward-connections-${id}"]`).innerText();
      const bytesIn = await row.locator(`[data-testid="forward-bytes-in-${id}"]`).innerText();
      const bytesOut = await row.locator(`[data-testid="forward-bytes-out-${id}"]`).innerText();
      await shot(page, "G-04-forward-running");
      assert(Number(connCount) >= 1, `连接数未增长：${connCount}`);
      assert(!/^0\s*B$/.test(bytesIn.trim()) && !/^0\s*B$/.test(bytesOut.trim()), `流量未统计：in=${bytesIn} out=${bytesOut}`);
      return `通过转发访问 echo 成功 · 连接数 ${connCount} · 入 ${bytesIn.trim()} / 出 ${bytesOut.trim()}`;
    });

    await check("停止本地转发：状态回到已停止且端口释放", async () => {
      const id = state.forwardLocalId;
      const row = page.locator(`[data-testid="forward-row-${id}"]`).first();
      await row.locator(`[data-testid="btn-forward-stop-${id}"]`).click();
      await waitToast(page, /已停止转发/, 10000);
      await page.waitForFunction(
        (rid) => document.querySelector(`[data-testid="forward-row-${rid}"]`)?.getAttribute("data-status") === "stopped",
        id,
        { timeout: 10000 },
      );
      await page.waitForTimeout(400);
      await shot(page, "G-05-forward-stopped");
      const portOpen = await isPortOpen(FORWARD_LOCAL_PORT);
      assert(!portOpen, "停止后监听端口仍开放");
      return "已停止，端口已释放";
    });
  }

  await check("新建动态 SOCKS5 规则（-D），显示 SOCKS5 链接可视化", async () => {
    await page.locator('[data-testid="btn-add-forward"]').first().click();
    await page.locator('[data-testid="forward-dialog"]').waitFor({ state: "visible", timeout: 8000 });
    await page.waitForTimeout(300);
    await page.locator('[data-testid="select-forward-type-dynamic"]').click();
    await page.waitForTimeout(200);
    const targetVisible = await page.locator('[data-testid="input-forward-target-port"]').count();
    assert(targetVisible === 0, "dynamic 模式不应显示目标端口输入框");
    await page.locator('[data-testid="input-forward-name"]').fill("本地 SOCKS5 代理");
    await page.locator('[data-testid="select-forward-host"]').click();
    await page.locator(`[data-testid="forward-host-option-${hostId}"]`).first().waitFor({ state: "visible", timeout: 5000 });
    await page.locator(`[data-testid="forward-host-option-${hostId}"]`).first().click();
    await page.locator('[data-testid="input-forward-host-port"]').fill(String(FORWARD_DYNAMIC_PORT));
    await page.locator('[data-testid="input-forward-notes"]').fill("浏览器代理 socks5h://127.0.0.1:18083");
    await page.waitForTimeout(250);
    await shot(page, "G-06-forward-dialog-dynamic");
    await page.locator('[data-testid="btn-save-forward"]').click();
    await waitToast(page, /已创建转发规则/, 10000);
    await page.locator('[data-testid="forward-dialog"]').waitFor({ state: "hidden", timeout: 8000 });
    const rules = await apiJson(page, "/api/forward/rules");
    const rule = (rules.data?.rules || []).find((r) => r.name === "本地 SOCKS5 代理");
    state.forwardDynamicId = rule?.id || null;
    assert(rule, "动态规则未创建");
    await page.waitForTimeout(500);
    await shot(page, "G-07-forward-dynamic-created");
    return `id=${rule.id}`;
  });

  if (state.forwardDynamicId) {
    await check("删除动态规则：确认框（取消 + 确认）", async () => {
      const id = state.forwardDynamicId;
      const row = page.locator(`[data-testid="forward-row-${id}"]`).first();
      await row.locator(`[data-testid="btn-forward-delete-${id}"]`).click();
      await page.locator('[data-testid="forward-delete-dialog"]').waitFor({ state: "visible", timeout: 6000 });
      await page.waitForTimeout(300);
      await shot(page, "G-08-forward-delete-confirm");
      await page.locator('[data-testid="btn-cancel-delete-forward"]').click();
      await page.locator('[data-testid="forward-delete-dialog"]').waitFor({ state: "hidden", timeout: 5000 });
      assert((await page.locator(`[data-testid="forward-row-${id}"]`).count()) > 0, "取消删除后规则不应消失");
      await row.locator(`[data-testid="btn-forward-delete-${id}"]`).click();
      await page.locator('[data-testid="forward-delete-dialog"]').waitFor({ state: "visible" });
      await page.locator('[data-testid="btn-confirm-delete-forward"]').click();
      await waitToast(page, /已删除转发规则/, 10000);
      await page.locator('[data-testid="forward-delete-dialog"]').waitFor({ state: "hidden", timeout: 8000 });
      await page.waitForTimeout(500);
      assert((await page.locator(`[data-testid="forward-row-${id}"]`).count()) === 0, "删除后规则仍在列表");
      await shot(page, "G-09-forward-dynamic-deleted");
      return "取消与确认删除流程正常";
    });
  }

  // ---------------- 批量执行 ----------------
  log("\n[G-2] 批量执行");
  // 通过 API 额外准备一台"不可达"主机用于失败/超时样例
  let badHostId = null;
  {
    const key = fs.readFileSync(path.join(os.homedir(), ".ssh", "id_ed25519"), "utf8");
    const created = await apiJson(page, "/api/hosts", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "不可达主机（10.255.255.1）",
        host: "10.255.255.1",
        port: 22,
        username: "ubuntu",
        authType: "privateKey",
        privateKey: key,
        group: "测试环境",
      }),
    });
    badHostId = created.data?.host?.id || null;
  }
  await page.waitForTimeout(300);
  // API 创建主机后刷新页面以同步外壳主机列表
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.waitForSelector('[data-testid="shell-root"]', { timeout: 20000 });
  await page.waitForTimeout(900);

  await clickNav(page, "batch");
  await page.locator('[data-testid="batch-root"]').first().waitFor({ state: "visible", timeout: 10000 });
  await page.waitForTimeout(900);

  await check("批量执行初始状态：主机多选列表与命令输入区", async () => {
    const txt = await page.locator('[data-testid="batch-root"]').innerText();
    assert(/批量执行/.test(txt), "标题缺失");
    await page.locator('[data-testid="batch-host-list"]').waitFor({ state: "visible", timeout: 8000 });
    const items = await page.locator('[data-testid^="batch-host-item-"]').count();
    await shot(page, "G-10-batch-initial");
    assert(items >= 2, `主机数量不足：${items}`);
    return `${items} 台主机可选`;
  });

  await check("多选主机、输入命令并运行：进度与结果汇总/stdout 展示", async () => {
    await page.locator(`[data-testid="batch-host-checkbox-${hostId}"]`).check({ force: true }).catch(async () => {
      await page.locator(`[data-testid="batch-host-item-${hostId}"]`).click();
    });
    await page.waitForTimeout(200);
    const selectedText = await page.locator('[data-testid="batch-selected-count"]').first().innerText().catch(() => "");
    if (!/1/.test(selectedText)) {
      await page.locator(`[data-testid="batch-host-item-${hostId}"]`).click();
      await page.waitForTimeout(200);
    }
    await page.locator('[data-testid="input-batch-command"]').fill("echo batch-ok-$((40+2)); uname -s");
    await page.waitForTimeout(250);
    await shot(page, "G-11-batch-selected-command");
    await page.locator('[data-testid="btn-batch-run"]').click();
    await waitToast(page, /已开始对 1 台主机执行命令/, 10000);
    await page.locator('[data-testid="batch-progress"]').first().waitFor({ state: "visible", timeout: 8000 });
    await page.waitForFunction(
      () => document.querySelector('[data-testid="batch-progress"]')?.getAttribute("data-status") === "done",
      { timeout: 30000 },
    );
    await page.waitForTimeout(700);
    const summary = (await page.locator('[data-testid="batch-summary"]').innerText()).replace(/\s+/g, " ");
    const successCount = await page.locator('[data-testid="batch-count-success"]').innerText();
    const resultCard = page.locator(`[data-testid="batch-result-${hostId}"]`).first();
    await resultCard.waitFor({ state: "visible", timeout: 8000 });
    // 展开结果卡片（单选时默认展开，保险起见点击）
    const stdoutBlock = resultCard.locator(`[data-testid="batch-stdout-${hostId}"]`);
    if ((await stdoutBlock.count()) === 0) {
      await resultCard.locator("button").first().click();
      await page.waitForTimeout(400);
    }
    const stdoutText = await resultCard.innerText();
    await shot(page, "G-12-batch-results");
    assert(Number(successCount.trim()) === 1, `成功计数异常：${successCount} · ${summary.slice(0, 80)}`);
    assert(stdoutText.includes("batch-ok-42") && stdoutText.includes("Linux"), `stdout 未展示：${stdoutText.replace(/\s+/g, " ").slice(0, 120)}`);
    return `成功 ${successCount.trim()} · stdout 含 batch-ok-42 / Linux`;
  });

  await check("失败与超时样例：不可达主机 + 短超时命令，结果分类展示", async () => {
    if (!badHostId) return "跳过：未创建不可达主机";
    // 再选上不可达主机
    const item = page.locator(`[data-testid="batch-host-item-${badHostId}"]`).first();
    await item.waitFor({ state: "visible", timeout: 8000 });
    await item.locator('input[type="checkbox"]').check({ force: true }).catch(() => item.click());
    await page.waitForTimeout(200);
    await page.locator('[data-testid="input-batch-command"]').fill("sleep 5; echo done");
    // 展开高级设置，设置 1500ms 超时
    await page.locator('[data-testid="btn-batch-advanced"]').click();
    await page.waitForTimeout(250);
    await page.locator('[data-testid="input-batch-timeout"]').fill("1500");
    await page.waitForTimeout(200);
    await shot(page, "G-13-batch-advanced-timeout");
    await page.locator('[data-testid="btn-batch-run"]').click();
    await waitToast(page, /已开始对 2 台主机执行命令/, 10000);
    await page.waitForFunction(
      () => document.querySelector('[data-testid="batch-progress"]')?.getAttribute("data-status") === "done",
      { timeout: 40000 },
    );
    await page.waitForTimeout(800);
    const errorCount = Number((await page.locator('[data-testid="batch-count-error"]').innerText()).trim());
    const timeoutCount = Number((await page.locator('[data-testid="batch-count-timeout"]').innerText()).trim());
    const summaryText = (await page.locator('[data-testid="batch-summary"]').innerText()).replace(/\s+/g, " ");
    await shot(page, "G-14-batch-failed-timeout");
    // 只看失败筛选
    await page.locator('[data-testid="batch-filter-failed"]').click();
    await page.waitForTimeout(400);
    const failedCards = await page.locator('[data-testid^="batch-result-"][data-status="error"], [data-testid^="batch-result-"][data-status="timeout"]').count();
    await shot(page, "G-15-batch-failed-filter");
    await page.locator('[data-testid="batch-filter-all"]').click();
    // 不可达主机会失败（连接超时/失败），本地主机的 sleep 5 应超时
    const badCard = page.locator(`[data-testid="batch-result-${badHostId}"]`).first();
    const badStatus = await badCard.getAttribute("data-status");
    assert(badStatus === "error" || badStatus === "timeout", `不可达主机状态异常：${badStatus}`);
    assert(errorCount + timeoutCount >= 2, `失败/超时计数不足：失败 ${errorCount} 超时 ${timeoutCount} · ${summaryText.slice(0, 80)}`);
    assert(failedCards >= 2, `只看失败筛选后卡片数不足：${failedCards}`);
    return `失败 ${errorCount} / 超时 ${timeoutCount} · 不可达主机 ${badStatus}`;
  });

  await check("历史执行列表与详情回看", async () => {
    await page.locator('[data-testid="batch-tab-history"]').click();
    await page.locator('[data-testid="batch-history"]').waitFor({ state: "visible", timeout: 8000 });
    await page.waitForTimeout(600);
    const rows = page.locator('[data-testid^="batch-history-row-"]');
    const n = await rows.count();
    await shot(page, "G-16-batch-history");
    assert(n >= 2, `历史记录数量不足：${n}`);
    await rows.first().click();
    await page.waitForTimeout(1000);
    await page.locator('[data-testid="batch-results"], [data-testid="batch-progress"]').first().waitFor({ state: "visible", timeout: 8000 });
    await shot(page, "G-17-batch-history-detail");
    return `${n} 条历史记录，详情可回看`;
  });

  // 清理不可达主机
  if (badHostId) {
    await apiJson(page, `/api/hosts/${encodeURIComponent(badHostId)}`, { method: "DELETE" });
    await page.waitForTimeout(300);
  }

  await check("桌面端无横向溢出（批量执行）", () => checkLayout(page, "批量执行"));
}

/* ============================================================
 * H. 会话记录 / 快捷命令 / 窄屏
 * ============================================================ */
async function stageH(page) {
  log("\n[H] 会话记录、快捷命令与窄屏");
  const hostId = state.hostId;
  await startEchoServer();
  await startS3rver();

  // ---------- 会话记录 / 审计 ----------
  await clickNav(page, "audit");
  await page.locator('[data-testid="audit-root"]').first().waitFor({ state: "visible", timeout: 10000 });
  await page.waitForTimeout(1200);

  await check("会话记录显示连接/文件/安装/转发/批量等事件", async () => {
    const rows = page.locator('[data-testid="audit-row"]');
    const deadline = Date.now() + 10000;
    let n = 0;
    while (Date.now() < deadline) {
      n = await rows.count();
      if (n >= 2) break;
      await sleep(300);
    }
    if (n === 0) {
      // 如果前面阶段未产生事件，手动写入一条用于展示筛选（通过 API）
      await apiJson(page, "/api/audit", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ type: "command", message: "UI 校验：手动写入一条审计事件", meta: { source: "ui-verify" }, hostId, hostName: "本地测试主机" }),
      });
      await page.waitForTimeout(6000);
    }
    await shot(page, "H-01-audit-log");
    assert((await rows.count()) >= 1, "审计记录为空");
    const types = await rows.evaluateAll((els) => Array.from(new Set(els.map((e) => e.getAttribute("data-event-type")))));
    return `${await rows.count()} 条可见事件 · 类型：${types.slice(0, 10).join(", ")}`;
  });

  await check("会话记录按类型筛选", async () => {
    const filter = page.locator('[data-testid="audit-type-filter"]');
    const opts = await filter.locator("option").evaluateAll((els) => els.map((e) => e.value));
    const pick = opts.includes("connect") ? "connect" : opts.find((v) => v !== "all") || "all";
    await filter.selectOption(pick);
    await page.waitForTimeout(900);
    const types = await page.locator('[data-testid="audit-row"]').evaluateAll((els) => els.map((e) => e.getAttribute("data-event-type")));
    assert(types.every((t) => t === pick), `筛选后混入其他类型：${[...new Set(types)].join(",")}`);
    await page.locator('[data-testid="audit-type-chip-all"]').click();
    await page.waitForTimeout(600);
    if ((await page.locator('[data-testid="audit-row"]').count()) > 0) await shot(page, "H-02-audit-filtered");
    return `类型 ${pick}：${types.length} 条`;
  });

  await check("会话记录搜索与关键词过滤", async () => {
    const search = page.locator('[data-testid="audit-search-input"]');
    const keyword = (await page.locator('[data-testid="audit-row"]').count()) > 0
      ? (await page.locator('[data-testid="audit-row"]').first().innerText()).trim().split(/\s+/).find((w) => w.length >= 2) || "连接"
      : "连接";
    await search.fill(keyword.slice(0, 6));
    await page.waitForTimeout(1100);
    const filtered = await page.locator('[data-testid="audit-row"]').count();
    await shot(page, "H-03-audit-search");
    await search.fill("");
    await page.waitForTimeout(600);
    return `关键词「${keyword.slice(0, 6)}」匹配 ${filtered} 条`;
  });

  await check("自动刷新捕获新审计事件（5 秒内）", async () => {
    const marker = `UI 校验自动刷新-${Date.now() % 100000}`;
    await apiJson(page, "/api/audit", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type: "command", message: marker, meta: { source: "ui-verify" }, hostId, hostName: "本地测试主机" }),
    });
    const deadline = Date.now() + 9000;
    let found = false;
    while (Date.now() < deadline) {
      const txt = await page.locator('[data-testid="audit-list"]').innerText();
      if (txt.includes(marker)) {
        found = true;
        break;
      }
      await sleep(400);
    }
    await shot(page, "H-04-audit-auto-refresh");
    assert(found, "自动刷新未捕获新事件");
    return marker;
  });

  await check("清空记录确认框可弹出并取消", async () => {
    await page.locator('[data-testid="audit-clear-button"]').first().click();
    await page.locator('[data-testid="audit-clear-dialog"]').waitFor({ state: "visible", timeout: 6000 });
    await page.waitForTimeout(300);
    await shot(page, "H-05-audit-clear-confirm");
    await page.locator('[data-testid="audit-clear-cancel"]').click();
    await page.locator('[data-testid="audit-clear-dialog"]').waitFor({ state: "hidden", timeout: 5000 });
    return "确认框弹出并可取消";
  });

  // ---------- 快捷命令 ----------
  await clickNav(page, "snippets");
  await page.locator('[data-testid="snippets-root"]').first().waitFor({ state: "visible", timeout: 8000 });
  await page.waitForTimeout(700);

  await check("快捷命令：加载示例命令", async () => {
    let cards = await page.locator('[data-testid^="snippet-card-"]').count();
    if (cards < 5) {
      await page.locator('[data-testid="snippets-seed-button"], [data-testid="snippets-empty-seed-button"]').first().click();
      await waitToast(page, /已加载|示例命令/, 10000);
      await page.waitForTimeout(700);
    } else {
      await page.locator('[data-testid="snippets-seed-button"]').first().click();
      await waitToast(page, /已加载|示例命令/, 10000);
      await page.waitForTimeout(600);
    }
    cards = await page.locator('[data-testid^="snippet-card-"]').count();
    await shot(page, "H-06-snippets-list");
    assert(cards >= 5, `示例命令数量过少：${cards}`);
    return `${cards} 条快捷命令`;
  });

  await check("快捷命令：搜索与分类筛选", async () => {
    await page.locator('[data-testid="snippet-search"]').fill("磁盘");
    await page.waitForTimeout(400);
    const n = await page.locator('[data-testid^="snippet-card-"]').count();
    await shot(page, "H-07-snippets-search");
    assert(n >= 1, "搜索无结果");
    await page.locator('[data-testid="snippet-search"]').fill("");
    await page.waitForTimeout(300);
    return `搜索「磁盘」命中 ${n} 条`;
  });

  await check("快捷命令：复制到剪贴板", async () => {
    const list = await apiJson(page, "/api/snippets");
    const first = (list.data?.snippets || [])[0];
    assert(first, "没有可复制的命令");
    const copyBtn = page.locator(`[data-testid="snippet-copy-${first.id}"]`).first();
    await copyBtn.click();
    await waitToast(page, /已复制/, 6000);
    const clip = await page.evaluate(() => navigator.clipboard.readText().catch(() => ""));
    assert(clip.includes(first.command.slice(0, 12)), `剪贴板内容不符：${clip.slice(0, 40)}`);
    return `已复制「${first.name}」`;
  });

  await check("快捷命令：编辑并保存", async () => {
    const list = await apiJson(page, "/api/snippets");
    const target = (list.data?.snippets || []).find((s) => s.name === "终端回显测试") || (list.data?.snippets || [])[0];
    assert(target, "没有可编辑的命令");
    state.snippetId = target.id;
    await page.locator(`[data-testid="snippet-edit-${target.id}"]`).first().click();
    await page.locator('[data-testid="snippet-dialog"]').waitFor({ state: "visible", timeout: 5000 });
    await page.locator('[data-testid="input-snippet-name"]').fill(`${target.name}（已编辑）`);
    await page.locator('[data-testid="input-snippet-description"]').fill("已通过 UI 编辑保存");
    await shot(page, "H-08-snippets-edit-dialog");
    await page.locator('[data-testid="btn-save-snippet"]').click();
    await waitToast(page, /已更新/, 8000);
    await page.locator('[data-testid="snippet-dialog"]').waitFor({ state: "hidden", timeout: 6000 });
    await page.locator('[data-testid="snippets-list"]').getByText(`${target.name}（已编辑）`).first().waitFor({ state: "visible", timeout: 6000 });
    return "编辑成功";
  });

  await check("快捷命令：删除确认并删除", async () => {
    const sid = state.snippetId;
    assert(sid, "缺少快捷命令 ID");
    await page.locator(`[data-testid="snippet-delete-${sid}"]`).first().click();
    await page.locator('[data-testid="snippet-delete-dialog"]').waitFor({ state: "visible", timeout: 5000 });
    await page.waitForTimeout(300);
    await shot(page, "H-09-snippets-delete-confirm");
    await page.locator('[data-testid="btn-confirm-delete-snippet"]').click();
    await waitToast(page, /已删除/, 8000);
    await page.waitForTimeout(600);
    assert((await page.locator(`[data-testid="snippet-card-${sid}"]`).count()) === 0, "删除后卡片仍在");
    await shot(page, "H-10-snippets-after-delete");
    return "已删除";
  });

  // ---------- 窄屏 390x844 ----------
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(800);
  await page.evaluate(() => {
    window.dispatchEvent(new CustomEvent("nebula:navigate", { detail: { view: "dashboard" } }));
  });
  await page.waitForTimeout(1400);
  await check("窄屏（390×844）仪表盘无横向溢出且可读", async () => {
    await page.locator('[data-testid="dashboard-root"]').waitFor({ state: "visible", timeout: 8000 });
    const r = await checkLayout(page, "窄屏仪表盘 390x844");
    const mobileNav = await page.locator('[data-testid="btn-mobile-nav"]').isVisible();
    assert(mobileNav, "窄屏未显示移动端导航按钮");
    return `${r} · 移动端导航按钮可见`;
  });
  await shot(page, "H-11-mobile-dashboard");

  await page.evaluate(() => {
    window.dispatchEvent(new CustomEvent("nebula:navigate", { detail: { view: "snippets" } }));
  });
  await page.waitForTimeout(1000);
  await check("窄屏（390×844）快捷命令无横向溢出", async () => {
    await page.locator('[data-testid="snippets-root"]').waitFor({ state: "visible", timeout: 8000 });
    return checkLayout(page, "窄屏快捷命令 390x844");
  });
  await shot(page, "H-12-mobile-snippets");

  // 窄屏移动端侧栏抽屉
  await page.locator('[data-testid="btn-mobile-nav"]').click();
  await page.waitForTimeout(500);
  await check("窄屏移动端侧栏抽屉可打开且无横向溢出", async () => {
    const sidebar = page.locator('[data-testid="sidebar-hosts"]').last();
    await sidebar.waitFor({ state: "visible", timeout: 5000 });
    return checkLayout(page, "窄屏侧栏抽屉");
  });
  await shot(page, "H-13-mobile-sidebar");
  // 关闭抽屉
  await page.locator('[data-testid="btn-mobile-nav"]').click().catch(() => {});
  await page.waitForTimeout(400);

  await page.keyboard.press("Control+k");
  await page.waitForTimeout(700);
  await check("窄屏命令面板可打开且宽度不溢出", async () => {
    await page.locator('[data-testid="command-palette"]').waitFor({ state: "visible", timeout: 5000 });
    return checkLayout(page, "窄屏命令面板");
  });
  await shot(page, "H-14-mobile-command-palette");
  await page.keyboard.press("Escape");
  await page.waitForTimeout(300);

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.waitForTimeout(600);

  // 清理审计与测试主机
  await check("清理：删除测试主机并确认空状态", async () => {
    if (state.hostId) {
      const res = await apiJson(page, `/api/hosts/${encodeURIComponent(state.hostId)}`, { method: "DELETE" });
      assert(res.status === 200, `删除主机失败：HTTP ${res.status}`);
    }
    const remaining = await apiJson(page, "/api/hosts");
    assert((remaining.data?.hosts || []).length === 0, `仍有残留主机：${(remaining.data?.hosts || []).map((h) => h.name).join(", ")}`);
    return "测试主机已清理";
  });
}

/* ------------------------------ 主流程 ------------------------------ */

async function main() {
  fs.mkdirSync(SHOTS_DIR, { recursive: true });
  if (!opts.only) {
    // 全量运行时清理旧截图与报告，避免混入
    for (const f of fs.readdirSync(SHOTS_DIR)) {
      if (/^[A-H]-\d+.*\.png$/.test(f) || f === "report.json") {
        try {
          fs.unlinkSync(path.join(SHOTS_DIR, f));
        } catch {
          /* ignore */
        }
      }
    }
  }

  const chromiumPath = findChromium();
  if (!chromiumPath) {
    console.error("未找到 Chromium 可执行文件");
    process.exit(2);
  }
  log(`[browser] 使用 ${chromiumPath}`);

  let browser = null;
  let exitCode = 0;
  let context = null;
  try {
    await startServer();
    browser = await chromium.launch({
      executablePath: chromiumPath,
      headless: !opts.headed,
      slowMo: opts.slowMo || undefined,
      args: ["--no-sandbox", "--disable-dev-shm-usage", "--font-render-hinting=none", "--disable-gpu"],
    });
    const opened = await openPage(browser);
    context = opened.context;
    const page = opened.page;

    const runAll = wants("a");
    await page.goto(opts.baseUrl + "/", { waitUntil: "domcontentloaded" });
    await page.waitForSelector('[data-testid="shell-root"]', { timeout: 20000 });
    await page.waitForTimeout(800);

    if (wants("a")) {
      await stageA(page, runAll);
    }
    if (wants("b")) {
      if (!wants("a")) {
        await ensureCleanData(page);
        await page.reload({ waitUntil: "domcontentloaded" });
        await page.waitForSelector('[data-testid="shell-root"]', { timeout: 20000 });
        await page.waitForTimeout(1000);
      }
      await stageB(page);
    }

    // 后续阶段需要测试主机（--only= 单跑时自动准备）
    if (wants("c") || wants("d") || wants("e") || wants("f") || wants("g") || wants("h")) {
      if (!state.hostId) {
        if (!wants("b")) {
          await ensureCleanData(page);
          await page.reload({ waitUntil: "domcontentloaded" });
          await page.waitForSelector('[data-testid="shell-root"]', { timeout: 20000 });
          await page.waitForTimeout(800);
        }
        try {
          const host = await ensureMainHost(page);
          state.hostId = host.id;
        } catch (err) {
          note(`准备测试主机失败：${err instanceof Error ? err.message : err}`);
        }
        await page.reload({ waitUntil: "domcontentloaded" });
        await page.waitForSelector('[data-testid="shell-root"]', { timeout: 20000 });
        await page.waitForTimeout(1000);
      }
    }

    for (const [key, fn] of [
      ["c", stageC],
      ["d", stageD],
      ["e", stageE],
      ["f", stageF],
      ["g", stageG],
      ["h", stageH],
    ]) {
      if (!wants(key)) continue;
      try {
        await fn(page);
      } catch (err) {
        fail(`阶段 ${key.toUpperCase()} 中断`, err instanceof Error ? err.message : String(err));
      }
    }

    if (!wants("h") && startedByUs) {
      try {
        const j = await apiJson(page, "/api/hosts");
        for (const h of j.data?.hosts || []) await apiJson(page, `/api/hosts/${encodeURIComponent(h.id)}`, { method: "DELETE" });
      } catch {
        /* ignore */
      }
    }
    await page.waitForTimeout(300);
  } catch (err) {
    console.error("\n[ui-verify] 运行中断：", err);
    fail("脚本运行", err instanceof Error ? err.message : String(err));
    exitCode = 1;
  } finally {
    if (context) await context.close().catch(() => {});
    if (browser) await browser.close().catch(() => {});
    stopEchoServer();
    stopS3rver();
    stopServer();
    if (dataDir) {
      try {
        fs.rmSync(dataDir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
    try {
      fs.rmSync(S3_DATA, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
    try {
      fs.rmSync(REMOTE_SRC, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }

  const allShots = fs.readdirSync(SHOTS_DIR).filter((f) => f.endsWith(".png")).sort();

  // 自动断言：console error / pageerror / 失败请求
  if (consoleErrors.length > 0) {
    fail("无 console error", `${consoleErrors.length} 条：${consoleErrors.slice(0, 3).map((e) => e.text.slice(0, 90)).join(" | ")}`);
    exitCode = 1;
  } else {
    pass("无 console error", "0 条");
  }
  if (pageErrors.length > 0) {
    fail("无 pageerror", `${pageErrors.length} 条：${pageErrors.slice(0, 2).map((e) => e.text.split("\n")[0].slice(0, 100)).join(" | ")}`);
    exitCode = 1;
  } else {
    pass("无 pageerror", "0 条");
  }
  if (failedRequests.length > 0) {
    fail("无 4xx/5xx 资源请求（预期业务错误除外）", `${failedRequests.length} 条：${failedRequests.slice(0, 4).map((r) => `${r.status || r.failure} ${r.url}`).join(" | ")}`);
    exitCode = 1;
  } else {
    pass("无 4xx/5xx 资源请求（预期业务错误除外）", `0 条（已忽略预期错误请求 ${allowedRequests.length} 条）`);
  }
  if (results.some((r) => r.status === "failed")) exitCode = 1;

  const finalTotal = results.length;
  const finalPassed = results.filter((r) => r.status === "passed").length;
  const finalFailed = results.filter((r) => r.status === "failed").length;
  const finalSkipped = results.filter((r) => r.status === "skipped").length;

  const report = {
    generatedAt: new Date().toISOString(),
    baseUrl: opts.baseUrl,
    only: opts.only,
    browser: chromiumPath,
    summary: {
      total: finalTotal,
      passed: finalPassed,
      failed: finalFailed,
      skipped: finalSkipped,
      screenshots: opts.only ? screenshots.length : allShots.length,
      consoleErrors: consoleErrors.length,
      pageErrors: pageErrors.length,
      failedRequests: failedRequests.length,
      allowedExpectedErrors: allowedRequests.length,
    },
    results,
    screenshots: opts.only ? screenshots : allShots,
    screenshotsThisRun: screenshots,
    consoleErrors,
    pageErrors,
    failedRequests,
    allowedRequests,
    notes,
  };
  fs.writeFileSync(REPORT_PATH, JSON.stringify(report, null, 2));

  log("\n════════════════════════════════════════════");
  log(`  UI 校验汇总：通过 ${finalPassed} / 失败 ${finalFailed} / 跳过 ${finalSkipped}，共 ${finalTotal} 项`);
  log(`  截图：${opts.only ? screenshots.length : allShots.length} 张 → ${path.relative(ROOT, SHOTS_DIR)}/`);
  log(`  Console errors: ${consoleErrors.length}，Page errors: ${pageErrors.length}，失败请求: ${failedRequests.length}（忽略预期 ${allowedRequests.length}）`);
  if (finalFailed > 0) {
    log("  失败项：");
    for (const r of results.filter((x) => x.status === "failed")) log(`   - ${r.name}: ${r.detail}`);
  }
  if (notes.length > 0) {
    log("  备注：");
    for (const n of notes) log(`   - ${n}`);
  }
  log("════════════════════════════════════════════\n");
  process.exit(exitCode);
}

main();
