#!/usr/bin/env node
/**
 * NEBULA Deploy — 数据库能力 v1 验证脚本（托管库 / 外部库 / 每日备份与保留策略）
 *
 * 两种模式：
 *   1) 默认（fake）：NEBULA_DEPLOY_RUNTIME=fake + sqlite fake 数据库驱动，无特权可跑。覆盖：
 *      - 托管库创建（凭据 AES-GCM 加密、随机密码、配额、校验错误）、只读查询（脱敏/LIMIT/写拒绝/元命令拒绝/maxRows/超时）
 *      - 连接测试、启动/停止/重启、overview 统计（表/行数/大小）
 *      - 备份：命名 db-<YYYYMMDD-HHMMSS>.sql.gz、label、gzip sql、manifest.json、列表/汇总/下载
 *      - 恢复：Console confirm:true（自动 pre-restore 安全备份）、Agent 二次确认流程
 *      - 外部库注册（连接串加密 enc:v1、不建 data 卷）、test:true 连通性测试、URL 更新、脱敏查询、手动备份/恢复
 *      - 外部库按 bundle.json databases[].mode=external + externalRef 注入 env/secret（AI 不可读明文，响应/审计/manifest 无凭据）
 *      - manifest.yaml 统一模型（managed + external，仅变量名与无密 endpoint）
 *      - 删除需确认、绑定库 409、保留 deleted-<ts> 或 purge 删除、Agent db_delete 二次确认
 *      - 每日备份维护任务（默认 03:00 可配置）、按库保留天数清理、过期清理告警 + 备份失败告警、告警确认
 *      - 备份列表/保留策略 Console API、设置项（backupSchedule/postgresImage/mysqlImage/externalDailyBackups）
 *   2) 真实模式：NEBULA_DEPLOY_DB_REAL=1 node scripts/verify-deploy-db.mjs
 *      - 启动真实 Docker 托管库 postgres:16 / mysql:8（非 root、数据卷 databases/<db>/data、127.0.0.1 端口、
 *        内存/CPU 限制、健康等待），部署应用迁移写入数据 → 只读查询/脱敏/超时 → 备份(gzip sql) → 恢复 → 启停 → 删除
 *      - 真实外部库（临时 docker 容器 + 本机 psql/mysql 客户端）：注册/测试/overview 表行数大小/只读查询/备份/恢复/删除
 *      - 镜像不可用/拉取失败 → 结构化错误 ND_E_DB_UNAVAILABLE + details.reason=image_unavailable（可配置镜像名）
 *      - 缺少镜像/引擎不可用时跳过并报告
 *
 * 用法：
 *   node scripts/verify-deploy-db.mjs [--skip-build] [--keep-data] [--port 3230] [--bin /tmp/nebula-deploy-db-verify]
 *   NEBULA_DEPLOY_DB_REAL=1 node scripts/verify-deploy-db.mjs [--skip-build]
 */
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";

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
const REAL = process.env.NEBULA_DEPLOY_DB_REAL === "1";
const PORT = Number(opt("--port", process.env.DEPLOY_DB_PORT || (REAL ? 3231 : 3230)));
const BASE = `http://127.0.0.1:${PORT}`;
const BIN = opt("--bin", "/tmp/nebula-deploy-db-verify");
const LOG_PATH = `/tmp/nebula-deploy-db-verify-${REAL ? "real" : "fake"}.log`;

/* ------------------------------ 结果记录 ------------------------------ */
const results = [];
let skipped = [];
function record(name, ok, detail = "") {
  results.push({ name, ok: Boolean(ok), detail });
  console.log(`  ${ok ? "\x1b[32m✔ PASS\x1b[0m" : "\x1b[31m✘ FAIL\x1b[0m"}  ${name}${detail ? ` — ${detail}` : ""}`);
}
function skip(name, reason) {
  skipped.push({ name, reason });
  console.log(`  \x1b[33m- SKIP\x1b[0m  ${name} — ${reason}`);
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
function assert(cond, msg) {
  if (!cond) throw new Error(msg || "断言失败");
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha256 = (data) => crypto.createHash("sha256").update(data).digest("hex");

/* ------------------------------ HTTP ------------------------------ */
async function http(method, p, body, headers = {}, raw = false) {
  const isForm = body instanceof FormData;
  const res = await fetch(BASE + p, {
    method,
    headers: {
      ...(body !== undefined && !isForm && !raw ? { "Content-Type": "application/json" } : {}),
      ...headers,
    },
    body: body === undefined ? undefined : isForm ? body : raw ? body : JSON.stringify(body),
    signal: AbortSignal.timeout(120000),
  });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    /* non-json */
  }
  return { status: res.status, data, text, headers: res.headers };
}
const consoleApi = (method, p, body) => http(method, `/api/plugins/nebula-deploy/api/console${p}`, body);
const agentApi = (method, p, body, token, extra = {}) =>
  http(method, `/api/plugins/nebula-deploy/api/agent${p}`, body, { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...extra });

/* ------------------------------ 进程/命令辅助 ------------------------------ */
function runCmd(cmd, cmdArgs, optsIn = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, cmdArgs, {
      cwd: os.tmpdir(),
      cwd: optsIn.cwd || ROOT,
      env: { ...process.env, ...(optsIn.env || {}) },
      stdio: ["ignore", "pipe", "pipe"],
    });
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

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const p = srv.address().port;
      srv.close(() => resolve(p));
    });
  });
}

/* ------------------------------ 服务管理 ------------------------------ */
let serverProc = null;
let dataDir = null;
let deployRoot = null;
let homeDir = null;
let serverEnvExtra = {};
const tmpDirs = [];
const dockerCleanup = [];
const fakeAppPortMin = String(Number(opt("--app-port-min", REAL ? 24300 : 24200)));
const fakeAppPortMax = String(Number(fakeAppPortMin) + 60);

function spawnServer(portIn = PORT, extraEnv = {}, dataDirIn = null) {
  const logFd = fs.openSync(LOG_PATH, "a");
  const proc = spawn(BIN, ["-port", String(portIn), "-data-dir", dataDirIn || dataDir], {
    cwd: os.tmpdir(),
    env: {
      ...process.env,
      NEBULA_AUTH_DISABLED: "1",
      NEBULA_WEB_DIR: path.join(ROOT, "dist", "web"),
      NEBULA_DEPLOY_RUNTIME: "fake",
      NEBULA_DEPLOY_FAKE: "1",
      NEBULA_DEPLOY_ROOT: deployRoot,
      NEBULA_DEPLOY_SERVER_IP: "203.0.113.10",
      NEBULA_DEPLOY_PORT_MIN: fakeAppPortMin,
      NEBULA_DEPLOY_PORT_MAX: fakeAppPortMax,
      NEBULA_DEPLOY_DB_REAL: REAL ? "1" : "",
      ...serverEnvExtra,
      ...extraEnv,
    },
    stdio: ["ignore", logFd, logFd],
    detached: true,
  });
  proc.on("exit", () => {
    /* noop */
  });
  return proc;
}

