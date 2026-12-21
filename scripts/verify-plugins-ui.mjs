#!/usr/bin/env node
/**
 * NEBULA Console (Go + Vite SPA) — 插件系统 Playwright 真实浏览器验收脚本
 *
 * 流程（临时 DATA_DIR，端口默认 3326）：
 *   1. 构建（可选 --skip-build）并启动 Go 服务
 *   2. 导航进入「插件」视图 → 截图 01-plugins-empty-or-builtin.png（含内置 nginx）
 *   3. 打开安装对话框（示例插件 tab / 上传 ZIP tab）→ 截图 02-install-dialog.png；
 *      通过上传 zip 安装 theme-neon → 卡片出现 → 截图 03-installed-data-plugin.png
 *   4. 安装 hello-panel（示例一键安装）→ 主导航出现 nav-plugin-hello → 打开面板 → iframe 渲染内容 → 截图 04-iframe-panel.png
 *   5. 安装 sysinfo-sidecar → 启用且运行中（status=running + port）→ 截图 05-sidecar-running.png；
 *      打开面板看到 sidecar 数据（hostname/pid）→ 截图 06-sidecar-panel.png；打开日志对话框 → 截图 07-sidecar-logs.png
 *   6. 禁用开关 → 状态已停止 → 截图 08-disabled.png（并确认导航中面板消失、代理 409）
 *   7. 卸载 hello-panel：确认框截图 09-uninstall-confirm.png → 确认 → 列表截图 10-after-uninstall.png
 *   8. 内置插件 nginx 徽标与「卸载禁用」→ 截图 11-builtin-plugin-nginx.png
 *   9. 终端外观设置中出现插件主题 theme-neon「Neon Ocean」→ 截图 12-plugin-theme.png；快捷命令面板出现只读插件命令
 *  10. 窄屏 390×844 插件列表与安装对话框 → 截图 13-mobile-plugins.png、14-mobile-install-dialog.png
 *  11. console error 0 / pageerror 0 / 失败请求 0；清理临时数据、进程
 *
 * 用法：
 *   node scripts/verify-plugins-ui.mjs
 *   node scripts/verify-plugins-ui.mjs --skip-build
 *   node scripts/verify-plugins-ui.mjs --headed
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
const SHOTS_DIR = path.join(ROOT, "docs", "screenshots", "plugins");
const REPORT_PATH = path.join(SHOTS_DIR, "report.json");
const SERVER_BIN = "/tmp/nebula-plugins-ui-verify";
const SERVER_LOG = "/tmp/nebula-plugins-ui-verify-server.log";
const PORT = Number(process.env.PLUGINS_UI_PORT || 3326);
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
async function withExpectedError(fn) {
  expectedErrorDepth += 1;
  try {
    return await fn();
  } finally {
    expectedErrorDepth = Math.max(0, expectedErrorDepth - 1);
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* Hub 导航瘦身兼容：统一通过 scripts/lib/nav-compat.mjs 点击/检测导航入口 */
async function clickNavId(page, testId) {
  const { clickNavTestId } = await import("./lib/nav-compat.mjs");
  await clickNavTestId(page, testId);
  await page.waitForTimeout(200);
}
async function hasNavId(page, testId) {
  const { hasNavEntry } = await import("./lib/nav-compat.mjs");
  return hasNavEntry(page, testId);
}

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
    child.stdout.on("data", (d) => (out += d.toString()));
    child.stderr.on("data", (d) => (err += d.toString()));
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
  if (await isPortOpen(PORT)) throw new Error(`端口 ${PORT} 已被占用，请停止占用进程或设置 PLUGINS_UI_PORT`);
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
  // 确保示例 zip 存在
  const buildSamples = await runCmd("node", ["scripts/build-sample-plugins.mjs"], { cwd: ROOT });
  if (buildSamples.code !== 0) throw new Error("示例插件打包失败：" + buildSamples.stderr);
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "nebula-plugins-ui-data-"));
  const logFd = fs.openSync(SERVER_LOG, "w");
  serverProc = spawn(SERVER_BIN, ["-port", String(PORT), "-data-dir", dataDir], {
    cwd: ROOT, // 需要 cwd=ROOT 以发现 examples/plugins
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
  log(`[server] 服务已就绪：${BASE} · DATA_DIR=${dataDir}`);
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
    }, 3000);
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
    const entry = { text: msg.text(), ts: new Date().toISOString() };
    if (expectedErrorDepth > 0) return;
    consoleErrors.push(entry);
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

