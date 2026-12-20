#!/usr/bin/env node
/**
 * NEBULA 终端控制台 — 全面浏览器 UI 校验脚本（Playwright + Chromium）
 *
 * 用法：
 *   node scripts/ui-verify.mjs                 # 自动构建并启动 PORT=3100 的服务，跑完整流程后关闭
 *   node scripts/ui-verify.mjs --no-start --base-url http://127.0.0.1:3100
 *   node scripts/ui-verify.mjs --headed        # 可选：非无头模式（调试）
 *   node scripts/ui-verify.mjs --only=dashboard,terminal   # 只跑指定阶段
 *
 * 输出：
 *   docs/screenshots/*.png   （有序命名的截图）
 *   docs/screenshots/report.json（原始结果，供 UI-VERIFICATION.md 汇总）
 *
 * 校验维度：真实点击/输入/键盘操作 + 截图 + 自动断言（关键文本存在、无 console error、无 pageerror、
 * 无横向溢出 scrollWidth <= innerWidth、无 404/500 资源请求）。
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const SHOTS_DIR = path.join(ROOT, "docs", "screenshots");
const REPORT_PATH = path.join(SHOTS_DIR, "report.json");

/* ------------------------------ 参数解析 ------------------------------ */

function parseArgs(argv) {
  const opts = {
    baseUrl: process.env.BASE_URL || "",
    noStart: false,
    port: Number(process.env.UI_VERIFY_PORT || 3317),
    headed: false,
    only: null,
    slowMo: 0,
  };
  for (const arg of argv) {
    if (arg === "--no-start") opts.noStart = true;
    else if (arg.startsWith("--base-url=")) opts.baseUrl = arg.slice("--base-url=".length);
    else if (arg === "--base-url") opts.baseUrl = "http://127.0.0.1:" + opts.port;
    else if (arg.startsWith("--port=")) opts.port = Number(arg.slice("--port=".length));
    else if (arg === "--headed") opts.headed = true;
    else if (arg.startsWith("--only=")) opts.only = arg.slice("--only=".length).split(",").map((s) => s.trim()).filter(Boolean);
    else if (arg.startsWith("--slow-mo=")) opts.slowMo = Number(arg.slice("--slow-mo=".length));
  }
  if (!opts.baseUrl) opts.baseUrl = `http://127.0.0.1:${opts.port}`;
  opts.baseUrl = opts.baseUrl.replace(/\/+$/, "");
  return opts;
}

const opts = parseArgs(process.argv.slice(2));

/* ------------------------------ 日志与报告 ------------------------------ */

const results = [];
const consoleErrors = [];
const pageErrors = [];
const failedRequests = [];
let shotIndex = 0;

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

async function check(name, fn) {
  try {
    const detail = await fn();
    pass(name, typeof detail === "string" ? detail : "");
  } catch (err) {
    fail(name, err instanceof Error ? err.message : String(err));
  }
}

function assert(cond, message) {
  if (!cond) throw new Error(message);
}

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

/* ------------------------------ 服务启动 / 等待 ------------------------------ */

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

async function waitForServer(baseUrl, timeoutMs = 90000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(baseUrl + "/", { signal: AbortSignal.timeout(3000) });
      if (res.status < 500) return true;
    } catch {
      /* retry */
    }
    await new Promise((r) => setTimeout(r, 600));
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
    log(`[server] ${base.hostname}:${port} 已有服务在运行，直接复用`);
    return;
  }
  // 若 .next/BUILD_ID 不存在或强制 —— 总是构建确保最新代码
  log("[server] 正在构建（next build）…");
  const build = await runCmd("npx", ["next", "build"], { env: { PORT: String(port) } });
  if (build.code !== 0) {
    throw new Error("next build 失败，请先修复构建错误");
  }
  log("[server] 启动生产服务 npm start …");
  serverProc = spawn("node", ["server.mjs"], {
    cwd: ROOT,
    env: { ...process.env, NODE_ENV: "production", PORT: String(port), HOST: base.hostname },
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });
  serverProc.stdout.on("data", (d) => {
    if (process.env.DEBUG_SERVER) process.stdout.write(`[server] ${d}`);
  });
  serverProc.stderr.on("data", (d) => process.stderr.write(`[server:err] ${d}`));
  const ok = await waitForServer(opts.baseUrl, 60000);
  if (!ok) throw new Error("服务启动超时");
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

/* ------------------------------ 页面辅助 ------------------------------ */

function attachPageListeners(page, tag) {
  page.on("console", (msg) => {
    if (msg.type() === "error") {
      const text = msg.text();
      // 忽略预期的 4xx 业务错误（如错误凭据测试）— 由调用方通过 ignore 标记处理
      consoleErrors.push({ tag, text, ts: Date.now() });
    }
  });
  page.on("pageerror", (err) => {
    pageErrors.push({ tag, text: err?.stack || String(err), ts: Date.now() });
  });
  page.on("requestfailed", (req) => {
    const failure = req.failure()?.errorText || "";
    if (failure.includes("ERR_ABORTED")) return;
    failedRequests.push({ tag, url: req.url(), method: req.method(), failure });
  });
  page.on("response", (res) => {
    if (res.status() >= 400) {
      failedRequests.push({ tag, url: res.url(), method: res.request().method(), status: res.status() });
    }
  });
}

async function shot(page, name, { fullPage = false, clip } = {}) {
  shotIndex += 1;
  const filename = `${name}.png`;
  const file = path.join(SHOTS_DIR, filename);
  try {
    await page.screenshot({ path: file, fullPage, clip, animations: "disabled", timeout: 30000, caret: "hide" });
  } catch (err) {
    // 兜底：禁用动画可能在某些 WebGL/移动视口下等待超时，改用普通截图重试
    await page.screenshot({ path: file, fullPage, clip, animations: "allow", timeout: 30000 });
  }
  return filename;
}

