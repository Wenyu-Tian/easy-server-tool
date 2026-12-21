#!/usr/bin/env node
/**
 * NEBULA Console (Go + Vite SPA) — 终端外观设置 Playwright 真实浏览器验收脚本
 *
 * 流程：
 *   1. 构建（可选 --skip-build）并启动临时 DATA_DIR 的 Go 服务
 *   2. 通过 API 创建 127.0.0.1 测试主机（ubuntu + ~/.ssh/id_ed25519），打开终端并输出彩色文本
 *   3. 打开外观面板（btn-term-appearance）→ 截图 01-panel-open.png
 *   4. 切换主题 matrix / light（断言终端容器背景色变化）→ 02-theme-matrix.png、02b-theme-light.png
 *   5. 字号 14→20（断言 xterm options.fontSize 与字符网格尺寸变化）→ 03-font-size-20.png
 *   6. 切换字体 Fira Code（断言 fontFamily 变化）→ 04-font-changed.png
 *   7. 光标 block + 关闭闪烁 → 05-cursor.png
 *   8. 自定义背景色 #102030（自动切到 custom 主题）→ 06-custom-color.png
 *   9. 关闭面板 → 清空 localStorage → 刷新 → 重新打开终端：设置从服务器读回并生效 → 07-after-reload.png
 *  10. 快捷键 Ctrl+= / Ctrl+- 缩放字号并保存
 *  11. 恢复默认（断言回到 nebula / 14px / bar / blink）→ 08-reset.png
 *  12. 顶栏全局入口 btn-open-terminal-settings 与 Esc 关闭；窄屏 390×844 → 09-mobile.png
 *  13. 自动断言：console error 0 / pageerror 0 / 失败请求 0；清理进程与 /tmp 数据
 *
 * 用法：
 *   node scripts/verify-settings-ui.mjs
 *   node scripts/verify-settings-ui.mjs --skip-build
 *   node scripts/verify-settings-ui.mjs --headed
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
const SHOTS_DIR = path.join(ROOT, "docs", "screenshots", "settings");
const REPORT_PATH = path.join(SHOTS_DIR, "report.json");
const SERVER_BIN = "/tmp/nebula-settings-ui-verify";
const SERVER_LOG = "/tmp/nebula-settings-ui-verify-server.log";
const PORT = Number(process.env.SETTINGS_UI_PORT || 3319);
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
let dataDir = null;

async function startServer() {
  if (await isPortOpen(PORT)) {
    throw new Error(`端口 ${PORT} 已被占用，请停止占用进程或设置 SETTINGS_UI_PORT`);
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
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "nebula-settings-ui-data-"));
  const logFd = fs.openSync(SERVER_LOG, "w");
  log(`[server] 启动 ${SERVER_BIN} -port ${PORT} -data-dir ${dataDir}`);
  serverProc = spawn(SERVER_BIN, ["-port", String(PORT), "-data-dir", dataDir], {
    cwd: ROOT,
    env: { ...process.env, SESSION_RECORDING: "true", NEBULA_AUTH_DISABLED: "1" },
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
  const file = path.join(SHOTS_DIR, filename);
  await page.screenshot({ path: file, animations: "disabled", timeout: 30000, caret: "hide" });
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

/** 设置 input[type=range] / input[type=color] 的值并触发 React onChange */
async function setNativeInput(page, testid, value) {
  await page.evaluate(
    ({ testid, value }) => {
      const el = document.querySelector(`[data-testid="${testid}"]`);
      if (!el) throw new Error(`未找到 ${testid}`);
      const proto = el instanceof HTMLInputElement ? HTMLInputElement.prototype : null;
      const setter = proto ? Object.getOwnPropertyDescriptor(proto, "value").set : null;
      if (setter) setter.call(el, String(value));
      else el.value = String(value);
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
    },
    { testid, value },
  );
  await page.waitForTimeout(120);
}

