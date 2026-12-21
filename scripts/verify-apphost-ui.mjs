#!/usr/bin/env node
/**
 * NEBULA Console (Go + Vite SPA) — 内置「应用管理」插件（apps-manager）面板 Playwright 真实浏览器验收脚本
 *
 * 流程：
 *   1. 构建前端 + Go 二进制并启动临时 DATA_DIR 服务（默认端口 3414）
 *   2. 通过 API 创建 127.0.0.1 测试主机（ubuntu + ~/.ssh/id_ed25519）
 *   3. 导航「应用管理」（nav-plugin-apps-manager）→ 运行时状态条 chips → 空状态 → 01-apps-empty.png
 *   4. 新建 Node 应用对话框（名称/显示名/启动命令含引号与 $/端口/内存限制/环境变量行/自动创建目录）→ 创建成功：
 *      卡片显示运行中/端口/内存/PID，curl 返回 ui-node-ok:hello → 02-app-created.png
 *   5. 日志对话框：看到 journal 输出、切换行数、展开 unit 文件内容 → 03-app-logs.png
 *   6. 编辑应用：预填 env 值，修改 APP_MSG=world 保存 → curl 返回 ui-node-ok:world → 04-app-edit.png（含编辑对话框 04b-app-edit-dialog.png）
 *   7. 停止/启动切换状态（+ 开机自启开关切换）→ 05-app-stopped.png
 *   8. 端口与进程 Tab：端口表映射 18099 → nebula-app-ui-node.service / ui-node → 07-ports.png
 *   9. 窄屏 390×844：面板与卡片无横向溢出，新建对话框适配 → 08-mobile.png（含 08b-mobile-dialog.png）
 *  10. 删除确认框（勾选删除应用目录）→ 确认删除 → 空状态 → 06-app-delete.png / 06b-app-deleted.png
 *  11. 自动断言：console error 0 / pageerror 0 / 非预期失败请求 0；清理应用/unit/目录/临时主机/数据/进程
 *
 * 用法：
 *   node scripts/verify-apphost-ui.mjs
 *   node scripts/verify-apphost-ui.mjs --skip-build
 *   node scripts/verify-apphost-ui.mjs --headed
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
const SHOTS_DIR = path.join(ROOT, "docs", "screenshots", "apps");
const REPORT_PATH = path.join(SHOTS_DIR, "report.json");
const SERVER_BIN = "/tmp/nebula-apphost-ui-verify";
const SERVER_LOG = "/tmp/nebula-apphost-ui-verify-server.log";
const PORT = Number(process.env.APPHOST_UI_PORT || 3414);
const BASE = `http://127.0.0.1:${PORT}`;
const API = "/api/plugins/apps-manager/api";
const APP_NAME = "ui-node";
const APP_PORT = 18099;
const APP_DIR = `/opt/nebula-apps/${APP_NAME}`;
const START_CMD = `node -e "require('http').createServer((q,s)=>s.end('ui-node-ok:'+(process.env.APP_MSG||''))).listen(${APP_PORT},'127.0.0.1')"`;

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

async function waitPortFree(port, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!(await isPortOpen(port))) return true;
    await sleep(500);
  }
  return !(await isPortOpen(port));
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

async function localSh(cmd, timeout = 60000) {
  const r = await runCmd("bash", ["-lc", cmd], { timeout });
  return { code: r.code, out: (r.stdout || "").trim(), err: (r.stderr || "").trim() };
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
  if (await isPortOpen(PORT)) throw new Error(`端口 ${PORT} 已被占用，请停止占用进程或设置 APPHOST_UI_PORT`);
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
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "nebula-apphost-ui-data-"));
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
  const deadline = Date.now() + 6000;
  while (Date.now() < deadline) {
    const n = await page.locator("[data-sonner-toast]").count().catch(() => 0);
    if (n === 0) break;
    await sleep(200);
  }
  await page.waitForTimeout(150);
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

async function curlStatus(url, timeoutMs = 3000) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    const text = await res.text();
    return { status: res.status, body: text };
  } catch (err) {
    return { status: 0, body: "", error: String(err?.cause?.code || err?.name || err) };
  }
}

async function waitCurl(url, predicate, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  let last = { status: 0, body: "" };
  while (Date.now() < deadline) {
    last = await curlStatus(url, 1500);
    if (predicate(last)) return last;
    await sleep(250);
  }
  return last;
}

async function createTestHost() {
  const key = fs.readFileSync(path.join(os.homedir(), ".ssh", "id_ed25519"), "utf8");
  const created = await apiReq("POST", "/api/hosts", {
    name: "应用管理 UI 测试主机",
    host: "127.0.0.1",
    port: 22,
    username: "ubuntu",
    authType: "privateKey",
    privateKey: key,
    group: "测试环境",
    notes: "verify-apphost-ui.mjs 自动化 UI 校验本地 SSH 测试主机",
  });
  assert(created.status === 201 && created.data?.host?.id, `创建测试主机失败：${created.status} ${created.text}`);
  return created.data.host;
}

async function forceCleanupApp() {
  await localSh(
    `sudo -n systemctl disable --now nebula-app-${APP_NAME}.service >/dev/null 2>&1 || true; ` +
      `sudo -n systemctl reset-failed nebula-app-${APP_NAME}.service >/dev/null 2>&1 || true; ` +
      `sudo -n rm -f /etc/systemd/system/nebula-app-${APP_NAME}.service /etc/nebula-apps/${APP_NAME}* 2>/dev/null; ` +
      `sudo -n rm -rf ${APP_DIR} 2>/dev/null; ` +
      `sudo -n systemctl daemon-reload >/dev/null 2>&1 || true`,
  );
}

async function openAppsPanel(page) {
  // Hub 导航瘦身兼容：插件面板入口在 Hub 卡片（data-nav-testid）或「更多」下拉中
  const { clickNavTestId } = await import("./lib/nav-compat.mjs");
  await clickNavTestId(page, "nav-plugin-apps-manager");
  await page.locator('[data-testid="apps-root"]').waitFor({ state: "visible", timeout: 12000 });
}

async function waitPanelReady(page) {
  await page
    .locator('[data-testid="apps-runtime-chips"], [data-testid="apps-error"]')
    .first()
    .waitFor({ state: "visible", timeout: 25000 });
  await page.waitForTimeout(500);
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

async function dragFill(page, testid, value) {
  const loc = page.locator(`[data-testid="${testid}"]`).first();
  await loc.waitFor({ state: "visible", timeout: 8000 });
  await loc.fill(value);
  await page.waitForTimeout(100);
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
    await forceCleanupApp();
    const free = await waitPortFree(APP_PORT, 20000);
    if (!free) log(`[warn] 端口 ${APP_PORT} 当前被占用，继续执行`);
    const host = await createTestHost();
    hostId = host.id;
    // 写入一个示例文件，验证应用目录创建与删除文件
    await localSh(`sudo -n mkdir -p ${APP_DIR} && sudo -n chown ubuntu:ubuntu ${APP_DIR} && printf '// demo\\n' > ${APP_DIR}/README.txt`);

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

    /* 1. 进入导航「应用管理」→ 空状态 */
    await check("导航 nav-plugin-apps-manager 打开应用管理面板：运行时 chips / 空状态 / 顶栏 testid 齐全", async () => {
      await openAppsPanel(page);
      await waitPanelReady(page);
      const chips = page.locator('[data-testid="apps-runtime-chips"]').first();
      await chips.waitFor({ state: "visible", timeout: 12000 });
      for (const id of ["chip-node", "chip-java", "chip-go", "chip-python", "chip-php-fpm", "chip-pm2", "chip-systemd", "chip-sudo"]) {
        assert((await page.locator(`[data-testid="${id}"]`).count()) > 0, `缺少运行时 chip ${id}`);
      }
      const nodeChip = await page.locator('[data-testid="chip-node"]').first().innerText();
      assert(nodeChip.includes("v24"), `node chip 文本=${nodeChip}`);
      const sudoChip = await page.locator('[data-testid="chip-sudo"]').first().innerText();
      assert(sudoChip.includes("免密"), `sudo chip 文本=${sudoChip}`);
      await page.locator('[data-testid="apps-empty"]').waitFor({ state: "visible", timeout: 10000 });
      const emptyText = await page.locator('[data-testid="apps-empty"]').innerText();
      assert(emptyText.includes("该主机尚无托管应用"), `空状态文本=${emptyText.slice(0, 60)}`);
      const rootBox = await page.locator('[data-testid="apps-root"]').boundingBox();
      assert(rootBox && rootBox.width > 900 && rootBox.height > 500, `apps-root 尺寸异常：${JSON.stringify(rootBox)}`);
      for (const id of ["apps-host-select", "btn-apps-refresh", "btn-app-create", "apps-tab-apps", "apps-tab-ports", "btn-app-create-empty"]) {
        assert((await page.locator(`[data-testid="${id}"]`).count()) > 0, `缺少 data-testid=${id}`);
      }
      await clearToasts(page);
      await shot(page, "01-apps-empty");
      return `chips=8 node="${nodeChip.trim()}" root=${Math.round(rootBox.width)}x${Math.round(rootBox.height)}`;
    });

    /* 2. 新建 Node 应用 */
    await check("新建 Node 应用对话框：填表（含环境变量行/端口/内存限制/引号与 $ 的启动命令）→ 创建成功卡片显示运行中/端口/内存", async () => {
      await page.locator('[data-testid="btn-app-create"]').click();
      const dialog = page.locator('[data-testid="app-dialog"]').first();
      await dialog.waitFor({ state: "visible", timeout: 6000 });
      for (const id of ["input-app-name", "input-app-display-name", "input-app-cwd", "input-app-start-command", "input-app-port", "select-app-user", "input-app-memory-limit", "switch-app-auto-restart", "switch-app-create-dir", "input-app-env-key-0", "input-app-env-val-0", "btn-app-env-add", "btn-app-save"]) {
        assert((await page.locator(`[data-testid="${id}"]`).count()) > 0, `对话框缺少 ${id}`);
      }
      // 运行时卡片：Node 选中、Java 未安装置灰
      const nodeSel = await page.locator('[data-testid="runtime-card-node"]').getAttribute("data-selected");
      assert(nodeSel === "true", `默认应选中 Node：${nodeSel}`);
      const javaAvail = await page.locator('[data-testid="runtime-card-java"]').getAttribute("data-available");
      if (javaAvail === "false") {
        const disabled = await page.locator('[data-testid="runtime-card-java"]').isDisabled();
        assert(disabled, "未安装的 Java 卡片应禁用");
      }
      await dragFill(page, "input-app-name", APP_NAME);
      const cwdVal = await page.locator('[data-testid="input-app-cwd"]').inputValue();
      assert(cwdVal === APP_DIR, `工作目录未自动推导：${cwdVal}`);
      await dragFill(page, "input-app-display-name", "UI 演示应用");
      await setTextarea(page, "input-app-start-command", START_CMD);
      await dragFill(page, "input-app-port", String(APP_PORT));
      await dragFill(page, "input-app-memory-limit", "128");
      await dragFill(page, "input-app-env-key-0", "APP_MSG");
      await dragFill(page, "input-app-env-val-0", "hello");
      // 添加第二行并删除，验证增删交互
      await page.locator('[data-testid="btn-app-env-add"]').click();
      await page.locator('[data-testid="input-app-env-key-1"]').waitFor({ state: "visible", timeout: 3000 });
      await dragFill(page, "input-app-env-key-1", "TEMP_KEY");
      await dragFill(page, "input-app-env-val-1", "temp");
      await page.locator('[data-testid="btn-app-env-toggle-1"]').click();
      const typeNow = await page.locator('[data-testid="input-app-env-val-1"]').getAttribute("type");
      assert(typeNow === "text", `眼睛切换后 type=${typeNow}`);
      await page.locator('[data-testid="btn-app-env-remove-1"]').click();
      assert((await page.locator('[data-testid="input-app-env-key-1"]').count()) === 0, "删除后 env 行仍存在");
      await page.locator('[data-testid="btn-app-env-toggle-0"]').click();
      const envVisible = await page.locator('[data-testid="input-app-env-val-0"]').inputValue();
      assert(envVisible === "hello", `env 值=${envVisible}`);
      const dialogBox = await dialog.boundingBox();
      assert(dialogBox && dialogBox.height <= 900 * 0.88 + 2, `对话框高度超出 85vh：${dialogBox?.height}`);
      await page.locator('[data-testid="btn-app-save"]').click();
      await dialog.waitFor({ state: "hidden", timeout: 30000 });
      const card = page.locator(`[data-testid="app-card-${APP_NAME}"]`).first();
      await card.waitFor({ state: "visible", timeout: 12000 });
      const status = await page.locator(`[data-testid="app-status-${APP_NAME}"]`).first().getAttribute("data-status");
      assert(status === "active", `创建后状态=${status}`);
      const cardText = await card.innerText();
      assert(cardText.includes("UI 演示应用") && cardText.includes(String(APP_PORT)) && /MB|KB|GB/.test(cardText), `卡片文本缺少信息：${cardText.slice(0, 160)}`);
      const portText = await page.locator(`[data-testid="app-port-${APP_NAME}"]`).first().innerText();
      assert(portText.trim() === String(APP_PORT), `端口徽标=${portText}`);
      const memText = await page.locator(`[data-testid="app-memory-${APP_NAME}"]`).first().innerText();
      assert(/MB|KB/.test(memText), `内存=${memText}`);
      const c = await waitCurl(`http://127.0.0.1:${APP_PORT}/`, (x) => x.status === 200 && x.body === "ui-node-ok:hello");
      assert(c.status === 200 && c.body === "ui-node-ok:hello", `curl=${c.status} ${JSON.stringify(c.body)} ${c.error || ""}`);
      const dirChk = await localSh(`test -f ${APP_DIR}/README.txt && echo KEPT || echo MISSING; test -f /etc/systemd/system/nebula-app-${APP_NAME}.service && echo UNIT || echo NOUNIT`);
      assert(dirChk.out.includes("KEPT") && dirChk.out.includes("UNIT"), `目录/unit 检查=${dirChk.out}`);
      await clearToasts(page);
      await shot(page, "02-app-created");
      return `status=${status} port=${APP_PORT} mem=${memText} curl=${c.body}`;
    });

    /* 3. 日志对话框 */
    await check("日志对话框：显示 journal 输出、行数切换、unit 文件内容折叠查看、复制按钮", async () => {
      await page.locator(`[data-testid="btn-app-logs-${APP_NAME}"]`).click();
      const dlg = page.locator('[data-testid="app-logs-dialog"]').first();
      await dlg.waitFor({ state: "visible", timeout: 6000 });
      const viewer = page.locator('[data-testid="app-log-viewer"]').first();
      await viewer.waitFor({ state: "visible", timeout: 8000 });
      const dl = Date.now() + 12000;
      let text = "";
      while (Date.now() < dl) {
        text = await viewer.innerText();
        if (text.includes("Started Nebula App")) break;
        await sleep(250);
      }
      assert(text.includes("Started Nebula App"), `日志查看器内容=${text.slice(0, 160)}`);
      const status = await page.locator('[data-testid="app-logs-status"]').first().getAttribute("data-status");
      assert(status === "active", `日志对话框状态=${status}`);
      // 行数切换
      await page.locator('[data-testid="select-logs-lines"]').selectOption("100");
      await page.waitForTimeout(600);
      // 展开 unit 内容
      await page.locator('[data-testid="btn-toggle-unit-content"]').click();
      await page.locator('[data-testid="app-unit-content"]').waitFor({ state: "visible", timeout: 8000 });
      const unitText = await page.locator('[data-testid="app-unit-content"]').innerText();
      assert(unitText.includes("[Service]") && unitText.includes("EnvironmentFile=/etc/nebula-apps/ui-node.env"), `unit 内容=${unitText.slice(0, 120)}`);
      assert(unitText.includes("MemoryMax=128M"), "unit 内容缺 MemoryMax=128M");
      const box = await dlg.boundingBox();
      assert(box && box.height <= 900 * 0.9, `日志对话框过高：${box?.height}`);
      await clearToasts(page);
      await shot(page, "03-app-logs");
      await page.keyboard.press("Escape");
      await dlg.waitFor({ state: "hidden", timeout: 6000 });
      return `logs 含 Started 行 · 行数=100 · unitContent 含 EnvironmentFile/MemoryMax`;
    });

    /* 4. 编辑应用 */
    await check("编辑应用：预填当前配置与 env 值 → 修改 APP_MSG=world 保存 → curl 返回 ui-node-ok:world", async () => {
      await page.locator(`[data-testid="btn-app-edit-${APP_NAME}"]`).click();
      const dialog = page.locator('[data-testid="app-dialog"]').first();
      await dialog.waitFor({ state: "visible", timeout: 6000 });
      await page.waitForFunction(
        () => {
          const el = document.querySelector('[data-testid="input-app-env-val-0"]');
          return el && el.value === "hello";
        },
        null,
        { timeout: 12000 },
      );
      const nameReadonly = await page.locator('[data-testid="input-app-name"]').getAttribute("readonly");
      assert(nameReadonly !== null, "编辑模式名称应只读");
      const cmdVal = await page.locator('[data-testid="input-app-start-command"]').inputValue();
      assert(cmdVal === START_CMD, `编辑模式启动命令预填不符：${cmdVal.slice(0, 60)}`);
      const keyVal = await page.locator('[data-testid="input-app-env-key-0"]').inputValue();
      assert(keyVal === "APP_MSG", `env key=${keyVal}`);
      await page.locator('[data-testid="btn-app-env-toggle-0"]').click();
      await dragFill(page, "input-app-env-val-0", "world");
      await dragFill(page, "input-app-display-name", "UI 演示应用 v2");
      await page.locator('[data-testid="app-dialog"]').evaluate((el) => {
        const body = el.querySelector(".overflow-y-auto");
        if (body) body.scrollTop = body.scrollHeight;
      });
      await page.waitForTimeout(200);
      await clearToasts(page);
      await shot(page, "04b-app-edit-dialog");
      await page.locator('[data-testid="btn-app-save"]').click();
      await dialog.waitFor({ state: "hidden", timeout: 30000 });
      const c = await waitCurl(`http://127.0.0.1:${APP_PORT}/`, (x) => x.status === 200 && x.body === "ui-node-ok:world");
      assert(c.status === 200 && c.body === "ui-node-ok:world", `更新后 curl=${c.status} ${JSON.stringify(c.body)} ${c.error || ""}`);
      const card = page.locator(`[data-testid="app-card-${APP_NAME}"]`).first();
      await card.waitFor({ state: "visible", timeout: 8000 });
      await page.waitForFunction(
        (name) => (document.querySelector(`[data-testid="app-card-${name}"]`)?.textContent || "").includes("v2"),
        APP_NAME,
        { timeout: 10000 },
      );
      await clearToasts(page);
      await shot(page, "04-app-edit");
      return `env APP_MSG=world 保存成功，curl=${c.body}`;
    });

    /* 5. 停止 / 启动 + 开机自启开关 */
    await check("停止/启动切换状态：stop → inactive 红色/灰色徽标且 curl 失败；start → active 恢复；开机自启开关切换", async () => {
      await page.locator(`[data-testid="btn-app-stop-${APP_NAME}"]`).click();
      await page.waitForFunction(
        (name) => document.querySelector(`[data-testid="app-status-${name}"]`)?.getAttribute("data-status") === "inactive",
        APP_NAME,
        { timeout: 20000 },
      );
      const c1 = await curlStatus(`http://127.0.0.1:${APP_PORT}/`, 2000);
      assert(c1.status === 0, `停止后仍可访问：${c1.status}`);
      await clearToasts(page);
      await shot(page, "05-app-stopped");
      // 开机自启开关关闭再开启
      const sw = page.locator(`[data-testid="switch-app-enabled-${APP_NAME}"]`).first();
      assert((await sw.getAttribute("data-state")) === "checked", "初始开机自启应为开");
      await sw.click();
      await page.waitForFunction(
        (name) => document.querySelector(`[data-testid="app-card-${name}"]`)?.getAttribute("data-enabled") === "false",
        APP_NAME,
        { timeout: 15000 },
      );
      await page.locator(`[data-testid="switch-app-enabled-${APP_NAME}"]`).first().click();
      await page.waitForFunction(
        (name) => document.querySelector(`[data-testid="app-card-${name}"]`)?.getAttribute("data-enabled") === "true",
        APP_NAME,
        { timeout: 15000 },
      );
      // 启动恢复
      await page.locator(`[data-testid="btn-app-start-${APP_NAME}"]`).click();
      await page.waitForFunction(
        (name) => document.querySelector(`[data-testid="app-status-${name}"]`)?.getAttribute("data-status") === "active",
        APP_NAME,
        { timeout: 20000 },
      );
      const c2 = await waitCurl(`http://127.0.0.1:${APP_PORT}/`, (x) => x.status === 200 && x.body === "ui-node-ok:world");
      assert(c2.status === 200, `启动后 curl=${c2.status}`);
      await page.waitForTimeout(400);
      await clearToasts(page);
      return "stop→inactive(curl失败) · enable 开关 off/on · start→active(curl 恢复)";
    });

    /* 6. 端口与进程 Tab（应用运行中截图） */
    await check("端口与进程 Tab：端口表映射 18099 → nebula-app-ui-node.service / ui-node（含 22 端口）", async () => {
      await page.locator('[data-testid="apps-tab-ports"]').click();
      await page.locator('[data-testid="apps-ports-tab"]').waitFor({ state: "visible", timeout: 8000 });
      const portRow = page.locator(`[data-testid="port-row-${APP_PORT}-127_0_0_1"]`).first();
      await portRow.waitFor({ state: "visible", timeout: 15000 });
      const txt = await portRow.innerText();
      assert(txt.includes(String(APP_PORT)) && txt.includes(APP_NAME) && txt.includes("nebula-app-ui-node.service"), `端口行=${txt}`);
      assert((await portRow.getAttribute("data-managed")) === "true", "端口行应标记 managed");
      const row22 = page.locator('[data-testid="port-row-22-0_0_0_0"]').first();
      await row22.waitFor({ state: "visible", timeout: 8000 });
      const summary = await page.locator('[data-testid="ports-summary"]').first().innerText();
      assert(summary.includes("1 个关联托管应用"), `ports-summary=${summary}`);
      // 仅托管应用筛选
      await page.locator('[data-testid="btn-ports-only-managed"]').click();
      await page.waitForTimeout(300);
      const managedRows = await page.locator('[data-testid="apps-ports-tab"] tbody tr').count();
      assert(managedRows === 1, `仅托管应用筛选后行数=${managedRows}`);
      await page.locator('[data-testid="btn-ports-only-managed"]').click();
      await page.waitForTimeout(300);
      await clearToasts(page);
      await portRow.scrollIntoViewIfNeeded();
      await page.waitForTimeout(300);
      await shot(page, "07-ports");
      await page.locator('[data-testid="apps-tab-apps"]').click();
      await page.locator(`[data-testid="app-card-${APP_NAME}"]`).waitFor({ state: "visible", timeout: 8000 });
      return `18099 → ${APP_NAME} / nebula-app-ui-node.service · 22 端口存在`;
    });

    /* 7. 窄屏 390×844 */
    await check("窄屏 390×844：面板/卡片无横向溢出，新建对话框适配且可滚动", async () => {
      if ((await page.locator(`[data-testid="app-card-${APP_NAME}"]`).count()) === 0) {
        await page.locator('[data-testid="apps-tab-apps"]').click();
        await page.locator(`[data-testid="app-card-${APP_NAME}"]`).waitFor({ state: "visible", timeout: 8000 });
      }
      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForTimeout(700);
      const info = await page.evaluate(() => {
        const root = document.querySelector('[data-testid="apps-root"]');
        const r = root ? root.getBoundingClientRect() : null;
        const doc = document.documentElement;
        return {
          innerWidth: window.innerWidth,
          root: r ? { left: Math.round(r.left), right: Math.round(r.right), width: Math.round(r.width), height: Math.round(r.height) } : null,
          docOverflow: Math.max(doc.scrollWidth, document.body.scrollWidth) - window.innerWidth,
        };
      });
      assert(info.root && info.root.left >= 0 && info.root.right <= info.innerWidth + 1, `apps-root 超出视口：${JSON.stringify(info)}`);
      assert(info.docOverflow <= 1, `页面横向溢出 ${info.docOverflow}px`);
      await clearToasts(page);
      await shot(page, "08-mobile");
      // 打开新建对话框检查窄屏适配
      await page.locator('[data-testid="btn-app-create"]:visible').first().click();
      const dialog = page.locator('[data-testid="app-dialog"]').first();
      await dialog.waitFor({ state: "visible", timeout: 6000 });
      await page.waitForTimeout(400);
      const dbox = await dialog.boundingBox();
      assert(dbox && dbox.x >= -1 && dbox.x + dbox.width <= 391, `窄屏对话框超出视口：${JSON.stringify(dbox)}`);
      assert(dbox.y >= -1 && dbox.y + dbox.height <= 845, `窄屏对话框高度超出视口：${JSON.stringify(dbox)}`);
      await clearToasts(page);
      await shot(page, "08b-mobile-dialog");
      await page.keyboard.press("Escape");
      await dialog.waitFor({ state: "hidden", timeout: 5000 });
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.waitForTimeout(500);
      return `root=${info.root.width}x${info.root.height} docOverflow=${info.docOverflow} dialog=${Math.round(dbox.width)}x${Math.round(dbox.height)}`;
    });

    /* 8. 删除确认框 → 删除 */
    await check("删除确认框：显示应用目录与「同时删除应用目录」选项（/opt/nebula-apps 下可勾选）→ 确认删除后目录/unit 移除、卡片消失、空状态", async () => {
      await page.locator(`[data-testid="btn-app-delete-${APP_NAME}"]`).click();
      const dlg = page.locator('[data-testid="app-delete-dialog"]').first();
      await dlg.waitFor({ state: "visible", timeout: 6000 });
      const dlgText = await dlg.innerText();
      assert(dlgText.includes(APP_NAME) && dlgText.includes(APP_DIR), `删除对话框内容=${dlgText.slice(0, 160)}`);
      const cb = page.locator('[data-testid="checkbox-app-delete-files"]').first();
      assert(!(await cb.isDisabled()), "cwd 在 /opt/nebula-apps/ 下时删除目录复选框应可勾选");
      await cb.check();
      await page.waitForTimeout(250);
      await clearToasts(page);
      await shot(page, "06-app-delete");
      await page.locator('[data-testid="btn-app-delete-confirm"]').click();
      await dlg.waitFor({ state: "hidden", timeout: 30000 });
      await page.waitForFunction((name) => !document.querySelector(`[data-testid="app-card-${name}"]`), APP_NAME, { timeout: 12000 });
      await page.locator('[data-testid="apps-empty"]').waitFor({ state: "visible", timeout: 10000 });
      const chk = await localSh(
        `echo "UNIT=$(test -e /etc/systemd/system/nebula-app-${APP_NAME}.service && echo YES || echo NO)"; ` +
          `echo "DIR=$(test -d ${APP_DIR} && echo YES || echo NO)"; ` +
          `echo "ENV=$(ls /etc/nebula-apps/${APP_NAME}* 2>/dev/null | wc -l)"`,
      );
      assert(chk.out.includes("UNIT=NO") && chk.out.includes("DIR=NO") && chk.out.includes("ENV=0"), `删除后残留：${chk.out}`);
      await clearToasts(page);
      await shot(page, "06b-app-deleted");
      return `对话框含目录选项 · unit/目录/env 已移除 · 回到空状态`;
    });

    /* 9. 自动断言 */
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
    if (hostId) {
      await apiReq("POST", `${API}/apps/delete`, { hostId, name: APP_NAME, deleteFiles: true }).catch(() => {});
      await apiReq("DELETE", `/api/hosts/${hostId}`).catch(() => {});
    }
    await forceCleanupApp();
    await localSh("sudo -n rmdir /opt/nebula-apps /etc/nebula-apps 2>/dev/null || true");
    await stopServer();
    if (dataDir) {
      try {
        fs.rmSync(dataDir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
    log("[cleanup] 已清理测试应用/unit/目录/临时主机/临时数据目录与测试服务进程");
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
  log("\n================ 应用管理面板 UI 验证汇总 ================");
  log(`PASS: ${summary.passed}  FAIL: ${summary.failed}`);
  if (failed.length) {
    for (const f of failed) log(`  ✗ ${f.name} — ${f.detail}`);
  }
  log(`截图：${screenshots.map((s) => `docs/screenshots/apps/${s}`).join(", ")}`);
  process.exitCode = exitCode || (failed.length ? 1 : 0);
}

main().catch((err) => {
  console.error("未捕获错误：", err);
  process.exit(1);
});
