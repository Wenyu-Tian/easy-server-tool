#!/usr/bin/env node
/**
 * NEBULA Console (Go) — NEBULA Deploy v1 运维与扩展能力验证脚本
 * （应用配额与磁盘监控 / 项目与批量操作 / Webhook 事件 / 统一维护任务调度）
 *
 * 覆盖：
 *   1. 运维设置与用量统计：GET/PATCH /console/ops-settings（校验/持久化）、
 *      GET /console/usage（磁盘总量/已用/剩余/阈值）、GET /console/apps/{id}/usage、
 *      Agent GET /agent/apps/{id}/usage 与 app_status.usage（releases/data/backups/logs/db 分项）
 *   2. 应用配额：GET/PUT /console/apps/{id}/quota（磁盘/内存/CPU/pids 覆盖默认）；
 *      磁盘超限 → 发布被拦截 422 ND_E_QUOTA（details.resource=disk）且旧版本继续服务；
 *      内存配额不足 → 422 ND_E_QUOTA（details.resource=memory）；调高配额后发布成功；
 *      系统磁盘剩余空间低于阈值 → 422 ND_E_QUOTA（details.resource=systemDisk）；
 *      配额状态 overQuota 正确；租户事件 quota.exceeded 触发
 *   3. 磁盘监控：metrics_sample 维护任务采样写入 nd_usage_samples（宿主+每应用分项字段）；
 *      GET /console/usage/history；磁盘阈值调高 → disk.low 告警事件 + 审计 + usage.server.low
 *   4. 项目与批量：POST/GET/PATCH /console/projects（重名 409、未知 404、删除非空 409）；
 *      按项目创建/筛选应用（console ?projectId= 与 agent ?projectId=）；
 *      项目级批量 deploy（JSON base64 + multipart 两种入口；逐项结果；部分失败仍返回其余结果）；
 *      项目级 status（逐应用状态/用量/配额）；项目级 rollback（逐项结果）
 *   5. Webhook：SSRF 防护（127.0.0.1 / 169.254.169.254 / [::1] / 10.x / file:// 被拒；allowPrivate 可配置）；
 *      创建订阅（secret 仅响应返回一次，DB 仅存 enc:v1 密文，响应/列表不泄露）；
 *      测试发送（本地 HTTP 接收器校验 HMAC-SHA256 签名头 X-Nebula-Signature、事件头、投递信封）；
 *      事件触发：deploy.succeeded / deploy.failed / rolled_back / confirmation.pending /
 *      domain.active / quota.exceeded / db.backup.failed / disk.low（+ recover 钩子）；
 *      指数退避重试（接收器前 2 次 500 第 3 次 200 → success attempts=3）与永久失败（maxAttempts 用尽 → failed）；
 *      投递日志与最近状态（lastDelivery/lastStatus/stats）；PATCH 修改订阅/停用/删除；事件表 /console/events/history
 *   6. 维护任务：GET /console/maintenance（调度器 running、任务注册表：daily_backup / cert_renew /
 *      backup_cleanup / upload_tmp_cleanup / metrics_sample / confirm_expiry）；
 *      POST /console/maintenance/run（按任务/全部立即运行，逐项结果）；runs 历史；
 *      daily_backup 幂等（同日重复运行不重复备份）；upload_tmp_cleanup 清理过期临时文件、保留新文件；
 *      cert_renew 续期（certRenewDays 调大触发）；并发保护（同时运行同一任务第二次 skipped already_running）；
 *      未知任务 400；计划调度器自动触发指标采样（启动时）
 *   7. 审计：console/audit 含 update_quota / quota_exceeded / create_webhook / maintenance_run / disk_low 等，
 *      且无令牌/secret 明文
 *
 * 用法：
 *   node scripts/verify-deploy-ops.mjs [--skip-build] [--keep-data] [--port 3225] [--bin /tmp/nebula]
 */
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import nodeHttp from "node:http";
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
const PORT = Number(opt("--port", process.env.DEPLOY_OPS_PORT || 3225));
const BASE = `http://127.0.0.1:${PORT}`;
const BIN = opt("--bin", "/tmp/nebula-deploy-ops-verify");
const LOG_PATH = "/tmp/nebula-deploy-ops-verify.log";
const SERVER_IP = "203.0.113.10";

/* ------------------------------ 结果记录 ------------------------------ */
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
function assert(cond, msg) {
  if (!cond) throw new Error(msg || "断言失败");
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ------------------------------ HTTP ------------------------------ */
async function http(method, p, body, headers = {}) {
  const isForm = body instanceof FormData;
  const res = await fetch(BASE + p, {
    method,
    headers: {
      ...(body !== undefined && !isForm ? { "Content-Type": "application/json" } : {}),
      ...headers,
    },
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
}
const consoleApi = (method, p, body, headers = {}) => http(method, `/api/plugins/nebula-deploy/api/console${p}`, body, headers);
const agentApi = (method, p, body, token, extra = {}) =>
  http(method, `/api/plugins/nebula-deploy/api/agent${p}`, body, { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...extra });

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
    }, optsIn.timeout || 180000);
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

/* ------------------------------ 服务器管理 ------------------------------ */
let serverProc = null;
let dataDir = null;
let deployRoot = null;
let homeDir = null;
const tmpDirs = [];
function spawnServer() {
  const logFd = fs.openSync(LOG_PATH, "a");
  serverProc = spawn(BIN, ["-port", String(PORT), "-data-dir", dataDir], {
    cwd: path.join(os.tmpdir(), "nebula-deploy-ops-verify-cwd"),
    env: {
      ...process.env,
      NEBULA_AUTH_DISABLED: "1",
      NEBULA_WEB_DIR: path.join(ROOT, "dist", "web"),
      NEBULA_DEPLOY_RUNTIME: "fake",
      NEBULA_DEPLOY_FAKE: "1",
      NEBULA_DEPLOY_ROOT: deployRoot,
      NEBULA_DEPLOY_SERVER_IP: SERVER_IP,
      NEBULA_DEPLOY_MAINT_TICK_MS: "400",
      NEBULA_DEPLOY_MAINT_TEST_DELAY_MS: "400",
    },
    stdio: ["ignore", logFd, logFd],
    detached: true,
  });
  serverProc.on("exit", () => {});
}
async function waitForServer(timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${BASE}/api/health`, { signal: AbortSignal.timeout(2000) });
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
  await sleep(200);
}
async function startServer() {
  if (!SKIP_BUILD || !fs.existsSync(BIN)) {
    console.log("[build] 构建 Go 二进制…");
    const b = await runCmd("go", ["build", "-o", BIN, "./cmd/nebula"]);
    if (b.code !== 0) throw new Error(`Go 构建失败：\n${(b.stderr || b.stdout).slice(-1500)}`);
  }
  fs.mkdirSync(path.join(os.tmpdir(), "nebula-deploy-ops-verify-cwd"), { recursive: true });
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "nebula-deploy-ops-data-"));
  deployRoot = fs.mkdtempSync(path.join(os.tmpdir(), "nebula-deploy-ops-root-"));
  homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "nebula-deploy-ops-home-"));
  tmpDirs.push(dataDir, deployRoot, homeDir);
  spawnServer();
  if (!(await waitForServer())) {
    let lg = "";
    try {
      lg = fs.readFileSync(LOG_PATH, "utf8").slice(-2000);
    } catch {
      /* ignore */
    }
    throw new Error(`服务启动超时：${lg}`);
  }
  console.log(`[server] 已启动：${BASE} · DATA_DIR=${dataDir} · DEPLOY_ROOT=${deployRoot}`);
}

/* ------------------------------ CLI / 夹具 ------------------------------ */
function cli(cwd, cliArgs, extraEnv = {}) {
  return runCmd(BIN, cliArgs, { cwd, env: { HOME: homeDir, NEBULA_DEPLOY_PROJECT_DIR: cwd, ...extraEnv }, timeout: 120000 });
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
function staticProject(name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `nebula-deploy-ops-${name}-`));
  tmpDirs.push(dir);
  fs.writeFileSync(path.join(dir, "index.html"), `<!doctype html><html><body><h1>${name} v1</h1></body></html>\n`);
  fs.writeFileSync(path.join(dir, "nebula.config.json"), JSON.stringify({ app: name }, null, 2));
  return dir;
}
async function packProject(dir) {
  const p = await cliJson(dir, ["pack"]);
  assert(p.code === 0 && p.data?.ok, `pack 失败：${(p.stderr || p.stdout).slice(0, 500)}`);
  const bundleText = fs.readFileSync(p.data.bundlePath, "utf8");
  const pkgB64 = fs.readFileSync(p.data.packagePath).toString("base64");
  return { bundle: bundleText, bundleObj: JSON.parse(bundleText), pkgB64, bundlePath: p.data.bundlePath, packagePath: p.data.packagePath };
}
function appDirOf(name) {
  return path.join(deployRoot, "var", "lib", "nebula", "users", "admin", "apps", name);
}
function dbFile() {
  return path.join(dataDir, "nebula.db");
}
function sqliteAll(sql, params = []) {
  const db = new DatabaseSync(dbFile(), { readOnly: true });
  try {
    return db.prepare(sql).all(...params);
  } finally {
    db.close();
  }
}
function sqliteGet(sql, params = []) {
  const db = new DatabaseSync(dbFile(), { readOnly: true });
  try {
    return db.prepare(sql).get(...params);
  } finally {
    db.close();
  }
}

/* ------------------------------ Webhook 接收器 ------------------------------ */
const receiver = {
  server: null,
  port: 0,
  requests: [],
  failPaths: {}, // pathPrefix -> remaining failures
  handler(req, res) {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      const rec = { path: req.url, headers: req.headers, body, ts: Date.now() };
      let json = null;
      try {
        json = JSON.parse(body);
      } catch {
        /* ignore */
      }
      rec.event = json?.type || "";
      rec.data = json?.data || {};
      this.requests.push(rec);
      for (const prefix of Object.keys(this.failPaths)) {
        if (req.url.startsWith(prefix) && this.failPaths[prefix] > 0) {
          this.failPaths[prefix]--;
          res.writeHead(500, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: false, fail: this.failPaths[prefix] + 1 }));
          return;
        }
      }
      if (req.url.startsWith("/always-fail")) {
        res.writeHead(503, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, received: json?.id || null }));
    });
  },
  async start() {
    this.server = nodeHttp.createServer((req, res) => this.handler(req, res));
    await new Promise((resolve) => this.server.listen(0, "127.0.0.1", resolve));
    this.port = this.server.address().port;
  },
  async stop() {
    if (this.server) {
      await new Promise((resolve) => this.server.close(resolve));
      this.server = null;
    }
  },
  url(p) {
    return `http://127.0.0.1:${this.port}${p}`;
  },
  since(index) {
    return this.requests.slice(index);
  },
  clear() {
    this.requests.length = 0;
  },
};
function verifySignature(rec, secret) {
  const expected = "sha256=" + crypto.createHmac("sha256", secret).update(rec.body).digest("hex");
  return rec.headers["x-nebula-signature"] === expected;
}
async function waitFor(fn, timeoutMs = 10000, intervalMs = 100) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    last = await fn();
    if (last) return last;
    await sleep(intervalMs);
  }
  return null;
}
async function waitDelivery(webhookId, { eventType, deliveryId, timeoutMs = 12000, terminalOnly = true } = {}) {
  return waitFor(async () => {
    const q = new URLSearchParams({ limit: "50" });
    const r = await consoleApi("GET", `/webhooks/${webhookId}/deliveries?${q}`);
    const items = r.data?.items || [];
    for (const d of items) {
      if (deliveryId && d.id !== deliveryId) continue;
      if (eventType && d.eventType !== eventType) continue;
      if (terminalOnly && !["success", "failed"].includes(d.status)) return null;
      return d;
    }
    return null;
  }, timeoutMs, 120);
}

