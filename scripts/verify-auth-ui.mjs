#!/usr/bin/env node
/**
 * NEBULA Console — 登录鉴权真实浏览器（Playwright + Chromium）验收脚本
 *
 * 流程（开启鉴权模式）：
 *   1. 打开 `/` → 显示登录页（不出现主界面）→ 截图 01-login.png
 *   2. 错误密码 → 错误提示 → 02-login-error.png；正确登录 → 仪表盘 → 03-logged-in.png
 *   3. 账户菜单 → 04-account-menu.png；修改密码对话框 → 05-change-password.png → 修改成功
 *      创建 API Token → 一次性明文显示 + 复制 → 06-api-tokens.png
 *      活跃会话 → 07-sessions.png
 *   4. 刷新页面仍保持登录；退出登录 → 登录页；旧密码失效/新密码可登录 → 08-logged-out.png
 *   5. 窄屏 390×844 登录页 → 09-mobile-login.png
 *   6. 断言无 pageerror / 无非预期 4xx/5xx；清理进程与临时数据
 *
 * 用法：node scripts/verify-auth-ui.mjs [--skip-build] [--headed]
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
const SHOTS_DIR = path.join(ROOT, "docs", "screenshots", "auth");
const REPORT_PATH = path.join(SHOTS_DIR, "report.json");
const SERVER_BIN = "/tmp/nebula-auth-ui-verify";
const SERVER_LOG = "/tmp/nebula-auth-ui-verify-server.log";
const PORT = Number(process.env.AUTH_UI_PORT || 3171);
const BASE = `http://127.0.0.1:${PORT}`;
const INITIAL_PASSWORD = "TestPass#2026";
const NEW_PASSWORD = "NewPass#2026";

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

/* ------------------------------ 进程工具 ------------------------------ */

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
let logFd = null;

async function startServer() {
  if (await isPortOpen(PORT)) {
    throw new Error(`端口 ${PORT} 已被占用，请停止占用进程或设置 AUTH_UI_PORT`);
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
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "nebula-auth-ui-data-"));
  logFd = fs.openSync(SERVER_LOG, "w");
  log(`[server] 启动 ${SERVER_BIN} -port ${PORT} -data-dir ${dataDir}（开启鉴权）`);
  const env = {
    ...process.env,
    SESSION_RECORDING: "true",
    NEBULA_AUTH_PASSWORD: INITIAL_PASSWORD,
  };
  delete env.NEBULA_AUTH_DISABLED;
  serverProc = spawn(SERVER_BIN, ["-port", String(PORT), "-data-dir", dataDir], {
    cwd: ROOT,
    env,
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
      }, 2500);
      proc.once("exit", () => {
        clearTimeout(t);
        resolve();
      });
    });
    log("[server] 已停止服务");
  }
  if (logFd !== null) {
    try {
      fs.closeSync(logFd);
    } catch {
      /* ignore */
    }
    logFd = null;
  }
}

/* ------------------------------ 页面辅助 ------------------------------ */

function attachPageListeners(page, tag = "main") {
  page.on("console", (msg) => {
    if (msg.type() !== "error") return;
    if (expectedErrorDepth > 0) return;
    consoleErrors.push({ tag, text: msg.text(), ts: new Date().toISOString() });
  });
  page.on("pageerror", (err) => {
    pageErrors.push({ tag, text: err?.stack || String(err), ts: new Date().toISOString() });
  });
  page.on("requestfailed", (req) => {
    const failure = req.failure()?.errorText || "";
    if (failure.includes("ERR_ABORTED")) return;
    if (expectedErrorDepth > 0) return;
    failedRequests.push({ tag, url: req.url(), method: req.method(), failure });
  });
  page.on("response", (res) => {
    if (res.status() < 400) return;
    if (expectedErrorDepth > 0) return;
    failedRequests.push({ tag, url: res.url(), method: res.request().method(), status: res.status() });
  });
}

async function shot(page, name) {
  const filename = `${name}.png`;
  const file = path.join(SHOTS_DIR, filename);
  await page.screenshot({ path: file, animations: "disabled", timeout: 30000, caret: "hide" });
  screenshots.push(filename);
  return filename;
}

async function fillLogin(page, username, password) {
  const u = page.locator('[data-testid="input-login-username"]').first();
  const p = page.locator('[data-testid="input-login-password"]').first();
  await u.waitFor({ state: "visible", timeout: 10000 });
  if ((await u.inputValue()) !== username) await u.fill(username);
  await p.fill(password);
}

async function waitLoggedIn(page) {
  await page.waitForSelector('[data-testid="shell-root"]', { timeout: 20000 });
  // 登录后的首页为「功能大全」Hub（view-hub）
  await page.waitForSelector('[data-testid="view-hub"]', { timeout: 20000 }).catch(() => {});
  await page.waitForTimeout(700);
}

