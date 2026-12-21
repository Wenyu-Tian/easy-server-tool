#!/usr/bin/env node
/**
 * NEBULA Console — 内置 database-manager 插件后端端到端真实验收脚本
 * （Go + SSH + 真实 PostgreSQL 16 容器 + 可选本机 MySQL）。
 *
 * 流程：
 *   1. 启动专用测试容器 nebula-dbtest-pg（postgres:16，127.0.0.1:18110→5432），绝不触碰 ai-oss-postgres / 5432 / 5433
 *   2. 构建 Go 二进制并启动临时 DATA_DIR 服务（默认端口 3207，NEBULA_AUTH_DISABLED=1）
 *   3. 校验插件注册（database-manager，native 面板 DatabaseManagerPanel）
 *   4. 创建 127.0.0.1 测试主机（ubuntu + ~/.ssh/id_ed25519，sudo -n 免密）
 *   5. /status 检测引擎；POST /sessions 建立 PostgreSQL 自定义连接会话（密码仅内存）
 *   6. 数据库：列表 / 创建 / 重复 409 / 非法名 400
 *   7. 用户：创建 / 列表 / 改密码 / 重复 409；密码不出现在响应与审计中
 *   8. SQL 控制台：建表/插入/只读拒绝/查询中文与 NULL/错误 SQL/多语句/COPY PROGRAM/\! 禁止
 *   9. 表：/tables、/table/schema、/table/data 分页/排序/搜索/非法 orderBy 400
 *  10. 备份/恢复：备份→下载(gzip 可解含 CREATE TABLE/INSERT)→删数据→恢复→行数恢复；confirm/非法文件名校验；删除备份
 *  11. 删除数据库/用户/系统库保护/confirm 校验
 *  12. 可选：若本机 MySQL 可用则真实测试 MySQL 路径（建库/用户/查询/备份/恢复/清理）
 *  13. 审计：仅 type 允许、含 SQL/数据库管理记录、无任何密码明文
 *  14. 清理：容器（nebula-dbtest-pg）、临时主机、DATA_DIR 与服务进程
 *
 * 用法：
 *   node scripts/verify-dbmgr.mjs              # 构建 + 启动 + 全量验证 + 清理
 *   node scripts/verify-dbmgr.mjs --skip-build # 复用已有 /tmp/nebula-dbmgr-verify 二进制
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const args = process.argv.slice(2);
const SKIP_BUILD = args.includes("--skip-build");
const PORT = Number(process.env.DBMGR_VERIFY_PORT || 3207);
const BASE = `http://127.0.0.1:${PORT}`;
const API = `${BASE}/api/plugins/database-manager/api`;
const SERVER_BIN = "/tmp/nebula-dbmgr-verify";
const SERVER_LOG = "/tmp/nebula-dbmgr-verify-server.log";
const SSH_KEY_FILE = process.env.SSH_KEY || path.join(os.homedir(), ".ssh", "id_ed25519");
const PG_CONTAINER = "nebula-dbtest-pg";
const PG_PORT = 18110;
const PG_PASSWORD = "NebulaTest#2026";
const DB_NAME = "nebula_db_test";
const DB_USER = "nebula_user";
const USER_PASS = "TestPass#123";
const USER_PASS2 = "NewPass#456";
const MYSQL_DB = "nebula_db_test_mysql";
const MYSQL_USER = "nebula_my_user";
const MYSQL_PASS = "MyTestPass#2026";

let passed = 0;
let failed = 0;
const failures = [];
let serverProc = null;
let dataDir = null;
let hostId = "";
let sid = "";
const createdBackups = [];

function pass(name, detail = "") {
  passed++;
  console.log(`PASS  ${name}${detail ? ` — ${detail}` : ""}`);
}
function fail(name, detail = "") {
  failed++;
  failures.push({ name, detail });
  console.log(`FAIL  ${name}${detail ? ` — ${detail}` : ""}`);
}
async function step(name, fn, timeoutMs = 180000) {
  const started = Date.now();
  let timer;
  try {
    const detail = await Promise.race([
      fn(),
      new Promise((_, rej) => {
        timer = setTimeout(() => rej(new Error(`步骤超时（${Math.round(timeoutMs / 1000)}s）`)), timeoutMs);
      }),
    ]);
    pass(name, `${detail || ""}${detail ? " · " : ""}${Date.now() - started}ms`);
    return true;
  } catch (err) {
    fail(name, err instanceof Error ? err.message : String(err));
    return false;
  } finally {
    clearTimeout(timer);
  }
}
function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function isPortOpen(port, host = "127.0.0.1") {
  return new Promise((resolve) => {
    const s = net.connect({ port, host });
    const done = (ok) => {
      s.destroy();
      resolve(ok);
    };
    s.setTimeout(700);
    s.once("connect", () => done(true));
    s.once("timeout", () => done(false));
    s.once("error", () => done(false));
  });
}

function runCmd(cmd, cmdArgs, { timeout = 300000, env } = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, cmdArgs, { cwd: ROOT, env: { ...process.env, ...(env || {}) }, stdio: ["ignore", "pipe", "pipe"] });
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

async function jsonReq(method, url, body, timeoutMs = 60000) {
  const res = await fetch(`${BASE}${url}`, {
    method,
    headers: body !== undefined ? { "Content-Type": "application/json" } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  return { status: res.status, ok: res.ok, data, text, headers: res.headers };
}

async function api(method, sub, body, timeoutMs = 60000) {
  return jsonReq(method, `/api/plugins/database-manager/api${sub}`, body, timeoutMs);
}

async function waitForServer(timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${BASE}/api/health`, { signal: AbortSignal.timeout(2500) });
      if (res.status === 200) return true;
    } catch {
      /* retry */
    }
    await sleep(250);
  }
  return false;
}

/* ------------------------------ 测试容器 ------------------------------ */

async function ensurePgContainer() {
  // 仅清理/操作本脚本专用容器；绝不触碰 ai-oss-postgres 与 5432/5433 端口。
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
      console.log(`[docker] ${PG_CONTAINER} 已就绪（127.0.0.1:${PG_PORT}）`);
      return;
    }
    await sleep(500);
  }
  throw new Error("测试容器启动超时");
}

async function removePgContainer() {
  await runCmd("docker", ["rm", "-f", PG_CONTAINER]);
  console.log(`[docker] 已删除测试容器 ${PG_CONTAINER}（未触碰 ai-oss-postgres）`);
}

/* ------------------------------ 服务进程 ------------------------------ */

async function startServer() {
  if (await isPortOpen(PORT)) throw new Error(`端口 ${PORT} 已被占用`);
  if (!SKIP_BUILD || !fs.existsSync(SERVER_BIN)) {
    console.log("[server] 正在构建 Go 二进制…");
    const goBuild = await runCmd("go", ["build", "-o", SERVER_BIN, "./cmd/nebula"]);
    if (goBuild.code !== 0) throw new Error(`Go 构建失败：\n${(goBuild.stderr || goBuild.stdout).slice(-1500)}`);
  }
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "nebula-dbmgr-verify-data-"));
  const logFd = fs.openSync(SERVER_LOG, "w");
  console.log(`[server] 启动 ${SERVER_BIN} -port ${PORT} -data-dir ${dataDir}`);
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
  console.log(`[server] 服务已就绪：${BASE}`);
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
}

/* ------------------------------ 主流程 ------------------------------ */

