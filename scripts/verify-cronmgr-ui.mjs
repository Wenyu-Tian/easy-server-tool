#!/usr/bin/env node
/**
 * NEBULA Console (Go + Vite SPA) — 内置 cron-manager 计划任务面板 Playwright 真实浏览器验收脚本
 *
 * 流程：
 *   1. 构建前端 + Go 二进制并启动临时 DATA_DIR 服务（默认端口 3415，NEBULA_AUTH_DISABLED=1）
 *   2. 通过 API 创建 127.0.0.1 测试主机（ubuntu + ~/.ssh/id_ed25519），清理遗留测试任务
 *   3. 点击导航「计划任务」（nav-plugin-cron-manager）→ 空状态 → 01-cron-empty.png
 *   4. 新建任务对话框：点预设「每 5 分钟」→ 预览人类可读 → 填命令 → 02-cron-dialog.png
 *   5. 保存 → 卡片出现（运行中、下次时间）→ 03-cron-created.png
 *   6. 立即执行 → 结果对话框成功输出 → 04-cron-run-now.png
 *   7. 编辑（改为「每天 03:30」）→ 05-cron-edit.png → 保存
 *   8. 禁用开关 → 状态未运行 → 06-cron-disabled.png
 *   9. 日志对话框 → 07-cron-logs.png
 *  10. 系统现有任务 Tab → 08-system-cron.png
 *  11. 删除确认 → 09-cron-delete-confirm.png → 确认删除
 *  12. 窄屏 390×844 → 10-mobile.png
 *  13. 断言 console error 0 / pageerror 0 / 非预期失败请求 0；清理任务、临时主机、临时数据/进程
 *
 * 用法：
 *   node scripts/verify-cronmgr-ui.mjs
 *   node scripts/verify-cronmgr-ui.mjs --skip-build
 *   node scripts/verify-cronmgr-ui.mjs --headed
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
const SHOTS_DIR = path.join(ROOT, "docs", "screenshots", "cron");
const REPORT_PATH = path.join(SHOTS_DIR, "report.json");
const SERVER_BIN = "/tmp/nebula-cronmgr-ui-verify";
const SERVER_LOG = "/tmp/nebula-cronmgr-ui-verify-server.log";
const PORT = Number(process.env.CRONMGR_UI_PORT || 3415);
const BASE = `http://127.0.0.1:${PORT}`;
const TASK_NAME = "cron-ui-e2e";
const OUT_FILE = "/tmp/nebula-cron-ui.out";
const UI_COMMAND = `echo ui-cron-ok-$(date +%s) | tee -a ${OUT_FILE}`;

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
  if (await isPortOpen(PORT)) throw new Error(`端口 ${PORT} 已被占用，请停止占用进程或设置 CRONMGR_UI_PORT`);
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
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "nebula-cronmgr-ui-data-"));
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

/** 本机清理：移除可能残留的测试 unit 与输出文件。 */
async function cleanupLocal() {
  const cmd =
    `sudo -n systemctl disable --now nebula-cron-${TASK_NAME}.timer >/dev/null 2>&1 || true; ` +
    `sudo -n systemctl stop nebula-cron-${TASK_NAME}.service >/dev/null 2>&1 || true; ` +
    `sudo -n rm -f /etc/systemd/system/nebula-cron-${TASK_NAME}.timer /etc/systemd/system/nebula-cron-${TASK_NAME}.service ` +
    `/etc/systemd/system/nebula-cron-${TASK_NAME}.timer.bak-* /etc/systemd/system/nebula-cron-${TASK_NAME}.service.bak-* ; ` +
    `sudo -n systemctl daemon-reload >/dev/null 2>&1 || true; ` +
    `sudo -n systemctl reset-failed nebula-cron-${TASK_NAME}.service nebula-cron-${TASK_NAME}.timer >/dev/null 2>&1 || true`;
  await runCmd("bash", ["-lc", cmd]);
  try {
    fs.rmSync(OUT_FILE, { force: true });
  } catch {
    /* ignore */
  }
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

async function createTestHost() {
  const key = fs.readFileSync(path.join(os.homedir(), ".ssh", "id_ed25519"), "utf8");
  const created = await apiReq("POST", "/api/hosts", {
    name: "计划任务面板测试主机",
    host: "127.0.0.1",
    port: 22,
    username: "ubuntu",
    authType: "privateKey",
    privateKey: key,
    group: "测试环境",
    notes: "verify-cronmgr-ui.mjs 自动化 UI 校验本地 SSH 测试主机",
  });
  assert(created.status === 201 && created.data?.host?.id, `创建测试主机失败：${created.status} ${created.text}`);
  return created.data.host;
}

async function openCronPanel(page) {
  // Hub 导航瘦身兼容：插件面板入口在 Hub 卡片（data-nav-testid）或「更多」下拉中
  const { clickNavTestId } = await import("./lib/nav-compat.mjs");
  await clickNavTestId(page, "nav-plugin-cron-manager");
  await page.locator('[data-testid="cron-root"]').waitFor({ state: "visible", timeout: 12000 });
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
  await cleanupLocal();
  try {
    await startServer();
    const host = await createTestHost();
    hostId = host.id;
    // 若存在历史遗留测试任务则通过 API 清理
    await apiReq("DELETE", `/api/plugins/cron-manager/api/tasks?hostId=${hostId}&name=${TASK_NAME}`).catch(() => {});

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

    /* 1. 进入导航 + 空状态 */
    await check("导航 nav-plugin-cron-manager 打开计划任务面板，空状态与概览条正常", async () => {
      await openCronPanel(page);
      await page.locator('[data-testid="cron-empty"]').waitFor({ state: "visible", timeout: 15000 });
      const rootBox = await page.locator('[data-testid="cron-root"]').boundingBox();
      assert(rootBox && rootBox.width > 900 && rootBox.height > 500, `cron-root 尺寸异常：${JSON.stringify(rootBox)}`);
      for (const id of ["cron-host-select", "btn-cron-refresh", "btn-cron-create", "cron-tab-tasks", "cron-tab-system", "cron-overview", "cron-service-badge", "cron-stat-total"]) {
        assert((await page.locator(`[data-testid="${id}"]`).count()) > 0, `缺少 data-testid=${id}`);
      }
      const emptyText = await page.locator('[data-testid="cron-empty"]').innerText();
      assert(emptyText.includes("还没有计划任务"), `空状态文案=${emptyText.slice(0, 80)}`);
      const svc = await page.locator('[data-testid="cron-service-badge"]').innerText();
      assert(/active|inactive/.test(svc), `cron 服务徽章=${svc}`);
      for (const label of ["任务数", "已启用", "运行中 timer", "cron 服务"]) {
        const ov = await page.locator('[data-testid="cron-overview"]').innerText();
        assert(ov.includes(label), `概览条缺少 ${label}`);
      }
      return `root=${Math.round(rootBox.width)}x${Math.round(rootBox.height)} cron服务=${svc.replace(/\s+/g, " ")}`;
    });
    await page.waitForTimeout(350);
    await shot(page, "01-cron-empty");

    /* 2. 新建任务对话框 */
    await check("新建任务对话框：预设「每 5 分钟」→ 预览人类可读 → 填命令", async () => {
      await page.locator('[data-testid="btn-cron-create"]').click();
      const dialog = page.locator('[data-testid="cron-dialog"]').first();
      await dialog.waitFor({ state: "visible", timeout: 6000 });
      for (const id of [
        "input-cron-name",
        "input-cron-display-name",
        "input-cron-description",
        "input-cron-expr",
        "input-cron-command",
        "input-cron-user",
        "input-cron-timeout",
        "btn-cron-save",
      ]) {
        assert((await page.locator(`[data-testid="${id}"]`).count()) > 0, `对话框缺少 data-testid=${id}`);
      }
      // 预设 chips
      for (const id of ["every-minute", "every-5min", "every-15min", "hourly", "daily-0330", "weekly-mon-0400", "monthly-1-0200", "custom"]) {
        assert((await page.locator(`[data-testid="btn-cron-preset-${id}"]`).count()) > 0, `缺少预设 chip ${id}`);
      }
      await page.locator('[data-testid="btn-cron-preset-every-5min"]').click();
      await page.waitForTimeout(200);
      const exprVal = await page.locator('[data-testid="input-cron-expr"]').inputValue();
      assert(exprVal === "*/5 * * * *", `预设「每 5 分钟」写入表达式=${exprVal}`);
      const preview = await page.locator('[data-testid="cron-preview"]').innerText();
      assert(preview.includes("每 5 分钟"), `预览=${preview}`);
      assert(preview.includes("*-*-* *:00/5:00"), `预览 OnCalendar=${preview}`);
      await page.locator('[data-testid="input-cron-name"]').fill(TASK_NAME);
      await page.locator('[data-testid="input-cron-display-name"]').fill("UI 测试任务");
      await page.locator('[data-testid="input-cron-description"]').fill("verify-cronmgr-ui 自动创建");
      await setTextarea(page, "input-cron-command", UI_COMMAND);
      await page.locator('[data-testid="btn-cron-user-ubuntu"]').click();
      await page.waitForTimeout(300);
      const dbox = await dialog.boundingBox();
      assert(dbox && dbox.height <= 900 * 0.9 + 2, `对话框高度超出 90vh：${dbox?.height}`);
      await clearToasts(page);
      await shot(page, "02-cron-dialog");
      return `表达式=${exprVal} 预览=${preview.replace(/\s+/g, " ")} 对话框=${Math.round(dbox.width)}x${Math.round(dbox.height)}`;
    });

    /* 3. 保存创建 */
    await check("保存 → 卡片出现（运行中、下次运行时间、调度徽章）", async () => {
      await page.locator('[data-testid="btn-cron-save"]').click();
      const dialog = page.locator('[data-testid="cron-dialog"]').first();
      await dialog.waitFor({ state: "hidden", timeout: 20000 });
      const card = page.locator(`[data-testid="cron-task-card-${TASK_NAME}"]`).first();
      await card.waitFor({ state: "visible", timeout: 12000 });
      await page.waitForFunction(
        (name) => document.querySelector(`[data-testid="badge-cron-status-${name}"]`)?.textContent?.includes("运行中"),
        TASK_NAME,
        { timeout: 12000 },
      );
      const txt = await card.innerText();
      assert(txt.includes("UI 测试任务"), `卡片缺少显示名：${txt.slice(0, 120)}`);
      assert(txt.includes("每 5 分钟"), `卡片缺少人类可读调度：${txt.slice(0, 160)}`);
      assert(txt.includes("*/5 * * * *"), `卡片缺少原始 cron：${txt.slice(0, 160)}`);
      const nextTxt = await page.locator(`[data-testid="cron-task-next-${TASK_NAME}"]`).innerText();
      assert(nextTxt.trim() && nextTxt.trim() !== "—", `下次运行时间为空：${nextTxt}`);
      const userTxt = await page.locator(`[data-testid="cron-task-user-${TASK_NAME}"]`).innerText();
      assert(userTxt.trim() === "ubuntu", `运行用户=${userTxt}`);
      const sw = await page.locator(`[data-testid="switch-cron-enabled-${TASK_NAME}"]`).getAttribute("data-state");
      assert(sw === "checked", `启用开关=${sw}`);
      await page.waitForTimeout(500);
      await clearToasts(page);
      await shot(page, "03-cron-created");
      return `状态=运行中 下次=${nextTxt.trim()} 用户=${userTxt.trim()}`;
    });

    /* 4. 立即执行 */
    await check("立即执行 → 结果对话框显示成功、退出码 0、输出含 ui-cron-ok", async () => {
      await page.locator(`[data-testid="btn-cron-run-${TASK_NAME}"]`).click();
      const dlg = page.locator('[data-testid="cron-run-dialog"]').first();
      await dlg.waitFor({ state: "visible", timeout: 8000 });
      await page.waitForFunction(
        () => document.querySelector('[data-testid="cron-run-status"]')?.textContent?.includes("成功"),
        undefined,
        { timeout: 25000 },
      );
      const exitCode = await page.locator('[data-testid="cron-run-exit-code"]').innerText();
      assert(exitCode.trim() === "0", `退出码=${exitCode}`);
      const output = await page.locator('[data-testid="cron-run-output"]').innerText();
      assert(output.includes("ui-cron-ok-"), `输出不含 ui-cron-ok：${output.slice(0, 200)}`);
      const duration = await page.locator('[data-testid="cron-run-duration"]').innerText();
      assert(/\d+\s*ms/.test(duration), `耗时=${duration}`);
      await page.waitForTimeout(400);
      await clearToasts(page);
      await shot(page, "04-cron-run-now");
      await page.locator('[data-testid="btn-cron-run-close"]').click();
      await dlg.waitFor({ state: "hidden", timeout: 5000 });
      return `成功 exitCode=0 耗时=${duration.trim()} 输出长度=${output.length}`;
    });

    /* 5. 编辑：改为每天 03:30 */
    await check("编辑任务：点击预设「每天 03:30」→ 预览正确 → 保存后卡片更新", async () => {
      await page.locator(`[data-testid="btn-cron-edit-${TASK_NAME}"]`).click();
      const dialog = page.locator('[data-testid="cron-dialog"]').first();
      await dialog.waitFor({ state: "visible", timeout: 6000 });
      const nameReadonly = await page.locator('[data-testid="input-cron-name"]').getAttribute("readonly");
      assert(nameReadonly !== null, "编辑模式下名称应为只读");
      const cmdVal = await page.locator('[data-testid="input-cron-command"]').inputValue();
      assert(cmdVal.includes("ui-cron-ok-"), `编辑对话框未回填命令：${cmdVal}`);
      await page.locator('[data-testid="btn-cron-preset-daily-0330"]').click();
      await page.waitForTimeout(250);
      const exprVal = await page.locator('[data-testid="input-cron-expr"]').inputValue();
      assert(exprVal === "30 3 * * *", `预设「每天 03:30」表达式=${exprVal}`);
      const preview = await page.locator('[data-testid="cron-preview"]').innerText();
      assert(preview.includes("每天 03:30"), `预览=${preview}`);
      await page.waitForTimeout(300);
      await clearToasts(page);
      await shot(page, "05-cron-edit");
      await page.locator('[data-testid="btn-cron-save"]').click();
      await dialog.waitFor({ state: "hidden", timeout: 20000 });
      await page.waitForFunction(
        (name) => document.querySelector(`[data-testid="cron-task-schedule-${name}"]`)?.textContent?.includes("每天 03:30"),
        TASK_NAME,
        { timeout: 12000 },
      );
      const cardTxt = await page.locator(`[data-testid="cron-task-card-${TASK_NAME}"]`).innerText();
      assert(cardTxt.includes("30 3 * * *"), `卡片未显示新 cron：${cardTxt.slice(0, 200)}`);
      await page.waitForTimeout(400);
      await clearToasts(page);
      return `cron=${exprVal} 预览=每天 03:30`;
    });

    /* 6. 禁用开关 */
    await check("禁用开关 → 状态变为未运行（inactive）", async () => {
      const sw = page.locator(`[data-testid="switch-cron-enabled-${TASK_NAME}"]`).first();
      assert((await sw.getAttribute("data-state")) === "checked", "初始开关应为开");
      await sw.click();
      await page.waitForFunction(
        (name) => document.querySelector(`[data-testid="badge-cron-status-${name}"]`)?.textContent?.includes("未运行"),
        TASK_NAME,
        { timeout: 15000 },
      );
      const swState = await page.locator(`[data-testid="switch-cron-enabled-${TASK_NAME}"]`).getAttribute("data-state");
      assert(swState === "unchecked", `禁用后开关=${swState}`);
      const cardTxt = await page.locator(`[data-testid="cron-task-card-${TASK_NAME}"]`).innerText();
      assert(cardTxt.includes("已禁用"), `卡片未显示已禁用：${cardTxt.slice(0, 120)}`);
      await page.waitForTimeout(400);
      await clearToasts(page);
      await shot(page, "06-cron-disabled");
      return "状态=未运行 开关=unchecked";
    });

    /* 7. 日志对话框 */
    await check("日志对话框：最近运行记录 + journalctl 输出等宽查看器 + 刷新", async () => {
      await page.locator(`[data-testid="btn-cron-logs-${TASK_NAME}"]`).click();
      const dlg = page.locator('[data-testid="cron-logs-dialog"]').first();
      await dlg.waitFor({ state: "visible", timeout: 6000 });
      await page.waitForFunction(
        () => document.querySelector('[data-testid="cron-logs-output"]')?.textContent?.includes("ui-cron-ok-"),
        undefined,
        { timeout: 15000 },
      );
      const runsCount = await page.locator('[data-testid^="cron-log-run-"]').count();
      assert(runsCount >= 1, `最近运行记录为空：${runsCount}`);
      const runsText = await page.locator('[data-testid="cron-logs-runs"]').innerText();
      assert(runsText.includes("成功"), `运行记录缺少成功徽标：${runsText.slice(0, 120)}`);
      const outText = await page.locator('[data-testid="cron-logs-output"]').innerText();
      assert(outText.includes("ui-cron-ok-"), "日志输出缺少 ui-cron-ok-");
      await page.locator('[data-testid="btn-cron-logs-refresh"]').click();
      await page.waitForTimeout(900);
      await clearToasts(page);
      await shot(page, "07-cron-logs");
      await page.locator('[data-testid="btn-cron-logs-close"]').click();
      await dlg.waitFor({ state: "hidden", timeout: 5000 });
      return `运行记录 ${runsCount} 条，journalctl 输出 ${outText.length} 字符`;
    });

    /* 8. 系统现有任务 Tab */
    await check("系统现有任务 Tab：只读展示 root crontab 与 /etc/cron.d", async () => {
      await page.locator('[data-testid="cron-tab-system"]').click();
      await page.locator('[data-testid="cron-system-panel"]').waitFor({ state: "visible", timeout: 8000 });
      const txt = await page.locator('[data-testid="cron-system-panel"]').innerText();
      assert(txt.includes("只读展示"), `缺少只读说明：${txt.slice(0, 120)}`);
      assert(txt.includes("由 NEBULA 管理的任务在"), "缺少说明文案");
      assert((await page.locator('[data-testid="cron-system-roottab"]').count()) > 0, "缺少 root crontab 区域");
      assert((await page.locator('[data-testid="cron-system-etc"]').count()) > 0, "缺少 /etc/cron.d 区域");
      const etcText = await page.locator('[data-testid="cron-system-etc"]').innerText();
      assert(etcText.includes("/etc/cron.d/"), `/etc/cron.d 区域=${etcText.slice(0, 120)}`);
      await page.waitForTimeout(350);
      await clearToasts(page);
      await shot(page, "08-system-cron");
      // 确认系统任务区域不存在任何写入/删除按钮
      const actionable = await page.locator('[data-testid="cron-system-panel"] button').count();
      assert(actionable === 0, `/etc/cron.d 只读区域不应有操作按钮（发现 ${actionable} 个）`);
      return `系统任务只读展示（${txt.split("\n").length} 行文本）`;
    });

    /* 9. 删除确认 */
    await check("删除确认对话框 → 确认删除 → 卡片消失回到空状态", async () => {
      await page.locator('[data-testid="cron-tab-tasks"]').click();
      await page.locator(`[data-testid="cron-task-card-${TASK_NAME}"]`).waitFor({ state: "visible", timeout: 8000 });
      await page.locator(`[data-testid="btn-cron-delete-${TASK_NAME}"]`).click();
      const dlg = page.locator('[data-testid="cron-delete-dialog"]').first();
      await dlg.waitFor({ state: "visible", timeout: 6000 });
      const dlgText = await dlg.innerText();
      assert(dlgText.includes(TASK_NAME) && dlgText.includes("确认删除"), `删除确认框文本=${dlgText.slice(0, 120)}`);
      assert(dlgText.includes(`nebula-cron-${TASK_NAME}.timer`), "确认框缺少 unit 路径");
      await page.waitForTimeout(300);
      await clearToasts(page);
      await shot(page, "09-cron-delete-confirm");
      await page.locator('[data-testid="btn-cron-delete-confirm"]').click();
      await dlg.waitFor({ state: "hidden", timeout: 20000 });
      await page.waitForFunction((name) => !document.querySelector(`[data-testid="cron-task-card-${name}"]`), TASK_NAME, { timeout: 12000 });
      await page.locator('[data-testid="cron-empty"]').waitFor({ state: "visible", timeout: 10000 });
      const leftover = await runCmd("bash", ["-lc", `ls /etc/systemd/system/nebula-cron-${TASK_NAME}* 2>/dev/null || true`]);
      assert(!leftover.stdout.trim(), `删除后 unit 文件残留：${leftover.stdout}`);
      return "确认删除后卡片与 unit 文件均移除";
    });

    /* 10. 窄屏 */
    await check("窄屏 390×844：面板自适应无横向溢出", async () => {
      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForTimeout(800);
      const info = await page.evaluate(() => {
        const root = document.querySelector('[data-testid="cron-root"]');
        const r = root ? root.getBoundingClientRect() : null;
        const doc = document.documentElement;
        return {
          innerWidth: window.innerWidth,
          root: r ? { left: Math.round(r.left), right: Math.round(r.right), width: Math.round(r.width), height: Math.round(r.height) } : null,
          docOverflow: Math.max(doc.scrollWidth, document.body.scrollWidth) - window.innerWidth,
        };
      });
      assert(info.root && info.root.left >= 0 && info.root.right <= info.innerWidth + 1, `cron-root 超出视口：${JSON.stringify(info)}`);
      assert(info.docOverflow <= 1, `页面横向溢出 ${info.docOverflow}px`);
      await page.waitForTimeout(300);
      await clearToasts(page);
      await shot(page, "10-mobile");
      return `root=${info.root.width}x${info.root.height} docOverflow=${info.docOverflow}`;
    });

    /* 11. 自动断言 */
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
      await apiReq("DELETE", `/api/plugins/cron-manager/api/tasks?hostId=${hostId}&name=${TASK_NAME}`).catch(() => {});
      await apiReq("DELETE", `/api/hosts/${hostId}`).catch(() => {});
    }
    await cleanupLocal();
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
  log("\n================ CronManager 面板 UI 验证汇总 ================");
  log(`PASS: ${summary.passed}  FAIL: ${summary.failed}`);
  if (failed.length) {
    for (const f of failed) log(`  ✗ ${f.name} — ${f.detail}`);
  }
  log(`截图：${screenshots.map((s) => `docs/screenshots/cron/${s}`).join(", ")}`);
  process.exitCode = exitCode || (failed.length ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
