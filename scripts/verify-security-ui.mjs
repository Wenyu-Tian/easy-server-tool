#!/usr/bin/env node
/**
 * NEBULA Console — 安全加固 UI 验收（Playwright 真实浏览器）
 *
 * 场景：
 *   1. Console/CSP：主界面加载、全部视图、终端连接 echo、文件列表、外观设置面板、主机右键菜单、HostDialog；
 *      自动断言 console error 0 / pageerror 0 / 失败请求 0（CSP 违规会被 Chromium 记为 console error）→ 截图 01-console-after-csp.png
 *   2. HostDialog 编辑 127.0.0.1 主机显示指纹状态（已信任 ✓）与指纹文本 → 截图 02-host-fingerprint.png
 *   3. 重置指纹（确认对话框）→ 再测试连接重新记录 → 截图 03-hostkey-recorded.png
 *   4. 篡改指纹（sqlite kv / 测试钩子）→ 刷新 → 测试连接 → 醒目 mismatch 警告 + 期望/实际 + 信任按钮 → 截图 04-hostkey-mismatch.png
 *      → 点击信任新指纹后恢复成功
 *   5. 窄屏 390×844 HostDialog 指纹区 → 截图 05-mobile-hostkey.png
 *   6. 清理进程与临时数据
 *
 * 用法：node scripts/verify-security-ui.mjs [--skip-build] [--headed]
 * 环境变量：SECURITY_UI_PORT（默认 3172）
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const SHOTS_DIR = path.join(ROOT, "docs", "screenshots", "security");
const REPORT_PATH = path.join(SHOTS_DIR, "report-ui.json");
const BIN = "/tmp/nebula-security-ui-verify";
const SERVER_LOG = "/tmp/nebula-security-ui-verify-server.log";
const PORT = Number(process.env.SECURITY_UI_PORT || 3172);
const BASE = `http://127.0.0.1:${PORT}`;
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

function findChromium() {
  const home = os.homedir();
  for (const c of [
    path.join(home, ".cache/ms-playwright/chromium-1187/chrome-linux/chrome"),
    path.join(home, ".cache/ms-playwright/chromium_headless_shell-1187/chrome-linux/headless_shell"),
    "/usr/bin/chromium-browser",
    "/usr/bin/chromium",
  ]) {
    if (fs.existsSync(c)) return c;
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
function runCmd(cmd, cmdArgs, { env } = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, cmdArgs, { cwd: ROOT, env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => (out += d.toString()));
    child.stderr.on("data", (d) => (err += d.toString()));
    child.on("close", (code) => resolve({ code, stdout: out, stderr: err }));
    child.on("error", (e) => resolve({ code: -1, stdout: out, stderr: String(e) }));
  });
}

let serverProc = null;
let dataDir = null;

async function startServer() {
  if (await isPortOpen(PORT)) throw new Error(`端口 ${PORT} 已被占用，请设置 SECURITY_UI_PORT`);
  if (!SKIP_BUILD) {
    log("[server] 构建前端与 Go 二进制…");
    const web = await runCmd("npm", ["run", "build:web"], { env: { NODE_OPTIONS: "" } });
    if (web.code !== 0) throw new Error(`前端构建失败：\n${(web.stderr || web.stdout).slice(-1200)}`);
    const gb = await runCmd("go", ["build", "-o", BIN, "./cmd/nebula"]);
    if (gb.code !== 0) throw new Error(`Go 构建失败：\n${(gb.stderr || gb.stdout).slice(-1200)}`);
  } else if (!fs.existsSync(BIN)) {
    const gb = await runCmd("go", ["build", "-o", BIN, "./cmd/nebula"]);
    if (gb.code !== 0) throw new Error("Go 构建失败");
  }
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "nebula-security-ui-data-"));
  const logFd = fs.openSync(SERVER_LOG, "w");
  log(`[server] 启动 ${BIN} -port ${PORT} -data-dir ${dataDir}`);
  serverProc = spawn(BIN, ["-port", String(PORT), "-data-dir", dataDir], {
    cwd: ROOT,
    env: {
      ...process.env,
      SESSION_RECORDING: "true",
      NEBULA_AUTH_DISABLED: "1",
      SSH_HOST_KEY_POLICY: "accept-new",
      NEBULA_WEB_DIR: path.join(ROOT, "dist", "web"),
      NEBULA_TEST_HOOKS: "1",
    },
    stdio: ["ignore", logFd, logFd],
    detached: true,
  });
  const deadline = Date.now() + 25000;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${BASE}/api/health`, { signal: AbortSignal.timeout(2000) });
      if (r.status === 200) {
        log(`[server] 服务已就绪：${BASE}`);
        return;
      }
    } catch {
      /* retry */
    }
    await sleep(200);
  }
  let lg = "";
  try {
    lg = fs.readFileSync(SERVER_LOG, "utf8").slice(-1500);
  } catch {
    /* ignore */
  }
  throw new Error(`服务启动超时：${lg}`);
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
}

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

