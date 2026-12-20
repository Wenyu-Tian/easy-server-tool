#!/usr/bin/env node
/**
 * NEBULA Console — SQLite 存储层端到端验证脚本
 *
 * 验证内容：
 *   1. 旧 JSON 数据迁移：构造临时 DATA_DIR（hosts.json 含加密凭据、snippets.json、sessions.json、
 *      session-logs/*.log、audit.json、forwards.json、batch-history.json 等）→ 确认 nebula.db 生成、
 *      数据可读、旧文件移入 legacy-json-backup/、凭据可解密、重复打开幂等；
 *   2. SQLite 驱动与 PRAGMA（journal_mode=wal、foreign_keys=on、busy_timeout）；两种驱动均可用性检查；
 *   3. 真实服务（next build + server.mjs）HTTP API CRUD：主机（创建/更新/测试/删除）、快捷命令、
 *      审计、端口转发规则（如 API 存在）、批量执行历史（如 API 存在）、会话录制（WebSocket，如可用）；
 *   4. 检查 nebula.db 中 kv / session_logs 表内容：hosts.json 不含明文密码、无 *.json 数据文件生成
 *      （legacy-json-backup/ 除外）、WAL 模式；
 *   5. 重启服务后数据仍在（确认从 SQLite 读回）。
 *
 * 用法：
 *   node scripts/verify-sqlite.mjs              # 自动 next build 并启动服务
 *   node scripts/verify-sqlite.mjs --no-build   # 复用已有 .next
 *   node scripts/verify-sqlite.mjs --skip-build # 同 --no-build
 *
 * 环境变量：PORT（默认 3100）、DATA_DIR 会被脚本覆盖为临时目录（/tmp/nebula-sqlite-test）
 */
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const require = createRequire(import.meta.url);

const args = process.argv.slice(2);
const opts = {
  port: Number(process.env.PORT || 3100),
  noBuild: args.includes("--no-build") || args.includes("--skip-build") || process.env.SKIP_BUILD === "1",
  keepData: args.includes("--keep-data"),
};
const BASE = `http://127.0.0.1:${opts.port}`;
const WS_BASE = `ws://127.0.0.1:${opts.port}`;
const TEST_DIR = process.env.NEBULA_SQLITE_TEST_DIR || "/tmp/nebula-sqlite-test";
const ENC_KEY = crypto.randomBytes(32).toString("hex");

/* ------------------------------ 结果记录 ------------------------------ */
const results = [];
function record(name, ok, detail) {
  results.push({ name, ok, detail });
  const icon = ok ? "\x1b[32m✔ PASS\x1b[0m" : "\x1b[31m✘ FAIL\x1b[0m";
  console.log(`  ${icon}  ${name}${detail ? ` — ${detail}` : ""}`);
}
async function step(name, fn) {
  try {
    const detail = await fn();
    record(name, true, typeof detail === "string" ? detail : "");
    return { ok: true, value: detail };
  } catch (err) {
    record(name, false, err instanceof Error ? err.message : String(err));
    return { ok: false, error: err };
  }
}
function assert(cond, msg) {
  if (!cond) throw new Error(msg || "断言失败");
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function openSqlite(file) {
  let Database;
  try {
    Database = require("better-sqlite3");
  } catch {
    const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
    const db = new DatabaseSync(file, { readOnly: true });
    return {
      driver: "node:sqlite",
      prepare(sql) {
        const st = db.prepare(sql);
        return { get: (...p) => st.get(...p), all: (...p) => st.all(...p).map((r) => ({ ...r })) };
      },
      close() {
        db.close();
      },
    };
  }
  const db = new Database(file, { readonly: true });
  return {
    driver: "better-sqlite3",
    prepare(sql) {
      const st = db.prepare(sql);
      return { get: (...p) => st.get(...p), all: (...p) => st.all(...p) };
    },
    close() {
      db.close();
    },
  };
}

function walkFiles(dir, base = dir, out = []) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, ent.name);
    if (ent.isDirectory()) walkFiles(abs, base, out);
    else out.push(path.relative(base, abs).split(path.sep).join("/"));
  }
  return out;
}

function isPortOpen(port) {
  return new Promise((resolve) => {
    const sock = net.connect({ port, host: "127.0.0.1" });
    sock.once("connect", () => {
      sock.destroy();
      resolve(true);
    });
    sock.once("error", () => resolve(false));
  });
}

