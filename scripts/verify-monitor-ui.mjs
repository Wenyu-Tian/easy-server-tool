#!/usr/bin/env node
/**
 * NEBULA Console — 内置 monitor-center 插件面板 Playwright 真实浏览器验收脚本
 *
 * 流程：
 *   1. 构建前端 + Go 二进制并启动临时 DATA_DIR 服务（默认端口 3418，NEBULA_MONITOR_TEST=1）
 *   2. 通过 API 创建 127.0.0.1 测试主机、监控目标；启动本地 webhook 接收服务（18121）
 *   3. 点击导航「监控告警」（nav-plugin-monitor-center）→ 总览目标卡片 + 指标 + Top 进程 → 01-monitor-overview.png
 *   4. 采集多个点 → 趋势图 / 主机切换 / hover tooltip → 02-monitor-series.png
 *   5. 告警规则 Tab：新建规则对话框（进程不存在）→ 保存 → 采集触发 → 规则列表显示 → 03-rules-list.png / 04-rule-dialog.png
 *   6. 通知渠道 Tab：新建 webhook 渠道 + 发送测试成功 → 05-channels.png
 *   7. 告警历史 Tab：显示触发的告警与各渠道通知结果（ok/失败图标）→ 06-alerts-history.png
 *   8. 安全防护 Tab：fail2ban 真实状态（只读）、jail 列表、展开详情、查看配置 → 07-fail2ban.png
 *   9. 告警历史：清空确认框（截图后取消）→ 08-alerts-clear-confirm.png
 *  10. 窄屏 390×844 → 09-mobile.png
 *  11. 断言 console error 0 / pageerror 0 / 非预期失败请求 0；清理测试数据/主机/临时目录/进程
 *
 * 用法：
 *   node scripts/verify-monitor-ui.mjs
 *   node scripts/verify-monitor-ui.mjs --skip-build
 *   node scripts/verify-monitor-ui.mjs --headed
 */
import { spawn } from "node:child_process";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const SHOTS_DIR = path.join(ROOT, "docs", "screenshots", "monitor");
const REPORT_PATH = path.join(SHOTS_DIR, "report.json");
const SERVER_BIN = "/tmp/nebula-monitor-ui-verify";
const SERVER_LOG = "/tmp/nebula-monitor-ui-verify-server.log";
const PORT = Number(process.env.MONITOR_UI_PORT || 3418);
const BASE = `http://127.0.0.1:${PORT}`;
const HOOK_PORT = Number(process.env.MONITOR_UI_HOOK_PORT || 18121);

const args = process.argv.slice(2);
const SKIP_BUILD = args.includes("--skip-build");
const HEADED = args.includes("--headed");

const results = [];
const consoleErrors = [];
const pageErrors = [];
const failedRequests = [];
const screenshots = [];
let expectedErrorDepth = 0;
const hookReceived = [];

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

function findChromium() {
  const home = os.homedir();
  const candidates = [
    path.join(home, ".cache/ms-playwright/chromium-1187/chrome-linux/chrome"),
    path.join(home, ".cache/ms-playwright/chromium_headless_shell-1187/chrome-linux/headless_shell"),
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

function runCmd(cmd, cmdArgs, { cwd = ROOT, timeout = 300000 } = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, cmdArgs, { cwd, stdio: ["ignore", "pipe", "pipe"] });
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
let hookServer = null;
let dataDir = null;

async function startHookServer() {
  return new Promise((resolve, reject) => {
    hookServer = http.createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c.toString()));
      req.on("end", () => {
        let json = null;
        try {
          json = JSON.parse(body);
        } catch {
          json = null;
        }
        hookReceived.push({ path: req.url, body: json, ts: Date.now() });
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      });
    });
    hookServer.once("error", reject);
    hookServer.listen(HOOK_PORT, "127.0.0.1", () => resolve());
  });
}