function readKV(key) {
  const db = new DatabaseSync(path.join(dataDir, "nebula.db"));
  try {
    const row = db.prepare("SELECT value FROM kv WHERE key=?").get(key);
    return row ? JSON.parse(row.value) : null;
  } finally {
    db.close();
  }
}
function writeKV(key, value) {
  const db = new DatabaseSync(path.join(dataDir, "nebula.db"));
  try {
    db.prepare(
      "INSERT INTO kv(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at",
    ).run(key, JSON.stringify(value), new Date().toISOString());
  } finally {
    db.close();
  }
}

async function ensureMainHost(page) {
  const key = fs.readFileSync(path.join(os.homedir(), ".ssh", "id_ed25519"), "utf8");
  const created = await apiJson(page, "/api/hosts", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      name: "安全验证主机",
      host: "127.0.0.1",
      port: 22,
      username: "ubuntu",
      authType: "privateKey",
      privateKey: key,
      group: "安全验证",
      notes: "安全加固 UI 验收用本地 SSH 主机（主机密钥指纹 TOFU）",
    }),
  });
  assert(created.status === 201 && created.data?.host?.id, `创建主机失败：${created.status} ${JSON.stringify(created.data)}`);
  return created.data.host;
}

async function openEditHostDialog(page, hostId) {
  // 通过侧栏主机项的编辑按钮打开编辑对话框
  const item = page.locator(`[data-testid="host-item-${hostId}"]`).first();
  await item.scrollIntoViewIfNeeded().catch(() => {});
  await item.hover().catch(() => {});
  await page.waitForTimeout(200);
  const editBtn = page.locator(`[data-testid="host-item-edit-${hostId}"]`).first();
  await editBtn.click({ force: true });
  await page.locator('[data-testid="host-dialog"]').waitFor({ state: "visible", timeout: 8000 });
  await page.locator('[data-testid="hostkey-section"]').waitFor({ state: "visible", timeout: 8000 });
}

async function closeDialog(page) {
  await page.keyboard.press("Escape");
  await page.locator('[data-testid="host-dialog"]').waitFor({ state: "hidden", timeout: 6000 }).catch(() => {});
  await page.waitForTimeout(300);
}

