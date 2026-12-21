#!/usr/bin/env node
/**
 * Worker W4 Playwright UI 验收脚本：体验增强（SFTP 预览/编辑/chmod/压缩解压、SSH 配置导入、主机导出/导入备份、终端广播输入、窄屏）。
 *
 * 流程：
 *   1. 启动临时 DATA_DIR 的 Go 服务（端口 3177），通过 API 创建 127.0.0.1 测试主机
 *   2. 文件管理：上传/准备文本、脚本、JSON、图片、二进制文件
 *      - 文本预览（CodeMirror 只读高亮 + 行号 + 自动换行/复制/下载）→ 01-file-preview-text.png
 *      - 在线编辑（CodeMirror 6：语法高亮、查找替换面板、修改、Ctrl+S 保存、toast、刷新列表）→ 02-file-editor.png
 *      - 图片预览 → 03-file-preview-image.png；二进制信息卡片
 *      - chmod 对话框（rwx 复选框 / 八进制 / 预设）→ 04-file-chmod.png
 *      - 多选压缩为 .tar.gz → 解压确认 → 结果 → 05-file-compress-extract.png
 *      - 右键菜单预览/编辑入口、刷新后仍无未保存确认（有未保存时关闭确认）
 *   3. 导入 SSH 配置：粘贴示例 → 解析预览 → 确认导入 → 列表出现 → 06-import-sshconfig.png、07-import-result.png
 *   4. 导出主机（含密钥开关 + 口令）→ 下载 → 导入主机备份 → 结果 → 08-export-hosts.png、09-import-backup.png
 *   5. 广播输入：两个已连接标签 → 开启广播 → 活动标签输入 echo broadcast-ok → 两个标签都看到输出 → 10-broadcast.png
 *   6. 窄屏 390×844：文件编辑/预览对话框不溢出 → 11-mobile-files.png
 *   7. console error 0 / pageerror 0 / 失败请求 0；清理
 *
 * 用法：node scripts/verify-ux-ui.mjs [--skip-build] [--headed]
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
const SHOTS_DIR = path.join(ROOT, "docs", "screenshots", "ux");
const REPORT_PATH = path.join(SHOTS_DIR, "report.json");
const SERVER_BIN = "/tmp/nebula-ux-ui-verify";
const SERVER_LOG = "/tmp/nebula-ux-ui-verify-server.log";
const PORT = Number(process.env.UX_UI_PORT || 3177);
const BASE = `http://127.0.0.1:${PORT}`;
const SSH_USER = process.env.SSH_USER || "ubuntu";
const SSH_HOST = process.env.SSH_HOST || "127.0.0.1";
const SSH_PORT = Number(process.env.SSH_PORT || 22);
const SSH_KEY = process.env.SSH_KEY || path.join(os.homedir(), ".ssh", "id_ed25519");
const stamp = Date.now().toString(36);
const REMOTE_DIR = `/tmp/nebula-ux-ui-${stamp}`;
const LOCAL_TMP = path.join(os.tmpdir(), `nebula-ux-ui-local-${stamp}`);

const args = process.argv.slice(2);
const SKIP_BUILD = args.includes("--skip-build");
const HEADED = args.includes("--headed");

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

let serverProc = null;
let dataDir = null;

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

async function startServer() {
  if (await isPortOpen(PORT)) throw new Error(`端口 ${PORT} 已被占用，请停止占用进程或设置 UX_UI_PORT`);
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
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "nebula-ux-ui-data-"));
  const logFd = fs.openSync(SERVER_LOG, "w");
  log(`[server] 启动 ${SERVER_BIN} -port ${PORT} -data-dir ${dataDir}`);
  serverProc = spawn(SERVER_BIN, ["-port", String(PORT), "-data-dir", dataDir], {
    cwd: "/tmp",
    env: { ...process.env, SESSION_RECORDING: "true", NEBULA_AUTH_DISABLED: "1" },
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
    if (consoleErrors.length < 50) consoleErrors.push({ text: msg.text(), ts: new Date().toISOString() });
  });
  page.on("pageerror", (err) => {
    pageErrors.push({ text: err?.stack || String(err), ts: new Date().toISOString() });
  });
  page.on("requestfailed", (req) => {
    const failure = req.failure()?.errorText || "";
    if (failure.includes("ERR_ABORTED")) return;
    if (expectedErrorDepth > 0) return;
    if (failedRequests.length < 50) failedRequests.push({ url: req.url(), method: req.method(), failure });
  });
  page.on("response", (res) => {
    if (res.status() < 400) return;
    if (expectedErrorDepth > 0) return;
    if (failedRequests.length < 50) failedRequests.push({ url: res.url(), method: res.request().method(), status: res.status() });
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

async function waitToast(page, re, timeout = 12000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const texts = await page.locator("[data-sonner-toast]").allInnerTexts().catch(() => []);
    const hit = texts.find((t) => re.test(t));
    if (hit) return hit;
    await sleep(200);
  }
  throw new Error(`等待 toast ${re} 超时`);
}

async function dismissToasts(page) {
  await page.evaluate(() => {
    document.querySelectorAll("[data-sonner-toast]").forEach((el) => {
      const btn = el.querySelector("[data-close-button]");
      if (btn instanceof HTMLElement) btn.click();
    });
  });
  await page.waitForTimeout(150);
}

async function gotoPath(page, p) {
  const pathInput = page.locator('[data-testid="file-path-input"]').first();
  await pathInput.waitFor({ state: "visible", timeout: 8000 });
  await pathInput.fill(p);
  await page.locator('[data-testid="file-go-button"]').first().click();
  await page.waitForTimeout(700);
  // 等待列表加载完成（骨架消失）
  const deadline = Date.now() + 12000;
  while (Date.now() < deadline) {
    const skeleton = await page.locator('[data-testid="file-loading-skeleton"]').count();
    if (skeleton === 0) break;
    await sleep(150);
  }
}

async function waitRow(page, name, timeout = 15000) {
  const row = page.locator(`[data-testid="file-row"][data-name="${name}"]`).first();
  await row.waitFor({ state: "visible", timeout });
  return row;
}

/* ------------------------------ 主流程 ------------------------------ */

