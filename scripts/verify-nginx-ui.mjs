#!/usr/bin/env node
/**
 * NEBULA Console (Go + Vite SPA) — 内置 nginx 插件面板 Playwright 真实浏览器验收脚本
 *
 * 流程：
 *   1. 构建前端 + Go 二进制并启动临时 DATA_DIR 服务（默认端口 3321）
 *   2. 通过 API 创建 127.0.0.1 测试主机（ubuntu + ~/.ssh/id_ed25519）；若本机未安装 nginx 则先通过安装接口真实安装
 *   3. 点击导航「Nginx」（nav-plugin-nginx）→ nginx-root 加载 → 状态条/站点列表 → 01-nginx-dashboard.png
 *   4. 新建站点对话框：选择「反向代理」模板 → 修改为 127.0.0.1:18090 → 保存 → 卡片出现 → 02-site-dialog.png / 03-site-created.png
 *   5. 编辑站点写入非法配置 → 保存 → 红色 nginx -t 错误面板、对话框不关闭 → 04-site-validation-error.png → 改回合法保存
 *   6. 切换启用开关关闭 → 卡片显示未启用 → 开启恢复 → 05-site-toggled.png
 *   7. 删除确认框 → 删除 → 06-site-delete-confirm.png / 07-after-delete.png
 *   8. 主配置标签页读取+保存 → 08-config-tab.png；日志标签页 access/error → 09-logs-tab.png；上游标签页（含临时 upstream 站点）→ 10-upstreams-tab.png
 *   9. 服务操作：测试配置 / 重载成功 toast → 11-service-test.png
 *  10. 页面上下文拦截 /status 返回 installed:false → 未安装空状态截图 12-not-installed-empty-state.png（mock 展示）
 *  11. 窄屏 390×844 面板 / 站点对话框 → 13-mobile-nginx.png / 13b-mobile-site-dialog.png
 *  12. 断言 console error 0 / pageerror 0 / 失败请求 0（预期 4xx 校验失败除外）；清理测试站点、临时主机、临时数据/进程
 *
 * 用法：
 *   node scripts/verify-nginx-ui.mjs
 *   node scripts/verify-nginx-ui.mjs --skip-build
 *   node scripts/verify-nginx-ui.mjs --headed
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
const SHOTS_DIR = path.join(ROOT, "docs", "screenshots", "nginx");
const REPORT_PATH = path.join(SHOTS_DIR, "report.json");
const SERVER_BIN = "/tmp/nebula-nginx-ui-verify";
const SERVER_LOG = "/tmp/nebula-nginx-ui-verify-server.log";
const PORT = Number(process.env.NGINX_UI_PORT || 3321);
const BASE = `http://127.0.0.1:${PORT}`;
const SITE_NAME = "nebula-ui-e2e";
const SITE_PORT = 18090;
const UPSTREAM_SITE = "nebula-ui-upstream";
const SITE_CONF = `# NEBULA UI 验证站点\nserver {\n    listen 127.0.0.1:${SITE_PORT};\n    server_name nebula-ui.local;\n\n    location / {\n        return 200 "nebulauiok";\n        add_header Content-Type text/plain;\n    }\n}\n`;
const UPSTREAM_CONF = `upstream nebula_ui_pool {\n    server 127.0.0.1:19101 weight=2;\n    server 127.0.0.1:19102 backup;\n    server 127.0.0.1:19103 down;\n}\n\nserver {\n    listen 127.0.0.1:18091;\n    server_name nebula-ui-upstream.local;\n\n    location / {\n        proxy_pass http://nebula_ui_pool;\n    }\n}\n`;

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
  if (await isPortOpen(PORT)) throw new Error(`端口 ${PORT} 已被占用，请停止占用进程或设置 NGINX_UI_PORT`);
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
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "nebula-nginx-ui-data-"));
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

async function clearToasts(page) {
  // 等待 sonner toast 自动消失（不直接操作 React 管理的 DOM），避免遮挡弹窗底部按钮
  const deadline = Date.now() + 7000;
  while (Date.now() < deadline) {
    const n = await page.locator("[data-sonner-toast]").count().catch(() => 0);
    if (n === 0) break;
    await sleep(200);
  }
  await page.waitForTimeout(120);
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
    name: "Nginx 面板测试主机",
    host: "127.0.0.1",
    port: 22,
    username: "ubuntu",
    authType: "privateKey",
    privateKey: key,
    group: "测试环境",
    notes: "verify-nginx-ui.mjs 自动化 UI 校验本地 SSH 测试主机",
  });
  assert(created.status === 201 && created.data?.host?.id, `创建测试主机失败：${created.status} ${created.text}`);
  return created.data.host;
}

/** 确保目标主机的 nginx 已安装、运行中，且无测试遗留站点。 */
async function ensureNginxReady(hostId) {
  let st = await apiReq("GET", `/api/plugins/nginx/api/status?hostId=${hostId}`);
  assert(st.status === 200, `status 失败：${st.status} ${st.text}`);
  if (!st.data.installed) {
    log("[setup] 目标主机未安装 nginx，通过 /api/install/run 安装…");
    const res = await fetch(`${BASE}/api/install/run`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ hostId, toolId: "nginx" }),
      signal: AbortSignal.timeout(150000),
    });
    assert(res.ok, `安装请求失败：HTTP ${res.status}`);
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    let doneEv = null;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let idx;
      while ((idx = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        try {
          const ev = JSON.parse(line);
          if (ev.type === "done") doneEv = ev;
        } catch {
          /* ignore */
        }
      }
    }
    assert(doneEv && doneEv.ok, `nginx 安装失败：${JSON.stringify(doneEv)}`);
    st = await apiReq("GET", `/api/plugins/nginx/api/status?hostId=${hostId}`);
  }
  if (!st.data.running) {
    const start = await apiReq("POST", "/api/plugins/nginx/api/service", { hostId, action: "start" });
    assert(start.status === 200 && start.data?.ok, `启动 nginx 失败：${start.status} ${start.text}`);
  }
  // 清理历史遗留的测试站点
  for (const [name, scope] of [
    [SITE_NAME, "sites-available"],
    [UPSTREAM_SITE, "conf.d"],
  ]) {
    await apiReq("POST", "/api/plugins/nginx/api/sites/delete", { hostId, name, scope, reload: true }).catch(() => {});
  }
  const st2 = await apiReq("GET", `/api/plugins/nginx/api/status?hostId=${hostId}`);
  return st2.data;
}