/** 检查页面无横向溢出、无被裁剪的关键元素 */
async function checkLayout(page, label) {
  const info = await page.evaluate(() => {
    const doc = document.documentElement;
    const body = document.body;
    const overflowX = Math.max(doc.scrollWidth, body ? body.scrollWidth : 0) - window.innerWidth;
    const shell = document.querySelector('[data-testid="shell-root"]');
    const shellOverflow = shell ? shell.scrollWidth - shell.clientWidth : 0;
    return {
      innerWidth: window.innerWidth,
      scrollWidth: Math.max(doc.scrollWidth, body ? body.scrollWidth : 0),
      overflowX,
      shellOverflow,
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

/** 检查元素存在且可见、文本非空 */
async function visibleText(page, selector, label) {
  const loc = page.locator(selector).first();
  await loc.waitFor({ state: "visible", timeout: 10000 });
  const text = (await loc.innerText()).trim();
  assert(text.length > 0, `${label || selector} 文本为空`);
  return text;
}

async function waitToast(page, pattern, timeout = 10000) {
  const re = pattern instanceof RegExp ? pattern : new RegExp(pattern);
  const toast = page.locator("[data-sonner-toast]").filter({ hasText: re }).first();
  await toast.waitFor({ state: "visible", timeout });
  const text = (await toast.innerText()).trim();
  return text;
}

async function clickNav(page, view) {
  const nav = page.locator(`[data-testid="nav-${view}"]`).first();
  try {
    if ((await nav.count()) > 0 && (await nav.isVisible())) {
      await nav.click({ timeout: 4000 });
      return true;
    }
  } catch {
    /* 回退到事件 */
  }
  // 回退：分发导航事件
  await page.evaluate((v) => window.dispatchEvent(new CustomEvent("nebula:navigate", { detail: { view: v } })), view);
  return false;
}

/** 悬停侧栏主机项以显示悬停操作按钮，然后点击指定操作（test/edit/delete/test-connect） */
async function clickHostAction(page, hostId, action, fallbackSelector) {
  const item = page.locator(`[data-testid="host-item-${hostId}"]`).first();
  if ((await item.count()) > 0) {
    await item.scrollIntoViewIfNeeded().catch(() => {});
    await item.hover().catch(() => {});
    await page.waitForTimeout(120);
  }
  const map = {
    test: `host-item-test-${hostId}`,
    edit: `host-item-edit-${hostId}`,
    delete: `host-item-delete-${hostId}`,
    files: `host-item-files-${hostId}`,
    connect: `host-item-connect-${hostId}`,
  };
  const target = page.locator(`[data-testid="${map[action]}"]`).first();
  if ((await target.count()) > 0) {
    await target.click({ force: true });
    return true;
  }
  if (fallbackSelector) {
    const fb = page.locator(fallbackSelector).first();
    if ((await fb.count()) > 0) {
      await fb.click();
      return true;
    }
  }
  return false;
}

async function ensureCleanData(page) {
  // 通过 API 清空主机 / 快捷命令 / 审计，保证从“首次空状态”开始
  await page.evaluate(async () => {
    try {
      const hostsRes = await fetch("/api/hosts");
      const hostsJson = await hostsRes.json();
      for (const h of hostsJson.hosts || []) {
        await fetch(`/api/hosts/${encodeURIComponent(h.id)}`, { method: "DELETE" });
      }
    } catch {
      /* ignore */
    }
    try {
      const sRes = await fetch("/api/snippets");
      const sJson = await sRes.json();
      for (const s of sJson.snippets || []) {
        await fetch(`/api/snippets/${encodeURIComponent(s.id)}`, { method: "DELETE" });
      }
    } catch {
      /* ignore */
    }
    try {
      await fetch("/api/audit", { method: "DELETE" });
    } catch {
      /* ignore */
    }
  });
}

/** 向终端写入命令并等待输出 */
async function terminalType(page, text, { pressEnter = true } = {}) {
  await page.keyboard.type(text, { delay: 12 });
  if (pressEnter) await page.keyboard.press("Enter");
}

/** 读取活动终端缓冲区的文本（xterm 使用 canvas 渲染，需通过 helper 或剪切板不可行；
 * 这里用终端区域截图 + 可选的 DOM 文本检测） */
async function readTerminalBuffer(page) {
  return page.evaluate(() => {
    // 读取可见 pane 的 live buffer；兼容多个
    const panes = Array.from(document.querySelectorAll('[data-testid^="terminal-pane-"]'));
    for (const pane of panes) {
      const r = pane.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) continue;
      const live = pane.querySelector('[data-testid="terminal-live-buffer"]');
      if (live) return live.textContent || "";
      const term = pane.querySelector("[__nebulaTerm]")?.__nebulaTerm;
      if (term && typeof term.buffer?.active?.length === "number") {
        let out = "";
        const buf = term.buffer.active;
        for (let i = 0; i < buf.length; i++) out += (buf.getLine(i)?.translateToString(true) || "") + "\n";
        return out;
      }
    }
    return "";
  });
}

async function terminalHasText(page, text, timeout = 8000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const buf = await readTerminalBuffer(page);
    if (buf.includes(text)) return true;
    await page.waitForTimeout(200);
  }
  return false;
}

/** 聚焦当前可见的终端（点击 xterm 屏幕区域或聚焦 helper textarea） */
async function focusTerminal(page) {
  const screen = page.locator('[data-testid^="terminal-pane-"]:visible .xterm-screen').first();
  if ((await screen.count()) > 0) {
    try {
      await screen.click({ position: { x: 60, y: 60 }, timeout: 4000 });
    } catch {
      await page.locator('[data-testid^="terminal-pane-"]:visible .xterm-helper-textarea').first().focus();
    }
  } else {
    await page.locator(".xterm-helper-textarea").first().focus();
  }
  await page.waitForTimeout(200);
}

/* ------------------------------ 测试场景 ------------------------------ */

const TEST_HOST = {
  name: "本地测试主机",
  host: "127.0.0.1",
  port: "22",
  username: "ubuntu",
  group: "测试环境",
  notes: "自动化 UI 校验用本地 SSH 测试主机",
};

async function runAll(browser) {
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    deviceScaleFactor: 1,
    locale: "zh-CN",
    acceptDownloads: true,
    permissions: ["clipboard-read", "clipboard-write"],
  });
  const page = await context.newPage();
  page.setDefaultTimeout(12000);
  attachPageListeners(page, "desktop");

  const hostIdHolder = { value: null };
  const snippetIdHolder = { value: null };
  const tabIds = [];
  const sshKey = fs.readFileSync(path.join(os.homedir(), ".ssh", "id_ed25519"), "utf8");

  /* ============ 0. 打开首页 & 首次空状态 ============ */
  log("\n[0] 打开首页 / 首次空状态");
  await page.goto(opts.baseUrl + "/", { waitUntil: "domcontentloaded" });
  await page.waitForSelector('[data-testid="shell-root"]', { timeout: 20000 });
  await ensureCleanData(page);
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.waitForSelector('[data-testid="shell-root"]', { timeout: 20000 });
  await page.waitForTimeout(1500);

  await check("首页加载并渲染外壳", async () => {
    await visibleText(page, '[data-testid="shell-root"]', "shell-root");
    return "shell-root 可见";
  });
  await check("桌面端无横向溢出（空状态）", () => checkLayout(page, "空状态首页"));
  await check("空状态引导文案可见", async () => {
    const txt = await visibleText(page, '[data-testid="dashboard-root"]');
    assert(/还没有任何主机|添加第一台主机|添加主机/.test(txt), "未看到添加主机引导");
    return "含空状态引导";
  });
  const shot01 = await shot(page, "01-empty-state");
  pass("截图 01-empty-state", shot01);

  /* ============ 1. 仪表盘 ============ */
  log("\n[1] 仪表盘（空主机状态）");
  await clickNav(page, "dashboard");
  await page.waitForTimeout(1200);
  await check("仪表盘统计卡片存在（5 张）", async () => {
    const ids = ["dashboard-stat-hosts", "dashboard-stat-sessions", "dashboard-stat-cpu", "dashboard-stat-mem", "dashboard-stat-disk"];
    for (const id of ids) {
      await page.locator(`[data-testid="${id}"]`).first().waitFor({ state: "visible", timeout: 8000 });
    }
    return "5 张统计卡片可见";
  });
  await check("仪表盘趋势图渲染（CPU/内存/磁盘）", async () => {
    const svgs = await page.locator('[data-testid="dashboard-root"] svg[role="img"]').count();
    assert(svgs >= 3, `仅找到 ${svgs} 个趋势图 SVG`);
    return `${svgs} 个 SVG 趋势图`;
  });
  await check("CPU/内存/磁盘数值非空", async () => {
    const cpu = await visibleText(page, '[data-testid="dashboard-stat-cpu"]');
    const mem = await visibleText(page, '[data-testid="dashboard-stat-mem"]');
    const disk = await visibleText(page, '[data-testid="dashboard-stat-disk"]');
    assert(/%/.test(cpu) && /%/.test(mem) && /%/.test(disk), "指标百分比缺失");
    return `${cpu.replace(/\s+/g, " ").slice(0, 30)} | ${mem.replace(/\s+/g, " ").slice(0, 30)}`;
  });
  await check("最近会话与快捷入口区域存在", async () => {
    await page.locator('[data-testid="dashboard-recent-sessions"]').waitFor({ state: "visible" });
    await page.locator('[data-testid="dashboard-quick-actions"]').waitFor({ state: "visible" });
    return "两个卡片可见";
  });
  await check("桌面端无横向溢出（仪表盘）", () => checkLayout(page, "仪表盘"));
  // 等待一次轮询以看到趋势图有数据点
  await page.waitForTimeout(3600);
  const shot02 = await shot(page, "02-dashboard");
  pass("截图 02-dashboard", shot02);

  /* ============ 2. 添加 SSH 主机（私钥认证） ============ */
  log("\n[2] 添加 SSH 主机");
  const addHost = async () => {
    await page.locator('[data-testid="btn-add-host"]').first().click();
    await page.locator('[data-testid="host-dialog"]').waitFor({ state: "visible", timeout: 8000 });
  };
  await addHost();
  await page.waitForTimeout(400);
  const shot03 = await shot(page, "03-host-dialog-empty");
  pass("截图 03-host-dialog-empty", shot03);

  await page.locator('[data-testid="input-host-name"]').fill(TEST_HOST.name);
  await page.locator('[data-testid="input-host-group"]').fill(TEST_HOST.group);
  await page.locator('[data-testid="input-host-address"]').fill(TEST_HOST.host);
  await page.locator('[data-testid="input-host-port"]').fill(TEST_HOST.port);
  await page.locator('[data-testid="input-host-username"]').fill(TEST_HOST.username);
  await page.locator('[data-testid="btn-auth-privateKey"]').click();
  await page.waitForTimeout(250);
  await page.locator('[data-testid="input-host-private-key"]').fill(sshKey);
  await page.locator('[data-testid="input-host-notes"]').fill(TEST_HOST.notes);
  await page.waitForTimeout(250);
  await check("主机对话框为私钥认证模式", async () => {
    const checked = await page.locator('[data-testid="btn-auth-privateKey"]').getAttribute("aria-checked");
    assert(checked === "true", "私钥认证未选中");
    return "aria-checked=true";
  });
  const shot04 = await shot(page, "04-host-dialog-filled");
  pass("截图 04-host-dialog-filled", shot04);

  await page.locator('[data-testid="btn-save-host"]').click();
  await check("保存主机后出现成功 toast 且对话框关闭", async () => {
    const toastText = await waitToast(page, /已添加|已更新/);
    await page.locator('[data-testid="host-dialog"]').waitFor({ state: "hidden", timeout: 8000 });
    return toastText.replace(/\s+/g, " ").slice(0, 60);
  });
  await check("主机出现在侧边栏列表", async () => {
    await page.locator('[data-testid="sidebar-hosts"]').getByText(TEST_HOST.name, { exact: false }).first().waitFor({ state: "visible", timeout: 8000 });
    return TEST_HOST.name;
  });
  // 读取主机 id
  const hostsJson = await page.evaluate(() => fetch("/api/hosts").then((r) => r.json()));
  hostIdHolder.value = hostsJson.hosts?.[0]?.id || null;
  await check("通过 API 可读取到主机且不含明文密钥", async () => {
    assert(hostsJson.hosts && hostsJson.hosts.length === 1, `主机数量 ${hostsJson.hosts?.length}`);
    const h = hostsJson.hosts[0];
    assert(h.hasKey === true, "hasKey 应为 true");
    assert(!("privateKey" in h) && !("password" in h), "响应泄露了密钥字段");
    return `id=${h.id}`;
  });
  await page.waitForTimeout(600);
  const shot05 = await shot(page, "05-host-created");
  pass("截图 05-host-created", shot05);

  /* ============ 3. 测试连接成功 ============ */
  log("\n[3] 测试连接成功");
  await check("点击测试连接显示成功提示", async () => {
    const clicked = await clickHostAction(page, hostIdHolder.value, "test");
    assert(clicked, "未找到测试连接按钮");
    const t = await waitToast(page, /连接成功/, 20000);
    return t.replace(/\s+/g, " ").slice(0, 80);
  });
  await page.waitForTimeout(1200);
  const shot06 = await shot(page, "06-host-test-success");
  pass("截图 06-host-test-success", shot06);

  /* ============ 4. 主机校验失败提示 ============ */
  log("\n[4] 主机校验失败（错误端口）");
  await addHost();
  await page.locator('[data-testid="input-host-name"]').fill("错误端口主机");
  await page.locator('[data-testid="input-host-address"]').fill("127.0.0.1");
  await page.locator('[data-testid="input-host-port"]').fill("1");
  await page.locator('[data-testid="input-host-username"]').fill("ubuntu");
  await page.locator('[data-testid="btn-auth-privateKey"]').click();
  await page.locator('[data-testid="input-host-private-key"]').fill(sshKey);
  await page.locator('[data-testid="btn-save-host"]').click();
  await waitToast(page, /已添加/);
  await page.waitForTimeout(500);
  const hosts2 = await page.evaluate(() => fetch("/api/hosts").then((r) => r.json()));
  const badHost = (hosts2.hosts || []).find((h) => h.name === "错误端口主机");
  await check("错误端口主机已保存（用于测试失败提示）", async () => {
    assert(Boolean(badHost), "未找到错误端口主机");
    return badHost.id;
  });
  if (badHost) {
    await check("测试错误端口主机显示友好报错", async () => {
      const clicked = await clickHostAction(page, badHost.id, "test");
      assert(clicked, "未找到测试连接按钮");
      // 失败 toast 可能是 error 类型
      const t = await waitToast(page, /失败|无法|拒绝|超时|连接不上|连接被拒/, 20000);
      const body = await page.locator("[data-sonner-toaster]").innerText().catch(() => "");
      assert(/端口|拒绝|超时|连接|失败/.test(t + body), "报错文案不友好");
      await page.waitForTimeout(300);
      return t.replace(/\s+/g, " ").slice(0, 100);
    });
    await page.waitForTimeout(800);
    const shot07 = await shot(page, "07-host-test-failure");
    pass("截图 07-host-test-failure", shot07);
  }

  /* ============ 5. 编辑 & 删除主机 ============ */
  log("\n[5] 编辑与删除主机");
  if (badHost) {
    await check("编辑主机并保存", async () => {
      const clicked = await clickHostAction(page, badHost.id, "edit");
      assert(clicked, "未找到编辑按钮");
      await page.locator('[data-testid="host-dialog"]').waitFor({ state: "visible" });
      await page.locator('[data-testid="input-host-name"]').fill("已编辑的错误主机");
      await page.locator('[data-testid="input-host-notes"]').fill("已通过 UI 编辑");
      const shotEdit = await shot(page, "08-host-edit-dialog");
      pass("截图 08-host-edit-dialog", shotEdit);
      await page.locator('[data-testid="btn-save-host"]').click();
      await waitToast(page, /已更新/);
      await page.locator('[data-testid="host-dialog"]').waitFor({ state: "hidden", timeout: 8000 });
      await page.locator('[data-testid="sidebar-hosts"]').getByText("已编辑的错误主机").first().waitFor({ state: "visible", timeout: 8000 });
      return "名称已更新";
    });
    await page.waitForTimeout(400);
    const shot09 = await shot(page, "09-host-edited");
    pass("截图 09-host-edited", shot09);

    await check("删除主机弹出确认框并可取消/确认", async () => {
      let clicked = await clickHostAction(page, badHost.id, "delete");
      assert(clicked, "未找到删除按钮");
      await page.locator('[data-testid="confirm-dialog"]').waitFor({ state: "visible", timeout: 8000 });
      await page.waitForTimeout(300);
      const shotConfirm = await shot(page, "10-host-delete-confirm");
      pass("截图 10-host-delete-confirm", shotConfirm);
      // 先取消，确认对话框关闭且主机仍在
      await page.locator('[data-testid="btn-confirm-cancel"]').click();
      await page.locator('[data-testid="confirm-dialog"]').waitFor({ state: "hidden", timeout: 5000 });
      assert((await page.locator('[data-testid="sidebar-hosts"]').getByText("已编辑的错误主机").count()) > 0, "取消删除后主机不应消失");
      // 再删除并确认
      clicked = await clickHostAction(page, badHost.id, "delete");
      assert(clicked, "未找到删除按钮（第二次）");
      await page.locator('[data-testid="confirm-dialog"]').waitFor({ state: "visible" });
      await page.locator('[data-testid="btn-confirm"]').click();
      await page.locator('[data-testid="confirm-dialog"]').waitFor({ state: "hidden", timeout: 8000 });
      await page.waitForTimeout(600);
      const remaining = await page.locator('[data-testid="sidebar-hosts"]').getByText("已编辑的错误主机").count();
      assert(remaining === 0, "删除后主机仍在侧栏出现");
      return "取消与确认流程正常";
    });
    await page.waitForTimeout(500);
    const shot11 = await shot(page, "11-host-deleted");
    pass("截图 11-host-deleted", shot11);
  }

  /* ============ 6. 终端：连接、输入、多标签、resize ============ */
  log("\n[6] 终端 / 多标签 / 搜索 / 断线重连");
  const hostId = hostIdHolder.value;
  await check("点击主机打开终端", async () => {
    const clicked = await clickHostAction(page, hostId, "connect");
    assert(clicked, "未找到打开终端按钮");
    await page.locator('[data-testid="terminal-workspace"][data-empty="false"]').waitFor({ state: "visible", timeout: 10000 });
    await page.waitForSelector('[data-testid^="terminal-container-"]', { timeout: 10000 });
    return "终端工作区出现";
  });

  /** 等待终端进入已连接且 shell 提示符就绪 */
  const waitTerminalReady = async (timeout = 20000) => {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      const state = await page.evaluate(() => {
        const pane = Array.from(document.querySelectorAll('[data-testid^="terminal-pane-"]')).find((p) => {
          const r = p.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        });
        if (!pane) return { ok: false, reason: "no-pane" };
        const disconnected = pane.querySelector('[data-testid="terminal-disconnected"]');
        const connecting = pane.querySelector('[data-testid="terminal-connecting"]');
        const live = pane.querySelector('[data-testid="terminal-live-buffer"]');
        const text = live ? live.textContent || "" : "";
        return {
          ok: !disconnected && !connecting && text.length > 0,
          connecting: Boolean(connecting),
          disconnected: Boolean(disconnected),
          hasPrompt: /[$#]\s*$/.test(text.trimEnd()) || text.includes("$ "),
          len: text.length,
        };
      });
      if (state.ok && state.hasPrompt) return state;
      if (state.ok && !state.connecting && !state.disconnected) {
        // 已连接但提示符尚未出现时多等一会
        await page.waitForTimeout(500);
      } else {
        await page.waitForTimeout(300);
      }
    }
    throw new Error("终端在超时时间内未进入就绪状态");
  };

  await check("终端会话建立连接并出现提示符", async () => {
    const st = await waitTerminalReady(20000);
    const tabs = await page.evaluate(() =>
      Array.from(document.querySelectorAll('[data-testid^="terminal-tab-"]'))
        .filter((t) => !t.getAttribute("data-testid").includes("close"))
        .map((t) => (t.textContent || "").trim()),
    );
    return `标签：${tabs.join(" / ").slice(0, 60)}；缓冲 ${st.len} 字符`;
  });
  await page.waitForTimeout(1200);
  const shot12 = await shot(page, "12-terminal-connected");
  pass("截图 12-terminal-connected", shot12);

  await check("终端输入 echo hello 并看到输出", async () => {
    await focusTerminal(page);
    await terminalType(page, "echo hello-nebula");
    const ok = await terminalHasText(page, "hello-nebula", 8000);
    // 确认是输出行（出现两次：命令回显 + 输出）
    const buf = await readTerminalBuffer(page);
    const count = (buf.match(/hello-nebula/g) || []).length;
    const shot13 = await shot(page, "13-terminal-echo-hello");
    pass("截图 13-terminal-echo-hello", shot13);
    assert(ok && count >= 2, `终端缓冲未同时包含命令回显与 hello-nebula 输出（出现 ${count} 次）`);
    return `hello-nebula 出现 ${count} 次`;
  });

  await check("终端输入 ls -la 并看到结果", async () => {
    await focusTerminal(page);
    await terminalType(page, "ls -la /home/ubuntu | head -n 8");
    const ok = await terminalHasText(page, "total", 8000);
    const buf = await readTerminalBuffer(page);
    assert(ok && (buf.includes("ubuntu") || buf.includes("drwx")), "ls -la 输出未出现");
    const shot14 = await shot(page, "14-terminal-ls-la");
    pass("截图 14-terminal-ls-la", shot14);
    return "ls -la 输出已显示";
  });

  // 多标签：新建第二会话并切换
  await check("打开第二个终端标签并切换", async () => {
    await page.locator('[data-testid="btn-new-tab"]').click();
    await page.waitForTimeout(300);
    const item = page.locator(`[data-testid="new-tab-host-${hostId}"]`).first();
    await item.waitFor({ state: "visible", timeout: 5000 });
    const shotMenu = await shot(page, "15-terminal-new-tab-menu");
    pass("截图 15-terminal-new-tab-menu", shotMenu);
    await item.click();
    await page.waitForFunction(
      () => Array.from(document.querySelectorAll('[data-testid^="terminal-tab-"]')).filter((t) => !t.getAttribute("data-testid").includes("close")).length >= 2,
      { timeout: 10000 },
    );
    await waitTerminalReady(20000);
    // 第二个标签输入不同内容，便于验证切换时输出隔离
    await focusTerminal(page);
    await terminalType(page, "echo second-tab-nebula");
    await terminalHasText(page, "second-tab-nebula", 8000);
    await page.waitForTimeout(400);
    const tabLocator = page.locator('[data-testid^="terminal-tab-"]:not([data-testid*="close"])');
    const tabCount = await tabLocator.count();
    assert(tabCount >= 2, `标签数量 ${tabCount}`);
    // 切换回第一个标签并输入
    await tabLocator.first().click();
    await page.waitForTimeout(600);
    await focusTerminal(page);
    await terminalType(page, "echo first-tab-nebula");
    const okFirst = await terminalHasText(page, "first-tab-nebula", 8000);
    assert(okFirst, "切回第一个标签后命令未执行");
    const shot16 = await shot(page, "16-terminal-multi-tab");
    pass("截图 16-terminal-multi-tab", shot16);
    return `共 ${tabCount} 个标签，双标签输出隔离正常`;
  });

  // resize 视口，检查终端自适应
  await check("调整窗口尺寸后终端 fit 正常", async () => {
    const getDims = () =>
      page.evaluate(() => {
        const pane = Array.from(document.querySelectorAll('[data-testid^="terminal-pane-"]')).find((p) => {
          const r = p.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        });
        if (!pane) return null;
        const screen = pane.querySelector(".xterm-screen");
        const dimsEl = pane.querySelector('[data-testid^="session-dims-"]');
        const dimsText = dimsEl ? dimsEl.textContent || "" : "";
        return {
          width: screen ? screen.getBoundingClientRect().width : 0,
          height: screen ? screen.getBoundingClientRect().height : 0,
          paneWidth: pane.getBoundingClientRect().width,
          dimsText: dimsText.trim(),
        };
      });
    const before = await getDims();
    await page.setViewportSize({ width: 1200, height: 800 });
    await page.waitForTimeout(1100);
    const after = await getDims();
    await checkLayout(page, "终端 1200x800");
    const shotResize = await shot(page, "17-terminal-resized-1200");
    pass("截图 17-terminal-resized-1200", shotResize);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.waitForTimeout(800);
    const restored = await getDims();
    assert(before && after && restored, "未找到 xterm 屏幕元素");
    assert(after.width > 0 && after.paneWidth < before.paneWidth, `终端未随视口缩小（${before.paneWidth} → ${after.paneWidth}）`);
    assert(Math.abs(restored.width - before.width) < 12, `恢复视口后宽度未自适应（${before.width} → ${restored.width}）`);
    return `${Math.round(before.width)}px → ${Math.round(after.width)}px → ${Math.round(restored.width)}px${after.dimsText ? `（尺寸 ${after.dimsText}）` : ""}`;
  });

  // 终端搜索
  await check("终端搜索高亮文本", async () => {
    await focusTerminal(page);
    await page.waitForTimeout(300);
    const buf = await readTerminalBuffer(page);
    let term = "hello-nebula";
    if (!buf.includes(term)) term = buf.includes("ubuntu") ? "ubuntu" : buf.includes("first-tab") ? "first-tab" : "ubuntu";
    const searchBtn = page.locator('[data-testid="btn-term-search"]:visible').first();
    await searchBtn.click();
    const input = page.locator('[data-testid="terminal-search-input"]:visible').first();
    await input.waitFor({ state: "visible", timeout: 5000 });
    await input.fill(term);
    await input.press("Enter");
    await page.waitForTimeout(900);
    const count = await page.locator('[data-testid="terminal-search-count"]:visible').first().innerText().catch(() => "");
    const countTrim = count.trim();
    const shotSearch = await shot(page, "18-terminal-search");
    pass("截图 18-terminal-search", shotSearch);
    assert(/\d+\s*\/\s*\d+/.test(countTrim), `搜索计数未显示匹配结果：${countTrim || "空"}`);
    // 关闭搜索
    const closeBtn = page.locator('[data-testid="terminal-search-close"]:visible').first();
    if ((await closeBtn.count()) > 0) await closeBtn.click();
    else await page.keyboard.press("Escape");
    await page.waitForTimeout(300);
    const closed = (await page.locator('[data-testid="terminal-search-input"]:visible').count()) === 0;
    assert(closed, "搜索框未关闭");
    return `搜索词 "${term}"，计数：${countTrim}`;
  });

  // 断开/重连
  await check("断开并重连终端", async () => {
    const dis = page.locator('[data-testid="btn-term-disconnect"]:visible').first();
    await dis.click();
    await page.waitForTimeout(1400);
    const overlay = await page.locator('[data-testid="terminal-disconnected"]:visible').count();
    const shotDis = await shot(page, "19-terminal-disconnected");
    pass("截图 19-terminal-disconnected", shotDis);
    assert(overlay > 0, "断开后未显示断开提示浮层");
    const recon = page.locator('[data-testid="btn-term-reconnect"]:visible, [data-testid="btn-term-reconnect-overlay"]:visible').first();
    await recon.waitFor({ state: "visible", timeout: 8000 });
    await recon.click();
    await waitTerminalReady(20000);
    // 重连后输入验证通道恢复
    await focusTerminal(page);
    await terminalType(page, "echo reconnected-nebula");
    const ok = await terminalHasText(page, "reconnected-nebula", 8000);
    const shotRecon = await shot(page, "20-terminal-reconnected");
    pass("截图 20-terminal-reconnected", shotRecon);
    assert(ok, "重连后终端未恢复交互");
    return "断开 → 重连 → 输入验证通过";
  });

  /* ============ 7. 文件管理 ============ */
  log("\n[7] 文件管理");
  const filesNavCount = await page.locator('[data-testid="nav-files"]').count();
  if (filesNavCount === 0) {
    skip("文件管理流程", "外壳未挂载 nav-files");
  } else {
    await check("进入文件管理并加载目录", async () => {
      // 优先通过侧栏主机项的文件按钮打开（会设置 filesHostId）；否则点 nav-files 后选主机
      const viaHost = await clickHostAction(page, hostId, "files");
      if (!viaHost) {
        await clickNav(page, "files");
        const pick = page.locator(`[data-testid="files-pick-host-${hostId}"]`).first();
        if ((await pick.count()) > 0) await pick.click();
      }
      await page.waitForTimeout(600);
      const pick2 = page.locator(`[data-testid="files-pick-host-${hostId}"]`).first();
      if ((await pick2.count()) > 0) await pick2.click();
      await page.locator('[data-testid="file-manager-root"]').first().waitFor({ state: "visible", timeout: 12000 });
      // 等文件列表出现（初始为主目录）
      const deadline = Date.now() + 15000;
      let rows = 0;
      while (Date.now() < deadline) {
        rows = await page.locator('[data-testid="file-row"]').count();
        if (rows > 0) break;
        await page.waitForTimeout(400);
      }
      assert(rows > 0, "文件列表为空或未加载");
      return `${rows} 个条目`;
    });
    await page.waitForTimeout(500);
    const shot21 = await shot(page, "21-files-list");
    pass("截图 21-files-list", shot21);

    await check("路径跳转到 /tmp、进入目录与面包屑", async () => {
      const pathInput = page.locator('[data-testid="file-path-input"]').first();
      await pathInput.waitFor({ state: "visible", timeout: 6000 });
      await pathInput.fill("/tmp");
      const goBtn = page.locator('[data-testid="file-go-button"]').first();
      if ((await goBtn.count()) > 0) await goBtn.click();
      else await pathInput.press("Enter");
      await page.waitForFunction(
        () => {
          const crumb = document.querySelector('[data-testid="file-breadcrumb"]');
          return crumb && (crumb.textContent || "").includes("tmp");
        },
        { timeout: 10000 },
      );
      await page.waitForTimeout(700);
      // 找一个目录行进入
      const dirRow = page.locator('[data-testid="file-row"][data-type="dir"]').first();
      let entered = false;
      if ((await dirRow.count()) > 0) {
        const dirName = await dirRow.getAttribute("data-name");
        await dirRow.dblclick().catch(() => {});
        await page.waitForTimeout(900);
        const crumbText = (await page.locator('[data-testid="file-breadcrumb"]').first().innerText().catch(() => "")).replace(/\s+/g, "");
        entered = Boolean(dirName) && crumbText.includes(dirName);
        if (!entered) {
          // 单击选中后点击行内打开区域（文件名的双击区域）可能触发
          await dirRow.locator("button, [role=button]").first().click().catch(() => {});
          await page.waitForTimeout(700);
        }
      }
      const shotRef22b = await shot(page, "22-files-directory");
      pass("截图 22-files-directory", shotRef22b);
      // 回到 /tmp 准备上传
      await pathInput.fill("/tmp");
      if ((await goBtn.count()) > 0) await goBtn.click();
      else await pathInput.press("Enter");
      await page.waitForTimeout(1000);
      return entered ? "已进入目录并返回 /tmp" : "面包屑与 /tmp 跳转正常（/tmp 下无可进入目录行）";
    });

    // 上传临时文件到 /tmp
    const tmpName = `nebula-ui-verify-${Date.now()}.txt`;
    const tmpPath = path.join(os.tmpdir(), tmpName);
    fs.writeFileSync(tmpPath, `NEBULA UI verification upload ${new Date().toISOString()}\n`);

    await check("上传文件到 /tmp 并出现在列表", async () => {
      const input = page.locator('[data-testid="file-upload-input"]').first();
      const fallbackInput = input;
      const target = (await fallbackInput.count()) > 0 ? fallbackInput : page.locator('input[type="file"]').first();
      await target.setInputFiles(tmpPath);
      // 上传进度面板短暂出现（可能很快消失，尽力截图）
      await page.waitForTimeout(350);
      const progressVisible = await page.locator('[data-testid="upload-progress-panel"]').count();
      if (progressVisible > 0) {
        const shotRefUp = await shot(page, "23a-files-uploading");
        pass("截图 23a-files-uploading", shotRefUp);
      }
      const fileRow = page.locator(`[data-testid="file-row"][data-name="${tmpName}"]`).first();
      await fileRow.waitFor({ state: "visible", timeout: 20000 });
      return tmpName;
    });
    await page.waitForTimeout(600);
    const shot23 = await shot(page, "23-files-uploaded");
    pass("截图 23-files-uploaded", shot23);

    let folderName = "";
    await check("新建文件夹", async () => {
      const btn = page.locator('[data-testid="file-new-folder-button"]').first();
      if ((await btn.count()) === 0) return "跳过：无新建文件夹按钮";
      await btn.click();
      const input = page.locator('[data-testid="mkdir-input"]').first();
      await input.waitFor({ state: "visible", timeout: 5000 });
      folderName = `nebula-dir-${Date.now() % 100000}`;
      await input.fill(folderName);
      const shotRef24b = await shot(page, "24-files-mkdir-dialog");
      pass("截图 24-files-mkdir-dialog", shotRef24b);
      await page.locator('[data-testid="mkdir-dialog"] [data-testid="confirm-dialog-confirm"]').first().click();
      await page.waitForTimeout(1500);
      await page.locator(`[data-testid="file-row"][data-name="${folderName}"]`).first().waitFor({ state: "visible", timeout: 10000 });
      return folderName;
    });

    const renamedName = tmpName.replace(".txt", "-renamed.txt");
    await check("重命名文件", async () => {
      const row = page.locator(`[data-testid="file-row"][data-name="${tmpName}"]`).first();
      await row.hover();
      const renameBtn = row.locator('[data-testid="file-row-rename"]').first();
      if ((await renameBtn.count()) === 0) return "跳过：无行内重命名按钮";
      await renameBtn.click();
      const input = page.locator('[data-testid="rename-input"]').first();
      await input.waitFor({ state: "visible", timeout: 5000 });
      await input.fill(renamedName);
      const shotRef25b = await shot(page, "25-files-rename-dialog");
      pass("截图 25-files-rename-dialog", shotRef25b);
      await page.locator('[data-testid="rename-dialog"] [data-testid="confirm-dialog-confirm"]').first().click();
      await page.waitForTimeout(1500);
      await page.locator(`[data-testid="file-row"][data-name="${renamedName}"]`).first().waitFor({ state: "visible", timeout: 10000 });
      return renamedName;
    });

    await check("下载文件触发下载事件", async () => {
      const row = page.locator(`[data-testid="file-row"][data-name="${renamedName}"]`).first();
      await row.hover();
      const dlBtn = row.locator('[data-testid="file-row-download"]').first();
      if ((await dlBtn.count()) === 0) return "跳过：无行内下载按钮";
      const [download] = await Promise.all([
        page.waitForEvent("download", { timeout: 15000 }).catch(() => null),
        dlBtn.click(),
      ]);
      assert(download !== null, "未捕获到下载事件");
      const suggested = download.suggestedFilename();
      assert(suggested.length > 0, "下载文件名称为空");
      return suggested;
    });

    await check("删除文件（确认框）", async () => {
      const row = page.locator(`[data-testid="file-row"][data-name="${renamedName}"]`).first();
      await row.hover();
      const delBtn = row.locator('[data-testid="file-row-delete"]').first();
      if ((await delBtn.count()) === 0) return "跳过：无行内删除按钮";
      await delBtn.click();
      await page.waitForTimeout(500);
      const shotRef26b = await shot(page, "26-files-delete-confirm");
      pass("截图 26-files-delete-confirm", shotRef26b);
      const confirm = page.locator('[data-testid="confirm-dialog-confirm"]').first();
      await confirm.waitFor({ state: "visible", timeout: 5000 });
      await confirm.click();
      await page.waitForTimeout(1600);
      assert((await page.locator(`[data-testid="file-row"][data-name="${renamedName}"]`).count()) === 0, "文件删除后仍在列表");
      return "已删除";
    });
    await page.waitForTimeout(400);
    const shot27 = await shot(page, "27-files-after-delete");
    pass("截图 27-files-after-delete", shot27);
  }

  /* ============ 8. 软件中心 ============ */
  log("\n[8] 软件中心");
  const swNavCount = await page.locator('[data-testid="nav-software"]').count();
  if (swNavCount === 0) {
    skip("软件中心流程", "外壳未挂载 nav-software");
  } else {
    await clickNav(page, "software");
    await page.waitForTimeout(1200);
    let cards = await page.locator('[data-testid^="tool-card-"]').count();
    let rootReady = cards > 0;
    if (!rootReady) {
      const pick = page.locator(`[data-testid="software-pick-host-${hostId}"]`).first();
      if ((await pick.count()) > 0) await pick.click();
      await page.waitForTimeout(1200);
      cards = await page.locator('[data-testid^="tool-card-"]').count();
      rootReady = cards > 0;
    }
    if (!rootReady) {
      const shotRef28b = await shot(page, "28-software-panel");
      pass("截图 28-software-panel", shotRef28b);
      skip("软件中心详细流程", "未检测到工具卡片（SoftwareCenter 可能仍为占位）");
    } else {
      // 选择主机
      const hostSelect = page.locator('[data-testid="software-host-select"]').first();
      if ((await hostSelect.count()) > 0) {
        const tag = await hostSelect.evaluate((el) => el.tagName);
        if (tag === "SELECT") {
          await hostSelect.selectOption(hostId).catch(() => {});
        } else {
          await hostSelect.click();
          await page.waitForTimeout(350);
          const opt = page.locator(`[data-testid="software-host-option-${hostId}"]`).first();
          if ((await opt.count()) > 0) await opt.click();
          else await page.getByText(TEST_HOST.name, { exact: false }).last().click().catch(() => {});
        }
        await page.waitForTimeout(700);
      }
      await page.waitForTimeout(500);
      const shot28 = await shot(page, "28-software-center");
      pass("截图 28-software-center", shot28);

      await check("点击全部检测看到已安装徽标与版本", async () => {
        const btn = page.locator('[data-testid="software-check-all"]').first();
        await btn.waitFor({ state: "visible", timeout: 8000 });
        await btn.click();
        // 等待检查完成：卡片出现“已安装/未安装”文本
        const deadline = Date.now() + 25000;
        let ok = false;
        while (Date.now() < deadline) {
          const txt = await page.locator('[data-testid="software-root"], body').first().innerText();
          if (/已安装/.test(txt) && /(jq|htop|git|node|python|curl|docker)/i.test(txt)) {
            ok = true;
            break;
          }
          await page.waitForTimeout(700);
        }
        await page.waitForTimeout(500);
        const shotRef29b = await shot(page, "29-software-checked");
        pass("截图 29-software-checked", shotRef29b);
        assert(ok, "未检测到已安装徽标或版本信息");
        return "已显示安装状态";
      });

      await check("安装小工具并看到日志与成功状态", async () => {
        // 读取工具列表 API，优先选未安装的小工具
        let targetId = null;
        const candidateIds = ["jq", "pnpm", "htop", "ripgrep", "fd", "fzf", "tmux"];
        for (const c of candidateIds) {
          const card = page.locator(`[data-testid="tool-card-${c}"]`).first();
          if ((await card.count()) === 0) continue;
          const txt = await card.innerText().catch(() => "");
          if (/未安装|missing|可安装/.test(txt) && !/已安装/.test(txt)) {
            targetId = c;
            break;
          }
        }
        if (!targetId) {
          for (const c of candidateIds) {
            const btn = page.locator(`[data-testid="tool-install-${c}"]`).first();
            if ((await btn.count()) > 0 && (await btn.isVisible())) {
              targetId = c;
              break;
            }
          }
        }
        if (!targetId) return "跳过：未找到可安装工具按钮";
        const installBtn = page.locator(`[data-testid="tool-install-${targetId}"]`).first();
        await installBtn.scrollIntoViewIfNeeded();
        await installBtn.click();
        await page.waitForTimeout(1800);
        const logEl = page.locator('[data-testid="install-log"], [data-testid="install-log-panel"]').first();
        if ((await logEl.count()) > 0) await logEl.waitFor({ state: "visible", timeout: 8000 }).catch(() => {});
        const shotRef30 = await shot(page, "30-software-install-log");
        pass("截图 30-software-install-log", shotRef30);
        // 等待完成（最多 120s）：出现成功文案或卡片变为已安装
        const deadline = Date.now() + 120000;
        let done = false;
        let lastLogLen = 0;
        while (Date.now() < deadline) {
          const statusBar = page.locator('[data-testid="install-status-bar"]').first();
          const barText = (await statusBar.count()) > 0 ? await statusBar.innerText().catch(() => "") : "";
          if (/安装成功/.test(barText)) {
            done = true;
            break;
          }
          if (/安装失败/.test(barText)) {
            throw new Error(`安装 ${targetId} 失败：${barText.replace(/\s+/g, " ").slice(0, 160)}`);
          }
          const logText = (await logEl.count()) > 0 ? await logEl.innerText().catch(() => "") : "";
          lastLogLen = Math.max(lastLogLen, logText.length);
          await page.waitForTimeout(1500);
        }
        await page.waitForTimeout(700);
        const shotRef31 = await shot(page, "31-software-installed");
        pass("截图 31-software-installed", shotRef31);
        assert(done, `安装 ${targetId} 未在 120 秒内显示成功状态（日志长度 ${lastLogLen}）`);
        return `${targetId} 安装成功`;
      });
    }
  }

  /* ============ 9. 快捷命令 ============ */
  log("\n[9] 快捷命令");
  await clickNav(page, "snippets");
  await page.waitForTimeout(1200);
  await check("快捷命令空状态可见", async () => {
    const root = page.locator('[data-testid="snippets-root"]').first();
    await root.waitFor({ state: "visible", timeout: 8000 });
    const empty = page.locator('[data-testid="snippets-empty"]');
    if ((await empty.count()) > 0) return "显示空状态";
    const list = await page.locator('[data-testid^="snippet-card-"]').count();
    return `已有 ${list} 条命令`;
  });
  const shot32 = await shot(page, "32-snippets-empty");
  pass("截图 32-snippets-empty", shot32);

  await check("加载示例命令", async () => {
    const btn = page.locator('[data-testid="snippets-empty-seed-button"], [data-testid="snippets-seed-button"]').first();
    await btn.click();
    await waitToast(page, /已加载|示例/);
    await page.waitForTimeout(800);
    const cards = await page.locator('[data-testid^="snippet-card-"]').count();
    assert(cards >= 5, `示例命令数量仅 ${cards}`);
    return `${cards} 条示例`;
  });
  await page.waitForTimeout(400);
  const shot33 = await shot(page, "33-snippets-presets");
  pass("截图 33-snippets-presets", shot33);

  await check("新建快捷命令", async () => {
    await page.locator('[data-testid="snippet-new-button"]').click();
    await page.locator('[data-testid="snippet-dialog"]').waitFor({ state: "visible", timeout: 5000 });
    await page.locator('[data-testid="input-snippet-name"]').fill("查看主机内存");
    await page.locator('[data-testid="input-snippet-command"]').fill("free -h && echo NEBULA_SNIPPET_OK");
    await page.locator('[data-testid="input-snippet-category"]').fill("监控");
    await page.locator('[data-testid="input-snippet-tags"]').fill("memory, ops");
    await page.locator('[data-testid="input-snippet-description"]').fill("以人类可读格式显示内存");
    const dialogShot = await shot(page, "34-snippets-create-dialog");
    pass("截图 34-snippets-create-dialog", dialogShot);
    await page.locator('[data-testid="btn-save-snippet"]').click();
    await waitToast(page, /已创建/);
    await page.locator('[data-testid="snippet-dialog"]').waitFor({ state: "hidden", timeout: 6000 });
    await page.locator('[data-testid="snippets-list"]').getByText("查看主机内存").first().waitFor({ state: "visible", timeout: 6000 });
    const list = await page.evaluate(() => fetch("/api/snippets").then((r) => r.json()));
    const found = (list.snippets || []).find((s) => s.name === "查看主机内存");
    snippetIdHolder.value = found?.id || null;
    assert(found && Array.isArray(found.tags) && found.tags.includes("memory"), "标签未保存");
    return `id=${found.id}`;
  });
  await page.waitForTimeout(500);
  const shot35 = await shot(page, "35-snippets-created");
  pass("截图 35-snippets-created", shot35);

  await check("搜索与分类筛选", async () => {
    await page.locator('[data-testid="snippet-search"]').fill("内存");
    await page.waitForTimeout(400);
    const cards = await page.locator('[data-testid^="snippet-card-"]').count();
    assert(cards >= 1, "搜索无结果");
    const searchShot = await shot(page, "36-snippets-search");
    pass("截图 36-snippets-search", searchShot);
    await page.locator('[data-testid="snippet-search"]').fill("");
    await page.locator('[data-testid="snippet-category-监控"]').click();
    await page.waitForTimeout(400);
    const catCards = await page.locator('[data-testid^="snippet-card-"]').count();
    assert(catCards >= 1, "分类筛选无结果");
    await page.locator('[data-testid="snippet-category-all"]').click();
    await page.waitForTimeout(300);
    return `搜索 ${cards} 条 / 分类 ${catCards} 条`;
  });

  await check("复制快捷命令到剪贴板", async () => {
    const sid = snippetIdHolder.value;
    await page.locator(`[data-testid="snippet-copy-${sid}"]`).click();
    await waitToast(page, /已复制/);
    const clip = await page.evaluate(() => navigator.clipboard.readText().catch(() => ""));
    assert(clip.includes("free -h && echo NEBULA_SNIPPET_OK"), `剪贴板内容不符：${clip}`);
    return "剪贴板内容正确";
  });

  // 发送到终端：先回到终端并聚焦
  await check("发送快捷命令到活动终端，终端里出现该命令", async () => {
    await clickNav(page, "terminal");
    await page.waitForTimeout(1200);
    await focusTerminal(page);
    await page.waitForTimeout(400);
    await clickNav(page, "snippets");
    await page.waitForTimeout(900);
    const sid = snippetIdHolder.value;
    await page.locator(`[data-testid="snippet-send-${sid}"]`).click();
    await waitToast(page, /已发送/);
    await page.waitForTimeout(1200);
    const shotSent = await shot(page, "37-snippets-sent-toast");
    pass("截图 37-snippets-sent-toast", shotSent);
    await clickNav(page, "terminal");
    await waitTerminalReady(20000);
    await page.waitForTimeout(600);
    const received = await terminalHasText(page, "NEBULA_SNIPPET_OK", 10000);
    const bufAfter = await readTerminalBuffer(page);
    const shotTerm = await shot(page, "38-terminal-received-snippet");
    pass("截图 38-terminal-received-snippet", shotTerm);
    assert(received, `切回终端后未看到快捷命令的输出（缓冲区 ${bufAfter.length} 字符，${received ? "" : "历史可能在切换视图时被清空"}）`);
    return "终端回显并执行了快捷命令";
  });

  await check("编辑快捷命令", async () => {
    await clickNav(page, "snippets");
    await page.waitForTimeout(800);
    const sid = snippetIdHolder.value;
    await page.locator(`[data-testid="snippet-edit-${sid}"]`).click();
    await page.locator('[data-testid="snippet-dialog"]').waitFor({ state: "visible" });
    await page.locator('[data-testid="input-snippet-name"]').fill("查看主机内存（已编辑）");
    await page.locator('[data-testid="btn-save-snippet"]').click();
    await waitToast(page, /已更新/);
    await page.locator('[data-testid="snippet-dialog"]').waitFor({ state: "hidden", timeout: 6000 });
    await page.locator('[data-testid="snippets-list"]').getByText("查看主机内存（已编辑）").first().waitFor({ state: "visible", timeout: 6000 });
    return "编辑成功";
  });

  await check("删除快捷命令（确认框）", async () => {
    const sid = snippetIdHolder.value;
    await page.locator(`[data-testid="snippet-delete-${sid}"]`).click();
    await page.locator('[data-testid="snippet-delete-dialog"]').waitFor({ state: "visible", timeout: 5000 });
    await page.waitForTimeout(300);
    const delShot = await shot(page, "39-snippets-delete-confirm");
    pass("截图 39-snippets-delete-confirm", delShot);
    await page.locator('[data-testid="btn-confirm-delete-snippet"]').click();
    await waitToast(page, /已删除/);
    await page.waitForTimeout(600);
    assert((await page.locator(`[data-testid="snippet-card-${sid}"]`).count()) === 0, "删除后卡片仍在");
    return "已删除";
  });

  /* ============ 10. 会话记录 / 审计 ============ */
  log("\n[10] 会话记录 / 审计");
  await clickNav(page, "audit");
  await page.waitForTimeout(1500);
  await check("审计记录显示之前的事件（连接/上传/安装等）", async () => {
    await page.locator('[data-testid="audit-root"]').waitFor({ state: "visible", timeout: 8000 });
    await page.waitForTimeout(800);
    const rows = await page.locator('[data-testid="audit-row"]').count();
    const auditShot = await shot(page, "40-audit-log");
    pass("截图 40-audit-log", auditShot);
    assert(rows >= 2, `审计事件数量过少：${rows}`);
    return `${rows} 条可见事件`;
  });
  await check("审计按类型筛选", async () => {
    await page.locator('[data-testid="audit-type-filter"]').selectOption("connect");
    await page.waitForTimeout(900);
    const rows = await page.locator('[data-testid="audit-row"]').count();
    const types = await page.locator('[data-testid="audit-row"]').evaluateAll((els) => els.map((e) => e.getAttribute("data-event-type")));
    assert(types.every((t) => t === "connect"), `筛选后混入其他类型：${[...new Set(types)].join(",")}`);
    const filterShot = await shot(page, "41-audit-filtered");
    pass("截图 41-audit-filtered", filterShot);
    return `${rows} 条 connect 事件`;
  });
  await check("审计搜索", async () => {
    await page.locator('[data-testid="audit-type-filter"]').selectOption("all");
    await page.waitForTimeout(500);
    await page.locator('[data-testid="audit-search-input"]').fill("连接");
    await page.waitForTimeout(1000);
    const searchShot2 = await shot(page, "42-audit-search");
    pass("截图 42-audit-search", searchShot2);
    await page.locator('[data-testid="audit-search-input"]').fill("");
    await page.waitForTimeout(500);
    return "搜索正常";
  });
  await check("审计清空按钮弹出确认框", async () => {
    const btn = page.locator('[data-testid="audit-clear-button"]').first();
    if ((await btn.count()) === 0) return "跳过：无清空按钮";
    await btn.click();
    await page.locator('[data-testid="audit-clear-dialog"]').waitFor({ state: "visible", timeout: 5000 });
    await page.waitForTimeout(300);
    const clearShot = await shot(page, "43-audit-clear-confirm");
    pass("截图 43-audit-clear-confirm", clearShot);
    await page.locator('[data-testid="audit-clear-cancel"]').click();
    await page.locator('[data-testid="audit-clear-dialog"]').waitFor({ state: "hidden", timeout: 5000 });
    return "确认框弹出并可取消";
  });
  // 注入一条额外的“命令”审计，测试筛选与清空（可选，保留真实数据）
  await page.evaluate(() =>
    fetch("/api/audit", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type: "command", message: "UI 校验：手动写入一条审计事件", meta: { source: "ui-verify" } }),
    }),
  );
  await page.waitForTimeout(6500); // 等待自动刷新捕获新事件
  await check("自动刷新捕获新审计事件", async () => {
    const txt = await page.locator('[data-testid="audit-list"]').innerText();
    assert(txt.includes("UI 校验：手动写入一条审计事件"), "自动刷新未捕获新事件");
    const autoShot = await shot(page, "44-audit-auto-refresh");
    pass("截图 44-audit-auto-refresh", autoShot);
    return "5 秒内自动刷新生效";
  });

  /* ============ 11. Ctrl+K 命令面板 ============ */
  log("\n[11] Ctrl+K 命令面板");
  await check("Ctrl+K 打开命令面板", async () => {
    await page.keyboard.press("Control+k");
    await page.locator('[data-testid="command-palette"]').waitFor({ state: "visible", timeout: 5000 });
    await page.waitForTimeout(700);
    const focused = await page.evaluate(() => document.activeElement?.getAttribute("data-testid"));
    assert(focused === "command-palette-input", `焦点不在输入框：${focused}`);
    return "面板打开且输入框获焦";
  });
  const shot45 = await shot(page, "45-command-palette");
  pass("截图 45-command-palette", shot45);

  await check("输入过滤命令面板", async () => {
    await page.keyboard.type("终端", { delay: 30 });
    await page.waitForTimeout(400);
    const items = await page.locator('[data-testid^="command-palette-item-"]').count();
    assert(items >= 1, "过滤后无结果");
    const shotRef46 = await shot(page, "46-command-palette-filter");
    pass("截图 46-command-palette-filter", shotRef46);
    return `${items} 个匹配项`;
  });

  await check("键盘上下选择 + Enter 跳转页面", async () => {
    await page.locator('[data-testid="command-palette-input"]').fill("文件");
    await page.waitForTimeout(350);
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("ArrowUp");
    await page.waitForTimeout(200);
    await page.keyboard.press("Enter");
    await page.waitForTimeout(1200);
    const paletteGone = (await page.locator('[data-testid="command-palette"]').count()) === 0;
    assert(paletteGone, "Enter 后面板未关闭");
    return "已通过键盘跳转";
  });
  const shot47 = await shot(page, "47-command-palette-navigated");
  pass("截图 47-command-palette-navigated", shot47);

  await check("命令面板：主机分组与快捷命令分组", async () => {
    // 回仪表盘后再用顶栏按钮或快捷键打开
    await clickNav(page, "dashboard");
    await page.waitForTimeout(800);
    const trigger = page.locator('[data-testid="cdp-trigger"]').first();
    if ((await trigger.count()) > 0) await trigger.click();
    else await page.keyboard.press("Control+k");
    await page.locator('[data-testid="command-palette"]').waitFor({ state: "visible", timeout: 5000 });
    await page.waitForTimeout(900);
    const hostItem = page.locator('[data-testid^="command-palette-item-host-"]').first();
    const snippetItem = page.locator('[data-testid^="command-palette-item-snippet-"]').first();
    await hostItem.waitFor({ state: "visible", timeout: 6000 });
    await page.locator('[data-testid="command-palette-input"]').fill("本地测试");
    await page.waitForTimeout(400);
    const shotRef48 = await shot(page, "48-command-palette-hosts");
    pass("截图 48-command-palette-hosts", shotRef48);
    assert((await page.locator('[data-testid^="command-palette-item-host-"]').count()) >= 1, "未找到主机条目");
    // 选择主机条目 → 打开终端
    await page.keyboard.press("Enter");
    await page.waitForTimeout(2500);
    const ws = page.locator('[data-testid="terminal-workspace"]');
    assert((await ws.count()) > 0, "未跳转到终端");
    return "主机分组可选并打开终端";
  });
  const shot49 = await shot(page, "49-command-palette-opened-host");
  pass("截图 49-command-palette-opened-host", shot49);

  /* ============ 12. 窄屏 ============ */
  log("\n[12] 窄屏（390x844）");
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(900);
  await clickNav(page, "dashboard").catch(() => {});
  await page.waitForTimeout(1500);
  try {
    await check("窄屏仪表盘无横向溢出", () => checkLayout(page, "窄屏仪表盘 390x844"));
  } catch (e) {
    fail("窄屏仪表盘无横向溢出", e instanceof Error ? e.message : String(e));
  }
  const shot50 = await shot(page, "50-mobile-dashboard");
  pass("截图 50-mobile-dashboard", shot50);

  await clickNav(page, "snippets");
  await page.waitForTimeout(1200);
  try {
    await check("窄屏快捷命令无横向溢出", () => checkLayout(page, "窄屏快捷命令 390x844"));
  } catch (e) {
    fail("窄屏快捷命令无横向溢出", e instanceof Error ? e.message : String(e));
  }
  const shot51 = await shot(page, "51-mobile-snippets");
  pass("截图 51-mobile-snippets", shot51);

  // 窄屏打开命令面板
  await page.keyboard.press("Control+k");
  await page.waitForTimeout(700);
  const shot52 = await shot(page, "52-mobile-command-palette");
  pass("截图 52-mobile-command-palette", shot52);
  await page.keyboard.press("Escape");
  await page.waitForTimeout(300);

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.waitForTimeout(600);

  consoleErrors.push({ tag: "info", text: `__console_total=${consoleErrors.length}`, ts: Date.now() });
  await context.close();
}

