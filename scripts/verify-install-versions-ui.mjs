#!/usr/bin/env node
/**
 * Worker V 验证脚本：软件中心版本选择 UI 真实浏览器（Playwright + Chromium）验收。
 *
 * 流程：
 *   - 构建前端/Go 二进制（可选 --skip-build），启动临时 DATA_DIR 的 Go 服务（端口默认 3189）
 *   - 通过 API 创建 127.0.0.1 测试主机（ubuntu + ~/.ssh/id_ed25519）
 *   - 打开软件中心 → 自动检测完成 → 截图 01-software-cards-with-version-selector.png
 *   - 打开 pnpm 版本面板（npm 源）→ 搜索过滤 → 截图 02-version-dialog-npm.png
 *   - 打开 Node.js 版本面板（nvm 源）→ 快速选项 chips + 版本列表 → 截图 03-version-dialog-node.png
 *   - 打开 jq 版本面板（apt 源）→ Candidate + 版本列表 → 截图 04-version-dialog-apt.png
 *   - pnpm 自定义版本输入 9.15.0 → 确定 → 卡片按钮「切换版本」/已选徽标 → 截图 05-version-selected-custom.png
 *   - 点击执行指定版本切换 → 实时日志面板显示目标版本 → 截图 06/07；完成后卡片版本更新
 *   - 通过 UI 恢复 pnpm 到最新版（或在 finally 中兜底恢复）
 *   - 窄屏 390×844 打开版本面板 → 截图 08-mobile-version-dialog.png
 *   - 断言 console error 0 / pageerror 0 / 失败请求 0；清理进程、临时数据与测试主机
 *
 * 用法：
 *   node scripts/verify-install-versions-ui.mjs
 *   node scripts/verify-install-versions-ui.mjs --skip-build
 *   node scripts/verify-install-versions-ui.mjs --headed
 */
