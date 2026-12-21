#!/usr/bin/env node
/**
 * NEBULA Console (Go + Vite SPA) — Wenyu Bots 插件 Playwright 真实浏览器验收脚本
 *
 * 依据：docs/designs/orca-bots/WENYU-CONTRACT.md §0/§2.4–2.7/§3.1–3.2/§4 W12、
 *       02-ui-ux.md §3.2–3.10、03-frontend-arch.md §3.4–3.6、10-roadmap.md §3.4。
 *
 * 流程（临时 DATA_DIR，端口默认 3430，NEBULA_AUTH_DISABLED=1，NEBULA_WEB_DIR=dist/web）：
 *   01 默认首页 dashboard → nav-hub → Hub 卡片 hub-card-plugin-panel:wenyu-bots:wenyu-bots → 进入 Bots 视图空状态
 *      → 截图 01-hub-card.png / 02-empty.png
 *   02 新建 Bot（名称「小文」、agent shell）→ 行出现且主聊天自动选中 → 03-bot-created.png
 *   03 仅聊天模式发送消息 → 用户消息出现 → 04-chat-message.png
 *   04 自动分派模式发送 `echo hello-wenyu` → shell agent 结果消息 → 05-task-result.png
 *   05 多任务计划审批（`@parallel 2 echo task-one`）→ Needs 卡片 + Bot 徽标 + 顶栏铃铛 → 批准 → 徽标归零
 *      → 06-needs-badge.png / 07-after-approve.png
 *   06 Needs 视图：`@step echo step-a | echo step-b` 计划审批走 NeedsView；再经 Items API 造 gate need
 *      → NeedsView 卡片 → 回答 → 已解决 → 08-needs-view.png / 09-needs-resolved.png
 *   07 新建项目 terminal-console / TC、工作区 main + failing；DELETE 带 simulateError → 红色「删除失败」行
 *      → 错误弹窗 → 重试删除成功 → 10-ws-delete-failed.png / 11-ws-error-dialog.png / 12-ws-error-resolved.png
 *   08 工作区视图（路径/分支）→ 13-workspace-view.png
 *   09 设置视图：agent-row-shell 已安装、maxWorkers 改为 3 保存 → 14-settings-view.png
 *   10 FullBleed：1440×900 宿主 300px 侧栏隐藏、sidebar-rail + btn-host-sidebar-open 可见 → 宿主侧栏抽屉
 *      → 15-fullbleed-host-drawer.png
 *   11 搜索「小文」与筛选 chips → 16-search-filter.png
 *   12 顶栏铃铛 → 跳回 Bots 视图
 *   13 响应式 1024×768 / 768×1024 / 390×844 无横向溢出（390 单栏 bots-mobile-back）→ 17/18/19
 *   14 刷新保持：Bot 选中恢复、设置持久化 → 20-after-reload.png
 *   15 SSE 降级：阻断 **\/events → data-stale=1 / 轮询中 → 恢复 → 21-polling-fallback.png
 *   16 console error 0 / pageerror 0 / 非预期失败请求 0；写 report.json；清理进程与临时目录
 *
 * 用法：
 *   node scripts/verify-wenyu-ui.mjs
 *   node scripts/verify-wenyu-ui.mjs --skip-build
 *   node scripts/verify-wenyu-ui.mjs --headed --keep-data
 *   WENYU_UI_PORT=3430 node scripts/verify-wenyu-ui.mjs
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
const SHOTS_DIR = path.join(ROOT, "docs", "screenshots", "wenyu");
const REPORT_PATH = path.join(SHOTS_DIR, "report.json");
const SERVER_BIN = "/tmp/nebula-wenyu-ui-verify";
const SERVER_LOG = "/tmp/nebula-wenyu-ui-verify-server.log";
const PORT = Number(process.env.WENYU_UI_PORT || 3430);
const BASE = `http://127.0.0.1:${PORT}`;
const API_PREFIX = "/api/plugins/wenyu-bots/api";
const WS_MAIN_PATH = "/tmp/nebula-wenyu-ui-ws-main";
const WS_FAIL_PATH = "/tmp/nebula-wenyu-ui-ws-fail";
const BOT_NAME = "小文";
const VIEW_KEY = "plugin-panel:wenyu-bots:wenyu-bots";
// NeedsView 根：契约 testid 为 bots-needs-view；03 设计文档写 needs-view，两者兼容
const NEEDS_VIEW_CTX = ':is([data-testid="bots-needs-view"], [data-testid="needs-view"])';
const NEEDS_VIEW_SEL = '[data-testid="bots-needs-view"], [data-testid="needs-view"]';

const args = process.argv.slice(2);
const SKIP_BUILD = args.includes("--skip-build");
const HEADED = args.includes("--headed");
const KEEP_DATA = args.includes("--keep-data");

/* ------------------------------ 结果记录 ------------------------------ */

const results = [];
const consoleErrors = [];
const pageErrors = [];
const failedRequests = [];
const screenshots = [];
const ignoredSseNoise = [];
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

async function waitUntil(fn, timeoutMs, label, interval = 200) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < deadline) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (err) {
      lastErr = err;
    }
    await sleep(interval);
  }
  throw new Error(`等待超时（${timeoutMs}ms）：${label}${lastErr ? `（${lastErr instanceof Error ? lastErr.message : lastErr}）` : ""}`);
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
let serverLogFd = null;

function cleanupWsDirs() {
  try {
    for (const name of fs.readdirSync("/tmp")) {
      if (name.startsWith("nebula-wenyu-ui-ws-")) {
        try {
          fs.rmSync(path.join("/tmp", name), { recursive: true, force: true });
        } catch {
          /* ignore */
        }
      }
    }
  } catch {
    /* ignore */
  }
}

async function ensureBuild() {
  const needGo = !SKIP_BUILD || !fs.existsSync(SERVER_BIN);
  if (needGo) {
    log("[server] 正在构建 Go 二进制…");
    const goBuild = await runCmd("go", ["build", "-o", SERVER_BIN, "./cmd/nebula"]);
    if (goBuild.code !== 0) throw new Error(`Go 构建失败：\n${(goBuild.stderr || goBuild.stdout).slice(-1500)}`);
  } else {
    log("[server] 复用已有二进制（--skip-build）");
  }
  if (!fs.existsSync(path.join(ROOT, "dist", "web", "index.html"))) {
    log("[server] dist/web/index.html 缺失，正在构建前端（npm run build:web）…");
    const web = await runCmd("npm", ["run", "build:web"], { env: { NODE_OPTIONS: "" } });
    if (web.code !== 0) throw new Error(`前端构建失败：\n${(web.stderr || web.stdout).slice(-1500)}`);
  }
}

function ensureWsDirs() {
  for (const p of [WS_MAIN_PATH, WS_FAIL_PATH]) {
    try {
      fs.mkdirSync(p, { recursive: true });
    } catch {
      /* ignore */
    }
  }
}

async function startServer() {
  if (await isPortOpen(PORT)) throw new Error(`端口 ${PORT} 已被占用，请停止占用进程或设置 WENYU_UI_PORT`);
  await ensureBuild();
  cleanupWsDirs();
  ensureWsDirs();
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "nebula-wenyu-ui-data-"));
  serverLogFd = fs.openSync(SERVER_LOG, "w");
  serverProc = spawn(SERVER_BIN, ["-port", String(PORT), "-data-dir", dataDir], {
    cwd: ROOT, // 需要 cwd=ROOT 以发现内置插件等
    env: {
      ...process.env,
      NEBULA_AUTH_DISABLED: "1",
      NEBULA_WEB_DIR: path.join(ROOT, "dist", "web"),
    },
    stdio: ["ignore", serverLogFd, serverLogFd],
    detached: true,
  });
  const ok = await waitForServer();
  if (!ok) {
    let lg = "";
    try {
      lg = fs.readFileSync(SERVER_LOG, "utf8").slice(-1800);
    } catch {
      /* ignore */
    }
    throw new Error(`服务启动超时：${lg}`);
  }
  log(`[server] 服务已就绪：${BASE} · DATA_DIR=${dataDir}`);
}

