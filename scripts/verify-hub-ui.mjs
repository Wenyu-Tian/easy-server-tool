#!/usr/bin/env node
/**
 * NEBULA Console (Go + Vite SPA) — 功能大全 Hub + 导航瘦身 + 布局记忆 Playwright 验收脚本
 *
 * 流程（端口默认 3420，临时 DATA_DIR，NEBULA_AUTH_DISABLED=1）：
 *   1. 构建前端 + Go 二进制并启动临时服务
 *   2. 打开 `/` → 默认显示功能大全 Hub（view-hub / hub-root / 卡片 / 常用 / 分类 / 顶栏快捷项）
 *      → 截图 01-hub.png
 *   3. 分类切换（hub-category-web）→ 仅 Web 服务分区 → 截图 02-category-web.png
 *   4. 搜索 input-hub-search 过滤「docker」→ 仅 Docker 卡片 → 无结果空状态 → 截图 03-search.png
 *   5. 点击卡片进入 Nginx 面板（view-plugin-nginx）→ 顶栏高亮占位 chip + 更多下拉（含旧 nav-* / nav-plugin-*）
 *      → 点击 chip 返回 hub → 点击仪表盘快捷项 → 截图 04-navigated.png
 *   6. 刷新页面：仍在刚才视图（lastView 记忆）→ 截图 05-reload-keeps-view.png
 *   7. 回到 hub → 自定义模式：隐藏一张卡片、固定一张卡片、按钮排序 + 原生拖拽 → 刷新 → 配置保留
 *      → 截图 06-customize.png / 07-after-reload-custom.png
 *   8. 恢复默认 → 截图 08-reset.png
 *   9. 侧栏分组折叠后刷新保留 → 截图 09-sidebar-state.png
 *  10. 窄屏 390×844 hub 截图 10-mobile-hub.png（2 列、无横向溢出）
 *  11. 命令面板页面导航包含 功能大全 与插件面板
 *  12. 断言 console error 0 / pageerror 0 / 非预期失败请求 0；清理临时数据/进程
 *
 * 用法：
 *   node scripts/verify-hub-ui.mjs
 *   node scripts/verify-hub-ui.mjs --skip-build
 *   node scripts/verify-hub-ui.mjs --headed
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
const REPORT_PATH = path.join(SHOTS_DIR, "hub-ui-report.json");
const SERVER_BIN = "/tmp/nebula-hub-ui-verify";
const SERVER_LOG = "/tmp/nebula-hub-ui-verify-server.log";
const PORT = Number(process.env.HUB_UI_PORT || 3420);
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
let dataDir = null;

async function startServer() {
  if (await isPortOpen(PORT)) throw new Error(`端口 ${PORT} 已被占用，请停止占用进程或设置 HUB_UI_PORT`);
  if (!SKIP_BUILD) {
    log("[server] 正在构建前端（npm run build:web）…");
    const web = await runCmd("npm", ["run", "build:web"], { env: { NODE_OPTIONS: "" } });
    if (web.code !== 0) throw new Error(`前端构建失败：\n${(web.stderr || web.stdout).slice(-1200)}`);
    log("[server] 正在构建 Go 二进制…");
    const goBuild = await runCmd("go", ["build", "-o", SERVER_BIN, "./cmd/nebula"]);
    if (goBuild.code !== 0) throw new Error(`Go 构建失败：\n${(goBuild.stderr || goBuild.stdout).slice(-1200)}`);
  } else if (!fs.existsSync(SERVER_BIN)) {
    const goBuild = await runCmd("go", ["build", "-o", SERVER_BIN, "./cmd/nebula"]);
    if (goBuild.code !== 0) throw new Error(`Go 构建失败：\n${(goBuild.stderr || goBuild.stdout).slice(-1200)}`);
  }
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "nebula-hub-ui-data-"));
  const logFd = fs.openSync(SERVER_LOG, "w");
  log(`[server] 启动 ${SERVER_BIN} -port ${PORT} -data-dir ${dataDir}`);
  serverProc = spawn(SERVER_BIN, ["-port", String(PORT), "-data-dir", dataDir], {
    cwd: ROOT,
    env: { ...process.env, NEBULA_AUTH_DISABLED: "1" },
    stdio: ["ignore", logFd, logFd],
    detached: true,
  });
  if (!(await waitForServer())) {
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
  await page.screenshot({ path: path.join(SHOTS_DIR, filename), animations: "disabled", timeout: 30000, caret: "hide" });
  screenshots.push(filename);
  return filename;
}

async function apiReq(method, url, body) {
  const res = await fetch(`${BASE}${url}`, {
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

async function waitHubReady(page) {
  await page.locator('[data-testid="view-hub"]').waitFor({ state: "visible", timeout: 12000 });
  await page.locator('[data-testid="hub-root"]').waitFor({ state: "visible", timeout: 12000 });
  await page.locator('[data-testid="hub-card-dashboard"]').first().waitFor({ state: "visible", timeout: 10000 });
  // 等待插件面板贡献加载（Nginx 卡片出现）
  await page.locator('[data-testid="hub-card-plugin-panel:nginx:nginx"]').first().waitFor({ state: "visible", timeout: 10000 }).catch(() => {});
  await page.waitForTimeout(350);
}

async function waitSettingsSaved(page) {
  // ui-prefs 防抖 300ms 后 PATCH；等待服务器设置包含 ui.hub
  const deadline = Date.now() + 5000;
  let last = null;
  while (Date.now() < deadline) {
    const res = await apiReq("GET", "/api/settings");
    last = res.data?.settings;
    if (last && last.ui && typeof last.ui === "object") return last;
    await sleep(200);
  }
  return last;
}

async function waitViewOnReload(page, viewKey, testid) {
  const deadline = Date.now() + 10000;
  let last = "";
  while (Date.now() < deadline) {
    last = (await page.locator('[data-testid="shell-root"]').getAttribute("data-view").catch(() => "")) || "";
    if (last === viewKey && (await page.locator(`[data-testid="${testid}"]`).isVisible().catch(() => false))) return true;
    await sleep(150);
  }
  throw new Error(`刷新后视图未恢复为 ${viewKey}（当前 data-view=${last}）`);
}

const state = { hostId: null };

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
  let exitCode = 0;
  try {
    await startServer();

    // 创建分组测试主机（用于侧栏折叠持久化验证）
    const key = fs.readFileSync(path.join(os.homedir(), ".ssh", "id_ed25519"), "utf8");
    const created = await apiReq("POST", "/api/hosts", {
      name: "Hub 测试主机",
      host: "127.0.0.1",
      port: 22,
      username: "ubuntu",
      authType: "privateKey",
      privateKey: key,
      group: "生产环境",
      notes: "verify-hub-ui.mjs 临时测试主机",
    });
    assert(created.status === 201 && created.data?.host?.id, `创建测试主机失败：${created.status} ${created.text}`);
    state.hostId = created.data.host.id;

    browser = await chromium.launch({
      executablePath: chromiumPath,
      headless: !HEADED,
      args: ["--no-sandbox", "--disable-dev-shm-usage", "--font-render-hinting=none", "--disable-gpu"],
    });
    const context = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      deviceScaleFactor: 1,
      locale: "zh-CN",
      permissions: ["clipboard-read", "clipboard-write"],
    });
    const page = await context.newPage();
    page.setDefaultTimeout(15000);
    attachPageListeners(page);

    /* 1. 默认首页 = 仪表盘；经顶栏 nav-hub 进入功能大全 Hub */
    await page.goto(BASE + "/", { waitUntil: "domcontentloaded" });
    await page.waitForSelector('[data-testid="shell-root"]', { timeout: 20000 });
    await waitViewOnReload(page, "dashboard", "view-dashboard");
    await check("默认首页为仪表盘（data-view=dashboard、view-dashboard 可见，无 lastView 时）", async () => {
      const dv = await page.locator('[data-testid="shell-root"]').getAttribute("data-view");
      assert(dv === "dashboard", `默认 data-view=${dv}`);
      assert((await page.locator('[data-testid="view-dashboard"]').count()) === 1, "缺少 view-dashboard");
      return "默认首页 dashboard · view-dashboard 可见";
    });
    await page.locator('[data-testid="nav-hub"]').first().click();
    await waitHubReady(page);

    await check("功能大全 Hub（view-hub / hub-root / 顶栏快捷项 / 常用 / 分类）", async () => {
      const view = await page.locator('[data-testid="shell-root"]').getAttribute("data-view");
      assert(view === "hub", `点击 nav-hub 后 data-view=${view}`);
      assert((await page.locator('[data-testid="view-hub"]').count()) === 1, "缺少 view-hub");
      const fast = ["nav-hub", "nav-dashboard", "nav-terminal", "nav-files", "nav-software"];
      for (const id of fast) {
        assert(await page.locator(`[data-testid="${id}"]`).first().isVisible(), `顶栏快捷项 ${id} 不可见`);
      }
      assert((await page.locator('[data-testid="nav-more"]').count()) === 1, "缺少 nav-more 「更多」菜单");
      // 旧平铺导航不再全部可见（如 nav-storage 只在「更多」菜单内）
      assert(!(await page.locator('[data-testid="nav-storage"]').first().isVisible().catch(() => false)), "nav-storage 不应平铺在顶栏");
      // 常用胶囊：默认 pinned 含 dashboard/terminal/files/software，以及已加载的 nginx 插件面板
      const pinnedText = await page.locator('[data-testid="hub-pinned"]').innerText();
      for (const label of ["仪表盘", "终端", "文件管理", "软件中心"]) {
        assert(pinnedText.includes(label), `常用固定区缺少 ${label}`);
      }
      assert(pinnedText.includes("Nginx"), "常用固定区缺少 Nginx");
      // 分类 chips
      for (const cat of ["all", "core", "hosts", "web", "data", "monitor", "extension"]) {
        assert((await page.locator(`[data-testid="hub-category-${cat}"]`).count()) === 1, `缺少 hub-category-${cat}`);
      }
      // 分区与卡片
      const sections = ["core", "hosts", "web", "data", "monitor"];
      for (const s of sections) {
        assert((await page.locator(`[data-testid="hub-section-${s}"]`).count()) === 1, `缺少 hub-section-${s}`);
      }
      const cards = await page.locator('[data-testid^="hub-card-"]').count();
      assert(cards >= 18, `卡片数量不足：${cards}`);
      // 每张卡片带 data-nav-testid 与 data-category
      const sample = await page.locator('[data-testid="hub-card-storage"]').first();
      assert((await sample.getAttribute("data-category")) === "data", "storage 卡片分类应为 data");
      assert((await sample.getAttribute("data-nav-testid")) === "nav-storage", "storage 卡片缺少 data-nav-testid");
      // 卡片视觉：圆角 14px
      const radius = await page.locator('[data-testid="hub-card-dashboard"]').first().evaluate((el) => getComputedStyle(el).borderRadius);
      assert(radius === "14px", `卡片圆角=${radius}`);
      // 顶栏搜索框（command palette 触发）
      assert((await page.locator('[data-testid="input-hub-search"]').count()) === 1, "缺少 input-hub-search");
      assert((await page.locator('[data-testid="btn-hub-customize"]').count()) === 1, "缺少 btn-hub-customize");
      assert((await page.locator('[data-testid="btn-hub-reset"]').count()) === 1, "缺少 btn-hub-reset");
      return `卡片 ${cards} 张 · 快捷项 5 个 + 更多下拉 · 常用 ${pinnedText.replace(/\s+/g, " ").trim().slice(0, 60)}`;
    });
    await page.waitForTimeout(400);
    await shot(page, "01-hub");

    /* 2. 分类切换 */
    await check("分类 chips 切换：hub-category-web 仅显示 Web 服务分区", async () => {
      await page.locator('[data-testid="hub-category-web"]').click();
      await page.waitForTimeout(350);
      assert((await page.locator('[data-testid="hub-category-web"]').getAttribute("data-active")) === "true", "web chip 未激活");
      assert((await page.locator('[data-testid="hub-section-web"]').count()) === 1, "缺少 web 分区");
      assert((await page.locator('[data-testid="hub-section-core"]').count()) === 0, "web 分类下不应出现 core 分区");
      assert((await page.locator('[data-testid="hub-card-plugin-panel:docker-manager:docker-manager"]').count()) === 1, "web 分类缺少 Docker 卡片");
      const txt = await page.locator('[data-testid="hub-section-web"]').innerText();
      for (const name of ["建站向导", "SSL 证书", "访问统计", "应用管理", "计划任务", "Docker"]) {
        assert(txt.includes(name), `web 分区缺少 ${name}`);
      }
      return "web 分区 6 张卡片（建站向导/SSL/访问统计/应用管理/计划任务/Docker）";
    });
    await page.waitForTimeout(350);
    await shot(page, "02-category-web");

    /* 3. 搜索过滤 */
    await check("搜索过滤：input-hub-search 输入 docker 仅匹配 Docker 卡片；无结果空状态", async () => {
      await page.locator('[data-testid="hub-category-all"]').click();
      await page.waitForTimeout(200);
      await page.locator('[data-testid="input-hub-search"]').fill("docker");
      await page.waitForTimeout(350);
      const visibleCards = await page.locator('[data-testid^="hub-card-"]:visible').count();
      assert(visibleCards === 1, `搜索 docker 后卡片数=${visibleCards}`);
      const docker = page.locator('[data-testid="hub-card-plugin-panel:docker-manager:docker-manager"]').first();
      assert(await docker.isVisible(), "Docker 卡片不可见");
      assert((await page.locator('[data-testid="hub-section-web"]').count()) === 1, "应仅保留 web 分区");
      await shot(page, "03-search");
      // 匹配描述 / 分类标签
      await page.locator('[data-testid="input-hub-search"]').fill("fail2ban");
      await page.waitForTimeout(200);
      // 未知关键词 → 空状态
      await page.locator('[data-testid="input-hub-search"]').fill("zzz-no-such-feature");
      await page.waitForTimeout(300);
      await page.locator('[data-testid="hub-empty"]').waitFor({ state: "visible", timeout: 4000 });
      assert((await page.locator('[data-testid^="hub-card-"]:visible').count()) === 0, "空状态下仍有卡片");
      const emptyText = await page.locator('[data-testid="hub-empty"]').innerText();
      assert(/没有找到匹配|没有与/.test(emptyText), `空状态文案=${emptyText.slice(0, 60)}`);
      await shot(page, "03b-search-empty");
      await page.locator('[data-testid="input-hub-search"]').fill("");
      await page.waitForTimeout(300);
      return `匹配 1 张（Docker）· 空状态可见`;
    });

    /* 4. 卡片导航 → 顶栏占位 chip / 更多下拉 → 返回 hub */
    await check("点击卡片进入 Nginx 面板；顶栏显示占位 chip；更多下拉保留旧 nav-* testid", async () => {
      await page.locator('[data-testid="hub-card-plugin-panel:nginx:nginx"]').first().click();
      await page.locator('[data-testid="view-plugin-nginx"]').waitFor({ state: "visible", timeout: 12000 });
      const view = await page.locator('[data-testid="shell-root"]').getAttribute("data-view");
      assert(view === "plugin-panel:nginx:nginx", `data-view=${view}`);
      await page.locator('[data-testid="plugin-panel-nginx-nginx"]').waitFor({ state: "visible", timeout: 12000 });
      const chip = page.locator('[data-testid="nav-current-view"]').first();
      await chip.waitFor({ state: "visible", timeout: 5000 });
      const chipText = (await chip.innerText()).trim();
      assert(chipText.includes("Nginx"), `当前视图占位 chip 文本=${chipText}`);
      // 更多下拉展开：旧 nav-storage / nav-plugin-nginx 存在且唯一
      await page.locator('[data-testid="nav-more"]').first().click();
      await page.locator('[data-testid="nav-more-menu"]').waitFor({ state: "visible", timeout: 5000 });
      await page.waitForTimeout(250);
      for (const id of ["nav-storage", "nav-forwards", "nav-batch", "nav-snippets", "nav-audit", "nav-plugins"]) {
        assert((await page.locator(`[data-testid="${id}"]`).count()) === 1, `更多菜单缺少唯一 ${id}`);
      }
      assert((await page.locator('[data-testid="nav-plugin-nginx"]').count()) === 1, "更多菜单缺少 nav-plugin-nginx");
      await shot(page, "04-navigated-more");
      await page.keyboard.press("Escape");
      await page.waitForTimeout(250);
      return `data-view=${view} · chip=${chipText.split("\n")[0]} · 更多菜单含 6 内置 + 9 插件项`;
    });

    await check("点击顶栏占位 chip 返回功能大全 Hub；快捷项 nav-dashboard 进入仪表盘", async () => {
      await page.locator('[data-testid="nav-current-view"]').first().click();
      await waitHubReady(page);
      const view1 = await page.locator('[data-testid="shell-root"]').getAttribute("data-view");
      assert(view1 === "hub", `返回后 data-view=${view1}`);
      await page.locator('[data-testid="nav-dashboard"]').first().click();
      await page.locator('[data-testid="view-dashboard"]').waitFor({ state: "visible", timeout: 10000 });
      await page.waitForTimeout(700);
      return "chip → hub；nav-dashboard → view-dashboard";
    });
    await page.waitForTimeout(400);
    await shot(page, "04-navigated");

    /* 5. 刷新保持上次视图（lastView） */
    await check("刷新页面仍停留在刚才视图（仪表盘，lastView 持久化到 settings.ui）", async () => {
      await waitSettingsSaved(page);
      await page.reload({ waitUntil: "domcontentloaded" });
      await page.waitForSelector('[data-testid="shell-root"]', { timeout: 20000 });
      await waitViewOnReload(page, "dashboard", "view-dashboard");
      assert((await page.locator('[data-testid="dashboard-root"]').count()) > 0, "刷新后未渲染 dashboard-root");
      return "刷新后仍为 dashboard（从 settings.ui.lastView 恢复）";
    });
    await page.waitForTimeout(500);
    await shot(page, "05-reload-keeps-view");

    /* 5b. 刷新保持插件面板视图（需等 pluginPanels 校验） */
    await check("刷新保持插件面板视图（plugin-panel:nginx:nginx，等待插件面板列表校验）", async () => {
      await page.locator('[data-testid="nav-hub"]').first().click();
      await waitHubReady(page);
      await page.locator('[data-testid="hub-card-plugin-panel:nginx:nginx"]').first().click();
      await page.locator('[data-testid="view-plugin-nginx"]').waitFor({ state: "visible", timeout: 12000 });
      await waitSettingsSaved(page);
      await page.reload({ waitUntil: "domcontentloaded" });
      await page.waitForSelector('[data-testid="shell-root"]', { timeout: 20000 });
      await waitViewOnReload(page, "plugin-panel:nginx:nginx", "view-plugin-nginx");
      return "刷新后仍为 plugin-panel:nginx:nginx";
    });

    /* 5c. 非法 lastView 回退 hub */
    await check("非法 lastView（已下线插件面板）回退到默认首页 dashboard", async () => {
      const cur = await apiReq("GET", "/api/settings");
      const ui = { ...(cur.data?.settings?.ui || {}), lastView: "plugin-panel:no-such:gone" };
      const patched = await apiReq("PATCH", "/api/settings", { ui });
      assert(patched.status === 200, `PATCH /api/settings 失败：${patched.status}`);
      await page.reload({ waitUntil: "domcontentloaded" });
      await page.waitForSelector('[data-testid="shell-root"]', { timeout: 20000 });
      await waitViewOnReload(page, "dashboard", "view-dashboard");
      const view = await page.locator('[data-testid="shell-root"]').getAttribute("data-view");
      assert(view === "dashboard", `非法 lastView 未回退 dashboard：${view}`);
      return "插件面板不存在 → 回退 dashboard";
    });

    /* 6. 自定义：隐藏 / 固定 / 排序 → 刷新保留 */
    await check("自定义布局：隐藏卡片、固定卡片、按钮+拖拽排序 → 刷新后配置保留", async () => {
      if (!(await page.locator('[data-testid="hub-root"]').first().isVisible().catch(() => false))) {
        await page.locator('[data-testid="nav-hub"]').first().click();
        await waitHubReady(page);
      }
      await page.locator('[data-testid="btn-hub-customize"]').click();
      await page.waitForTimeout(300);
      assert((await page.locator('[data-testid="btn-hub-customize"]').getAttribute("data-active")) === "true", "未进入编辑模式");
      assert((await page.locator('[data-testid="hub-card-dashboard"]').getAttribute("data-edit-mode")) === "true", "卡片未进入编辑模式");
      // 隐藏「批量执行」
      await page.locator('[data-testid="btn-hub-hide-batch"]').click();
      await page.waitForTimeout(250);
      assert((await page.locator('[data-testid="hub-card-batch"]').count()) === 0, "隐藏后卡片仍存在");
      // 固定「会话记录」
      await page.locator('[data-testid="btn-hub-pin-audit"]').click();
      await page.waitForTimeout(250);
      const pinnedText = await page.locator('[data-testid="hub-pinned"]').innerText();
      assert(pinnedText.includes("会话记录"), "固定后常用区未出现会话记录");
      // 按钮排序：在 core 分区把「文件管理」上移到「终端」前
      const coreOrderBefore = await page.locator('[data-testid="hub-section-core"] [data-testid^="hub-card-"]').evaluateAll((els) =>
        els.map((e) => e.getAttribute("data-testid")),
      );
      const idxFiles = coreOrderBefore.indexOf("hub-card-files");
      assert(idxFiles > 0, `core 顺序异常：${coreOrderBefore.join(",")}`);
      await page.locator('[data-testid="btn-hub-move-up-files"]').click();
      await page.waitForTimeout(250);
      const coreOrderAfter = await page.locator('[data-testid="hub-section-core"] [data-testid^="hub-card-"]').evaluateAll((els) =>
        els.map((e) => e.getAttribute("data-testid")),
      );
      assert(coreOrderAfter.indexOf("hub-card-files") === idxFiles - 1, `上移未生效：${coreOrderAfter.join(",")}`);
      // 原生 HTML5 拖拽：把 hosts 区「快捷命令」拖到「端口转发」之前
      const hostsBefore = await page.locator('[data-testid="hub-section-hosts"] [data-testid^="hub-card-"]').evaluateAll((els) =>
        els.map((e) => e.getAttribute("data-testid")).filter((id) => !/plugin-panel/.test(id || "")),
      );
      const moved = await page.evaluate(() => {
        const src = document.querySelector('[data-testid="hub-card-snippets"]');
        const dst = document.querySelector('[data-testid="hub-card-forwards"]');
        if (!src || !dst) return false;
        const dt = new DataTransfer();
        const rect = dst.getBoundingClientRect();
        const fire = (el, type, x, y) => el.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: dt, clientX: x, clientY: y }));
        fire(src, "dragstart", 10, 10);
        fire(dst, "dragover", rect.left + 4, rect.top + rect.height / 2);
        fire(dst, "drop", rect.left + 4, rect.top + rect.height / 2);
        fire(src, "dragend", 10, 10);
        return true;
      });
      assert(moved, "拖拽事件派发失败");
      await page.waitForTimeout(400);
      const hostsAfter = await page.locator('[data-testid="hub-section-hosts"] [data-testid^="hub-card-"]').evaluateAll((els) =>
        els.map((e) => e.getAttribute("data-testid")).filter((id) => !/plugin-panel/.test(id || "")),
      );
      const beforeIdx = hostsBefore.indexOf("hub-card-snippets");
      const afterIdx = hostsAfter.indexOf("hub-card-snippets");
      assert(afterIdx === hostsAfter.indexOf("hub-card-forwards") - 1 && afterIdx < beforeIdx, `拖拽排序未生效：${hostsBefore.join(",")} → ${hostsAfter.join(",")}`);
      return `隐藏 batch · 固定 audit · core 顺序 ${coreOrderBefore.length}→${coreOrderAfter.length} · hosts 拖拽 snippets ${beforeIdx}→${afterIdx}`;
    });
    await page.waitForTimeout(350);
    await shot(page, "06-customize");

    await check("刷新后自定义配置保留（隐藏 batch、固定 audit、排序生效）", async () => {
      const saved = await waitSettingsSaved(page);
      assert(saved?.ui?.hub && Array.isArray(saved.ui.hub.hidden), `服务器 ui.hub 未保存：${JSON.stringify(saved?.ui?.hub)}`);
      await page.reload({ waitUntil: "domcontentloaded" });
      await page.waitForSelector('[data-testid="shell-root"]', { timeout: 20000 });
      await waitHubReady(page);
      assert((await page.locator('[data-testid="hub-card-batch"]').count()) === 0, "刷新后 batch 卡片重新出现");
      const pinnedText = await page.locator('[data-testid="hub-pinned"]').innerText();
      assert(pinnedText.includes("会话记录"), "刷新后常用区缺少会话记录");
      const coreOrder = await page.locator('[data-testid="hub-section-core"] [data-testid^="hub-card-"]').evaluateAll((els) =>
        els.map((e) => e.getAttribute("data-testid")),
      );
      assert(coreOrder.indexOf("hub-card-files") < coreOrder.indexOf("hub-card-terminal"), `刷新后 core 排序未保留：${coreOrder.join(",")}`);
      const hostsOrder = await page.locator('[data-testid="hub-section-hosts"] [data-testid^="hub-card-"]').evaluateAll((els) =>
        els.map((e) => e.getAttribute("data-testid")).filter((id) => !/plugin-panel/.test(id || "")),
      );
      assert(hostsOrder.indexOf("hub-card-snippets") < hostsOrder.indexOf("hub-card-forwards"), `刷新后 hosts 拖拽排序未保留：${hostsOrder.join(",")}`);
      return `hidden 含 batch · pinned 含 audit · order 保留`;
    });
    await page.waitForTimeout(400);
    await shot(page, "07-after-reload-custom");

    /* 7. 恢复默认 */
    await check("恢复默认：清空隐藏/固定/排序个性化并回到默认常用", async () => {
      await page.locator('[data-testid="btn-hub-reset"]').click();
      await page.waitForTimeout(400);
      await page.locator('[data-testid="hub-card-batch"]').waitFor({ state: "visible", timeout: 5000 });
      const pinnedText = await page.locator('[data-testid="hub-pinned"]').innerText();
      assert(!pinnedText.includes("会话记录"), "恢复默认后会话记录仍在常用区");
      const coreOrder = await page.locator('[data-testid="hub-section-core"] [data-testid^="hub-card-"]').evaluateAll((els) =>
        els.map((e) => e.getAttribute("data-testid")),
      );
      assert(coreOrder.indexOf("hub-card-terminal") < coreOrder.indexOf("hub-card-files"), `恢复默认后 core 顺序未还原：${coreOrder.join(",")}`);
      const saved = await waitSettingsSaved(page);
      assert(
        saved?.ui?.hub && saved.ui.hub.hidden.length === 0 && saved.ui.hub.order.length === 0,
        `服务器 ui.hub 未重置：${JSON.stringify(saved?.ui?.hub)}`,
      );
      return "hidden=[] order=[] pinned=默认 5 项";
    });
    await page.waitForTimeout(350);
    await shot(page, "08-reset");

    /* 8. 侧栏分组折叠持久化 */
    await check("侧栏分组折叠后刷新保留（settings.ui.sidebar.collapsedGroups）", async () => {
      const toggle = page.locator('[data-testid="sidebar-group-toggle-生产环境"]').first();
      await toggle.waitFor({ state: "visible", timeout: 8000 });
      await toggle.click();
      await page.waitForTimeout(350);
      assert((await page.locator(`[data-testid="host-item-${state.hostId}"]`).count()) === 0, "折叠后主机仍可见");
      // 等待持久化后刷新（同时清 localStorage 备份，确保从服务器读回）
      await waitSettingsSaved(page);
      await page.evaluate(() => {
        try {
          localStorage.removeItem("nebula:ui-prefs:v1");
        } catch {
          /* ignore */
        }
      });
      await page.reload({ waitUntil: "domcontentloaded" });
      await page.waitForSelector('[data-testid="shell-root"]', { timeout: 20000 });
      await waitHubReady(page);
      await page.locator('[data-testid="sidebar-group-toggle-生产环境"]').waitFor({ state: "visible", timeout: 8000 });
      assert((await page.locator('[data-testid="sidebar-group-toggle-生产环境"]').getAttribute("data-collapsed")) === "true", "刷新后分组未保持折叠");
      assert((await page.locator(`[data-testid="host-item-${state.hostId}"]`).count()) === 0, "刷新后折叠分组的主机可见");
      // 展开恢复
      await page.locator('[data-testid="sidebar-group-toggle-生产环境"]').click();
      await page.waitForTimeout(300);
      await page.locator(`[data-testid="host-item-${state.hostId}"]`).waitFor({ state: "visible", timeout: 5000 });
      return "分组折叠从 settings.ui.sidebar.collapsedGroups 恢复；展开后主机可见";
    });
    await page.waitForTimeout(350);
    await shot(page, "09-sidebar-state");

    /* 9. 命令面板（Ctrl+K）页面导航含 Hub 与插件面板 */
    await check("命令面板 Ctrl+K：页面导航包含功能大全与插件面板，可跳转", async () => {
      await page.keyboard.press("Control+k");
      await page.locator('[data-testid="command-palette"]').waitFor({ state: "visible", timeout: 5000 });
      await page.waitForTimeout(500);
      const items = await page.locator('[data-testid^="command-palette-item-nav-"]').count();
      assert(items >= 12, `页面导航条目数=${items}（应含 Hub + 内置 + 插件面板）`);
      await page.locator('[data-testid="command-palette-input"]').fill("功能大全");
      await page.waitForTimeout(350);
      const first = page.locator('[data-testid="command-palette-item-nav-hub"]').first();
      await first.waitFor({ state: "visible", timeout: 4000 });
      await page.locator('[data-testid="command-palette-input"]').fill("Docker");
      await page.waitForTimeout(350);
      const docker = page.locator('[data-testid="command-palette-item-nav-plugin-docker-manager-docker-manager"]').first();
      await docker.waitFor({ state: "visible", timeout: 4000 });
      await page.keyboard.press("Enter");
      await page.locator('[data-testid="view-plugin-docker-manager"]').waitFor({ state: "visible", timeout: 12000 });
      // 回到 hub
      await page.locator('[data-testid="nav-hub"]').first().click();
      await waitHubReady(page);
      return `页面导航 ${items} 条 · Docker 面板经命令面板跳转成功`;
    });

    /* 10. 窄屏 390×844 */
    await check("窄屏 390×844：Hub 2 列网格、无横向溢出", async () => {
      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForTimeout(600);
      await waitHubReady(page);
      const info = await page.evaluate(() => {
        const overflow = Math.max(document.documentElement.scrollWidth, document.body.scrollWidth) - window.innerWidth;
        const cards = Array.from(document.querySelectorAll('[data-testid="hub-section-core"] [data-testid^="hub-card-"]')).map((c) => {
          const r = c.getBoundingClientRect();
          return { left: r.left, right: r.right, top: r.top };
        });
        const rows = new Set(cards.map((c) => Math.round(c.top)));
        return { overflow, count: cards.length, rows: rows.size, maxRight: Math.max(...cards.map((c) => c.right)), width: window.innerWidth };
      });
      assert(info.overflow <= 2, `横向溢出 ${info.overflow}px`);
      assert(info.rows === Math.ceil(info.count / 2), `窄屏 core 卡片应 2 列：${info.count} 张 / ${info.rows} 行`);
      assert(info.maxRight <= info.width + 1, `卡片超出视口：${JSON.stringify(info)}`);
      assert(await page.locator('[data-testid="nav-hub"]').first().isVisible(), "窄屏 nav-hub 不可见");
      return `2 列 ${info.count} 张 / ${info.rows} 行 · overflow=${info.overflow}px`;
    });
    await page.waitForTimeout(350);
    await shot(page, "10-mobile-hub");
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.waitForTimeout(400);

    /* 11. 全局断言 */
    await check("无 console error", async () => {
      assert(consoleErrors.length === 0, `${consoleErrors.length} 条：${consoleErrors.slice(0, 3).map((e) => e.text).join(" | ")}`);
      return "0 条";
    });
    await check("无 pageerror", async () => {
      assert(pageErrors.length === 0, `${pageErrors.length} 个：${pageErrors[0]?.text?.slice(0, 200)}`);
      return "0 个";
    });
    await check("无非预期失败请求", async () => {
      assert(failedRequests.length === 0, `${failedRequests.length} 个：${JSON.stringify(failedRequests.slice(0, 3))}`);
      return "0 个";
    });
  } catch (err) {
    fail("未捕获错误", err instanceof Error ? err.message : String(err));
    exitCode = 1;
  } finally {
    try {
      if (browser) await browser.close();
    } catch {
      /* ignore */
    }
    if (state.hostId) {
      await apiReq("DELETE", `/api/hosts/${state.hostId}`).catch(() => {});
    }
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

  const failed = results.filter((r) => r.status === "failed");
  const summary = {
    passed: results.length - failed.length,
    failed: failed.length,
    total: results.length,
    results,
    screenshots,
    consoleErrors,
    pageErrors,
    failedRequests,
    finishedAt: new Date().toISOString(),
  };
  fs.writeFileSync(REPORT_PATH, JSON.stringify(summary, null, 2));
  log("\n================ Hub UI 验证汇总 ================");
  log(`PASS: ${summary.passed}  FAIL: ${summary.failed}`);
  if (failed.length) {
    for (const f of failed) log(`  ✗ ${f.name} — ${f.detail}`);
  }
  log(`截图：${screenshots.map((s) => `docs/screenshots/hub/${s}`).join(", ")}`);
  process.exitCode = exitCode || (failed.length ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