async function startServer() {
  if (await isPortOpen(PORT)) throw new Error(`端口 ${PORT} 已被占用，请停止占用进程或设置 MONITOR_UI_PORT`);
  if (!SKIP_BUILD) {
    log("[server] 正在构建前端（npm run build:web）…");
    const web = await runCmd("npm", ["run", "build:web"]);
    if (web.code !== 0) throw new Error(`前端构建失败：\n${(web.stderr || web.stdout).slice(-1200)}`);
    log("[server] 正在构建 Go 二进制…");
    const goBuild = await runCmd("go", ["build", "-o", SERVER_BIN, "./cmd/nebula"]);
    if (goBuild.code !== 0) throw new Error(`Go 构建失败：\n${(goBuild.stderr || goBuild.stdout).slice(-1200)}`);
  } else if (!fs.existsSync(SERVER_BIN)) {
    const goBuild = await runCmd("go", ["build", "-o", SERVER_BIN, "./cmd/nebula"]);
    if (goBuild.code !== 0) throw new Error(`Go 构建失败：\n${(goBuild.stderr || goBuild.stdout).slice(-1200)}`);
  }
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "nebula-monitor-ui-data-"));
  const logFd = fs.openSync(SERVER_LOG, "w");
  log(`[server] 启动 ${SERVER_BIN} -port ${PORT} -data-dir ${dataDir}`);
  serverProc = spawn(SERVER_BIN, ["-port", String(PORT), "-data-dir", dataDir], {
    cwd: ROOT,
    env: { ...process.env, NEBULA_AUTH_DISABLED: "1", NEBULA_MONITOR_TEST: "1" },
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
const mApi = (method, p, body) => apiReq(method, `/api/plugins/monitor-center/api${p}`, body);

async function createTestHost(name) {
  const key = fs.readFileSync(path.join(os.homedir(), ".ssh", "id_ed25519"), "utf8");
  const created = await apiReq("POST", "/api/hosts", {
    name,
    host: "127.0.0.1",
    port: 22,
    username: "ubuntu",
    authType: "privateKey",
    privateKey: key,
    group: "测试环境",
    notes: "verify-monitor-ui.mjs 自动化 UI 校验本地 SSH 测试主机",
  });
  assert(created.status === 201 && created.data?.host?.id, `创建测试主机失败：${created.status} ${created.text}`);
  return created.data.host;
}

async function openMonitorPanel(page) {
  // Hub 导航瘦身兼容：插件面板入口在 Hub 卡片（data-nav-testid）或「更多」下拉中
  const { clickNavTestId } = await import("./lib/nav-compat.mjs");
  await clickNavTestId(page, "nav-plugin-monitor-center");
  await page.locator('[data-testid="monitor-root"]').waitFor({ state: "visible", timeout: 12000 });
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
  const createdRuleIds = [];
  const createdChannelIds = [];
  try {
    await startHookServer();
    await startServer();
    const host = await createTestHost("监控面板测试主机");
    hostId = host.id;

    // 设置监控目标并采集多个点（供趋势图与卡片展示）
    let r = await mApi("POST", "/targets", { hostId, intervalSec: 60, enabled: true, name: "本机" });
    assert(r.status === 200, `设置监控目标失败：${r.status} ${r.text}`);
    for (let i = 0; i < 4; i++) {
      const c = await mApi("POST", "/collect-now", { hostId });
      assert(c.status === 200 && c.data?.metrics, `采集失败：${c.status} ${c.text.slice(0, 200)}`);
      await sleep(350);
    }
    // 预先创建一个 webhook 渠道，使告警通知结果可视化
    const ch = await mApi("POST", "/channels", { name: "本地 Webhook（演示）", type: "webhook", url: `http://127.0.0.1:${HOOK_PORT}/hook`, method: "POST", enabled: true });
    assert(ch.status === 201, `创建 webhook 渠道失败：${ch.status} ${ch.text}`);
    createdChannelIds.push(ch.data.channel.id);

    browser = await chromium.launch({
      executablePath: chromiumPath,
      headless: !HEADED,
      args: ["--no-sandbox", "--disable-dev-shm-usage", "--font-render-hinting=none", "--disable-gpu"],
    });
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1, locale: "zh-CN" });
    const page = await context.newPage();
    page.setDefaultTimeout(18000);
    attachPageListeners(page);

    await page.goto(BASE + "/", { waitUntil: "domcontentloaded" });
    await page.waitForSelector('[data-testid="shell-root"]', { timeout: 20000 });
    await page.waitForTimeout(900);

    /* 1. 总览 */
    await check("导航 nav-plugin-monitor-center 打开监控告警面板 → 总览展示目标主机卡片与实时指标", async () => {
      await openMonitorPanel(page);
      await page.locator('[data-testid="mon-overview-tab"]').waitFor({ state: "visible", timeout: 10000 });
      for (const id of ["mon-host-select", "btn-mon-refresh", "mon-auto-refresh-switch", "mon-tab-overview", "mon-tab-rules", "mon-tab-channels", "mon-tab-alerts", "mon-tab-f2b", "btn-mon-add-target"]) {
        assert((await page.locator(`[data-testid="${id}"]`).count()) > 0, `缺少 data-testid=${id}`);
      }
      const card = page.locator(`[data-testid="mon-target-card-${hostId}"]`).first();
      await card.waitFor({ state: "visible", timeout: 10000 });
      await page.waitForFunction(
        (hid) => {
          const el = document.querySelector(`[data-testid="mon-target-cpu-${hid}"]`);
          return el && el.textContent && el.textContent.includes("%") && !el.textContent.startsWith("0.0");
        },
        hostId,
        { timeout: 15000 },
      );
      const detail = page.locator('[data-testid="mon-host-detail"]').first();
      await detail.waitFor({ state: "visible", timeout: 10000 });
      await page.waitForFunction(() => {
        const el = document.querySelector('[data-testid="mon-metric-cpu"]');
        return el && el.textContent && el.textContent.includes("%");
      }, { timeout: 15000 });
      const top = await page.locator('[data-testid="mon-top-procs"]').innerText();
      assert(top.includes("Top CPU") && top.includes("Top 内存"), `Top 进程区异常：${top.slice(0, 80)}`);
      const chart = page.locator('[data-testid="mon-series-chart-svg"]').first();
      await chart.waitFor({ state: "visible", timeout: 10000 });
      const rootBox = await page.locator('[data-testid="monitor-root"]').boundingBox();
      assert(rootBox && rootBox.width > 900 && rootBox.height > 500, `root 尺寸异常：${JSON.stringify(rootBox)}`);
      return `目标卡片在线，CPU/内存/磁盘/负载/Top 进程与趋势图已渲染 root=${Math.round(rootBox.width)}x${Math.round(rootBox.height)}`;
    });
    await page.waitForTimeout(300);
    await shot(page, "01-monitor-overview");

    /* 2. 趋势图 / hover / 范围切换 */
    await check("趋势图：hover tooltip、范围切换（1h/6h/12h）与主机切换", async () => {
      const legend = page.locator('[data-testid="mon-series-chart-legend"]').first();
      await legend.waitFor({ state: "visible", timeout: 6000 });
      const svg = page.locator('[data-testid="mon-series-chart-svg"]').first();
      const box = await svg.boundingBox();
      assert(box && box.width > 300, `趋势图尺寸异常：${JSON.stringify(box)}`);
      await page.mouse.move(box.x + box.width * 0.55, box.y + box.height * 0.5);
      await page.locator('[data-testid="mon-series-chart-tooltip"]').first().waitFor({ state: "visible", timeout: 5000 });
      const tip = await page.locator('[data-testid="mon-series-chart-tooltip"]').first().innerText();
      assert(/CPU %/.test(tip) && /内存 %/.test(tip), `tooltip 内容异常：${tip}`);
      // 图例切换（关闭磁盘线）
      await page.locator('[data-testid="mon-series-chart-legend-disk"]').click();
      await page.waitForTimeout(150);
      const diskPressed = await page.locator('[data-testid="mon-series-chart-legend-disk"]').getAttribute("aria-pressed");
      assert(diskPressed === "false", `图例切换失败 aria-pressed=${diskPressed}`);
      await page.locator('[data-testid="mon-series-chart-legend-disk"]').click();
      // 范围切换
      await page.locator('[data-testid="mon-range-6h"]').click();
      await page.waitForTimeout(700);
      await page.locator('[data-testid="mon-range-1h"]').click();
      await page.waitForTimeout(700);
      // 再采集一次，确认按钮可用
      await page.locator(`[data-testid="btn-mon-collect-${hostId}"]`).first().click();
      await page.locator('[data-sonner-toast]').filter({ hasText: /已采集/ }).first().waitFor({ state: "visible", timeout: 15000 });
      await page.waitForTimeout(700);
      const loads = await page.locator(`[data-testid="mon-target-load-${hostId}"]`).first().innerText();
      assert(loads.includes("负载"), `卡片负载信息缺失：${loads}`);
      await page.mouse.move(box.x + box.width * 0.6, box.y + box.height * 0.45);
      await page.waitForTimeout(250);
      await clearToasts(page);
      return `tooltip=${tip.replace(/\s+/g, " ").slice(0, 60)}`;
    });
    await shot(page, "02-monitor-series");

    /* 3. 告警规则 Tab + 新建规则 */
    let ruleId = "";
    await check("告警规则 Tab：新建规则对话框（进程不存在）→ 校验错误 → 保存成功 → 立即采集触发", async () => {
      await page.locator('[data-testid="mon-tab-rules"]').click();
      await page.locator('[data-testid="mon-rules-tab"]').waitFor({ state: "visible", timeout: 8000 });
      await page.locator('[data-testid="btn-mon-add-rule"]').click();
      const dlg = page.locator('[data-testid="mon-rule-dialog"]').first();
      await dlg.waitFor({ state: "visible", timeout: 6000 });
      await page.locator('[data-testid="mon-rule-name"]').fill("面板测试-进程缺失");
      await page.locator('[data-testid="mon-rule-metric"]').selectOption("process_missing");
      await page.locator('[data-testid="mon-rule-process"]').waitFor({ state: "visible", timeout: 4000 });
      // 空进程名保存 → 中文校验错误
      await page.locator('[data-testid="mon-rule-process"]').fill("bad process;rm");
      await page.locator('[data-testid="btn-mon-rule-save"]').click();
      const err = page.locator('[data-testid="mon-rule-error"]').first();
      await err.waitFor({ state: "visible", timeout: 4000 });
      const errText = await err.innerText();
      assert(errText.includes("进程名"), `校验错误信息异常：${errText}`);
      await page.locator('[data-testid="mon-rule-process"]').fill("definitely-not-running-ui-xyz");
      await page.locator('[data-testid="mon-rule-cooldown"]').fill("60");
      await page.locator('[data-testid="mon-rule-severity"]').selectOption("warning");
      await clearToasts(page);
      await shot(page, "04-rule-dialog");
      const dbox = await dlg.boundingBox();
      assert(dbox && dbox.height <= 900 * 0.88 + 2, `规则对话框高度超出 85vh：${dbox?.height}`);
      await page.locator('[data-testid="btn-mon-rule-save"]').click();
      await dlg.waitFor({ state: "hidden", timeout: 12000 });
      const row = page.locator('[data-testid="mon-rules-list"] > div').filter({ hasText: "面板测试-进程缺失" }).first();
      await row.waitFor({ state: "visible", timeout: 8000 });
      ruleId = await row.getAttribute("data-testid").then((s) => (s || "").replace("mon-rule-row-", ""));
      createdRuleIds.push(ruleId);
      const cond = await page.locator(`[data-testid="mon-rule-condition-${ruleId}"]`).innerText();
      assert(cond.includes("进程不存在"), `条件文案异常：${cond}`);
      // 立即采集触发
      await page.locator('[data-testid="mon-tab-overview"]').click();
      await page.locator('[data-testid="mon-overview-tab"]').waitFor({ state: "visible", timeout: 8000 });
      await page.locator(`[data-testid="btn-mon-collect-${hostId}"]`).first().click();
      await page.locator('[data-sonner-toast]').filter({ hasText: /已采集/ }).first().waitFor({ state: "visible", timeout: 15000 });
      await page.waitForTimeout(900);
      await page.locator('[data-testid="mon-tab-rules"]').click();
      await page.locator(`[data-testid="mon-rule-row-${ruleId}"]`).waitFor({ state: "visible", timeout: 8000 });
      await page.waitForFunction(
        (id) => {
          const el = document.querySelector(`[data-testid="mon-rule-last-${id}"]`);
          return el && !el.textContent.includes("从未");
        },
        ruleId,
        { timeout: 8000 },
      );
      const last = await page.locator(`[data-testid="mon-rule-last-${ruleId}"]`).innerText();
      assert(!last.includes("从未"), `上次触发未更新：${last}`);
      // 测试按钮
      await page.locator(`[data-testid="btn-mon-rule-test-${ruleId}"]`).click();
      await page.locator('[data-testid="mon-rule-test-result"]').waitFor({ state: "visible", timeout: 12000 });
      const trig = await page.locator('[data-testid="mon-rule-test-result"]').getAttribute("data-triggered");
      assert(trig === "true", `规则测试触发状态=${trig}`);
      await page.waitForTimeout(300);
      await clearToasts(page);
      return `规则 ${ruleId} 创建并触发，${last}`;
    });
    await page.waitForTimeout(250);
    await shot(page, "03-rules-list");

    /* 4. 通知渠道 Tab */
    let channelId = "";
    await check("通知渠道 Tab：新建 webhook 渠道并发送测试成功（本地接收服务收到 nebula.test）", async () => {
      await page.locator('[data-testid="mon-tab-channels"]').click();
      await page.locator('[data-testid="mon-channels-tab"]').waitFor({ state: "visible", timeout: 8000 });
      await page.locator('[data-testid="btn-mon-add-channel"]').click();
      const dlg = page.locator('[data-testid="mon-channel-dialog"]').first();
      await dlg.waitFor({ state: "visible", timeout: 6000 });
      await page.locator('[data-testid="mon-channel-name"]').fill("UI 测试 Webhook");
      await page.locator('[data-testid="mon-channel-url"]').fill("ftp://bad-url");
      await page.locator('[data-testid="btn-mon-channel-save"]').click();
      const err = page.locator('[data-testid="mon-channel-error"]').first();
      await err.waitFor({ state: "visible", timeout: 4000 });
      assert((await err.innerText()).includes("http"), `URL 校验错误信息异常：${await err.innerText()}`);
      await page.locator('[data-testid="mon-channel-url"]').fill(`http://127.0.0.1:${HOOK_PORT}/ui-hook`);
      await page.locator('[data-testid="btn-mon-channel-add-header"]').click();
      await page.locator('[data-testid="mon-channel-header-key-0"]').fill("X-UI-Test");
      await page.locator('[data-testid="mon-channel-header-val-0"]').fill("yes");
      await page.locator('[data-testid="btn-mon-channel-save"]').click();
      await dlg.waitFor({ state: "hidden", timeout: 10000 });
      const card = page.locator('[data-testid="mon-channels-list"] > div').filter({ hasText: "UI 测试 Webhook" }).first();
      await card.waitFor({ state: "visible", timeout: 8000 });
      channelId = await card.getAttribute("data-testid").then((s) => (s || "").replace("mon-channel-card-", ""));
      createdChannelIds.push(channelId);
      const before = hookReceived.length;
      await page.locator(`[data-testid="btn-mon-channel-test-${channelId}"]`).click();
      const res = page.locator(`[data-testid="mon-channel-test-result-${channelId}"]`).first();
      await res.waitFor({ state: "visible", timeout: 10000 });
      assert((await res.getAttribute("data-ok")) === "true", `渠道测试结果异常：${await res.innerText()}`);
      const hits = hookReceived.slice(before);
      assert(hits.length === 1 && hits[0].body?.event === "nebula.test", `本地 webhook 未收到 nebula.test：${JSON.stringify(hits)}`);
      await page.waitForTimeout(250);
      await clearToasts(page);
      return `渠道 ${channelId} 测试成功，webhook 收到 event=${hits[0].body.event}`;
    });
    await shot(page, "05-channels");

    /* 5. 告警历史 Tab */
    await check("告警历史 Tab：显示触发的告警（级别徽章/消息/通知结果 ok 图标）与筛选、搜索", async () => {
      await page.locator('[data-testid="mon-tab-alerts"]').click();
      await page.locator('[data-testid="mon-alerts-tab"]').waitFor({ state: "visible", timeout: 8000 });
      await page.locator('[data-testid="mon-alerts-list"]').waitFor({ state: "visible", timeout: 8000 });
      const rows = page.locator('[data-testid="mon-alerts-list"] > div');
      assert((await rows.count()) >= 1, "告警历史为空");
      const txt = await page.locator('[data-testid="mon-alerts-list"]').innerText();
      assert(txt.includes("面板测试-进程缺失"), `历史缺少触发的规则名：${txt.slice(0, 120)}`);
      assert(txt.includes("warning"), `历史缺少级别徽章：${txt.slice(0, 120)}`);
      const okChips = page.locator('[data-testid^="mon-alert-notify-"][data-ok="true"]');
      assert((await okChips.count()) >= 1, "缺少通知成功图标");
      // 级别筛选
      await page.locator('[data-testid="mon-alerts-filter-severity"]').selectOption("critical");
      await page.waitForTimeout(250);
      const noMatch = await page.locator('[data-testid="mon-alerts-no-match"]').count();
      const rowCountCrit = await page.locator('[data-testid="mon-alerts-list"] > div').count();
      assert(noMatch > 0 || rowCountCrit === 0, `critical 筛选应无匹配：noMatch=${noMatch} rows=${rowCountCrit}`);
      await page.locator('[data-testid="mon-alerts-filter-severity"]').selectOption("");
      await page.locator('[data-testid="mon-alerts-search"]').fill("面板测试");
      await page.waitForTimeout(250);
      assert((await page.locator('[data-testid="mon-alerts-list"] > div').count()) >= 1, "搜索过滤后应有结果");
      await page.locator('[data-testid="mon-alerts-search"]').fill("");
      await page.waitForTimeout(400);
      return `告警历史 ${await rows.count()} 条，通知结果 ok 徽标 ${await okChips.count()} 个`;
    });
    await shot(page, "06-alerts-history");

    /* 6. 安全防护 Tab（fail2ban，只读） */
    await check("安全防护 Tab：fail2ban 真实状态卡片、jail 列表、展开详情与只读配置", async () => {
      await page.locator('[data-testid="mon-tab-f2b"]').click();
      await page.locator('[data-testid="mon-f2b-tab"]').waitFor({ state: "visible", timeout: 8000 });
      const card = page.locator('[data-testid="mon-f2b-status-card"]').first();
      await card.waitFor({ state: "visible", timeout: 8000 });
      await page.waitForFunction(
        () => {
          const el = document.querySelector('[data-testid="mon-f2b-status-card"]');
          const st = el?.getAttribute("data-state");
          return st && st !== "loading";
        },
        { timeout: 20000 },
      );
      const state = await card.getAttribute("data-state");
      assert(state === "active" || state === "inactive" || state === "not-installed", `f2b 状态异常：${state}`);
      if (state === "active") {
        const badge = page.locator('[data-testid="mon-f2b-state-badge"]').first();
        assert((await badge.innerText()).includes("运行中"), "缺少运行中徽章");
        await page.locator('[data-testid="mon-f2b-jails"]').waitFor({ state: "visible", timeout: 8000 });
        const jail = page.locator('[data-testid="mon-f2b-jail-sshd"]').first();
        await jail.waitFor({ state: "visible", timeout: 8000 });
        await page.locator('[data-testid="btn-mon-f2b-jail-expand-sshd"]').click();
        await page.locator('[data-testid="mon-f2b-jail-detail-sshd"]').waitFor({ state: "visible", timeout: 8000 });
        await page.waitForFunction(() => {
          const el = document.querySelector('[data-testid="mon-f2b-jail-detail-sshd"]');
          return el && el.textContent && (el.textContent.includes("bantime") || el.textContent.includes("logpath"));
        }, { timeout: 10000 });
        for (const id of ["btn-mon-f2b-refresh", "btn-mon-f2b-ban-ip", "btn-mon-f2b-reload", "btn-mon-f2b-restart"]) {
          assert((await page.locator(`[data-testid="${id}"]`).count()) > 0, `缺少 data-testid=${id}`);
        }
        // 只读：查看配置
        await page.locator('[data-testid="btn-mon-f2b-config-toggle"]').click();
        await page.locator('[data-testid="mon-f2b-config-panel"]').waitFor({ state: "visible", timeout: 8000 });
        await page.waitForTimeout(700);
        return `fail2ban ${state}，sshd jail 详情与只读配置已展示（未执行任何写操作）`;
      }
      // 未运行 / 未安装提示
      const prompt = (await page.locator('[data-testid="mon-f2b-inactive"]').count()) + (await page.locator('[data-testid="mon-f2b-not-installed"]').count());
      assert(prompt > 0, "未运行/未安装时缺少中文提示");
      return `fail2ban ${state}，展示安装/启动提示`;
    });
    await page.waitForTimeout(300);
    await clearToasts(page);
    await shot(page, "07-fail2ban");

    /* 7. 清空确认框 */
    await check("告警历史：清空确认框显示 → 取消保留历史", async () => {
      await page.locator('[data-testid="mon-tab-alerts"]').click();
      await page.locator('[data-testid="mon-alerts-tab"]').waitFor({ state: "visible", timeout: 8000 });
      await page.locator('[data-testid="btn-mon-alerts-clear"]').click();
      const dlg = page.locator('[data-testid="mon-alerts-clear-dialog"]').first();
      await dlg.waitFor({ state: "visible", timeout: 6000 });
      const t = await dlg.innerText();
      assert(t.includes("清空告警历史") && t.includes("不可恢复"), `确认框文案异常：${t.slice(0, 80)}`);
      await page.waitForTimeout(250);
      await clearToasts(page);
      await shot(page, "08-alerts-clear-confirm");
      await page.locator('[data-testid="btn-mon-alerts-clear-confirm-cancel"]').click();
      await dlg.waitFor({ state: "hidden", timeout: 5000 });
      assert((await page.locator('[data-testid="mon-alerts-list"] > div').count()) >= 1, "取消后告警历史应保留");
      return "确认框展示清空条数与不可恢复提示，取消后历史保留";
    });

    /* 8. 窄屏 390×844 */
    await check("窄屏 390×844：总览自适应无横向溢出", async () => {
      await page.locator('[data-testid="mon-tab-overview"]').click();
      await page.locator('[data-testid="mon-overview-tab"]').waitFor({ state: "visible", timeout: 8000 });
      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForTimeout(900);
      const info = await page.evaluate(() => {
        const root = document.querySelector('[data-testid="monitor-root"]');
        const r = root ? root.getBoundingClientRect() : null;
        const doc = document.documentElement;
        return {
          innerWidth: window.innerWidth,
          root: r ? { left: Math.round(r.left), right: Math.round(r.right), width: Math.round(r.width), height: Math.round(r.height) } : null,
          docOverflow: Math.max(doc.scrollWidth, document.body.scrollWidth) - window.innerWidth,
        };
      });
      assert(info.root && info.root.left >= 0 && info.root.right <= info.innerWidth + 1, `monitor-root 超出视口：${JSON.stringify(info)}`);
      assert(info.docOverflow <= 1, `页面横向溢出 ${info.docOverflow}px`);
      await clearToasts(page);
      await shot(page, "09-mobile");
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.waitForTimeout(300);
      return `root=${info.root.width}x${info.root.height} docOverflow=${info.docOverflow}`;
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
    try {
      if (hostId) {
        for (const id of createdRuleIds) await mApi("DELETE", `/rules/${id}`).catch(() => {});
        for (const id of createdChannelIds) await mApi("DELETE", `/channels/${id}`).catch(() => {});
        await mApi("DELETE", `/alerts`).catch(() => {});
        await mApi("DELETE", `/targets/${hostId}`).catch(() => {});
        await apiReq("DELETE", `/api/hosts/${hostId}`).catch(() => {});
      }
    } catch {
      /* ignore */
    }
    await stopServer();
    if (hookServer) {
      await new Promise((r2) => hookServer.close(() => r2()));
      hookServer = null;
    }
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
  log("\n================ 监控告警面板 UI 验证汇总 ================");
  log(`PASS: ${summary.passed}  FAIL: ${summary.failed}`);
  if (failed.length) {
    for (const f of failed) log(`  ✗ ${f.name} — ${f.detail}`);
  }
  log(`截图：${screenshots.map((s) => `docs/screenshots/monitor/${s}`).join(", ")}`);
  process.exitCode = exitCode || (failed.length ? 1 : 0);
}

main();