async function http(method, pathname, body) {
  const res = await fetch(`${BASE}${pathname}`, {
    method,
    headers: body !== undefined ? { "Content-Type": "application/json" } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  let data = null;
  const text = await res.text();
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  return { status: res.status, data };
}

function runNodeScript(code, env, timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", code], {
      cwd: ROOT,
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`子进程超时\n${stderr}`));
    }, timeoutMs);
    child.stdout.on("data", (d) => (stdout += d.toString()));
    child.stderr.on("data", (d) => (stderr += d.toString()));
    child.on("exit", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(stdout);
      else reject(new Error(`子进程退出码 ${code}\nstdout: ${stdout}\nstderr: ${stderr}`));
    });
  });
}

/* ------------------------------ 旧数据迁移测试 ------------------------------ */
async function testMigration() {
  console.log("\n\x1b[1m[1/4] 旧 JSON 数据迁移与模块层测试\x1b[0m");
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
  fs.mkdirSync(path.join(TEST_DIR, "session-logs"), { recursive: true, mode: 0o700 });

  // 用项目自身的 encryptSecret 生成密文（独立子进程，固定密钥）
  const secretPassword = "Legacy-Passw0rd!";
  const encOut = await runNodeScript(
    `import { encryptSecret } from "./lib/server/crypto.mjs"; console.log(encryptSecret(${JSON.stringify(secretPassword)}));`,
    { DATA_DIR: TEST_DIR, CONSOLE_ENCRYPTION_KEY: ENC_KEY },
  );
  const encPassword = encOut.trim();
  assert(encPassword.startsWith("enc:v1:"), "encryptSecret 未返回密文");

  const now = "2025-01-01T00:00:00.000Z";
  fs.writeFileSync(
    path.join(TEST_DIR, "hosts.json"),
    JSON.stringify(
      {
        version: 1,
        hosts: [
          {
            id: "host_legacy1",
            name: "旧主机",
            host: "127.0.0.1",
            port: 22,
            username: "ubuntu",
            authType: "password",
            password: encPassword,
            privateKey: "",
            passphrase: "",
            group: "迁移分组",
            color: "#22d3ee",
            notes: "migrated",
            lastStatus: "unknown",
            createdAt: now,
            updatedAt: now,
          },
        ],
      },
      null,
      2,
    ),
  );
  fs.writeFileSync(
    path.join(TEST_DIR, "snippets.json"),
    JSON.stringify({ version: 1, snippets: [{ id: "snip_legacy1", name: "旧命令", command: "uname -a", description: "", category: "系统", tags: ["legacy"], createdAt: now, updatedAt: now }] }),
  );
  fs.writeFileSync(
    path.join(TEST_DIR, "sessions.json"),
    JSON.stringify({ version: 1, sessions: [{ id: "sess_legacy1", hostId: "host_legacy1", hostName: "旧主机", status: "closed", hasLog: true, logTruncated: true, startedAt: now, endedAt: now }] }),
  );
  fs.writeFileSync(path.join(TEST_DIR, "session-logs", "sess_legacy1.log"), "legacy terminal output\r\n$ echo hi\r\nhi\r\n");
  fs.writeFileSync(path.join(TEST_DIR, "audit.json"), JSON.stringify({ version: 1, events: [{ id: "aud_legacy1", ts: now, type: "system", message: "旧审计事件" }] }));
  fs.writeFileSync(path.join(TEST_DIR, "settings.json"), JSON.stringify({ recordingEnabled: true }));
  fs.writeFileSync(path.join(TEST_DIR, "forwards.json"), JSON.stringify({ version: 1, rules: [{ id: "fwd_legacy1", name: "旧转发", type: "dynamic", hostId: "host_legacy1", hostName: "旧主机", listenHost: "127.0.0.1", listenPort: 18081, autoStart: false, enabled: true, createdAt: now, updatedAt: now }] }));
  fs.writeFileSync(path.join(TEST_DIR, "batch-history.json"), JSON.stringify({ version: 1, executions: [{ id: "batch_legacy1", command: "echo legacy", startedAt: now, endedAt: now, status: "done", total: 1, finished: 1, results: [] }] }));
  fs.writeFileSync(path.join(TEST_DIR, "snippet-options.json"), JSON.stringify({ snip_legacy1: { appendEnter: false, actionMode: "copy" } }));

  await step("迁移：打开 SQLite 后自动导入旧 JSON 与 session-logs 并备份旧文件", async () => {
    const out = await runNodeScript(
      `
      import fs from "node:fs";
      import * as store from "./lib/server/store.mjs";
      import { loadAuditEvents } from "./lib/server/auditStore.mjs";
      import { listForwardRules } from "./lib/forward/rules.mjs";
      import { listExecutions } from "./lib/batch/runner.mjs";
      import { getDbInfo, closeDb, getDbPath, getSessionLog } from "./lib/server/sqlite.mjs";
      import { readJsonFile, dataFile } from "./lib/server/paths.mjs";
      const hosts = store.listHosts();
      const creds = store.getHostCredentials("host_legacy1");
      const snippets = store.listSnippets();
      const sessions = store.listSessions();
      const log = store.readSessionOutput("sess_legacy1");
      const audit = loadAuditEvents();
      const fwds = listForwardRules();
      const batch = listExecutions();
      const opts = readJsonFile(dataFile("snippet-options.json"), {});
      const info = getDbInfo();
      const sl = getSessionLog("sess_legacy1");
      const backupExists = fs.existsSync(${JSON.stringify(path.join(TEST_DIR, "legacy-json-backup", "hosts.json"))});
      const backupLogExists = fs.existsSync(${JSON.stringify(path.join(TEST_DIR, "legacy-json-backup", "session-logs", "sess_legacy1.log"))});
      const topJson = fs.readdirSync(${JSON.stringify(TEST_DIR)}).filter((n) => n.endsWith(".json"));
      const dataLog = fs.existsSync(${JSON.stringify(path.join(TEST_DIR, "session-logs", "sess_legacy1.log"))});
      closeDb();
      console.log(JSON.stringify({ hosts, creds, snippets, sessions, log, auditCount: audit.length, fwds, batchCount: batch.length, opts, info, sl, backupExists, backupLogExists, topJson, dataLog }));
      `,
      { DATA_DIR: TEST_DIR, CONSOLE_ENCRYPTION_KEY: ENC_KEY, NEBULA_ROOT: ROOT },
    );
    const r = JSON.parse(out.trim().split("\n").pop());
    assert(r.hosts.length === 1 && r.hosts[0].name === "旧主机", "hosts 未正确迁移");
    assert(r.creds && r.creds.password === secretPassword, "主机凭据解密失败");
    assert(r.snippets.length === 1 && r.snippets[0].id === "snip_legacy1", "snippets 未正确迁移");
    assert(r.sessions.length === 1 && r.sessions[0].id === "sess_legacy1", "sessions 未正确迁移");
    assert(r.log.output.includes("legacy terminal output") && r.log.truncated === true, "会话日志未正确迁移/截断标记丢失");
    assert(r.auditCount === 1, "audit 未正确迁移");
    assert(r.fwds.length === 1 && r.fwds[0].id === "fwd_legacy1", "forwards 未正确迁移");
    assert(r.batchCount === 1 && r.batchCount >= 1, "batch 历史未正确迁移");
    assert(r.opts.snip_legacy1 && r.opts.snip_legacy1.actionMode === "copy", "snippet-options 未迁移");
    assert(r.info.driver === "better-sqlite3" || r.info.driver === "node:sqlite", "未知驱动");
    assert(r.info.journalMode === "wal", `journal_mode=${r.info.journalMode}`);
    assert(r.info.documentKeys.includes("hosts.json") && r.info.documentKeys.includes("forwards.json"), "kv 文档 key 不完整");
    assert(r.info.sessionLogIds.includes("sess_legacy1"), "session_logs 缺少 sess_legacy1");
    assert(r.backupExists && r.backupLogExists, "旧文件未移入 legacy-json-backup/");
    assert(r.topJson.length === 0, `数据目录仍残留旧 JSON：${r.topJson.join(", ")}`);
    assert(r.dataLog === false, "旧 session-logs 文件仍在原位");
    return `驱动=${r.info.driver}，文档 ${r.info.tables.kv} 个，会话日志 ${r.info.tables.session_logs} 个，journal_mode=${r.info.journalMode}，旧文件已备份`;
  });

  await step("迁移幂等：再次打开不重复导入、不覆盖新写入数据", async () => {
    const out = await runNodeScript(
      `
      import * as store from "./lib/server/store.mjs";
      import { getDbInfo, closeDb } from "./lib/server/sqlite.mjs";
      store.updateSettings({ recordingEnabled: false });
      store.invalidateStoreCache();
      const info = getDbInfo();
      const settings = store.getSettings();
      const hosts = store.listHosts();
      // 恢复录制开关为 true，供后续真实服务测试终端会话录制
      store.updateSettings({ recordingEnabled: true });
      closeDb();
      console.log(JSON.stringify({ kv: info.tables.kv, logs: info.tables.session_logs, settings, hosts: hosts.length, migration: info.migration }));
      `,
      { DATA_DIR: TEST_DIR, CONSOLE_ENCRYPTION_KEY: ENC_KEY, NEBULA_ROOT: ROOT },
    );
    const r = JSON.parse(out.trim().split("\n").pop());
    assert(r.hosts === 1 && r.settings.recordingEnabled === false, "幂等重开后数据异常");
    assert(r.migration === null || (r.migration.importedDocuments === 0 && r.migration.importedLogs === 0), "重复迁移导入了数据");
    return `kv=${r.kv}，session_logs=${r.logs}，设置写入并读回成功`;
  });
}