async function main() {
  let localMySQL = null;
  let exitCode = 0;
  try {
    await ensurePgContainer();
    await startServer();

    /* 0. 插件注册 */
    await step("插件注册：database-manager 内置启用，面板 DatabaseManagerPanel（native）", async () => {
      const list = await jsonReq("GET", "/api/plugins");
      assert(list.status === 200, `plugins=${list.status}`);
      const p = (list.data.plugins || []).find((x) => x.id === "database-manager");
      assert(p, "未找到 database-manager 插件");
      assert(p.enabled === true, "database-manager 应默认启用");
      assert(p.builtin === true, "database-manager 应为 builtin");
      const contrib = await jsonReq("GET", "/api/plugins/contributions");
      const panel = (contrib.data.panels || []).find((x) => x.pluginId === "database-manager" && x.id === "database-manager");
      assert(panel, "缺少 database-manager 面板贡献");
      assert(panel.type === "native" && panel.entry === "DatabaseManagerPanel", `面板配置异常：${JSON.stringify(panel)}`);
      const root = await api("GET", "/");
      assert(root.status === 200 && root.data.plugin === "database-manager", `API 根路径异常：${root.status}`);
      return `enabled=${p.enabled} panel=${panel.id}/${panel.entry} order=${panel.order}`;
    });

    /* 创建测试主机 */
    const key = fs.readFileSync(SSH_KEY_FILE, "utf8");
    const hostRes = await jsonReq("POST", "/api/hosts", {
      name: "数据库管理测试主机",
      host: "127.0.0.1",
      port: 22,
      username: "ubuntu",
      authType: "privateKey",
      privateKey: key,
      group: "测试环境",
      notes: "verify-dbmgr.mjs 自动化校验本地 SSH 测试主机",
    });
    assert(hostRes.status === 201 && hostRes.data?.host?.id, `创建测试主机失败：${hostRes.status} ${hostRes.text}`);
    hostId = hostRes.data.host.id;

    /* 1. /status + custom session */
    await step("GET /status：检测 postgresql/mysql 引擎与主机信息；POST /sessions 建立自定义 PG 连接", async () => {
      const st = await api("GET", `/status?hostId=${hostId}`);
      assert(st.status === 200, `status=${st.status} ${st.text}`);
      const engines = st.data.engines || [];
      assert(Array.isArray(engines) && engines.length === 2, `engines=${JSON.stringify(engines)}`);
      const pg = engines.find((e) => e.id === "postgresql");
      const my = engines.find((e) => e.id === "mysql");
      assert(pg, "缺少 postgresql 引擎");
      assert(pg.installed === true, "本机应检测到 psql 客户端（installed=true）");
      assert(typeof pg.active === "boolean" && typeof pg.canConnect === "boolean" && typeof pg.sudoAvailable === "boolean", "postgresql 字段缺失");
      assert(pg.port > 0, `pg port=${pg.port}`);
      assert(my, "缺少 mysql 引擎");
      assert(typeof my.installed === "boolean", "mysql.installed 应为 boolean");
      if (!my.installed) {
        assert(typeof my.connectError === "string" && my.connectError.includes("未检测到"), `未安装 mysql 时应给出中文提示，实际：${my.connectError}`);
      }
      assert(st.data.server?.hostname, "缺少 server.hostname");
      assert(st.data.server?.disk?.totalBytes > 0, "缺少 server.disk");
      // 无 sid 时调用 mysql（若未安装）应返回中文错误；若已安装则跳过该子断言
      const before = my.installed;
      // 创建自定义连接会话（密码仅存内存）
      const sess = await api("POST", "/sessions", {
        hostId,
        engine: "postgresql",
        mode: "custom",
        host: "127.0.0.1",
        port: PG_PORT,
        user: "postgres",
        password: PG_PASSWORD,
      });
      assert(sess.status === 200 && sess.data?.sessionId, `创建会话失败：${sess.status} ${sess.text}`);
      sid = sess.data.sessionId;
      assert(sid.length >= 32, `sessionId 长度异常：${sid}`);
      assert(!sess.text.includes(PG_PASSWORD), "会话响应不应包含密码明文");
      assert(sess.data.serverVersion && sess.data.serverVersion.includes("16"), `serverVersion=${sess.data.serverVersion}`);
      // 错误密码 → 400 中文
      const badSess = await api("POST", "/sessions", {
        hostId, engine: "postgresql", mode: "custom", host: "127.0.0.1", port: PG_PORT, user: "postgres", password: "WrongPass#000",
      });
      assert(badSess.status === 400 && typeof badSess.data.error === "string" && badSess.data.error.includes("连接数据库失败"), `错误密码会话应 400 中文，实际 ${badSess.status} ${badSess.text}`);
      // 带 sid 的 status 覆写为 custom 模式
      const st2 = await api("GET", `/status?hostId=${hostId}&sid=${sid}`);
      assert(st2.status === 200, `status(sid)=${st2.status}`);
      const pg2 = (st2.data.engines || []).find((e) => e.id === "postgresql");
      assert(pg2.mode === "custom" && pg2.active === true && pg2.canConnect === true && pg2.port === PG_PORT, `custom 引擎状态异常：${JSON.stringify(pg2)}`);
      assert(pg2.customHost === "127.0.0.1" && pg2.customPort === PG_PORT, "custom 连接信息缺失");
      // 无效 sid → 400
      const badStatus = await api("GET", `/status?hostId=${hostId}&sid=deadbeefdeadbeef`);
      assert(badStatus.status === 400 && badStatus.data.error.includes("会话"), `无效 sid 应 400，实际 ${badStatus.status}`);
      // 缺少 hostId → 400
      const noHost = await api("GET", "/status");
      assert(noHost.status === 400, `缺 hostId 应 400，实际 ${noHost.status}`);
      return `pg installed=${pg.installed} active=${pg.active} v=${pg.serverVersion || pg.version}; mysql installed=${my.installed} active=${my.active}; custom pg16 session ok; 错误密码 400`;
    });

    /* 2. 数据库 */
    await step("数据库：GET /databases 含 postgres；create → 重复 409 → 列表含新库 → 非法名 400", async () => {
      const list0 = await api("GET", `/databases?hostId=${hostId}&engine=postgresql&sid=${sid}`);
      assert(list0.status === 200 && list0.data.engine === "postgresql", `databases=${list0.status}`);
      assert(list0.data.databases.some((d) => d.name === "postgres" && d.isSystem === true), `缺少 postgres 系统库：${list0.text}`);
      const c = await api("POST", "/databases/create", { hostId, engine: "postgresql", sid, name: DB_NAME });
      assert(c.status === 200 && c.data.ok === true && c.data.name === DB_NAME, `create=${c.status} ${c.text}`);
      const dup = await api("POST", "/databases/create", { hostId, engine: "postgresql", sid, name: DB_NAME });
      assert(dup.status === 409 && dup.data.error.includes("已存在"), `重复创建应 409 中文，实际 ${dup.status} ${dup.text}`);
      const list1 = await api("GET", `/databases?hostId=${hostId}&engine=postgresql&sid=${sid}`);
      const db = list1.data.databases.find((d) => d.name === DB_NAME);
      assert(db, "新库未出现在列表");
      assert(db.owner === "postgres" && db.encoding === "UTF8" && db.sizeBytes > 0 && db.isSystem === false, `新库元数据异常：${JSON.stringify(db)}`);
      assert(typeof db.sizeHuman === "string" && /B|KB|MB|GB/.test(db.sizeHuman), `sizeHuman=${db.sizeHuman}`);
      for (const badName of ['evil";drop', "bad;drop", "BadUpper", "a b", "a'b"]) {
        const r = await api("POST", "/databases/create", { hostId, engine: "postgresql", sid, name: badName });
        assert(r.status === 400, `非法库名 ${badName} 应 400，实际 ${r.status} ${r.text}`);
        assert(r.data.error.includes("不合法"), `非法库名错误信息：${r.data.error}`);
      }
      return `库 ${DB_NAME} 创建成功（owner=${db.owner} enc=${db.encoding} size=${db.sizeHuman}）；重复 409；非法名 400`;
    });

    /* 3. 用户 */
    await step("用户：create(nebula_user, all) → 列表含该用户 → 重复 409 → 修改密码 → 密码不出现在响应", async () => {
      const c = await api("POST", "/users/create", {
        hostId, engine: "postgresql", sid, username: DB_USER, password: USER_PASS, privileges: "all", database: DB_NAME,
      });
      assert(c.status === 200 && c.data.ok === true && c.data.username === DB_USER, `users/create=${c.status} ${c.text}`);
      assert(!c.text.includes(USER_PASS), "创建用户响应不应包含密码");
      // 弱密码 / 非法用户名 / 非法权限
      const weak = await api("POST", "/users/create", { hostId, engine: "postgresql", sid, username: "weak_user", password: "123" });
      assert(weak.status === 400 && weak.data.error.includes("密码"), `弱密码应 400：${weak.status} ${weak.text}`);
      const badUser = await api("POST", "/users/create", { hostId, engine: "postgresql", sid, username: "bad user;", password: "GoodPass#1" });
      assert(badUser.status === 400 && badUser.data.error.includes("不合法"), `非法用户名应 400：${badUser.status} ${badUser.text}`);
      const dup = await api("POST", "/users/create", { hostId, engine: "postgresql", sid, username: DB_USER, password: USER_PASS, privileges: "all", database: DB_NAME });
      assert(dup.status === 409 && dup.data.error.includes("已存在"), `重复用户应 409，实际 ${dup.status} ${dup.text}`);
      const list = await api("GET", `/users?hostId=${hostId}&engine=postgresql&sid=${sid}`);
      assert(list.status === 200, `users=${list.status}`);
      const u = list.data.users.find((x) => x.name === DB_USER);
      assert(u && u.canLogin === true && u.isAdmin === false && u.system === false, `用户信息异常：${JSON.stringify(u)}`);
      const postgres = list.data.users.find((x) => x.name === "postgres");
      assert(postgres && postgres.isAdmin === true && postgres.system === true, "postgres 应为系统管理员");
      const pw = await api("POST", "/users/password", { hostId, engine: "postgresql", sid, username: DB_USER, password: USER_PASS2 });
      assert(pw.status === 200 && pw.data.ok === true, `password=${pw.status} ${pw.text}`);
      assert(!pw.text.includes(USER_PASS2), "改密响应不应包含密码");
      const sysPw = await api("POST", "/users/password", { hostId, engine: "postgresql", sid, username: "postgres", password: "NewPass#789" });
      assert(sysPw.status === 400, `修改系统用户密码应 400，实际 ${sysPw.status}`);
      return `用户 ${DB_USER} 创建/列出/改密成功，重复 409，弱密码/非法名 400`;
    });

    /* 4. SQL 控制台 */
    await step("SQL 控制台：建表/插入/只读拒绝/查询中文与 NULL/错误 SQL/多语句/COPY PROGRAM/\\! 全部符合预期", async () => {
      const q = (sql, readonly, extra = {}) =>
        api("POST", "/query", { hostId, engine: "postgresql", sid, database: DB_NAME, sql, readonly, ...extra });
      const create = await q("CREATE TABLE items (id serial primary key, name text not null, price numeric(10,2), note text)", false);
      assert(create.status === 200 && create.data.ok === true, `CREATE=${create.status} ${create.text}`);
      assert(create.data.message === "CREATE TABLE", `CREATE message=${create.data.message}`);
      const ins = await q("INSERT INTO items (name, price, note) VALUES ('apple', 1.50, 'red'), ('banana', 0.75, NULL), ('中文名称', 9.99, 'test')", false);
      assert(ins.status === 200 && ins.data.ok === true, `INSERT=${ins.status} ${ins.text}`);
      assert(ins.data.affectedRows === 3 || ins.data.rowCount === 3, `INSERT affectedRows=${ins.data.affectedRows} rowCount=${ins.data.rowCount}`);
      assert(ins.data.message && ins.data.message.startsWith("INSERT"), `INSERT message=${ins.data.message}`);
      // 只读拒绝写
      const roIns = await q("INSERT INTO items (name) VALUES ('blocked')", true);
      assert(roIns.status === 400 && roIns.data.error.includes("只读模式"), `只读拒绝应 400 中文：${roIns.status} ${roIns.text}`);
      const roDrop = await q("DROP TABLE items", true);
      assert(roDrop.status === 400 && roDrop.data.error.includes("只读模式"), `只读 DROP 应 400：${roDrop.status}`);
      // 默认 readonly（不传 readonly 字段）也应是只读
      const roDefault = await api("POST", "/query", { hostId, engine: "postgresql", sid, database: DB_NAME, sql: "DELETE FROM items" });
      assert(roDefault.status === 400 && roDefault.data.error.includes("只读模式"), `默认只读应拒绝 DELETE：${roDefault.status} ${roDefault.text}`);
      // SELECT
      const sel = await q("SELECT * FROM items ORDER BY id", true);
      assert(sel.status === 200 && sel.data.ok === true, `SELECT=${sel.status} ${sel.text}`);
      assert(Array.isArray(sel.data.columns) && sel.data.columns.join(",") === "id,name,price,note", `columns=${JSON.stringify(sel.data.columns)}`);
      assert(sel.data.rowCount === 3 && sel.data.rows.length === 3, `rowCount=${sel.data.rowCount}`);
      assert(sel.data.rows[0][1] === "apple" && sel.data.rows[0][3] === "red", `row0=${JSON.stringify(sel.data.rows[0])}`);
      assert(sel.data.rows[1][3] === null, `NULL 应解析为 null：${JSON.stringify(sel.data.rows[1])}`);
      assert(sel.data.rows[2][1] === "中文名称" && sel.data.rows[2][2] === "9.99", `中文行=${JSON.stringify(sel.data.rows[2])}`);
      assert(typeof sel.data.durationMs === "number" && sel.data.truncated === false, "缺少 durationMs/truncated");
      // maxRows 截断
      const lim = await q("SELECT * FROM items ORDER BY id", true, { maxRows: 2 });
      assert(lim.status === 200 && lim.data.rows.length === 2 && lim.data.truncated === true, `maxRows 截断异常：${lim.text}`);
      // WITH / SHOW 只读允许
      const withQ = await q("WITH x AS (SELECT count(*) AS c FROM items) SELECT c FROM x", true);
      assert(withQ.status === 200 && withQ.data.rows[0][0] === "3", `WITH=${withQ.status} ${withQ.text}`);
      const show = await q("SHOW server_version", true);
      assert(show.status === 200 && show.data.rows.length === 1, `SHOW=${show.status} ${show.text}`);
      // 错误 SQL
      const bad = await q("SELECT * FROM no_such_table", true);
      assert(bad.status === 400, `错误 SQL 应 400，实际 ${bad.status}`);
      assert(bad.data.error.startsWith("SQL 错误：") && bad.data.error.includes("no_such_table"), `错误摘要=${bad.data.error}`);
      assert(typeof bad.data.details === "string" && bad.data.details.includes("ERROR"), `缺少 details：${bad.data.details}`);
      // 多语句
      const multi = await q("SELECT 1; DROP TABLE items", true);
      assert(multi.status === 400 && multi.data.error.includes("一条 SQL"), `多语句应 400：${multi.status} ${multi.text}`);
      const multi2 = await q("SELECT 1; SELECT 2", false);
      assert(multi2.status === 400 && multi2.data.error.includes("一条 SQL"), `非只读多语句应 400：${multi2.status}`);
      // 高危
      const copy = await q("COPY items TO PROGRAM 'id'", true);
      assert(copy.status === 400 && copy.data.error.includes("禁止"), `COPY PROGRAM 应 400 禁止：${copy.status} ${copy.text}`);
      const copy2 = await q("COPY items TO PROGRAM 'id'", false);
      assert(copy2.status === 400 && copy2.data.error.includes("禁止"), `非只读 COPY PROGRAM 也应 400：${copy2.status}`);
      const meta = await q("\\! ls", true);
      assert(meta.status === 400 && meta.data.error.includes("禁止"), `\\! 应 400 禁止：${meta.status} ${meta.text}`);
      const readFile = await q("SELECT pg_read_file('/etc/passwd')", true);
      assert(readFile.status === 400 && readFile.data.error.includes("禁止"), `pg_read_file 应 400：${readFile.status}`);
      // 引号内关键字不误判
      const quoted = await q("SELECT 'INSERT DROP TABLE' AS s", true);
      assert(quoted.status === 200 && quoted.data.rows[0][0] === "INSERT DROP TABLE", `引号内关键字被误判：${quoted.status} ${quoted.text}`);
      // 空 SQL
      const empty = await q("   ", true);
      assert(empty.status === 400, `空 SQL 应 400：${empty.status}`);
      // 表仍存在（多语句中的 DROP 未执行）
      const cnt = await q("SELECT count(*) FROM items", true);
      assert(cnt.data.rows[0][0] === "3", `items 行数应仍为 3：${cnt.text}`);
      // 大字段截断与中文保存到表数据接口（后续步骤验证）
      return `CREATE/INSERT(3行)/SELECT(中文+NULL)/只读拒绝/错误 400/多语句 400/COPY PROGRAM 400/\\! 400；maxRows 截断 OK`;
    });

    /* 5. 表与数据 */
    await step("表：/tables 含 items；/table/schema 列/主键/索引/DDL；/table/data 分页/排序/搜索/非法 orderBy 400", async () => {
      const tables = await api("GET", `/tables?hostId=${hostId}&engine=postgresql&sid=${sid}&database=${DB_NAME}`);
      assert(tables.status === 200 && tables.data.database === DB_NAME, `tables=${tables.status} ${tables.text}`);
      const items = tables.data.tables.find((t) => t.name === "items");
      assert(items, `tables 缺少 items：${tables.text}`);
      assert(items.schema === "public" && items.type === "table" && items.sizeBytes > 0, `items 元数据：${JSON.stringify(items)}`);
      assert(items.columns === 4, `items.columns=${items.columns}`);
      // 建一个 view 验证类型
      const v = await api("POST", "/query", { hostId, engine: "postgresql", sid, database: DB_NAME, sql: "CREATE VIEW cheap_items AS SELECT id, name FROM items WHERE price < 5", readonly: false });
      assert(v.status === 200, `CREATE VIEW=${v.status} ${v.text}`);
      const tables2 = await api("GET", `/tables?hostId=${hostId}&engine=postgresql&sid=${sid}&database=${DB_NAME}`);
      const view = tables2.data.tables.find((t) => t.name === "cheap_items");
      assert(view && view.type === "view", `view 未识别：${JSON.stringify(view)}`);
      const seq = tables2.data.tables.find((t) => t.type === "sequence");
      assert(seq, "sequence 未列出");

      const schema = await api("GET", `/table/schema?hostId=${hostId}&engine=postgresql&sid=${sid}&database=${DB_NAME}&table=items`);
      assert(schema.status === 200, `schema=${schema.status} ${schema.text}`);
      const cols = schema.data.columns || [];
      assert(cols.map((c) => c.name).join(",") === "id,name,price,note", `columns=${cols.map((c) => c.name)}`);
      const idCol = cols.find((c) => c.name === "id");
      assert(idCol.primaryKey === true && idCol.nullable === false && idCol.autoIncrement === true, `id 列属性：${JSON.stringify(idCol)}`);
      assert(cols.find((c) => c.name === "name").nullable === false, "name 应 NOT NULL");
      assert(cols.find((c) => c.name === "price").nullable === true, "price 应可空");
      const idx = schema.data.indexes || [];
      const pkIdx = idx.find((i) => i.primary === true);
      assert(pkIdx && pkIdx.columns.includes("id") && pkIdx.unique === true, `主键索引：${JSON.stringify(idx)}`);
      assert(Array.isArray(schema.data.foreignKeys), "缺少 foreignKeys 数组");
      assert(typeof schema.data.ddl === "string" && schema.data.ddl.includes("CREATE TABLE"), "缺少 DDL");
      // 不存在的表 → 404
      const missing = await api("GET", `/table/schema?hostId=${hostId}&engine=postgresql&sid=${sid}&database=${DB_NAME}&table=no_such_table`);
      assert(missing.status === 404, `不存在的表应 404，实际 ${missing.status} ${missing.text}`);

      const d = (q) => api("GET", `/table/data?hostId=${hostId}&engine=postgresql&sid=${sid}&database=${DB_NAME}&table=items&${q}`);
      const p1 = await d("page=1&pageSize=2");
      assert(p1.status === 200 && p1.data.total === 3 && p1.data.rows.length === 2 && p1.data.totalPages === 2, `p1=${JSON.stringify({ total: p1.data.total, rows: p1.data.rows?.length, tp: p1.data.totalPages, err: p1.data.error })}`);
      assert(p1.data.page === 1 && p1.data.pageSize === 2, "分页元数据异常");
      assert(p1.data.rows[1][3] === null, "page1 第二行 note 应为 null");
      const p2 = await d("page=2&pageSize=2");
      assert(p2.status === 200 && p2.data.rows.length === 1 && p2.data.rows[0][1] === "中文名称", `p2=${p2.text}`);
      const sorted = await d("orderBy=price&orderDir=desc");
      assert(sorted.status === 200 && sorted.data.rows[0][1] === "中文名称" && sorted.data.rows[0][2] === "9.99", `desc 首行=${JSON.stringify(sorted.data.rows[0])}`);
      const asc = await d("orderBy=price&orderDir=asc");
      assert(asc.status === 200 && asc.data.rows[0][1] === "banana", `asc 首行=${JSON.stringify(asc.data.rows[0])}`);
      const search = await d("search=apple");
      assert(search.status === 200 && search.data.rows.length === 1 && search.data.total === 1 && search.data.rows[0][1] === "apple", `search=${search.text}`);
      const searchCN = await d("search=" + encodeURIComponent("中文"));
      assert(searchCN.status === 200 && searchCN.data.rows.length === 1 && searchCN.data.rows[0][1] === "中文名称", `中文搜索=${searchCN.text}`);
      const badOrder = await d("orderBy=nope");
      assert(badOrder.status === 400 && badOrder.data.error.includes("排序"), `非法 orderBy 应 400：${badOrder.status} ${badOrder.text}`);
      const badOrder2 = await d("orderBy=" + encodeURIComponent("id;drop table items"));
      assert(badOrder2.status === 400, `注入 orderBy 应 400：${badOrder2.status} ${badOrder2.text}`);
      const badDir = await d("orderBy=id&orderDir=sideways");
      assert(badDir.status === 400, `非法 orderDir 应 400：${badDir.status}`);
      const badTable = await api("GET", `/table/data?hostId=${hostId}&engine=postgresql&sid=${sid}&database=${DB_NAME}&table=${encodeURIComponent("items;drop")}`);
      assert(badTable.status === 400, `非法表名应 400：${badTable.status}`);
      const ddl = await api("GET", `/table/schema?hostId=${hostId}&engine=postgresql&sid=${sid}&database=${DB_NAME}&table=cheap_items`);
      assert(ddl.status === 200 && ddl.data.type === "view", `view schema=${ddl.status} ${ddl.text}`);
      return `tables(含 table/view/sequence)；schema 4 列+PK+DDL；分页 3→2+1、排序 desc 首行中文、搜索 apple/中文各 1 行；非法 orderBy/orderDir/table 400`;
    });

    /* 6. 备份恢复 */
    let backupFile = "";
    await step("备份/恢复：备份→下载(gzip 可解含 CREATE TABLE/INSERT)→删数据→恢复→行数回到 3；confirm/非法文件名校验；删除备份", async () => {
      const b = await api("POST", "/backup", { hostId, engine: "postgresql", sid, database: DB_NAME });
      assert(b.status === 200 && b.data.ok === true, `backup=${b.status} ${b.text}`);
      backupFile = b.data.file;
      assert(/^nebula-db-nebula_db_test-\d{8}-\d{6}\.sql\.gz$/.test(backupFile), `备份文件名异常：${backupFile}`);
      assert(b.data.sizeBytes > 0 && typeof b.data.durationMs === "number", `backup 元数据：${JSON.stringify(b.data)}`);
      const stat = await runCmd("stat", ["-c", "%a %U %s", `/var/backups/nebula-db/${backupFile}`]);
      assert(stat.code === 0, `备份文件不存在：${stat.stderr}`);
      const [mode, owner, size] = stat.stdout.trim().split(/\s+/);
      assert(mode === "600", `备份文件权限应为 600，实际 ${mode}`);
      const dirStat = await runCmd("stat", ["-c", "%a", "/var/backups/nebula-db"]);
      assert(dirStat.stdout.trim() === "700", `备份目录权限应为 700，实际 ${dirStat.stdout.trim()}`);
      assert(Number(size) === b.data.sizeBytes, "备份文件大小与响应不一致");

      const list = await api("GET", `/backups?hostId=${hostId}&engine=postgresql&sid=${sid}&database=${DB_NAME}`);
      assert(list.status === 200, `backups=${list.status}`);
      const row = list.data.backups.find((x) => x.file === backupFile);
      assert(row && row.database === DB_NAME && row.sizeBytes === b.data.sizeBytes && row.compressed === true, `backups 列表异常：${list.text}`);
      assert(row.createdAt && row.mtime > 0, "备份时间缺失");

      // 下载
      const dl = await fetch(`${API}/backup/download?hostId=${hostId}&engine=postgresql&sid=${sid}&file=${encodeURIComponent(backupFile)}`);
      assert(dl.status === 200, `download=${dl.status}`);
      assert((dl.headers.get("content-type") || "").includes("gzip"), `download content-type=${dl.headers.get("content-type")}`);
      assert((dl.headers.get("content-disposition") || "").includes("attachment"), "缺少 Content-Disposition attachment");
      const buf = Buffer.from(await dl.arrayBuffer());
      assert(buf.length === b.data.sizeBytes, `下载大小 ${buf.length} != ${b.data.sizeBytes}`);
      const { gunzipSync } = await import("node:zlib");
      const sqlText = gunzipSync(buf).toString("utf8");
      assert(sqlText.includes("CREATE TABLE") && sqlText.includes("INSERT INTO"), "备份内容缺少 CREATE TABLE / INSERT");
      assert(sqlText.includes("中文名称"), "备份内容缺少中文数据");
      // 非法文件名下载 400
      const badDl = await api("GET", `/backup/download?hostId=${hostId}&sid=${sid}&file=${encodeURIComponent("../etc/passwd")}`);
      assert(badDl.status === 400, `非法下载文件名应 400：${badDl.status}`);
      const missingDl = await api("GET", `/backup/download?hostId=${hostId}&sid=${sid}&file=nebula-db-x-20200101-000000.sql.gz`);
      assert(missingDl.status === 404, `不存在备份下载应 404：${missingDl.status}`);

      // 删除数据
      const del = await api("POST", "/query", { hostId, engine: "postgresql", sid, database: DB_NAME, sql: "DELETE FROM items", readonly: false });
      assert(del.status === 200 && del.data.affectedRows === 3, `DELETE=${del.status} ${del.text}`);
      const c0 = await api("POST", "/query", { hostId, engine: "postgresql", sid, database: DB_NAME, sql: "SELECT count(*) FROM items", readonly: true });
      assert(c0.data.rows[0][0] === "0", "删除后应为 0 行");
      // 恢复需 confirm
      const noConfirm = await api("POST", "/restore", { hostId, engine: "postgresql", sid, database: DB_NAME, file: backupFile });
      assert(noConfirm.status === 400 && noConfirm.data.error.includes("confirm"), `无 confirm 恢复应 400：${noConfirm.status} ${noConfirm.text}`);
      const badFile = await api("POST", "/restore", { hostId, engine: "postgresql", sid, database: DB_NAME, file: "../../etc/passwd", confirm: true });
      assert(badFile.status === 400 && badFile.data.error.includes("不合法"), `非法恢复文件名应 400：${badFile.status} ${badFile.text}`);
      const badFile2 = await api("POST", "/restore", { hostId, engine: "postgresql", sid, database: DB_NAME, file: "nebula-db-x-20200101-000000.sql.gz", confirm: true });
      assert(badFile2.status === 404, `不存在备份恢复应 404：${badFile2.status}`);
      // 恢复
      const r = await api("POST", "/restore", { hostId, engine: "postgresql", sid, database: DB_NAME, file: backupFile, confirm: true });
      assert(r.status === 200 && r.data.ok === true, `restore=${r.status} ${r.text}`);
      const c1 = await api("POST", "/query", { hostId, engine: "postgresql", sid, database: DB_NAME, sql: "SELECT count(*) FROM items", readonly: true });
      assert(c1.data.rows[0][0] === "3", `恢复后行数应回到 3，实际 ${c1.text}`);
      const sel = await api("POST", "/query", { hostId, engine: "postgresql", sid, database: DB_NAME, sql: "SELECT name FROM items ORDER BY id", readonly: true });
      assert(sel.data.rows[2][0] === "中文名称", "恢复后中文行缺失");
      // 未压缩备份
      const plain = await api("POST", "/backup", { hostId, engine: "postgresql", sid, database: DB_NAME, compress: false });
      assert(plain.status === 200 && plain.data.file.endsWith(".sql"), `未压缩备份=${plain.status} ${plain.text}`);
      createdBackups.push(plain.data.file);
      const plainDl = await fetch(`${API}/backup/download?hostId=${hostId}&engine=postgresql&sid=${sid}&file=${encodeURIComponent(plain.data.file)}`);
      assert(plainDl.status === 200, "未压缩备份下载失败");
      const plainText = await plainDl.text();
      assert(plainText.includes("CREATE TABLE") && plainText.includes("INSERT INTO"), "未压缩备份内容异常");
      // 删除未压缩备份
      const delb = await api("POST", "/backup/delete", { hostId, engine: "postgresql", sid, file: plain.data.file });
      assert(delb.status === 200 && delb.data.ok === true, `backup/delete=${delb.status} ${delb.text}`);
      const delBad = await api("POST", "/backup/delete", { hostId, engine: "postgresql", sid, file: "../x" });
      assert(delBad.status === 400, `非法删除文件名应 400：${delBad.status}`);
      const list2 = await api("GET", `/backups?hostId=${hostId}&engine=postgresql&sid=${sid}`);
      assert(!list2.data.backups.some((x) => x.file === plain.data.file), "删除后备份仍在列表");
      return `备份 ${backupFile}（${b.data.sizeBytes}B, 0600, dir 0700）；下载 gzip 解压含 CREATE TABLE/INSERT/中文；删数据→恢复 3 行；confirm/非法名/不存在校验；备份删除成功`;
    });

    /* 7. 删除库/用户 + 系统库保护 */
    await step("删除：drop db 需 confirm、禁止系统库；drop user 需 confirm、禁止系统用户", async () => {
      // 先更新用户所有权：把 items 等 owner 转给 postgres 以便删除用户（当前表 owner 为 postgres，因为连接用户是 postgres）
      // nebula_user 被授予了 nebula_db_test 的权限，需先 REVOKE 或先删库再删用户
      const noConfirm = await api("POST", "/databases/drop", { hostId, engine: "postgresql", sid, name: DB_NAME });
      assert(noConfirm.status === 400 && noConfirm.data.error.includes("confirm"), `缺 confirm 删库应 400：${noConfirm.status} ${noConfirm.text}`);
      const sys = await api("POST", "/databases/drop", { hostId, engine: "postgresql", sid, name: "postgres", confirm: true });
      assert(sys.status === 400 && sys.data.error.includes("禁止"), `删系统库应 400：${sys.status} ${sys.text}`);
      const sysTpl = await api("POST", "/databases/drop", { hostId, engine: "postgresql", sid, name: "template1", confirm: true });
      assert(sysTpl.status === 400, `删 template1 应 400：${sysTpl.status}`);
      const dropUserNo = await api("POST", "/users/drop", { hostId, engine: "postgresql", sid, username: DB_USER });
      assert(dropUserNo.status === 400 && dropUserNo.data.error.includes("confirm"), `缺 confirm 删用户应 400：${dropUserNo.status} ${dropUserNo.text}`);
      const dropSysUser = await api("POST", "/users/drop", { hostId, engine: "postgresql", sid, username: "postgres", confirm: true });
      assert(dropSysUser.status === 400 && dropSysUser.data.error.includes("禁止"), `删系统用户应 400：${dropSysUser.status} ${dropSysUser.text}`);
      // 删库
      const dropDb = await api("POST", "/databases/drop", { hostId, engine: "postgresql", sid, name: DB_NAME, confirm: true });
      assert(dropDb.status === 200 && dropDb.data.ok === true, `drop db=${dropDb.status} ${dropDb.text}`);
      const list = await api("GET", `/databases?hostId=${hostId}&engine=postgresql&sid=${sid}`);
      assert(!list.data.databases.some((d) => d.name === DB_NAME), "删除后库仍在列表");
      const dropDb2 = await api("POST", "/databases/drop", { hostId, engine: "postgresql", sid, name: DB_NAME, confirm: true });
      assert(dropDb2.status === 404, `重复删库应 404：${dropDb2.status}`);
      const dropUser = await api("POST", "/users/drop", { hostId, engine: "postgresql", sid, username: DB_USER, confirm: true });
      assert(dropUser.status === 200 && dropUser.data.ok === true, `drop user=${dropUser.status} ${dropUser.text}`);
      const users = await api("GET", `/users?hostId=${hostId}&engine=postgresql&sid=${sid}`);
      assert(!users.data.users.some((u) => u.name === DB_USER), "删除后用户仍在列表");
      const dropUser2 = await api("POST", "/users/drop", { hostId, engine: "postgresql", sid, username: DB_USER, confirm: true });
      assert(dropUser2.status === 404, `重复删用户应 404：${dropUser2.status}`);
      return `drop db/user confirm 校验、系统库 postgres/template1 与系统用户 postgres 保护、删除成功、重复删除 404`;
    });

    /* 7b. 已保存查询 & 慢查询 & 会话销毁 */
    await step("加分项：收藏查询 CRUD（<DataDir>/dbmgr.json）、/slow-queries 可空结构、DELETE /sessions 销毁会话", async () => {
      const add = await api("POST", "/saved-queries", { hostId, engine: "postgresql", database: "postgres", name: "查看表", sql: "SELECT tablename FROM pg_tables LIMIT 5" });
      assert(add.status === 201 && add.data.ok === true && add.data.query?.id, `saved add=${add.status} ${add.text}`);
      const list = await api("GET", `/saved-queries?hostId=${hostId}&engine=postgresql`);
      assert(list.status === 200 && list.data.queries.some((q) => q.id === add.data.query.id && q.name === "查看表"), `saved list=${list.text}`);
      const savedFile = path.join(dataDir, "dbmgr.json");
      assert(fs.existsSync(savedFile), "未生成 <DataDir>/dbmgr.json");
      const mode = (fs.statSync(savedFile).mode & 0o777).toString(8);
      assert(mode === "600", `dbmgr.json 权限应为 600，实际 ${mode}`);
      assert(!fs.readFileSync(savedFile, "utf8").includes(PG_PASSWORD), "dbmgr.json 不应包含会话密码");
      const del = await api("DELETE", `/saved-queries/${add.data.query.id}`);
      assert(del.status === 200 && del.data.ok === true, `saved delete=${del.status} ${del.text}`);
      const del2 = await api("DELETE", `/saved-queries/${add.data.query.id}`);
      assert(del2.status === 404, `重复删除收藏应 404：${del2.status}`);

      const slow = await api("GET", `/slow-queries?hostId=${hostId}&engine=postgresql&limit=10`);
      assert(slow.status === 200 && slow.data.engine === "postgresql", `slow=${slow.status} ${slow.text}`);
      assert(Array.isArray(slow.data.slowQueries) && Array.isArray(slow.data.activity) && Array.isArray(slow.data.databaseStats), "slow 结构缺少数组");
      assert(typeof slow.data.source === "string" && slow.data.source.length > 0, "slow.source 缺失");

      // 会话销毁
      const tmpSess = await api("POST", "/sessions", {
        hostId, engine: "postgresql", mode: "custom", host: "127.0.0.1", port: PG_PORT, user: "postgres", password: PG_PASSWORD,
      });
      assert(tmpSess.status === 200, "创建临时会话失败");
      const tmpSid = tmpSess.data.sessionId;
      const delSess = await api("DELETE", `/sessions/${tmpSid}`);
      assert(delSess.status === 200 && delSess.data.ok === true, `DELETE /sessions=${delSess.status} ${delSess.text}`);
      const afterDel = await api("GET", `/databases?hostId=${hostId}&engine=postgresql&sid=${tmpSid}`);
      assert(afterDel.status === 400 && afterDel.data.error.includes("会话"), `销毁后使用会话应 400：${afterDel.status} ${afterDel.text}`);
      const delSess2 = await api("DELETE", `/sessions/${tmpSid}`);
      assert(delSess2.status === 404, `重复销毁会话应 404：${delSess2.status}`);
      return `saved-queries CRUD + dbmgr.json(600)；slow-queries source=${slow.data.source}；会话销毁后 400/重复 404`;
    });

    /* 12. 可选 MySQL 真实测试（本机 mysql 可用时） */
    const stMy = await api("GET", `/status?hostId=${hostId}`);
    const my = (stMy.data.engines || []).find((e) => e.id === "mysql");
    if (my && my.installed && my.canConnect) {
      localMySQL = my;
      await step("本机 MySQL 真实路径：建库/建用户/查询/表/数据/备份/恢复/慢查询/删库删用户", async () => {
        // 清理历史遗留
        await api("POST", "/databases/drop", { hostId, engine: "mysql", name: MYSQL_DB, confirm: true }).catch(() => {});
        await api("POST", "/users/drop", { hostId, engine: "mysql", username: MYSQL_USER, host: "localhost", confirm: true }).catch(() => {});
        const cdb = await api("POST", "/databases/create", { hostId, engine: "mysql", name: MYSQL_DB });
        assert(cdb.status === 200 && cdb.data.ok === true, `mysql create db=${cdb.status} ${cdb.text}`);
        const cdbDup = await api("POST", "/databases/create", { hostId, engine: "mysql", name: MYSQL_DB });
        assert(cdbDup.status === 409 && cdbDup.data.error.includes("已存在"), `mysql 重复库应 409：${cdbDup.status}`);
        const dbs = await api("GET", `/databases?hostId=${hostId}&engine=mysql`);
        assert(dbs.status === 200 && dbs.data.databases.some((d) => d.name === MYSQL_DB), `mysql 库列表缺新库：${dbs.text}`);
        assert(dbs.data.databases.some((d) => d.name === "mysql" && d.isSystem), "mysql 系统库标记缺失");
        // 用户
        const cu = await api("POST", "/users/create", { hostId, engine: "mysql", username: MYSQL_USER, password: MYSQL_PASS, privileges: "all", database: MYSQL_DB, host: "localhost" });
        assert(cu.status === 200 && cu.data.ok === true && cu.data.host === "localhost", `mysql 建用户=${cu.status} ${cu.text}`);
        assert(!cu.text.includes(MYSQL_PASS), "mysql 建用户响应含密码");
        const cuDup = await api("POST", "/users/create", { hostId, engine: "mysql", username: MYSQL_USER, password: MYSQL_PASS, privileges: "all", database: MYSQL_DB, host: "localhost" });
        assert(cuDup.status === 409, `mysql 重复用户应 409：${cuDup.status}`);
        const pwu = await api("POST", "/users/password", { hostId, engine: "mysql", username: MYSQL_USER, host: "localhost", password: "MyPass#2027" });
        assert(pwu.status === 200 && pwu.data.ok === true, `mysql 改密=${pwu.status} ${pwu.text}`);
        const users = await api("GET", `/users?hostId=${hostId}&engine=mysql`);
        assert(users.status === 200 && users.data.users.some((u) => u.name === MYSQL_USER && u.host === "localhost"), `mysql 用户列表缺新用户：${users.text}`);
        assert(users.data.users.some((u) => u.name === "root" && u.system === true), "mysql root 未标记系统用户");
        // 查询控制台
        const q = (sql, readonly) => api("POST", "/query", { hostId, engine: "mysql", database: MYSQL_DB, sql, readonly });
        const ct = await q("CREATE TABLE items (id int auto_increment primary key, name varchar(50) not null, price decimal(10,2), note text)", false);
        assert(ct.status === 200 && ct.data.ok === true, `mysql CREATE=${ct.status} ${ct.text}`);
        const ins = await q("INSERT INTO items (name, price, note) VALUES ('apple', 1.50, 'red'), ('banana', 0.75, NULL), ('中文名称', 9.99, 'tab\\there')", false);
        assert(ins.status === 200 && ins.data.affectedRows === 3, `mysql INSERT=${ins.status} ${ins.text}`);
        const ro = await q("DELETE FROM items", true);
        assert(ro.status === 400 && ro.data.error.includes("只读模式"), `mysql 只读拒绝=${ro.status} ${ro.text}`);
        const sel = await q("SELECT * FROM items ORDER BY id", true);
        assert(sel.status === 200 && sel.data.rowCount === 3, `mysql SELECT=${sel.status} ${sel.text}`);
        assert(sel.data.rows[0][1] === "apple" && sel.data.rows[1][3] === null && sel.data.rows[2][1] === "中文名称", `mysql 行=${JSON.stringify(sel.data.rows)}`);
        assert(sel.data.rows[2][3] === "tab\there", `mysql tab 转义=${JSON.stringify(sel.data.rows[2][3])}`);
        const outfile = await q("SELECT * FROM items INTO OUTFILE '/tmp/nebula_x'", false);
        assert(outfile.status === 400 && outfile.data.error.includes("禁止"), `mysql INTO OUTFILE 应 400：${outfile.status} ${outfile.text}`);
        const bad = await q("SELECT * FROM nope_table", true);
        assert(bad.status === 400 && bad.data.error.startsWith("SQL 错误：") && bad.data.error.includes("1146"), `mysql 错误 SQL=${bad.status} ${bad.data?.error}`);
        const multi = await q("SELECT 1; DROP TABLE items", true);
        assert(multi.status === 400 && multi.data.error.includes("一条 SQL"), `mysql 多语句应 400：${multi.status}`);
        // 表/结构/数据
        const tables = await api("GET", `/tables?hostId=${hostId}&engine=mysql&database=${MYSQL_DB}`);
        assert(tables.status === 200 && tables.data.tables.some((t) => t.name === "items" && t.type === "table"), `mysql tables=${tables.status} ${tables.text}`);
        const schema = await api("GET", `/table/schema?hostId=${hostId}&engine=mysql&database=${MYSQL_DB}&table=items`);
        assert(schema.status === 200, `mysql schema=${schema.status} ${schema.text}`);
        assert(schema.data.columns.find((c) => c.name === "id").primaryKey === true, "mysql 主键列缺失");
        assert(schema.data.columns.find((c) => c.name === "id").autoIncrement === true, "mysql autoIncrement 缺失");
        assert(schema.data.indexes.some((i) => i.primary === true && i.columns.includes("id")), "mysql 主键索引缺失");
        assert(typeof schema.data.ddl === "string" && schema.data.ddl.includes("CREATE TABLE"), `mysql DDL=${schema.data.ddl}`);
        const pd = await api("GET", `/table/data?hostId=${hostId}&engine=mysql&database=${MYSQL_DB}&table=items&page=1&pageSize=2`);
        assert(pd.status === 200 && pd.data.total === 3 && pd.data.rows.length === 2 && pd.data.totalPages === 2, `mysql data=${pd.status} ${pd.text}`);
        assert(pd.data.rows[1][3] === null, "mysql NULL 解析错误");
        const search = await api("GET", `/table/data?hostId=${hostId}&engine=mysql&database=${MYSQL_DB}&table=items&search=${encodeURIComponent("中文")}`);
        assert(search.status === 200 && search.data.rows.length === 1 && search.data.rows[0][1] === "中文名称", `mysql 搜索=${search.status} ${search.text}`);
        const sorted = await api("GET", `/table/data?hostId=${hostId}&engine=mysql&database=${MYSQL_DB}&table=items&orderBy=price&orderDir=desc`);
        assert(sorted.status === 200 && sorted.data.rows[0][1] === "中文名称", `mysql 排序=${sorted.status}`);
        const badOrder = await api("GET", `/table/data?hostId=${hostId}&engine=mysql&database=${MYSQL_DB}&table=items&orderBy=nope`);
        assert(badOrder.status === 400, `mysql 非法 orderBy 应 400：${badOrder.status}`);
        // 备份/恢复
        const bk = await api("POST", "/backup", { hostId, engine: "mysql", database: MYSQL_DB });
        assert(bk.status === 200 && bk.data.ok === true && bk.data.file.endsWith(".sql.gz"), `mysql backup=${bk.status} ${bk.text}`);
        createdBackups.push(bk.data.file);
        const bkl = await api("GET", `/backups?hostId=${hostId}&engine=mysql`);
        assert(bkl.status === 200 && bkl.data.backups.some((x) => x.file === bk.data.file && x.database === MYSQL_DB), `mysql backups=${bkl.text}`);
        const dl = await fetch(`${API}/backup/download?hostId=${hostId}&engine=mysql&file=${encodeURIComponent(bk.data.file)}`);
        assert(dl.status === 200, `mysql download=${dl.status}`);
        const { gunzipSync } = await import("node:zlib");
        const dumpText = gunzipSync(Buffer.from(await dl.arrayBuffer())).toString("utf8");
        assert(dumpText.includes("CREATE TABLE") && dumpText.includes("INSERT INTO"), "mysql 备份内容缺少 CREATE TABLE/INSERT");
        const delRows = await q("DELETE FROM items", false);
        assert(delRows.status === 200 && delRows.data.affectedRows === 3, `mysql DELETE=${delRows.status} ${delRows.text}`);
        const rs = await api("POST", "/restore", { hostId, engine: "mysql", database: MYSQL_DB, file: bk.data.file, confirm: true });
        assert(rs.status === 200 && rs.data.ok === true, `mysql restore=${rs.status} ${rs.text}`);
        const cnt = await q("SELECT count(*) AS c FROM items", true);
        assert(cnt.status === 200 && cnt.data.rows[0][0] === "3", `mysql 恢复后行数=${cnt.text}`);
        const slow = await api("GET", `/slow-queries?hostId=${hostId}&engine=mysql&database=${MYSQL_DB}&limit=5`);
        assert(slow.status === 200 && Array.isArray(slow.data.activity) && Array.isArray(slow.data.slowQueries), `mysql slow=${slow.status} ${slow.text}`);
        // 删备份/库/用户
        const dbDel = await api("POST", "/backup/delete", { hostId, engine: "mysql", file: bk.data.file });
        assert(dbDel.status === 200 && dbDel.data.ok === true, `mysql backup delete=${dbDel.status} ${dbDel.text}`);
        const dropU = await api("POST", "/users/drop", { hostId, engine: "mysql", username: MYSQL_USER, host: "localhost", confirm: true });
        assert(dropU.status === 200 && dropU.data.ok === true, `mysql drop user=${dropU.status} ${dropU.text}`);
        const dropD = await api("POST", "/databases/drop", { hostId, engine: "mysql", name: MYSQL_DB, confirm: true });
        assert(dropD.status === 200 && dropD.data.ok === true, `mysql drop db=${dropD.status} ${dropD.text}`);
        const dropSys = await api("POST", "/databases/drop", { hostId, engine: "mysql", name: "mysql", confirm: true });
        assert(dropSys.status === 400, `mysql 删系统库应 400：${dropSys.status}`);
        return `MySQL 8 真实路径：建库/用户/查询(中文+NULL+tab)/只读/禁止 INTO OUTFILE/表结构+DDL/分页排序搜索/备份(导出含 INSERT)/删除→恢复 3 行/慢查询/清理全部通过`;
      });
    } else {
      console.log(`[skip] 本机 MySQL 未安装或不可连接（installed=${my?.installed} canConnect=${my?.canConnect}），跳过 MySQL 真实测试；/status 已校验中文提示：${my?.connectError || ""}`);
    }

    /* 8. 审计 */
    await step("审计：包含 SQL( 与 数据库管理 记录，且任何位置均无密码明文（TestPass#123/NebulaTest#2026/NewPass#456/MyTestPass#2026）", async () => {
      const r = await jsonReq("GET", `/api/audit?hostId=${hostId}&limit=500`);
      assert(r.status === 200, `audit=${r.status}`);
      const events = r.data.events || r.data.items || [];
      assert(Array.isArray(events) && events.length > 0, "审计为空");
      const raw = JSON.stringify(r.data);
      for (const secret of [USER_PASS, USER_PASS2, PG_PASSWORD, MYSQL_PASS, "NewPass#789", "WrongPass#000"]) {
        assert(!raw.includes(secret), `审计中发现密码明文：${secret}`);
      }
      const sqlEvents = events.filter((e) => (e.type === "command" || e.type === "plugin") && typeof e.message === "string" && e.message.startsWith("SQL("));
      assert(sqlEvents.length >= 5, `SQL 审计记录过少：${sqlEvents.length}`);
      assert(sqlEvents.some((e) => e.message.includes("postgresql/nebula_db_test")), "缺少 postgresql/nebula_db_test 的 SQL 审计");
      const mgmt = events.filter((e) => typeof e.message === "string" && e.message.startsWith("数据库管理:"));
      for (const kw of ["创建数据库", "删除数据库", "创建用户", "修改用户密码", "删除用户", "备份数据库", "恢复备份", "建立自定义连接"]) {
        assert(mgmt.some((e) => e.message.includes(kw)), `缺少「${kw}」审计记录`);
      }
      const sample = sqlEvents[0];
      assert(sample.type === "command", `SQL 审计 type 应为 command，实际 ${sample.type}`);
      assert(sample.meta && sample.meta.engine && sample.meta.database && typeof sample.meta.readonly === "boolean", `SQL 审计 meta 缺少字段：${JSON.stringify(sample.meta)}`);
      return `审计 ${events.length} 条（SQL=${sqlEvents.length}、管理=${mgmt.length}），无任何密码明文`;
    });

    exitCode = failed > 0 ? 1 : 0;
  } catch (err) {
    console.error("未捕获错误：", err);
    fail("未捕获错误", err instanceof Error ? err.stack || err.message : String(err));
    exitCode = 1;
  } finally {
    await cleanup();
  }

  console.log("\n================ database-manager 验证汇总 ================");
  console.log(`PASS: ${passed}  FAIL: ${failed}`);
  if (failures.length) {
    for (const f of failures) console.log(`  ✗ ${f.name} — ${f.detail}`);
  }
  process.exitCode = exitCode || (failed === 0 ? 0 : 1);
}

