#!/usr/bin/env node
/**
 * NEBULA Console (Go) — NEBULA Deploy 前端面板 v1 验收脚本（Playwright）
 *
 * 覆盖（CONTRACT §8.3 / §14 v1）：
 *   1. 安装引导 / 空状态：小白说明 + “让 AI 来做” 提示词与复制按钮；有应用后折叠为紧凑条
 *   2. 版本列表：每应用版本历史，current / previous 标记；预热（preheat）按钮与预览地址（后端未提供时优雅降级 + mock 后端下展示预览）；回滚到指定版本（危险操作确认弹窗 + 确认后实时步骤/日志面板）
 *   3. 实时部署日志：轮询兜底（步骤时间线 + 日志）；SSE 路径（注入假 EventSource + mock overview features.sse 验证事件解析/展示）
 *   4. 待确认：列表/详情/确认/拒绝、二次确认（复选框 + 两步提交）、实时到达提示（轮询兜底检测新请求 → 新到达徽标/提示条；SSE 推送）
 *   5. 数据库：托管/外部筛选、创建托管库、注册外部库表单（连接测试按钮 + 优雅降级）、备份列表与恢复确认、保留策略保存、只读查询（脱敏提示与 *** 脱敏值）
 *   6. 域名：绑定/解绑、DNS 检查状态与配置指引、证书到期与续期状态（续期按钮优雅降级）
 *   7. 运维：资源用量（根据应用详情推导 + mock 超限提示）、按项目筛选、批量操作（逐项兜底 + 批量回滚确认弹窗）、Webhook 订阅管理（后端未提供提示；mock 后端下增删改/测试发送/投递日志）
 *   8. 令牌：创建（作用域应用多选 + 动作多选 + 有效期档）、明文仅显示一次、轮换（兜底提示 + mock 成功展示新明文）、吊销
 *   9. 设置页安装引导与 AI 提示词；浅色主题与移动端响应式截图
 *  10. 全程无 pageerror / 非预期失败请求 / 非预期 console error
 *
 * 用法：node scripts/verify-deploy-ui-v1.mjs [--skip-build] [--keep-data] [--port 3423] [--no-screenshots]
 * 前置：已执行 npm run build:web（生成 dist/web）。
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
const PORT = Number(opt("--port", process.env.DEPLOY_UI_V1_PORT || 3423));
const BASE = `http://127.0.0.1:${PORT}`;
// 注意：其他并行验证脚本会清理 /tmp/nebula-deploy-*，这里使用独立前缀避免互相删除构建产物。
const BIN = opt("--bin", "/tmp/dp-frontend-ui-v1-verify");
const LOG_PATH = "/tmp/dp-frontend-ui-v1-verify.log";
const SHOT_DIR = path.join(ROOT, "docs", "screenshots", "deploy", "v1");
let shotIdx = 0;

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
const agentApi = (method, p, body, token) =>
  http(method, `/api/plugins/nebula-deploy/api/agent${p}`, body, token ? { Authorization: `Bearer ${token}` } : {});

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

/** 准备一个最小静态项目并部署（versionNo 不同则内容不同），返回 { appId, projectId, name }。 */
async function deployStaticProject(name, versionLabel, cliEnv, extra = {}) {
  const projDir = fs.mkdtempSync(path.join(os.tmpdir(), `dp-frontend-ui-v1-${name}-`));
  tmpDirs.push(projDir);
  fs.writeFileSync(
    path.join(projDir, "index.html"),
    `<!doctype html><html><body><h1>${name} ${versionLabel}</h1></body></html>`,
  );
  fs.writeFileSync(path.join(projDir, "nebula.config.json"), JSON.stringify({ app: name }));
  const runEnv = { ...process.env, ...cliEnv };
  if (extra.linkTo) {
    // 复用已有项目（共享 projectId）：先创建 app 绑定到同项目，再 link 后部署。
    const appId = extra.linkTo;
    const link = await runCmd(BIN, ["link", appId, "--json"], { cwd: projDir, env: runEnv });
    assert(link.code === 0, `link 失败：${link.stderr.slice(0, 200)}`);
  }
  const deploy = await runCmd(BIN, ["deploy", "--json"], { cwd: projDir, env: runEnv });
  let deployData = null;
  try {
    deployData = JSON.parse(deploy.stdout.trim());
  } catch {
    /* ignore */
  }
  assert(
    deploy.code === 0 && deployData?.status === "succeeded",
    `部署 ${name} 失败：${deploy.stdout.slice(0, 300)} ${deploy.stderr.slice(0, 200)}`,
  );
  // 读回 project.json 获取 projectId
  let projectId = "";
  try {
    const pf = JSON.parse(fs.readFileSync(path.join(projDir, ".nebula", "project.json"), "utf8"));
    projectId = pf.projectId || "";
  } catch {
    /* ignore */
  }
  return { appId: deployData.appId, projectId, name, projDir };
}

/** 重新部署同一项目（产生新版本）。 */
async function redeployStaticProject(projDir, versionLabel, cliEnv) {
  fs.writeFileSync(
    path.join(projDir, "index.html"),
    `<!doctype html><html><body><h1>updated ${versionLabel}</h1></body></html>`,
  );
  const deploy = await runCmd(BIN, ["deploy", "--json"], { cwd: projDir, env: { ...process.env, ...cliEnv } });
  let deployData = null;
  try {
    deployData = JSON.parse(deploy.stdout.trim());
  } catch {
    /* ignore */
  }
  assert(deploy.code === 0 && deployData?.status === "succeeded", `重新部署失败：${deploy.stdout.slice(0, 300)} ${deploy.stderr.slice(0, 200)}`);
  return deployData;
}

main();

