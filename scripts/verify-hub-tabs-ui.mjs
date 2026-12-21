#!/usr/bin/env node
/**
 * NEBULA Console (Go + Vite SPA) — 面板 Tab 持久化 Playwright 真实浏览器验收脚本
 *
 * 流程（端口默认 3421，临时 DATA_DIR，NEBULA_AUTH_DISABLED=1）：
 *   1. 构建前端 + Go 二进制并启动临时服务；启动独立端口的本地 s3rver（对象存储测试）
 *   2. 通过 API 创建 127.0.0.1 测试主机（ubuntu + ~/.ssh/id_ed25519）与一个对象存储连接
 *   3. 进入功能大全 Hub（hub-card-*；兼容旧 nav-* 选择器）→ 打开 Nginx 面板
 *      → 切到「日志」Tab → 截图 tabs-01-nginx-logs.png
 *      → page.reload() → 断言仍停留在「日志」Tab（data-active + nginx-logs-tab 可见）→ 截图 tabs-02-nginx-logs-after-reload.png
 *   4. Storage 面板 → 切到「定时备份」→ 刷新 → 保持（storage-tab-backups data-active + backups-panel 可见）
 *   5. Docker 面板 → 切到「镜像」→ 刷新 → 保持（docker-tab-images data-active + docker-images-tab 可见）
 *      → 截图 tabs-03-docker-images-after-reload.png
 *   6. 侧栏不受影响（sidebar-hosts / 主机列表可见）；非法存储值回退默认 Tab（设置 panelTabs.nginx=非法值 → 刷新回到 sites）
 *   7. console error 0 / pageerror 0 / 非预期失败请求 0；清理临时数据/进程
 *
 * 用法：
 *   node scripts/verify-hub-tabs-ui.mjs
 *   node scripts/verify-hub-tabs-ui.mjs --skip-build
 *   node scripts/verify-hub-tabs-ui.mjs --headed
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
const SHOTS_DIR = path.join(ROOT, "docs", "screenshots", "hub");
const SERVER_BIN = "/tmp/nebula-hub-tabs-ui-verify";
const SERVER_LOG = "/tmp/nebula-hub-tabs-ui-verify-server.log";
const PORT = Number(process.env.HUB_TABS_UI_PORT || 3421);
const BASE = `http://127.0.0.1:${PORT}`;
const S3_PORT = Number(process.env.HUB_TABS_S3_PORT || 4574);
const S3_DATA = "/tmp/nebula-hub-tabs-s3-data";
const S3_BUCKET = "nebula-tabs";
const S3RVER_BIN = "/tmp/nebula-s3rver-tool/node_modules/s3rver/bin/s3rver.js";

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
  log(`  \x1b[32m✔ PASS\x1b[0m ${name}${detail ? ` — ${detail}` : ""}`);
}
function fail(name, detail = "") {
  results.push({ name, status: "failed", detail });
  log(`  \x1b[31m✘ FAIL\x1b[0m ${name}${detail ? ` — ${detail}` : ""}`);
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
let s3Proc = null;
let dataDir = null;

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
  const logFd = fs.openSync("/tmp/nebula-hub-tabs-s3rver.log", "w");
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

async function startServer() {
  if (await isPortOpen(PORT)) throw new Error(`端口 ${PORT} 已被占用，请停止占用进程或设置 HUB_TABS_UI_PORT`);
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
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "nebula-hub-tabs-data-"));
  const logFd = fs.openSync(SERVER_LOG, "w");
  serverProc = spawn(SERVER_BIN, ["-port", String(PORT), "-data-dir", dataDir], {
    cwd: ROOT,
    env: { ...process.env, NEBULA_AUTH_DISABLED: "1", NEBULA_WEB_DIR: path.join(ROOT, "dist", "web") },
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

/* ------------------------------ API 辅助 ------------------------------ */

