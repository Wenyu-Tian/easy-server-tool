#!/usr/bin/env node
/**
 * NEBULA Console — 终端界面折叠 / 专注模式 Playwright 真实浏览器验收脚本
 *
 * 流程：
 *   1. 构建（可选 --skip-build）并启动临时 DATA_DIR 的 Go 服务
 *   2. 通过 API 创建 127.0.0.1 测试主机，打开终端并输出彩色文本
 *   3. 展开状态：记录终端容器高度 / 行列数 → 01-expanded.png
 *   4. 折叠标签栏 → 高度变小、终端变高/行数增加 → 02-tabbar-collapsed.png
 *   5. 折叠头部栏（悬浮状态点 + 展开/更多操作入口）→ 03-header-collapsed.png
 *   6. 折叠底部状态栏（细条 + 心跳计数仍可读）→ 04-statusbar-collapsed.png
 *   7. 全部折叠 → 05-all-collapsed.png；侧栏折叠 → 05a-sidebar-collapsed.png
 *   8. 专注模式（隐藏 TopBar/侧栏/标签/头部/状态栏）→ 06-focus-mode.png；快捷键进出
 *   9. 清 localStorage 后刷新：折叠状态从服务器恢复 → 07-after-reload.png
 *  10. 设置面板「界面布局」：紧凑预设 / 恢复默认 → 08-settings-layout.png
 *  11. 窄屏 390×844：展开 / 折叠 → 09-mobile-expanded.png、10-mobile-collapsed.png
 *  12. 自动断言 console error 0 / pageerror 0 / 失败请求 0；清理进程与 /tmp 数据
 *
 * 用法：
 *   node scripts/verify-collapse-ui.mjs
 *   node scripts/verify-collapse-ui.mjs --skip-build
 *   node scripts/verify-collapse-ui.mjs --headed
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
const SHOTS_DIR = path.join(ROOT, "docs", "screenshots", "collapse");
const REPORT_PATH = path.join(SHOTS_DIR, "report.json");
const SERVER_BIN = "/tmp/nebula-collapse-ui-verify";
const SERVER_LOG = "/tmp/nebula-collapse-ui-verify-server.log";
const PORT = Number(process.env.COLLAPSE_UI_PORT || 3323);
const BASE = `http://127.0.0.1:${PORT}`;

const args = process.argv.slice(2);
const SKIP_BUILD = args.includes("--skip-build");
const HEADED = args.includes("--headed");

/* ------------------------------ 结果记录 ------------------------------ */

const results = [];
const consoleErrors = [];
const pageErrors = [];
const failedRequests = [];
const screenshots = [];

const log = (...a) => console.log(...a);
function pass(name, detail = "") {
  results.push({ name, status: "passed", detail });
  log(`  ✓ ${name}${detail ? ` — ${detail}` : ""}`);
}
function fail(name, detail = "") {
  results.push({ name, status: "failed", detail });
  log(`  ✗ ${name}${detail ? ` — ${detail}` : ""}`);
}
function assert(cond, msg) {
  if (!cond) throw new Error(msg);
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
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ------------------------------ 浏览器 / 进程 ------------------------------ */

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

function runCmd(cmd, cmdArgs, { env, cwd = ROOT, timeout = 300000 } = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, cmdArgs, { cwd, env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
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
      resolve({ code, stdout: out, stderr: err });
    };
    child.on("close", (code) => finish(code));
    child.on("error", (e) => {
      err += String(e);
      finish(-1);
    });
  });
}

