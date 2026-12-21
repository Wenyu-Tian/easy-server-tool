#!/usr/bin/env node
/**
 * NEBULA Console (Go + Vite SPA) — 弹窗尺寸 / 布局真实浏览器验收脚本
 *
 * 流程：
 *   1. 构建 Go 二进制（内嵌 cmd/nebula/webui_dist，需先 npm run build:web；--skip-build 复用已有二进制）
 *      并启动临时 DATA_DIR 的 Go 服务 + s3rver（若可用）
 *   2. 通过 API 创建 127.0.0.1 测试主机（ubuntu + ~/.ssh/id_ed25519）
 *   3. 1440×900 / 1280×800 / 390×844：新建对象存储连接对话框（高度、底部按钮可见、无横向溢出、主体可滚动）
 *   4. 填写 → 测试连接成功 → 保存 → 编辑回填
 *   5. 添加主机（桌面 + 移动）、端口转发、定时备份、快捷命令、分享链接、删除确认
 *      —— 每个弹窗测量高度 ≤ min(85vh, 720px)、底部主按钮在视口内可点击、无横向溢出
 *   6. 每张截图保存到 docs/screenshots/dialogs/
 *   7. 自动断言：console error 0 / pageerror 0 / 失败请求 0；清理进程与临时数据
 *
 * 用法：
 *   node scripts/verify-dialogs-ui.mjs
 *   node scripts/verify-dialogs-ui.mjs --skip-build
 *   node scripts/verify-dialogs-ui.mjs --headed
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
const SHOTS_DIR = path.join(ROOT, "docs", "screenshots", "dialogs");
const REPORT_PATH = path.join(SHOTS_DIR, "report.json");
const SERVER_BIN = "/tmp/nebula-dialogs-ui-verify";
const SERVER_LOG = "/tmp/nebula-dialogs-ui-verify-server.log";
const PORT = Number(process.env.DIALOGS_UI_PORT || 3320);
const BASE = `http://127.0.0.1:${PORT}`;
const S3_PORT = Number(process.env.DIALOGS_UI_S3_PORT || 4568);
const S3_DATA = "/tmp/nebula-dialogs-ui-verify-s3-data";
const S3_BUCKET = "nebula-test";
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
const metrics = {};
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
let s3Proc = null;
let dataDir = null;

async function startServer() {
  if (await isPortOpen(PORT)) {
    throw new Error(`端口 ${PORT} 已被占用，请停止占用进程或设置 DIALOGS_UI_PORT`);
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
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "nebula-dialogs-ui-data-"));
  const logFd = fs.openSync(SERVER_LOG, "w");
  log(`[server] 启动 ${SERVER_BIN} -port ${PORT} -data-dir ${dataDir}`);
  serverProc = spawn(SERVER_BIN, ["-port", String(PORT), "-data-dir", dataDir], {
    cwd: ROOT,
    env: { ...process.env, SESSION_RECORDING: "true", NEBULA_STORAGE_TEST_MODE: "1", NEBULA_AUTH_DISABLED: "1" },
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

async function startS3rver() {
  if (await isPortOpen(S3_PORT)) {
    log(`[s3rver] 127.0.0.1:${S3_PORT} 已有服务在运行，直接复用`);
    return true;
  }
  if (!fs.existsSync(S3RVER_BIN)) {
    log(`[s3rver] 未找到 ${S3RVER_BIN}（测试连接将使用失败结果）`);
    return false;
  }
  fs.rmSync(S3_DATA, { recursive: true, force: true });
  fs.mkdirSync(S3_DATA, { recursive: true });
  const logFd = fs.openSync("/tmp/nebula-dialogs-ui-verify-s3rver.log", "w");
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
  await page.screenshot({ path: path.join(SHOTS_DIR, filename), animations: "disabled", timeout: 30000, caret: "hide" });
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

async function waitToast(page, pattern, timeout = 12000) {
  const toast = page.locator("[data-sonner-toast]").filter({ hasText: pattern }).first();
  await toast.waitFor({ state: "visible", timeout });
  return (await toast.innerText()).replace(/\s+/g, " ");
}

async function clickNav(page, view) {
  // Hub 导航瘦身兼容：快捷项 / Hub 卡片 / 「更多」下拉 → 统一经 nav-compat helper
  const { clickNavTestId } = await import("./lib/nav-compat.mjs");
  await clickNavTestId(page, `nav-${view}`);
  await page.waitForTimeout(500);
}

/**
 * 测量对话框：几何尺寸、视口内、底部按钮可见、横向溢出、主体是否可滚动。
 * 返回 { label, viewport, box, maxHeight, footer, body }。
 */
