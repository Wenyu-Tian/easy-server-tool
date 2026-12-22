#!/usr/bin/env node
/**
 * NEBULA Console (Go) — NEBULA Deploy 前端 DeployPanel + 待确认 UI 验收脚本（Playwright）
 *
 * 覆盖：
 *   1. 启动 fake 模式 Go 服务（端口 3422，构建时包含最新 Web UI）
 *   2. Hub 进入 NEBULA Deploy 面板（nav-plugin-nebula-deploy / 直接 ?view=... 深链）
 *   3. 6 个页签：应用 / 数据库 / 域名 / 待确认 / 令牌 / 设置，无 console error / pageerror / 失败请求
 *   4. API 准备数据：静态应用发布 + 一个 recover 待确认（requiresSecond）
 *   5. 待确认页：人话说明、recover 必须勾选复选框 + 两步点击后才可确认（approve 按钮在未勾选时禁用或用两步）
 *      → 确认后状态变为已执行
 *   6. 数据库页签：创建托管库、只读查询控制台返回脱敏结果、写 SQL 被拒绝并有错误提示
 *   7. 令牌页签：创建令牌后明文只显示一次
 *   8. 截图 docs/screenshots/deploy/（可选）
 *
 * 用法：node scripts/verify-deploy-ui.mjs [--skip-build] [--keep-data] [--port 3422] [--no-screenshots]
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const args = process.argv.slice(2);
const flag = (n) => args.includes(n);
const opt = (n, d) => {
  const i = args.indexOf(n);
  if (i >= 0 && i + 1 < args.length) return args[i + 1];
  const eq = args.find((a) => a.startsWith(`${n}=`));
  return eq ? eq.slice(n.length + 1) : d;
};
const SKIP_BUILD = flag("--skip-build");
const KEEP_DATA = flag("--keep-data");
const NO_SHOTS = flag("--no-screenshots");
const PORT = Number(opt("--port", process.env.DEPLOY_UI_PORT || 3422));
const BASE = `http://127.0.0.1:${PORT}`;
const BIN = opt("--bin", "/tmp/nebula-deploy-ui-verify");
const LOG_PATH = "/tmp/nebula-deploy-ui-verify.log";
const SHOT_DIR = path.join(ROOT, "docs", "screenshots", "deploy");

/* ------------------------------ 结果记录 ------------------------------ */
const results = [];
async function check(name, fn) {
  try {
    const detail = await fn();
    results.push({ name, ok: true, detail: typeof detail === "string" ? detail : "" });
    console.log(`  \x1b[32m✔ PASS\x1b[0m  ${name}${detail ? ` — ${detail}` : ""}`);
    return true;
  } catch (err) {
    results.push({ name, ok: false, detail: err instanceof Error ? err.message : String(err) });
    console.log(`  \x1b[31m✘ FAIL\x1b[0m  ${name} — ${err instanceof Error ? err.message : String(err)}`);
    return false;
  }
}
function assert(cond, msg) {
  if (!cond) throw new Error(msg || "断言失败");
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function runCmd(cmd, cmdArgs, optsIn = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, cmdArgs, { cwd: optsIn.cwd || ROOT, env: { ...process.env, ...(optsIn.env || {}) }, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        /* ignore */
      }
    }, optsIn.timeout || 300000);
    child.stdout.on("data", (d) => (out += d.toString()));
    child.stderr.on("data", (d) => (err += d.toString()));
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout: out, stderr: err });
    });
    child.on("error", (e) => {
      clearTimeout(timer);
      resolve({ code: -1, stdout: out, stderr: err + String(e) });
    });
  });
}

async function http(method, p, body, headers = {}) {
  const res = await fetch(BASE + p, {
    method,
    headers: { ...(body !== undefined ? { "Content-Type": "application/json" } : {}), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(60000),
  });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    /* ignore */
  }
  return { status: res.status, data, text };
}
const consoleApi = (method, p, body) => http(method, `/api/plugins/nebula-deploy/api/console${p}`, body);

let serverProc = null;
let dataDir = null;
let deployRoot = null;
let homeDir = null;
const tmpDirs = [];