async function waitForServer(baseUrl = BASE, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/api/health`, { signal: AbortSignal.timeout(2000) });
      if (res.status === 200) return true;
    } catch {
      /* retry */
    }
    await sleep(250);
  }
  return false;
}

async function stopProc(proc) {
  if (!proc) return;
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
  await sleep(150);
}

/* ------------------------------ CLI 辅助 ------------------------------ */
function cli(cwd, cliArgs, extraEnv = {}) {
  return runCmd(BIN, cliArgs, {
    cwd,
    env: { HOME: homeDir, NEBULA_DEPLOY_PROJECT_DIR: cwd, ...extraEnv },
    timeout: 240000,
  });
}
async function cliJson(cwd, cliArgs, extraEnv = {}) {
  const r = await cli(cwd, [...cliArgs, "--json"], extraEnv);
  let data = null;
  try {
    data = JSON.parse(r.stdout.trim());
  } catch {
    /* ignore */
  }
  return { code: r.code, data, stdout: r.stdout, stderr: r.stderr };
}

/* ------------------------------ 夹具 ------------------------------ */
function makeNodeProject(name, databases, extraEnv = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `nebula-deploy-db-${name}-`));
  tmpDirs.push(dir);
  fs.writeFileSync(
    path.join(dir, "server.js"),
    `const http = require('http');
const crypto = require('crypto');
const port = Number(process.env.PORT || 3000);
http.createServer((req, res) => {
  if (req.url === '/health') {
    res.writeHead(200, {'content-type':'application/json'}); res.end(JSON.stringify({ok:true})); return;
  }
  if (req.url === '/envhash') {
    const v = process.env.EXTERNAL_DATABASE_URL || '';
    res.writeHead(200, {'content-type':'application/json'});
    res.end(JSON.stringify({
      hasExternal: !!v,
      scheme: v ? v.split('://')[0] : null,
      sha256: v ? crypto.createHash('sha256').update(v).digest('hex') : null,
      hasManaged: !!process.env.DATABASE_URL,
      managedScheme: process.env.DATABASE_URL ? process.env.DATABASE_URL.split('://')[0] : null,
    }));
    return;
  }
  res.writeHead(200, {'content-type':'text/plain'}); res.end('db verify app');
}).listen(port, '0.0.0.0', () => console.log('listening on', port));
`,
  );
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name, version: "1.0.0", main: "server.js", scripts: { build: "node -e \"console.log('build ok')\"" } }, null, 2));
  const cfg = {
    app: name, port: 3000, health: { path: "/health", timeoutSec: 12, intervalMs: 200, checks: 2 },
    env: extraEnv,
  };
  if (databases && databases.length) cfg.databases = databases;
  fs.writeFileSync(path.join(dir, "nebula.config.json"), JSON.stringify(cfg, null, 2));
  return dir;
}

function dumpsDirOf(dbName) {
  return path.join(deployRoot, "var", "lib", "nebula", "users", "admin", "databases", dbName, "dumps");
}
function dataDirOf(dbName) {
  return path.join(deployRoot, "var", "lib", "nebula", "users", "admin", "databases", dbName, "data");
}
function dbDirOf(dbName) {
  return path.join(deployRoot, "var", "lib", "nebula", "users", "admin", "databases", dbName);
}

function readHostDB() {
  return new DatabaseSync(path.join(dataDir, "nebula.db"), { readOnly: true });
}

/* ====================================================================== */
/*                                FAKE 套件                                */
/* ====================================================================== */

async function runFakeSuite() {
  let adminToken = "";
  let pgId = "";
  let myId = "";
  let extId = "";
  const extUrl1 = "postgres://extuser:ExtS3cret1pw@127.0.0.1:5432/extdb";
  const extUrl2 = "postgres://extuser:NewS3cret2pw@127.0.0.1:5433/extdb2";
  let backupId = "";
  let cliLoginToken = "";

  await step("启动服务（fake 数据库驱动）与令牌准备", async () => {
    const started = await waitForServer();
    assert(started, "服务启动超时");
    const log = fs.existsSync(LOG_PATH) ? fs.readFileSync(LOG_PATH, "utf8").slice(-1200) : "";
    const tk = await consoleApi("POST", "/tokens", { name: "db-verify", tier: "deployer", apps: ["*"], expiresInDays: 90 });
    assert(tk.status === 201 && tk.data?.token?.startsWith("ndt_"), `创建令牌失败：${tk.text.slice(0, 200)}`);
    adminToken = tk.data.token;
    cliLoginToken = adminToken;
    // 确认 DB 为 fake 驱动
    const health = await consoleApi("GET", "/health");
    assert(health.status === 200 && health.data?.ok, "health 异常");
    return `server=${BASE} runtime=${health.data?.runtimeBackend} ${log.includes("error") ? "" : ""}`.trim();
  });

  await step("托管库创建：随机强密码 AES-GCM 存储、配额、校验错误、密码不可见", async () => {
    const r = await consoleApi("POST", "/databases", { name: "dbv-pg", engine: "postgres" });
    assert(r.status === 201 && r.data?.database?.id?.startsWith("db_"), `创建 pg 失败：${r.text.slice(0, 240)}`);
    pgId = r.data.database.id;
    assert(r.data.database.mode === "managed" && r.data.database.status === "running", `字段异常：${JSON.stringify(r.data.database)}`);
    assert(r.data.database.quotaMb === 1024, `默认配额应为 1024：${r.data.database.quotaMb}`);
    assert(!r.text.includes("enc:v1") && !/password/i.test(JSON.stringify(Object.keys(r.data.database))), "响应不应包含加密凭据或密码字段");
    const r2 = await consoleApi("POST", "/databases", { name: "dbv-my", engine: "mysql", quotaMb: 512 });
    assert(r2.status === 201 && r2.data.database.quotaMb === 512, `创建 mysql 失败：${r2.text.slice(0, 200)}`);
    myId = r2.data.database.id;
    assert(r2.data.database.engine === "mysql" && r2.data.database.mode === "managed", "mysql 字段异常");
    const dup = await consoleApi("POST", "/databases", { name: "dbv-pg", engine: "postgres" });
    assert(dup.status === 409 && dup.data?.code === "ND_E_DB_NAME_TAKEN", `重复名称应 409：${dup.status} ${dup.text.slice(0, 120)}`);
    const badName = await consoleApi("POST", "/databases", { name: "Bad_Name!", engine: "postgres" });
    assert(badName.status === 400 && badName.data?.code === "ND_E_VALIDATION", "非法名称应 400");
    const badEngine = await consoleApi("POST", "/databases", { name: "dbv-x1", engine: "oracle" });
    assert(badEngine.status === 400 && badEngine.data?.code === "ND_E_VALIDATION", "非法引擎应 400");
    const badQuota = await consoleApi("POST", "/databases", { name: "dbv-x2", engine: "postgres", quotaMb: 100 });
    assert(badQuota.status === 400 && badQuota.data?.code === "ND_E_VALIDATION", "过小配额应 400");
    const badVer = await consoleApi("POST", "/databases", { name: "dbv-x3", engine: "postgres", version: "15" });
    assert(badVer.status === 400 && badVer.data?.code === "ND_E_VALIDATION", "不支持的版本应 400");
    const db = readHostDB();
    const row = db.prepare("SELECT * FROM nd_databases WHERE id=?").get(pgId);
    db.close();
    assert(row && row.password_enc.startsWith("enc:v1:"), "密码应 AES-GCM 加密存储（enc:v1:）");
    assert(row.container === "nebula-db-admin-dbv-pg", `容器名异常：${row.container}`);
    const encParts = row.password_enc.split(":");
    assert(encParts.length === 5 && encParts[2].length >= 12 && encParts[4].length > 16, `密文结构异常：${row.password_enc.slice(0, 40)}…`);
    assert(row.port >= Number(fakeAppPortMin) && row.port < Number(fakeAppPortMax), `端口应在池内：${row.port}`);
    assert(row.username && row.username.length > 0 && row.db_name && row.db_name.length > 0, "用户名/库名缺失");
    return `pg=${pgId}（port=${row.port}，container=${row.container}，password_enc=enc:v1:…）；mysql=${myId}（quota=512）`;
  });

  await step("只读查询：敏感列/敏感值脱敏、LIMIT、maxRows、拒绝写/DDL/多语句/元命令、超时", async () => {
    // 直接向 fake sqlite 存储写入测试表
    const store = path.join(dataDirOf("dbv-pg"), "store.sqlite");
    const sdb = new DatabaseSync(store);
    sdb.exec(`CREATE TABLE items(id INTEGER PRIMARY KEY, name TEXT, email TEXT, password_hash TEXT, secret_token TEXT, note TEXT)`);
    sdb.exec(`INSERT INTO items VALUES (1,'alice','a@example.com','$2b$10$abcdefghijklmnopqrstuv','tok_abcdef123456','first')`);
    sdb.exec(`INSERT INTO items VALUES (2,'bob','b@example.com','enc:v1:AAA:BBB:CCC','plain','second')`);
    sdb.exec(`INSERT INTO items VALUES (3,'carol','c@example.com','argon2id$xyz','plain2','third')`);
    sdb.close();
    const q = await consoleApi("POST", `/databases/${pgId}/query`, { sql: "SELECT id, name, password_hash, secret_token, note FROM items ORDER BY id" });
    assert(q.status === 200 && q.data.rowCount === 3, `查询失败：${q.text.slice(0, 240)}`);
    assert(q.data.rows.every((r) => r[2] === "***" && r[3] === "***"), `敏感列应脱敏：${JSON.stringify(q.data.rows)}`);
    assert(q.data.redactedColumns.includes("password_hash") && q.data.redactedColumns.includes("secret_token"), "redactedColumns 缺失");
    assert(q.data.limitApplied === 100 && q.data.timeoutMs === 3000, `limit/timeout 默认值异常：${JSON.stringify({ l: q.data.limitApplied, t: q.data.timeoutMs })}`);
    const ql = await consoleApi("POST", `/databases/${pgId}/query`, { sql: "SELECT id, name FROM items ORDER BY id", limit: 1 });
    assert(ql.status === 200 && ql.data.rowCount === 1 && ql.data.truncated === true, `LIMIT 生效异常：${JSON.stringify(ql.data).slice(0, 200)}`);
    const qa = await agentApi("POST", `/databases/${pgId}/query`, { sql: "SELECT id, name FROM items ORDER BY id", maxRows: 2 }, adminToken);
    assert(qa.status === 200 && qa.data.rowCount === 2 && qa.data.truncated === true, `maxRows 异常：${qa.text.slice(0, 200)}`);
    // 敏感值模式：即使列名不敏感，值形似哈希/enc:v1 也应脱敏
    const qv = await consoleApi("POST", `/databases/${pgId}/query`, { sql: "SELECT name, password_hash AS val FROM items WHERE id=1" });
    assert(qv.status === 200 && qv.data.rows[0][1] === "***", `敏感值应脱敏：${JSON.stringify(qv.data.rows)}`);
    for (const sql of ["DELETE FROM items", "UPDATE items SET name='x'", "INSERT INTO items (name) VALUES ('z')", "DROP TABLE items", "CREATE TABLE x(a int)", "SELECT 1; DELETE FROM items", "PRAGMA table_info(items)", "SET query_only=OFF"]) {
      const r = await consoleApi("POST", `/databases/${pgId}/query`, { sql });
      assert(r.status === 400 || r.status === 403, `应拒绝 ${sql}：${r.status} ${r.text.slice(0, 120)}`);
      assert(["ND_E_FORBIDDEN", "ND_E_VALIDATION"].includes(r.data?.code), `错误码异常（${sql}）：${r.text.slice(0, 120)}`);
    }
    const meta = await consoleApi("POST", `/databases/${pgId}/query`, { sql: "\\! ls" });
    assert(meta.status === 403 && meta.data?.code === "ND_E_FORBIDDEN", "元命令应 403");
    // 超时（sqlite 递归大查询 + 小 timeout）
    const tq = await consoleApi("POST", `/databases/${pgId}/query`, { sql: "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM c WHERE x < 50000000) SELECT COUNT(*) AS n FROM c", timeoutMs: 150 });
    assert(tq.status === 408 && /超时/.test(tq.data?.error || ""), `超时应返回 408：${tq.status} ${tq.text.slice(0, 180)}`);
    return "脱敏/limit/maxRows/写拒绝/元命令拒绝/超时 全部通过";
  });

  await step("连接测试、启停/重启、overview 统计（表/行数/大小）与配额更新", async () => {
    const t = await consoleApi("POST", `/databases/${pgId}/test`, {});
    assert(t.status === 200 && t.data?.ok === true && t.data.test?.ok === true, `连接测试失败：${t.text.slice(0, 200)}`);
    assert(typeof t.data.test.latencyMs === "number" && t.data.test.engine === "postgres", `测试响应异常：${JSON.stringify(t.data.test)}`);
    const st = await consoleApi("POST", `/databases/${pgId}/stop`, {});
    assert(st.status === 200 && st.data?.status === "stopped" && st.data.database.status === "stopped", `停止失败：${st.text.slice(0, 200)}`);
    const go = await consoleApi("POST", `/databases/${pgId}/start`, {});
    assert(go.status === 200 && go.data?.status === "running", `启动失败：${go.text.slice(0, 200)}`);
    const rs = await consoleApi("POST", `/databases/${pgId}/restart`, {});
    assert(rs.status === 200 && rs.data?.database?.status === "running", `重启失败：${rs.text.slice(0, 200)}`);
    const ov = await consoleApi("GET", `/databases/${pgId}/overview`);
    assert(ov.status === 200 && ov.data?.database?.id === pgId, `overview 失败：${ov.text.slice(0, 200)}`);
    assert(ov.data.stats && ov.data.stats.tableCount === 1 && ov.data.stats.rowCount === 3, `统计异常：${JSON.stringify(ov.data.stats)}`);
    assert(ov.data.stats.tables[0].name === "items" && ov.data.stats.tables[0].rowCount === 3, `表统计异常：${JSON.stringify(ov.data.stats.tables)}`);
    assert(ov.data.stats.databaseSizeBytes > 0, "数据库大小应 > 0");
    assert(!/extuser|ExtS3cret/.test(ov.text), "overview 不应含凭据");
    const list = await consoleApi("GET", "/databases");
    const row = list.data.items.find((d) => d.id === pgId);
    assert(row && row.tables === 1 && row.rows === 3 && row.stats, `列表应含 stats：${JSON.stringify(row)?.slice(0, 240)}`);
    const patch = await consoleApi("PATCH", `/databases/${pgId}`, { quotaMb: 2048 });
    assert(patch.status === 200 && patch.data.database.quotaMb === 2048, `配额更新失败：${patch.text.slice(0, 200)}`);
    const bad = await consoleApi("PATCH", `/databases/${pgId}`, { quotaMb: 1 });
    assert(bad.status === 400 && bad.data?.code === "ND_E_VALIDATION", "非法配额应 400");
    return `test latency=${t.data.test.latencyMs}ms；tables=1 rows=3 size=${ov.data.stats.databaseSizeBytes}B；quota=2048`;
  });

  await step("备份：命名 db-<YYYYMMDD-HHMMSS>.sql.gz、label、gzip SQL、manifest.json、列表/汇总/下载", async () => {
    const bk = await consoleApi("POST", `/databases/${pgId}/backup`, { label: "before-change" });
    assert(bk.status === 200 && bk.data?.backup?.id?.startsWith("bkp_"), `备份失败：${bk.text.slice(0, 240)}`);
    const b = bk.data.backup;
    backupId = b.id;
    assert(/^dbv-pg-\d{8}-\d{6}\.sql\.gz$/.test(b.file), `备份文件名异常：${b.file}`);
    assert(b.kind === "manual" && b.status === "done" && b.label === "before-change", `备份元数据异常：${JSON.stringify(b)}`);
    assert(b.sizeBytes > 0 && /^[0-9a-f]{64}$/.test(b.sha256), "size/sha256 异常");
    const full = path.join(dumpsDirOf("dbv-pg"), b.file);
    assert(fs.existsSync(full), `备份文件不存在：${full}`);
    assert((fs.statSync(full).mode & 0o777) === 0o600, "备份文件应为 0600");
    const raw = zlib.gunzipSync(fs.readFileSync(full)).toString("utf8");
    assert(/CREATE TABLE items/.test(raw) && /INSERT INTO "items" VALUES\(1,'alice'/.test(raw), `gzip sql 内容异常：${raw.slice(0, 200)}`);
    assert(sha256(fs.readFileSync(full)) === b.sha256, "sha256 不一致");
    // manifest.json
    const manifestPath = path.join(dumpsDirOf("dbv-pg"), "manifest.json");
    assert(fs.existsSync(manifestPath), "缺少 dumps/manifest.json");
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    assert(manifest.dbId === pgId && manifest.retentionDays === 7, `manifest 字段异常：${JSON.stringify(manifest).slice(0, 200)}`);
    const item = manifest.backups.find((x) => x.id === b.id);
    assert(item && item.file === b.file && item.label === "before-change" && item.sha256 === b.sha256 && /^\d{4}-\d{2}-\d{2}T/.test(item.expiresAt), `manifest 备份项异常：${JSON.stringify(item)}`);
    // list + all backups summary
    const lb = await consoleApi("GET", `/databases/${pgId}/backups`);
    assert(lb.status === 200 && lb.data.items.some((x) => x.id === b.id && x.label === "before-change"), `备份列表异常：${lb.text.slice(0, 200)}`);
    const all = await consoleApi("GET", `/backups?dbId=${pgId}`);
    assert(all.status === 200 && all.data.summary.total === 1 && all.data.summary.done === 1, `备份汇总异常：${all.text.slice(0, 240)}`);
    const ai = all.data.items[0];
    assert(ai.dbName === "dbv-pg" && ai.engine === "postgres" && ai.mode === "managed" && ai.expiresAt && ai.expired === false && ai.retentionDays === 7, `汇总项异常：${JSON.stringify(ai)}`);
    assert(all.data.policy && all.data.policy.schedule === "03:00", "汇总应包含策略");
    // download
    const dl = await http("GET", `/api/plugins/nebula-deploy/api/console/databases/${pgId}/dumps/${b.id}/download`);
    assert(dl.status === 200, `下载失败：${dl.status} ${dl.text.slice(0, 120)}`);
    const fileBuf = fs.readFileSync(full);
    assert(dl.text.length > 0, "下载内容为空");
    const dlBuf = Buffer.from(await (await fetch(`${BASE}/api/plugins/nebula-deploy/api/console/databases/${pgId}/dumps/${b.id}/download`)).arrayBuffer());
    assert(sha256(dlBuf) === sha256(fileBuf), "下载内容与备份文件不一致");
    const dlBad = await consoleApi("GET", `/databases/${pgId}/dumps/bkp_0000000000000000/download`);
    assert(dlBad.status === 404 && dlBad.data?.code === "ND_E_BACKUP_NOT_FOUND", "不存在的备份下载应 404");
    return `backup=${b.id} file=${b.file} size=${b.sizeBytes}B manifest=ok download=ok`;
  });

  await step("恢复：Console confirm:true（自动 pre-restore 安全备份）与 Agent 二次确认流程", async () => {
    const store = path.join(dataDirOf("dbv-pg"), "store.sqlite");
    let sdb = new DatabaseSync(store);
    sdb.exec("DELETE FROM items; INSERT INTO items VALUES (9,'zoe','z@example.com','x','y','changed');");
    sdb.close();
    const r = await consoleApi("POST", `/databases/${pgId}/restore`, { backupId, confirm: true });
    assert(r.status === 200 && r.data?.restored === true, `Console 恢复失败：${r.text.slice(0, 240)}`);
    const q1 = await consoleApi("POST", `/databases/${pgId}/query`, { sql: "SELECT COUNT(1) AS n FROM items" });
    assert(Number(q1.data.rows[0][0]) === 3, `恢复后行数应回到 3：${q1.text.slice(0, 200)}`);
    const lb = await consoleApi("GET", `/databases/${pgId}/backups`);
    assert(lb.data.items.some((x) => x.kind === "pre-restore"), "恢复前应自动创建 pre-restore 安全备份");
    // no confirm -> 400
    const nc = await consoleApi("POST", `/databases/${pgId}/restore`, { backupId, confirm: false });
    assert(nc.status === 400 && nc.data?.code === "ND_E_VALIDATION", `缺少 confirm 应 400：${nc.status}`);
    // change again then Agent restore (pending + second confirm)
    sdb = new DatabaseSync(store);
    sdb.exec("INSERT INTO items VALUES (10,'yan','y@example.com','x','y','extra');");
    sdb.close();
    const rr = await agentApi("POST", `/databases/${pgId}/restore`, { backupId }, adminToken);
    assert(rr.status === 200 && rr.data?.status === "pending" && rr.data?.confirmation?.requiresSecond === true, `Agent 恢复应 pending+二次确认：${rr.text.slice(0, 240)}`);
    const cfmId = rr.data.confirmation.id;
    const noSecond = await consoleApi("POST", `/confirmations/${cfmId}/approve`, {});
    assert(noSecond.status === 400 && noSecond.data?.code === "ND_E_SECOND_CONFIRM_REQUIRED", "缺少二次确认应 400");
    const ok = await consoleApi("POST", `/confirmations/${cfmId}/approve`, { secondConfirm: true });
    assert(ok.status === 200 && ok.data?.confirmation?.status === "executed", `二次确认恢复失败：${ok.text.slice(0, 300)}`);
    const q2 = await consoleApi("POST", `/databases/${pgId}/query`, { sql: "SELECT COUNT(1) AS n FROM items" });
    assert(Number(q2.data.rows[0][0]) === 3, `Agent 恢复后行数应为 3：${JSON.stringify(q2.data.rows)}`);
    const badBk = await agentApi("POST", `/databases/${pgId}/restore`, { backupId: "bkp_ffffffffffffffff" }, adminToken);
    assert(badBk.status === 404 && badBk.data?.code === "ND_E_BACKUP_NOT_FOUND", "不存在备份应 404");
    return "Console 恢复 + pre-restore 备份；Agent pending → 二次确认 → executed";
  });

  await step("外部库注册：连接串 AES-GCM 加密、不建 data 卷、连通性测试、URL 更新与校验", async () => {
    const r = await consoleApi("POST", "/databases/external", { name: "dbv-ext", engine: "postgres", url: extUrl1, test: true });
    assert(r.status === 201 && r.data?.database?.id?.startsWith("db_"), `注册外部库失败：${r.text.slice(0, 240)}`);
    extId = r.data.database.id;
    assert(r.data.database.mode === "external" && r.data.database.external === true && r.data.endpoint === "127.0.0.1:5432/extdb", `外部库视图异常：${JSON.stringify(r.data)}`);
    assert(r.data.test?.ok === true && r.data.test.mode === "external", `test:true 结果异常：${JSON.stringify(r.data.test)}`);
    assert(!r.text.includes("ExtS3cret1pw") && !r.text.includes(extUrl1), "响应不应包含连接串/密码明文");
    const db = readHostDB();
    const row = db.prepare("SELECT * FROM nd_databases WHERE id=?").get(extId);
    db.close();
    assert(row && row.external_url_enc.startsWith("enc:v1:") && row.password_enc === "", "连接串应仅以 enc:v1: 加密存储");
    assert(row.container === "" && row.port === 0, "外部库不应分配容器/端口");
    assert(row.db_name === "extdb" && row.username === "extuser", `外部库元数据投影异常：${row.db_name}/${row.username}`);
    const rawDb = fs.readFileSync(path.join(dataDir, "nebula.db"));
    assert(!rawDb.includes(Buffer.from("ExtS3cret1pw")), "宿主数据库文件中不应出现连接串明文");
    assert(!fs.existsSync(dataDirOf("dbv-ext")), "外部库不应创建 data 数据卷目录");
    // 校验错误
    const mismatch = await consoleApi("POST", "/databases/external", { name: "dbv-ext-bad", engine: "mysql", url: extUrl1 });
    assert(mismatch.status === 400 && mismatch.data?.code === "ND_E_VALIDATION", `协议与引擎不匹配应 400：${mismatch.status} ${mismatch.text.slice(0, 140)}`);
    const nodb = await consoleApi("POST", "/databases/external", { name: "dbv-ext-bad", engine: "postgres", url: "postgres://u:p@127.0.0.1:5432" });
    assert(nodb.status === 400 && nodb.data?.code === "ND_E_VALIDATION", "缺少库名应 400");
    const dup = await consoleApi("POST", "/databases/external", { name: "dbv-ext", engine: "postgres", url: extUrl1 });
    assert(dup.status === 409 && dup.data?.code === "ND_E_DB_NAME_TAKEN", "重名应 409");
    // 测试未保存连接串
    const tnew = await consoleApi("POST", "/databases/test", { engine: "postgres", url: extUrl1 });
    assert(tnew.status === 200 && tnew.data?.ok === true && tnew.data.endpoint === "127.0.0.1:5432/extdb", `测试接口失败：${tnew.text.slice(0, 200)}`);
    assert(!tnew.text.includes("ExtS3cret1pw"), "测试响应不应回显连接串");
    const tbad = await consoleApi("POST", "/databases/test", { engine: "postgres", url: "not-a-url" });
    assert(tbad.status === 400 && tbad.data?.code === "ND_E_VALIDATION", "非法连接串测试应 400");
    const te = await consoleApi("POST", `/databases/${extId}/test`, {});
    assert(te.status === 200 && te.data?.test?.mode === "external", `外部库测试失败：${te.text.slice(0, 200)}`);
    // 更新连接串（test:true）
    const upd = await consoleApi("PATCH", `/databases/${extId}`, { url: extUrl2, test: true });
    assert(upd.status === 200 && upd.data.changed.includes("url"), `更新连接串失败：${upd.text.slice(0, 240)}`);
    const db2 = readHostDB();
    const row2 = db2.prepare("SELECT external_url_enc FROM nd_databases WHERE id=?").get(extId);
    db2.close();
    assert(row2.external_url_enc.startsWith("enc:v1:") && row2.external_url_enc !== row.external_url_enc, "连接串密文应已更新");
    const rawDb2 = fs.readFileSync(path.join(dataDir, "nebula.db"));
    assert(!rawDb2.includes(Buffer.from("NewS3cret2pw")), "更新后的连接串明文不应落库");
    assert(!fs.existsSync(dataDirOf("dbv-ext")), "更新外部库不应创建 data 目录");
    const updBad = await consoleApi("PATCH", `/databases/${extId}`, { url: "mysql://root:p@127.0.0.1:3306/x" });
    assert(updBad.status === 400 && updBad.data?.code === "ND_E_VALIDATION", "更新时协议不匹配应 400");
    const updManaged = await consoleApi("PATCH", `/databases/${pgId}`, { url: extUrl2 });
    assert(updManaged.status === 400 && updManaged.data?.code === "ND_E_VALIDATION", "托管库不应允许更新连接串");
    // 外部库只读查询 / 概览 / 启停拒绝
    const q = await consoleApi("POST", `/databases/${extId}/query`, { sql: "SELECT 1 AS ok, 'abc' AS password" });
    assert(q.status === 200 && q.data.rowCount === 1 && q.data.rows[0][1] === "***" && q.data.redactedColumns.includes("password"), `外部库查询/脱敏异常：${q.text.slice(0, 200)}`);
    const stopExt = await consoleApi("POST", `/databases/${extId}/stop`, {});
    assert(stopExt.status === 400 && stopExt.data?.code === "ND_E_VALIDATION", "外部库不支持 start/stop，应 400");
    const ovExt = await consoleApi("GET", `/databases/${extId}/overview`);
    assert(ovExt.status === 200 && ovExt.data.endpoint === "127.0.0.1:5433/extdb2" && ovExt.data.stats, `外部库 overview 异常：${ovExt.text.slice(0, 200)}`);
    assert(!ovExt.text.includes("NewS3cret2pw"), "overview 不应包含连接串");
    // 外部库手动备份（fake）：仅 dumps 目录，不建 data 卷
    const bext = await consoleApi("POST", `/databases/${extId}/backup`, { label: "ext-manual" });
    assert(bext.status === 200 && bext.data.backup.kind === "manual", `外部库手动备份失败：${bext.text.slice(0, 240)}`);
    assert(fs.existsSync(dumpsDirOf("dbv-ext")) && !fs.existsSync(dataDirOf("dbv-ext")), "外部库备份应只写 dumps 目录，不建 data 卷");
    const rext = await consoleApi("POST", `/databases/${extId}/restore`, { backupId: bext.data.backup.id, confirm: true });
    assert(rext.status === 200 && rext.data.restored === true, `外部库恢复失败：${rext.text.slice(0, 240)}`);
    return `ext=${extId} encrypted=enc:v1: no-volume=ok test=ok update=ok backup/restore=ok`;
  });

  await step("外部库注入 env/secret（bundle externalRef）；托管+外部统一 manifest 模型（无明文凭据）", async () => {
    const expectedHash = sha256(extUrl2);
    const dir = makeNodeProject(
      "dbv-extapp",
      [
        { key: "main", engine: "postgres", mode: "managed", env: { url: "DATABASE_URL" } },
        { key: "ext", engine: "postgres", mode: "external", externalRef: "dbv-ext", env: { url: "EXTERNAL_DATABASE_URL" } },
      ],
      { EXPECT_HASH_IS_NOT_SECRET: expectedHash },
    );
    const login = await cliJson(dir, ["login", "--server", BASE, "--token", cliLoginToken]);
    assert(login.code === 0, `login 失败：${login.stderr.slice(0, 200)}`);
    const p = await cliJson(dir, ["pack"]);
    assert(p.code === 0 && p.data?.ok, `pack 失败：${(p.stderr || p.stdout).slice(0, 600)}`);
    const d = await cliJson(dir, ["deploy"]);
    assert(d.code === 0 && d.data?.status === "succeeded", `deploy 失败：${(d.stdout || d.stderr).slice(0, 700)}`);
    const appId = d.data.appId;
    const st = await agentApi("GET", `/apps/${appId}/status`, undefined, adminToken);
    assert(st.status === 200 && st.data.databases.length === 2, `status 数据库绑定异常：${st.text.slice(0, 300)}`);
    const appPort = st.data.app.port;
    const env = await fetch(`http://127.0.0.1:${appPort}/envhash`).then((r) => r.json());
    assert(env.hasExternal === true && env.scheme === "postgres", `外部库连接串应注入 EXTERNAL_DATABASE_URL：${JSON.stringify(env)}`);
    assert(env.sha256 === expectedHash, `注入的外部连接串与解密值不一致：${JSON.stringify(env)}`);
    assert(env.hasManaged === true && env.managedScheme === "postgres", `托管库应注入 DATABASE_URL：${JSON.stringify(env)}`);
    // 响应/详情/审计不应出现外部连接串明文
    const detail = await consoleApi("GET", `/apps/${appId}`);
    assert(detail.status === 200 && detail.data.manifest, "应用详情应含 manifest");
    const allText = JSON.stringify(st.data) + JSON.stringify(detail.data) + JSON.stringify((await consoleApi("GET", "/overview")).data);
    assert(!allText.includes("NewS3cret2pw") && !allText.includes("ExtS3cret1pw") && !allText.includes(extUrl2), "响应中不应出现外部连接串明文");
    // manifest.yaml 文件与 API 一致，统一模型
    const mfPath = path.join(deployRoot, "var", "lib", "nebula", "users", "admin", "apps", "dbv-extapp", "manifest.yaml");
    assert(fs.existsSync(mfPath), "缺少 manifest.yaml 文件");
    const mf = fs.readFileSync(mfPath, "utf8");
    for (const needle of ['mode: "managed"', 'mode: "external"', 'key: "main"', 'key: "ext"', 'url: "DATABASE_URL"', 'url: "EXTERNAL_DATABASE_URL"', 'name: "dbv-ext"', "volume: false", 'dbId: "db_']) {
      assert(mf.includes(needle), `manifest.yaml 缺少 ${needle}：\n${mf.slice(0, 600)}`);
    }
    assert(detail.data.manifest === mf, "应用详情 manifest 应与 manifest.yaml 一致");
    assert(!mf.includes("NewS3cret2pw") && !mf.includes("extuser") && !mf.includes(extUrl2), "manifest 不应包含凭据/连接串");
    // 外部库 scope 校验：token 无权限 app 时不可查询该 app 绑定库?（外部库未绑定到 token 受限场景，略）
    // 记录 appId 供后续保留 deleted 测试使用
    globalThis.__extAppId = appId;
    globalThis.__extAppPort = appPort;
    return `app=${appId} 注入 EXTERNAL_DATABASE_URL（sha256 匹配）＋ DATABASE_URL；manifest 统一 managed/external 且无明文`;
  });

  await step("删除库需确认：无 confirm 400、绑定库 409、保留 deleted-<ts> 或 purge、Agent db_delete 二次确认", async () => {
    // 依赖 dbv-extapp-main（被应用绑定）
    const dbs = await consoleApi("GET", "/databases");
    const bound = dbs.data.items.find((x) => x.name === "dbv-extapp-main");
    assert(bound, "应存在应用自动创建的托管库 dbv-extapp-main");
    const noConfirm = await consoleApi("DELETE", `/databases/${bound.id}`, {});
    assert(noConfirm.status === 400 && noConfirm.data?.code === "ND_E_VALIDATION", `缺少 confirm 应 400：${noConfirm.status} ${noConfirm.text.slice(0, 120)}`);
    const inUse = await consoleApi("DELETE", `/databases/${bound.id}`, { confirm: true });
    assert(inUse.status === 409 && inUse.data?.code === "ND_E_DB_IN_USE", `绑定库删除应 409：${inUse.status} ${inUse.text.slice(0, 140)}`);
    // 强制删除但保留数据：移动到 deleted-<ts>
    const forced = await consoleApi("DELETE", `/databases/${bound.id}`, { confirm: true, force: true, purge: false });
    assert(forced.status === 200 && forced.data?.deleted === true, `强制删除失败：${forced.text.slice(0, 200)}`);
    const bdir = dbDirOf("dbv-extapp-main");
    const deletedDirs = fs.existsSync(bdir) ? fs.readdirSync(bdir).filter((n) => n.startsWith("deleted-")) : [];
    assert(deletedDirs.length === 1, `应保留 deleted-<ts> 目录：${deletedDirs.join(",")}`);
    assert(fs.existsSync(path.join(bdir, deletedDirs[0], "data")), "deleted 目录应包含 data");
    // 新建库 purge 删除
    const cre = await consoleApi("POST", "/databases", { name: "dbv-del", engine: "postgres" });
    assert(cre.status === 201, "创建删除测试库失败");
    const delId = cre.data.database.id;
    assert(fs.existsSync(dbDirOf("dbv-del")), "创建后应有数据目录");
    const purged = await consoleApi("DELETE", `/databases/${delId}`, { confirm: true, purge: true });
    assert(purged.status === 200 && purged.data.deleted === true, `purge 删除失败：${purged.text.slice(0, 200)}`);
    assert(!fs.existsSync(dbDirOf("dbv-del")), "purge 后应彻底删除目录");
    // Agent db_delete：extId 仍被应用绑定 → 拒绝（ND_E_DB_IN_USE）
    const adBound = await agentApi("POST", `/databases/${extId}/delete`, { purge: false }, adminToken);
    assert(adBound.status === 409 && adBound.data?.code === "ND_E_DB_IN_USE", `Agent 删除被绑定外部库应 409：${adBound.status} ${adBound.text.slice(0, 160)}`);
    // 未绑定的外部库：pending requiresSecond → 二次确认执行
    const extDel = await consoleApi("POST", "/databases/external", { name: "dbv-extdel", engine: "postgres", url: "postgres://u:DelS3cret@127.0.0.1:5432/deldb" });
    assert(extDel.status === 201, `创建待删外部库失败：${extDel.text.slice(0, 200)}`);
    const extDelId = extDel.data.database.id;
    const ad = await agentApi("POST", `/databases/${extDelId}/delete`, { purge: false }, adminToken);
    assert(ad.status === 200 && ad.data?.status === "pending" && ad.data?.confirmation?.requiresSecond === true, `Agent db_delete 应 pending+二次确认：${ad.text.slice(0, 240)}`);
    const cfmId = ad.data.confirmation.id;
    const noSecond = await consoleApi("POST", `/confirmations/${cfmId}/approve`, {});
    assert(noSecond.status === 400 && noSecond.data?.code === "ND_E_SECOND_CONFIRM_REQUIRED", "db_delete 缺少二次确认应 400");
    const ok = await consoleApi("POST", `/confirmations/${cfmId}/approve`, { secondConfirm: true });
    assert(ok.status === 200 && ok.data?.confirmation?.status === "executed", `db_delete 执行失败：${ok.text.slice(0, 300)}`);
    // 外部库删除后：记录 deleted，无 data 目录，dumps 保留（purge=false）
    const db = readHostDB();
    const row = db.prepare("SELECT status, deleted_at FROM nd_databases WHERE id=?").get(extDelId);
    db.close();
    assert(row && row.status === "deleted" && row.deleted_at, "外部库应标记 deleted");
    assert(!fs.existsSync(dataDirOf("dbv-extdel")), "外部库删除不应建 data 卷");
    // Console 删除外部库（第二个）确认
    const ext2 = await consoleApi("POST", "/databases/external", { name: "dbv-ext2", engine: "mysql", url: "mysql://u:PassW0rd!@127.0.0.1:3306/shop" });
    assert(ext2.status === 201, `创建外部库2失败：${ext2.text.slice(0, 200)}`);
    const delExt2 = await consoleApi("DELETE", `/databases/${ext2.data.database.id}`, { confirm: true, purge: false });
    assert(delExt2.status === 200 && !fs.existsSync(dataDirOf("dbv-ext2")), "Console 删除外部库失败或建了 data 目录");
    return "confirm 400 / 绑定 409 / deleted-<ts> 保留 / purge 删除 / Agent db_delete 二次确认 通过";
  });

  await step("每日备份与保留策略：策略 API、维护任务触发、按库保留天数清理、告警事件、失败告警", async () => {
    // 初始策略
    const pol0 = await consoleApi("GET", "/backup-policy");
    assert(pol0.status === 200 && pol0.data.schedule === "03:00" && pol0.data.retentionDays === 7 && pol0.data.externalDailyBackups === false, `默认策略异常：${pol0.text.slice(0, 300)}`);
    const pd = pol0.data.perDatabase;
    assert(Array.isArray(pd) && pd.some((x) => x.dbId === pgId && x.effectiveRetentionDays === 7 && x.effectiveDailyEnabled === true), "perDatabase 缺失 pg 策略");
    // 非法策略
    for (const body of [{ schedule: "25:00" }, { retentionDays: 0 }, { retentionDays: 400 }, { perDatabase: { [myId]: { retentionDays: 999 } } }, { perDatabase: { db_0000000000000000: { retentionDays: 3 } } }]) {
      const bad = await consoleApi("PATCH", "/backup-policy", body);
      assert(bad.status === 400 || bad.status === 404, `非法策略应 400/404：${JSON.stringify(body)} → ${bad.status} ${bad.text.slice(0, 120)}`);
    }
    // 更新策略：schedule 04:30，全局 5 天，dbv-my 2 天，dbv-pg 关闭每日备份
    const upd = await consoleApi("PATCH", "/backup-policy", { schedule: "04:30", retentionDays: 5, perDatabase: { [myId]: { retentionDays: 2 }, [pgId]: { dailyEnabled: false } } });
    assert(upd.status === 200 && upd.data?.ok, `更新策略失败：${upd.text.slice(0, 300)}`);
    const pol1 = await consoleApi("GET", "/backup-policy");
    assert(pol1.data.schedule === "04:30" && pol1.data.retentionDays === 5, `策略未生效：${JSON.stringify({ s: pol1.data.schedule, r: pol1.data.retentionDays })}`);
    const pmy = pol1.data.perDatabase.find((x) => x.dbId === myId);
    const ppg = pol1.data.perDatabase.find((x) => x.dbId === pgId);
    assert(pmy.effectiveRetentionDays === 2 && pmy.retentionDays === 2, `dbv-my 保留天数应为 2：${JSON.stringify(pmy)}`);
    assert(ppg.effectiveDailyEnabled === false && ppg.dailyEnabled === false, `dbv-pg 每日备份应关闭：${JSON.stringify(ppg)}`);
    assert(pol1.data.perDatabase.find((x) => x.dbId === extId)?.effectiveDailyEnabled === false || !pol1.data.perDatabase.find((x) => x.dbId === extId), "外部库默认不应每日备份");
    // 额外创建一个托管库用于验证每日备份成功创建
    const dailyDb = await consoleApi("POST", "/databases", { name: "dbv-daily", engine: "postgres" });
    assert(dailyDb.status === 201, "创建 dbv-daily 失败");
    // 触发每日备份（force，跳过当日去重）——外部库默认跳过
    const run1 = await consoleApi("POST", "/maintenance/run", { tasks: ["daily_backups"], force: true });
    assert(run1.status === 200 && run1.data?.ok, `维护任务失败：${run1.text.slice(0, 300)}`);
    const r1 = run1.data.results.daily_backups;
    assert(r1.failed === 0, `每日备份不应有失败：${JSON.stringify(r1)}`);
    assert(r1.created >= 2 && r1.skipped >= 1, `每日备份计数异常：${JSON.stringify(r1)}`);
    const dailyDbBackups = await consoleApi("GET", `/databases/${dailyDb.data.database.id}/backups`);
    assert(dailyDbBackups.data.items.some((x) => x.kind === "daily" && x.status === "done"), "dbv-daily 应生成 daily 备份");
    const myBackups = await consoleApi("GET", `/databases/${myId}/backups`);
    const myDaily = myBackups.data.items.find((x) => x.kind === "daily");
    assert(myDaily, "dbv-my 应生成 daily 备份");
    const pgBackups = await consoleApi("GET", `/databases/${pgId}/backups`);
    assert(!pgBackups.data.items.some((x) => x.kind === "daily"), "dbv-pg 已关闭每日备份，不应生成 daily");
    const extDailies = await consoleApi("GET", `/databases/${extId}/backups`).catch(() => null);
    assert(!extDailies || !extDailies.data.items.some((x) => x.kind === "daily"), "外部库默认不应有 daily 备份");
    // 非 force 再次运行 → 当日已备份的不重复
    const run2 = await consoleApi("POST", "/maintenance/run", { tasks: ["daily_backups"] });
    assert(run2.status === 200 && run2.data.results.daily_backups.created === 0, `非 force 重复运行不应新建备份：${JSON.stringify(run2.data.results)}`);
    // 开启 externalDailyBackups 后强制运行 → 外部库生成 daily
    const ep = await consoleApi("PATCH", "/backup-policy", { externalDailyBackups: true });
    assert(ep.status === 200 && ep.data.policy.externalDailyBackups === true, "开启外部库每日备份失败");
    globalThis.__extDeleted = true;
    // ext 已删除，改用一个新外部库验证可选策略
    const extPolicy = await consoleApi("POST", "/databases/external", { name: "dbv-extp", engine: "postgres", url: "postgres://u:PolS3cret@127.0.0.1:5432/pol" });
    assert(extPolicy.status === 201, "创建外部策略测试库失败");
    const extPId = extPolicy.data.database.id;
    const run3 = await consoleApi("POST", "/maintenance/run", { tasks: ["daily_backups"], force: true });
    assert(run3.status === 200, "维护任务3失败");
    const extPBackups = await consoleApi("GET", `/databases/${extPId}/backups`);
    assert(extPBackups.data.items.some((x) => x.kind === "daily"), "开启 externalDailyBackups 后外部库应生成 daily 备份");
    await consoleApi("PATCH", "/backup-policy", { externalDailyBackups: false });
    // 保留清理：把 dbv-my 的 daily 备份时间回拨 10 天（超过 2 天保留）→ retention 清理并告警
    const myDailyFile = path.join(dumpsDirOf("dbv-my"), myDaily.file);
    assert(fs.existsSync(myDailyFile), "dbv-my daily 文件应存在");
    const hdb = new DatabaseSync(path.join(dataDir, "nebula.db"));
    const oldIso = new Date(Date.now() - 10 * 24 * 3600 * 1000).toISOString().replace(/\.\d+Z$/, ".000Z");
    hdb.prepare("UPDATE nd_backups SET created_at=? WHERE id=?").run(oldIso, myDaily.id);
    // 同时把一个 manual 备份回拨 30 天，验证 manual 不被自动清理
    hdb.prepare("UPDATE nd_backups SET created_at=? WHERE id=?").run(new Date(Date.now() - 30 * 24 * 3600 * 1000).toISOString().replace(/\.\d+Z$/, ".000Z"), backupId);
    hdb.close();
    const run4 = await consoleApi("POST", "/maintenance/run", { tasks: ["retention"] });
    assert(run4.status === 200 && run4.data.results.retention.pruned >= 1, `retention 未清理过期备份：${run4.text.slice(0, 240)}`);
    const myBackupsAfter = await consoleApi("GET", `/databases/${myId}/backups`);
    assert(!myBackupsAfter.data.items.some((x) => x.id === myDaily.id), "过期 daily 备份记录应被清理");
    assert(!fs.existsSync(myDailyFile), "过期 daily 备份文件应被删除");
    const pgBackupsAfter = await consoleApi("GET", `/databases/${pgId}/backups`);
    assert(pgBackupsAfter.data.items.some((x) => x.id === backupId), "manual 备份不应被自动保留策略清理");
    const manifestAfter = JSON.parse(fs.readFileSync(path.join(dumpsDirOf("dbv-my"), "manifest.json"), "utf8"));
    assert(!manifestAfter.backups.some((x) => x.id === myDaily.id), "manifest.json 应同步移除过期备份");
    // 告警：过期清理 + 备份失败
    const failDb = await consoleApi("POST", "/databases", { name: "dbv-fail", engine: "postgres" });
    assert(failDb.status === 201, "创建失败测试库失败");
    const failId = failDb.data.database.id;
    // 用普通文件占位 dumps 路径，制造备份目录创建失败
    fs.writeFileSync(path.join(dbDirOf("dbv-fail"), "dumps"), "not-a-directory");
    const fb = await consoleApi("POST", `/databases/${failId}/backup`, { label: "should-fail" });
    assert(fb.status === 503 && fb.data?.code === "ND_E_DB_UNAVAILABLE", `备份失败应 503 ND_E_DB_UNAVAILABLE：${fb.status} ${fb.text.slice(0, 200)}`);
    assert(fb.data?.details?.dbId === failId, "失败响应应含 details.dbId");
    const failList = await consoleApi("GET", `/databases/${failId}/backups`);
    assert(failList.data.items.some((x) => x.status === "failed" && x.label === "should-fail"), "失败备份应记录 status=failed");
    const alerts = await consoleApi("GET", "/alerts?unacked=1");
    assert(alerts.status === 200 && alerts.data.unacked >= 2, `未确认告警应 >= 2：${alerts.text.slice(0, 240)}`);
    const kinds = new Set(alerts.data.items.map((x) => x.kind));
    assert(kinds.has("db.backup.expired") && kinds.has("db.backup.failed"), `应有 expired/failed 告警：${[...kinds].join(",")}`);
    const expiredAlert = alerts.data.items.find((x) => x.kind === "db.backup.expired" && x.dbId === myId);
    assert(expiredAlert && expiredAlert.meta?.retentionDays === 2 && expiredAlert.meta?.file === myDaily.file, `expired 告警内容异常：${JSON.stringify(expiredAlert)}`);
    assert(!JSON.stringify(alerts.data).includes("PolS3cret"), "告警不应包含凭据");
    const ack = await consoleApi("POST", `/alerts/${expiredAlert.id}/ack`, {});
    assert(ack.status === 200 && ack.data?.ok, "确认告警失败");
    const unacked2 = await consoleApi("GET", "/alerts?unacked=1");
    assert(unacked2.data.unacked === alerts.data.unacked - 1, "ack 后未确认数应减 1");
    const ackAll = await consoleApi("POST", "/alerts/ack-all", {});
    assert(ackAll.status === 200 && ackAll.data?.acked >= 1, "ack-all 失败");
    const unacked3 = await consoleApi("GET", "/alerts?unacked=1");
    assert(unacked3.data.unacked === 0, "ack-all 后未确认数应为 0");
    // 清掉外部策略测试库，避免干扰后续汇总
    await consoleApi("DELETE", `/databases/${extPId}`, { confirm: true, force: true, purge: false });
    // 设置项 PATCH/GET 校验
    const setBad = await consoleApi("PATCH", "/settings", { backupSchedule: "99:99" });
    assert(setBad.status === 400 && setBad.data?.code === "ND_E_VALIDATION", "非法 backupSchedule 应 400");
    const setBad2 = await consoleApi("PATCH", "/settings", { postgresImage: "bad image;rm -rf" });
    assert(setBad2.status === 400, "非法镜像名应 400");
    const setOk = await consoleApi("PATCH", "/settings", { backupSchedule: "05:15", externalDailyBackups: true, postgresImage: "postgres:16-alpine", mysqlImage: "mysql:8" });
    assert(setOk.status === 200 && setOk.data.settings.backupSchedule === "05:15" && setOk.data.settings.postgresImage === "postgres:16-alpine" && setOk.data.settings.mysqlImage === "mysql:8", `设置更新失败：${setOk.text.slice(0, 300)}`);
    const getSet = await consoleApi("GET", "/settings");
    assert(getSet.data.settings.backupSchedule === "05:15" && getSet.data.settings.externalDailyBackups === true, "设置读取异常");
    await consoleApi("PATCH", "/settings", { backupSchedule: "03:00", externalDailyBackups: false, postgresImage: "", mysqlImage: "" });
    // 备份汇总与列表（含 failed/daily/manual/pre-restore）
    const allBk = await consoleApi("GET", "/backups");
    assert(allBk.status === 200 && allBk.data.summary.failed >= 1 && allBk.data.summary.byKind.manual >= 1 && allBk.data.summary.byKind["pre-restore"] >= 1, `备份汇总异常：${JSON.stringify(allBk.data.summary)}`);
    assert(allBk.data.policy && allBk.data.policy.schedule === "03:00", `汇总中策略应为最新设置：${allBk.data.policy?.schedule}`);
    const badTask = await consoleApi("POST", "/maintenance/run", { tasks: ["nope"] });
    assert(badTask.status === 400 && badTask.data?.code === "ND_E_VALIDATION", "未知维护任务应 400");
    return `schedule=04:30/global5/my2；daily created=${r1.created} skipped=${r1.skipped}；pruned=${run4.data.results.retention.pruned}；alerts=${alerts.data.unacked}→0；failed backup 503 告警`;
  });

  await step("审计：数据库操作全覆盖、失败记录、无凭据/密文/令牌明文", async () => {
    const aud = await consoleApi("GET", "/audit?limit=300");
    assert(aud.status === 200 && Array.isArray(aud.data.items), "审计查询失败");
    const actions = new Set(aud.data.items.map((x) => x.action));
    for (const need of ["create_database", "create_external_db", "db_update_external", "db_test", "db_query", "db_backup", "db_restore", "db_delete", "db_stop", "db_start", "update_backup_policy", "maintenance_run", "db_backup_expired", "alert_ack"]) {
      assert(actions.has(need), `审计缺少 ${need}（实际：${[...actions].slice(0, 30).join(",")}）`);
    }
    assert(aud.data.items.some((x) => x.action === "db_backup" && x.ok === false), "应记录失败的备份审计");
    const raw = JSON.stringify(aud.data);
    for (const leaked of ["ExtS3cret1pw", "NewS3cret2pw", "PolS3cret", "enc:v1:", "postgres://", "mysql://", adminToken]) {
      assert(!raw.includes(leaked), `审计泄露敏感内容：${leaked}`);
    }
    const hostAudit = await http("GET", "/api/audit?limit=200");
    assert(hostAudit.status === 200 && /NEBULA Deploy|deploy/.test(hostAudit.text), "宿主审计应包含 deploy 事件");
    return `nd_audit ${aud.data.items.length} 条，动作齐全，无凭据/密文泄露`;
  });
}

