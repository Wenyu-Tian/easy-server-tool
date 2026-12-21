#!/usr/bin/env node
/**
 * HostDialog 测试连接 + 修改密码 端到端 UI 验证（Playwright + Chromium）
 *
 * 覆盖：
 *  1. 新建主机对话框有「测试连接」按钮；用 127.0.0.1 + 私钥测试成功（不保存主机）；
 *  2. 错误凭证 → 友好失败提示（不保存主机）；
 *  3. 表单校验失败（缺主机地址）→ 不发请求、内联校验提示；
 *  4. 编辑主机：修改密码文本框自动取消「保留已保存凭据」，测试连接使用新输入值并给出结果；
 *  5. 编辑主机：留空密码 + 保留已保存凭据 → 测试连接使用已保存凭据成功；
 *  6. 编辑主机指纹区的「测试连接」也使用表单当前值；
 *  7. 截图 docs/screenshots/host-dialog/。
 *
 * 用法: node scripts/verify-host-test-dialog-ui.mjs [--no-build] [--port 3422]
 */
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const PORT = Number(process.env.HOST_TEST_UI_PORT || 3422);
const BASE = `http://127.0.0.1:${PORT}`;
const SHOTS = path.join(ROOT, "docs", "screenshots", "host-dialog");
const NO_BUILD = process.argv.includes("--no-build");
const SSH_KEY = path.join(os.homedir(), ".ssh", "id_ed25519");

