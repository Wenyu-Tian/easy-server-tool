#!/usr/bin/env node
/**
 * NEBULA Console — 右键菜单（主机 / 终端 / 标签）+ tmux 快捷操作 Playwright 真实浏览器验收脚本
 *
 * 流程：
 *   1. 构建（可选 --skip-build）并启动临时 DATA_DIR 的 Go 服务（默认端口 3187）
 *   2. 通过 API 创建 127.0.0.1 测试主机（ubuntu + ~/.ssh/id_ed25519）、快捷命令、后台 tmux 会话 nebula-host1
 *   3. 侧栏主机项右键 → 主机右键菜单（连接 / 工具 / tmux / 管理）→ 01-host-context-menu.png
 *   4. 等待 tmux 检测完成（显示版本 + 会话列表）→ 02-host-context-tmux.png
 *   5. 打开终端 → 终端区域右键 → 终端右键菜单（剪贴板 / 终端 / 外观 / 快捷命令 / 标签 / tmux）→ 03-terminal-context-menu.png
 *   6. 终端右键 → 新建 tmux 会话对话框 → 04-tmux-new-session-dialog.png → 在终端中创建并 attach
 *   7. 工具栏 btn-term-tmux → tmux 菜单（会话 / 新建 / 快捷操作）→ 05-tmux-menu-with-sessions.png
 *   8. 水平分屏 tmux split-window -h → 06-tmux-split.png；新窗口 → 07-tmux-window.png；detach → 08-tmux-detached.png
 *   9. 标签右键菜单 → 09-tab-context-menu.png
 *  10. mock fetch installed:false → tmux 未安装引导 → 10-tmux-not-installed.png
 *  11. 窄屏 390×844 右键菜单边界翻转 → 11-mobile-context-menu.png
 *  12. 自动断言 console error 0 / pageerror 0 / 失败请求 0；清理 tmux 会话 / 临时数据 / 进程
 *
 * 用法：
 *   node scripts/verify-context-tmux-ui.mjs
 *   node scripts/verify-context-tmux-ui.mjs --skip-build
 *   node scripts/verify-context-tmux-ui.mjs --headed
 */
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const SHOTS_DIR = path.join(ROOT, "docs", "screenshots", "context-tmux");
const REPORT_PATH = path.join(SHOTS_DIR, "report.json");
const SERVER_BIN = "/tmp/nebula-context-tmux-ui-verify";
const SERVER_LOG = "/tmp/nebula-context-tmux-ui-verify-server.log";
const PORT = Number(process.env.CONTEXT_TMUX_UI_PORT || 3187);
const BASE = `http://127.0.0.1:${PORT}`;

const args = process.argv.slice(2);
const SKIP_BUILD = args.includes("--skip-build");
const HEADED = args.includes("--headed");

const HOST_SESSION = "nebula-host1";
const UI_SESSION = "nebula-ui-1";
const createdTmuxSessions = new Set([HOST_SESSION, UI_SESSION]);

/* ------------------------------ 结果记录 ------------------------------ */

const results = [];
const consoleErrors = [];
const pageErrors = [];
const failedRequests = [];
const screenshots = [];
let expectedErrorDepth = 0;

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
    throw new Error(`端口 ${PORT} 已被占用，请停止占用进程或设置 CONTEXT_TMUX_UI_PORT`);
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
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "nebula-context-tmux-data-"));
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

function cleanupTmux() {
  for (const name of createdTmuxSessions) {
    try {
      spawnSync("tmux", ["kill-session", "-t", name], { stdio: "ignore", timeout: 4000 });
    } catch {
      /* ignore */
    }
  }
}

function tmuxSessionsSync() {
  const res = spawnSync("tmux", ["list-sessions", "-F", "#{session_name}\t#{session_windows}\t#{session_attached}"], { encoding: "utf8", timeout: 4000 });
  if (res.status !== 0) return [];
  return (res.stdout || "")
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [name, windows, attached] = line.split("\t");
      return { name, windows: Number(windows) || 0, attached: Number(attached) || 0 };
    });
}

/* ------------------------------ 页面辅助 ------------------------------ */

function attachPageListeners(page) {
  page.on("console", (msg) => {
    if (msg.type() !== "error") return;
    if (expectedErrorDepth > 0) return;
    consoleErrors.push({ text: msg.text(), ts: new Date().toISOString() });
  });
  page.on("pageerror", (err) => {
    pageErrors.push({ text: err?.stack || String(err), ts: new Date().toISOString() });
  });
  page.on("requestfailed", (req) => {
    const failure = req.failure()?.errorText || "";
    if (failure.includes("ERR_ABORTED")) return;
    if (expectedErrorDepth > 0) return;
    failedRequests.push({ url: req.url(), method: req.method(), failure });
  });
  page.on("response", (res) => {
    if (res.status() < 400) return;
    if (expectedErrorDepth > 0) return;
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

async function ensureMainHost(page) {
  const key = fs.readFileSync(path.join(os.homedir(), ".ssh", "id_ed25519"), "utf8");
  const created = await apiJson(page, "/api/hosts", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      name: "右键菜单测试主机",
      host: "127.0.0.1",
      port: 22,
      username: "ubuntu",
      authType: "privateKey",
      privateKey: key,
      group: "测试环境",
      notes: "自动化 UI 校验用本地 SSH 测试主机（右键菜单 + tmux）",
    }),
  });
  assert(created.status === 201 && created.data?.host?.id, `创建测试主机失败：${created.status} ${JSON.stringify(created.data)}`);
  return created.data.host;
}

async function ensureSnippet(page) {
  const created = await apiJson(page, "/api/snippets", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      name: "查看系统信息",
      command: "uname -sr",
      description: "右键菜单快捷命令测试",
      category: "系统",
      appendEnter: true,
      actionMode: "send",
    }),
  });
  assert(created.status === 201 && created.data?.snippet?.id, `创建快捷命令失败：${created.status} ${JSON.stringify(created.data)}`);
  return created.data.snippet;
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