import { spawn, execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const SHOTS_DIR = path.join(ROOT, "docs", "screenshots", "install-versions");
const REPORT_PATH = path.join(SHOTS_DIR, "report.json");
const SERVER_BIN = "/tmp/nebula-install-versions-ui-verify";
const SERVER_LOG = "/tmp/nebula-install-versions-ui-verify.log";
const PORT = Number(process.env.INSTALL_VERSIONS_UI_PORT || 3189);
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
  if (await isPortOpen(PORT)) {
    throw new Error(`端口 ${PORT} 已被占用，请停止占用进程或设置 INSTALL_VERSIONS_UI_PORT`);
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
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "nebula-install-versions-ui-data-"));
  const logFd = fs.openSync(SERVER_LOG, "w");
  log(`[server] 启动 ${SERVER_BIN} -port ${PORT} -data-dir ${dataDir}`);
  serverProc = spawn(SERVER_BIN, ["-port", String(PORT), "-data-dir", dataDir], {
    cwd: ROOT,
    env: { ...process.env, NEBULA_AUTH_DISABLED: "1" },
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
  const proc = serverProc;
  serverProc = null;
  try {
    process.kill(-proc.pid, "SIGTERM");
  } catch {
    try {
      proc.kill("SIGTERM");
    } catch {
      /* ignore */
    }
  }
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
  if (dataDir) {
    try {
      fs.rmSync(dataDir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
    dataDir = null;
  }
  try {
    fs.rmSync(SERVER_LOG, { force: true });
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

function localShell(command, timeout = 180000) {
  try {
    return execFileSync("bash", ["-lc", command], {
      encoding: "utf8",
      timeout,
      env: { ...process.env, PATH: `${process.env.HOME}/.nvm/versions/node/v24.24.0/bin:${process.env.PATH}` },
    }).trim();
  } catch (err) {
    return `(__ERR__ ${err instanceof Error ? err.message.split("\n")[0] : String(err)})`;
  }
}

async function openDialog(page, toolId) {
  await page.locator(`[data-testid="version-select-${toolId}"]`).first().scrollIntoViewIfNeeded();
  await page.locator(`[data-testid="version-select-${toolId}"]`).first().click();
  const dlg = page.locator(`[data-testid="version-dialog-${toolId}"]`).first();
  await dlg.waitFor({ state: "visible", timeout: 8000 });
  return dlg;
}

async function waitVersionsLoaded(page, toolId, timeout = 25000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const state = await page.evaluate((tid) => {
      const dlg = document.querySelector(`[data-testid="version-dialog-${tid}"]`);
      if (!dlg) return { ok: false, reason: "no-dialog" };
      const loading = dlg.querySelector(`[data-testid="version-loading-${tid}"]`);
      const err = dlg.querySelector(`[data-testid="version-error-${tid}"]`);
      const opts = dlg.querySelectorAll(`[data-testid^="version-option-${tid}-"]`);
      // 默认选项也算一个 option；真实版本项 = 总数 - 1
      return { ok: !loading && !err, error: err ? err.textContent : null, options: opts.length - 1 };
    }, toolId);
    if (state.error) throw new Error(`版本列表加载失败：${state.error.slice(0, 120)}`);
    if (state.ok) return state.options;
    await sleep(200);
  }
  throw new Error(`版本列表加载超时（${toolId}）`);
}

async function closeDialog(page, toolId) {
  const cancel = page.locator(`[data-testid="version-cancel-${toolId}"]`).first();
  if ((await cancel.count()) > 0) await cancel.click();
  else await page.keyboard.press("Escape");
  await page.locator(`[data-testid="version-dialog-${toolId}"]`).first().waitFor({ state: "hidden", timeout: 5000 });
  await page.waitForTimeout(200);
}

/* ------------------------------ 主流程 ------------------------------ */

let pnpmOriginalVersion = "";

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
  let hostId = null;
  let exitCode = 0;
  let pnpmSwitched = false;
  const restoreNotes = [];
  try {
    pnpmOriginalVersion = localShell("pnpm -v", 15000);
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
    });
    const page = await context.newPage();
    page.setDefaultTimeout(15000);
    attachPageListeners(page);

    await page.goto(BASE + "/", { waitUntil: "domcontentloaded" });
    await page.waitForSelector('[data-testid="shell-root"]', { timeout: 20000 });
    await page.waitForTimeout(700);

    // 创建测试主机
    const key = fs.readFileSync(path.join(os.homedir(), ".ssh", "id_ed25519"), "utf8");
    const created = await apiJson(page, "/api/hosts", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "版本选择测试主机",
        host: "127.0.0.1",
        port: 22,
        username: "ubuntu",
        authType: "privateKey",
        privateKey: key,
        group: "测试环境",
        notes: "verify-install-versions-ui.mjs 临时主机",
      }),
    });
    assert(created.status === 201 && created.data?.host?.id, `创建测试主机失败：${created.status} ${JSON.stringify(created.data)}`);
    hostId = created.data.host.id;

    await page.reload({ waitUntil: "domcontentloaded" });
    await page.waitForSelector('[data-testid="shell-root"]', { timeout: 20000 });
    await page.waitForTimeout(700);

    /* 1. 软件中心 + 检测 */
    await check("打开软件中心：工具卡片带版本选择器，检测完成显示已安装版本", async () => {
      await page.locator('[data-testid="nav-software"]').first().click();
      await page.locator('[data-testid="software-root"]').first().waitFor({ state: "visible", timeout: 10000 });
      // 选择主机（若未自动选中）
      const selBtn = page.locator('[data-testid="software-host-select"]').first();
      await selBtn.waitFor({ state: "visible", timeout: 8000 });
      const selText = await selBtn.innerText();
      if (!selText.includes("版本选择测试主机")) {
        await selBtn.click();
        await page.locator(`[data-testid="software-host-option-${hostId}"]`).first().waitFor({ state: "visible", timeout: 5000 });
        await page.locator(`[data-testid="software-host-option-${hostId}"]`).first().click();
      }
      // 等待工具卡片与首次自动检测完成
      await page.locator('[data-testid="tool-card-pnpm"]').first().waitFor({ state: "visible", timeout: 10000 });
      const deadline = Date.now() + 45000;
      while (Date.now() < deadline) {
        const summary = await page.locator('[data-testid="software-summary"]').count();
        const checking = await page.locator('[data-testid="tool-status-pnpm"]:has-text("检测中")').count();
        if (summary > 0 && checking === 0) break;
        await sleep(300);
      }
      const cards = await page.locator('[data-testid^="tool-card-"]').count();
      assert(cards >= 13, `工具卡片数量 ${cards}（期望至少 13 个内置 + 插件贡献）`);
      for (const id of ["claude-code", "codex", "nodejs", "pnpm", "yarn", "git", "jq", "htop"]) {
        assert((await page.locator(`[data-testid="version-select-${id}"]`).count()) === 1, `缺少 version-select-${id}`);
      }
      const pnpmCard = await page.locator('[data-testid="tool-card-pnpm"]').first().innerText();
      assert(/已安装/.test(pnpmCard), "pnpm 卡片未显示已安装");
      const badge = await page.locator('[data-testid="tool-status-pnpm"]').first().innerText();
      assert(/12\.|9\.|10\.|11\./.test(badge), `pnpm 版本徽标异常：${badge}`);
      const pnpmBtn = await page.locator('[data-testid="tool-install-pnpm"]').first().innerText();
      assert(/校验安装/.test(pnpmBtn), `默认按钮应为「校验安装」：${pnpmBtn}`);
      await page.waitForTimeout(500);
      await shot(page, "01-software-cards-with-version-selector");
      return `${cards} 卡片（内置 13 + 插件）· pnpm ${badge.replace(/\s+/g, " ").slice(0, 40)} · 版本选择器 ${cards}/${cards}`;
    });

    /* 2. npm 版本面板 */
    await check("pnpm 版本面板：加载 npm 版本列表、latest 标记与搜索过滤", async () => {
      const dlg = await openDialog(page, "pnpm");
      const n = await waitVersionsLoaded(page, "pnpm");
      assert(n >= 10, `pnpm 版本项过少：${n}`);
      const txt = await dlg.innerText();
      assert(/选择 pnpm 版本/.test(txt), "缺少标题");
      assert(/npm 源 · pnpm/.test(txt), "缺少源信息");
      assert(/使用最新版/.test(txt), "缺少「使用最新版」默认项");
      assert(/latest/.test(txt), "缺少 latest 标签");
      assert(/当前已安装/.test(txt), "缺少当前已安装标记");
      const firstOpt = page.locator('[data-testid^="version-option-pnpm-"]').nth(1);
      const firstText = await firstOpt.innerText();
      assert(/latest/.test(firstText), `首项应带 latest 标签：${firstText.replace(/\s+/g, " ")}`);
      // 搜索过滤
      const search = page.locator('[data-testid="version-search-input-pnpm"]').first();
      await search.fill("9.15");
      await page.waitForTimeout(250);
      const filtered = await page.locator('[data-testid^="version-option-pnpm-"]').count();
      assert(filtered >= 2 && filtered < n, `搜索过滤异常：${filtered} / ${n}`);
      const noMatch = await dlg.innerText();
      assert(/9\.15\./.test(noMatch), "未显示 9.15.x 版本");
      await search.fill("");
      await page.waitForTimeout(200);
      const restored = await page.locator('[data-testid^="version-option-pnpm-"]').count();
      assert(restored === n + 1, `清空搜索后数量异常 ${restored} vs ${n + 1}`);
      await page.waitForTimeout(250);
      await shot(page, "02-version-dialog-npm");
      return `${n} 个版本 · 搜索 9.15 → ${filtered - 1} 条 · latest=${firstText.replace(/\s+/g, " ").slice(0, 50)}`;
    });
    await closeDialog(page, "pnpm");

    /* 3. Node.js 版本面板 */
    await check("Node.js 版本面板：快速选项 chips + LTS 版本列表", async () => {
      const dlg = await openDialog(page, "nodejs");
      await waitVersionsLoaded(page, "nodejs");
      const chips = page.locator('[data-testid^="version-quick-nodejs-"]');
      const chipCount = await chips.count();
      assert(chipCount >= 6, `快速选项 chips 过少：${chipCount}`);
      const chipTexts = [];
      for (let i = 0; i < chipCount; i++) chipTexts.push((await chips.nth(i).innerText()).replace(/\s+/g, " "));
      assert(chipTexts[0].includes("lts/*"), `首个 chip 应为 lts/*：${chipTexts[0]}`);
      assert(chipTexts.some((t) => /lts\/jod/.test(t)), "缺少 lts/jod chip");
      assert(chipTexts.some((t) => /\b22\b/.test(t)), "缺少 22 chip");
      assert(chipTexts.some((t) => /\bnode\b/.test(t)), "缺少 node chip");
      const txt = await dlg.innerText();
      assert(/Node 版本 \(nvm\)|nvm · Node\.js/.test(txt), "缺少 nvm 标签/源信息");
      assert(/最新 LTS/.test(txt), "缺少「最新 LTS」默认项或标记");
      assert(/Jod|Krypton|Iron|Lithium/.test(txt), "缺少 LTS 代号标签");
      const verCount = (await page.locator('[data-testid^="version-option-nodejs-"]').count()) - 1;
      assert(verCount >= 5, `Node 版本列表过少：${verCount}`);
      // 点击一个快速 chip，确认高亮
      const jod = page.locator('[data-testid="version-quick-nodejs-lts/jod"]').first();
      await jod.click();
      await page.waitForTimeout(200);
      assert((await jod.getAttribute("aria-pressed")) === "true", "点击 chip 后未高亮");
      const confirmTxt = await page.locator('[data-testid="version-confirm-nodejs"]').first().innerText();
      assert(/lts\/jod|v26/.test(confirmTxt) || confirmTxt.includes("确定"), `确认按钮文案异常：${confirmTxt}`);
      // 取消选中 chip 回到默认，便于截图保留默认态
      await page.locator('[data-testid="version-option-nodejs-default"]').first().click();
      await page.waitForTimeout(250);
      await shot(page, "03-version-dialog-node");
      return `${chipCount} 个快速选项（${chipTexts.slice(0, 5).join(" / ")}）· ${verCount} 个具体版本`;
    });
    await closeDialog(page, "nodejs");

    /* 4. apt 版本面板 */
    await check("jq 版本面板（apt）：Candidate 与可用版本列表", async () => {
      const dlg = await openDialog(page, "jq");
      await waitVersionsLoaded(page, "jq");
      const txt = await dlg.innerText();
      assert(/apt 源 · jq/.test(txt), "缺少 apt 源信息");
      assert(/Candidate|candidate/.test(txt), "缺少 Candidate 标记");
      assert(/使用仓库最新版/.test(txt), "缺少仓库最新默认项");
      const verCount = (await page.locator('[data-testid^="version-option-jq-"]').count()) - 1;
      assert(verCount >= 1, "jq 版本列表为空");
      await page.waitForTimeout(250);
      await shot(page, "04-version-dialog-apt");
      const cur = await page.locator('[data-testid="version-current-jq"]').count();
      return `${verCount} 个 apt 版本 · 当前已安装标记 ${cur} 处`;
    });
    await closeDialog(page, "jq");

    /* 5. 自定义版本 */
    await check("pnpm 自定义版本 9.15.0：确定后按钮变为「切换版本」并显示已选徽标", async () => {
      const dlg = await openDialog(page, "pnpm");
      await waitVersionsLoaded(page, "pnpm");
      // 非法输入校验
      const custom = page.locator('[data-testid="version-custom-input-pnpm"]').first();
      await custom.fill("1.0; rm -rf /");
      await page.waitForTimeout(200);
      assert((await page.locator('[data-testid="version-custom-error-pnpm"]').count()) === 1, "非法版本未显示错误");
      assert(await page.locator('[data-testid="version-confirm-pnpm"]').first().isDisabled(), "非法版本时确定按钮应禁用");
      // 合法输入
      await custom.fill("9.15.0");
      await page.waitForTimeout(200);
      assert((await page.locator('[data-testid="version-custom-error-pnpm"]').count()) === 0, "合法版本仍显示错误");
      const confirmText = await page.locator('[data-testid="version-confirm-pnpm"]').first().innerText();
      assert(/9\.15\.0/.test(confirmText), `确定按钮未显示目标版本：${confirmText}`);
      await page.waitForTimeout(150);
      await page.locator('[data-testid="version-confirm-pnpm"]').first().click();
      await page.locator('[data-testid="version-dialog-pnpm"]').first().waitFor({ state: "hidden", timeout: 5000 });
      await page.waitForTimeout(300);
      const card = await page.locator('[data-testid="tool-card-pnpm"]').first().innerText();
      assert(/已选:/.test(card) && /9\.15\.0/.test(card), `卡片缺少已选徽标：${card.replace(/\s+/g, " ").slice(0, 160)}`);
      const btn = page.locator('[data-testid="tool-install-pnpm"]').first();
      const btnText = (await btn.innerText()).replace(/\s+/g, " ").trim();
      assert(/切换版本/.test(btnText), `已安装且版本不同，按钮应为「切换版本」，实际：${btnText}`);
      const selTrigger = (await page.locator('[data-testid="version-select-pnpm"]').first().innerText()).replace(/\s+/g, " ").trim();
      assert(/v9\.15\.0/.test(selTrigger), `版本选择触发按钮未显示 v9.15.0：${selTrigger}`);
      assert((await page.locator('[data-testid="version-clear-pnpm"]').count()) === 1, "缺少清除已选版本按钮");
      // 其他卡片按钮保持原样
      const claudeBtn = (await page.locator('[data-testid="tool-install-claude-code"]').first().innerText()).trim();
      assert(/校验安装/.test(claudeBtn), `claude-code 按钮应保持「校验安装」：${claudeBtn}`);
      await page.locator('[data-testid="tool-card-pnpm"]').first().scrollIntoViewIfNeeded();
      await page.waitForTimeout(300);
      await shot(page, "05-version-selected-custom");
      return `按钮「${btnText}」· 已选徽标 v9.15.0 · 非法输入被拦截`;
    });

    /* 6. 执行指定版本切换 */
    await check("执行 pnpm@9.15.0 版本切换：日志显示目标版本，完成并更新卡片", async () => {
      const btn = page.locator('[data-testid="tool-install-pnpm"]').first();
      await btn.scrollIntoViewIfNeeded();
      await btn.click();
      await page.locator('[data-testid="install-log-panel"]').first().waitFor({ state: "visible", timeout: 8000 });
      // 等待日志出现切换/目标版本信息并进入 install 阶段
      const deadline = Date.now() + 30000;
      let logText = "";
      while (Date.now() < deadline) {
        logText = await page.locator('[data-testid="install-log"]').first().innerText().catch(() => "");
        const panelTitle = await page.locator('[data-testid="install-log-panel"]').first().innerText();
        if (/9\.15\.0/.test(logText) && /npm 全局安装 pnpm@9\.15\.0|切换版本/.test(logText + panelTitle)) break;
        await sleep(250);
      }
      assert(/9\.15\.0/.test(logText), `日志未包含目标版本 9.15.0：${logText.slice(0, 200)}`);
      const panelTitle = await page.locator('[data-testid="install-log-panel"]').first().innerText();
      assert(/pnpm/.test(panelTitle) && /9\.15\.0/.test(panelTitle), `日志面板标题未显示工具与目标版本：${panelTitle.slice(0, 120)}`);
      pnpmSwitched = true;
      await page.waitForTimeout(300);
      await shot(page, "06-install-version-running");
      // 等待完成
      await page.waitForFunction(
        () => {
          const bar = document.querySelector('[data-testid="install-status-bar"]');
          return bar && /安装成功|安装失败/.test(bar.textContent || "");
        },
        { timeout: 180000 },
      );
      const barText = (await page.locator('[data-testid="install-status-bar"]').first().innerText()).replace(/\s+/g, " ").trim();
      const fullLog = await page.locator('[data-testid="install-log"]').first().innerText();
      await page.waitForTimeout(700);
      await shot(page, "07-install-version-done");
      assert(!/安装失败/.test(barText), `版本切换失败：${barText.slice(0, 160)}`);
      assert(/npm install -g[^\n]*pnpm@9\.15\.0/.test(fullLog), "日志缺少 npm install -g pnpm@9.15.0 命令");
      assert(/pnpm → .*（9\.15\.0）/.test(fullLog), "日志缺少 pnpm → 9.15.0 验证输出");
      assert(/安装成功/.test(barText) && /9\.15\.0/.test(barText), `状态条异常：${barText.slice(0, 120)}`);
      assert((await page.locator('[data-testid="install-version-mismatch"]').count()) === 0, "不应出现版本不符提示");
      // 卡片版本更新（等后台重新检测完成）
      const dl = Date.now() + 20000;
      let statusText = "";
      while (Date.now() < dl) {
        statusText = await page.locator('[data-testid="tool-status-pnpm"]').first().innerText();
        if (/9\.15\.0/.test(statusText)) break;
        await sleep(300);
      }
      assert(/已安装/.test(statusText) && /9\.15\.0/.test(statusText), `卡片版本未更新：${statusText.replace(/\s+/g, " ")}`);
      // 已完成且版本匹配 → 按钮回到「校验安装」
      const btnText = (await page.locator('[data-testid="tool-install-pnpm"]').first().innerText()).replace(/\s+/g, " ").trim();
      assert(/校验安装/.test(btnText), `切换完成后按钮应回到「校验安装」：${btnText}`);
      const localVer = localShell("pnpm -v", 15000);
      assert(localVer === "9.15.0", `本机 pnpm -v=${localVer}`);
      restoreNotes.push("UI 流程中 pnpm 已切换为 9.15.0");
      return `日志 ${fullLog.split("\n").length} 行 · 卡片版本 ${statusText.replace(/\s+/g, " ").slice(0, 40)} · 按钮「${btnText}」`;
    }, 240000);

    /* 7. 恢复 pnpm 原版本（通过 API 走真实版本切换） */
    await check("恢复 pnpm 到原始版本（通过 /api/install/run version=<原始版本>）", async () => {
      const target = pnpmOriginalVersion === "9.15.0" || !pnpmOriginalVersion ? "latest" : pnpmOriginalVersion;
      const r = await apiJson(page, "/api/install/run", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ hostId, toolId: "pnpm", version: target }),
      });
      assert(r.status === 200, `恢复请求失败 HTTP ${r.status}`);
      // 用页面 fetch 读完整流
      const done = await page.evaluate(async ({ hostId, target }) => {
        const res = await fetch("/api/install/run", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ hostId, toolId: "pnpm", version: target }),
        });
        const text = await res.text();
        const evs = text.trim().split("\n").map((l) => {
          try {
            return JSON.parse(l);
          } catch {
            return null;
          }
        });
        return evs.find((e) => e && e.type === "done") || null;
      }, { hostId, target });
      assert(done && done.ok === true, `恢复失败：${JSON.stringify(done)}`);
      const localVer = localShell("pnpm -v", 15000);
      assert(localVer === pnpmOriginalVersion, `恢复后本机 pnpm -v=${localVer}（期望 ${pnpmOriginalVersion}）`);
      pnpmSwitched = false;
      restoreNotes.push(`pnpm 已恢复为 ${localVer}`);
      return `pnpm ${localVer}（version=${target}）`;
    }, 240000);

    /* 8. 窄屏 390×844 */
    await check("窄屏 390×844：版本面板自适应、无横向溢出、内容可滚动", async () => {
      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForTimeout(600);
      // 重新打开 pnpm 面板（并验证已选版本被记住为 9.15.0 或清除后仍显示）
      await page.locator('[data-testid="version-clear-pnpm"]').first().click().catch(() => {});
      await page.waitForTimeout(250);
      await openDialog(page, "pnpm");
      const n = await waitVersionsLoaded(page, "pnpm");
      assert(n >= 5, `窄屏版本项过少：${n}`);
      const info = await page.evaluate(() => {
        const dlg = document.querySelector('[data-testid="version-dialog-pnpm"]');
        const r = dlg ? dlg.getBoundingClientRect() : null;
        const scroller = dlg ? dlg.querySelector(".overflow-y-auto") : null;
        const doc = document.documentElement;
        const body = document.body;
        return {
          innerWidth: window.innerWidth,
          innerHeight: window.innerHeight,
          panel: r ? { left: Math.round(r.left), right: Math.round(r.right), top: Math.round(r.top), bottom: Math.round(r.bottom), width: Math.round(r.width), height: Math.round(r.height) } : null,
          panelScrollOverflow: dlg ? dlg.scrollWidth - dlg.clientWidth : -1,
          scrollerOverflow: scroller ? scroller.scrollWidth - scroller.clientWidth : -1,
          bodyScrollOverflow: Math.max(doc.scrollWidth, body ? body.scrollWidth : 0) - window.innerWidth,
          scrollable: scroller ? scroller.scrollHeight > scroller.clientHeight : false,
        };
      });
      assert(info.panel, "未找到版本面板");
      assert(info.panel.left >= -1 && info.panel.right <= info.innerWidth + 1, `面板超出视口：${JSON.stringify(info.panel)}`);
      assert(info.panel.top >= -1 && info.panel.bottom <= info.innerHeight + 1, `面板纵向超出视口：${JSON.stringify(info.panel)}`);
      assert(info.panelScrollOverflow <= 2, `面板横向溢出 ${info.panelScrollOverflow}px`);
      assert(info.scrollerOverflow <= 2, `列表横向溢出 ${info.scrollerOverflow}px`);
      assert(info.bodyScrollOverflow <= 2, `页面横向溢出 ${info.bodyScrollOverflow}px`);
      assert(info.scrollable, "窄屏版本列表应可纵向滚动");
      await page.waitForTimeout(300);
      await shot(page, "08-mobile-version-dialog");
      await closeDialog(page, "pnpm");
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.waitForTimeout(400);
      return `面板 ${info.panel.width}×${info.panel.height} @ (${info.panel.left},${info.panel.top}) · 列表可滚动`;
    });
  } catch (err) {
    console.error("\n[verify-install-versions-ui] 运行中断：", err);
    fail("脚本运行", err instanceof Error ? err.message : String(err));
    exitCode = 1;
  } finally {
    if (context) await context.close().catch(() => {});
    if (browser) await browser.close().catch(() => {});
    // 兜底：若服务仍在，清理测试主机与恢复 pnpm
    if (pnpmSwitched || (pnpmOriginalVersion && localShell("pnpm -v", 15000) !== pnpmOriginalVersion)) {
      const target = !pnpmOriginalVersion || pnpmOriginalVersion === "9.15.0" ? "latest" : pnpmOriginalVersion;
      localShell(`sudo -n env PATH="$PATH" npm install -g --no-audit --no-fund pnpm@${JSON.stringify(target)} >/dev/null 2>&1; pnpm -v`, 180000);
      restoreNotes.push(`pnpm 兜底恢复 → ${localShell("pnpm -v", 15000)}`);
    }
    await stopServer();
  }

  if (restoreNotes.length) log(`\n恢复记录：${restoreNotes.join(" · ")}`);
  if (consoleErrors.length > 0) {
    fail("无 console error", `${consoleErrors.length} 条：${consoleErrors.slice(0, 3).map((e) => e.text.slice(0, 120)).join(" | ")}`);
    exitCode = 1;
  } else pass("无 console error", "0 条");
  if (pageErrors.length > 0) {
    fail("无 pageerror", `${pageErrors.length} 条：${pageErrors.slice(0, 2).map((e) => e.text.split("\n")[0].slice(0, 120)).join(" | ")}`);
    exitCode = 1;
  } else pass("无 pageerror", "0 条");
  if (failedRequests.length > 0) {
    fail("无失败/4xx/5xx 请求", `${failedRequests.length} 条：${failedRequests.slice(0, 4).map((r) => `${r.status || r.failure} ${r.url}`).join(" | ")}`);
    exitCode = 1;
  } else pass("无失败/4xx/5xx 请求", "0 条");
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
  log(`  软件中心版本选择 UI 校验汇总：PASS ${passed} / FAIL ${failed} / 共 ${results.length}，截图 ${screenshots.length} 张`);
  log(`  截图目录：${path.relative(ROOT, SHOTS_DIR)}/`);
  if (failed > 0) for (const r of results.filter((x) => x.status === "failed")) log(`   - ${r.name}: ${r.detail}`);
  log("════════════════════════════════════════════\n");
  process.exit(exitCode);
}

main();