async function measureDialog(page, testid, { footerTestId, bodySelector = null } = {}) {
  const m = await page.evaluate(
    ({ testid, footerTestId, bodySelector }) => {
      const dlg = document.querySelector(`[data-testid="${testid}"]`);
      if (!dlg) return null;
      const r = dlg.getBoundingClientRect();
      const cs = getComputedStyle(dlg);
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const scrollEls = Array.from(dlg.querySelectorAll("*")).filter((el) => {
        if (["TEXTAREA", "INPUT", "SELECT"].includes(el.tagName)) return false;
        const s = getComputedStyle(el);
        return /(auto|scroll)/.test(s.overflowY) && el.scrollHeight > el.clientHeight + 1;
      });
      const body = bodySelector ? dlg.querySelector(bodySelector) : scrollEls[0] || null;
      const dr = r;
      const offenders = [];
      if (body) {
        const br = body.getBoundingClientRect();
        for (const el of Array.from(body.querySelectorAll("*"))) {
          const er = el.getBoundingClientRect();
          if (er.width === 0 && er.height === 0) continue;
          if (er.right > br.right + 1 || er.left < br.left - 1) {
            offenders.push(`${el.tagName.toLowerCase()}.${String(el.className || "").split(/\s+/).slice(0, 3).join(".")}[${Math.round(er.left)}..${Math.round(er.right)} vs ${Math.round(br.left)}..${Math.round(br.right)}]`);
            if (offenders.length >= 6) break;
          }
        }
      }
      const footerEl = footerTestId ? dlg.querySelector(`[data-testid="${footerTestId}"]`) : null;
      const fr = footerEl ? footerEl.getBoundingClientRect() : null;
      return {
        viewport: { w: vw, h: vh },
        box: { left: Math.round(r.left), top: Math.round(r.top), right: Math.round(r.right), bottom: Math.round(r.bottom), width: Math.round(r.width), height: Math.round(r.height) },
        maxHeightAllowed: Math.min(Math.round(vh * 0.85), 720),
        dialogScrollOverflowX: dlg.scrollWidth - dlg.clientWidth,
        dialogOverflowY: cs.overflowY,
        body: body
          ? {
              scrollable: body.scrollHeight > body.clientHeight + 1,
              scrollHeight: body.scrollHeight,
              clientHeight: body.clientHeight,
              overflowX: body.scrollWidth - body.clientWidth,
              offenders,
            }
          : null,
        footer: fr
          ? { top: Math.round(fr.top), bottom: Math.round(fr.bottom), left: Math.round(fr.left), right: Math.round(fr.right), inViewport: fr.top >= -1 && fr.bottom <= vh + 1 && fr.left >= -1 && fr.right <= vw + 1 }
          : null,
      };
    },
    { testid, footerTestId, bodySelector },
  );
  assert(m, `未找到对话框 ${testid}`);
  return m;
}

/** 断言对话框尺寸约束与底部按钮可见。 */
async function assertDialogFits(page, testid, { footerTestId, label, allowScroll = true, bodySelector = null } = {}) {
  const m = await measureDialog(page, testid, { footerTestId, bodySelector });
  const { box, viewport, maxHeightAllowed } = m;
  assert(box.left >= -1 && box.right <= viewport.w + 1, `${label} 超出视口水平范围：${JSON.stringify(box)} / vw=${viewport.w}`);
  assert(box.top >= -1 && box.bottom <= viewport.h + 1, `${label} 超出视口垂直范围：${JSON.stringify(box)} / vh=${viewport.h}`);
  assert(box.height <= maxHeightAllowed + 1, `${label} 高度 ${box.height}px 超过上限 ${maxHeightAllowed}px`);
  assert(m.dialogScrollOverflowX <= 2, `${label} 对话框横向溢出 ${m.dialogScrollOverflowX}px`);
  if (m.body && m.body.overflowX > 2) throw new Error(`${label} 主体横向溢出 ${m.body.overflowX}px：${(m.body.offenders || []).join(" | ")}`);
  if (footerTestId) {
    assert(m.footer, `${label} 未找到底部按钮 ${footerTestId}`);
    assert(m.footer.inViewport, `${label} 底部按钮不在视口内：${JSON.stringify(m.footer)}`);
    const btn = page.locator(`[data-testid="${testid}"] [data-testid="${footerTestId}"]`).first();
    await btn.click({ trial: true, timeout: 3000 });
  }
  if (!allowScroll && m.body && m.body.scrollable) throw new Error(`${label} 主体不应需要滚动（scrollHeight=${m.body.scrollHeight} > clientHeight=${m.body.clientHeight}）`);
  metrics[label] = m;
  const parts = [`${box.width}×${box.height}`, `上限 ${maxHeightAllowed}px`];
  if (m.body) parts.push(m.body.scrollable ? `主体可滚动(${m.body.scrollHeight}>${m.body.clientHeight})` : "主体无需滚动");
  if (m.footer) parts.push("底部按钮在视口内");
  return parts.join(" · ");
}