async function terminalState(page) {
  return page.evaluate(() => {
    const pane = Array.from(document.querySelectorAll('[data-testid^="terminal-pane-"]')).find((p) => p.getAttribute("data-active") === "true") || document.querySelector('[data-testid^="terminal-pane-"]');
    if (!pane) return null;
    const shell = pane.querySelector('[data-testid^="terminal-shell-"]');
    const host = pane.querySelector('[data-testid^="terminal-container-"]');
    const term = host?.__nebulaTerm || pane.querySelector("[__nebulaTerm]")?.__nebulaTerm;
    const screen = pane.querySelector(".xterm-screen");
    const screenRect = screen ? screen.getBoundingClientRect() : null;
    const shellStyle = shell ? getComputedStyle(shell) : null;
    const hostStyle = host ? getComputedStyle(host) : null;
    return {
      shellBg: shellStyle ? shellStyle.backgroundColor : null,
      shellBorder: shellStyle ? shellStyle.borderTopColor : null,
      hostBg: hostStyle ? hostStyle.backgroundColor : null,
      themeAttr: shell ? shell.getAttribute("data-terminal-theme") : null,
      screenW: screenRect ? Math.round(screenRect.width) : 0,
      screenH: screenRect ? Math.round(screenRect.height) : 0,
      cols: term?.cols,
      rows: term?.rows,
      fontSize: term?.options?.fontSize,
      fontFamily: term?.options?.fontFamily,
      lineHeight: term?.options?.lineHeight,
      fontWeight: term?.options?.fontWeight,
      cursorStyle: term?.options?.cursorStyle,
      cursorBlink: term?.options?.cursorBlink,
      scrollback: term?.options?.scrollback,
      themeBg: term?.options?.theme?.background,
    };
  });
}

async function waitTerminalReady(page, timeout = 25000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const state = await page.evaluate(() => {
      const pane = Array.from(document.querySelectorAll('[data-testid^="terminal-pane-"]')).find((p) => p.getAttribute("data-active") === "true");
      if (!pane) return { ok: false, reason: "no-pane" };
      const disconnected = pane.querySelector('[data-testid="terminal-disconnected"]');
      const error = pane.querySelector('[data-testid="terminal-error"]');
      const connecting = pane.querySelector('[data-testid="terminal-connecting"]');
      const live = pane.querySelector('[data-testid="terminal-live-buffer"]');
      const text = live ? live.textContent || "" : "";
      return {
        ok: !disconnected && !error && !connecting && text.length > 0,
        error: Boolean(error),
        hasPrompt: /[$#]\s*$/.test(text.trimEnd()) || text.includes("$ "),
      };
    });
    if (state.error) throw new Error("终端连接失败");
    if (state.ok && state.hasPrompt) return;
    await sleep(250);
  }
  throw new Error("终端在超时时间内未就绪");
}

async function focusTerminal(page) {
  const pane = page.locator('[data-testid^="terminal-pane-"][data-active="true"]').first();
  const screen = pane.locator(".xterm-screen").first();
  if ((await screen.count()) > 0) {
    try {
      await screen.click({ position: { x: 80, y: 80 }, timeout: 4000 });
    } catch {
      await pane.locator(".xterm-helper-textarea").first().focus();
    }
  }
  await page.waitForTimeout(200);
}

async function ensureMainHost(page) {
  const key = fs.readFileSync(path.join(os.homedir(), ".ssh", "id_ed25519"), "utf8");
  const created = await apiJson(page, "/api/hosts", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      name: "外观设置测试主机",
      host: "127.0.0.1",
      port: 22,
      username: "ubuntu",
      authType: "privateKey",
      privateKey: key,
      group: "测试环境",
      notes: "自动化 UI 校验用本地 SSH 测试主机（终端外观设置）",
    }),
  });
  assert(created.status === 201 && created.data?.host?.id, `创建测试主机失败：${created.status} ${JSON.stringify(created.data)}`);
  return created.data.host;
}