async function openNginxPanel(page) {
  // Hub 导航瘦身兼容：插件面板入口在 Hub 卡片（data-nav-testid）或「更多」下拉中
  const { clickNavTestId } = await import("./lib/nav-compat.mjs");
  await clickNavTestId(page, "nav-plugin-nginx");
  await page.locator('[data-testid="nginx-root"]').waitFor({ state: "visible", timeout: 12000 });
}

async function waitPanelReady(page) {
  // 等待状态条（已安装）或未安装卡出现
  await page
    .locator('[data-testid="nginx-status-bar"], [data-testid="nginx-not-installed"]')
    .first()
    .waitFor({ state: "visible", timeout: 25000 });
  await page.waitForTimeout(400);
}

async function setTextarea(page, testid, value) {
  await page.evaluate(
    ({ testid, value }) => {
      const el = document.querySelector(`[data-testid="${testid}"]`);
      if (!el) throw new Error(`未找到 ${testid}`);
      const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : null;
      const setter = proto ? Object.getOwnPropertyDescriptor(proto, "value").set : null;
      if (setter) setter.call(el, value);
      else el.value = value;
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
    },
    { testid, value },
  );
  await page.waitForTimeout(150);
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
  let hostId = "";
  let exitCode = 0;
  try {
    await startServer();
    const host = await createTestHost();
    hostId = host.id;
    await ensureNginxReady(hostId);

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

    await page.goto(BASE + "/", { waitUntil: "domcontentloaded" });
    await page.waitForSelector('[data-testid="shell-root"]', { timeout: 20000 });
    await page.waitForTimeout(900);

    /* 1. 进入导航「Nginx」 */
    await check("导航 nav-plugin-nginx 打开 Nginx 运维面板并加载状态", async () => {
      await openNginxPanel(page);
      await waitPanelReady(page);
      const statusVisible = (await page.locator('[data-testid="nginx-status-bar"]').count()) > 0;
      assert(statusVisible, "已安装 nginx，应显示状态条");
      const badge = page.locator('[data-testid="nginx-state-badge"]').first();
      await badge.waitFor({ state: "visible", timeout: 8000 });
      const state = await badge.getAttribute("data-state");
      assert(state === "running", `期望 running，实际 ${state}`);
      const version = await page.locator('[data-testid="nginx-version"]').first().innerText();
      assert(/nginx\/\d+/.test(version), `版本=${version}`);
      const rootBox = await page.locator('[data-testid="nginx-root"]').boundingBox();
      assert(rootBox && rootBox.width > 900 && rootBox.height > 500, `nginx-root 尺寸异常：${JSON.stringify(rootBox)}`);
      for (const id of ["nginx-host-select", "btn-nginx-refresh", "btn-nginx-restart", "btn-nginx-reload", "btn-nginx-test", "nginx-tab-sites", "nginx-tab-config", "nginx-tab-logs", "nginx-tab-upstreams", "btn-nginx-new-site"]) {
        assert((await page.locator(`[data-testid="${id}"]`).count()) > 0, `缺少 data-testid=${id}`);
      }
      const powerBtn = (await page.locator('[data-testid="btn-nginx-stop"]').count()) + (await page.locator('[data-testid="btn-nginx-start"]').count());
      assert(powerBtn > 0, "缺少启动/停止按钮（btn-nginx-start|stop）");
      return `state=${state} version=${version} root=${Math.round(rootBox.width)}x${Math.round(rootBox.height)}`;
    });
    await page.waitForTimeout(400);
    await shot(page, "01-nginx-dashboard");

    /* 2. 新建站点（反向代理模板） */
    await check("新建站点对话框：选择反向代理模板 → 保存成功 → 卡片出现", async () => {
      await page.locator('[data-testid="btn-nginx-new-site"]').click();
      const dialog = page.locator('[data-testid="nginx-site-dialog"]').first();
      await dialog.waitFor({ state: "visible", timeout: 6000 });
      await page.locator('[data-testid="btn-nginx-template-proxy"]').click();
      await page.waitForTimeout(250);
      const tplContent = await page.locator('[data-testid="nginx-site-content"]').inputValue();
      assert(tplContent.includes("proxy_pass"), "反向代理模板未填充 proxy_pass");
      // 填入站点名并替换为唯一本地端口配置
      await page.locator('[data-testid="nginx-site-name"]').fill(SITE_NAME);
      await setTextarea(page, "nginx-site-content", SITE_CONF);
      await page.waitForTimeout(200);
      await clearToasts(page);
      await shot(page, "02-site-dialog");
      const dialogBox = await dialog.boundingBox();
      assert(dialogBox && dialogBox.height <= 900 * 0.88 + 2, `对话框高度超出 88vh：${dialogBox?.height}`);
      await page.locator('[data-testid="btn-nginx-site-save"]').click();
      await dialog.waitFor({ state: "hidden", timeout: 15000 });
      const card = page.locator(`[data-testid="site-card-${SITE_NAME}"]`).first();
      await card.waitFor({ state: "visible", timeout: 10000 });
      const enabled = await card.getAttribute("data-enabled");
      assert(enabled === "true", `新建站点应启用，data-enabled=${enabled}`);
      const txt = await card.innerText();
      assert(txt.includes("nebula-ui.local") && txt.includes(String(SITE_PORT)), `卡片未显示解析信息：${txt}`);
      return `站点 ${SITE_NAME} 已创建并启用，卡片解析出域名与端口`;
    });
    await page.waitForTimeout(500);
    await shot(page, "03-site-created");

    /* 3. 编辑站点：非法配置 → 校验失败不关闭 → 改回合法保存 */
    await check("编辑站点写入非法配置 → 红色 nginx -t 错误面板、对话框不关闭 → 改回合法保存", async () => {
      await page.locator(`[data-testid="site-edit-${SITE_NAME}"]`).click();
      const dialog = page.locator('[data-testid="nginx-site-dialog"]').first();
      await dialog.waitFor({ state: "visible", timeout: 6000 });
      const deadline = Date.now() + 8000;
      while (Date.now() < deadline) {
        const v = await page.locator('[data-testid="nginx-site-content"]').inputValue();
        if (v.includes("nebulauiok")) break;
        await sleep(150);
      }
      const nameReadonly = await page.locator('[data-testid="nginx-site-name"]').getAttribute("readonly");
      assert(nameReadonly !== null, "编辑模式下名称应为只读");
      const bad = SITE_CONF.replace("listen 127.0.0.1:18090;", "listen 99999;");
      await setTextarea(page, "nginx-site-content", bad);
      await withExpectedError(async () => {
        await page.locator('[data-testid="btn-nginx-site-save"]').click();
        await page.locator('[data-testid="nginx-site-error"]').waitFor({ state: "visible", timeout: 12000 });
      });
      assert(await dialog.isVisible(), "校验失败后对话框不应关闭");
      const errText = await page.locator('[data-testid="nginx-site-error"]').innerText();
      assert(errText.includes("配置校验失败，已回滚"), `错误面板文本=${errText.slice(0, 120)}`);
      const details = await page.locator('[data-testid="nginx-site-error-details"]').innerText();
      assert(details.length > 0, "缺少 nginx -t 输出 details");
      await page.waitForTimeout(400);
      await clearToasts(page);
      await shot(page, "04-site-validation-error");
      // 改回合法配置并保存
      await setTextarea(page, "nginx-site-content", SITE_CONF);
      await page.locator('[data-testid="btn-nginx-site-save"]').click();
      await dialog.waitFor({ state: "hidden", timeout: 15000 });
      const card = page.locator(`[data-testid="site-card-${SITE_NAME}"]`).first();
      await card.waitFor({ state: "visible", timeout: 8000 });
      const enabled = await card.getAttribute("data-enabled");
      assert(enabled === "true", "修复保存后站点应仍为启用");
      return `错误面板展示 details（${details.split("\n")[0].slice(0, 70)}…），修复后保存成功`;
    });

    /* 4. 切换启用开关 */
    await check("站点启用开关：关闭 → 未启用 → 开启恢复", async () => {
      const card = page.locator(`[data-testid="site-card-${SITE_NAME}"]`).first();
      const sw = page.locator(`[data-testid="site-toggle-${SITE_NAME}"]`).first();
      assert((await sw.getAttribute("data-state")) === "checked", "初始开关应为开启");
      await sw.click();
      await page.waitForFunction(
        (name) => document.querySelector(`[data-testid="site-card-${name}"]`)?.getAttribute("data-enabled") === "false",
        SITE_NAME,
        { timeout: 15000 },
      );
      await page.waitForTimeout(300);
      assert((await page.locator(`[data-testid="site-disabled-badge-${SITE_NAME}"]`).count()) > 0, "停用后缺少未启用徽标");
      await shot(page, "05-site-toggled");
      await page.locator(`[data-testid="site-toggle-${SITE_NAME}"]`).first().click();
      await page.waitForFunction(
        (name) => document.querySelector(`[data-testid="site-card-${name}"]`)?.getAttribute("data-enabled") === "true",
        SITE_NAME,
        { timeout: 15000 },
      );
      await page.waitForTimeout(300);
      const enabled = await card.getAttribute("data-enabled");
      assert(enabled === "true", "重新启用失败");
      return "禁用 → 未启用徽标 → 启用恢复";
    });

    /* 5. 删除确认 */
    await check("删除确认对话框 → 确认删除 → 卡片消失", async () => {
      await page.locator(`[data-testid="site-delete-${SITE_NAME}"]`).click();
      const dlg = page.locator('[data-testid="nginx-site-delete-dialog"]').first();
      await dlg.waitFor({ state: "visible", timeout: 6000 });
      const dlgText = await dlg.innerText();
      assert(dlgText.includes(SITE_NAME), `删除确认框缺少站点名：${dlgText.slice(0, 80)}`);
      await page.waitForTimeout(250);
      await clearToasts(page);
      await shot(page, "06-site-delete-confirm");
      await page.locator('[data-testid="btn-nginx-site-delete-confirm"]').click();
      await dlg.waitFor({ state: "hidden", timeout: 15000 });
      await page.waitForFunction((name) => !document.querySelector(`[data-testid="site-card-${name}"]`), SITE_NAME, { timeout: 10000 });
      await page.waitForTimeout(400);
      await shot(page, "07-after-delete");
      assert((await page.locator(`[data-testid="site-card-${SITE_NAME}"]`).count()) === 0, "删除后卡片仍存在");
      return "确认删除后卡片移除";
    });

    /* 6. 主配置标签页 */
    await check("主配置标签页：读取 /etc/nginx/nginx.conf 并保存成功", async () => {
      await page.locator('[data-testid="nginx-tab-config"]').click();
      await page.locator('[data-testid="nginx-config-tab"]').waitFor({ state: "visible", timeout: 8000 });
      await page.locator('[data-testid="nginx-config-editor"]').waitFor({ state: "visible", timeout: 10000 });
      const deadline = Date.now() + 10000;
      let content = "";
      while (Date.now() < deadline) {
        content = await page.locator('[data-testid="nginx-config-editor"]').inputValue();
        if (content.length > 20) break;
        await sleep(150);
      }
      assert(content.includes("events") || content.includes("http"), `nginx.conf 内容异常：${content.slice(0, 80)}`);
      const pathText = await page.locator('[data-testid="nginx-config-path"]').innerText();
      assert(pathText.includes("/etc/nginx/nginx.conf"), `路径=${pathText}`);
      const withComment = `# nebula ui verify ${new Date().toISOString()}\n${content}`;
      await setTextarea(page, "nginx-config-editor", withComment);
      await page.waitForTimeout(200);
      await page.locator('[data-testid="btn-nginx-config-save"]').click();
      // 等待保存完成（按钮恢复可用且提示已保存）
      const saveDeadline = Date.now() + 15000;
      let saved = false;
      while (Date.now() < saveDeadline) {
        const t = await page.locator('[data-testid="nginx-config-tab"]').innerText();
        if (t.includes("已保存")) {
          saved = true;
          break;
        }
        await sleep(200);
      }
      assert(saved, "主配置保存后未显示已保存状态");
      await page.waitForTimeout(300);
      await clearToasts(page);
      await shot(page, "08-config-tab");
      // 恢复原始主配置（去掉测试注释）
      await setTextarea(page, "nginx-config-editor", content);
      await page.waitForTimeout(150);
      await page.locator('[data-testid="btn-nginx-config-save"]').click();
      await sleep(1200);
      return `读取 ${content.length}B，加注释保存成功并恢复原配置`;
    });

    /* 7. 日志标签页 */
    await check("日志标签页：access / error 日志查看器可用", async () => {
      await page.locator('[data-testid="nginx-tab-logs"]').click();
      await page.locator('[data-testid="nginx-logs-tab"]').waitFor({ state: "visible", timeout: 8000 });
      await page.locator('[data-testid="nginx-log-viewer"]').waitFor({ state: "visible", timeout: 8000 });
      await page.waitForTimeout(900);
      const logPath = await page.locator('[data-testid="nginx-log-path"]').innerText();
      assert(logPath.includes("access.log"), `access 日志路径=${logPath}`);
      await page.locator('[data-testid="nginx-log-type-error"]').click();
      await page.waitForTimeout(900);
      const errPath = await page.locator('[data-testid="nginx-log-path"]').innerText();
      assert(errPath.includes("error.log"), `error 日志路径=${errPath}`);
      const viewerText = await page.locator('[data-testid="nginx-log-viewer"]').innerText();
      assert(viewerText.trim().length > 0, "日志查看器为空（不可用或未渲染）");
      // 行数切换
      await page.locator('[data-testid="nginx-log-lines"]').selectOption("100");
      await page.waitForTimeout(500);
      await page.waitForTimeout(250);
      await clearToasts(page);
      await shot(page, "09-logs-tab");
      return `access=${logPath} · error=${errPath}`;
    });

    /* 8. 上游标签页（先创建一个含 upstream 的临时站点） */
    await check("上游标签页：解析 upstream 卡片（weight / backup / down 徽标）", async () => {
      const saved = await apiReq("POST", "/api/plugins/nginx/api/sites/save", {
        hostId,
        name: UPSTREAM_SITE,
        scope: "conf.d",
        content: UPSTREAM_CONF,
        create: true,
        enabled: true,
        reload: true,
      });
      assert(saved.status === 200 && saved.data?.ok, `创建 upstream 临时站点失败：${saved.status} ${saved.text}`);
      await page.locator('[data-testid="nginx-tab-upstreams"]').click();
      await page.locator('[data-testid="nginx-upstreams-tab"]').waitFor({ state: "visible", timeout: 8000 });
      const card = page.locator('[data-testid="upstream-card-nebula_ui_pool"]').first();
      await card.waitFor({ state: "visible", timeout: 10000 });
      const txt = await card.innerText();
      assert(txt.includes("127.0.0.1:19101") && txt.includes("weight=2"), `upstream 卡片缺少权重信息：${txt}`);
      assert(txt.includes("backup") && txt.includes("down"), `upstream 卡片缺少 backup/down 徽标：${txt}`);
      assert(txt.includes(UPSTREAM_SITE), `upstream 卡片缺少所在站点：${txt}`);
      await page.waitForTimeout(300);
      await clearToasts(page);
      await shot(page, "10-upstreams-tab");
      const del = await apiReq("POST", "/api/plugins/nginx/api/sites/delete", { hostId, name: UPSTREAM_SITE, scope: "conf.d", reload: true });
      assert(del.status === 200 && del.data?.ok, `删除 upstream 临时站点失败：${del.status} ${del.text}`);
      return "upstream 卡片含 3 个后端、weight=2、backup、down 徽标与来源站点";
    });

    /* 9. 服务操作：测试配置 / 重载 */
    await check("服务操作：测试配置与重载成功并显示 toast", async () => {
      await page.locator('[data-testid="nginx-tab-sites"]').click();
      await page.waitForTimeout(300);
      await page.locator('[data-testid="btn-nginx-test"]').click();
      await page.locator('[data-sonner-toast]').filter({ hasText: /测试配置成功/ }).first().waitFor({ state: "visible", timeout: 15000 });
      await page.waitForTimeout(300);
      await shot(page, "11-service-test");
      await page.locator('[data-testid="btn-nginx-reload"]').click();
      await page.locator('[data-sonner-toast]').filter({ hasText: /重载成功/ }).first().waitFor({ state: "visible", timeout: 15000 });
      const state = await page.locator('[data-testid="nginx-state-badge"]').first().getAttribute("data-state");
      assert(state === "running", `重载后状态=${state}`);
      return "test 与 reload 均 toast 成功，状态保持 running";
    });

    /* 10. 未安装空状态（mock /status installed:false） */
    await check("未安装空状态（页面上下文拦截 /status 返回 installed:false 的 mock 展示）", async () => {
      const pattern = "**/api/plugins/nginx/api/status**";
      await page.route(pattern, async (route) => {
        const url = new URL(route.request().url());
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({ hostId: url.searchParams.get("hostId") || hostId, installed: false, running: false, activeState: "inactive" }),
        });
      });
      await page.locator('[data-testid="btn-nginx-refresh"]').click();
      const empty = page.locator('[data-testid="nginx-not-installed"]').first();
      await empty.waitFor({ state: "visible", timeout: 10000 });
      const txt = await empty.innerText();
      assert(txt.includes("目标主机尚未安装 Nginx"), `空状态标题不符：${txt.slice(0, 80)}`);
      assert((await page.locator('[data-testid="btn-nginx-install"]').count()) > 0, "缺少 btn-nginx-install");
      await page.waitForTimeout(250);
      await shot(page, "12-not-installed-empty-state");
      await page.unroute(pattern);
      await page.locator('[data-testid="btn-nginx-refresh"]').click();
      await page.locator('[data-testid="nginx-status-bar"]').waitFor({ state: "visible", timeout: 12000 });
      return "空状态卡显示图标/标题/一键安装按钮（mock）";
    });

    /* 11. 窄屏 390×844 */
    await check("窄屏 390×844：面板自适应无横向溢出，站点对话框可用", async () => {
      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForTimeout(700);
      const info = await page.evaluate(() => {
        const root = document.querySelector('[data-testid="nginx-root"]');
        const r = root ? root.getBoundingClientRect() : null;
        const doc = document.documentElement;
        return {
          innerWidth: window.innerWidth,
          root: r ? { left: Math.round(r.left), right: Math.round(r.right), width: Math.round(r.width), height: Math.round(r.height) } : null,
          docOverflow: Math.max(doc.scrollWidth, document.body.scrollWidth) - window.innerWidth,
          viewOverflow: (() => {
            const v = document.querySelector('[data-testid="view-plugin-nginx"]') || root?.parentElement;
            return v ? v.scrollWidth - v.clientWidth : 0;
          })(),
        };
      });
      assert(info.root && info.root.left >= 0 && info.root.right <= info.innerWidth + 1, `nginx-root 超出视口：${JSON.stringify(info)}`);
      assert(info.docOverflow <= 1, `页面横向溢出 ${info.docOverflow}px`);
      await page.waitForTimeout(250);
      await clearToasts(page);
      await shot(page, "13-mobile-nginx");
      // 打开新建站点对话框
      const newBtn = page.locator('[data-testid="btn-nginx-new-site"]:visible').first();
      await newBtn.click();
      const dialog = page.locator('[data-testid="nginx-site-dialog"]').first();
      await dialog.waitFor({ state: "visible", timeout: 6000 });
      await page.waitForTimeout(400);
      const dbox = await dialog.boundingBox();
      assert(dbox && dbox.x >= -1 && dbox.x + dbox.width <= 391, `窄屏对话框超出视口：${JSON.stringify(dbox)}`);
      assert(dbox.y >= -1 && dbox.y + dbox.height <= 845, `窄屏对话框高度超出视口：${JSON.stringify(dbox)}`);
      await clearToasts(page);
      await shot(page, "13b-mobile-site-dialog");
      await page.keyboard.press("Escape");
      await dialog.waitFor({ state: "hidden", timeout: 5000 });
      return `root=${info.root.width}x${info.root.height} docOverflow=${info.docOverflow} dialog=${Math.round(dbox.width)}x${Math.round(dbox.height)}`;
    });

    /* 12. 自动断言：无 console error / pageerror / 失败请求 */
    await check("全程 console error 0 / pageerror 0 / 未预期失败请求 0", async () => {
      const consoleLog = consoleErrors.map((e) => e.text);
      const pageErrLog = pageErrors.map((e) => e.text);
      const reqLog = failedRequests.map((r) => `${r.method} ${r.url} → ${r.status || r.failure}`);
      assert(consoleErrors.length === 0, `console error ×${consoleErrors.length}: ${consoleLog.slice(0, 3).join(" | ")}`);
      assert(pageErrors.length === 0, `pageerror ×${pageErrors.length}: ${pageErrLog.slice(0, 2).join(" | ")}`);
      assert(failedRequests.length === 0, `失败请求 ×${failedRequests.length}: ${reqLog.slice(0, 4).join(" | ")}`);
      return "console 0 / pageerror 0 / failed 0";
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
    // 清理测试站点与临时主机
    if (hostId) {
      for (const [name, scope] of [
        [SITE_NAME, "sites-available"],
        [UPSTREAM_SITE, "conf.d"],
      ]) {
        await apiReq("POST", "/api/plugins/nginx/api/sites/delete", { hostId, name, scope, reload: true }).catch(() => {});
      }
      await apiReq("DELETE", `/api/hosts/${hostId}`).catch(() => {});
    }
    await stopServer();
    if (dataDir) {
      try {
        fs.rmSync(dataDir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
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
  log("\n================ Nginx 面板 UI 验证汇总 ================");
  log(`PASS: ${summary.passed}  FAIL: ${summary.failed}`);
  if (failed.length) {
    for (const f of failed) log(`  ✗ ${f.name} — ${f.detail}`);
  }
  log(`截图：${screenshots.map((s) => `docs/screenshots/nginx/${s}`).join(", ")}`);
  process.exitCode = exitCode || (failed.length ? 1 : 0);
}

main().catch((err) => {
  console.error("未捕获错误：", err);
  process.exit(1);
});
