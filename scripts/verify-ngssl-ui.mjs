#!/usr/bin/env node
/**
 * NEBULA Console — 内置 nginx-ssl 插件面板 Playwright 真实浏览器验收脚本（端口 3412）。
 *
 * 流程：
 *   1. 构建前端 + Go 二进制并启动临时 DATA_DIR 服务（NEBULA_AUTH_DISABLED=1）
 *   2. 创建 127.0.0.1 测试主机；直接写入测试站点 ssl-ui-site（127.0.0.1:18096）+ 软链并 reload nginx
 *   3. 导航「SSL 证书」（nav-plugin-nginx-ssl）→ 加载 ssl-root → 01-overview.png（含无 SSL 状态）
 *   4. 打开签发对话框 ssl-issue-dialog → 选择 ssl-ui-site / 自签 → 提交 → 列表出现「有效」徽章与剩余天数 → 02-issued.png
 *   5. 切换强制 HTTPS 开关 switch-ssl-force-https-ssl-ui-site → 出现「强制 HTTPS」徽章 → 03-force-https.png
 *   6. 上传自定义证书对话框 ssl-upload-dialog（10 天有效期证书）→ 成功 → 04-upload-custom.png
 *   7. 证书详情对话框 ssl-detail-dialog → 05-cert-detail.png
 *   8. 到期提醒横幅 ssl-expiry-banner + 「即将到期」状态 → 06-expiring-warning.png
 *   9. 移除确认框 ssl-remove-dialog → 07-remove-confirm.png → 取消
 *  10. 窄屏 390×844 → 08-mobile.png（无横向溢出）
 *  11. 重新打开移除确认框并确认 → 卡片回到未启用 SSL；清理测试站点/证书/主机/数据/进程
 *  12. 断言 console error 0 / pageerror 0 / 失败请求 0
 *
 * 用法：
 *   node scripts/verify-ngssl-ui.mjs
 *   node scripts/verify-ngssl-ui.mjs --skip-build
 *   node scripts/verify-ngssl-ui.mjs --headed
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
const SHOTS_DIR = path.join(ROOT, "docs", "screenshots", "nginx-ssl");
const REPORT_PATH = path.join(SHOTS_DIR, "report.json");
const SERVER_BIN = "/tmp/nebula-ngssl-ui-verify";
const SERVER_LOG = "/tmp/nebula-ngssl-ui-verify-server.log";
const PORT = Number(process.env.NGSSL_UI_PORT || 3412);
const BASE = `http://127.0.0.1:${PORT}`;
const SITE_NAME = "ssl-ui-site";
const SITE_PORT = 18096;
const SITE_CONF = `# verify-ngssl-ui.mjs 测试站点\nserver {\n    listen 127.0.0.1:${SITE_PORT};\n    server_name ssl-ui.local;\n\n    location / {\n        return 200 "ssluiok";\n        add_header Content-Type text/plain;\n    }\n}\n`;

const args = process.argv.slice(2);
const SKIP_BUILD = args.includes("--skip-build");
const HEADED = args.includes("--headed");

/* ------------------------------ 结果记录 ------------------------------ */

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
  if (await isPortOpen(PORT)) throw new Error(`端口 ${PORT} 已被占用，请停止占用进程或设置 NGSSL_UI_PORT`);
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
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "nebula-ngssl-ui-data-"));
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