async function openTerminalForHost(page, hostId) {
  await page.locator('[data-testid="nav-terminal"]').first().click();
  await page.waitForTimeout(300);
  const item = page.locator(`[data-testid="host-item-${hostId}"]`).first();
  if ((await item.count()) > 0) {
    await item.scrollIntoViewIfNeeded().catch(() => {});
    await item.hover().catch(() => {});
    await page.waitForTimeout(150);
    const connectBtn = page.locator(`[data-testid="host-item-connect-${hostId}"]`).first();
    if ((await connectBtn.count()) > 0) {
      await connectBtn.click({ force: true });
    } else if ((await item.count()) > 0) {
      await item.click();
    }
  }
  // 兜底：空状态快捷连接
  const quick = page.locator('[data-testid="empty-quick-connect"]').first();
  if ((await quick.count()) > 0 && (await quick.isVisible().catch(() => false))) {
    await quick.click();
    await page.locator(`[data-testid="new-tab-host-${hostId}"]`).first().click();
  }
  await page.locator('[data-testid="terminal-workspace"][data-empty="false"]').waitFor({ state: "visible", timeout: 12000 });
  await page.waitForSelector('[data-testid^="terminal-container-"]', { timeout: 12000 });
  await waitTerminalReady(page, 25000);
}

async function panelVisible(page) {
  return (await page.locator('[data-testid="terminal-settings-panel"]').count()) > 0;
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

    await page.goto(BASE + "/", { waitUntil: "domcontentloaded" });
    await page.waitForSelector('[data-testid="shell-root"]', { timeout: 20000 });
    await page.waitForTimeout(800);

    /* 准备测试主机并打开终端 */
    const host = await ensureMainHost(page);
    // 主机是通过 API 新建的，刷新页面让侧栏主机列表加载到它
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.waitForSelector('[data-testid="shell-root"]', { timeout: 20000 });
    await page.waitForTimeout(900);
    // 等待外观设置首次从 /api/settings 加载完成（避免默认值覆盖后续操作）
    await page.waitForTimeout(500);

    await check("顶栏全局入口 btn-open-terminal-settings 可见且带 aria-label/title", async () => {
      const btn = page.locator('[data-testid="btn-open-terminal-settings"]').first();
      await btn.waitFor({ state: "visible", timeout: 8000 });
      const aria = await btn.getAttribute("aria-label");
      const title = await btn.getAttribute("title");
      assert(aria && /外观/.test(aria), `aria-label=${aria}`);
      assert(title && /外观/.test(title), `title=${title}`);
      return `aria-label=${aria} · title=${title}`;
    });

    await check("打开终端并输出彩色文本（printf / ls --color）", async () => {
      await openTerminalForHost(page, host.id);
      await focusTerminal(page);
      await page.keyboard.type("printf '\\033[32m绿色\\033[0m \\033[31m红色\\033[0m \\033[33m黄色\\033[0m \\033[36m青色\\033[0m\\n'", { delay: 4 });
      await page.keyboard.press("Enter");
      await page.waitForTimeout(500);
      await page.keyboard.type("ls --color=always /home/ubuntu | head -n 6", { delay: 4 });
      await page.keyboard.press("Enter");
      await page.waitForTimeout(600);
      // 用普通 echo 输出包含颜色样式的常见命令，确保缓冲区有内容
      const buf = await page.locator('[data-testid="terminal-live-buffer"]').first().innerText();
      assert(buf.includes("绿色") && buf.includes("红色"), "彩色输出未出现在终端缓冲区");
      return "终端已连接并输出彩色文本";
    });
    await page.waitForTimeout(500);

    /* 1. 打开面板 */
    await check("点击 btn-term-appearance 打开设置面板", async () => {
      const btn = page.locator('[data-testid="btn-term-appearance"]:visible').first();
      await btn.waitFor({ state: "visible", timeout: 8000 });
      const title = await btn.getAttribute("title");
      const aria = await btn.getAttribute("aria-label");
      assert(title === "终端外观设置", `tooltip/title=${title}`);
      assert(aria === "终端外观设置", `aria-label=${aria}`);
      await btn.click();
      await page.locator('[data-testid="terminal-settings-panel"]').waitFor({ state: "visible", timeout: 6000 });
      const txt = await page.locator('[data-testid="terminal-settings-panel"]').innerText();
      for (const kw of ["配色主题", "字体", "字号", "行高", "光标", "自定义颜色"]) {
        assert(txt.includes(kw), `面板缺少分区「${kw}」`);
      }
      for (const id of ["theme-card-nebula", "theme-card-matrix", "theme-card-dracula", "theme-card-one-dark", "theme-card-solarized-dark", "theme-card-tokyo-night", "theme-card-gruvbox-dark", "theme-card-light", "select-terminal-font", "input-terminal-font-size", "input-terminal-line-height", "btn-cursor-block", "btn-cursor-underline", "btn-cursor-bar", "switch-cursor-blink", "btn-terminal-settings-reset", "btn-terminal-settings-close"]) {
        assert((await page.locator(`[data-testid="${id}"]`).count()) > 0, `缺少 data-testid=${id}`);
      }
      const active = await page.locator('[data-testid="theme-card-nebula"]').getAttribute("data-active");
      assert(active === "true", `默认应选中 nebula，当前 data-active=${active}`);
      return "面板分区与全部 data-testid 齐备，默认选中 nebula";
    });
    await page.waitForTimeout(400);
    await shot(page, "01-panel-open");

    /* 2. 主题切换 */
    let matrixState = null;
    await check("切换主题为 matrix（终端背景变绿黑）", async () => {
      const before = await terminalState(page);
      assert(before, "未找到终端状态");
      assert(before.shellBg === "rgb(5, 9, 20)", `初始背景不符：${before.shellBg}`);
      await page.locator('[data-testid="theme-card-matrix"]').click();
      await page.waitForTimeout(450);
      const after = await terminalState(page);
      matrixState = after;
      assert(after.themeAttr === "matrix", `主题属性=${after.themeAttr}`);
      assert(after.shellBg === "rgb(2, 10, 4)", `matrix 容器背景=${after.shellBg}（期望 rgb(2, 10, 4)）`);
      assert(after.hostBg === "rgb(2, 10, 4)", `matrix 终端背景=${after.hostBg}`);
      assert(after.themeBg === "#020a04", `xterm theme.background=${after.themeBg}`);
      const active = await page.locator('[data-testid="theme-card-matrix"]').getAttribute("data-active");
      assert(active === "true", "matrix 卡片未高亮");
      return `容器背景 ${before.shellBg} → ${after.shellBg} · xterm theme=${after.themeBg}`;
    });
    await page.waitForTimeout(300);
    await shot(page, "02-theme-matrix");

    await check("切换主题为 light（浅色终端）并截图", async () => {
      await page.locator('[data-testid="theme-card-light"]').click();
      await page.waitForTimeout(450);
      const s = await terminalState(page);
      assert(s.themeAttr === "light", `主题属性=${s.themeAttr}`);
      assert(s.shellBg === "rgb(247, 248, 250)", `light 容器背景=${s.shellBg}`);
      assert(s.themeBg === "#f7f8fa", `xterm theme.background=${s.themeBg}`);
      await shot(page, "02b-theme-light");
      return `容器背景 ${s.shellBg} · xterm theme=${s.themeBg}`;
    });

    /* 3. 字号 */
    let beforeFontSize = null;
    await check("字号 14 → 20：终端实时放大并重新 fit", async () => {
      beforeFontSize = await terminalState(page);
      assert(beforeFontSize.fontSize === 14, `初始字号=${beforeFontSize.fontSize}`);
      await setNativeInput(page, "input-terminal-font-size", 20);
      await page.waitForTimeout(500);
      const after = await terminalState(page);
      assert(after.fontSize === 20, `xterm options.fontSize=${after.fontSize}`);
      assert((await page.locator('[data-testid="terminal-font-size-value"]').innerText()).includes("20"), "面板数值未显示 20 px");
      assert(after.screenH > beforeFontSize.screenH || after.rows < beforeFontSize.rows, `字号变化未影响字符网格（screenH ${beforeFontSize.screenH} → ${after.screenH}, rows ${beforeFontSize.rows} → ${after.rows}）`);
      return `fontSize ${beforeFontSize.fontSize} → ${after.fontSize} · screenH ${beforeFontSize.screenH} → ${after.screenH} · rows ${beforeFontSize.rows} → ${after.rows}`;
    });
    await page.waitForTimeout(300);
    await shot(page, "03-font-size-20");

    /* 4. 字体 */
    await check("切换字体为 Fira Code（fontFamily 实时变化）", async () => {
      const before = await terminalState(page);
      await page.locator('[data-testid="select-terminal-font"]').selectOption("fira-code");
      await page.waitForTimeout(450);
      const after = await terminalState(page);
      assert(after.fontFamily && after.fontFamily.includes("Fira Code"), `fontFamily=${after.fontFamily}`);
      assert(after.fontFamily !== before.fontFamily, "fontFamily 未变化");
      const previewFont = await page.locator('[data-testid="terminal-font-preview"] > div').first().evaluate((el) => getComputedStyle(el).fontFamily);
      assert(/Fira Code/.test(previewFont), `预览字体=${previewFont}`);
      return `fontFamily 已更新为 ${after.fontFamily.slice(0, 48)}…`;
    });
    await page.waitForTimeout(300);
    await shot(page, "04-font-changed");

    /* 5. 光标 */
    await check("光标样式切换为 block 并关闭闪烁", async () => {
      await page.locator('[data-testid="btn-cursor-block"]').click();
      await page.waitForTimeout(200);
      const sw = page.locator('[data-testid="switch-cursor-blink"]');
      assert((await sw.getAttribute("data-state")) === "checked", "初始闪烁应为开");
      await sw.click();
      await page.waitForTimeout(350);
      const s = await terminalState(page);
      assert(s.cursorStyle === "block", `xterm cursorStyle=${s.cursorStyle}`);
      assert(s.cursorBlink === false, `xterm cursorBlink=${s.cursorBlink}`);
      assert((await sw.getAttribute("data-state")) === "unchecked", "闪烁开关未关闭");
      assert((await page.locator('[data-testid="btn-cursor-block"]').getAttribute("aria-pressed")) === "true", "块状按钮未选中");
      return `cursorStyle=${s.cursorStyle} · cursorBlink=${s.cursorBlink}`;
    });
    await page.waitForTimeout(200);
    await shot(page, "05-cursor");

    /* 6. 自定义颜色 */
    await check("自定义背景色 #102030：自动切到自定义主题并生效", async () => {
      await page.locator('[data-testid="btn-toggle-custom-colors"]').click();
      await page.waitForTimeout(250);
      for (const id of ["color-terminal-bg", "color-terminal-fg", "color-terminal-cursor", "color-terminal-selection"]) {
        await page.locator(`[data-testid="${id}"]`).waitFor({ state: "visible", timeout: 4000 });
      }
      await setNativeInput(page, "color-terminal-bg", "#102030");
      await page.waitForTimeout(500);
      const s = await terminalState(page);
      assert(s.themeAttr === "custom", `主题属性=${s.themeAttr}`);
      assert(s.shellBg === "rgb(16, 32, 48)", `容器背景=${s.shellBg}`);
      assert(s.themeBg === "#102030", `xterm theme.background=${s.themeBg}`);
      assert((await page.locator('[data-testid="theme-card-custom"]').getAttribute("data-active")) === "true", "自定义卡片未高亮");
      return `theme=custom · shellBg=${s.shellBg} · xterm theme=${s.themeBg}`;
    });
    await page.waitForTimeout(300);
    await shot(page, "06-custom-color");

    /* 7. 关闭、清缓存、刷新、重新打开终端 */
    await check("关闭面板后自动保存到服务器（GET /api/settings 验证）", async () => {
      await page.locator('[data-testid="btn-terminal-settings-close"]').click();
      await page.locator('[data-testid="terminal-settings-panel"]').waitFor({ state: "hidden", timeout: 5000 });
      await page.waitForTimeout(600);
      const res = await apiJson(page, "/api/settings");
      const t = res.data?.settings?.terminal;
      assert(t, `服务器未保存 terminal：${JSON.stringify(res.data)}`);
      assert(t.theme === "custom" && t.fontSize === 20 && t.cursorStyle === "block" && t.cursorBlink === false, `服务器 terminal=${JSON.stringify(t)}`);
      assert(t.fontFamily === "fira-code", `服务器 fontFamily=${t.fontFamily}`);
      assert(t.customColors?.background === "#102030", `服务器 customColors=${JSON.stringify(t.customColors)}`);
      return `theme=${t.theme} fontSize=${t.fontSize} font=${t.fontFamily} cursor=${t.cursorStyle}/${t.cursorBlink} bg=${t.customColors.background}`;
    });

    await check("刷新页面并重新打开终端：设置从服务器读回并生效", async () => {
      // 清除 localStorage 备份，确保从服务器读取
      await page.evaluate(() => {
        try {
          localStorage.removeItem("nebula:terminal-appearance:v1");
        } catch {
          /* ignore */
        }
      });
      await page.reload({ waitUntil: "domcontentloaded" });
      await page.waitForSelector('[data-testid="shell-root"]', { timeout: 20000 });
      await page.waitForTimeout(900);
      await openTerminalForHost(page, host.id);
      // 等外观从服务器加载并应用到 xterm
      const deadline = Date.now() + 8000;
      let s = null;
      while (Date.now() < deadline) {
        s = await terminalState(page);
        if (s && s.themeBg === "#102030" && s.fontSize === 20 && s.cursorStyle === "block" && s.cursorBlink === false) break;
        await sleep(250);
      }
      assert(s, "未找到终端状态");
      assert(s.themeAttr === "custom", `刷新后主题=${s.themeAttr}`);
      assert(s.shellBg === "rgb(16, 32, 48)", `刷新后容器背景=${s.shellBg}`);
      assert(s.fontSize === 20, `刷新后字号=${s.fontSize}`);
      assert(s.cursorStyle === "block" && s.cursorBlink === false, `刷新后光标=${s.cursorStyle}/${s.cursorBlink}`);
      assert(s.fontFamily && s.fontFamily.includes("Fira Code"), `刷新后字体=${s.fontFamily}`);
      assert(!(await panelVisible(page)), "刷新前面板应已关闭");
      // 再开面板确认 UI 状态也同步
      await page.locator('[data-testid="btn-term-appearance"]:visible').first().click();
      await page.locator('[data-testid="terminal-settings-panel"]').waitFor({ state: "visible", timeout: 5000 });
      await page.waitForTimeout(350);
      assert((await page.locator('[data-testid="theme-card-custom"]').getAttribute("data-active")) === "true", "刷新后面板未选中自定义主题");
      assert((await page.locator('[data-testid="input-terminal-font-size"]').inputValue()) === "20", "刷新后字号滑块未回显 20");
      assert((await page.locator('[data-testid="select-terminal-font"]').inputValue()) === "fira-code", "刷新后字体下拉未回显 fira-code");
      await page.locator('[data-testid="btn-terminal-settings-close"]').click();
      await page.locator('[data-testid="terminal-settings-panel"]').waitFor({ state: "hidden", timeout: 5000 });
      await page.waitForTimeout(300);
      return `theme=${s.themeAttr} fontSize=${s.fontSize} bg=${s.themeBg} cursor=${s.cursorStyle}/${s.cursorBlink}`;
    });
    await page.waitForTimeout(300);
    await shot(page, "07-after-reload");

    /* 8. 快捷键缩放 */
    await check("终端内 Ctrl+= / Ctrl+- / Ctrl+0 快捷键缩放字号并保存", async () => {
      await focusTerminal(page);
      const start = await terminalState(page);
      await page.keyboard.press("Control+=");
      await page.waitForTimeout(200);
      const plus = await terminalState(page);
      assert(plus.fontSize === start.fontSize + 1, `Ctrl+= 后字号=${plus.fontSize}（期望 ${start.fontSize + 1}）`);
      await page.keyboard.press("Control+-");
      await page.waitForTimeout(200);
      const minus = await terminalState(page);
      assert(minus.fontSize === start.fontSize, `Ctrl+- 后字号=${minus.fontSize}（期望 ${start.fontSize}）`);
      await page.keyboard.press("Control+0");
      await page.waitForTimeout(200);
      const zero = await terminalState(page);
      assert(zero.fontSize === 14, `Ctrl+0 后字号=${zero.fontSize}（期望 14）`);
      await page.waitForTimeout(650);
      const res = await apiJson(page, "/api/settings");
      assert(res.data?.settings?.terminal?.fontSize === 14, `快捷键缩放未保存：fontSize=${res.data?.settings?.terminal?.fontSize}`);
      return `Ctrl+= ${start.fontSize}→${plus.fontSize} · Ctrl+- →${minus.fontSize} · Ctrl+0 →${zero.fontSize}（已保存）`;
    });

    /* 9. 恢复默认 */
    await check("恢复默认：重置为 nebula / 14px / bar 光标闪烁并保存", async () => {
      await page.locator('[data-testid="btn-term-appearance"]:visible').first().click();
      await page.locator('[data-testid="terminal-settings-panel"]').waitFor({ state: "visible", timeout: 5000 });
      await page.waitForTimeout(300);
      await page.locator('[data-testid="btn-terminal-settings-reset"]').click();
      await page.waitForTimeout(600);
      const s = await terminalState(page);
      assert(s.themeAttr === "nebula", `重置后主题=${s.themeAttr}`);
      assert(s.shellBg === "rgb(5, 9, 20)", `重置后容器背景=${s.shellBg}`);
      assert(s.fontSize === 14, `重置后字号=${s.fontSize}`);
      assert(s.cursorStyle === "bar" && s.cursorBlink === true, `重置后光标=${s.cursorStyle}/${s.cursorBlink}`);
      assert(s.fontFamily && s.fontFamily.includes("JetBrains Mono"), `重置后字体=${s.fontFamily}`);
      assert(s.lineHeight === 1.25, `重置后行高=${s.lineHeight}`);
      assert(s.themeBg === "#050914", `重置后 xterm theme=${s.themeBg}`);
      assert((await page.locator('[data-testid="theme-card-nebula"]').getAttribute("data-active")) === "true", "重置后未选中 nebula 卡片");
      assert((await page.locator('[data-testid="input-terminal-font-size"]').inputValue()) === "14", "重置后字号滑块未回到 14");
      await page.waitForTimeout(500);
      const res = await apiJson(page, "/api/settings");
      const t = res.data?.settings?.terminal;
      assert(t && t.theme === "nebula" && t.fontSize === 14 && t.cursorStyle === "bar" && t.cursorBlink === true, `服务器重置结果=${JSON.stringify(t)}`);
      return `theme=${s.themeAttr} fontSize=${s.fontSize} cursor=${s.cursorStyle}/${s.cursorBlink} bg=${s.themeBg}`;
    });
    await page.waitForTimeout(300);
    await shot(page, "08-reset");

    /* 10. 关闭方式：Esc + 顶栏入口 */
    await check("Esc 关闭面板；顶栏全局入口 btn-open-terminal-settings 可重新打开", async () => {
      await page.keyboard.press("Escape");
      await page.waitForTimeout(300);
      assert(!(await panelVisible(page)), "Esc 未关闭面板");
      await page.locator('[data-testid="btn-open-terminal-settings"]').first().click();
      await page.locator('[data-testid="terminal-settings-panel"]').waitFor({ state: "visible", timeout: 5000 });
      // 焦点管理：打开后焦点位于面板内
      const inPanel = await page.evaluate(() => {
        const panel = document.querySelector('[data-testid="terminal-settings-panel"]');
        return Boolean(panel && document.activeElement && panel.contains(document.activeElement));
      });
      assert(inPanel, "打开后焦点未进入面板");
      return "Esc 可关闭；顶栏按钮可打开；焦点进入面板";
    });

    /* 11. 窄屏 390×844 */
    await check("窄屏 390×844：面板自适应且无横向溢出", async () => {
      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForTimeout(600);
      const panel = page.locator('[data-testid="terminal-settings-panel"]');
      await panel.waitFor({ state: "visible", timeout: 5000 });
      const info = await page.evaluate(() => {
        const panel = document.querySelector('[data-testid="terminal-settings-panel"]');
        const r = panel ? panel.getBoundingClientRect() : null;
        const scroller = panel ? panel.querySelector(".overflow-y-auto") : null;
        const doc = document.documentElement;
        const body = document.body;
        return {
          innerWidth: window.innerWidth,
          innerHeight: window.innerHeight,
          panel: r ? { left: Math.round(r.left), right: Math.round(r.right), top: Math.round(r.top), bottom: Math.round(r.bottom), width: Math.round(r.width), height: Math.round(r.height) } : null,
          panelScrollOverflow: panel ? panel.scrollWidth - panel.clientWidth : 0,
          bodyScrollOverflow: Math.max(doc.scrollWidth, body ? body.scrollWidth : 0) - window.innerWidth,
          scrollable: scroller ? scroller.scrollHeight > scroller.clientHeight : false,
        };
      });
      assert(info.panel, "未找到面板");
      assert(info.panel.left >= -1 && info.panel.right <= info.innerWidth + 1, `面板超出视口：${JSON.stringify(info.panel)}`);
      assert(info.panelScrollOverflow <= 2, `面板横向溢出 ${info.panelScrollOverflow}px`);
      assert(info.bodyScrollOverflow <= 2, `页面横向溢出 ${info.bodyScrollOverflow}px`);
      assert(info.scrollable, "窄屏面板内容应可纵向滚动");
      return `面板 ${info.panel.width}×${info.panel.height} @ (${info.panel.left},${info.panel.top}) · 内容可纵向滚动`;
    });
    await page.waitForTimeout(300);
    await shot(page, "09-mobile");
  } catch (err) {
    console.error("\n[verify-settings-ui] 运行中断：", err);
    fail("脚本运行", err instanceof Error ? err.message : String(err));
    exitCode = 1;
  } finally {
    if (context) await context.close().catch(() => {});
    if (browser) await browser.close().catch(() => {});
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
    screenshots,
    consoleErrors,
    pageErrors,
    failedRequests,
  };
  fs.writeFileSync(REPORT_PATH, JSON.stringify(report, null, 2));
  log("\n════════════════════════════════════════════");
  log(`  终端外观设置 UI 校验汇总：PASS ${passed} / FAIL ${failed} / 共 ${results.length}，截图 ${screenshots.length} 张`);
  log(`  截图目录：${path.relative(ROOT, SHOTS_DIR)}/`);
  if (failed > 0) {
    for (const r of results.filter((x) => x.status === "failed")) log(`   - ${r.name}: ${r.detail}`);
  }
  log("════════════════════════════════════════════\n");
  process.exit(exitCode);
}

main();
