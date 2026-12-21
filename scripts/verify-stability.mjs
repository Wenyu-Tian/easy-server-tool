#!/usr/bin/env node
/**
 * NEBULA Console — 稳定性与可观测性端到端验收（SQLite 备份/恢复、结构化日志、
 * /metrics、SSH 连接池、优雅停机、X-Request-Id）。
 *
 * 流程：
 *   1. 构建 Go 二进制并启动临时 DATA_DIR 服务（默认端口 3172，BACKUP_KEEP=2）
 *   2. 启动自动备份存在；创建主机/快捷命令数据 → POST /api/system/backups →
 *      列表/文件/大小/下载校验；再次备份并验证 BACKUP_KEEP=2 清理旧备份；
 *      GET /api/system/info 字段齐全且 counts 正确
 *   3. 恢复：缺少 confirm → 400；不存在 → 404；伪造非法备份 → 400 中文错误且当前库无损；
 *      删除一条 snippet → restore 带 confirm:true → 数据恢复；pre-restore 快照存在；
 *      重启服务后数据仍为恢复后的状态
 *   4. /metrics Prometheus 文本、计数随 API 调用增长；/api/system/logs 返回日志且含 HTTP
 *      访问日志；DATA_DIR/logs/nebula.log 存在；备份删除接口
 *   5. SSH 连接池：127.0.0.1 主机连续 3 次 /api/dashboard/host-stats 均 ok → hits>0；
 *      /api/install/check 正常；/api/files/list /tmp 正常
 *   6. 响应头 X-Request-Id（自动生成 8hex / 客户端提供沿用）
 *   7. 优雅停机：SIGTERM → 退出码 0、日志含 shutdown、WAL 已 checkpoint、无残留进程
 *
 * 用法：node scripts/verify-stability.mjs [--skip-build]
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
const PORT = Number(process.env.STABILITY_VERIFY_PORT || 3172);
const BASE = `http://127.0.0.1:${PORT}`;
const SERVER_BIN = "/tmp/nebula-stability-verify";
const SERVER_LOG = "/tmp/nebula-stability-verify-server.log";
const SSH_USER = process.env.SSH_USER || "ubuntu";
const SSH_KEY_FILE = process.env.SSH_KEY || path.join(os.homedir(), ".ssh", "id_ed25519");

let passed = 0;
let failed = 0;
const failures = [];
let serverProc = null;
let dataDir = null;
let hostId = "";
let snippetBackupName = "";
const state = {};

function pass(name, detail = "") {
  passed++;
  console.log(`PASS  ${name}${detail ? ` — ${detail}` : ""}`);
}
function fail(name, detail = "") {
  failed++;
  failures.push({ name, detail });
  console.log(`FAIL  ${name}${detail ? ` — ${detail}` : ""}`);
}
async function step(name, fn, timeoutMs = 90000) {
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

function runCmd(cmd, cmdArgs, { timeout = 120000 } = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, cmdArgs, { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"] });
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

async function http(method, url, body, extraHeaders = {}) {
  const headers = { ...extraHeaders };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const res = await fetch(`${BASE}${url}`, {
    method,
    headers,
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
  });
  const buf = Buffer.from(await res.arrayBuffer());
  const text = buf.toString("utf8");
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  return { status: res.status, ok: res.ok, data, text, buf, headers: res.headers };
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
    await sleep(200);
  }
  return false;
}

async function startServer(extraEnv = {}) {
  if (await isPortOpen(PORT)) throw new Error(`端口 ${PORT} 已被占用`);
  if (!SKIP_BUILD || !fs.existsSync(SERVER_BIN)) {
    console.log("[server] 正在构建 Go 二进制…");
    const goBuild = await runCmd("go", ["build", "-o", SERVER_BIN, "./cmd/nebula"]);
    if (goBuild.code !== 0) throw new Error(`Go 构建失败：\n${(goBuild.stderr || goBuild.stdout).slice(-1500)}`);
  }
  if (!dataDir) dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "nebula-stability-verify-data-"));
  const logFd = fs.openSync(SERVER_LOG, "a");
  console.log(`[server] 启动 ${SERVER_BIN} -port ${PORT} -data-dir ${dataDir}`);
  serverProc = spawn(SERVER_BIN, ["-port", String(PORT), "-data-dir", dataDir], {
    cwd: ROOT,
    env: {
      ...process.env,
      NEBULA_AUTH_DISABLED: "1",
      BACKUP_KEEP: "2",
      BACKUP_INTERVAL_MINUTES: "60",
      LOG_FORMAT: "text",
      LOG_LEVEL: "info",
      LOG_HTTP: "api",
      ...extraEnv,
    },
    stdio: ["ignore", logFd, logFd],
    detached: true,
  });
  if (!(await waitForServer())) {
    let lg = "";
    try {
      lg = fs.readFileSync(SERVER_LOG, "utf8").slice(-2000);
    } catch {
      /* ignore */
    }
    throw new Error(`服务启动超时：${lg}`);
  }
}