async function main() {
  let browser = null;
  let context = null;
  try {
    if (!SKIP_BUILD || !fs.existsSync(BIN)) {
      console.log("[build] 构建 Go 二进制（需要最新 Web UI 产物）…");
      const b = await runCmd("go", ["build", "-o", BIN, "./cmd/nebula"]);
      if (b.code !== 0) throw new Error(`Go 构建失败：${(b.stderr || b.stdout).slice(-1200)}`);
    }
    const webIndex = path.join(ROOT, "dist", "web", "index.html");
    if (!fs.existsSync(webIndex)) throw new Error("缺少 dist/web/index.html，请先运行 npm run build:web");
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "dp-frontend-ui-v1-data-"));
    deployRoot = fs.mkdtempSync(path.join(os.tmpdir(), "dp-frontend-ui-v1-root-"));
    homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "dp-frontend-ui-v1-home-"));
    tmpDirs.push(dataDir, deployRoot, homeDir);
    const cwd = path.join(os.tmpdir(), "dp-frontend-ui-v1-cwd");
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
        NEBULA_DEPLOY_SERVER_IP: "203.0.113.30",
      },
      stdio: ["ignore", logFd, logFd],
      detached: true,
    });
    if (!(await waitForServer())) throw new Error(`服务启动超时：${fs.readFileSync(LOG_PATH, "utf8").slice(-1200)}`);
    console.log(`[server] 已启动：${BASE}`);

    /* ---------- 令牌（后续准备数据 + 页面测试） ---------- */
    const tokenRes = await consoleApi("POST", "/tokens", { name: "ui-v1-verify", tier: "deployer", apps: ["*"], expiresInDays: 90 });
    assert(tokenRes.status === 201, `创建令牌失败 ${tokenRes.status}`);
    const token = tokenRes.data.token;
    const cliEnv = { HOME: homeDir };
    const login = await runCmd(BIN, ["login", "--server", BASE, "--token", token], { env: { ...process.env, ...cliEnv } });
    assert(login.code === 0, `CLI login 失败：${login.stderr.slice(0, 300)}`);
    // 注意：部署准备项目时需要 HOME=homeDir（~/.nebula/deploy.json），已通过 cliEnv 传递。

    const chromiumPath = findChromium();
    if (!chromiumPath) {
      console.log("  \x1b[33m- SKIP\x1b[0m  未找到 Chromium，跳过 UI 验收（请安装 Chromium 或设置 CHROMIUM_PATH）");
      return;
    }
    console.log(`[browser] ${chromiumPath}`);
    browser = await chromium.launch({ executablePath: chromiumPath, headless: true, args: ["--no-sandbox", "--disable-dev-shm-usage"] });
    context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();

    const pageErrors = [];
    const consoleErrors = [];
    const failedReqs = [];
    // 后端尚未提供 v1 接口时的预期 404/405/501 探测（优雅降级路径），不计入失败。
    const EXPECTED_PROBE_RE =
      /\/console\/(usage|ops\/usage|webhooks|webhooks\/[^/?]+|webhooks\/[^/?]+\/test|webhooks\/[^/?]+\/deliveries|batch|apps\/batch|apps\/[^/?]+\/(preheat|preheats|preheats\/[^/?]+|previews\/[^/?]+\/stop)|tokens\/[^/?]+\/rotate|databases\/external\/test|databases\/[^/?]+\/test|domains\/(renew|recheck))(\?|$)/;
    page.on("pageerror", (e) => pageErrors.push(String(e)));
    page.on("console", (m) => {
      if (m.type() !== "error") return;
      const txt = m.text();
      const locUrl = (m.location && m.location().url) || "";
      if (/Failed to load resource/.test(txt) && EXPECTED_PROBE_RE.test(locUrl)) return;
      consoleErrors.push(`${txt}${locUrl ? ` @ ${locUrl}` : ""}`);
    });
    page.on("response", (r) => {
      if (r.status() < 400 || !r.url().includes("/api/")) return;
      if ([404, 405, 501].includes(r.status()) && EXPECTED_PROBE_RE.test(r.url())) return;
      failedReqs.push(`${r.status()} ${r.request().method()} ${r.url()}`);
    });
    if (!NO_SHOTS) fs.mkdirSync(SHOT_DIR, { recursive: true });
    const shot = async (name) => {
      if (NO_SHOTS) return;
      shotIdx += 1;
      // 等一帧，尽量让过渡/动画稳定。
      await page.waitForTimeout(120);
      await page.screenshot({ path: path.join(SHOT_DIR, `${name}.png`) });
    };

    /* =====================================================================
     * 1. 空状态 / 安装引导（小白视角 + 让 AI 来做）
     * ===================================================================== */
    await check("空状态：安装引导（三步说明 + “让 AI 来做”提示词与复制按钮）", async () => {
      await page.goto(BASE + "/?view=plugin-panel:nebula-deploy:nebula-deploy", { waitUntil: "domcontentloaded" });
      await page.waitForSelector('[data-testid="deploy-panel-root"]', { timeout: 20000 });
      await page.waitForSelector('[data-testid="deploy-apps-empty"]', { timeout: 12000 });
      const guide = page.locator('[data-testid="deploy-onboarding-guide"]');
      await guide.waitFor({ state: "visible", timeout: 6000 });
      const txt = await guide.innerText();
      assert(/创建令牌/.test(txt) && /AI/.test(txt) && /帮我发布上线/.test(txt), "安装引导缺少小白步骤或 AI 提示");
      const prompt = await page.locator('[data-testid="deploy-ai-prompt"]').innerText();
      assert(/nebula pack/.test(prompt) && /nebula deploy/.test(prompt), "AI 提示词内容异常");
      assert((await page.locator('[data-testid="deploy-onboarding-go-tokens"]').count()) === 1, "缺少去创建令牌按钮");
      assert((await page.locator('[data-testid="deploy-ai-prompt-copy"]').count()) === 1, "缺少复制提示词按钮");
      // 7 个页签（v1 新增「运维」）
      for (const t of ["apps", "databases", "domains", "confirmations", "ops", "tokens", "settings"]) {
        assert((await page.locator(`[data-testid="deploy-tab-${t}"]`).count()) === 1, `缺少页签 deploy-tab-${t}`);
      }
      await shot("01-onboarding-empty");
      // 点击“去创建令牌”应切到令牌页签
      await page.locator('[data-testid="deploy-onboarding-go-tokens"]').click();
      await page.waitForSelector('[data-testid="deploy-tokens-tab"]', { timeout: 6000 });
      // 回到应用页签
      await page.locator('[data-testid="deploy-tab-apps"]').click();
      await page.waitForSelector('[data-testid="deploy-onboarding-guide"]', { timeout: 6000 });
      return "空状态引导、AI 提示词、7 页签与跳转均正常";
    });

    /* =====================================================================
     * 准备数据：两个项目（每个各有 v1/v2），共享 projectId 分组
     * ===================================================================== */
    const appA = await deployStaticProject("ui-v1-alpha", "v1", cliEnv);
    await redeployStaticProject(appA.projDir, "v2", cliEnv);
    // 第二应用与 appA 同属一个项目：先用 agent resolve 带 projectId 预创建 app，再 link 部署。
    const resolveB = await agentApi(
      "POST",
      "/apps/resolve",
      { name: "ui-v1-beta", environment: "prod", stack: "static", projectId: appA.projectId },
      token,
    );
    assert(resolveB.status === 200 && resolveB.data?.app?.appId, `预创建 appB 失败：${resolveB.text.slice(0, 200)}`);
    const appB = await deployStaticProject("ui-v1-beta", "v1", cliEnv, { linkTo: resolveB.data.app.appId });
    await redeployStaticProject(appB.projDir, "v2", cliEnv);
    // 详情确认 projectId 相同（保证项目分组筛选可用；若 link 未改 app 记录也无妨，resolve 时已写入）
    const detailA0 = await consoleApi("GET", `/apps/${appA.appId}`);
    const detailB0 = await consoleApi("GET", `/apps/${appB.appId}`);
    const projectIdA = detailA0.data?.app?.projectId || appA.projectId;
    const projectIdB = detailB0.data?.app?.projectId || appB.projectId;
    console.log(`[data] apps=${appA.appId}(${projectIdA}), ${appB.appId}(${projectIdB})`);

    // 托管数据库 + 种子数据（SQLite 文件由 fake DB 驱动使用）
    const dbCreate = await consoleApi("POST", "/databases", { name: "ui-v1-db", engine: "postgres" });
    assert(dbCreate.status === 201 && dbCreate.data.database?.id, `创建数据库失败：${dbCreate.text.slice(0, 200)}`);
    const dbId = dbCreate.data.database.id;
    let sqliteSeeded = false;
    try {
      const { DatabaseSync } = await import("node:sqlite");
      const dbFile = path.join(deployRoot, "var", "lib", "nebula", "users", "admin", "databases", "ui-v1-db", "data", "store.sqlite");
      if (fs.existsSync(dbFile)) {
        const db = new DatabaseSync(dbFile);
        db.exec("CREATE TABLE IF NOT EXISTS app_users (id INTEGER PRIMARY KEY, name TEXT, password TEXT, api_token TEXT)");
        db.exec("DELETE FROM app_users");
        db.exec("INSERT INTO app_users (id, name, password, api_token) VALUES (1, 'alice', 'plain-secret-pw', 'ndt_abcdefghijklmnop123456')");
        db.exec("INSERT INTO app_users (id, name, password, api_token) VALUES (2, 'bob', '$2a$10$abcdefghijklmnopqrstuv', 'tok-xyz')");
        db.close();
        sqliteSeeded = true;
      }
    } catch (e) {
      console.log(`[data] 种子 SQLite 失败（可忽略，改用 SELECT 常量测试脱敏）：${e.message}`);
    }
    console.log(`[data] db=${dbId} sqliteSeeded=${sqliteSeeded}`);

    /* =====================================================================
     * 2. 应用列表：紧凑引导、项目筛选/分组、批量选择
     * ===================================================================== */
    await check("应用列表：有应用后引导折叠为紧凑条；按项目分组/筛选；批量选择与批量重启（逐项兜底）", async () => {
      await page.goto(BASE + "/?view=plugin-panel:nebula-deploy:nebula-deploy", { waitUntil: "domcontentloaded" });
      await page.waitForSelector('[data-testid="deploy-panel-root"]', { timeout: 15000 });
      await page.waitForSelector(`[data-testid="deploy-app-card-${appA.appId}"]`, { timeout: 12000 });
      await page.waitForSelector(`[data-testid="deploy-app-card-${appB.appId}"]`, { timeout: 12000 });
      assert((await page.locator('[data-testid="deploy-onboarding-compact"]').count()) === 1, "应为紧凑引导条");
      await page.locator('[data-testid="deploy-onboarding-toggle"]').click();
      await page.waitForSelector('[data-testid="deploy-onboarding-guide"]', { timeout: 5000 });
      await page.locator('[data-testid="deploy-onboarding-collapse"]').click();
      await page.waitForSelector('[data-testid="deploy-onboarding-compact"]', { timeout: 5000 });
      await shot("02-apps-list");

      const filter = page.locator('[data-testid="deploy-apps-project-filter"]');
      await filter.waitFor({ state: "visible", timeout: 5000 });
      const optCount = await filter.locator("option").count();
      assert(optCount >= 2, `项目筛选选项过少：${optCount}`);
      // 选择包含 appA 的项目
      await filter.selectOption(projectIdA);
      await page.waitForTimeout(300);
      assert((await page.locator(`[data-testid="deploy-app-card-${appA.appId}"]`).count()) === 1, "按项目筛选后应显示 appA");
      await filter.selectOption("all");
      await page.waitForTimeout(300);

      // 批量选择重启
      await page.locator('[data-testid="deploy-apps-select-toggle"]').click();
      await page.waitForSelector('[data-testid="deploy-apps-batch-bar"]', { timeout: 5000 });
      // 仅选 appB 做批量重启：MVP 后端 restart 会把 previous 覆盖为当前版本，避免影响后面 appA 的 previous 标记检查。
      await page.locator(`[data-testid="deploy-app-select-${appB.appId}"]`).check();
      await page.locator('[data-testid="deploy-apps-batch-action"]').selectOption("restart");
      await page.locator('[data-testid="deploy-apps-batch-run"]').click();
      await page.waitForSelector('[data-testid="deploy-batch-results"]', { timeout: 20000 });
      await page.waitForTimeout(600);
      const resText = await page.locator('[data-testid="deploy-batch-results"]').innerText();
      assert(/批量操作结果/.test(resText) && /ui-v1-beta/.test(resText) && /成功 1 \/ 共 1/.test(resText), `批量结果异常：${resText.slice(0, 200)}`);
      await shot("03-apps-batch");
      // 批量回滚（危险操作确认弹窗）→ 取消
      await page.locator('[data-testid="deploy-apps-batch-action"]').selectOption("rollback");
      await page.locator('[data-testid="deploy-apps-batch-run"]').click();
      await page.waitForSelector('[data-testid="deploy-batch-dialog"]', { timeout: 5000 });
      await page.locator('[data-testid="deploy-batch-confirm"]').waitFor({ state: "visible" });
      await page.keyboard.press("Escape");
      await page.waitForTimeout(300);
      await page.locator('[data-testid="deploy-apps-select-toggle"]').click();
      return "紧凑引导、项目筛选、批量选择/重启/回滚确认弹窗正常";
    });

    /* =====================================================================
     * 3. 应用详情：版本列表 + current/previous + 预热兜底 + 回滚确认弹窗 + 实时步骤/日志（轮询兜底）
     * ===================================================================== */
    await check("应用详情：版本列表（current/previous 标记）、预热按钮（后端未提供时优雅降级）、回滚指定版本危险操作确认弹窗 + 实时步骤/日志面板", async () => {
      await page.locator(`[data-testid="deploy-app-card-${appA.appId}"]`).click();
      await page.waitForSelector('[data-testid="deploy-app-detail"]', { timeout: 10000 });
      await page.waitForSelector('[data-testid="deploy-versions-section"]', { timeout: 8000 });
      // 版本行与标记（当前 v2，上一版本 v1）
      assert((await page.locator('[data-testid="deploy-version-row-1"]').count()) === 1, "缺少 v1 版本行");
      assert((await page.locator('[data-testid="deploy-version-row-2"]').count()) === 1, "缺少 v2 版本行");
      assert((await page.locator('[data-testid="deploy-version-current-2"]').count()) === 1, "缺少 current 标记（v2）");
      assert((await page.locator('[data-testid="deploy-version-previous-1"]').count()) === 1, "缺少 previous 标记（v1）");
      // 当前版本的回滚按钮应禁用；历史版本的可用
      assert(await page.locator('[data-testid="deploy-version-rollback-2"]').isDisabled(), "当前版本的回滚按钮应禁用");
      assert(await page.locator('[data-testid="deploy-version-rollback-1"]').isEnabled(), "历史版本回滚按钮应可用");
      // 配额/磁盘信息卡
      const detailText = await page.locator('[data-testid="deploy-app-overview"]').innerText();
      assert(/配额/.test(detailText) && /磁盘用量/.test(detailText), "概览缺少配额/磁盘用量");
      await shot("04-app-detail-versions");

      // 预热（模拟后端无接口 → 404 优雅降级提示；合并后真实后端已提供 /preheat）
      await page.route(/\/console\/apps\/[^/]+\/preheat$/, async (route) => {
        await route.fulfill({ status: 404, contentType: "application/json", body: JSON.stringify({ error: "接口不存在：" + new URL(route.request().url()).pathname, code: "ND_E_NOT_FOUND" }) });
      });
      await page.locator('[data-testid="deploy-version-preheat-2"]').click();
      await page.waitForSelector('[data-testid="deploy-preheat-hint"]', { timeout: 8000 });
      const hint = await page.locator('[data-testid="deploy-preheat-hint"]').innerText();
      assert(/尚未提供版本预热接口|预热/.test(hint), `预热降级提示异常：${hint}`);
      await page.unroute(/\/console\/apps\/[^/]+\/preheat$/);
      await shot("05-preheat-fallback");

      // 回滚弹窗：未勾选时确认按钮禁用；取消不触发
      await page.locator('[data-testid="deploy-version-rollback-1"]').click();
      await page.waitForSelector('[data-testid="deploy-rollback-dialog"]', { timeout: 5000 });
      const dialogText = await page.locator('[data-testid="deploy-rollback-dialog"]').innerText();
      assert(/回滚到 v1/.test(dialogText) && /不会恢复数据库和数据目录/.test(dialogText), "回滚弹窗文案不明确");
      assert(await page.locator('[data-testid="deploy-rollback-confirm"]').isDisabled(), "未勾选确认时回滚按钮应禁用");
      await page.locator('[data-testid="deploy-rollback-reason"]').fill("UI v1 验收：回退到 v1");
      await page.locator('[data-testid="deploy-rollback-ack"]').check();
      assert(await page.locator('[data-testid="deploy-rollback-confirm"]').isEnabled(), "勾选后回滚按钮应可用");
      await shot("06-rollback-dialog");
      // 取消（等待关闭动画结束/弹窗隐藏）
      await page.locator('[data-testid="deploy-rollback-cancel"]').click();
      await page.waitForFunction(
        () => {
          const el = document.querySelector('[data-testid="deploy-rollback-dialog"]');
          return !el || el.getClientRects().length === 0;
        },
        null,
        { timeout: 5000 },
      );

      // 再次打开并确认回滚 → 实时部署日志面板（轮询兜底）出现步骤与日志
      // 合并后真实后端已声明 features.sse/features.preheat；此处 mock overview 关闭 features 以验证轮询兜底路径。
      await page.route("**/api/plugins/nebula-deploy/api/console/overview", async (route) => {
        try {
          const r = await http("GET", "/api/plugins/nebula-deploy/api/console/overview");
          const json = r.data || {};
          json.features = {};
          if (json.server) delete json.server.sse;
          await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(json) });
        } catch {
          await route.continue().catch(() => {});
        }
      });
      // Reload so the panel picks up the mocked (SSE-less) overview before opening the live log.
      await page.goto(`${BASE}/?view=plugin-panel:nebula-deploy:nebula-deploy&tab=apps`, { waitUntil: "domcontentloaded" });
      await page.waitForSelector(`[data-testid="deploy-app-card-${appA.appId}"]`, { timeout: 15000 });
      await page.locator(`[data-testid="deploy-app-card-${appA.appId}"]`).click();
      await page.waitForSelector('[data-testid="deploy-versions-section"]', { timeout: 10000 });
      await page.locator('[data-testid="deploy-version-rollback-1"]').click();
      await page.waitForSelector('[data-testid="deploy-rollback-dialog"]', { timeout: 5000 });
      await page.locator('[data-testid="deploy-rollback-ack"]').check();
      await page.locator('[data-testid="deploy-rollback-confirm"]').click();
      await page.waitForSelector('[data-testid="deploy-live-log"]', { timeout: 15000 });
      // 等待步骤出现（start/health/switch 中至少 2 个）
      let stepCount = 0;
      for (let i = 0; i < 30; i++) {
        stepCount = await page.locator('[data-testid="deploy-live-log-steps"] li').count();
        if (stepCount >= 2) break;
        await page.waitForTimeout(400);
      }
      assert(stepCount >= 2, `实时部署日志步骤不足：${stepCount}`);
      const liveText = await page.locator('[data-testid="deploy-live-log"]').innerText();
      assert(/实时部署日志|回滚/.test(liveText), "实时日志面板标题异常");
      assert((await page.locator('[data-testid="deploy-live-log-mode"]').getAttribute("data-mode")) === "polling", "未声明 SSE 时应使用轮询兜底");
      assert(/回滚|succeeded|完成/.test(liveText), "实时日志缺少终态信息");
      await page.unroute("**/api/plugins/nebula-deploy/api/console/overview");
      await shot("07-live-deploy-log-polling");
      // 关闭实时日志面板
      const closeBtn = page.locator('[data-testid="deploy-live-log-close"]');
      if ((await closeBtn.count()) > 0) await closeBtn.click();
      // 回滚完成后版本标记刷新：current=v1, previous=v2
      await page.waitForFunction(
        () => document.querySelector('[data-testid="deploy-version-current-1"]') !== null,
        null,
        { timeout: 12000 },
      );
      assert((await page.locator('[data-testid="deploy-version-previous-2"]').count()) === 1, "回滚后 previous 应变为 v2");
      // 部署历史出现 rollback 记录，且每行有“查看步骤/日志”按钮
      const histText = await page.locator('[data-testid="deploy-deployments-section"]').innerText();
      assert(/rollback/.test(histText), "部署历史缺少 rollback 记录");
      assert((await page.locator('[data-testid^="deploy-deployment-log-btn-"]').count()) >= 1, "部署历史缺少查看步骤/日志按钮");
      return `版本列表/标记/预热降级/回滚确认弹窗/实时日志轮询兜底正常（步骤 ${stepCount} 个）`;
    });

    /* =====================================================================
     * 4. 实时部署日志：SSE 路径（mock features.sse + 假事件流）
     * ===================================================================== */
    await check("实时部署日志：SSE 模式解析事件流并展示步骤/日志/终态", async () => {
      // 用独立页面 + addInitScript 注入假 EventSource（导航后仍生效），并记录订阅 URL 推送约定事件。
      const ssePage = await context.newPage();
      const ssePageErrors = [];
      const sseConsoleErrors = [];
      ssePage.on("pageerror", (e) => {
        ssePageErrors.push(String(e));
        console.log("[sse pageerror]", String(e));
      });
      ssePage.on("console", (m) => {
        if (m.type() === "error") {
          sseConsoleErrors.push(m.text());
          console.log("[sse console]", m.text());
        }
      });
      await ssePage.addInitScript(() => {
        class FakeEventSource {
          constructor(url) {
            this.url = url;
            this.listeners = {};
            this.onmessage = null;
            this.onopen = null;
            this.onerror = null;
            window.__fakeES = this;
            setTimeout(() => {
              if (this.onopen) this.onopen({});
              const emit = (event, data, id) => {
                const ev = { data: JSON.stringify(data), lastEventId: id || "" };
                if (event && this.listeners[event]) this.listeners[event].forEach((fn) => fn(ev));
                if (!event && this.onmessage) this.onmessage(ev);
              };
              emit("step", { step: "validate", status: "succeeded", message: "bundle 校验通过" }, "1");
              emit("log", { kind: "log", message: "health check http://127.0.0.1:20001/ -> 200", level: "info" }, "2");
              emit("step", { step: "switch", status: "running", message: "切换流量" }, "3");
            }, 80);
          }
          addEventListener(name, fn) {
            (this.listeners[name] = this.listeners[name] || []).push(fn);
          }
          removeEventListener(name, fn) {
            this.listeners[name] = (this.listeners[name] || []).filter((x) => x !== fn);
          }
          close() {
            this.closed = true;
          }
        }
        window.EventSource = FakeEventSource;
      });
      // mock overview：声明 features.sse，并让 list/deployments 等走真实后端；仅把 console/events 保持 404 也无妨（假 ES 不触发 onerror）。
      await ssePage.route("**/api/plugins/nebula-deploy/api/console/overview", async (route) => {
        try {
          const r = await http("GET", "/api/plugins/nebula-deploy/api/console/overview");
          const json = r.data || {};
          json.features = { sse: true, preheat: true, tokenRotate: true };
          await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(json) });
        } catch {
          await route.continue().catch(() => {});
        }
      });
      await ssePage.goto(BASE + "/?view=plugin-panel:nebula-deploy:nebula-deploy", { waitUntil: "domcontentloaded" });
      await ssePage.waitForSelector('[data-testid="deploy-panel-root"]', { timeout: 15000 });
      await ssePage.waitForSelector(`[data-testid="deploy-app-card-${appA.appId}"]`, { timeout: 12000 });
      // 等全局事件流建立（假 ES 订阅 /console/events）
      await ssePage.waitForFunction(() => Boolean(window.__fakeES && String(window.__fakeES.url).includes("/console/events")), null, { timeout: 8000 });

      // 进入详情并打开某条部署记录的步骤/日志面板；预置假 ES 会在打开后接管该面板订阅
      await ssePage.locator(`[data-testid="deploy-app-card-${appA.appId}"]`).click();
      await ssePage.waitForSelector('[data-testid="deploy-deployments-section"]', { timeout: 8000 });
      const logBtn = ssePage.locator('[data-testid^="deploy-deployment-log-btn-"]').first();
      await logBtn.click();
      await ssePage.waitForSelector('[data-testid="deploy-live-log"]', { timeout: 8000 });
      await ssePage.waitForTimeout(900);
      const live = ssePage.locator('[data-testid="deploy-live-log"]');
      const text = await live.innerText();
      assert(/校验产物|切换流量/.test(text), `SSE 步骤事件未展示：${text.slice(0, 200)}`);
      assert(/health check/.test(text), "SSE 日志事件未展示");
      assert((await ssePage.locator('[data-testid="deploy-live-log-mode"]').getAttribute("data-mode")) === "sse", "SSE 模式下应显示实时推送");
      if (!NO_SHOTS) {
        shotIdx += 1;
        await ssePage.screenshot({ path: path.join(SHOT_DIR, "08-live-deploy-log-sse.png") });
      }
      // 收尾
      await ssePage.unroute("**/api/plugins/nebula-deploy/api/console/overview");
      // 还原原生 EventSource（重新加载页面即可，后续测试会 goto）
      await ssePage.close();
      assert(ssePageErrors.length === 0, `SSE 页面 pageerror: ${ssePageErrors.slice(0, 2).join(" | ")}`);
      assert(sseConsoleErrors.length === 0, `SSE 页面 console error: ${sseConsoleErrors.slice(0, 2).join(" | ")}`);
      return "SSE 步骤/日志事件解析与展示正常";
    });

    /* =====================================================================
     * 5. 待确认：实时到达提示（轮询兜底）+ 新到达徽标 + 详情 + 拒绝 / 二次确认
     * ===================================================================== */
    let incomingCfmId = "";
    await check("待确认：轮询兜底自动发现新到达请求（提示条 + 新到达徽标 + 自动检查指示）", async () => {
      // 合并后真实后端已声明 features.sse；此处 mock overview 关闭 features 以验证轮询兜底路径。
      await page.route("**/api/plugins/nebula-deploy/api/console/overview", async (route) => {
        try {
          const r = await http("GET", "/api/plugins/nebula-deploy/api/console/overview");
          const json = r.data || {};
          json.features = {};
          if (json.server) delete json.server.sse;
          await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(json) });
        } catch {
          await route.continue().catch(() => {});
        }
      });
      await page.goto(`${BASE}/?view=plugin-panel:nebula-deploy:nebula-deploy&tab=confirmations`, { waitUntil: "domcontentloaded" });
      await page.waitForSelector('[data-testid="deploy-confirmations-tab"]', { timeout: 15000 });
      await page.waitForSelector('[data-testid="deploy-confirmations-live"]', { timeout: 8000 });
      assert((await page.locator('[data-testid="deploy-confirmations-live"]').getAttribute("data-mode")) === "polling", "SSE 未启用时应显示自动检查（轮询兜底）");
      await page.waitForTimeout(400);
      // 后台创建一个待确认（agent 调 bind_domain → pending）
      const bind = await agentApi("POST", "/domains/bind", { appId: appA.appId, domain: "app.ui-v1.example" }, token);
      assert(bind.status === 200 && bind.data?.status === "pending" && bind.data.confirmation?.id, `创建待确认失败：${bind.text.slice(0, 200)}`);
      incomingCfmId = bind.data.confirmation.id;
      // 最多等 12s（面板每 5s 轮询一次）
      await page.waitForSelector('[data-testid="deploy-confirm-incoming"]', { timeout: 14000 });
      const incomingText = await page.locator('[data-testid="deploy-confirm-incoming"]').innerText();
      assert(/新的待确认请求/.test(incomingText), `到达提示条文案异常：${incomingText}`);
      const hintText = await page.locator('[data-testid="deploy-confirm-live-hint"]').innerText();
      assert(/收到 1 个新的待确认请求/.test(hintText), `实时到达提示异常：${hintText}`);
      await page.waitForSelector(`[data-testid="deploy-confirmation-new-${incomingCfmId}"]`, { timeout: 5000 });
      const row = page.locator(`[data-testid="deploy-confirmation-row-${incomingCfmId}"]`);
      assert((await row.getAttribute("data-new")) === "true", "新到达行应有 data-new=true");
      await shot("09-confirmations-incoming");
      // 点提示条“查看”进入详情
      await page.locator('[data-testid="deploy-confirm-incoming-view"]').click();
      await page.waitForSelector('[data-testid="deploy-confirm-page"]', { timeout: 8000 });
      await page.waitForSelector('[data-testid="deploy-confirm-summary"]', { timeout: 10000 });
      const pageText = await page.locator('[data-testid="deploy-confirm-page"]').innerText();
      assert(/绑定域名/.test(pageText) && /app\.ui-v1\.example/.test(pageText), `确认详情内容异常：${pageText.slice(0, 160)}`);
      await shot("10-confirm-detail-bind-domain");
      // 拒绝该请求（单次确认，无二次确认复选框）
      assert((await page.locator('[data-testid="deploy-confirm-second-check"]').count()) === 0, "bind_domain 不应出现二次确认复选框");
      await page.locator('[data-testid="deploy-confirm-reject"]').click();
      await page.waitForSelector('[data-testid="deploy-confirm-status"]', { timeout: 8000 });
      await page.waitForTimeout(500);
      const st = await consoleApi("GET", `/confirmations/${incomingCfmId}`);
      assert(st.data?.confirmation?.status === "rejected", `拒绝后状态应为 rejected：${st.data?.confirmation?.status}`);
      await page.unroute("**/api/plugins/nebula-deploy/api/console/overview");
      return "轮询自动发现新请求、提示条、新到达徽标、详情与拒绝正常";
    });

    await check("待确认：recover 高风险二次确认（复选框 + 两步提交，未勾选不可确认）", async () => {
      const rec = await agentApi("POST", `/apps/${appA.appId}/recover`, { reason: "UI v1 二次确认验证" }, token);
      assert(rec.status === 200 && rec.data?.status === "pending" && rec.data?.confirmation?.id, `创建 recover 待确认失败：${rec.text.slice(0, 200)}`);
      assert(rec.data.confirmation.requiresSecond === true, "recover 应要求二次确认");
      const cfmId = rec.data.confirmation.id;
      await page.goto(`${BASE}/?view=plugin-panel:nebula-deploy:nebula-deploy&confirm=${cfmId}`, { waitUntil: "domcontentloaded" });
      await page.waitForSelector('[data-testid="deploy-confirm-page"]', { timeout: 15000 });
      await page.waitForSelector('[data-testid="deploy-confirm-summary"]', { timeout: 10000 });
      const text = await page.locator('[data-testid="deploy-confirm-page"]').innerText();
      assert(/恢复到发布前/.test(text) && /V|v\d/.test(text), "recover 确认页说明缺失");
      const cb = page.locator('[data-testid="deploy-confirm-second-check"]');
      assert((await cb.count()) === 1, "缺少二次确认复选框");
      const approve = page.locator('[data-testid="deploy-confirm-approve"]');
      assert(await approve.isDisabled(), "未勾选时确认按钮应禁用");
      assert((await page.locator('[data-testid="deploy-confirm-approve-final"]').count()) === 0, "两步确认：第二步按钮初始不应出现");
      await cb.check();
      assert(await approve.isEnabled(), "勾选后“下一步”按钮应可用");
      await approve.click();
      const finalBtn = page.locator('[data-testid="deploy-confirm-approve-final"]');
      await finalBtn.waitFor({ state: "visible", timeout: 5000 });
      await shot("11-confirm-recover-second-step");
      await finalBtn.click();
      let status = "";
      for (let i = 0; i < 40; i++) {
        await page.waitForTimeout(400);
        const st = await consoleApi("GET", `/confirmations/${cfmId}`);
        status = st.data?.confirmation?.status || "";
        if (status === "executed" || status === "failed") break;
      }
      assert(status === "executed", `recover 二次确认后状态异常：${status}`);
      await page.waitForTimeout(600);
      const outcome = await page.locator('[data-testid="deploy-confirm-outcome"]').innerText();
      assert(/已执行/.test(outcome) && /执行结果/.test(outcome), "确认页未显示已执行结果");
      await shot("12-confirm-recover-executed");
      return "二次确认（复选框 + 两步提交）与执行结果展示正常";
    });

    /* =====================================================================
     * 6. 数据库：筛选、创建、外部库表单 + 连接测试按钮、备份、保留策略、恢复确认、只读查询脱敏
     * ===================================================================== */
    await check("数据库：托管/外部筛选、外部库表单与连接测试按钮（未提供接口时优雅提示）、创建外部库", async () => {
      await page.goto(`${BASE}/?view=plugin-panel:nebula-deploy:nebula-deploy&tab=databases`, { waitUntil: "domcontentloaded" });
      await page.waitForSelector('[data-testid="deploy-databases-tab"]', { timeout: 15000 });
      assert((await page.locator(`[data-testid="deploy-db-row-${dbId}"]`).count()) === 1, "缺少托管数据库行");
      // 筛选标签
      await page.locator('[data-testid="deploy-db-filter-managed"]').click();
      await page.waitForTimeout(200);
      assert((await page.locator('[data-testid="deploy-db-filter-managed"]').getAttribute("data-active")) === "true", "托管筛选未激活");
      await page.locator('[data-testid="deploy-db-filter-external"]').click();
      await page.waitForTimeout(200);
      assert((await page.locator(`[data-testid="deploy-db-row-${dbId}"]`).count()) === 0, "外部筛选下不应显示托管库");
      await page.locator('[data-testid="deploy-db-filter-all"]').click();

      // 外部库表单：校验 + 测试连接按钮（后端无接口 → 优雅提示）
      await page.locator('[data-testid="deploy-db-external-name"]').fill("ui-v1-ext");
      await page.locator('[data-testid="deploy-db-external-url"]').fill("postgres://reader:pass@db.example.com:5432/app");
      assert(!(await page.locator('[data-testid="deploy-db-external-test"]').isDisabled()), "填入连接串后测试按钮应可用");
      await page.locator('[data-testid="deploy-db-external-test"]').click();
      await page.waitForSelector('[data-testid="deploy-db-external-test-result"]', { timeout: 8000 });
      const testText = await page.locator('[data-testid="deploy-db-external-test-result"]').innerText();
      assert(/尚未提供外部数据库连接测试接口|连接成功/.test(testText), `连接测试提示异常：${testText}`);
      await shot("13-databases-external-test");
      // 保存外部库（不勾选测试失败即可保存；MVP 保存成功）
      await page.locator('[data-testid="deploy-db-external-submit"]').click();
      await page.waitForTimeout(900);
      const listText = await page.locator('[data-testid="deploy-databases-tab"]').innerText();
      assert(/ui-v1-ext/.test(listText), "保存外部数据库后列表未出现");
      // 清理连接串输入框不回显
      assert((await page.locator('[data-testid="deploy-db-external-url"]').inputValue()) === "", "保存后连接串应清空且不回显");
      // 外部库筛选
      await page.locator('[data-testid="deploy-db-filter-external"]').click();
      await page.waitForTimeout(250);
      const extOnly = await page.locator('[data-testid="deploy-databases-tab"]').innerText();
      assert(/ui-v1-ext/.test(extOnly) && !/ui-v1-db\b/.test(extOnly), "外部筛选结果异常");
      await page.locator('[data-testid="deploy-db-filter-all"]').click();
      return "数据库筛选、外部库表单、连接测试按钮兜底、保存不回显正常";
    });

    await check("数据库：保留策略保存、备份列表（每日/手动标签）、恢复确认弹窗、只读查询脱敏提示与 *** 脱敏", async () => {
      // 保留策略
      const retInput = page.locator('[data-testid="deploy-db-retention-days"]');
      await retInput.scrollIntoViewIfNeeded();
      await retInput.fill("14");
      await page.locator('[data-testid="deploy-db-retention-save"]').click();
      await page.waitForSelector('[data-testid="deploy-db-retention-notice"]', { timeout: 8000 });
      const notice = await page.locator('[data-testid="deploy-db-retention-notice"]').innerText();
      assert(/保留最近 14 天/.test(notice), `保留策略保存提示异常：${notice}`);
      const settingsRes = await consoleApi("GET", "/settings");
      assert(settingsRes.data?.settings?.backupRetentionDays === 14, `设置未保存 backupRetentionDays=14：${settingsRes.text.slice(0, 200)}`);
      await shot("14-databases-retention");

      // 展开托管库详情
      await page.locator(`[data-testid="deploy-db-toggle-${dbId}"]`).click();
      await page.waitForSelector(`[data-testid="deploy-db-detail-${dbId}"]`, { timeout: 8000 });
      // 创建备份（后端为 manual；我们把一条备份伪造为 daily 标签只做展示逻辑检查——不伪造数据库，先创建 manual）
      await page.locator(`[data-testid="deploy-db-backup-btn-${dbId}"]`).click();
      await page.waitForTimeout(1000);
      const backupsText = await page.locator(`[data-testid="deploy-db-backups-${dbId}"]`).innerText();
      assert(/手动/.test(backupsText), "备份列表应显示手动标签");
      assert(/每日 03:00 自动备份/.test(backupsText), "备份区域缺少每日备份说明");
      const backupsRes = await consoleApi("GET", `/databases/${dbId}/backups`);
      const backupId = backupsRes.data?.items?.[0]?.id;
      assert(backupId, "未查到备份记录");
      // 恢复确认弹窗
      await page.locator(`[data-testid="deploy-db-restore-btn-${backupId}"]`).click();
      await page.waitForSelector('[data-testid="deploy-db-restore-dialog"]', { timeout: 5000 });
      const dlg = await page.locator('[data-testid="deploy-db-restore-dialog"]').innerText();
      assert(/恢复操作会覆盖当前数据库内容/.test(dlg) && /pre-restore/.test(dlg), "恢复确认文案缺失");
      assert(await page.locator('[data-testid="deploy-db-restore-confirm"]').isDisabled(), "未勾选时恢复按钮应禁用");
      await page.locator('[data-testid="deploy-db-restore-ack"]').check();
      await shot("15-databases-restore-dialog");
      await page.locator('[data-testid="deploy-db-restore-confirm"]').click();
      let restoreClosed = false;
      for (let i = 0; i < 30; i++) {
        await page.waitForTimeout(300);
        const el = page.locator('[data-testid="deploy-db-restore-dialog"]');
        if ((await el.count()) === 0) {
          restoreClosed = true;
          break;
        }
        if (!(await el.isVisible().catch(() => false))) {
          restoreClosed = true;
          break;
        }
      }
      if (!restoreClosed) {
        const errTxt = await page.locator('[data-testid="deploy-db-restore-dialog"]').innerText().catch(() => "");
        assert(false, `恢复成功后弹窗应关闭：${errTxt.slice(0, 200)}`);
      }

      // 只读查询：脱敏提示 + 实际脱敏值 ***
      const queryInput = page.locator(`[data-testid="deploy-db-query-${dbId}"] [data-testid="deploy-db-query-input"]`);
      await queryInput.scrollIntoViewIfNeeded();
      if (sqliteSeeded) {
        await queryInput.fill("SELECT id, name, password, api_token FROM app_users ORDER BY id");
        await page.locator('[data-testid="deploy-db-query-run"]').first().click();
        await page.waitForSelector(`[data-testid="deploy-db-query-${dbId}"] [data-testid="deploy-db-query-result"]`, { timeout: 8000 });
        const resultText = await page.locator(`[data-testid="deploy-db-query-${dbId}"] [data-testid="deploy-db-query-result"]`).innerText();
        assert(/已脱敏列:.*password/.test(resultText) && /api_token/.test(resultText), `脱敏列提示缺失：${resultText.slice(0, 300)}`);
        assert(/\*\*\*/.test(resultText), "查询结果未显示 *** 脱敏值");
        assert(!/plain-secret-pw/.test(resultText) && !/ndt_abcdefghijklmnop123456/.test(resultText), "查询结果泄露了敏感原值！");
        assert(/alice/.test(resultText) && /bob/.test(resultText), "普通列应正常显示");
      } else {
        await queryInput.fill("SELECT 'pw' AS password, 'ok' AS name");
        await page.locator('[data-testid="deploy-db-query-run"]').first().click();
        await page.waitForSelector(`[data-testid="deploy-db-query-${dbId}"] [data-testid="deploy-db-query-result"]`, { timeout: 8000 });
        const resultText = await page.locator(`[data-testid="deploy-db-query-${dbId}"] [data-testid="deploy-db-query-result"]`).innerText();
        assert(/已脱敏列:.*password/.test(resultText) && /\*\*\*/.test(resultText), "脱敏列/脱敏值未显示");
      }
      const querySection = await page.locator(`[data-testid="deploy-db-query-${dbId}"]`).innerText();
      assert(/敏感列会自动脱敏/.test(querySection), "查询控制台缺少脱敏/只读提示");
      await shot("16-databases-query-redacted");
      // 外部库详情：不提供自动备份说明 + 测试已保存连接按钮（兜底）
      await page.locator('[data-testid="deploy-db-filter-external"]').click();
      await page.waitForTimeout(300);
      const extRow = page.locator('[data-testid^="deploy-db-row-"]').first();
      const extRowId = (await extRow.getAttribute("data-testid")).replace("deploy-db-row-", "");
      await page.locator(`[data-testid="deploy-db-toggle-${extRowId}"]`).click();
      await page.waitForSelector(`[data-testid="deploy-db-external-actions-${extRowId}"]`, { timeout: 6000 });
      const extText = await page.locator(`[data-testid="deploy-db-detail-${extRowId}"]`).innerText();
      assert(/外部数据库不提供自动备份/.test(extText), "外部库缺少不自动备份说明");
      await page.locator(`[data-testid="deploy-db-test-saved-${extRowId}"]`).click();
      await page.waitForSelector(`[data-testid="deploy-db-test-saved-result-${extRowId}"]`, { timeout: 6000 });
      const savedRes = await page.locator(`[data-testid="deploy-db-test-saved-result-${extRowId}"]`).innerText();
      assert(/尚未提供连接测试接口|连接正常/.test(savedRes), `已保存连接测试提示异常：${savedRes}`);
      await shot("17-databases-external-detail");
      await page.locator('[data-testid="deploy-db-filter-all"]').click();
      return "保留策略、备份列表、恢复确认、只读查询脱敏、外部库详情正常";
    });

    /* =====================================================================
     * 7. 域名：绑定/解绑、DNS 指引、DNS 检查状态、证书到期与续期状态
     * ===================================================================== */
    await check("域名：绑定表单（带服务器 IP 提示）、未启用时的 DNS 配置指引、检查后 DNS 错误提示、解绑确认弹窗、证书到期/续期状态", async () => {
      await page.goto(`${BASE}/?view=plugin-panel:nebula-deploy:nebula-deploy&tab=domains`, { waitUntil: "domcontentloaded" });
      await page.waitForSelector('[data-testid="deploy-domains-tab"]', { timeout: 15000 });
      await page.waitForFunction(
        () => /203\.0\.113\.30/.test(document.querySelector('[data-testid="deploy-domain-bind-section"]')?.textContent || ""),
        null,
        { timeout: 8000 },
      );
      const bindText = await page.locator('[data-testid="deploy-domain-bind-section"]').innerText();
      assert(/203\.0\.113\.30/.test(bindText), "绑定表单缺少服务器 IP 提示");
      // 绑定新域名：未勾选确认时按钮禁用
      await page.locator('[data-testid="deploy-domain-app-select"]').selectOption(appA.appId);
      await page.locator('[data-testid="deploy-domain-input"]').fill("www.ui-v1.example");
      assert(await page.locator('[data-testid="deploy-domain-bind-submit"]').isDisabled(), "未确认时绑定按钮应禁用");
      await page.locator('[data-testid="deploy-domain-bind-confirm"]').check();
      await page.locator('[data-testid="deploy-domain-bind-submit"]').click();
      await page.waitForTimeout(1000);
      assert(/www\.ui-v1\.example/.test(await page.locator('[data-testid="deploy-domains-tab"]').innerText()), "绑定后域名列表未出现");
      const dRes = await consoleApi("GET", "/domains");
      const dom = (dRes.data?.items || []).find((d) => d.domain === "www.ui-v1.example");
      assert(dom, "API 未查到新绑定域名");
      // 未启用 → DNS 配置指引可见
      await page.waitForSelector(`[data-testid="deploy-domain-dns-guide-${dom.id}"]`, { timeout: 6000 });
      const guide = await page.locator(`[data-testid="deploy-domain-dns-guide-${dom.id}"]`).innerText();
      assert(/DNS 配置指引/.test(guide) && /记录类型/.test(guide) && /203\.0\.113\.30/.test(guide), `DNS 指引异常：${guide}`);
      await shot("18-domains-pending-dns-guide");
      // 点击检查（fake DNS 无记录 → dns_error）
      await page.locator(`[data-testid="deploy-domain-check-btn-${dom.id}"]`).click();
      await page.waitForTimeout(1200);
      const rowText = await page.locator(`[data-testid="deploy-domain-row-${dom.id}"]`).innerText();
      assert(/DNS 错误|DNS 未就绪/.test(rowText), `检查后应显示 DNS 未就绪/错误：${rowText.slice(0, 200)}`);
      // 配置 fake DNS 并再次检查 → active，证书到期/续期状态可见，续期按钮出现
      const fdns = await consoleApi("POST", "/domains/fake-dns", { domain: "www.ui-v1.example", ips: ["203.0.113.30"] });
      assert(fdns.status === 200, "fake-dns 配置失败");
      await page.locator(`[data-testid="deploy-domain-check-btn-${dom.id}"]`).click();
      await page.waitForFunction(
        (id) => {
          const el = document.querySelector(`[data-testid="deploy-domain-row-${id}"]`);
          return el && /已启用/.test(el.textContent || "");
        },
        dom.id,
        { timeout: 10000 },
      );
      const activeRow = await page.locator(`[data-testid="deploy-domain-row-${dom.id}"]`).innerText();
      assert(/证书有效/.test(activeRow) && /剩余 \d+ 天/.test(activeRow), `证书到期状态异常：${activeRow.slice(0, 300)}`);
      assert(/到期时间/.test(activeRow), "缺少证书到期时间");
      const renewBtn = page.locator(`[data-testid="deploy-domain-renew-btn-${dom.id}"]`);
      await renewBtn.waitFor({ state: "visible", timeout: 5000 });
      assert(/DNS 正常/.test(activeRow) && /已启用/.test(activeRow), "应显示已启用与 DNS 正常");
      await shot("19-domains-active-cert");
      // 续期按钮（后端未提供 → 优雅提示，不报错）
      await renewBtn.click();
      await page.waitForTimeout(900);
      // 通过 toast/root 文本确认无异常即可；再校验解绑确认弹窗
      await page.locator(`[data-testid="deploy-domain-unbind-btn-${dom.id}"]`).click();
      await page.waitForSelector('[data-testid="deploy-domain-unbind-dialog"]', { timeout: 5000 });
      assert(await page.locator('[data-testid="deploy-domain-unbind-confirm"]').isDisabled(), "未勾选时解绑按钮应禁用");
      await page.locator('[data-testid="deploy-domain-unbind-ack"]').check();
      await shot("20-domains-unbind-dialog");
      await page.locator('[data-testid="deploy-domain-unbind-confirm"]').click();
      await page.waitForTimeout(1000);
      assert((await page.locator(`[data-testid="deploy-domain-row-${dom.id}"]`).count()) === 0, "解绑后域名行应移除");
      return "域名绑定、DNS 指引、检查状态流转、证书到期/续期状态、解绑确认均正常";
    });

    /* =====================================================================
     * 8. 运维：资源用量（推导）、项目筛选、批量操作、Webhook 兜底
     * ===================================================================== */
    await check("运维页签：资源用量（配额/磁盘与超限提示降级）、按项目筛选、批量操作（逐项兜底 + 批量回滚确认弹窗）、Webhook 未提供时提示", async () => {
      // 模拟后端无 /usage 接口 → 前端推导降级（合并后真实后端已提供 /usage）
      await page.route("**/api/plugins/nebula-deploy/api/console/usage", async (route) => {
        await route.fulfill({ status: 404, contentType: "application/json", body: JSON.stringify({ error: "接口不存在：/console/usage", code: "ND_E_NOT_FOUND" }) });
      });
      // 模拟后端无 /webhooks 接口 → 降级提示条（合并后真实后端已提供 /webhooks）
      await page.route(/\/console\/webhooks(?:\/|$|\?)/, async (route) => {
        await route.fulfill({ status: 404, contentType: "application/json", body: JSON.stringify({ error: "接口不存在：/console/webhooks", code: "ND_E_NOT_FOUND" }) });
      });
      await page.goto(`${BASE}/?view=plugin-panel:nebula-deploy:nebula-deploy&tab=ops`, { waitUntil: "domcontentloaded" });
      await page.waitForSelector('[data-testid="deploy-ops-tab"]', { timeout: 15000 });
      await page.waitForSelector('[data-testid="deploy-ops-usage-section"]', { timeout: 10000 });
      await page.waitForTimeout(1200);
      const usageText = await page.locator('[data-testid="deploy-ops-usage-section"]').innerText();
      assert(/资源用量与配额/.test(usageText), "缺少用量标题");
      assert((await page.locator('[data-testid="deploy-ops-usage-derived"]').count()) === 1, "后端无 /usage 接口时应显示推导说明");
      assert((await page.locator(`[data-testid="deploy-ops-usage-row-${appA.appId}"]`).count()) === 1, "缺少 appA 用量行");
      assert(/配额/.test(usageText), "用量行缺少配额信息");
      await page.unroute("**/api/plugins/nebula-deploy/api/console/usage");
      // 注入 mock：伪造 appA 超限的 usage 响应，验证超限提示
      await page.route("**/api/plugins/nebula-deploy/api/console/usage", async (route) => {
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            ok: true,
            disk: { totalBytes: 100 * 1024 * 1024 * 1024, usedBytes: 94 * 1024 * 1024 * 1024, freeBytes: 6 * 1024 * 1024 * 1024, percent: 94, low: true },
            server: { cpuPercent: 42.5, memoryPercent: 63.2, memoryTotalBytes: 8 * 1024 ** 3, memoryUsedBytes: Math.round(8 * 1024 ** 3 * 0.632), diskPercent: 94, diskTotalBytes: 100 * 1024 ** 3, diskFreeBytes: 6 * 1024 ** 3 },
            items: [
              { appId: appA.appId, name: "ui-v1-alpha", status: "running", projectId: projectIdA, cpu: { used: 1.3, limit: 1.0, unit: "核", percent: 130 }, memoryMb: { used: 620, limit: 512, unit: "MB", percent: 121 }, disk: { used: 2300, limit: 2048, unit: "MB", percent: 112 }, quota: { memoryMb: 512, cpu: 1, diskMb: 2048 }, exceeded: true, warnings: ["磁盘超出配额 12%"] },
              { appId: appB.appId, name: "ui-v1-beta", status: "running", projectId: projectIdB, cpu: { used: 0.2, limit: 1.0, unit: "核", percent: 20 }, memoryMb: { used: 128, limit: 512, unit: "MB", percent: 25 }, disk: { used: 100, limit: 2048, unit: "MB", percent: 4.9 }, quota: { memoryMb: 512, cpu: 1, diskMb: 2048 } },
            ],
            total: 2,
          }),
        });
      });
      await page.locator('[data-testid="deploy-ops-usage-refresh"]').click();
      await page.waitForSelector('[data-testid="deploy-ops-quota-exceeded"]', { timeout: 8000 });
      const overText = await page.locator('[data-testid="deploy-ops-quota-exceeded"]').innerText();
      assert(/1 个应用超出资源配额/.test(overText) && /ui-v1-alpha/.test(overText), `超限提示异常：${overText}`);
      assert((await page.locator('[data-testid="deploy-ops-disk-low"]').count()) === 1, "缺少服务器磁盘不足提示");
      assert((await page.locator(`[data-testid="deploy-ops-usage-row-${appA.appId}"]`).getAttribute("data-over-quota")) === "true", "超限行缺少 data-over-quota");
      assert((await page.locator(`[data-testid="deploy-ops-quota-badge-${appA.appId}"]`).count()) === 1, "缺少已超配额徽标");
      const tileText = await page.locator('[data-testid="deploy-ops-memory-tile"]').innerText();
      assert(/63\.2%/.test(tileText), `CPU/内存采样值未显示：${tileText}`);
      await shot("21-ops-usage-exceeded");
      await page.unroute("**/api/plugins/nebula-deploy/api/console/usage");
      await page.locator('[data-testid="deploy-ops-usage-refresh"]').click();
      await page.waitForTimeout(700);

      // 项目筛选
      const chipA = page.locator(`[data-testid="deploy-ops-project-chip-${projectIdA}"]`);
      await chipA.waitFor({ state: "visible", timeout: 6000 });
      const chipText = await chipA.innerText();
      assert(/\d+/.test(chipText), "项目 chip 缺少数量");
      await chipA.click();
      await page.waitForTimeout(200);
      assert((await page.locator(`[data-testid="deploy-ops-app-row-${appA.appId}"]`).count()) === 1, "项目筛选后应显示 appA");
      if (projectIdA !== projectIdB) {
        assert((await page.locator(`[data-testid="deploy-ops-app-row-${appB.appId}"]`).count()) === 0, "项目筛选应隐藏其他项目应用");
      }
      await page.locator('[data-testid="deploy-ops-project-chip-all"]').click();
      await page.waitForTimeout(200);

      // 批量操作：勾选两个应用 → 批量重启（逐项兜底）
      await page.locator(`[data-testid="deploy-ops-batch-check-${appA.appId}"]`).check();
      await page.locator(`[data-testid="deploy-ops-batch-check-${appB.appId}"]`).check();
      await page.locator('[data-testid="deploy-ops-batch-action"]').selectOption("restart");
      await page.locator('[data-testid="deploy-ops-batch-run"]').click();
      await page.waitForSelector('[data-testid="deploy-ops-batch-results"]', { timeout: 30000 });
      await page.waitForTimeout(400);
      const resultsText = await page.locator('[data-testid="deploy-ops-batch-results"]').innerText();
      assert(/成功 2 \/ 共 2/.test(resultsText), `批量结果异常：${resultsText.slice(0, 200)}`);
      assert((await page.locator('[data-testid="deploy-ops-batch-notice"]').count()) === 1, "应提示逐项兜底执行");
      await shot("22-ops-projects-batch");
      // 批量回滚确认弹窗
      await page.locator('[data-testid="deploy-ops-batch-action"]').selectOption("rollback");
      await page.locator('[data-testid="deploy-ops-batch-run"]').click();
      await page.waitForSelector('[data-testid="deploy-ops-batch-dialog"]', { timeout: 5000 });
      await page.locator('[data-testid="deploy-ops-batch-confirm"]').waitFor({ state: "visible" });
      await page.locator('[data-testid="deploy-ops-batch-dialog"] button', { hasText: "取消" }).first().click();
      await page.waitForTimeout(250);

      // Webhook：后端未提供 → 提示条 + 空状态；打开新建弹窗验证表单校验
      await page.waitForSelector('[data-testid="deploy-ops-webhooks-unsupported"]', { timeout: 6000 });
      assert((await page.locator('[data-testid="deploy-ops-webhooks-empty"]').count()) === 1, "缺少 Webhook 空状态");
      await page.locator('[data-testid="deploy-ops-webhook-create-btn"]').click();
      await page.waitForSelector('[data-testid="deploy-webhook-form-dialog"]', { timeout: 5000 });
      await page.locator('[data-testid="deploy-webhook-save"]').click();
      await page.waitForSelector('[data-testid="deploy-webhook-form-error"]', { timeout: 5000 });
      const err1 = await page.locator('[data-testid="deploy-webhook-form-error"]').innerText();
      assert(/请输入 Webhook 地址/.test(err1), `表单校验异常：${err1}`);
      await page.locator('[data-testid="deploy-webhook-url"]').fill("not-a-url");
      await page.locator('[data-testid="deploy-webhook-save"]').click();
      await page.waitForTimeout(200);
      assert(/http:\/\/ 或 https:\/\//.test(await page.locator('[data-testid="deploy-webhook-form-error"]').innerText()), "URL 校验异常");
      await page.locator('[data-testid="deploy-webhook-url"]').fill("https://hooks.example.com/nebula");
      await page.locator('[data-testid="deploy-webhook-name"]').fill("UI v1 Webhook");
      await page.locator('[data-testid="deploy-webhook-event-deploy.succeeded"]').uncheck();
      await page.locator('[data-testid="deploy-webhook-save"]').click();
      await page.waitForTimeout(300);
      // 订阅事件被清空时校验
      // （上面取消了 1 个，仍有 deploy.failed/deploy.rolled_back；补充验证事件全不选）
      const formErr = await page.locator('[data-testid="deploy-webhook-form-error"]').count();
      if (formErr === 0) {
        await page.locator('[data-testid="deploy-webhook-event-deploy.failed"]').uncheck();
        await page.locator('[data-testid="deploy-webhook-event-deploy.rolled_back"]').uncheck();
        await page.locator('[data-testid="deploy-webhook-save"]').click();
        await page.waitForTimeout(300);
        const t = await page.locator('[data-testid="deploy-webhook-form-error"]').innerText();
        assert(/至少勾选一个订阅事件/.test(t), `事件校验异常：${t}`);
        await page.locator('[data-testid="deploy-webhook-event-deploy.succeeded"]').check();
      }
      await shot("23-ops-webhook-form");
      await page.keyboard.press("Escape");
      await page.waitForTimeout(250);
      await page.unroute(/\/console\/webhooks(?:\/|$|\?)/);
      return "用量/超限提示、项目筛选、批量操作与回滚确认、Webhook 兜底与表单校验正常";
    });

    /* =====================================================================
     * 9. 运维（mock 后端）：Webhook 增删改/测试发送/投递日志
     * ===================================================================== */
    await check("运维（mock 后端）：Webhook 列表展示、测试发送、投递日志、编辑启用状态、删除确认", async () => {
      const state = {
        hooks: [
          {
            id: "wh_1",
            name: "企业微信通知",
            url: "https://qyapi.example.com/hook/abc",
            events: ["deploy.succeeded", "deploy.failed"],
            enabled: true,
            hasSecret: true,
            lastStatusCode: 200,
            lastDeliveryAt: new Date().toISOString(),
            createdAt: new Date().toISOString(),
          },
        ],
        deliveries: [
          { id: "dly_1", webhookId: "wh_1", event: "deploy.succeeded", status: "success", statusCode: 200, attempt: 1, durationMs: 88, createdAt: new Date().toISOString() },
          { id: "dly_2", webhookId: "wh_1", event: "deploy.failed", status: "failed", statusCode: 502, attempt: 3, durationMs: 1500, error: "HTTP 502 Bad Gateway", nextRetryAt: new Date(Date.now() + 60000).toISOString(), createdAt: new Date().toISOString() },
        ],
        testCalls: 0,
      };
      await page.route(/\/console\/webhooks(?:\/|$|\?)/, async (route) => {
        const req = route.request();
        const url = new URL(req.url());
        const method = req.method();
        const p = url.pathname;
        const json = (status, body) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
        if (method === "GET" && /\/webhooks$/.test(p)) return json(200, { items: state.hooks, total: state.hooks.length });
        if (method === "POST" && /\/webhooks\/[^/]+\/test$/.test(p)) {
          state.testCalls += 1;
          return json(200, { ok: true, status: "success", statusCode: 200, message: "测试事件已送达" });
        }
        if (method === "GET" && /\/webhooks\/[^/]+\/deliveries$/.test(p)) return json(200, { items: state.deliveries, total: state.deliveries.length });
        if (method === "PATCH" && /\/webhooks\/[^/]+$/.test(p)) {
          const id = p.split("/").pop();
          const body = JSON.parse(req.postData() || "{}");
          const idx = state.hooks.findIndex((h) => h.id === id);
          if (idx >= 0) state.hooks[idx] = { ...state.hooks[idx], ...body };
          return json(200, { ok: true, webhook: state.hooks[idx] });
        }
        if (method === "POST" && /\/webhooks$/.test(p)) {
          const body = JSON.parse(req.postData() || "{}");
          const hook = { id: "wh_2", ...body, hasSecret: Boolean(body.secret), lastStatusCode: 0 };
          state.hooks.push(hook);
          return json(201, { ok: true, webhook: hook });
        }
        if (method === "DELETE" && /\/webhooks\/[^/]+$/.test(p)) {
          const id = p.split("/").pop();
          state.hooks = state.hooks.filter((h) => h.id !== id);
          return json(200, { ok: true });
        }
        return json(404, { error: "mock 未实现" });
      });
      await page.locator('[data-testid="deploy-ops-webhooks-refresh"]').click();
      await page.waitForSelector('[data-testid="deploy-webhook-row-wh_1"]', { timeout: 8000 });
      const rowText = await page.locator('[data-testid="deploy-webhook-row-wh_1"]').innerText();
      assert(/企业微信通知/.test(rowText) && /deploy\.succeeded/.test(rowText) && /HTTP 200/.test(rowText), `Webhook 行内容异常：${rowText.slice(0, 200)}`);
      // 测试发送
      await page.locator('[data-testid="deploy-webhook-test-btn-wh_1"]').click();
      await page.waitForSelector('[data-testid="deploy-webhook-test-result-wh_1"]', { timeout: 6000 });
      const testText = await page.locator('[data-testid="deploy-webhook-test-result-wh_1"]').innerText();
      assert(/测试事件已发送/.test(testText) && state.testCalls === 1, `测试发送提示异常：${testText}`);
      // 投递日志
      await page.locator('[data-testid="deploy-webhook-deliveries-btn-wh_1"]').click();
      await page.waitForSelector('[data-testid="deploy-webhook-deliveries-dialog"]', { timeout: 6000 });
      await page.waitForSelector('[data-testid="deploy-webhook-delivery-dly_1"]', { timeout: 6000 });
      const dlgText = await page.locator('[data-testid="deploy-webhook-deliveries-dialog"]').innerText();
      assert(/deploy\.succeeded/.test(dlgText) && /失败/.test(dlgText) && /502/.test(dlgText) && /下次重试/.test(dlgText), `投递日志内容异常：${dlgText.slice(0, 300)}`);
      await shot("24-ops-webhook-deliveries");
      await page.locator('[data-testid="deploy-webhook-deliveries-dialog"] button', { hasText: "关闭" }).first().click();
      await page.waitForTimeout(250);
      // 编辑：停用
      await page.locator('[data-testid="deploy-webhook-edit-btn-wh_1"]').click();
      await page.waitForSelector('[data-testid="deploy-webhook-form-dialog"]', { timeout: 5000 });
      await page.locator('[data-testid="deploy-webhook-enabled"]').uncheck();
      await page.locator('[data-testid="deploy-webhook-save"]').click();
      await page.waitForTimeout(500);
      await page.waitForFunction(() => /已停用/.test(document.querySelector('[data-testid="deploy-webhook-row-wh_1"]')?.textContent || ""), null, { timeout: 6000 });
      // 新建
      await page.locator('[data-testid="deploy-ops-webhook-create-btn"]').click();
      await page.waitForSelector('[data-testid="deploy-webhook-form-dialog"]', { timeout: 5000 });
      await page.locator('[data-testid="deploy-webhook-name"]').fill("Slack 通知");
      await page.locator('[data-testid="deploy-webhook-url"]').fill("https://hooks.slack.com/services/T/B/X");
      await page.locator('[data-testid="deploy-webhook-save"]').click();
      await page.waitForSelector('[data-testid="deploy-webhook-row-wh_2"]', { timeout: 6000 });
      // 删除确认
      await page.locator('[data-testid="deploy-webhook-delete-btn-wh_2"]').click();
      await page.waitForSelector('[data-testid="deploy-webhook-delete-dialog"]', { timeout: 5000 });
      await shot("25-ops-webhook-delete-dialog");
      await page.locator('[data-testid="deploy-webhook-delete-confirm"]').click();
      await page.waitForTimeout(500);
      assert((await page.locator('[data-testid="deploy-webhook-row-wh_2"]').count()) === 0, "删除后 Webhook 行应移除");
      await page.unroute(/\/console\/webhooks(?:\/|$|\?)/);
      await page.locator('[data-testid="deploy-ops-webhooks-refresh"]').click();
      await page.waitForTimeout(500);
      return "Webhook 列表/测试发送/投递日志/编辑/新建/删除均正常";
    });

    /* =====================================================================
     * 10. 令牌：作用域多选、有效期档、创建（明文仅一次）、轮换兜底、吊销
     * ===================================================================== */
    let createdTokenId = "";
    await check("令牌：创建令牌（应用作用域多选 + 动作多选 + 有效期档 + 永不过期），明文仅显示一次", async () => {
      await page.goto(`${BASE}/?view=plugin-panel:nebula-deploy:nebula-deploy&tab=tokens`, { waitUntil: "domcontentloaded" });
      await page.waitForSelector('[data-testid="deploy-tokens-tab"]', { timeout: 15000 });
      // 作用域面板存在
      await page.waitForSelector('[data-testid="deploy-token-app-scope"]', { timeout: 6000 });
      await page.waitForSelector('[data-testid="deploy-token-actions-scope"]', { timeout: 6000 });
      assert((await page.locator('[data-testid="deploy-token-action-read"]').isChecked()), "reader 动作默认勾选缺失");
      // 切换权限档为 admin → 动作默认全选；再切回 deployer
      await page.locator('[data-testid="deploy-token-tier"]').selectOption("admin");
      assert(await page.locator('[data-testid="deploy-token-action-admin"]').isChecked(), "admin 档应默认勾选 admin 动作");
      await page.locator('[data-testid="deploy-token-tier"]').selectOption("reader");
      assert(!(await page.locator('[data-testid="deploy-token-action-deploy"]').isChecked()), "reader 档不应默认勾选 deploy");
      await page.locator('[data-testid="deploy-token-tier"]').selectOption("deployer");
      // 有效期档
      await page.locator('[data-testid="deploy-token-expiry-preset-30"]').click();
      assert((await page.locator('[data-testid="deploy-token-expiry"]').inputValue()) === "30", "有效期档未写入输入框");
      // 永不过期勾选后禁用输入框
      await page.locator('[data-testid="deploy-token-no-expiry"]').check();
      assert(await page.locator('[data-testid="deploy-token-expiry"]').isDisabled(), "永不过期时天数输入应禁用");
      await page.locator('[data-testid="deploy-token-no-expiry"]').uncheck();
      // 指定应用范围：未选应用时校验
      await page.locator('[data-testid="deploy-token-app-scope-selected"]').click();
      await page.locator('[data-testid="deploy-token-name"]').fill("ui-v1-scoped-token");
      await page.locator('[data-testid="deploy-token-create-submit"]').click();
      await page.waitForSelector('[data-testid="deploy-token-create-error"]', { timeout: 5000 });
      assert(/至少选择一个允许访问的应用/.test(await page.locator('[data-testid="deploy-token-create-error"]').innerText()), "应用范围校验异常");
      // 选择 appA，并追加 db 动作
      await page.locator(`[data-testid="deploy-token-app-${appA.appId}"]`).check();
      await page.locator('[data-testid="deploy-token-action-domain"]').uncheck();
      await page.locator('[data-testid="deploy-token-action-db"]').check();
      await shot("26-tokens-create-scoped");
      await page.locator('[data-testid="deploy-token-create-submit"]').click();
      await page.waitForSelector('[data-testid="deploy-token-plaintext"]', { timeout: 8000 });
      const plain = await page.locator('[data-testid="deploy-token-plaintext-value"]').innerText();
      assert(/^ndt_[A-Za-z0-9_-]{20,}$/.test(plain.trim()), `明文格式异常：${plain.slice(0, 30)}`);
      assert(/只会显示这一次/.test(await page.locator('[data-testid="deploy-token-plaintext"]').innerText()), "缺少明文仅显示一次提示");
      await shot("27-tokens-plaintext-once");
      // 关闭明文；刷新页面后明文不再出现
      await page.locator('[data-testid="deploy-token-plaintext-close"]').click();
      await page.waitForTimeout(300);
      assert((await page.locator('[data-testid="deploy-token-plaintext-value"]').count()) === 0, "关闭后明文应消失");
      const tokensRes = await consoleApi("GET", "/tokens");
      const created = (tokensRes.data?.tokens || []).find((t) => t.name === "ui-v1-scoped-token");
      assert(created, "新令牌未出现在列表");
      createdTokenId = created.id;
      assert(Array.isArray(created.scopes?.applications) && created.scopes.applications.length === 1 && created.scopes.applications[0] === appA.appId, `令牌应用作用域未保存：${JSON.stringify(created.scopes)}`);
      const rowText = await page.locator(`[data-testid="deploy-token-row-${createdTokenId}"]`).innerText();
      assert(/ui-v1-alpha/.test(rowText) || new RegExp(appA.appId).test(rowText), "令牌行未显示应用作用域");
      await page.waitForTimeout(200);
      // 明文不再出现
      assert((await page.locator('[data-testid="deploy-token-plaintext"]').count()) === 0, "明文应只显示一次");
      // 输入框已清空
      assert((await page.locator('[data-testid="deploy-token-name"]').inputValue()) === "", "创建后名称输入框应清空");
      return `作用域多选/有效期档/明文一次正常（token ${createdTokenId}）`;
    });

    await check("令牌：轮换（未提供接口时提示可先新建再撤销；mock 后端下成功显示新明文）与吊销确认", async () => {
      // 1) 模拟后端无 rotate 接口（404）→ 弹窗确认后显示优雅降级提示（合并后真实后端已提供 rotate）
      await page.route("**/api/plugins/nebula-deploy/api/console/tokens/*/rotate", async (route) => {
        await route.fulfill({ status: 404, contentType: "application/json", body: JSON.stringify({ error: "接口不存在：/console/tokens/rotate", code: "ND_E_NOT_FOUND" }) });
      });
      await page.locator(`[data-testid="deploy-token-rotate-btn-${createdTokenId}"]`).click();
      await page.waitForSelector('[data-testid="deploy-token-rotate-dialog"]', { timeout: 5000 });
      const rotateDlgText = await page.locator('[data-testid="deploy-token-rotate-dialog"]').innerText();
      assert(/旧令牌马上失效/.test(rotateDlgText), "轮换弹窗缺少风险提示");
      await shot("28-tokens-rotate-dialog");
      await page.locator('[data-testid="deploy-token-rotate-confirm"]').click();
      await page.waitForSelector('[data-testid="deploy-token-rotate-error"]', { timeout: 8000 });
      const rotateErr = await page.locator('[data-testid="deploy-token-rotate-error"]').innerText();
      assert(/尚未提供令牌轮换接口|可先创建新令牌并撤销旧令牌/.test(rotateErr), `轮换降级提示异常：${rotateErr}`);
      await page.keyboard.press("Escape");
      await page.waitForTimeout(300);
      await page.unroute("**/api/plugins/nebula-deploy/api/console/tokens/*/rotate");

      // 2) mock rotate 接口 → 成功并显示新明文一次
      const newPlain = "ndt_" + "A".repeat(20) + "mockrotate123456";
      await page.route("**/api/plugins/nebula-deploy/api/console/tokens/*/rotate", async (route) => {
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({ ok: true, token: newPlain, id: createdTokenId, info: { id: createdTokenId, name: "ui-v1-scoped-token", tier: "deployer" } }),
        });
      });
      await page.locator(`[data-testid="deploy-token-rotate-btn-${createdTokenId}"]`).click();
      await page.waitForSelector('[data-testid="deploy-token-rotate-dialog"]', { timeout: 5000 });
      await page.locator('[data-testid="deploy-token-rotate-confirm"]').click();
      await page.waitForSelector('[data-testid="deploy-token-plaintext"]', { timeout: 8000 });
      const shown = await page.locator('[data-testid="deploy-token-plaintext-value"]').innerText();
      assert(shown.trim() === newPlain, "轮换后应显示新令牌明文");
      assert(/令牌已轮换/.test(await page.locator('[data-testid="deploy-token-plaintext"]').innerText()), "轮换明文区缺少轮换提示");
      await shot("29-tokens-rotated-plaintext");
      await page.locator('[data-testid="deploy-token-plaintext-close"]').click();
      await page.unroute("**/api/plugins/nebula-deploy/api/console/tokens/*/rotate");
      await page.waitForTimeout(300);

      // 3) 吊销确认弹窗（真实后端）
      await page.locator(`[data-testid="deploy-token-revoke-btn-${createdTokenId}"]`).click();
      await page.waitForSelector('[data-testid="deploy-token-revoke-dialog"]', { timeout: 5000 });
      assert(await page.locator('[data-testid="deploy-token-revoke-confirm"]').isEnabled(), "吊销确认按钮应可用");
      await shot("30-tokens-revoke-dialog");
      await page.locator('[data-testid="deploy-token-revoke-confirm"]').click();
      await page.waitForTimeout(900);
      const tokensRes = await consoleApi("GET", "/tokens");
      assert(!(tokensRes.data?.tokens || []).some((t) => t.id === createdTokenId), "吊销后令牌应从列表移除");
      assert((await page.locator(`[data-testid="deploy-token-row-${createdTokenId}"]`).count()) === 0, "吊销后令牌行应消失");
      return "轮换降级提示、mock 轮换新明文、吊销确认均正常";
    });

    /* =====================================================================
     * 11. 详情页：版本预热 mock（展示预览地址）、部署历史“查看步骤/日志”
     * ===================================================================== */
    await check("应用详情（mock 预热接口）：预热按钮显示预览地址与端口，可停止预热", async () => {
      await page.route(/\/console\/apps\/[^/]+\/preheat$/, async (route) => {
        const body = JSON.parse(route.request().postData() || "{}");
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            ok: true,
            version: body.version,
            preheat: { id: "prh_1", version: body.version, status: "running", port: 23456, previewUrl: `http://203.0.113.30:23456/__nd/ui-v1-alpha/v${body.version}/` },
          }),
        });
      });
      await page.route(/\/console\/apps\/[^/]+\/previews\/[^/]+\/stop$/, async (route) => {
        await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true, preview: { id: "prh_1", status: "stopped" } }) });
      });
      await page.goto(`${BASE}/?view=plugin-panel:nebula-deploy:nebula-deploy&tab=apps`, { waitUntil: "domcontentloaded" });
      await page.waitForSelector(`[data-testid="deploy-app-card-${appA.appId}"]`, { timeout: 15000 });
      await page.locator(`[data-testid="deploy-app-card-${appA.appId}"]`).click();
      await page.waitForSelector('[data-testid="deploy-versions-section"]', { timeout: 10000 });
      const detailRes = await consoleApi("GET", `/apps/${appA.appId}`);
      const curVer = detailRes.data?.app?.currentVersion || 1;
      assert((await page.locator(`[data-testid="deploy-version-current-${curVer}"]`).count()) === 1, `缺少 current 标记（实际当前版本 v${curVer}）`);
      const targetVer = curVer === 2 ? 1 : 2;
      await page.locator(`[data-testid="deploy-version-preheat-${targetVer}"]`).click();
      await page.waitForSelector(`[data-testid="deploy-preheat-preview-${targetVer}"]`, { timeout: 8000 });
      const previewText = await page.locator(`[data-testid="deploy-preheat-preview-${targetVer}"]`).innerText();
      assert(/端口 23456/.test(previewText), `预热预览缺少端口：${previewText}`);
      const href = await page.locator(`[data-testid="deploy-preheat-url-${targetVer}"]`).getAttribute("href");
      assert(href === `http://203.0.113.30:23456/__nd/ui-v1-alpha/v${targetVer}/`, `预览地址异常：${href}`);
      await shot("31-preheat-preview");
      await page.locator(`[data-testid="deploy-preheat-stop-${targetVer}"]`).click();
      await page.waitForTimeout(600);
      assert((await page.locator(`[data-testid="deploy-preheat-preview-${targetVer}"]`).count()) === 0, "停止预热后预览条应消失");
      await page.unroute(/\/console\/apps\/[^/]+\/preheat$/);
      await page.unroute(/\/console\/apps\/[^/]+\/previews\/[^/]+\/stop$/);
      return "预热预览地址/端口展示与停止预热正常";
    });

    /* =====================================================================
     * 12. 设置页安装引导 + 浅色主题 + 移动端响应式
     * ===================================================================== */
    await check("设置页：安装引导与“让 AI 来做”提示词可见；运行时信息正常", async () => {
      await page.locator('[data-testid="deploy-tab-settings"]').click();
      await page.waitForSelector('[data-testid="deploy-settings-onboarding"]', { timeout: 10000 });
      const text = await page.locator('[data-testid="deploy-settings-onboarding"]').innerText();
      assert(/安装引导/.test(text) && /nebula install-ai/.test(text) && /nebula pack/.test(text), "设置页安装引导内容异常");
      assert((await page.locator('[data-testid="deploy-install-ai-copy"]').count()) === 1, "缺少复制安装命令按钮");
      const rootText = await page.locator('[data-testid="deploy-panel-root"]').innerText();
      assert(/fake/.test(rootText) || /运行时/.test(rootText), "缺少运行时信息");
      await shot("32-settings-onboarding");
      return "设置页安装引导与运行时信息正常";
    });

    await check("浅色主题与移动端响应式渲染正常（无横向溢出/无报错）", async () => {
      await page.goto(`${BASE}/?view=plugin-panel:nebula-deploy:nebula-deploy&tab=apps`, { waitUntil: "domcontentloaded" });
      await page.waitForSelector('[data-testid="deploy-panel-root"]', { timeout: 15000 });
      await page.waitForSelector(`[data-testid="deploy-app-card-${appA.appId}"]`, { timeout: 12000 });
      // 浅色主题
      await page.evaluate(() => document.documentElement.setAttribute("data-theme", "light"));
      await page.waitForTimeout(300);
      await shot("33-light-theme-apps");
      await page.locator('[data-testid="deploy-tab-ops"]').click();
      await page.waitForSelector('[data-testid="deploy-ops-tab"]', { timeout: 8000 });
      await page.waitForTimeout(600);
      await shot("34-light-theme-ops");
      await page.evaluate(() => document.documentElement.setAttribute("data-theme", "dark"));
      // 移动端视口
      await page.setViewportSize({ width: 390, height: 844 });
      await page.locator('[data-testid="deploy-tab-apps"]').click();
      await page.waitForSelector(`[data-testid="deploy-app-card-${appA.appId}"]`, { timeout: 8000 });
      await page.waitForTimeout(400);
      const overflow = await page.evaluate(() => {
        const root = document.querySelector('[data-testid="deploy-panel-root"]');
        if (!root) return 999;
        return root.scrollWidth - root.clientWidth;
      });
      assert(overflow <= 2, `移动端面板横向溢出 ${overflow}px`);
      await shot("35-mobile-apps");
      await page.locator('[data-testid="deploy-tab-confirmations"]').click();
      await page.waitForTimeout(500);
      await shot("36-mobile-confirmations");
      await page.setViewportSize({ width: 1440, height: 900 });
      return "浅色主题与移动端响应式正常";
    });

    /* =====================================================================
     * 13. 全局：无 pageerror / 非预期 console error / 非预期失败请求
     * ===================================================================== */
    await check("全程无 pageerror / 非预期 console error / 非预期失败请求", async () => {
      assert(pageErrors.length === 0, `pageerror ${pageErrors.length}: ${pageErrors.slice(0, 2).join(" | ")}`);
      assert(consoleErrors.length === 0, `console error ${consoleErrors.length}: ${consoleErrors.slice(0, 3).join(" | ")}`);
      const realFailed = failedReqs.filter((f) => !EXPECTED_PROBE_RE.test(f));
      assert(realFailed.length === 0, `失败请求：${realFailed.slice(0, 3).join(" | ")}`);
      return "无控制台错误与失败请求";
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
  if (!NO_SHOTS) console.log(`[screenshots] ${shotIdx} 张 → ${SHOT_DIR}`);
  console.log(`\n[结果] ${results.length - failed.length}/${results.length} 通过${failed.length ? `，${failed.length} 失败` : ""}`);
  if (failed.length) {
    for (const f of failed) console.log(`  ✘ ${f.name} — ${f.detail}`);
    process.exit(1);
  }
}