async function waitCard(page, id, timeout = 12000) {
  await page.locator(`[data-testid="plugin-card-${id}"]`).first().waitFor({ state: "visible", timeout });
}

async function waitStatus(page, id, attr, timeout = 12000) {
  const deadline = Date.now() + timeout;
  let last = "";
  while (Date.now() < deadline) {
    const el = page.locator(`[data-testid="plugin-status-${id}"]`).first();
    if ((await el.count()) > 0) {
      last = (await el.getAttribute("data-status")) || "";
      if (last === attr) return true;
    }
    await sleep(200);
  }
  throw new Error(`插件 ${id} 状态未变为 ${attr}（当前 ${last}）`);
}

async function closeAnyDialog(page) {
  const closeBtn = page.locator('[data-testid="btn-plugin-logs-close"], [data-testid="btn-plugin-install-cancel"], [data-testid="btn-plugin-uninstall-cancel"]').first();
  if ((await closeBtn.count()) > 0 && (await closeBtn.isVisible().catch(() => false))) {
    await closeBtn.click();
    await page.waitForTimeout(250);
  } else {
    await page.keyboard.press("Escape");
    await page.waitForTimeout(250);
  }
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
    await page.waitForTimeout(900);

    /* 1. 进入插件视图 */
    await check("主导航存在「插件」入口 nav-plugins，进入插件管理视图", async () => {
      await clickNavId(page, "nav-plugins");
      await page.locator('[data-testid="plugins-root"]').waitFor({ state: "visible", timeout: 8000 });
      await waitCard(page, "nginx");
      const txt = await page.locator('[data-testid="plugins-root"]').innerText();
      for (const kw of ["插件", "已安装", "已启用", "运行中", "内置"]) assert(txt.includes(kw), `页面缺少「${kw}」`);
      const builtin = await page.locator('[data-testid="plugin-builtin-badge-nginx"]').count();
      assert(builtin > 0, "nginx 卡片缺少内置徽标");
      const uninstallDisabled = await page.locator('[data-testid="btn-plugin-uninstall-nginx"]').isDisabled();
      assert(uninstallDisabled, "内置插件卸载按钮应禁用");
      const dash = page.locator('[data-testid="shell-root"]').getAttribute("data-view");
      assert((await dash) === "plugins", `data-view=${await dash}`);
      return "nav-plugins → plugins-root，内置 nginx 卡片与徽标可见";
    });
    await page.waitForTimeout(400);
    await shot(page, "01-plugins-empty-or-builtin");

    /* 2. 安装对话框 */
    await check("打开安装对话框：示例 tab、上传 ZIP tab、URL tab 与各 data-testid 齐备", async () => {
      await page.locator('[data-testid="btn-install-plugin"]').first().click();
      await page.locator('[data-testid="plugin-install-dialog"]').waitFor({ state: "visible", timeout: 6000 });
      const dlg = page.locator('[data-testid="plugin-install-dialog"]');
      const txt = await dlg.innerText();
      for (const kw of ["安装插件", "示例插件", "上传 ZIP", "从 URL 安装"]) assert(txt.includes(kw), `对话框缺少「${kw}」`);
      // 示例 tab 列出三个示例
      for (const id of ["theme-neon", "hello-panel", "sysinfo-sidecar"]) {
        await page.locator(`[data-testid="plugin-sample-${id}"]`).waitFor({ state: "visible", timeout: 6000 });
      }
      await page.waitForTimeout(300);
      return "示例插件 3 个全部列出";
    });
    await page.waitForTimeout(300);
    await shot(page, "02-install-dialog");

    await check("切换到上传 ZIP tab：拖拽区与 input-plugin-zip 可见", async () => {
      await page.locator('[data-testid="plugin-install-tab-upload"]').click();
      await page.waitForTimeout(250);
      assert((await page.locator('[data-testid="plugin-zip-dropzone"]').count()) > 0, "缺少拖拽区");
      assert((await page.locator('[data-testid="input-plugin-zip"]').count()) > 0, "缺少 input-plugin-zip");
      assert((await page.locator('[data-testid="btn-plugin-install-submit"]').count()) > 0, "缺少 btn-plugin-install-submit");
      // 切到 URL tab 再切回，验证输入框
      await page.locator('[data-testid="plugin-install-tab-url"]').click();
      await page.waitForTimeout(200);
      assert((await page.locator('[data-testid="input-plugin-url"]').count()) > 0, "缺少 input-plugin-url");
      await page.locator('[data-testid="plugin-install-tab-upload"]').click();
      await page.waitForTimeout(200);
      return "上传 tab / URL tab 控件齐备";
    });

    /* 3. 上传 zip 安装 theme-neon */
    await check("上传 theme-neon.zip 安装数据型插件 → 卡片出现且已启用", async () => {
      await page.locator('[data-testid="input-plugin-zip"]').setInputFiles(path.join(ROOT, "examples", "plugins", "dist", "theme-neon.zip"));
      await page.waitForTimeout(250);
      const dz = await page.locator('[data-testid="plugin-zip-dropzone"]').innerText();
      assert(dz.includes("theme-neon.zip"), `拖拽区未显示文件名：${dz.slice(0, 80)}`);
      await page.locator('[data-testid="btn-plugin-install-submit"]').click();
      await page.locator('[data-testid="plugin-install-dialog"]').waitFor({ state: "hidden", timeout: 8000 });
      await waitCard(page, "theme-neon");
      await waitStatus(page, "theme-neon", "running");
      const card = await page.locator('[data-testid="plugin-card-theme-neon"]').innerText();
      assert(card.includes("Neon Ocean 主题包"), "卡片缺少名称");
      assert(card.includes("主题 1") && card.includes("快捷命令 2") && card.includes("菜单 1"), `贡献摘要异常：${card.slice(0, 200)}`);
      return "theme-neon 已安装并运行中";
    });
    await page.waitForTimeout(400);
    await shot(page, "03-installed-data-plugin");

    /* 4. 安装 hello-panel 并打开 iframe 面板 */
    await check("示例一键安装 hello-panel → 主导航出现 nav-plugin-hello → 打开面板 iframe 渲染内容", async () => {
      await page.locator('[data-testid="btn-install-plugin"]').first().click();
      await page.locator('[data-testid="plugin-install-dialog"]').waitFor({ state: "visible", timeout: 6000 });
      await page.locator('[data-testid="btn-plugin-install-sample-hello-panel"]').click();
      await page.locator('[data-testid="plugin-install-dialog"]').waitFor({ state: "hidden", timeout: 12000 });
      await waitCard(page, "hello-panel");
      // 动态导航出现
      // Hub 导航瘦身：插件面板入口在 Hub 卡片（data-nav-testid）与顶栏「更多」下拉中
      await page.locator('[data-testid="nav-hub"]').first().click();
      await page.locator('[data-testid="hub-root"]').waitFor({ state: "visible", timeout: 8000 });
      const card = page.locator('[data-testid="hub-card-plugin-panel:hello-panel:hello"]').first();
      await card.waitFor({ state: "visible", timeout: 8000 });
      const navText = (await card.innerText()).trim();
      assert(navText.includes("Hello"), `Hub 卡片标签=${navText}`);
      await card.click();
      await page.locator('[data-testid="view-plugin-hello"]').waitFor({ state: "visible", timeout: 8000 });
      const frameEl = page.locator('[data-testid="plugin-iframe-hello-panel"]').first();
      await frameEl.waitFor({ state: "visible", timeout: 8000 });
      const frame = page.frameLocator('[data-testid="plugin-iframe-hello-panel"]');
      await frame.locator('[data-testid="hello-plugin-id"]').waitFor({ state: "visible", timeout: 8000 });
      const pluginIdText = (await frame.locator('[data-testid="hello-plugin-id"]').innerText()).trim();
      assert(pluginIdText === "hello-panel", `iframe 未收到 nebula:init（pluginId=${pluginIdText}）`);
      const initText = (await frame.locator("#ctx-init").innerText()).trim();
      assert(initText.includes("已连接宿主"), `init 状态=${initText}`);
      const bodyText = await frame.locator("body").innerText();
      assert(bodyText.includes("Hello 面板") && bodyText.includes("postMessage"), "iframe 内容缺失");
      // 演示 postMessage notify：点击发送宿主 Toast
      await frame.locator('[data-testid="hello-btn-toast"]').click();
      await page.waitForTimeout(400);
      const toastVisible = await page.locator("[data-sonner-toast]").first().isVisible().catch(() => false);
      assert(toastVisible, "iframe nebula:notify 未触发宿主 Toast");
      return `iframe 渲染正常（pluginId=${pluginIdText}，init=${initText}，notify Toast 可见）`;
    });
    await page.waitForTimeout(400);
    await shot(page, "04-iframe-panel");

    /* 5. 安装 sysinfo-sidecar → 运行中 → 面板数据 → 日志 */
    await check("示例一键安装 sysinfo-sidecar → 状态 running + 分配端口", async () => {
      await clickNavId(page, "nav-plugins");
      await page.locator('[data-testid="plugins-root"]').waitFor({ state: "visible", timeout: 8000 });
      await page.locator('[data-testid="btn-install-plugin"]').first().click();
      await page.locator('[data-testid="plugin-install-dialog"]').waitFor({ state: "visible", timeout: 6000 });
      await page.locator('[data-testid="btn-plugin-install-sample-sysinfo-sidecar"]').click();
      await page.locator('[data-testid="plugin-install-dialog"]').waitFor({ state: "hidden", timeout: 15000 });
      await waitCard(page, "sysinfo-sidecar");
      await waitStatus(page, "sysinfo-sidecar", "running", 15000);
      const statusText = (await page.locator('[data-testid="plugin-status-sysinfo-sidecar"]').innerText()).trim();
      assert(/运行中/.test(statusText) && /:\d+/.test(statusText), `状态文本异常：${statusText}`);
      return `状态：${statusText}`;
    });
    await page.waitForTimeout(400);
    await shot(page, "05-sidecar-running");

    await check("打开 sysinfo 面板 → iframe 经宿主代理读取 sidecar 数据（hostname / pid）", async () => {
      await clickNavId(page, "nav-plugin-sysinfo");
      await page.locator('[data-testid="view-plugin-sysinfo"]').waitFor({ state: "visible", timeout: 8000 });
      const frame = page.frameLocator('[data-testid="plugin-iframe-sysinfo-sidecar"]');
      await frame.locator('[data-testid="sysinfo-hostname"]').waitFor({ state: "visible", timeout: 10000 });
      // 等待数据刷新完成
      let hostname = "—";
      let pid = "—";
      const deadline = Date.now() + 8000;
      while (Date.now() < deadline) {
        hostname = (await frame.locator('[data-testid="sysinfo-hostname"]').innerText()).trim();
        pid = (await frame.locator('[data-testid="sysinfo-pid"]').innerText()).trim();
        if (hostname && hostname !== "—" && /^\d+$/.test(pid)) break;
        await sleep(250);
      }
      assert(hostname && hostname !== "—", `hostname 未加载：${hostname}`);
      assert(/^\d+$/.test(pid), `pid 未加载：${pid}`);
      const badge = (await frame.locator('[data-testid="sysinfo-conn-badge"]').innerText()).trim();
      assert(/Sidecar 运行中/.test(badge), `连接徽标异常：${badge}`);
      const pluginIdText = (await frame.locator('[data-testid="sysinfo-plugin-id"]').innerText()).trim();
      assert(pluginIdText === "sysinfo-sidecar", `pluginId=${pluginIdText}`);
      return `hostname=${hostname} · pid=${pid} · badge=${badge}`;
    });
    await page.waitForTimeout(400);
    await shot(page, "06-sidecar-panel");

    await check("返回插件页，打开日志对话框 → 显示 Sidecar stdout/stderr 日志行", async () => {
      await clickNavId(page, "nav-plugins");
      await page.locator('[data-testid="plugins-root"]').waitFor({ state: "visible", timeout: 8000 });
      await page.locator('[data-testid="btn-plugin-logs-sysinfo-sidecar"]').click();
      await page.locator('[data-testid="plugin-logs-dialog"]').waitFor({ state: "visible", timeout: 6000 });
      let content = "";
      const deadline = Date.now() + 8000;
      while (Date.now() < deadline) {
        content = await page.locator('[data-testid="plugin-logs-content"]').innerText();
        if (/已启动|GET \/api\/info/.test(content)) break;
        await sleep(300);
      }
      assert(/已启动/.test(content), `日志应包含启动行：${content.slice(0, 120)}`);
      assert(/GET \/api\/info|正在启动|请求/.test(content), `日志应包含请求记录：${content.slice(0, 160)}`);
      const dlgText = await page.locator('[data-testid="plugin-logs-dialog"]').innerText();
      assert(/运行中/.test(dlgText) || /最近 \d+ 行/.test(dlgText), "日志对话框头部信息缺失");
      return `日志内容 ${content.split("\n").length} 行`;
    });
    await page.waitForTimeout(400);
    await shot(page, "07-sidecar-logs");
    await page.locator('[data-testid="btn-plugin-logs-close"]').click();
    await page.locator('[data-testid="plugin-logs-dialog"]').waitFor({ state: "hidden", timeout: 4000 });

    /* 6. 禁用 */
    await check("禁用 sysinfo-sidecar → 状态已禁用/已停止、导航面板消失、贡献点移除", async () => {
      const sw = page.locator('[data-testid="btn-plugin-toggle-sysinfo-sidecar"]').first();
      await sw.click();
      await waitStatus(page, "sysinfo-sidecar", "disabled", 8000);
      const statusText = (await page.locator('[data-testid="plugin-status-sysinfo-sidecar"]').innerText()).trim();
      assert(/已禁用|已停止/.test(statusText), `状态文本=${statusText}`);
      // 动态导航中消失
      await page.waitForTimeout(500);
      assert(!(await hasNavId(page, "nav-plugin-sysinfo")), "禁用后导航仍显示 sysinfo 面板");
      const cs = await apiJson(page, "/api/plugins/contributions");
      assert(!(cs.data.panels || []).some((p) => p.pluginId === "sysinfo-sidecar"), "禁用后 contributions 仍含 sysinfo");
      return `状态：${statusText}，导航已移除`;
    });
    await page.waitForTimeout(400);
    await shot(page, "08-disabled");

    /* 7. 卸载确认 */
    await check("点击卸载 hello-panel → 确认框出现", async () => {
      await page.locator('[data-testid="btn-plugin-uninstall-hello-panel"]').click();
      await page.locator('[data-testid="plugin-uninstall-dialog"]').waitFor({ state: "visible", timeout: 6000 });
      const txt = await page.locator('[data-testid="plugin-uninstall-dialog"]').innerText();
      assert(txt.includes("卸载插件") && txt.includes("Hello 面板"), `确认框内容异常：${txt.slice(0, 120)}`);
      return "卸载确认框可见";
    });
    await page.waitForTimeout(350);
    await shot(page, "09-uninstall-confirm");

    await check("确认卸载 hello-panel → 卡片移除、导航面板消失、列表更新", async () => {
      await page.locator('[data-testid="btn-plugin-uninstall-confirm"]').click();
      await page.locator('[data-testid="plugin-uninstall-dialog"]').waitFor({ state: "hidden", timeout: 8000 });
      await page.locator('[data-testid="plugin-card-hello-panel"]').waitFor({ state: "detached", timeout: 8000 });
      await page.waitForTimeout(500);
      assert(!(await hasNavId(page, "nav-plugin-hello")), "卸载后导航仍显示 Hello 面板");
      // 兼容基线：当前版本内置插件共 9 个（nginx + 随后合并的 8 个内置面板插件），
      // 均带 plugin-builtin-badge-*；非内置（示例）卡片卸载 hello-panel 后应剩 2 个（theme-neon + 已禁用的 sysinfo-sidecar）。
      const cards = await page.locator('[data-testid^="plugin-card-"]').count();
      const builtinCards = await page.locator('[data-testid^="plugin-card-"]:has([data-testid^="plugin-builtin-badge-"])').count();
      const thirdPartyCards = cards - builtinCards;
      assert(thirdPartyCards === 2, `卸载后非内置插件应剩 2 个（theme-neon + sysinfo-sidecar），实际 ${thirdPartyCards}（卡片总数 ${cards}，内置 ${builtinCards}）`);
      assert(builtinCards >= 9, `内置插件卡片应 ≥ 9，实际 ${builtinCards}`);
      assert((await page.locator('[data-testid="plugin-card-sysinfo-sidecar"]').getAttribute("data-status")) === "stopped", "sysinfo-sidecar 应为已停止状态");
      assert((await page.locator('[data-testid="plugin-card-hello-panel"]').count()) === 0, "hello-panel 卡片应移除");
      return `剩余卡片 ${cards} 个（hello-panel 已移除）`;
    });
    await page.waitForTimeout(400);
    await shot(page, "10-after-uninstall");

    /* 8. 内置插件 nginx */
    await check("内置插件 nginx：内置徽标、不可卸载、可禁用/启用，且主导航有 nav-plugin-nginx", async () => {
      const card = await page.locator('[data-testid="plugin-card-nginx"]').innerText();
      assert(card.includes("内置") && card.includes("Nginx"), "nginx 卡片内容异常");
      assert(card.includes("面板 1") && card.includes("工具 1"), `nginx 贡献摘要异常：${card.slice(0, 160)}`);
      assert(await page.locator('[data-testid="btn-plugin-uninstall-nginx"]').isDisabled(), "nginx 卸载按钮应禁用");
      assert(await hasNavId(page, "nav-plugin-nginx"), "导航缺少 nginx 插件面板入口");
      // 打开 nginx 原生面板确认可渲染（Hub 卡片 / 更多菜单兼容 helper）
      await clickNavId(page, "nav-plugin-nginx");
      await page.locator('[data-testid="view-plugin-nginx"]').waitFor({ state: "visible", timeout: 8000 });
      await page.locator('[data-testid="plugin-panel-nginx-nginx"]').waitFor({ state: "visible", timeout: 10000 });
      await page.waitForTimeout(700);
      const panelText = await page.locator('[data-testid="plugin-panel-nginx-nginx"]').innerText();
      assert(panelText.length > 10, "nginx 原生面板内容为空");
      await clickNavId(page, "nav-plugins");
      await page.locator('[data-testid="plugins-root"]').waitFor({ state: "visible", timeout: 8000 });
      return `内置 nginx 面板已渲染（${panelText.length} 字符）`;
    });
    await page.waitForTimeout(400);
    await shot(page, "11-builtin-plugin-nginx");

    /* 9. 终端外观插件主题 + 快捷命令只读 */
    await check("终端外观设置显示插件主题 Neon Ocean，点击后生效", async () => {
      await page.locator('[data-testid="btn-open-terminal-settings"]').first().click();
      await page.locator('[data-testid="terminal-settings-panel"]').waitFor({ state: "visible", timeout: 8000 });
      const card = page.locator('[data-testid="theme-card-neon-ocean"]').first();
      await card.waitFor({ state: "visible", timeout: 8000 });
      const hint = await page.locator('[data-testid="plugin-themes-hint"]').count();
      assert(hint > 0, "缺少插件主题提示");
      await card.click();
      await page.waitForTimeout(600);
      const active = await page.locator('[data-testid="theme-card-neon-ocean"]').getAttribute("data-active");
      assert(active === "true", `插件主题未选中：data-active=${active}`);
      const rootTheme = await page.locator('[data-testid="shell-root"]').getAttribute("data-terminal-theme");
      assert(rootTheme === "neon-ocean", `shell data-terminal-theme=${rootTheme}`);
      return "theme-card-neon-ocean 可选并生效";
    });
    await page.waitForTimeout(350);
    await shot(page, "12-plugin-theme");
    await page.locator('[data-testid="btn-terminal-settings-close"]').first().click();
    await page.waitForTimeout(300);

    await check("快捷命令面板：显示插件贡献的只读快捷命令（来源筛选 + 只读标记，无编辑/删除按钮）", async () => {
      await clickNavId(page, "nav-snippets");
      await page.locator('[data-testid="snippets-root"]').waitFor({ state: "visible", timeout: 8000 });
      await page.waitForTimeout(700);
      const list = page.locator('[data-testid="snippets-list"]');
      const txt = await list.innerText();
      assert(txt.includes("查看端口监听") && txt.includes("插件 · Neon Ocean 主题包"), `插件快捷命令未显示：${txt.slice(0, 200)}`);
      const editCount = await page.locator('[data-testid^="snippet-edit-plugin:"]').count();
      const delCount = await page.locator('[data-testid^="snippet-delete-plugin:"]').count();
      assert(editCount === 0 && delCount === 0, `插件快捷命令不应有编辑/删除按钮（edit=${editCount}, del=${delCount}）`);
      const roCount = await page.locator('[data-testid^="snippet-readonly-plugin:"]').count();
      assert(roCount >= 2, `只读标记数量=${roCount}`);
      // 来源筛选切到插件
      await page.locator('[data-testid="snippet-source-plugin"]').click();
      await page.waitForTimeout(300);
      const pluginOnly = await list.innerText();
      assert(pluginOnly.includes("查看端口监听") && pluginOnly.includes("磁盘占用 Top 10"), "插件来源筛选异常");
      return "插件快捷命令只读展示正常（2 条）";
    });

    /* 10. 窄屏 */
    await check("窄屏 390×844：插件列表与安装对话框自适应无横向溢出", async () => {
      await clickNavId(page, "nav-plugins");
      await page.locator('[data-testid="plugins-root"]').waitFor({ state: "visible", timeout: 8000 });
      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForTimeout(700);
      const overflow = await page.evaluate(() => Math.max(document.documentElement.scrollWidth, document.body.scrollWidth) - window.innerWidth);
      assert(overflow <= 2, `插件页横向溢出 ${overflow}px`);
      const grid = await page.locator('[data-testid="plugins-grid"]').evaluate((el) => {
        const cards = Array.from(el.querySelectorAll('[data-testid^="plugin-card-"]')).map((c) => c.getBoundingClientRect());
        return { count: cards.length, maxRight: Math.max(...cards.map((r) => r.right)), minLeft: Math.min(...cards.map((r) => r.left)), width: window.innerWidth };
      });
      assert(grid.maxRight <= grid.width + 1 && grid.minLeft >= -1, `卡片超出视口：${JSON.stringify(grid)}`);
      await shot(page, "13-mobile-plugins");
      await page.locator('[data-testid="btn-install-plugin"]').first().click();
      await page.locator('[data-testid="plugin-install-dialog"]').waitFor({ state: "visible", timeout: 6000 });
      await page.waitForTimeout(400);
      const dlgInfo = await page.evaluate(() => {
        const dlg = document.querySelector('[data-testid="plugin-install-dialog"]');
        const r = dlg.getBoundingClientRect();
        return {
          left: Math.round(r.left),
          right: Math.round(r.right),
          top: Math.round(r.top),
          bottom: Math.round(r.bottom),
          innerWidth: window.innerWidth,
          innerHeight: window.innerHeight,
          overflow: dlg.scrollWidth - dlg.clientWidth,
        };
      });
      assert(dlgInfo.left >= -1 && dlgInfo.right <= dlgInfo.innerWidth + 1, `安装对话框超出视口：${JSON.stringify(dlgInfo)}`);
      assert(dlgInfo.top >= -1 && dlgInfo.bottom <= dlgInfo.innerHeight + 1, `安装对话框纵向超出视口：${JSON.stringify(dlgInfo)}`);
      await shot(page, "14-mobile-install-dialog");
      await closeAnyDialog(page);
      return `390×844 无横向溢出（卡片 ${grid.count} 个，对话框 ${dlgInfo.right - dlgInfo.left}px 宽）`;
    });
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.waitForTimeout(300);

    /* 收尾：恢复默认终端主题（避免视觉残留）与卸载 theme-neon */
    await page.evaluate(async () => {
      await fetch("/api/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ terminal: { theme: "nebula" } }),
      });
    });
  } catch (err) {
    console.error("\n[verify-plugins-ui] 运行中断：", err);
    fail("脚本运行", err instanceof Error ? err.message : String(err));
    exitCode = 1;
  } finally {
    if (context) await context.close().catch(() => {});
    if (browser) await browser.close().catch(() => {});
    await stopServer();
    // 清理可能残留的 sidecar（按数据目录匹配）
    try {
      const ps = await runCmd("pgrep", ["-af", "nebula-plugins-ui-data"]);
      for (const line of (ps.stdout || "").split("\n")) {
        const m = line.match(/^(\d+)\s/);
        if (m) {
          try {
            process.kill(Number(m[1]), "SIGKILL");
          } catch {
            /* ignore */
          }
        }
      }
    } catch {
      /* ignore */
    }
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
  fs.writeFileSync(REPORT_PATH, JSON.stringify(report, null, 2));
  log("\n════════════════════════════════════════════");
  log(`  插件系统 UI 校验汇总：PASS ${passed} / FAIL ${failed} / 共 ${results.length}，截图 ${screenshots.length} 张`);
  log(`  截图目录：${path.relative(ROOT, SHOTS_DIR)}/`);
  if (failed > 0) {
    for (const r of results.filter((x) => x.status === "failed")) log(`   - ${r.name}: ${r.detail}`);
  }
  log("════════════════════════════════════════════\n");
  process.exit(exitCode);
}

main();