/* ====================================================================== */
/*                                主流程                                  */
/* ====================================================================== */

async function main() {
  if (!SKIP_BUILD || !fs.existsSync(BIN)) {
    console.log("[build] 构建 Go 二进制…");
    const b = await runCmd("go", ["build", "-o", BIN, "./cmd/nebula"]);
    if (b.code !== 0) throw new Error(`Go 构建失败：\n${(b.stderr || b.stdout).slice(-1500)}`);
  }
  try {
    fs.unlinkSync(LOG_PATH);
  } catch {
    /* ignore */
  }
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "nebula-deploy-db-data-"));
  deployRoot = fs.mkdtempSync(path.join(os.tmpdir(), "nebula-deploy-db-root-"));
  homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "nebula-deploy-db-home-"));
  tmpDirs.push(dataDir, deployRoot, homeDir);
  if (!REAL) serverEnvExtra = {};
  serverProc = spawnServer();
  console.log(`[server] ${REAL ? "真实 Docker DB 模式" : "fake 模式"} 启动：${BASE} · DATA_DIR=${dataDir} · DEPLOY_ROOT=${deployRoot}`);
  try {
    if (REAL) {
      await runRealSuite();
    } else {
      await runFakeSuite();
    }
  } catch (err) {
    record("脚本执行", false, err instanceof Error ? err.message : String(err));
  } finally {
    await stopProc(serverProc);
    serverProc = null;
    // 清理 fake runtime 启动的子进程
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
    // 清理真实模式创建的测试容器
    for (const name of dockerCleanup) {
      await runCmd("docker", ["rm", "-f", name], { timeout: 30000 });
    }
    await sleep(150);
    if (!KEEP_DATA) {
      const rmTree = (dir) => {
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
      };
      for (const d of tmpDirs) rmTree(d);
    } else {
      console.log(`[keep] 保留临时目录：${tmpDirs.join(", ")}`);
    }
  }
  const passed = results.filter((r) => r.ok).length;
  const failed = results.filter((r) => !r.ok);
  console.log(`\n[结果] ${passed}/${results.length} 通过${skipped.length ? `，${skipped.length} 跳过` : ""}${failed.length ? `，${failed.length} 失败` : ""}`);
  for (const s of skipped) console.log(`  - SKIP ${s.name} — ${s.reason}`);
  if (failed.length) {
    for (const f of failed) console.log(`  ✘ ${f.name} — ${f.detail}`);
    process.exit(1);
  }
}

