#!/usr/bin/env node
/**
 * NEBULA Console — 数据备份 / 系统信息 UI Playwright 真实浏览器验收脚本
 *
 * 流程：
 *   1. 构建 Go 二进制并启动临时 DATA_DIR 服务（默认端口 3322）
 *   2. 打开仪表盘 → 滚动到底部看到「数据备份」卡片（最近备份/策略/立即备份）
 *   3. 点击「立即备份」→ 列表出现新备份 + toast → 截图 01-backup-card.png
 *   4. 点击某备份「恢复」→ 确认对话框 → 截图 02-restore-dialog.png → 取消
 *   5. 打开「系统信息」对话框（系统信息 + 日志）→ 截图 03-system-info.png → 关闭
 *   6. 窄屏 390×844 查看备份卡片 → 截图 04-mobile.png
 *   7. 断言 console error 0 / pageerror 0 / 失败请求 0；清理进程/临时数据
 *
 * 用法：node scripts/verify-stability-ui.mjs [--skip-build] [--headed]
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
const SHOTS_DIR = path.join(ROOT, "docs", "screenshots", "stability");
const REPORT_PATH = path.join(SHOTS_DIR, "report.json");
const SERVER_BIN = "/tmp/nebula-stability-ui-verify";
const SERVER_LOG = "/tmp/nebula-stability-ui-verify-server.log";
const PORT = Number(process.env.STABILITY_UI_PORT || 3322);
const BASE = `http://127.0.0.1:${PORT}`;

const args = process.argv.slice(2);
const SKIP_BUILD = args.includes("--skip-build");
const HEADED = args.includes("--headed");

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
    const s = net.connect({ port, host });
    const done = (ok) => {
      s.destroy();
      resolve(ok);
    };
    s.setTimeout(700);
    s.once("connect", () => done(true));
    s.once("timeout", () => done(false));
    s.once("error", () => done(false));
  });
}

function runCmd(cmd, cmdArgs, { timeout = 120000 } = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, cmdArgs, { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"] });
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
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, stdout: out, stderr: err });
    });
  });
}

async function waitForServer(timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${BASE}/api/health`, { signal: AbortSignal.timeout(2500) });
      if (res.status === 200) return true;
    } catch {
      /* retry */
    }
    await sleep(200);
  }
  return false;
}

let serverProc = null;
let dataDir = null;

async function startServer() {
  if (await isPortOpen(PORT)) throw new Error(`端口 ${PORT} 已被占用`);
  if (!SKIP_BUILD || !fs.existsSync(SERVER_BIN)) {
    log("[server] 正在构建 Go 二进制…");
    const goBuild = await runCmd("go", ["build", "-o", SERVER_BIN, "./cmd/nebula"]);
    if (goBuild.code !== 0) throw new Error(`Go 构建失败：\n${(goBuild.stderr || goBuild.stdout).slice(-1500)}`);
  }
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "nebula-stability-ui-data-"));
  const logFd = fs.openSync(SERVER_LOG, "w");
  log(`[server] 启动 ${SERVER_BIN} -port ${PORT} -data-dir ${dataDir}`);
  serverProc = spawn(SERVER_BIN, ["-port", String(PORT), "-data-dir", dataDir], {
    cwd: ROOT,
    env: { ...process.env, NEBULA_AUTH_DISABLED: "1", BACKUP_KEEP: "5", BACKUP_INTERVAL_MINUTES: "60" },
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
}

async function stopServer() {
  if (!serverProc) return;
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
    }, 4000);
    proc.once("exit", () => {
      clearTimeout(t);
      resolve();
    });
    try {
      process.kill(-proc.pid, "SIGTERM");
    } catch {
      /* ignore */
    }
  });
}

async function shot(page, name) {
  const filename = `${name}.png`;
  await page.screenshot({ path: path.join(SHOTS_DIR, filename), animations: "disabled", timeout: 30000, caret: "hide" });
  screenshots.push(filename);
  return filename;
}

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

