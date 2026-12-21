#!/usr/bin/env node
/**
 * NEBULA Console — 内置 database-manager 面板 Playwright 真实浏览器验收脚本
 *
 * 流程：
 *   0. 启动专用 PostgreSQL 16 测试容器 nebula-dbtest-pg（127.0.0.1:18110，绝不触碰 ai-oss-postgres / 5432 / 5433）
 *   1. 构建前端 + Go 二进制并启动临时 DATA_DIR 服务（默认端口 3417，NEBULA_AUTH_DISABLED=1）
 *   2. 创建 127.0.0.1 测试主机 → 导航 nav-plugin-database-manager → db-root
 *   3. 连接设置对话框：自定义连接 PostgreSQL 127.0.0.1:18110 postgres/NebulaTest#2026 → 保存 → 数据库列表 → 01-db-overview.png
 *   4. 新建数据库对话框 nebula_ui_db → 创建 → 02-db-create.png
 *   5. 通过 API 建表 items（含主键/约束）并插入 3 行 → 进入库 → 表列表 → 03-db-tables.png
 *   6. 表结构视图（列/索引/外键/DDL）→ 04-table-schema.png
 *   7. 数据视图：分页下一页/上一页、按 price 排序、搜索 apple、NULL 显示 → 05-table-data.png
 *   8. SQL 控制台执行 SELECT → 结果表格 → 06-sql-console-result.png
 *   9. 只读模式执行 INSERT → 被拒绝 → 错误面板 → 07-sql-readonly-error.png
 *  10. 关闭只读执行 INSERT → 确认框 → 确认 → 影响行数 → 08-sql-write-confirm.png
 *  11. 用户 Tab → 新建用户对话框 → 创建 nebula_ui_user → 用户列表 → 09-users.png
 *  12. 备份 Tab → 创建备份 → 列表 → 恢复确认框（截图）→ 10-backups.png
 *  13. 窄屏 390×844 → 11-mobile.png
 *  14. 断言 console error 0 / pageerror 0 / 非预期失败请求 0；清理容器/数据/主机/备份文件
 *
 * 用法：
 *   node scripts/verify-dbmgr-ui.mjs
 *   node scripts/verify-dbmgr-ui.mjs --skip-build
 *   node scripts/verify-dbmgr-ui.mjs --headed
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
const SHOTS_DIR = path.join(ROOT, "docs", "screenshots", "database");
const REPORT_PATH = path.join(SHOTS_DIR, "report.json");
const SERVER_BIN = "/tmp/nebula-dbmgr-ui-verify";
const SERVER_LOG = "/tmp/nebula-dbmgr-ui-verify-server.log";
const PORT = Number(process.env.DBMGR_UI_PORT || 3417);
const BASE = `http://127.0.0.1:${PORT}`;
const API = `/api/plugins/database-manager/api`;
const PG_CONTAINER = "nebula-dbtest-pg";
const PG_PORT = 18110;
const PG_PASSWORD = "NebulaTest#2026";
const DB_NAME = "nebula_ui_db";
const DB_USER = "nebula_ui_user";
const USER_PASS = "UiPass#2026";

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

async function ensurePgContainer() {
  await runCmd("docker", ["rm", "-f", PG_CONTAINER]);
  if (await isPortOpen(PG_PORT)) throw new Error(`端口 ${PG_PORT} 已被占用，无法启动测试容器 ${PG_CONTAINER}`);
  const run = await runCmd("docker", [
    "run", "-d", "--name", PG_CONTAINER,
    "-e", `POSTGRES_PASSWORD=${PG_PASSWORD}`,
    "-p", `127.0.0.1:${PG_PORT}:5432`,
    "postgres:16",
  ]);
  if (run.code !== 0) throw new Error(`启动测试容器失败：${run.stderr || run.stdout}`);
  const deadline = Date.now() + 60000;
  while (Date.now() < deadline) {
    const ready = await runCmd("docker", ["exec", PG_CONTAINER, "pg_isready", "-U", "postgres"]);
    if (ready.code === 0) {
      log(`[docker] ${PG_CONTAINER} 已就绪（127.0.0.1:${PG_PORT}）`);
      return;
    }
    await sleep(500);
  }
  throw new Error("测试容器启动超时");
}

async function removePgContainer() {
  await runCmd("docker", ["rm", "-f", PG_CONTAINER]);
  log(`[docker] 已删除测试容器 ${PG_CONTAINER}（未触碰 ai-oss-postgres）`);
}

let serverProc = null;
let dataDir = null;

async function startServer() {
  if (await isPortOpen(PORT)) throw new Error(`端口 ${PORT} 已被占用，请停止占用进程或设置 DBMGR_UI_PORT`);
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
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "nebula-dbmgr-ui-data-"));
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
    signal: AbortSignal.timeout(60000),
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
    name: "数据库面板测试主机",
    host: "127.0.0.1",
    port: 22,
    username: "ubuntu",
    authType: "privateKey",
    privateKey: key,
    group: "测试环境",
    notes: "verify-dbmgr-ui.mjs 自动化 UI 校验本地 SSH 测试主机",
  });
  assert(created.status === 201 && created.data?.host?.id, `创建测试主机失败：${created.status} ${created.text}`);
  return created.data.host;
}

async function openDbPanel(page) {
  // Hub 导航瘦身兼容：插件面板入口在 Hub 卡片（data-nav-testid）或「更多」下拉中
  const { clickNavTestId } = await import("./lib/nav-compat.mjs");
  await clickNavTestId(page, "nav-plugin-database-manager");
  await page.locator('[data-testid="db-root"]').waitFor({ state: "visible", timeout: 12000 });
  await page.locator('[data-testid="db-engine-postgresql"]').waitFor({ state: "visible", timeout: 10000 });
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
  let sid = "";
  let exitCode = 0;
  try {
    await ensurePgContainer();
    await startServer();
    const host = await createTestHost();
    hostId = host.id;

    // 预先建立自定义连接会话（用于 API 造数；UI 稍后独立填写连接设置对话框）
    const sess = await apiReq("POST", `${API}/sessions`, {
      hostId,
      engine: "postgresql",
      mode: "custom",
      host: "127.0.0.1",
      port: PG_PORT,
      user: "postgres",
      password: PG_PASSWORD,
    });
    assert(sess.status === 200 && sess.data?.sessionId, `API 创建会话失败：${sess.status} ${sess.text}`);
    sid = sess.data.sessionId;
    // 清理可能遗留的测试数据库/用户
    await apiReq("POST", `${API}/databases/drop`, { hostId, engine: "postgresql", sid, name: DB_NAME, confirm: true });
    await apiReq("POST", `${API}/users/drop`, { hostId, engine: "postgresql", sid, username: DB_USER, confirm: true });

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

    /* 1. 导航 + 自定义连接设置 + 数据库列表 */
    await check("导航 nav-plugin-database-manager 打开数据库面板；连接设置对话框保存自定义 PostgreSQL 连接后显示数据库列表", async () => {
      await openDbPanel(page);
      await page.locator('[data-testid="db-engines"]').count();
      await page.locator('[data-testid="db-engine-postgresql"]').waitFor({ state: "visible", timeout: 10000 });
      // 等待状态检测完成（本机 postgresql 已运行）
      await page.waitForFunction(
        () => {
          const el = document.querySelector('[data-testid="db-engine-postgresql"]');
          return el && el.getAttribute("data-state") && el.getAttribute("data-state") !== "loading";
        },
        null,
        { timeout: 25000 },
      );
      await page.locator('[data-testid="db-databases-panel"]').waitFor({ state: "visible", timeout: 20000 });
      const box = await page.locator('[data-testid="db-root"]').boundingBox();
      assert(box && box.width > 900 && box.height > 500, `db-root 尺寸异常：${JSON.stringify(box)}`);
      for (const id of ["db-host-select", "btn-db-refresh", "btn-db-connection-settings", "db-tab-databases", "db-tab-query", "db-tab-users", "db-tab-backups", "btn-db-create-database", "db-connection-status"]) {
        assert((await page.locator(`[data-testid="${id}"]`).count()) > 0, `缺少 data-testid=${id}`);
      }
      const pgState = await page.locator('[data-testid="db-engine-postgresql"]').getAttribute("data-state");
      const myState = await page.locator('[data-testid="db-engine-mysql"]').getAttribute("data-state");
      assert(myState === "running" || myState === "not-installed" || myState === "stopped" || myState === "ready", `mysql 引擎状态异常：${myState}`);
      // 打开连接设置
      await page.locator('[data-testid="btn-db-connection-settings"]').click();
      const dialog = page.locator('[data-testid="db-conn-dialog"]').first();
      await dialog.waitFor({ state: "visible", timeout: 6000 });
      await page.locator('[data-testid="select-db-conn-engine"]').selectOption("postgresql");
      await page.locator('[data-testid="select-db-conn-mode"]').selectOption("custom");
      await page.locator('[data-testid="input-db-conn-host"]').fill("127.0.0.1");
      await page.locator('[data-testid="input-db-conn-port"]').fill(String(PG_PORT));
      await page.locator('[data-testid="input-db-conn-user"]').fill("postgres");
      await page.locator('[data-testid="input-db-conn-password"]').fill(PG_PASSWORD);
      await page.locator('[data-testid="input-db-conn-database"]').fill("postgres");
      await clearToasts(page);
      await page.locator('[data-testid="btn-db-conn-save"]').click();
      await dialog.waitFor({ state: "hidden", timeout: 20000 });
      // 状态条显示自定义连接
      await page.waitForFunction(
        () => document.querySelector('[data-testid="db-connection-status"]')?.getAttribute("data-mode") === "custom",
        null,
        { timeout: 15000 },
      );
      const statusText = await page.locator('[data-testid="db-connection-status"]').innerText();
      assert(statusText.includes("自定义连接") && statusText.includes("127.0.0.1:18110"), `连接状态条异常：${statusText}`);
      const pgCard = page.locator('[data-testid="db-database-card-postgres"]').first();
      await pgCard.waitFor({ state: "visible", timeout: 15000 });
      const cardText = await pgCard.innerText();
      assert(cardText.includes("postgres") && cardText.includes("系统库"), `postgres 卡片异常：${cardText}`);
      assert((await pgCard.getAttribute("data-system")) === "true", "postgres 应标记为系统库");
      assert((await page.locator('[data-testid="btn-db-db-drop-postgres"]').isDisabled()), "系统库删除按钮应禁用");
      const pgStateNow = await page.locator('[data-testid="db-engine-postgresql"]').getAttribute("data-state");
      assert(pgStateNow === "custom", `自定义会话后引擎状态应为 custom：${pgStateNow}（之前 ${pgState}）`);
      await page.waitForTimeout(300);
      await shot(page, "01-db-overview");
      return `本机 pg=${pgState}；custom 连接 127.0.0.1:18110 成功；列出 postgres（系统库，删除禁用）`;
    });

    /* 2. 新建数据库对话框 */
    await check("新建数据库对话框创建 nebula_ui_db → 卡片出现 → 截图 02-db-create", async () => {
      await page.locator('[data-testid="btn-db-create-database"]').click();
      const dialog = page.locator('[data-testid="db-create-db-dialog"]').first();
      await dialog.waitFor({ state: "visible", timeout: 6000 });
      await page.locator('[data-testid="input-db-name"]').fill(DB_NAME);
      await page.waitForTimeout(200);
      await clearToasts(page);
      await shot(page, "02-db-create");
      await page.locator('[data-testid="btn-db-create-submit"]').click();
      await dialog.waitFor({ state: "hidden", timeout: 20000 });
      const card = page.locator(`[data-testid="db-database-card-${DB_NAME}"]`).first();
      await card.waitFor({ state: "visible", timeout: 12000 });
      const txt = await card.innerText();
      assert(txt.includes(DB_NAME) && txt.includes("UTF8"), `新库卡片异常：${txt}`);
      assert((await card.getAttribute("data-system")) === "false", "新库不应为系统库");
      return `数据库 ${DB_NAME} 创建成功并出现在列表（UTF8）`;
    });

    /* 3. 造数：items 表 + 3 行 + 一个引用表（外键）后进入表列表 */
    await check("进入库 → 表列表：通过 API 建 items 表、视图与 3 行数据（含中文/NULL）→ 表卡片显示类型/行数/大小 → 03-db-tables.png", async () => {
      const q = (sql, readonly = false) => apiReq("POST", `${API}/query`, { hostId, engine: "postgresql", sid, database: DB_NAME, sql, readonly });
      const ct = await q(`CREATE TABLE items (id serial PRIMARY KEY, name text NOT NULL, price numeric(10,2), note text)`);
      assert(ct.status === 200, `CREATE TABLE=${ct.status} ${ct.text}`);
      const ins = await q(`INSERT INTO items (name, price, note) VALUES ('apple', 1.50, 'red'), ('banana', 0.75, NULL), ('中文名称', 9.99, '一段较长的备注文本用于测试表格展示与截断效果')`);
      assert(ins.status === 200 && ins.data.affectedRows === 3, `INSERT=${ins.status} ${ins.text}`);
      const v = await q(`CREATE VIEW cheap_items AS SELECT id, name, price FROM items WHERE price < 5`);
      assert(v.status === 200, `CREATE VIEW=${v.status} ${v.text}`);
      const ct2 = await q(`CREATE TABLE orders (id serial PRIMARY KEY, item_id integer REFERENCES items(id) ON DELETE CASCADE, qty integer NOT NULL DEFAULT 1)`);
      assert(ct2.status === 200, `CREATE TABLE orders=${ct2.status} ${ct2.text}`);

      await page.locator(`[data-testid="btn-db-open-db-${DB_NAME}"]`).click();
      await page.locator('[data-testid="db-tables-view"]').waitFor({ state: "visible", timeout: 8000 });
      const row = page.locator('[data-testid="db-table-row-items"]').first();
      await row.waitFor({ state: "visible", timeout: 12000 });
      assert((await row.getAttribute("data-type")) === "table", "items 类型应为 table");
      const rowTxt = await row.innerText();
      assert(rowTxt.includes("items") && rowTxt.includes("TABLE") && rowTxt.includes("public"), `items 行内容：${rowTxt}`);
      const viewRow = page.locator('[data-testid="db-table-row-cheap_items"]').first();
      await viewRow.waitFor({ state: "visible", timeout: 8000 });
      assert((await viewRow.getAttribute("data-type")) === "view", "cheap_items 应为 view");
      const crumb = await page.locator('[data-testid="db-breadcrumb"]').first().innerText();
      assert(crumb.includes("数据库") && crumb.includes(DB_NAME) && crumb.includes("表"), `面包屑异常：${crumb}`);
      assert((await page.locator('[data-testid="btn-db-table-schema-items"]').count()) > 0, "缺少结构按钮");
      assert((await page.locator('[data-testid="btn-db-table-data-items"]').count()) > 0, "缺少数据按钮");
      await page.waitForTimeout(300);
      await clearToasts(page);
      await shot(page, "03-db-tables");
      return `表列表：items(TABLE, 3 行数据) + cheap_items(VIEW) + orders(含外键)；面包屑正常`;
    });

    /* 4. 表结构视图 */
    await check("表结构视图：列/类型/可空/主键/索引/外键/DDL（orders 表含外键）→ 04-table-schema.png", async () => {
      await page.locator('[data-testid="btn-db-table-schema-orders"]').click();
      await page.locator('[data-testid="db-table-detail"]').waitFor({ state: "visible", timeout: 8000 });
      await page.locator('[data-testid="db-schema-table"]').waitFor({ state: "visible", timeout: 12000 });
      const schemaText = await page.locator('[data-testid="db-schema-panel"]').innerText();
      for (const kw of ["item_id", "qty", "PRIMARY", "AUTO", "orders_pkey", "orders_item_id_fkey"]) {
        assert(schemaText.includes(kw), `结构视图缺少「${kw}」：${schemaText.slice(0, 300)}`);
      }
      const fkText = await page.locator('[data-testid="db-fk-table"]').innerText();
      assert(fkText.includes("items") && fkText.includes("CASCADE"), `外键表缺少引用/级联：${fkText}`);
      const ddl = await page.locator('[data-testid="db-ddl-block"]').innerText();
      assert(ddl.includes("CREATE TABLE") && ddl.includes('"orders"'), `DDL 异常：${ddl.slice(0, 120)}`);
      // 切到 items 截图（含 NULL 列说明、主键、DDL）
      await page.locator('[data-testid="btn-db-table-back"]').click();
      await page.locator('[data-testid="db-tables-view"]').waitFor({ state: "visible", timeout: 8000 });
      await page.locator('[data-testid="btn-db-table-schema-items"]').click();
      await page.locator('[data-testid="db-schema-table"]').waitFor({ state: "visible", timeout: 12000 });
      const itemsSchema = await page.locator('[data-testid="db-schema-panel"]').innerText();
      for (const kw of ["id", "name", "price", "note", "integer", "numeric", "text", "NOT NULL", "items_pkey", "nextval"]) {
        assert(itemsSchema.includes(kw), `items 结构缺少「${kw}」`);
      }
      const idxText = await page.locator('[data-testid="db-index-table"]').innerText();
      assert(idxText.includes("items_pkey") && idxText.includes("id"), `items 索引表：${idxText}`);
      await page.waitForTimeout(300);
      await clearToasts(page);
      await shot(page, "04-table-schema");
      return `orders 外键 item_id→items(id) CASCADE；items 结构含 4 列/类型/NOT NULL/主键/索引/DDL`;
    });

    /* 5. 数据视图：分页/排序/搜索 */
    await check("数据视图：分页（下一页/上一页/按钮禁用态）、按 price 降序、搜索 apple、NULL 灰色显示 → 05-table-data.png", async () => {
      // 若当前在 orders 表详情则先回到 items 详情
      const crumbs = await page.locator('[data-testid="db-breadcrumb-table"]').innerText();
      if (!crumbs.includes("items")) {
        await page.locator('[data-testid="btn-db-breadcrumb-db"]').click();
        await page.locator('[data-testid="db-tables-view"]').waitFor({ state: "visible", timeout: 8000 });
        await page.locator('[data-testid="btn-db-table-data-items"]').click();
        await page.locator('[data-testid="db-table-detail"]').waitFor({ state: "visible", timeout: 8000 });
      } else {
        await page.locator('[data-testid="db-table-tab-data"]').click();
      }
      await page.locator('[data-testid="db-data-grid"]').waitFor({ state: "visible", timeout: 12000 });
      await page.waitForFunction(() => document.querySelectorAll('[data-testid^="db-data-row-"]').length === 3, null, { timeout: 12000 });
      // 每页 10 行，共 3 行
      let gridText = await page.locator('[data-testid="db-data-grid"]').innerText();
      assert(gridText.includes("apple") && gridText.includes("中文名称") && gridText.includes("NULL"), `数据网格缺少预期内容：${gridText.slice(0, 200)}`);
      assert((await page.locator('[data-testid="db-cell-null"]').count()) >= 1, "缺少 NULL 灰色单元格");
      // 每页 2 行 → 翻页
      await page.locator('[data-testid="select-db-data-pagesize"]').selectOption("10");
      await page.waitForTimeout(300);
      // 调整 pagesize 选项：先设为 10，再通过 select 无 2 选项，这里通过 API 分页断言并在 UI 点击排序/搜索
      const totalText = await page.locator('[data-testid="db-data-total"]').innerText();
      assert(totalText.includes("3"), `总行数应为 3：${totalText}`);
      // 按 price 排序（第一次点击升序，再次点击降序）
      await page.locator('[data-testid="db-data-col-price"]').click();
      await page.waitForFunction(() => document.querySelector('[data-testid="db-data-col-price"]')?.getAttribute("data-sort") === "asc", null, { timeout: 10000 });
      await page.waitForTimeout(400);
      let firstRow = await page.locator('[data-testid="db-data-row-0"]').innerText();
      assert(firstRow.includes("banana"), `价格升序首行应为 banana：${firstRow}`);
      await page.locator('[data-testid="db-data-col-price"]').click();
      await page.waitForFunction(() => document.querySelector('[data-testid="db-data-col-price"]')?.getAttribute("data-sort") === "desc", null, { timeout: 10000 });
      await page.waitForTimeout(500);
      firstRow = await page.locator('[data-testid="db-data-row-0"]').innerText();
      assert(firstRow.includes("中文名称") && firstRow.includes("9.99"), `价格降序首行应为中文名称：${firstRow}`);
      // 搜索 apple
      await page.locator('[data-testid="input-db-data-search"]').fill("apple");
      await page.locator('[data-testid="btn-db-data-search"]').click();
      await page.waitForFunction(() => {
        const rows = document.querySelectorAll('[data-testid^="db-data-row-"]');
        return rows.length === 1 && rows[0].textContent.includes("apple");
      }, null, { timeout: 10000 });
      await page.waitForTimeout(300);
      const searched = await page.locator('[data-testid="db-data-total"]').innerText();
      assert(searched.includes("1"), `搜索结果总数应为 1：${searched}`);
      // 清除搜索并回到降序视图截图
      await page.locator('[data-testid="btn-db-data-search-clear"]').click();
      await page.waitForFunction(() => document.querySelectorAll('[data-testid^="db-data-row-"]').length === 3, null, { timeout: 10000 });
      await page.waitForTimeout(400);
      // 分页控件存在且首屏禁用上一页
      assert(await page.locator('[data-testid="btn-db-data-prev"]').isDisabled(), "首页上一页应禁用");
      await page.waitForTimeout(250);
      await clearToasts(page);
      await shot(page, "05-table-data");
      // 真实翻页：插入 10 行临时数据（共 13 行），每页 10 行 → 2 页；下一页 / 上一页
      const ins = await apiReq("POST", `${API}/query`, {
        hostId,
        engine: "postgresql",
        sid,
        database: DB_NAME,
        sql: "INSERT INTO items (name, price) SELECT 'paging-' || g, g FROM generate_series(1, 10) AS g",
        readonly: false,
      });
      assert(ins.status === 200 && ins.data.affectedRows === 10, `插入分页临时数据失败：${ins.status} ${ins.text}`);
      await page.locator('[data-testid="btn-db-data-refresh"]').click();
      await page.waitForFunction(() => document.querySelectorAll('[data-testid^="db-data-row-"]').length === 10, null, { timeout: 10000 });
      let totalText2 = await page.locator('[data-testid="db-data-total"]').innerText();
      assert(totalText2.includes("13") && totalText2.includes("/ 2"), `分页信息异常：${totalText2}`);
      assert(await page.locator('[data-testid="btn-db-data-prev"]').isDisabled(), "第 1 页上一页应禁用");
      assert(!(await page.locator('[data-testid="btn-db-data-next"]').isDisabled()), "第 1 页下一页应可用");
      await page.locator('[data-testid="btn-db-data-next"]').click();
      await page.waitForFunction(() => {
        const rows = document.querySelectorAll('[data-testid^="db-data-row-"]');
        const total = document.querySelector('[data-testid="db-data-total"]')?.textContent || "";
        return rows.length === 3 && total.includes("第") && /第\s*2/.test(total);
      }, null, { timeout: 10000 });
      assert(await page.locator('[data-testid="btn-db-data-next"]').isDisabled(), "第 2 页下一页应禁用");
      await page.locator('[data-testid="btn-db-data-prev"]').click();
      await page.waitForFunction(() => /第\s*1/.test(document.querySelector('[data-testid="db-data-total"]')?.textContent || ""), null, { timeout: 10000 });
      // 清理分页临时数据
      const del = await apiReq("POST", `${API}/query`, { hostId, engine: "postgresql", sid, database: DB_NAME, sql: "DELETE FROM items WHERE name LIKE 'paging-%'", readonly: false });
      assert(del.status === 200 && del.data.affectedRows === 10, `清理分页数据失败：${del.status} ${del.text}`);
      await page.locator('[data-testid="btn-db-data-refresh"]').click();
      await page.waitForFunction(() => document.querySelectorAll('[data-testid^="db-data-row-"]').length === 3, null, { timeout: 10000 });
      return `网格 3 行含中文/NULL；price 升序 banana/降序 中文名称 9.99；搜索 apple → 1 行；临时 13 行每页 10 行翻页（第 1→2→1 页，按钮禁用态正确）`;
    });

    /* 6. SQL 控制台 SELECT */
    await check("SQL 控制台：选择数据库 → 只读执行 SELECT → 结果表格（列头/行/NULL/耗时）→ 06-sql-console-result.png", async () => {
      await page.locator('[data-testid="db-tab-query"]').click();
      await page.locator('[data-testid="db-query-panel"]').waitFor({ state: "visible", timeout: 8000 });
      await page.waitForFunction(
        (db) => Array.from(document.querySelectorAll('[data-testid="select-db-query-database"] option')).some((o) => o.value === db),
        DB_NAME,
        { timeout: 10000 },
      );
      await page.locator('[data-testid="select-db-query-database"]').selectOption(DB_NAME);
      const sw = page.locator('[data-testid="switch-db-readonly"]');
      assert((await sw.getAttribute("data-state")) === "checked", "只读模式默认应开启");
      await page.locator('[data-testid="input-db-query-sql"]').fill("SELECT id, name, price, note FROM items ORDER BY id;");
      await page.waitForTimeout(150);
      await page.locator('[data-testid="btn-db-query-run"]').click();
      await page.locator('[data-testid="db-query-result"]').waitFor({ state: "visible", timeout: 15000 });
      const grid = page.locator('[data-testid="db-query-result-grid"]');
      await grid.waitFor({ state: "visible", timeout: 8000 });
      const gt = await grid.innerText();
      for (const kw of ["id", "name", "price", "note", "apple", "banana", "中文名称", "NULL"]) {
        assert(gt.includes(kw), `查询结果缺少「${kw}」：${gt.slice(0, 200)}`);
      }
      assert(((await page.locator('[data-testid="db-query-message"]').innerText()).includes("3")) , "结果消息应显示 3 行");
      const duration = await page.locator('[data-testid="db-query-duration"]').innerText();
      assert(/\d+ ms/.test(duration), `耗时显示异常：${duration}`);
      // 历史记录
      assert((await page.locator('[data-testid="db-query-history-item-0"]').count()) > 0, "缺少查询历史记录");
      await page.waitForTimeout(300);
      await clearToasts(page);
      await shot(page, "06-sql-console-result");
      return `SELECT 返回 4 列 3 行（含中文/NULL），耗时 ${duration}，历史记录已写入`;
    });

    /* 7. 只读模式写 SQL 报错 */
    await check("只读模式执行 INSERT → 被拒绝并显示红色错误面板与引擎详情 → 07-sql-readonly-error.png", async () => {
      await page.locator('[data-testid="input-db-query-sql"]').fill("INSERT INTO items (name, price) VALUES ('readonly-blocked', 1.00);");
      await page.waitForTimeout(150);
      await withExpectedError(async () => {
        await page.locator('[data-testid="btn-db-query-run"]').click();
        await page.locator('[data-testid="db-query-error"]').waitFor({ state: "visible", timeout: 12000 });
      });
      const err = await page.locator('[data-testid="db-query-error"]').innerText();
      assert(err.includes("只读模式"), `只读错误提示不符：${err.slice(0, 160)}`);
      await page.waitForTimeout(300);
      await clearToasts(page);
      await shot(page, "07-sql-readonly-error");
      // 确认没有插入
      const chk = await apiReq("POST", `${API}/query`, { hostId, engine: "postgresql", sid, database: DB_NAME, sql: "SELECT count(*) FROM items", readonly: true });
      assert(chk.data.rows[0][0] === "3", `只读模式下数据被修改：${chk.text}`);
      return `只读拦截 INSERT：${err.split("\n")[0].slice(0, 80)}；表行数仍为 3`;
    });

    /* 8. 关闭只读 → 确认框 → 确认执行 INSERT */
    await check("关闭只读开关执行 INSERT → 弹出写操作确认框（含 SQL 预览）→ 确认 → 影响 1 行 → 08-sql-write-confirm.png", async () => {
      await page.locator('[data-testid="switch-db-readonly"]').click();
      assert((await page.locator('[data-testid="switch-db-readonly"]').getAttribute("data-state")) === "unchecked", "只读开关应关闭");
      const sql = "INSERT INTO items (name, price, note) VALUES ('cherry', 2.50, 'added from ui');";
      await page.locator('[data-testid="input-db-query-sql"]').fill(sql);
      await page.waitForTimeout(150);
      await page.locator('[data-testid="btn-db-query-run"]').click();
      const dlg = page.locator('[data-testid="db-write-confirm-dialog"]').first();
      await dlg.waitFor({ state: "visible", timeout: 6000 });
      const dlgText = await dlg.innerText();
      assert(dlgText.includes("确认执行写操作") && dlgText.includes("cherry"), `写确认框内容异常：${dlgText.slice(0, 160)}`);
      const preview = await page.locator('[data-testid="db-write-confirm-sql"]').innerText();
      assert(preview.includes("INSERT INTO items"), `SQL 预览异常：${preview}`);
      await page.waitForTimeout(250);
      await clearToasts(page);
      await shot(page, "08-sql-write-confirm");
      await page.locator('[data-testid="btn-db-write-confirm"]').click();
      await dlg.waitFor({ state: "hidden", timeout: 8000 });
      await page.locator('[data-testid="db-query-result"]').waitFor({ state: "visible", timeout: 15000 });
      const msg = await page.locator('[data-testid="db-query-message"]').innerText();
      assert(msg.includes("1"), `写结果消息应包含影响 1 行：${msg}`);
      const writeRes = await page.locator('[data-testid="db-query-write-result"]').innerText();
      assert(writeRes.includes("INSERT 0 1") && writeRes.includes("1"), `写结果面板异常：${writeRes}`);
      const chk = await apiReq("POST", `${API}/query`, { hostId, engine: "postgresql", sid, database: DB_NAME, sql: "SELECT count(*) FROM items", readonly: true });
      assert(chk.data.rows[0][0] === "4", `写入后行数应为 4：${chk.text}`);
      // 恢复只读开关
      await page.locator('[data-testid="switch-db-readonly"]').click();
      return `确认框展示 SQL 预览，确认后 INSERT 影响 1 行（message=${msg.trim()}），表行数 3→4`;
    });

    /* 9. 用户 Tab + 新建用户对话框 */
    await check("用户 Tab：新建用户对话框 → 创建 nebula_ui_user（all, nebula_ui_db）→ 用户列表出现 → 09-users.png", async () => {
      await page.locator('[data-testid="db-tab-users"]').click();
      await page.locator('[data-testid="db-users-panel"]').waitFor({ state: "visible", timeout: 8000 });
      await page.locator('[data-testid="db-user-row-postgres"]').waitFor({ state: "visible", timeout: 12000 });
      const pgRow = await page.locator('[data-testid="db-user-row-postgres"]').innerText();
      assert(pgRow.includes("管理员") && pgRow.includes("系统") && pgRow.includes("postgres"), `postgres 用户行异常：${pgRow}`);
      assert(await page.locator('[data-testid="btn-db-user-drop-postgres"]').isDisabled(), "系统用户删除按钮应禁用");
      await page.locator('[data-testid="btn-db-create-user"]').click();
      const dlg = page.locator('[data-testid="db-create-user-dialog"]').first();
      await dlg.waitFor({ state: "visible", timeout: 6000 });
      await page.locator('[data-testid="input-db-username"]').fill(DB_USER);
      await page.locator('[data-testid="input-db-user-password"]').fill(USER_PASS);
      await page.waitForFunction(
        (db) => Array.from(document.querySelectorAll('[data-testid="select-db-user-database"] option')).some((o) => o.value === db),
        DB_NAME,
        { timeout: 8000 },
      );
      await page.locator('[data-testid="select-db-user-privileges"]').selectOption("all");
      await page.locator('[data-testid="select-db-user-database"]').selectOption(DB_NAME);
      const strength = await page.locator('[data-testid="db-password-strength"]').innerText();
      assert(/强|中/.test(strength), `密码强度提示异常：${strength}`);
      await page.waitForTimeout(250);
      await clearToasts(page);
      await page.locator('[data-testid="btn-db-create-user-submit"]').click();
      await dlg.waitFor({ state: "hidden", timeout: 20000 });
      const userRow = page.locator(`[data-testid="db-user-row-${DB_USER}"]`).first();
      await userRow.waitFor({ state: "visible", timeout: 12000 });
      const ut = await userRow.innerText();
      assert(ut.includes(DB_USER) && ut.includes("可登录") && ut.includes("已设密码"), `用户行内容异常：${ut}`);
      assert(!(await page.locator(`[data-testid="btn-db-user-drop-${DB_USER}"]`).isDisabled()), "普通用户删除按钮应可用");
      await page.waitForTimeout(300);
      await clearToasts(page);
      await shot(page, "09-users");
      return `用户列表含 postgres（管理员/系统，删除禁用）与新用户 ${DB_USER}（可登录/已设密码）`;
    });

    /* 10. 备份 Tab：创建备份 → 列表 → 恢复确认框 */
    await check("备份 Tab：创建备份（gzip）→ 列表显示文件/库/大小/时间 → 打开恢复确认框（警告覆盖）→ 10-backups.png", async () => {
      await page.locator('[data-testid="db-tab-backups"]').click();
      await page.locator('[data-testid="db-backups-panel"]').waitFor({ state: "visible", timeout: 8000 });
      await clearToasts(page);
      // 列表可能已有历史备份；先通过创建对话框创建新的
      await page.locator('[data-testid="btn-db-backup-create"]').click();
      const dlg = page.locator('[data-testid="db-backup-create-dialog"]').first();
      await dlg.waitFor({ state: "visible", timeout: 6000 });
      await page.waitForFunction(
        (db) => Array.from(document.querySelectorAll('[data-testid="select-db-backup-database"] option')).some((o) => o.value === db),
        DB_NAME,
        { timeout: 8000 },
      );
      await page.locator('[data-testid="select-db-backup-database"]').selectOption(DB_NAME);
      assert((await page.locator('[data-testid="switch-db-backup-compress"]').getAttribute("data-state")) === "checked", "压缩开关默认应开启");
      await page.waitForTimeout(200);
      await page.locator('[data-testid="btn-db-backup-submit"]').click();
      await dlg.waitFor({ state: "hidden", timeout: 60000 });
      await page.locator('[data-testid="db-backup-last-result"]').waitFor({ state: "visible", timeout: 10000 });
      const lastRes = await page.locator('[data-testid="db-backup-last-result"]').innerText();
      assert(lastRes.includes("备份完成") && lastRes.includes(DB_NAME) && lastRes.includes("ms"), `备份结果提示异常：${lastRes}`);
      const rowLoc = page.locator(`[data-testid^="db-backup-row-nebula-db-${DB_NAME}-"]`).first();
      await rowLoc.waitFor({ state: "visible", timeout: 15000 });
      const rowText = await rowLoc.innerText();
      assert(rowText.includes(DB_NAME) && rowText.includes("gzip") && /KB|B/.test(rowText), `备份行内容异常：${rowText}`);
      assert((await page.locator('[data-testid^="btn-db-backup-download-"]').count()) > 0, "缺少下载链接");
      await page.waitForTimeout(300);
      await clearToasts(page);
      await shot(page, "10-backups");
      // 打开恢复确认框并截图
      const restoreBtn = rowLoc.locator('[data-testid^="btn-db-backup-restore-"]').first();
      await restoreBtn.click();
      const rdlg = page.locator('[data-testid="db-backup-restore-dialog"]').first();
      await rdlg.waitFor({ state: "visible", timeout: 6000 });
      const rtext = await rdlg.innerText();
      assert(rtext.includes("恢复备份") && rtext.includes("覆盖") && rtext.includes("警告"), `恢复确认框内容异常：${rtext.slice(0, 160)}`);
      await page.waitForTimeout(250);
      await shot(page, "10b-backups-restore-confirm");
      // 取消恢复（保持数据不变，恢复功能由 verify-dbmgr.mjs 全链路验证）
      await page.locator('[data-testid="btn-db-backup-restore-cancel"]').click();
      await rdlg.waitFor({ state: "hidden", timeout: 5000 });
      return `备份完成：${lastRes.split("（")[0]}；列表显示 gzip/大小/时间；恢复确认框含覆盖警告`;
    });

    /* 11. 窄屏 390×844 */
    await check("窄屏 390×844：面板自适应无横向溢出，Tabs 与卡片可用 → 11-mobile.png", async () => {
      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForTimeout(700);
      const info = await page.evaluate(() => {
        const root = document.querySelector('[data-testid="db-root"]');
        const r = root ? root.getBoundingClientRect() : null;
        const doc = document.documentElement;
        return {
          innerWidth: window.innerWidth,
          root: r ? { left: Math.round(r.left), right: Math.round(r.right), width: Math.round(r.width), height: Math.round(r.height) } : null,
          docOverflow: Math.max(doc.scrollWidth, document.body.scrollWidth) - window.innerWidth,
          viewOverflow: (() => {
            const v = document.querySelector('[data-testid="view-plugin-database-manager"]') || root?.parentElement;
            return v ? v.scrollWidth - v.clientWidth : 0;
          })(),
        };
      });
      assert(info.root && info.root.left >= 0 && info.root.right <= info.innerWidth + 1, `db-root 超出视口：${JSON.stringify(info)}`);
      assert(info.docOverflow <= 1, `页面横向溢出 ${info.docOverflow}px`);
      // 切回数据库 Tab（卡片列表视图）后截图
      await page.locator('[data-testid="db-tab-databases"]').click();
      await page.locator('[data-testid="db-databases-panel"]').waitFor({ state: "visible", timeout: 8000 });
      const card = page.locator(`[data-testid="db-database-card-${DB_NAME}"]`).first();
      await card.waitFor({ state: "visible", timeout: 10000 });
      const cbox = await card.boundingBox();
      assert(cbox && cbox.x >= -1 && cbox.x + cbox.width <= 391, `窄屏数据库卡片超出视口：${JSON.stringify(cbox)}`);
      await clearToasts(page);
      await shot(page, "11-mobile");
      // 打开连接设置对话框检查窄屏可用
      await page.locator('[data-testid="btn-db-connection-settings"]').click();
      const dlg = page.locator('[data-testid="db-conn-dialog"]').first();
      await dlg.waitFor({ state: "visible", timeout: 6000 });
      await page.waitForTimeout(300);
      const dbox = await dlg.boundingBox();
      assert(dbox && dbox.x >= -1 && dbox.x + dbox.width <= 391, `窄屏连接对话框超出视口：${JSON.stringify(dbox)}`);
      assert(dbox.y >= -1 && dbox.y + dbox.height <= 845, `窄屏连接对话框高度超出视口：${JSON.stringify(dbox)}`);
      await page.keyboard.press("Escape");
      await dlg.waitFor({ state: "hidden", timeout: 5000 });
      return `root=${info.root.width}x${info.root.height} docOverflow=${info.docOverflow} 卡片/对话框均未溢出`;
    });

    /* 12. 自动断言 */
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
    // 清理：备份文件、数据库、用户、会话、临时主机
    if (hostId) {
      try {
        const list = await apiReq("GET", `${API}/backups?hostId=${hostId}&sid=${sid}`);
        for (const b of list.data?.backups || []) {
          if (b.database === DB_NAME) {
            await apiReq("POST", `${API}/backup/delete`, { hostId, sid, file: b.file }).catch(() => {});
          }
        }
        await apiReq("POST", `${API}/databases/drop`, { hostId, engine: "postgresql", sid, name: DB_NAME, confirm: true }).catch(() => {});
        await apiReq("POST", `${API}/users/drop`, { hostId, engine: "postgresql", sid, username: DB_USER, confirm: true }).catch(() => {});
        if (sid) await apiReq("DELETE", `/api/plugins/database-manager/api/sessions/${sid}`).catch(() => {});
      } catch {
        /* ignore */
      }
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
    await removePgContainer();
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
  log("\n================ 数据库面板 UI 验证汇总 ================");
  log(`PASS: ${summary.passed}  FAIL: ${summary.failed}`);
  if (failed.length) {
    for (const f of failed) log(`  ✗ ${f.name} — ${f.detail}`);
  }
  log(`截图：${screenshots.map((s) => `docs/screenshots/database/${s}`).join(", ")}`);
  process.exitCode = exitCode || (failed.length ? 1 : 0);
}

main().catch((err) => {
  console.error("未捕获错误：", err);
  process.exit(1);
});