/* ====================================================================== */
/*                              真实 Docker 套件                           */
/* ====================================================================== */

async function docker(argsIn, opts = {}) {
  return runCmd("docker", argsIn, { timeout: opts.timeout || 60000 });
}
async function dockerInspect(name) {
  const r = await docker(["inspect", name]);
  if (r.code !== 0) return null;
  try {
    return JSON.parse(r.stdout)[0];
  } catch {
    return null;
  }
}
async function dockerAvailable() {
  const r = await docker(["info", "--format", "{{.ServerVersion}}"]);
  return r.code === 0;
}
async function ensureImage(image, pullTimeout = 180000) {
  const ins = await docker(["image", "inspect", image]);
  if (ins.code === 0) return { ok: true, pulled: false };
  const pull = await docker(["pull", image], { timeout: pullTimeout });
  if (pull.code === 0) return { ok: true, pulled: true };
  return { ok: false, reason: (pull.stderr || pull.stdout || "docker pull 失败").trim().slice(-160) };
}

async function pickHelperPort() {
  for (let i = 0; i < 20; i++) {
    const p = await freePort();
    if (p >= 44100 && p <= 44620) continue;
    return p;
  }
  return freePort();
}

function clientEnv(engine, extra = {}) {
  return { ...process.env, ...(engine === "postgres" ? { PGPASSWORD: "ExtS3cretReal1" } : { MYSQL_PWD: "ExtS3cretReal1" }), ...extra };
}
function runClientSQL(engine, port, sqlText) {
  const cmd = engine === "postgres" ? "psql" : "mysql";
  const cmdArgs =
    engine === "postgres"
      ? ["-h", "127.0.0.1", "-p", String(port), "-U", "extuser", "-d", "extdb", "-X", "-q", "-v", "ON_ERROR_STOP=1", "-f", "-"]
      : ["-h", "127.0.0.1", "-P", String(port), "-u", "extuser", "--default-character-set=utf8mb4", "extdb"];
  return new Promise((resolve) => {
    const child = spawn(cmd, cmdArgs, {
      env: clientEnv(engine),
      stdio: ["pipe", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), 60000);
    child.stdout.on("data", (d) => (out += d.toString()));
    child.stderr.on("data", (d) => (err += d.toString()));
    child.stdin.end(sqlText);
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout: out, stderr: err });
    });
    child.on("error", (e) => {
      clearTimeout(timer);
      resolve({ code: -1, stdout: out, stderr: String(e) });
    });
  });
}