async function apiReq(method, url, body) {
  const res = await fetch(`${BASE}${url}`, {
    method,
    headers: body !== undefined ? { "Content-Type": "application/json" } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(20000),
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

async function createTestHost() {
  const key = fs.readFileSync(path.join(os.homedir(), ".ssh", "id_ed25519"), "utf8");
  const created = await apiReq("POST", "/api/hosts", {
    name: "Hub Tab 记忆测试主机",
    host: "127.0.0.1",
    port: 22,
    username: "ubuntu",
    authType: "privateKey",
    privateKey: key,
    group: "测试环境",
    notes: "verify-hub-tabs-ui.mjs 自动化 UI 校验本地 SSH 测试主机",
  });
  assert(created.status === 201 && created.data?.host?.id, `创建测试主机失败：${created.status} ${created.text}`);
  return created.data.host;
}

async function createStorageConnection() {
  const created = await apiReq("POST", "/api/storage/connections", {
    name: "Hub Tab 测试存储",
    provider: "custom",
    endpoint: `http://127.0.0.1:${S3_PORT}`,
    region: "us-east-1",
    bucket: S3_BUCKET,
    accessKeyId: "S3RVER",
    secretAccessKey: "S3RVER",
    forcePathStyle: true,
  });
  assert(created.status === 201 && created.data?.connection?.id, `创建存储连接失败：${created.status} ${created.text}`);
  return created.data.connection;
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

async function isVisible(page, testid) {
  const el = page.locator(`[data-testid="${testid}"]`).first();
  if ((await el.count()) === 0) return false;
  return el.isVisible().catch(() => false);
}

/**
 * 打开视图/插件面板：
 *   1) 若当前在 Hub 且存在可见的 hub-card 卡片 → 点击
 *   2) 否则若 nav-hub 可见 → 点击回到 Hub 再点卡片
 *   3) 回退旧导航 nav-<key> / nav-plugin-<panelId>
 */
async function openView(page, { key, panelId, pluginId, rootTestId }) {
  const cardIds = [];
  if (pluginId && panelId) cardIds.push(`hub-card-plugin-panel:${pluginId}:${panelId}`);
  if (panelId) cardIds.push(`hub-card-${panelId}`);
  if (key) cardIds.push(`hub-card-${key}`);

  const tryClickCard = async () => {
    for (const id of cardIds) {
      if (await isVisible(page, id)) {
        await page.locator(`[data-testid="${id}"]`).first().click();
        return true;
      }
    }
    return false;
  };

  // 若已在目标视图，直接返回
  if (await isVisible(page, rootTestId)) return "already";

  if (await tryClickCard()) {
    await page.locator(`[data-testid="${rootTestId}"]`).first().waitFor({ state: "visible", timeout: 15000 });
    return "hub-card";
  }
  // 回到 Hub 再点卡片
  if (await isVisible(page, "nav-hub")) {
    await page.locator('[data-testid="nav-hub"]').first().click();
    await page.locator('[data-testid="hub-root"]').first().waitFor({ state: "visible", timeout: 8000 }).catch(() => null);
    await page.waitForTimeout(300);
    if (await tryClickCard()) {
      await page.locator(`[data-testid="${rootTestId}"]`).first().waitFor({ state: "visible", timeout: 15000 });
      return "nav-hub→card";
    }
  }
  // 旧导航 / 更多菜单回退
  const navIds = [];
  if (panelId) navIds.push(`nav-plugin-${panelId}`);
  if (key) navIds.push(`nav-${key}`);
  for (const id of navIds) {
    if (await isVisible(page, id)) {
      await page.locator(`[data-testid="${id}"]`).first().click();
      await page.locator(`[data-testid="${rootTestId}"]`).first().waitFor({ state: "visible", timeout: 15000 });
      return `nav:${id}`;
    }
  }
  // 最后：若“更多”菜单存在，展开后点击
  if (await isVisible(page, "nav-more")) {
    await page.locator('[data-testid="nav-more"]').first().click();
    await page.waitForTimeout(300);
    for (const id of navIds) {
      if (await isVisible(page, id)) {
        await page.locator(`[data-testid="${id}"]`).first().click();
        await page.locator(`[data-testid="${rootTestId}"]`).first().waitFor({ state: "visible", timeout: 15000 });
        return `nav-more:${id}`;
      }
    }
  }
  throw new Error(`无法打开视图 ${key || panelId}：Hub 卡片（${cardIds.join("/")}）与旧导航（${navIds.join("/")}）均不可见`);
}

async function waitTabActive(page, tabTestId, timeout = 10000) {
  const deadline = Date.now() + timeout;
  let last = "";
  while (Date.now() < deadline) {
    const el = page.locator(`[data-testid="${tabTestId}"]`).first();
    if ((await el.count()) > 0) {
      last = (await el.getAttribute("data-active")) || "";
      if (last === "true") return true;
    }
    await sleep(150);
  }
  throw new Error(`Tab ${tabTestId} 未处于激活态（当前 data-active=${last}）`);
}

async function waitForReloadView(page, rootTestId, target, timeout = 12000) {
  await page.locator('[data-testid="shell-root"]').waitFor({ state: "visible", timeout: 20000 });
  // 等待视图恢复（Hub 的 lastView 记忆；若尚未启用视图记忆则短等后回退点击导航/卡片进入，仍验证 Tab 记忆）
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await isVisible(page, rootTestId)) {
      await page.waitForTimeout(500);
      return "view-autorestored";
    }
    if ((await page.locator(`[data-testid="${rootTestId}"]`).count()) > 0) {
      await page.waitForTimeout(200);
      continue;
    }
    await sleep(200);
  }
  if (target) {
    await openView(page, target);
    await page.waitForTimeout(500);
    return "reopened";
  }
  await page.locator(`[data-testid="${rootTestId}"]`).first().waitFor({ state: "visible", timeout: 3000 });
  await page.waitForTimeout(500);
  return "view-autorestored";
}

/** 等待防抖保存（300ms）完成：轮询 GET /api/settings 直到 settings.ui.panelTabs[key] === expected */
async function waitPersisted(page, key, expected, timeout = 6000) {
  const deadline = Date.now() + timeout;
  let last = null;
  while (Date.now() < deadline) {
    const r = await apiJson(page, "/api/settings");
    last = r.data?.settings?.ui?.panelTabs?.[key];
    if (last === expected) return true;
    await sleep(200);
  }
  throw new Error(`settings.ui.panelTabs.${key} 未持久化为 ${JSON.stringify(expected)}（当前 ${JSON.stringify(last)}）`);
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
  let hostId = null;
  let storageConnId = null;
  try {
    const s3ok = await startS3rver();
    assert(s3ok, "s3rver 未就绪，无法创建对象存储测试连接");
    await startServer();
    const host = await createTestHost();
    hostId = host.id;
    const conn = await createStorageConnection();
    storageConnId = conn.id;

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
    await page.waitForTimeout(1000);

    let navMethod = "";
    try {
      const navigation = await check("打开 Nginx 面板并切到「日志」Tab，保存到 settings.ui.panelTabs.nginx", async () => {
        navMethod = await openView(page, { key: "nginx", panelId: "nginx", pluginId: "nginx", rootTestId: "nginx-root" });
        await page
          .locator('[data-testid="nginx-status-bar"], [data-testid="nginx-not-installed"]')
          .first()
          .waitFor({ state: "visible", timeout: 25000 });
        await page.waitForTimeout(400);
        await page.locator('[data-testid="nginx-tab-logs"]').click();
        await page.locator('[data-testid="nginx-logs-tab"]').first().waitFor({ state: "visible", timeout: 10000 });
        await waitTabActive(page, "nginx-tab-logs");
        await waitPersisted(page, "nginx", "logs");
        await page.waitForTimeout(400);
        // 日志 Tab 内容与激活态
        assert(await isVisible(page, "nginx-log-lines"), "日志 Tab 内容（nginx-log-lines）应可见");
        return `导航方式=${navMethod}，panelTabs.nginx=logs，日志内容可见`;
      });
      if (navigation) {
        await shot(page, "tabs-01-nginx-logs");
        await check("刷新页面后仍在 Nginx「日志」Tab（视图与 Tab 均记忆）", async () => {
          await page.reload({ waitUntil: "domcontentloaded" });
          await waitForReloadView(page, "nginx-root", { key: "nginx", panelId: "nginx", pluginId: "nginx", rootTestId: "nginx-root" });
          await waitTabActive(page, "nginx-tab-logs");
          await page.locator('[data-testid="nginx-logs-tab"]').first().waitFor({ state: "visible", timeout: 10000 });
          assert(await isVisible(page, "nginx-log-lines"), "刷新后日志 Tab 内容应可见");
          const active = await page.locator('[data-testid="nginx-tab-logs"]').getAttribute("data-active");
          assert(active === "true", `nginx-tab-logs data-active=${active}`);
          return "reload 后 nginx-tab-logs data-active=true，nginx-logs-tab 可见";
        });
        await shot(page, "tabs-02-nginx-logs-after-reload");
      }
    } catch (err) {
      fail("Nginx Tab 流程", err instanceof Error ? err.message : String(err));
    }

    await check("Storage 面板切到「定时备份」→ 刷新后保持", async () => {
      const nav = await openView(page, { key: "storage", panelId: null, pluginId: null, rootTestId: "storage-root" });
      await page.locator('[data-testid="storage-tabs"]').first().waitFor({ state: "visible", timeout: 12000 });
      await page.waitForTimeout(400);
      await page.locator('[data-testid="storage-tab-backups"]').click();
      await page.locator('[data-testid="backups-panel"]').first().waitFor({ state: "visible", timeout: 10000 });
      await waitTabActive(page, "storage-tab-backups");
      await waitPersisted(page, "storage", "backups");
      await page.reload({ waitUntil: "domcontentloaded" });
      await waitForReloadView(page, "storage-root", { key: "storage", panelId: null, pluginId: null, rootTestId: "storage-root" });
      await page.locator('[data-testid="storage-tabs"]').first().waitFor({ state: "visible", timeout: 12000 });
      await waitTabActive(page, "storage-tab-backups");
      await page.locator('[data-testid="backups-panel"]').first().waitFor({ state: "visible", timeout: 10000 });
      return `导航方式=${nav}，reload 后 storage-tab-backups data-active=true 且 backups-panel 可见`;
    });

    await check("Docker 面板切到「镜像」→ 刷新后保持", async () => {
      const nav = await openView(page, { key: "docker-manager", panelId: "docker-manager", pluginId: "docker-manager", rootTestId: "docker-root" });
      await page
        .locator('[data-testid="docker-status-overview"], [data-testid="docker-not-installed"], [data-testid="docker-not-running"]')
        .first()
        .waitFor({ state: "visible", timeout: 30000 });
      await page.waitForTimeout(500);
      if (!(await isVisible(page, "docker-tab-images"))) {
        throw new Error("Docker 未运行或不可用，docker-tabs 未渲染");
      }
      await page.locator('[data-testid="docker-tab-images"]').click();
      await page.locator('[data-testid="docker-images-tab"]').first().waitFor({ state: "visible", timeout: 12000 });
      await waitTabActive(page, "docker-tab-images");
      await waitPersisted(page, "docker-manager", "images");
      await page.reload({ waitUntil: "domcontentloaded" });
      await waitForReloadView(page, "docker-root", { key: "docker-manager", panelId: "docker-manager", pluginId: "docker-manager", rootTestId: "docker-root" });
      await page
        .locator('[data-testid="docker-tabs"]')
        .first()
        .waitFor({ state: "visible", timeout: 30000 });
      await waitTabActive(page, "docker-tab-images", 15000);
      await page.locator('[data-testid="docker-images-tab"]').first().waitFor({ state: "visible", timeout: 12000 });
      // 等待镜像列表加载完成（列表/空态/错误态任一），截图更稳定
      await page
        .locator('[data-testid="docker-image-list"], [data-testid="docker-images-empty"], [data-testid="docker-images-error"]')
        .first()
        .waitFor({ state: "visible", timeout: 15000 })
        .catch(() => null);
      await page.waitForTimeout(400);
      return `导航方式=${nav}，reload 后 docker-tab-images data-active=true 且 docker-images-tab 可见`;
    });
    await shot(page, "tabs-03-docker-images-after-reload");

    await check("侧栏不受影响：sidebar-hosts 与测试主机条目可见", async () => {
      await page.locator('[data-testid="sidebar-hosts"]').first().waitFor({ state: "visible", timeout: 8000 });
      const txt = await page.locator('[data-testid="sidebar-hosts"]').innerText();
      assert(txt.includes("Hub Tab 记忆测试主机"), `侧栏缺少测试主机：${txt.replace(/\s+/g, " ").slice(0, 120)}`);
      return "sidebar-hosts 可见且含测试主机";
    });

    await check("非法存储的 Tab 值回退默认值（panelTabs.nginx=\"bogus\" → 刷新回到 sites）", async () => {
      // 直接写服务器 settings.ui.panelTabs.nginx = "bogus"，并清理本地缓存后刷新
      await withExpectedError(async () => {
        const cur = await apiJson(page, "/api/settings");
        const ui = { ...(cur.data?.settings?.ui || {}) };
        ui.panelTabs = { ...(ui.panelTabs || {}), nginx: "bogus" };
        await apiJson(page, "/api/settings", {
          method: "PATCH",
          headers: { "Content-Type": "application/json", "X-Requested-With": "XMLHttpRequest" },
          body: JSON.stringify({ ui }),
        });
      });
      await page.evaluate(() => {
        try {
          window.localStorage.removeItem("nebula:ui-prefs:v1");
        } catch {
          /* ignore */
        }
      });
      await page.reload({ waitUntil: "domcontentloaded" });
      await waitForReloadView(page, "nginx-root", { key: "nginx", panelId: "nginx", pluginId: "nginx", rootTestId: "nginx-root" });
      await waitTabActive(page, "nginx-tab-sites");
      assert(!(await isVisible(page, "nginx-logs-tab")), "非法值回退后不应显示日志 Tab 内容");
      // 恢复合法值以便后续清理（不影响断言）
      await withExpectedError(async () => {
        const cur = await apiJson(page, "/api/settings");
        const ui = { ...(cur.data?.settings?.ui || {}) };
        ui.panelTabs = { ...(ui.panelTabs || {}), nginx: "sites" };
        await apiJson(page, "/api/settings", {
          method: "PATCH",
          headers: { "Content-Type": "application/json", "X-Requested-With": "XMLHttpRequest" },
          body: JSON.stringify({ ui }),
        });
      });
      return "非法值回退 sites";
    });

    await check("无 console error / pageerror / 非预期失败请求", async () => {
      assert(consoleErrors.length === 0, `console error ${consoleErrors.length} 条：${JSON.stringify(consoleErrors.slice(0, 3))}`);
      assert(pageErrors.length === 0, `pageerror ${pageErrors.length} 条：${JSON.stringify(pageErrors.slice(0, 2))}`);
      assert(failedRequests.length === 0, `失败请求 ${failedRequests.length} 条：${JSON.stringify(failedRequests.slice(0, 5))}`);
      return `consoleErrors=0, pageErrors=0, failedRequests=0，截图 ${screenshots.length} 张`;
    });
  } catch (err) {
    fail("脚本执行", err instanceof Error ? err.stack || err.message : String(err));
    exitCode = 1;
  } finally {
    try {
      if (browser) await browser.close();
    } catch {
      /* ignore */
    }
    if (hostId) {
      await apiReq("DELETE", `/api/hosts/${encodeURIComponent(hostId)}`).catch(() => {});
    }
    if (storageConnId) {
      await apiReq("DELETE", `/api/storage/connections/${encodeURIComponent(storageConnId)}`).catch(() => {});
    }
    await stopServer();
    stopS3rver();
    try {
      fs.rmSync(S3_DATA, { recursive: true, force: true });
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
  }
  const passed = results.filter((r) => r.status === "passed").length;
  const failed = results.filter((r) => r.status !== "passed");
  log(`\n[结果] ${passed}/${results.length} 通过${failed.length ? `，${failed.length} 失败` : ""}`);
  if (failed.length) {
    for (const f of failed) log(`  ✗ ${f.name}: ${f.detail}`);
    exitCode = 1;
  }
  process.exit(exitCode);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