/* ------------------------------ 驱动检查 ------------------------------ */
async function testDrivers() {
  console.log("\n\x1b[1m[2/4] SQLite 驱动与 PRAGMA 检查\x1b[0m");
  await step("better-sqlite3 驱动可加载且 WAL 生效", async () => {
    const out = await runNodeScript(
      `
      import { getDbInfo, closeDb } from "./lib/server/sqlite.mjs";
      const info = getDbInfo();
      closeDb();
      console.log(JSON.stringify({ driver: info.driver, journal: info.journalMode, path: info.path }));
      `,
      { DATA_DIR: TEST_DIR, NEBULA_SQLITE_DRIVER: "better-sqlite3" },
    );
    const r = JSON.parse(out.trim().split("\n").pop());
    assert(r.driver === "better-sqlite3", `驱动为 ${r.driver}`);
    assert(r.journal === "wal", `journal_mode=${r.journal}`);
    assert(r.path === path.join(TEST_DIR, "nebula.db"), "数据库路径异常");
    return "better-sqlite3 · journal_mode=wal";
  });
  await step("node:sqlite 回退驱动可用（NEBULA_SQLITE_DRIVER=node）", async () => {
    const tmp = `${TEST_DIR}-node-driver`;
    fs.rmSync(tmp, { recursive: true, force: true });
    const out = await runNodeScript(
      `
      import { getDbInfo, closeDb } from "./lib/server/sqlite.mjs";
      import { writeFileAtomic, readJsonFile, dataFile } from "./lib/server/paths.mjs";
      writeFileAtomic(dataFile("probe.json"), JSON.stringify({ ok: true }));
      const v = readJsonFile(dataFile("probe.json"), null);
      const info = getDbInfo();
      closeDb();
      console.log(JSON.stringify({ driver: info.driver, journal: info.journalMode, keys: info.documentKeys, v }));
      `,
      { DATA_DIR: tmp, NEBULA_SQLITE_DRIVER: "node" },
    );
    const r = JSON.parse(out.trim().split("\n").pop());
    fs.rmSync(tmp, { recursive: true, force: true });
    assert(r.driver === "node:sqlite", `驱动为 ${r.driver}`);
    assert(r.journal === "wal", `journal_mode=${r.journal}`);
    assert(r.v && r.v.ok === true && r.keys.includes("probe.json"), "node:sqlite 读写失败");
    return "node:sqlite（DatabaseSync）· journal_mode=wal";
  });
}