const ITEMS_SQL = `CREATE TABLE items (id INT PRIMARY KEY, name VARCHAR(64), email VARCHAR(128), password_hash VARCHAR(128), note VARCHAR(128));
INSERT INTO items (id, name, email, password_hash, note) VALUES (1, 'alice', 'a@example.com', '$2b$10$abcdefghijklmnopqrstuv', 'first');
INSERT INTO items (id, name, email, password_hash, note) VALUES (2, 'bob', 'b@example.com', 'enc:v1:AAA:BBB:CCC', 'second');
`;

async function startHelperContainer(engine) {
  const port = await pickHelperPort();
  const tag = crypto.randomBytes(3).toString("hex");
  const name = `nd-dbv-ext-${engine}-${tag}`;
  dockerCleanup.push(name);
  const image = engine === "postgres" ? "postgres:16" : "mysql:8";
  const args =
    engine === "postgres"
      ? ["run", "-d", "--name", name, "--label", "nebula.deploy.verify=1", "-e", "POSTGRES_PASSWORD=ExtS3cretReal1", "-e", "POSTGRES_USER=extuser", "-e", "POSTGRES_DB=extdb", "-p", `127.0.0.1:${port}:5432`, image]
      : ["run", "-d", "--name", name, "--label", "nebula.deploy.verify=1", "-e", "MYSQL_ROOT_PASSWORD=RootS3cretReal1", "-e", "MYSQL_DATABASE=extdb", "-e", "MYSQL_USER=extuser", "-e", "MYSQL_PASSWORD=ExtS3cretReal1", "-p", `127.0.0.1:${port}:3306`, image];
  const run = await docker(args, { timeout: 60000 });
  assert(run.code === 0, `启动外部测试容器失败：${(run.stderr || "").slice(0, 200)}`);
  const deadline = Date.now() + 90000;
  let ready = false;
  while (Date.now() < deadline) {
    const probe = await runClientSQL(engine, port, "SELECT 1;\n");
    if (probe.code === 0 && !/error/i.test(probe.stderr || "")) {
      ready = true;
      break;
    }
    await sleep(800);
  }
  if (!ready) {
    const logs = await docker(["logs", "--tail", "30", name]);
    throw new Error(`外部测试容器未就绪：${(logs.stderr || logs.stdout || "").slice(-400)}`);
  }
  const ins = await runClientSQL(engine, port, ITEMS_SQL);
  assert(ins.code === 0, `写入外部测试数据失败：${(ins.stderr || "").slice(0, 300)}`);
  return { name, port, endpoint: `127.0.0.1:${port}/extdb`, url: `${engine === "postgres" ? "postgres" : "mysql"}://extuser:ExtS3cretReal1@127.0.0.1:${port}/extdb` };
}