async function waitTerminalReady(page, timeout = 25000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const state = await page.evaluate(() => {
      const pane = Array.from(document.querySelectorAll('[data-testid^="terminal-pane-"]')).find((p) => p.getAttribute("data-active") === "true");
      if (!pane) return { ok: false };
      const disconnected = pane.querySelector('[data-testid="terminal-disconnected"]');
      const error = pane.querySelector('[data-testid="terminal-error"]');
      const connecting = pane.querySelector('[data-testid="terminal-connecting"]');
      const live = pane.querySelector('[data-testid="terminal-live-buffer"]');
      const text = live ? live.textContent || "" : "";
      return { ok: !disconnected && !error && !connecting && text.length > 0 };
    });
    if (state.ok) return;
    await sleep(250);
  }
  throw new Error("终端在超时时间内未就绪");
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
    });
    const page = await context.newPage();
    page.setDefaultTimeout(15000);
    attachPageListeners(page);

    await page.goto(BASE + "/", { waitUntil: "domcontentloaded" });
    await page.waitForSelector('[data-testid="shell-root"]', { timeout: 20000 });
    await page.waitForTimeout(800);

    // 准备测试主机并通过 UI 测试连接一次（记录指纹）
    const host = await ensureMainHost(page);
    const testRes = await apiJson(page, `/api/hosts/${host.id}/test`, { method: "POST" });
    assert(testRes.data?.ok === true, `初始化测试连接失败：${JSON.stringify(testRes.data)}`);
    const initialKey = await apiJson(page, `/api/hosts/${host.id}/hostkey`);
    assert(/^SHA256:/.test(initialKey.data?.fingerprint || ""), `未记录指纹：${JSON.stringify(initialKey.data)}`);
    const fingerprint = initialKey.data.fingerprint;
    log(`[host] id=${host.id} fingerprint=${fingerprint}`);

    await page.reload({ waitUntil: "domcontentloaded" });
    await page.waitForSelector('[data-testid="shell-root"]', { timeout: 20000 });
    await page.waitForTimeout(900);

    /* ================= 1. Console / CSP 全视图无 console error ================= */
    await check("主界面加载 + 各视图切换（仪表盘/文件/软件/网盘/转发/批量/快捷命令/会话记录）无 CSP 违规", async () => {
      const views = [
        ["nav-dashboard", "view-dashboard"],
        ["nav-files", "view-files"],
        ["nav-software", "view-software"],
        ["nav-storage", "view-storage"],
        ["nav-forwards", "view-forwards"],
        ["nav-batch", "view-batch"],
        ["nav-snippets", "view-snippets"],
        ["nav-audit", "view-audit"],
      ];
      const { clickNavTestId } = await import("./lib/nav-compat.mjs");
      for (const [nav, view] of views) {
        // Hub 导航瘦身兼容：快捷项 / Hub 卡片 / 「更多」下拉
        await clickNavTestId(page, nav);
        await page.locator(`[data-testid="${view}"]`).waitFor({ state: "visible", timeout: 8000 });
        await page.waitForTimeout(350);
      }
      assert(consoleErrors.length === 0, `存在 console error：${consoleErrors.map((e) => e.text).join(" | ")}`);
      return `已切换 ${views.length} 个视图，console error 0`;
    });

    await check("终端连接并 echo（WebSocket + xterm 在 CSP 下正常工作）", async () => {
      await page.locator('[data-testid="nav-terminal"]:visible').first().click();
      await page.waitForTimeout(300);
      const item = page.locator(`[data-testid="host-item-${host.id}"]`).first();
      await item.scrollIntoViewIfNeeded().catch(() => {});
      await item.hover().catch(() => {});
      await page.waitForTimeout(150);
      const connectBtn = page.locator(`[data-testid="host-item-connect-${host.id}"]`).first();
      if ((await connectBtn.count()) > 0) {
        await connectBtn.click({ force: true });
      } else {
        await item.click();
      }
      // 兜底：空状态快捷连接
      const quick = page.locator('[data-testid="empty-quick-connect"]').first();
      if ((await page.locator('[data-testid="terminal-workspace"][data-empty="false"]').count()) === 0 && (await quick.count()) > 0 && (await quick.isVisible().catch(() => false))) {
        await quick.click();
        await page.getByRole("menuitem", { name: new RegExp(host.name) }).first().click();
      }
      await page.locator('[data-testid="terminal-workspace"][data-empty="false"]').waitFor({ state: "visible", timeout: 12000 });
      await page.waitForSelector('[data-testid^="terminal-container-"]', { timeout: 12000 });
      await waitTerminalReady(page, 25000);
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
      await page.keyboard.type("echo NEBULA_CSP_TERMINAL_OK", { delay: 4 });
      await page.keyboard.press("Enter");
      await page.waitForTimeout(700);
      const buf = await page.locator('[data-testid="terminal-live-buffer"]').first().innerText();
      assert(buf.includes("NEBULA_CSP_TERMINAL_OK"), "终端 echo 输出未出现");
      return "终端已连接并输出 NEBULA_CSP_TERMINAL_OK";
    });

    await check("文件列表（SFTP）在 CSP 下正常加载", async () => {
      await page.locator('[data-testid="nav-files"]:visible').first().click();
      await page.locator('[data-testid="view-files"]').waitFor({ state: "visible", timeout: 8000 });
      // 文件视图未自动选中主机时，点击主机选择按钮
      const pick = page.locator(`[data-testid="files-pick-host-${host.id}"]`).first();
      if ((await pick.count()) > 0) await pick.click();
      const fm = page.locator('[data-testid="file-manager-root"]').first();
      await fm.waitFor({ state: "visible", timeout: 10000 });
      await page.waitForTimeout(1800);
      const banner = page.locator('[data-testid="file-error-banner"]');
      assert((await banner.count()) === 0, `文件列表加载出错：${(await banner.count()) ? await banner.innerText() : ""}`);
      const rootText = await fm.innerText();
      assert(rootText.length > 0, "文件管理器无内容");
      return "SFTP 文件视图已打开并加载远程目录";
    });

    await check("外观设置面板与主机右键菜单在 CSP 下正常渲染（toast/Radix 内联样式）", async () => {
      await page.locator('[data-testid="nav-terminal"]:visible').first().click();
      await page.waitForTimeout(400);
      const openBtn = page.locator('[data-testid="btn-term-appearance"]:visible').first();
      if ((await openBtn.count()) > 0) {
        await openBtn.click();
        await page.locator('[data-testid="terminal-settings-panel"]').waitFor({ state: "visible", timeout: 6000 });
        await page.waitForTimeout(300);
        const closeBtn = page.locator('[data-testid="btn-terminal-settings-close"]').first();
        if ((await closeBtn.count()) > 0) await closeBtn.click();
        await page.locator('[data-testid="terminal-settings-panel"]').waitFor({ state: "hidden", timeout: 5000 });
      }
      const item = page.locator(`[data-testid="host-item-${host.id}"]`).first();
      await item.click({ button: "right" });
      await page.locator('[data-testid="host-ctx-menu"]').waitFor({ state: "visible", timeout: 6000 });
      const menuText = await page.locator('[data-testid="host-ctx-menu"]').innerText();
      assert(menuText.includes("编辑主机"), "右键菜单缺少编辑主机");
      await page.keyboard.press("Escape");
      await page.waitForTimeout(300);
      return "设置面板 + 右键菜单正常";
    });

    await check("插件 iframe（若分支已含插件系统则验证；当前基线无插件路由则跳过）", async () => {
      // 探测请求在无插件路由的分支会 404，属于预期（不计入 console error）
      const res = await withExpectedError(() =>
        page.evaluate(async () => {
          const r = await fetch("/api/plugins/contributions");
          return { status: r.status, ct: r.headers.get("content-type") || "" };
        }),
      );
      if (res.status === 404) return "SKIP：当前分支基线未合并插件系统（/api/plugins/contributions 404）；CSP 已为 /api/plugins/{id}/assets/* 预留放宽策略（pluginCSP）";
      assert(res.status === 200, `contributions HTTP ${res.status}`);
      if ((res.ct || "").includes("json")) {
        const plugins = await page.evaluate(async () => {
          const r = await fetch("/api/plugins");
          try { return (await r.json()).plugins || []; } catch { return []; }
        });
        const withPanels = plugins.filter((p) => (p.manifest?.contributes?.panels || p.panels || []).length > 0);
        if (withPanels.length === 0) return "SKIP：无声明前端面板的插件";
      }
      return "插件路由存在（插件 iframe 验收见 scripts/verify-plugins-ui.mjs）";
    });

    await shot(page, "01-console-after-csp");

    /* ================= 2. HostDialog 指纹显示 ================= */
    await check("HostDialog 编辑 127.0.0.1 主机显示指纹状态（已信任 ✓）与指纹文本", async () => {
      await openEditHostDialog(page, host.id);
      const status = page.locator('[data-testid="hostkey-status"]');
      await status.waitFor({ state: "visible", timeout: 6000 });
      const statusText = await status.innerText();
      const fpText = await page.locator('[data-testid="hostkey-fingerprint"]').innerText();
      assert(statusText.includes("已信任") && statusText.includes("✓"), `status=${statusText}`);
      assert(fpText.trim() === fingerprint, `fingerprint=${fpText} want ${fingerprint}`);
      assert((await page.locator('[data-testid="btn-hostkey-reset"]').count()) > 0, "缺少重置指纹按钮");
      assert((await page.locator('[data-testid="btn-hostkey-refresh"]').count()) > 0, "缺少刷新按钮");
      return `status=${statusText} · fp=${fpText.trim()}`;
    });
    await page.waitForTimeout(300);
    await shot(page, "02-host-fingerprint");

    /* ================= 3. 重置指纹 → 再测试连接重新记录 ================= */
    await check("点击「重置指纹」弹出确认对话框 → 确认后清空，再测试连接重新记录", async () => {
      await page.locator('[data-testid="btn-hostkey-reset"]').click();
      await page.locator('[data-testid="confirm-dialog"]').waitFor({ state: "visible", timeout: 5000 });
      const confirmText = await page.locator('[data-testid="confirm-dialog"]').innerText();
      assert(confirmText.includes("重置主机密钥指纹"), `确认框文案=${confirmText}`);
      await page.locator('[data-testid="btn-confirm"]').click();
      await page.locator('[data-testid="confirm-dialog"]').waitFor({ state: "hidden", timeout: 6000 });
      await page.locator('[data-testid="hostkey-empty"]').waitFor({ state: "visible", timeout: 6000 });
      const statusAfter = await page.locator('[data-testid="hostkey-status"]').innerText();
      assert(statusAfter.includes("尚未记录"), `重置后状态=${statusAfter}`);
      // 重新测试连接
      await page.locator('[data-testid="btn-hostkey-test"]').click();
      await page.locator('[data-testid="hostkey-fingerprint"]').waitFor({ state: "visible", timeout: 12000 });
      await page.waitForTimeout(300);
      const fpText = await page.locator('[data-testid="hostkey-fingerprint"]').innerText();
      assert(fpText.trim() === fingerprint, `重新记录指纹不一致：${fpText}`);
      const status = await page.locator('[data-testid="hostkey-status"]').innerText();
      assert(status.includes("已信任"), `status=${status}`);
      return `重置 → 测试连接 → 重新记录 ${fpText.trim()}`;
    });
    await page.waitForTimeout(300);
    await shot(page, "03-hostkey-recorded");

    /* ================= 4. 篡改指纹 → mismatch 警告 → 信任恢复 ================= */
    const badFP = "SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
    await check("篡改指纹后测试连接 → 醒目 mismatch 警告（期望/实际）+ 信任新指纹按钮", async () => {
      // 通过 SQLite kv 直接篡改（模拟服务器更换主机密钥）
      const kv = readKV("ssh_hostkeys.json");
      assert(kv && kv[host.id], "kv 中无指纹记录");
      kv[host.id].fingerprint = badFP;
      kv[host.id].status = "trusted";
      writeKV("ssh_hostkeys.json", kv);
      // 点击面板内「测试连接」触发 mismatch（预期会产生一次 4xx/错误网络日志，不记入 console error）
      await page.locator('[data-testid="btn-hostkey-test"]').click();
      await page.locator('[data-testid="hostkey-mismatch-warning"]').waitFor({ state: "visible", timeout: 12000 });
      const warnText = await page.locator('[data-testid="hostkey-mismatch-warning"]').innerText();
      assert(warnText.includes("主机密钥指纹不匹配！可能存在中间人攻击"), `警告文案=${warnText}`);
      assert(warnText.includes(badFP), `警告缺少期望指纹`);
      assert(warnText.includes(fingerprint), `警告缺少实际指纹`);
      const exp = await page.locator('[data-testid="hostkey-expected"]').innerText();
      const act = await page.locator('[data-testid="hostkey-actual"]').innerText();
      assert(exp.trim() === badFP && act.trim() === fingerprint, `expected=${exp} actual=${act}`);
      const status = await page.locator('[data-testid="hostkey-status"]').innerText();
      assert(status.includes("不匹配"), `status=${status}`);
      assert((await page.locator('[data-testid="btn-hostkey-trust-mismatch"]').count()) > 0, "缺少信任新指纹按钮");
      // 侧栏主机项同步显示「密钥不匹配」徽标
      await page.waitForTimeout(300);
      const badge = page.locator(`[data-testid="host-key-badge-${host.id}"]`).first();
      assert((await badge.count()) > 0, "侧栏缺少密钥不匹配徽标");
      const badgeText = await badge.innerText();
      assert(/密钥不匹配/.test(badgeText), `徽标文案=${badgeText}`);
      return `expected=${exp.trim().slice(0, 20)}… actual=${act.trim()} · 侧栏徽标=${badgeText.trim()}`;
    });
    await page.waitForTimeout(350);
    await shot(page, "04-hostkey-mismatch");

    await check("点击「信任新指纹」后恢复为已信任，再测试连接成功", async () => {
      await page.locator('[data-testid="btn-hostkey-trust-mismatch"]').click();
      await page.locator('[data-testid="hostkey-mismatch-warning"]').waitFor({ state: "hidden", timeout: 8000 });
      await page.waitForTimeout(400);
      const status = await page.locator('[data-testid="hostkey-status"]').innerText();
      assert(status.includes("已信任"), `trust 后 status=${status}`);
      const fpText = await page.locator('[data-testid="hostkey-fingerprint"]').innerText();
      assert(fpText.trim() === fingerprint, `fp after trust=${fpText}`);
      await page.locator('[data-testid="btn-hostkey-test"]').click();
      await page.waitForTimeout(1600);
      const stillMismatch = await page.locator('[data-testid="hostkey-mismatch-warning"]').count();
      assert(stillMismatch === 0, "trust 后仍显示 mismatch 警告");
      const hostKey = await apiJson(page, `/api/hosts/${host.id}/hostkey`);
      assert(hostKey.data.status === "trusted" && hostKey.data.fingerprint === fingerprint, `API hostkey=${JSON.stringify(hostKey.data)}`);
      return "trust 后指纹恢复 trusted，测试连接成功";
    });

    /* ================= 5. 窄屏 HostDialog ================= */
    await check("窄屏 390×844 HostDialog 指纹区布局合理（不溢出、按钮/指纹可见）", async () => {
      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForTimeout(500);
      const dlg = page.locator('[data-testid="host-dialog"]');
      await dlg.waitFor({ state: "visible", timeout: 5000 });
      const section = page.locator('[data-testid="hostkey-section"]');
      await section.scrollIntoViewIfNeeded();
      await page.waitForTimeout(400);
      const m = await page.evaluate(() => {
        const sec = document.querySelector('[data-testid="hostkey-section"]');
        const dlg = document.querySelector('[data-testid="host-dialog"]');
        const fp = document.querySelector('[data-testid="hostkey-fingerprint"]');
        const r = sec.getBoundingClientRect();
        const dr = dlg.getBoundingClientRect();
        const fr = fp ? fp.getBoundingClientRect() : null;
        return {
          sectionOverflow: sec.scrollWidth - sec.clientWidth,
          dlgOverflow: dlg.scrollWidth - dlg.clientWidth,
          inDlg: r.left >= dr.left - 1 && r.right <= dr.right + 1,
          fpWrap: fr ? fr.left >= r.left && fr.right <= r.right + 1 : false,
          fpVisible: fr ? fr.width > 0 && fr.height > 0 : false,
        };
      });
      assert(m.sectionOverflow <= 1 && m.dlgOverflow <= 1, `横向溢出：section=${m.sectionOverflow} dlg=${m.dlgOverflow}`);
      assert(m.inDlg, "指纹区超出对话框");
      assert(m.fpVisible && m.fpWrap, `指纹文本换行/可见异常：${JSON.stringify(m)}`);
      await shot(page, "05-mobile-hostkey");
      await closeDialog(page);
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.waitForTimeout(400);
      return `溢出 section=${m.sectionOverflow}/dlg=${m.dlgOverflow} · 指纹完整换行显示`;
    });

    /* ================= 6. 最终 console / pageerror 断言 ================= */
    await check("全程 console error 0 / pageerror 0 / 失败请求 0（含 CSP 违规检查）", async () => {
      assert(consoleErrors.length === 0, `console error ${consoleErrors.length} 条：${consoleErrors.map((e) => e.text).slice(0, 3).join(" | ")}`);
      assert(pageErrors.length === 0, `pageerror ${pageErrors.length} 条：${pageErrors.map((e) => e.text).slice(0, 2).join(" | ")}`);
      assert(failedRequests.length === 0, `失败请求 ${failedRequests.length} 条：${failedRequests.slice(0, 3).map((r) => `${r.method || ""} ${r.url} ${r.failure || r.status || ""}`).join(" | ")}`);
      return "console error 0 · pageerror 0 · failed request 0";
    });
  } catch (err) {
    exitCode = 1;
    fail("脚本异常", err instanceof Error ? err.message : String(err));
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
  const passed = results.filter((r) => r.status === "passed");
  fs.mkdirSync(SHOTS_DIR, { recursive: true });
  fs.writeFileSync(
    REPORT_PATH,
    JSON.stringify(
      {
        generatedAt: new Date().toISOString(),
        port: PORT,
        passed: passed.length,
        failed: failed.length,
        results,
        screenshots,
        consoleErrors,
        pageErrors,
        failedRequests,
      },
      null,
      2,
    ),
  );
  log(`\n========== 安全加固 UI 验证：${passed.length} PASS / ${failed.length} FAIL ==========`);
  for (const f of failed) log(`  ✗ ${f.name} — ${f.detail}`);
  log(`截图：${screenshots.join(", ")}`);
  process.exit(failed.length > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error("验证脚本异常：", err);
  process.exit(2);
});