async function cleanup() {
  // 先清理本脚本创建的备份文件（仅匹配本测试数据库名前缀），再删除主机。
  try {
    if (hostId) {
      const list = await api("GET", `/backups?hostId=${hostId}&sid=${sid}`).catch(() => null);
      if (list && list.data?.backups) {
        for (const b of list.data.backups) {
          if ((b.database === DB_NAME || b.database === MYSQL_DB) && b.file.startsWith("nebula-db-")) {
            await api("POST", "/backup/delete", { hostId, sid, file: b.file }).catch(() => {});
          }
        }
      }
      if (sid) {
        await api("POST", "/databases/drop", { hostId, engine: "postgresql", sid, name: DB_NAME, confirm: true }).catch(() => {});
        await api("POST", "/users/drop", { hostId, engine: "postgresql", sid, username: DB_USER, confirm: true }).catch(() => {});
        await api("DELETE", `/sessions/${sid}`).catch(() => {});
      }
      await jsonReq("DELETE", `/api/hosts/${hostId}`).catch(() => {});
    }
  } catch {
    /* ignore */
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
  console.log("[cleanup] 已清理：测试容器 nebula-dbtest-pg、临时主机、DATA_DIR、服务进程（ai-oss-postgres 未被触碰）");
}

main().catch(async (err) => {
  console.error("未捕获错误：", err);
  fail("未捕获错误", err instanceof Error ? err.message : String(err));
  await cleanup();
  console.log(`PASS: ${passed}  FAIL: ${failed}`);
  process.exitCode = 1;
});