async function clearToasts(page) {
  const deadline = Date.now() + 7000;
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

async function createTestHost() {
  const key = fs.readFileSync(path.join(os.homedir(), ".ssh", "id_ed25519"), "utf8");
  const created = await apiReq("POST", "/api/hosts", {
    name: "SSL 面板 UI 测试主机",
    host: "127.0.0.1",
    port: 22,
    username: "ubuntu",
    authType: "privateKey",
    privateKey: key,
    group: "测试环境",
    notes: "verify-ngssl-ui.mjs 自动化 UI 校验本地 SSH 测试主机",
  });
  assert(created.status === 201 && created.data?.host?.id, `创建测试主机失败：${created.status} ${created.text}`);
  return created.data.host;
}

const shQuote = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

async function sshExec(script) {
  return runCmd("bash", ["-lc", script], { timeout: 60000 });
}

async function installTestSite() {
  const r = await sshExec(`
set -e
sudo -n mkdir -p /etc/nginx/sites-available /etc/nginx/sites-enabled
printf '%s' ${shQuote(SITE_CONF)} | sudo -n tee /etc/nginx/sites-available/${SITE_NAME} >/dev/null
sudo -n chmod 644 /etc/nginx/sites-available/${SITE_NAME}
sudo -n ln -sfn /etc/nginx/sites-available/${SITE_NAME} /etc/nginx/sites-enabled/${SITE_NAME}
sudo -n rm -rf /etc/nginx/ssl/${SITE_NAME}
sudo -n nginx -t 2>&1
ACT=$(systemctl is-active nginx 2>/dev/null || true)
if [ "$ACT" != "active" ] && [ "$ACT" != "reloading" ]; then sudo -n systemctl start nginx; else sudo -n systemctl reload nginx; fi
echo SITE_INSTALLED
`);
  assert(r.code === 0 && r.stdout.includes("SITE_INSTALLED"), `安装测试站点失败：${r.stdout} ${r.stderr}`);
}

async function removeTestSite() {
  await sshExec(`
sudo -n rm -f /etc/nginx/sites-enabled/${SITE_NAME} /etc/nginx/sites-available/${SITE_NAME} 2>/dev/null || true
sudo -n rm -rf /etc/nginx/ssl/${SITE_NAME} 2>/dev/null || true
for b in /etc/nginx/.nebula-backups/*-${SITE_NAME}; do [ -e "$b" ] && sudo -n rm -f -- "$b"; done 2>/dev/null || true
sudo -n nginx -t >/dev/null 2>&1 && systemctl is-active nginx >/dev/null 2>&1 && sudo -n systemctl reload nginx >/dev/null 2>&1 || true
`);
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
  await page.waitForTimeout(120);
}

async function selectSite(page, testid, value) {
  // Radix-free native select
  await page.locator(`[data-testid="${testid}"]`).selectOption(value);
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
  let hostId = "";
  let exitCode = 0;
  let tmpDir = null;
  try {
    await startServer();
    const host = await createTestHost();
    hostId = host.id;
    await removeTestSite();
    await installTestSite();

    // 本地生成 10 天有效期自定义证书（触发即将到期场景）
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nebula-ngssl-ui-certs-"));
    const certPath = path.join(tmpDir, "cert.pem");
    const keyPath = path.join(tmpDir, "key.pem");
    const gen = await runCmd("openssl", [
      "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-subj", "/CN=ssl-ui.local",
      "-addext", "subjectAltName=DNS:ssl-ui.local,DNS:www.ssl-ui.local",
      "-days", "10", "-keyout", keyPath, "-out", certPath,
    ]);
    assert(gen.code === 0, `生成测试证书失败：${gen.stderr}`);
    const customCertPem = fs.readFileSync(certPath, "utf8");
    const customKeyPem = fs.readFileSync(keyPath, "utf8");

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
    await page.waitForTimeout(900);

    /* 1. 导航 + overview */
    await check("导航 nav-plugin-nginx-ssl 打开「SSL 证书」面板并加载概览（含无 SSL 测试站点）", async () => {
      // Hub 导航瘦身兼容：插件面板入口在 Hub 卡片（data-nav-testid）或「更多」下拉中
      const { clickNavTestId } = await import("./lib/nav-compat.mjs");
      await clickNavTestId(page, "nav-plugin-nginx-ssl");
      await page.locator('[data-testid="ssl-root"]').waitFor({ state: "visible", timeout: 12000 });
      const card = page.locator(`[data-testid="ssl-site-card-${SITE_NAME}"]`).first();
      await card.waitFor({ state: "visible", timeout: 20000 });
      for (const id of ["ssl-host-select", "btn-ssl-refresh", "ssl-summary", "ssl-certbot-badge", "btn-ssl-install-certbot", "btn-ssl-new-issue", "btn-ssl-new-upload"]) {
        assert((await page.locator(`[data-testid="${id}"]`).count()) > 0, `缺少 data-testid=${id}`);
      }
      assert((await card.getAttribute("data-ssl-enabled")) === "false", "初始应无 SSL");
      const status = await page.locator(`[data-testid="ssl-status-${SITE_NAME}"]`).getAttribute("data-status");
      assert(status === "no-ssl", `状态=${status}`);
      const txt = await card.innerText();
      assert(txt.includes("ssl-ui.local"), `卡片缺少域名：${txt}`);
      const rootBox = await page.locator('[data-testid="ssl-root"]').boundingBox();
      assert(rootBox && rootBox.width > 900 && rootBox.height > 500, `ssl-root 尺寸异常：${JSON.stringify(rootBox)}`);
      const header = await page.locator('[data-testid="ssl-root"]').innerText();
      assert(header.includes("Let's Encrypt 申请 / 自定义上传 / 强制 HTTPS / 到期提醒"), "顶栏说明文案缺失");
      return `site-card 状态=no-ssl · root=${Math.round(rootBox.width)}x${Math.round(rootBox.height)}`;
    });
    await page.waitForTimeout(400);
    await clearToasts(page);
    await shot(page, "01-overview");

    /* 2. 签发自签证书 */
    await check("签发对话框 ssl-issue-dialog：选择自签 → 提交成功 → 列表显示有效徽章与剩余天数", async () => {
      await page.locator(`[data-testid="btn-ssl-issue-${SITE_NAME}"]`).click();
      const dialog = page.locator('[data-testid="ssl-issue-dialog"]').first();
      await dialog.waitFor({ state: "visible", timeout: 6000 });
      await page.locator('[data-testid="ssl-issue-method-selfsigned"]').click();
      const domainsVal = await page.locator('[data-testid="input-ssl-domains"]').inputValue();
      assert(domainsVal.includes("ssl-ui.local"), `域名默认值=${domainsVal}`);
      await clearToasts(page);
      await page.waitForTimeout(250);
      await page.locator('[data-testid="btn-ssl-issue-submit"]').click();
      await dialog.waitFor({ state: "hidden", timeout: 30000 });
      const card = page.locator(`[data-testid="ssl-site-card-${SITE_NAME}"]`).first();
      await page.waitForFunction(
        (name) => document.querySelector(`[data-testid="ssl-site-card-${name}"]`)?.getAttribute("data-ssl-enabled") === "true",
        SITE_NAME,
        { timeout: 15000 },
      );
      const status = await page.locator(`[data-testid="ssl-status-${SITE_NAME}"]`).getAttribute("data-status");
      assert(status === "valid", `状态=${status}`);
      const statusText = await page.locator(`[data-testid="ssl-status-${SITE_NAME}"]`).innerText();
      assert(statusText.includes("有效"), `徽章文案=${statusText}`);
      const txt = await card.innerText();
      assert(/剩余\s*3[0-9]{2}\s*天/.test(txt), `未显示剩余天数：${txt}`);
      assert(txt.includes("自签证书"), `未显示证书类型：${txt}`);
      assert(txt.includes("/etc/nginx/ssl/"), `未显示证书路径：${txt}`);
      return `status=valid · ${txt.match(/剩余\s*\d+\s*天/)?.[0]}`;
    });
    await clearToasts(page);
    await page.waitForTimeout(500);
    await shot(page, "02-issued");

    /* 3. 强制 HTTPS 开关 */
    await check("切换强制 HTTPS 开关 switch-ssl-force-https → 启用并显示「强制 HTTPS」徽章", async () => {
      const sw = page.locator(`[data-testid="switch-ssl-force-https-${SITE_NAME}"]`).first();
      await sw.waitFor({ state: "visible", timeout: 6000 });
      assert((await sw.getAttribute("data-state")) === "unchecked", "强制 HTTPS 初始应为关闭");
      await sw.click();
      await page.locator(`[data-testid="ssl-force-badge-${SITE_NAME}"]`).first().waitFor({ state: "visible", timeout: 15000 });
      const state = await sw.getAttribute("data-state");
      assert(state === "checked", `开关状态=${state}`);
      const card = page.locator(`[data-testid="ssl-site-card-${SITE_NAME}"]`).first();
      assert((await card.innerText()).includes("强制 HTTPS"), "卡片缺少强制 HTTPS 徽章");
      // 远端 HTTP 301 验证
      const r = await runCmd("curl", ["-si", "--max-time", "5", `http://127.0.0.1:${SITE_PORT}/`]);
      assert(r.stdout.includes("301") && r.stdout.toLowerCase().includes("location: https://"), `远端 HTTP 未 301：${r.stdout.slice(0, 120)}`);
      return "开关 checked · 徽章显示 · curl http → 301 Location https://";
    });
    await clearToasts(page);
    await page.waitForTimeout(500);
    await shot(page, "03-force-https");

    /* 4. 上传自定义证书（10 天 → 即将到期） */
    await check("上传自定义证书对话框 ssl-upload-dialog（10 天有效期）→ 成功 → 显示自定义上传与即将到期", async () => {
      await page.locator(`[data-testid="btn-ssl-upload-${SITE_NAME}"]`).click();
      const dialog = page.locator('[data-testid="ssl-upload-dialog"]').first();
      await dialog.waitFor({ state: "visible", timeout: 6000 });
      // 先验证非法 PEM 中文错误（不关闭对话框）
      await setTextarea(page, "input-ssl-cert-pem", "not-a-cert");
      await setTextarea(page, "input-ssl-key-pem", "not-a-key");
      await page.locator('[data-testid="btn-ssl-upload-submit"]').click();
      await page.locator('[data-testid="ssl-upload-error"]').waitFor({ state: "visible", timeout: 4000 });
      const errTxt = await page.locator('[data-testid="ssl-upload-error"]').innerText();
      assert(errTxt.includes("PEM"), `校验错误文案=${errTxt}`);
      // 填入合法内容
      await setTextarea(page, "input-ssl-cert-pem", customCertPem);
      await setTextarea(page, "input-ssl-key-pem", customKeyPem);
      const keyType = await page.locator('[data-testid="input-ssl-key-pem"]').getAttribute("type").catch(() => null);
      const keyEl = await page.evaluate(() => {
        const el = document.querySelector('[data-testid="input-ssl-key-pem"]');
        return el ? { text: el.value.length, vis: getComputedStyle(el).webkitTextSecurity } : null;
      });
      assert(keyEl && keyEl.vis === "disc", `私钥输入框应遮蔽显示：${JSON.stringify({ keyType, keyEl })}`);
      // 切换显示
      await page.locator('[data-testid="btn-ssl-toggle-key"]').click();
      await page.waitForTimeout(150);
      const vis2 = await page.evaluate(() => getComputedStyle(document.querySelector('[data-testid="input-ssl-key-pem"]')).webkitTextSecurity);
      assert(vis2 !== "disc", "点击显示后私钥应为可见");
      await page.locator('[data-testid="btn-ssl-toggle-key"]').click();
      await clearToasts(page);
      await page.waitForTimeout(200);
      await page.locator('[data-testid="btn-ssl-upload-submit"]').click();
      await dialog.waitFor({ state: "hidden", timeout: 30000 });
      await page.waitForFunction(
        (name) => document.querySelector(`[data-testid="ssl-site-card-${name}"]`)?.getAttribute("data-status") === "expiring",
        SITE_NAME,
        { timeout: 15000 },
      );
      const card = page.locator(`[data-testid="ssl-site-card-${SITE_NAME}"]`).first();
      const txt = await card.innerText();
      assert(txt.includes("自定义上传"), `未显示自定义证书类型：${txt}`);
      assert(txt.includes("即将到期"), `未显示即将到期：${txt}`);
      assert(/剩余\s*\d+\s*天/.test(txt), `未显示剩余天数：${txt.match(/剩余\s*\d+\s*天/)?.[0] || txt}`);
      // 私钥未出现在页面/state（textarea 已清空）
      const keyInDom = await page.evaluate((marker) => document.body.innerHTML.includes(marker), customKeyPem.split("\n")[1].slice(0, 24));
      assert(!keyInDom, "页面 DOM 残留私钥内容");
      return `自定义上传 → 即将到期 · ${txt.match(/剩余\s*\d+\s*天/)?.[0]} · DOM 无私钥`;
    });
    await clearToasts(page);
    await page.waitForTimeout(500);
    await shot(page, "04-upload-custom");

    /* 5. 证书详情对话框 */
    await check("证书详情对话框 ssl-detail-dialog：主题/颁发者/序列号/SAN/日期/PEM 摘要", async () => {
      await page.locator(`[data-testid="btn-ssl-detail-${SITE_NAME}"]`).click();
      const dialog = page.locator('[data-testid="ssl-detail-dialog"]').first();
      await dialog.waitFor({ state: "visible", timeout: 6000 });
      const txt = await dialog.innerText();
      for (const kw of ["主题", "颁发者", "序列号", "SAN", "有效期", "SHA-256", "私钥路径"]) {
        assert(txt.includes(kw), `详情缺少「${kw}」：${txt.slice(0, 200)}`);
      }
      assert(txt.includes("custom-test") || txt.includes("ssl-ui.local"), `详情主题/SAN 不符：${txt.slice(0, 200)}`);
      assert(txt.includes("www.ssl-ui.local"), "详情未列出 SAN 域名");
      assert(txt.includes("/etc/nginx/ssl/"), "详情未显示证书路径");
      await page.waitForTimeout(250);
      await shot(page, "05-cert-detail");
      await page.keyboard.press("Escape");
      await dialog.waitFor({ state: "hidden", timeout: 5000 });
      return "详情含主题/颁发者/序列号/SAN/日期/SHA-256 指纹/路径";
    });

    /* 6. 到期提醒横幅 */
    await check("到期提醒：ssl-expiry-banner 显示即将到期站点并可跳转", async () => {
      const banner = page.locator('[data-testid="ssl-expiry-banner"]').first();
      await banner.waitFor({ state: "visible", timeout: 8000 });
      const txt = await banner.innerText();
      assert(txt.includes("到期提醒") && txt.includes("30 天内到期"), `横幅文案=${txt}`);
      const jump = page.locator(`[data-testid="ssl-alert-jump-${SITE_NAME}"]`).first();
      await jump.waitFor({ state: "visible", timeout: 4000 });
      assert((await jump.innerText()).includes(SITE_NAME), `跳转按钮=${await jump.innerText()}`);
      const stat = await page.locator('[data-testid="ssl-stat-expiring"]').innerText();
      assert(/1/.test(stat), `汇总即将到期数=${stat}`);
      await jump.click();
      await page.waitForTimeout(400);
      await clearToasts(page);
      await shot(page, "06-expiring-warning");
      return `横幅：${txt.replace(/\s+/g, " ").slice(0, 60)}…`;
    });

    /* 7. 移除确认框 */
    await check("移除确认对话框 ssl-remove-dialog 打开、取消后站点保留", async () => {
      await page.locator(`[data-testid="btn-ssl-remove-${SITE_NAME}"]`).click();
      const dialog = page.locator('[data-testid="ssl-remove-dialog"]').first();
      await dialog.waitFor({ state: "visible", timeout: 6000 });
      const txt = await dialog.innerText();
      assert(txt.includes("移除 SSL 配置") && txt.includes(SITE_NAME), `移除对话框文案=${txt.slice(0, 120)}`);
      assert((await page.locator('[data-testid="ssl-remove-delete-files"]').isChecked()) === true, "默认应勾选删除证书文件");
      await clearToasts(page);
      await page.waitForTimeout(250);
      await shot(page, "07-remove-confirm");
      await page.keyboard.press("Escape");
      await dialog.waitFor({ state: "hidden", timeout: 5000 });
      assert((await page.locator(`[data-testid="ssl-site-card-${SITE_NAME}"]`).getAttribute("data-ssl-enabled")) === "true", "取消后不应移除");
      return "确认框含站点名与删除文件勾选；取消后保留";
    });

    /* 8. 窄屏 390×844 */
    await check("窄屏 390×844：面板自适应无横向溢出，卡片/按钮可见", async () => {
      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForTimeout(700);
      const info = await page.evaluate(() => {
        const root = document.querySelector('[data-testid="ssl-root"]');
        const r = root ? root.getBoundingClientRect() : null;
        const doc = document.documentElement;
        return {
          innerWidth: window.innerWidth,
          root: r ? { left: Math.round(r.left), right: Math.round(r.right), width: Math.round(r.width), height: Math.round(r.height) } : null,
          docOverflow: Math.max(doc.scrollWidth, document.body.scrollWidth) - window.innerWidth,
          viewOverflow: (() => {
            const v = document.querySelector('[data-testid="view-plugin-nginx-ssl"]') || root?.parentElement;
            return v ? v.scrollWidth - v.clientWidth : 0;
          })(),
        };
      });
      assert(info.root && info.root.left >= 0 && info.root.right <= info.innerWidth + 1, `ssl-root 超出视口：${JSON.stringify(info)}`);
      assert(info.docOverflow <= 1, `页面横向溢出 ${info.docOverflow}px`);
      assert(info.viewOverflow <= 1, `视图横向溢出 ${info.viewOverflow}px`);
      const cardBox = await page.locator(`[data-testid="ssl-site-card-${SITE_NAME}"]`).boundingBox();
      assert(cardBox && cardBox.x >= 0 && cardBox.x + cardBox.width <= 391, `窄屏卡片超出视口：${JSON.stringify(cardBox)}`);
      await clearToasts(page);
      await page.waitForTimeout(250);
      await shot(page, "08-mobile");
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.waitForTimeout(500);
      return `root=${info.root.width}x${info.root.height} docOverflow=${info.docOverflow} viewOverflow=${info.viewOverflow}`;
    });

    /* 9. 确认移除并清理 */
    await check("确认移除：卡片恢复未启用 SSL，远端证书目录删除", async () => {
      await page.locator(`[data-testid="btn-ssl-remove-${SITE_NAME}"]`).click();
      const dialog = page.locator('[data-testid="ssl-remove-dialog"]').first();
      await dialog.waitFor({ state: "visible", timeout: 6000 });
      await page.locator('[data-testid="btn-ssl-remove-confirm"]').click();
      await dialog.waitFor({ state: "hidden", timeout: 20000 });
      await page.waitForFunction(
        (name) => document.querySelector(`[data-testid="ssl-site-card-${name}"]`)?.getAttribute("data-ssl-enabled") === "false",
        SITE_NAME,
        { timeout: 15000 },
      );
      const status = await page.locator(`[data-testid="ssl-status-${SITE_NAME}"]`).getAttribute("data-status");
      assert(status === "no-ssl", `移除后状态=${status}`);
      const r = await sshExec(`[ -d /etc/nginx/ssl/${SITE_NAME} ] && echo EXISTS || echo GONE`);
      assert(r.stdout.includes("GONE"), `远端证书目录未删除：${r.stdout}`);
      const http = await runCmd("curl", ["-si", "--max-time", "5", `http://127.0.0.1:${SITE_PORT}/`]);
      assert(http.stdout.includes("200"), `移除后 HTTP 应 200：${http.stdout.slice(0, 80)}`);
      return "卡片 no-ssl · 远端目录 GONE · HTTP 200";
    });

    /* 10. 自动断言：无 console error / pageerror / 失败请求 */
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
      await apiReq("POST", "/api/plugins/nginx-ssl/api/remove", { hostId, name: SITE_NAME, scope: "sites-available", deleteFiles: true }).catch(() => {});
      await apiReq("DELETE", `/api/hosts/${hostId}`).catch(() => {});
    }
    await removeTestSite();
    if (tmpDir) {
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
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
  log("\n================ SSL 证书面板 UI 验证汇总 ================");
  log(`PASS: ${summary.passed}  FAIL: ${summary.failed}`);
  if (failed.length) {
    for (const f of failed) log(`  ✗ ${f.name} — ${f.detail}`);
  }
  log(`截图：${screenshots.map((s) => `docs/screenshots/nginx-ssl/${s}`).join(", ")}`);
  process.exitCode = exitCode || (failed.length ? 1 : 0);
}

main().catch((err) => {
  console.error("未捕获错误：", err);
  process.exit(1);
});