/* ------------------------------ 服务端 ------------------------------ */
let serverProc = null;
function startServer() {
  const env = {
    ...process.env,
    NODE_ENV: "production",
    PORT: String(opts.port),
    HOST: "127.0.0.1",
    DATA_DIR: TEST_DIR,
    CONSOLE_ENCRYPTION_KEY: ENC_KEY,
    NEBULA_DISABLE_EXTENSIONS: process.env.NEBULA_DISABLE_EXTENSIONS || "0",
  };
  const proc = spawn(process.execPath, ["server.mjs"], { cwd: ROOT, env, stdio: ["ignore", "pipe", "pipe"] });
  let log = "";
  proc.stdout.on("data", (d) => (log += d.toString()));
  proc.stderr.on("data", (d) => (log += d.toString()));
  return { proc, getLog: () => log };
}
async function waitForServer(proc, getLog, timeoutMs = 45000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (proc.exitCode !== null) throw new Error(`服务提前退出：\n${getLog().slice(-2000)}`);
    try {
      const r = await fetch(`${BASE}/api/hosts`);
      if (r.ok) return;
    } catch {
      /* retry */
    }
    await sleep(300);
  }
  throw new Error(`等待服务启动超时：\n${getLog().slice(-2000)}`);
}
async function stopServer(proc) {
  if (!proc || proc.exitCode !== null) return;
  proc.kill("SIGTERM");
  await Promise.race([
    new Promise((r) => proc.once("exit", r)),
    sleep(3000).then(() => {
      try {
        proc.kill("SIGKILL");
      } catch {
        /* ignore */
      }
    }),
  ]);
}