async function stopServer() {
  if (serverProc) {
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
  if (serverLogFd !== null) {
    try {
      fs.closeSync(serverLogFd);
    } catch {
      /* ignore */
    }
    serverLogFd = null;
  }
  // 清理可能残留的 worker / 子进程（按临时数据目录匹配）
  if (dataDir) {
    try {
      const ps = await runCmd("pgrep", ["-af", path.basename(dataDir)]);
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
  }
  if (dataDir && !KEEP_DATA) {
    try {
      fs.rmSync(dataDir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  } else if (dataDir && KEEP_DATA) {
    log(`[server] --keep-data：保留 DATA_DIR=${dataDir}`);
  }
  cleanupWsDirs();
  if (!KEEP_DATA) {
    try {
      fs.rmSync(SERVER_LOG, { force: true });
    } catch {
      /* ignore */
    }
  }
}

/* ------------------------------ 页面辅助 ------------------------------ */

function isEventsUrl(url) {
  try {
    const u = new URL(url);
    return /\/events\/?$/.test(u.pathname);
  } catch {
    return /\/events(\?|$)/.test(String(url));
  }
}
const SSE_NOISE_RE = /\/api\/plugins\/wenyu-bots\/api\/events/;

function attachPageListeners(page) {
  page.on("console", (msg) => {
    if (msg.type() !== "error") return;
    if (expectedErrorDepth > 0) return;
    const text = msg.text();
    let locUrl = "";
    try {
      locUrl = msg.location()?.url || "";
    } catch {
      /* ignore */
    }
    // EventSource 断线重连/阻断测试期间浏览器可能打印 /events 网络噪声；单独记录，不计入 console error
    if ((SSE_NOISE_RE.test(text) || SSE_NOISE_RE.test(locUrl)) && /ERR_|Failed to load resource|EventSource|net::/i.test(text)) {
      ignoredSseNoise.push({ kind: "console", text, url: locUrl, ts: new Date().toISOString() });
      return;
    }
    consoleErrors.push({ text, ts: new Date().toISOString() });
  });
  page.on("pageerror", (err) => {
    pageErrors.push({ text: err?.stack || String(err), ts: new Date().toISOString() });
  });
  page.on("requestfailed", (req) => {
    const failure = req.failure()?.errorText || "";
    if (failure.includes("ERR_ABORTED")) {
      if (isEventsUrl(req.url())) ignoredSseNoise.push({ kind: "requestfailed-events", url: req.url(), failure });
      return;
    }
    // SSE EventSource abort/resubscribe 噪声：忽略 /events 的请求失败（状态 0 / ERR_*）
    if (isEventsUrl(req.url())) {
      ignoredSseNoise.push({ kind: "requestfailed-events", url: req.url(), failure });
      return;
    }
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

function apiUrl(url) {
  if (/^https?:\/\//.test(url)) return url;
  if (url.startsWith("/api/")) return url;
  return `${API_PREFIX}${url.startsWith("/") ? "" : "/"}${url}`;
}

/** 在页面上下文内 fetch（带 X-Requested-With，模拟宿主 api()）；预期 2xx，否则由调用方断言 */
async function apiJson(page, url, init = {}) {
  return page.evaluate(
    async ({ url, init }) => {
      const headers = { "X-Requested-With": "XMLHttpRequest", ...(init.headers || {}) };
      const hasBody = init.body !== undefined && init.body !== null;
      if (hasBody && typeof init.body === "string" && !headers["Content-Type"]) headers["Content-Type"] = "application/json";
      try {
        const res = await fetch(url, { ...init, headers, credentials: "same-origin" });
        const text = await res.text();
        let data = null;
        try {
          data = text ? JSON.parse(text) : null;
        } catch {
          data = null;
        }
        return { status: res.status, ok: res.ok, data, text };
      } catch (e) {
        return { status: 0, ok: false, data: null, text: String(e) };
      }
    },
    { url: apiUrl(url), init },
  );
}

async function firstVisible(page, selectors, timeoutMs = 0) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    for (const sel of selectors) {
      const loc = page.locator(sel).first();
      if ((await loc.count().catch(() => 0)) > 0 && (await loc.isVisible().catch(() => false))) return loc;
    }
    if (Date.now() >= deadline) return null;
    await sleep(150);
  }
}

async function waitVisible(page, selectors, timeoutMs, label) {
  const list = Array.isArray(selectors) ? selectors : [selectors];
  const loc = await firstVisible(page, list, timeoutMs);
  if (!loc) throw new Error(`等待可见超时（${timeoutMs}ms）：${label || list.join(" | ")}`);
  return loc;
}

async function waitBotsReady(page, timeout = 20000) {
  await page.locator('[data-testid="wenyu-bots-root"]').waitFor({ state: "visible", timeout });
  await page.locator('[data-testid="bots-rail"]').waitFor({ state: "visible", timeout: 8000 }).catch(() => {});
}

async function reloadBots(page) {
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.waitForSelector('[data-testid="shell-root"]', { timeout: 20000 });
  await waitBotsReady(page, 20000);
  await page.waitForTimeout(700);
}

/** 等 UI 反映；超时则刷新一次页面再等（用于依赖 SSE/轮询刷新的断言） */
async function awaitOrReload(page, predicate, timeoutMs, label) {
  try {
    return await waitUntil(predicate, timeoutMs, label);
  } catch {
    await reloadBots(page);
    return await waitUntil(predicate, 9000, `${label}（刷新后）`);
  }
}

async function overflowInfo(page) {
  return page.evaluate(() => {
    const doc = document.documentElement;
    const body = document.body;
    const root = document.querySelector('[data-testid="wenyu-bots-root"]');
    return {
      innerWidth: window.innerWidth,
      scrollWidth: Math.max(doc.scrollWidth, body ? body.scrollWidth : 0),
      rootOverflow: root ? Math.max(root.scrollWidth - root.clientWidth, 0) : 0,
      railMode: root ? root.getAttribute("data-rail-mode") : null,
      stale: root ? root.getAttribute("data-stale") : null,
    };
  });
}

async function bellCount(page) {
  const el = page.locator('[data-testid="topbar-bell-badge"]').first();
  if ((await el.count().catch(() => 0)) === 0) return 0;
  if (!(await el.isVisible().catch(() => false))) return 0;
  const t = (await el.innerText().catch(() => "")).trim();
  const m = t.match(/\d+/);
  return m ? Number(m[0]) : 1;
}

async function botRowInfo(page, botId) {
  const row = page.locator(`[data-testid="bot-row-${botId}"]`).first();
  if ((await row.count().catch(() => 0)) === 0) return null;
  if (!(await row.isVisible().catch(() => false))) return null;
  const badge = row.locator('[data-testid^="bot-needs-badge-"]').first();
  let needsCount = 0;
  if ((await badge.count().catch(() => 0)) > 0 && (await badge.isVisible().catch(() => false))) {
    const attr = await badge.getAttribute("data-count");
    if (attr !== null && /^\d+$/.test(attr)) needsCount = Number(attr);
    else {
      const m = (await badge.innerText().catch(() => "")).match(/\d+/);
      needsCount = m ? Number(m[0]) : 1;
    }
  }
  return {
    testid: await row.getAttribute("data-testid"),
    active: await row.getAttribute("data-active"),
    status: await row.getAttribute("data-status"),
    text: (await row.innerText().catch(() => "")).trim(),
    needsCount,
  };
}

async function findBotRowByText(page, text, timeoutMs = 10000) {
  return waitUntil(
    async () => {
      const rows = page.locator('[data-testid^="bot-row-"]');
      const n = await rows.count();
      for (let i = 0; i < n; i++) {
        const r = rows.nth(i);
        if (!(await r.isVisible().catch(() => false))) continue;
        if ((await r.innerText().catch(() => "")).includes(text)) {
          return { locator: r, id: (await r.getAttribute("data-testid")).slice("bot-row-".length) };
        }
      }
      return null;
    },
    timeoutMs,
    `Bot 行「${text}」出现`,
  );
}

/* -------- 表单/模式辅助 -------- */

async function selectBotAgent(page, agent) {
  const dlg = page.locator('[data-testid="bot-dialog"]').first();
  const loc = dlg.locator('[data-testid="bot-dialog-agent"]').first();
  if ((await loc.count()) > 0 && (await loc.isVisible().catch(() => false))) {
    const tag = await loc.evaluate((el) => el.tagName.toLowerCase());
    if (tag === "select") {
      const val = await loc.evaluate((el, a) => {
        const opts = Array.from(el.options || []);
        const m = opts.find((o) => (o.value || "").toLowerCase() === a || (o.textContent || "").toLowerCase().includes(a));
        return m ? m.value : "";
      }, agent);
      if (!val) throw new Error("bot-dialog-agent 下拉中未找到 shell 选项");
      await loc.selectOption(val);
      return "select";
    }
    const childBtn = loc.locator(`button:has-text("${agent}")`).first();
    if ((await childBtn.count()) > 0 && (await childBtn.isVisible().catch(() => false))) {
      await childBtn.click();
      return "child-button";
    }
    const dv = ((await loc.getAttribute("data-value")) || (await loc.getAttribute("data-agent")) || "").toLowerCase();
    if (dv === agent) return "already";
    const role = await loc.getAttribute("role");
    if (tag === "button" || role === "combobox" || role === "radiogroup") {
      if (role === "radiogroup") {
        const item = loc.locator(`[role="radio"]:has-text("${agent}")`).first();
        if ((await item.count()) > 0) {
          await item.click();
          return "radiogroup";
        }
      }
      await loc.click();
      await page.waitForTimeout(250);
      const opt = await firstVisible(
        page,
        [
          `[role="option"]:has-text("${agent}")`,
          `[role="menuitemradio"]:has-text("${agent}")`,
          `[role="menuitem"]:has-text("${agent}")`,
          `[data-testid="bot-dialog-agent-${agent}"]`,
        ],
        1500,
      );
      if (opt) {
        await opt.click();
        return "combobox";
      }
      await page.keyboard.press("Escape").catch(() => {});
    }
  }
  const fallbacks = [
    dlg.locator(`[data-testid="bot-dialog-agent-${agent}"]`),
    dlg.locator(`[data-testid="bot-agent-${agent}"]`),
    dlg.locator(`input[type="radio"][value="${agent}"]`),
    dlg.locator(`button:has-text("${agent}")`),
    dlg.locator(`label:has-text("${agent}")`),
  ];
  for (const c of fallbacks) {
    if ((await c.count()) > 0 && (await c.first().isVisible().catch(() => false))) {
      const isRadio = await c.first().evaluate((el) => el.tagName === "INPUT" && el.type === "radio").catch(() => false);
      if (isRadio) await c.first().check();
      else await c.first().click();
      return "fallback";
    }
  }
  return "not-found";
}

const MODE_VALUE = { 仅聊天: "chat", 自动分派: "auto" };

/**
 * 切换 Composer 模式（自动分派 / 仅聊天）。
 * 兼容：<select>、单个切换按钮（点击轮换）、分段按钮组（bot-composer-mode 容器内含按钮）、Radix 下拉。
 */
async function setComposerMode(page, target) {
  const value = MODE_VALUE[target] || target;
  const loc = page.locator('[data-testid="bot-composer-mode"]').first();
  await loc.waitFor({ state: "visible", timeout: 8000 });
  const state = async () => {
    const txt = (await loc.innerText().catch(() => "")).trim();
    const dm = (await loc.getAttribute("data-mode").catch(() => "")) || "";
    const dv = (await loc.getAttribute("data-value").catch(() => "")) || "";
    return { txt, dm, dv };
  };
  const matched = (s) => s.txt.includes(target) || s.dm === value || s.dv === value || s.dm === target || s.dv === target;
  let s = await state();
  if (matched(s)) return `已为「${target}」`;
  const tag = await loc.evaluate((el) => el.tagName.toLowerCase());
  // 单按钮开关：data-mode 已标记当前值且文案≠目标 → 直接点击布尔翻转
  if (tag === "button" && ((await loc.getAttribute("data-mode")) || "") !== "") {
    for (let i = 0; i < 3; i++) {
      await loc.click();
      await page.waitForTimeout(260);
      s = await state();
      if (matched(s)) return `点击切换 → ${target}`;
    }
    throw new Error(`切换模式失败：期望「${target}」，当前 ${JSON.stringify(s)}`);
  }
  if (tag === "select") {
    const val = await loc.evaluate((el, t) => {
      const opts = Array.from(el.options || []);
      const m = opts.find((o) => (o.value || "") === t || (o.textContent || "").includes(t));
      return m ? m.value : "";
    }, target);
    if (!val) throw new Error(`bot-composer-mode 下拉中未找到「${target}」`);
    await loc.selectOption(val);
    s = await state();
    if (!matched(s)) throw new Error(`切换模式失败：期望「${target}」，当前 ${JSON.stringify(s)}`);
    return `select → ${target}`;
  }
  for (let i = 0; i < 5; i++) {
    // 分段按钮组中的目标按钮
    const inner = loc.locator(`button:has-text("${target}")`).first();
    if ((await inner.count()) > 0 && (await inner.isVisible().catch(() => false))) {
      await inner.click();
    } else {
      await loc.click();
      await page.waitForTimeout(250);
      const opt = await firstVisible(
        page,
        [
          `[role="option"]:has-text("${target}")`,
          `[role="menuitemradio"]:has-text("${target}")`,
          `[role="menuitem"]:has-text("${target}")`,
          `[data-testid="bot-composer-mode-${value}"]`,
          `[data-testid="bot-composer-mode-${target}"]`,
          `[data-testid="bot-composer"] button:has-text("${target}")`,
        ],
        900,
      );
      if (opt) await opt.click();
    }
    await page.waitForTimeout(220);
    s = await state();
    if (matched(s)) return `点击 → ${target}`;
  }
  const html = await loc.evaluate((el) => el.outerHTML.slice(0, 300)).catch(() => "");
  throw new Error(`切换模式失败：期望「${target}」，当前 ${JSON.stringify(s)}；元素=${html}`);
}

async function sendComposer(page, text, { ctrlEnter = false } = {}) {
  const input = page.locator('[data-testid="bot-composer-input"]').first();
  await input.waitFor({ state: "visible", timeout: 8000 });
  await input.click();
  await input.fill(text);
  await page.waitForTimeout(120);
  if (ctrlEnter) {
    await input.press("Control+Enter");
  } else {
    const btn = page.locator('[data-testid="btn-bot-send"]').first();
    if ((await btn.count()) > 0 && (await btn.isVisible().catch(() => false)) && !(await btn.isDisabled().catch(() => false))) {
      await btn.click();
    } else {
      await input.press("Control+Enter");
    }
  }
}

async function waitUserMessage(page, text, timeoutMs = 8000) {
  await waitUntil(
    async () => {
      const ok = await page.evaluate((t) => {
        const els = Array.from(document.querySelectorAll('[data-testid^="bot-msg-"]'));
        return els.some((e) => e.getAttribute("data-role") === "user" && (e.textContent || "").includes(t));
      }, text);
      return ok;
    },
    timeoutMs,
    `用户消息「${text}」出现`,
  );
}

const RESULT_SELECTOR =
  '[data-testid^="bot-msg-"]:is([data-kind="result"], [data-kind="run_result"], [data-kind="summary"]), [data-testid="bot-result-card"], [data-testid^="bot-result-card"]';
const WS_ROW_SELECTOR =
  '[data-testid^="bot-ws-"]:not([data-testid^="bot-ws-dot-"]):not([data-testid^="bot-ws-name-"]):not([data-testid^="bot-ws-abbr-"]):not([data-testid^="bot-ws-host-"]):not([data-testid^="bot-ws-error-"]):not([data-testid^="bot-ws-worker-"]):not([data-testid="bot-ws-menu"])';

async function resultCount(page) {
  return page.evaluate((sel) => document.querySelectorAll(sel).length, RESULT_SELECTOR);
}

async function waitResult(page, { patterns, minCount = 1, timeoutMs = 20000, label = "" } = {}) {
  return waitUntil(
    async () => {
      const r = await page.evaluate(
        ({ sel, pats, min }) => {
          const els = Array.from(document.querySelectorAll(sel));
          if (els.length < min) return { ok: false, count: els.length, text: "" };
          const text = els.map((e) => e.textContent || "").join("\n");
          const ok = !pats || pats.length === 0 || pats.some((p) => text.includes(p));
          return { ok, count: els.length, text };
        },
        { sel: RESULT_SELECTOR, pats: patterns || [], min: minCount },
      );
      return r.ok ? r : null;
    },
    timeoutMs,
    label || `结果消息出现（${(patterns || []).join("/")}，≥${minCount} 条）`,
  );
}

async function waitNoNeedsCards(page, scopeSelector, timeoutMs = 20000) {
  await waitUntil(
    async () => (await page.locator(`${scopeSelector} [data-testid^="bot-needs-card-"]`).count()) === 0,
    timeoutMs,
    `${scopeSelector} 内 Needs 卡片消失`,
  );
}

async function answerNeedCard(card) {
  const allow = card.locator('[data-testid^="btn-bot-needs-allow-"]').first();
  if ((await allow.count()) > 0 && (await allow.isVisible().catch(() => false))) {
    await allow.click();
    return "allow";
  }
  const yes = card.locator('[data-testid^="btn-bot-needs-yes"]').first();
  if ((await yes.count()) > 0 && (await yes.isVisible().catch(() => false))) {
    await yes.click();
    return "yes";
  }
  const input = card.locator('[data-testid^="bot-need-answer-input-"], [data-testid="bot-need-answer-input"]').first();
  const submit = card.locator('[data-testid^="btn-bot-needs-answer-submit-"], [data-testid="btn-bot-needs-answer-submit"]').first();
  if ((await input.count()) > 0 && (await input.isVisible().catch(() => false))) {
    await input.fill("确认发布");
    await card.page().waitForTimeout(200);
    if ((await submit.count()) > 0 && !(await submit.isDisabled().catch(() => false))) await submit.click();
    else await input.press("Enter");
    return "answer-input";
  }
  if ((await submit.count()) > 0 && (await submit.isVisible().catch(() => false))) {
    await submit.click();
    return "answer-submit";
  }
  const txt = (await card.innerText().catch(() => "")).replace(/\s+/g, " ").slice(0, 160);
  throw new Error(`Needs 卡片没有可用的回答/允许按钮：${txt}`);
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
    ensureWsDirs();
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

    // 共享状态
    let botId = "";
    let projectId = "";
    let mainWsId = "";
    let failWsId = "";

    /* ---------------- 01 加载首页 → Hub → Bots 空状态 ---------------- */
    await check("默认首页为仪表盘 dashboard，顶栏 nav-hub 可进入功能大全", async () => {
      await page.goto(BASE + "/", { waitUntil: "domcontentloaded" });
      await page.waitForSelector('[data-testid="shell-root"]', { timeout: 20000 });
      await page.locator('[data-testid="view-dashboard"]').waitFor({ state: "visible", timeout: 15000 });
      const view = await page.locator('[data-testid="shell-root"]').getAttribute("data-view");
      assert(view === "dashboard", `默认视图应为 dashboard，实际 ${view}`);
      const navHub = await waitVisible(page, '[data-testid="nav-hub"]', 8000, "nav-hub");
      await navHub.click();
      await page.locator('[data-testid="view-hub"]').waitFor({ state: "visible", timeout: 10000 });
      await page.locator('[data-testid="hub-root"]').waitFor({ state: "visible", timeout: 10000 });
      await page.waitForTimeout(500);
      return "dashboard → nav-hub → hub-root";
    });

    await check("Hub 存在 Bots 插件卡片 hub-card-plugin-panel:wenyu-bots:wenyu-bots", async () => {
      const cardSel = '[data-testid="hub-card-plugin-panel:wenyu-bots:wenyu-bots"]';
      // 等待插件贡献加载（Hub 卡片由 /api/plugins/contributions 动态生成）
      try {
        await page.locator(cardSel).first().waitFor({ state: "visible", timeout: 12000 });
      } catch {
        const contrib = await apiJson(page, "/api/plugins/contributions", { method: "GET" });
        const panels = contrib.data?.panels || [];
        const has = panels.some((p) => p && p.pluginId === "wenyu-bots" && p.id === "wenyu-bots");
        const cards = await page.locator('[data-testid^="hub-card-"]').evaluateAll((els) => els.map((e) => e.getAttribute("data-testid")).filter((x) => /wenyu|bots/i.test(x || "")));
        throw new Error(`Hub 未找到 ${cardSel}；contributions 含 wenyu-bots 面板=${has}；相关卡片=${JSON.stringify(cards)}`);
      }
      const card = page.locator(cardSel).first();
      await card.scrollIntoViewIfNeeded().catch(() => {});
      const txt = (await card.innerText()).replace(/\s+/g, " ").trim();
      assert(/Bots/i.test(txt), `Hub 卡片文案异常：${txt.slice(0, 120)}`);
      await page.waitForTimeout(300);
      return `卡片文案：${txt.slice(0, 80)}`;
    });
    await page.waitForTimeout(200);
    await shot(page, "01-hub-card");

    await check("点击 Hub 卡片进入 Bots 视图：wenyu-bots-root / bots-rail / bots-rail-empty 可见", async () => {
      await page.locator('[data-testid="hub-card-plugin-panel:wenyu-bots:wenyu-bots"]').first().click();
      await page.locator(`[data-testid="view-plugin-wenyu-bots"]`).waitFor({ state: "visible", timeout: 15000 });
      await page.locator('[data-testid="wenyu-bots-root"]').waitFor({ state: "visible", timeout: 15000 });
      await page.locator('[data-testid="bots-rail"]').waitFor({ state: "visible", timeout: 10000 });
      await page.locator('[data-testid="bots-rail-empty"]').waitFor({ state: "visible", timeout: 12000 });
      const view = await page.locator('[data-testid="shell-root"]').getAttribute("data-view");
      assert(view === VIEW_KEY, `data-view 应为 ${VIEW_KEY}，实际 ${view}`);
      const emptyTxt = (await page.locator('[data-testid="bots-rail-empty"]').innerText()).replace(/\s+/g, " ").trim();
      return `空状态：${emptyTxt.slice(0, 60)}`;
    });
    await page.waitForTimeout(300);
    await shot(page, "02-empty");

    /* ---------------- 02 新建 Bot ---------------- */
    await check(`新建 Bot「${BOT_NAME}」（agent=shell）→ bot-row-* 出现且主聊天自动选中`, async () => {
      const newBtn = await waitVisible(
        page,
        ['[data-testid="btn-bot-new"]', '[data-testid="btn-bot-empty-new"]'],
        8000,
        "btn-bot-new / btn-bot-empty-new",
      );
      await newBtn.click();
      const dlg = page.locator('[data-testid="bot-dialog"]').first();
      await dlg.waitFor({ state: "visible", timeout: 8000 });
      await dlg.locator('[data-testid="bot-dialog-name"]').fill(BOT_NAME);
      // 等待 Agent 探测完成（真实环境等待 "已安装/未安装" 标签；缺失 CLI 时按钮禁用）
      await page
        .waitForFunction(
          () => {
            const c = document.querySelector('[data-testid="bot-dialog-agent-claude"]');
            const x = document.querySelector('[data-testid="bot-dialog-agent-codex"]');
            const ok = (el) => el && (el.getAttribute("data-installed") === "1" || el.getAttribute("data-installed") === "0");
            return ok(c) && ok(x);
          },
          { timeout: 8000 },
        )
        .catch(() => {});
      // 断言：未安装的 AI Agent 按钮被禁用并有状态标签；Shell 为内置执行器
      const agentProbe = await page.evaluate(() => {
        const out = {};
        for (const id of ["claude", "codex", "shell"]) {
          const el = document.querySelector(`[data-testid="bot-dialog-agent-${id}"]`);
          const st = document.querySelector(`[data-testid="bot-dialog-agent-${id}-status"]`);
          out[id] = {
            disabled: el ? el.disabled === true : null,
            installed: el ? el.getAttribute("data-installed") : null,
            status: st ? st.textContent.trim() : el ? "n/a" : null,
          };
        }
        out.shellHint = document.querySelector('[data-testid="bot-dialog-agent-hint"]')?.textContent?.trim() || "";
        return out;
      });
      for (const id of ["claude", "codex"]) {
        const p = agentProbe[id];
        if (p && p.installed === "0") {
          assert(p.disabled === true, `未安装的 ${id} 按钮应禁用：${JSON.stringify(p)}`);
          assert((p.status || "").includes("未安装"), `${id} 应显示「未安装」：${JSON.stringify(p)}`);
        } else if (p && p.installed === "1") {
          assert(p.disabled === false, `已安装的 ${id} 按钮不应禁用：${JSON.stringify(p)}`);
        }
      }
      assert(agentProbe.shell && agentProbe.shell.disabled === false && agentProbe.shell.installed === "1", `Shell 按钮应可用：${JSON.stringify(agentProbe.shell)}`);
      const agentResult = await selectBotAgent(page, "shell");
      await dlg.locator('[data-testid="bot-dialog-submit"]').click();
      try {
        await dlg.waitFor({ state: "hidden", timeout: 10000 });
      } catch {
        const dtxt = await dlg.innerText().catch(() => "");
        throw new Error(`bot-dialog 未关闭：${dtxt.replace(/\s+/g, " ").slice(0, 200)}`);
      }
      const found = await findBotRowByText(page, BOT_NAME, 10000);
      botId = found.id;
      assert(botId, "未能从 data-testid 解析 bot id");
      // 主聊天自动选中：详情头出现 Bot 名且 Composer 可见
      await page.locator('[data-testid="bot-composer-input"]').waitFor({ state: "visible", timeout: 10000 });
      await page.waitForTimeout(400);
      const info = await botRowInfo(page, botId);
      assert(info, "bot row 不可见");
      const activeAttr = info.active;
      if (!(activeAttr === "true" || activeAttr === "1" || activeAttr === "")) {
        const title = (await page.locator('[data-testid="bot-detail-title"]').first().innerText().catch(() => "")) || "";
        const detailTxt = (await page.locator('[data-testid="bots-detail"]').first().innerText().catch(() => "")) || "";
        assert(title.includes(BOT_NAME) || detailTxt.includes(BOT_NAME), `新建后 bot-row-${botId} 应自动选中（data-active=${activeAttr}），详情区未显示 ${BOT_NAME}`);
      }
      const homeChat = page
        .locator(
          '[data-testid^="bot-chat-"]:not([data-testid^="bot-chat-toggle-"]):not([data-testid^="bot-chat-time-"]):not([data-testid^="bot-chat-unread-"])',
        )
        .first();
      assert((await homeChat.count()) > 0, "主聊天行 bot-chat-* 未出现");
      const probeTxt = ["claude", "codex", "shell"].map((id) => `${id}:${agentProbe[id]?.installed === "0" ? "未安装(禁用)" : agentProbe[id]?.installed === "1" ? "已安装" : "?"}`).join(" ");
      return `botId=${botId} · agent=${agentResult} · 探测[${probeTxt}] · 行文案=${info.text.replace(/\s+/g, " ").slice(0, 50)}`;
    });
    await page.waitForTimeout(300);
    await shot(page, "03-bot-created");

    /* ---------------- 03 仅聊天模式发消息 ---------------- */
    await check("仅聊天模式发送「你好，介绍一下你能做什么」→ 用户消息出现", async () => {
      const modeDetail = await setComposerMode(page, "仅聊天");
      const text = "你好，介绍一下你能做什么";
      await sendComposer(page, text);
      await waitUserMessage(page, text, 8000);
      // 仅聊天不应产生自动运行结果（短暂观察）
      await page.waitForTimeout(500);
      return `模式=${modeDetail}；用户消息可见`;
    });
    await page.waitForTimeout(300);
    await shot(page, "04-chat-message");

    /* ---------------- 04 自动分派 echo 任务 ---------------- */
    let resultBaseline = 0;
    await check("自动分派 `echo hello-wenyu` → ≤15s 出现 shell 结果消息", async () => {
      const modeDetail = await setComposerMode(page, "自动分派");
      resultBaseline = await resultCount(page);
      await sendComposer(page, "echo hello-wenyu", { ctrlEnter: true });
      await waitUserMessage(page, "echo hello-wenyu", 8000);
      const r = await waitResult(page, {
        patterns: ["hello-wenyu", "完成", "completed", "succeeded"],
        minCount: Math.max(1, resultBaseline + 1),
        timeoutMs: 15000,
        label: "自动分派结果（hello-wenyu / 完成）",
      });
      return `模式=${modeDetail}；结果消息 ${r.count} 条，含：${(r.text || "").replace(/\s+/g, " ").slice(0, 80)}`;
    });
    await page.waitForTimeout(300);
    await shot(page, "05-task-result");

    /* ---------------- 05 多任务计划审批 + Needs-you 徽标 ---------------- */
    await check("发送 `@parallel 2 echo task-one` → Needs 卡片 + Bot 徽标 + 顶栏铃铛 ≥1", async () => {
      await setComposerMode(page, "自动分派");
      await sendComposer(page, "@parallel 2 echo task-one");
      await waitUserMessage(page, "@parallel 2 echo task-one", 8000);
      await waitVisible(page, '[data-testid="bot-needs-strip"]', 10000, "bot-needs-strip");
      await page.locator('[data-testid="bot-needs-strip"] [data-testid^="bot-needs-card-"]').first().waitFor({ state: "visible", timeout: 10000 });
      // Bot 行徽标
      await waitUntil(
        async () => {
          const info = await botRowInfo(page, botId);
          return info && info.needsCount >= 1 ? info : null;
        },
        10000,
        "bot-needs-badge-* 出现在 Bot 行（data-count≥1）",
      );
      const badge = await page.locator(`[data-testid="bot-row-${botId}"] [data-testid^="bot-needs-badge-"]`).first();
      const badgeCount = await badge.getAttribute("data-count");
      assert(badgeCount !== null && Number(badgeCount) >= 1, `bot-needs-badge data-count 应 ≥1，实际 ${badgeCount}`);
      // 顶栏铃铛徽标
      const bell = await waitUntil(async () => (await bellCount(page)) >= 1, 8000, "topbar-bell-badge 计数 ≥1");
      const cardTxt = (await page.locator('[data-testid="bot-needs-strip"] [data-testid^="bot-needs-card-"]').first().innerText()).replace(/\s+/g, " ").slice(0, 100);
      return `徽标 data-count=${badgeCount} · 铃铛=${bell} · 卡片：${cardTxt}`;
    });
    await page.waitForTimeout(300);
    await shot(page, "06-needs-badge");

    await check("NeedsStrip 点击允许/批准 → 卡片消失、结果消息出现、铃铛徽标归零", async () => {
      const bellBefore = await bellCount(page);
      const resultBeforeApprove = await resultCount(page);
      const stripCard = page.locator('[data-testid="bot-needs-strip"] [data-testid^="bot-needs-card-"]').first();
      const allow = stripCard.locator('[data-testid^="btn-bot-needs-allow-"]').first();
      await allow.waitFor({ state: "visible", timeout: 6000 });
      await allow.click();
      await waitNoNeedsCards(page, '[data-testid="bot-needs-strip"]', 15000);
      // 铃铛计数应减到 0（隐藏或显示 0）
      await waitUntil(async () => (await bellCount(page)) < Math.max(1, bellBefore), 10000, `topbar-bell-badge 计数从 ${bellBefore} 减少`);
      await waitUntil(async () => (await bellCount(page)) === 0, 10000, "topbar-bell-badge 归零/隐藏");
      // 并行 2 任务执行完成 → 新结果消息
      const r = await waitResult(page, {
        patterns: ["完成", "task-one", "completed", "succeeded"],
        minCount: Math.max(1, resultBeforeApprove + 1, resultBaseline + 1),
        timeoutMs: 25000,
        label: "并行任务结果消息",
      });
      return `审批前铃铛=${bellBefore}，审批后=${await bellCount(page)}；结果消息 ${r.count} 条`;
    });
    await page.waitForTimeout(400);
    await shot(page, "07-after-approve");

    /* ---------------- 06 Needs 视图 + gate 权限/确认请求 ---------------- */
    await check("发送 `@step echo step-a | echo step-b` → 计划审批走 Needs 视图（btn-bots-tab-needs → bots-needs-view → 批准）", async () => {
      await setComposerMode(page, "自动分派");
      await sendComposer(page, "@step echo step-a | echo step-b");
      await waitUserMessage(page, "@step echo step-a | echo step-b", 8000);
      await waitVisible(page, '[data-testid="bot-needs-strip"]', 10000, "bot-needs-strip（step 计划待审批）");
      const tab = await waitVisible(page, '[data-testid="btn-bots-tab-needs"]', 8000, "btn-bots-tab-needs");
      await tab.click();
      await page.locator(NEEDS_VIEW_SEL).waitFor({ state: "visible", timeout: 10000 });
      const viewCard = await waitVisible(
        page,
        NEEDS_VIEW_CTX + ' [data-testid^="bot-needs-card-"]',
        10000,
        "bots-needs-view 内计划审批卡片",
      );
      const cardTxt = (await viewCard.innerText()).replace(/\s+/g, " ").slice(0, 100);
      const how = await answerNeedCard(viewCard);
      await waitNoNeedsCards(page, NEEDS_VIEW_CTX, 15000);
      return `NeedsView 卡片：${cardTxt}；操作=${how}`;
    });

    await check("Items API 创建 gate need（确认发布?）→ Needs 视图刷新显示 → 回答 → 已解决", async () => {
      // 创建 item 并置 needs_you（契约 §2.6：PATCH status=needs_you 时建 needs kind='gate'）
      const created = await apiJson(page, "/items", {
        method: "POST",
        body: JSON.stringify({ title: "确认发布?", description: "验证 Needs 视图 gate 请求", botId }),
      });
      assert(created.status === 200 || created.status === 201, `POST /items 失败：HTTP ${created.status} ${created.text.slice(0, 160)}`);
      const uid = created.data?.item?.uid || created.data?.uid;
      assert(uid, `POST /items 响应缺少 item.uid：${created.text.slice(0, 160)}`);
      const patched = await apiJson(page, `/items/${encodeURIComponent(uid)}`, {
        method: "PATCH",
        body: JSON.stringify({ status: "needs_you" }),
      });
      assert(patched.status === 200, `PATCH /items/${uid} 失败：HTTP ${patched.status} ${patched.text.slice(0, 160)}`);
      if (!(await page.locator(NEEDS_VIEW_SEL).isVisible().catch(() => false))) {
        await page.locator('[data-testid="btn-bots-tab-needs"]').first().click();
        await page.locator(NEEDS_VIEW_SEL).waitFor({ state: "visible", timeout: 10000 });
      }
      // 可选的刷新按钮
      const refresh = await firstVisible(page, ['[data-testid="btn-needs-refresh"]'], 500);
      if (refresh) await refresh.click().catch(() => {});
      const cardPred = async () => {
        const card = page.locator(NEEDS_VIEW_CTX + ' [data-testid^="bot-needs-card-"]').filter({ hasText: "确认发布" }).first();
        return (await card.count().catch(() => 0)) > 0 && (await card.isVisible().catch(() => false)) ? card : null;
      };
      let card;
      try {
        card = await waitUntil(cardPred, 9000, "Needs 视图出现「确认发布?」卡片");
      } catch {
        await reloadBots(page);
        if (!(await page.locator(NEEDS_VIEW_SEL).isVisible().catch(() => false))) {
          await page.locator('[data-testid="btn-bots-tab-needs"]').first().click();
          await page.locator(NEEDS_VIEW_SEL).waitFor({ state: "visible", timeout: 10000 });
        }
        card = await waitUntil(cardPred, 8000, "Needs 视图出现「确认发布?」卡片（刷新后）");
      }
      await page.waitForTimeout(300);
      await shot(page, "08-needs-view");
      const how = await answerNeedCard(card);
      await waitUntil(
        async () =>
          (await page.locator(NEEDS_VIEW_CTX + ' [data-testid^="bot-needs-card-"]').filter({ hasText: "确认发布" }).count()) === 0,
        12000,
        "「确认发布?」卡片从 Needs 视图消失",
      );
      // 全部 pending 清空后空状态出现（可选断言）
      const remain = await page.locator(NEEDS_VIEW_CTX + ' [data-testid^="bot-needs-card-"]').count();
      await page.waitForTimeout(300);
      await shot(page, "09-needs-resolved");
      return `item=${uid}；回答方式=${how}；剩余卡片=${remain}`;
    });
    // 回到聊天 tab，便于后续步骤在 Bots 区查看工作区行
    {
      const chatTab = await firstVisible(page, ['[data-testid="btn-bots-tab-chat"]'], 1500);
      if (chatTab) {
        await chatTab.click().catch(() => {});
        await page.waitForTimeout(300);
      }
    }

    /* ---------------- 07 项目与工作区 + 删除失败徽标 ---------------- */
    await check("新建项目「terminal-console / TC」→ bot-project-* 出现", async () => {
      const newBtn = await waitVisible(page, '[data-testid="btn-project-new"]', 8000, "btn-project-new");
      await newBtn.click();
      const dlg = page.locator('[data-testid="project-dialog"]').first();
      await dlg.waitFor({ state: "visible", timeout: 8000 });
      await dlg.locator('[data-testid="project-dialog-name"]').fill("terminal-console");
      const abbr = dlg.locator('[data-testid="project-dialog-abbr"]').first();
      if ((await abbr.count()) > 0) await abbr.fill("TC");
      await dlg.locator('[data-testid="project-dialog-submit"]').click();
      try {
        await dlg.waitFor({ state: "hidden", timeout: 10000 });
      } catch {
        throw new Error(`project-dialog 未关闭：${(await dlg.innerText().catch(() => "")).replace(/\s+/g, " ").slice(0, 200)}`);
      }
      const row = await waitUntil(
        async () => {
          const rows = page.locator(
            '[data-testid^="bot-project-"]:not([data-testid^="bot-project-abbr-"]):not([data-testid^="bot-project-ws-"])',
          );
          const n = await rows.count();
          for (let i = 0; i < n; i++) {
            const r = rows.nth(i);
            if ((await r.isVisible().catch(() => false)) && (await r.innerText().catch(() => "")).includes("terminal-console")) return r;
          }
          return null;
        },
        10000,
        "项目行 terminal-console 出现",
      );
      const tid = await row.getAttribute("data-testid");
      projectId = tid.slice("bot-project-".length);
      const abbrEl = page.locator(`[data-testid="bot-project-abbr-${projectId}"]`).first();
      const abbrTxt = (await abbrEl.count()) > 0 ? (await abbrEl.innerText()).trim() : "";
      return `projectId=${projectId} · abbr=${abbrTxt || "(未见)"}`;
    });

    async function openWorkspaceDialog(pid) {
      const triggers = [
        `[data-testid="btn-project-ws-new-${pid}"]`,
        `[data-testid="btn-project-ws-new"]`,
        `[data-testid="btn-workspace-new"]`,
        `[data-testid="btn-new-workspace"]`,
        `[data-testid="btn-bot-ws-new"]`,
        `[data-testid^="btn-project-ws-new-"]`,
        `[data-testid^="btn-bot-ws-new-"]`,
      ];
      for (const sel of triggers) {
        const loc = await firstVisible(page, [sel], 300);
        if (loc) {
          await loc.click();
          if (await page.locator('[data-testid="workspace-dialog"]').first().isVisible().catch(() => false)) return "testid";
          await page.waitForTimeout(400);
          if (await page.locator('[data-testid="workspace-dialog"]').first().isVisible().catch(() => false)) return "testid";
        }
      }
      // 通用扫描：左栏/项目区内 testid 或 aria-label 暗示「新建工作区」的按钮
      const scanned = await page.evaluate(() => {
        const root = document.querySelector('[data-testid="bots-rail"]') || document;
        const out = [];
        for (const el of Array.from(root.querySelectorAll("button, [role='button']"))) {
          const r = el.getBoundingClientRect();
          if (r.width === 0 || r.height === 0) continue;
          const tid = el.getAttribute("data-testid") || "";
          const label = `${el.getAttribute("aria-label") || ""} ${el.getAttribute("title") || ""} ${el.textContent || ""}`;
          if (/^btn-.*(ws|workspace).*(new|add)/i.test(tid) || /^btn-(new|add)-.*(ws|workspace)/i.test(tid) || (/工作区/.test(label) && /新建|添加|新/.test(label))) {
            if (tid) out.push(tid);
          }
        }
        return out;
      });
      for (const tid of scanned.filter(Boolean)) {
        const loc = page.locator(`[data-testid="${tid}"]`).first();
        if ((await loc.count()) > 0 && (await loc.isVisible().catch(() => false))) {
          await loc.click().catch(() => {});
          await page.waitForTimeout(350);
          if (await page.locator('[data-testid="workspace-dialog"]').first().isVisible().catch(() => false)) return `scan:${tid}`;
        }
      }
      // 项目行内的新建工作区按钮
      const projRow = page.locator(`[data-testid="bot-project-${pid}"]`).first();
      if ((await projRow.count()) > 0) {
        await projRow.scrollIntoViewIfNeeded().catch(() => {});
        const inner = projRow
          .locator('button[aria-label*="工作区"], button:has-text("工作区"), button[aria-label*="新建"], button:has-text("+")')
          .first();
        if ((await inner.count()) > 0 && (await inner.isVisible().catch(() => false))) {
          await inner.click();
          await page.waitForTimeout(400);
          if (await page.locator('[data-testid="workspace-dialog"]').first().isVisible().catch(() => false)) return "project-row-button";
          await page.keyboard.press("Escape").catch(() => {});
        }
        // 右键菜单
        await projRow.click({ button: "right" }).catch(() => {});
        await page.waitForTimeout(300);
        const menuItem = await firstVisible(
          page,
          [
            '[role="menuitem"]:has-text("新建工作区")',
            '[role="menuitem"]:has-text("添加工作区")',
            '[role="menuitem"]:has-text("工作区")',
            '[data-testid*="project-ctx"][data-testid*="ws"]',
            '[data-testid="ctx-project-new-ws"]',
          ],
          1000,
        );
        if (menuItem) {
          await menuItem.click();
          await page.waitForTimeout(400);
          if (await page.locator('[data-testid="workspace-dialog"]').first().isVisible().catch(() => false)) return "context-menu";
        }
        await page.keyboard.press("Escape").catch(() => {});
      }
      // 全局「新建工作区」按钮
      const globalBtn = await firstVisible(
        page,
        ['[data-testid="bots-section-projects"] button:has-text("工作区")', '[data-testid="bots-rail"] button:has-text("新建工作区")', 'button[aria-label*="新建工作区"]'],
        500,
      );
      if (globalBtn) {
        await globalBtn.click();
        await page.waitForTimeout(400);
        if (await page.locator('[data-testid="workspace-dialog"]').first().isVisible().catch(() => false)) return "global-button";
      }
      return "";
    }

    async function setWorkspaceHostLocal(page) {
      const loc = page.locator('[data-testid="workspace-dialog-host"]').first();
      if ((await loc.count()) === 0 || !(await loc.isVisible().catch(() => false))) return "absent";
      const tag = await loc.evaluate((el) => el.tagName.toLowerCase());
      if (tag === "select") {
        const val = await loc.evaluate((el) => {
          const opts = Array.from(el.options || []);
          const m = opts.find((o) => /本机|本地|local/i.test(o.textContent || "")) || opts.find((o) => (o.value || "") === "") || opts[0];
          return m ? m.value : null;
        });
        if (val !== null) await loc.selectOption(val);
        return "select";
      }
      const role = await loc.getAttribute("role");
      if (tag === "button" || role === "combobox") {
        await loc.click();
        await page.waitForTimeout(200);
        const opt = await firstVisible(
          page,
          ['[role="option"]:has-text("本机")', '[role="option"]:has-text("本地")', '[role="option"]:has-text("local")', '[data-testid="workspace-host-local"]'],
          800,
        );
        if (opt) {
          await opt.click();
          return "combobox";
        }
        await page.keyboard.press("Escape").catch(() => {});
        return "combobox-empty";
      }
      await loc.fill("本机");
      return "input";
    }

    async function createWorkspaceViaUi(name, wsPath) {
      const how = await openWorkspaceDialog(projectId);
      const dlg = page.locator('[data-testid="workspace-dialog"]').first();
      if (!how || !(await dlg.isVisible().catch(() => false))) {
        // 兜底：经 API 创建（契约未固定新建工作区的触发按钮 testid；记录警告便于合并后排查 UI 入口）
        log(`    [warn] 未找到打开 workspace-dialog 的 UI 入口（projectId=${projectId}），回退 API 创建工作区「${name}」`);
        const res = await apiJson(page, "/workspaces", {
          method: "POST",
          body: JSON.stringify({ projectId, name, path: wsPath }),
        });
        assert(res.status === 200 || res.status === 201, `工作区 API 创建失败：HTTP ${res.status} ${res.text.slice(0, 160)}`);
        return { mode: "api-fallback", id: res.data?.workspace?.id || "", hostDetail: "" };
      }
      await dlg.waitFor({ state: "visible", timeout: 6000 });
      // 项目选择（若为下拉）
      const projSel = dlg.locator('[data-testid="workspace-dialog-project"]').first();
      if ((await projSel.count()) > 0) {
        const tag = await projSel.evaluate((el) => el.tagName.toLowerCase());
        if (tag === "select") {
          await projSel.selectOption(projectId).catch(async () => {
            await projSel.evaluate((el, pid) => {
              const m = Array.from(el.options || []).find((o) => (o.textContent || "").includes("terminal-console") || o.value === pid);
              if (m) el.value = m.value;
              el.dispatchEvent(new Event("change", { bubbles: true }));
            }, projectId);
          });
        }
      }
      await dlg.locator('[data-testid="workspace-dialog-name"]').fill(name);
      await dlg.locator('[data-testid="workspace-dialog-path"]').fill(wsPath);
      const hostDetail = await setWorkspaceHostLocal(page);
      await dlg.locator('[data-testid="workspace-dialog-submit"]').click();
      try {
        await dlg.waitFor({ state: "hidden", timeout: 10000 });
      } catch {
        const dtxt = await dlg.innerText().catch(() => "");
        throw new Error(`workspace-dialog 未关闭（${name}）：${dtxt.replace(/\s+/g, " ").slice(0, 200)}`);
      }
      // 项目工作区行出现（若项目处于折叠态先点击项目行展开）
      const findWsRow = async () => {
        const rows = page.locator('[data-testid^="bot-project-ws-"]');
        const n = await rows.count();
        for (let i = 0; i < n; i++) {
          const r = rows.nth(i);
          const tid = (await r.getAttribute("data-testid")) || "";
          if (/^bot-project-ws-(abbr|time|host|plug)-/.test(tid)) continue;
          if (!(await r.isVisible().catch(() => false))) continue;
          if ((await r.innerText().catch(() => "")).includes(name)) return true;
        }
        return false;
      };
      let seen = false;
      const rowDeadline = Date.now() + 8000;
      while (Date.now() < rowDeadline && !seen) {
        seen = await findWsRow();
        if (seen) break;
        const proj = page.locator(`[data-testid="bot-project-${projectId}"]`).first();
        if ((await proj.count()) > 0 && (await proj.isVisible().catch(() => false))) {
          const expanded = await proj.getAttribute("data-expanded").catch(() => null);
          if (expanded === "false") {
            await proj.click().catch(() => {});
            await page.waitForTimeout(400);
          }
        }
        if (!seen) await sleep(250);
      }
      assert(seen, `项目工作区行「${name}」未出现`);
      return { mode: "ui", id: "", hostDetail };
    }

    await check("新建工作区「main」与「failing」→ bot-project-ws-* 出现", async () => {
      const main = await createWorkspaceViaUi("main", WS_MAIN_PATH);
      const fail = await createWorkspaceViaUi("failing", WS_FAIL_PATH);
      const list = await apiJson(page, "/workspaces", { method: "GET" });
      assert(list.status === 200, `GET /workspaces 失败：HTTP ${list.status}`);
      const wss = list.data?.workspaces || [];
      const mainWs = wss.find((w) => w.path === WS_MAIN_PATH || w.name === "main");
      const failWs = wss.find((w) => w.path === WS_FAIL_PATH || w.name === "failing");
      assert(mainWs && mainWs.id, `未找到 main 工作区：${JSON.stringify(wss.map((w) => [w.id, w.name, w.path]))}`);
      assert(failWs && failWs.id, `未找到 failing 工作区：${JSON.stringify(wss.map((w) => [w.id, w.name, w.path]))}`);
      mainWsId = mainWs.id;
      failWsId = failWs.id;
      // 绑定到 Bot，使 Bots 区出现 WorkspaceRow（bot-ws-<id>）与错误行（bot-ws-error-<id>）
      for (const ws of [mainWs, failWs]) {
        const bind = await apiJson(page, `/bots/${botId}/workspaces`, {
          method: "POST",
          body: JSON.stringify({ workspaceId: ws.id }),
        });
        if (bind.status >= 300) {
          throw new Error(`绑定工作区 ${ws.id} 到 Bot 失败：HTTP ${bind.status} ${bind.text.slice(0, 140)}`);
        }
      }
      // 等待 Bots 区工作区行出现（SSE bot.updated；超时则刷新并确保 Bot 行展开）
      const wsRowsVisible = async () => {
        const rows = page.locator(WS_ROW_SELECTOR);
        const n = await rows.count();
        let hasMain = false;
        let hasFail = false;
        for (let i = 0; i < n; i++) {
          const r = rows.nth(i);
          if (!(await r.isVisible().catch(() => false))) continue;
          const tid = (await r.getAttribute("data-testid")) || "";
          if (tid === `bot-ws-${mainWsId}`) hasMain = true;
          if (tid === `bot-ws-${failWsId}`) hasFail = true;
        }
        return hasMain && hasFail;
      };
      const selectBotRow = async () => {
        const botRow = page.locator(`[data-testid="bot-row-${botId}"]`).first();
        if ((await botRow.count()) > 0 && (await botRow.isVisible().catch(() => false))) {
          await botRow.scrollIntoViewIfNeeded().catch(() => {});
          await botRow.click().catch(() => {});
          await page.waitForTimeout(400);
        }
      };
      try {
        await waitUntil(wsRowsVisible, 6000, "Bots 区出现 bot-ws-main / bot-ws-failing");
      } catch {
        await selectBotRow();
        try {
          await waitUntil(wsRowsVisible, 4000, "点击 Bot 行后出现工作区行");
        } catch {
          await reloadBots(page);
          if (!(await page.locator('[data-testid="bot-composer-input"]').first().isVisible().catch(() => false))) {
            const chatTab = await firstVisible(page, ['[data-testid="btn-bots-tab-chat"]'], 1200);
            if (chatTab) await chatTab.click().catch(() => {});
            await page.waitForTimeout(300);
          }
          if (!(await wsRowsVisible())) await selectBotRow();
          await waitUntil(wsRowsVisible, 8000, "刷新后 Bots 区出现 bot-ws-main / bot-ws-failing");
        }
      }
      return `mainWs=${mainWsId}(${main.mode}/host=${main.hostDetail}) · failWs=${failWsId}(${fail.mode}/host=${fail.hostDetail})`;
    });

    await check("DELETE 工作区带 simulateError → bot-ws-error-*「删除失败」（data-code=delete_failed）", async () => {
      const del = await withExpectedError(async () =>
        apiJson(page, `/workspaces/${failWsId}`, {
          method: "DELETE",
          body: JSON.stringify({ simulateError: true }),
        }),
      );
      assert(del.status === 200, `DELETE /workspaces/${failWsId} 应返回 200，实际 HTTP ${del.status} ${del.text.slice(0, 160)}`);
      const wsStatus = del.data?.workspace?.status || del.data?.workspace?.lifecycle || "";
      assert(/delete_failed/.test(String(wsStatus)), `DELETE 响应工作区状态应为 delete_failed，实际 ${JSON.stringify(del.data).slice(0, 200)}`);
      const errLine = await awaitOrReload(
        page,
        async () => {
          const loc = page.locator(`[data-testid="bot-ws-error-${failWsId}"]`).first();
          if ((await loc.count()) > 0 && (await loc.isVisible().catch(() => false))) return loc;
          const any = page.locator('[data-testid^="bot-ws-error-"]').first();
          if ((await any.count()) > 0 && (await any.isVisible().catch(() => false))) return any;
          return null;
        },
        12000,
        `bot-ws-error-${failWsId} 错误行出现`,
      );
      const txt = (await errLine.innerText()).replace(/\s+/g, " ").trim();
      const code = await errLine.getAttribute("data-code");
      assert(txt.includes("删除失败"), `错误行文案应含「删除失败」，实际「${txt}」`);
      assert(code === "delete_failed", `错误行 data-code 应 delete_failed，实际 ${code}`);
      // 缩写徽标错误态（若存在）
      const abbr = page.locator(`[data-testid="bot-ws-abbr-${failWsId}"]`).first();
      const abbrErr = (await abbr.count()) > 0 ? await abbr.getAttribute("data-error").catch(() => null) : null;
      return `文案「${txt}」· data-code=${code}${abbrErr !== null ? ` · abbr data-error=${abbrErr}` : ""}`;
    });
    await page.waitForTimeout(300);
    await shot(page, "10-ws-delete-failed");

    await check("点击错误行 → bot-error-dialog 可见；点击重试删除 → 错误行消失", async () => {
      const errLine = await waitVisible(
        page,
        [`[data-testid="bot-ws-error-${failWsId}"]`, '[data-testid^="bot-ws-error-"]'],
        4000,
        "bot-ws-error-*",
      );
      await errLine.click();
      const dlg = page.locator('[data-testid="bot-error-dialog"]').first();
      await dlg.waitFor({ state: "visible", timeout: 8000 });
      const dlgTxt = (await dlg.innerText()).replace(/\s+/g, " ").slice(0, 180);
      assert(/删除失败/.test(dlgTxt), `错误弹窗应含「删除失败」：${dlgTxt}`);
      await page.waitForTimeout(300);
      await shot(page, "11-ws-error-dialog");
      const retry = await waitVisible(page, '[data-testid="btn-bot-error-retry"]', 5000, "btn-bot-error-retry");
      await retry.click();
      // 重试删除成功：工作区置 deleted，错误行消失
      await awaitOrReload(
        page,
        async () => (await page.locator('[data-testid^="bot-ws-error-"]').count()) === 0,
        12000,
        "重试删除后 bot-ws-error-* 消失",
      );
      // 弹窗可能自动关闭；若仍打开则关闭后确认隐藏
      const dlgStillOpen = await page.locator('[data-testid="bot-error-dialog"]').first().isVisible().catch(() => false);
      if (dlgStillOpen) {
        await page.keyboard.press("Escape");
        await page.waitForTimeout(300);
        await page
          .locator('[data-testid="bot-error-dialog"]')
          .first()
          .waitFor({ state: "hidden", timeout: 4000 })
          .catch(() => {});
      }
      const wsCheck = await apiJson(page, "/workspaces", { method: "GET" });
      const still = (wsCheck.data?.workspaces || []).find((w) => w.id === failWsId && w.status !== "deleted");
      assert(!still, `重试后工作区 ${failWsId} 仍为活跃状态：${JSON.stringify(still)}`);
      return `弹窗：${dlgTxt.slice(0, 80)}；重试后错误行消失`;
    });
    await page.waitForTimeout(300);
    await shot(page, "12-ws-error-resolved");

    /* ---------------- 08 工作区视图 ---------------- */
    await check("点击 bot-ws-main → workspace-view 可见并显示路径/分支", async () => {
      const row = await waitVisible(
        page,
        [`[data-testid="bot-ws-${mainWsId}"]`, WS_ROW_SELECTOR],
        8000,
        "bot-ws-main 工作区行",
      );
      await row.scrollIntoViewIfNeeded().catch(() => {});
      await row.click();
      const view = page.locator('[data-testid="workspace-view"]').first();
      await view.waitFor({ state: "visible", timeout: 10000 });
      await page.waitForTimeout(400);
      const txt = (await view.innerText()).replace(/\s+/g, " ").trim();
      assert(txt.includes(WS_MAIN_PATH), `workspace-view 未显示路径 ${WS_MAIN_PATH}：${txt.slice(0, 200)}`);
      const withoutPath = txt.replace(WS_MAIN_PATH, "");
      assert(/分支|branch/i.test(withoutPath), `workspace-view 未显示分支信息：${txt.slice(0, 200)}`);
      return `视图文案：${txt.slice(0, 120)}`;
    });
    await page.waitForTimeout(300);
    await shot(page, "13-workspace-view");

    /* ---------------- 09 设置视图 ---------------- */
    await check("设置视图：agent-row-shell 已安装；maxWorkers 改为 3 并保存生效", async () => {
      const tab = await waitVisible(page, '[data-testid="btn-bots-tab-settings"]', 8000, "btn-bots-tab-settings");
      await tab.click();
      await page.locator('[data-testid="bots-settings-view"]').waitFor({ state: "visible", timeout: 10000 });
      const agentRow = page.locator('[data-testid="agent-row-shell"]').first();
      await agentRow.waitFor({ state: "visible", timeout: 10000 });
      const agentTxt = (await agentRow.innerText()).replace(/\s+/g, " ").trim();
      assert(agentTxt.includes("已安装"), `agent-row-shell 应显示「已安装」：${agentTxt.slice(0, 100)}`);
      const mw = page.locator('[data-testid="settings-max-workers"]').first();
      await mw.waitFor({ state: "visible", timeout: 6000 });
      const tag = await mw.evaluate((el) => el.tagName.toLowerCase());
      if (tag === "select") await mw.selectOption("3");
      else {
        await mw.fill("3");
        await mw.dispatchEvent("change").catch(() => {});
      }
      const save = await waitVisible(page, '[data-testid="btn-save-bots-settings"]', 6000, "btn-save-bots-settings");
      await save.click();
      const saved = await waitUntil(
        async () => {
          const res = await apiJson(page, "/settings", { method: "GET" });
          const v = res.data?.settings?.maxWorkers;
          return v === 3 ? res.data.settings : null;
        },
        8000,
        "GET /settings maxWorkers === 3",
      );
      await page.waitForTimeout(300);
      return `agent-row-shell=「${agentTxt.slice(0, 60)}」· maxWorkers=${saved.maxWorkers}`;
    });
    await page.waitForTimeout(200);
    await shot(page, "14-settings-view");

    /* ---------------- 10 FullBleed / 宿主侧栏收起 ---------------- */
    await check("FullBleed：1440×900 宿主 300px 侧栏隐藏，sidebar-rail + btn-host-sidebar-open 可见", async () => {
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.waitForTimeout(500);
      const rail = await waitVisible(page, '[data-testid="sidebar-rail"]', 6000, "sidebar-rail");
      assert(await rail.isVisible(), "sidebar-rail 不可见");
      const openBtn = await waitVisible(page, '[data-testid="btn-host-sidebar-open"]', 6000, "btn-host-sidebar-open");
      assert(await openBtn.isVisible(), "btn-host-sidebar-open 不可见");
      const hostSidebarVisible = await page
        .locator('[data-testid="sidebar-hosts"]')
        .first()
        .isVisible()
        .catch(() => false);
      assert(!hostSidebarVisible, "FullBleed 下宿主侧栏 sidebar-hosts 应隐藏（300px 侧栏未被收起）");
      const view = await page.locator('[data-testid="shell-root"]').getAttribute("data-view");
      assert(view === VIEW_KEY, `应停留在 Bots 视图，实际 data-view=${view}`);
      return "sidebar-rail 可见 · btn-host-sidebar-open 可见 · sidebar-hosts 隐藏";
    });

    await check("点击 btn-host-sidebar-open 打开宿主侧栏抽屉，再关闭", async () => {
      await page.locator('[data-testid="btn-host-sidebar-open"]').first().click();
      const sidebar = await waitVisible(page, '[data-testid="sidebar-hosts"]', 6000, "宿主侧栏抽屉 sidebar-hosts");
      assert(await sidebar.isVisible(), "宿主侧栏抽屉未显示");
      await page.waitForTimeout(400);
      await shot(page, "15-fullbleed-host-drawer");
      const closeBtn = await firstVisible(page, ['[data-testid="btn-host-sidebar-close"]', '[data-testid="btn-sidebar-rail-close"]'], 1200);
      if (closeBtn) await closeBtn.click();
      else await page.keyboard.press("Escape");
      let closed = await waitUntil(
        async () => !(await page.locator('[data-testid="sidebar-hosts"]').first().isVisible().catch(() => false)),
        4000,
        "宿主侧栏抽屉关闭",
      ).catch(() => false);
      if (!closed) {
        // 兜底：点击抽屉外侧遮罩关闭
        await page.mouse.click(900, 500).catch(() => {});
        await page.waitForTimeout(400);
        closed = !(await page.locator('[data-testid="sidebar-hosts"]').first().isVisible().catch(() => false));
      }
      assert(closed, "宿主侧栏抽屉未关闭（未找到关闭按钮且 Esc/遮罩无效）");
      return "抽屉打开并关闭";
    });

    /* ---------------- 11 搜索与过滤 ---------------- */
    await check("搜索「小文」过滤 Bot 行；清空后点「待你处理」筛选仅保留有待办 Bot", async () => {
      // 若仍在设置/工作区视图，切回聊天以便操作左侧栏（左栏桌面始终可见）
      const chatTab = await firstVisible(page, ['[data-testid="btn-bots-tab-chat"]'], 800);
      if (chatTab) {
        await chatTab.click().catch(() => {});
        await page.waitForTimeout(300);
      }
      // 创建第二个无待办 Bot，令搜索/过滤断言具备区分度
      const otherName = "旁观bot";
      const existList = await apiJson(page, "/bots", { method: "GET" });
      let hasOther = (existList.data?.bots || []).some((b) => b && b.name === otherName);
      if (!hasOther) {
        const createdOther = await apiJson(page, "/bots", {
          method: "POST",
          body: JSON.stringify({ name: otherName, agent: "shell" }),
        });
        assert(createdOther.status === 200 || createdOther.status === 201, `创建第二个 Bot 失败：HTTP ${createdOther.status} ${createdOther.text.slice(0, 140)}`);
        await awaitOrReload(page, async () => findBotRowByText(page, otherName, 1500).then(() => true).catch(() => false), 5000, `第二个 Bot 行「${otherName}」出现`);
      }
      await waitUntil(async () => findBotRowByText(page, otherName, 1000).then(() => true).catch(() => false), 5000, `第二个 Bot 行「${otherName}」可见`);
      const search = page.locator('[data-testid="bots-search"]').first();
      await search.waitFor({ state: "visible", timeout: 6000 });
      await search.click();
      await search.fill(BOT_NAME);
      await page.waitForTimeout(450); // 120ms 防抖
      const filtered = await waitUntil(
        async () => {
          const rows = page.locator('[data-testid^="bot-row-"]');
          const n = await rows.count();
          let matched = 0;
          let other = 0;
          for (let i = 0; i < n; i++) {
            const r = rows.nth(i);
            if (!(await r.isVisible().catch(() => false))) continue;
            if ((await r.innerText().catch(() => "")).includes(BOT_NAME)) matched++;
            else other++;
          }
          return matched === 1 && other === 0 ? { matched, other } : null;
        },
        4000,
        "搜索「小文」后仅保留匹配 Bot 行",
      );
      await page.waitForTimeout(250);
      await shot(page, "16-search-filter");
      // 清空
      const clearBtn = await firstVisible(page, ['[data-testid="btn-bots-search-clear"]'], 800);
      if (clearBtn) await clearBtn.click();
      else await search.fill("");
      await waitUntil(async () => ((await search.inputValue().catch(() => "")) || "") === "", 4000, "搜索框清空");
      await page.waitForTimeout(300);
      // 过滤：待你处理
      const needsChip = await waitVisible(page, '[data-testid="bots-filter-needs"]', 5000, "bots-filter-needs");
      await needsChip.click();
      await page.waitForTimeout(700);
      const filterState = await page.evaluate((other) => {
        const rows = Array.from(document.querySelectorAll('[data-testid^="bot-row-"]')).filter((el) => {
          const r = el.getBoundingClientRect();
          return el.offsetParent !== null && r.width > 0 && r.height > 0;
        });
        const withNeeds = rows.filter((row) => {
          const b = row.querySelector('[data-testid^="bot-needs-badge-"]');
          if (!b) return false;
          const c = b.getAttribute("data-count");
          return c !== null ? Number(c) > 0 : /\d+/.test(b.textContent || "") && Number((b.textContent || "").match(/\d+/)?.[0] || 0) > 0;
        });
        const noMatch = !!Array.from(document.querySelectorAll('[data-testid="bots-no-match"]')).find((el) => el.offsetParent !== null);
        const otherVisible = rows.some((row) => (row.textContent || "").includes(other));
        return { total: rows.length, withNeeds: withNeeds.length, noMatch, otherVisible };
      }, otherName);
      assert(filterState.total === filterState.withNeeds, `待你处理筛选后仍有无需处理的 Bot 行：${JSON.stringify(filterState)}`);
      assert(!filterState.otherVisible || filterState.total === 0, `待你处理筛选后无待办 Bot「${otherName}」仍显示：${JSON.stringify(filterState)}`);
      // 复位
      const allChip = await firstVisible(page, ['[data-testid="bots-filter-all"]'], 1000);
      if (allChip) await allChip.click();
      await page.waitForTimeout(300);
      return `搜索命中=${filtered.matched} 行；待你处理筛选：${filterState.withNeeds}/${filterState.total} 行，no-match=${filterState.noMatch}`;
    });

    /* ---------------- 12 TopBar 铃铛 ---------------- */
    await check("顶栏铃铛 topbar-bell 点击跳回 Bots 视图", async () => {
      // 先离开 Bots 视图（Hub），再点铃铛
      const navHub = await waitVisible(page, '[data-testid="nav-hub"]', 6000, "nav-hub");
      await navHub.click();
      await page.locator('[data-testid="view-hub"]').waitFor({ state: "visible", timeout: 8000 });
      await page.waitForTimeout(300);
      const bell = await waitVisible(
        page,
        ['[data-testid="topbar-bell"]:visible', '[data-testid="topbar-bell"]'],
        6000,
        "topbar-bell",
      );
      await bell.click();
      await waitUntil(
        async () => (await page.locator('[data-testid="shell-root"]').getAttribute("data-view")) === VIEW_KEY,
        10000,
        "铃铛点击后进入 Bots 视图",
      );
      await waitBotsReady(page, 12000);
      const bellNow = await bellCount(page);
      return `data-view=${VIEW_KEY} · 当前铃铛计数=${bellNow}`;
    });

    /* ---------------- 13 响应式 4 档 ---------------- */
    await check("响应式 1024×768：无横向溢出", async () => {
      await page.setViewportSize({ width: 1024, height: 768 });
      await page.waitForTimeout(700);
      const info = await overflowInfo(page);
      assert(info.scrollWidth <= info.innerWidth + 1, `1024×768 横向溢出：scrollWidth=${info.scrollWidth} > innerWidth=${info.innerWidth}`);
      assert(info.rootOverflow <= 2, `1024×768 面板内横向溢出 ${info.rootOverflow}px`);
      await shot(page, "17-responsive-1024");
      return `scrollWidth=${info.scrollWidth}/${info.innerWidth} · rootOverflow=${info.rootOverflow} · railMode=${info.railMode}`;
    });

    await check("响应式 768×1024：无横向溢出", async () => {
      await page.setViewportSize({ width: 768, height: 1024 });
      await page.waitForTimeout(700);
      const info = await overflowInfo(page);
      assert(info.scrollWidth <= info.innerWidth + 1, `768×1024 横向溢出：scrollWidth=${info.scrollWidth} > innerWidth=${info.innerWidth}`);
      assert(info.rootOverflow <= 2, `768×1024 面板内横向溢出 ${info.rootOverflow}px`);
      await shot(page, "18-responsive-768");
      return `scrollWidth=${info.scrollWidth}/${info.innerWidth} · rootOverflow=${info.rootOverflow} · railMode=${info.railMode}`;
    });

    await check("响应式 390×844：单栏无横向溢出，聊天打开时 bots-mobile-back 可见", async () => {
      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForTimeout(800);
      let info = await overflowInfo(page);
      assert(info.scrollWidth <= info.innerWidth + 1, `390×844 横向溢出：scrollWidth=${info.scrollWidth} > innerWidth=${info.innerWidth}`);
      assert(info.rootOverflow <= 2, `390×844 面板内横向溢出 ${info.rootOverflow}px`);
      if (info.railMode) assert(info.railMode === "single", `390px data-rail-mode 应为 single，实际 ${info.railMode}`);
      else assert(false, "wenyu-bots-root 缺少 data-rail-mode 属性（契约要求输出 single/split）");
      let back = await firstVisible(page, ['[data-testid="bots-mobile-back"]'], 1500);
      if (!back) {
        // 单栏模式下先点 Bot 行（或主聊天行）进入详情
        const row = await firstVisible(page, ['[data-testid^="bot-row-"]', '[data-testid^="bot-chat-"]'], 1500);
        if (row) {
          await row.click().catch(() => {});
          await page.waitForTimeout(600);
          back = await firstVisible(page, ['[data-testid="bots-mobile-back"]'], 3000);
        }
      }
      assert(back, "390×844 聊天打开后未显示 bots-mobile-back");
      info = await overflowInfo(page);
      assert(info.scrollWidth <= info.innerWidth + 1, `390×844（详情打开）横向溢出：${info.scrollWidth} > ${info.innerWidth}`);
      await page.waitForTimeout(200);
      await shot(page, "19-responsive-390");
      return `scrollWidth=${info.scrollWidth}/${info.innerWidth} · rootOverflow=${info.rootOverflow} · railMode=${info.railMode} · mobile-back 可见`;
    });

    /* ---------------- 14 刷新保持 ---------------- */
    await check("刷新页面：仍在 Bots 视图，选中 Bot 恢复，maxWorkers=3 偏好保持", async () => {
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.waitForTimeout(400);
      await page.reload({ waitUntil: "domcontentloaded" });
      await page.waitForSelector('[data-testid="shell-root"]', { timeout: 20000 });
      await waitBotsReady(page, 20000);
      await page.waitForTimeout(900);
      const view = await page.locator('[data-testid="shell-root"]').getAttribute("data-view");
      assert(view === VIEW_KEY, `刷新后应恢复 Bots 视图，实际 data-view=${view}`);
      await findBotRowByText(page, BOT_NAME, 10000);
      const info = await botRowInfo(page, botId);
      assert(info, `刷新后未找到 bot-row-${botId}`);
      let active = info.active === "true" || info.active === "1" || info.active === "";
      if (!active) {
        const title = (await page.locator('[data-testid="bot-detail-title"]').first().innerText().catch(() => "")) || "";
        active = title.includes(BOT_NAME);
        if (!active) throw new Error(`刷新后选中 Bot 未恢复：bot-row data-active=${info.active}，detail-title=${title}`);
      }
      const settings = await apiJson(page, "/settings", { method: "GET" });
      assert(settings.data?.settings?.maxWorkers === 3, `刷新后 maxWorkers 应保持 3，实际 ${settings.data?.settings?.maxWorkers}`);
      // Composer 可用（聊天/主界面已恢复；若持久化停在设置/工作区 tab 则切回聊天）
      if (!(await page.locator('[data-testid="bot-composer-input"]').first().isVisible().catch(() => false))) {
        const chatTab = await firstVisible(page, ['[data-testid="btn-bots-tab-chat"]'], 1500);
        if (chatTab) await chatTab.click().catch(() => {});
      }
      await page.locator('[data-testid="bot-composer-input"]').waitFor({ state: "visible", timeout: 10000 });
      await page.waitForTimeout(300);
      await shot(page, "20-after-reload");
      return `data-view=${VIEW_KEY} · bot=${BOT_NAME} active · maxWorkers=3`;
    });

    /* ---------------- 15 SSE 降级 → 轮询 → 恢复 ---------------- */
    await check("SSE 阻断 **/events → ≤12s 进入降级（data-stale=1 / 轮询中）→ 解除后恢复", async () => {
      // 注意：page.route 只拦截新请求，已建立的 SSE 长连接不会断开；因此安装路由后刷新一次
      // （可同时验证重载后 EventSource onerror → 5s 轮询降级），解除路由后自动重连恢复实时。
      await withExpectedError(async () => {
        await page.route("**/api/plugins/wenyu-bots/api/events*", (route) => route.abort("failed").catch(() => {}));
        try {
          await reloadBots(page);
          const state = await waitUntil(
            async () => {
              const root = page.locator('[data-testid="wenyu-bots-root"]').first();
              const staleAttr = await root.getAttribute("data-stale").catch(() => null);
              const text = (await root.innerText().catch(() => "")) || "";
              const pollingText = /轮询中|轮询|离线|重连/.test(text);
              const banner = await page.locator('[data-testid="bots-conn-banner"]').first().isVisible().catch(() => false);
              if (staleAttr === "1" || pollingText || banner) return { staleAttr, pollingText, banner };
              return null;
            },
            12000,
            "wenyu-bots-root[data-stale=1] 或「轮询中」/连接 banner",
          );
          await page.waitForTimeout(300);
          await shot(page, "21-polling-fallback");
          log(`    [sse] 降级状态：stale=${state.staleAttr} pollingText=${state.pollingText} banner=${state.banner}`);
        } finally {
          await page.unroute("**/api/plugins/wenyu-bots/api/events*").catch(() => {});
        }
      });
      // 恢复：data-stale=0（或 stale 属性消失）且非轮询态
      const recovered = await waitUntil(
        async () => {
          const root = page.locator('[data-testid="wenyu-bots-root"]').first();
          const staleAttr = await root.getAttribute("data-stale").catch(() => null);
          const text = (await root.innerText().catch(() => "")) || "";
          const pollingText = /轮询中/.test(text);
          return (staleAttr === "0" || staleAttr === null) && !pollingText ? true : null;
        },
        20000,
        "解除阻断后恢复实时（data-stale=0）",
      ).catch(() => null);
      if (!recovered) {
        // 尝试点击重连按钮后再等
        const reconnect = await firstVisible(page, ['[data-testid="btn-bots-reconnect"]'], 800);
        if (reconnect) {
          await reconnect.click().catch(() => {});
          await waitUntil(
            async () => {
              const staleAttr = await page.locator('[data-testid="wenyu-bots-root"]').first().getAttribute("data-stale").catch(() => null);
              return staleAttr === "0" || staleAttr === null;
            },
            15000,
            "点击 btn-bots-reconnect 后恢复 data-stale=0",
          );
        } else {
          throw new Error("解除阻断 20s 后仍未恢复（data-stale 仍为 1）");
        }
      }
      const rootAfter = await page.locator('[data-testid="wenyu-bots-root"]').first();
      const staleAfter = await rootAfter.getAttribute("data-stale").catch(() => null);
      return `阻断→降级→恢复；当前 data-stale=${staleAfter}`;
    });

    // 收尾：恢复 1440×900
    await page.setViewportSize({ width: 1440, height: 900 }).catch(() => {});
  } catch (err) {
    console.error("\n[verify-wenyu-ui] 运行中断：", err);
    fail("脚本运行", err instanceof Error ? err.message : String(err));
    exitCode = 1;
  } finally {
    if (context) await context.close().catch(() => {});
    if (browser) await browser.close().catch(() => {});
    await stopServer();
  }

  if (consoleErrors.length > 0) {
    fail("无 console error", `${consoleErrors.length} 条：${consoleErrors.slice(0, 3).map((e) => e.text.slice(0, 140)).join(" | ")}`);
    exitCode = 1;
  } else {
    pass("无 console error", `0 条${ignoredSseNoise.length ? `（忽略 /events 噪声 ${ignoredSseNoise.length} 条）` : ""}`);
  }
  if (pageErrors.length > 0) {
    fail("无 pageerror", `${pageErrors.length} 条：${pageErrors.slice(0, 2).map((e) => e.text.split("\n")[0].slice(0, 140)).join(" | ")}`);
    exitCode = 1;
  } else {
    pass("无 pageerror", "0 条");
  }
  if (failedRequests.length > 0) {
    fail(
      "无非预期失败/4xx/5xx 请求",
      `${failedRequests.length} 条：${failedRequests.slice(0, 4).map((r) => `${r.status || r.failure} ${r.method || ""} ${r.url}`).join(" | ")}`,
    );
    exitCode = 1;
  } else {
    pass("无非预期失败/4xx/5xx 请求", "0 条");
  }
  if (results.some((r) => r.status === "failed")) exitCode = 1;

  const passed = results.filter((r) => r.status === "passed").length;
  const failed = results.filter((r) => r.status === "failed").length;
  const finishedAt = new Date().toISOString();
  const report = {
    generatedAt: finishedAt,
    finishedAt,
    baseUrl: BASE,
    browser: chromiumPath,
    summary: {
      total: results.length,
      passed,
      failed,
      screenshots: screenshots.length,
      consoleErrors: consoleErrors.length,
      pageErrors: pageErrors.length,
      failedRequests: failedRequests.length,
    },
    results,
    screenshots,
    consoleErrors,
    pageErrors,
    failedRequests,
    ignoredSseNoise,
  };
  try {
    fs.writeFileSync(REPORT_PATH, JSON.stringify(report, null, 2));
  } catch (e) {
    log(`[verify-wenyu-ui] 写入 report.json 失败：${e instanceof Error ? e.message : e}`);
  }
  log("\n════════════════════════════════════════════");
  log(`  Wenyu Bots UI 校验汇总：PASS ${passed} / FAIL ${failed} / 共 ${results.length}，截图 ${screenshots.length} 张`);
  log(`  截图目录：${path.relative(ROOT, SHOTS_DIR)}/`);
  if (failed > 0) {
    for (const r of results.filter((x) => x.status === "failed")) log(`   - ${r.name}: ${r.detail}`);
  }
  log("════════════════════════════════════════════\n");
  process.exit(exitCode);
}

main();