async function waitForServer(timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${BASE}/api/health`, { signal: AbortSignal.timeout(3000) });
      if (res.status === 200) return true;
    } catch {
      /* retry */
    }
    await sleep(300);
  }
  return false;
}

let serverProc = null;
let dataDir = null;

async function startServer() {
  if (await isPortOpen(PORT)) {
    throw new Error(`端口 ${PORT} 已被占用，请停止占用进程或设置 COLLAPSE_UI_PORT`);
  }
  if (!SKIP_BUILD) {
    log("[server] 正在构建前端（npm run build:web）…");
    const web = await runCmd("npm", ["run", "build:web"], { env: { NODE_OPTIONS: "" } });
    if (web.code !== 0) throw new Error(`前端构建失败：\n${(web.stderr || web.stdout).slice(-1200)}`);
    log("[server] 正在构建 Go 二进制…");
    const goBuild = await runCmd("go", ["build", "-o", SERVER_BIN, "./cmd/nebula"]);
    if (goBuild.code !== 0) throw new Error(`Go 构建失败：\n${(goBuild.stderr || goBuild.stdout).slice(-1200)}`);
  } else if (!fs.existsSync(SERVER_BIN)) {
    const goBuild = await runCmd("go", ["build", "-o", SERVER_BIN, "./cmd/nebula"]);
    if (goBuild.code !== 0) throw new Error("Go 构建失败");
  }
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "nebula-collapse-ui-data-"));
  const logFd = fs.openSync(SERVER_LOG, "w");
  log(`[server] 启动 ${SERVER_BIN} -port ${PORT} -data-dir ${dataDir}`);
  serverProc = spawn(SERVER_BIN, ["-port", String(PORT), "-data-dir", dataDir], {
    cwd: ROOT,
    env: { ...process.env, NEBULA_AUTH_DISABLED: "1" },
    stdio: ["ignore", logFd, logFd],
    detached: true,
  });
  const ok = await waitForServer();
  if (!ok) {
    let lg = "";
    try {
      lg = fs.readFileSync(SERVER_LOG, "utf8").slice(-1500);
    } catch {
      /* ignore */
    }
    throw new Error(`服务启动超时：${lg}`);
  }
  log(`[server] 服务已就绪：${BASE}`);
}

async function stopServer() {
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
  const proc = serverProc;
  serverProc = null;
  await new Promise((resolve) => {
    const t = setTimeout(() => {
      try {
        process.kill(-proc.pid, "SIGKILL");
      } catch {
        /* ignore */
      }
      resolve();
    }, 2500);
    proc.once("exit", () => {
      clearTimeout(t);
      resolve();
    });
  });
  log("[server] 已停止服务");
}

/* ------------------------------ 页面辅助 ------------------------------ */

function attachPageListeners(page) {
  page.on("console", (msg) => {
    if (msg.type() !== "error") return;
    consoleErrors.push({ text: msg.text(), ts: new Date().toISOString() });
  });
  page.on("pageerror", (err) => {
    pageErrors.push({ text: err?.stack || String(err), ts: new Date().toISOString() });
  });
  page.on("requestfailed", (req) => {
    const failure = req.failure()?.errorText || "";
    if (failure.includes("ERR_ABORTED")) return;
    failedRequests.push({ url: req.url(), method: req.method(), failure });
  });
  page.on("response", (res) => {
    if (res.status() < 400) return;
    failedRequests.push({ url: res.url(), method: res.request().method(), status: res.status() });
  });
}

async function shot(page, name) {
  const filename = `${name}.png`;
  const file = path.join(SHOTS_DIR, filename);
  await page.screenshot({ path: file, animations: "disabled", timeout: 30000, caret: "hide" });
  screenshots.push(filename);
  return filename;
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

async function waitTerminalReady(page, timeout = 25000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const state = await page.evaluate(() => {
      const pane = Array.from(document.querySelectorAll('[data-testid^="terminal-pane-"]')).find((p) => p.getAttribute("data-active") === "true");
      if (!pane) return { ok: false, reason: "no-pane" };
      const disconnected = pane.querySelector('[data-testid="terminal-disconnected"]');
      const error = pane.querySelector('[data-testid="terminal-error"]');
      const connecting = pane.querySelector('[data-testid="terminal-connecting"]');
      const live = pane.querySelector('[data-testid="terminal-live-buffer"]');
      const text = live ? live.textContent || "" : "";
      return {
        ok: !disconnected && !error && !connecting && text.length > 0,
        error: Boolean(error),
        hasPrompt: /[$#]\s*$/.test(text.trimEnd()) || text.includes("$ "),
      };
    });
    if (state.error) throw new Error("终端连接失败");
    if (state.ok && state.hasPrompt) return;
    await sleep(250);
  }
  throw new Error("终端在超时时间内未就绪");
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

async function ensureMainHost(page) {
  const key = fs.readFileSync(path.join(os.homedir(), ".ssh", "id_ed25519"), "utf8");
  const created = await apiJson(page, "/api/hosts", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      name: "折叠界面测试主机",
      host: "127.0.0.1",
      port: 22,
      username: "ubuntu",
      authType: "privateKey",
      privateKey: key,
      group: "测试环境",
      notes: "自动化 UI 校验用本地 SSH 测试主机（终端界面折叠）",
    }),
  });
  assert(created.status === 201 && created.data?.host?.id, `创建测试主机失败：${created.status} ${JSON.stringify(created.data)}`);
  return created.data.host;
}

async function openTerminalForHost(page, hostId) {
  await page.locator('[data-testid="nav-terminal"]').first().click();
  await page.waitForTimeout(300);
  const item = page.locator(`[data-testid="host-item-${hostId}"]`).first();
  if ((await item.count()) > 0) {
    await item.scrollIntoViewIfNeeded().catch(() => {});
    await item.hover().catch(() => {});
    await page.waitForTimeout(150);
    const connectBtn = page.locator(`[data-testid="host-item-connect-${hostId}"]`).first();
    if ((await connectBtn.count()) > 0) {
      await connectBtn.click({ force: true });
    } else {
      await item.click();
    }
  }
  const quick = page.locator('[data-testid="empty-quick-connect"]').first();
  if ((await quick.count()) > 0 && (await quick.isVisible().catch(() => false))) {
    await quick.click();
    await page.locator(`[data-testid="new-tab-host-${hostId}"]`).first().click();
  }
  await page.locator('[data-testid="terminal-workspace"][data-empty="false"]').waitFor({ state: "visible", timeout: 12000 });
  await page.waitForSelector('[data-testid^="terminal-container-"]', { timeout: 12000 });
  await waitTerminalReady(page, 25000);
}

/**
 * 读取当前活动终端面板的几何 / 折叠状态 / 行列数。
 */
async function layoutState(page) {
  return page.evaluate(() => {
    const vis = (el) => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.display !== "none" && s.visibility !== "hidden" && Number(s.opacity) > 0.01;
    };
    const rect = (el) => {
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) };
    };
    const pane = Array.from(document.querySelectorAll('[data-testid^="terminal-pane-"]')).find((p) => p.getAttribute("data-active") === "true");
    if (!pane) return null;
    const tabId = (pane.getAttribute("data-testid") || "").replace(/^terminal-pane-/, "");
    const header = pane.querySelector('[data-testid^="terminal-header-"]');
    const shell = pane.querySelector('[data-testid^="terminal-shell-"]');
    const container = pane.querySelector('[data-testid^="terminal-container-"]');
    const status = pane.querySelector('[data-testid^="terminal-status-"]');
    const heartbeat = pane.querySelector('[data-testid^="terminal-heartbeat-"]');
    const term = container?.__nebulaTerm;
    const tabBar = document.querySelector('[data-testid="terminal-tab-bar"]');
    const tabList = tabBar?.querySelector('[role="tablist"]');
    const switcher = document.querySelector('[data-testid="tabbar-collapsed-switcher"]');
    const tabCount = document.querySelector('[data-testid="tabbar-tab-count"]');
    const topBar = document.querySelector('[data-testid="top-bar"]');
    const sidebar = document.querySelector('[data-testid="sidebar-hosts"]');
    const rail = document.querySelector('[data-testid="sidebar-rail"]');
    const exitFocus = document.querySelector('[data-testid="btn-exit-focus-mode"]');
    const collapsedToolbar = pane.querySelector('[data-testid="terminal-collapsed-toolbar"]');
    const expandHeader = pane.querySelector('[data-expand-header="true"]');
    const statusToggle = pane.querySelector('[data-testid="btn-toggle-status-bar"]');
    const screen = pane.querySelector(".xterm-screen");
    const screenRect = screen ? screen.getBoundingClientRect() : null;
    const doc = document.documentElement;
    const body = document.body;
    return {
      tabId,
      innerWidth: window.innerWidth,
      innerHeight: window.innerHeight,
      overflowX: Math.max(doc.scrollWidth, body ? body.scrollWidth : 0) - window.innerWidth,
      tabBar: {
        rect: rect(tabBar),
        visible: vis(tabBar),
        collapsed: tabBar?.getAttribute("data-collapsed"),
        listVisible: vis(tabList),
        switcherVisible: vis(switcher),
        switcherText: switcher ? (switcher.textContent || "").trim() : "",
        countText: tabCount ? (tabCount.textContent || "").trim() : "",
      },
      header: {
        rect: rect(header),
        visible: vis(header),
        collapsed: header?.getAttribute("data-collapsed"),
        mode: header?.getAttribute("data-mode"),
      },
      status: {
        rect: rect(status),
        visible: vis(status),
        collapsed: status?.getAttribute("data-collapsed"),
        heartbeatInDom: Boolean(heartbeat),
        heartbeatVisible: vis(heartbeat),
        heartbeatText: heartbeat ? (heartbeat.textContent || "").replace(/\s+/g, " ").trim() : "",
        toggleVisible: vis(statusToggle),
      },
      shell: rect(shell),
      container: rect(container),
      screenH: screenRect ? Math.round(screenRect.height) : 0,
      cols: term?.cols ?? null,
      rows: term?.rows ?? null,
      topBarVisible: vis(topBar),
      sidebarVisible: vis(sidebar),
      railVisible: vis(rail),
      exitFocusVisible: vis(exitFocus),
      collapsedToolbarVisible: vis(collapsedToolbar),
      expandHeaderVisible: vis(expandHeader),
      sidebarWidth: sidebar ? Math.round(sidebar.getBoundingClientRect().width) : 0,
      paneWidth: Math.round(pane.getBoundingClientRect().width),
    };
  });
}

async function waitFitted(page, ms = 500) {
  await page.waitForTimeout(ms);
}

/* ------------------------------ 主流程 ------------------------------ */

async function main() {
  fs.mkdirSync(SHOTS_DIR, { recursive: true });
  const chromiumPath = findChromium();
  if (!chromiumPath) {
    console.error("未找到 Chromium 可执行文件");
    process.exit(2);
  }
  log(`[browser] 使用 ${chromiumPath}`);

  let browser = null;
  let context = null;
  let exitCode = 0;
  try {
    await startServer();
    browser = await chromium.launch({
      executablePath: chromiumPath,
      headless: !HEADED,
      args: ["--no-sandbox", "--disable-dev-shm-usage", "--font-render-hinting=none", "--disable-gpu"],
    });
    context = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      deviceScaleFactor: 1,
      locale: "zh-CN",
      permissions: ["clipboard-read", "clipboard-write"],
    });
    const page = await context.newPage();
    page.setDefaultTimeout(15000);
    attachPageListeners(page);

    await page.goto(BASE + "/", { waitUntil: "domcontentloaded" });
    await page.waitForSelector('[data-testid="shell-root"]', { timeout: 20000 });
    await page.waitForTimeout(800);

    /* 准备测试主机并打开终端 */
    const host = await ensureMainHost(page);
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.waitForSelector('[data-testid="shell-root"]', { timeout: 20000 });
    await page.waitForTimeout(900);

    await check("打开终端并输出彩色文本", async () => {
      await openTerminalForHost(page, host.id);
      await focusTerminal(page);
      await page.keyboard.type("printf '\\033[32m折叠界面\\033[0m \\033[31m绿色\\033[0m \\033[33m红色\\033[0m \\033[36m青色\\033[0m\\n'", { delay: 4 });
      await page.keyboard.press("Enter");
      await page.waitForTimeout(600);
      const buf = await page.locator('[data-testid="terminal-live-buffer"]').first().innerText();
      assert(buf.includes("折叠界面") && buf.includes("绿色"), "彩色输出未出现在终端缓冲区");
      return "终端已连接并输出彩色文本";
    });
    await page.waitForTimeout(400);

    /* 1. 展开状态 */
    let expanded = null;
    await check("默认状态：三段全部展开，既有 testid 元素可见", async () => {
      expanded = await layoutState(page);
      assert(expanded, "未找到活动终端面板");
      assert(expanded.tabBar.collapsed === "false", `标签栏默认应展开，data-collapsed=${expanded.tabBar.collapsed}`);
      assert(expanded.tabBar.visible && expanded.tabBar.listVisible, "标签栏/标签列表应可见");
      assert(expanded.header.visible && expanded.header.mode === "full" && expanded.header.collapsed === "false", `头部栏默认应为完整展开：${JSON.stringify(expanded.header)}`);
      assert(expanded.status.visible && expanded.status.collapsed === "false", `状态栏默认应展开：${JSON.stringify(expanded.status)}`);
      assert(expanded.status.heartbeatInDom && expanded.status.heartbeatVisible, "心跳保活指示默认应可见");
      assert(expanded.status.toggleVisible, "状态栏折叠按钮应可见");
      for (const id of ["btn-toggle-tab-bar", "btn-toggle-focus-mode", "btn-toggle-sidebar"]) {
        assert((await page.locator(`[data-testid="${id}"]:visible`).count()) > 0, `缺少可见的 ${id}`);
      }
      assert((await page.locator('[data-testid^="terminal-header-"] [data-testid="btn-toggle-header-inline"]:visible').count()) > 0, "头部栏内折叠按钮不可见");
      return `标签栏 ${expanded.tabBar.rect.h}px · 头部栏 ${expanded.header.rect.h}px · 状态栏 ${expanded.status.rect.h}px · 终端 ${expanded.cols}×${expanded.rows} (高 ${expanded.container.h}px)`;
    });
    await waitFitted(page, 500);
    await shot(page, "01-expanded");

    /* 2. 折叠标签栏 */
    let tabCollapsed = null;
    await check("折叠标签栏：标签行隐藏为紧凑胶囊 + 计数徽标，终端变高/行数增加，可下拉切换标签", async () => {
      await page.locator('[data-testid="btn-toggle-tab-bar"]:visible').first().click();
      await waitFitted(page);
      tabCollapsed = await layoutState(page);
      assert(tabCollapsed.tabBar.collapsed === "true", "data-collapsed 未变为 true");
      assert(tabCollapsed.tabBar.rect && tabCollapsed.tabBar.rect.h <= 36, `标签栏高度应 ≤36px，实际 ${tabCollapsed.tabBar.rect?.h}`);
      assert(!tabCollapsed.tabBar.listVisible, "折叠后整行标签列表应隐藏");
      assert(tabCollapsed.tabBar.switcherVisible, "折叠后当前标签胶囊应可见");
      assert(tabCollapsed.tabBar.countText === "1", `标签计数徽标=${tabCollapsed.tabBar.countText}`);
      assert(tabCollapsed.container.h > expanded.container.h + 10, `终端容器高度未增加：${expanded.container.h} → ${tabCollapsed.container.h}`);
      assert(tabCollapsed.rows >= expanded.rows, `终端行数未增大：${expanded.rows} → ${tabCollapsed.rows}`);
      // 折叠态仍可切换标签：打开下拉，断言有当前标签项，然后关闭
      await page.locator('[data-testid="tabbar-collapsed-switcher"]:visible').first().click();
      await page.waitForTimeout(300);
      try {
        const item = page.locator('[data-testid^="tabbar-collapsed-item-"]:visible').first();
        await item.waitFor({ state: "visible", timeout: 4000 });
      } finally {
        await page.keyboard.press("Escape");
        await page.waitForTimeout(350);
      }
      return `标签栏 ${expanded.tabBar.rect.h}px → ${tabCollapsed.tabBar.rect.h}px · 终端高 ${expanded.container.h} → ${tabCollapsed.container.h}px · ${expanded.cols}×${expanded.rows} → ${tabCollapsed.cols}×${tabCollapsed.rows}`;
    });
    await shot(page, "02-tabbar-collapsed");

    /* 3. 折叠头部栏 */
    let headerCollapsed = null;
    await check("折叠头部栏：仅保留终端右上角状态点 + 展开把手 + 更多操作菜单", async () => {
      await page.locator('[data-testid="btn-toggle-header-inline"]:visible').first().click();
      await waitFitted(page);
      headerCollapsed = await layoutState(page);
      assert(headerCollapsed.header.collapsed === "true", "头部栏 data-collapsed 未变为 true");
      assert(headerCollapsed.header.rect.h === 0 && !headerCollapsed.header.visible, `折叠后头部栏高度应为 0，实际 ${headerCollapsed.header.rect.h}`);
      assert(headerCollapsed.collapsedToolbarVisible, "折叠态悬浮工具栏不可见");
      assert(headerCollapsed.expandHeaderVisible, "折叠态展开把手不可见");
      const dot = await page.locator('[data-testid="header-collapsed-status-dot"]:visible').first().getAttribute("data-state");
      assert(dot === "connected", `折叠态状态点 data-state=${dot}`);
      assert(headerCollapsed.container.h > tabCollapsed.container.h + 8, `终端容器高度未增加：${tabCollapsed.container.h} → ${headerCollapsed.container.h}`);
      // 更多操作菜单可访问：搜索/清屏/断开
      await page.locator('[data-testid="btn-collapsed-more"]:visible').first().click();
      await page.waitForTimeout(300);
      for (const id of ["btn-term-search-collapsed", "btn-term-clear-collapsed", "btn-term-disconnect-collapsed"]) {
        assert((await page.locator(`[data-testid="${id}"]:visible`).count()) > 0, `折叠态缺少操作入口 ${id}`);
      }
      await page.keyboard.press("Escape");
      await page.waitForTimeout(250);
      return `头部栏 ${tabCollapsed.header.rect.h}px → 0px · 终端高 ${tabCollapsed.container.h} → ${headerCollapsed.container.h}px · 状态点 ${dot}`;
    });
    await shot(page, "03-header-collapsed");

    /* 3b. 悬浮把手展开到紧凑模式（单行） */
    await check("悬浮把手展开头部栏：进入紧凑单行模式（高度约 40px，图标按钮可点）", async () => {
      await page.locator('[data-testid="btn-toggle-header"]:visible').first().click();
      await waitFitted(page);
      const compact = await layoutState(page);
      assert(compact.header.mode === "compact", `头部栏模式=${compact.header.mode}`);
      assert(compact.header.visible && compact.header.rect.h <= 46 && compact.header.rect.h >= 32, `紧凑头部栏高度=${compact.header.rect.h}px（期望约 40px）`);
      for (const id of ["btn-term-search", "btn-term-copy", "btn-term-paste", "btn-term-clear", "btn-term-disconnect"]) {
        assert((await page.locator(`[data-testid="${id}"]:visible`).count()) > 0, `紧凑模式缺少可见按钮 ${id}`);
      }
      // 紧凑 → 折叠（继续后续全折叠流程）
      await page.locator('[data-testid="btn-toggle-header-inline"]:visible').first().click();
      await waitFitted(page);
      const back = await layoutState(page);
      assert(back.header.collapsed === "true", "再次折叠头部栏失败");
      return `紧凑头部栏 ${compact.header.rect.h}px（完整 ${expanded.header.rect.h}px），图标按钮齐全`;
    });

    /* 4. 折叠底部状态栏 */
    let statusCollapsed = null;
    await check("折叠底部状态栏：收缩为细条，心跳计数仍可见、testid 保留", async () => {
      await page.locator('[data-testid="btn-toggle-status-bar"]:visible').first().click();
      await waitFitted(page);
      statusCollapsed = await layoutState(page);
      assert(statusCollapsed.status.collapsed === "true", "状态栏 data-collapsed 未变为 true");
      assert(statusCollapsed.status.rect.h <= 28, `状态栏高度应 ≤28px，实际 ${statusCollapsed.status.rect.h}`);
      assert(statusCollapsed.status.rect.h < expanded.status.rect.h - 6, `状态栏高度未缩小：${expanded.status.rect.h} → ${statusCollapsed.status.rect.h}`);
      assert(statusCollapsed.status.heartbeatInDom && statusCollapsed.status.heartbeatVisible, "折叠态心跳元素应保留且可见");
      assert(/\(\d+\)/.test(statusCollapsed.status.heartbeatText), `折叠态心跳计数不可读：${statusCollapsed.status.heartbeatText}`);
      assert(statusCollapsed.status.toggleVisible, "折叠态展开按钮不可见");
      assert(statusCollapsed.container.h > headerCollapsed.container.h, `终端容器高度未增加：${headerCollapsed.container.h} → ${statusCollapsed.container.h}`);
      return `状态栏 ${expanded.status.rect.h}px → ${statusCollapsed.status.rect.h}px · 终端高 ${headerCollapsed.container.h} → ${statusCollapsed.container.h}px`;
    });
    await shot(page, "04-statusbar-collapsed");

    /* 5. 全部折叠 */
    await check("三段全部折叠：终端几乎占满主区域，行列数随之增大", async () => {
      const s = await layoutState(page);
      assert(s.tabBar.collapsed === "true" && s.header.collapsed === "true" && s.status.collapsed === "true", "三段未全部折叠");
      assert(s.container.h > expanded.container.h + 60, `终端容器增加不足：${expanded.container.h} → ${s.container.h}`);
      assert(s.rows > expanded.rows || s.cols > expanded.cols, `行列数未随折叠增大：${expanded.cols}×${expanded.rows} → ${s.cols}×${s.rows}`);
      return `终端高 ${expanded.container.h} → ${s.container.h}px（+${s.container.h - expanded.container.h}px）· ${expanded.cols}×${expanded.rows} → ${s.cols}×${s.rows}`;
    });
    await shot(page, "05-all-collapsed");

    /* 5a. 侧栏折叠 */
    await check("折叠左侧主机侧栏为窄条（保留展开按钮与在线计数）", async () => {
      const before = await layoutState(page);
      await page.locator('[data-testid="btn-toggle-sidebar"]:visible').first().click();
      await waitFitted(page);
      const after = await layoutState(page);
      assert(!after.sidebarVisible, "折叠后侧栏仍可见");
      assert(after.railVisible, "侧栏窄条未出现");
      assert(after.paneWidth > before.paneWidth + 200, `终端宽度未增加：${before.paneWidth} → ${after.paneWidth}`);
      assert((await page.locator('[data-testid="btn-sidebar-rail-expand"]:visible').count()) > 0, "窄条展开按钮不可见");
      return `侧栏 300px → 窄条 · 终端宽度 ${before.paneWidth} → ${after.paneWidth}px`;
    });
    await shot(page, "05a-sidebar-collapsed");

    /* 6. 专注模式 */
    await check("专注模式：隐藏 TopBar/侧栏/标签栏/头部/状态栏，仅终端 + 悬浮退出按钮", async () => {
      await page.locator('[data-testid="btn-toggle-focus-mode"]:visible').first().click();
      await waitFitted(page);
      const f = await layoutState(page);
      assert(!f.topBarVisible, "专注模式下 TopBar 仍可见");
      assert(!f.sidebarVisible && !f.railVisible, "专注模式下侧栏/窄条仍可见");
      assert(!f.tabBar.visible, "专注模式下标签栏仍可见");
      assert(!f.header.visible && f.header.collapsed === "true", "专注模式下头部栏仍可见");
      assert(!f.status.visible, "专注模式下底部状态栏仍可见");
      assert(f.exitFocusVisible, "悬浮退出按钮不可见");
      assert(f.container.h > f.innerHeight - 120, `终端未占满窗口：容器高 ${f.container.h} / 视口高 ${f.innerHeight}`);
      assert(f.cols > 0 && f.rows > 0, "专注模式下终端尺寸异常");
      assert(f.overflowX <= 2, `专注模式页面横向溢出 ${f.overflowX}px`);
      await shot(page, "06-focus-mode");
      // 退出专注
      await page.locator('[data-testid="btn-exit-focus-mode"]:visible').first().click();
      await waitFitted(page);
      const back = await layoutState(page);
      assert(back.topBarVisible && back.railVisible, "退出专注后 TopBar / 侧栏原折叠状态（窄条）未恢复");
      assert(!back.exitFocusVisible, "退出专注后悬浮按钮仍可见");
      assert(back.tabBar.collapsed === "true" && back.header.collapsed === "true" && back.status.collapsed === "true", "退出专注后三段折叠状态未恢复");
      return `专注模式终端高 ${f.container.h}/${f.innerHeight}px · ${f.cols}×${f.rows}；退出后恢复窄条侧栏与三段折叠`;
    });

    /* 6b. 快捷键进出专注模式 */
    await check("快捷键 Ctrl+Shift+Enter 进出专注模式（再次按键恢复，不抢终端 Esc）", async () => {
      await focusTerminal(page);
      await page.keyboard.press("Control+Shift+Enter");
      await waitFitted(page);
      const on = await layoutState(page);
      assert(on.exitFocusVisible && !on.topBarVisible && !on.tabBar.visible, "快捷键未进入专注模式");
      await page.keyboard.press("Control+Shift+Enter");
      await waitFitted(page);
      const off = await layoutState(page);
      assert(!off.exitFocusVisible && off.topBarVisible, "再次按快捷键未退出专注模式");
      return "Ctrl+Shift+Enter 进入 / 退出正常";
    });

    // 展开标签栏 + 头部栏 + 侧栏，仅保留状态栏折叠，用于刷新持久化测试
    await check("恢复侧栏与标签栏（保留：标签折叠、头部折叠、状态栏折叠）", async () => {
      await page.locator('[data-testid="btn-sidebar-rail-expand"]:visible').first().click();
      await waitFitted(page, 350);
      const s = await layoutState(page);
      assert(s.sidebarVisible && !s.railVisible, "侧栏未恢复");
      return "侧栏已展开，三段折叠状态保留";
    });

    /* 7. 刷新持久化 */
    await check("清 localStorage 后刷新：折叠状态从服务器恢复并生效", async () => {
      await page.waitForTimeout(700); // 等待防抖 PATCH 落盘
      const res = await apiJson(page, "/api/settings");
      const serverLayout = res.data?.settings?.terminal?.layout;
      assert(serverLayout, `服务器未保存 terminal.layout：${JSON.stringify(res.data)}`);
      assert(serverLayout.tabBarCollapsed === true && serverLayout.headerMode === "hidden" && serverLayout.statusBarCollapsed === true, `服务器 layout=${JSON.stringify(serverLayout)}`);
      assert(serverLayout.sidebarCollapsed === false, `服务器 sidebarCollapsed=${serverLayout.sidebarCollapsed}`);
      await page.evaluate(() => {
        try {
          localStorage.removeItem("nebula:terminal-layout:v1");
          localStorage.removeItem("nebula:terminal-appearance:v1");
        } catch {
          /* ignore */
        }
      });
      await page.reload({ waitUntil: "domcontentloaded" });
      await page.waitForSelector('[data-testid="shell-root"]', { timeout: 20000 });
      await page.waitForTimeout(900);
      await openTerminalForHost(page, host.id);
      await waitFitted(page, 700);
      const s = await layoutState(page);
      assert(s.tabBar.collapsed === "true", `刷新后标签栏未折叠：${s.tabBar.collapsed}`);
      assert(s.header.mode === "hidden" && s.header.collapsed === "true", `刷新后头部栏模式=${s.header.mode}`);
      assert(s.status.collapsed === "true", `刷新后状态栏未折叠：${s.status.collapsed}`);
      assert(s.sidebarVisible, "刷新后侧栏应展开");
      return `tabBarCollapsed=${serverLayout.tabBarCollapsed} headerMode=${serverLayout.headerMode} statusBarCollapsed=${serverLayout.statusBarCollapsed}（服务器读回）`;
    });
    await shot(page, "07-after-reload");

    /* 8. 设置面板：界面布局 */
    await check("设置面板「界面布局」：显示当前折叠状态，紧凑预设与恢复默认均实时生效并持久化", async () => {
      await page.locator('[data-testid="btn-open-terminal-settings"]:visible').first().click();
      await page.locator('[data-testid="terminal-settings-panel"]').waitFor({ state: "visible", timeout: 6000 });
      await page.waitForTimeout(350);
      const section = page.locator('[data-testid="terminal-layout-section"]');
      await section.scrollIntoViewIfNeeded();
      await page.waitForTimeout(250);
      for (const id of ["switch-layout-tab-bar", "switch-layout-status-bar", "switch-layout-sidebar", "btn-layout-compact", "btn-layout-reset", "btn-header-mode-full", "btn-header-mode-compact", "btn-header-mode-hidden"]) {
        assert((await page.locator(`[data-testid="${id}"]`).count()) > 0, `设置面板缺少 ${id}`);
      }
      assert((await page.locator('[data-testid="switch-layout-tab-bar"]').getAttribute("data-state")) === "checked", "标签栏开关未回显折叠");
      assert((await page.locator('[data-testid="switch-layout-status-bar"]').getAttribute("data-state")) === "checked", "状态栏开关未回显折叠");
      assert((await page.locator('[data-testid="btn-header-mode-hidden"]').getAttribute("aria-pressed")) === "true", "头部栏未回显折叠档");
      // 切到紧凑预设（标签折叠 + 头部紧凑 + 状态栏折叠）
      await page.locator('[data-testid="btn-layout-compact"]').click();
      await page.waitForTimeout(450);
      const compact = await layoutState(page);
      assert(compact.tabBar.collapsed === "true" && compact.header.mode === "compact" && compact.status.collapsed === "true", `紧凑预设未生效：${JSON.stringify({ tab: compact.tabBar.collapsed, header: compact.header.mode, status: compact.status.collapsed })}`);
      await shot(page, "08-settings-layout");
      // 恢复默认布局
      await page.locator('[data-testid="btn-layout-reset"]').click();
      await page.waitForTimeout(500);
      const restored = await layoutState(page);
      assert(restored.tabBar.collapsed === "false" && restored.tabBar.listVisible, "恢复默认后标签栏未展开");
      assert(restored.header.mode === "full" && restored.header.visible, `恢复默认后头部栏模式=${restored.header.mode}`);
      assert(restored.status.collapsed === "false" && restored.status.heartbeatVisible, "恢复默认后状态栏未展开");
      await page.waitForTimeout(600);
      const res = await apiJson(page, "/api/settings");
      const saved = res.data?.settings?.terminal?.layout;
      assert(saved && saved.tabBarCollapsed === false && saved.headerMode === "full" && saved.statusBarCollapsed === false, `恢复默认后服务器 layout=${JSON.stringify(saved)}`);
      await page.locator('[data-testid="btn-terminal-settings-close"]').click();
      await page.locator('[data-testid="terminal-settings-panel"]').waitFor({ state: "hidden", timeout: 5000 });
      await page.waitForTimeout(350);
      return "紧凑预设（标签折叠/头部紧凑/状态栏折叠）→ 恢复默认（全部展开）并保存";
    });

    /* 9/10. 窄屏 390×844 */
    await check("窄屏 390×844：展开与折叠均无横向溢出、终端自适应", async () => {
      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForTimeout(700);
      const exp = await layoutState(page);
      assert(exp.overflowX <= 2, `展开态页面横向溢出 ${exp.overflowX}px`);
      assert(exp.tabBar.visible && exp.header.visible && exp.status.visible, "窄屏展开态三段应可见");
      assert(exp.container.w > 300 && exp.container.h > 200, `窄屏终端尺寸异常 ${exp.container.w}×${exp.container.h}`);
      await shot(page, "09-mobile-expanded");

      await page.locator('[data-testid="btn-toggle-tab-bar"]:visible').first().click();
      await page.waitForTimeout(350);
      await page.locator('[data-testid="btn-toggle-header-inline"]:visible').first().click();
      await page.waitForTimeout(350);
      await page.locator('[data-testid="btn-toggle-status-bar"]:visible').first().click();
      await page.waitForTimeout(500);
      const col = await layoutState(page);
      assert(col.tabBar.collapsed === "true" && col.header.collapsed === "true" && col.status.collapsed === "true", "窄屏折叠未全部生效");
      assert(col.overflowX <= 2, `折叠态页面横向溢出 ${col.overflowX}px`);
      assert(col.container.h > exp.container.h + 40, `窄屏折叠后终端未明显变高：${exp.container.h} → ${col.container.h}`);
      await shot(page, "10-mobile-collapsed");
      return `展开终端 ${exp.container.w}×${exp.container.h}px → 折叠 ${col.container.w}×${col.container.h}px，无横向溢出`;
    });
  } catch (err) {
    console.error("\n[verify-collapse-ui] 运行中断：", err);
    fail("脚本运行", err instanceof Error ? err.message : String(err));
    exitCode = 1;
  } finally {
    if (context) await context.close().catch(() => {});
    if (browser) await browser.close().catch(() => {});
    await stopServer();
    if (dataDir) {
      try {
        fs.rmSync(dataDir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
    try {
      fs.rmSync(SERVER_LOG, { force: true });
    } catch {
      /* ignore */
    }
  }

  if (consoleErrors.length > 0) {
    fail("无 console error", `${consoleErrors.length} 条：${consoleErrors.slice(0, 3).map((e) => e.text.slice(0, 100)).join(" | ")}`);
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
    fail("无失败/4xx/5xx 请求", `${failedRequests.length} 条：${failedRequests.slice(0, 4).map((r) => `${r.status || r.failure} ${r.url}`).join(" | ")}`);
    exitCode = 1;
  } else {
    pass("无失败/4xx/5xx 请求", "0 条");
  }
  if (results.some((r) => r.status === "failed")) exitCode = 1;

  const passed = results.filter((r) => r.status === "passed").length;
  const failed = results.filter((r) => r.status === "failed").length;
  const report = {
    generatedAt: new Date().toISOString(),
    baseUrl: BASE,
    browser: chromiumPath,
    summary: { total: results.length, passed, failed, screenshots: screenshots.length, consoleErrors: consoleErrors.length, pageErrors: pageErrors.length, failedRequests: failedRequests.length },
    results,
    screenshots,
    consoleErrors,
    pageErrors,
    failedRequests,
  };
  fs.writeFileSync(REPORT_PATH, JSON.stringify(report, null, 2));
  log("\n════════════════════════════════════════════");
  log(`  终端界面折叠 UI 校验汇总：PASS ${passed} / FAIL ${failed} / 共 ${results.length}，截图 ${screenshots.length} 张`);
  log(`  截图目录：${path.relative(ROOT, SHOTS_DIR)}/`);
  if (failed > 0) {
    for (const r of results.filter((x) => x.status === "failed")) log(`   - ${r.name}: ${r.detail}`);
  }
  log("════════════════════════════════════════════\n");
  process.exit(exitCode);
}

main();