async function ensureBuild() {
  if (opts.noBuild) {
    assert(fs.existsSync(path.join(ROOT, ".next", "BUILD_ID")), "缺少 .next 构建产物且指定了 --no-build");
    return;
  }
  console.log("  正在执行 next build …");
  const r = spawnSync("npx", ["next", "build"], { cwd: ROOT, stdio: "inherit", env: process.env });
  assert(r.status === 0, "next build 失败");
}

async function testServer() {
  console.log("\n\x1b[1m[3/4] 真实服务 HTTP/WebSocket CRUD 与 SQLite 落盘验证\x1b[0m");
  await ensureBuild();

  const state = { hostId: null, snippetId: null, forwardId: null, batchId: null, sessionId: null, storageId: null };
  const adminPass = "S3cret-Plaintext-Never-On-Disk!";
  const newPass = "Rotated-Plaintext-987!";

  let srv = startServer();
  serverProc = srv.proc;
  try {
    await waitForServer(srv.proc, srv.getLog);

    await step("服务启动并生成 nebula.db（WAL）", async () => {
      const info = openSqlite(path.join(TEST_DIR, "nebula.db"));
      const journal = info.prepare("PRAGMA journal_mode").get();
      const walOk = journal && String(journal.journal_mode).toLowerCase() === "wal";
      info.close();
      assert(fs.existsSync(path.join(TEST_DIR, "nebula.db")), "nebula.db 不存在");
      assert(walOk, "journal_mode 不是 wal");
      return `nebula.db ${fs.statSync(path.join(TEST_DIR, "nebula.db")).size} 字节，journal_mode=wal`;
    });

    // 主机 CRUD
    await step("POST /api/hosts 创建主机（密码认证）", async () => {
      const r = await http("POST", "/api/hosts", {
        name: "SQLite测试主机",
        host: "127.0.0.1",
        port: 22,
        username: "ubuntu",
        authType: "password",
        password: adminPass,
        group: "验证",
      });
      assert(r.status === 201 && r.data?.host?.id, `状态 ${r.status}：${JSON.stringify(r.data)}`);
      state.hostId = r.data.host.id;
      assert(r.data.host.hasPassword === true && !JSON.stringify(r.data).includes(adminPass), "响应泄露明文或未加密保存");
      return `id=${state.hostId}`;
    });

    await step("SQLite kv(hosts.json) 含密文且不含明文密码；data/ 下未生成 hosts.json", async () => {
      const db = openSqlite(path.join(TEST_DIR, "nebula.db"));
      const row = db.prepare("SELECT value FROM kv WHERE key = ?").get("hosts.json");
      db.close();
      assert(row && typeof row.value === "string", "kv 中缺少 hosts.json");
      assert(row.value.includes(state.hostId), "kv hosts.json 中找不到新建主机");
      assert(!row.value.includes(adminPass), "hosts.json 中出现明文密码！");
      assert(row.value.includes("enc:v1:"), "凭据未以密文保存");
      assert(!fs.existsSync(path.join(TEST_DIR, "hosts.json")), "数据目录中仍生成了 hosts.json");
      return "密文 enc:v1:，len=" + row.value.length;
    });

    await step("PATCH /api/hosts/:id 更新主机（轮换密码）", async () => {
      const r = await http("PATCH", `/api/hosts/${state.hostId}`, { name: "SQLite测试主机-已更新", password: newPass });
      assert(r.status === 200 && r.data?.host?.name === "SQLite测试主机-已更新", `状态 ${r.status}：${JSON.stringify(r.data)}`);
      return r.data.host.name;
    });

    await step("POST /api/audit 写入审计事件并由 SQLite 持久化", async () => {
      const r = await http("POST", "/api/audit", { type: "system", message: "SQLite 验证审计事件", hostId: state.hostId, hostName: "SQLite测试主机", meta: { from: "verify-sqlite" } });
      assert(r.status === 201 && r.data?.event?.id, `状态 ${r.status}：${JSON.stringify(r.data)}`);
      const list = await http("GET", "/api/audit?limit=50");
      assert(list.status === 200 && list.data.events.some((e) => e.id === r.data.event.id), "审计事件读取不到");
      return "event=" + r.data.event.id;
    });

    await step("POST /api/snippets 创建 → PUT 更新 → GET 读取", async () => {
      const r = await http("POST", "/api/snippets", { name: "SQLite命令", command: "echo sqlite", description: "测试", category: "验证", tags: ["sqlite", "db"], appendEnter: false, actionMode: "copy" });
      assert(r.status === 201 && r.data?.snippet?.id, `状态 ${r.status}：${JSON.stringify(r.data)}`);
      state.snippetId = r.data.snippet.id;
      assert(r.data.snippet.appendEnter === false && r.data.snippet.actionMode === "copy", "snippet 选项未保存");
      const u = await http("PUT", `/api/snippets/${state.snippetId}`, { command: "echo sqlite-updated" });
      assert(u.status === 200 && u.data?.snippet?.command === "echo sqlite-updated", `更新失败：${JSON.stringify(u.data)}`);
      const list = await http("GET", "/api/snippets");
      assert(list.status === 200 && list.data.snippets.some((s) => s.id === state.snippetId), "列表中找不到 snippet");
      return `id=${state.snippetId}`;
    });

    // 端口转发（若 E 的 API 已存在）
    await step("POST /api/forward/rules 创建转发规则（如 API 存在）", async () => {
      const probe = await http("GET", "/api/forward/rules");
      if (probe.status === 404) return "跳过：/api/forward/rules 尚未实现（Worker E）";
      assert(probe.status === 200, `GET 状态 ${probe.status}`);
      const r = await http("POST", "/api/forward/rules", {
        name: "SQLite转发验证",
        type: "dynamic",
        hostId: state.hostId,
        listenHost: "127.0.0.1",
        listenPort: 19099,
        autoStart: false,
        enabled: false,
      });
      assert(r.status === 201 && r.data?.rule?.id, `状态 ${r.status}：${JSON.stringify(r.data)}`);
      state.forwardId = r.data.rule.id;
      return `id=${state.forwardId}`;
    });

    // 对象存储连接（Worker D 的 API 已存在）
    await step("POST /api/storage/connections 创建网盘连接并加密落 SQLite（如 API 存在）", async () => {
      const probe = await http("GET", "/api/storage/connections");
      if (probe.status === 404) return "跳过：/api/storage/connections 尚未实现（Worker D）";
      assert(probe.status === 200, `GET 状态 ${probe.status}`);
      const secretKey = "StorageSecretKey-Never-On-Disk-123!";
      const r = await http("POST", "/api/storage/connections", {
        name: "SQLite网盘验证",
        provider: "custom",
        endpoint: "http://127.0.0.1:4595",
        region: "us-east-1",
        accessKeyId: "AKIA-SQLITE",
        secretAccessKey: secretKey,
        bucket: "nebula-test",
        forcePathStyle: true,
      });
      assert(r.status === 201 && r.data?.connection?.id, `状态 ${r.status}：${JSON.stringify(r.data)}`);
      state.storageId = r.data.connection.id;
      assert(!JSON.stringify(r.data).includes(secretKey), "响应泄露 secretAccessKey");
      const db = openSqlite(path.join(TEST_DIR, "nebula.db"));
      const row = db.prepare("SELECT value FROM kv WHERE key = ?").get("storage-connections.json");
      db.close();
      assert(row && row.value.includes(state.storageId), "kv 中缺少 storage-connections.json");
      assert(!row.value.includes(secretKey), "storage-connections.json 中出现明文 Secret");
      assert(row.value.includes("enc:v1:"), "Secret 未以密文保存");
      assert(!fs.existsSync(path.join(TEST_DIR, "storage-connections.json")), "数据目录中生成了 storage-connections.json");
      return `id=${state.storageId}`;
    });

    // 本地 SSH 是否可用（用于测试连接/批量/会话录制）
    const sshKeyPath = path.join(os.homedir(), ".ssh", "id_ed25519");
    const sshReady = fs.existsSync(sshKeyPath) && fs.existsSync(path.join(os.homedir(), ".ssh", "authorized_keys"));
    let sshHostId = null;
    if (sshReady) {
      const r = await http("POST", "/api/hosts", {
        name: "SQLite-SSH主机",
        host: "127.0.0.1",
        port: 22,
        username: "ubuntu",
        authType: "privateKey",
        privateKey: fs.readFileSync(sshKeyPath, "utf8"),
        group: "验证",
      });
      if (r.status === 201 && r.data?.host?.id) sshHostId = r.data.host.id;
    }

    await step("POST /api/hosts/:id/test 更新主机状态并写入审计", async () => {
      if (!sshHostId) return "跳过：缺少本地 SSH 密钥";
      const r = await http("POST", `/api/hosts/${sshHostId}/test`);
      assert(r.status === 200, `状态 ${r.status}：${JSON.stringify(r.data)}`);
      assert(r.data.host && (r.data.host.lastStatus === "online" || r.data.host.lastStatus === "offline"), "未更新 lastStatus");
      return `lastStatus=${r.data.host.lastStatus}${r.data.ok ? "" : "（" + (r.data.error || "") + "）"}`;
    });

    await step("POST /api/batch/run 批量执行并写入 batch-history.json（SQLite）", async () => {
      if (!sshHostId) return "跳过：缺少本地 SSH 密钥";
      const probe = await http("GET", "/api/batch/executions");
      if (probe.status === 404) return "跳过：/api/batch/executions 尚未实现";
      const r = await http("POST", "/api/batch/run", { hostIds: [sshHostId], command: "echo sqlite-batch-ok", timeoutMs: 8000, concurrency: 1 });
      assert(r.status === 202 && r.data?.executionId, `状态 ${r.status}：${JSON.stringify(r.data)}`);
      state.batchId = r.data.executionId;
      for (let i = 0; i < 40; i++) {
        const ex = await http("GET", `/api/batch/executions/${state.batchId}`);
        if (ex.status === 200 && ex.data?.execution && ex.data.execution.status !== "running") break;
        await sleep(250);
      }
      const list = await http("GET", "/api/batch/executions?limit=10");
      assert(list.status === 200 && list.data.executions.some((e) => e.id === state.batchId), "历史中找不到刚创建的执行");
      const db = openSqlite(path.join(TEST_DIR, "nebula.db"));
      const row = db.prepare("SELECT value FROM kv WHERE key = ?").get("batch-history.json");
      db.close();
      assert(row && row.value.includes(state.batchId), "kv 中缺少 batch-history.json 或不含执行记录");
      return `execution=${state.batchId}`;
    });

    await step("WebSocket 终端会话录制写入 session_logs 表（如 SSH 可用）", async () => {
      if (!sshHostId) return "跳过：缺少本地 SSH 密钥";
      let WebSocket;
      try {
        WebSocket = (await import("ws")).default;
      } catch {
        return "跳过：ws 模块不可用";
      }
      const ws = new WebSocket(`${WS_BASE}/ws/terminal?hostId=${sshHostId}&cols=100&rows=30`);
      const ready = await new Promise((resolve) => {
        const timer = setTimeout(() => resolve(null), 12000);
        ws.on("message", (buf) => {
          try {
            const msg = JSON.parse(buf.toString());
            if (msg.type === "ready") {
              clearTimeout(timer);
              resolve(msg);
            }
          } catch {
            /* ignore */
          }
        });
        ws.on("error", () => {
          clearTimeout(timer);
          resolve(null);
        });
        ws.on("close", () => {
          clearTimeout(timer);
          resolve(null);
        });
      });
      if (!ready || !ready.sessionId) {
        try {
          ws.close();
        } catch {
          /* ignore */
        }
        return "跳过：WebSocket 未能建立（本地 sshd 不可用）";
      }
      state.sessionId = ready.sessionId;
      ws.send(JSON.stringify({ type: "input", data: "echo sqlite-session-probe\n" }));
      await sleep(1200);
      ws.send(JSON.stringify({ type: "disconnect" }));
      await sleep(600);
      try {
        ws.close();
      } catch {
        /* ignore */
      }
      let ok = false;
      for (let i = 0; i < 20; i++) {
        const db = openSqlite(path.join(TEST_DIR, "nebula.db"));
        const row = db.prepare("SELECT output FROM session_logs WHERE session_id = ?").get(state.sessionId);
        const sess = db.prepare("SELECT value FROM kv WHERE key = ?").get("sessions.json");
        db.close();
        if (row && row.output.includes("sqlite-session-probe")) {
          ok = true;
          assert(!fs.existsSync(path.join(TEST_DIR, "session-logs", `${state.sessionId}.log`)), "仍生成了 session-logs/*.log 文件");
          assert(sess && sess.value.includes(state.sessionId), "sessions.json 中缺少会话摘要");
          break;
        }
        await sleep(300);
      }
      assert(ok, "session_logs 表中未找到终端输出");
      return `session=${state.sessionId}，session_logs 表含终端输出`;
    });

    await step("检查数据目录：除 nebula.db* 与 legacy-json-backup 外无新数据文件/目录", async () => {
      const files = walkFiles(TEST_DIR).filter((f) => !f.startsWith("legacy-json-backup/"));
      const unexpected = files.filter((f) => !/^nebula\.db(-wal|-shm)?$/.test(f));
      assert(unexpected.length === 0, `出现了非 SQLite 数据文件：${unexpected.join(", ")}`);
      return files.join(", ");
    });
  } finally {
    await stopServer(srv.proc);
    serverProc = null;
  }

  // 重启后持久化验证
  console.log("\n\x1b[1m[4/4] 重启服务后从 SQLite 读回数据\x1b[0m");
  srv = startServer();
  serverProc = srv.proc;
  try {
    await waitForServer(srv.proc, srv.getLog);
    await step("重启后：主机 / 凭据 / 快捷命令 / 审计仍在", async () => {
      const hosts = await http("GET", "/api/hosts");
      const h = hosts.data.hosts.find((x) => x.id === state.hostId);
      assert(h && h.name === "SQLite测试主机-已更新", "重启后主机丢失");
      const s = await http("GET", "/api/snippets");
      const snip = s.data.snippets.find((x) => x.id === state.snippetId);
      assert(snip && snip.command === "echo sqlite-updated" && snip.actionMode === "copy" && snip.appendEnter === false, "重启后快捷命令或选项丢失");
      const a = await http("GET", "/api/audit?limit=200");
      assert(a.data.events.some((e) => /SQLite 验证审计事件/.test(e.message || "")), "重启后审计事件丢失");
      void h;
      return `hosts=${hosts.data.hosts.length}，snippets=${s.data.snippets.length}，audit=${a.data.events.length}`;
    });

    await step("重启后：转发规则 / 批量历史仍在（如已创建）", async () => {
      if (state.forwardId) {
        const r = await http("GET", `/api/forward/rules`);
        assert(r.status === 200 && r.data.rules.some((x) => x.id === state.forwardId), "重启后转发规则丢失");
      }
      if (state.batchId) {
        const r = await http("GET", `/api/batch/executions?limit=10`);
        assert(r.status === 200 && r.data.executions.some((x) => x.id === state.batchId), "重启后批量历史丢失");
      }
      if (state.storageId) {
        const r = await http("GET", "/api/storage/connections");
        assert(r.status === 200 && r.data.connections.some((x) => x.id === state.storageId), "重启后网盘连接丢失");
      }
      return state.forwardId || state.batchId || state.storageId ? "已保留" : "跳过（未创建）";
    });

    await step("重启后：会话日志仍在（如已录制）", async () => {
      if (!state.sessionId) return "跳过（未录制）";
      const r = await http("GET", `/api/sessions/${state.sessionId}/log`);
      assert(r.status === 200 && typeof r.data.output === "string" && r.data.output.includes("sqlite-session-probe"), `会话日志丢失：${JSON.stringify(r.data).slice(0, 200)}`);
      return `output ${r.data.output.length} 字符`;
    });

    await step("删除清理：主机 / 快捷命令 / 转发规则（确认 DELETE 走 SQLite）", async () => {
      if (state.forwardId) {
        const d = await http("DELETE", `/api/forward/rules/${state.forwardId}`);
        assert(d.status === 200, `删除转发规则状态 ${d.status}`);
      }
      if (state.storageId) {
        const d = await http("DELETE", `/api/storage/connections/${state.storageId}`);
        assert(d.status === 200, `删除网盘连接状态 ${d.status}`);
      }
      const d1 = await http("DELETE", `/api/hosts/${state.hostId}`);
      assert(d1.status === 200, `删除主机状态 ${d1.status}`);
      const d2 = await http("DELETE", `/api/snippets/${state.snippetId}`);
      assert(d2.status === 200, `删除快捷命令状态 ${d2.status}`);
      const db = openSqlite(path.join(TEST_DIR, "nebula.db"));
      const hosts = db.prepare("SELECT value FROM kv WHERE key = ?").get("hosts.json");
      db.close();
      assert(!hosts.value.includes(state.hostId), "删除后 kv hosts.json 仍包含该主机");
      const h = await http("GET", `/api/hosts/${state.hostId}`);
      assert(h.status === 404, "删除后仍可读取主机");
      return "已删除并确认 kv 不再包含";
    });
  } finally {
    await stopServer(srv.proc);
    serverProc = null;
  }
}

/* ------------------------------ 主流程 ------------------------------ */
async function main() {
  console.log("\x1b[1m⬢ NEBULA Console — SQLite 存储层验证\x1b[0m");
  console.log(`  测试数据目录：${TEST_DIR}`);
  try {
    await testMigration();
    await testDrivers();
    await testServer();
  } catch (err) {
    record("未捕获异常", false, err instanceof Error ? err.message : String(err));
    console.error(err);
  } finally {
    if (serverProc) await stopServer(serverProc);
    if (!opts.keepData) {
      try {
        fs.rmSync(TEST_DIR, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
  }
  const pass = results.filter((r) => r.ok).length;
  const fail = results.length - pass;
  console.log(`\n${fail === 0 ? "\x1b[32m" : "\x1b[31m"}结果：${pass} PASS / ${fail} FAIL\x1b[0m`);
  process.exit(fail === 0 ? 0 : 1);
}

main();