/* ------------------------------ 主流程 ------------------------------ */

async function main() {
  fs.mkdirSync(SHOTS_DIR, { recursive: true });
  for (const f of fs.readdirSync(SHOTS_DIR)) {
    if (/^\d+[a-z]?-.*\.png$/.test(f) || f === "report.json") {
      try {
        fs.unlinkSync(path.join(SHOTS_DIR, f));
      } catch {
        /* ignore */
      }
    }
  }

  const chromiumPath = findChromium();
  if (!chromiumPath) {
    console.error("未找到 Chromium 可执行文件");
    process.exit(2);
  }
  log(`[browser] 使用 ${chromiumPath}`);

  let browser = null;
  let exitCode = 0;
  let context = null;
  let state = {};
  try {
    await startServer();
    const s3up = await startS3rver();
    browser = await chromium.launch({
      executablePath: chromiumPath,
      headless: !HEADED,
      args: ["--no-sandbox", "--disable-dev-shm-usage", "--font-render-hinting=none", "--disable-gpu"],
    });
    context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1, locale: "zh-CN", acceptDownloads: true });
    const page = await context.newPage();
    page.setDefaultTimeout(14000);
    attachPageListeners(page);

    await page.goto(BASE + "/", { waitUntil: "domcontentloaded" });
    await page.waitForSelector('[data-testid="shell-root"]', { timeout: 20000 });
    await page.waitForTimeout(800);

    // 准备测试主机
    const key = fs.readFileSync(path.join(os.homedir(), ".ssh", "id_ed25519"), "utf8");
    const created = await apiJson(page, "/api/hosts", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "弹窗校验主机",
        host: "127.0.0.1",
        port: 22,
        username: "ubuntu",
        authType: "privateKey",
        privateKey: key,
        group: "测试环境",
        notes: "弹窗尺寸校验用测试主机",
      }),
    });
    state.hostId = created.data?.host?.id || null;
    assert(state.hostId, "无法通过 API 创建测试主机");
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.waitForSelector('[data-testid="shell-root"]', { timeout: 20000 });
    await page.waitForTimeout(800);

    /* ===================== 1. 对象存储连接对话框 ===================== */
    log("\n[1] 对象存储连接对话框");
    await clickNav(page, "storage");
    await page.locator('[data-testid="storage-root"]').first().waitFor({ state: "visible", timeout: 10000 });
    await page.waitForTimeout(500);

    const openConnDialog = async () => {
      await page.locator('[data-testid="btn-add-storage-empty"], [data-testid="btn-add-storage"]').first().click();
      await page.locator('[data-testid="storage-connection-dialog"]').waitFor({ state: "visible", timeout: 8000 });
      await page.waitForTimeout(350);
    };

    await openConnDialog();
    await check("新建对象存储连接 1440×900：高度 ≤ min(85vh,720px)、底部保存按钮在视口内", async () => {
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.waitForTimeout(450);
      const detail = await assertDialogFits(page, "storage-connection-dialog", { footerTestId: "btn-save-storage", label: "storage-conn-1440x900", bodySelector: ".overflow-y-auto" });
      await shot(page, "01-storage-conn-1440x900");
      return detail;
    });

    await check("新建对象存储连接 1280×800：高度 ≤ 680px、无横向溢出、底部按钮可见", async () => {
      await page.setViewportSize({ width: 1280, height: 800 });
      await page.waitForTimeout(450);
      const detail = await assertDialogFits(page, "storage-connection-dialog", { footerTestId: "btn-save-storage", label: "storage-conn-1280x800", bodySelector: ".overflow-y-auto" });
      await shot(page, "02-storage-conn-1280x800");
      return detail;
    });

    await check("新建对象存储连接 390×844：单列、不溢出、底部按钮在视口内", async () => {
      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForTimeout(450);
      let detail = "";
      try {
        detail = await assertDialogFits(page, "storage-connection-dialog", { footerTestId: "btn-save-storage", label: "storage-conn-mobile", bodySelector: ".overflow-y-auto" });
      } catch (e) {
        await page.setViewportSize({ width: 1440, height: 900 });
        throw e;
      }
      const cols = await page.evaluate(() => {
        const dlg = document.querySelector('[data-testid="storage-connection-dialog"]');
        const name = dlg?.querySelector('[data-testid="input-storage-name"]')?.getBoundingClientRect();
        const bucket = dlg?.querySelector('[data-testid="input-storage-bucket"]')?.getBoundingClientRect();
        return name && bucket ? Math.abs(name.top - bucket.top) : null;
      });
      assert(cols !== null && cols > 20, `窄屏应为单列布局（名称与 Bucket 顶部差 ${cols}px）`);
      await shot(page, "03-storage-conn-mobile");
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.waitForTimeout(450);
      return `${detail} · 单列布局`;
    });

    await check("填写并测试连接/保存（1440×900，逻辑保持可用）", async () => {
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.waitForTimeout(450);
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.waitForTimeout(450);
      await page.locator('[data-testid="provider-option-custom"]').click();
      await page.waitForTimeout(200);
      await page.locator('[data-testid="input-storage-name"]').fill("本地 S3RVER");
      await page.locator('[data-testid="input-storage-endpoint"]').fill(`http://127.0.0.1:${S3_PORT}`);
      await page.locator('[data-testid="input-storage-region"]').fill("us-east-1");
      await page.locator('[data-testid="input-storage-bucket"]').fill(S3_BUCKET);
      await page.locator('[data-testid="input-storage-access-key"]').fill("S3RVER");
      await page.locator('[data-testid="input-storage-secret-key"]').fill("S3RVER");
      const pathStyle = await page.locator('[data-testid="switch-storage-path-style"]').getAttribute("data-state");
      assert(pathStyle === "checked", `forcePathStyle 应为开，当前 ${pathStyle}`);
      // 展开更多选项填写前缀/备注
      await page.locator('[data-testid="btn-storage-advanced"]').click();
      await page.waitForTimeout(200);
      await page.locator('[data-testid="input-storage-prefix"]').fill("dialogs/");
      await page.locator('[data-testid="input-storage-notes"]').fill("弹窗校验用连接");
      await page.waitForTimeout(200);
      if (s3up) {
        await page.locator('[data-testid="btn-test-storage"]').click();
        const result = page.locator('[data-testid="storage-test-result"]').first();
        await result.waitFor({ state: "visible", timeout: 15000 });
        const okAttr = await result.getAttribute("data-ok");
        const resultText = (await result.innerText()).replace(/\s+/g, " ");
        assert(okAttr === "true", `测试连接失败：${resultText}`);
      }
      await shot(page, "04-storage-conn-filled");
      const m = await measureDialog(page, "storage-connection-dialog", { footerTestId: "btn-save-storage", bodySelector: ".overflow-y-auto" });
      assert(m.box.height <= m.maxHeightAllowed + 1, `展开更多选项后高度 ${m.box.height} 超过 ${m.maxHeightAllowed}`);
      assert(m.footer.inViewport, "展开更多选项后底部按钮不在视口内");
      metrics["storage-conn-filled"] = m;
      await page.locator('[data-testid="btn-save-storage"]').click();
      const toastText = await waitToast(page, /已添加/, 12000);
      await page.locator('[data-testid="storage-connection-dialog"]').waitFor({ state: "hidden", timeout: 8000 });
      await page.waitForTimeout(500);
      const conns = await apiJson(page, "/api/storage/connections");
      const conn = (conns.data?.connections || []).find((c) => c.name === "本地 S3RVER");
      assert(conn && conn.hasSecret === true, "连接未保存");
      assert(conn.prefix === "dialogs/" || conn.prefix === "dialogs", `前缀未保存：${conn.prefix}`);
      state.storageConnId = conn.id;
      return `${toastText.slice(0, 40)} · id=${conn.id} · ${m.box.width}×${m.box.height}`;
    });

    await check("编辑已有连接（回填 + 自动展开更多选项）1440×900", async () => {
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.waitForTimeout(450);
      const editBtn = page.locator(`[data-testid="storage-connection-edit-${state.storageConnId}"], [data-testid="btn-edit-connection"]`).first();
      await editBtn.click();
      await page.locator('[data-testid="storage-connection-dialog"]').waitFor({ state: "visible", timeout: 8000 });
      await page.waitForTimeout(350);
      const nameVal = await page.locator('[data-testid="input-storage-name"]').inputValue();
      assert(nameVal === "本地 S3RVER", `编辑回填名称异常：${nameVal}`);
      const prefixVal = await page.locator('[data-testid="input-storage-prefix"]').inputValue();
      assert(prefixVal === "dialogs/" || prefixVal === "dialogs", `已填写前缀时编辑应自动展开更多选项，当前=${prefixVal}`);
      const detail = await assertDialogFits(page, "storage-connection-dialog", { footerTestId: "btn-save-storage", label: "storage-conn-edit", bodySelector: ".overflow-y-auto" });
      await shot(page, "05-storage-conn-edit");
      await page.keyboard.press("Escape");
      await page.locator('[data-testid="storage-connection-dialog"]').waitFor({ state: "hidden", timeout: 5000 });
      await page.waitForTimeout(300);
      return detail;
    });

    /* ===================== 2. 添加主机对话框 ===================== */
    log("\n[2] 添加主机对话框");
    await check("添加主机 1440×900：高度合理、主要字段与保存按钮可见", async () => {
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.waitForTimeout(450);
      await page.locator('[data-testid="btn-add-host"]').first().click();
      await page.locator('[data-testid="host-dialog"]').waitFor({ state: "visible", timeout: 8000 });
      await page.waitForTimeout(350);
      const detail = await assertDialogFits(page, "host-dialog", { footerTestId: "btn-save-host", label: "host-dialog-1440x900", bodySelector: ".overflow-y-auto", allowScroll: false });
      const firstFields = await page.evaluate(() => {
        const dlg = document.querySelector('[data-testid="host-dialog"]');
        const ids = ["input-host-name", "input-host-address", "input-host-username", "btn-auth-password", "input-host-password"];
        return ids.every((id) => dlg.querySelector(`[data-testid="${id}"]`)?.getBoundingClientRect().height > 0);
      });
      assert(firstFields, "主要字段未全部渲染");
      await shot(page, "06-host-dialog");
      await page.keyboard.press("Escape");
      await page.locator('[data-testid="host-dialog"]').waitFor({ state: "hidden", timeout: 5000 });
      await page.waitForTimeout(300);
      return detail;
    });

    await check("添加主机 390×844：单列、不溢出、底部按钮在视口内", async () => {
      await page.locator('[data-testid="btn-add-host"]:visible').first().click();
      await page.locator('[data-testid="host-dialog"]').waitFor({ state: "visible", timeout: 8000 });
      await page.waitForTimeout(300);
      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForTimeout(500);
      let detail = "";
      try {
        detail = await assertDialogFits(page, "host-dialog", { footerTestId: "btn-save-host", label: "host-dialog-mobile", bodySelector: ".overflow-y-auto" });
        await shot(page, "07-host-dialog-mobile");
      } finally {
        await page.keyboard.press("Escape");
        await page.locator('[data-testid="host-dialog"]').waitFor({ state: "hidden", timeout: 5000 }).catch(() => {});
        await page.waitForTimeout(300);
        await page.setViewportSize({ width: 1440, height: 900 });
        await page.waitForTimeout(500);
      }
      return detail;
    });

    /* ===================== 3. 端口转发对话框 ===================== */
    log("\n[3] 端口转发对话框");
    await check("新建端口转发 1440×900：底部按钮固定可见、无溢出", async () => {
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.waitForTimeout(450);
      await clickNav(page, "forwards");
      await page.locator('[data-testid="forward-root"]').first().waitFor({ state: "visible", timeout: 10000 });
      await page.waitForTimeout(500);
      await page.locator('[data-testid="btn-add-forward-empty"], [data-testid="btn-add-forward"]').first().click();
      await page.locator('[data-testid="forward-dialog"]').waitFor({ state: "visible", timeout: 8000 });
      await page.waitForTimeout(350);
      const detail = await assertDialogFits(page, "forward-dialog", { footerTestId: "btn-save-forward", label: "forward-dialog", bodySelector: ".overflow-y-auto" });
      await shot(page, "08-forward-dialog");
      await page.keyboard.press("Escape");
      await page.locator('[data-testid="forward-dialog"]').waitFor({ state: "hidden", timeout: 5000 });
      await page.waitForTimeout(300);
      return detail;
    });

    /* ===================== 4. 定时备份对话框 ===================== */
    log("\n[4] 定时备份对话框");
    await check("新建定时备份 1440×900：底部按钮固定可见、无溢出", async () => {
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.waitForTimeout(450);
      await clickNav(page, "storage");
      await page.locator('[data-testid="storage-root"]').first().waitFor({ state: "visible", timeout: 10000 });
      await page.waitForTimeout(500);
      await page.locator('[data-testid="storage-tab-backups"]').click();
      await page.locator('[data-testid="backups-panel"]').waitFor({ state: "visible", timeout: 8000 });
      await page.waitForTimeout(400);
      await page.locator('[data-testid="btn-add-backup"], [data-testid="btn-add-backup-empty"]').first().click();
      await page.locator('[data-testid="backup-dialog"]').waitFor({ state: "visible", timeout: 8000 });
      await page.waitForTimeout(350);
      const detail = await assertDialogFits(page, "backup-dialog", { footerTestId: "btn-save-backup", label: "backup-dialog", bodySelector: ".overflow-y-auto" });
      await shot(page, "09-backup-dialog");
      await page.keyboard.press("Escape");
      await page.locator('[data-testid="backup-dialog"]').waitFor({ state: "hidden", timeout: 5000 });
      await page.waitForTimeout(300);
      return detail;
    });

    /* ===================== 5. 快捷命令对话框 ===================== */
    log("\n[5] 快捷命令对话框");
    await check("新建快捷命令 1440×900：底部按钮固定可见、无溢出", async () => {
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.waitForTimeout(450);
      await clickNav(page, "snippets");
      await page.locator('[data-testid="snippets-root"]').first().waitFor({ state: "visible", timeout: 10000 });
      await page.waitForTimeout(500);
      await page.locator('[data-testid="snippet-new-button"]').first().click();
      await page.locator('[data-testid="snippet-dialog"]').waitFor({ state: "visible", timeout: 8000 });
      await page.waitForTimeout(350);
      const detail = await assertDialogFits(page, "snippet-dialog", { footerTestId: "btn-save-snippet", label: "snippet-dialog", bodySelector: ".overflow-y-auto" });
      await shot(page, "10-snippet-dialog");
      await page.keyboard.press("Escape");
      await page.locator('[data-testid="snippet-dialog"]').waitFor({ state: "hidden", timeout: 5000 });
      await page.waitForTimeout(300);
      return detail;
    });

    /* ===================== 6. 分享链接对话框 ===================== */
    log("\n[6] 分享链接对话框");
    await check("分享链接 1440×900：高度合理、无溢出", async () => {
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.waitForTimeout(450);
      await clickNav(page, "storage");
      await page.locator('[data-testid="storage-root"]').first().waitFor({ state: "visible", timeout: 10000 });
      await page.waitForTimeout(600);
      // 若当前不在浏览 tab 则切回（面板 Tab 现已持久化，上一轮可能停留在「定时备份」；
      // 旧脚本误写 storage-tab-browser，实际 testid 为 storage-tab-browse）
      const browseTab = page.locator('[data-testid="storage-tab-browse"], [data-testid="storage-tab-browser"]').first();
      if ((await browseTab.count()) > 0) {
        await browseTab.click();
        await page.waitForTimeout(600);
      }
      const upName = `dialog-verify-${Date.now() % 100000}.txt`;
      const upPath = path.join(os.tmpdir(), upName);
      fs.writeFileSync(upPath, "NEBULA dialog verify upload\n");
      await page.locator('[data-testid="storage-upload-input"]').first().setInputFiles(upPath);
      await page.locator('[data-testid="storage-row-0"]').first().waitFor({ state: "visible", timeout: 20000 });
      await page.waitForTimeout(700);
      await page.locator('[data-testid="storage-row-menu-0"]').first().click();
      const shareItem = page.locator('[data-testid="storage-row-action-share-0"]').first();
      await shareItem.waitFor({ state: "visible", timeout: 6000 });
      await page.waitForTimeout(350);
      await shareItem.click();
      await page.locator('[data-testid="storage-share-dialog"]').waitFor({ state: "visible", timeout: 8000 });
      await page.locator('[data-testid="storage-share-url"]').first().waitFor({ state: "visible", timeout: 12000 });
      await page.waitForTimeout(350);
      const detail = await assertDialogFits(page, "storage-share-dialog", { label: "share-dialog" });
      await shot(page, "11-share-dialog");
      await page.keyboard.press("Escape");
      await page.locator('[data-testid="storage-share-dialog"]').waitFor({ state: "hidden", timeout: 5000 });
      await page.waitForTimeout(300);
      fs.rmSync(upPath, { force: true });
      return detail;
    });

    /* ===================== 7. 小确认框 ===================== */
    log("\n[7] 小确认框");
    await check("删除主机确认框保持轻量（max-w-md 量级）", async () => {
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.waitForTimeout(450);
      const item = page.locator(`[data-testid="host-item-${state.hostId}"]`).first();
      await item.waitFor({ state: "visible", timeout: 8000 });
      await item.scrollIntoViewIfNeeded().catch(() => {});
      await item.hover().catch(() => {});
      await page.waitForTimeout(200);
      await page.locator(`[data-testid="host-item-delete-${state.hostId}"]`).first().click({ force: true });
      await page.locator('[data-testid="confirm-dialog"]').waitFor({ state: "visible", timeout: 8000 });
      await page.waitForTimeout(300);
      const detail = await assertDialogFits(page, "confirm-dialog", { label: "confirm-dialog", allowScroll: false });
      const box = metrics["confirm-dialog"].box;
      assert(box.width <= 448 + 2, `小确认框过宽：${box.width}px`);
      assert(box.height <= 420, `小确认框过高：${box.height}px`);
      await shot(page, "12-confirm-dialog");
      await page.locator('[data-testid="btn-confirm-cancel"]').click();
      await page.locator('[data-testid="confirm-dialog"]').waitFor({ state: "hidden", timeout: 5000 });
      await page.waitForTimeout(300);
      return `${detail} · 宽度 ≤ 448px`;
    });
  } catch (err) {
    console.error("\n[verify-dialogs-ui] 运行中断：", err);
    fail("脚本运行", err instanceof Error ? err.message : String(err));
    exitCode = 1;
  } finally {
    if (context) await context.close().catch(() => {});
    if (browser) await browser.close().catch(() => {});
    stopS3rver();
    await stopServer();
    if (dataDir) {
      try {
        fs.rmSync(dataDir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
    try {
      fs.rmSync(S3_DATA, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
    try {
      fs.rmSync(SERVER_LOG, { force: true });
    } catch {
      /* ignore */
    }
  }

  if (consoleErrors.length > 0) {
    fail("无 console error", `${consoleErrors.length} 条：${consoleErrors.slice(0, 3).map((e) => e.text.slice(0, 100)).join(" | ")}`);
    exitCode = 1;
  } else {
    pass("无 console error", "0 条");
  }
  if (pageErrors.length > 0) {
    fail("无 pageerror", `${pageErrors.length} 条：${pageErrors.slice(0, 2).map((e) => e.text.split("\n")[0].slice(0, 100)).join(" | ")}`);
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
    metrics,
    screenshots,
    consoleErrors,
    pageErrors,
    failedRequests,
  };
  fs.writeFileSync(REPORT_PATH, JSON.stringify(report, null, 2));
  log("\n════════════════════════════════════════════");
  log(`  弹窗尺寸 UI 校验汇总：PASS ${passed} / FAIL ${failed} / 共 ${results.length}，截图 ${screenshots.length} 张`);
  log(`  截图目录：${path.relative(ROOT, SHOTS_DIR)}/`);
  if (failed > 0) {
    for (const r of results.filter((x) => x.status === "failed")) log(`   - ${r.name}: ${r.detail}`);
  }
  log("════════════════════════════════════════════\n");
  process.exit(exitCode);
}

main();