/* ------------------------------ 主流程 ------------------------------ */
async function main() {
  try {
    await receiver.start();
    await startServer();
    let token = "";
    let opsAppId = "";
    let opsDir = "";
    let opsPkgV1 = null;
    let opsPkgV2 = null;
    let hookId = "";
    const hookSecret = "whsec_verify_ops_secret_001";
    let filterHookId = "";
    let retryHookId = "";
    let failHookId = "";
    let projectId = "";
    let projA = { appId: "", dir: "", v1: null, v2: null };
    let projB = { appId: "", dir: "", v1: null, v2: null };

    /* ==================== 1. 设置与用量 ==================== */
    await step("运维设置：GET/PATCH /console/ops-settings（默认值、校验、持久化、未知字段 400）", async () => {
      const g = await consoleApi("GET", "/ops-settings");
      assert(g.status === 200 && g.data?.settings, `GET ops-settings 失败：${g.status}`);
      const s = g.data.settings;
      assert(s.diskWarnPercent === 90 && s.minFreeDiskMb === 512 && s.metricsIntervalSec === 60, `默认值异常：${JSON.stringify(s)}`);
      assert(s.defaultDiskMb === 2048 && s.defaultMemoryMb === 512 && s.defaultCpu === 1 && s.webhookAllowPrivate === false, "默认配额/webhook 设置异常");
      const bad = await consoleApi("PATCH", "/ops-settings", { diskWarnPercent: 0 });
      assert(bad.status === 400 && bad.data?.code === "ND_E_VALIDATION", `非法 diskWarnPercent 应 400：${bad.status}`);
      const unk = await consoleApi("PATCH", "/ops-settings", { nope: 1 });
      assert(unk.status === 400 && unk.data?.code === "ND_E_VALIDATION", "未知字段应 400");
      const p = await consoleApi("PATCH", "/ops-settings", { tmpMaxAgeHours: 12 });
      assert(p.status === 200 && p.data?.settings?.tmpMaxAgeHours === 12, `PATCH 失败：${p.text.slice(0, 200)}`);
      const g2 = await consoleApi("GET", "/ops-settings");
      assert(g2.data.settings.tmpMaxAgeHours === 12 && g2.data.settings.diskWarnPercent === 90, "设置未持久化");
      await consoleApi("PATCH", "/ops-settings", { tmpMaxAgeHours: 24 });
      return "ops-settings 默认值/校验/持久化正常";
    });

    await step("用量统计：磁盘总量/已用/剩余 + 每应用 releases/data/backups/logs/db 分项（Console 与 Agent）", async () => {
      const u0 = await consoleApi("GET", "/usage");
      assert(u0.status === 200 && u0.data?.server, `GET usage 失败：${u0.status}`);
      const srv = u0.data.server;
      assert(srv.totalBytes > 0 && srv.usedBytes > 0 && srv.freeBytes > 0 && srv.usedPercent > 0, `磁盘统计异常：${JSON.stringify(srv)}`);
      assert(typeof srv.low === "boolean" && srv.diskWarnPercent === 90 && srv.minFreeDiskMb === 512, "磁盘阈值字段缺失");
      const tok = await consoleApi("POST", "/tokens", { name: "ops-verify", tier: "deployer", apps: ["*"], expiresInDays: 90 });
      assert(tok.status === 201 && tok.data?.token, `创建令牌失败：${tok.status}`);
      token = tok.data.token;
      const login = await cliJson(homeDir, ["login", "--server", BASE, "--token", token]);
      assert(login.code === 0, `CLI login 失败：${login.stderr}`);

      opsDir = staticProject("ops-app");
      const p1 = await packProject(opsDir);
      opsPkgV1 = p1;
      const d = await cliJson(opsDir, ["deploy"]);
      assert(d.code === 0 && d.data?.status === "succeeded" && d.data?.version === 1, `首次部署失败：${(d.stdout || d.stderr).slice(0, 500)}`);
      opsAppId = d.data.appId;
      // write data / log / backup markers to exercise all breakdown fields
      const dir = appDirOf("ops-app");
      fs.writeFileSync(path.join(dir, "data", "user.dat"), crypto.randomBytes(4096));
      fs.appendFileSync(path.join(dir, "logs", "deploy.log"), "custom log line\n");
      fs.mkdirSync(path.join(dir, "backups", "manual"), { recursive: true });
      fs.writeFileSync(path.join(dir, "backups", "manual", "b.bin"), crypto.randomBytes(2048));

      const u = await consoleApi("GET", `/apps/${opsAppId}/usage`);
      assert(u.status === 200 && u.data?.usage, `GET app usage 失败：${u.text.slice(0, 200)}`);
      const us = u.data.usage;
      assert(us.releasesBytes > 0, `releasesBytes 应 >0：${JSON.stringify(us)}`);
      assert(us.dataBytes >= 4096, `dataBytes 应 ≥4096：${us.dataBytes}`);
      assert(us.logsBytes > 0, `logsBytes 应 >0：${us.logsBytes}`);
      assert(us.backupsBytes >= 2048, `backupsBytes 应 ≥2048：${us.backupsBytes}`);
      assert(us.dbBytes === 0 && us.totalBytes === us.releasesBytes + us.dataBytes + us.backupsBytes + us.logsBytes + us.dbBytes, "totalBytes 求和不符");
      assert(us.quota?.diskMb === 2048 && us.quota?.memoryMb === 512 && us.quota?.cpu === 1, `有效配额异常：${JSON.stringify(us.quota)}`);
      assert(us.limitBytes === 2048 * 1024 * 1024 && us.overQuota === false, "配额上限/超限状态异常");

      const au = await agentApi("GET", `/apps/${opsAppId}/usage`, undefined, token);
      assert(au.status === 200 && au.data?.usage?.totalBytes === us.totalBytes, `Agent usage 不一致：${au.text.slice(0, 200)}`);
      const st = await agentApi("GET", `/apps/${opsAppId}/status`, undefined, token);
      assert(st.status === 200 && st.data?.usage?.releasesBytes === us.releasesBytes, "app_status 缺少 usage");
      const list = await consoleApi("GET", "/usage");
      assert(list.data.apps.some((x) => x.appId === opsAppId && x.totalBytes === us.totalBytes), "/console/usage apps 缺少该应用");
      assert(list.data.totals.totalBytes >= us.totalBytes, "usage totals 异常");
      return `app=${opsAppId} releases=${us.releasesBytes} data=${us.dataBytes} logs=${us.logsBytes} backups=${us.backupsBytes} total=${us.totalBytes}`;
    });

    /* ==================== 2. 配额与磁盘拦截 ==================== */
    await step("配额设置：GET/PUT /console/apps/{id}/quota（磁盘/内存/CPU/pids 覆盖默认、校验、审计）", async () => {
      const g = await consoleApi("GET", `/apps/${opsAppId}/quota`);
      assert(g.status === 200 && g.data?.quota?.diskMb === 2048 && g.data?.defaults?.diskMb === 2048, `GET quota 异常：${g.text.slice(0, 200)}`);
      const bad = await consoleApi("PUT", `/apps/${opsAppId}/quota`, { diskMb: 0 });
      assert(bad.status === 400 && bad.data?.code === "ND_E_VALIDATION", `非法 quota 应 400：${bad.status}`);
      const bad2 = await consoleApi("PUT", `/apps/${opsAppId}/quota`, { cpu: 999 });
      assert(bad2.status === 400 && bad2.data?.code === "ND_E_VALIDATION", "非法 cpu 应 400");
      const p = await consoleApi("PUT", `/apps/${opsAppId}/quota`, { diskMb: 1, memoryMb: 256, cpu: 0.5, pids: 64 });
      assert(p.status === 200 && p.data?.configured?.diskMb === 1 && p.data?.configured?.memoryMb === 256 && p.data?.configured?.cpu === 0.5 && p.data?.configured?.pids === 64, `PUT quota 失败：${p.text.slice(0, 300)}`);
      const row = sqliteGet("SELECT quota_json FROM nd_apps WHERE id=?", [opsAppId]);
      const qj = JSON.parse(row.quota_json);
      assert(qj.diskMb === 1 && qj.memoryMb === 256 && qj.cpu === 0.5 && qj.pids === 64, "quota_json 未持久化");
      const audit = await consoleApi("GET", "/audit?limit=20");
      assert((audit.data?.items || []).some((x) => x.action === "update_quota" && x.appId === opsAppId), "缺少 update_quota 审计");
      return "quota 覆盖默认并持久化";
    });

    await step("配额拦截：磁盘超限 → 422 ND_E_QUOTA(resource=disk)，旧版本继续服务；调高配额后可发布", async () => {
      const dir = appDirOf("ops-app");
      await consoleApi("PUT", `/apps/${opsAppId}/quota`, { diskMb: 1, memoryMb: 512, cpu: 1, pids: 128 });
      fs.writeFileSync(path.join(dir, "data", "big.bin"), Buffer.alloc(2 * 1024 * 1024, 7));
      const u = await consoleApi("GET", `/apps/${opsAppId}/usage`);
      assert(u.data.usage.overQuota === true && u.data.usage.over.includes("disk"), `overQuota 应为 true：${JSON.stringify(u.data.usage.over)}`);
      fs.writeFileSync(path.join(opsDir, "index.html"), "<!doctype html><html><body><h1>ops-app v2</h1></body></html>\n");
      const p2 = await packProject(opsDir);
      opsPkgV2 = p2;
      const d = await cliJson(opsDir, ["deploy"]);
      const out = d.data || {};
      assert(d.code !== 0, `配额超限应发布失败（exit=${d.code}）：${JSON.stringify(out).slice(0, 300)}`);
      assert(out.error?.code === "ND_E_QUOTA" || out.code === "ND_E_QUOTA", `错误码应为 ND_E_QUOTA：${JSON.stringify(out).slice(0, 400)}`);
      const errObj = out.error?.code === "ND_E_QUOTA" ? out.error : out;
      assert(errObj.details?.resource === "disk", `details.resource 应为 disk：${JSON.stringify(errObj.details || {}).slice(0, 300)}`);
      assert(errObj.details?.limitMb === 1 && errObj.details?.usageBytes > 2 * 1024 * 1024, `details 用量信息异常：${JSON.stringify(errObj.details || {}).slice(0, 300)}`);
      const st = await agentApi("GET", `/apps/${opsAppId}/status`, undefined, token);
      assert(st.data.app.currentVersion === 1 && st.data.app.status === "running", "配额拦截后应保持 v1 运行");
      const evs = await consoleApi("GET", "/events/history?type=quota.exceeded");
      assert((evs.data?.items || []).some((e) => e.payload?.appId === opsAppId && e.payload?.resource === "disk"), "应记录 quota.exceeded 事件");
      // remove big file + raise disk quota → deploy succeeds
      fs.rmSync(path.join(dir, "data", "big.bin"), { force: true });
      const q = await consoleApi("PUT", `/apps/${opsAppId}/quota`, { diskMb: 64 });
      assert(q.status === 200, "调高配额失败");
      const d2 = await cliJson(opsDir, ["deploy"]);
      assert(d2.code === 0 && d2.data?.status === "succeeded" && d2.data?.version === 2, `调高配额后发布应成功：${JSON.stringify(d2.data || {}).slice(0, 400)}`);
      return `ND_E_QUOTA 拦截（limit=1MB, usage=${Math.round(errObj.details.usageBytes / 1024)}KB），调高后 v2 成功`;
    });

    await step("配额拦截：内存/cpu 不足 → 422 ND_E_QUOTA(resource=memory|cpu)；系统磁盘剩余低于阈值 → resource=systemDisk", async () => {
      // memory: pack default resources 512MB; lower quota below it
      await consoleApi("PUT", `/apps/${opsAppId}/quota`, { diskMb: 64, memoryMb: 128, cpu: 1, pids: 128 });
      fs.writeFileSync(path.join(opsDir, "index.html"), "<!doctype html><html><body><h1>ops-app v3</h1></body></html>\n");
      const p3 = await packProject(opsDir);
      opsPkgV2 = p3;
      const d = await cliJson(opsDir, ["deploy"]);
      const out = d.data || {};
      const errObj = out.error?.code === "ND_E_QUOTA" ? out.error : out;
      assert(d.code !== 0 && errObj.code === "ND_E_QUOTA" && errObj.details?.resource === "memory", `内存配额应 ND_E_QUOTA/disk?：${JSON.stringify(out).slice(0, 400)}`);
      assert(errObj.details?.requestedMb === 512 && errObj.details?.limitMb === 128, `内存 details 异常：${JSON.stringify(errObj.details || {}).slice(0, 200)}`);
      // cpu
      await consoleApi("PUT", `/apps/${opsAppId}/quota`, { memoryMb: 512, cpu: 0.5, pids: 128 });
      const d2 = await cliJson(opsDir, ["deploy"]);
      const out2 = d2.data || {};
      const errObj2 = out2.error?.code === "ND_E_QUOTA" ? out2.error : out2;
      assert(d2.code !== 0 && errObj2.code === "ND_E_QUOTA" && errObj2.details?.resource === "cpu", `CPU 配额应 ND_E_QUOTA：${JSON.stringify(out2).slice(0, 300)}`);
      // restore quota, then system disk threshold blocks deploy
      await consoleApi("PUT", `/apps/${opsAppId}/quota`, { memoryMb: 512, cpu: 1, pids: 128 });
      const ps = await consoleApi("PATCH", "/ops-settings", { minFreeDiskMb: 90000000 });
      assert(ps.status === 200, "设置 minFreeDiskMb 失败");
      const d3 = await cliJson(opsDir, ["deploy"]);
      const out3 = d3.data || {};
      const errObj3 = out3.error?.code === "ND_E_QUOTA" ? out3.error : out3;
      assert(d3.code !== 0 && errObj3.code === "ND_E_QUOTA" && errObj3.details?.resource === "systemDisk", `系统磁盘阈值应 ND_E_QUOTA/systemDisk：${JSON.stringify(out3).slice(0, 300)}`);
      await consoleApi("PATCH", "/ops-settings", { minFreeDiskMb: 512 });
      const d4 = await cliJson(opsDir, ["deploy"]);
      assert(d4.code === 0 && d4.data?.status === "succeeded" && d4.data?.version === 3, `恢复后应发布 v3：${JSON.stringify(d4.data || {}).slice(0, 400)}`);
      return "memory/cpu/systemDisk 配额拦截均生效并返回结构化 ND_E_QUOTA";
    });

    /* ==================== 3. 指标采样与磁盘监控 ==================== */
    await step("指标采样：metrics_sample 写入 nd_usage_samples（宿主+每应用分项、磁盘/配额字段）与 history API", async () => {
      const before = sqliteGet("SELECT COUNT(1) AS n FROM nd_usage_samples").n;
      const run = await consoleApi("POST", "/maintenance/run", { tasks: ["metrics_sample"] });
      assert(run.status === 200 && run.data?.results?.[0]?.status === "ok", `metrics_sample 失败：${run.text.slice(0, 300)}`);
      const res = run.data.results[0].result || {};
      assert(res.samples >= 2 && Array.isArray(res.overQuota), `metrics 结果异常：${JSON.stringify(res).slice(0, 200)}`);
      const after = sqliteGet("SELECT COUNT(1) AS n FROM nd_usage_samples").n;
      assert(after >= before + 2, `应写入宿主+应用样本：${before} -> ${after}`);
      const rows = sqliteAll("SELECT * FROM nd_usage_samples WHERE app_id=? ORDER BY ts DESC LIMIT 1", [opsAppId]);
      assert(rows.length === 1, "缺少该应用样本行");
      const r = rows[0];
      assert(r.releases_bytes > 0 && r.data_bytes > 0 && r.logs_bytes > 0 && r.disk_total_bytes > 0 && r.disk_free_bytes > 0 && r.disk_used_pct > 0, `样本字段缺失：${JSON.stringify(r).slice(0, 300)}`);
      assert(r.total_bytes === r.releases_bytes + r.data_bytes + r.backups_bytes + r.logs_bytes + r.db_bytes, "样本 total 求和不符");
      const hostRow = sqliteAll("SELECT * FROM nd_usage_samples WHERE app_id='' ORDER BY ts DESC LIMIT 1")[0];
      assert(hostRow && hostRow.disk_total_bytes > 0 && hostRow.total_bytes === 0, "缺少宿主级样本");
      const hist = await consoleApi("GET", `/usage/history?appId=${opsAppId}&limit=10`);
      assert(hist.status === 200 && hist.data.items.length >= 1 && hist.data.items[0].appId === opsAppId, "history API 异常");
      const us = await consoleApi("GET", "/usage?history=1");
      assert(Array.isArray(us.data.history) && us.data.history.length >= 1, "usage?history=1 缺少历史");
      return `样本 ${before}→${after}，字段完整`;
    });

    await step("磁盘阈值告警：diskWarnPercent 调高 → metrics_sample 标记 diskLow、写审计并触发 disk.low 事件", async () => {
      const p = await consoleApi("PATCH", "/ops-settings", { diskWarnPercent: 1 });
      assert(p.status === 200, "设置 diskWarnPercent 失败");
      const run = await consoleApi("POST", "/maintenance/run", { tasks: ["metrics_sample"] });
      assert(run.status === 200 && run.data?.results?.[0]?.status === "ok", "metrics_sample 运行失败");
      assert(run.data.results[0].result?.diskLow === true, `应标记 diskLow：${JSON.stringify(run.data.results[0].result)}`);
      const u = await consoleApi("GET", "/usage");
      assert(u.data.server.low === true && u.data.server.diskWarnPercent === 1, "usage.server.low 应为 true");
      const evs = await consoleApi("GET", "/events/history?type=disk.low");
      assert((evs.data?.items || []).length >= 1, "应记录 disk.low 事件");
      const audit = await consoleApi("GET", "/audit?limit=30");
      assert((audit.data?.items || []).some((x) => x.action === "disk_low" && x.ok === false), "缺少 disk_low 审计");
      await consoleApi("PATCH", "/ops-settings", { diskWarnPercent: 90 });
      const run2 = await consoleApi("POST", "/maintenance/run", { tasks: ["metrics_sample"] });
      assert(run2.data.results[0].result?.diskLow === false, "恢复阈值后 diskLow 应为 false");
      return "disk.low 告警与审计正常";
    });

    /* ==================== 4. Webhook ==================== */
    let hookCountBefore = 0;
    await step("Webhook SSRF 防护：内网/环回/元数据/非 http 协议在创建时被拒（allowPrivate 可配置）", async () => {
      const bads = [
        { url: receiver.url("/hook"), reason: "ssrf_blocked", name: "loopback" },
        { url: "http://169.254.169.254/latest/meta-data", reason: "ssrf_blocked", name: "metadata" },
        { url: "http://10.1.2.3/hook", reason: "ssrf_blocked", name: "rfc1918" },
        { url: "http://192.168.1.10/hook", reason: "ssrf_blocked", name: "lan" },
        { url: "http://[::1]:8080/hook", reason: "ssrf_blocked", name: "ipv6-loopback" },
        { url: "http://localhost:8080/hook", reason: "ssrf_blocked", name: "localhost" },
        { url: "file:///etc/passwd", reason: "bad_scheme", name: "file" },
        { url: "gopher://127.0.0.1:70/", reason: "bad_scheme", name: "gopher" },
        { url: `http://user:pass@127.0.0.1:${receiver.port}/hook`, reason: "userinfo", name: "userinfo" },
      ];
      for (const b of bads) {
        const r = await consoleApi("POST", "/webhooks", { name: b.name, url: b.url, events: ["*"] });
        assert(r.status === 400 && r.data?.code === "ND_E_VALIDATION", `SSRF ${b.name} 应 400：${r.status} ${r.text.slice(0, 160)}`);
        assert(r.data?.details?.reason === b.reason, `SSRF ${b.name} reason 应为 ${b.reason}：${JSON.stringify(r.data?.details)}`);
      }
      const badEv = await consoleApi("POST", "/webhooks", { name: "badev", url: receiver.url("/hook"), events: ["deploy.nope"], allowPrivate: true });
      assert(badEv.status === 400 && badEv.data?.details?.field === "events", "未知事件类型应 400");
      const shortSec = await consoleApi("POST", "/webhooks", { name: "shortsec", url: receiver.url("/hook"), events: ["*"], allowPrivate: true, secret: "abc" });
      assert(shortSec.status === 400 && shortSec.data?.details?.field === "secret", "过短 secret 应 400");
      return `拒绝 ${bads.length} 类 SSRF 目标 + 未知事件/短 secret`;
    });

    await step("Webhook 订阅管理：创建（secret 返回一次、DB 加密存储、响应不泄露）、列表最近状态、PATCH、事件筛选、删除", async () => {
      const cr = await consoleApi("POST", "/webhooks", {
        name: "ops-main", url: receiver.url("/hook"), secret: hookSecret, allowPrivate: true,
        events: ["deploy.succeeded", "deploy.failed", "deploy.rolled_back", "rolled_back", "recover", "db.backup.failed", "domain.active", "quota.exceeded", "confirmation.pending", "disk.low"],
        timeoutMs: 3000, maxAttempts: 3, retryBaseMs: 80,
      });
      assert(cr.status === 201 && cr.data?.ok && cr.data?.webhook?.id?.startsWith("wh_"), `创建 webhook 失败：${cr.text.slice(0, 300)}`);
      assert(cr.data.secret === hookSecret, "创建响应应返回一次明文 secret");
      hookId = cr.data.webhook.id;
      const row = sqliteGet("SELECT secret_enc, secret_hint FROM nd_webhooks WHERE id=?", [hookId]);
      assert(row.secret_enc.startsWith("enc:v1:") && !row.secret_enc.includes(hookSecret), "secret 应加密存储（enc:v1:）");
      assert(row.secret_hint === "****_001", `secret hint 异常：${row.secret_hint}`);
      const list = await consoleApi("GET", "/webhooks");
      assert(list.status === 200 && list.data.items.some((x) => x.id === hookId && x.hasSecret === true), "列表缺少 webhook");
      assert(!list.text.includes(hookSecret) && !list.text.includes("secret_enc"), "列表不应泄露 secret");
      const detail = await consoleApi("GET", `/webhooks/${hookId}`);
      assert(detail.status === 200 && detail.data.webhook.id === hookId && !detail.text.includes(hookSecret), "详情泄露 secret 或结构异常");
      // filter hook (only quota.exceeded) + auto-generated secret
      const cr2 = await consoleApi("POST", "/webhooks", { name: "only-quota", url: receiver.url("/quota-only"), events: ["quota.exceeded"], allowPrivate: true, maxAttempts: 1 });
      assert(cr2.status === 201 && cr2.data.secret?.startsWith("whsec_") && cr2.data.secretGenerated === true, "自动生成 secret 异常");
      filterHookId = cr2.data.webhook.id;
      // patch: enabled=false then true, change timeout
      const patch = await consoleApi("PATCH", `/webhooks/${filterHookId}`, { enabled: false, timeoutMs: 2500 });
      assert(patch.status === 200 && patch.data.webhook.enabled === false && patch.data.webhook.timeoutMs === 2500, "PATCH enabled/timeout 失败");
      assert(!patch.text.includes(cr2.data.secret), "PATCH 响应不应回显既有 secret");
      const rot = await consoleApi("PATCH", `/webhooks/${filterHookId}`, { rotateSecret: true });
      assert(rot.status === 200 && rot.data.secret?.startsWith("whsec_") && rot.data.secret !== cr2.data.secret, "rotateSecret 应返回新 secret 一次");
      const row2 = sqliteGet("SELECT secret_enc FROM nd_webhooks WHERE id=?", [filterHookId]);
      assert(row2.secret_enc.startsWith("enc:v1:") && !row2.secret_enc.includes(rot.data.secret), "轮换后 secret 应加密存储");
      await consoleApi("PATCH", `/webhooks/${filterHookId}`, { enabled: true });
      // delete a temp hook
      const tmp = await consoleApi("POST", "/webhooks", { name: "to-delete", url: receiver.url("/del"), events: ["*"], allowPrivate: true });
      const del = await consoleApi("DELETE", `/webhooks/${tmp.data.webhook.id}`);
      assert(del.status === 200 && del.data?.deleted === true, "删除 webhook 失败");
      const got = await consoleApi("GET", `/webhooks/${tmp.data.webhook.id}`);
      assert(got.status === 404, "删除后应 404");
      return `webhook=${hookId}（加密存储/不回显/最近状态可用）`;
    });

    await step("Webhook 测试发送：本地接收器校验 HMAC-SHA256 签名头、事件头、投递信封；投递日志记录成功", async () => {
      receiver.clear();
      const t = await consoleApi("POST", `/webhooks/${hookId}/test`, {});
      assert(t.status === 200 && t.data?.queued === true && t.data?.deliveryId, `测试发送失败：${t.text.slice(0, 200)}`);
      const dl = await waitDelivery(hookId, { deliveryId: t.data.deliveryId });
      assert(dl && dl.status === "success" && dl.attempts === 1 && dl.lastStatusCode === 200, `投递未成功：${JSON.stringify(dl)}`);
      assert(dl.eventType === "webhook.test" && dl.durationMs >= 0, "投递记录字段异常");
      const rec = receiver.requests.find((r) => r.headers["x-nebula-delivery"] === dl.id);
      assert(rec, "接收器未收到测试事件");
      assert(rec.headers["x-nebula-event"] === "webhook.test", `X-Nebula-Event 异常：${rec.headers["x-nebula-event"]}`);
      assert(rec.headers["x-nebula-event-id"] === dl.eventId, "X-Nebula-Event-Id 不一致");
      assert(/^\d+$/.test(rec.headers["x-nebula-timestamp"] || ""), "X-Nebula-Timestamp 缺失");
      assert(rec.headers["x-nebula-signature"] === "sha256=" + crypto.createHmac("sha256", hookSecret).update(rec.body).digest("hex"), "HMAC 签名不匹配");
      const env = JSON.parse(rec.body);
      assert(env.id === dl.eventId && env.type === "webhook.test" && env.data?.webhookId === hookId && env.data?.test === true, `事件信封异常：${rec.body.slice(0, 200)}`);
      const logs = await consoleApi("GET", `/webhooks/${hookId}/deliveries?limit=5`);
      assert(logs.status === 200 && logs.data.items.some((x) => x.id === dl.id && x.status === "success"), "投递日志缺少记录");
      const list = await consoleApi("GET", "/webhooks");
      const w = list.data.items.find((x) => x.id === hookId);
      assert(w.lastStatus === "success" && w.lastDelivery?.id === dl.id && w.stats.success >= 1, `最近状态异常：${JSON.stringify(w).slice(0, 300)}`);
      assert(!JSON.stringify(logs.data).includes(hookSecret), "投递日志不应含 secret");
      return `delivery=${dl.id} sig=HMAC-SHA256 ok`;
    });

    await step("Webhook 重试与失败：指数退避重试（前 2 次 500 第 3 次 200 → success attempts=3）；持续失败 maxAttempts 用尽 → failed", async () => {
      const cr = await consoleApi("POST", "/webhooks", {
        name: "retry-hook", url: receiver.url("/retry"), events: ["webhook.test"], allowPrivate: true, secret: "whsec_retry_secret_1",
        maxAttempts: 4, retryBaseMs: 80, timeoutMs: 2000,
      });
      assert(cr.status === 201, "创建 retry webhook 失败");
      retryHookId = cr.data.webhook.id;
      receiver.failPaths["/retry"] = 2;
      receiver.clear();
      const t = await consoleApi("POST", `/webhooks/${retryHookId}/test`, {});
      const dl = await waitDelivery(retryHookId, { deliveryId: t.data.deliveryId, timeoutMs: 15000 });
      assert(dl && dl.status === "success", `重试后应成功：${JSON.stringify(dl)}`);
      assert(dl.attempts === 3 && dl.lastStatusCode === 200, `应尝试 3 次：attempts=${dl.attempts} code=${dl.lastStatusCode}`);
      const reqs = receiver.requests.filter((r) => r.headers["x-nebula-delivery"] === dl.id);
      assert(reqs.length === 3, `接收器应收到 3 次尝试，实际 ${reqs.length}`);
      assert(reqs.every((r) => verifySignature(r, "whsec_retry_secret_1")), "每次重试签名应一致有效");
      assert(reqs.every((r) => r.headers["x-nebula-delivery"] === dl.id), "同一投递重试应复用 delivery id");
      // permanent failure
      const cr2 = await consoleApi("POST", "/webhooks", {
        name: "fail-hook", url: receiver.url("/always-fail"), events: ["webhook.test"], allowPrivate: true, secret: "whsec_fail_secret_1",
        maxAttempts: 2, retryBaseMs: 60, timeoutMs: 2000,
      });
      failHookId = cr2.data.webhook.id;
      const t2 = await consoleApi("POST", `/webhooks/${failHookId}/test`, {});
      const dl2 = await waitDelivery(failHookId, { deliveryId: t2.data.deliveryId, timeoutMs: 12000 });
      assert(dl2 && dl2.status === "failed" && dl2.attempts === 2 && dl2.lastStatusCode === 503, `应最终失败：${JSON.stringify(dl2)}`);
      assert(dl2.errorCode === undefined && /503/.test(dl2.lastError || ""), `lastError 应记录 HTTP 503：${dl2.lastError}`);
      const list = await consoleApi("GET", "/webhooks");
      const w = list.data.items.find((x) => x.id === failHookId);
      assert(w.lastStatus === "failed" && w.stats.failed >= 1, "最近状态应为 failed");
      return `retry success attempts=3；permanent failure attempts=2 status=failed`;
    });

    await step("Webhook 事件触发：deploy.succeeded / deploy.failed+deploy.rolled_back / rolled_back / confirmation.pending / quota.exceeded / db.backup.failed / disk.low", async () => {
      const waitEventFrom = (base, type, pred = () => true, timeoutMs = 12000) =>
        waitFor(async () => receiver.since(base).find((r) => r.event === type && pred(r)), timeoutMs, 120);
      const evBefore = receiver.requests.length;
      const waitEvent = async (type, pred = () => true, timeoutMs = 12000) => waitEventFrom(evBefore, type, pred, timeoutMs);
      const waitDlEvent = (type, timeoutMs = 12000) => waitDelivery(hookId, { eventType: type, timeoutMs });

      // 1) deploy.succeeded
      fs.writeFileSync(path.join(opsDir, "index.html"), "<!doctype html><html><body><h1>ops-app v4</h1></body></html>\n");
      await packProject(opsDir);
      const dep = await cliJson(opsDir, ["deploy"]);
      assert(dep.code === 0 && dep.data?.version === 4, `发布 v4 应成功：${JSON.stringify(dep.data || {}).slice(0, 300)}`);
      const recOk = await waitEvent("deploy.succeeded", (r) => r.data?.appId === opsAppId && r.data?.version === 4);
      assert(recOk, "未收到 deploy.succeeded 事件");
      assert(verifySignature(recOk, hookSecret), "deploy.succeeded 签名无效");
      assert(recOk.data?.url !== undefined && recOk.data?.tempUrl, "deploy.succeeded payload 缺少 url/tempUrl");
      const dlOk = await waitDlEvent("deploy.succeeded");
      assert(dlOk && dlOk.status === "success", "deploy.succeeded 投递未成功");

      // 2) quota.exceeded (deploy-time block) + filter hook only receives quota.exceeded
      const evBeforeQ = receiver.requests.length;
      const waitEventQ = async (type, pred = () => true, timeoutMs = 12000) => waitEventFrom(evBeforeQ, type, pred, timeoutMs);
      const filterBefore = evBeforeQ;
      const q = await consoleApi("PUT", `/apps/${opsAppId}/quota`, { diskMb: 1, memoryMb: 512, cpu: 1, pids: 128 });
      assert(q.status === 200, "设置小配额失败");
      fs.writeFileSync(path.join(appDirOf("ops-app"), "data", "big2.bin"), Buffer.alloc(2 * 1024 * 1024, 3));
      fs.writeFileSync(path.join(opsDir, "index.html"), "<!doctype html><html><body><h1>ops-app quota-blocked</h1></body></html>\n");
      await packProject(opsDir);
      const dFail = await cliJson(opsDir, ["deploy"]);
      assert(dFail.code !== 0, `配额拦截应失败：${JSON.stringify(dFail.data || {}).slice(0, 200)}`);
      assert((dFail.data?.error?.code || dFail.data?.code) === "ND_E_QUOTA", "配额拦截错误码应为 ND_E_QUOTA");
      const recQ = await waitEventQ("quota.exceeded", (r) => r.path === "/hook" && r.data?.appId === opsAppId && r.data?.source === "deploy");
      if (!recQ) {
        const seen = receiver.since(evBeforeQ).map((r) => ({ path: r.path, event: r.event, keys: Object.keys(r.data || {}), appId: r.data?.appId, source: r.data?.source }));
        throw new Error("未收到 quota.exceeded(deploy) 事件；已收到：" + JSON.stringify(seen).slice(0, 600));
      }
      assert(verifySignature(recQ, hookSecret), "quota.exceeded 签名无效");
      assert(recQ.data?.resource === "disk", "quota.exceeded payload 应含 resource");
      const dlQ = await waitDlEvent("quota.exceeded");
      assert(dlQ && dlQ.status === "success", "quota.exceeded 投递未成功");
      // filter hook (only quota.exceeded) should have received it but not test/other events
      const filterReqs = receiver.since(filterBefore).filter((r) => r.path === "/quota-only");
      assert(filterReqs.length === 1 && filterReqs[0].event === "quota.exceeded", `事件筛选 hook 应只收到 1 条 quota.exceeded：${JSON.stringify(filterReqs.map((r) => r.event))}`);
      fs.rmSync(path.join(appDirOf("ops-app"), "data", "big2.bin"), { force: true });
      await consoleApi("PUT", `/apps/${opsAppId}/quota`, { diskMb: 64, memoryMb: 512, cpu: 1, pids: 128 });

      // 3) confirmation.pending (agent recover / bind_domain)
      const bind = await agentApi("POST", "/domains/bind", { appId: opsAppId, domain: "ops.example.com" }, token);
      assert(bind.status === 200 && bind.data?.status === "pending", `bind_domain 应 pending：${bind.text.slice(0, 200)}`);
      const recConf = await waitEvent("confirmation.pending", (r) => r.data?.appId === opsAppId && r.data?.action === "bind_domain");
      assert(recConf && verifySignature(recConf, hookSecret), "未收到 confirmation.pending 事件");
      const dlConf = await waitDlEvent("confirmation.pending");
      assert(dlConf && dlConf.status === "success", "confirmation.pending 投递未成功");
      // approve binding → domain.active after fake DNS + check
      const cfmId = bind.data.confirmation.id;
      const ap = await consoleApi("POST", `/confirmations/${cfmId}/approve`, {});
      assert(ap.status === 200 && ap.data?.confirmation?.status === "executed", `确认绑定失败：${ap.text.slice(0, 200)}`);
      await consoleApi("POST", "/domains/fake-dns", { domain: "ops.example.com", ips: [SERVER_IP] });
      const chk = await consoleApi("POST", "/domains/check", { appId: opsAppId, domain: "ops.example.com" });
      assert(chk.status === 200 && chk.data?.domain?.status === "active", `域名应 active：${chk.text.slice(0, 200)}`);
      const recDom = await waitEvent("domain.active", (r) => r.data?.appId === opsAppId && r.data?.domain === "ops.example.com");
      assert(recDom && verifySignature(recDom, hookSecret), "未收到 domain.active 事件");
      assert((await waitDlEvent("domain.active"))?.status === "success", "domain.active 投递未成功");

      // 4) db.backup.failed: create managed db, break its data dir path, trigger backup failure
      const cdb = await consoleApi("POST", "/databases", { name: "opsdb", engine: "postgres", appId: opsAppId });
      assert(cdb.status === 201 && cdb.data?.database?.id, `创建数据库失败：${cdb.text.slice(0, 200)}`);
      const dbId = cdb.data.database.id;
      const dataPath = path.join(deployRoot, "var", "lib", "nebula", "users", "admin", "databases", "opsdb", "data");
      fs.rmSync(dataPath, { recursive: true, force: true });
      fs.writeFileSync(dataPath, "not-a-directory");
      const bk = await consoleApi("POST", `/databases/${dbId}/backup`, {});
      assert(bk.status === 503 && bk.data?.code === "ND_E_DB_UNAVAILABLE", `备份应失败 503：${bk.status} ${bk.text.slice(0, 160)}`);
      fs.rmSync(dataPath, { force: true });
      const recBk = await waitEvent("db.backup.failed", (r) => r.data?.dbId === dbId);
      assert(recBk && verifySignature(recBk, hookSecret), "未收到 db.backup.failed 事件");
      const dlBk = await waitDlEvent("db.backup.failed");
      assert(dlBk && dlBk.status === "success", "db.backup.failed 投递未成功");

      // 5) deploy.failed + deploy.rolled_back via health failure: use a node app fixture? Simpler: force second app deploy with broken health using node project.
      // Build a node fixture whose /health returns 500 when data/fail-health marker exists (existing pattern).
      const nodeDir = fs.mkdtempSync(path.join(os.tmpdir(), "nebula-deploy-ops-node-"));
      tmpDirs.push(nodeDir);
      fs.writeFileSync(
        path.join(nodeDir, "server.js"),
        `const http=require('http');const fs=require('fs');const path=require('path');const port=Number(process.env.PORT||3000);const dataDir=process.env.DATA_DIR||__dirname;
http.createServer((req,res)=>{const isLocal=String(dataDir).includes('.nebula');if(req.url==='/health'){if(!isLocal&&fs.existsSync(path.join(dataDir,'fail-health'))){res.writeHead(500);res.end('bad');return;}res.writeHead(200,{'content-type':'application/json'});res.end('{"ok":true}');return;}res.writeHead(200);res.end('ok');}).listen(port,'0.0.0.0');\n`,
      );
      fs.writeFileSync(path.join(nodeDir, "package.json"), JSON.stringify({ name: "ops-node", version: "1.0.0", main: "server.js", scripts: { build: "node -e \"console.log('ok')\"" } }));
      fs.writeFileSync(path.join(nodeDir, "nebula.config.json"), JSON.stringify({ app: "ops-node", port: 3000, health: { path: "/health", timeoutSec: 6, intervalMs: 150, checks: 1 } }));
      const nl = await cliJson(nodeDir, ["login", "--server", BASE, "--token", token]);
      assert(nl.code === 0, "node CLI login 失败");
      const nd1 = await cliJson(nodeDir, ["deploy"]);
      assert(nd1.code === 0 && nd1.data?.status === "succeeded", `node 首次发布失败：${JSON.stringify(nd1.data || {}).slice(0, 300)}`);
      const nodeAppId = nd1.data.appId;
      fs.writeFileSync(path.join(appDirOf("ops-node"), "data", "fail-health"), "1");
      fs.writeFileSync(path.join(nodeDir, "server.js"), fs.readFileSync(path.join(nodeDir, "server.js"), "utf8").replace("res.end('ok')", "res.end('ok2')"));
      const nd2 = await cliJson(nodeDir, ["deploy"]);
      assert(nd2.code !== 0 && nd2.data?.status === "rolled_back", `健康检查失败应 rolled_back：${JSON.stringify(nd2.data || {}).slice(0, 300)}`);
      const recFail = await waitEvent("deploy.failed", (r) => r.data?.appId === nodeAppId);
      assert(recFail && verifySignature(recFail, hookSecret), "未收到 deploy.failed 事件");
      assert(recFail.data?.code === "ND_E_HEALTH_FAILED" && recFail.data?.version === 2, "deploy.failed payload 异常");
      const recRB = await waitEvent("deploy.rolled_back", (r) => r.data?.appId === nodeAppId);
      assert(recRB && verifySignature(recRB, hookSecret), "未收到 deploy.rolled_back 事件");
      assert(recRB.data?.toVersion === 1, "deploy.rolled_back toVersion 异常");
      assert((await waitDlEvent("deploy.failed"))?.status === "success" && (await waitDlEvent("deploy.rolled_back"))?.status === "success", "失败事件投递未成功");
      // explicit rollback (rolled_back event) on ops-app: deploy v5 then rollback to v4? ops-app current is v4; deploy v5 then agent rollback
      fs.writeFileSync(path.join(opsDir, "index.html"), "<!doctype html><html><body><h1>ops-app v5</h1></body></html>\n");
      await packProject(opsDir);
      const d5 = await cliJson(opsDir, ["deploy"]);
      assert(d5.code === 0 && d5.data?.version === 5, "v5 应成功");
      const rb = await agentApi("POST", `/apps/${opsAppId}/rollback`, { reason: "webhook verify" }, token);
      assert(rb.status === 200 && rb.data?.version === 4, `回滚 v4 失败：${rb.text.slice(0, 200)}`);
      const recRoll = await waitEvent("rolled_back", (r) => r.data?.appId === opsAppId && r.data?.version === 4);
      assert(recRoll && verifySignature(recRoll, hookSecret), "未收到 rolled_back 事件");
      assert(recRoll.data?.fromVersion === 5 && recRoll.data?.reason === "webhook verify", "rolled_back payload 异常");
      assert((await waitDlEvent("rolled_back"))?.status === "success", "rolled_back 投递未成功");

      // 6) disk.low via metrics sample with high threshold
      await consoleApi("PATCH", "/ops-settings", { diskWarnPercent: 2 });
      const evBeforeDisk = receiver.requests.length;
      const waitEventDisk = async (type, pred = () => true, timeoutMs = 12000) => waitEventFrom(evBeforeDisk, type, pred, timeoutMs);
      const m = await consoleApi("POST", "/maintenance/run", { tasks: ["metrics_sample"] });
      assert(m.status === 200 && m.data.results[0].result?.diskLow === true, "metrics diskLow 应 true");
      const recDisk = await waitEventDisk("disk.low");
      assert(recDisk && verifySignature(recDisk, hookSecret), "未收到 disk.low 事件");
      assert((await waitDlEvent("disk.low"))?.status === "success", "disk.low 投递未成功");
      await consoleApi("PATCH", "/ops-settings", { diskWarnPercent: 90 });
      return "deploy.succeeded / deploy.failed / deploy.rolled_back / rolled_back / confirmation.pending / domain.active / db.backup.failed / quota.exceeded / disk.low 全部触发并签名通过";
    });

    /* ==================== 5. 项目与批量操作 ==================== */
    await step("项目模型：POST/GET/PATCH/DELETE /console/projects（重名 409、未知 404、非空删除 409、按项目筛选应用）", async () => {
      const cr = await consoleApi("POST", "/projects", { name: "shop", description: "商城应用组" });
      assert(cr.status === 201 && cr.data?.project?.id?.startsWith("prj_"), `创建项目失败：${cr.text.slice(0, 200)}`);
      projectId = cr.data.project.id;
      const dup = await consoleApi("POST", "/projects", { name: "shop" });
      assert(dup.status === 409 && dup.data?.code === "ND_E_PROJECT_NAME_TAKEN", `重名应 409：${dup.status} ${dup.text.slice(0, 120)}`);
      const bad = await consoleApi("POST", "/projects", { name: "  " });
      assert(bad.status === 400 && bad.data?.code === "ND_E_VALIDATION", "空名称应 400");
      const list = await consoleApi("GET", "/projects");
      assert(list.status === 200 && list.data.items.some((p) => p.id === projectId && p.name === "shop"), "项目列表缺少 shop");
      // default project auto-materialized for ops-app
      assert(list.data.items.some((p) => p.appCount >= 1 && p.name === "ops-app"), "ops-app 应自动归入默认项目");
      const unk = await consoleApi("GET", "/projects/prj_0000000000000000");
      assert(unk.status === 404 && unk.data?.code === "ND_E_NOT_FOUND", `未知项目应 404：${unk.status}`);
      const pt = await consoleApi("PATCH", `/projects/${projectId}`, { description: "更新后的描述" });
      assert(pt.status === 200 && pt.data.project.description === "更新后的描述", "PATCH 项目失败");
      // create apps attached via projectId
      const ca = await consoleApi("POST", "/apps", { name: "proj-a", projectId });
      assert(ca.status === 201 && ca.data?.app?.appId, `创建项目应用 proj-a 失败：${ca.text.slice(0, 200)}`);
      projA.appId = ca.data.app.appId;
      const cb = await consoleApi("POST", "/apps", { name: "proj-b", projectId });
      assert(cb.status === 201 && cb.data?.app?.appId, `创建项目应用 proj-b 失败：${cb.text.slice(0, 200)}`);
      projB.appId = cb.data.app.appId;
      const extra = await consoleApi("POST", "/apps", { name: "other-app", projectName: "另一个项目" });
      assert(extra.status === 201 && extra.data?.app?.projectId !== projectId, "projectName 创建/归属异常");
      const flt = await consoleApi("GET", `/apps?projectId=${projectId}`);
      assert(flt.status === 200 && flt.data.items.length === 2 && flt.data.items.every((a) => a.projectId === projectId), `按项目筛选 console 异常：${JSON.stringify(flt.data.items?.map((a) => a.name))}`);
      assert(flt.data.items.some((a) => a.projectName === "shop"), "appSummary 应包含 projectName");
      const aflt = await agentApi("GET", `/apps?projectId=${projectId}`, undefined, token);
      assert(aflt.status === 200 && aflt.data.items.length === 2 && aflt.data.items.every((a) => a.projectId === projectId), "Agent 按项目筛选异常");
      const unknownProj = await consoleApi("POST", "/apps", { name: "bad-proj-app", projectId: "prj_0000000000000000" });
      assert(unknownProj.status === 404 && unknownProj.data?.code === "ND_E_NOT_FOUND", "不存在的 projectId 创建应用应 404");
      const rproj = await agentApi("POST", "/apps/resolve", { name: "bad-proj-resolve", projectId: "prj_0000000000000000" }, token);
      assert(rproj.status === 404 && rproj.data?.code === "ND_E_NOT_FOUND", "resolve_app 未知 projectId 应 404");
      const del = await consoleApi("DELETE", `/projects/${projectId}`);
      assert(del.status === 409 && del.data?.code === "ND_E_VALIDATION", "非空项目删除应 409");
      const pj = await consoleApi("GET", `/projects/${projectId}`);
      assert(pj.status === 200 && pj.data.project.appCount === 2 && pj.data.apps.length === 2 && pj.data.usage?.totalBytes >= 0, "项目详情异常");
      return `project=${projectId}，按项目筛选 console/agent 均 2 个应用`;
    });

    await step("项目级批量发布（JSON base64）：逐项结果、多应用成功、部分失败仍返回其余结果", async () => {
      projA.dir = staticProject("proj-a");
      projA.v1 = await packProject(projA.dir);
      projB.dir = staticProject("proj-b");
      projB.v1 = await packProject(projB.dir);
      const dep = await consoleApi("POST", `/projects/${projectId}/deploy`, {
        items: [
          { appId: projA.appId, bundle: projA.v1.bundle, packageBase64: projA.v1.pkgB64 },
          { appId: projB.appId, bundle: projB.v1.bundle, packageBase64: projB.v1.pkgB64 },
        ],
      });
      assert(dep.status === 200 && dep.data?.ok === true && dep.data.total === 2 && dep.data.succeeded === 2 && dep.data.failed === 0, `批量发布失败：${dep.text.slice(0, 400)}`);
      assert(dep.data.results.every((x) => x.ok === true && x.status === "succeeded" && x.version === 1 && x.deployId?.startsWith("dep_")), `逐项结果异常：${JSON.stringify(dep.data.results)}`);
      const a = await agentApi("GET", `/apps/${projA.appId}/status`, undefined, token);
      const b = await agentApi("GET", `/apps/${projB.appId}/status`, undefined, token);
      assert(a.data.app.currentVersion === 1 && a.data.app.status === "running" && b.data.app.currentVersion === 1 && b.data.app.status === "running", "批量发布后应用状态异常");
      // unknown app item
      const bad = await consoleApi("POST", `/projects/${projectId}/deploy`, { items: [{ appId: "app_0000000000000000", bundle: projA.v1.bundle, packageBase64: projA.v1.pkgB64 }] });
      assert(bad.status === 200 && bad.data.ok === false && bad.data.failed === 1 && bad.data.results[0].error?.code === "ND_E_APP_NOT_FOUND", `未知应用项应逐项报错：${bad.text.slice(0, 300)}`);
      // app from another project must be rejected per-item
      const otherApp = (await consoleApi("GET", "/apps?project=另一个项目")).data.items[0];
      const wrongProj = await consoleApi("POST", `/projects/${projectId}/deploy`, { items: [{ appId: otherApp.appId, bundle: projA.v1.bundle, packageBase64: projA.v1.pkgB64 }] });
      assert(wrongProj.status === 200 && wrongProj.data.results[0].ok === false && wrongProj.data.results[0].error?.code === "ND_E_VALIDATION", "跨项目应用应被拒：", JSON.stringify(wrongProj.data.results)[0]);
      // empty items → 400
      const empty = await consoleApi("POST", `/projects/${projectId}/deploy`, { items: [] });
      assert(empty.status === 400 && empty.data?.code === "ND_E_VALIDATION", "空 items 应 400");
      // unknown project → 404
      const unk = await consoleApi("POST", "/projects/prj_0000000000000000/deploy", { items: [] });
      assert(unk.status === 404, "未知项目 deploy 应 404");
      return `v1 批量发布 2/2 成功（${dep.data.results.map((x) => x.name).join(",")}）`;
    });

    await step("项目级批量发布（multipart 入口）+ 部分失败（坏 bundle/坏包）逐项错误码", async () => {
      fs.writeFileSync(path.join(projA.dir, "index.html"), "<!doctype html><html><body><h1>proj-a v2</h1></body></html>\n");
      projA.v2 = await packProject(projA.dir);
      fs.writeFileSync(path.join(projB.dir, "index.html"), "<!doctype html><html><body><h1>proj-b v2</h1></body></html>\n");
      projB.v2 = await packProject(projB.dir);
      const fd = new FormData();
      fd.append("apps", JSON.stringify([
        { appId: projA.appId, bundle: projA.v2.bundle },
        { appId: projB.appId, bundle: projB.v2.bundle },
      ]));
      fd.append(`package:${projA.appId}`, new Blob([Buffer.from(projA.v2.pkgB64, "base64")]), "a.ndpack");
      fd.append(`package:${projB.appId}`, new Blob([Buffer.from(projB.v2.pkgB64, "base64")]), "b.ndpack");
      const dep = await consoleApi("POST", `/projects/${projectId}/deploy`, fd);
      assert(dep.status === 200 && dep.data?.ok === true && dep.data.succeeded === 2 && dep.data.failed === 0, `multipart 批量发布失败：${dep.text.slice(0, 400)}`);
      assert(dep.data.results.every((x) => x.version === 2 && x.status === "succeeded"), `multipart 结果异常：${JSON.stringify(dep.data.results)}`);
      // partial failure: proj-a good v3? re-use v2 with force? use tampered bundle for proj-b (bundleId mismatch) and good proj-a force deploy
      fs.writeFileSync(path.join(projA.dir, "index.html"), "<!doctype html><html><body><h1>proj-a v3</h1></body></html>\n");
      projA.v2 = await packProject(projA.dir); // actually v3 content
      const badBundle = JSON.parse(projB.v2.bundle);
      badBundle.bundleId = "0".repeat(64);
      const partial = await consoleApi("POST", `/projects/${projectId}/deploy`, {
        items: [
          { appId: projA.appId, bundle: projA.v2.bundle, packageBase64: projA.v2.pkgB64 },
          { appId: projB.appId, bundle: JSON.stringify(badBundle), packageBase64: projB.v2.pkgB64 },
          { appId: projB.appId, bundle: projB.v2.bundle, packageBase64: "not-base64!!" },
        ],
      });
      assert(partial.status === 200 && partial.data.ok === false && partial.data.succeeded === 1 && partial.data.failed === 2, `部分失败统计异常：${JSON.stringify({ ok: partial.data.ok, succeeded: partial.data.succeeded, failed: partial.data.failed })}`);
      const [r1, r2, r3] = partial.data.results;
      assert(r1.ok === true && r1.status === "succeeded" && r1.version === 3, `成功项应不受失败项影响：${JSON.stringify(r1)}`);
      assert(r2.ok === false && r2.error?.code === "ND_E_BUNDLE_HASH_MISMATCH", `坏 bundleId 项错误码异常：${JSON.stringify(r2).slice(0, 200)}`);
      assert(r3.ok === false && r3.error?.code === "ND_E_VALIDATION", `坏 base64 项错误码异常：${JSON.stringify(r3).slice(0, 200)}`);
      const b = await agentApi("GET", `/apps/${projB.appId}/status`, undefined, token);
      assert(b.data.app.currentVersion === 2, "失败项不应改变应用版本");
      return `multipart 2/2 成功；部分失败 1 成功 / 2 失败（ND_E_BUNDLE_HASH_MISMATCH、ND_E_VALIDATION）`;
    });

    await step("项目级批量 status 与 rollback：逐应用状态/用量/配额；回滚到上一版本逐项结果", async () => {
      const st = await consoleApi("GET", `/projects/${projectId}/status`);
      assert(st.status === 200 && st.data?.ok && st.data.total === 2, `项目 status 失败：${st.text.slice(0, 300)}`);
      for (const it of st.data.items) {
        assert(it.appId && it.name && it.status === "running" && it.currentVersion >= 2, `status 项异常：${JSON.stringify(it).slice(0, 200)}`);
        assert(it.usage?.releasesBytes > 0 && it.quota?.diskMb === 2048 && it.lastDeploy?.deployId, `status 项缺少 usage/quota/lastDeploy：${JSON.stringify(it).slice(0, 300)}`);
      }
      const stPost = await consoleApi("POST", `/projects/${projectId}/status`, { appIds: [projA.appId] });
      assert(stPost.status === 200 && stPost.data.items.length === 1 && stPost.data.items[0].appId === projA.appId, "POST status appIds 过滤异常");
      // rollback both to previous version (v1 for proj-b; proj-a from v3 -> v2)
      const rb = await consoleApi("POST", `/projects/${projectId}/rollback`, { reason: "project rollback verify" });
      assert(rb.status === 200 && rb.data?.ok === true && rb.data.succeeded === 2 && rb.data.failed === 0, `批量回滚失败：${rb.text.slice(0, 400)}`);
      const ra = rb.data.results.find((x) => x.appId === projA.appId);
      const rbb = rb.data.results.find((x) => x.appId === projB.appId);
      assert(ra?.ok && ra.version === 2 && rbb?.ok && rbb.version === 1, `回滚版本异常：${JSON.stringify(rb.data.results)}`);
      const a = await agentApi("GET", `/apps/${projA.appId}/status`, undefined, token);
      const b = await agentApi("GET", `/apps/${projB.appId}/status`, undefined, token);
      assert(a.data.app.currentVersion === 2 && b.data.app.currentVersion === 1, "回滚后应用当前版本异常");
      // rollback again with no previous? proj-b previous is 2? after rollback previous=2, so exists; test subset filter + specific version
      const rb2 = await consoleApi("POST", `/projects/${projectId}/rollback`, { appIds: [projA.appId], toVersion: 2, reason: "same version" });
      assert(rb2.status === 200 && rb2.data.failed === 1 && rb2.data.results[0].error?.code === "ND_E_VALIDATION", `回滚到当前版本应逐项报错：${rb2.text.slice(0, 240)}`);
      return `status 2 应用；批量回滚 proj-a→v${ra.version} proj-b→v${rbb.version}`;
    });

    /* ==================== 6. 统一维护任务 ==================== */
    await step("维护任务注册表：GET /console/maintenance（调度器运行中、6 个任务已注册、schedule/nextRunAt/lastRun）", async () => {
      const m = await consoleApi("GET", "/maintenance");
      assert(m.status === 200 && m.data?.ok, `GET maintenance 失败：${m.status}`);
      const sched = m.data.scheduler;
      assert(sched.running === true && sched.tickMs === 400 && sched.tickCount >= 0, `调度器状态异常：${JSON.stringify(sched)}`);
      const names = m.data.tasks.map((t) => t.name).sort();
      for (const need of ["backup_cleanup", "cert_renew", "confirm_expiry", "daily_backup", "metrics_sample", "upload_tmp_cleanup"]) {
        assert(names.includes(need), `缺少维护任务 ${need}：${names.join(",")}`);
      }
      assert(m.data.tasks.length === 6 && m.data.tasks.every((t) => t.registered === true && typeof t.nextRunAt === "string" && t.schedule), "任务字段不完整");
      const metrics = m.data.tasks.find((t) => t.name === "metrics_sample");
      assert(metrics.intervalSec === 60 && metrics.lastStatus === "ok" && metrics.runCount >= 1, `metrics_sample 应已由调度器/手动运行：${JSON.stringify(metrics)}`);
      const daily = m.data.tasks.find((t) => t.name === "daily_backup");
      assert(daily.kind === "daily" && daily.hour === 3, `daily_backup 调度异常：${JSON.stringify(daily)}`);
      // wait a tick and ensure scheduler ticks
      const beforeTicks = sched.tickCount;
      await sleep(900);
      const m2 = await consoleApi("GET", "/maintenance");
      assert(m2.data.scheduler.tickCount > beforeTicks || m2.data.scheduler.tickCount >= 1, "调度器 tick 未推进");
      return `任务 ${names.join(",")}；tick=${m2.data.scheduler.tickCount}`;
    });

    await step("立即运行维护任务：POST /console/maintenance/run（全部/指定、逐项结果、未知任务 400、runs 历史）", async () => {
      const unk = await consoleApi("POST", "/maintenance/run", { tasks: ["nope_task"] });
      assert(unk.status === 400 && unk.data?.code === "ND_E_VALIDATION" && unk.data.details?.unknown?.includes("nope_task"), `未知任务应 400：${unk.status} ${unk.text.slice(0, 160)}`);
      const all = await consoleApi("POST", "/maintenance/run", {});
      assert(all.status === 200 && all.data?.ok === true && all.data.total === 6 && all.data.succeeded === 6 && all.data.failed === 0, `全部运行失败：${all.text.slice(0, 400)}`);
      for (const r of all.data.results) {
        assert(r.task && r.status === "ok" && r.ok === true && r.id?.startsWith("mnt_") && typeof r.durationMs === "number" && r.result, `任务结果异常：${JSON.stringify(r).slice(0, 200)}`);
      }
      const byName = Object.fromEntries(all.data.results.map((r) => [r.task, r]));
      assert(byName.upload_tmp_cleanup.result.maxAgeHours === 24, "upload_tmp_cleanup 结果异常");
      assert(byName.metrics_sample.result.samples >= 2, "metrics_sample 结果异常");
      assert(typeof byName.backup_cleanup.result.snapshotsRemaining === "number", "backup_cleanup 结果异常");
      assert(byName.cert_renew.result.checked >= 0 && typeof byName.cert_renew.result.renewed === "number", "cert_renew 结果异常");
      const runs = await consoleApi("GET", "/maintenance/runs?limit=20");
      assert(runs.status === 200 && runs.data.items.length >= 6 && runs.data.items.every((r) => r.id && r.task && r.status && r.trigger), "runs 历史异常");
      assert(runs.data.items.some((r) => r.trigger === "manual" && r.status === "ok"), "应含 manual 运行记录");
      const filtered = await consoleApi("GET", "/maintenance/runs?task=metrics_sample");
      assert(filtered.data.items.length >= 1 && filtered.data.items.every((r) => r.task === "metrics_sample"), "runs task 过滤异常");
      const audit = await consoleApi("GET", "/audit?limit=50");
      assert((audit.data.items || []).filter((x) => x.action === "maintenance_run").length >= 6, "缺少 maintenance_run 审计");
      return `6 个任务全部立即运行成功，历史 ${runs.data.items.length} 条`;
    });

    await step("维护任务幂等：daily_backup 同日重复运行不重复备份；upload_tmp_cleanup 清理过期文件、保留新文件", async () => {
      // fresh managed db created after the "run all" step so the first daily_backup creates a new dump
      const cdb = await consoleApi("POST", "/databases", { name: "opsdb-daily", engine: "postgres", appId: opsAppId });
      assert(cdb.status === 201 && cdb.data?.database?.id, `创建数据库失败：${cdb.text.slice(0, 200)}`);
      const r1 = await consoleApi("POST", "/maintenance/run", { tasks: ["daily_backup"] });
      assert(r1.status === 200 && r1.data.results[0].status === "ok", `daily_backup 第一次失败：${r1.text.slice(0, 300)}`);
      const c1 = sqliteGet("SELECT COUNT(1) AS n FROM nd_backups WHERE kind='daily'").n;
      assert(c1 >= 1, `应生成每日备份：${c1}`);
      assert(r1.data.results[0].result?.dailyBackupsCreated >= 1, `result 应记录新建备份：${JSON.stringify(r1.data.results[0].result)}`);
      const r2 = await consoleApi("POST", "/maintenance/run", { tasks: ["daily_backup"] });
      assert(r2.status === 200 && r2.data.results[0].status === "ok", "daily_backup 第二次失败");
      const c2 = sqliteGet("SELECT COUNT(1) AS n FROM nd_backups WHERE kind='daily'").n;
      assert(c2 === c1 && r2.data.results[0].result?.dailyBackupsCreated === 0, `同日重复运行不应新增备份：${c1} -> ${c2}`);
      // upload tmp cleanup
      const tmpDir = path.join(deployRoot, "var", "lib", "nebula", "deploy", "tmp");
      fs.mkdirSync(path.join(tmpDir, "upload-old"), { recursive: true });
      fs.writeFileSync(path.join(tmpDir, "upload-old", "pkg.ndpack"), "old");
      fs.writeFileSync(path.join(tmpDir, "stale-file.ndpack"), "old");
      const oldTime = new Date(Date.now() - 48 * 3600 * 1000);
      fs.utimesSync(path.join(tmpDir, "upload-old"), oldTime, oldTime);
      fs.utimesSync(path.join(tmpDir, "stale-file.ndpack"), oldTime, oldTime);
      fs.writeFileSync(path.join(tmpDir, "fresh-file.ndpack"), "fresh");
      const run = await consoleApi("POST", "/maintenance/run", { tasks: ["upload_tmp_cleanup"] });
      assert(run.status === 200 && run.data.results[0].status === "ok", `upload_tmp_cleanup 失败：${run.text.slice(0, 200)}`);
      assert(!fs.existsSync(path.join(tmpDir, "upload-old")) && !fs.existsSync(path.join(tmpDir, "stale-file.ndpack")), "过期临时文件应被清理");
      assert(fs.existsSync(path.join(tmpDir, "fresh-file.ndpack")), "新临时文件应保留");
      assert(run.data.results[0].result?.removed >= 2 && run.data.results[0].result?.kept >= 1, `清理计数异常：${JSON.stringify(run.data.results[0].result)}`);
      fs.rmSync(path.join(tmpDir, "fresh-file.ndpack"), { force: true });
      return `daily 备份幂等（${c1} 条不变）；tmp 清理 removed=${run.data.results[0].result.removed}`;
    });

    await step("维护任务证书续期：cert_renew 对临期证书 renewing→active 并触发 domain.active(renewed)；恢复阈值后不重复续期", async () => {
      // ops.example.com cert expires in 90d; raise certRenewDays to 120 so it is due
      await consoleApi("PATCH", "/ops-settings", { certRenewDays: 120 });
      const before = sqliteGet("SELECT cert_expires_at, status FROM nd_domains WHERE domain='ops.example.com'");
      const run = await consoleApi("POST", "/maintenance/run", { tasks: ["cert_renew"] });
      assert(run.status === 200 && run.data.results[0].status === "ok", `cert_renew 失败：${run.text.slice(0, 300)}`);
      const res = run.data.results[0].result || {};
      assert(res.checked >= 1 && res.renewed >= 1 && res.failed === 0, `应续期 1 张证书：${JSON.stringify(res)}`);
      const after = sqliteGet("SELECT cert_expires_at, status FROM nd_domains WHERE domain='ops.example.com'");
      assert(after.status === "active" && after.cert_expires_at !== before.cert_expires_at, "续期后证书到期时间应更新且状态 active");
      await consoleApi("PATCH", "/ops-settings", { certRenewDays: 30 });
      const run2 = await consoleApi("POST", "/maintenance/run", { tasks: ["cert_renew"] });
      assert(run2.data.results[0].result?.renewed === 0, `90 天证书在 30 天阈值下不应续期：${JSON.stringify(run2.data.results[0].result)}`);
      return `续期 ${res.renewed} 张（${before.cert_expires_at} → ${after.cert_expires_at}）`;
    });

    await step("维护任务并发保护：同一任务并发触发时第二次 skipped reason=already_running；未产生重复数据", async () => {
      const p1 = consoleApi("POST", "/maintenance/run", { tasks: ["upload_tmp_cleanup"] });
      await sleep(80);
      const p2 = consoleApi("POST", "/maintenance/run", { tasks: ["upload_tmp_cleanup"] });
      const [r1, r2] = await Promise.all([p1, p2]);
      assert(r1.status === 200 && r2.status === 200, `并发运行响应异常：${r1.status}/${r2.status}`);
      const x1 = r1.data.results[0];
      const x2 = r2.data.results[0];
      const statuses = [x1.status, x2.status].sort();
      assert(statuses[0] === "ok" && statuses[1] === "skipped", `应一次 ok 一次 skipped，实际 ${JSON.stringify(statuses)}`);
      const skipped = x1.status === "skipped" ? x1 : x2;
      assert(skipped.skipped === true && skipped.reason === "already_running" && skipped.ok === true, `skipped 结果异常：${JSON.stringify(skipped)}`);
      // lock lease released afterwards: next run ok
      const r3 = await consoleApi("POST", "/maintenance/run", { tasks: ["upload_tmp_cleanup"] });
      assert(r3.data.results[0].status === "ok", "任务锁未释放");
      return "并发第二次 skipped(already_running)，锁释放后可再次运行";
    });

    /* ==================== 7. 审计与收尾 ==================== */
    await step("审计与脱敏：audit 含运维动作、响应/审计不含 token/secret 明文；插件 health 正常", async () => {
      const audit = await consoleApi("GET", "/audit?limit=200");
      assert(audit.status === 200 && Array.isArray(audit.data.items), "audit 查询失败");
      const actions = new Set(audit.data.items.map((x) => x.action));
      for (const need of ["update_quota", "quota_exceeded", "create_webhook", "test_webhook", "update_webhook", "delete_webhook", "maintenance_run", "disk_low", "create_project", "update_project", "batch_rollback"]) {
        assert(actions.has(need), `审计缺少动作 ${need}`);
      }
      const text = JSON.stringify(audit.data);
      assert(!text.includes(hookSecret) && !text.includes(token), "审计不应包含 token/secret 明文");
      const health = await consoleApi("GET", "/health");
      assert(health.status === 200 && health.data?.ok === true, "插件 health 异常");
      const all = JSON.stringify((await consoleApi("GET", "/webhooks")).data) + JSON.stringify((await consoleApi("GET", "/projects")).data) + JSON.stringify((await consoleApi("GET", "/usage")).data) + JSON.stringify((await consoleApi("GET", "/maintenance")).data);
      assert(!all.includes("enc:v1:") && !all.includes(hookSecret), "响应中不应出现密文或 secret 明文");
      return `审计动作 ${actions.size} 种，无明文泄露`;
    });

    /* ==================== 汇总 ==================== */
    const failed = results.filter((r) => !r.ok);
    console.log("\n========================================");
    if (failed.length === 0) {
      console.log(`\x1b[32m结果: PASS\x1b[0m — ${results.length} 项全部通过`);
    } else {
      console.log(`\x1b[31m结果: FAIL\x1b[0m — ${results.length - failed.length}/${results.length} 通过，失败 ${failed.length} 项：`);
      for (const f of failed) console.log(`  - ${f.name}: ${f.detail}`);
    }
    console.log("========================================");
    return failed.length === 0 ? 0 : 1;
  } catch (err) {
    console.error("脚本异常：", err);
    return 1;
  } finally {
    await stopServer();
    await receiver.stop();
    if (!KEEP_DATA) {
      for (const d of tmpDirs) {
        try {
          fs.rmSync(d, { recursive: true, force: true });
        } catch {
          /* ignore */
        }
      }
    }
  }
}

main().then((code) => process.exit(code));