async function main() {
  fs.mkdirSync(SHOTS_DIR, { recursive: true });
  const chromiumPath = findChromium();
  if (!chromiumPath) {
    console.error("未找到 Chromium 可执行文件");
    process.exit(2);
  }
  let browser = null;
  try {
    await startServer();
    // Seed a host + snippet so counts are meaningful.
    await fetch(`${BASE}/api/snippets`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "UI 验证命令", command: "uname -a" }),
    });

    browser = await chromium.launch({
      executablePath: chromiumPath,
      headless: !HEADED,
      args: ["--no-sandbox", "--disable-dev-shm-usage", "--font-render-hinting=none", "--disable-gpu"],
    });
    const context = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      deviceScaleFactor: 1,
      locale: "zh-CN",
    });
    const page = await context.newPage();
    page.setDefaultTimeout(15000);
    attachPageListeners(page);

    await page.goto(BASE + "/", { waitUntil: "domcontentloaded" });
    await page.waitForSelector('[data-testid="shell-root"]', { timeout: 20000 });
    // 默认首页为仪表盘（数据备份卡片在仪表盘底部；若已记录上次视图为其它页则经顶栏快捷项进入）
    await page.waitForSelector('[data-testid="shell-root"]', { timeout: 20000 });
    if (!(await page.locator('[data-testid="dashboard-root"]').first().isVisible().catch(() => false))) {
      await page.locator('[data-testid="nav-dashboard"]').first().click();
    }
    await page.waitForSelector('[data-testid="dashboard-root"]', { timeout: 20000 });
    await page.waitForTimeout(1000);

    let beforeCount = 0;
    await check("仪表盘底部显示「数据备份」卡片（最近备份/策略/立即备份按钮）", async () => {
      const card = page.locator('[data-testid="system-backup-card"]');
      await card.waitFor({ state: "visible", timeout: 10000 });
      await card.scrollIntoViewIfNeeded();
      await page.waitForTimeout(400);
      const btn = page.locator('[data-testid="btn-backup-now"]');
      assert((await btn.count()) === 1, "缺少 btn-backup-now");
      const lastAt = await page.locator('[data-testid="backup-last-at"]').innerText();
      assert(lastAt.length > 0, "最近备份文本为空");
      const txt = await card.innerText();
      assert(/数据备份/.test(txt), "卡片缺少标题");
      assert(/每 \d+ 小时 · 保留 \d+ 份/.test(txt), `缺少策略文本：${txt.slice(0, 120)}`);
      beforeCount = await page.locator('[data-testid^="backup-row-"]').count();
      const box = await card.boundingBox();
      assert(box && box.width > 600 && box.height > 120, `卡片尺寸异常：${JSON.stringify(box)}`);
      return `rows=${beforeCount} last=${lastAt.slice(0, 30)}`;
    });

    await check("点击「立即备份」→ 出现新备份行 + 成功 toast", async () => {
      const btn = page.locator('[data-testid="btn-backup-now"]');
      await btn.click();
      const toast = page.locator("[data-sonner-toast]").filter({ hasText: "数据库备份已完成" }).first();
      await toast.waitFor({ state: "visible", timeout: 10000 });
      await page.waitForFunction(
        (prev) => document.querySelectorAll('[data-testid^="backup-row-"]').length > prev,
        beforeCount,
        { timeout: 10000 },
      );
      await page.waitForTimeout(500);
      const rows = await page.locator('[data-testid^="backup-row-"]').count();
      assert(rows > beforeCount, `备份行未增加：${beforeCount} -> ${rows}`);
      // Verify per-row buttons exist
      const row = page.locator('[data-testid^="backup-row-"]').first();
      const rowTestId = await row.getAttribute("data-testid");
      const name = rowTestId.replace("backup-row-", "");
      for (const id of [`btn-backup-restore-${name}`, `btn-backup-delete-${name}`, `btn-backup-download-${name}`]) {
        assert((await page.locator(`[data-testid="${id}"]`).count()) === 1, `缺少 ${id}`);
      }
      await page.locator('[data-testid="system-backup-card"]').scrollIntoViewIfNeeded();
      await page.waitForTimeout(350);
      await shot(page, "01-backup-card");
      return `rows ${beforeCount} -> ${rows} (${name})`;
    });

    await check("恢复确认对话框：显示备份信息 → 取消关闭", async () => {
      const row = page.locator('[data-testid^="backup-row-"]').first();
      const name = (await row.getAttribute("data-testid")).replace("backup-row-", "");
      await page.locator(`[data-testid="btn-backup-restore-${name}"]`).click();
      const dialog = page.locator('[data-testid="backup-restore-dialog"]');
      await dialog.waitFor({ state: "visible", timeout: 6000 });
      const txt = await dialog.innerText();
      assert(txt.includes(name), "对话框未显示备份名称");
      assert(/确认恢复/.test(txt) && /pre-restore/.test(txt), "对话框缺少风险提示");
      const dbox = await dialog.boundingBox();
      const vp = page.viewportSize();
      assert(dbox && dbox.height <= Math.min(vp.height * 0.85, 720) + 2, `对话框高度超限：${dbox?.height}`);
      assert((await page.locator('[data-testid="btn-backup-restore-confirm"]').count()) === 1, "缺少确认按钮");
      await page.waitForTimeout(300);
      await shot(page, "02-restore-dialog");
      await page.locator('[data-testid="backup-restore-dialog"]').getByRole("button", { name: "取消" }).click();
      await dialog.waitFor({ state: "hidden", timeout: 5000 });
      return `dialogH=${Math.round(dbox.height)}`;
    });

    await check("系统信息对话框：运行环境/计数/最近日志 → 关闭", async () => {
      await page.locator('[data-testid="btn-system-info"]').click();
      const dialog = page.locator('[data-testid="system-info-dialog"]');
      await dialog.waitFor({ state: "visible", timeout: 6000 });
      await page.waitForSelector('[data-testid="system-info-grid"]', { timeout: 8000 });
      const logs = page.locator('[data-testid="system-logs-content"]');
      await logs.waitFor({ state: "visible", timeout: 8000 });
      await page.waitForFunction(
        () => {
          const el = document.querySelector('[data-testid="system-logs-content"]');
          return el && /path=|msg=|level=/.test(el.textContent || "");
        },
        undefined,
        { timeout: 8000 },
      );
      const txt = await dialog.innerText();
      assert(/数据目录/.test(txt) && /快捷命令/.test(txt), "系统信息内容不完整");
      const logTxt = await logs.innerText();
      assert(/level=/.test(logTxt), `日志内容异常：${logTxt.slice(0, 120)}`);
      const dbox = await dialog.boundingBox();
      const vp = page.viewportSize();
      assert(dbox && dbox.height <= Math.min(vp.height * 0.85, 720) + 2, `系统信息对话框高度超限：${dbox?.height}`);
      await page.waitForTimeout(300);
      await shot(page, "03-system-info");
      await page.locator('[data-testid="btn-system-info-close"]').click();
      await dialog.waitFor({ state: "hidden", timeout: 5000 });
      return `logLines=${logTxt.split("\n").length}`;
    });

    await check("窄屏 390×844：备份卡片不溢出、按钮可点击", async () => {
      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForTimeout(500);
      const card = page.locator('[data-testid="system-backup-card"]');
      await card.scrollIntoViewIfNeeded();
      await page.waitForTimeout(400);
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      assert(overflow <= 2, `页面横向溢出 ${overflow}px`);
      const box = await card.boundingBox();
      assert(box && box.width <= 390 && box.width > 300, `卡片宽度异常：${box?.width}`);
      const btn = page.locator('[data-testid="btn-backup-now"]');
      assert(await btn.isVisible(), "立即备份按钮不可见");
      await shot(page, "04-mobile");
      return `cardW=${Math.round(box.width)} overflow=${overflow}`;
    });

    await check("无 console error / pageerror / 失败请求", async () => {
      assert(consoleErrors.length === 0, `console errors: ${JSON.stringify(consoleErrors.slice(0, 3))}`);
      assert(pageErrors.length === 0, `page errors: ${JSON.stringify(pageErrors.slice(0, 3))}`);
      assert(failedRequests.length === 0, `failed requests: ${JSON.stringify(failedRequests.slice(0, 3))}`);
      return "0 errors";
    });
  } catch (err) {
    fail("未捕获错误", err instanceof Error ? err.message : String(err));
  } finally {
    if (browser) await browser.close().catch(() => {});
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
  log("\n================ 稳定性 UI 验证汇总 ================");
  log(`PASS: ${summary.passed}  FAIL: ${summary.failed}`);
  for (const f of failed) log(`  ✗ ${f.name} — ${f.detail}`);
  log(`截图：${screenshots.map((s) => `docs/screenshots/stability/${s}`).join(", ")}`);
  process.exitCode = failed.length ? 1 : 0;
}

main().catch((err) => {
  console.error("未捕获错误：", err);
  process.exit(1);
});