async function main() {
  fs.mkdirSync(SHOTS_DIR, { recursive: true });
  fs.mkdirSync(LOCAL_TMP, { recursive: true });
  const chromiumPath = findChromium();
  if (!chromiumPath) {
    console.error("未找到 Chromium 可执行文件");
    process.exit(2);
  }
  log(`[browser] 使用 ${chromiumPath}`);

  let browser = null;
  let hostId = null;
  let exitCode = 0;
  try {
    await startServer();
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
      acceptDownloads: true,
    });
    const page = await context.newPage();
    page.setDefaultTimeout(15000);
    attachPageListeners(page);

    await page.goto(BASE + "/", { waitUntil: "domcontentloaded" });
    await page.waitForSelector('[data-testid="shell-root"]', { timeout: 20000 });
    await page.waitForTimeout(600);

    /* ---------- 准备主机与远程文件 ---------- */
    const keyContent = fs.readFileSync(SSH_KEY, "utf8");
    const created = await apiJson(page, "/api/hosts", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "UX 测试主机",
        host: SSH_HOST,
        port: SSH_PORT,
        username: SSH_USER,
        authType: "privateKey",
        privateKey: keyContent,
        group: "UX测试",
      }),
    });
    assert(created.status === 201 && created.data?.host?.id, `创建测试主机失败：${created.status}`);
    hostId = created.data.host.id;
    const mk = await apiJson(page, `/api/files/mkdir`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ hostId, path: "/tmp", name: path.basename(REMOTE_DIR) }) });
    assert(mk.status === 201, `创建远端临时目录失败：${mk.status}`);

    // 上传测试文件：脚本、JSON、文本、图片、二进制
    const files = {
      "deploy-web.sh": `#!/usr/bin/env bash
# NEBULA 部署脚本示例
set -euo pipefail

APP_DIR="/opt/nebula-web"
BRANCH="\${1:-main}"

log() {
  echo "[deploy] $*"
}

deploy() {
  log "拉取分支 $BRANCH"
  cd "$APP_DIR"
  git fetch origin
  git checkout "$BRANCH"
  git pull --ff-only
  # 安装依赖并构建
  npm ci --omit=dev
  npm run build
  sudo systemctl restart nebula-web
  log "部署完成"
}

if [[ "\${BASH_SOURCE[0]}" == "$0" ]]; then
  deploy
fi
`,
      "app.config.json": `{
  "name": "nebula-ui-test",
  "version": "1.0.0",
  "features": ["preview", "edit", "chmod"],
  "port": 8080,
  "debug": false,
  "nested": { "enabled": true, "limit": 100 }
}
`,
      "readme.txt": `NEBULA Console 在线编辑测试文件
第一行：支持中文内容
第二行：Ctrl+S 保存
第三行：保存后自动刷新列表
`,
      "notes.bin": null, // 二进制稍后用 form 上传
    };
    for (const [name, content] of Object.entries(files)) {
      if (content === null) continue;
      const w = await apiJson(page, `/api/files/write`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ hostId, path: `${REMOTE_DIR}/${name}`, content }) });
      assert(w.status === 200, `写入 ${name} 失败：${w.status}`);
    }
    // PNG（1x1 放大版使用一个 64x40 的纯色 PNG 便于截图识别：用 canvas 生成？直接用一个 8x8 PNG）
    const pngBytes = Buffer.from(
      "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",
      "base64",
    );
    fs.writeFileSync(path.join(LOCAL_TMP, "nebula-logo.png"), pngBytes);
    fs.writeFileSync(path.join(LOCAL_TMP, "data.bin"), Buffer.concat([Buffer.from([0x00, 0x01, 0x02, 0x03, 0xff, 0xfe, 0x00, 0x42]), Buffer.from("BINARYDATA")]));

    await page.reload({ waitUntil: "domcontentloaded" });
    await page.waitForSelector('[data-testid="shell-root"]', { timeout: 20000 });
    await page.waitForTimeout(700);

    /* ---------- 进入文件管理 ---------- */
    await page.locator('[data-testid="nav-files"]').first().click();
    await page.waitForTimeout(400);
    const pick = page.locator(`[data-testid="files-pick-host-${hostId}"]`).first();
    if ((await pick.count()) > 0) await pick.click();
    await page.locator('[data-testid="file-manager-root"]').first().waitFor({ state: "visible", timeout: 12000 });
    await gotoPath(page, REMOTE_DIR);
    // 上传 PNG 与二进制（使用页面内的 API 上传，避免 setInputFiles 路径细节）
    await page.evaluate(
      async ({ hostId, dir, pngB64, binB64 }) => {
        const toBytes = (b64) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
        const form = new FormData();
        form.append("file", new File([toBytes(pngB64)], "nebula-logo.png", { type: "image/png" }));
        form.append("file", new File([toBytes(binB64)], "data.bin", { type: "application/octet-stream" }));
        const res = await fetch(`/api/files/upload?hostId=${encodeURIComponent(hostId)}&path=${encodeURIComponent(dir)}`, { method: "POST", body: form });
        if (!res.ok) throw new Error(`upload failed ${res.status}`);
      },
      { hostId, dir: REMOTE_DIR, pngB64: pngBytes.toString("base64"), binB64: fs.readFileSync(path.join(LOCAL_TMP, "data.bin")).toString("base64") },
    );
    await page.locator('[data-testid="file-refresh-button"]').click();
    for (const n of ["deploy-web.sh", "app.config.json", "readme.txt", "nebula-logo.png", "data.bin"]) await waitRow(page, n);

    /* ================= 1. 文本预览 ================= */
    await check("文本预览对话框：CodeMirror 只读渲染、行号、换行开关、复制/下载/编辑按钮", async () => {
      const row = await waitRow(page, "deploy-web.sh");
      await row.hover();
      await row.locator('[data-testid="file-row-preview"]').first().click();
      await page.locator('[data-testid="file-preview-dialog"]').waitFor({ state: "visible", timeout: 8000 });
      await page.locator('[data-testid="file-preview-text"] .cm-editor').waitFor({ state: "visible", timeout: 15000 });
      await page.waitForTimeout(500);
      const dlg = page.locator('[data-testid="file-preview-dialog"]');
      const txt = await dlg.innerText();
      assert(txt.includes("deploy-web.sh"), "标题缺少文件名");
      assert(txt.includes("只读预览"), "缺少只读预览标识");
      const gutter = await page.locator('[data-testid="file-preview-text"] .cm-lineNumbers').count();
      assert(gutter > 0, "缺少行号 gutter");
      const lineCount = await page.locator('[data-testid="file-preview-text"] .cm-content .cm-line').count();
      assert(lineCount >= 10, `行数过少：${lineCount}`);
      const lang = await page.locator('[data-testid="file-preview-text"]').getAttribute("data-language");
      assert(lang === "shell", `语言识别=${lang}，期望 shell`);
      const tokenTypes = await page.locator('[data-testid="file-preview-text"] .cm-content .cm-line span[class]').count();
      assert(tokenTypes > 3, `语法高亮 token 过少：${tokenTypes}`);
      // 自动换行切换
      await page.locator('[data-testid="btn-file-preview-wrap"]').click();
      await page.waitForTimeout(250);
      assert((await page.locator('[data-testid="file-preview-text"] .cm-lineWrapping').count()) > 0, "开启换行后缺少 cm-lineWrapping");
      await page.locator('[data-testid="btn-file-preview-wrap"]').click();
      await page.waitForTimeout(200);
      // 复制全部
      await page.locator('[data-testid="btn-file-preview-copy"]').click();
      await waitToast(page, /已复制/);
      await dismissToasts(page);
      await shot(page, "01-file-preview-text");
      return `${lineCount} 行 · lang=${lang} · tokens=${tokenTypes}`;
    });

    await check("预览中点击「编辑」跳转到编辑器对话框", async () => {
      await page.locator('[data-testid="btn-file-preview-edit"]').click();
      await page.locator('[data-testid="file-editor-dialog"]').waitFor({ state: "visible", timeout: 8000 });
      await page.locator('[data-testid="file-editor-textarea"] .cm-editor').waitFor({ state: "visible", timeout: 15000 });
      await page.waitForTimeout(400);
      return "已打开编辑器";
    });

    /* ================= 2. 在线编辑 ================= */
    await check("CodeMirror 编辑器：语言高亮、状态栏、查找替换面板（Ctrl+F）", async () => {
      const dlg = page.locator('[data-testid="file-editor-dialog"]');
      const langText = await page.locator('[data-testid="file-editor-language"]').innerText();
      assert(/Shell/i.test(langText), `语言状态=${langText}`);
      const status = await page.locator('[data-testid="file-editor-status"]').innerText();
      assert(status.includes("UTF-8") && /行 \d+，列 \d+/.test(status), `状态栏异常：${status}`);
      assert(status.includes("已保存"), `初始脏状态异常：${status}`);
      const gutter = await page.locator('[data-testid="file-editor-textarea"] .cm-lineNumbers').count();
      assert(gutter > 0, "编辑器缺少行号");
      const tokens = await page.locator('[data-testid="file-editor-textarea"] .cm-content .cm-line span[class]').count();
      assert(tokens > 3, `高亮 token 过少：${tokens}`);
      // 打开查找面板（Ctrl+F）
      await page.locator('[data-testid="file-editor-textarea"] .cm-content').click();
      await page.keyboard.press("Control+f");
      await page.locator('[data-testid="file-editor-dialog"] .cm-search').waitFor({ state: "visible", timeout: 5000 });
      await page.locator('[data-testid="file-editor-dialog"] .cm-search input[name="search"]').fill("deploy");
      await page.locator('[data-testid="file-editor-dialog"] .cm-search input[name="search"]').press("Enter");
      await page.waitForTimeout(300);
      const matches = await page.locator('[data-testid="file-editor-dialog"] .cm-searchMatch').count();
      assert(matches > 0, "查找未高亮匹配");
      // 打开替换输入
      const replaceInput = page.locator('[data-testid="file-editor-dialog"] .cm-search input[name="replace"]');
      assert((await replaceInput.count()) > 0, "缺少替换输入框");
      await replaceInput.fill("release");
      // 关闭查找面板
      await page.locator('[data-testid="file-editor-dialog"] .cm-search button[name="close"]').click();
      const searchOpenAfter = await page.locator('[data-testid="file-editor-dialog"] .cm-search').count();
      assert(searchOpenAfter === 0, "查找面板未关闭");
      return `lang=${langText.trim()} · tokens=${tokens} · matches=${matches}`;
    });

    await check("修改脚本内容并 Ctrl+S 保存：toast 成功、脏标记清除、列表权限保留", async () => {
      const editor = page.locator('[data-testid="file-editor-textarea"] .cm-content');
      await editor.click();
      // 跳到文档末尾并追加一行
      await page.keyboard.press("Control+End");
      await page.keyboard.type("\n# edited by nebula-ui-test\n", { delay: 2 });
      await page.waitForTimeout(300);
      const dirtyAttr = await page.locator('[data-testid="file-editor-dialog"]').getAttribute("data-dirty");
      assert(dirtyAttr === "true", "修改后 data-dirty 应为 true");
      assert((await page.locator('[data-testid="file-editor-unsaved-badge"]').count()) > 0, "缺少未保存徽标");
      const saveBtn = page.locator('[data-testid="btn-file-editor-save"]');
      assert(!(await saveBtn.isDisabled()), "保存按钮应可点击");
      await page.keyboard.press("Control+s");
      await waitToast(page, /已保存/);
      await page.waitForTimeout(400);
      assert((await page.locator('[data-testid="file-editor-dialog"]').getAttribute("data-dirty")) === "false", "保存后 data-dirty 应为 false");
      assert(await saveBtn.isDisabled(), "保存后保存按钮应禁用");
      // 页面截图（编辑器 + 状态栏 + 已保存）
      // 先把光标移动到有内容的行并重新展开查找面板以展示查找替换（截图更丰富）
      await page.keyboard.press("Control+f");
      await page.locator('[data-testid="file-editor-dialog"] .cm-search').waitFor({ state: "visible", timeout: 4000 });
      await page.locator('[data-testid="file-editor-dialog"] .cm-search input[name="search"]').fill("deploy");
      await page.locator('[data-testid="file-editor-dialog"] .cm-search input[name="search"]').press("Enter");
      await page.waitForTimeout(350);
      await shot(page, "02-file-editor");
      await dismissToasts(page);
      // 读取远端内容校验
      const r = await apiJson(page, `/api/files/read?hostId=${hostId}&path=${encodeURIComponent(`${REMOTE_DIR}/deploy-web.sh`)}`);
      assert(r.data.content.includes("# edited by nebula-ui-test"), "远端文件未包含新内容");
      assert(r.data.permissions === "-rw-r--r--", `权限发生变化：${r.data.permissions}`);
      return `size=${r.data.size} · permissions=${r.data.permissions}`;
    });

    await check("未保存关闭确认：继续编辑 / 放弃修改；重新加载确认", async () => {
      const editor = page.locator('[data-testid="file-editor-textarea"] .cm-content');
      await page.locator('[data-testid="file-editor-dialog"] .cm-search button[name="close"]').click().catch(() => {});
      await editor.click();
      await page.keyboard.press("Control+End");
      await page.keyboard.type("\n# unsaved-line\n", { delay: 2 });
      await page.waitForTimeout(250);
      await page.locator('[data-testid="btn-file-editor-close"]').click();
      await page.locator('[data-testid="file-editor-close-confirm"]').waitFor({ state: "visible", timeout: 4000 });
      await page.locator('[data-testid="file-editor-keep-editing"]').click();
      await page.waitForTimeout(200);
      assert((await page.locator('[data-testid="file-editor-close-confirm"]').count()) === 0, "确认层未关闭");
      // 重新加载确认
      await page.locator('[data-testid="btn-file-editor-reload"]').click();
      await page.locator('[data-testid="file-editor-reload-confirm"]').waitFor({ state: "visible", timeout: 4000 });
      await page.locator('[data-testid="file-editor-discard"]').click();
      await page.locator('[data-testid="file-editor-textarea"] .cm-editor').waitFor({ state: "visible", timeout: 12000 });
      await page.waitForTimeout(600);
      assert((await page.locator('[data-testid="file-editor-dialog"]').getAttribute("data-dirty")) === "false", "重新加载后应为干净状态");
      // 再关闭
      await page.locator('[data-testid="btn-file-editor-close"]').click();
      await page.locator('[data-testid="file-editor-dialog"]').waitFor({ state: "hidden", timeout: 6000 });
      return "关闭确认 + 重新加载确认流程通过";
    });

    await check("JSON 编辑：语法诊断对非法 JSON 显示错误标记，修复后清除", async () => {
      const row = await waitRow(page, "app.config.json");
      await row.hover();
      await row.locator('[data-testid="file-row-edit"]').first().click();
      await page.locator('[data-testid="file-editor-dialog"]').waitFor({ state: "visible", timeout: 8000 });
      await page.locator('[data-testid="file-editor-textarea"] .cm-editor').waitFor({ state: "visible", timeout: 15000 });
      await page.waitForTimeout(500);
      assert(/JSON/i.test(await page.locator('[data-testid="file-editor-language"]').innerText()), "JSON 语言未识别");
      const editor = page.locator('[data-testid="file-editor-textarea"] .cm-content');
      await editor.click();
      await page.keyboard.press("Control+Home");
      await page.keyboard.type("{", { delay: 2 });
      await page.waitForTimeout(1100); // lint delay 350ms
      const lintMarks = await page.locator('[data-testid="file-editor-textarea"] .cm-lintRange-error, [data-testid="file-editor-textarea"] .cm-lint-marker-error').count();
      assert(lintMarks > 0, "非法 JSON 未显示 lint 错误标记");
      // 撤销
      await page.keyboard.press("Control+z");
      await page.waitForTimeout(900);
      assert((await page.locator('[data-testid="file-editor-dialog"]').getAttribute("data-dirty")) === "false", "撤销后应回到干净状态");
      await page.locator('[data-testid="btn-file-editor-close"]').click();
      await page.locator('[data-testid="file-editor-dialog"]').waitFor({ state: "hidden", timeout: 6000 });
      return `lintMarks=${lintMarks}`;
    });

    await check("右键菜单：预览 / 编辑 / 权限 / 压缩 / 复制到 / 删除", async () => {
      const row = await waitRow(page, "readme.txt");
      await row.click({ button: "right" });
      await page.locator('[data-testid="file-row-ctx-menu"]').waitFor({ state: "visible", timeout: 4000 });
      const menuText = await page.locator('[data-testid="file-row-ctx-menu"]').innerText();
      for (const label of ["预览", "编辑", "权限", "压缩", "复制到", "删除"]) {
        assert(menuText.includes(label), `右键菜单缺少「${label}」：${menuText.replace(/\s+/g, " ")}`);
      }
      await page.keyboard.press("Escape");
      await page.waitForTimeout(200);
      assert((await page.locator('[data-testid="file-row-ctx-menu"]').count()) === 0, "Esc 未关闭右键菜单");
      // 通过右键菜单打开预览并关闭
      await row.click({ button: "right" });
      await page.locator('[data-testid="file-row-ctx-menu"] [data-testid="file-action-preview"]').click();
      await page.locator('[data-testid="file-preview-dialog"]').waitFor({ state: "visible", timeout: 6000 });
      await page.locator('[data-testid="file-preview-text"] .cm-editor').waitFor({ state: "visible", timeout: 12000 });
      await page.locator('[data-testid="btn-file-preview-close"]').click();
      await page.locator('[data-testid="file-preview-dialog"]').waitFor({ state: "hidden", timeout: 5000 });
      return "右键菜单入口齐全";
    });

    /* ================= 图片 / 二进制预览 ================= */
    await check("图片预览（<img> inline）+ 二进制文件信息卡片", async () => {
      const row = await waitRow(page, "nebula-logo.png");
      await row.hover();
      await row.locator('[data-testid="file-row-preview"]').first().click();
      await page.locator('[data-testid="file-preview-dialog"]').waitFor({ state: "visible", timeout: 6000 });
      const img = page.locator('[data-testid="file-preview-image"]');
      await img.waitFor({ state: "visible", timeout: 8000 });
      await page.waitForFunction(() => {
        const el = document.querySelector('[data-testid="file-preview-image"]');
        return el instanceof HTMLImageElement && el.complete && el.naturalWidth > 0;
      }, { timeout: 8000 });
      const dims = await img.evaluate((el) => ({ w: el.naturalWidth, h: el.naturalHeight, src: el.getAttribute("src") }));
      assert(dims.w === 120 && dims.h === 72, `图片尺寸=${dims.w}x${dims.h}`);
      assert(dims.src.includes("inline=1"), `img src 缺少 inline=1：${dims.src}`);
      await page.waitForTimeout(300);
      await shot(page, "03-file-preview-image");
      await page.locator('[data-testid="btn-file-preview-close"]').click();
      await page.locator('[data-testid="file-preview-dialog"]').waitFor({ state: "hidden", timeout: 5000 });

      // 二进制
      const binRow = await waitRow(page, "data.bin");
      await binRow.hover();
      await binRow.locator('[data-testid="file-row-preview"]').first().click();
      await page.locator('[data-testid="file-preview-binary"]').waitFor({ state: "visible", timeout: 8000 });
      const txt = await page.locator('[data-testid="file-preview-dialog"]').innerText();
      assert(/二进制|暂不支持在线预览/.test(txt) && txt.includes("下载文件"), `二进制卡片内容异常：${txt.replace(/\s+/g, " ").slice(0, 120)}`);
      await page.locator('[data-testid="btn-file-preview-close"]').click();
      await page.locator('[data-testid="file-preview-dialog"]').waitFor({ state: "hidden", timeout: 5000 });
      // 二进制文件直接点编辑 → 只读提示，不可保存
      await binRow.hover();
      await binRow.locator('[data-testid="file-row-edit"]').first().click();
      await page.locator('[data-testid="file-editor-dialog"]').waitFor({ state: "visible", timeout: 6000 });
      await page.locator('[data-testid="file-editor-readonly-banner"]').waitFor({ state: "visible", timeout: 8000 });
      assert((await page.locator('[data-testid="file-editor-binary"]').count()) > 0, "缺少二进制只读占位");
      assert(await page.locator('[data-testid="btn-file-editor-save"]').isDisabled(), "只读模式保存按钮应禁用");
      await page.locator('[data-testid="btn-file-editor-close"]').click();
      await page.locator('[data-testid="file-editor-dialog"]').waitFor({ state: "hidden", timeout: 5000 });
      return `image ${dims.w}x${dims.h} inline; binary read-only`;
    });

    /* ================= 3. chmod ================= */
    await check("权限 chmod 对话框：rwx 复选框联动、预设 755、八进制输入、确认后列表权限更新", async () => {
      const row = await waitRow(page, "readme.txt");
      await row.hover();
      await row.locator('[data-testid="file-row-more"]').first().click();
      await page.locator('[data-testid="file-row-ctx-menu"] [data-testid="file-action-chmod"]').click();
      await page.locator('[data-testid="file-chmod-dialog"]').waitFor({ state: "visible", timeout: 6000 });
      const dlg = page.locator('[data-testid="file-chmod-dialog"]');
      assert((await page.locator('[data-testid="file-chmod-symbolic"]').innerText()) === "-rw-r--r--", "初始 symbolic 不符");
      // 点击预设 755
      await page.locator('[data-testid="file-chmod-preset-755"]').click();
      await page.waitForTimeout(150);
      assert((await page.locator('[data-testid="input-file-chmod-mode"]').inputValue()) === "755", "预设未写入输入框");
      assert((await page.locator('[data-testid="file-chmod-symbolic"]').innerText()) === "-rwxr-xr-x", "755 symbolic 不符");
      // 切换一个 rwx 复选框（组读 bit 3）
      await page.locator('[data-testid="file-chmod-bit-3"]').click();
      await page.waitForTimeout(150);
      assert((await page.locator('[data-testid="file-chmod-symbolic"]').innerText()) === "-rwx--xr-x", "取消组读后 symbolic 不符");
      // 再点回 755
      await page.locator('[data-testid="file-chmod-bit-3"]').click();
      await page.waitForTimeout(150);
      await shot(page, "04-file-chmod");
      await page.locator('[data-testid="btn-file-chmod-confirm"]').click();
      await waitToast(page, /权限设为 755/);
      await dismissToasts(page);
      await page.waitForTimeout(900);
      const list = await apiJson(page, `/api/files/list?hostId=${hostId}&path=${encodeURIComponent(REMOTE_DIR)}&showHidden=1`);
      const ent = list.data.entries.find((e) => e.name === "readme.txt");
      assert(ent && ent.permissions === "-rwxr-xr-x", `远端权限=${ent?.permissions}`);
      // 行内权限列显示更新
      const rowText = await waitRow(page, "readme.txt").then((r) => r.innerText());
      assert(rowText.includes("rwxr-xr-x"), `行内权限未刷新：${rowText.replace(/\s+/g, " ")}`);
      return "755 → -rwxr-xr-x";
    });

    /* ================= 4. 压缩 / 解压 ================= */
    await check("多选压缩为 .tar.gz → 解压确认 → 内容一致；压缩包行操作出现「解压」", async () => {
      // 勾选 deploy-web.sh 与 app.config.json
      for (const name of ["deploy-web.sh", "app.config.json"]) {
        const row = await waitRow(page, name);
        await row.locator('input[type="checkbox"]').first().check();
      }
      await page.locator('[data-testid="file-selection-bar"]').waitFor({ state: "visible", timeout: 4000 });
      await page.locator('[data-testid="btn-file-compress"]').click();
      await page.locator('[data-testid="file-compress-dialog"]').waitFor({ state: "visible", timeout: 5000 });
      const nameInput = page.locator('[data-testid="input-file-compress-name"]');
      await nameInput.fill("bundle.tar.gz");
      await shot(page, "05a-file-compress-dialog");
      await page.locator('[data-testid="btn-file-compress-confirm"]').click();
      await waitToast(page, /已压缩 2 项/);
      await dismissToasts(page);
      const bundleRow = await waitRow(page, "bundle.tar.gz", 12000);

      // 右键压缩包 → 解压
      await bundleRow.click({ button: "right" });
      await page.locator('[data-testid="file-row-ctx-menu"] [data-testid="file-action-extract"]').click();
      await page.locator('[data-testid="file-extract-dialog"]').waitFor({ state: "visible", timeout: 5000 });
      const destVal = await page.locator('[data-testid="input-file-extract-dest"]').inputValue();
      assert(destVal === `${REMOTE_DIR}/bundle`, `默认解压目标=${destVal}`);
      await page.waitForTimeout(250);
      await shot(page, "05-file-compress-extract");
      await page.locator('[data-testid="btn-file-extract-confirm"]').click();
      await waitToast(page, /已解压/);
      await dismissToasts(page);
      const extractedRow = await waitRow(page, "bundle", 12000);
      await extractedRow.hover();
      await extractedRow.locator("button").filter({ hasText: "bundle" }).first().click();
      await page.waitForTimeout(800);
      await waitRow(page, "deploy-web.sh");
      await waitRow(page, "app.config.json");
      // 解压目录中的脚本应包含编辑后的内容
      const r = await apiJson(page, `/api/files/read?hostId=${hostId}&path=${encodeURIComponent(`${REMOTE_DIR}/bundle/deploy-web.sh`)}`);
      assert(r.data.content.includes("# edited by nebula-ui-test"), "解压内容缺少编辑后的行");
      // 回到 REMOTE_DIR
      await gotoPath(page, REMOTE_DIR);
      for (const n of ["deploy-web.sh", "bundle.tar.gz", "bundle"]) await waitRow(page, n);
      await page.waitForTimeout(300);
      await shot(page, "05b-file-compress-result");
      return "bundle.tar.gz → bundle/（deploy-web.sh + app.config.json）";
    });

    /* ================= 5. 导入 SSH 配置 ================= */
    const importConfig = `# 示例 ~/.ssh/config
Host *
  ServerAliveInterval 60
  User fallback

Host ui-import-local
  HostName ${SSH_HOST}
  User ${SSH_USER}
  Port ${SSH_PORT}

Host ui-import-web1 ui-import-web2
  HostName 10.20.30.40
  User deploy
  Port 2222
  ProxyJump bastion

Host ui-import-dup
  HostName 10.20.30.41
  User root
`;
    await check("导入 SSH 配置对话框：粘贴 → 解析预览（通配符警告/多别名/ProxyJump 警告）→ 统一私钥 → 确认导入", async () => {
      await page.locator('[data-testid="btn-import-hosts"]').first().click();
      await page.locator('[data-testid="import-hosts-dialog"]').waitFor({ state: "visible", timeout: 6000 });
      await page.locator('[data-testid="import-sshconfig-text"]').fill(importConfig);
      await page.locator('[data-testid="btn-import-parse"]').click();
      await page.locator('[data-testid="import-preview-row-0"]').waitFor({ state: "visible", timeout: 5000 });
      const rowCount = await page.locator('[data-testid^="import-preview-row-"]').count();
      assert(rowCount === 4, `解析行数=${rowCount}，期望 4（local / web1 / web2 / dup）`);
      const dlgText = await page.locator('[data-testid="import-hosts-dialog"]').innerText();
      assert(dlgText.includes("Host *"), "缺少通配符警告");
      assert(dlgText.includes("ProxyJump"), "缺少 ProxyJump 警告");
      // 行字段校验
      assert((await page.locator('[data-testid="import-host-1"]').inputValue()) === "10.20.30.40", "web1 host 不符");
      assert((await page.locator('[data-testid="import-port-1"]').inputValue()) === "2222", "web1 port 不符");
      assert((await page.locator('[data-testid="import-username-1"]').inputValue()) === "deploy", "web1 user 不符");
      // 把 local 改为私钥认证并填入私钥（勾选行 0，仍选中）
      await page.locator('[data-testid="import-authtype-0"]').selectOption("privateKey");
      await page.locator('[data-testid="import-privatekey-0"]').fill(keyContent);
      // 取消勾选 dup 之外不导入的行？保留 ui-import-dup 以验证空密码可稍后补全
      // 对 web1/web2/dup 使用「使用同一私钥」会填入同一私钥（演示功能）；此处仅对 web1 生效，其它保持密码留空
      await page.locator('[data-testid="import-hosts-dialog"]').evaluate((el) => {
        const body = el.querySelector(".overflow-y-auto");
        if (body) body.scrollTop = 0;
      });
      await page.waitForTimeout(300);
      await shot(page, "06-import-sshconfig");
      await page.locator('[data-testid="btn-import-confirm"]').click();
      await page.locator('[data-testid="import-result-summary"]').waitFor({ state: "visible", timeout: 12000 });
      const summary = await page.locator('[data-testid="import-result-summary"]').innerText();
      assert(/成功导入 4 台/.test(summary), `导入摘要异常：${summary.replace(/\s+/g, " ")}`);
      await dismissToasts(page);
      await page.locator('[data-testid="import-result-summary"]').scrollIntoViewIfNeeded();
      await page.waitForTimeout(400);
      await shot(page, "07-import-result");
      await page.locator('[data-testid="import-hosts-dialog"] button').filter({ hasText: /完成|取消/ }).first().click();
      await page.locator('[data-testid="import-hosts-dialog"]').waitFor({ state: "hidden", timeout: 5000 });
      // 列表出现导入的主机（分组为「导入测试」？使用输入的分组）
      await page.locator('[data-testid="sidebar-host-list"]').waitFor({ state: "visible", timeout: 5000 });
      await page.waitForFunction(() => document.querySelector('[data-testid="sidebar-host-list"]')?.innerText.includes("ui-import-local"), { timeout: 8000 });
      const listText = await page.locator('[data-testid="sidebar-host-list"]').innerText();
      for (const n of ["ui-import-local", "ui-import-web1", "ui-import-web2", "ui-import-dup"]) {
        assert(listText.includes(n), `侧栏未出现导入主机 ${n}`);
      }
      const apiHosts = await apiJson(page, "/api/hosts");
      const localHost = apiHosts.data.hosts.find((h) => h.name === "ui-import-local");
      assert(localHost && localHost.hasKey === true && localHost.group === "导入", `local host 字段异常：${JSON.stringify(localHost)}`);
      const testRes = await apiJson(page, `/api/hosts/${localHost.id}/test`, { method: "POST" });
      assert(testRes.data.ok === true, `导入主机测试连接失败：${JSON.stringify(testRes.data)}`);
      // 清理 3 台假主机，保留 local
      for (const h of apiHosts.data.hosts) {
        if (["ui-import-web1", "ui-import-web2", "ui-import-dup"].includes(h.name)) {
          await apiJson(page, `/api/hosts/${h.id}`, { method: "DELETE" });
        }
      }
      return `4 台主机导入成功 · local test ok`;
    });

    /* ================= 6. 导出 / 导入备份 ================= */
    let downloadPath = null;
    await check("导出主机对话框：开启含密钥 → 设置口令 → 下载加密备份 JSON", async () => {
      await dismissToasts(page);
      await page.locator('[data-testid="btn-export-hosts"]').first().click();
      await page.locator('[data-testid="export-hosts-dialog"]').waitFor({ state: "visible", timeout: 6000 });
      const sw = page.locator('[data-testid="switch-export-secrets"]');
      assert((await sw.getAttribute("data-state")) === "unchecked", "默认应不包含密钥");
      await sw.click();
      await page.waitForTimeout(200);
      assert((await sw.getAttribute("data-state")) === "checked", "开关未开启");
      await page.locator('[data-testid="input-export-passphrase"]').fill("ux-ui-pass-123");
      await page.locator('[data-testid="input-export-passphrase-confirm"]').fill("ux-ui-pass-123");
      await page.waitForTimeout(200);
      await shot(page, "08-export-hosts");
      const btn = page.locator('[data-testid="btn-export-download"]');
      assert(!(await btn.isDisabled()), "下载按钮应可用");
      const [download] = await Promise.all([page.waitForEvent("download", { timeout: 15000 }), btn.click()]);
      downloadPath = path.join(LOCAL_TMP, download.suggestedFilename());
      await download.saveAs(downloadPath);
      await page.locator('[data-testid="export-hosts-done"]').waitFor({ state: "visible", timeout: 6000 });
      const exported = JSON.parse(fs.readFileSync(downloadPath, "utf8"));
      assert(exported.encrypted === true && exported.kdf === "scrypt" && exported.ciphertext, "下载文件不是加密信封");
      assert(exported.count >= 2, `count=${exported.count}`);
      assert(download.suggestedFilename().endsWith(".nebula.json"), `文件名=${download.suggestedFilename()}`);
      await dismissToasts(page);
      await page.locator('[data-testid="export-hosts-dialog"] button').filter({ hasText: "关闭" }).first().click();
      await page.locator('[data-testid="export-hosts-dialog"]').waitFor({ state: "hidden", timeout: 5000 });
      return `${download.suggestedFilename()} (${fs.statSync(downloadPath).size}B, count=${exported.count})`;
    });

    await check("导入备份对话框：选择加密备份 → 错误口令中文报错 → 正确口令恢复（skip 已存在）→ 摘要", async () => {
      assert(downloadPath && fs.existsSync(downloadPath), "缺少上一步的下载文件");
      // 先删除一台主机再导入，验证恢复（delete ui-import-local 并恢复）
      const apiHosts = await apiJson(page, "/api/hosts");
      const localHost = apiHosts.data.hosts.find((h) => h.name === "ui-import-local");
      await apiJson(page, `/api/hosts/${localHost.id}`, { method: "DELETE" });
      await apiJson(page, `/api/hosts/import`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ hosts: [{ name: `ui-existing-${stamp}`, host: "10.99.99.99", port: 22, username: "root", authType: "password", password: "x" }] }) });
      await page.reload({ waitUntil: "domcontentloaded" });
      await page.waitForSelector('[data-testid="shell-root"]', { timeout: 20000 });
      await page.waitForTimeout(800);

      await page.locator('[data-testid="btn-import-backup"]').first().click();
      await page.locator('[data-testid="import-backup-dialog"]').waitFor({ state: "visible", timeout: 6000 });
      await page.locator('[data-testid="input-import-backup-file"]').setInputFiles(downloadPath);
      await page.locator('[data-testid="input-import-backup-passphrase"]').waitFor({ state: "visible", timeout: 5000 });
      // 错误口令（预期 400，属于正常业务错误，不计入失败请求）
      await withExpectedError(async () => {
        await page.locator('[data-testid="input-import-backup-passphrase"]').fill("wrong-pass");
        await page.locator('[data-testid="btn-import-backup-confirm"]').click();
        await page.locator('[data-testid="import-backup-error"]').waitFor({ state: "visible", timeout: 8000 });
        const errText = await page.locator('[data-testid="import-backup-error"]').innerText();
        assert(/口令|解密/.test(errText), `错误口令提示异常：${errText}`);
      });
      // 等待浏览器错误响应事件处理完毕再解除 expectedError
      await page.waitForTimeout(200);
      // 正确口令
      await page.locator('[data-testid="input-import-backup-passphrase"]').fill("ux-ui-pass-123");
      await page.locator('[data-testid="btn-import-backup-confirm"]').click();
      await page.locator('[data-testid="import-backup-summary"]').waitFor({ state: "visible", timeout: 15000 });
      const summary = await page.locator('[data-testid="import-backup-summary"]').innerText();
      assert(/新增 1 台/.test(summary), `导入摘要异常：${summary.replace(/\s+/g, " ")}`);
      await dismissToasts(page);
      await page.waitForTimeout(400);
      await shot(page, "09-import-backup");
      await page.locator('[data-testid="import-backup-dialog"] button').filter({ hasText: /完成/ }).first().click();
      await page.locator('[data-testid="import-backup-dialog"]').waitFor({ state: "hidden", timeout: 5000 });
      await page.waitForFunction(() => document.querySelector('[data-testid="sidebar-host-list"]')?.innerText.includes("ui-import-local"), { timeout: 8000 });
      const after = await apiJson(page, "/api/hosts");
      const restored = after.data.hosts.find((h) => h.name === "ui-import-local");
      assert(restored && restored.hasKey === true, "恢复后的主机缺少私钥");
      const t = await apiJson(page, `/api/hosts/${restored.id}/test`, { method: "POST" });
      assert(t.data.ok === true, `恢复主机测试连接失败：${JSON.stringify(t.data)}`);
      // 清理临时主机
      for (const h of after.data.hosts) {
        if (h.name === `ui-existing-${stamp}`) await apiJson(page, `/api/hosts/${h.id}`, { method: "DELETE" });
      }
      await page.reload({ waitUntil: "domcontentloaded" });
      await page.waitForSelector('[data-testid="shell-root"]', { timeout: 20000 });
      await page.waitForTimeout(700);
      return `restored 1 · summary=${summary.replace(/\s+/g, " ")}`;
    });

    /* ================= 7. 终端广播输入 ================= */
    await check("终端广播输入：两个已连接标签 → 开启广播 → 输入 echo broadcast-ok → 两标签均输出", async () => {
        const hosts = await apiJson(page, "/api/hosts");
        const target = hosts.data.hosts.find((h) => h.name === "UX 测试主机");
        assert(target, "缺少测试主机");
        await page.locator('[data-testid="btn-import-backup"]').first().waitFor({ state: "detached", timeout: 100 }).catch(() => {});
        // 打开终端视图并连接第一个标签
        await page.locator('[data-testid="nav-terminal"]').first().click();
        await page.waitForTimeout(300);
        const item = page.locator(`[data-testid="host-item-${target.id}"]`).first();
        await item.scrollIntoViewIfNeeded().catch(() => {});
        await item.hover().catch(() => {});
        await page.waitForTimeout(150);
        await page.locator(`[data-testid="host-item-connect-${target.id}"]`).first().click({ force: true });
        await page.locator('[data-testid="terminal-workspace"][data-empty="false"]').waitFor({ state: "visible", timeout: 12000 });

        // 等待第一个标签连接就绪
        const waitConnected = async (expected) => {
          const deadline = Date.now() + 25000;
          while (Date.now() < deadline) {
            const n = await page.evaluate(() => {
              return Array.from(document.querySelectorAll('[data-testid^="terminal-tab-"]')).filter((el) => el.querySelector(".status-online")).length;
            });
            if (n >= expected) return n;
            await page.waitForTimeout(250);
          }
          throw new Error(`等待 ${expected} 个已连接标签超时`);
        };
        await waitConnected(1);
        // 再新建一个标签（同一主机）：通过 btn-new-tab 下拉 -> 选择主机
        await page.locator('[data-testid="btn-new-tab"]').first().click();
        await page.locator(`[data-testid="new-tab-host-${target.id}"]`).first().click();
        await page.waitForTimeout(400);
        await waitConnected(2);
        // 等待两个标签的终端都出现提示符
        const waitPrompt = async (timeout = 25000) => {
          const deadline = Date.now() + timeout;
          while (Date.now() < deadline) {
            const ok = await page.evaluate(() => {
              const bufs = Array.from(document.querySelectorAll('[data-testid^="terminal-live-buffer"]'));
              return bufs.length >= 2 && bufs.every((b) => /[$#]\s*$/.test((b.textContent || "").trimEnd()) || (b.textContent || "").includes("$ "));
            });
            if (ok) return;
            await page.waitForTimeout(250);
          }
          throw new Error("终端提示符未就绪");
        };
        await waitPrompt();
        // 广播按钮此时应可用
        const btn = page.locator('[data-testid="btn-term-broadcast"]').first();
        await btn.waitFor({ state: "visible", timeout: 5000 });
        assert(!(await btn.isDisabled()), "广播按钮应可用");
        await btn.click();
        await page.locator('[data-testid="term-broadcast-banner"]').waitFor({ state: "visible", timeout: 4000 });
        const bannerText = await page.locator('[data-testid="term-broadcast-banner"]').innerText();
        assert(/广播输入已开启/.test(bannerText) && /2/.test(bannerText), `广播提示条异常：${bannerText}`);
        assert((await btn.getAttribute("data-active")) === "true", "广播按钮未高亮");

        // 在活动终端聚焦并输入命令（用 xterm 实际键盘输入）
        const activePane = page.locator('[data-testid^="terminal-pane-"][data-active="true"]').first();
        await activePane.locator(".xterm-screen").first().click({ position: { x: 100, y: 100 } });
        await page.waitForTimeout(200);
        await page.keyboard.type("echo broadcast-ok", { delay: 8 });
        await page.keyboard.press("Enter");
        await page.waitForTimeout(900);
        // 两个标签的 live buffer 都应包含 broadcast-ok（输出行）
        const deadline = Date.now() + 10000;
        let found = false;
        let counts = [];
        while (Date.now() < deadline) {
          counts = await page.evaluate(() => {
            return Array.from(document.querySelectorAll('[data-testid^="terminal-live-buffer"]')).map((b) => (b.textContent || "").split("broadcast-ok").length - 1);
          });
          if (counts.length >= 2 && counts.every((c) => c >= 2)) {
            found = true;
            break;
          }
          await page.waitForTimeout(250);
        }
        if (!found) {
          // 兜底：读取 xterm 缓冲区（live-buffer 是纯文本镜像，可能因清屏不完整）
          const bufs = await page.evaluate(() => {
            return Array.from(document.querySelectorAll('[data-testid^="terminal-container-"]')).map((el) => {
              const term = el.__nebulaTerm;
              if (!term) return "";
              const buf = term.buffer.active;
              let out = "";
              for (let i = 0; i < buf.length; i++) {
                const line = buf.getLine(i);
                if (line) out += line.translateToString(true) + "\n";
              }
              return out;
            });
          });
          const outCounts = bufs.map((t) => t.split("broadcast-ok").length - 1);
          assert(bufs.length >= 2 && outCounts.every((c) => c >= 2), `两标签未同时看到输出：live=${JSON.stringify(counts)} xterm=${JSON.stringify(outCounts)}`);
          counts = outCounts;
        }
        await page.waitForTimeout(300);
        await shot(page, "10-broadcast");
        // 关闭广播（Esc 或再次点击）
        await btn.click();
        await page.waitForTimeout(250);
        assert((await page.locator('[data-testid="term-broadcast-banner"]').count()) === 0, "关闭广播后提示条仍在");
        return `2 tabs · broadcast-ok 出现次数=${JSON.stringify(counts)}`;
    });

    /* ================= 8. 窄屏 ================= */
    await check("窄屏 390×844：文件管理预览/编辑/权限对话框不溢出可操作", async () => {
      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForTimeout(400);
      // 切到文件管理
      await page.locator('[data-testid="nav-files"]').first().click().catch(async () => {
        await page.locator('[data-testid="btn-mobile-nav"]').first().click();
        await page.locator('[data-testid="nav-files"]').first().click();
      });
      await page.waitForTimeout(500);
      const pick = page.locator(`[data-testid="files-pick-host-${hostId}"]`).first();
      if ((await pick.count()) > 0) await pick.click();
      await page.locator('[data-testid="file-manager-root"]').first().waitFor({ state: "visible", timeout: 12000 });
      await gotoPath(page, REMOTE_DIR);
      await waitRow(page, "readme.txt");
      const noOverflow = async () => {
        return page.evaluate(() => {
          const vw = window.innerWidth;
          const dialogs = Array.from(document.querySelectorAll('[data-testid="file-preview-dialog"], [data-testid="file-editor-dialog"], [data-testid="file-chmod-dialog"]'));
          const over = [];
          for (const d of dialogs) {
            const r = d.getBoundingClientRect();
            if (r.left < -1 || r.top < -1 || r.right > vw + 1 || r.bottom > window.innerHeight + 1) over.push({ id: d.getAttribute("data-testid"), rect: { l: r.left, t: r.top, r: r.right, b: r.bottom }, vw, vh: window.innerHeight });
          }
          const scrollW = document.documentElement.scrollWidth;
          return { over, scrollW, vw };
        });
      };
      // 预览
      let row = await waitRow(page, "deploy-web.sh");
      await row.hover();
      await row.locator('[data-testid="file-row-preview"]').first().click();
      await page.locator('[data-testid="file-preview-dialog"]').waitFor({ state: "visible", timeout: 6000 });
      await page.locator('[data-testid="file-preview-text"] .cm-editor').waitFor({ state: "visible", timeout: 15000 });
      await page.waitForTimeout(500);
      let o = await noOverflow();
      assert(o.over.length === 0 && o.scrollW <= o.vw + 1, `预览对话框溢出：${JSON.stringify(o)}`);
      // 从预览进入编辑
      await page.locator('[data-testid="btn-file-preview-edit"]').click();
      await page.locator('[data-testid="file-editor-dialog"]').waitFor({ state: "visible", timeout: 8000 });
      await page.locator('[data-testid="file-editor-textarea"] .cm-editor').waitFor({ state: "visible", timeout: 15000 });
      await page.waitForTimeout(600);
      o = await noOverflow();
      assert(o.over.length === 0 && o.scrollW <= o.vw + 1, `编辑对话框溢出：${JSON.stringify(o)}`);
      // 编辑器工具栏在窄屏可滚动/换行显示，保存按钮可见可点（禁用态）
      const saveBox = await page.locator('[data-testid="btn-file-editor-save"]').boundingBox();
      assert(saveBox && saveBox.x >= 0 && saveBox.x + saveBox.width <= 391, `保存按钮超出视口：${JSON.stringify(saveBox)}`);
      await shot(page, "11-mobile-files");
      // 关闭编辑，打开 chmod 检查
      await page.locator('[data-testid="btn-file-editor-close"]').click();
      await page.locator('[data-testid="file-editor-dialog"]').waitFor({ state: "hidden", timeout: 6000 });
      row = await waitRow(page, "readme.txt");
      await row.hover();
      await row.locator('[data-testid="file-row-more"]').first().click();
      await page.locator('[data-testid="file-row-ctx-menu"] [data-testid="file-action-chmod"]').click();
      await page.locator('[data-testid="file-chmod-dialog"]').waitFor({ state: "visible", timeout: 6000 });
      await page.waitForTimeout(300);
      o = await noOverflow();
      assert(o.over.length === 0, `chmod 对话框溢出：${JSON.stringify(o)}`);
      await page.locator('[data-testid="file-chmod-dialog"] button').filter({ hasText: "取消" }).click();
      await page.waitForTimeout(200);
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.waitForTimeout(300);
      return "390×844 下预览/编辑/chmod 均无溢出";
    });
  } catch (err) {
    fail("UI 验证异常中止", err instanceof Error ? err.stack || err.message : String(err));
    exitCode = 1;
  } finally {
    /* ---------- 清理 ---------- */
    try {
      if (hostId) {
        await fetch(`${BASE}/api/files/delete`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ hostId, paths: [REMOTE_DIR] }) });
        const r = await fetch(`${BASE}/api/hosts`).then((x) => x.json());
        for (const h of r.hosts || []) {
          if (h.id === hostId || ["ui-import-local", "UX 测试主机"].includes(h.name) || h.group === "导入" || h.group === "UX测试") {
            await fetch(`${BASE}/api/hosts/${h.id}`, { method: "DELETE" }).catch(() => {});
          }
        }
      }
    } catch {
      /* ignore */
    }
    try {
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
    try {
      fs.rmSync(LOCAL_TMP, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
    try {
      fs.rmSync(SERVER_LOG, { force: true });
    } catch {
      /* ignore */
    }
  }

  // console / pageerror / failed requests 断言
  await check("console error 0 / pageerror 0 / 失败请求 0", async () => {
    assert(consoleErrors.length === 0, `console errors: ${JSON.stringify(consoleErrors.slice(0, 5))}`);
    assert(pageErrors.length === 0, `page errors: ${JSON.stringify(pageErrors.slice(0, 3))}`);
    assert(failedRequests.length === 0, `failed requests: ${JSON.stringify(failedRequests.slice(0, 5))}`);
    return "0 / 0 / 0";
  });

  const failedCount = results.filter((r) => r.status === "failed").length;
  const report = {
    generatedAt: new Date().toISOString(),
    base: BASE,
    passed: results.length - failedCount,
    failed: failedCount,
    results,
    consoleErrors,
    pageErrors,
    failedRequests,
    screenshots,
  };
  fs.writeFileSync(REPORT_PATH, JSON.stringify(report, null, 2));
  log(`\n==== UX UI verify: ${report.passed} passed, ${report.failed} failed ====`);
  if (report.failed > 0) {
    for (const r of results.filter((x) => x.status === "failed")) log(`  ✗ ${r.name} — ${r.detail}`);
    process.exit(1);
  }
  process.exit(exitCode);
}

main().catch((err) => {
  console.error(err);
  process.exit(2);
});