async function openAccountMenu(page) {
  const btn = page.locator('[data-testid="btn-account-menu"]').first();
  await btn.waitFor({ state: "visible", timeout: 10000 });
  await btn.click();
  await page.locator('[data-testid="account-menu-content"]').waitFor({ state: "visible", timeout: 6000 });
  await page.waitForTimeout(200);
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
  let mobileContext = null;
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

    /* ---------- 1. 登录页 ---------- */
    await page.goto(BASE + "/", { waitUntil: "domcontentloaded" });

    await check("打开 / 显示登录页，不渲染主界面", async () => {
      await page.locator('[data-testid="login-screen"]').waitFor({ state: "visible", timeout: 15000 });
      assert((await page.locator('[data-testid="shell-root"]').count()) === 0, "登录前不应渲染 shell-root");
      assert((await page.locator('[data-testid="input-login-username"]').count()) === 1, "缺少用户名输入框");
      assert((await page.locator('[data-testid="input-login-password"]').count()) === 1, "缺少密码输入框");
      assert((await page.locator('[data-testid="btn-login-submit"]').count()) === 1, "缺少登录按钮");
      const txt = await page.locator('[data-testid="login-screen"]').innerText();
      assert(/NEBULA/.test(txt), "登录页缺少 NEBULA 品牌");
      return "登录页可见，主界面未挂载";
    });
    await page.waitForTimeout(400);
    await shot(page, "01-login");

    /* ---------- 2. 错误密码 / 正确登录 ---------- */
    await check("错误密码显示错误提示（login-error）", async () => {
      await fillLogin(page, "admin", "WrongPass#000");
      await withExpectedError(async () => {
        await page.locator('[data-testid="btn-login-submit"]').click();
        await page.locator('[data-testid="login-error"]').waitFor({ state: "visible", timeout: 10000 });
      });
      const msg = await page.locator('[data-testid="login-error"]').innerText();
      assert(/用户名或密码错误|尝试次数过多/.test(msg), `error=${msg}`);
      assert((await page.locator('[data-testid="shell-root"]').count()) === 0, "错误密码后仍不应渲染主界面");
      return msg.trim();
    });
    await page.waitForTimeout(300);
    await shot(page, "02-login-error");

    await check("正确密码登录进入功能大全首页（回车提交）", async () => {
      await fillLogin(page, "admin", INITIAL_PASSWORD);
      await page.locator('[data-testid="input-login-password"]').press("Enter");
      await waitLoggedIn(page);
      assert((await page.locator('[data-testid="login-screen"]').count()) === 0, "登录后仍显示登录页");
      assert((await page.locator('[data-testid="view-hub"]').count()) > 0, "未渲染功能大全首页视图（view-hub）");
      const cookie = (await context.cookies()).find((c) => c.name === "nebula_session");
      assert(cookie && cookie.httpOnly, "Cookie 应存在且为 HttpOnly");
      assert(cookie.sameSite === "Lax", `SameSite=${cookie.sameSite}`);
      return "已进入功能大全首页（view-hub），Cookie httpOnly/SameSite=Lax";
    });
    await page.waitForTimeout(600);
    await shot(page, "03-logged-in");

    /* ---------- 3. 账户菜单 / 修改密码 / Token / 会话 ---------- */
    await check("顶栏账户菜单 btn-account-menu 可见并展开", async () => {
      const btn = page.locator('[data-testid="btn-account-menu"]').first();
      await btn.waitFor({ state: "visible", timeout: 8000 });
      const txt = await btn.innerText();
      assert(/admin/.test(txt), `账户按钮未显示 admin: ${txt}`);
      await openAccountMenu(page);
      const content = await page.locator('[data-testid="account-menu-content"]').innerText();
      for (const kw of ["修改密码", "活跃会话", "API 令牌", "退出登录"]) {
        assert(content.includes(kw), `账户菜单缺少「${kw}」`);
      }
      return "含修改密码 / 活跃会话 / API 令牌 / 退出登录";
    });
    await page.waitForTimeout(250);
    await shot(page, "04-account-menu");

    await check("修改密码对话框（校验 + 修改成功）", async () => {
      await page.locator('[data-testid="account-menu-change-password"]').click();
      await page.locator('[data-testid="change-password-dialog"]').waitFor({ state: "visible", timeout: 6000 });
      for (const id of ["auth-current-password", "auth-new-password", "auth-confirm-password", "btn-auth-change-password"]) {
        assert((await page.locator(`[data-testid="${id}"]`).count()) > 0, `缺少 data-testid=${id}`);
      }
      // 弱密码校验
      await page.locator('[data-testid="auth-current-password"]').fill(INITIAL_PASSWORD);
      await page.locator('[data-testid="auth-new-password"]').fill("short");
      await page.locator('[data-testid="auth-confirm-password"]').fill("short");
      await page.locator('[data-testid="btn-auth-change-password"]').click();
      await page.locator('[data-testid="auth-change-password-error"]').waitFor({ state: "visible", timeout: 5000 });
      // 填正确的新密码
      await page.locator('[data-testid="auth-new-password"]').fill(NEW_PASSWORD);
      await page.locator('[data-testid="auth-confirm-password"]').fill(NEW_PASSWORD);
      return "弱密码校验提示正常";
    });
    await page.waitForTimeout(250);
    await shot(page, "05-change-password");
    await check("提交修改密码成功并关闭对话框", async () => {
      await page.locator('[data-testid="btn-auth-change-password"]').click();
      await page.locator('[data-testid="change-password-dialog"]').waitFor({ state: "detached", timeout: 10000 });
      return "对话框已关闭";
    });

    let createdToken = null;
    await check("API 令牌：创建并一次性显示明文 + 复制", async () => {
      await openAccountMenu(page);
      await page.locator('[data-testid="account-menu-tokens"]').click();
      await page.locator('[data-testid="api-tokens-dialog"]').waitFor({ state: "visible", timeout: 6000 });
      await page.locator('[data-testid="input-token-name"]').fill("ui-verify-token");
      await page.locator('[data-testid="select-token-expiry"]').selectOption("30");
      await page.locator('[data-testid="btn-token-create"]').click();
      await page.locator('[data-testid="token-created-panel"]').waitFor({ state: "visible", timeout: 10000 });
      createdToken = (await page.locator('[data-testid="token-created-value"]').innerText()).trim();
      assert(createdToken.startsWith("nb_") && createdToken.length > 40, `token 格式异常: ${createdToken}`);
      await page.locator('[data-testid="btn-token-copy"]').click();
      await page.waitForTimeout(300);
      const copied = await page.evaluate(() => navigator.clipboard.readText().catch(() => ""));
      assert(copied === createdToken, "剪贴板内容与 token 不一致");
      assert((await page.locator('[data-testid="token-item"]').count()) >= 1, "令牌列表未显示新令牌");
      const listText = await page.locator('[data-testid="api-tokens-dialog"]').innerText();
      const shown = listText.split(createdToken).length - 1;
      // 明文只应出现在一次性面板中（一次），列表只显示前缀 + 省略号
      assert(shown === 1, `明文 token 出现 ${shown} 次（应仅一次性面板 1 次）`);
      const itemText = await page.locator('[data-testid="token-item"]').first().innerText();
      assert(!itemText.includes(createdToken), "令牌列表泄露了明文 token");
      return `prefix=${createdToken.slice(0, 11)}… 已复制`;
    });
    await page.waitForTimeout(250);
    await shot(page, "06-api-tokens");
    await page.locator('[data-testid="api-tokens-dialog"] button:has-text("关闭")').first().click();
    await page.locator('[data-testid="api-tokens-dialog"]').waitFor({ state: "detached", timeout: 5000 });
    await page.waitForTimeout(200);

    await check("活跃会话对话框列出当前会话", async () => {
      await openAccountMenu(page);
      await page.locator('[data-testid="account-menu-sessions"]').click();
      await page.locator('[data-testid="sessions-dialog"]').waitFor({ state: "visible", timeout: 6000 });
      await page.locator('[data-testid="auth-session-item"]').first().waitFor({ state: "visible", timeout: 8000 });
      const items = await page.locator('[data-testid="auth-session-item"]').count();
      assert(items >= 1, `sessions=${items}`);
      const cur = page.locator('[data-testid="auth-session-item"][data-current="true"]').first();
      assert((await cur.count()) === 1, "未标记当前会话");
      assert((await page.locator('[data-testid="btn-auth-kick-session"]').count()) >= 1, "缺少踢下线按钮");
      return `共 ${items} 个会话，当前会话已标记`;
    });
    await page.waitForTimeout(250);
    await shot(page, "07-sessions");
    await page.locator('[data-testid="sessions-dialog"] button:has-text("关闭")').first().click();
    await page.locator('[data-testid="sessions-dialog"]').waitFor({ state: "detached", timeout: 5000 });
    await page.waitForTimeout(200);

    /* ---------- 4. 刷新保持登录 / 退出登录 ---------- */
    await check("刷新页面仍保持登录（Cookie）", async () => {
      await page.reload({ waitUntil: "domcontentloaded" });
      await page.waitForSelector('[data-testid="shell-root"]', { timeout: 20000 });
      await page.waitForTimeout(500);
      assert((await page.locator('[data-testid="login-screen"]').count()) === 0, "刷新后回到了登录页");
      return "刷新后直接进入控制台";
    });

    await check("退出登录回到登录页；旧密码失效、新密码可登录", async () => {
      await openAccountMenu(page);
      await page.locator('[data-testid="account-menu-logout"]').click();
      await page.locator('[data-testid="login-screen"]').waitFor({ state: "visible", timeout: 10000 });
      assert((await page.locator('[data-testid="shell-root"]').count()) === 0, "退出后仍渲染主界面");
      const cookie = (await context.cookies()).find((c) => c.name === "nebula_session");
      assert(!cookie || !cookie.value, "退出后 Cookie 应已清除");
      // 旧密码失败
      await fillLogin(page, "admin", INITIAL_PASSWORD);
      await withExpectedError(async () => {
        await page.locator('[data-testid="btn-login-submit"]').click();
        await page.locator('[data-testid="login-error"]').waitFor({ state: "visible", timeout: 10000 });
      });
      // 新密码成功
      await fillLogin(page, "admin", NEW_PASSWORD);
      await page.locator('[data-testid="btn-login-submit"]').click();
      await waitLoggedIn(page);
      // 再次退出
      await openAccountMenu(page);
      await page.locator('[data-testid="account-menu-logout"]').click();
      await page.locator('[data-testid="login-screen"]').waitFor({ state: "visible", timeout: 10000 });
      await page.waitForTimeout(500);
      return "旧密码 401，新密码登录成功，退出后 Cookie 清除";
    });
    await page.waitForTimeout(300);
    await shot(page, "08-logged-out");

    /* ---------- 5. 窄屏登录页 ---------- */
    await check("窄屏 390×844 登录页无横向溢出", async () => {
      mobileContext = await browser.newContext({
        viewport: { width: 390, height: 844 },
        deviceScaleFactor: 1,
        locale: "zh-CN",
        isMobile: true,
        hasTouch: true,
      });
      const mp = await mobileContext.newPage();
      mp.setDefaultTimeout(15000);
      attachPageListeners(mp, "mobile");
      await mp.goto(BASE + "/", { waitUntil: "domcontentloaded" });
      await mp.locator('[data-testid="login-screen"]').waitFor({ state: "visible", timeout: 15000 });
      await mp.waitForTimeout(500);
      const overflow = await mp.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      assert(overflow <= 1, `横向溢出 ${overflow}px`);
      const box = await mp.locator('[data-testid="btn-login-submit"]').boundingBox();
      assert(box && box.width > 200 && box.height >= 36, `提交按钮尺寸异常: ${JSON.stringify(box)}`);
      await shot(mp, "09-mobile-login");
      return `scrollWidth-innerWidth=${overflow}px`;
    });

    /* ---------- 6. 全局断言 ---------- */
    await check("无 pageerror", async () => {
      assert(pageErrors.length === 0, `${pageErrors.length} 个 pageerror: ${pageErrors[0]?.text?.slice(0, 200)}`);
    });
    await check("无 console error", async () => {
      assert(consoleErrors.length === 0, `${consoleErrors.length} 个 console error: ${consoleErrors[0]?.text?.slice(0, 200)}`);
    });
    await check("无非预期 4xx/5xx 或失败请求", async () => {
      assert(failedRequests.length === 0, `${failedRequests.length} 个失败请求: ${JSON.stringify(failedRequests.slice(0, 3))}`);
    });
  } catch (err) {
    fail("未捕获异常", err instanceof Error ? err.stack || err.message : String(err));
  } finally {
    try {
      if (mobileContext) await mobileContext.close();
      if (context) await context.close();
      if (browser) await browser.close();
    } catch {
      /* ignore */
    }
    await stopServer();
    try {
      if (dataDir) fs.rmSync(dataDir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
    const failed = results.filter((r) => r.status !== "passed");
    const report = {
      generatedAt: new Date().toISOString(),
      base: BASE,
      total: results.length,
      passed: results.length - failed.length,
      failed: failed.length,
      results,
      screenshots,
      consoleErrors,
      pageErrors,
      failedRequests,
    };
    try {
      fs.writeFileSync(REPORT_PATH, JSON.stringify(report, null, 2));
    } catch {
      /* ignore */
    }
    log(`\n== 结果：${results.length - failed.length}/${results.length} PASS ==`);
    if (failed.length) {
      for (const f of failed) log(`  FAIL: ${f.name} — ${f.detail}`);
      process.exit(1);
    }
    log(`截图目录：${SHOTS_DIR}`);
    process.exit(0);
  }
}

main();