async function testManagedReal(engine, ctx) {
  const token = ctx.token;
  const dbName = `dbvreal-${engine}-main`;
  const containerName = `nebula-db-admin-${dbName}`;
  dockerCleanup.push(containerName);
  // 1) 创建托管库（真实容器）
  const t0 = Date.now();
  const cr = await consoleApi("POST", "/databases", { name: dbName, engine, quotaMb: 1024 });
  const createMs = Date.now() - t0;
  assert(cr.status === 201 && cr.data?.database?.id?.startsWith("db_"), `创建真实 ${engine} 托管库失败：${cr.status} ${cr.text.slice(0, 400)}`);
  const dbId = cr.data.database.id;
  const port = cr.data.database.port;
  assert(cr.data.database.status === "running", `创建后应为 running：${JSON.stringify(cr.data.database)}`);
  assert(port >= Number(fakeAppPortMin) && port <= Number(fakeAppPortMax), `端口应在池内：${port}`);
  // 2) 宿主库加密凭据
  const hdb0 = readHostDB();
  const row = hdb0.prepare("SELECT * FROM nd_databases WHERE id=?").get(dbId);
  hdb0.close();
  assert(row && row.password_enc.startsWith("enc:v1:") && row.container === containerName, "凭据加密/容器名异常");
  assert(!cr.text.includes("enc:v1") && !/postgres:\/\/|mysql:\/\//.test(cr.text), "创建响应不应包含连接串/密文");
  // 3) 容器隔离属性核对（docker inspect）
  const ins = await dockerInspect(containerName);
  assert(ins, "容器不存在");
  assert(ins.State?.Running === true, `容器未运行：${ins.State?.Status}`);
  const uid = process.getuid();
  const gid = process.getgid();
  assert(ins.Config?.User === `${uid}:${gid}` && ins.Config.User !== "0:0", `容器应以非 root 运行：User=${ins.Config?.User}`);
  assert(ins.HostConfig?.Memory === 1024 * 1024 * 1024, `内存限制应为 1g：${ins.HostConfig?.Memory}`);
  assert(Number(ins.HostConfig?.NanoCpus) === 1e9, `CPU 限制应为 1.0：${ins.HostConfig?.NanoCpus}`);
  assert(Number(ins.HostConfig?.PidsLimit) === 512, `pids 限制应为 512：${ins.HostConfig?.PidsLimit}`);
  assert(ins.HostConfig?.RestartPolicy?.Name === "unless-stopped", `重启策略异常：${ins.HostConfig?.RestartPolicy?.Name}`);
  assert((ins.HostConfig?.SecurityOpt || []).some((x) => String(x).includes("no-new-privileges")), "缺少 no-new-privileges");
  const expectedData = path.join(deployRoot, "var", "lib", "nebula", "users", "admin", "databases", dbName, "data");
  const mounts = ins.Mounts || [];
  const dataMount = mounts.find((m) => m.Destination === (engine === "postgres" ? "/var/lib/postgresql/data" : "/var/lib/mysql"));
  assert(dataMount && dataMount.Source === expectedData, `数据卷应指向 databases/<db>/data：${JSON.stringify(dataMount)} vs ${expectedData}`);
  const pk = engine === "postgres" ? "5432/tcp" : "3306/tcp";
  const pb = ins.HostConfig?.PortBindings?.[pk]?.[0];
  assert(pb && pb.HostIp === "127.0.0.1" && String(pb.HostPort) === String(port), `端口应只绑定 127.0.0.1:${port}：${JSON.stringify(ins.HostConfig?.PortBindings)}`);
  // 数据目录权限
  const st = fs.statSync(expectedData);
  assert(st.uid === uid && st.gid === gid, `数据目录属主应为 ${uid}:${gid}`);
  // 4) 部署应用（fake runtime）+ 迁移写入真实库
  const projName = `dbvreal-${engine}`; // app slug；其 main 库名 = <slug>-main = dbName
  const proj = makeNodeProject(projName, [{ key: "main", engine, mode: "managed", env: { url: "DATABASE_URL" } }]);
  fs.mkdirSync(path.join(proj, "migrations"), { recursive: true });
  fs.writeFileSync(path.join(proj, "migrations", "001_init.sql"), ITEMS_SQL);
  fs.writeFileSync(path.join(proj, "version.txt"), "1\n");
  const login = await cliJson(proj, ["login", "--server", BASE, "--token", token]);
  assert(login.code === 0, `CLI login 失败：${login.stderr.slice(0, 200)}`);
  const pk1 = await cliJson(proj, ["pack"]);
  assert(pk1.code === 0 && pk1.data?.ok, `pack 失败：${(pk1.stderr || pk1.stdout).slice(-600)}`);
  const d1 = await cliJson(proj, ["deploy"]);
  assert(d1.code === 0 && d1.data?.status === "succeeded" && d1.data.version === 1, `deploy v1 失败：${(d1.stdout || d1.stderr).slice(-700)}`);
  const appId = d1.data.appId;
  assert(d1.data.migrations?.[0]?.status === "applied", `迁移应 applied：${JSON.stringify(d1.data.migrations)}`);
  const stt = await agentApi("GET", `/apps/${appId}/status`, undefined, token);
  const appPort = stt.data.app.port;
  const env = await fetch(`http://127.0.0.1:${appPort}/envhash`).then((r) => r.json());
  assert(env.hasManaged === true && env.managedScheme === (engine === "mysql" ? "mysql" : "postgres"), `托管库 env 注入异常：${JSON.stringify(env)}`);
  // 5) 只读查询：脱敏/limit/写拒绝/多语句/超时
  const q = await consoleApi("POST", `/databases/${dbId}/query`, { sql: "SELECT id, name, password_hash, note FROM items ORDER BY id" });
  assert(q.status === 200 && q.data.rowCount === 2, `真实库查询失败：${q.status} ${q.text.slice(0, 300)}`);
  assert(q.data.columns.includes("password_hash") && q.data.rows.every((r) => r[2] === "***"), `敏感列脱敏异常：${JSON.stringify(q.data.rows)}`);
  assert(q.data.redactedColumns.includes("password_hash"), "redactedColumns 缺失");
  const ql = await consoleApi("POST", `/databases/${dbId}/query`, { sql: "SELECT id, name FROM items ORDER BY id", limit: 1 });
  assert(ql.status === 200 && ql.data.rowCount === 1 && ql.data.truncated === true, `LIMIT 异常：${ql.text.slice(0, 200)}`);
  for (const sql of ["DELETE FROM items", "DROP TABLE items", "INSERT INTO items (id) VALUES (9)", "SELECT 1; DELETE FROM items"]) {
    const r = await consoleApi("POST", `/databases/${dbId}/query`, { sql });
    assert(r.status === 400 || r.status === 403, `写/多语句应拒绝 ${sql}：${r.status} ${r.text.slice(0, 140)}`);
  }
  const sleepSQL = engine === "postgres" ? "SELECT pg_sleep(3) AS s" : "SELECT SLEEP(3) AS s";
  const tq = await consoleApi("POST", `/databases/${dbId}/query`, { sql: sleepSQL, timeoutMs: 300 });
  assert(tq.status === 408 && /超时/.test(tq.data?.error || ""), `真实库查询超时应 408：${tq.status} ${tq.text.slice(0, 220)}`);
  // 6) overview 统计（表/行数/大小）
  const ov = await consoleApi("GET", `/databases/${dbId}/overview`);
  assert(ov.status === 200 && ov.data.stats, `overview 失败：${ov.text.slice(0, 240)}`);
  assert(ov.data.stats.tableCount === 1 && ov.data.stats.rowCount === 2, `真实库统计异常：${JSON.stringify(ov.data.stats)}`);
  assert(ov.data.stats.tables[0]?.name === "items" && ov.data.stats.tables[0]?.rowCount === 2, `表统计异常：${JSON.stringify(ov.data.stats.tables)}`);
  assert(ov.data.stats.databaseSizeBytes > 0 && ov.data.stats.tables[0].sizeBytes > 0, `大小统计异常：${JSON.stringify(ov.data.stats)}`);
  // 7) 备份（pg_dump / mysqldump → gzip sql）+ manifest + 下载
  const bk = await consoleApi("POST", `/databases/${dbId}/backup`, { label: "real-backup" });
  assert(bk.status === 200 && bk.data?.backup?.id?.startsWith("bkp_"), `真实库备份失败：${bk.status} ${bk.text.slice(0, 300)}`);
  const b = bk.data.backup;
  assert(/^dbvreal-[a-z]+-main-\d{8}-\d{6}\.sql\.gz$/.test(b.file), `备份文件名异常：${b.file}`);
  assert(b.label === "real-backup" && b.sizeBytes > 50 && /^[0-9a-f]{64}$/.test(b.sha256), "备份元数据异常");
  const bfile = path.join(dumpsDirOf(dbName), b.file);
  const sqlText = zlib.gunzipSync(fs.readFileSync(bfile)).toString("utf8");
  const sqlLower = sqlText.toLowerCase();
  assert(sqlLower.includes("create table") && (sqlLower.includes("insert into") || sqlLower.includes("copy ")) && sqlText.includes("alice"), `gzip sql 内容异常：${sqlText.slice(0, 200)}`);
  if (engine === "mysql") assert(sqlText.includes("`items`"), "mysqldump 应包含 `items` 表");
  assert(fs.existsSync(path.join(dumpsDirOf(dbName), "manifest.json")), "缺少 dumps/manifest.json");
  const dlBuf = Buffer.from(await (await fetch(`${BASE}/api/plugins/nebula-deploy/api/console/databases/${dbId}/dumps/${b.id}/download`)).arrayBuffer());
  assert(sha256(dlBuf) === sha256(fs.readFileSync(bfile)), "下载备份内容不一致");
  // 8) 部署 v2 追加一行 → 恢复备份 → 回到 2 行
  fs.mkdirSync(path.join(proj, "migrations"), { recursive: true });
  fs.writeFileSync(path.join(proj, "migrations", "002_add.sql"), "INSERT INTO items (id, name, email, password_hash, note) VALUES (3, 'carol', 'c@example.com', 'x', 'third');\n");
  fs.writeFileSync(path.join(proj, "version.txt"), "2\n");
  const pk2 = await cliJson(proj, ["pack"]);
  assert(pk2.code === 0 && pk2.data?.ok, `pack v2 失败：${(pk2.stderr || pk2.stdout).slice(-400)}`);
  const d2 = await cliJson(proj, ["deploy"]);
  assert(d2.code === 0 && d2.data?.status === "succeeded" && d2.data.version === 2, `deploy v2 失败：${(d2.stdout || d2.stderr).slice(-500)}`);
  const q3 = await consoleApi("POST", `/databases/${dbId}/query`, { sql: "SELECT COUNT(1) AS n FROM items" });
  assert(Number(q3.data.rows[0][0]) === 3, `v2 迁移后应有 3 行：${JSON.stringify(q3.data.rows)}`);
  const rst = await consoleApi("POST", `/databases/${dbId}/restore`, { backupId: b.id, confirm: true });
  assert(rst.status === 200 && rst.data?.restored === true, `真实库恢复失败：${rst.status} ${rst.text.slice(0, 400)}`);
  const q4 = await consoleApi("POST", `/databases/${dbId}/query`, { sql: "SELECT id, name FROM items ORDER BY id" });
  assert(q4.status === 200 && q4.data.rowCount === 2 && q4.data.rows[0][1] === "alice", `恢复后应回到 2 行：${q4.text.slice(0, 240)}`);
  const lbs = await consoleApi("GET", `/databases/${dbId}/backups`);
  assert(lbs.data.items.some((x) => x.kind === "pre-restore"), "恢复前应自动创建 pre-restore 备份");
  // 9) 停止/启动真实容器
  const stop = await consoleApi("POST", `/databases/${dbId}/stop`, {});
  assert(stop.status === 200 && stop.data?.status === "stopped", `停止真实库失败：${stop.text.slice(0, 240)}`);
  const insStopped = await dockerInspect(containerName);
  assert(insStopped && insStopped.State?.Status === "exited" && insStopped.State?.Running === false, `容器应已停止：${insStopped?.State?.Status}`);
  const start = await consoleApi("POST", `/databases/${dbId}/start`, {});
  assert(start.status === 200 && start.data?.status === "running", `启动真实库失败：${start.text.slice(0, 300)}`);
  const insStarted = await dockerInspect(containerName);
  assert(insStarted && insStarted.State?.Running === true, "容器应重新运行");
  const tst = await consoleApi("POST", `/databases/${dbId}/test`, {});
  assert(tst.status === 200 && tst.data?.test?.ok === true, `启动后连接测试失败：${tst.text.slice(0, 240)}`);
  // 10) 删除（confirm+force+purge）→ 容器移除、目录删除
  const del = await consoleApi("DELETE", `/databases/${dbId}`, { confirm: true, force: true, purge: true });
  assert(del.status === 200 && del.data?.deleted === true, `删除真实库失败：${del.status} ${del.text.slice(0, 300)}`);
  const insGone = await dockerInspect(containerName);
  assert(insGone === null, "删除后容器仍存在");
  assert(!fs.existsSync(dbDirOf(dbName)), "purge 后数据库目录应删除");
  return `${engine}: 创建 ${createMs}ms port=${port} 非root=${ins.Config.User} mem=1g cpu=1.0 volume=databases/${dbName}/data；迁移2行→查询脱敏/超时→备份 ${b.file}（${b.sizeBytes}B）→v2 3行→恢复2行→停/启→删除容器移除`;
}

async function testExternalReal(engine, ctx) {
  const token = ctx.token;
  const helper = await startHelperContainer(engine);
  const dbName = `dbvreal-ext-${engine}`;
  // 注册外部库（test:true）
  const reg = await consoleApi("POST", "/databases/external", { name: dbName, engine, url: helper.url, test: true });
  assert(reg.status === 201 && reg.data?.database?.id?.startsWith("db_"), `注册真实外部库失败：${reg.status} ${reg.text.slice(0, 400)}`);
  const dbId = reg.data.database.id;
  assert(reg.data.endpoint === helper.endpoint && reg.data.test?.ok === true, `外部库注册响应异常：${reg.text.slice(0, 300)}`);
  assert(!reg.text.includes("ExtS3cretReal1") && !reg.text.includes(helper.url), "注册响应不应回显连接串");
  const hdb = readHostDB();
  const row = hdb.prepare("SELECT * FROM nd_databases WHERE id=?").get(dbId);
  hdb.close();
  assert(row.external_url_enc.startsWith("enc:v1:") && row.password_enc === "" && row.port === 0, "外部库连接串应仅加密存储，无端口/密码");
  assert(!fs.readFileSync(path.join(dataDir, "nebula.db")).includes(Buffer.from("ExtS3cretReal1")), "DB 文件中不应出现连接串明文");
  assert(!fs.existsSync(dataDirOf(dbName)), "外部库不应创建 data 数据卷目录");
  // 连接测试
  const t = await consoleApi("POST", `/databases/${dbId}/test`, {});
  assert(t.status === 200 && t.data?.test?.ok === true && t.data.test.serverVersion, `外部库连接测试失败：${t.text.slice(0, 300)}`);
  // overview：表/行数/大小
  const ov = await consoleApi("GET", `/databases/${dbId}/overview`);
  assert(ov.status === 200 && ov.data.stats, `外部库 overview 失败：${ov.text.slice(0, 300)}`);
  assert(ov.data.stats.tableCount === 1 && ov.data.stats.rowCount === 2 && ov.data.stats.tables[0]?.name === "items", `外部库统计异常：${JSON.stringify(ov.data.stats)}`);
  assert(ov.data.stats.databaseSizeBytes > 0, "外部库大小应 > 0");
  assert(!ov.text.includes("ExtS3cretReal1") && !ov.text.includes(helper.url), "overview 不应包含连接串");
  const list = await consoleApi("GET", "/databases");
  const lrow = list.data.items.find((d) => d.id === dbId);
  assert(lrow && lrow.mode === "external" && lrow.host === "127.0.0.1" && lrow.port === helper.port && lrow.database === "extdb" && lrow.tables === 1 && lrow.rows === 2, `外部库列表/统一模型字段异常：${JSON.stringify(lrow)?.slice(0, 300)}`);
  // Agent 只读查询：脱敏/limit/写拒绝
  const q = await agentApi("POST", `/databases/${dbId}/query`, { sql: "SELECT id, name, password_hash, note FROM items ORDER BY id" }, token);
  assert(q.status === 200 && q.data.rowCount === 2 && q.data.rows.every((r) => r[2] === "***") && q.data.redactedColumns.includes("password_hash"), `外部库查询/脱敏异常：${q.status} ${q.text.slice(0, 300)}`);
  const ql = await agentApi("POST", `/databases/${dbId}/query`, { sql: "SELECT id, name FROM items ORDER BY id", limit: 1 }, token);
  assert(ql.status === 200 && ql.data.rowCount === 1 && ql.data.truncated === true, "外部库 LIMIT 异常");
  const qw = await agentApi("POST", `/databases/${dbId}/query`, { sql: "DELETE FROM items" }, token);
  assert(qw.status === 400 || qw.status === 403, `外部库写操作应拒绝：${qw.status}`);
  const sleepSQL = engine === "postgres" ? "SELECT pg_sleep(3) AS s" : "SELECT SLEEP(3) AS s";
  const tq = await agentApi("POST", `/databases/${dbId}/query`, { sql: sleepSQL, timeoutMs: 300 }, token);
  assert(tq.status === 408 && /超时/.test(tq.data?.error || ""), `外部库查询超时应 408：${tq.status} ${tq.text.slice(0, 220)}`);
  // 手动备份（真实 pg_dump/mysqldump → gzip）
  const bk = await consoleApi("POST", `/databases/${dbId}/backup`, { label: "ext-real" });
  assert(bk.status === 200 && bk.data?.backup?.kind === "manual" && bk.data.backup.sizeBytes > 50, `外部库备份失败：${bk.status} ${bk.text.slice(0, 300)}`);
  const b = bk.data.backup;
  const bfile = path.join(dumpsDirOf(dbName), b.file);
  const sqlText = zlib.gunzipSync(fs.readFileSync(bfile)).toString("utf8");
  assert(sqlText.toLowerCase().includes("create table") && (sqlText.toLowerCase().includes("insert into") || sqlText.toLowerCase().includes("copy ")) && sqlText.includes("alice"), `外部库 gzip sql 内容异常：${sqlText.slice(0, 200)}`);
  assert(fs.existsSync(path.join(dumpsDirOf(dbName), "manifest.json")), "外部库缺少 dumps/manifest.json");
  assert(!fs.existsSync(dataDirOf(dbName)), "外部库备份后仍不应有 data 数据卷");
  // 修改外部数据 → 恢复 → 回到 2 行
  const extra = await runClientSQL(engine, helper.port, "INSERT INTO items (id, name, email, password_hash, note) VALUES (3, 'carol', 'c@example.com', 'x', 'third');\n");
  assert(extra.code === 0, `外部库写入额外行失败：${(extra.stderr || "").slice(0, 200)}`);
  const q3 = await consoleApi("POST", `/databases/${dbId}/query`, { sql: "SELECT COUNT(1) AS n FROM items" });
  assert(Number(q3.data.rows[0][0]) === 3, "外部库应变为 3 行");
  const rst = await consoleApi("POST", `/databases/${dbId}/restore`, { backupId: b.id, confirm: true });
  assert(rst.status === 200 && rst.data?.restored === true, `外部库恢复失败：${rst.status} ${rst.text.slice(0, 400)}`);
  const q4 = await consoleApi("POST", `/databases/${dbId}/query`, { sql: "SELECT id, name FROM items ORDER BY id" });
  assert(q4.status === 200 && q4.data.rowCount === 2 && q4.data.rows[1][1] === "bob", `外部库恢复后应为 2 行：${q4.text.slice(0, 240)}`);
  // 每日备份策略：外部库默认跳过；开启 externalDailyBackups 后生成 daily
  const pol = await consoleApi("GET", "/backup-policy");
  assert(pol.data.externalDailyBackups === false, "外部库每日备份默认应关闭");
  const run1 = await consoleApi("POST", "/maintenance/run", { tasks: ["daily_backups"], force: true });
  assert(run1.status === 200 && run1.data.results.daily_backups.failed === 0, `每日备份任务失败：${run1.text.slice(0, 240)}`);
  const after1 = await consoleApi("GET", `/databases/${dbId}/backups`);
  assert(!after1.data.items.some((x) => x.kind === "daily"), "默认策略下外部库不应生成 daily 备份");
  const ep = await consoleApi("PATCH", "/backup-policy", { externalDailyBackups: true });
  assert(ep.status === 200, "开启外部库每日备份失败");
  const run2 = await consoleApi("POST", "/maintenance/run", { tasks: ["daily_backups"], force: true });
  assert(run2.status === 200, "每日备份任务2失败");
  const after2 = await consoleApi("GET", `/databases/${dbId}/backups`);
  assert(after2.data.items.some((x) => x.kind === "daily" && x.status === "done"), "开启策略后外部库应生成 daily 备份");
  await consoleApi("PATCH", "/backup-policy", { externalDailyBackups: false });
  // 删除外部库记录：外部容器不受影响，无 data 卷
  const del = await consoleApi("DELETE", `/databases/${dbId}`, { confirm: true, force: true, purge: false });
  assert(del.status === 200 && del.data?.deleted === true, `删除外部库失败：${del.text.slice(0, 240)}`);
  const helperStill = await dockerInspect(helper.name);
  assert(helperStill && helperStill.State?.Running === true, "删除外部库记录不应影响外部真实数据库");
  assert(!fs.existsSync(dataDirOf(dbName)), "外部库删除后不应出现 data 卷");
  const delRecord = await consoleApi("GET", `/databases/${dbId}/overview`);
  assert(delRecord.status === 404, "删除后 overview 应 404");
  return `${engine}: endpoint=${helper.endpoint} 加密存储/无卷；overview 1表2行 ${ov.data.stats.databaseSizeBytes}B；查询脱敏/超时；备份 ${b.file}（${b.sizeBytes}B）；恢复 3→2 行；每日备份默认跳过→可选开启；删除不影响外部容器`;
}

async function testImageUnavailable() {
  const port2 = PORT + 1;
  const dataDir2 = fs.mkdtempSync(path.join(os.tmpdir(), "nebula-deploy-db-data2-"));
  tmpDirs.push(dataDir2);
  const badImage = "nebula-nonexistent-postgres:16-test";
  const proc = spawnServer(port2, {
    NEBULA_DEPLOY_DB_REAL: "1",
    NEBULA_DEPLOY_DB_NO_PULL: "1",
    NEBULA_DEPLOY_DB_IMAGE_POSTGRES: badImage,
  }, dataDir2);
  try {
    const ok = await waitForServer(`http://127.0.0.1:${port2}`);
    assert(ok, "第二个服务启动超时");
    const resp = await fetch(`http://127.0.0.1:${port2}/api/plugins/nebula-deploy/api/console/databases`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "dbv-badimg", engine: "postgres" }),
      signal: AbortSignal.timeout(30000),
    });
    const text = await resp.text();
    let data = null;
    try {
      data = JSON.parse(text);
    } catch {
      /* ignore */
    }
    assert(resp.status === 503 && data?.code === "ND_E_DB_UNAVAILABLE", `镜像不可用应 503 ND_E_DB_UNAVAILABLE：${resp.status} ${text.slice(0, 300)}`);
    assert(data.details?.reason === "image_unavailable" && data.details?.image === badImage && data.details?.engine === "postgres", `结构化 details 异常：${JSON.stringify(data.details)}`);
    assert(typeof data.details?.hint === "string" && data.details.hint.includes("NEBULA_DEPLOY_DB_IMAGE_POSTGRES"), "details.hint 应说明可配置镜像名");
    assert(String(data.error || "").includes(badImage), "错误消息应包含镜像名");
    const list = await (await fetch(`http://127.0.0.1:${port2}/api/plugins/nebula-deploy/api/console/databases`)).json();
    const row = list.items.find((d) => d.name === "dbv-badimg");
    assert(row && row.status === "error", `失败后数据库记录应为 error：${JSON.stringify(row)}`);
    const ins = await dockerInspect("nebula-db-admin-dbv-badimg");
    assert(ins === null, "镜像不可用时不应创建容器");
    return `image=${badImage} → 503 ND_E_DB_UNAVAILABLE details.reason=image_unavailable（含可配置镜像名提示）`;
  } finally {
    await stopProc(proc);
  }
}

