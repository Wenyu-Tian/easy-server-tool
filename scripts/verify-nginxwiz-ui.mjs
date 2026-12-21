#!/usr/bin/env node
/**
 * NEBULA Console (Go + Vite SPA) — 内置 nginx-wizard 面板 Playwright 真实浏览器验收脚本
 *
 * 流程：
 *   1. 构建前端 + Go 二进制并启动临时 DATA_DIR 服务（默认端口 3411，NEBULA_AUTH_DISABLED=1）
 *   2. 创建 127.0.0.1 测试主机（ubuntu + ~/.ssh/id_ed25519）
 *   3. 打开导航「建站向导」nav-plugin-nginx-wizard → 运行环境状态条/类型卡片/表单 → 01-wizard-init.png
 *   4. 选择 Node.js 应用类型 → 填表 → 预览配置 → 02-wizard-plan.png
 *   5. 一键创建 → 成功结果卡（URL/服务状态/steps）→ curl 验证 → 03-wizard-created.png
 *   6. 批量管理 Tab → 勾选站点 → 批量禁用 → 结果 toast/逐项结果 → 04-batch.png
 *   7. 备份还原 Tab → 立即备份 → 列表出现 → 删除站点 → 恢复（覆盖）→ 站点回来 → 05-backup-restore.png
 *   8. 非法输入校验错误 → 06-wizard-validation.png
 *   9. 窄屏 390×844 → 07-mobile.png
 *  10. 断言 console error 0 / pageerror 0 / 未预期失败请求 0；清理测试站点/服务/备份/临时主机/临时数据
 *
 * 用法：
 *   node scripts/verify-nginxwiz-ui.mjs
 *   node scripts/verify-nginxwiz-ui.mjs --skip-build
 *   node scripts/verify-nginxwiz-ui.mjs --headed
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
const SHOTS_DIR = path.join(ROOT, "docs", "screenshots", "nginxwiz");
const REPORT_PATH = path.join(SHOTS_DIR, "report.json");
const SERVER_BIN = "/tmp/nebula-nginxwiz-ui-verify";
const SERVER_LOG = "/tmp/nebula-nginxwiz-ui-verify-server.log";
const PORT = Number(process.env.NGINXWIZ_UI_PORT || 3411);
const BASE = `http://127.0.0.1:${PORT}`;

const SITE_NAME = "wiz-ui-node";
const SITE_PORT = 18111;
const APP_PORT = 18112;
const START_CMD = `node -e "require('http').createServer(function(q,s){s.end('wiz-ui-ok')}).listen(${APP_PORT})"`;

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
  if (await isPortOpen(PORT)) throw new Error(`端口 ${PORT} 已被占用，请停止占用进程或设置 NGINXWIZ_UI_PORT`);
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
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "nebula-nginxwiz-ui-data-"));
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

async function curlStatus(url, timeoutMs = 4000) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    const text = await res.text();
    return { status: res.status, body: text };
  } catch (err) {
    return { status: 0, body: "", error: String(err?.cause?.code || err?.name || err) };
  }
}

async function waitForHttp(url, pred, timeoutMs = 7000) {
  const deadline = Date.now() + timeoutMs;
  let last = { status: 0, body: "" };
  while (Date.now() < deadline) {
    last = await curlStatus(url, 1500);
    if (pred(last)) return last;
    await sleep(250);
  }
  return last;
}

async function createTestHost() {
  const key = fs.readFileSync(path.join(os.homedir(), ".ssh", "id_ed25519"), "utf8");
  const created = await apiReq("POST", "/api/hosts", {
    name: "建站向导 UI 测试主机",
    host: "127.0.0.1",
    port: 22,
    username: "ubuntu",
    authType: "privateKey",
    privateKey: key,
    group: "测试环境",
    notes: "verify-nginxwiz-ui.mjs 自动化 UI 校验本地 SSH 测试主机",
  });
  assert(created.status === 201 && created.data?.host?.id, `创建测试主机失败：${created.status} ${created.text}`);
  return created.data.host;
}

async function localSh(cmd) {
  const r = await runCmd("bash", ["-lc", cmd]);
  return { code: r.code, out: (r.stdout || "").trim(), err: (r.stderr || "").trim() };
}

async function cleanupHost() {
  const leftover = ["wiz-ui-node", "wiz-ui-php", "wiz-ui-bad"];
  await localSh(
    `sudo -n systemctl disable --now nebula-${SITE_NAME} >/dev/null 2>&1 || true; sudo -n rm -f /etc/systemd/system/nebula-${SITE_NAME}.service /etc/nebula-apps/${SITE_NAME}.env; sudo -n rmdir /etc/nebula-apps 2>/dev/null || true; sudo -n systemctl daemon-reload >/dev/null 2>&1 || true; for n in ${leftover.join(" ")}; do sudo -n rm -f /etc/nginx/sites-enabled/$n /etc/nginx/sites-available/$n /etc/nginx/conf.d/$n.conf /etc/nginx/conf.d/$n.conf.disabled; done; sudo -n rm -rf /opt/nebula-apps/${SITE_NAME} /opt/nebula-apps /var/backups/nebula-nginx 2>/dev/null || true; sudo -n rm -f /var/log/nginx/${leftover.join(".* /var/log/nginx/")}.* 2>/dev/null || true; sudo -n nginx -t >/dev/null 2>&1 && sudo -n systemctl reload nginx >/dev/null 2>&1 || true`,
  );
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
  let backupId = "";
  try {
    await startServer();
    await cleanupHost();
    const host = await createTestHost();
    hostId = host.id;
    // 预清理通过 API（若控制台可访问）
    await apiReq("POST", "/api/plugins/nginx-wizard/api/sites/batch", { hostId, action: "delete", names: [{ name: SITE_NAME, scope: "sites-available" }] }).catch(() => {});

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

    /* 1. 导航进入建站向导 */
    await check("导航 nav-plugin-nginx-wizard 打开建站向导面板并加载运行环境", async () => {
      // Hub 导航瘦身兼容：插件面板入口在 Hub 卡片（data-nav-testid）或「更多」下拉中
      const { clickNavTestId } = await import("./lib/nav-compat.mjs");
      await clickNavTestId(page, "nav-plugin-nginx-wizard");
      await page.locator('[data-testid="nginxwiz-root"]').waitFor({ state: "visible", timeout: 12000 });
      await page.locator('[data-testid="wizard-runtime-bar"]').waitFor({ state: "visible", timeout: 8000 });
      // 等待运行环境检测完成（nginx 徽标出现）
      await page.locator('[data-testid="wizard-rt-nginx"]').waitFor({ state: "visible", timeout: 20000 });
      await page.waitForTimeout(300);
      const rtText = await page.locator('[data-testid="wizard-runtime-bar"]').innerText();
      assert(rtText.includes("Nginx") && rtText.includes("运行中"), `运行环境条异常：${rtText.slice(0, 120)}`);
      assert((await page.locator('[data-testid="wizard-rt-node"]').count()) > 0, "缺少 Node 运行环境徽标");
      assert((await page.locator('[data-testid="wizard-rt-python3"]').count()) > 0, "缺少 Python3 徽标");
      for (const id of ["wizard-host-select", "btn-wizard-refresh-runtimes", "wizard-tab-btn", "wizard-tab-batch", "wizard-tab-backups", "wizard-type-static", "wizard-type-php", "wizard-type-node", "wizard-type-java", "wizard-type-go", "wizard-type-python", "wizard-type-proxy", "input-wizard-name", "input-wizard-domains", "input-wizard-port", "btn-wizard-plan", "btn-wizard-create", "wizard-empty-preview"]) {
        assert((await page.locator(`[data-testid="${id}"]`).count()) > 0, `缺少 data-testid=${id}`);
      }
      const rootBox = await page.locator('[data-testid="nginxwiz-root"]').boundingBox();
      assert(rootBox && rootBox.width > 900 && rootBox.height > 500, `nginxwiz-root 尺寸异常：${JSON.stringify(rootBox)}`);
      return `runtime bar="${rtText.replace(/\s+/g, " ").slice(0, 110)}" root=${Math.round(rootBox.width)}x${Math.round(rootBox.height)}`;
    });
    await page.waitForTimeout(300);
    await shot(page, "01-wizard-init");

    /* 2. 选择 Node 应用类型 → 填表 → 预览配置 */
    await check("选择 Node.js 应用类型 → 填表（名称/域名/端口/启动命令/环境变量）→ 预览配置", async () => {
      await page.locator('[data-testid="wizard-type-node"]').click();
      await page.locator('[data-testid="wizard-app-fields"]').waitFor({ state: "visible", timeout: 5000 });
      await page.locator('[data-testid="input-wizard-name"]').fill(SITE_NAME);
      await page.locator('[data-testid="input-wizard-domains"]').fill("wiz-ui.local, www.wiz-ui.local");
      await page.locator('[data-testid="input-wizard-port"]').fill(String(SITE_PORT));
      await page.locator('[data-testid="input-wizard-app-port"]').fill(String(APP_PORT));
      await page.locator('[data-testid="input-wizard-start-command"]').fill(START_CMD);
      await page.locator('[data-testid="input-wizard-cwd"]').fill(`/opt/nebula-apps/${SITE_NAME}`);
      await page.locator('[data-testid="select-wizard-user"]').selectOption("ubuntu");
      await page.locator('[data-testid="input-wizard-env-key-0"]').fill("NODE_ENV");
      await page.locator('[data-testid="input-wizard-env-val-0"]').fill("production");
      await page.locator('[data-testid="btn-wizard-env-add"]').click();
      await page.locator('[data-testid="input-wizard-env-key-1"]').fill("APP_NAME");
      await page.locator('[data-testid="input-wizard-env-val-1"]').fill("wiz ui demo");
      const domainsText = await page.locator('[data-testid="input-wizard-domains"]').inputValue();
      assert(domainsText.includes("wiz-ui.local"), "域名输入异常");
      await page.locator('[data-testid="btn-wizard-plan"]').click();
      await page.locator('[data-testid="wizard-plan-panel"]').waitFor({ state: "visible", timeout: 20000 });
      const planText = await page.locator('[data-testid="wizard-plan-panel"]').innerText();
      assert(planText.includes(`/etc/nginx/sites-available/${SITE_NAME}`), "预览缺少站点配置路径");
      assert(planText.includes(`/etc/systemd/system/nebula-${SITE_NAME}.service`), "预览缺少 systemd 单元路径");
      assert(planText.includes(`/etc/nebula-apps/${SITE_NAME}.env`), "预览缺少 env 文件路径");
      assert(planText.includes("proxy_pass http://127.0.0.1:"), "预览缺少 proxy_pass 配置");
      assert(planText.includes("nginx -t"), "预览缺少将执行的命令");
      const planContent = await page.locator('[data-testid="wizard-plan-content-0"]').innerText();
      assert(planContent.includes("server_name"), "预览代码块为空");
      assert((await page.locator('[data-testid="wizard-plan-warnings"]').count()) > 0, "缺少警告区（应用端口/反代提示）");
      const fsCheck = await localSh(`test -e /etc/nginx/sites-available/${SITE_NAME} && echo EXISTS || echo NOPE`);
      assert(fsCheck.out === "NOPE", "预览不应创建站点文件");
      return `预览文件 ${await page.locator('[data-testid^="wizard-plan-file-"]').count()} 个，含配置/单元/env/命令`;
    });
    await page.waitForTimeout(350);
    await clearToasts(page);
    await shot(page, "02-wizard-plan");

    /* 3. 一键创建 */
    await check("一键创建 Node 站点 → 成功结果卡（URL/服务运行中/steps）→ curl 返回 wiz-ui-ok", async () => {
      await page.locator('[data-testid="btn-wizard-create"]').click();
      await page.locator('[data-testid="wizard-result"]').waitFor({ state: "visible", timeout: 45000 });
      const txt = await page.locator('[data-testid="wizard-result"]').innerText();
      assert(txt.includes(SITE_NAME), `结果卡缺少站点名：${txt.slice(0, 120)}`);
      assert(txt.includes("创建成功"), "结果卡缺少成功标题");
      const url = (await page.locator('[data-testid="wizard-result-url"]').innerText()).trim();
      assert(url === `http://wiz-ui.local:${SITE_PORT}`, `访问 URL 异常：${url}`);
      const svc = page.locator('[data-testid="wizard-result-service"]');
      await svc.waitFor({ state: "visible", timeout: 5000 });
      assert((await svc.getAttribute("data-active")) === "true", `应用服务未 active：${await svc.innerText()}`);
      const steps = await page.locator('[data-testid="wizard-steps"] [data-testid^="wizard-step-"]').count();
      assert(steps >= 4, `步骤数量异常：${steps}`);
      const allOk = await page.locator('[data-testid="wizard-steps"] [data-testid^="wizard-step-"]').evaluateAll((els) => els.every((e) => e.getAttribute("data-ok") === "true"));
      assert(allOk, "存在失败步骤");
      assert((await page.locator('[data-testid="btn-wizard-open-nginx"]').count()) > 0, "缺少「打开 Nginx 面板」按钮");
      const c = await waitForHttp(`http://127.0.0.1:${SITE_PORT}/`, (x) => x.status === 200 && x.body.includes("wiz-ui-ok"), 8000);
      assert(c.status === 200 && c.body === "wiz-ui-ok", `curl 验证失败：${c.status} ${c.body} ${c.error || ""}`);
      return `url=${url} steps=${steps} service=active curl=${c.body}`;
    });
    await page.waitForTimeout(500);
    await clearToasts(page);
    await shot(page, "03-wizard-created");

    /* 4. 批量管理 Tab：禁用 */
    await check("批量管理 Tab：站点表显示 wiz-ui-node → 勾选 → 批量禁用 → 逐项结果与状态徽标更新", async () => {
      await page.locator('[data-testid="wizard-tab-batch"]').click();
      await page.locator('[data-testid="batch-tab"]').waitFor({ state: "visible", timeout: 8000 });
      await page.locator('[data-testid="batch-table"]').waitFor({ state: "visible", timeout: 12000 });
      for (const id of ["input-wizard-site-search", "batch-select-all", "btn-batch-enable", "btn-batch-disable", "btn-batch-delete", "btn-batch-reload"]) {
        assert((await page.locator(`[data-testid="${id}"]`).count()) > 0, `缺少 data-testid=${id}`);
      }
      // 搜索过滤
      await page.locator('[data-testid="input-wizard-site-search"]').fill(SITE_NAME);
      await page.waitForTimeout(250);
      const row = page.locator(`[data-testid="batch-row-sites-available-${SITE_NAME}"]`).first();
      await row.waitFor({ state: "visible", timeout: 6000 });
      const rowText = await row.innerText();
      assert(rowText.includes("wiz-ui.local") && rowText.includes(String(SITE_PORT)), `行内容异常：${rowText.replace(/\s+/g, " ").slice(0, 120)}`);
      assert((await row.getAttribute("data-enabled")) === "true", "初始应为已启用");
      await page.locator(`[data-testid="batch-check-sites-available-${SITE_NAME}"]`).check();
      await page.waitForTimeout(150);
      await page.locator('[data-testid="btn-batch-disable"]').click();
      await page.locator('[data-testid="batch-results"]').waitFor({ state: "visible", timeout: 25000 });
      const resText = await page.locator('[data-testid="batch-results"]').innerText();
      assert(resText.includes(SITE_NAME), `批量结果缺少站点名：${resText}`);
      const resOk = await page.locator('[data-testid="batch-result-0"]').getAttribute("data-ok");
      assert(resOk === "true", "批量禁用结果应为成功");
      await page.waitForFunction(
        (name) => document.querySelector(`[data-testid="batch-row-sites-available-${name}"]`)?.getAttribute("data-enabled") === "false",
        SITE_NAME,
        { timeout: 12000 },
      );
      const statusText = await page.locator(`[data-testid="batch-status-${SITE_NAME}"]`).innerText();
      assert(statusText.includes("已禁用"), `状态徽标未更新：${statusText}`);
      const down = await waitForHttpDown(`http://127.0.0.1:${SITE_PORT}/`, 5000);
      assert(down, "批量禁用后站点仍可访问");
      return `结果=${resText.replace(/\s+/g, " ").slice(0, 60)} · curl 不通`;
    });
    await page.waitForTimeout(400);
    await clearToasts(page);
    await shot(page, "04-batch");

    // 重新启用站点后再备份（备份将记录 enabled 状态并在恢复时还原软链）
    await page.locator(`[data-testid="batch-check-sites-available-${SITE_NAME}"]`).check();
    await page.locator('[data-testid="btn-batch-enable"]').click();
    await page.waitForFunction(
      (name) => document.querySelector(`[data-testid="batch-row-sites-available-${name}"]`)?.getAttribute("data-enabled") === "true",
      SITE_NAME,
      { timeout: 15000 },
    );
    const upAgain = await waitForHttp(`http://127.0.0.1:${SITE_PORT}/`, (x) => x.status === 200 && x.body.includes("wiz-ui-ok"), 8000);
    assert(upAgain.status === 200, `重新启用后 curl 失败：${upAgain.status}`);
    await clearToasts(page);
    await page.locator('[data-testid="input-wizard-site-search"]').fill("");
    await page.waitForTimeout(200);

    /* 5. 备份还原 Tab */
    await check("备份还原 Tab：立即备份全部站点 → 列表出现 → 删除站点 → 恢复（覆盖）→ 站点回来且可访问", async () => {
      await page.locator('[data-testid="wizard-tab-backups"]').click();
      await page.locator('[data-testid="backups-tab"]').waitFor({ state: "visible", timeout: 8000 });
      await page.waitForTimeout(700);
      await page.locator('[data-testid="input-backup-note"]').fill("UI 验收备份");
      await page.locator('[data-testid="btn-backup-create-all"]').click();
      const card = page.locator('[data-testid^="backup-card-"]').first();
      await card.waitFor({ state: "visible", timeout: 20000 });
      const cardText = await card.innerText();
      assert(cardText.includes("UI 验收备份"), `备份卡片缺少备注：${cardText.slice(0, 120)}`);
      const idAttr = await card.getAttribute("data-testid");
      backupId = idAttr.replace("backup-card-", "");
      const listBefore = await page.locator('[data-testid^="backup-card-"]').count();
      assert(listBefore >= 1, "备份列表为空");
      // 通过 API 删除站点（批量删除），模拟误删
      const delRes = await apiReq("POST", "/api/plugins/nginx-wizard/api/sites/batch", { hostId, action: "delete", names: [{ name: SITE_NAME, scope: "sites-available" }] });
      assert(delRes.status === 200 && delRes.data?.ok, `删除站点失败：${delRes.status} ${delRes.text}`);
      await page.locator('[data-testid="btn-backup-refresh"]').click();
      await page.waitForTimeout(500);
      await page.waitForFunction(
        (name) => !document.querySelector(`[data-testid="batch-row-sites-available-${name}"]`),
        SITE_NAME,
        { timeout: 3000 },
      ).catch(() => {});
      // 恢复对话框
      await page.locator(`[data-testid="btn-backup-restore-${backupId}"]`).click();
      const dlg = page.locator('[data-testid="restore-dialog"]').first();
      await dlg.waitFor({ state: "visible", timeout: 6000 });
      const dlgText = await dlg.innerText();
      assert(dlgText.includes(backupId), "恢复对话框缺少备份 ID");
      const listText = await page.locator('[data-testid="restore-sites-list"]').innerText();
      assert(listText.includes(SITE_NAME), `恢复列表缺少站点：${listText.slice(0, 100)}`);
      await page.locator('[data-testid="restore-mode-overwrite"]').click();
      await page.locator('[data-testid="btn-restore-confirm"]').click();
      await dlg.waitFor({ state: "hidden", timeout: 20000 });
      await page.locator('[data-testid="restore-result"]').waitFor({ state: "visible", timeout: 12000 });
      const rrText = await page.locator('[data-testid="restore-result"]').innerText();
      assert(rrText.includes("恢复完成") && rrText.includes(SITE_NAME), `恢复结果异常：${rrText.slice(0, 120)}`);
      const up = await waitForHttp(`http://127.0.0.1:${SITE_PORT}/`, (x) => x.status === 200 && x.body.includes("wiz-ui-ok"), 8000);
      assert(up.status === 200 && up.body === "wiz-ui-ok", `恢复后 curl 失败：${up.status} ${up.body} ${up.error || ""}`);
      // 切到批量管理验证站点回来
      await page.locator('[data-testid="wizard-tab-batch"]').click();
      await page.locator(`[data-testid="batch-row-sites-available-${SITE_NAME}"]`).first().waitFor({ state: "visible", timeout: 10000 });
      await page.locator('[data-testid="wizard-tab-backups"]').click();
      await page.waitForTimeout(500);
      return `backup=${backupId} 恢复后 curl=${up.body}`;
    });
    await page.waitForTimeout(400);
    await clearToasts(page);
    await shot(page, "05-backup-restore");

    /* 6. 非法输入校验错误 */
    await check("非法输入校验：名称含 ; 与端口 70000 → 错误面板 + 回滚说明（details 可展开）", async () => {
      await page.locator('[data-testid="wizard-tab-btn"]').click();
      await page.locator('[data-testid="wizard-tab"]').waitFor({ state: "visible", timeout: 8000 });
      await page.locator('[data-testid="wizard-type-static"]').click();
      await page.locator('[data-testid="input-wizard-name"]').fill("bad;name");
      await page.locator('[data-testid="input-wizard-domains"]').fill("bad.local");
      await page.locator('[data-testid="input-wizard-port"]').fill("70000");
      await withExpectedError(async () => {
        await page.locator('[data-testid="btn-wizard-create"]').click();
        await page.locator('[data-testid="wizard-error"]').waitFor({ state: "visible", timeout: 15000 });
      });
      const errText = await page.locator('[data-testid="wizard-error-message"]').innerText();
      assert(errText.includes("站点名称不合法"), `错误文案不符：${errText}`);
      const rb = await page.locator('[data-testid="wizard-error-rollback"]').getAttribute("data-rolled-back");
      assert(rb === "false", `参数校验失败不应回滚，data-rolled-back=${rb}`);
      // 仅端口非法（名称合法）
      await page.locator('[data-testid="input-wizard-name"]').fill("wiz-ui-bad");
      await withExpectedError(async () => {
        await page.locator('[data-testid="btn-wizard-create"]').click();
        await page.waitForFunction(() => document.querySelector('[data-testid="wizard-error-message"]')?.textContent?.includes("监听端口不合法"), null, { timeout: 15000 });
      });
      const errText2 = await page.locator('[data-testid="wizard-error-message"]').innerText();
      assert(errText2.includes("监听端口"), `端口错误文案不符：${errText2}`);
      // 回滚说明可见；若含 details 日志则展开查看
      const rollbackText = await page.locator('[data-testid="wizard-error-rollback"]').innerText();
      assert(rollbackText.includes("未产生需要回滚的变更"), `回滚说明不符：${rollbackText}`);
      if ((await page.locator('[data-testid="wizard-error-details"] summary').count()) > 0) {
        await page.locator('[data-testid="wizard-error-details"] summary').click();
        await page.waitForTimeout(250);
      }
      return `名称错误="${errText.slice(0, 40)}" · 端口错误="${errText2.slice(0, 40)}"`;
    });
    await page.waitForTimeout(400);
    await clearToasts(page);
    await shot(page, "06-wizard-validation");

    /* 7. 窄屏 */
    await check("窄屏 390×844：面板自适应无横向溢出", async () => {
      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForTimeout(700);
      const info = await page.evaluate(() => {
        const root = document.querySelector('[data-testid="nginxwiz-root"]');
        const r = root ? root.getBoundingClientRect() : null;
        const doc = document.documentElement;
        return {
          innerWidth: window.innerWidth,
          root: r ? { left: Math.round(r.left), right: Math.round(r.right), width: Math.round(r.width), height: Math.round(r.height) } : null,
          docOverflow: Math.max(doc.scrollWidth, document.body.scrollWidth) - window.innerWidth,
          viewOverflow: (() => {
            const v = document.querySelector('[data-testid="view-plugin-nginx-wizard"]') || root?.parentElement;
            return v ? v.scrollWidth - v.clientWidth : 0;
          })(),
        };
      });
      assert(info.root && info.root.left >= 0 && info.root.right <= info.innerWidth + 1, `nginxwiz-root 超出视口：${JSON.stringify(info)}`);
      assert(info.docOverflow <= 1, `页面横向溢出 ${info.docOverflow}px`);
      assert(info.viewOverflow <= 1, `面板横向溢出 ${info.viewOverflow}px`);
      await page.waitForTimeout(250);
      await clearToasts(page);
      await shot(page, "07-mobile");
      return `root=${info.root.width}x${info.root.height} docOverflow=${info.docOverflow}`;
    });

    /* 8. 自动断言 */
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
      await apiReq("POST", "/api/plugins/nginx-wizard/api/sites/batch", { hostId, action: "delete", names: [{ name: SITE_NAME, scope: "sites-available" }] }).catch(() => {});
      await apiReq("DELETE", `/api/hosts/${hostId}`).catch(() => {});
    }
    await cleanupHost();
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
  log("\n================ 建站向导面板 UI 验证汇总 ================");
  log(`PASS: ${summary.passed}  FAIL: ${summary.failed}`);
  if (failed.length) {
    for (const f of failed) log(`  ✗ ${f.name} — ${f.detail}`);
  }
  log(`截图：${screenshots.map((s) => `docs/screenshots/nginxwiz/${s}`).join(", ")}`);
  process.exitCode = exitCode || (failed.length ? 1 : 0);
}

async function waitForHttpDown(url, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const c = await curlStatus(url, 1200);
    if (c.status === 0) return true;
    await sleep(200);
  }
  return false;
}

main().catch((err) => {
  console.error("未捕获错误：", err);
  process.exit(1);
});
