#!/usr/bin/env node
/**
 * NEBULA Console (Go) — NEBULA Deploy 迁移与数据恢复验证脚本（dp-migrate）
 *
 * 覆盖：
 *   1. 迁移执行：migrations/*.sql 按 order 执行、每个迁移独立事务包装、已执行历史（nd_migrations + migrations-manifest.json）、
 *      重复发布跳过已执行迁移（不重复写历史/不重复插入数据）
 *   2. 迁移失败：当前迁移事务回滚、后续迁移不执行、结构化错误（哪条迁移/哪一行/哪条语句/是否回滚）、
 *      应用保持旧版本运行、dataRecoveryAvailable + 快照
 *   3. 校验和保护：已应用迁移内容变化（sha256 不同）→ checksum_changed，不重复执行
 *   4. plan / dry-run：失败版本 release 的 plan（影响分析）与 dry-run（事务中执行后回滚，失败返回行号）；
 *      新 bundle 的 deploy?dryRun=1（不创建版本/快照/部署/历史，不提交数据）；
 *      CLI `nebula migrate --plan/--dry-run/--history`、`nebula snapshots`
 *   5. 发布前快照 meta.json：版本、bundleId、时间、dbs（sha256/size）、externalDbs、migrations 清单
 *   6. recover 全流程：指定快照版本恢复（恢复到 pre-v2 快照 → 代码 v1 + data/ + 托管库）、
 *      二次确认拒绝（400 缺 secondConfirm、console reject、重复确认 409、数据不变）与接受（secondConfirm:true 执行），
 *      恢复前自动保存 pre-recover 快照、外部库不参与自动恢复的明确提示、迁移历史随快照回退（之后重新发布重新执行）
 *   7. 快照/备份保留清理：pre-deploy 数量窗口、过期清理、pre-recover 保留 3 个、daily dump 保留天数、
 *      孤儿快照目录清理（POST /console/snapshots/cleanup）
 *   8. 崩溃恢复：模拟中断残留（未完成 deployment、executing 确认单、running 迁移、releases/.tmp-* 等临时目录）→ 重启后
 *      状态收敛为 failed/ND_E_INTERRUPTED，可在 app_status / deployments / console recovery / health 看到，临时目录被清理
 *   9. 可选真实数据库（--real-db 或 NEBULA_VERIFY_REAL_DB=1）：NEBULA_DEPLOY_DB_DRIVER=docker 使用本机 Docker
 *      postgres:16 与 mysql:8（随机端口 26400-26599，绝不连接 ai-oss-postgres 5433 / 本地 3306），
 *      真实验证 psql/mysql 事务包装、行号、回滚、dry-run、恢复，以及 MySQL DDL 隐式提交的 dry-run 差异处理
 *
 * 用法：
 *   node scripts/verify-deploy-migrate.mjs [--skip-build] [--keep-data] [--port 3224] [--real-db] [--bin /tmp/nebula]
 */
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const opt = (name, def) => {
  const i = args.indexOf(name);
  if (i >= 0 && i + 1 < args.length) return args[i + 1];
  const eq = args.find((a) => a.startsWith(`${name}=`));
  return eq ? eq.slice(name.length + 1) : def;
};
const SKIP_BUILD = flag("--skip-build");
const KEEP_DATA = flag("--keep-data");
const REAL_DB = flag("--real-db") || process.env.NEBULA_VERIFY_REAL_DB === "1";
const PORT = Number(opt("--port", process.env.DEPLOY_MIGRATE_PORT || 3224));
const BASE = `http://127.0.0.1:${PORT}`;
const BIN = opt("--bin", "/tmp/dpmig-verify-bin");
const LOG_PATH = "/tmp/dpmig-verify.log";

const results = [];
function record(name, ok, detail = "") {
  results.push({ name, ok: Boolean(ok), detail });
  console.log(`  ${ok ? "\x1b[32m✔ PASS\x1b[0m" : "\x1b[31m✘ FAIL\x1b[0m"}  ${name}${detail ? ` — ${detail}` : ""}`);
}
async function step(name, fn) {
  try {
    const detail = await fn();
    record(name, true, typeof detail === "string" ? detail : "");
    return true;
  } catch (err) {
    record(name, false, err instanceof Error ? err.message : String(err));
    return false;
  }
}
function skip(name, detail = "") {
  results.push({ name, ok: true, skipped: true, detail });
  console.log(`  \x1b[33m- SKIP\x1b[0m  ${name}${detail ? ` — ${detail}` : ""}`);
}
function assert(cond, msg) {
  if (!cond) throw new Error(msg || "断言失败");
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha256 = (data) => crypto.createHash("sha256").update(data).digest("hex");
const nowISO = () => new Date().toISOString();

/* ------------------------------ HTTP ------------------------------ */
function makeHttp(base) {
  return async function http(method, p, body, headers = {}) {
    const isForm = body instanceof FormData;
    const res = await fetch(base + p, {
      method,
      headers: { ...(body !== undefined && !isForm ? { "Content-Type": "application/json" } : {}), ...headers },
      body: body === undefined ? undefined : isForm ? body : JSON.stringify(body),
      signal: AbortSignal.timeout(90000),
    });
    const text = await res.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      /* non-json */
    }
    return { status: res.status, data, text };
  };
}
let http = makeHttp(BASE);
let consoleApi = (method, p, body) => http(method, `/api/plugins/nebula-deploy/api/console${p}`, body);
let agentApi = (method, p, body, token, extra = {}) =>
  http(method, `/api/plugins/nebula-deploy/api/agent${p}`, body, { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...extra });

function setBase(base) {
  http = makeHttp(base);
  consoleApi = (method, p, body) => http(method, `/api/plugins/nebula-deploy/api/console${p}`, body);
  agentApi = (method, p, body, token, extra = {}) =>
    http(method, `/api/plugins/nebula-deploy/api/agent${p}`, body, { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...extra });
}

/* ------------------------------ 进程管理 ------------------------------ */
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

const tmpDirs = [];
const createdContainers = [];
let serverProc = null;
let dataDir = null;
let deployRoot = null;
let homeDir = null;
let serverEnvExtra = {};

function spawnServer(basePort, dd, dr) {
  const logFd = fs.openSync(LOG_PATH, "a");
  serverProc = spawn(BIN, ["-port", String(basePort), "-data-dir", dd], {
    cwd: path.join(os.tmpdir(), "dpmig-cwd"),
    env: {
      ...process.env,
      NEBULA_AUTH_DISABLED: "1",
      NEBULA_WEB_DIR: path.join(ROOT, "dist", "web"),
      NEBULA_DEPLOY_RUNTIME: "fake",
      NEBULA_DEPLOY_FAKE: "1",
      NEBULA_DEPLOY_ROOT: dr,
      NEBULA_DEPLOY_SERVER_IP: "203.0.113.10",
      NEBULA_DEPLOY_PORT_MIN: opt("--port-min", process.env.DEPLOY_MIGRATE_PORT_MIN || "26200"),
      NEBULA_DEPLOY_PORT_MAX: opt("--port-max", process.env.DEPLOY_MIGRATE_PORT_MAX || "26399"),
      ...serverEnvExtra,
    },
    stdio: ["ignore", logFd, logFd],
    detached: true,
  });
  serverProc.on("exit", () => {
    /* noop */
  });
}

async function waitForServer(base, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(2000) });
      if (res.status === 200) return true;
    } catch {
      /* retry */
    }
    await sleep(200);
  }
  return false;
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
        proc.kill("SIGKILL");
      } catch {
        /* ignore */
      }
      resolve();
    }, 5000);
    proc.once("exit", () => {
      clearTimeout(t);
      resolve();
    });
  });
  await sleep(250);
}

function cleanupChildProcesses(rootDir) {
  try {
    for (const entry of fs.readdirSync("/proc")) {
      if (!/^\d+$/.test(entry)) continue;
      const pid = Number(entry);
      if (pid === process.pid) continue;
      try {
        const envRaw = fs.readFileSync(`/proc/${pid}/environ`, "utf8");
        if (rootDir && envRaw.includes(`DATA_DIR=${rootDir}`)) {
          process.kill(pid, "SIGKILL");
        }
      } catch {
        /* ignore */
      }
    }
  } catch {
    /* ignore */
  }
}

function rmTree(dir) {
  if (!dir || !fs.existsSync(dir)) return;
  const fix = (p) => {
    try {
      const st = fs.lstatSync(p);
      if (st.isDirectory()) {
        fs.chmodSync(p, 0o755);
        for (const e of fs.readdirSync(p)) fix(path.join(p, e));
      } else if (!st.isSymbolicLink()) {
        fs.chmodSync(p, 0o644);
      }
    } catch {
      /* ignore */
    }
  };
  fix(dir);
  fs.rmSync(dir, { recursive: true, force: true });
}

function cli(cwd, cliArgs, extraEnv = {}) {
  return runCmd(BIN, cliArgs, { cwd, env: { HOME: homeDir, NEBULA_DEPLOY_PROJECT_DIR: cwd, ...extraEnv }, timeout: 180000 });
}
async function cliJson(cwd, cliArgs) {
  const r = await cli(cwd, [...cliArgs, "--json"]);
  let data = null;
  try {
    data = JSON.parse(r.stdout.trim());
  } catch {
    /* ignore */
  }
  return { code: r.code, data, stdout: r.stdout, stderr: r.stderr };
}

/* ------------------------------ 夹具项目 ------------------------------ */
function nodeServerJS() {
  return `const http = require('http');
const fs = require('fs');
const path = require('path');
const port = Number(process.env.PORT || 3000);
const dataDir = process.env.DATA_DIR || __dirname;
const counterFile = path.join(dataDir, 'counter.txt');
const version = fs.readFileSync(path.join(__dirname, 'version.txt'), 'utf8').trim();
http.createServer((req, res) => {
  if (req.url === '/health') {
    res.writeHead(200, {'content-type':'application/json'});
    res.end(JSON.stringify({ok:true, version}));
    return;
  }
  if (req.url === '/bump') {
    let n = 0; try { n = Number(fs.readFileSync(counterFile,'utf8')) || 0; } catch {}
    n++; fs.writeFileSync(counterFile, String(n));
    res.writeHead(200, {'content-type':'application/json'}); res.end(JSON.stringify({counter:n, version})); return;
  }
  if (req.url === '/counter') {
    let n = 0; try { n = Number(fs.readFileSync(counterFile,'utf8')) || 0; } catch {}
    res.writeHead(200, {'content-type':'application/json'}); res.end(JSON.stringify({counter:n, version})); return;
  }
  if (req.url === '/env') {
    res.writeHead(200, {'content-type':'application/json'});
    res.end(JSON.stringify({hasDatabaseUrl: !!process.env.DATABASE_URL, hasExtUrl: !!process.env.EXT_DATABASE_URL}));
    return;
  }
  res.writeHead(200, {'content-type':'text/plain'}); res.end('hello node ' + version);
}).listen(port, '0.0.0.0', () => console.log('listening on', port));
`;
}