/** Stop the server and report { code, signal }. */
async function stopServer(signal = "SIGTERM") {
  if (!serverProc) return { code: null, signal: null };
  const proc = serverProc;
  serverProc = null;
  const exited = new Promise((resolve) => {
    const t = setTimeout(() => {
      try {
        process.kill(-proc.pid, "SIGKILL");
      } catch {
        /* ignore */
      }
      resolve({ code: null, signal: "SIGKILL" });
    }, 6000);
    proc.once("exit", (code, sig) => {
      clearTimeout(t);
      resolve({ code, signal: sig });
    });
  });
  try {
    process.kill(-proc.pid, signal);
  } catch {
    try {
      proc.kill(signal);
    } catch {
      /* ignore */
    }
  }
  return exited;
}

function backupsDir() {
  return path.join(dataDir, "backups");
}
function autoBackups() {
  try {
    return fs
      .readdirSync(backupsDir())
      .filter((f) => f.startsWith("nebula-") && f.endsWith(".db"))
      .sort();
  } catch {
    return [];
  }
}

async function main() {
  try {
    await startServer();
  } catch (err) {
    fail("启动临时控制台服务", err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
    return;
  }

  try {
    /* ---------- 1. 启动日志 / 自动备份 ---------- */
    await step("启动时创建日志文件 DATA_DIR/logs/nebula.log 与首次自动备份", async () => {
      const logPath = path.join(dataDir, "logs", "nebula.log");
      const deadline = Date.now() + 5000;
      while (!fs.existsSync(logPath) && Date.now() < deadline) await sleep(100);
      assert(fs.existsSync(logPath), "日志文件不存在");
      const lg = fs.readFileSync(logPath, "utf8");
      assert(/starting NEBULA Console/.test(lg), "日志缺少启动记录");
      assert(/server listening/.test(lg), "日志缺少监听记录");
      // startup backup created asynchronously
      let list = [];
      const d2 = Date.now() + 5000;
      while (Date.now() < d2) {
        const r = await http("GET", "/api/system/backups");
        list = r.data?.backups || [];
        if (list.length > 0) break;
        await sleep(150);
      }
      assert(list.length >= 1, "启动自动备份未创建");
      assert(list[0].name.startsWith("nebula-") && list[0].size > 0, `备份异常：${JSON.stringify(list[0])}`);
      state.startupBackup = list[0].name;
      state.backupsAtStart = list.length;
      return `log=${logPath} · startup backup=${list[0].name} (${list[0].size}B)`;
    });

    /* ---------- 2. 数据准备 ---------- */
    await step("创建 127.0.0.1 测试主机与两条快捷命令", async () => {
      const keyText = fs.readFileSync(SSH_KEY_FILE, "utf8");
      const h = await http("POST", "/api/hosts", {
        name: "稳定性验证-本地",
        host: "127.0.0.1",
        port: 22,
        username: SSH_USER,
        authType: "privateKey",
        privateKey: keyText,
        group: "验证",
      });
      assert(h.status === 201 && h.data?.host?.id, `创建主机失败 ${h.status}: ${h.text.slice(0, 200)}`);
      hostId = h.data.host.id;
      for (const name of ["备份前命令A", "备份前命令B"]) {
        const s = await http("POST", "/api/snippets", { name, command: `echo ${name}` });
        assert(s.status === 201 && s.data?.snippet?.id, `创建快捷命令失败 ${s.status}: ${s.text.slice(0, 200)}`);
      }
      const list = await http("GET", "/api/snippets");
      assert((list.data?.snippets || []).length === 2, `snippets 数量异常：${(list.data?.snippets || []).length}`);
      return `host=${hostId}`;
    });

    /* ---------- 3. 立即备份 / 列表 / 下载 / 保留策略 ---------- */
    await step("POST /api/system/backups 立即备份 → 201；列表出现、文件存在且大小>0、可下载", async () => {
      const r = await http("POST", "/api/system/backups", { note: "e2e" });
      assert(r.status === 201 && r.data?.backup?.name, `状态 ${r.status}: ${r.text.slice(0, 200)}`);
      snippetBackupName = r.data.backup.name;
      assert(/^nebula-\d{8}-\d{6}/.test(snippetBackupName), `备份名格式：${snippetBackupName}`);
      const filePath = path.join(backupsDir(), snippetBackupName);
      assert(fs.existsSync(filePath), "备份文件不存在");
      const st = fs.statSync(filePath);
      assert(st.size > 0, "备份文件大小 0");
      const list = await http("GET", "/api/system/backups");
      assert(list.status === 200, `列表状态 ${list.status}`);
      const row = (list.data.backups || []).find((b) => b.name === snippetBackupName);
      assert(row && row.size === st.size && row.path && row.createdAt, `列表项不符：${JSON.stringify(row)}`);
      assert(list.data.policy?.intervalHours === 24 && list.data.policy?.keep === 2, `policy=${JSON.stringify(list.data.policy)}`);
      assert(list.data.lastBackupAt, "缺少 lastBackupAt");

      const dl = await http("GET", `/api/system/backups/${encodeURIComponent(snippetBackupName)}/download`);
      assert(dl.status === 200, `下载状态 ${dl.status}`);
      assert(dl.headers.get("content-disposition")?.includes(snippetBackupName), "缺少 Content-Disposition");
      assert(dl.buf.length === st.size, `下载大小 ${dl.buf.length} != ${st.size}`);
      assert(dl.buf.subarray(0, 15).toString("latin1") === "SQLite format 3", "下载内容不是 SQLite 文件");
      return `${snippetBackupName} (${st.size}B)`;
    });

    await step("GET /api/system/info 字段齐全且 counts 正确、dbSizeBytes>0", async () => {
      const r = await http("GET", "/api/system/info");
      assert(r.status === 200, `状态 ${r.status}`);
      const d = r.data;
      for (const k of ["version", "goVersion", "os", "arch", "pid", "startedAt", "uptimeSec", "dataDir", "dbPath", "dbSizeBytes", "walSizeBytes", "counts", "backup"]) {
        assert(k in d, `缺少字段 ${k}`);
      }
      assert(d.version && /^go/.test(d.goVersion), `version/goVersion=${d.version}/${d.goVersion}`);
      assert(d.dataDir === dataDir, `dataDir=${d.dataDir}`);
      assert(d.dbSizeBytes > 0, `dbSizeBytes=${d.dbSizeBytes}`);
      assert(d.walSizeBytes >= 0, `walSizeBytes=${d.walSizeBytes}`);
      assert(d.pid > 0 && d.uptimeSec >= 0, `pid/uptime`);
      assert(d.counts.hosts === 1, `counts.hosts=${d.counts.hosts}`);
      assert(d.counts.snippets === 2, `counts.snippets=${d.counts.snippets}`);
      assert(d.counts.auditEvents > 0, `counts.auditEvents=${d.counts.auditEvents}`);
      assert(d.counts.forward === undefined || true, "");
      assert("sessions" in d.counts && "forwards" in d.counts && "storageConnections" in d.counts, "counts 缺字段");
      assert(d.backup && d.backup.count >= 1, `backup=${JSON.stringify(d.backup)}`);
      return `db=${d.dbSizeBytes}B counts=${JSON.stringify(d.counts)}`;
    });

    await step("再次备份 2 次 + BACKUP_KEEP=2 验证旧备份被清理", async () => {
      const before = autoBackups();
      await sleep(1100);
      const r1 = await http("POST", "/api/system/backups", {});
      assert(r1.status === 201, `备份2状态 ${r1.status}`);
      await sleep(1100);
      const r2 = await http("POST", "/api/system/backups", {});
      assert(r2.status === 201, `备份3状态 ${r2.status}`);
      const after = autoBackups();
      assert(after.length <= 2, `保留策略未生效，存在 ${after.length} 份：${after.join(", ")}`);
      assert(after.includes(r2.data.backup.name), "最新备份缺失");
      assert(!after.includes(state.startupBackup), `最旧启动备份 ${state.startupBackup} 未被清理（before=${before.length}）`);
      // snippetBackupName should have been pruned too (it is older than r1/r2)
      assert(!after.includes(snippetBackupName), `旧备份 ${snippetBackupName} 未被清理`);
      assert(fs.existsSync(path.join(backupsDir(), snippetBackupName)) === false, "被清理的备份文件仍存在");
      // Bring back a backup containing both snippets for the restore test:
      // we need a backup taken when snippets=2. r1 was taken while snippets=2
      // (before we delete anything), so use r1 as restore target.
      state.restoreTarget = r1.data.backup.name;
      return `kept ${after.join(", ")}`;
    });

    /* ---------- 4. 恢复错误场景 ---------- */
    await step("缺少 confirm → 400 中文提示；不存在 → 404；非法备份 → 400 且当前库无损", async () => {
      // delete one snippet so we can verify restore brings it back
      const snips = await http("GET", "/api/snippets");
      const victim = (snips.data.snippets || []).find((s) => s.name === "备份前命令B");
      assert(victim, "未找到待删除 snippet");
      const del = await http("DELETE", `/api/snippets/${victim.id}`);
      assert(del.status === 200, `删除 snippet 状态 ${del.status}`);
      state.deletedSnippetId = victim.id;

      const noConfirm = await http("POST", "/api/system/restore", { backup: state.restoreTarget });
      assert(noConfirm.status === 400, `缺 confirm 状态 ${noConfirm.status}`);
      assert(/confirm/.test(noConfirm.data?.error || "") && /[\u4e00-\u9fa5]/.test(noConfirm.data?.error || ""), `错误提示：${noConfirm.text}`);

      const missing = await http("POST", "/api/system/restore", { backup: "nebula-19990101-000000.db", confirm: true });
      assert(missing.status === 404, `不存在备份状态 ${missing.status}`);

      // forged invalid sqlite file (valid name, garbage content)
      const fakeName = "nebula-20990101-000000.db";
      fs.writeFileSync(path.join(backupsDir(), fakeName), Buffer.concat([Buffer.from("SQLite format 3\0"), Buffer.from("garbage".repeat(200))]));
      const fake = await http("POST", "/api/system/restore", { backup: fakeName, confirm: true });
      assert(fake.status === 400, `非法备份状态 ${fake.status}: ${fake.text.slice(0, 120)}`);
      assert(/[\u4e00-\u9fa5]/.test(fake.data?.error || ""), `非法备份错误应为中文：${fake.text}`);
      // traversal / bad name
      const badName = await http("POST", "/api/system/restore", { backup: "../nebula.db", confirm: true });
      assert(badName.status === 400, `非法名称状态 ${badName.status}`);
      fs.rmSync(path.join(backupsDir(), fakeName), { force: true });

      // DB must still be intact with the snippet deleted (not restored)
      const after = await http("GET", "/api/snippets");
      assert((after.data.snippets || []).length === 1, `失败恢复后 snippet 数量=${(after.data.snippets || []).length}`);
      const hosts = await http("GET", "/api/hosts");
      assert((hosts.data.hosts || []).length === 1, "主机数据受损");
      return "400/404/400 中文错误，当前库无损";
    });

    await step("POST /api/system/restore {backup, confirm:true} → 恢复数据 + pre-restore 快照", async () => {
      const r = await http("POST", "/api/system/restore", { backup: state.restoreTarget, confirm: true });
      assert(r.status === 200 && r.data?.ok === true, `恢复状态 ${r.status}: ${r.text.slice(0, 200)}`);
      assert(r.data.restored === state.restoreTarget, `restored=${r.data.restored}`);
      assert(/^pre-restore-/.test(r.data.preRestoreBackup || ""), `preRestoreBackup=${r.data.preRestoreBackup}`);
      assert(fs.existsSync(path.join(backupsDir(), r.data.preRestoreBackup)), "pre-restore 快照文件不存在");
      state.preRestore = r.data.preRestoreBackup;
      const after = await http("GET", "/api/snippets");
      assert((after.data.snippets || []).length === 2, `恢复后 snippet 数量=${(after.data.snippets || []).length}`);
      assert((after.data.snippets || []).some((s) => s.name === "备份前命令B"), "恢复后缺少 备份前命令B");
      const hosts = await http("GET", "/api/hosts");
      assert((hosts.data.hosts || []).length === 1, "恢复后主机丢失");
      // restored host credentials remain decryptable (list + get host)
      const one = await http("GET", `/api/hosts/${hostId}`);
      assert(one.status === 200 && one.data?.host?.hasKey === true, `恢复后主机详情：${one.status} ${one.text.slice(0, 120)}`);
      // Audit has system restore event
      const audit = await http("GET", "/api/audit?type=system&limit=20");
      assert(audit.status === 200, `审计查询状态 ${audit.status}`);
      const events = audit.data?.events || [];
      assert(events.some((e) => /恢复数据库/.test(e.message || "")), `审计缺少恢复事件：${events.map((e) => e.message).slice(0, 3)}`);
      return `restored=${state.restoreTarget} pre=${state.preRestore}`;
    });

    /* ---------- 5. 指标 / 日志 ---------- */
    await step("GET /metrics 返回 Prometheus 文本且计数随 API 调用增长", async () => {
      const before = await http("GET", "/metrics");
      assert(before.status === 200, `状态 ${before.status}`);
      assert((before.headers.get("content-type") || "").startsWith("text/plain; version=0.0.4"), `Content-Type: ${before.headers.get("content-type")}`);
      for (const needle of ["nebula_http_requests_total", "nebula_http_request_duration_seconds_bucket", "nebula_db_size_bytes", "nebula_uptime_seconds", "nebula_go_goroutines", "nebula_go_mem_alloc_bytes", "nebula_terminal_sessions_active", "nebula_ssh_pool_open", "nebula_ssh_pool_hits_total"]) {
        assert(before.text.includes(needle), `指标缺少 ${needle}`);
      }
      const countHosts = (txt) => {
        const m = txt.match(/nebula_http_requests_total\{method="GET",group="hosts",status="200"\} (\d+)/);
        return m ? Number(m[1]) : 0;
      };
      const c0 = countHosts(before.text);
      for (let i = 0; i < 3; i++) {
        const r = await http("GET", "/api/hosts");
        assert(r.status === 200, `/api/hosts 状态 ${r.status}`);
      }
      const after = await http("GET", "/metrics");
      const c1 = countHosts(after.text);
      assert(c1 >= c0 + 3, `hosts 请求计数未增长：${c0} -> ${c1}`);
      assert(/nebula_db_size_bytes \d+/.test(after.text) && !/nebula_db_size_bytes 0\n/.test(after.text), "db size 为 0");
      assert(/nebula_ssh_pool_open \d+/.test(after.text), "缺少 pool_open 值");
      return `hosts counter ${c0} -> ${c1}`;
    });

    await step("GET /api/system/logs 返回日志且包含 HTTP 访问日志；日志轮转文件列表", async () => {
      const r = await http("GET", "/api/system/logs?lines=500");
      assert(r.status === 200, `状态 ${r.status}`);
      assert(Array.isArray(r.data?.lines) && r.data.lines.length > 0, "logs.lines 为空");
      assert(r.data.lines.length <= 500, "超过 500 行上限");
      assert(r.data.format === "text" && r.data.level === "info", `format/level=${r.data.format}/${r.data.level}`);
      assert(Array.isArray(r.data.files) && r.data.files.some((f) => f.name === "nebula.log" && f.size > 0), `files=${JSON.stringify(r.data.files)}`);
      const joined = r.data.lines.join("\n");
      assert(/msg=http/.test(joined) || /path=\/api\//.test(joined), "日志缺少 HTTP 访问日志");
      assert(joined.includes("requestId="), "HTTP 访问日志缺少 requestId");
      assert(/GET \/api\/hosts|path=\/api\/hosts/.test(joined), "日志缺少 /api/hosts 访问记录");
      // level filter
      const warn = await http("GET", "/api/system/logs?lines=500&level=warn");
      assert(warn.status === 200, `warn 过滤状态 ${warn.status}`);
      for (const line of warn.data.lines || []) {
        assert(/level=WARN/.test(line), `warn 过滤混入非 WARN 行：${line.slice(0, 120)}`);
      }
      // lines clamp
      const clamped = await http("GET", "/api/system/logs?lines=9999");
      assert(clamped.data.lines.length <= 500, "lines 未限制到 500");
      return `${r.data.lines.length} 行，files=${r.data.files.map((f) => f.name).join(",")}`;
    });

    /* ---------- 6. SSH 连接池 ---------- */
    await step("SSH 连接池：/api/dashboard/host-stats 连续 3 次 ok 且 nebula_ssh_pool_hits_total 增长", async () => {
      const m0 = await http("GET", "/metrics");
      const hits0 = Number((m0.text.match(/nebula_ssh_pool_hits_total (\d+)/) || [0, 0])[1]);
      for (let i = 0; i < 3; i++) {
        const r = await http("POST", "/api/dashboard/host-stats", { hostId });
        assert(r.status === 200, `host-stats 状态 ${r.status}`);
        assert(r.data?.ok === true && r.data?.stats?.memTotalMb > 0, `host-stats #${i + 1} 失败：${r.text.slice(0, 160)}`);
      }
      const m1 = await http("GET", "/metrics");
      const hits1 = Number((m1.text.match(/nebula_ssh_pool_hits_total (\d+)/) || [0, 0])[1]);
      assert(hits1 > hits0, `nebula_ssh_pool_hits_total 未增长：${hits0} -> ${hits1}`);
      assert(/nebula_ssh_operations_total\{op="exec"\} \d+/.test(m1.text), "缺少 ssh exec 操作计数");
      return `hits ${hits0} -> ${hits1}`;
    });

    await step("/api/install/check 正常（走连接池）", async () => {
      const r = await http("GET", `/api/install/check?hostId=${hostId}&toolIds=tmux`);
      assert(r.status === 200, `状态 ${r.status}: ${r.text.slice(0, 160)}`);
      assert(Array.isArray(r.data?.checks) && r.data.checks.length >= 1, `checks=${JSON.stringify(r.data?.checks)?.slice(0, 120)}`);
      assert(r.data.platform && r.data.platform.os, "缺少 platform");
      return `checks=${r.data.checks.map((c) => c.id + ":" + c.installed).join(",")}`;
    });

    await step("/api/files/list 对 127.0.0.1 /tmp 正常（走连接池）", async () => {
      const r = await http("GET", `/api/files/list?hostId=${hostId}&path=/tmp`);
      assert(r.status === 200, `状态 ${r.status}: ${r.text.slice(0, 160)}`);
      assert(r.data?.path === "/tmp" && Array.isArray(r.data.entries), `响应异常：${r.text.slice(0, 160)}`);
      assert(r.data.total >= 0, "total 缺失");
      return `entries=${r.data.entries.length}`;
    });

    await step("X-Request-Id 响应头：自动生成 8hex / 客户端提供则沿用", async () => {
      const r1 = await http("GET", "/api/health");
      const rid = r1.headers.get("x-request-id") || "";
      assert(/^[0-9a-f]{8}$/.test(rid), `自动 requestId=${rid}`);
      const r2 = await http("GET", "/api/health", undefined, { "X-Request-Id": "abcd1234" });
      assert(r2.headers.get("x-request-id") === "abcd1234", `沿用失败：${r2.headers.get("x-request-id")}`);
      return `generated=${rid}`;
    });

    await step("删除备份接口：POST /api/system/backups/{name}/delete", async () => {
      const list = await http("GET", "/api/system/backups");
      const victim = (list.data.backups || []).find((b) => b.name.startsWith("pre-restore-"));
      assert(victim, "未找到 pre-restore 备份");
      const del = await http("POST", `/api/system/backups/${encodeURIComponent(victim.name)}/delete`, {});
      assert(del.status === 200 && del.data?.ok === true, `删除状态 ${del.status}: ${del.text.slice(0, 120)}`);
      assert(!fs.existsSync(path.join(backupsDir(), victim.name)), "删除后文件仍存在");
      const del2 = await http("POST", `/api/system/backups/${encodeURIComponent(victim.name)}/delete`, {});
      assert(del2.status === 404, `重复删除状态 ${del2.status}`);
      const bad = await http("POST", `/api/system/backups/${encodeURIComponent("../nebula.db")}/delete`, {});
      assert(bad.status === 400 || bad.status === 404, `非法名称删除状态 ${bad.status}`);
      // audit has delete event
      const audit = await http("GET", "/api/audit?type=system&limit=20");
      assert((audit.data?.events || []).some((e) => /删除数据库备份/.test(e.message || "")), "审计缺少备份删除事件");
      return `deleted ${victim.name}`;
    });

    /* ---------- 7. 优雅停机 + 重启持久化 ---------- */
    let stopResult = null;
    await step("SIGTERM 优雅停机：退出码 0、日志含 shutdown、WAL 已 checkpoint、无残留进程", async () => {
      const pid = serverProc?.pid;
      const walPath = path.join(dataDir, "nebula.db-wal");
      stopResult = await stopServer("SIGTERM");
      assert(stopResult.code === 0, `退出码=${stopResult.code} signal=${stopResult.signal}`);
      assert(fs.existsSync(walPath) === false || fs.statSync(walPath).size === 0, `WAL 未 checkpoint：${fs.existsSync(walPath) ? fs.statSync(walPath).size : 0}B`);
      const lg = fs.readFileSync(path.join(dataDir, "logs", "nebula.log"), "utf8");
      assert(/shutdown signal received/.test(lg), "日志缺少 shutdown signal received");
      assert(/shutdown started/.test(lg), "日志缺少 shutdown started");
      assert(/shutdown complete/.test(lg), "日志缺少 shutdown complete");
      let alive = true;
      try {
        process.kill(pid, 0);
      } catch {
        alive = false;
      }
      assert(!alive, "进程仍存活");
      return `exit code=${stopResult.code}`;
    });

    await step("重启服务后数据仍为恢复后的状态（2 条快捷命令 + 1 台主机）", async () => {
      await startServer({ BACKUP_INTERVAL_MINUTES: "0" });
      const snips = await http("GET", "/api/snippets");
      assert((snips.data.snippets || []).length === 2, `重启后 snippets=${(snips.data.snippets || []).length}`);
      const hosts = await http("GET", "/api/hosts");
      assert((hosts.data.hosts || []).length === 1, `重启后 hosts=${(hosts.data.hosts || []).length}`);
      const info = await http("GET", "/api/system/info");
      assert(info.status === 200 && info.data.counts.hosts === 1, "重启后 system/info 异常");
      return `snippets=2 hosts=1 uptime=${info.data.uptimeSec}s`;
    });

    await step("二次 SIGTERM 正常退出（无孤儿进程）", async () => {
      const pid = serverProc?.pid;
      const res = await stopServer("SIGTERM");
      assert(res.code === 0, `退出码=${res.code}`);
      let alive = true;
      try {
        process.kill(pid, 0);
      } catch {
        alive = false;
      }
      assert(!alive, "进程仍存活");
      return "clean exit";
    });
  } finally {
    if (serverProc) {
      await stopServer("SIGKILL");
    }
    if (dataDir && !args.includes("--keep-data")) {
      try {
        fs.rmSync(dataDir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
  }

  console.log(`\n===== 稳定性验证结果：PASS ${passed} / FAIL ${failed} =====`);
  if (failed > 0) {
    for (const f of failures) console.log(`  ✗ ${f.name} — ${f.detail}`);
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