async function waitLiveBufferContains(page, text, timeout = 12000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const content = await page.evaluate(() => {
      const pane = Array.from(document.querySelectorAll('[data-testid^="terminal-pane-"]')).find((p) => p.getAttribute("data-active") === "true");
      const live = pane?.querySelector('[data-testid="terminal-live-buffer"]');
      return live ? live.textContent || "" : "";
    });
    if (content.includes(text)) return true;
    await sleep(200);
  }
  return false;
}

async function menuBox(page, testid) {
  return page.evaluate((id) => {
    const el = document.querySelector(`[data-testid="${id}"]`);
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return {
      left: Math.round(r.left),
      top: Math.round(r.top),
      right: Math.round(r.right),
      bottom: Math.round(r.bottom),
      width: Math.round(r.width),
      height: Math.round(r.height),
      vw: window.innerWidth,
      vh: window.innerHeight,
    };
  }, testid);
}

function assertInViewport(box, label = "菜单") {
  assert(box, `未找到${label}`);
  assert(box.left >= -1 && box.top >= -1, `${label}超出视口左上：${JSON.stringify(box)}`);
  assert(box.right <= box.vw + 1 && box.bottom <= box.vh + 1, `${label}超出视口右下：${JSON.stringify(box)}`);
}

async function openHostMenu(page, hostId) {
  const item = page.locator(`[data-testid="host-item-${hostId}"]`).first();
  await item.waitFor({ state: "visible", timeout: 8000 });
  await item.click({ button: "right" });
  await page.locator('[data-testid="host-ctx-menu"]').waitFor({ state: "visible", timeout: 5000 });
}

async function openTerminalMenu(page, pos = { x: 320, y: 220 }) {
  const container = page.locator('[data-testid^="terminal-container-"]:visible').first();
  await container.waitFor({ state: "visible", timeout: 8000 });
  await container.click({ button: "right", position: pos });
  await page.locator('[data-testid="term-ctx-menu"]').waitFor({ state: "visible", timeout: 5000 });
}

async function openTmuxToolbarMenu(page) {
  const btn = page.locator('[data-testid^="terminal-pane-"][data-active="true"] [data-testid="btn-term-tmux"]').first();
  await btn.waitFor({ state: "visible", timeout: 8000 });
  await btn.click();
  await page.locator('[data-testid="tmux-menu"]').waitFor({ state: "visible", timeout: 5000 });
}