function makeNodeProject(name, optsIn = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `dpmig-${name}-`));
  tmpDirs.push(dir);
  const version = optsIn.version || "1.0.0";
  fs.writeFileSync(path.join(dir, "server.js"), nodeServerJS());
  fs.writeFileSync(path.join(dir, "version.txt"), version + "\n");
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name, version: "1.0.0", main: "server.js", scripts: { build: "node -e \"console.log('build ok')\"" } }, null, 2));
  const cfg = {
    app: name, port: 3000, health: { path: "/health", timeoutSec: 12, intervalMs: 200, checks: 2 },
    databases: optsIn.databases || [{ key: "main", engine: "postgres", mode: "managed", env: { url: "DATABASE_URL" } }],
  };
  fs.writeFileSync(path.join(dir, "nebula.config.json"), JSON.stringify(cfg, null, 2));
  fs.mkdirSync(path.join(dir, "migrations"), { recursive: true });
  if (optsIn.migrations) {
    for (const [file, sql] of Object.entries(optsIn.migrations)) fs.writeFileSync(path.join(dir, "migrations", file), sql);
  }
  return dir;
}

function appDirOf(name) {
  return path.join(deployRoot, "var", "lib", "nebula", "users", "admin", "apps", name);
}

async function packAndDeploy(dir, { expectOk = true } = {}) {
  const p = await cliJson(dir, ["pack"]);
  assert(p.code === 0 && p.data?.ok, `pack 失败：${p.stderr || p.stdout}`);
  const d = await cliJson(dir, ["deploy"]);
  if (expectOk) assert(d.code === 0, `deploy 失败（exit=${d.code}）：${JSON.stringify(d.data || d.stderr).slice(0, 800)}`);
  return { pack: p.data, deploy: d.data, code: d.code };
}

async function dbQuery(token, dbId, sql) {
  const r = await agentApi("POST", `/databases/${dbId}/query`, { sql }, token);
  assert(r.status === 200, `db_query 失败：${r.status} ${r.text.slice(0, 240)}`);
  return r.data;
}
async function dbCount(token, dbId, table) {
  const q = await dbQuery(token, dbId, `SELECT COUNT(1) AS n FROM ${table}`);
  return Number(q.rows[0][0]);
}
async function tableExists(token, dbId, table) {
  const q = await dbQuery(token, dbId, `SELECT COUNT(1) AS n FROM sqlite_master WHERE type='table' AND name='${table}'`);
  return Number(q.rows[0][0]) > 0;
}
async function bump(port) {
  const r = await fetch(`http://127.0.0.1:${port}/bump`);
  return (await r.json()).counter;
}
async function counter(port) {
  const r = await fetch(`http://127.0.0.1:${port}/counter`);
  return (await r.json()).counter;
}
async function appHealth(port) {
  const r = await fetch(`http://127.0.0.1:${port}/health`);
  return await r.json();
}