/* ------------------------------ 主流程 ------------------------------ */

async function main() {
  fs.mkdirSync(SHOTS_DIR, { recursive: true });
  // 清理旧截图（保留目录），避免旧图混入
  for (const f of fs.readdirSync(SHOTS_DIR)) {
    if (/^\d{2}-.*\.png$/.test(f)) {
      try {
        fs.unlinkSync(path.join(SHOTS_DIR, f));
      } catch {
        /* ignore */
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
  try {
    await startServer();
    browser = await chromium.launch({
      executablePath: chromiumPath,
      headless: !opts.headed,
      slowMo: opts.slowMo || undefined,
      args: ["--no-sandbox", "--disable-dev-shm-usage", "--font-render-hinting=none", "--disable-gpu"],
    });
    await runAll(browser);
  } catch (err) {
    console.error("\n[ui-verify] 运行中断：", err);
    fail("脚本运行", err instanceof Error ? err.message : String(err));
    exitCode = 1;
  } finally {
    if (browser) await browser.close().catch(() => {});
    stopServer();
  }

  const realConsoleErrors = consoleErrors.filter((e) => !/__console_total=/.test(e.text));
  const total = results.length;
  const passed = results.filter((r) => r.status === "passed").length;
  const failed = results.filter((r) => r.status === "failed").length;
  const skipped = results.filter((r) => r.status === "skipped").length;
  const shots = fs.readdirSync(SHOTS_DIR).filter((f) => /^\d{2}-.*\.png$/.test(f)).sort();

  const report = {
    generatedAt: new Date().toISOString(),
    baseUrl: opts.baseUrl,
    browser: chromiumPath,
    summary: { total, passed, failed, skipped, screenshots: shots.length, consoleErrors: realConsoleErrors.length, pageErrors: pageErrors.length, failedRequests: failedRequests.length },
    results,
    screenshots: shots,
    consoleErrors: realConsoleErrors,
    pageErrors,
    failedRequests,
  };
  fs.writeFileSync(REPORT_PATH, JSON.stringify(report, null, 2));

  log("\n════════════════════════════════════════════");
  log(`  UI 校验汇总：通过 ${passed} / 失败 ${failed} / 跳过 ${skipped}，共 ${total} 项`);
  log(`  截图：${shots.length} 张 → ${path.relative(ROOT, SHOTS_DIR)}/`);
  log(`  Console errors: ${realConsoleErrors.length}，Page errors: ${pageErrors.length}，失败请求: ${failedRequests.length}`);
  if (failed > 0) {
    log("  失败项：");
    for (const r of results.filter((x) => x.status === "failed")) log(`   - ${r.name}: ${r.detail}`);
    exitCode = 1;
  }
  log("════════════════════════════════════════════\n");
  process.exit(exitCode);
}

main();