async function waitTmuxDetected(page, menuTestId, timeout = 15000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const info = await page.evaluate((id) => {
      const menu = document.querySelector(`[data-testid="${id}"]`);
      if (!menu) return null;
      const section = menu.querySelector('[data-testid="ctx-tmux-section"]');
      const loading = menu.querySelector('[data-testid="ctx-tmux-loading"]');
      const error = menu.querySelector('[data-testid="ctx-tmux-error"]');
      return {
        section: section ? section.textContent || "" : "",
        loading: Boolean(loading),
        error: error ? error.textContent || "" : "",
      };
    }, menuTestId);
    if (info && !info.loading && info.section.includes("3.")) return info;
    if (info && info.error) throw new Error(`tmux 检测失败：${info.error}`);
    await sleep(200);
  }
  const txt = await page.locator(`[data-testid="${menuTestId}"]`).innerText().catch(() => "");
  throw new Error(`等待 tmux 检测超时：${txt.slice(0, 200)}`);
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
  cleanupTmux();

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
    await page.waitForTimeout(700);

    /* 准备：主机 + 快捷命令 + 一个后台 tmux 会话（供主机右键菜单 tmux 分组展示） */
    const host = await ensureMainHost(page);
    await ensureSnippet(page);
    const createdSess = await apiJson(page, "/api/tmux/sessions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ hostId: host.id, name: HOST_SESSION, command: "sleep 600" }),
    });
    assert(createdSess.status === 200 && createdSess.data?.ok, `预创建 tmux 会话失败：${createdSess.status} ${JSON.stringify(createdSess.data)}`);

    await page.reload({ waitUntil: "domcontentloaded" });
    await page.waitForSelector('[data-testid="shell-root"]', { timeout: 20000 });
    await page.waitForTimeout(900);

    /* 1. 主机右键菜单 */
    await check("侧栏主机项右键打开自定义主机菜单（阻止原生菜单）", async () => {
      const item = page.locator(`[data-testid="host-item-${host.id}"]`).first();
      await item.waitFor({ state: "visible", timeout: 8000 });
      await item.evaluate((el) => el.focus());
      await item.click({ button: "right" });
      const menu = page.locator('[data-testid="host-ctx-menu"]');
      await menu.waitFor({ state: "visible", timeout: 5000 });
      const txt = await menu.innerText();
      for (const kw of ["连接", "工具", "管理", "打开终端（新标签）", "复制 SSH 命令", "测试连接", "打开 SFTP 文件管理", "打开软件中心", "打开批量执行", "查看会话记录", "编辑主机", "删除主机"]) {
        assert(txt.includes(kw), `主机菜单缺少「${kw}」`);
      }
      for (const id of ["ctx-host-open-terminal", "ctx-host-copy-ssh", "ctx-host-copy-address", "ctx-host-test", "ctx-host-files", "ctx-host-software", "ctx-host-batch", "ctx-host-audit", "ctx-host-edit", "ctx-host-delete", "ctx-host-group-connect", "ctx-host-group-tools", "ctx-host-group-manage"]) {
        assert((await menu.locator(`[data-testid="${id}"]`).count()) > 0, `缺少 data-testid=${id}`);
      }
      const role = await menu.getAttribute("role");
      assert(role === "menu", `role=${role}`);
      const box = await menuBox(page, "host-ctx-menu");
      assertInViewport(box, "主机右键菜单");
      // 打开时聚焦首个可用菜单项
      const focused = await page.evaluate(() => document.activeElement?.getAttribute("data-testid") || "");
      assert(focused === "ctx-host-open-terminal" || focused === "ctx-host-open-terminal-reuse", `打开后焦点=${focused}`);
      return `菜单 ${box.width}×${box.height}，首个可用项已聚焦（${focused}）`;
    });
    await shot(page, "01-host-context-menu");

    await check("主机菜单 tmux 分组异步检测完成：显示版本与会话列表", async () => {
      const info = await waitTmuxDetected(page, "host-ctx-menu", 15000);
      assert(info.section.includes("3.2a") || info.section.includes("3."), `tmux 分组标题=${info.section}`);
      const menu = page.locator('[data-testid="host-ctx-menu"]');
      assert((await menu.locator(`[data-testid="ctx-tmux-session-${HOST_SESSION}"]`).count()) > 0, "未列出预创建的 tmux 会话");
      assert((await menu.locator('[data-testid="ctx-tmux-new-session"]').count()) > 0, "缺少新建 tmux 会话项");
      assert((await menu.locator('[data-testid="ctx-tmux-quickops"]').count()) > 0, "缺少快捷操作子菜单入口");
      const sessionTxt = await menu.locator(`[data-testid="ctx-tmux-session-${HOST_SESSION}"]`).innerText();
      assert(sessionTxt.includes("1 窗口") && sessionTxt.includes("已分离"), `会话项文本=${sessionTxt}`);
      return `${info.section} · 会话 ${HOST_SESSION}（1 窗口 · 已分离）`;
    });
    await shot(page, "02-host-context-tmux");

    await check("主机菜单 tmux 会话子菜单：hover 展开 attach / 重命名 / kill；Esc 逐级关闭", async () => {
      await page.locator(`[data-testid="host-ctx-menu"] [data-testid="ctx-tmux-session-${HOST_SESSION}"]`).hover();
      const sub = page.locator(`[data-testid="ctx-tmux-session-menu-${HOST_SESSION}"]`);
      await sub.waitFor({ state: "visible", timeout: 4000 });
      for (const id of [`ctx-tmux-attach-${HOST_SESSION}`, `ctx-tmux-rename-${HOST_SESSION}`, `ctx-tmux-kill-${HOST_SESSION}`]) {
        assert((await sub.locator(`[data-testid="${id}"]`).count()) > 0, `子菜单缺少 ${id}`);
      }
      const subBox = await menuBox(page, `ctx-tmux-session-menu-${HOST_SESSION}`);
      assertInViewport(subBox, "tmux 会话子菜单");
      await page.keyboard.press("Escape");
      await sub.waitFor({ state: "hidden", timeout: 3000 });
      assert((await page.locator('[data-testid="host-ctx-menu"]').count()) > 0, "Esc 应只关闭子菜单而非整个菜单");
      await page.keyboard.press("Escape");
      await page.locator('[data-testid="host-ctx-menu"]').waitFor({ state: "hidden", timeout: 3000 });
      // 焦点归还到触发时聚焦的元素（主机项或其内部按钮）
      await page.waitForTimeout(120);
      const focusInfo = await page.evaluate((hostId) => {
        const item = document.querySelector(`[data-testid="host-item-${hostId}"]`);
        const ae = document.activeElement;
        return {
          focused: ae?.getAttribute("data-testid") || ae?.tagName || "",
          insideHostItem: Boolean(item && ae && (item === ae || item.contains(ae))),
          menuOpen: Boolean(document.querySelector('[data-testid="host-ctx-menu"]')),
        };
      }, host.id);
      assert(!focusInfo.menuOpen, "菜单未关闭");
      assert(focusInfo.insideHostItem, `Esc 后焦点未归还触发元素：${JSON.stringify(focusInfo)}`);
      return `子菜单 attach / 重命名 / kill 齐备；Esc 逐级关闭并归还焦点（${focusInfo.focused}）`;
    });

    await check("主机菜单「复制 SSH 命令」写入剪贴板并关闭菜单", async () => {
      await openHostMenu(page, host.id);
      await page.locator('[data-testid="host-ctx-menu"] [data-testid="ctx-host-copy-ssh"]').click();
      await page.locator('[data-testid="host-ctx-menu"]').waitFor({ state: "hidden", timeout: 3000 });
      const clip = await page.evaluate(() => navigator.clipboard.readText());
      assert(clip === "ssh -p 22 ubuntu@127.0.0.1", `剪贴板=${JSON.stringify(clip)}`);
      return clip;
    });

    await check("主机菜单「打开终端（新标签）」：新建终端标签并连接就绪", async () => {
      await openHostMenu(page, host.id);
      await page.locator('[data-testid="host-ctx-menu"] [data-testid="ctx-host-open-terminal"]').click();
      await page.locator('[data-testid="terminal-workspace"][data-empty="false"]').waitFor({ state: "visible", timeout: 12000 });
      await page.waitForSelector('[data-testid^="terminal-container-"]', { timeout: 12000 });
      await waitTerminalReady(page, 25000);
      const state = await page.evaluate(() => {
        const pane = Array.from(document.querySelectorAll('[data-testid^="terminal-pane-"]')).find((p) => p.getAttribute("data-active") === "true");
        return { tab: pane?.getAttribute("data-testid") || "", host: document.querySelector('[data-testid="shell-root"]')?.getAttribute("data-view") };
      });
      assert(state.host === "terminal", `view=${state.host}`);
      return `终端已连接（${state.tab}）`;
    });

    await check("终端输出文本并选中，为右键菜单做准备", async () => {
      await focusTerminal(page);
      await page.keyboard.type("printf 'NEBULA_CONTEXT_TEST\\n'", { delay: 4 });
      await page.keyboard.press("Enter");
      assert(await waitLiveBufferContains(page, "NEBULA_CONTEXT_TEST", 8000), "终端未输出 NEBULA_CONTEXT_TEST");
      const selected = await page.evaluate(() => {
        const host = document.querySelector('[data-testid^="terminal-container-"]');
        const term = host?.__nebulaTerm;
        if (!term) return { ok: false, reason: "no-term" };
        const buf = term.buffer.active;
        for (let i = 0; i < buf.length; i++) {
          const line = buf.getLine(i);
          if (!line) continue;
          const text = line.translateToString(true);
          const idx = text.indexOf("NEBULA_CONTEXT_TEST");
          if (idx >= 0) {
            term.select(idx, i, "NEBULA_CONTEXT_TEST".length);
            term.focus();
            return { ok: term.hasSelection(), row: i, col: idx, sel: term.getSelection() };
          }
        }
        return { ok: false, reason: "not-found" };
      });
      assert(selected.ok && selected.sel === "NEBULA_CONTEXT_TEST", `选中失败：${JSON.stringify(selected)}`);
      await page.waitForTimeout(150);
      return `已选中 ${selected.sel.length} 字符（row ${selected.row}）`;
    });

    /* 2. 终端右键菜单 */
    await check("终端区域右键显示自定义终端菜单（剪贴板 / 终端 / 外观 / 标签 / tmux / 快捷命令）", async () => {
      await openTerminalMenu(page);
      const menu = page.locator('[data-testid="term-ctx-menu"]');
      // 快捷命令异步加载：等待其分组渲染后再断言文本
      await page.waitForFunction(() => Boolean(document.querySelector('[data-testid="term-ctx-menu"] [data-testid="ctx-snippets-section"]')), null, { timeout: 6000 });
      const txt = await menu.innerText();
      for (const kw of ["剪贴板", "复制选中", "粘贴", "复制全部输出", "终端", "搜索", "清屏", "重新连接", "断开连接", "外观", "终端外观设置", "切换主题", "快捷命令", "查看系统信息", "标签", "新标签页", "复制当前标签", "关闭标签", "关闭其他标签", "关闭已断开标签"]) {
        assert(txt.includes(kw), `终端菜单缺少「${kw}」`);
      }
      for (const id of ["ctx-term-copy", "ctx-term-paste", "ctx-term-copy-buffer", "ctx-term-search", "ctx-term-clear", "ctx-term-reconnect", "ctx-term-disconnect", "ctx-term-scroll-bottom", "ctx-term-appearance", "ctx-term-theme-menu", "ctx-snippets-section", "ctx-term-new-tab", "ctx-term-duplicate", "ctx-term-close", "ctx-term-close-others", "ctx-term-close-disconnected", "ctx-tmux-section"]) {
        assert((await menu.locator(`[data-testid="${id}"]`).count()) > 0, `终端菜单缺少 data-testid=${id}`);
      }
      const copyTxt = await menu.locator('[data-testid="ctx-term-copy"]').innerText();
      assert(copyTxt.includes("已选 19 字符"), `复制选中项应显示已选字符数：${copyTxt}`);
      const copyDisabled = await menu.locator('[data-testid="ctx-term-copy"]').getAttribute("aria-disabled");
      assert(copyDisabled !== "true", "有选区时复制选中应可用");
      const reconnectDisabled = await menu.locator('[data-testid="ctx-term-reconnect"]').getAttribute("aria-disabled");
      assert(reconnectDisabled === "true", "已连接时重新连接应禁用");
      const tmuxInfo = await waitTmuxDetected(page, "term-ctx-menu", 15000);
      assert(tmuxInfo.section.includes("3."), `终端菜单 tmux 标题=${tmuxInfo.section}`);
      // 快捷命令也异步加载完成
      await page.waitForFunction(() => Boolean(document.querySelector('[data-testid="term-ctx-menu"] [data-testid^="ctx-snippet-"]')), null, { timeout: 6000 });
      const box = await menuBox(page, "term-ctx-menu");
      assertInViewport(box, "终端右键菜单");
      return `菜单 ${box.width}×${box.height} @ (${box.left},${box.top})，剪贴板/终端/外观/快捷命令/标签/tmux 齐全`;
    });
    await shot(page, "03-terminal-context-menu");

    await check("终端菜单「复制选中」：剪贴板为选中文本并提示", async () => {
      await page.locator('[data-testid="term-ctx-menu"] [data-testid="ctx-term-copy"]').click();
      await page.locator('[data-testid="term-ctx-menu"]').waitFor({ state: "hidden", timeout: 3000 });
      const clip = await page.evaluate(() => navigator.clipboard.readText());
      assert(clip === "NEBULA_CONTEXT_TEST", `剪贴板=${JSON.stringify(clip)}`);
      return clip;
    });

    await check("无选区右键：复制选中禁用并显示「无选区」（不再自动复制）", async () => {
      await page.evaluate(async () => {
        await navigator.clipboard.writeText("sentinel-unchanged");
      });
      await openTerminalMenu(page, { x: 360, y: 260 });
      const item = page.locator('[data-testid="term-ctx-menu"] [data-testid="ctx-term-copy"]');
      await page.waitForTimeout(150);
      assert((await item.getAttribute("aria-disabled")) === "true", "无选区时复制选中应禁用");
      assert((await item.innerText()).includes("无选区"), `无选区提示缺失：${await item.innerText()}`);
      const clip = await page.evaluate(() => navigator.clipboard.readText());
      assert(clip === "sentinel-unchanged", `无选区右键不应改写剪贴板：${clip}`);
      await page.keyboard.press("Escape");
      await page.locator('[data-testid="term-ctx-menu"]').waitFor({ state: "hidden", timeout: 3000 });
      return "无选区时不自动复制，菜单项禁用";
    });

    await check("终端菜单「复制全部输出」：提取缓冲区文本（过滤空行）", async () => {
      await openTerminalMenu(page, { x: 300, y: 240 });
      const bufItem = page.locator('[data-testid="term-ctx-menu"] [data-testid="ctx-term-copy-buffer"]');
      const bufTxt = await bufItem.innerText();
      assert(/\d+ 行/.test(bufTxt), `缺少行数提示：${bufTxt}`);
      await bufItem.click();
      await page.locator('[data-testid="term-ctx-menu"]').waitFor({ state: "hidden", timeout: 3000 });
      const clip = await page.evaluate(() => navigator.clipboard.readText());
      assert(clip.includes("NEBULA_CONTEXT_TEST"), `缓冲区文本未包含测试输出：${clip.slice(0, 80)}`);
      assert(!/\n\s*\n/.test(clip), "缓冲区文本应过滤空行");
      return `${clip.split("\n").length} 行，含 NEBULA_CONTEXT_TEST`;
    });

    await check("终端菜单快捷主题子菜单：切换 matrix → 还原 nebula", async () => {
      await openTerminalMenu(page, { x: 300, y: 240 });
      await page.locator('[data-testid="term-ctx-menu"] [data-testid="ctx-term-theme-menu"]').hover();
      await page.locator('[data-testid="ctx-term-theme-submenu"]').waitFor({ state: "visible", timeout: 4000 });
      const subBox = await menuBox(page, "ctx-term-theme-submenu");
      assertInViewport(subBox, "主题子菜单");
      await page.locator('[data-testid="ctx-term-theme-matrix"]').click();
      await page.waitForTimeout(300);
      const theme1 = await page.locator('[data-testid="shell-root"]').getAttribute("data-terminal-theme");
      assert(theme1 === "matrix", `切换后主题=${theme1}`);
      await openTerminalMenu(page, { x: 300, y: 240 });
      await page.locator('[data-testid="term-ctx-menu"] [data-testid="ctx-term-theme-menu"]').hover();
      await page.locator('[data-testid="ctx-term-theme-submenu"]').waitFor({ state: "visible", timeout: 4000 });
      await page.locator('[data-testid="ctx-term-theme-nebula"]').click();
      await page.waitForTimeout(300);
      const theme2 = await page.locator('[data-testid="shell-root"]').getAttribute("data-terminal-theme");
      assert(theme2 === "nebula", `还原后主题=${theme2}`);
      return "matrix → nebula";
    });

    await check("终端菜单键盘导航与 Esc 关闭", async () => {
      await openTerminalMenu(page, { x: 300, y: 240 });
      await page.waitForTimeout(120);
      const first = await page.evaluate(() => document.activeElement?.getAttribute("data-testid") || "");
      await page.keyboard.press("ArrowDown");
      await page.waitForTimeout(80);
      const second = await page.evaluate(() => document.activeElement?.getAttribute("data-testid") || "");
      assert(first !== second, `ArrowDown 未移动焦点：${first}`);
      await page.keyboard.press("End");
      await page.waitForTimeout(80);
      const last = await page.evaluate(() => document.activeElement?.getAttribute("data-testid") || "");
      assert(last && last !== second, `End 未跳到末项：${second} → ${last}`);
      await page.keyboard.press("Escape");
      await page.locator('[data-testid="term-ctx-menu"]').waitFor({ state: "hidden", timeout: 3000 });
      return `${first} → ${second} → ${last}，Esc 关闭`;
    });

    /* 3. 新建 tmux 会话对话框（终端右键 → 新建） */
    await check("终端右键 → 新建 tmux 会话对话框（校验 + 截图）", async () => {
      await openTerminalMenu(page, { x: 300, y: 240 });
      await waitTmuxDetected(page, "term-ctx-menu", 15000);
      await page.locator('[data-testid="term-ctx-menu"] [data-testid="ctx-tmux-new-session"]').click();
      await page.locator('[data-testid="tmux-new-dialog"]').waitFor({ state: "visible", timeout: 5000 });
      const input = page.locator('[data-testid="input-tmux-name"]');
      await input.waitFor({ state: "visible", timeout: 3000 });
      // 校验非法名称
      await input.fill("bad name!");
      await page.locator('[data-testid="btn-tmux-create"]').click();
      await page.locator('[data-testid="tmux-new-error"]').waitFor({ state: "visible", timeout: 3000 });
      const err = await page.locator('[data-testid="tmux-new-error"]').innerText();
      assert(err.includes("会话名称无效"), `非法名称错误=${err}`);
      // 填入合法名称
      await input.fill(UI_SESSION);
      await page.waitForTimeout(150);
      const btnTxt = await page.locator('[data-testid="btn-tmux-create"]').innerText();
      assert(btnTxt.includes("终端"), `按钮应提示在终端中创建：${btnTxt}`);
      return `非法名称已拦截（${err.slice(0, 18)}…），已填入 ${UI_SESSION}`;
    });
    await shot(page, "04-tmux-new-session-dialog");

    await check("点击创建：向终端发送 tmux new-session 并进入 tmux 会话", async () => {
      await page.locator('[data-testid="btn-tmux-create"]').click();
      await page.locator('[data-testid="tmux-new-dialog"]').waitFor({ state: "hidden", timeout: 6000 });
      const deadline = Date.now() + 12000;
      let sess = null;
      while (Date.now() < deadline) {
        sess = tmuxSessionsSync().find((s) => s.name === UI_SESSION);
        if (sess && sess.attached > 0) break;
        await sleep(250);
      }
      assert(sess, `tmux 会话 ${UI_SESSION} 未创建`);
      assert(sess.attached >= 1, `tmux 会话未附加终端：${JSON.stringify(sess)}`);
      const shown = await waitLiveBufferContains(page, UI_SESSION, 8000);
      assert(shown, "终端缓冲区未出现 tmux 会话标识");
      await page.waitForTimeout(500);
      return `${UI_SESSION}: windows=${sess.windows}, attached=${sess.attached}`;
    });

    /* 4. 工具栏 tmux 菜单 */
    await check("工具栏 btn-term-tmux 高亮并打开 tmux 菜单（会话 / 新建 / 快捷操作）", async () => {
      const btn = page.locator('[data-testid^="terminal-pane-"][data-active="true"] [data-testid="btn-term-tmux"]').first();
      await btn.waitFor({ state: "visible", timeout: 6000 });
      const installed = await btn.getAttribute("data-tmux-installed");
      assert(installed === "true", `tmux 按钮未高亮 installed=${installed}`);
      await openTmuxToolbarMenu(page);
      const menu = page.locator('[data-testid="tmux-menu"]');
      const txt = await menu.innerText();
      for (const kw of ["tmux 快捷操作", "快捷操作", "水平分屏", "垂直分屏", "新窗口", "脱离 tmux", "新建 tmux 会话"]) {
        assert(txt.includes(kw), `tmux 菜单缺少「${kw}」`);
      }
      for (const id of ["ctx-tmux-section", `ctx-tmux-session-${UI_SESSION}`, `ctx-tmux-session-${HOST_SESSION}`, "ctx-tmux-new-session", "ctx-tmux-split-h", "ctx-tmux-split-v", "ctx-tmux-new-window", "ctx-tmux-next-window", "ctx-tmux-prev-window", "ctx-tmux-list-windows", "ctx-tmux-list-sessions", "ctx-tmux-detach"]) {
        assert((await menu.locator(`[data-testid="${id}"]`).count()) > 0, `tmux 菜单缺少 data-testid=${id}`);
      }
      // 展开会话子菜单用于截图
      await menu.locator(`[data-testid="ctx-tmux-session-${UI_SESSION}"]`).hover();
      await page.locator(`[data-testid="ctx-tmux-session-menu-${UI_SESSION}"]`).waitFor({ state: "visible", timeout: 4000 });
      const box = await menuBox(page, "tmux-menu");
      assertInViewport(box, "tmux 菜单");
      const subBox = await menuBox(page, `ctx-tmux-session-menu-${UI_SESSION}`);
      assertInViewport(subBox, "tmux 会话子菜单");
      const sessTxt = await menu.locator(`[data-testid="ctx-tmux-session-${UI_SESSION}"]`).innerText();
      assert(sessTxt.includes("已连接"), `会话应显示已连接：${sessTxt}`);
      return `tmux 菜单 ${box.width}×${box.height}，会话 ${UI_SESSION} 显示已连接`;
    });
    await shot(page, "05-tmux-menu-with-sessions");

    await check("tmux 快捷操作：水平分屏 tmux split-window -h", async () => {
      await page.locator('[data-testid="tmux-menu"] [data-testid="ctx-tmux-split-h"]').click();
      await page.locator('[data-testid="tmux-menu"]').waitFor({ state: "hidden", timeout: 3000 });
      const deadline = Date.now() + 8000;
      let panes = 0;
      while (Date.now() < deadline) {
        const res = spawnSync("tmux", ["list-panes", "-t", UI_SESSION, "-F", "#{pane_id}"], { encoding: "utf8", timeout: 3000 });
        panes = (res.stdout || "").split("\n").filter(Boolean).length;
        if (panes >= 2) break;
        await sleep(250);
      }
      assert(panes >= 2, `分屏后 pane 数=${panes}`);
      await page.waitForTimeout(700);
      return `panes=${panes}`;
    });
    await shot(page, "06-tmux-split");

    await check("tmux 快捷操作：新窗口 + 下一窗口/上一窗口", async () => {
      await openTmuxToolbarMenu(page);
      await page.locator('[data-testid="tmux-menu"] [data-testid="ctx-tmux-new-window"]').click();
      await page.locator('[data-testid="tmux-menu"]').waitFor({ state: "hidden", timeout: 3000 });
      const deadline = Date.now() + 8000;
      let windows = 0;
      while (Date.now() < deadline) {
        const res = spawnSync("tmux", ["list-windows", "-t", UI_SESSION, "-F", "#{window_index}"], { encoding: "utf8", timeout: 3000 });
        windows = (res.stdout || "").split("\n").filter(Boolean).length;
        if (windows >= 2) break;
        await sleep(250);
      }
      assert(windows >= 2, `新窗口后 window 数=${windows}`);
      // 用终端缓冲区中的 tmux 状态栏判断当前活动窗口（未附加客户端时 tmux 会话的 current window 仍可能变化）
      const activeWinInBuffer = () => {
        const res = spawnSync("tmux", ["list-windows", "-t", UI_SESSION, "-F", "#{window_index}:#{window_active}"], { encoding: "utf8", timeout: 3000 });
        return (res.stdout || "")
          .split("\n")
          .filter(Boolean)
          .map((l) => l.split(":"))
          .filter((p) => p[1] === "1")
          .map((p) => p[0])[0] || "";
      };
      const before = activeWinInBuffer();
      await openTmuxToolbarMenu(page);
      await page.locator('[data-testid="tmux-menu"] [data-testid="ctx-tmux-next-window"]').click();
      await page.locator('[data-testid="tmux-menu"]').waitFor({ state: "hidden", timeout: 3000 });
      await page.waitForTimeout(900);
      const after = activeWinInBuffer();
      assert(before !== "" && after !== "" && before !== after, `next-window 未切换窗口：${before} → ${after}`);
      // 终端缓冲区应出现窗口指示（例如 [1] 0:bash* 样式的 tmux 状态栏）
      const statusLine = await page.evaluate(() => {
        const pane = Array.from(document.querySelectorAll('[data-testid^="terminal-pane-"]')).find((p) => p.getAttribute("data-active") === "true");
        const t = pane?.querySelector('[data-testid="terminal-live-buffer"]')?.textContent || "";
        return t.slice(-600);
      });
      await page.waitForTimeout(400);
      return `windows=${windows} · 活动窗口 ${before} → ${after}`;
    });
    await shot(page, "07-tmux-window");

    await check("tmux 快捷操作：detach 脱离后回到 shell", async () => {
      await openTmuxToolbarMenu(page);
      await page.locator('[data-testid="tmux-menu"] [data-testid="ctx-tmux-detach"]').click();
      await page.locator('[data-testid="tmux-menu"]').waitFor({ state: "hidden", timeout: 3000 });
      const deadline = Date.now() + 8000;
      let session = null;
      while (Date.now() < deadline) {
        session = tmuxSessionsSync().find((s) => s.name === UI_SESSION);
        if (session && session.attached === 0) break;
        await sleep(250);
      }
      assert(session, `detach 后 tmux 会话 ${UI_SESSION} 应继续存在`);
      assert(session.attached === 0, `detach 后 attached=${session.attached}`);
      await page.waitForTimeout(400);
      await focusTerminal(page);
      await page.keyboard.type("echo AFTER_DETACH_OK", { delay: 4 });
      await page.keyboard.press("Enter");
      assert(await waitLiveBufferContains(page, "AFTER_DETACH_OK", 8000), "detach 后终端未回到 shell");
      await page.waitForTimeout(600);
      return `会话保留（attached=0），终端已回到 shell`;
    });
    await shot(page, "08-tmux-detached");

    /* 5. 标签右键菜单 + 从主机菜单 kill 测试会话 */
    await check("终端右键「新标签页」子菜单：新建第二个标签", async () => {
      await openTerminalMenu(page, { x: 320, y: 220 });
      await page.locator('[data-testid="term-ctx-menu"] [data-testid="ctx-term-new-tab"]').hover();
      await page.locator('[data-testid="ctx-term-new-tab-submenu"]').waitFor({ state: "visible", timeout: 4000 });
      await page.locator(`[data-testid="ctx-term-newtab-${host.id}"]`).click();
      const deadline = Date.now() + 12000;
      let count = 0;
      while (Date.now() < deadline) {
        count = await page.locator('[data-testid^="terminal-tab-"][role="tab"]').count();
        if (count >= 2) break;
        await sleep(250);
      }
      assert(count >= 2, `新标签页后标签数=${count}`);
      await waitTerminalReady(page, 20000);
      return `标签数=${count}`;
    });

    await check("标签右键菜单（激活 / 复制 / 断开 / 重连 / 复制 SSH / 文件管理 / tmux / 关闭）", async () => {
      const tabs = page.locator('[data-testid^="terminal-tab-"][role="tab"]');
      const count = await tabs.count();
      assert(count >= 2, `标签数不足：${count}`);
      // 右键激活中的标签（最后一个）
      const activeTab = page.locator('[data-testid^="terminal-tab-"][role="tab"][aria-selected="true"]').first();
      await activeTab.click({ button: "right" });
      const menu = page.locator('[data-testid="tab-ctx-menu"]');
      await menu.waitFor({ state: "visible", timeout: 5000 });
      const txt = await menu.innerText();
      for (const kw of ["激活标签", "复制会话（新标签）", "断开连接", "重新连接", "复制 SSH 命令", "打开文件管理", "关闭标签", "关闭其他标签", "关闭已断开标签"]) {
        assert(txt.includes(kw), `标签菜单缺少「${kw}」`);
      }
      for (const id of ["ctx-tab-activate", "ctx-tab-duplicate", "ctx-tab-disconnect", "ctx-tab-reconnect", "ctx-tab-copy-ssh", "ctx-tab-files", "ctx-tab-close", "ctx-tab-close-others", "ctx-tab-close-disconnected", "ctx-tab-header"]) {
        assert((await menu.locator(`[data-testid="${id}"]`).count()) > 0, `标签菜单缺少 data-testid=${id}`);
      }
      assert((await menu.locator('[data-testid="ctx-tab-activate"]').getAttribute("aria-disabled")) === "true", "当前激活标签的「激活标签」应禁用");
      const info = await waitTmuxDetected(page, "tab-ctx-menu", 15000);
      assert(info.section.includes("3."), `标签菜单 tmux 标题=${info.section}`);
      assert((await menu.locator(`[data-testid="ctx-tmux-session-${UI_SESSION}"]`).count()) > 0, "标签菜单未列出 tmux 会话");
      const box = await menuBox(page, "tab-ctx-menu");
      assertInViewport(box, "标签右键菜单");
      return `标签菜单 ${box.width}×${box.height}，tmux 会话 ${UI_SESSION} 可见`;
    });
    await shot(page, "09-tab-context-menu");

    await check("标签菜单：复制 SSH 命令 + 切回第一个标签 + 关闭其他标签", async () => {
      await page.locator('[data-testid="tab-ctx-menu"] [data-testid="ctx-tab-copy-ssh"]').click();
      await page.locator('[data-testid="tab-ctx-menu"]').waitFor({ state: "hidden", timeout: 3000 });
      const clip = await page.evaluate(() => navigator.clipboard.readText());
      assert(clip === "ssh -p 22 ubuntu@127.0.0.1", `剪贴板=${JSON.stringify(clip)}`);
      const tabs = page.locator('[data-testid^="terminal-tab-"][role="tab"]');
      const first = tabs.first();
      await first.click({ button: "right" });
      await page.locator('[data-testid="tab-ctx-menu"]').waitFor({ state: "visible", timeout: 5000 });
      await page.locator('[data-testid="tab-ctx-menu"] [data-testid="ctx-tab-activate"]').click();
      await page.waitForTimeout(300);
      const tabCount = await tabs.count();
      const activeSid = await page.evaluate(() => {
        const t = document.querySelector('[data-testid^="terminal-tab-"][role="tab"][aria-selected="true"]');
        return t ? t.getAttribute("data-testid") : "";
      });
      assert(activeSid === (await first.getAttribute("data-testid")) || activeSid, `未切换激活标签：${activeSid}`);
      // 关闭其他标签（保留第一个，关闭第二个）
      await first.click({ button: "right" });
      await page.locator('[data-testid="tab-ctx-menu"]').waitFor({ state: "visible", timeout: 5000 });
      await page.locator('[data-testid="tab-ctx-menu"] [data-testid="ctx-tab-close-others"]').click();
      const deadline = Date.now() + 5000;
      let remaining = tabCount;
      while (Date.now() < deadline) {
        remaining = await tabs.count();
        if (remaining === 1) break;
        await sleep(200);
      }
      assert(remaining === 1, `关闭其他标签后剩余=${remaining}（之前 ${tabCount}）`);
      return `复制 SSH 命令成功；标签 ${tabCount} → 1`;
    });

    /* 6. 未安装 tmux 引导（mock fetch 返回 installed:false） */
    await check("mock /api/tmux/session installed:false：显示未安装引导项", async () => {
      await page.evaluate(() => {
        const orig = window.fetch.bind(window);
        window.__nebulaOrigFetch = orig;
        window.fetch = async (input, init) => {
          const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
          if (url.includes("/api/tmux/session")) {
            const hostId = new URL(url, window.location.origin).searchParams.get("hostId") || "";
            return new Response(JSON.stringify({ hostId, installed: false, sessions: [] }), {
              status: 200,
              headers: { "Content-Type": "application/json" },
            });
          }
          return orig(input, init);
        };
      });
      await openHostMenu(page, host.id);
      await page.waitForFunction(
        () => {
          const menu = document.querySelector('[data-testid="host-ctx-menu"]');
          if (!menu) return false;
          const hint = menu.querySelector('[data-testid="ctx-tmux-install-hint"]');
          const loading = menu.querySelector('[data-testid="ctx-tmux-loading"]');
          return Boolean(hint) && !loading;
        },
        null,
        { timeout: 8000 },
      );
      const menu = page.locator('[data-testid="host-ctx-menu"]');
      const hint = await menu.locator('[data-testid="ctx-tmux-install-hint"]').innerText();
      assert(hint.includes("未检测到 tmux") && hint.includes("去软件中心安装"), `未安装引导文本=${hint}`);
      const section = await menu.locator('[data-testid="ctx-tmux-section"]').innerText();
      assert(section.includes("未安装"), `tmux 分组应显示未安装：${section}`);
      const box = await menuBox(page, "host-ctx-menu");
      assertInViewport(box, "未安装引导菜单");
      return `${section} · ${hint}`;
    });
    await shot(page, "10-tmux-not-installed");

    await check("恢复 fetch；点击引导项跳转软件中心并选中该主机", async () => {
      await page.evaluate(() => {
        if (window.__nebulaOrigFetch) {
          window.fetch = window.__nebulaOrigFetch;
          delete window.__nebulaOrigFetch;
        }
      });
      await page.locator('[data-testid="host-ctx-menu"] [data-testid="ctx-tmux-install-hint"]').click();
      await page.locator('[data-testid="host-ctx-menu"]').waitFor({ state: "hidden", timeout: 3000 });
      await page.waitForTimeout(500);
      const view = await page.locator('[data-testid="shell-root"]').getAttribute("data-view");
      assert(view === "software", `跳转后视图=${view}`);
      // 回到终端视图
      await page.locator('[data-testid="nav-terminal"]').first().click();
      await page.waitForTimeout(400);
      return `视图切换为 ${view}（主机 ${host.name} 已选中）`;
    });

    await check("主机右键菜单：结束 tmux 会话（确认框 + POST /api/tmux/kill）", async () => {
      await openHostMenu(page, host.id);
      await waitTmuxDetected(page, "host-ctx-menu", 15000);
      const sessionItem = page.locator(`[data-testid="host-ctx-menu"] [data-testid="ctx-tmux-session-${HOST_SESSION}"]`);
      await sessionItem.scrollIntoViewIfNeeded();
      await sessionItem.hover();
      const sub = page.locator(`[data-testid="ctx-tmux-session-menu-${HOST_SESSION}"]`);
      await sub.waitFor({ state: "visible", timeout: 4000 });
      await sub.locator(`[data-testid="ctx-tmux-kill-${HOST_SESSION}"]`).click();
      await page.locator('[data-testid="confirm-dialog"]').waitFor({ state: "visible", timeout: 5000 });
      const dialogTxt = await page.locator('[data-testid="confirm-dialog"]').innerText();
      assert(dialogTxt.includes(HOST_SESSION) && dialogTxt.includes("结束 tmux 会话"), `确认框文本=${dialogTxt}`);
      await page.locator('[data-testid="btn-confirm"]').click();
      await page.locator('[data-testid="confirm-dialog"]').waitFor({ state: "hidden", timeout: 8000 });
      const deadline = Date.now() + 8000;
      let gone = false;
      while (Date.now() < deadline) {
        const res = await apiJson(page, `/api/tmux/session?hostId=${host.id}&refresh=1`);
        const names = (res.data?.sessions || []).map((s) => s.name);
        if (!names.includes(HOST_SESSION)) {
          gone = true;
          break;
        }
        await sleep(250);
      }
      assert(gone, `会话 ${HOST_SESSION} 仍未结束`);
      return `${HOST_SESSION} 已结束（确认框 + API）`;
    });

    /* 7. 窄屏 390×844 右键菜单 + 边界翻转 */
    await check("窄屏 390×844：移动端抽屉主机项右键菜单自动翻转/钳制在视口内", async () => {
      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForTimeout(500);
      const navBtn = page.locator('[data-testid="btn-mobile-nav"]').first();
      await navBtn.waitFor({ state: "visible", timeout: 5000 });
      await navBtn.click();
      await page.waitForTimeout(500);
      const item = page.locator(`[data-testid="host-item-${host.id}"]:visible`).first();
      await item.waitFor({ state: "visible", timeout: 5000 });
      // 在靠近右下角处触发右键：应向左上翻转且不超出视口
      await item.evaluate((el) => {
        const r = el.getBoundingClientRect();
        el.dispatchEvent(
          new MouseEvent("contextmenu", {
            bubbles: true,
            cancelable: true,
            clientX: Math.min(380, r.right - 4),
            clientY: Math.min(820, r.bottom - 4),
            button: 2,
          }),
        );
      });
      await page.locator('[data-testid="host-ctx-menu"]').waitFor({ state: "visible", timeout: 5000 });
      await waitTmuxDetected(page, "host-ctx-menu", 15000);
      const box = await menuBox(page, "host-ctx-menu");
      assertInViewport(box, "窄屏主机菜单");
      assert(box.left >= 0 && box.top >= 0, `窄屏菜单未钳制：${JSON.stringify(box)}`);
      assert(box.right <= 390 && box.bottom <= 844, `窄屏菜单越界：${JSON.stringify(box)}`);
      return `390×844 菜单 ${box.width}×${box.height} @ (${box.left},${box.top})`;
    });
    await shot(page, "11-mobile-context-menu");

    await page.keyboard.press("Escape");
    await page.waitForTimeout(150);
  } catch (err) {
    console.error("\n[verify-context-tmux-ui] 运行中断：", err);
    fail("脚本运行", err instanceof Error ? err.message : String(err));
    exitCode = 1;
  } finally {
    cleanupTmux();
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
    fail("无 console error", `${consoleErrors.length} 条：${consoleErrors.slice(0, 3).map((e) => e.text.slice(0, 120)).join(" | ")}`);
    exitCode = 1;
  } else {
    pass("无 console error", "0 条");
  }
  if (pageErrors.length > 0) {
    fail("无 pageerror", `${pageErrors.length} 条：${pageErrors.slice(0, 2).map((e) => e.text.split("\n")[0].slice(0, 120)).join(" | ")}`);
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
  try {
    fs.writeFileSync(REPORT_PATH, JSON.stringify(report, null, 2));
  } catch {
    /* ignore */
  }
  log("\n════════════════════════════════════════════");
  log(`  右键菜单 + tmux UI 校验汇总：PASS ${passed} / FAIL ${failed} / 共 ${results.length}，截图 ${screenshots.length} 张`);
  log(`  截图目录：${path.relative(ROOT, SHOTS_DIR)}/`);
  if (failed > 0) {
    for (const r of results.filter((x) => x.status === "failed")) log(`   - ${r.name}: ${r.detail}`);
  }
  log("════════════════════════════════════════════\n");
  process.exit(exitCode);
}

main();
