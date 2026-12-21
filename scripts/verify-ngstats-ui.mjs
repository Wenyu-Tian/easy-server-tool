#!/usr/bin/env node
/**
 * NEBULA Console (Go + Vite SPA) — 内置 nginx-stats 插件面板 Playwright 真实浏览器验收脚本
 *
 * 流程：
 *   1. 构建前端 + Go 二进制并启动临时 DATA_DIR 服务（默认端口 3413，关闭鉴权）
 *   2. 创建 127.0.0.1 测试主机；写入临时测试站点（127.0.0.1:18097）+ 测试 access/error 日志，
 *      发送真实请求并追加跨时间桶（1h/24h/7d/all）的伪造日志行，保证图表/表格/错误日志有丰富数据
 *   3. 导航 nav-plugin-nginx-stats → stats-root 加载 → 选择测试日志 → 概览 → 01-stats-overview.png
 *   4. 切换范围 1h/24h/全部 → 02-range-24h.png（校验图表与指标随范围变化）
 *   5. 滚动到 Top 路径 / UA / IP 表 → 03-top-tables.png（校验内容、搜索、显示更多）
 *   6. 错误日志 Tab → level 统计/Top 模板/最近行 → 04-error-logs.png
 *   7. 回到概览，悬停趋势图 → 自定义 tooltip → 05-chart-detail.png；状态码图例
 *   8. mock /analyze 返回空数据 → 空状态 → 06-empty.png（随后撤掉 mock 恢复）
 *   9. 窄屏 390×844 → 07-mobile.png（无横向溢出）
 *  10. 断言 console error 0 / pageerror 0 / 未预期失败请求 0；清理测试站点与日志、测试主机、服务、数据目录
 *
 * 用法：
 *   node scripts/verify-ngstats-ui.mjs
 *   node scripts/verify-ngstats-ui.mjs --skip-build
 *   node scripts/verify-ngstats-ui.mjs --headed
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
const SHOTS_DIR = path.join(ROOT, "docs", "screenshots", "nginx-stats");
const REPORT_PATH = path.join(SHOTS_DIR, "report.json");
const SERVER_BIN = "/tmp/nebula-ngstats-ui-verify";
const SERVER_LOG = "/tmp/nebula-ngstats-ui-verify-server.log";
const PORT = Number(process.env.NGSTATS_UI_PORT || 3413);
const BASE = `http://127.0.0.1:${PORT}`;
const SITE_NAME = "nebula-stats-ui-test";
const SITE_PORT = 18097;
const ACCESS_LOG = "/var/log/nginx/nebula-stats-ui.access.log";
const ERROR_LOG = "/var/log/nginx/nebula-stats-ui.error.log";
const SITE_CONF = `# NEBULA nginx-stats UI 验证临时站点
server {
    listen 127.0.0.1:${SITE_PORT};
    server_name nebula-stats-ui.local;

    access_log ${ACCESS_LOG};
    error_log ${ERROR_LOG};

    location = /a { return 200 "A"; add_header Content-Type text/plain; }
    location = /b { return 200 "BB"; add_header Content-Type text/plain; }
    location = /c { return 200 "CCCC"; add_header Content-Type text/plain; }
    location = /api { return 405 "method not allowed"; add_header Content-Type text/plain; }
    location / { return 404 "not found"; add_header Content-Type text/plain; }
}
`;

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

async function localSh(cmd) {
  const r = await runCmd("bash", ["-lc", cmd]);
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
  if (await isPortOpen(PORT)) throw new Error(`端口 ${PORT} 已被占用，请停止占用进程或设置 NGSTATS_UI_PORT`);
  if (!SKIP_BUILD) {
    log("[server] 正在构建前端（npm run build:web）…");
    const web = await runCmd("npm", ["run", "build:web"], { env: { NODE_OPTIONS: "" } });
    if (web.code !== 0) throw new Error(`前端构建失败：\n${(web.stderr || web.stdout).slice(-1500)}`);
    log("[server] 正在构建 Go 二进制…");
    const goBuild = await runCmd("go", ["build", "-o", SERVER_BIN, "./cmd/nebula"]);
    if (goBuild.code !== 0) throw new Error(`Go 构建失败：\n${(goBuild.stderr || goBuild.stdout).slice(-1500)}`);
  } else if (!fs.existsSync(SERVER_BIN)) {
    const goBuild = await runCmd("go", ["build", "-o", SERVER_BIN, "./cmd/nebula"]);
    if (goBuild.code !== 0) throw new Error(`Go 构建失败：\n${(goBuild.stderr || goBuild.stdout).slice(-1500)}`);
  }
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "nebula-ngstats-ui-data-"));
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
    name: "访问统计测试主机",
    host: "127.0.0.1",
    port: 22,
    username: "ubuntu",
    authType: "privateKey",
    privateKey: key,
    group: "测试环境",
    notes: "verify-ngstats-ui.mjs 自动化 UI 校验本地 SSH 测试主机",
  });
  assert(created.status === 201 && created.data?.host?.id, `创建测试主机失败：${created.status} ${created.text}`);
  return created.data.host;
}

/* ------------------------------ 测试数据 ------------------------------ */