/* ------------------------------ 主流程 ------------------------------ */
async function main() {
  try {
    if (!SKIP_BUILD || !fs.existsSync(BIN)) {
      console.log("[build] 构建 Go 二进制…");
      const b = await runCmd("go", ["build", "-o", BIN, "./cmd/nebula"]);
      if (b.code !== 0) throw new Error(`Go 构建失败：\n${(b.stderr || b.stdout).slice(-1500)}`);
    }
    fs.mkdirSync(path.join(os.tmpdir(), "dpmig-cwd"), { recursive: true });
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "dpmig-data-"));
    deployRoot = fs.mkdtempSync(path.join(os.tmpdir(), "dpmig-root-"));
    homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "dpmig-home-"));
    tmpDirs.push(dataDir, deployRoot, homeDir);
    fs.mkdirSync(path.join(deployRoot, "var", "lib", "nebula", "deploy", "tmp"), { recursive: true });
    spawnServer(PORT, dataDir, deployRoot);
    if (!(await waitForServer(BASE))) {
      let lg = "";
      try {
        lg = fs.readFileSync(LOG_PATH, "utf8").slice(-2000);
      } catch {
        /* ignore */
      }
      throw new Error(`服务启动超时：${lg}`);
    }
    console.log(`[server] 已启动：${BASE} · DATA_DIR=${dataDir} · DEPLOY_ROOT=${deployRoot}`);
    const tokRes = await consoleApi("POST", "/tokens", { name: "verify-migrate", tier: "deployer", apps: ["*"], expiresInDays: 90 });
    assert(tokRes.status === 201 && tokRes.data?.token, `创建令牌失败：${tokRes.status} ${tokRes.text.slice(0, 200)}`);
    const token = tokRes.data.token;

    /* ============ 1. 迁移成功 + 历史 + 跳过重复 ============ */
    let migAppId = "";
    let migDbId = "";
    let migDir = "";
    let migPort = 0;
    await step("迁移成功：按 order 执行 001→002（独立事务），历史记录 + manifest + 重复发布跳过", async () => {
      migDir = makeNodeProject("mig-app", {
        version: "1.0.0",
        migrations: {
          "001_init.sql": "-- init\nCREATE TABLE items (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, email TEXT, password_hash TEXT, note TEXT);\nINSERT INTO items (name, email, password_hash, note) VALUES ('alice', 'a@example.com', 'x', 'one');\nINSERT INTO items (name, email, password_hash, note) VALUES ('bob', 'b@example.com', 'x', 'two');\n",
          "002_add.sql": "ALTER TABLE items ADD COLUMN active INTEGER DEFAULT 1;\nUPDATE items SET note = 'v2';\nCREATE TABLE audit_log (id INTEGER PRIMARY KEY AUTOINCREMENT, event TEXT);\nINSERT INTO audit_log (event) VALUES ('migrated');\n",
        },
      });
      const login = await cliJson(migDir, ["login", "--server", BASE, "--token", token]);
      assert(login.code === 0, `login 失败：${login.stderr}`);
      const d1 = await packAndDeploy(migDir);
      assert(d1.deploy.status === "succeeded" && d1.deploy.version === 1, `v1 发布应成功：${JSON.stringify(d1.deploy).slice(0, 400)}`);
      const migs = d1.deploy.migrations || [];
      assert(migs.length === 2 && migs[0].name === "001_init.sql" && migs[0].status === "applied" && migs[1].name === "002_add.sql" && migs[1].status === "applied", `迁移结果异常：${JSON.stringify(migs)}`);
      assert((migs[0].statements || 0) >= 3 && (migs[1].statements || 0) >= 4, `statements 计数缺失：${JSON.stringify(migs)}`);
      assert(typeof migs[0].sha256 === "string" && migs[0].sha256.length === 64, "迁移结果缺少 sha256");
      assert(migs[0].dryRun !== true, "正式发布不应标记 dryRun");
      migAppId = d1.deploy.appId;
      const st = await agentApi("GET", `/apps/${migAppId}/status`, undefined, token);
      assert(st.status === 200 && st.data.app.currentVersion === 1 && st.data.app.status === "running", `应用状态异常：${st.text.slice(0, 200)}`);
      migPort = st.data.app.port;
      migDbId = st.data.databases.find((d) => d.key === "main")?.dbId;
      assert(migAppId && migDbId, "缺少 appId/dbId");
      // DB state
      assert((await dbCount(token, migDbId, "items")) === 2, "items 应有 2 行");
      const cols = await dbQuery(token, migDbId, "SELECT name FROM pragma_table_info('items')");
      const colNames = cols.rows.map((r) => r[0]);
      assert(colNames.includes("note") && colNames.includes("active"), `列缺失：${JSON.stringify(colNames)}`);
      assert((await dbCount(token, migDbId, "audit_log")) === 1, "audit_log 应有 1 行");
      // history API (agent + console)
      const hist = await agentApi("GET", `/apps/${migAppId}/migrations`, undefined, token);
      assert(hist.status === 200 && hist.data.items.length === 2, `历史记录应有 2 条：${hist.text.slice(0, 300)}`);
      assert(hist.data.items.every((h) => h.status === "applied" && h.dbKey === "main" && h.sha256?.length === 64 && h.appliedAt), `历史字段异常：${JSON.stringify(hist.data.items)}`);
      const chist = await consoleApi("GET", `/apps/${migAppId}/migrations?includePlan=1`);
      assert(chist.status === 200 && chist.data.items.length === 2 && chist.data.plan?.summary?.applied === 2, `console 历史/计划异常：${chist.text.slice(0, 300)}`);
      // manifest file
      const manifestPath = path.join(appDirOf("mig-app"), "migrations-manifest.json");
      assert(fs.existsSync(manifestPath), "migrations-manifest.json 未生成");
      const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
      assert(manifest.applied?.length === 2 && manifest.applied.some((x) => x.name === "001_init.sql"), `manifest 内容异常：${JSON.stringify(manifest).slice(0, 300)}`);
      // redeploy same migrations with only code change -> skipped, no duplicate rows/history
      fs.writeFileSync(path.join(migDir, "version.txt"), "1.1.0\n");
      const d2 = await packAndDeploy(migDir);
      assert(d2.deploy.status === "succeeded" && d2.deploy.version === 2, `v2 发布失败：${JSON.stringify(d2.deploy).slice(0, 300)}`);
      const migs2 = d2.deploy.migrations || [];
      assert(migs2.length === 2 && migs2.every((m) => m.status === "skipped" && m.reason === "already_applied"), `重复迁移应跳过：${JSON.stringify(migs2)}`);
      assert((await dbCount(token, migDbId, "items")) === 2, "跳过重复迁移后 items 仍应为 2 行（不应重复插入）");
      const hist2 = await agentApi("GET", `/apps/${migAppId}/migrations`, undefined, token);
      assert(hist2.data.items.length === 2, `跳过的迁移不应新增历史记录：${hist2.data.items.length}`);
      migPort = (await agentApi("GET", `/apps/${migAppId}/status`, undefined, token)).data.app.port;
      assert((await appHealth(migPort)).version === "1.1.0", "v2 运行版本异常");
      return `2 个迁移 applied（含 statements/sha256）；v2 重复迁移 skipped；历史 2 条；manifest 已写入`;
    });

    /* ============ 2. 迁移失败回滚当前事务并停止后续 ============ */
    const badSql = "-- broken migration\nINSERT INTO items (name, email, password_hash, note) VALUES ('charlie', 'c@example.com', 'x', 'bad');\nINSERT INTO items (name, email, password_hash, note) VALUES ('delta', 'd@example.com', 'x', 'bad2');\nINSERT INTO no_such_table (a) VALUES (1);\n";
    await step("迁移失败：当前事务回滚 + 停止后续迁移 + 结构化错误（迁移名/第 4 行/语句）+ 旧版本继续服务", async () => {
      fs.writeFileSync(path.join(migDir, "migrations", "003_pre.sql"), "CREATE TABLE IF NOT EXISTS tags (id INTEGER PRIMARY KEY, label TEXT);\nINSERT INTO tags (label) VALUES ('pre');\n");
      fs.writeFileSync(path.join(migDir, "migrations", "004_bad.sql"), badSql);
      fs.writeFileSync(path.join(migDir, "migrations", "005_after.sql"), "CREATE TABLE should_not_exist (id INTEGER);\n");
      fs.writeFileSync(path.join(migDir, "version.txt"), "3.0.0\n");
      const d3 = await packAndDeploy(migDir, { expectOk: false });
      assert(d3.code !== 0 && d3.deploy?.status === "failed", `v3 应失败：code=${d3.code} ${JSON.stringify(d3.deploy).slice(0, 400)}`);
      assert(d3.deploy.error?.code === "ND_E_MIGRATION_FAILED", `错误码应为 ND_E_MIGRATION_FAILED：${JSON.stringify(d3.deploy.error)}`);
      const fm = d3.deploy.error.details?.failedMigration || {};
      assert(fm.name === "004_bad.sql" && fm.dbKey === "main" && fm.line === 4, `结构化错误（迁移名/行号）异常：${JSON.stringify(fm)}`);
      assert(fm.rolledBack === true && fm.reason === "sql_error" && String(fm.error || "").length > 0, `rolledBack/reason/error 异常：${JSON.stringify(fm)}`);
      assert(typeof fm.statement === "string" && fm.statement.includes("no_such_table"), `失败语句缺失：${JSON.stringify(fm)}`);
      assert(d3.deploy.dataRecoveryAvailable === true && /recover/.test(d3.deploy.recoverHint || ""), "应提示 dataRecoveryAvailable/recoverHint");
      assert(d3.deploy.snapshot?.id?.startsWith("snp_"), "迁移前应已创建快照");
      const migs = d3.deploy.migrations || [];
      const byName = Object.fromEntries(migs.map((m) => [m.name, m]));
      assert(byName["003_pre.sql"]?.status === "applied", `003_pre 应 applied：${JSON.stringify(migs)}`);
      assert(byName["004_bad.sql"]?.status === "failed" && byName["004_bad.sql"]?.line === 4, `004_bad 应 failed line=4：${JSON.stringify(byName["004_bad.sql"])}`);
      assert(byName["005_after.sql"]?.status === "not_executed", `005_after 应 not_executed：${JSON.stringify(byName["005_after.sql"])}`);
      assert(Array.isArray(d3.deploy.error.details?.notExecuted) && d3.deploy.error.details.notExecuted.includes("005_after.sql"), `details.notExecuted 缺失：${JSON.stringify(d3.deploy.error.details)}`);
      // DB state: 003 committed, 004 rolled back, 005 never ran
      assert((await tableExists(token, migDbId, "tags")) === true, "003_pre 创建的表应存在（已提交）");
      assert((await dbCount(token, migDbId, "tags")) === 1, "tags 应有 1 行");
      assert((await dbCount(token, migDbId, "items")) === 2, "004_bad 的 2 条 INSERT 应随事务回滚（items 仍 2 行）");
      assert((await tableExists(token, migDbId, "should_not_exist")) === false, "005_after 不应执行");
      // app still running old version v2
      const st = await agentApi("GET", `/apps/${migAppId}/status`, undefined, token);
      assert(st.data.app.currentVersion === 2 && st.data.app.status === "running", `失败后仍应运行 v2：${JSON.stringify(st.data.app)}`);
      assert(st.data.lastDeploy?.errorCode === "ND_E_MIGRATION_FAILED" && st.data.lastDeploy?.status === "failed", `lastDeploy 异常：${JSON.stringify(st.data.lastDeploy)}`);
      migPort = st.data.app.port;
      assert((await appHealth(migPort)).version === "1.1.0", "旧版本应继续服务");
      // history: 003 applied, 004 failed with line 4, 005 absent/running none
      const hist = await agentApi("GET", `/apps/${migAppId}/migrations`, undefined, token);
      const h4 = hist.data.items.find((h) => h.name === "004_bad.sql");
      assert(h4 && h4.status === "failed" && h4.line === 4 && String(h4.error || "").includes("line 4"), `失败历史记录异常：${JSON.stringify(h4)}`);
      assert(hist.data.items.some((h) => h.name === "003_pre.sql" && h.status === "applied"), "003 历史应 applied");
      assert(!hist.data.items.some((h) => h.name === "005_after.sql"), "005 不应有历史记录");
      // cleanup bad migrations for later steps
      fs.unlinkSync(path.join(migDir, "migrations", "004_bad.sql"));
      fs.unlinkSync(path.join(migDir, "migrations", "005_after.sql"));
      fs.writeFileSync(path.join(migDir, "version.txt"), "2.0.0\n");
      return `003 applied 已提交；004 回滚（line=4, statement 含 no_such_table）；005 not_executed；v2 继续服务`;
    });

    /* ============ 3. plan / dry-run / CLI ============ */
    await step("plan / dry-run（release 3）：plan 列出影响；dry-run 在事务中执行后回滚并返回结构化行号错误，无副作用", async () => {
      const plan = await agentApi("POST", `/apps/${migAppId}/migrations/plan`, { version: 3 }, token);
      assert(plan.status === 200 && plan.data.dryRun === false && plan.data.rolledBack === false, `plan 响应异常：${plan.text.slice(0, 200)}`);
      const items = plan.data.items || [];
      const i4 = items.find((x) => x.name === "004_bad.sql");
      const i5 = items.find((x) => x.name === "005_after.sql");
      assert(i4?.state === "pending" && i5?.state === "pending", `plan 应显示 004/005 pending：${JSON.stringify(items.map((x) => [x.name, x.state]))}`);
      assert(items.filter((x) => x.state === "applied").length === 3, "plan 应显示 001/002/003 applied");
      assert(i4.impact?.some((im) => im.kind === "insert" && im.line === 2) && i4.impact?.some((im) => im.kind === "insert" && im.line === 3), `影响分析缺失：${JSON.stringify(i4.impact)}`);
      assert(i4.statements === 3 && i4.lines >= 4 && i5.impact?.[0]?.kind === "create_table" && i5.impact[0].table === "should_not_exist", `impact/statements 异常：${JSON.stringify(i5.impact)}`);
      // release dry-run -> fails on line 4, rolled back, no side effects
      const dr = await agentApi("POST", `/apps/${migAppId}/migrations/dry-run`, { version: 3 }, token);
      assert(dr.status === 200 && dr.data.ok === false && dr.data.status === "dry_run_failed" && dr.data.dryRun === true && dr.data.rolledBack === true, `dry-run 失败响应异常：${dr.text.slice(0, 300)}`);
      assert(dr.data.error?.code === "ND_E_MIGRATION_FAILED", `dry-run 错误码异常：${JSON.stringify(dr.data.error)}`);
      const fm = dr.data.error.details?.failedMigration || {};
      assert(fm.name === "004_bad.sql" && fm.line === 4 && fm.dryRun === true && fm.rolledBack === true, `dry-run failedMigration 异常：${JSON.stringify(fm)}`);
      const r4 = (dr.data.results || []).find((x) => x.name === "004_bad.sql");
      assert(r4?.status === "dry_run_failed" && r4?.line === 4 && r4?.dryRun === true, `dry-run 结果异常：${JSON.stringify(r4)}`);
      const r3 = (dr.data.results || []).find((x) => x.name === "003_pre.sql");
      assert(r3?.status === "skipped" && r3?.reason === "already_applied", `已应用迁移 dry-run 应 skipped：${JSON.stringify(r3)}`);
      // no side effects from failed dry-run
      assert((await dbCount(token, migDbId, "tags")) === 1, "dry-run 不应改变 tags");
      assert((await dbCount(token, migDbId, "items")) === 2, "dry-run 不应改变 items");
      // console endpoints work too
      const cplan = await consoleApi("POST", `/apps/${migAppId}/migrations/plan`, { version: 3 });
      assert(cplan.status === 200 && cplan.data.items.length === 5 && cplan.data.summary?.pending === 2, `console plan 异常：${cplan.text.slice(0, 240)}`);
      const cdr = await consoleApi("POST", `/apps/${migAppId}/migrations/dry-run`, { version: 3 });
      assert(cdr.status === 200 && cdr.data.ok === false && cdr.data.error?.details?.failedMigration?.line === 4, `console dry-run 异常：${cdr.text.slice(0, 240)}`);
      return `plan：pending 2 + impact；dry-run：004 于第 4 行失败并回滚，003 skipped，无副作用`;
    });

    let dryPack = null;
    await step("deploy?dryRun=1（新 bundle 含 006_dry.sql）：事务执行后回滚，不创建版本/快照/部署/历史，数据无变更", async () => {
      fs.writeFileSync(path.join(migDir, "migrations", "006_dry.sql"), "CREATE TABLE dry_only (id INTEGER PRIMARY KEY, v TEXT);\nINSERT INTO dry_only (v) VALUES ('should_rollback');\n");
      fs.writeFileSync(path.join(migDir, "version.txt"), "4.0.0\n");
      const p = await cliJson(migDir, ["pack"]);
      assert(p.code === 0 && p.data?.ok, `pack 失败：${p.stderr || p.stdout}`);
      dryPack = p.data;
      const before = await consoleApi("GET", `/apps/${migAppId}`);
      assert(before.status === 200, "app detail 失败");
      const beforeVersions = before.data.versions.length;
      const beforeDeps = before.data.deployments.length;
      const beforeSnaps = before.data.snapshots.length;
      const bundleRaw = fs.readFileSync(p.data.bundlePath, "utf8");
      const fd = new FormData();
      fd.append("bundle", new Blob([bundleRaw], { type: "application/json" }), "bundle.json");
      fd.append("package", new Blob([fs.readFileSync(p.data.packagePath)], { type: "application/gzip" }), "pkg.ndpack");
      const dr = await agentApi("POST", `/apps/${migAppId}/deploy?dryRun=1`, fd, token);
      assert(dr.status === 200 && dr.data.ok === true && dr.data.status === "dry_run" && dr.data.dryRun === true, `deploy dryRun 异常：${JSON.stringify(dr.data?.error)} items=${JSON.stringify(dr.data?.plan?.items?.map((x) => [x.name, x.state, x.reason]))} results=${JSON.stringify(dr.data?.migrations)}`);
      assert(dr.data.version === 2 && dr.data.targetVersion === 4, `dry-run 版本信息异常：v${dr.data.version} target=${dr.data.targetVersion}`);
      const items = dr.data.plan?.items || [];
      const i6 = items.find((x) => x.name === "006_dry.sql");
      assert(i6?.state === "dry_run_ok" && i6?.impact?.some((im) => im.kind === "create_table" && im.table === "dry_only"), `dry-run 计划异常：${JSON.stringify(i6)}`);
      const r6 = (dr.data.migrations || []).find((x) => x.name === "006_dry.sql");
      assert(r6?.status === "dry_run_ok" && r6?.dryRun === true && r6?.reason === "rolled_back", `dry-run 迁移结果异常：${JSON.stringify(r6)}`);
      assert(dr.data.plan?.warnings?.some((w) => w.includes("回滚")), "dry-run 应提示已回滚");
      assert(dr.data.snapshot === null || dr.data.snapshot === undefined, "dry-run 不应创建快照");
      // no side effects
      assert((await tableExists(token, migDbId, "dry_only")) === false, "dry-run 不应创建 dry_only 表");
      const hist = await agentApi("GET", `/apps/${migAppId}/migrations`, undefined, token);
      assert(!hist.data.items.some((h) => h.name === "006_dry.sql"), "dry-run 不应写入迁移历史");
      const after = await consoleApi("GET", `/apps/${migAppId}`);
      assert(after.data.versions.length === beforeVersions, `dry-run 不应创建版本：${beforeVersions} -> ${after.data.versions.length}`);
      assert(after.data.deployments.length === beforeDeps, "dry-run 不应创建部署记录");
      assert(after.data.snapshots.length === beforeSnaps, "dry-run 不应创建快照");
      assert(after.data.app.currentVersion === 2 && after.data.app.status === "running", "dry-run 不应改变当前版本");
      return `status=dry_run，006 dry_run_ok 已回滚；版本/部署/快照/历史/DB 均无变化`;
    });

    await step("CLI：nebula migrate --plan / --dry-run / --history / snapshots；失败 dry-run 退出码非零", async () => {
      const plan = await cliJson(migDir, ["migrate", "--plan"]);
      assert(plan.code === 0 && plan.data?.ok === true && plan.data.mode === "plan", `CLI migrate --plan 失败：${plan.stdout.slice(0, 300)} ${plan.stderr.slice(0, 200)}`);
      const drOk = await cliJson(migDir, ["migrate", "--dry-run"]);
      assert(drOk.code === 0 && drOk.data?.ok === true && drOk.data.mode === "dry-run", `CLI migrate --dry-run 失败：${drOk.stdout.slice(0, 300)} ${drOk.stderr.slice(0, 200)}`);
      const drFail = await cliJson(migDir, ["migrate", "--dry-run", "--to", "3"]);
      assert(drFail.code !== 0 && drFail.data?.ok === false && drFail.data.error?.details?.failedMigration?.line === 4, `CLI 失败 dry-run 应非零退出：code=${drFail.code} ${drFail.stdout.slice(0, 300)}`);
      const hist = await cliJson(migDir, ["migrate", "--history"]);
      assert(hist.code === 0 && hist.data?.items?.length >= 4, `CLI migrate --history 异常：${hist.stdout.slice(0, 200)}`);
      const snaps = await cliJson(migDir, ["snapshots"]);
      assert(snaps.code === 0 && snaps.data?.items?.length >= 1, `CLI snapshots 异常：${snaps.stdout.slice(0, 200)}`);
      const human = await cli(migDir, ["migrate", "--plan", "--to", "3"]);
      assert(human.code === 0 && human.stdout.includes("迁移 plan") && human.stdout.includes("004_bad.sql"), `CLI 人类输出异常：${human.stdout.slice(0, 200)}`);
      return "migrate --plan/--dry-run/--history、snapshots 正常；失败 dry-run 退出码非零";
    });

    await step("校验和保护：已应用迁移内容变化 → checksum_changed（不重复执行、不写新迁移）", async () => {
      const p001 = path.join(migDir, "migrations", "001_init.sql");
      const orig = fs.readFileSync(p001, "utf8");
      fs.writeFileSync(p001, orig + "-- modified checksum\n");
      // remove 006_dry so the changed 001 conflict is the first migration
      fs.unlinkSync(path.join(migDir, "migrations", "006_dry.sql"));
      fs.writeFileSync(path.join(migDir, "version.txt"), "4.1.0\n");
      const d = await packAndDeploy(migDir, { expectOk: false });
      fs.writeFileSync(p001, orig);
      assert(d.code !== 0 && d.deploy?.error?.code === "ND_E_MIGRATION_FAILED", `checksum 冲突应失败：${JSON.stringify(d.deploy).slice(0, 300)}`);
      const fm = d.deploy.error.details?.failedMigration || {};
      assert(fm.name === "001_init.sql" && fm.reason === "checksum_changed" && fm.line === 0, `checksum_changed 详情异常：${JSON.stringify(fm)}`);
      assert(d.deploy.migrations?.[0]?.status === "failed" && d.deploy.migrations[0].reason === "checksum_changed", `结果异常：${JSON.stringify(d.deploy.migrations)}`);
      assert((await dbCount(token, migDbId, "items")) === 2 && (await dbCount(token, migDbId, "tags")) === 1, "checksum 冲突不应执行任何迁移");
      return "001_init.sql 哈希变化 → checksum_changed；未重复执行";
    });

    /* ============ 4. 快照 meta + recover 全流程 ============ */
    let recAppId = "";
    let recDbId = "";
    let recDir = "";
    let recPort = 0;
    let preV2SnapId = "";
    let v1BundleId = "";
    let v4BundleId = "";
    let recCfm = "";
    await step("发布前快照 meta.json：版本、bundleId、时间、托管库 sha256/size、外部库标记、迁移清单", async () => {
      const ext = await consoleApi("POST", "/databases/external", { name: "ext-rec", engine: "postgres", url: "postgres://u:p@127.0.0.1:1/extdb" });
      assert(ext.status === 201 && ext.data?.ok, `创建外部库失败：${ext.status} ${ext.text.slice(0, 200)}`);
      recDir = makeNodeProject("mig-rec", {
        version: "1.0.0",
        databases: [
          { key: "main", engine: "postgres", mode: "managed", env: { url: "DATABASE_URL" } },
          { key: "ext", engine: "postgres", mode: "external", externalRef: "ext-rec", env: { url: "EXT_DATABASE_URL" } },
        ],
        migrations: {
          "001_init.sql": "CREATE TABLE items (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, note TEXT);\nINSERT INTO items (name, note) VALUES ('alice', 'one');\nINSERT INTO items (name, note) VALUES ('bob', 'two');\n",
        },
      });
      assert((await cliJson(recDir, ["login", "--server", BASE, "--token", token])).code === 0, "login failed");
      const d1 = await packAndDeploy(recDir);
      assert(d1.deploy.status === "succeeded" && d1.deploy.version === 1, `rec v1 失败：${JSON.stringify(d1.deploy).slice(0, 300)}`);
      recAppId = d1.deploy.appId;
      let st = await agentApi("GET", `/apps/${recAppId}/status`, undefined, token);
      recPort = st.data.app.port;
      recDbId = st.data.databases.find((d) => d.key === "main")?.dbId;
      assert((await agentApi("GET", `/apps/${recAppId}/env`, undefined, token)).status === 404, "env route should not exist");
      const envInfo = await (await fetch(`http://127.0.0.1:${recPort}/env`)).json();
      assert(envInfo.hasDatabaseUrl === true && envInfo.hasExtUrl === true, `托管库/外部库 env 注入异常：${JSON.stringify(envInfo)}`);
      const versions1 = await consoleApi("GET", `/apps/${recAppId}/versions`);
      v1BundleId = versions1.data.items.find((v) => v.version === 1)?.bundleId;
      assert(v1BundleId, "v1 bundleId 缺失");
      assert((await bump(recPort)) === 1, "bump v1 → 1");
      // v2: migration 002 adds column + row
      fs.writeFileSync(path.join(recDir, "migrations", "002_rec.sql"), "ALTER TABLE items ADD COLUMN extra TEXT;\nINSERT INTO items (name, note) VALUES ('v2row', 'from-v2');\n");
      fs.writeFileSync(path.join(recDir, "version.txt"), "2.0.0\n");
      const d2 = await packAndDeploy(recDir);
      assert(d2.deploy.status === "succeeded" && d2.deploy.version === 2, `rec v2 失败：${JSON.stringify(d2.deploy).slice(0, 300)}`);
      preV2SnapId = d2.deploy.snapshot?.id;
      assert(preV2SnapId?.startsWith("snp_"), "pre-v2 快照缺失");
      recPort = (await agentApi("GET", `/apps/${recAppId}/status`, undefined, token)).data.app.port;
      assert((await counter(recPort)) === 1, "v2 启动后 counter 应保持 1");
      assert((await bump(recPort)) === 2, "bump v2 → 2");
      // v3
      fs.writeFileSync(path.join(recDir, "migrations", "003_rec.sql"), "INSERT INTO items (name, note) VALUES ('v3row', 'from-v3');\n");
      fs.writeFileSync(path.join(recDir, "version.txt"), "3.0.0\n");
      const d3 = await packAndDeploy(recDir);
      assert(d3.deploy.status === "succeeded" && d3.deploy.version === 3, `rec v3 失败：${JSON.stringify(d3.deploy).slice(0, 300)}`);
      recPort = (await agentApi("GET", `/apps/${recAppId}/status`, undefined, token)).data.app.port;
      assert((await bump(recPort)) === 3, "bump v3 → 3");
      // v4
      fs.writeFileSync(path.join(recDir, "migrations", "004_rec.sql"), "INSERT INTO items (name, note) VALUES ('v4row', 'from-v4');\n");
      fs.writeFileSync(path.join(recDir, "version.txt"), "4.0.0\n");
      const d4 = await packAndDeploy(recDir);
      assert(d4.deploy.status === "succeeded" && d4.deploy.version === 4, `rec v4 失败：${JSON.stringify(d4.deploy).slice(0, 300)}`);
      v4BundleId = (await consoleApi("GET", `/apps/${recAppId}/versions`)).data.items.find((v) => v.version === 4)?.bundleId;
      recPort = (await agentApi("GET", `/apps/${recAppId}/status`, undefined, token)).data.app.port;
      assert((await bump(recPort)) === 4, "bump v4 → 4");
      assert((await dbCount(token, recDbId, "items")) === 5, "items 应 5 行");
      // inspect meta.json of pre-v2 snapshot
      const list = await agentApi("GET", `/apps/${recAppId}/snapshots`, undefined, token);
      assert(list.status === 200 && list.data.items.length >= 4, `快照列表异常：${list.text.slice(0, 200)}`);
      const preV2 = list.data.items.find((s) => s.id === preV2SnapId);
      assert(preV2 && preV2.kind === "pre-deploy" && preV2.fromVersion === 1 && preV2.bundleId === v1BundleId, `快照列表字段异常：${JSON.stringify(preV2)}`);
      assert(preV2.externalDbs?.length === 1 && preV2.externalDbs[0].key === "ext" && preV2.dbs?.length === 1 && preV2.dbs[0].key === "main", `快照 dbs/externalDbs 异常：${JSON.stringify(preV2)}`);
      const snapDir = path.join(appDirOf("mig-rec"), "backups", "pre-deploy", `${preV2SnapId}_v1`);
      const meta = JSON.parse(fs.readFileSync(path.join(snapDir, "meta.json"), "utf8"));
      assert(meta.snapshotId === preV2SnapId && meta.version === 1 && meta.fromVersion === 1 && meta.targetVersion === 2, `meta 版本字段异常：${JSON.stringify({ v: meta.version, fv: meta.fromVersion, tv: meta.targetVersion })}`);
      assert(meta.bundleId === v1BundleId && meta.createdAt && !Number.isNaN(Date.parse(meta.createdAt)), `meta bundleId/createdAt 异常：${meta.bundleId} ${meta.createdAt}`);
      assert(meta.dataSha256?.length === 64 && meta.dataFile === "data.tar.gz" && fs.existsSync(path.join(snapDir, "data.tar.gz")), "meta dataSha256/data.tar.gz 缺失");
      const mainInfo = meta.dbs.find((x) => x.key === "main");
      assert(mainInfo && mainInfo.file === "dbs/main.sql.gz" && mainInfo.sha256?.length === 64 && mainInfo.size > 0 && fs.existsSync(path.join(snapDir, "dbs", "main.sql.gz")), `meta.dbs 异常：${JSON.stringify(mainInfo)}`);
      assert(meta.externalDbs?.length === 1 && meta.externalDbs[0].dbId && meta.warnings?.some((w) => w.includes("外部数据库")), "meta 外部库提示缺失");
      assert(Array.isArray(meta.migrations) && meta.migrations.length === 1 && meta.migrations[0].name === "001_init.sql", `meta.migrations 清单异常：${JSON.stringify(meta.migrations)}`);
      return `meta.json：version=1 bundleId=${v1BundleId.slice(0, 8)}… createdAt；dbs/main.sql.gz sha256+size；externalDbs=ext；migrations=[001]`;
    });

    await step("recover 指定快照 + 二次确认拒绝路径：缺 secondConfirm 400 → reject → 重复确认 409，数据/代码不变", async () => {
      const r1 = await agentApi("POST", `/apps/${recAppId}/recover`, { snapshotId: preV2SnapId, reason: "verify reject path" }, token);
      assert(r1.status === 200 && r1.data?.status === "pending" && r1.data.confirmation.requiresSecond === true, `recover 应 pending：${r1.text.slice(0, 300)}`);
      const c = r1.data.confirmation;
      assert(c.title.includes("快照 v1") && c.summary.includes(preV2SnapId), `标题/summary 应包含指定快照：${c.title} / ${c.summary.slice(0, 120)}`);
      assert(c.summary.includes("外部数据库") && c.summary.includes("ext-rec"), `summary 应明确提示外部库不参与恢复：${c.summary}`);
      assert(Array.isArray(r1.data.warnings) || c.summary.includes("不参与"), "缺少外部库 warning");
      recCfm = c.id;
      // missing secondConfirm -> 400, stays pending
      const noSecond = await consoleApi("POST", `/confirmations/${c.id}/approve`, {});
      assert(noSecond.status === 400 && noSecond.data?.code === "ND_E_SECOND_CONFIRM_REQUIRED", `缺少二次确认应 400：${noSecond.status} ${noSecond.text.slice(0, 160)}`);
      const cs1 = await agentApi("GET", `/confirmations/${c.id}`, undefined, token);
      assert(cs1.data.confirmation.status === "pending", "缺 secondConfirm 后仍应为 pending");
      // agent cannot approve
      const agentApprove = await agentApi("POST", `/confirmations/${c.id}/approve`, { secondConfirm: true }, token);
      assert(agentApprove.status === 404 || agentApprove.status === 405 || agentApprove.data?.code === "ND_E_FORBIDDEN", "agent 不应能 approve");
      // reject
      const rej = await consoleApi("POST", `/confirmations/${c.id}/reject`, {});
      assert(rej.status === 200 && rej.data?.status === "rejected", `reject 失败：${rej.text.slice(0, 200)}`);
      const cs2 = await agentApi("GET", `/confirmations/${c.id}`, undefined, token);
      assert(cs2.data.confirmation.status === "rejected", "reject 后状态应为 rejected");
      const again = await consoleApi("POST", `/confirmations/${c.id}/approve`, { secondConfirm: true });
      assert(again.status === 409 && again.data?.code === "ND_E_CONFIRM_DONE", `rejected 后 approve 应 409：${again.status} ${again.text.slice(0, 120)}`);
      // nothing changed
      const st = await agentApi("GET", `/apps/${recAppId}/status`, undefined, token);
      assert(st.data.app.currentVersion === 4 && st.data.app.status === "running", "拒绝后应仍运行 v4");
      recPort = st.data.app.port;
      assert((await counter(recPort)) === 4, "拒绝后 data/ 不应变化");
      assert((await dbCount(token, recDbId, "items")) === 5, "拒绝后数据库不应变化");
      const snaps = await agentApi("GET", `/apps/${recAppId}/snapshots`, undefined, token);
      assert(!snaps.data.items.some((s) => s.kind === "pre-recover"), "拒绝后不应创建 pre-recover 快照");
      return `400 ND_E_SECOND_CONFIRM_REQUIRED → pending；reject → rejected；再 approve 409 ND_E_CONFIRM_DONE；v4/data/DB 不变`;
    });

    await step("recover 二次确认接受：恢复到指定快照 v1（代码+data/+托管库），自动 pre-recover 快照，外部库提示，迁移历史回退", async () => {
      const r2 = await agentApi("POST", `/apps/${recAppId}/recover`, { snapshotId: preV2SnapId, reason: "verify accept path" }, token);
      assert(r2.status === 200 && r2.data?.status === "pending" && r2.data.confirmation.requiresSecond === true, `recover 待确认异常：${r2.text.slice(0, 300)}`);
      const id2 = r2.data.confirmation.id;
      assert(id2 !== recCfm && id2.startsWith("cfm_"), "应创建新的确认单");
      assert(r2.data.confirmation.summary.includes("外部数据库"), "summary 缺少外部库提示");
      const appr = await consoleApi("POST", `/confirmations/${id2}/approve`, { secondConfirm: true });
      assert(appr.status === 200 && appr.data?.ok === true && appr.data.confirmation.status === "executed", `recover 执行失败：${appr.text.slice(0, 500)}`);
      const res = appr.data.confirmation.result || {};
      assert(res.ok === true && res.version === 1 && res.snapshotId === preV2SnapId && res.snapshotVersion === 1, `恢复结果版本/快照异常：${JSON.stringify(res).slice(0, 400)}`);
      assert(res.preRecoverSnapshotId?.startsWith("snp_"), "缺少 preRecoverSnapshotId");
      assert(res.dataRestored === true && res.databasesRestored?.length === 1 && res.databasesRestored[0].dbId === recDbId, `databasesRestored 异常：${JSON.stringify(res.databasesRestored)}`);
      assert(res.externalDbs?.length === 1 && res.externalDbs[0].skipped === true && res.externalDbsSkipped?.includes("ext-rec"), `外部库提示异常：${JSON.stringify(res.externalDbs)} ${JSON.stringify(res.externalDbsSkipped)}`);
      assert(res.warnings?.some((w) => w.includes("外部数据库")) && res.warnings.some((w) => w.includes("reverted")), `warnings 异常：${JSON.stringify(res.warnings)}`);
      assert(res.revertedMigrations?.includes("002_rec.sql") && res.revertedMigrations.includes("003_rec.sql") && res.revertedMigrations.includes("004_rec.sql"), `revertedMigrations 异常：${JSON.stringify(res.revertedMigrations)}`);
      // app code back to v1, data restored, DB restored
      const st = await agentApi("GET", `/apps/${recAppId}/status`, undefined, token);
      assert(st.data.app.currentVersion === 1 && st.data.app.status === "running", `恢复后应运行 v1：${JSON.stringify(st.data.app)}`);
      recPort = st.data.app.port;
      assert((await appHealth(recPort)).version === "1.0.0", "恢复后健康版本应为 1.0.0");
      assert((await counter(recPort)) === 1, `data/ counter 应恢复为 1，实际 ${await counter(recPort)}`);
      assert((await dbCount(token, recDbId, "items")) === 2, "数据库 items 应恢复为 2 行");
      const cols = await dbQuery(token, recDbId, "SELECT name FROM pragma_table_info('items')");
      assert(!cols.rows.map((r) => r[0]).includes("extra"), "002_rec 添加的列应随数据库恢复消失");
      // migration history: 001 applied, 002-004 reverted
      const hist = await agentApi("GET", `/apps/${recAppId}/migrations`, undefined, token);
      const applied = hist.data.items.filter((h) => h.status === "applied").map((h) => h.name);
      const reverted = hist.data.items.filter((h) => h.status === "reverted").map((h) => h.name);
      assert(applied.length === 1 && applied[0] === "001_init.sql", `applied 历史应只剩 001：${JSON.stringify(applied)}`);
      for (const n of ["002_rec.sql", "003_rec.sql", "004_rec.sql"]) assert(reverted.includes(n), `迁移 ${n} 应标记 reverted：${JSON.stringify(reverted)}`);
      // pre-recover snapshot exists on disk with kind/fromVersion/bundleId/data
      const snaps = await agentApi("GET", `/apps/${recAppId}/snapshots?kind=pre-recover`, undefined, token);
      const preRec = snaps.data.items.find((s) => s.id === res.preRecoverSnapshotId);
      assert(preRec && preRec.kind === "pre-recover" && preRec.fromVersion === 4 && preRec.bundleId === v4BundleId, `pre-recover 快照元数据异常：${JSON.stringify(preRec)}`);
      const preDir = path.join(appDirOf("mig-rec"), "backups", "pre-recover", `${preRec.id}_v4`);
      const preMeta = JSON.parse(fs.readFileSync(path.join(preDir, "meta.json"), "utf8"));
      assert(preMeta.kind === "pre-recover" && preMeta.version === 4 && preMeta.bundleId === v4BundleId && preMeta.createdAt && fs.existsSync(path.join(preDir, "data.tar.gz")) && fs.existsSync(path.join(preDir, "dbs", "main.sql.gz")), "pre-recover 快照文件/meta 不完整");
      // confirm status via agent
      const cs = await agentApi("GET", `/confirmations/${id2}`, undefined, token);
      assert(cs.data.confirmation.status === "executed" && cs.data.confirmation.result?.ok === true, "confirm_status 应为 executed");
      return `恢复 v4→v1：counter 4→1，items 5→2，extra 列消失；pre-recover=${preRec.id}；外部库 ext-rec skipped 提示；002-004 reverted`;
    });

    await step("恢复后重新发布：被回退的迁移 002_rec 重新执行（不再被历史跳过），数据正确", async () => {
      fs.unlinkSync(path.join(recDir, "migrations", "003_rec.sql"));
      fs.unlinkSync(path.join(recDir, "migrations", "004_rec.sql"));
      fs.writeFileSync(path.join(recDir, "version.txt"), "2.1.0\n");
      const d = await packAndDeploy(recDir);
      assert(d.deploy.status === "succeeded", `recover 后重新发布失败：${JSON.stringify(d.deploy).slice(0, 400)}`);
      const migs = d.deploy.migrations || [];
      const m1 = migs.find((m) => m.name === "001_init.sql");
      const m2 = migs.find((m) => m.name === "002_rec.sql");
      assert(m1?.status === "skipped" && m2?.status === "applied", `001 应 skipped、002 应重新 applied：${JSON.stringify(migs)}`);
      assert((await dbCount(token, recDbId, "items")) === 3, `重新执行 002_rec 后 items 应 3 行，实际 ${await dbCount(token, recDbId, "items")}`);
      const cols = await dbQuery(token, recDbId, "SELECT name FROM pragma_table_info('items')");
      assert(cols.rows.map((r) => r[0]).includes("extra"), "002_rec 重新执行后 extra 列应存在");
      return "001 skipped，002_rec 重新 applied；items=3 且 extra 列恢复";
    });

    /* ============ 5. 快照/备份清理 ============ */
    await step("快照清理：设置保留数 → pre-deploy 保留窗口、过期清理、pre-recover 保留 3、daily dump 保留、孤儿目录", async () => {
      // static app with config env change each deploy to force a pre-deploy snapshot
      const gcDir = fs.mkdtempSync(path.join(os.tmpdir(), "dpmig-gc-"));
      tmpDirs.push(gcDir);
      fs.writeFileSync(path.join(gcDir, "index.html"), "<!doctype html><html><body>gc v0</body></html>");
      const writeCfg = (n) => fs.writeFileSync(path.join(gcDir, "nebula.config.json"), JSON.stringify({ app: "mig-gc", env: { BUILD: String(n) } }));
      writeCfg(0);
      assert((await cliJson(gcDir, ["login", "--server", BASE, "--token", token])).code === 0, "login failed");
      let gcAppId = "";
      let gcSnapId = "";
      for (let i = 1; i <= 6; i++) {
        writeCfg(i);
        fs.writeFileSync(path.join(gcDir, "index.html"), `<!doctype html><html><body>gc v${i}</body></html>`);
        const d = await packAndDeploy(gcDir);
        assert(d.deploy.status === "succeeded" && d.deploy.version === i, `gc deploy v${i} 失败：${JSON.stringify(d.deploy).slice(0, 200)}`);
        gcAppId = d.deploy.appId;
        if (i === 6) gcSnapId = d.deploy.snapshot?.id;
      }
      assert(gcSnapId, "gc deploy 应创建快照");
      const gcAppDir = appDirOf("mig-gc");
      const preDeployDirs = () => fs.readdirSync(path.join(gcAppDir, "backups", "pre-deploy")).filter((n) => n.startsWith("snp_"));
      // default retention 5 applied after each successful deploy
      assert(preDeployDirs().length === 5, `默认保留 5 个 pre-deploy 快照，实际 ${preDeployDirs().length}`);
      // set retention count to 2 and run cleanup
      const patch = await consoleApi("PATCH", "/settings", { snapshotRetentionCount: 2, snapshotRetentionDays: 14, preRecoverRetentionCount: 3, backupRetentionDays: 7 });
      assert(patch.status === 200 && patch.data?.ok, `PATCH settings 失败：${patch.text.slice(0, 200)}`);
      const c1 = await consoleApi("POST", "/snapshots/cleanup", { appId: gcAppId });
      assert(c1.status === 200 && c1.data?.ok === true, `cleanup 失败：${c1.text.slice(0, 240)}`);
      assert(c1.data.removedSnapshots.filter((s) => s.kind === "pre-deploy").length === 3, `应清理 3 个 pre-deploy 快照：${JSON.stringify(c1.data.removedSnapshots)}`);
      assert(preDeployDirs().length === 2, `清理后应剩 2 个 pre-deploy 快照，实际 ${preDeployDirs().length}`);
      assert(c1.data.remainingSnapshots["pre-deploy"] === 2, `remainingSnapshots 异常：${JSON.stringify(c1.data.remainingSnapshots)}`);
      for (const rem of c1.data.removedSnapshots) {
        if (rem.path) assert(!fs.existsSync(rem.path), `被清理快照目录仍存在：${rem.path}`);
      }
      // expiry removes even within retention count
      const listAfter = await consoleApi("GET", `/apps/${gcAppId}/snapshots?kind=pre-deploy`);
      assert(listAfter.data.items.length === 2, "应剩 2 个快照");
      const victim = listAfter.data.items[0].id;
      const keepId = listAfter.data.items[1].id;
      const db = new DatabaseSync(path.join(dataDir, "nebula.db"));
      db.prepare("UPDATE nd_snapshots SET expires_at=? WHERE id=?").run("2020-01-01T00:00:00.000Z", victim);
      db.close();
      const c2 = await consoleApi("POST", "/snapshots/cleanup", { appId: gcAppId });
      assert(c2.status === 200 && c2.data.removedSnapshots.some((s) => s.id === victim && s.reason === "expired"), `过期快照应被清理：${JSON.stringify(c2.data.removedSnapshots)}`);
      assert(preDeployDirs().length === 1 && preDeployDirs()[0].includes(keepId), "过期清理后应只剩未过期快照");
      // orphan snapshot directory older than 1h is removed
      const orphanDir = path.join(gcAppDir, "backups", "pre-deploy", "snp_orphan_v0");
      fs.mkdirSync(orphanDir, { recursive: true });
      fs.writeFileSync(path.join(orphanDir, "meta.json"), "{}");
      const old = new Date(Date.now() - 3 * 3600 * 1000);
      fs.utimesSync(orphanDir, old, old);
      const c3 = await consoleApi("POST", "/snapshots/cleanup", { appId: gcAppId });
      assert(c3.data.removedOrphanDirs.some((p) => p.includes("snp_orphan_v0")) && !fs.existsSync(orphanDir), `孤儿目录未清理：${JSON.stringify(c3.data.removedOrphanDirs)}`);
      // pre-recover retention: 4 recovers on static app -> 4 pre-recover snapshots -> cleanup keeps 3
      for (let i = 0; i < 4; i++) {
        const r = await agentApi("POST", `/apps/${gcAppId}/recover`, { snapshotId: c2.data.remainingSnapshots ? (await consoleApi("GET", `/apps/${gcAppId}/snapshots?kind=pre-deploy`)).data.items[0].id : keepId, reason: `gc pre-recover ${i}` }, token);
        assert(r.status === 200 && r.data?.status === "pending", `gc recover 请求失败：${r.text.slice(0, 200)}`);
        const ap = await consoleApi("POST", `/confirmations/${r.data.confirmation.id}/approve`, { secondConfirm: true });
        assert(ap.status === 200 && ap.data?.confirmation?.status === "executed", `gc recover 执行失败：${ap.text.slice(0, 300)}`);
      }
      const preRecDirs = () => fs.readdirSync(path.join(gcAppDir, "backups", "pre-recover")).filter((n) => n.startsWith("snp_"));
      assert(preRecDirs().length === 4, `应有 4 个 pre-recover 快照，实际 ${preRecDirs().length}`);
      const c4 = await consoleApi("POST", "/snapshots/cleanup", { appId: gcAppId });
      assert(c4.data.removedSnapshots.filter((s) => s.kind === "pre-recover").length === 1 && preRecDirs().length === 3, `pre-recover 应保留最近 3 个：${JSON.stringify(c4.data.removedSnapshots)} actual=${preRecDirs().length}`);
      // daily backup retention: create backup for mig-rec's db, backdate as daily, cleanup removes file+row
      const bk = await agentApi("POST", `/databases/${recDbId}/backup`, {}, token);
      assert(bk.status === 200 && bk.data?.backup?.id, `backup 失败：${bk.text.slice(0, 200)}`);
      const backupId = bk.data.backup.id;
      const dumpFile = path.join(deployRoot, "var", "lib", "nebula", "users", "admin", "databases", "mig-rec-main", "dumps", bk.data.backup.file);
      assert(fs.existsSync(dumpFile), `dump 文件不存在：${dumpFile}`);
      const db2 = new DatabaseSync(path.join(dataDir, "nebula.db"));
      db2.prepare("UPDATE nd_backups SET kind='daily', created_at=? WHERE id=?").run("2020-01-01T00:00:00.000Z", backupId);
      db2.close();
      const c5 = await consoleApi("POST", "/snapshots/cleanup", { appId: recAppId });
      assert(c5.status === 200 && c5.data.removedBackups.some((b) => b.id === backupId && b.kind === "daily"), `过期 daily dump 未清理：${JSON.stringify(c5.data.removedBackups)}`);
      assert(!fs.existsSync(dumpFile), "过期 daily dump 文件应被删除");
      const lb = await agentApi("GET", `/databases/${recDbId}/backups`, undefined, token);
      assert(!lb.data.items.some((b) => b.id === backupId), "过期 backup 记录未删除");
      return "pre-deploy 保留 2 + 过期清理 + 孤儿目录清理；pre-recover 保留 3；过期 daily dump 文件与记录清理";
    });

    /* ============ 6. 崩溃恢复 ============ */
    await step("崩溃恢复：中断残留（未完成 deployment / executing 确认单 / running 迁移 / 临时目录）重启后收敛并可见", async () => {
      const appDir = appDirOf("mig-app");
      const leftovers = [
        path.join(appDir, "releases", ".tmp-crash1234"),
        path.join(appDir, "current.tmp-deadbeef"),
        path.join(appDir, "data.restore-crash1"),
        path.join(deployRoot, "var", "lib", "nebula", "deploy", "tmp", "upload-crashtest"),
        path.join(deployRoot, "var", "lib", "nebula", "deploy", "tmp", "mcp-crash.ndpack"),
      ];
      fs.mkdirSync(leftovers[0], { recursive: true });
      fs.writeFileSync(path.join(leftovers[0], "partial.txt"), "x");
      fs.writeFileSync(leftovers[1], "stale");
      fs.mkdirSync(leftovers[2], { recursive: true });
      fs.writeFileSync(path.join(leftovers[2], "partial.txt"), "x");
      fs.mkdirSync(leftovers[3], { recursive: true });
      fs.writeFileSync(path.join(leftovers[3], "upload.part"), "x");
      fs.writeFileSync(leftovers[4], "x");
      const depId = "dep_0123456789abcdef";
      const cfmId = "cfm_0123456789abcdef";
      await stopServer();
      const db = new DatabaseSync(path.join(dataDir, "nebula.db"));
      const now = nowISO();
      db.prepare(
        "INSERT INTO nd_deployments(id,app_id,version,kind,status,bundle_id,changed_json,snapshot_id,stages_json,health_json,error_code,error_message,error_detail_json,rollback_to,started_at,finished_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
      ).run(depId, migAppId, 9, "deploy", "validating", "", "{}", "", JSON.stringify([{ name: "migrate", status: "running", startedAt: now }]), "{}", "", "", "{}", 0, now, "");
      db.prepare(
        "INSERT INTO nd_confirmations(id,app_id,db_id,token_id,user,action,title,summary,risk,payload_json,status,requires_second,second_confirmed_at,result_json,error_code,error_detail,confirm_url,created_at,expires_at,decided_at,decided_by) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
      ).run(cfmId, migAppId, "", "", "admin", "recover", "crash recover", "simulated crash mid-recover", "confirm", "{}", "executing", 1, now, "{}", "", "", "", now, "2099-01-01T00:00:00.000Z", now, "admin");
      db.prepare("INSERT INTO nd_migrations(app_id,version,name,sha256,db_key,status,applied_at,error) VALUES(?,?,?,?,?,?,?,?)").run(migAppId, 99, "999_crash.sql", "abc", "main", "running", now, "");
      db.close();
      // restart server with same dataDir/deployRoot
      spawnServer(PORT, dataDir, deployRoot);
      assert(await waitForServer(BASE), "重启失败");
      // fresh token? existing token persisted in nebula.db; reuse token
      const deps = await agentApi("GET", `/apps/${migAppId}/deployments`, undefined, token);
      assert(deps.status === 200, `deployments 查询失败：${deps.text.slice(0, 200)}`);
      const dd = deps.data.items.find((d) => d.deployId === depId);
      assert(dd && dd.status === "failed" && dd.errorCode === "ND_E_INTERRUPTED" && dd.interrupted === true, `未完成 deployment 应收敛为 failed/ND_E_INTERRUPTED：${JSON.stringify(dd)}`);
      assert(dd.errorDetail?.interrupted === true && dd.errorDetail?.previousStatus === "validating", `errorDetail 缺少 interrupted 标记：${JSON.stringify(dd.errorDetail)}`);
      assert(dd.stages?.some((s) => s.name === "migrate" && s.status === "failed" && s.detail === "interrupted") && dd.stages.some((s) => s.name === "reconcile"), `stages 收敛异常：${JSON.stringify(dd.stages)}`);
      const st = await agentApi("GET", `/apps/${migAppId}/status`, undefined, token);
      assert(st.status === 200 && st.data.app.currentVersion === 2, `重启后当前版本应仍为 v2：${JSON.stringify(st.data.app)}`);
      assert(st.data.recovery?.interruptedDeployments?.some((d) => d.deployId === depId && d.errorCode === "ND_E_INTERRUPTED"), `app_status 未暴露 interruptedDeployment：${JSON.stringify(st.data.recovery)}`);
      assert(st.data.lastDeploy?.deployId === depId && st.data.lastDeploy?.status === "failed" && st.data.lastDeploy?.errorCode === "ND_E_INTERRUPTED", `lastDeploy 应显示中断失败：${JSON.stringify(st.data.lastDeploy)}`);
      const rec = await consoleApi("GET", "/recovery");
      assert(rec.status === 200 && rec.data.interruptedDeployments?.some((d) => d.deployId === depId), `console /recovery 异常：${rec.text.slice(0, 300)}`);
      assert(rec.data.recovery?.failedConfirmations?.includes(cfmId), `确认单未收敛：${JSON.stringify(rec.data.recovery?.failedConfirmations)}`);
      assert(rec.data.recovery?.failedMigrations?.includes("999_crash.sql"), `迁移未收敛：${JSON.stringify(rec.data.recovery?.failedMigrations)}`);
      assert(rec.data.recovery?.repairedApps?.includes("mig-app"), `repairedApps 缺失：${JSON.stringify(rec.data.recovery?.repairedApps)}`);
      for (const p of leftovers) assert(!fs.existsSync(p), `残留临时路径未清理：${p}`);
      assert(rec.data.recovery.cleanedTempPaths.length >= leftovers.length, `cleanedTempPaths 应 >= ${leftovers.length}：${JSON.stringify(rec.data.recovery.cleanedTempPaths)}`);
      const health = await consoleApi("GET", "/health");
      assert(health.status === 200 && health.data?.recovery?.interruptedDeployments?.length >= 1 && health.data.recovery.cleanedTempPaths.length >= leftovers.length, `/console/health 未暴露 recovery：${JSON.stringify(health.data?.recovery)}`);
      const cfm = await agentApi("GET", `/confirmations/${cfmId}`, undefined, token);
      assert(cfm.status === 200 && cfm.data.confirmation.status === "failed" && cfm.data.confirmation.errorCode === "ND_E_INTERRUPTED", `中断确认单状态异常：${JSON.stringify(cfm.data.confirmation)}`);
      const hist = await agentApi("GET", `/apps/${migAppId}/migrations`, undefined, token);
      const h999 = hist.data.items.find((h) => h.name === "999_crash.sql");
      assert(h999 && h999.status === "failed" && String(h999.error || "").includes("interrupted"), `running 迁移应收敛为 failed/interrupted：${JSON.stringify(h999)}`);
      const ov = await consoleApi("GET", "/overview");
      assert(ov.status === 200 && ov.data.recovery?.ranAt, "overview 应包含 recovery summary");
      assert(fs.readlinkSync(path.join(appDirOf("mig-app"), "current")).endsWith("v2"), "current 符号链接应保持 v2");
      return `deployment→failed/ND_E_INTERRUPTED（stages 含 interrupt+reconcile）；确认单/迁移→failed；清理 ${rec.data.recovery.cleanedTempPaths.length} 个残留路径；status/recovery/health 可见`;
    });

    /* ============ 7. 可选真实 PostgreSQL ============ */
    if (REAL_DB) {
      await realPostgresCheck(token);
    } else {
      skip("真实数据库（--real-db）", "未指定 --real-db，跳过（fake/sqlite 路径已覆盖）");
    }
  } catch (err) {
    record("脚本执行", false, err instanceof Error ? err.message : String(err));
  } finally {
    await stopServer();
    cleanupChildProcesses(deployRoot);
    for (const c of createdContainers) {
      await runCmd("docker", ["rm", "-f", c], { timeout: 60000 });
    }
    await sleep(150);
    if (!KEEP_DATA) {
      for (const d of tmpDirs) rmTree(d);
    } else {
      console.log(`[keep] 保留临时目录：${tmpDirs.join(", ")}`);
    }
  }
  const passed = results.filter((r) => r.ok).length;
  const failed = results.filter((r) => !r.ok);
  const skipped = results.filter((r) => r.skipped).length;
  console.log(`\n[结果] ${passed}/${results.length} 通过${skipped ? `（其中 ${skipped} 项 SKIP）` : ""}${failed.length ? `，${failed.length} 失败` : ""}`);
  if (failed.length) {
    for (const f of failed) console.log(`  ✘ ${f.name} — ${f.detail}`);
    process.exit(1);
  }
}