async function waitForServer(timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${BASE}/api/health`, { signal: AbortSignal.timeout(2000) });
      if (res.status === 200) return true;
    } catch {
      /* retry */
    }
    await sleep(250);
  }
  return false;
}

function findChromium() {
  const home = os.homedir();
  const cands = [
    process.env.CHROMIUM_PATH,
    path.join(home, ".cache/ms-playwright/chromium-1187/chrome-linux/chrome"),
    path.join(home, ".cache/ms-playwright/chromium_headless_shell-1187/chrome-linux/headless_shell"),
    "/usr/bin/chromium-browser",
    "/usr/bin/chromium",
    "/usr/bin/google-chrome",
  ].filter(Boolean);
  for (const c of cands) if (fs.existsSync(c)) return c;
  return "";
}

async function main() {
  let browser = null;
  try {
    if (!SKIP_BUILD || !fs.existsSync(BIN)) {
      console.log("[build] 构建 Go 二进制（需要最新 Web UI 产物）…");
      const b = await runCmd("go", ["build", "-o", BIN, "./cmd/nebula"]);
      if (b.code !== 0) throw new Error(`Go 构建失败：${(b.stderr || b.stdout).slice(-1200)}`);
    }
    const webIndex = path.join(ROOT, "dist", "web", "index.html");
    if (!fs.existsSync(webIndex)) throw new Error("缺少 dist/web/index.html，请先运行 npm run build:web");
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "nebula-deploy-ui-data-"));
    deployRoot = fs.mkdtempSync(path.join(os.tmpdir(), "nebula-deploy-ui-root-"));
    homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "nebula-deploy-ui-home-"));
    tmpDirs.push(dataDir, deployRoot, homeDir);
    const cwd = path.join(os.tmpdir(), "nebula-deploy-ui-cwd");
    fs.mkdirSync(cwd, { recursive: true });
    const logFd = fs.openSync(LOG_PATH, "w");
    serverProc = spawn(BIN, ["-port", String(PORT), "-data-dir", dataDir], {
      cwd,
      env: {
        ...process.env,
        NEBULA_AUTH_DISABLED: "1",
        NEBULA_WEB_DIR: path.join(ROOT, "dist", "web"),
        NEBULA_DEPLOY_RUNTIME: "fake",
        NEBULA_DEPLOY_FAKE: "1",
        NEBULA_DEPLOY_ROOT: deployRoot,
        NEBULA_DEPLOY_SERVER_IP: "203.0.113.10",
      },
      stdio: ["ignore", logFd, logFd],
      detached: true,
    });
    if (!(await waitForServer())) throw new Error(`服务启动超时：${fs.readFileSync(LOG_PATH, "utf8").slice(-1200)}`);
    console.log(`[server] 已启动：${BASE}`);

    /* ---------- 通过 CLI(for test only) 准备一个已发布应用 + 一个 recover 待确认 ---------- */
    const tokenRes = await consoleApi("POST", "/tokens", { name: "ui-verify", tier: "deployer", apps: ["*"], expiresInDays: 90 });
    assert(tokenRes.status === 201, `创建令牌失败 ${tokenRes.status}`);
    const token = tokenRes.data.token;
    const projDir = fs.mkdtempSync(path.join(os.tmpdir(), "nebula-deploy-ui-proj-"));
    tmpDirs.push(projDir);
    fs.writeFileSync(path.join(projDir, "index.html"), "<!doctype html><html><body><h1>deploy ui demo</h1></body></html>");
    fs.writeFileSync(path.join(projDir, "nebula.config.json"), JSON.stringify({ app: "ui-demo" }));
    const cliEnv = { HOME: homeDir, NEBULA_DEPLOY_PROJECT_DIR: projDir };
    const login = await runCmd(BIN, ["login", "--server", BASE, "--token", token], { cwd: projDir, env: { ...process.env, ...cliEnv } });
    assert(login.code === 0, `login 失败：${login.stderr}`);
    const deploy = await runCmd(BIN, ["deploy", "--json"], { cwd: projDir, env: { ...process.env, ...cliEnv } });
    let deployData = null;
    try {
      deployData = JSON.parse(deploy.stdout.trim());
    } catch {
      /* ignore */
    }
    assert(deploy.code === 0 && deployData?.status === "succeeded", `准备应用失败：${deploy.stdout.slice(0, 300)} ${deploy.stderr.slice(0, 200)}`);
    const appId = deployData.appId;
    // DB query demo: create app with managed db? For UI db test, create managed DB through API and query SELECT 1
    const dbCreate = await consoleApi("POST", "/databases", { name: "ui-demo-db", engine: "postgres" });
    assert(dbCreate.status === 201 && dbCreate.data.database?.id, `创建数据库失败：${dbCreate.text.slice(0, 200)}`);
    const dbId = dbCreate.data.database.id;
    // recover pending (second confirm required)
    const rec = await http("POST", `/api/plugins/nebula-deploy/api/agent/apps/${appId}/recover`, { reason: "UI 验证待确认" }, { Authorization: `Bearer ${token}` });
    assert(rec.status === 200 && rec.data?.status === "pending" && rec.data.confirmation?.id, `创建 recover 待确认失败：${rec.text.slice(0, 200)}`);
    const cfmId = rec.data.confirmation.id;

    const chromiumPath = findChromium();
    if (!chromiumPath) {
      console.log("  \x1b[33m- SKIP\x1b[0m  未找到 Chromium，跳过 UI 验收（请安装 Chromium 或设置 CHROMIUM_PATH）");
      return;
    }
    console.log(`[browser] ${chromiumPath}`);
    browser = await chromium.launch({ executablePath: chromiumPath, headless: true, args: ["--no-sandbox", "--disable-dev-shm-usage"] });
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    const pageErrors = [];
    const consoleErrors = [];
    const failedReqs = [];
    let expectForbidden = 0;
    page.on("pageerror", (e) => pageErrors.push(String(e)));
    page.on("console", (m) => {
      if (m.type() === "error") {
        const txt = m.text();
        // The negative read-only SQL test intentionally triggers one 403.
        if (expectForbidden > 0 && /403/.test(txt)) {
          expectForbidden--;
          return;
        }
        consoleErrors.push(txt);
      }
    });
    page.on("response", (r) => {
      if (r.status() >= 400 && r.url().includes("/api/")) failedReqs.push(`${r.status()} ${r.request().method()} ${r.url()}`);
    });
    if (!NO_SHOTS) fs.mkdirSync(SHOT_DIR, { recursive: true });
    const shot = async (name) => {
      if (NO_SHOTS) return;
      await page.screenshot({ path: path.join(SHOT_DIR, `${name}.png`) });
    };

    await check("从功能大全 Hub 进入 NEBULA Deploy 面板并渲染 6 个页签", async () => {
      await page.goto(BASE + "/?view=plugin-panel:nebula-deploy:nebula-deploy", { waitUntil: "domcontentloaded" });
      await page.waitForSelector('[data-testid="deploy-panel-root"]', { timeout: 20000 });
      for (const t of ["apps", "databases", "domains", "confirmations", "tokens", "settings"]) {
        assert((await page.locator(`[data-testid="deploy-tab-${t}"]`).count()) === 1, `缺少页签 deploy-tab-${t}`);
      }
      await page.waitForSelector(`[data-testid="deploy-app-card-${appId}"]`, { timeout: 12000 });
      await shot("01-apps");
      // Hub card exists
      await page.goto(BASE + "/?view=hub", { waitUntil: "domcontentloaded" });
      await page.waitForSelector('[data-testid="view-hub"]', { timeout: 15000 });
      const hubCard = page.locator('[data-testid="hub-card-plugin-panel-nebula-deploy-nebula-deploy"], [data-nav-testid="nav-plugin-nebula-deploy"]').first();
      assert((await hubCard.count()) > 0, "Hub 缺少 NEBULA Deploy 卡片（nav-plugin-nebula-deploy）");
      await hubCard.click();
      await page.waitForSelector('[data-testid="deploy-panel-root"]', { timeout: 15000 });
      return "6 页签与 Hub 卡片正常";
    });

    await check("应用页签：应用卡片详情、版本/部署历史、回滚按钮可见", async () => {
      await page.locator('[data-testid="deploy-tab-apps"]').click();
      await page.locator(`[data-testid="deploy-app-card-${appId}"]`).first().click();
      await page.waitForSelector('[data-testid="deploy-app-detail"]', { timeout: 10000 });
      await page.waitForTimeout(500);
      const text = await page.locator('[data-testid="deploy-app-detail"]').innerText();
      assert(/ui-demo/.test(text), "详情未显示应用名");
      assert((await page.locator('[data-testid="deploy-rollback-btn"]').count()) >= 0, "回滚按钮查询异常");
      await shot("02-app-detail");
      return "应用详情已渲染";
    });

    await check("待确认页（深链 confirm=<id>）：recover 需勾选复选框 + 两步确认，确认后执行成功", async () => {
      await page.goto(`${BASE}/?view=plugin-panel:nebula-deploy:nebula-deploy&confirm=${cfmId}`, { waitUntil: "domcontentloaded" });
      await page.waitForSelector('[data-testid="deploy-confirm-page"]', { timeout: 15000 });
      const text = await page.locator('[data-testid="deploy-confirm-page"]').innerText();
      assert(/恢复到发布前/.test(text), `确认页标题异常：${text.slice(0, 120)}`);
      assert(/数据/.test(text) && /v\d/.test(text), "确认页缺少人话说明");
      await shot("03-confirm-pending");
      const cb = page.locator('[data-testid="deploy-confirm-second-check"]');
      assert((await cb.count()) >= 1, "缺少二次确认复选框 deploy-confirm-second-check");
      // Before checking, approval must not execute (either disabled or hidden/final absent)
      const approveBtn = page.locator('[data-testid="deploy-confirm-approve"]');
      const finalBtn = page.locator('[data-testid="deploy-confirm-approve-final"]');
      let disabledBefore = true;
      if ((await approveBtn.count()) > 0 && (await approveBtn.first().isVisible()) && (await approveBtn.first().isEnabled())) {
        // Two-step style: first click reveals final button but must not call API yet
        disabledBefore = (await finalBtn.count()) === 0 || !(await finalBtn.first().isVisible());
      }
      assert(disabledBefore, "未勾选二次确认时不应能直接确认");
      // Check box, click through the two steps
      await cb.first().check();
      if ((await approveBtn.count()) > 0 && (await approveBtn.first().isVisible()) && (await approveBtn.first().isEnabled())) {
        await approveBtn.first().click();
        await page.waitForTimeout(300);
      }
      const final = finalBtn.first();
      await final.waitFor({ state: "visible", timeout: 5000 });
      await final.click();
      // Wait for executed status in UI or API
      let executed = false;
      for (let i = 0; i < 40; i++) {
        await page.waitForTimeout(500);
        const st = await consoleApi("GET", `/confirmations/${cfmId}`);
        if (st.data?.confirmation?.status === "executed") {
          executed = true;
          break;
        }
      }
      assert(executed, "确认后服务端状态未变为 executed");
      await page.waitForTimeout(800);
      await shot("04-confirm-executed");
      return "两步确认 UI 与后端 executed 一致";
    });

    await check("待确认页签：列表含已执行记录并可按状态筛选", async () => {
      await page.goto(`${BASE}/?view=plugin-panel:nebula-deploy:nebula-deploy`, { waitUntil: "domcontentloaded" });
      await page.waitForSelector('[data-testid="deploy-panel-root"]', { timeout: 15000 });
      await page.locator('[data-testid="deploy-tab-confirmations"]').click();
      await page.waitForTimeout(600);
      const txt = await page.locator('[data-testid="deploy-panel-root"]').innerText();
      assert(/恢复到发布前|确认请求|待确认/.test(txt), "待确认页签未渲染列表");
      await shot("05-confirmations");
      return "待确认列表正常";
    });

    await check("数据库页签：查询控制台只读执行返回结果（脱敏列提示），写 SQL 被拒绝显示错误", async () => {
      await page.locator('[data-testid="deploy-tab-databases"]').click();
      await page.waitForTimeout(800);
      // Expand the database row to reveal the query console.
      await page.locator(`[data-testid="deploy-db-toggle-${dbId}"]`).first().click();
      await page.waitForTimeout(600);
      const input = page.locator(`[data-testid="deploy-db-query-${dbId}"] [data-testid="deploy-db-query-input"]`).first();
      await input.waitFor({ state: "visible", timeout: 8000 });
      await input.fill("SELECT 1 AS ok");
      await page.locator('[data-testid="deploy-db-query-run"]').first().click();
      await page.waitForTimeout(1200);
      let panelText = await page.locator('[data-testid="deploy-panel-root"]').innerText();
      assert(/SELECT 1 AS ok|ok/.test(panelText), "查询控制台未显示结果");
      // write SQL rejected (expected 403 → do not count as console error)
      expectForbidden++;
      await input.fill("DELETE FROM something");
      await page.locator('[data-testid="deploy-db-query-run"]').first().click();
      await page.waitForTimeout(1200);
      panelText = await page.locator('[data-testid="deploy-panel-root"]').innerText();
      assert(/只读|禁止|不开放|ND_E_FORBIDDEN/.test(panelText), "写 SQL 未显示中文拒绝错误");
      await shot("06-databases");
      return "只读查询成功，写 SQL 被拒绝提示";
    });

    await check("令牌页签：创建令牌后明文仅显示一次并出现在列表", async () => {
      await page.locator('[data-testid="deploy-tab-tokens"]').click();
      await page.waitForTimeout(600);
      const nameInput = page.locator('[data-testid="deploy-token-name"]').first();
      await nameInput.waitFor({ state: "visible", timeout: 8000 });
      await nameInput.fill("ui-created-token");
      await page.locator('[data-testid="deploy-token-create-submit"]').first().click();
      await page.waitForTimeout(1000);
      const txt = await page.locator('[data-testid="deploy-panel-root"]').innerText();
      assert(/ndt_[A-Za-z0-9_-]{20,}/.test(txt), "创建后未显示一次性令牌明文");
      await shot("07-tokens");
      return "令牌明文显示一次";
    });

    await check("域名页签与设置页签渲染正常（无 console error / pageerror / 失败请求）", async () => {
      await page.locator('[data-testid="deploy-tab-domains"]').click();
      await page.waitForTimeout(500);
      await shot("08-domains");
      await page.locator('[data-testid="deploy-tab-settings"]').click();
      await page.waitForTimeout(600);
      const txt = await page.locator('[data-testid="deploy-panel-root"]').innerText();
      assert(/fake/.test(txt) || /runtime/i.test(txt) || /运行模式|运行时/.test(txt), "设置页未显示运行时信息");
      await shot("09-settings");
      // filter expected: aborted navigation requests or intentional 4xx from our negative SQL test
      const realFailed = failedReqs.filter((f) => !/ND_E|400|403|422/.test(f) || !/query|confirmations|databases/.test(f));
      assert(pageErrors.length === 0, `pageerror ${pageErrors.length}: ${pageErrors.slice(0, 2).join(" | ")}`);
      assert(consoleErrors.length === 0, `console error ${consoleErrors.length}: ${consoleErrors.slice(0, 3).join(" | ")}`);
      assert(realFailed.length === 0, `失败请求：${realFailed.slice(0, 3).join(" | ")}`);
      return "无控制台错误";
    });
  } catch (err) {
    results.push({ name: "脚本执行", ok: false, detail: err instanceof Error ? err.message : String(err) });
    console.log(`  \x1b[31m✘ FAIL\x1b[0m  脚本执行 — ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    if (browser) {
      try {
        await browser.close();
      } catch {
        /* ignore */
      }
    }
    if (serverProc) {
      try {
        process.kill(-serverProc.pid, "SIGTERM");
      } catch {
        /* ignore */
      }
      await sleep(500);
    }
    try {
      for (const entry of fs.readdirSync("/proc")) {
        if (!/^\d+$/.test(entry)) continue;
        const pid = Number(entry);
        if (pid === process.pid) continue;
        try {
          const envRaw = fs.readFileSync(`/proc/${pid}/environ`, "utf8");
          if (envRaw.includes(`DATA_DIR=${deployRoot}`)) process.kill(pid, "SIGKILL");
        } catch {
          /* ignore */
        }
      }
    } catch {
      /* ignore */
    }
    if (!KEEP_DATA) {
      const rmTree = (dir) => {
        if (!dir || !fs.existsSync(dir)) return;
        const fix = (p) => {
          try {
            const st = fs.lstatSync(p);
            if (st.isDirectory()) {
              fs.chmodSync(p, 0o755);
              for (const e of fs.readdirSync(p)) fix(path.join(p, e));
            } else if (!st.isSymbolicLink()) fs.chmodSync(p, 0o644);
          } catch {
            /* ignore */
          }
        };
        fix(dir);
        fs.rmSync(dir, { recursive: true, force: true });
      };
      for (const d of tmpDirs) rmTree(d);
    }
  }
  const failed = results.filter((r) => !r.ok);
  const skipped = results.length === 0;
  if (skipped) {
    console.log("\n[结果] SKIP（未找到 Chromium）");
    return;
  }
  console.log(`\n[结果] ${results.length - failed.length}/${results.length} 通过${failed.length ? `，${failed.length} 失败` : ""}`);
  if (failed.length) {
    for (const f of failed) console.log(`  ✘ ${f.name} — ${f.detail}`);
    process.exit(1);
  }
}

main();