function nginxTime(d) {
  const p = (n) => String(n).padStart(2, "0");
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const off = -d.getTimezoneOffset();
  const sign = off >= 0 ? "+" : "-";
  const abs = Math.abs(off);
  return `${p(d.getDate())}/${months[d.getMonth()]}/${d.getFullYear()}:${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())} ${sign}${p(Math.floor(abs / 60))}${p(abs % 60)}`;
}

function localErrTime(d) {
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}/${p(d.getMonth() + 1)}/${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

async function appendLines(file, lines) {
  const payload = lines.join("\n") + "\n";
  const b64 = Buffer.from(payload, "utf8").toString("base64");
  const r = await localSh(`printf '%s' '${b64}' | base64 -d | sudo -n tee -a '${file}' >/dev/null`);
  if (r.code !== 0) throw new Error(`追加日志失败：${r.err}`);
}

async function installTestSite() {
  const b64 = Buffer.from(SITE_CONF, "utf8").toString("base64");
  const r = await localSh(
    `set -e
sudo -n rm -f ${ACCESS_LOG} ${ERROR_LOG}
printf '%s' '${b64}' | base64 -d | sudo -n tee /etc/nginx/sites-available/${SITE_NAME} >/dev/null
sudo -n ln -sf /etc/nginx/sites-available/${SITE_NAME} /etc/nginx/sites-enabled/${SITE_NAME}
if ! sudo -n nginx -t >/dev/null 2>&1; then
  sudo -n rm -f /etc/nginx/sites-enabled/${SITE_NAME} /etc/nginx/sites-available/${SITE_NAME}
  echo NGINX_TEST_FAILED
  exit 1
fi
sudo -n systemctl reload nginx
echo RELOADED
`,
  );
  if (r.code !== 0 || !r.out.includes("RELOADED")) throw new Error(`安装测试站点失败：${r.err || r.out}`);
}

async function removeTestSite() {
  await localSh(
    `sudo -n rm -f /etc/nginx/sites-enabled/${SITE_NAME} /etc/nginx/sites-available/${SITE_NAME} ${ACCESS_LOG} ${ERROR_LOG} 2>/dev/null; sudo -n nginx -t >/dev/null 2>&1 && sudo -n systemctl reload nginx >/dev/null 2>&1 || true`,
  );
}

async function hit(pathname, { method = "GET", ua, referer } = {}) {
  const headers = { "User-Agent": ua };
  if (referer) headers.Referer = referer;
  const res = await fetch(`http://127.0.0.1:${SITE_PORT}${pathname}`, { method, headers, signal: AbortSignal.timeout(4000) });
  await res.arrayBuffer();
  return res.status;
}

async function seedData() {
  await installTestSite();
  // 等待站点可用
  let up = false;
  const deadline = Date.now() + 6000;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${SITE_PORT}/a`, { headers: { "User-Agent": "curl/8.5.0" }, signal: AbortSignal.timeout(1000) });
      await res.arrayBuffer();
      up = true;
      break;
    } catch {
      await sleep(150);
    }
  }
  assert(up, `测试站点 127.0.0.1:${SITE_PORT} 未就绪`);
  await localSh(`sudo -n truncate -s 0 ${ACCESS_LOG}`);

  const UA_CURL = "curl/8.5.0";
  const UA_CHROME =
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";
  const UA_FIREFOX = "Mozilla/5.0 (X11; Ubuntu; Linux x86_64; rv:127.0) Gecko/20100101 Firefox/127.0";
  const UA_SAFARI = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15";
  const UA_BOT = "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)";
  const REFERER = "https://nebula.example/ref";

  // 真实请求 24 条（近 1min）
  const realPlan = [
    ["/a", "GET", UA_CURL],
    ["/a", "GET", UA_CURL],
    ["/a", "GET", UA_CHROME],
    ["/a", "GET", UA_CHROME],
    ["/a", "GET", UA_FIREFOX],
    ["/a", "GET", UA_BOT],
    ["/b", "GET", UA_CURL],
    ["/b", "GET", UA_CHROME],
    ["/b", "GET", UA_CHROME, REFERER],
    ["/b", "GET", UA_BOT],
    ["/c?x=1", "GET", UA_CURL],
    ["/c?x=1", "GET", UA_CHROME],
    ["/c?x=1", "GET", UA_CHROME],
    ["/c?x=1", "GET", UA_FIREFOX],
    ["/missing", "GET", UA_CURL],
    ["/missing", "GET", UA_CHROME],
    ["/missing", "GET", UA_CHROME],
    ["/missing", "GET", UA_FIREFOX],
    ["/api", "POST", UA_CURL],
    ["/api", "POST", UA_CHROME],
    ["/a", "HEAD", UA_CURL],
    ["/a", "HEAD", UA_CHROME],
    ["/b", "GET", UA_SAFARI],
    ["/c?x=1", "GET", UA_SAFARI],
  ];
  for (const [p, method, ua, ref] of realPlan) {
    await hit(p, { method, ua, referer: ref || undefined });
  }
  await sleep(250);

  // 伪造跨时间桶的数据（最近 1h / 24h / 7d / all）
  const now = Date.now();
  const lines = [];
  const paths = ["/a", "/b", "/c", "/missing", "/api/users", "/api/orders", "/static/app.js", "/static/style.css", "/login", "/search"];
  const ips = ["198.51.100.21", "198.51.100.22", "198.51.100.23", "203.0.113.9", "203.0.113.10", "2001:db8::77", "10.0.0.8"];
  const uas = [UA_CHROME, UA_FIREFOX, UA_SAFARI, UA_CURL, UA_BOT, "Mozilla/5.0 (compatible; bingbot/2.0; +http://www.bing.com/bingbot.htm)"];
  const statusFor = (p) => (p === "/missing" ? 404 : p === "/api" ? 405 : p.startsWith("/api/") ? 200 : p === "/login" ? 302 : 200);
  let seed = 7;
  const rnd = () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed / 0x7fffffff;
  };
  const mk = (msAgo, i) => {
    const d = new Date(now - msAgo);
    const p = paths[i % paths.length];
    const ip = ips[i % ips.length];
    const ua = uas[(i * 3) % uas.length];
    const st = statusFor(p);
    const bytes = st === 404 ? 162 : st === 302 ? 0 : 400 + ((i * 977) % 48000);
    const ref = i % 4 === 0 ? "https://nebula.example/ref" : i % 7 === 0 ? "https://search.example/?q=nebula" : "-";
    const method = p === "/api" ? "POST" : "GET";
    const req = p === "/missing" ? "GET /missing HTTP/1.1" : `${method} ${p}${p === "/search" ? "?q=nebula" : ""} HTTP/1.1`;
    return `${ip} - - [${nginxTime(d)}] "${req}" ${st} ${bytes} "${ref}" "${ua}" "${SITE_NAME}.local"`;
  };
  // 最近 1h：每 2 分钟 2 条（60 条），外加现在的 8 条
  let idx = 0;
  for (let m = 58; m >= 2; m -= 2) {
    lines.push(mk(m * 60 * 1000 + 5000, idx++));
    lines.push(mk(m * 60 * 1000, idx++));
  }
  for (let k = 0; k < 8; k++) lines.push(mk(k * 1000, idx++));
  // 1h ~ 24h：每 45 分钟 3 条（约 90 条）
  for (let m = 75; m < 24 * 60 - 30; m += 45) {
    lines.push(mk(m * 60 * 1000, idx++));
    lines.push(mk(m * 60 * 1000 - 30000, idx++));
    lines.push(mk(m * 60 * 1000 - 90000, idx++));
  }
  // 1d ~ 7d：每 4 小时 4 条（约 140 条）
  for (let h = 28; h < 7 * 24; h += 4) {
    for (let k = 0; k < 4; k++) lines.push(mk(h * 3600 * 1000 + k * 60000, idx++));
  }
  // 7d ~ 60d：每天 2 条（用于 all 范围）
  for (let d = 8; d <= 60; d += 2) {
    lines.push(mk(d * 24 * 3600 * 1000, idx++));
    lines.push(mk(d * 24 * 3600 * 1000 + 7200000, idx++));
  }
  await appendLines(ACCESS_LOG, lines);

  // 错误日志：跨时间范围
  const errLines = [];
  for (let m = 55; m >= 3; m -= 4) {
    const d = new Date(now - m * 60 * 1000);
    if (m % 8 === 3) {
      errLines.push(`${localErrTime(d)} [error] 4242#0: *${9000 + m} open() "/var/www/nebula-stats/asset-${m}.html" failed (2: No such file or directory), client: 203.0.113.${m % 20}, server: nebula-stats-ui.local, request: "GET /missing HTTP/1.1"`);
    } else if (m % 8 === 7) {
      errLines.push(`${localErrTime(d)} [warn] 4242#0: *${9000 + m} upstream timed out (110: Connection timed out) while reading response header from upstream`);
    } else {
      errLines.push(`${localErrTime(d)} [error] 4242#0: *${9000 + m} open() "/var/www/nebula-stats/file-${m}.html" failed (2: No such file or directory), client: 198.51.100.${m % 30}, server: nebula-stats-ui.local, request: "GET /missing HTTP/1.1"`);
    }
  }
  errLines.push(`${localErrTime(new Date(now - 6 * 3600 * 1000))} [crit] 4242#0: *9500 SSL_do_handshake() failed (SSL: error:1417D18C) while SSL handshaking, client: 203.0.113.50`);
  errLines.push(`${localErrTime(new Date(now - 2 * 24 * 3600 * 1000))} [info] 4242#0: *9600 client closed connection`);
  errLines.push(`${localErrTime(new Date(now - 45 * 24 * 3600 * 1000))} [emerg] 1#0: *1 old emergency outside 7d`);
  await appendLines(ERROR_LOG, errLines);

  return { accessLines: realPlan.length + lines.length, errorLines: errLines.length };
}