/* ------------------------------ 真实 PostgreSQL（可选） ------------------------------ */
async function realPostgresCheck(token) {
  await step("真实数据库（Docker postgres:16 + mysql:8，NEBULA_DEPLOY_DB_DRIVER=docker）：事务回滚/行号/dry-run/恢复", async () => {
    const img = await runCmd("docker", ["image", "inspect", "postgres:16", "--format", "{{.Id}}"], { timeout: 30000 });
    if (img.code !== 0) {
      skip("真实 PostgreSQL（Docker postgres:16）", "本机无 postgres:16 镜像");
      return;
    }
    const mysqlImg = await runCmd("docker", ["image", "inspect", "mysql:8", "--format", "{{.Id}}"], { timeout: 30000 });
    const haveMySQL = mysqlImg.code === 0;
    const realPort = PORT + 10;
    const realBase = `http://127.0.0.1:${realPort}`;
    // stop fake server so ports/tokens don't clash; new DATA_DIR / DEPLOY_ROOT
    await stopServer();
    const rData = fs.mkdtempSync(path.join(os.tmpdir(), "dpmig-realdata-"));
    const rRoot = fs.mkdtempSync(path.join(os.tmpdir(), "dpmig-realroot-"));
    tmpDirs.push(rData, rRoot);
    // Docker bind mounts may contain root-owned files created inside the DB
    // container; make the cleanup in the finally block able to remove them.
    await runCmd("chmod", ["-R", "a+rwX", rRoot], { timeout: 60000 });
    serverEnvExtra = { NEBULA_DEPLOY_DB_DRIVER: "docker", NEBULA_DEPLOY_PORT_MIN: "26400", NEBULA_DEPLOY_PORT_MAX: "26599" };
    spawnServer(realPort, rData, rRoot);
    try {
      assert(await waitForServer(realBase), "真实 DB 模式服务启动失败");
      setBase(realBase);
      const prevDataDir = dataDir;
      const prevDeployRoot = deployRoot;
      dataDir = rData;
      deployRoot = rRoot;
      try {
        const tk = await consoleApi("POST", "/tokens", { name: "verify-migrate-real", tier: "deployer", apps: ["*"], expiresInDays: 90 });
        assert(tk.status === 201, `创建令牌失败：${tk.status}`);
        const rtoken = tk.data.token;
        const dir = makeNodeProject("migreal", {
          version: "1.0.0",
          migrations: {
            "001_init.sql": "CREATE TABLE items (id SERIAL PRIMARY KEY, name TEXT, note TEXT);\nINSERT INTO items (name, note) VALUES ('alice', 'one');\nINSERT INTO items (name, note) VALUES ('bob', 'two');\n",
          },
        });
        assert((await cliJson(dir, ["login", "--server", realBase, "--token", rtoken])).code === 0, "real login failed");
        const d1 = await packAndDeploy(dir);
        assert(d1.deploy.status === "succeeded" && d1.deploy.version === 1, `real v1 失败：${JSON.stringify(d1.deploy).slice(0, 500)}`);
        const appId = d1.deploy.appId;
        createdContainers.push(`nebula-db-admin-migreal-main`);
        let st = await agentApi("GET", `/apps/${appId}/status`, undefined, rtoken);
        const dbId = st.data.databases.find((d) => d.key === "main")?.dbId;
        const pgQuery = async (sql) => {
          const r = await agentApi("POST", `/databases/${dbId}/query`, { sql }, rtoken);
          assert(r.status === 200, `pg db_query 失败：${r.status} ${r.text.slice(0, 300)}`);
          return r.data;
        };
        const pgCount = async (table) => Number((await pgQuery(`SELECT COUNT(1) AS n FROM ${table}`)).rows[0][0]);
        assert((await pgCount("items")) === 2, "PG items 应 2 行");
        // v2 broken migration: insert then error on line 4 -> whole tx rollback
        fs.writeFileSync(path.join(dir, "migrations", "002_bad.sql"), "-- broken pg\nINSERT INTO items (name, note) VALUES ('bad1', 'x');\nINSERT INTO items (name, note) VALUES ('bad2', 'y');\nINSERT INTO no_such_pg_table (a) VALUES (1);\n");
        fs.writeFileSync(path.join(dir, "version.txt"), "2.0.0\n");
        const d2 = await packAndDeploy(dir, { expectOk: false });
        assert(d2.code !== 0 && d2.deploy?.error?.code === "ND_E_MIGRATION_FAILED", `real 迁移失败应返回 ND_E_MIGRATION_FAILED：${JSON.stringify(d2.deploy).slice(0, 400)}`);
        const fm = d2.deploy.error.details?.failedMigration || {};
        assert(fm.name === "002_bad.sql" && fm.line === 4 && fm.rolledBack === true && fm.engine === "postgres", `real failedMigration 异常：${JSON.stringify(fm)}`);
        assert((await pgCount("items")) === 2, `PG 事务应回滚（items 仍 2 行），实际 ${await pgCount("items")}`);
        const hist = await agentApi("GET", `/apps/${appId}/migrations`, undefined, rtoken);
        const h2 = hist.data.items.find((h) => h.name === "002_bad.sql");
        assert(h2?.status === "failed" && h2?.line === 4, `real 失败历史异常：${JSON.stringify(h2)}`);
        // fix migrations: remove bad, add good 002 with DDL+DML; test dry-run endpoint (release 2 fails) + incoming deploy dryRun for good migration
        fs.unlinkSync(path.join(dir, "migrations", "002_bad.sql"));
        fs.writeFileSync(path.join(dir, "migrations", "002_good.sql"), "CREATE TABLE extra_pg (id SERIAL PRIMARY KEY, label TEXT);\nINSERT INTO extra_pg (label) VALUES ('hello');\n");
        fs.writeFileSync(path.join(dir, "version.txt"), "2.1.0\n");
        const p = await cliJson(dir, ["pack"]);
        assert(p.code === 0 && p.data?.ok, `real pack 失败：${p.stderr || p.stdout}`);
        const bundleRaw = fs.readFileSync(p.data.bundlePath, "utf8");
        const fd = new FormData();
        fd.append("bundle", new Blob([bundleRaw], { type: "application/json" }), "bundle.json");
        fd.append("package", new Blob([fs.readFileSync(p.data.packagePath)], { type: "application/gzip" }), "pkg.ndpack");
        const dr = await agentApi("POST", `/apps/${appId}/deploy?dryRun=1`, fd, rtoken);
        assert(dr.status === 200 && dr.data.ok === true && dr.data.status === "dry_run", `PG deploy dryRun 失败：${dr.text.slice(0, 400)}`);
        const r2 = dr.data.migrations.find((m) => m.name === "002_good.sql");
        assert(r2?.status === "dry_run_ok" && r2?.dryRun === true, `PG dry-run 迁移结果异常：${JSON.stringify(r2)}`);
        const tx = await pgQuery("SELECT COUNT(1) AS n FROM information_schema.tables WHERE table_name='extra_pg'");
        assert(Number(tx.rows[0][0]) === 0, "PG dry-run 的 DDL 应回滚（extra_pg 不应存在）");
        // real deploy good v2
        const d3 = await packAndDeploy(dir);
        assert(d3.deploy.status === "succeeded" && d3.deploy.version >= 2, `real v2 失败：${JSON.stringify(d3.deploy).slice(0, 600)}`);
        assert(Number((await pgQuery("SELECT COUNT(1) AS n FROM information_schema.tables WHERE table_name='extra_pg'")).rows[0][0]) === 1, "PG extra_pg 应存在");
        assert((await pgCount("extra_pg")) === 1, "PG extra_pg 应 1 行");
        // recover to pre-v2 snapshot (from failed real v2 attempt, before 002_good) -> drops extra_pg, restores items=2, code v1
        const snaps = await agentApi("GET", `/apps/${appId}/snapshots?kind=pre-deploy`, undefined, rtoken);
        const preV2 = snaps.data.items.find((s) => s.fromVersion === 1);
        assert(preV2, "PG pre-v2 快照缺失");
        const rec = await agentApi("POST", `/apps/${appId}/recover`, { snapshotId: preV2.id, reason: "real pg recover" }, rtoken);
        assert(rec.status === 200 && rec.data?.status === "pending", `real recover pending 失败：${rec.text.slice(0, 300)}`);
        const ap = await consoleApi("POST", `/confirmations/${rec.data.confirmation.id}/approve`, { secondConfirm: true });
        assert(ap.status === 200 && ap.data?.confirmation?.status === "executed", `real recover 执行失败：${ap.text.slice(0, 500)}`);
        st = await agentApi("GET", `/apps/${appId}/status`, undefined, rtoken);
        assert(st.data.app.currentVersion === 1 && st.data.app.status === "running", `PG recover 后应运行 v1：${JSON.stringify(st.data.app)}`);
        assert(Number((await pgQuery("SELECT COUNT(1) AS n FROM information_schema.tables WHERE table_name='extra_pg'")).rows[0][0]) === 0, "PG recover 后 extra_pg 应消失（真实 DROP SCHEMA + restore）");
        assert((await pgCount("items")) === 2, "PG recover 后 items 应恢复为 2 行");
        // ---- real MySQL (mysql:8) ----
        let mySummary = "未测试（无 mysql:8 镜像）";
        if (haveMySQL) {
          const mdir = makeNodeProject("migmysql", {
            version: "1.0.0",
            databases: [{ key: "main", engine: "mysql", mode: "managed", env: { url: "DATABASE_URL" } }],
            migrations: {
              "001_init.sql": "CREATE TABLE items (id INT AUTO_INCREMENT PRIMARY KEY, name VARCHAR(64), note VARCHAR(64));\nINSERT INTO items (name, note) VALUES ('alice', 'one');\nINSERT INTO items (name, note) VALUES ('bob', 'two');\n",
            },
          });
          await runCmd("chmod", ["-R", "a+rwX", rRoot], { timeout: 60000 });
          assert((await cliJson(mdir, ["login", "--server", realBase, "--token", rtoken])).code === 0, "mysql login failed");
          const md1 = await packAndDeploy(mdir);
          assert(md1.deploy.status === "succeeded" && md1.deploy.version === 1, `mysql v1 失败：${JSON.stringify(md1.deploy).slice(0, 500)}`);
          createdContainers.push("nebula-db-admin-migmysql-main");
          const mAppId = md1.deploy.appId;
          const mst = await agentApi("GET", `/apps/${mAppId}/status`, undefined, rtoken);
          const mDbId = mst.data.databases.find((d) => d.key === "main")?.dbId;
          const myQuery = async (sql) => {
            const r = await agentApi("POST", `/databases/${mDbId}/query`, { sql }, rtoken);
            assert(r.status === 200, `mysql db_query 失败：${r.status} ${r.text.slice(0, 300)}`);
            return r.data;
          };
          const myCount = async (table) => Number((await myQuery(`SELECT COUNT(1) AS n FROM ${table}`)).rows[0][0]);
          assert((await myCount("items")) === 2, "MySQL items 应 2 行");
          // DML failure rolls back inside transaction; line reported
          fs.writeFileSync(path.join(mdir, "migrations", "002_bad.sql"), "-- broken mysql\nINSERT INTO items (name, note) VALUES ('bad1', 'x');\nINSERT INTO items (name, note) VALUES ('bad2', 'y');\nINSERT INTO no_such_mysql_table (a) VALUES (1);\n");
          fs.writeFileSync(path.join(mdir, "version.txt"), "2.0.0\n");
          const md2 = await packAndDeploy(mdir, { expectOk: false });
          assert(md2.code !== 0 && md2.deploy?.error?.code === "ND_E_MIGRATION_FAILED", `mysql 迁移失败应 ND_E_MIGRATION_FAILED：${JSON.stringify(md2.deploy).slice(0, 400)}`);
          const mfm = md2.deploy.error.details?.failedMigration || {};
          assert(mfm.name === "002_bad.sql" && mfm.line === 4 && mfm.rolledBack === true && mfm.engine === "mysql", `mysql failedMigration 异常：${JSON.stringify(mfm)}`);
          assert((await myCount("items")) === 2, `MySQL DML 事务应回滚（items 仍 2 行），实际 ${await myCount("items")}`);
          // MySQL DDL auto-commits: migration with DDL is skipped in dry-run with explicit warning
          fs.unlinkSync(path.join(mdir, "migrations", "002_bad.sql"));
          fs.writeFileSync(path.join(mdir, "migrations", "002_ddl.sql"), "ALTER TABLE items ADD COLUMN extra VARCHAR(32);\nINSERT INTO items (name, note) VALUES ('good', 'g');\n");
          fs.writeFileSync(path.join(mdir, "version.txt"), "2.1.0\n");
          const mp = await cliJson(mdir, ["pack"]);
          assert(mp.code === 0 && mp.data?.ok, `mysql pack 失败：${mp.stderr || mp.stdout}`);
          const mBundleRaw = fs.readFileSync(mp.data.bundlePath, "utf8");
          const mfd = new FormData();
          mfd.append("bundle", new Blob([mBundleRaw], { type: "application/json" }), "bundle.json");
          mfd.append("package", new Blob([fs.readFileSync(mp.data.packagePath)], { type: "application/gzip" }), "pkg.ndpack");
          const mdr = await agentApi("POST", `/apps/${mAppId}/deploy?dryRun=1`, mfd, rtoken);
          assert(mdr.status === 200 && mdr.data.ok === true && mdr.data.status === "dry_run", `mysql deploy dryRun 失败：${mdr.text.slice(0, 400)}`);
          const mRes = mdr.data.migrations.find((m) => m.name === "002_ddl.sql");
          assert(mRes?.status === "not_executed" && mRes?.reason === "mysql_ddl_autocommit", `MySQL DDL dry-run 应跳过并说明：${JSON.stringify(mRes)}`);
          assert(mdr.data.plan?.warnings?.some((w) => w.includes("DDL") && w.includes("隐式提交")), `MySQL dry-run 缺 DDL warning：${JSON.stringify(mdr.data.plan?.warnings)}`);
          assert(Number((await myQuery("SELECT COUNT(1) AS n FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name='items' AND column_name='extra'")).rows[0][0]) === 0, "MySQL DDL dry-run 不应实际执行 DDL");
          // Real apply works (DDL + DML)
          const md3 = await packAndDeploy(mdir);
          assert(md3.deploy.status === "succeeded" && md3.deploy.version >= 2, `mysql v2 失败：${JSON.stringify(md3.deploy).slice(0, 500)}`);
          assert(Number((await myQuery("SELECT COUNT(1) AS n FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name='items' AND column_name='extra'")).rows[0][0]) === 1, "MySQL DDL 应已应用");
          assert((await myCount("items")) === 3, "MySQL items 应 3 行");
          mySummary = "真实 MySQL：002_bad 第 4 行失败且 DML 回滚；含 DDL 的 dry-run 显式跳过（DDL 隐式提交）；DDL+DML 正常应用";
        }
        return "真实 PG：002_bad 第 4 行失败且事务回滚；dry-run DDL 回滚；002_good 应用；recover 恢复库（extra_pg 消失、items=2、代码 v1）；" + mySummary;
      } finally {
        dataDir = prevDataDir;
        deployRoot = prevDeployRoot;
        await stopServer();
        cleanupChildProcesses(rRoot);
        setBase(BASE);
      }
    } finally {
      serverEnvExtra = {};
    }
  });
}

main();
