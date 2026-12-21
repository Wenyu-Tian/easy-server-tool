#!/usr/bin/env node
/**
 * NEBULA Console (Go + Vite SPA) — 内置 Docker 管理插件面板 Playwright 真实浏览器验收脚本
 *
 * 安全约束：
 *   - 本机已有容器 `ai-oss-postgres` 及其卷/镜像/网络属于其他项目，全程**只读**展示，绝不操作。
 *   - 本脚本创建的测试资源统一前缀 `nebula-dtest-`（容器 nebula-dtest-ui / 网络 nebula-dtest-ui-net / 卷 nebula-dtest-ui-vol）；
 *     UI 删除流程之外，finally 仅清理该前缀资源。
 *
 * 流程（端口 3416；临时 DATA_DIR；NEBULA_AUTH_DISABLED=1）：
 *   1. 构建前端 + Go 二进制并启动临时服务；创建 127.0.0.1 测试主机（ubuntu + ~/.ssh/id_ed25519）
 *   2. 导航 nav-plugin-docker-manager → 面板加载状态与容器列表（含 ai-oss-postgres 只读展示）→ 01-docker-overview.png
 *   3. 运行容器对话框：填镜像/名称/端口/环境变量（值切换眼睛）→ 提交创建 nebula-dtest-ui → 卡片出现 running
 *      → 02-docker-run-dialog.png / 03-container-created.png
 *   4. 打开日志对话框 → 04-container-logs.png
 *   5. 详情对话框（脱敏 env 显示 ***）→ 05-container-detail.png
 *   6. 停止按钮 → exited 状态徽章 → 06-container-stopped.png
 *   7. 删除确认框（含强制开关）→ 删除 → 07-container-removed.png
 *   8. 镜像 Tab → 08-images-tab.png（含 pull 对话框截图 08b）
 *   9. 网络 Tab + 新建网络对话框 → 09-networks-tab.png（创建/删除测试网络）
 *  10. 卷 Tab + 新建卷对话框 → 10-volumes-tab.png（创建/删除测试卷）
 *  11. 未安装空状态（mock /status installed:false）→ 11b-not-installed.png
 *  12. 窄屏 390×844 → 11-mobile.png
 *  13. 断言 console error 0 / pageerror 0 / 失败请求 0；清理测试资源、临时主机与临时数据
 *
 * 用法：
 *   node scripts/verify-dockermgr-ui.mjs
 *   node scripts/verify-dockermgr-ui.mjs --skip-build
 *   node scripts/verify-dockermgr-ui.mjs --headed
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
const SHOTS_DIR = path.join(ROOT, "docs", "screenshots", "docker");
const REPORT_PATH = path.join(SHOTS_DIR, "report.json");
const SERVER_BIN = "/tmp/nebula-dockermgr-ui-verify";
const SERVER_LOG = "/tmp/nebula-dockermgr-ui-verify-server.log";
const PORT = Number(process.env.DOCKER_UI_PORT || 3416);
const BASE = `http://127.0.0.1:${PORT}`;
const PREFIX = "nebula-dtest-";
const CONTAINER_NAME = `${PREFIX}ui`;
const NET_NAME = `${PREFIX}ui-net`;
const VOL_NAME = `${PREFIX}ui-vol`;
const UI_HOST_PORT = 18102;
const UI_CONTAINER_PORT = 5432;
const PG_CONTAINER = "ai-oss-postgres";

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

async function localSh(command, timeout = 30000) {
  const r = await runCmd("bash", ["-c", command], { timeout });
  return { code: r.code, out: (r.stdout + r.stderr).trim() };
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
  if (await isPortOpen(PORT)) throw new Error(`端口 ${PORT} 已被占用，请停止占用进程或设置 DOCKER_UI_PORT`);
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
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "nebula-dockermgr-ui-data-"));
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

async function createTestHost() {
  const key = fs.readFileSync(path.join(os.homedir(), ".ssh", "id_ed25519"), "utf8");
  const created = await apiReq("POST", "/api/hosts", {
    name: "Docker 面板测试主机",
    host: "127.0.0.1",
    port: 22,
    username: "ubuntu",
    authType: "privateKey",
    privateKey: key,
    group: "测试环境",
    notes: "verify-dockermgr-ui.mjs 自动化 UI 校验本地 SSH 测试主机",
  });
  assert(created.status === 201 && created.data?.host?.id, `创建测试主机失败：${created.status} ${created.text}`);
  return created.data.host;
}

/** 只清理带 nebula-dtest- 前缀的测试资源。 */
async function cleanupDtest() {
  const ids = await localSh(`docker ps -aq --filter 'name=^/${PREFIX}'`);
  for (const id of ids.out.split(/\s+/).filter(Boolean)) {
    await localSh(`docker rm -f ${JSON.stringify(id)}`);
  }
  const nets = await localSh(`docker network ls --format '{{.Name}}' | grep '^${PREFIX}' || true`);
  for (const n of nets.out.split(/\s+/).filter(Boolean)) {
    await localSh(`docker network rm ${JSON.stringify(n)}`);
  }
  const vols = await localSh(`docker volume ls --format '{{.Name}}' | grep '^${PREFIX}' || true`);
  for (const v of vols.out.split(/\s+/).filter(Boolean)) {
    await localSh(`docker volume rm ${JSON.stringify(v)}`);
  }
}