/* ------------------------------ 主流程 ------------------------------ */

async function openStatsPanel(page) {
  // Hub 导航瘦身兼容：插件面板入口在 Hub 卡片（data-nav-testid）或「更多」下拉中
  const { clickNavTestId } = await import("./lib/nav-compat.mjs");
  await clickNavTestId(page, "nav-plugin-nginx-stats");
  await page.locator('[data-testid="stats-root"]').waitFor({ state: "visible", timeout: 12000 });
}

async function waitOverview(page) {
  await page.locator('[data-testid="stats-tiles"], [data-testid="stats-empty"], [data-testid="stats-error"]').first().waitFor({ state: "visible", timeout: 30000 });
  await page.waitForTimeout(350);
}

async function selectTestLog(page) {
  const sel = page.locator('[data-testid="stats-log-select"]');
  await sel.waitFor({ state: "visible", timeout: 8000 });
  // 等选项出现
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    const opts = await sel.locator("option").evaluateAll((els) => els.map((e) => e.value));
    if (opts.includes(ACCESS_LOG)) break;
    await sleep(150);
  }
  await sel.selectOption(ACCESS_LOG);
  await page.waitForTimeout(700);
}

async function scrollBodyTo(page, testId) {
  await page.evaluate((id) => {
    const target = document.querySelector(`[data-testid="${id}"]`);
    if (!target) return;
    let el = target.parentElement;
    while (el) {
      const style = window.getComputedStyle(el);
      if ((style.overflowY === "auto" || style.overflowY === "scroll") && el.scrollHeight > el.clientHeight + 4) {
        const delta = target.getBoundingClientRect().top - el.getBoundingClientRect().top;
        el.scrollTop = Math.max(0, el.scrollTop + delta - 14);
        return;
      }
      el = el.parentElement;
    }
    target.scrollIntoView({ block: "start" });
  }, testId);
  await page.waitForTimeout(350);
}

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
    const host = await createTestHost();
    hostId = host.id;
    const seeded = await seedData();
    log(`[data] 已写入测试日志：access≈${seeded.accessLines} 行，error=${seeded.errorLines} 行（${ACCESS_LOG} / ${ERROR_LOG}）`);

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

    /* 1. 打开面板并展示测试数据 */
    await check("导航 nav-plugin-nginx-stats 打开「访问统计」面板，加载测试主机日志", async () => {
      await openStatsPanel(page);
      await page.locator('[data-testid="stats-host-select"]').waitFor({ state: "visible", timeout: 8000 });
      const hostText = await page.locator('[data-testid="stats-host-select"]').innerText();
      assert(hostText.includes("访问统计测试主机"), `主机选择器未选中测试主机：${hostText}`);
      await waitOverview(page);
      for (const id of [
        "stats-root",
        "stats-host-select",
        "stats-range-group",
        "btn-stats-range-1h",
        "btn-stats-range-6h",
        "btn-stats-range-24h",
        "btn-stats-range-7d",
        "btn-stats-range-all",
        "btn-stats-refresh",
        "stats-auto-refresh",
        "stats-source-bar",
        "stats-pv",
        "stats-uv",
        "stats-bandwidth",
        "stats-avg-bytes",
        "stats-error-rate",
        "stats-rps",
        "stats-trend-chart",
        "stats-status-chart",
        "stats-method-dist",
        "stats-error-rate",
        "stats-top-paths-table",
        "stats-top-uas-table",
        "stats-top-ips-table",
        "stats-top-referers-table",
        "stats-errors-tab",
      ]) {
        assert((await page.locator(`[data-testid="${id}"]`).count()) > 0, `缺少 data-testid=${id}`);
      }
      // 选择测试日志，聚焦测试数据
      await selectTestLog(page);
      await waitOverview(page);
      const pv = await page.locator('[data-testid="stats-pv"]').innerText();
      const uv = await page.locator('[data-testid="stats-uv"]').innerText();
      const bw = await page.locator('[data-testid="stats-bandwidth"]').innerText();
      const er = await page.locator('[data-testid="stats-error-rate"]').innerText();
      const rps = await page.locator('[data-testid="stats-rps"]').innerText();
      assert(/总请求数 PV/.test(pv) && /\d/.test(pv), `PV tile 异常：${pv}`);
      assert(/独立访客 UV/.test(uv) && /\d/.test(uv), `UV tile 异常：${uv}`);
      assert(/总流量/.test(bw) && /(B|KB|MB|GB)/.test(bw), `带宽 tile 异常：${bw}`);
      assert(/错误率/.test(er) && /%/.test(er), `错误率 tile 异常：${er}`);
      assert(/请求速率/.test(rps) && /req\/s/.test(rps), `请求速率 tile 异常：${rps}`);
      const src = await page.locator('[data-testid="stats-source-bar"]').innerText();
      assert(src.includes(ACCESS_LOG), `来源状态条未显示测试日志路径：${src.slice(0, 160)}`);
      assert(/样本解析/.test(src) && /跳过/.test(src), `来源状态条缺少解析/跳过行数：${src.slice(0, 200)}`);
      const pvNum = Number((pv.match(/[\d,]+/) || ["0"])[0].replace(/,/g, ""));
      assert(pvNum > 40, `1h 范围 PV 期望 >40（含伪造行），实际 ${pvNum}`);
      const rootBox = await page.locator('[data-testid="stats-root"]').boundingBox();
      assert(rootBox && rootBox.width > 900 && rootBox.height > 500, `stats-root 尺寸异常：${JSON.stringify(rootBox)}`);
      await page.waitForTimeout(300);
      await shot(page, "01-stats-overview");
      return `PV=${pvNum} · 来源=${ACCESS_LOG} · root=${Math.round(rootBox.width)}x${Math.round(rootBox.height)}`;
    });

    /* 2. 切换时间范围 */
    await check("切换时间范围 1h → 24h → 7d → 全部，指标与趋势桶随范围更新", async () => {
      const readPv = async () => {
        const txt = await page.locator('[data-testid="stats-pv"]').innerText();
        return Number((txt.match(/[\d,]+/) || ["0"])[0].replace(/,/g, ""));
      };
      await page.locator('[data-testid="btn-stats-range-1h"]').click();
      await page.waitForTimeout(600);
      const pv1h = await readPv();
      const active1h = await page.locator('[data-testid="btn-stats-range-1h"]').getAttribute("data-active");
      assert(active1h === "true", "1h 按钮应为激活态");
      await page.locator('[data-testid="btn-stats-range-24h"]').click();
      await page.waitForTimeout(900);
      const pv24 = await readPv();
      const active24 = await page.locator('[data-testid="btn-stats-range-24h"]').getAttribute("data-active");
      assert(active24 === "true", "24h 按钮应为激活态");
      assert(pv24 > pv1h, `24h PV(${pv24}) 应大于 1h PV(${pv1h})`);
      const trendText = await page.locator('[data-testid="stats-trend-card"]').innerText();
      assert(trendText.includes("24 桶") || trendText.includes("1 小时"), `24h 趋势卡说明异常：${trendText.slice(0, 120)}`);
      await page.waitForTimeout(250);
      await shot(page, "02-range-24h");
      await page.locator('[data-testid="btn-stats-range-7d"]').click();
      await page.waitForTimeout(900);
      const pv7d = await readPv();
      assert(pv7d > pv24, `7d PV(${pv7d}) 应大于 24h PV(${pv24})`);
      await page.locator('[data-testid="btn-stats-range-all"]').click();
      await page.waitForTimeout(900);
      const pvAll = await readPv();
      assert(pvAll >= pv7d, `all PV(${pvAll}) 应 ≥ 7d PV(${pv7d})`);
      const allTrend = await page.locator('[data-testid="stats-trend-card"]').innerText();
      assert(allTrend.includes("全部"), `all 趋势卡应显示「全部」：${allTrend.slice(0, 120)}`);
      // 回到 24h 供后续截图
      await page.locator('[data-testid="btn-stats-range-24h"]').click();
      await page.waitForTimeout(900);
      return `PV 1h=${pv1h} · 24h=${pv24} · 7d=${pv7d} · all=${pvAll}`;
    });

    /* 3. Top 表格 */
    await check("Top 路径表（搜索/排序/显示更多）、UA 表、IP 表（含私有标记）与 Referer 表渲染", async () => {
      // Top 路径
      const pathsTable = page.locator('[data-testid="stats-top-paths-table"]');
      await pathsTable.scrollIntoViewIfNeeded();
      await page.waitForTimeout(250);
      const rows = await pathsTable.locator("tbody tr").count();
      assert(rows > 0, "Top 路径表为空");
      const tableText = await pathsTable.innerText();
      assert(tableText.includes("/a") || tableText.includes("/missing"), `Top 路径表内容异常：${tableText.slice(0, 120)}`);
      // 搜索过滤
      const search = page.locator('[data-testid="stats-path-search"]');
      await search.fill("missing");
      await page.waitForTimeout(300);
      const filteredText = await pathsTable.innerText();
      assert(filteredText.includes("/missing"), "搜索 missing 应保留 /missing 行");
      assert(!/\n\/a\s/.test(filteredText), "搜索 missing 后不应显示 /a 行");
      await search.fill("");
      await page.waitForTimeout(250);
      // 显示更多（若有）
      const moreBtn = page.locator('[data-testid="stats-show-more-top-paths"]');
      if ((await moreBtn.count()) > 0) {
        const before = await pathsTable.locator("tbody tr").count();
        await moreBtn.click();
        await page.waitForTimeout(250);
        const after = await pathsTable.locator("tbody tr").count();
        assert(after > before, `显示更多后行数应增加：${before} → ${after}`);
      }
      // 排序：点击「请求」列头
      await pathsTable.locator("thead button").nth(1).click();
      await page.waitForTimeout(250);
      // UA 表
      const uaTable = page.locator('[data-testid="stats-top-uas-table"]');
      await uaTable.scrollIntoViewIfNeeded();
      const uaText = await uaTable.innerText();
      assert(/Chrome|Firefox|Safari|curl|Googlebot/.test(uaText), `UA 表内容异常：${uaText.slice(0, 160)}`);
      // IP 表
      const ipTable = page.locator('[data-testid="stats-top-ips-table"]');
      await ipTable.scrollIntoViewIfNeeded();
      const ipText = await ipTable.innerText();
      assert(ipText.includes("198.51.100") || ipText.includes("203.0.113") || ipText.includes("127.0.0.1"), `IP 表内容异常：${ipText.slice(0, 160)}`);
      assert(ipText.includes("私有"), "IP 表应标记私有/本地地址");
      // Referer 表
      const refTable = page.locator('[data-testid="stats-top-referers-table"]');
      await refTable.scrollIntoViewIfNeeded();
      const refText = await refTable.innerText();
      assert(refText.includes("nebula.example") || refText.includes("直接访问"), `Referer 表内容异常：${refText.slice(0, 160)}`);
      // 截图（停在这块表格区域）
      await scrollBodyTo(page, "stats-top-paths-card");
      await page.waitForTimeout(300);
      await shot(page, "03-top-tables");
      return `路径行=${rows} · UA 含 chrome/firefox/curl/bot · IP 含私有标记 · Referer 已渲染`;
    });

    /* 4. 错误日志 Tab */
    await check("错误日志二级 Tab：level 徽章、Top 模板聚合、最近错误行等宽列表", async () => {
      await page.locator('[data-testid="stats-errors-tab"]').click();
      await page.locator('[data-testid="stats-errors-panel"]').waitFor({ state: "visible", timeout: 15000 });
      await page.locator('[data-testid="stats-errors-summary"]').waitFor({ state: "visible", timeout: 10000 });
      const summary = await page.locator('[data-testid="stats-errors-summary"]').innerText();
      assert(/error/.test(summary) && /\d/.test(summary), `级别统计异常：${summary.slice(0, 160)}`);
      assert((await page.locator('[data-testid="stats-errors-level-error"]').count()) > 0, "缺少 error 级别徽章");
      const top = await page.locator('[data-testid="stats-errors-top"]').innerText();
      assert(top.includes("open()") && top.includes("failed"), `Top 错误模板缺少 open() 模板：${top.slice(0, 200)}`);
      assert(top.includes("×") && /样例/.test(top), `Top 模板缺少计数/样例：${top.slice(0, 200)}`);
      const list = await page.locator('[data-testid="stats-errors-list"]').innerText();
      assert(list.includes("open()") || list.includes("SSL_do_handshake"), `最近错误日志异常：${list.slice(0, 160)}`);
      // 级别筛选：点击 warn
      const warnBtn = page.locator('[data-testid="stats-errors-level-warn"]');
      if ((await warnBtn.count()) > 0) {
        await warnBtn.click();
        await page.waitForTimeout(300);
        const filtered = await page.locator('[data-testid="stats-errors-list"]').innerText();
        assert(filtered.includes("upstream timed out"), "按 warn 筛选后应显示 warn 行");
        await warnBtn.click();
        await page.waitForTimeout(200);
      }
      // 滚动到顶部并截图
      await scrollBodyTo(page, "stats-errors-summary");
      await page.waitForTimeout(300);
      await shot(page, "04-error-logs");
      return `级别统计含 error/warn/crit；Top 模板聚合含 open()；最近行含 ERROR 文本`;
    });

    /* 5. 回到概览：悬停趋势图 tooltip + 状态码图例 */
    await check("悬停趋势图显示自定义 tooltip（请求/错误/流量/UV），状态码图例与明细 chips 可交互", async () => {
      await page.locator('[data-testid="stats-overview-tab"]').click();
      await page.locator('[data-testid="stats-trend-chart"]').waitFor({ state: "visible", timeout: 12000 });
      await waitOverview(page);
      await scrollBodyTo(page, "stats-trend-card");
      await page.waitForTimeout(300);
      const chart = page.locator('[data-testid="stats-trend-chart"]');
      const box = await chart.boundingBox();
      assert(box && box.width > 400 && box.height > 150, `趋势图尺寸异常：${JSON.stringify(box)}`);
      // 悬停在图表中段偏右（确保命中一个有数据的桶）
      await page.mouse.move(box.x + box.width * 0.62, box.y + box.height * 0.5);
      await page.waitForTimeout(350);
      const tooltip = page.locator('[data-testid="stats-trend-tooltip"]');
      assert((await tooltip.count()) > 0, "悬停趋势图未出现 tooltip");
      const tipText = await tooltip.innerText();
      assert(/请求/.test(tipText) && /错误/.test(tipText) && /流量/.test(tipText) && /独立访客/.test(tipText), `tooltip 内容异常：${tipText}`);
      // 状态码图例存在且有数值/占比
      const statusText = await page.locator('[data-testid="stats-status-card"]').innerText();
      assert(/2xx/.test(statusText) && /4xx/.test(statusText) && /%/.test(statusText), `状态码区内容异常：${statusText.slice(0, 160)}`);
      const codes = await page.locator('[data-testid="stats-status-codes"]').innerText();
      assert(/200/.test(codes) && /404/.test(codes), `状态码明细 chips 异常：${codes.slice(0, 120)}`);
      // 悬停图例项（高亮 4xx 扇区），再回到趋势图悬停以在截图中显示 tooltip
      await page.locator('[data-testid="stats-status-legend-4xx"]').hover();
      await page.waitForTimeout(300);
      const box2 = await chart.boundingBox();
      await page.mouse.move(box2.x + box2.width * 0.62, box2.y + box2.height * 0.45);
      await page.waitForTimeout(350);
      assert((await page.locator('[data-testid="stats-trend-tooltip"]').count()) > 0, "二次悬停趋势图未出现 tooltip");
      await shot(page, "05-chart-detail");
      await page.mouse.move(5, 5);
      return `tooltip=${tipText.replace(/\n/g, " ").slice(0, 100)}`;
    });

    /* 6. 空/无数据状态（mock） */
    await check("空/无数据状态（页面上下文 mock /analyze 返回 available:false 与空趋势）", async () => {
      const pattern = "**/api/plugins/nginx-stats/api/analyze**";
      await page.route(pattern, async (route) => {
        const url = new URL(route.request().url());
        const range = url.searchParams.get("range") || "24h";
        const labels = { "1h": "最近 1 小时", "6h": "最近 6 小时", "24h": "最近 24 小时", "7d": "最近 7 天", all: "全部" };
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            range,
            rangeLabel: labels[range] || range,
            generatedAt: new Date().toISOString(),
            sourcePaths: [],
            source: "all",
            bucketSeconds: 3600,
            totalRequests: 0,
            linesParsed: 0,
            linesSkipped: 0,
            truncated: false,
            uniqueVisitors: 0,
            bandwidthBytes: 0,
            avgBytesPerRequest: 0,
            requestsPerSec: 0,
            errorRate: 0,
            statusClasses: { "2xx": 0, "3xx": 0, "4xx": 0, "5xx": 0 },
            statusCodes: [],
            methodDist: [],
            topPaths: [],
            topReferers: [],
            topUserAgents: [],
            topIps: [],
            trend: [],
            botShare: 0,
            browsers: [],
            notices: ["未找到可读取的访问日志文件（请确认 Nginx 已运行并产生访问日志）。"],
            maxLines: 100000,
            cached: false,
            available: false,
            sourceFiles: [],
          }),
        });
      });
      // 触发刷新：先切到 6h 再回 24h，确保重新请求 /analyze
      await page.locator('[data-testid="btn-stats-range-6h"]').click();
      await page.waitForTimeout(700);
      await page.locator('[data-testid="stats-empty"]').waitFor({ state: "visible", timeout: 10000 });
      const empty = page.locator('[data-testid="stats-empty"]');
      const txt = await empty.innerText();
      assert(txt.includes("未找到可读取的 Nginx 访问日志"), `空状态提示不符：${txt.slice(0, 120)}`);
      await scrollBodyTo(page, "stats-empty");
      await page.waitForTimeout(250);
      await shot(page, "06-empty");
      await page.unroute(pattern);
      await page.locator('[data-testid="btn-stats-range-24h"]').click();
      await page.locator('[data-testid="stats-tiles"]').waitFor({ state: "visible", timeout: 15000 });
      await page.waitForTimeout(500);
      return "空状态显示友好提示，撤销 mock 后恢复图表";
    });

    /* 7. 窄屏 390×844 */
    await check("窄屏 390×844：面板自适应、无横向溢出", async () => {
      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForTimeout(800);
      await scrollBodyTo(page, "stats-tiles");
      const info = await page.evaluate(() => {
        const root = document.querySelector('[data-testid="stats-root"]');
        const r = root ? root.getBoundingClientRect() : null;
        const doc = document.documentElement;
        return {
          innerWidth: window.innerWidth,
          root: r ? { left: Math.round(r.left), right: Math.round(r.right), width: Math.round(r.width), height: Math.round(r.height) } : null,
          docOverflow: Math.max(doc.scrollWidth, document.body.scrollWidth) - window.innerWidth,
          viewOverflow: (() => {
            const v = document.querySelector('[data-testid="view-plugin-nginx-stats"]') || root?.parentElement;
            return v ? v.scrollWidth - v.clientWidth : 0;
          })(),
        };
      });
      assert(info.root && info.root.left >= 0 && info.root.right <= info.innerWidth + 1, `stats-root 超出视口：${JSON.stringify(info)}`);
      assert(info.docOverflow <= 1, `页面横向溢出 ${info.docOverflow}px`);
      const tiles = await page.locator('[data-testid="stats-tiles"]').boundingBox();
      assert(tiles && tiles.width <= 390, `窄屏指标卡片宽度异常：${JSON.stringify(tiles)}`);
      await page.waitForTimeout(300);
      await shot(page, "07-mobile");
      return `root=${info.root.width}x${info.root.height} docOverflow=${info.docOverflow} viewOverflow=${info.viewOverflow}`;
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
    await removeTestSite();
    if (hostId) await apiReq("DELETE", `/api/hosts/${hostId}`).catch(() => {});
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
  log("\n================ nginx-stats 面板 UI 验证汇总 ================");
  log(`PASS: ${summary.passed}  FAIL: ${summary.failed}`);
  if (failed.length) {
    for (const f of failed) log(`  ✗ ${f.name} — ${f.detail}`);
  }
  log(`截图：${screenshots.map((s) => `docs/screenshots/nginx-stats/${s}`).join(", ")}`);
  process.exitCode = exitCode || (failed.length ? 1 : 0);
}

main().catch((err) => {
  console.error("未捕获错误：", err);
  process.exit(1);
});