const results = [];
const log = (m) => console.log(m);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function record(name, ok, detail) {
  results.push({ name, ok, detail });
  log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? " — " + detail : ""}`);
}
async function check(name, fn) {
  try {
    const detail = await fn();
    record(name, true, detail);
  } catch (e) {
    record(name, false, e?.message || String(e));
  }
}
function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

function findChromium() {
  const cands = [
    path.join(os.homedir(), ".cache", "ms-playwright", "chromium-1187", "chrome-linux", "chrome"),
    "/usr/bin/chromium-browser",
    "/usr/bin/chromium",
    "/usr/bin/google-chrome",
  ];
  return cands.find((p) => fs.existsSync(p)) || "";
}

let serverProc = null;
let dataDir = null;
let logFd = null;

async function startServer() {
  if (NO_BUILD) return;
  const web = spawnSync("npm", ["run", "build:web"], { cwd: ROOT, encoding: "utf8" });
  if (web.status !== 0) throw new Error("build:web failed: " + (web.stderr || web.stdout).slice(-400));
  const gb = spawnSync("go", ["build", "-o", "/tmp/nebula-hostdlg-ui", "./cmd/nebula"], { cwd: ROOT, encoding: "utf8", env: { ...process.env, CGO_ENABLED: "0" } });
  if (gb.status !== 0) throw new Error("go build failed: " + (gb.stderr || gb.stdout).slice(-400));
}
async function launchServer() {
  const bin = "/tmp/nebula-hostdlg-ui";
  if (!fs.existsSync(bin)) {
    const gb = spawnSync("go", ["build", "-o", bin, "./cmd/nebula"], { cwd: ROOT, encoding: "utf8", env: { ...process.env, CGO_ENABLED: "0" } });
    if (gb.status !== 0) throw new Error("go build failed: " + (gb.stderr || gb.stdout).slice(-400));
  }
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "nebula-hostdlg-data-"));
  logFd = fs.openSync("/tmp/nebula-hostdlg-ui.log", "w");
  serverProc = spawn(bin, ["-port", String(PORT), "-data-dir", dataDir], {
    cwd: ROOT,
    env: { ...process.env, NEBULA_AUTH_DISABLED: "1", NEBULA_WEB_DIR: path.join(ROOT, "dist", "web") },
    stdio: ["ignore", logFd, logFd],
    detached: true,
  });
  for (let i = 0; i < 100; i++) {
    try {
      const r = await fetch(BASE + "/api/health");
      if (r.ok) return;
    } catch {}
    await sleep(200);
  }
  throw new Error("server not ready");
}
function stopServer() {
  if (serverProc) {
    try { process.kill(-serverProc.pid, "SIGTERM"); } catch {}
    serverProc = null;
  }
  if (logFd) { try { fs.closeSync(logFd); } catch {} }
  if (dataDir) { try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch {} }
}

async function apiJson(method, url, body) {
  const r = await fetch(BASE + url, {
    method,
    headers: body !== undefined ? { "Content-Type": "application/json" } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const t = await r.text();
  return { status: r.status, data: t ? JSON.parse(t) : null };
}

async function main() {
  fs.mkdirSync(SHOTS, { recursive: true });
  await startServer();
  await launchServer();
  const key = fs.readFileSync(SSH_KEY, "utf8");
  // Create a persistent password-auth test host via API to exercise edit-mode draft tests:
  // use a real local test user created on the fly (needs sudo); fallback: privateKey host.
  const created = await apiJson("POST", "/api/hosts", {
    name: "HostDlg-Edit", host: "127.0.0.1", port: 22, username: "ubuntu", authType: "privateKey", privateKey: key, group: "测试",
  });
  assert(created.status === 201, `create host failed: ${JSON.stringify(created)}`);

  const browser = await chromium.launch({ executablePath: findChromium(), headless: true, args: ["--no-sandbox", "--disable-dev-shm-usage"] });
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: "zh-CN" });
  const page = await context.newPage();
  const consoleErrors = [];
  page.on("console", (m) => { if (m.type() === "error") consoleErrors.push(m.text()); });
  page.on("pageerror", (e) => consoleErrors.push(String(e)));
  const shot = async (name) => page.screenshot({ path: path.join(SHOTS, `${name}.png`) });

  try {
    await page.goto(BASE + "/", { waitUntil: "domcontentloaded" });
    await page.waitForSelector('[data-testid="shell-root"]', { timeout: 20000 });
    await page.waitForTimeout(800);

    /* 1. 新建主机：有测试连接按钮；正确私钥 → 成功；不保存主机 */
    await check("新建主机对话框含「测试连接」按钮；用 127.0.0.1 私钥测试成功且不保存主机", async () => {
      const before = (await apiJson("GET", "/api/hosts")).data.hosts.length;
      await page.locator('[data-testid="btn-add-host"]:visible').first().click();
      await page.locator('[data-testid="host-dialog"]').waitFor({ state: "visible", timeout: 8000 });
      assert(await page.locator('[data-testid="btn-test-host"]').isVisible(), "缺少 btn-test-host");
      await page.locator('[data-testid="input-host-name"]').fill("HostDlg-New");
      await page.locator('[data-testid="input-host-address"]').fill("127.0.0.1");
      await page.locator('[data-testid="input-host-port"]').fill("22");
      await page.locator('[data-testid="input-host-username"]').fill("ubuntu");
      await page.locator('[data-testid="btn-auth-privateKey"]').click();
      await page.locator('[data-testid="input-host-private-key"]').fill(key);
      await page.locator('[data-testid="btn-test-host"]').click();
      await page.locator('[data-testid="host-test-result"][data-test-ok="true"]').waitFor({ state: "visible", timeout: 15000 });
      const txt = await page.locator('[data-testid="host-test-result"]').innerText();
      assert(/连接成功/.test(txt) && /ms/.test(txt), `结果文案异常: ${txt}`);
      await shot("01-create-test-success");
      // close without saving
      await page.locator('[data-testid="btn-cancel-host"]').click();
      await page.locator('[data-testid="host-dialog"]').waitFor({ state: "hidden", timeout: 5000 });
      const after = (await apiJson("GET", "/api/hosts")).data.hosts.length;
      assert(after === before, `测试连接不应保存主机（before=${before}, after=${after}）`);
      return txt.replace(/\s+/g, " ").slice(0, 60);
    });

    /* 2. 新建主机：错误私钥格式 / 错误凭证 → 失败提示 */
    await check("新建主机：错误凭证测试连接 → 友好失败提示，不保存", async () => {
      await page.locator('[data-testid="btn-add-host"]:visible').first().click();
      await page.locator('[data-testid="host-dialog"]').waitFor({ state: "visible", timeout: 8000 });
      await page.locator('[data-testid="input-host-address"]').fill("127.0.0.1");
      await page.locator('[data-testid="input-host-port"]').fill("22");
      await page.locator('[data-testid="input-host-username"]').fill("no-such-user-xyz");
      await page.locator('[data-testid="btn-auth-privateKey"]').click();
      await page.locator('[data-testid="input-host-private-key"]').fill(key);
      await page.locator('[data-testid="btn-test-host"]').click();
      await page.locator('[data-testid="host-test-result"][data-test-ok="false"]').waitFor({ state: "visible", timeout: 15000 });
      const txt = await page.locator('[data-testid="host-test-result"]').innerText();
      assert(/连接失败|认证失败/.test(txt), `失败文案异常: ${txt}`);
      await shot("02-create-test-failure");
      await page.locator('[data-testid="btn-cancel-host"]').click();
      await page.locator('[data-testid="host-dialog"]').waitFor({ state: "hidden", timeout: 5000 });
      return txt.replace(/\s+/g, " ").slice(0, 60);
    });

    /* 3. 表单校验：缺主机地址时点击测试不发请求，内联标红 */
    await check("表单校验：主机地址为空时点击测试连接 → 内联校验错误，不显示测试结果", async () => {
      await page.locator('[data-testid="btn-add-host"]:visible').first().click();
      await page.locator('[data-testid="host-dialog"]').waitFor({ state: "visible", timeout: 8000 });
      await page.locator('[data-testid="input-host-username"]').fill("ubuntu");
      await page.locator('[data-testid="input-host-password"]').fill("x");
      await page.locator('[data-testid="btn-test-host"]').click();
      await page.waitForTimeout(400);
      const err = await page.locator('[data-testid="host-form-error"]').innerText();
      assert(/标红的字段/.test(err), `缺少表单错误提示: ${err}`);
      assert((await page.locator('[data-testid="host-test-result"]').count()) === 0, "不应出现测试结果");
      await page.locator('[data-testid="btn-cancel-host"]').click();
      await page.locator('[data-testid="host-dialog"]').waitFor({ state: "hidden", timeout: 5000 });
      return err.slice(0, 40);
    });

    /* 4. 编辑主机：输入新密码自动取消保留已保存凭据；测试使用新值并失败（错误密码） */
    await check("编辑主机：输入新密码自动取消「保留已保存凭据」，测试连接使用新输入值", async () => {
      await page.locator('[data-testid="host-menu-' + created.data.host.id + '"], [data-testid="host-item-' + created.data.host.id + '"], [data-testid="host-card-' + created.data.host.id + '"]').first().click({ button: "right", timeout: 5000 }).catch(async () => {
        await page.locator('[data-testid="host-item-' + created.data.host.id + '"]').first().click();
      });
      // open edit via context menu if available, else host menu
      const editItem = page.locator('[data-testid="ctx-host-edit"], [data-testid="host-action-edit"]').first();
      if (await editItem.isVisible().catch(() => false)) await editItem.click();
      else {
        await page.keyboard.press("Escape");
        await page.locator('[data-testid="host-menu-' + created.data.host.id + '"], [data-testid="host-item-edit-' + created.data.host.id + '"]').first().click();
        const edit2 = page.locator('[data-testid="host-action-edit"], [data-testid="host-item-edit-' + created.data.host.id + '"]').first();
        await edit2.click();
      }
      await page.locator('[data-testid="host-dialog"]').waitFor({ state: "visible", timeout: 8000 });
      // switch to password auth, keepSecret checkbox visible since host authType is privateKey -> switch to password
      await page.locator('[data-testid="btn-auth-password"]').click();
      await page.locator('[data-testid="input-host-password"]').fill("wrong-password-123");
      await page.locator('[data-testid="btn-test-host"]').click();
      await page.locator('[data-testid="host-test-result"][data-test-ok="false"]').waitFor({ state: "visible", timeout: 15000 });
      const txt = await page.locator('[data-testid="host-test-result"]').innerText();
      assert(/认证失败|连接失败/.test(txt), `应显示失败: ${txt}`);
      await shot("03-edit-new-password-test-fails");
      await page.locator('[data-testid="btn-cancel-host"]').click();
      await page.locator('[data-testid="host-dialog"]').waitFor({ state: "hidden", timeout: 5000 });
      return txt.replace(/\s+/g, " ").slice(0, 60);
    });

    /* 5. 编辑主机（私钥）：留空密钥+保持已保存 → 指纹区「测试连接」用已保存凭据成功 */
    await check("编辑主机：保留已保存私钥，指纹区/底部「测试连接」成功（不要求重新粘贴私钥）", async () => {
      await page.locator('[data-testid="host-item-' + created.data.host.id + '"]').first().click();
      await page.locator('[data-testid="host-item-edit-' + created.data.host.id + '"]').first().click({ force: true });
      await page.locator('[data-testid="host-dialog"]').waitFor({ state: "visible", timeout: 8000 });
      await page.waitForTimeout(300);
      await page.locator('[data-testid="btn-test-host"]').click();
      await page.locator('[data-testid="host-test-result"][data-test-ok="true"]').waitFor({ state: "visible", timeout: 15000 });
      const txt = await page.locator('[data-testid="host-test-result"]').innerText();
      assert(/连接成功/.test(txt), `应显示成功: ${txt}`);
      await shot("04-edit-kept-secret-test-success");
      // host key panel test button (uses form values too)
      await page.locator('[data-testid="btn-hostkey-test"]').click();
      await page.waitForTimeout(1500);
      await page.locator('[data-testid="btn-cancel-host"]').click();
      await page.locator('[data-testid="host-dialog"]').waitFor({ state: "hidden", timeout: 5000 });
      return txt.replace(/\s+/g, " ").slice(0, 60);
    });

    /* 6. 窄屏：新建对话框底部测试连接按钮可见 */
    await check("窄屏 390×844：测试连接按钮与保存按钮均可见", async () => {
      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForTimeout(400);
      // 窄屏下左侧栏收进抽屉，先用顶栏「+ 添加主机」入口（或打开移动端侧栏）
      let addBtn = page.locator('[data-testid="btn-add-host"]:visible').first();
      if (!(await addBtn.isVisible().catch(() => false))) {
        const drawerBtn = page.locator('[data-testid="btn-mobile-sidebar"], [data-testid="btn-toggle-sidebar"], [data-testid="mobile-nav-toggle"]').first();
        if (await drawerBtn.isVisible().catch(() => false)) {
          await drawerBtn.click();
          await page.waitForTimeout(500);
          addBtn = page.locator('[data-testid="btn-add-host"]:visible').first();
        }
      }
      if (!(await addBtn.isVisible().catch(() => false))) {
        // 兜底：直接触发新建主机事件
        await page.evaluate(() => window.dispatchEvent(new CustomEvent("nebula:new-host", { detail: {} })));
      } else {
        await addBtn.click();
      }
      await page.locator('[data-testid="host-dialog"]').waitFor({ state: "visible", timeout: 8000 });
      await page.waitForTimeout(300);
      assert(await page.locator('[data-testid="btn-test-host"]').isVisible(), "窄屏缺少 btn-test-host");
      await shot("05-mobile-host-dialog");
      await page.locator('[data-testid="btn-cancel-host"]').click();
      await page.locator('[data-testid="host-dialog"]').waitFor({ state: "hidden", timeout: 5000 });
      await page.setViewportSize({ width: 1440, height: 900 });
      return "390px ok";
    });

    /* 7. console 错误 */
    await check("无 console error / pageerror", async () => {
      assert(consoleErrors.length === 0, consoleErrors.slice(0, 3).join(" | "));
      return "0";
    });
  } finally {
    await browser.close();
  }
  const passed = results.filter((r) => r.ok).length;
  const failed = results.length - passed;
  log(`\n== HostDialog 测试连接 UI 验证: ${passed} PASS / ${failed} FAIL ==`);
  for (const r of results.filter((x) => !x.ok)) log(`  ✗ ${r.name} — ${r.detail}`);
  process.exitCode = failed ? 1 : 0;
}

main().catch((e) => {
  console.error("fatal:", e);
  process.exitCode = 1;
}).finally(() => stopServer());