async function fingerprintPg() {
  const r = await localSh(`docker inspect --format '{{.Id}}|{{.State.Status}}|{{.State.StartedAt}}|{{.Image}}|{{.HostConfig.Binds}}|{{json .NetworkSettings.Ports}}' ${PG_CONTAINER} 2>/dev/null`);
  const m = await localSh(`docker inspect --format '{{json .Mounts}}' ${PG_CONTAINER} 2>/dev/null`);
  return `${r.out}||${m.out}`;
}

async function openDockerPanel(page) {
  // Hub 导航瘦身兼容：插件面板入口在 Hub 卡片（data-nav-testid）或「更多」下拉中
  const { clickNavTestId } = await import("./lib/nav-compat.mjs");
  await clickNavTestId(page, "nav-plugin-docker-manager");
  await page.locator('[data-testid="docker-root"]').waitFor({ state: "visible", timeout: 12000 });
}

async function waitPanelReady(page) {
  await page
    .locator('[data-testid="docker-status-overview"], [data-testid="docker-not-installed"], [data-testid="docker-not-running"]')
    .first()
    .waitFor({ state: "visible", timeout: 30000 });
  await page.waitForTimeout(500);
}

async function pickTestImage() {
  const r = await localSh("docker images --format '{{.Repository}}:{{.Tag}}'");
  const tags = r.out.split(/\s+/).filter(Boolean);
  for (const cand of ["busybox:latest", "alpine:3.20", "postgres:16"]) {
    if (tags.includes(cand)) return cand;
  }
  return tags[0] || "busybox:latest";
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

  const pgFingerprintBefore = await fingerprintPg();
  const testImage = await pickTestImage();
  log(`[docker] 测试镜像：${testImage}`);

  let browser = null;
  let hostId = "";
  let exitCode = 0;
  try {
    await cleanupDtest();
    await startServer();
    const host = await createTestHost();
    hostId = host.id;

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

    /* 1. 导航进入 Docker 面板 */
    await check("导航 nav-plugin-docker-manager 打开 Docker 面板：状态概览 + 容器列表含 ai-oss-postgres（只读）", async () => {
      await openDockerPanel(page);
      await waitPanelReady(page);
      const badge = page.locator('[data-testid="docker-engine-badge"]').first();
      await badge.waitFor({ state: "visible", timeout: 10000 });
      const state = await badge.getAttribute("data-state");
      assert(state === "running", `引擎状态期望 running，实际 ${state}`);
      const ver = await page.locator('[data-testid="docker-version"]').first().innerText();
      assert(/Docker\s*29\./.test(ver), `版本=${ver}`);
      for (const id of [
        "docker-host-select",
        "btn-docker-refresh",
        "docker-auto-refresh",
        "docker-status-overview",
        "docker-tab-containers",
        "docker-tab-images",
        "docker-tab-networks",
        "docker-tab-volumes",
        "input-docker-search",
        "btn-docker-run-container",
      ]) {
        assert((await page.locator(`[data-testid="${id}"]`).count()) > 0, `缺少 data-testid=${id}`);
      }
      const pgCard = page.locator(`[data-testid="container-card-${PG_CONTAINER}"]`).first();
      await pgCard.waitFor({ state: "visible", timeout: 15000 });
      const pgState = await pgCard.getAttribute("data-state");
      assert(pgState === "running", `${PG_CONTAINER} 卡片状态=${pgState}`);
      const pgText = await pgCard.innerText();
      assert(pgText.includes("postgres:16") && pgText.includes("5433→5432/tcp"), `ai-oss-postgres 卡片内容异常：${pgText.slice(0, 160)}`);
      // 等 stats 数据出现（运行中容器显示 CPU/内存）
      await page.waitForFunction(
        (name) => document.querySelector(`[data-testid="container-stats-${name}"]`) !== null,
        PG_CONTAINER,
        { timeout: 15000 },
      );
      const rootBox = await page.locator('[data-testid="docker-root"]').boundingBox();
      assert(rootBox && rootBox.width > 900 && rootBox.height > 500, `docker-root 尺寸异常：${JSON.stringify(rootBox)}`);
      return `engine=${state} ${ver} · ${PG_CONTAINER} running（只读）`;
    });
    await page.waitForTimeout(400);
    await clearToasts(page);
    await shot(page, "01-docker-overview");

    /* 2. 运行容器对话框 */
    await check("运行容器对话框：镜像/名称/端口/环境变量（值切换眼睛）→ 创建 nebula-dtest-ui 成功 → running 卡片", async () => {
      await page.locator('[data-testid="btn-docker-run-container"]').click();
      const dialog = page.locator('[data-testid="docker-run-dialog"]').first();
      await dialog.waitFor({ state: "visible", timeout: 8000 });
      await page.locator('[data-testid="input-docker-image"]').fill(testImage);
      await page.locator('[data-testid="input-docker-name"]').fill(CONTAINER_NAME);
      await page.locator('[data-testid="input-docker-host-port-0"]').fill(String(UI_HOST_PORT));
      await page.locator('[data-testid="input-docker-container-port-0"]').fill(String(UI_CONTAINER_PORT));
      await page.locator('[data-testid="input-docker-env-key-0"]').fill("POSTGRES_PASSWORD");
      const valInput = page.locator('[data-testid="input-docker-env-value-0"]');
      await valInput.fill("ui-secret-123");
      const typeBefore = await valInput.getAttribute("type");
      assert(typeBefore === "password", `环境变量值初始应为 password 类型，实际 ${typeBefore}`);
      await page.locator('[data-testid="btn-docker-toggle-env-0"]').click();
      const typeAfter = await valInput.getAttribute("type");
      assert(typeAfter === "text", `点击眼睛后应为 text，实际 ${typeAfter}`);
      await page.locator('[data-testid="btn-docker-toggle-env-0"]').click();
      const typeAgain = await valInput.getAttribute("type");
      assert(typeAgain === "password", `再次点击后应回到 password，实际 ${typeAgain}`);
      await page.locator('[data-testid="input-docker-command"]').fill("sleep infinity");
      await page.waitForTimeout(300);
      await clearToasts(page);
      await shot(page, "02-docker-run-dialog");
      const dbox = await dialog.boundingBox();
      assert(dbox && dbox.height <= 900 * 0.88 + 2, `对话框高度超出 88vh：${dbox?.height}`);
      await page.locator('[data-testid="btn-docker-run-submit"]').click();
      await dialog.waitFor({ state: "hidden", timeout: 30000 });
      const card = page.locator(`[data-testid="container-card-${CONTAINER_NAME}"]`).first();
      await card.waitFor({ state: "visible", timeout: 15000 });
      const st = await card.getAttribute("data-state");
      assert(st === "running", `新建容器状态=${st}`);
      const txt = await card.innerText();
      assert(txt.includes(":18102→5432/tcp"), `卡片未显示端口映射：${txt.slice(0, 200)}`);
      assert(txt.includes(testImage), `卡片未显示镜像 ${testImage}`);
      return `容器 ${CONTAINER_NAME} 已创建（${testImage}，127.0.0.1:${UI_HOST_PORT}→${UI_CONTAINER_PORT}）`;
    });
    await page.waitForTimeout(500);
    await clearToasts(page);
    await shot(page, "03-container-created");

    /* 3. 日志对话框 */
    await check("日志对话框：打开 nebula-dtest-ui 日志、切换行数/时间戳、刷新、复制/下载按钮", async () => {
      await page.locator(`[data-testid="btn-container-logs-${CONTAINER_NAME}"]`).click();
      const dialog = page.locator('[data-testid="docker-logs-dialog"]').first();
      await dialog.waitFor({ state: "visible", timeout: 8000 });
      const name = await page.locator('[data-testid="docker-logs-container-name"]').innerText();
      assert(name === CONTAINER_NAME, `日志对话框容器名=${name}`);
      const stateBadge = await page.locator('[data-testid="docker-logs-state"]').innerText();
      assert(stateBadge.includes("运行中"), `日志对话框状态=${stateBadge}`);
      await page.locator('[data-testid="select-docker-log-lines"]').selectOption("100");
      await page.waitForTimeout(500);
      for (const id of ["btn-docker-logs-refresh", "btn-docker-logs-copy", "btn-docker-logs-download", "docker-log-timestamps", "docker-log-autorefresh"]) {
        assert((await page.locator(`[data-testid="${id}"]`).count()) > 0, `缺少 ${id}`);
      }
      const viewerOrEmpty = (await page.locator('[data-testid="docker-log-viewer"]').count()) + (await page.locator('[data-testid="docker-logs-empty"]').count());
      assert(viewerOrEmpty > 0, "日志查看器或空状态未显示");
      await page.locator('[data-testid="docker-log-timestamps"]').click();
      await page.waitForTimeout(600);
      await clearToasts(page);
      await shot(page, "04-container-logs");
      await page.locator('[data-testid="btn-docker-logs-refresh"]').click();
      await page.waitForTimeout(400);
      return "日志对话框正常：容器名/状态徽章/行数选择/时间戳/刷新/复制/下载";
    });

    /* 4. 详情对话框 */
    await check("详情对话框：基本信息/端口与网络/挂载/环境变量脱敏（POSTGRES_PASSWORD=***）/标签/原始 JSON", async () => {
      // 关闭日志对话框
      await page.keyboard.press("Escape");
      await page.locator('[data-testid="docker-logs-dialog"]').waitFor({ state: "hidden", timeout: 5000 });
      await page.locator(`[data-testid="btn-container-detail-${CONTAINER_NAME}"]`).click();
      const dialog = page.locator('[data-testid="docker-detail-dialog"]').first();
      await dialog.waitFor({ state: "visible", timeout: 8000 });
      await page.locator('[data-testid="docker-detail-env"]').waitFor({ state: "visible", timeout: 12000 });
      const envText = await page.locator('[data-testid="docker-detail-env"]').innerText();
      assert(envText.includes("POSTGRES_PASSWORD") && envText.includes("***"), `环境变量未显示脱敏 ***：${envText.slice(0, 200)}`);
      const dialogText = await dialog.innerText();
      assert(!dialogText.includes("ui-secret-123"), "详情对话框中泄漏了环境变量明文");
      for (const id of ["docker-detail-basic", "docker-detail-network", "docker-detail-mounts", "docker-detail-env", "docker-detail-labels"]) {
        assert((await page.locator(`[data-testid="${id}"]`).count()) > 0, `缺少 ${id}`);
      }
      const netText = await page.locator('[data-testid="docker-detail-network"]').innerText();
      assert(netText.includes("5432") && netText.includes(String(UI_HOST_PORT)), `端口表异常：${netText.slice(0, 160)}`);
      await page.locator('[data-testid="docker-detail-raw-toggle"]').click();
      await page.locator('[data-testid="docker-detail-raw"]').waitFor({ state: "visible", timeout: 5000 });
      const raw = await page.locator('[data-testid="docker-detail-raw"]').innerText();
      assert(raw.includes('"Id"') && raw.includes("POSTGRES_PASSWORD=***") && !raw.includes("ui-secret-123"), "原始 inspect JSON 未脱敏");
      await page.waitForTimeout(300);
      await clearToasts(page);
      await shot(page, "05-container-detail");
      await page.locator('[data-testid="btn-docker-detail-close"]').click();
      await dialog.waitFor({ state: "hidden", timeout: 5000 });
      return "详情分区齐全，env 与原始 JSON 均脱敏为 ***";
    });

    /* 5. 运行中容器的删除确认框（含强制删除开关，仅查看后取消） */
    await check("运行中容器的删除确认框：显示强制删除（-f）开关，未开启时确认按钮禁用（查看后取消）", async () => {
      await page.locator(`[data-testid="btn-container-remove-${CONTAINER_NAME}"]`).click();
      const dlg = page.locator('[data-testid="docker-remove-dialog"]').first();
      await dlg.waitFor({ state: "visible", timeout: 6000 });
      const forceSwitch = page.locator('[data-testid="docker-remove-force"]').first();
      await forceSwitch.waitFor({ state: "visible", timeout: 5000 });
      const confirmDisabled = await page.locator('[data-testid="btn-docker-remove-confirm"]').isDisabled();
      assert(confirmDisabled === true, "运行中容器未开启强制删除时确认按钮应禁用");
      await forceSwitch.click();
      const afterForce = await page.locator('[data-testid="btn-docker-remove-confirm"]').isDisabled();
      assert(afterForce === false, "开启强制删除后确认按钮应可用");
      await page.waitForTimeout(250);
      await clearToasts(page);
      await shot(page, "07a-remove-dialog-force");
      await page.locator('[data-testid="btn-docker-remove-cancel"]').click();
      await dlg.waitFor({ state: "hidden", timeout: 5000 });
      const still = await page.locator(`[data-testid="container-card-${CONTAINER_NAME}"]`).first().getAttribute("data-state");
      assert(still === "running", `取消后容器状态应仍为 running，实际 ${still}`);
      return "强制删除开关展示，确认按钮随开关启用/禁用，取消后容器保持 running";
    });

    /* 6. 停止容器 */
    await check("停止按钮 → 容器 exited 状态徽章 → 06-container-stopped.png", async () => {
      const card = page.locator(`[data-testid="container-card-${CONTAINER_NAME}"]`).first();
      await page.locator(`[data-testid="btn-container-stop-${CONTAINER_NAME}"]`).click();
      await page.waitForFunction(
        (name) => document.querySelector(`[data-testid="container-card-${name}"]`)?.getAttribute("data-state") === "exited",
        CONTAINER_NAME,
        { timeout: 30000 },
      );
      await page.waitForTimeout(700);
      const stateText = await page.locator(`[data-testid="container-state-${CONTAINER_NAME}"]`).innerText();
      assert(stateText.includes("已停止"), `状态徽章=${stateText}`);
      const statusText = await page.locator(`[data-testid="container-status-${CONTAINER_NAME}"]`).innerText();
      assert(/Exited/.test(statusText), `状态文本=${statusText}`);
      assert((await page.locator(`[data-testid="btn-container-start-${CONTAINER_NAME}"]`).count()) > 0, "停止后应显示启动按钮");
      await clearToasts(page);
      await shot(page, "06-container-stopped");
      return `state=${stateText} status=${statusText}`;
    });

    /* 7. 删除确认（停止态） */
    await check("删除确认框（停止态）→ 确认删除 → 卡片消失 → 07-container-removed.png", async () => {
      await page.locator(`[data-testid="btn-container-remove-${CONTAINER_NAME}"]`).click();
      const dialog = page.locator('[data-testid="docker-remove-dialog"]').first();
      await dialog.waitFor({ state: "visible", timeout: 6000 });
      const txt = await dialog.innerText();
      assert(txt.includes(CONTAINER_NAME), `删除确认框缺少容器名：${txt.slice(0, 100)}`);
      assert(txt.includes("不可撤销"), "删除确认框缺少不可撤销提示");
      assert((await page.locator('[data-testid="docker-remove-force"]').count()) === 0, "已停止容器不应显示强制删除开关");
      await page.waitForTimeout(250);
      await clearToasts(page);
      await shot(page, "07b-remove-dialog");
      await page.locator('[data-testid="btn-docker-remove-confirm"]').click();
      await dialog.waitFor({ state: "hidden", timeout: 15000 });
      await page.waitForFunction((name) => !document.querySelector(`[data-testid="container-card-${name}"]`), CONTAINER_NAME, { timeout: 12000 });
      await page.waitForTimeout(400);
      await clearToasts(page);
      await shot(page, "07-container-removed");
      assert((await page.locator(`[data-testid="container-card-${CONTAINER_NAME}"]`).count()) === 0, "删除后卡片仍存在");
      // 确认 ai-oss-postgres 仍存在且 running（只读）
      const pg = page.locator(`[data-testid="container-card-${PG_CONTAINER}"]`).first();
      await pg.waitFor({ state: "visible", timeout: 8000 });
      assert((await pg.getAttribute("data-state")) === "running", `${PG_CONTAINER} 状态异常`);
      return "确认删除后卡片移除；ai-oss-postgres 仍 running";
    });

    /* 7. 镜像 Tab */
    await check("镜像 Tab：镜像列表（postgres:16 使用数）、拉取镜像对话框", async () => {
      await page.locator('[data-testid="docker-tab-images"]').click();
      await page.locator('[data-testid="docker-images-tab"]').waitFor({ state: "visible", timeout: 8000 });
      await page.locator('[data-testid="docker-image-list"]').waitFor({ state: "visible", timeout: 12000 });
      const text = await page.locator('[data-testid="docker-images-tab"]').innerText();
      assert(text.includes("postgres:16"), `镜像列表缺少 postgres:16：${text.slice(0, 160)}`);
      assert(text.includes("alpine:3.20") || text.includes("busybox:latest"), "镜像列表缺少本地小镜像");
      for (const id of ["btn-docker-pull-image", "input-docker-image-search", "btn-docker-images-refresh"]) {
        assert((await page.locator(`[data-testid="${id}"]`).count()) > 0, `缺少 ${id}`);
      }
      const pgCard = page.locator('[data-testid="image-card-postgres_16"]').first();
      await pgCard.waitFor({ state: "visible", timeout: 8000 });
      const pgTxt = await pgCard.innerText();
      assert(pgTxt.includes("被 1 个容器使用") || /被 \d+ 个容器使用/.test(pgTxt), `postgres:16 使用数徽标缺失：${pgTxt.slice(0, 160)}`);
      await page.waitForTimeout(300);
      await clearToasts(page);
      await shot(page, "08-images-tab");
      await page.locator('[data-testid="btn-docker-pull-image"]').click();
      const dlg = page.locator('[data-testid="docker-pull-dialog"]').first();
      await dlg.waitFor({ state: "visible", timeout: 5000 });
      await page.locator('[data-testid="input-docker-pull-ref"]').fill("hello-world:latest");
      await page.waitForTimeout(300);
      await clearToasts(page);
      await shot(page, "08b-pull-dialog");
      // 校验非法引用被拒绝（不真正拉取）
      await page.locator('[data-testid="input-docker-pull-ref"]').fill("bad;ref");
      await withExpectedError(async () => {
        await page.locator('[data-testid="btn-docker-pull-submit"]').click();
        await page.locator('[data-testid="docker-pull-error"]').waitFor({ state: "visible", timeout: 8000 });
      });
      const errTxt = await page.locator('[data-testid="docker-pull-error"]').innerText();
      assert(errTxt.includes("镜像") || errTxt.includes("不合法"), `拉取错误提示=${errTxt}`);
      await page.locator('[data-testid="btn-docker-pull-cancel"]').click();
      await dlg.waitFor({ state: "hidden", timeout: 5000 });
      return "镜像列表/使用数徽标/拉取对话框/非法引用校验通过";
    });

    /* 8. 网络 Tab */
    await check("网络 Tab：bridge/host/none 内置标记 + 新建网络对话框创建 nebula-dtest-ui-net → 删除", async () => {
      await page.locator('[data-testid="docker-tab-networks"]').click();
      await page.locator('[data-testid="docker-networks-tab"]').waitFor({ state: "visible", timeout: 8000 });
      await page.locator('[data-testid="network-card-bridge"]').waitFor({ state: "visible", timeout: 10000 });
      for (const name of ["bridge", "host", "none"]) {
        const card = page.locator(`[data-testid="network-card-${name}"]`).first();
        assert((await card.getAttribute("data-builtin")) === "true", `${name} 应标记 builtin`);
      }
      const bridgeTxt = await page.locator('[data-testid="network-card-bridge"]').innerText();
      assert(bridgeTxt.includes("内置") && bridgeTxt.includes("子网"), `bridge 卡片内容异常：${bridgeTxt.slice(0, 160)}`);
      const builtinRemoveDisabled = await page.locator('[data-testid="btn-network-remove-bridge"]').isDisabled();
      assert(builtinRemoveDisabled === true, "内置网络删除按钮应禁用");
      await page.locator('[data-testid="btn-docker-create-network"]').click();
      const dlg = page.locator('[data-testid="docker-network-create-dialog"]').first();
      await dlg.waitFor({ state: "visible", timeout: 6000 });
      await page.locator('[data-testid="input-docker-network-name"]').fill(NET_NAME);
      await page.waitForTimeout(300);
      await clearToasts(page);
      await shot(page, "09a-network-create-dialog");
      await page.locator('[data-testid="btn-docker-network-create-submit"]').click();
      await dlg.waitFor({ state: "hidden", timeout: 15000 });
      const card = page.locator(`[data-testid="network-card-${NET_NAME}"]`).first();
      await card.waitFor({ state: "visible", timeout: 10000 });
      assert((await card.getAttribute("data-builtin")) === "false", "新建网络不应为 builtin");
      await page.waitForTimeout(400);
      await clearToasts(page);
      await shot(page, "09-networks-tab");
      // 删除测试网络
      await page.locator(`[data-testid="btn-network-remove-${NET_NAME}"]`).click();
      const rdlg = page.locator('[data-testid="docker-network-remove-dialog"]').first();
      await rdlg.waitFor({ state: "visible", timeout: 6000 });
      await page.locator('[data-testid="btn-docker-network-remove-confirm"]').click();
      await rdlg.waitFor({ state: "hidden", timeout: 15000 });
      await page.waitForFunction((n) => !document.querySelector(`[data-testid="network-card-${n}"]`), NET_NAME, { timeout: 10000 });
      return `bridge/host/none 内置 · 创建 ${NET_NAME} → 删除成功`;
    });

    /* 9. 卷 Tab */
    await check("卷 Tab：列表（ai-oss-pgdata 使用中）+ 新建卷 nebula-dtest-ui-vol → 删除", async () => {
      await page.locator('[data-testid="docker-tab-volumes"]').click();
      await page.locator('[data-testid="docker-volumes-tab"]').waitFor({ state: "visible", timeout: 8000 });
      await page.locator('[data-testid="volume-card-ai-oss-pgdata"]').waitFor({ state: "visible", timeout: 10000 });
      const pgVolTxt = await page.locator('[data-testid="volume-card-ai-oss-pgdata"]').innerText();
      assert(pgVolTxt.includes("被 1 个容器使用") || /被 \d+ 个容器使用/.test(pgVolTxt), `ai-oss-pgdata 使用数缺失：${pgVolTxt.slice(0, 160)}`);
      await page.locator('[data-testid="btn-docker-create-volume"]').click();
      const dlg = page.locator('[data-testid="docker-volume-create-dialog"]').first();
      await dlg.waitFor({ state: "visible", timeout: 6000 });
      await page.locator('[data-testid="input-docker-volume-name"]').fill(VOL_NAME);
      await page.waitForTimeout(300);
      await clearToasts(page);
      await shot(page, "10a-volume-create-dialog");
      await page.locator('[data-testid="btn-docker-volume-create-submit"]').click();
      await dlg.waitFor({ state: "hidden", timeout: 15000 });
      const card = page.locator(`[data-testid="volume-card-${VOL_NAME}"]`).first();
      await card.waitFor({ state: "visible", timeout: 10000 });
      const txt = await card.innerText();
      assert(txt.includes("未使用") && txt.includes("/var/lib/docker/volumes/"), `新建卷卡片异常：${txt.slice(0, 160)}`);
      await page.waitForTimeout(400);
      await clearToasts(page);
      await shot(page, "10-volumes-tab");
      await page.locator(`[data-testid="btn-volume-remove-${VOL_NAME}"]`).click();
      const rdlg = page.locator('[data-testid="docker-volume-remove-dialog"]').first();
      await rdlg.waitFor({ state: "visible", timeout: 6000 });
      await page.locator('[data-testid="btn-docker-volume-remove-confirm"]').click();
      await rdlg.waitFor({ state: "hidden", timeout: 15000 });
      await page.waitForFunction((n) => !document.querySelector(`[data-testid="volume-card-${n}"]`), VOL_NAME, { timeout: 10000 });
      return `ai-oss-pgdata 使用中 · 创建 ${VOL_NAME} → 删除成功`;
    });

    /* 10. 未安装空状态（mock） */
    await check("未安装空状态（mock /status installed:false → 引导软件中心/apt 安装）", async () => {
      const pattern = "**/api/plugins/docker-manager/api/status**";
      await page.route(pattern, async (route) => {
        const url = new URL(route.request().url());
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            hostId: url.searchParams.get("hostId") || hostId,
            installed: false,
            running: false,
            containers: { total: 0, running: 0, paused: 0, stopped: 0, exited: 0 },
            images: 0,
            volumes: 0,
            networks: 0,
            error: "未检测到 Docker（command -v docker 失败）",
          }),
        });
      });
      await page.locator('[data-testid="docker-tab-containers"]').click();
      await page.waitForTimeout(200);
      await page.locator('[data-testid="btn-docker-refresh"]').click();
      const empty = page.locator('[data-testid="docker-not-installed"]').first();
      await empty.waitFor({ state: "visible", timeout: 10000 });
      const txt = await empty.innerText();
      assert(txt.includes("尚未安装 Docker") && txt.includes("apt install"), `未安装空状态内容=${txt.slice(0, 120)}`);
      assert((await page.locator('[data-testid="btn-docker-open-software"]').count()) > 0, "缺少前往软件中心按钮");
      await page.waitForTimeout(300);
      await clearToasts(page);
      await shot(page, "11b-not-installed");
      await page.unroute(pattern);
      await page.locator('[data-testid="btn-docker-refresh"]').click();
      await page.locator('[data-testid="docker-status-overview"]').waitFor({ state: "visible", timeout: 15000 });
      await page.locator('[data-testid="docker-container-list"]').waitFor({ state: "visible", timeout: 15000 });
      return "未安装空状态卡显示引导（mock）";
    });

    /* 11. 窄屏 390×844 */
    await check("窄屏 390×844：面板自适应无横向溢出，运行容器对话框可用", async () => {
      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForTimeout(800);
      const info = await page.evaluate(() => {
        const root = document.querySelector('[data-testid="docker-root"]');
        const r = root ? root.getBoundingClientRect() : null;
        const doc = document.documentElement;
        return {
          innerWidth: window.innerWidth,
          root: r ? { left: Math.round(r.left), right: Math.round(r.right), width: Math.round(r.width), height: Math.round(r.height) } : null,
          docOverflow: Math.max(doc.scrollWidth, document.body.scrollWidth) - window.innerWidth,
          viewOverflow: (() => {
            const v = document.querySelector('[data-testid="view-plugin-docker-manager"]') || root?.parentElement;
            return v ? v.scrollWidth - v.clientWidth : 0;
          })(),
        };
      });
      assert(info.root && info.root.left >= 0 && info.root.right <= info.innerWidth + 1, `docker-root 超出视口：${JSON.stringify(info)}`);
      assert(info.docOverflow <= 1, `页面横向溢出 ${info.docOverflow}px`);
      await page.waitForTimeout(300);
      await clearToasts(page);
      await shot(page, "11-mobile");
      const runBtn = page.locator('[data-testid="btn-docker-run-container"]:visible').first();
      await runBtn.click();
      const dialog = page.locator('[data-testid="docker-run-dialog"]').first();
      await dialog.waitFor({ state: "visible", timeout: 8000 });
      await page.waitForTimeout(500);
      const dbox = await dialog.boundingBox();
      assert(dbox && dbox.x >= -1 && dbox.x + dbox.width <= 391, `窄屏对话框超出视口：${JSON.stringify(dbox)}`);
      assert(dbox.y >= -1 && dbox.y + dbox.height <= 845, `窄屏对话框高度超出视口：${JSON.stringify(dbox)}`);
      await clearToasts(page);
      await shot(page, "11c-mobile-run-dialog");
      await page.keyboard.press("Escape");
      await dialog.waitFor({ state: "hidden", timeout: 5000 });
      return `root=${info.root.width}x${info.root.height} docOverflow=${info.docOverflow} dialog=${Math.round(dbox.width)}x${Math.round(dbox.height)}`;
    });

    /* 12. 自动断言：无 console error / pageerror / 失败请求 */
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
      await cleanupDtest();
    } catch {
      /* ignore */
    }
    if (hostId) {
      await apiReq("DELETE", `/api/hosts/${hostId}`).catch(() => {});
    }
    await stopServer();
    if (dataDir) {
      try {
        fs.rmSync(dataDir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
    const pgFingerprintAfter = await fingerprintPg().catch(() => "");
    const pgSame = pgFingerprintAfter === pgFingerprintBefore;
    if (!pgSame) {
      fail("保护确认", `${PG_CONTAINER} 指纹发生变化！`);
    } else {
      pass("清理与保护确认：nebula-dtest-* 资源已清理，ai-oss-postgres 指纹未变化", `${PG_CONTAINER} 全程只读未触碰`);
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
  log("\n================ Docker 面板 UI 验证汇总 ================");
  log(`PASS: ${summary.passed}  FAIL: ${summary.failed}`);
  if (failed.length) {
    for (const f of failed) log(`  ✗ ${f.name} — ${f.detail}`);
  }
  log(`截图：${screenshots.map((s) => `docs/screenshots/docker/${s}`).join(", ")}`);
  process.exitCode = exitCode || (failed.length ? 1 : 0);
}

main().catch((err) => {
  console.error("未捕获错误：", err);
  process.exit(1);
});