async function runRealSuite() {
  if (!(await dockerAvailable())) {
    skip("真实 Docker 数据库", "docker daemon 不可用");
    return;
  }
  const started = await waitForServer();
  if (!started) {
    const log = fs.existsSync(LOG_PATH) ? fs.readFileSync(LOG_PATH, "utf8").slice(-1200) : "";
    throw new Error(`服务启动超时：${log}`);
  }
  let token = "";
  await step("真实模式准备：Docker 可用性、引擎镜像探测（postgres:16 / mysql:8）", async () => {
    const tk = await consoleApi("POST", "/tokens", { name: "db-real-verify", tier: "deployer", apps: ["*"], expiresInDays: 30 });
    assert(tk.status === 201 && tk.data?.token, `创建令牌失败：${tk.text.slice(0, 200)}`);
    token = tk.data.token;
    const info = await docker(["info", "--format", "{{.ServerVersion}}"]);
    const engines = [];
    const notes = [];
    for (const [engine, image] of [["postgres", "postgres:16"], ["mysql", "mysql:8"]]) {
      const st = await ensureImage(image, 180000);
      if (st.ok) {
        engines.push(engine);
        notes.push(`${engine}=${image}${st.pulled ? "(刚拉取)" : "(本地已有)"}`);
      } else {
        skip(`${engine} 引擎真实测试`, `镜像 ${image} 不可用：${st.reason}`);
      }
    }
    globalThis.__engines = engines;
    return `docker ${info.stdout.trim()}；可用引擎：${notes.join(", ") || "无"}`;
  });
  const engines = globalThis.__engines || [];
  if (engines.length === 0) {
    skip("真实托管/外部数据库端到端", "postgres:16 与 mysql:8 镜像均不可用");
    return;
  }
  const ctx = { token };
  for (const engine of engines) {
    await step(`真实托管库端到端（${engine}）：容器属性/非root/卷/限制、迁移、只读查询/脱敏/超时、备份/恢复、启停、删除`, async () => {
      return await testManagedReal(engine, ctx);
    });
    await step(`真实外部库端到端（${engine}）：加密注册/连接测试、overview 表行数大小、只读查询/脱敏、手动备份/恢复、可选每日备份、删除不影响外部库`, async () => {
      return await testExternalReal(engine, ctx);
    });
  }
  await step("镜像不可用/拉取失败 → 结构化错误（可配置镜像名 postgresImage / NEBULA_DEPLOY_DB_IMAGE_*）", async () => {
    return await testImageUnavailable();
  });
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
