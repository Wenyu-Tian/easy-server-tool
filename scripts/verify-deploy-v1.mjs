#!/usr/bin/env node
/**
 * NEBULA Console (Go) — NEBULA Deploy v1 总集成验收脚本（CONTRACT §14 v1 清单 + §13）
 *
 * 覆盖（fake 模式，本机真实构建 static / node / go 产物）：
 *   1.  服务启动、令牌基础
 *   2.  真实多技术栈发布：Node（CLI pack+deploy v1/v2/v3，含真实 node 进程健康检查）
 *   3.  真实多技术栈发布：Go（交叉编译 v1/v2，含真实二进制运行）
 *   4.  真实多技术栈发布：Static（v1/v2，不可变版本目录）
 *   5.  版本列表（console/agent：current/previous/rollbackable/摘要）
 *   6.  回滚：默认上一版与指定版本回滚（v3→v2→v1→v3）
 *   7.  多版本并存预热（preheat：隔离端口/数据目录、不切流量、停止释放）
 *   8.  SSE 部署事件回放 + Last-Event-ID 续传
 *   9.  SSE 实时部署事件流（边部署边推送）
 *   10. 迁移 dry-run / plan（事务内执行后回滚、不产生版本/数据变更）
 *   11. 迁移失败自动回滚 + 快照 + 旧版本继续服务
 *   12. 迁移失败事务回滚（失败前的部分写入不落库）
 *   13. recover 一键恢复代码+数据（二次确认 secondConfirm）
 *   14. 外部数据库注册、只读查询脱敏、外部库注入
 *   15. 分段上传（init/chunk/断点/complete/产物发布/去重/abort/哈希校验）
 *   16. 应用配额超限拦截（ND_E_QUOTA）+ 用量接口
 *   17. 项目与批量发布
 *   18. Webhook 投递（HMAC 签名、测试发送、失败重试、deploy.succeeded 事件）
 *   19. 待确认推送（events/poll 收到 confirmation pending/rejected）
 *   20. 令牌作用域（应用范围 + 权限档）
 *   21. 令牌 actions 作用域细化
 *   22. 令牌轮换（Console 轮换 + Agent 自查轮换）
 *   23. 维护任务立即运行（/console/maintenance/run + 运行历史）
 *   24. 域名绑定 / check / 解绑状态机（bind_domain/unbind_domain 需确认）
 *   25. 审计与脱敏
 *
 * 判定规则：本脚本是 **fake 契约/集成验收**（不依赖真实 Docker/systemd/nginx/数据库）。
 * 任何已合入的 v1 路由返回 404/405/501（含通用 ND_E_NOT_FOUND 路由缺失）都记为 FAIL，
 * 不再把缺失路由当作 SKIP。仅真正依赖本机外部工具链的环境项（如真实 JDK/Maven/Next 构建，
 * 位于 verify-deploy-cli-v1.mjs）才允许 SKIP 并在汇总中列出；真实环境 smoke 见文档单独说明。
 * 退出码：0 = 全部 PASS（或仅环境型 SKIP）；1 = 存在 FAIL。
 *
 * 所有 v1 接口路径集中在下方 API 常量表中，集成后如需调整只改一处。
 *
 * 用法：
 *   node scripts/verify-deploy-v1.mjs [--skip-build] [--keep-data] [--port 3240]
 *                                     [--bin /tmp/nebula-deploy-v1-verify] [--port-min 25200] [--port-max 25399]
 */
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import nodeHttp from "node:http";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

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
const PORT = Number(opt("--port", process.env.DEPLOY_V1_PORT || 3240));
const BASE = `http://127.0.0.1:${PORT}`;
const BIN = opt("--bin", "/tmp/nebula-deploy-v1-verify");
const LOG_PATH = "/tmp/nebula-deploy-v1-verify.log";
const PORT_MIN = opt("--port-min", process.env.DEPLOY_V1_PORT_MIN || "25200");
const PORT_MAX = opt("--port-max", process.env.DEPLOY_V1_PORT_MAX || "25399");

/* ============================================================================
 * v1 接口路径常量（集中定义，便于集成后调整）
 * ========================================================================== */
const API = {
  // v1 realtime / versions / token
  versionsConsole: (appId) => `/apps/${appId}/versions`,
  versionsAgent: (appId) => `/apps/${appId}/versions`,
  preheatConsole: (appId) => `/apps/${appId}/preheat`,
  preheatAgent: (appId) => `/apps/${appId}/preheat`,
  previewsConsole: (appId) => `/apps/${appId}/previews`,
  stopPreviewAgent: (appId, previewId) => `/apps/${appId}/previews/${previewId}/stop`,
  deployDetailConsole: (deployId) => `/deployments/${deployId}`,
  deployEventsSSE: (deployId) => `/deployments/${deployId}/events`,
  deployEventsAgentSSE: (deployId) => `/deployments/${deployId}/events`,
  deployLogConsole: (deployId) => `/deployments/${deployId}/log`,
  eventsPoll: (q) => `/events/poll${q}`,
  eventsSSE: (q) => `/events${q}`,
  rotateTokenConsole: (id) => `/tokens/${id}/rotate`,
  rotateTokenAgent: () => `/me/token/rotate`,
  tokensCleanup: () => `/tokens/cleanup`,
  // v1 migrate / recovery
  migrationsAgent: (appId) => `/apps/${appId}/migrations`,
  migrationsPlanAgent: (appId) => `/apps/${appId}/migrations/plan`,
  migrationsDryRunAgent: (appId) => `/apps/${appId}/migrations/dry-run`,
  snapshotsAgent: (appId) => `/apps/${appId}/snapshots`,
  snapshotsConsole: (appId) => `/apps/${appId}/snapshots`,
  recoveryConsole: () => `/recovery`,
  // v1 uploads
  uploadsInit: () => `/uploads/init`,
  uploadChunk: (uploadId, index) => `/uploads/${uploadId}/chunks/${index}`,
  uploadStatus: (uploadId) => `/uploads/${uploadId}`,
  uploadComplete: (uploadId) => `/uploads/${uploadId}/complete`,
  uploadAbort: (uploadId) => `/uploads/${uploadId}/abort`,
  artifactQuery: (sha) => `/artifacts/${sha}`,
  artifactsConsole: () => `/artifacts`,
  // v1 ops
  quotaConsole: (appId) => `/apps/${appId}/quota`,
  usageConsole: (appId) => `/apps/${appId}/usage`,
  usageAgent: (appId) => `/apps/${appId}/usage`,
  projectsConsole: () => `/projects`,
  projectDeployConsole: (projectId) => `/projects/${projectId}/deploy`,
  projectStatusConsole: (projectId) => `/projects/${projectId}/status`,
  webhooksConsole: () => `/webhooks`,
  webhookConsole: (id) => `/webhooks/${id}`,
  webhookTestConsole: (id) => `/webhooks/${id}/test`,
  webhookDeliveriesConsole: (id, q = "") => `/webhooks/${id}/deliveries${q}`,
  maintenanceConsole: () => `/maintenance`,
  maintenanceRunConsole: () => `/maintenance/run`,
  maintenanceRunsConsole: (q = "") => `/maintenance/runs${q}`,
  // v1 docker images
  imagesConsole: () => `/images`,
  imagesWarmConsole: () => `/images/warm`,
  // proxy / domains (v1 additions + MVP)
  domainsBindConsole: () => `/domains/bind`,
  domainsCheckConsole: () => `/domains/check`,
  domainsUnbindConsole: () => `/domains/unbind`,
  domainsRenewConsole: () => `/domains/renew`,
  domainsRecheckConsole: () => `/domains/recheck`,
  proxyRoutesConsole: () => `/proxy/routes`,
  domainsCheckAgent: (appId, domain) => `/domains/check?appId=${encodeURIComponent(appId)}&domain=${encodeURIComponent(domain)}`,
  // databases (v1 additions + MVP)
  databasesExternalConsole: () => `/databases/external`,
  dbTestConsole: () => `/databases/test`,
  dbOverviewConsole: (id) => `/databases/${id}/overview`,
  backupPolicyConsole: () => `/backup-policy`,
  backupsConsole: () => `/backups`,
  confApproveConsole: (id) => `/confirmations/${id}/approve`,
  confRejectConsole: (id) => `/confirmations/${id}/reject`,
  confAgent: (id) => `/confirmations/${id}`,
  dbQueryAgent: (dbId) => `/databases/${dbId}/query`,
};

/* ------------------------------ 结果记录 ------------------------------ */
const results = [];
function record(name, ok, detail = "") {
  results.push({ name, ok: Boolean(ok), skipped: false, detail });
  console.log(`  ${ok ? "\x1b[32m✔ PASS\x1b[0m" : "\x1b[31m✘ FAIL\x1b[0m"}  ${name}${detail ? ` — ${detail}` : ""}`);
}
function skipStep(name, detail = "") {
  results.push({ name, ok: true, skipped: true, detail });
  console.log(`  \x1b[33m- SKIP\x1b[0m  ${name}${detail ? ` — ${detail}` : ""}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha256 = (data) => crypto.createHash("sha256").update(data).digest("hex");
function assert(cond, msg) {
  if (!cond) throw new Error(msg || "断言失败");
}
/**
 * 运行一个用例：返回 {skipReason} 仅用于环境型依赖（本脚本不应使用）；其余一律 PASS/FAIL。
 */
async function step(name, fn) {
  try {
    const detail = await fn();
    if (detail && typeof detail === "object" && detail.skip) {
      skipStep(name, detail.skipReason || "");
      return true;
    }
    record(name, true, typeof detail === "string" ? detail : "");
    return true;
  } catch (err) {
    record(name, false, err instanceof Error ? err.message : String(err));
    return false;
  }
}
/** 关键 v1 路由探测：404/405/501 一律 FAIL（不得当作 SKIP）。 */
function ensureImplemented(resp, what) {
  if (!resp) throw new Error(`${what} 未收到响应`);
  if (resp.status === 404 || resp.status === 405 || resp.status === 501 || resp.status === 0) {
    const code = resp.data?.code ? ` ${resp.data.code}` : "";
    throw new Error(`${what} 路由缺失或不可用（HTTP ${resp.status}${code}）：${String(resp.text || "").slice(0, 160)}`);
  }
}
/** SSE 流探测：404/405/501 一律 FAIL。 */
function ensureSSE(sse, what) {
  if (!sse) throw new Error(`${what} 未收到响应`);
  if (sse.status === 404 || sse.status === 405 || sse.status === 501 || sse.status === 0) {
    throw new Error(`${what} 路由缺失或不可用（HTTP ${sse.status}）`);
  }
}
/** SSE 完整路径（openSSE 直接连 BASE，需要完整前缀）。 */
const sseConsole = (p) => `/api/plugins/nebula-deploy/api/console${p}`;
const sseAgent = (p) => `/api/plugins/nebula-deploy/api/agent${p}`;

/* ------------------------------ HTTP ------------------------------ */
async function http(method, p, body, headers = {}) {
  const isForm = body instanceof FormData;
  const res = await fetch(BASE + p, {
    method,
    headers: {
      ...(body !== undefined && !isForm ? { "Content-Type": "application/json" } : {}),
      ...headers,
    },
    body: body === undefined ? undefined : isForm ? body : typeof body === "string" || Buffer.isBuffer(body) ? body : JSON.stringify(body),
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
const apiBase = (area, p) => `/api/plugins/nebula-deploy/api/${area}${p}`;
const consoleApi = (method, p, body) => http(method, apiBase("console", p), body);
const agentApi = (method, p, body, token, extra = {}) =>
  http(method, apiBase("agent", p), body, { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...extra });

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

let serverProc = null;
let dataDir = null;
let deployRoot = null;
let homeDir = null;
const tmpDirs = [];

function spawnServer() {
  const logFd = fs.openSync(LOG_PATH, "a");
  serverProc = spawn(BIN, ["-port", String(PORT), "-data-dir", dataDir], {
    cwd: path.join(os.tmpdir(), "nebula-deploy-v1-verify-cwd"),
    env: {
      ...process.env,
      NEBULA_AUTH_DISABLED: "1",
      NEBULA_WEB_DIR: path.join(ROOT, "dist", "web"),
      NEBULA_DEPLOY_RUNTIME: "fake",
      NEBULA_DEPLOY_FAKE: "1",
      NEBULA_DEPLOY_ROOT: deployRoot,
      NEBULA_DEPLOY_SERVER_IP: "203.0.113.30",
      NEBULA_DEPLOY_PORT_MIN: String(PORT_MIN),
      NEBULA_DEPLOY_PORT_MAX: String(PORT_MAX),
      NEBULA_DEPLOY_CONFIRM_TTL_MIN: "30",
    },
    stdio: ["ignore", logFd, logFd],
    detached: true,
  });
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
    await sleep(250);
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
  await sleep(300);
}

/* ------------------------------ CLI 辅助 ------------------------------ */
function cli(cwd, cliArgs, extraEnv = {}, timeout = 240000) {
  return runCmd(BIN, cliArgs, {
    cwd,
    // DOCKER_HOST 指向不存在的 socket：让本地验证的临时数据库快速回退到占位配置，不等待/不启动容器
    env: { HOME: homeDir, NEBULA_DEPLOY_PROJECT_DIR: cwd, DOCKER_HOST: "unix:///tmp/nebula-deploy-v1-no-docker.sock", ...extraEnv },
    timeout,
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

/* ------------------------------ 夹具项目 ------------------------------ */
const NODE_SERVER_JS = (withFailHook) => `const http = require('http');
const fs = require('fs');
const path = require('path');
const port = Number(process.env.PORT || 3000);
const dataDir = process.env.DATA_DIR || __dirname;
const marker = path.join(dataDir, 'fail-health');
const counterFile = path.join(dataDir, 'counter.txt');
const version = fs.readFileSync(path.join(__dirname, 'version.txt'), 'utf8').trim();
http.createServer((req, res) => {
  if (req.url === '/health') {
    const isLocalBuild = String(dataDir).includes('.nebula');
    if (!isLocalBuild && fs.existsSync(marker)) { res.writeHead(500, {'content-type':'application/json'}); res.end(JSON.stringify({ok:false, version})); return; }
    res.writeHead(200, {'content-type':'application/json'}); res.end(JSON.stringify({ok:true, version}));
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
    res.end(JSON.stringify({hasDatabaseUrl: !!process.env.DATABASE_URL, scheme: process.env.DATABASE_URL ? process.env.DATABASE_URL.split('://')[0] : null, hasExtUrl: !!process.env.EXTERNAL_DATABASE_URL, version}));
    return;
  }
  res.writeHead(200, {'content-type':'text/plain'}); res.end('hello v1 ' + version);
}).listen(port, '0.0.0.0', () => console.log('listening on', port));
`;

function makeNodeProject(name, { version = "1.0.0", envExample = "DATABASE_URL=postgres://u:p@db.example.com:5432/v1\n", migrations = {}, extra = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `nebula-deploy-v1-${name}-`));
  tmpDirs.push(dir);
  fs.writeFileSync(path.join(dir, "server.js"), NODE_SERVER_JS());
  fs.writeFileSync(path.join(dir, "version.txt"), version + "\n");
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name, version: "1.0.0", main: "server.js" }, null, 2));
  fs.writeFileSync(path.join(dir, "nebula.config.json"), JSON.stringify({ app: name, port: 3000, health: { path: "/health", timeoutSec: 15, intervalMs: 250, checks: 2 }, ...extra }, null, 2));
  if (envExample) fs.writeFileSync(path.join(dir, ".env.example"), envExample);
  if (Object.keys(migrations).length) {
    fs.mkdirSync(path.join(dir, "migrations"), { recursive: true });
    for (const [file, sql] of Object.entries(migrations)) fs.writeFileSync(path.join(dir, "migrations", file), sql);
  }
  return dir;
}
function makeGoProject(name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `nebula-deploy-v1-${name}-`));
  tmpDirs.push(dir);
  fs.writeFileSync(path.join(dir, "go.mod"), "module example.com/v1go\n\ngo 1.21\n");
  fs.writeFileSync(
    path.join(dir, "main.go"),
    `package main
import ("encoding/json"; "fmt"; "net/http"; "os"; "path/filepath")
var version = "1"
func main(){
  port := os.Getenv("PORT"); if port == "" { port = "8080" }
  dataDir := os.Getenv("DATA_DIR")
  http.HandleFunc("/health", func(w http.ResponseWriter, r *http.Request){ w.Header().Set("Content-Type","application/json"); _ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "lang": "go", "version": version}) })
  http.HandleFunc("/bump", func(w http.ResponseWriter, r *http.Request){
    f := filepath.Join(dataDir, "counter.txt"); b, _ := os.ReadFile(f); n := 0
    for _, c := range b { if c >= '0' && c <= '9' { n = n*10 + int(c-'0') } }
    n++; _ = os.WriteFile(f, []byte(fmt.Sprint(n)), 0644)
    w.Header().Set("Content-Type","application/json"); _ = json.NewEncoder(w).Encode(map[string]any{"counter": n, "version": version})
  })
  http.HandleFunc("/", func(w http.ResponseWriter, r *http.Request){ fmt.Fprintln(w, "go-v1 " + version) })
  _ = http.ListenAndServe("0.0.0.0:"+port, nil)
}
`,
  );
  fs.writeFileSync(path.join(dir, "nebula.config.json"), JSON.stringify({ app: name, port: 8080, health: { path: "/health", timeoutSec: 20, intervalMs: 250, checks: 2 } }, null, 2));
  return dir;
}
function makeStaticProject(name, title = "v1") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `nebula-deploy-v1-${name}-`));
  tmpDirs.push(dir);
  fs.writeFileSync(path.join(dir, "index.html"), `<!doctype html><html><body><h1>v1 static ${title}</h1></body></html>`);
  fs.writeFileSync(path.join(dir, "nebula.config.json"), JSON.stringify({ app: name }));
  return dir;
}
function appDirOf(name) {
  return path.join(deployRoot, "var", "lib", "nebula", "users", "admin", "apps", name);
}
async function packAndDeploy(dir, { expectOk = true } = {}) {
  const p = await cliJson(dir, ["pack"]);
  assert(p.code === 0 && p.data?.ok, `pack 失败：${(p.stderr || p.stdout).slice(-500)}`);
  const d = await cliJson(dir, ["deploy"]);
  if (expectOk) assert(d.code === 0, `deploy 失败（exit=${d.code}）：${JSON.stringify(d.data || d.stderr).slice(0, 900)}`);
  return { pack: p.data, deploy: d.data, code: d.code };
}
async function packOnly(dir) {
  const p = await cliJson(dir, ["pack"]);
  assert(p.code === 0 && p.data?.ok, `pack 失败：${(p.stderr || p.stdout).slice(-500)}`);
  const bundleRaw = fs.readFileSync(p.data.bundlePath, "utf8");
  const pkg = fs.readFileSync(p.data.packagePath);
  return { bundlePath: p.data.bundlePath, packagePath: p.data.packagePath, bundleRaw, bundle: JSON.parse(bundleRaw), pkg, sha: sha256(pkg) };
}
async function deployMultipart(appId, bundleRaw, pkgBuf, token, query = "") {
  const fd = new FormData();
  fd.append("bundle", new Blob([bundleRaw], { type: "application/json" }), "bundle.json");
  fd.append("package", new Blob([pkgBuf], { type: "application/gzip" }), "pkg.ndpack");
  return agentApi("POST", `/apps/${appId}/deploy${query}`, fd, token);
}
async function fetchText(url, timeoutMs = 5000) {
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  return { status: res.status, text: await res.text() };
}
async function fetchJson(url, timeoutMs = 5000) {
  const r = await fetchText(url, timeoutMs);
  return JSON.parse(r.text);
}
async function portClosed(port, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(500) });
    } catch {
      return true;
    }
    await sleep(150);
  }
  return false;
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

/* ------------------------------ SSE 辅助 ------------------------------ */
function parseSSEBlock(block) {
  let id = 0;
  let event = "";
  let data = null;
  const comments = [];
  for (const line of block.split(/\r?\n/)) {
    if (line.startsWith(":")) {
      comments.push(line);
      continue;
    }
    if (line.startsWith("id:")) id = Number(line.slice(3).trim());
    else if (line.startsWith("event:")) event = line.slice(6).trim();
    else if (line.startsWith("data:")) {
      const raw = line.slice(5).trim();
      try {
        data = JSON.parse(raw);
      } catch {
        data = raw;
      }
    }
  }
  if (!event && !data) return comments.length ? { comment: comments.join("\n") } : null;
  return { id, event, data, comments };
}
function openSSE(p, { headers = {}, stopWhen = null, maxMs = 30000 } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), maxMs);
  const events = [];
  let rawText = "";
  let resolveDone;
  const done = new Promise((r) => (resolveDone = r));
  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    clearTimeout(timer);
    resolveDone();
  };
  const started = (async () => {
    let res;
    try {
      res = await fetch(BASE + p, { method: "GET", headers: { Accept: "text/event-stream", ...headers }, signal: ctrl.signal });
    } catch (e) {
      finish();
      return { status: 0, contentType: "", error: String(e) };
    }
    const contentType = res.headers.get("content-type") || "";
    if (res.status !== 200 || !contentType.includes("text/event-stream")) {
      const text = await res.text().catch(() => "");
      finish();
      return { status: res.status, contentType, body: text };
    }
    if (res.body) {
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      (async () => {
        let buf = "";
        try {
          while (true) {
            const { value, done: rd } = await reader.read();
            if (rd) break;
            const txt = dec.decode(value, { stream: true });
            rawText += txt;
            buf += txt;
            let idx;
            while ((idx = buf.indexOf("\n\n")) >= 0) {
              const block = buf.slice(0, idx);
              buf = buf.slice(idx + 2);
              const ev = parseSSEBlock(block);
              // SSE comment-only blocks (": connected", ": heartbeat") are not events.
              if (ev && !(ev.comment && !ev.event && !ev.data)) {
                events.push(ev);
                if (ev.event !== "close") {
                  /* keep */
                }
              }
              if (ev && stopWhen && stopWhen(ev)) {
                clearTimeout(timer);
                try {
                  ctrl.abort();
                } catch {
                  /* ignore */
                }
                finish();
                return;
              }
            }
          }
        } catch {
          /* aborted or closed */
        }
        finish();
      })();
    } else {
      finish();
    }
    return { status: res.status, contentType, events, raw: () => rawText, done, abort: () => ctrl.abort() };
  })();
  return started;
}

/* ------------------------------ 本地 Webhook 接收器 ------------------------------ */
function startReceiver() {
  const requests = [];
  const failPaths = {};
  let seq = 0;
  const server = nodeHttp.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      let json = null;
      try {
        json = JSON.parse(body);
      } catch {
        /* ignore */
      }
      const pathname = req.url || "/";
      requests.push({
        seq: ++seq,
        method: req.method,
        path: pathname,
        headers: req.headers,
        body,
        json,
        event: req.headers["x-nebula-event"] || json?.type || "",
        receivedAt: Date.now(),
      });
      if (failPaths[pathname] > 0) {
        failPaths[pathname]--;
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end('{"ok":false,"fail":true}');
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end('{"ok":true}');
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port;
      resolve({
        port,
        requests,
        failPaths,
        url: (p = "/hook") => `http://127.0.0.1:${port}${p}`,
        since: (i) => requests.slice(i),
        clear: () => {
          requests.length = 0;
        },
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

/* ------------------------------ tar.gz 构造（用于上传/异常包） ------------------------------ */
function buildTarGz(entries) {
  return zlib.gzipSync(buildTarRaw(entries));
}
function buildTarRaw(entries) {
  const blocks = [];
  const push = (buf) => {
    const padded = Buffer.concat([buf, Buffer.alloc((512 - (buf.length % 512)) % 512)]);
    blocks.push(padded);
  };
  for (const [name, content] of Object.entries(entries)) {
    const isLink = content && typeof content === "object" && content.symlink;
    const data = isLink ? Buffer.alloc(0) : Buffer.isBuffer(content) ? content : Buffer.from(String(content));
    const hdr = Buffer.alloc(512);
    hdr.write(name, 0, 100, "utf8");
    hdr.write("0000644\0", 100, 8, "ascii");
    hdr.write("0000000\0", 108, 8, "ascii");
    hdr.write("0000000\0", 116, 8, "ascii");
    hdr.write(data.length.toString(8).padStart(11, "0") + "\0", 124, 12, "ascii");
    hdr.write(Math.floor(Date.now() / 1000).toString(8).padStart(11, "0") + "\0", 136, 12, "ascii");
    hdr.write("        ", 148, 8, "ascii");
    hdr.write(isLink ? "2" : "0", 156, 1, "ascii");
    if (isLink) hdr.write(content.symlink, 157, 100, "utf8");
    hdr.write("ustar\0", 257, 6, "ascii");
    hdr.write("00", 263, 2, "ascii");
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += hdr[i];
    hdr.write(sum.toString(8).padStart(6, "0") + "\0 ", 148, 8, "ascii");
    push(hdr);
    if (data.length) push(data);
  }
  push(Buffer.alloc(1024));
  return Buffer.concat(blocks);
}

/* ------------------------------ 主流程 ------------------------------ */
async function main() {
  const startedAt = Date.now();
  let adminToken = "";
  let nodeDir = "";
  let nodeAppId = "";
  let nodePort = 0;
  const state = {};
  try {
    if (!SKIP_BUILD || !fs.existsSync(BIN)) {
      console.log("[build] 构建 Go 二进制…");
      const b = await runCmd("go", ["build", "-o", BIN, "./cmd/nebula"]);
      if (b.code !== 0) throw new Error(`Go 构建失败：\n${(b.stderr || b.stdout).slice(-1500)}`);
    }
    fs.mkdirSync(path.join(os.tmpdir(), "nebula-deploy-v1-verify-cwd"), { recursive: true });
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "nebula-deploy-v1-data-"));
    deployRoot = fs.mkdtempSync(path.join(os.tmpdir(), "nebula-deploy-v1-root-"));
    homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "nebula-deploy-v1-home-"));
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
    state.receiver = await startReceiver();

    /* ============ 1. 令牌基础 ============ */
    await step("服务与令牌基础：健康检查、创建部署令牌（明文一次）、/agent/me、未授权 401", async () => {
      const h = await consoleApi("GET", "/health");
      assert(h.status === 200, `console/health HTTP ${h.status}`);
      const noTok = await agentApi("GET", "/apps");
      assert(noTok.status === 401 && noTok.data?.code === "ND_E_UNAUTHORIZED", `无令牌应 401：${noTok.status}`);
      const tok = await consoleApi("POST", "/tokens", { name: "v1-admin", tier: "deployer", apps: ["*"], expiresInDays: 90 });
      assert(tok.status === 201 && tok.data?.token?.startsWith("ndt_"), `创建令牌失败：${tok.status} ${tok.text.slice(0, 160)}`);
      adminToken = tok.data.token;
      const me = await agentApi("GET", "/me", undefined, adminToken);
      assert(me.status === 200 && me.data?.user === "admin" && me.data?.server?.serverId?.startsWith("srv_"), `/me 异常：${me.text.slice(0, 160)}`);
      return `serverId=${me.data.server.serverId} runtime=${me.data.server.runtimeMode}`;
    });
    if (!adminToken) throw new Error("未能创建管理令牌，无法继续");

    /* ============ 2. Node 多版本发布 ============ */
    await step("真实 Node 技术栈发布：CLI pack+deploy v1/v2/v3（真实 node 进程健康检查、蓝绿端口切换）", async () => {
      nodeDir = makeNodeProject("v1-node", { version: "1.0.0" });
      const login = await cliJson(nodeDir, ["login", "--server", BASE, "--token", adminToken]);
      assert(login.code === 0 && login.data?.ok, `login 失败：${login.stderr}`);
      const d1 = await packAndDeploy(nodeDir);
      assert(d1.deploy?.status === "succeeded" && d1.deploy.version === 1 && d1.deploy.ok === true, `v1 发布失败：${JSON.stringify(d1.deploy).slice(0, 400)}`);
      nodeAppId = d1.deploy.appId;
      assert(nodeAppId?.startsWith("app_"), "缺少 appId");
      let st = await agentApi("GET", `/apps/${nodeAppId}/status`, undefined, adminToken);
      assert(st.status === 200, "status 失败");
      nodePort = st.data.app.port;
      assert(nodePort >= Number(PORT_MIN) && nodePort <= Number(PORT_MAX), `端口应在池内（${PORT_MIN}-${PORT_MAX}）：${nodePort}`);
      const r1 = await fetchText(`http://127.0.0.1:${nodePort}/`);
      assert(r1.status === 200 && r1.text === "hello v1 1.0.0", `v1 响应异常：${JSON.stringify(r1)}`);
      const env1 = await fetchJson(`http://127.0.0.1:${nodePort}/env`);
      assert(env1.hasDatabaseUrl === true && env1.scheme === "postgres", `应注入 DATABASE_URL：${JSON.stringify(env1)}`);
      // v2
      fs.writeFileSync(path.join(nodeDir, "version.txt"), "2.0.0\n");
      const d2 = await packAndDeploy(nodeDir);
      assert(d2.deploy?.status === "succeeded" && d2.deploy.version === 2, `v2 发布失败：${JSON.stringify(d2.deploy).slice(0, 400)}`);
      assert(typeof d2.deploy.deployId === "string" && d2.deploy.deployId.startsWith("dep_"), "DeployResult 缺少 deployId");
      st = await agentApi("GET", `/apps/${nodeAppId}/status`, undefined, adminToken);
      const port2 = st.data.app.port;
      assert(port2 !== nodePort, "蓝绿应切换新端口");
      assert((await fetchText(`http://127.0.0.1:${port2}/`)).text === "hello v1 2.0.0", "v2 响应异常");
      assert(await portClosed(nodePort), "旧端口应已关闭");
      nodePort = port2;
      state.nodeDeployV2Id = d2.deploy.deployId;
      // v3
      fs.writeFileSync(path.join(nodeDir, "version.txt"), "3.0.0\n");
      const d3 = await packAndDeploy(nodeDir);
      assert(d3.deploy?.status === "succeeded" && d3.deploy.version === 3, `v3 发布失败：${JSON.stringify(d3.deploy).slice(0, 400)}`);
      st = await agentApi("GET", `/apps/${nodeAppId}/status`, undefined, adminToken);
      nodePort = st.data.app.port;
      assert(st.data.app.currentVersion === 3 && st.data.app.previousVersion === 2, `版本指针异常：${JSON.stringify(st.data.app).slice(0, 200)}`);
      assert((await fetchText(`http://127.0.0.1:${nodePort}/`)).text === "hello v1 3.0.0", "v3 响应异常");
      state.nodeDeployV3Id = d3.deploy.deployId;
      state.nodeDbId = st.data.databases?.[0]?.dbId || "";
      return `v1→v2→v3 蓝绿切换成功（appId=${nodeAppId}, port=${nodePort}）`;
    });

    /* ============ 3. Go 技术栈发布 ============ */
    await step("真实 Go 技术栈发布：CGO 交叉编译 → deploy v1 → 升级 v2（数据目录跨版本保留）", async () => {
      const goDir = makeGoProject("v1-go");
      const login = await cliJson(goDir, ["login", "--server", BASE, "--token", adminToken]);
      assert(login.code === 0, "go login 失败");
      const d1 = await packAndDeploy(goDir);
      assert(d1.deploy?.status === "succeeded" && d1.deploy.version === 1, `go v1 发布失败：${JSON.stringify(d1.deploy).slice(0, 500)}`);
      state.goAppId = d1.deploy.appId;
      let st = await agentApi("GET", `/apps/${d1.deploy.appId}/status`, undefined, adminToken);
      let port = st.data.app.port;
      assert((await fetchText(`http://127.0.0.1:${port}/`)).text.trim() === "go-v1 1", "Go v1 响应异常");
      const h1 = await fetchJson(`http://127.0.0.1:${port}/health`);
      assert(h1.ok === true && h1.lang === "go" && h1.version === "1", `Go /health 异常：${JSON.stringify(h1)}`);
      const bump = await fetchJson(`http://127.0.0.1:${port}/bump`);
      assert(bump.counter === 1, `Go /bump 异常：${JSON.stringify(bump)}`);
      // v2
      fs.writeFileSync(path.join(goDir, "main.go"), fs.readFileSync(path.join(goDir, "main.go"), "utf8").replace('var version = "1"', 'var version = "2"'));
      const d2 = await packAndDeploy(goDir);
      assert(d2.deploy?.status === "succeeded" && d2.deploy.version === 2, `go v2 发布失败：${JSON.stringify(d2.deploy).slice(0, 500)}`);
      st = await agentApi("GET", `/apps/${d1.deploy.appId}/status`, undefined, adminToken);
      port = st.data.app.port;
      assert((await fetchText(`http://127.0.0.1:${port}/`)).text.trim() === "go-v1 2", "Go v2 响应异常");
      const b2 = await fetchJson(`http://127.0.0.1:${port}/bump`);
      assert(b2.counter === 2, `数据目录应跨版本保留（counter=2）：${JSON.stringify(b2)}`);
      return `Go v1→v2 成功（appId=${d1.deploy.appId}, port=${port}, counter=2）`;
    });

    /* ============ 4. Static 技术栈发布 ============ */
    await step("真实 Static 技术栈发布：v1/v2 不可变版本目录、current 符号链接切换", async () => {
      const staticDir = makeStaticProject("v1-static", "one");
      const login = await cliJson(staticDir, ["login", "--server", BASE, "--token", adminToken]);
      assert(login.code === 0, "static login 失败");
      const d1 = await packAndDeploy(staticDir);
      assert(d1.deploy?.status === "succeeded" && d1.deploy.version === 1, `static v1 失败：${JSON.stringify(d1.deploy).slice(0, 400)}`);
      const dir = appDirOf("v1-static");
      assert(fs.readlinkSync(path.join(dir, "current")).endsWith("v1"), "current 应指向 v1");
      const html1 = fs.readFileSync(path.join(dir, "releases", "v1", "artifacts", "dist", "index.html"), "utf8");
      assert(html1.includes("v1 static one"), "静态产物内容异常");
      fs.writeFileSync(path.join(staticDir, "index.html"), "<!doctype html><html><body><h1>v1 static two</h1></body></html>");
      const d2 = await packAndDeploy(staticDir);
      assert(d2.deploy?.status === "succeeded" && d2.deploy.version === 2, `static v2 失败：${JSON.stringify(d2.deploy).slice(0, 400)}`);
      assert(fs.readlinkSync(path.join(dir, "current")).endsWith("v2"), "current 应指向 v2");
      const html2 = fs.readFileSync(path.join(dir, "releases", "v2", "artifacts", "dist", "index.html"), "utf8");
      assert(html2.includes("v1 static two"), "v2 产物内容异常");
      assert(fs.readFileSync(path.join(dir, "releases", "v1", "artifacts", "dist", "index.html"), "utf8").includes("v1 static one"), "v1 版本目录应保持不可变");
      return "static v1/v2 发布与不可变版本目录正确";
    });

    /* ============ 5. 版本列表 ============ */
    await step("版本列表：Console 与 Agent 端点返回 v1..v3（current/previous/rollbackable/bundleId/摘要变更）", async () => {
      const c = await consoleApi("GET", API.versionsConsole(nodeAppId));
      ensureImplemented(c, "版本列表 /console/apps/{appId}/versions");
      const a = await agentApi("GET", API.versionsAgent(nodeAppId), undefined, adminToken);
      ensureImplemented(a, "版本列表 /agent/apps/{appId}/versions");
      for (const [label, res] of [
        ["console", c],
        ["agent", a],
      ]) {
        assert(res.status === 200 && Array.isArray(res.data?.items), `${label} versions 响应异常：${res.status} ${res.text.slice(0, 160)}`);
        const v1 = res.data.items.find((x) => x.version === 1);
        const v2 = res.data.items.find((x) => x.version === 2);
        const v3 = res.data.items.find((x) => x.version === 3);
        assert(v1 && v2 && v3, `${label} 版本列表缺少 v1/v2/v3`);
        for (const v of [v1, v2, v3]) {
          assert(v.bundleId && v.bundleId.length === 64, `${label} v${v.version} 缺少 bundleId`);
          assert(v.createdAt && v.status, `${label} v${v.version} 缺少 createdAt/status`);
          assert(v.summary && typeof v.summary.artifactCount === "number" && v.summary.stack === "node", `${label} v${v.version} 缺少摘要`);
        }
        assert(v3.current === true && v3.rollbackable === false, `${label} v3 应为 current 且不可回滚`);
        assert(v2.previous === true && v2.rollbackable === true && !v2.current, `${label} v2 应为 previous 且可回滚`);
        assert(v1.rollbackable === true && !v1.current && !v1.previous, `${label} v1 应可回滚`);
        assert(v3.summary.changedFromPrev?.code === true, `${label} v3 摘要变更检测异常`);
      }
      return "Console/Agent 版本列表 v1..v3 完整（current=v3, previous=v2）";
    });

    /* ============ 6. 回滚（默认上一版 + 指定版本） ============ */
    await step("回滚：默认回滚到上一版（v3→v2）、指定版本回滚（→v1、→v3）、未知版本 404、当前版本 400", async () => {
      // 默认上一版
      const rb1 = await agentApi("POST", `/apps/${nodeAppId}/rollback`, { reason: "v1 verify rollback previous" }, adminToken);
      assert(rb1.status === 200 && rb1.data?.ok === true && rb1.data?.version === 2, `默认回滚失败：${rb1.text.slice(0, 300)}`);
      let st = await agentApi("GET", `/apps/${nodeAppId}/status`, undefined, adminToken);
      nodePort = st.data.app.port;
      assert(st.data.app.currentVersion === 2 && st.data.app.previousVersion === 3, `回滚后指针异常：${JSON.stringify(st.data.app).slice(0, 200)}`);
      assert((await fetchText(`http://127.0.0.1:${nodePort}/`)).text === "hello v1 2.0.0", "回滚到 v2 后服务内容异常");
      // 指定版本 v1
      const rb2 = await agentApi("POST", `/apps/${nodeAppId}/rollback`, { toVersion: 1, reason: "v1 verify rollback to v1" }, adminToken);
      assert(rb2.status === 200 && rb2.data?.ok === true && rb2.data?.version === 1, `指定版本回滚到 v1 失败：${rb2.text.slice(0, 300)}`);
      st = await agentApi("GET", `/apps/${nodeAppId}/status`, undefined, adminToken);
      nodePort = st.data.app.port;
      assert(st.data.app.currentVersion === 1 && st.data.app.previousVersion === 2, "指定版本回滚后指针异常");
      assert((await fetchText(`http://127.0.0.1:${nodePort}/`)).text === "hello v1 1.0.0", "回滚到 v1 后服务内容异常");
      assert(fs.readlinkSync(path.join(appDirOf("v1-node"), "current")).endsWith("v1"), "current 应指向 v1");
      // 回滚回 v3（跳过 v2 的指定版本回滚）
      const rb3 = await agentApi("POST", `/apps/${nodeAppId}/rollback`, { toVersion: 3, reason: "v1 verify back to v3" }, adminToken);
      assert(rb3.status === 200 && rb3.data?.ok === true && rb3.data?.version === 3, `回滚到 v3 失败：${rb3.text.slice(0, 300)}`);
      st = await agentApi("GET", `/apps/${nodeAppId}/status`, undefined, adminToken);
      nodePort = st.data.app.port;
      assert(st.data.app.currentVersion === 3 && (await fetchText(`http://127.0.0.1:${nodePort}/`)).text === "hello v1 3.0.0", "回滚到 v3 后状态异常");
      // 未知版本 / 当前版本
      const unk = await agentApi("POST", `/apps/${nodeAppId}/rollback`, { toVersion: 99 }, adminToken);
      assert(unk.status === 404 && unk.data?.code === "ND_E_VERSION_NOT_FOUND", `未知版本应 404：${unk.status} ${unk.text.slice(0, 160)}`);
      const same = await agentApi("POST", `/apps/${nodeAppId}/rollback`, { toVersion: 3 }, adminToken);
      assert(same.status === 400, `回滚到当前版本应 400：${same.status}`);
      state.nodePortAfterRollback = nodePort;
      return `默认→v2、指定→v1→v3 均健康；未知版本 404/当前版本 400`;
    });

    /* ============ 7. 预热 ============ */
    await step("多版本并存预热：preheat v1 启动隔离实例（不切流量）、数据目录隔离、停止后释放端口", async () => {
      const livePortBefore = (await agentApi("GET", `/apps/${nodeAppId}/status`, undefined, adminToken)).data.app.port;
      const pre = await agentApi("POST", API.preheatAgent(nodeAppId), { version: 1, ttlSec: 120 }, adminToken);
      ensureImplemented(pre, "预热 /agent/apps/{appId}/preheat");
      assert(pre.status === 200 && pre.data?.ok === true, `preheat 失败：${pre.status} ${pre.text.slice(0, 300)}`);
      const previewId = pre.data.previewId;
      const previewPort = pre.data.port;
      assert(String(previewId).startsWith("prv_"), `previewId 格式异常：${previewId}`);
      assert(previewPort > 0 && previewPort !== livePortBefore, `预览端口应与线上隔离：${previewPort} vs ${livePortBefore}`);
      assert(pre.data.version === 1 && pre.data.health?.ok === true, "预热版本/健康异常");
      assert(String(pre.data.previewUrl).includes(`__preview/${previewId}`), `预览访问路径未隔离：${pre.data.previewUrl}`);
      const ph = await fetchJson(`http://127.0.0.1:${previewPort}/health`);
      assert(ph.version === "1.0.0", `预览实例应服务 v1：${JSON.stringify(ph)}`);
      const lh = await fetchJson(`http://127.0.0.1:${livePortBefore}/health`);
      assert(lh.version === "3.0.0", `预热不应切流量（线上应仍为 v3）：${JSON.stringify(lh)}`);
      // 数据隔离
      const pb = await fetchJson(`http://127.0.0.1:${previewPort}/bump`);
      assert(pb.counter === 1, "预览写入数据失败");
      const liveCounter = (await fetchText(`http://127.0.0.1:${livePortBefore}/counter`)).status === 200 ? await fetchJson(`http://127.0.0.1:${livePortBefore}/counter`) : { counter: 0 };
      assert(liveCounter.counter === 0, `预览与线上数据目录应隔离：live=${liveCounter.counter}`);
      // 预览列表 & 版本列表关联
      const pv = await consoleApi("GET", API.previewsConsole(nodeAppId) + "?status=running");
      assert(pv.status === 200 && pv.data.items.some((x) => x.id === previewId && x.port === previewPort), "预览列表未包含预热实例");
      const vers = await agentApi("GET", API.versionsAgent(nodeAppId), undefined, adminToken);
      ensureImplemented(vers, "版本列表 GET /agent/apps/{appId}/versions");
      const v1 = vers.data.items.find((x) => x.version === 1);
      assert(v1?.preview?.id === previewId, "版本列表未关联预热实例");
      // 停止
      const stop = await agentApi("POST", API.stopPreviewAgent(nodeAppId, previewId), {}, adminToken);
      assert(stop.status === 200 && stop.data?.preview?.status === "stopped", `停止预热失败：${stop.text.slice(0, 200)}`);
      assert(await portClosed(previewPort), "停止预热后端口应关闭");
      assert((await fetchJson(`http://127.0.0.1:${livePortBefore}/health`)).version === "3.0.0", "停止预热不应影响线上");
      return `v1 预热端口 ${previewPort}（线上 ${livePortBefore}），数据隔离，停止后释放`;
    });

    /* ============ 8. SSE 回放 + Last-Event-ID ============ */
    await step("SSE 部署事件：按 deployId 回放步骤/日志事件（step_start/step_end/log/done）、Last-Event-ID 续传、Agent SSE 端点", async () => {
      const depId = state.nodeDeployV3Id;
      assert(depId, "缺少 v3 deployId");
      const sse = await openSSE(sseConsole(API.deployEventsSSE(depId)), { maxMs: 8000 });
      ensureSSE(sse, "部署事件 SSE /console/deployments/{deployId}/events");
      assert(sse.status === 200 && sse.contentType.includes("text/event-stream"), `SSE 响应头异常：${sse.status} ${sse.contentType}`);
      // 终态部署：回放后应立即收到 done 并关闭
      await Promise.race([sse.done, sleep(6000)]);
      const kinds = new Set(sse.events.map((e) => e.data?.kind || e.event));
      for (const need of ["step_start", "step_end", "log", "status", "done"]) {
        assert(kinds.has(need), `SSE 回放事件缺少 ${need}（实际：${[...kinds].join(",")}）`);
      }
      const ids = sse.events.map((e) => e.id).filter((n) => n > 0);
      assert(ids.length === sse.events.length && ids.length >= 4, `SSE 事件应带递增 id：${JSON.stringify(ids)}`);
      for (let i = 1; i < ids.length; i++) assert(ids[i] >= ids[i - 1], "SSE 事件 id 应非递减");
      const pivot = ids[Math.floor(ids.length / 2)];
      const replay = await openSSE(sseConsole(API.deployEventsSSE(depId)), { headers: { "Last-Event-ID": String(pivot) }, maxMs: 8000 });
      await Promise.race([replay.done, sleep(4000)]);
      assert(replay.status === 200 && replay.events.length > 0, "Last-Event-ID 续传应返回后续事件");
      const reIds = replay.events.map((e) => e.id).filter((n) => n > 0);
      assert(reIds.every((id) => id > pivot), `续传不应重放 ≤ ${pivot} 的事件：${JSON.stringify(reIds)}`);
      assert(reIds.length < ids.length, "续传事件数应少于全量回放");
      // 查询端点
      const detail = await consoleApi("GET", API.deployDetailConsole(depId));
      ensureImplemented(detail, "部署详情 GET /console/deployments/{deployId}");
      assert(detail.status === 200 && (detail.data.deployment?.id === depId || detail.data.deployId === depId), "部署详情字段异常");
      assert(Array.isArray(detail.data.steps) && detail.data.steps.length > 0, "部署详情缺少步骤摘要");
      assert(Array.isArray(detail.data.logs) && detail.data.logs.length > 0, "部署详情缺少日志行");
      assert(detail.data.stepSummary && detail.data.stepSummary.total >= 3, "部署详情缺少 stepSummary");
      const logRes = await consoleApi("GET", API.deployLogConsole(depId));
      ensureImplemented(logRes, "部署日志 GET /console/deployments/{deployId}/log");
      assert(logRes.status === 200 && Array.isArray(logRes.data.logs) && logRes.data.logs.length > 0, "部署日志端点为空");
      // Agent SSE
      const ag = await agentApi("GET", API.deployEventsAgentSSE(depId), undefined, adminToken);
      assert(ag.status === 200 && (ag.headers.get("content-type") || "").includes("text/event-stream"), `Agent SSE 异常：${ag.status}`);
      assert(/event: (done|step_end)/.test(ag.text) || ag.text.includes("step_start"), "Agent SSE 未返回事件");
      return `事件 ${sse.events.length} 条（pivot id=${pivot}，续传 ${replay.events.length} 条）；详情/日志/Agent SSE 可用`;
    });

    /* ============ 9. SSE 实时事件流（边部署边推送） ============ */
    await step("SSE 实时部署事件：订阅 /console/apps/{appId}/events 后发布 v4，实时收到 step_start/step_end/log/done", async () => {
      const pre = await openSSE(sseConsole(`/apps/${nodeAppId}/events?types=deploy&timeoutSec=20`), {
        maxMs: 25000,
        stopWhen: (ev) => ev.data?.kind === "done",
      });
      ensureSSE(pre, "应用事件 SSE /console/apps/{appId}/events");
      assert(pre.status === 200 && pre.contentType.includes("text/event-stream"), `应用事件 SSE 响应头异常：${pre.status}`);
      // 已订阅后触发 v4 发布（异步）
      fs.writeFileSync(path.join(nodeDir, "version.txt"), "4.0.0\n");
      const deployPromise = packAndDeploy(nodeDir);
      const d4 = await deployPromise;
      assert(d4.deploy?.status === "succeeded" && d4.deploy.version === 4, `v4 发布失败：${JSON.stringify(d4.deploy).slice(0, 400)}`);
      await Promise.race([pre.done, sleep(15000)]);
      const evs = pre.events.filter((e) => e.data?.deployId === d4.deploy.deployId || e.data?.data?.deployId === d4.deploy.deployId || e.event === "deploy");
      assert(evs.length >= 3, `实时 SSE 应收到 ≥3 个部署事件（实际 ${evs.length}）`);
      const kinds = new Set(evs.map((e) => e.data?.kind || e.event));
      for (const need of ["step_start", "step_end", "done"]) assert(kinds.has(need), `实时 SSE 缺少 ${need}（实际：${[...kinds].join(",")}）`);
      const stepNames = new Set(evs.filter((e) => (e.data?.kind || e.event) === "step_start").map((e) => e.data?.stage).filter(Boolean));
      assert(stepNames.has("start") && stepNames.has("health") && stepNames.has("switch"), `实时步骤应包含 start/health/switch（实际：${[...stepNames].join(",")}）`);
      const st = await agentApi("GET", `/apps/${nodeAppId}/status`, undefined, adminToken);
      nodePort = st.data.app.port;
      assert(st.data.app.currentVersion === 4 && (await fetchText(`http://127.0.0.1:${nodePort}/`)).text === "hello v1 4.0.0", "v4 线上服务异常");
      return `实时收到 ${evs.length} 个事件，步骤 ${[...stepNames].join("/")}，v4 已上线`;
    });

    /* ============ 10. 迁移 dry-run ============ */
    let migDir = "";
    let migAppId = "";
    let migDbId = "";
    let migSnapshotId = "";
    await step("迁移 dry-run / plan：deploy?dryRun=1 在事务中执行后回滚（不创建版本/快照、数据无变更）；migrations/plan 返回逐条计划", async () => {
      migDir = makeNodeProject("v1-mig", { version: "1.0.0" });
      const login = await cliJson(migDir, ["login", "--server", BASE, "--token", adminToken]);
      assert(login.code === 0, "mig login 失败");
      const d1 = await packAndDeploy(migDir);
      assert(d1.deploy?.status === "succeeded" && d1.deploy.version === 1, `mig v1 失败：${JSON.stringify(d1.deploy).slice(0, 400)}`);
      migAppId = d1.deploy.appId;
      // 关键 v1 路由必须存在：404/405/501 一律 FAIL（不是 SKIP）。
      const probeMig = await agentApi("GET", API.migrationsAgent(migAppId), undefined, adminToken);
      ensureImplemented(probeMig, "迁移历史 GET /agent/apps/{appId}/migrations");
      assert(probeMig.status === 200, `迁移历史响应异常：${probeMig.status} ${probeMig.text.slice(0, 160)}`);
      let st = await agentApi("GET", `/apps/${migAppId}/status`, undefined, adminToken);
      assert(st.data.databases?.length >= 1, "应自动创建托管数据库");
      migDbId = st.data.databases[0].dbId;
      // 新版本带 2 个迁移（建表 + 插入 + 额外表）
      fs.writeFileSync(path.join(migDir, "version.txt"), "2.0.0\n");
      fs.mkdirSync(path.join(migDir, "migrations"), { recursive: true });
      fs.writeFileSync(
        path.join(migDir, "migrations", "001_items.sql"),
        "CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT, password_hash TEXT);\nINSERT INTO items (name, password_hash) VALUES ('alice', '$2b$10$abcdefghijklmnopqrstuv');\nINSERT INTO items (name, password_hash) VALUES ('bob', 'x');\n",
      );
      fs.writeFileSync(path.join(migDir, "migrations", "002_dry.sql"), "CREATE TABLE dry_only (id INTEGER PRIMARY KEY, v TEXT);\nINSERT INTO dry_only (v) VALUES ('should_rollback');\n");
      const packed = await packOnly(migDir);
      const dr = await deployMultipart(migAppId, packed.bundleRaw, packed.pkg, adminToken, "?dryRun=1");
      ensureImplemented(dr, "发布 dry-run（POST /agent/apps/{id}/deploy?dryRun=1）");
      assert(dr.status === 200 && dr.data?.dryRun === true && dr.data?.status === "dry_run" && dr.data?.ok === true, `dry-run 应成功：${dr.status} ${dr.text.slice(0, 400)}`);
      assert(dr.data.snapshot === null || dr.data.snapshot === undefined, "dry-run 不应创建快照");
      assert(dr.data.targetVersion === 2, `dry-run targetVersion 应为 2：${dr.data.targetVersion}`);
      const items = dr.data.plan?.items || [];
      assert(items.length === 2 && items.every((x) => x.state === "dry_run_ok"), `dry-run 计划项异常：${JSON.stringify(items.map((x) => [x.name, x.state]))}`);
      assert(Array.isArray(dr.data.migrations) && dr.data.migrations.length === 2 && dr.data.migrations.every((m) => m.status === "dry_run_ok" && m.dryRun === true), `dry-run 迁移结果异常：${JSON.stringify(dr.data.migrations)}`);
      // 无副作用：仍为 v1、无 v2 版本目录、表不存在
      st = await agentApi("GET", `/apps/${migAppId}/status`, undefined, adminToken);
      assert(st.data.app.currentVersion === 1, `dry-run 不应切换版本：v${st.data.app.currentVersion}`);
      assert(!fs.existsSync(path.join(appDirOf("v1-mig"), "releases", "v2")), "dry-run 不应创建 releases/v2");
      const qDry = await agentApi("POST", API.dbQueryAgent(migDbId), { sql: "SELECT * FROM dry_only" }, adminToken);
      assert(qDry.status === 400 || qDry.status === 422, `dry-run 回滚后 dry_only 表不应存在：${qDry.status} ${qDry.text.slice(0, 160)}`);
      const qItems = await agentApi("POST", API.dbQueryAgent(migDbId), { sql: "SELECT * FROM items" }, adminToken);
      assert(qItems.status === 400 || qItems.status === 422, "dry-run 回滚后 items 表不应存在");
      // migrations/plan（基于最新版本 v1 无迁移，返回空计划结构）
      const planEp = await agentApi("POST", API.migrationsPlanAgent(migAppId), { version: 1 }, adminToken);
      ensureImplemented(planEp, "迁移计划 POST /agent/apps/{appId}/migrations/plan");
      assert(planEp.status === 200 && planEp.data?.dryRun === false && Array.isArray(planEp.data?.items), `migrations/plan 响应异常：${planEp.text.slice(0, 200)}`);
      // 正式发布 v2：迁移应用并写入数据库
      const d2 = await packAndDeploy(migDir);
      assert(d2.deploy?.status === "succeeded" && d2.deploy.version === 2, `mig v2 失败：${JSON.stringify(d2.deploy).slice(0, 500)}`);
      assert(d2.deploy.migrations?.every((m) => m.status === "applied"), `v2 迁移未全部 applied：${JSON.stringify(d2.deploy.migrations)}`);
      const qRows = await agentApi("POST", API.dbQueryAgent(migDbId), { sql: "SELECT name, password_hash FROM items ORDER BY id" }, adminToken);
      assert(qRows.status === 200 && qRows.data.rowCount === 2 && qRows.data.rows.every((r) => r[1] === "***"), `v2 迁移后数据/脱敏异常：${qRows.text.slice(0, 200)}`);
      const hist = await agentApi("GET", API.migrationsAgent(migAppId), undefined, adminToken);
      ensureImplemented(hist, "迁移历史 GET /agent/apps/{appId}/migrations");
      const hItems = hist.data.items || hist.data.history || hist.data.migrations || [];
      assert(Array.isArray(hItems) && hItems.length >= 2, "迁移历史应记录已应用迁移");
      state.migrateAvailable = true;
      return "deploy?dryRun=1 事务回滚无副作用；正式 v2 两个迁移 applied 且数据可查（脱敏）";
    });

    /* ============ 11/12. 迁移失败自动回滚 + 事务回滚 ============ */
    await step("迁移失败：部分语句写入后出错 → ND_E_MIGRATION_FAILED + 事务回滚（不落库）+ 后续迁移不执行 + 快照可恢复 + 旧版本继续服务", async () => {
      assert(state.migrateAvailable, "前置迁移用例未通过：无法验证迁移失败回滚");
      fs.writeFileSync(path.join(migDir, "version.txt"), "3.0.0\n");
      fs.writeFileSync(path.join(migDir, "migrations", "003_partial_bad.sql"), "INSERT INTO items (name, password_hash) VALUES ('partial', 'y');\nINSERT INTO no_such_table (a) VALUES (1);\n");
      fs.writeFileSync(path.join(migDir, "migrations", "004_after.sql"), "CREATE TABLE after_fail (id INTEGER PRIMARY KEY);\n");
      const packed = await packOnly(migDir);
      const d3 = await deployMultipart(migAppId, packed.bundleRaw, packed.pkg, adminToken);
      assert(d3.status === 200 && ["failed", "rolled_back"].includes(d3.data?.status), `迁移失败应返回 failed/rolled_back：${d3.status} ${d3.text.slice(0, 300)}`);
      assert(d3.data.error?.code === "ND_E_MIGRATION_FAILED", `错误码应为 ND_E_MIGRATION_FAILED：${JSON.stringify(d3.data.error)}`);
      assert(d3.data.dataRecoveryAvailable === true && /recover/.test(d3.data.recoverHint || ""), "应提示 dataRecoveryAvailable/recoverHint");
      const fm = d3.data.error?.details?.failedMigration || {};
      assert(fm.name === "003_partial_bad.sql", `failedMigration.name 异常：${JSON.stringify(fm).slice(0, 200)}`);
      if (fm.line !== undefined) assert(Number(fm.line) === 2, `失败行号应为 2：${fm.line}`);
      assert(d3.data.snapshot?.id?.startsWith("snp_"), "迁移前应创建快照");
      migSnapshotId = d3.data.snapshot.id;
      // 事务回滚：partial 行不应落库；after_fail 表不应存在
      const q = await agentApi("POST", API.dbQueryAgent(migDbId), { sql: "SELECT COUNT(1) AS n FROM items" }, adminToken);
      assert(q.status === 200 && Number(q.data.rows[0][0]) === 2, `迁移失败事务应回滚（items 仍应为 2 行）：${JSON.stringify(q.data.rows)}`);
      const qAfter = await agentApi("POST", API.dbQueryAgent(migDbId), { sql: "SELECT * FROM after_fail" }, adminToken);
      assert(qAfter.status === 400 || qAfter.status === 422, "失败后续迁移不应执行（after_fail 不应存在）");
      // 旧版本继续服务
      const st = await agentApi("GET", `/apps/${migAppId}/status`, undefined, adminToken);
      assert(st.data.app.currentVersion === 2 && st.data.app.status === "running", `迁移失败后应继续运行 v2：${JSON.stringify(st.data.app).slice(0, 160)}`);
      const port = st.data.app.port;
      assert((await fetchText(`http://127.0.0.1:${port}/`)).text === "hello v1 2.0.0", "旧版本服务内容异常");
      // 清理坏迁移，准备后续 recover 用例
      fs.unlinkSync(path.join(migDir, "migrations", "003_partial_bad.sql"));
      fs.unlinkSync(path.join(migDir, "migrations", "004_after.sql"));
      return `003_partial_bad.sql 第 2 行失败并回滚；快照 ${migSnapshotId}；v2 继续服务`;
    });

    /* ============ 13. recover（二次确认） ============ */
    await step("recover 一键恢复代码+数据（二次确认）：失败发布后写入新数据并发布 v4；recover 先拒绝→rejected，再发起缺 secondConfirm→400，二次确认后→executed，版本/数据/数据库回到 v2 发布前", async () => {
      assert(migAppId && migSnapshotId, "前置迁移失败用例未产生快照：无法验证 recover");
      // 写数据（v2 运行中）：counter=1
      let st = await agentApi("GET", `/apps/${migAppId}/status`, undefined, adminToken);
      let port = st.data.app.port;
      const bump = await fetchJson(`http://127.0.0.1:${port}/bump`);
      assert(bump.counter === 1, `bump 应为 1：${JSON.stringify(bump)}`);
      // 发布 v4（新增迁移插入 carol → 3 行）
      fs.writeFileSync(path.join(migDir, "version.txt"), "4.0.0\n");
      fs.writeFileSync(path.join(migDir, "migrations", "005_carol.sql"), "INSERT INTO items (name, password_hash) VALUES ('carol', 'z');\n");
      const d4 = await packAndDeploy(migDir);
      assert(d4.deploy?.status === "succeeded" && d4.deploy.version === 4, `v4 发布失败：${JSON.stringify(d4.deploy).slice(0, 500)}`);
      const q4 = await agentApi("POST", API.dbQueryAgent(migDbId), { sql: "SELECT COUNT(1) AS n FROM items" }, adminToken);
      assert(Number(q4.data.rows[0][0]) === 3, `v4 后 items 应为 3 行：${JSON.stringify(q4.data.rows)}`);
      // recover → pending requiresSecond；先拒绝
      const rec1 = await agentApi("POST", `/apps/${migAppId}/recover`, { toVersion: 2, snapshotId: migSnapshotId, reason: "v1 verify recover" }, adminToken);
      assert(rec1.status === 200 && rec1.data?.status === "pending" && rec1.data?.confirmation?.requiresSecond === true, `recover 应 pending+requiresSecond：${rec1.text.slice(0, 300)}`);
      const cfmRejectId = rec1.data.confirmation.id;
      assert(cfmRejectId.startsWith("cfm_") && String(rec1.data.confirmation.confirmUrl).includes(cfmRejectId), "确认单 id/confirmUrl 异常");
      assert(typeof rec1.data.confirmation.summary === "string" && rec1.data.confirmation.summary.length > 20, "缺少人话 summary");
      const rej = await consoleApi("POST", API.confRejectConsole(cfmRejectId), {});
      assert(rej.status === 200 && rej.data?.status === "rejected", `拒绝失败：${rej.text.slice(0, 200)}`);
      const rejStatus = await agentApi("GET", API.confAgent(cfmRejectId), undefined, adminToken);
      assert(rejStatus.status === 200 && rejStatus.data?.confirmation?.status === "rejected", "rejected 状态未持久化");
      // 再次 recover → 新的 pending
      const rec2 = await agentApi("POST", `/apps/${migAppId}/recover`, { toVersion: 2, snapshotId: migSnapshotId, reason: "v1 verify recover" }, adminToken);
      assert(rec2.status === 200 && rec2.data?.status === "pending" && rec2.data.confirmation.id !== cfmRejectId, "recover 应创建新的待确认单");
      const cfmId = rec2.data.confirmation.id;
      // Agent 不能 approve
      const byAgent = await agentApi("POST", `/confirmations/${cfmId}/approve`, { secondConfirm: true }, adminToken);
      assert(byAgent.status === 404 || byAgent.status === 405, `Agent 不应能 approve：${byAgent.status}`);
      // 缺 secondConfirm → 400
      const noSecond = await consoleApi("POST", API.confApproveConsole(cfmId), {});
      assert(noSecond.status === 400 && noSecond.data?.code === "ND_E_SECOND_CONFIRM_REQUIRED", `缺二次确认应 400：${noSecond.status} ${noSecond.text.slice(0, 160)}`);
      // 二次确认 → 执行
      const appr = await consoleApi("POST", API.confApproveConsole(cfmId), { secondConfirm: true });
      assert(appr.status === 200 && appr.data?.ok === true && appr.data?.confirmation?.status === "executed", `recover 执行失败：${appr.text.slice(0, 400)}`);
      const again = await consoleApi("POST", API.confApproveConsole(cfmId), { secondConfirm: true });
      assert(again.status === 409 && again.data?.code === "ND_E_CONFIRM_DONE", `重复确认应 409：${again.status}`);
      // 结果：版本回到 v2、数据 counter 回到 0、数据库回到 2 行
      st = await agentApi("GET", `/apps/${migAppId}/status`, undefined, adminToken);
      port = st.data.app.port;
      assert(st.data.app.currentVersion === 2 && st.data.app.status === "running", `recover 后应运行 v2：${JSON.stringify(st.data.app).slice(0, 160)}`);
      const counter = await fetchJson(`http://127.0.0.1:${port}/counter`);
      assert(counter.counter === 0, `recover 后 data/counter 应恢复为 0：${JSON.stringify(counter)}`);
      const qr = await agentApi("POST", API.dbQueryAgent(migDbId), { sql: "SELECT COUNT(1) AS n FROM items" }, adminToken);
      assert(Number(qr.data.rows[0][0]) === 2, `recover 后数据库应恢复到 2 行：${JSON.stringify(qr.data.rows)}`);
      const cs = await agentApi("GET", API.confAgent(cfmId), undefined, adminToken);
      assert(cs.data?.confirmation?.status === "executed" && cs.data?.confirmation?.result?.ok === true, "confirm_status 应显示 executed");
      // 快照列表（v1）
      const snaps = await agentApi("GET", API.snapshotsAgent(migAppId), undefined, adminToken);
      ensureImplemented(snaps, "快照列表 GET /agent/apps/{appId}/snapshots");
      assert(snaps.status === 200 && Array.isArray(snaps.data.items) && snaps.data.items.length >= 1, "snapshots 列表为空");
      return `recover 拒绝→新单→二次确认 executed；v2/counter=0/items=2`;
    });

    /* ============ 14. 外部数据库 ============ */
    await step("外部数据库：Console 注册（连接串加密存储、响应不回显明文、test 连通）、只读查询 + 敏感列脱敏、写 SQL 拒绝、按 bundle externalRef 注入", async () => {
      const extUrl = "postgres://extuser:ExtS3cretPw1@127.0.0.1:5432/extdb";
      const probeDb = await consoleApi("POST", API.dbTestConsole(), { engine: "postgres", url: extUrl });
      ensureImplemented(probeDb, "外部数据库测试 POST /console/databases/test");
      assert(probeDb.status === 200 && probeDb.data?.ok === true, `外部库连接测试失败：${probeDb.status} ${probeDb.text.slice(0, 200)}`);
      const reg = await consoleApi("POST", API.databasesExternalConsole(), { name: "v1-extdb", engine: "postgres", url: extUrl, test: true });
      ensureImplemented(reg, "外部数据库注册 /console/databases/external");
      assert(reg.status === 201 && reg.data?.ok === true && reg.data?.database?.id?.startsWith("db_"), `注册外部库失败：${reg.status} ${reg.text.slice(0, 300)}`);
      const extId = reg.data.database.id;
      assert(reg.data.database.mode === "external" && (reg.data.database.external === true || reg.data.database.mode === "external"), `外部库视图异常：${JSON.stringify(reg.data.database).slice(0, 200)}`);
      assert(!reg.text.includes("ExtS3cretPw1") && !reg.text.includes(extUrl), "响应不应包含外部连接串/密码明文");
      if (reg.data.test !== undefined) assert(reg.data.test?.ok === true, `test:true 结果异常：${JSON.stringify(reg.data.test)}`);
      assert(!fs.existsSync(path.join(deployRoot, "var", "lib", "nebula", "users", "admin", "databases", "v1-extdb", "data")), "外部库不应创建 data 数据卷");
      // 概览不泄露
      const ov = await consoleApi("GET", "/databases");
      assert(ov.status === 200 && !JSON.stringify(ov.data).includes("ExtS3cretPw1") && !JSON.stringify(ov.data).includes(extUrl), "数据库概览不应泄露外部连接串");
      const extOv = await consoleApi("GET", API.dbOverviewConsole(extId));
      ensureImplemented(extOv, "数据库详情 GET /console/databases/{id}/overview");
      assert(extOv.status === 200 && !extOv.text.includes("ExtS3cretPw1"), "外部库 overview 不应包含连接串");
      // Agent db_overview 含外部库且无明文
      const agOv = await agentApi("GET", `/databases?appId=`, undefined, adminToken);
      assert(agOv.status === 200 && agOv.data.databases.some((d) => d.id === extId && d.mode === "external"), "db_overview 应包含外部库");
      assert(!agOv.text.includes("ExtS3cretPw1"), "db_overview 不应包含连接串");
      // 只读查询 + 脱敏
      const q = await agentApi("POST", API.dbQueryAgent(extId), { sql: "SELECT 1 AS ok, 'abc' AS password, 'val' AS secret_token" }, adminToken);
      assert(q.status === 200 && q.data.rowCount === 1 && q.data.rows[0][1] === "***" && q.data.rows[0][2] === "***", `外部库查询/脱敏异常：${q.text.slice(0, 200)}`);
      assert(q.data.redactedColumns.includes("password") && q.data.redactedColumns.includes("secret_token"), "redactedColumns 缺失");
      // 写 SQL / DDL 拒绝
      for (const sql of ["DELETE FROM x", "DROP TABLE x", "INSERT INTO x VALUES (1)", "SELECT 1; DELETE FROM x"]) {
        const w = await agentApi("POST", API.dbQueryAgent(extId), { sql }, adminToken);
        assert(w.status === 400 || w.status === 403, `外部库应拒绝写 SQL ${sql}：${w.status}`);
        assert(["ND_E_FORBIDDEN", "ND_E_VALIDATION"].includes(w.data?.code), `错误码异常：${w.text.slice(0, 120)}`);
      }
      // 按 bundle 注入 externalRef
      const appName = "v1-extapp";
      const dir = makeNodeProject(appName, {
        version: "1.0.0",
        envExample: "",
        extra: {
          databases: [
            { key: "main", engine: "postgres", mode: "managed", env: { url: "DATABASE_URL" } },
            { key: "ext", engine: "postgres", mode: "external", externalRef: "v1-extdb", env: { url: "EXTERNAL_DATABASE_URL" } },
          ],
        },
      });
      const login = await cliJson(dir, ["login", "--server", BASE, "--token", adminToken]);
      assert(login.code === 0, "extapp login 失败");
      const d = await packAndDeploy(dir);
      assert(d.deploy?.status === "succeeded", `外部库注入应用发布失败：${JSON.stringify(d.deploy).slice(0, 500)}`);
      const st = await agentApi("GET", `/apps/${d.deploy.appId}/status`, undefined, adminToken);
      assert(st.data.databases?.length === 2 && st.data.databases.some((x) => x.mode === "external"), `应绑定托管+外部两个库：${JSON.stringify(st.data.databases)}`);
      const port = st.data.app.port;
      const env = await fetchJson(`http://127.0.0.1:${port}/env`);
      assert(env.hasDatabaseUrl === true && env.hasExtUrl === true, `应用应同时注入 DATABASE_URL 与 EXTERNAL_DATABASE_URL：${JSON.stringify(env)}`);
      const all = JSON.stringify(st.data) + JSON.stringify((await consoleApi("GET", `/apps/${d.deploy.appId}`)).data) + JSON.stringify((await consoleApi("GET", "/overview")).data);
      assert(!all.includes("ExtS3cretPw1") && !all.includes(extUrl), "应用详情/概览不应泄露外部连接串");
      state.extAppId = d.deploy.appId;
      return `外部库 ${extId} 注册/加密/只读脱敏/注入 EXTERNAL_DATABASE_URL 通过`;
    });

    /* ============ 15. 分段上传 ============ */
    await step("分段上传（断点续传/去重/发布/校验失败/中止）：init → 上传分块 → resume → complete → 去重 → 用 uploadId 发布；哈希不符 422；abort 409", async () => {
      // 静态项目（带 ~200KB 资源，确保多分块）
      const upDir = makeStaticProject("v1-up", "chunked");
      fs.writeFileSync(path.join(upDir, "blob.bin"), crypto.randomBytes(200 * 1024));
      const login = await cliJson(upDir, ["login", "--server", BASE, "--token", adminToken]);
      assert(login.code === 0, "up login 失败");
      const pack = await packOnly(upDir);
      const pkg = pack.pkg;
      assert(pkg.length > 150 * 1024, `上传包应大于 150KB：${pkg.length}`);
      const sha = pack.sha;
      const appRes = await agentApi("POST", "/apps/resolve", { name: "v1-up", environment: "prod", stack: "static" }, adminToken);
      assert(appRes.status === 200 && appRes.data?.app?.appId, `resolve 失败：${appRes.text.slice(0, 160)}`);
      const upAppId = appRes.data.app.appId;
      // 产物查询（存在性）
      const q0 = await agentApi("GET", API.artifactQuery(sha), undefined, adminToken);
      ensureImplemented(q0, "产物查询 GET /agent/artifacts/{sha256}");
      assert(q0.status === 200 && q0.data?.exists === false, `上传前产物不应存在：${q0.text.slice(0, 160)}`);
      // init
      const chunkSize = 64 * 1024;
      const init = await agentApi("POST", API.uploadsInit(), { appId: upAppId, fileName: "v1-up.ndpack", size: pkg.length, sha256: sha, chunkSize }, adminToken);
      ensureImplemented(init, "分段上传 POST /agent/uploads/init");
      assert(init.status === 201 && init.data?.uploadId?.startsWith("upl_") && init.data?.alreadyExists !== true, `upload init 失败：${init.status} ${init.text.slice(0, 240)}`);
      const uploadId = init.data.uploadId;
      const totalChunks = init.data.totalChunks;
      assert(totalChunks >= 3 && init.data.chunkSize === chunkSize, `分块数异常：${JSON.stringify({ totalChunks, cs: init.data.chunkSize })}`);
      // 上传 chunk 0（带 X-Chunk-Sha256）
      const chunkOf = (i) => pkg.subarray(i * chunkSize, Math.min(pkg.length, (i + 1) * chunkSize));
      const c0 = chunkOf(0);
      const put0 = await agentApi("PUT", API.uploadChunk(uploadId, 0), c0, adminToken, { "Content-Type": "application/octet-stream", "X-Chunk-Sha256": sha256(c0) });
      assert(put0.status === 200 && put0.data?.ok === true && put0.data?.receivedChunks === 1, `分块 0 上传失败：${put0.status} ${put0.text.slice(0, 200)}`);
      // 幂等重传 chunk 0
      const put0again = await agentApi("PUT", API.uploadChunk(uploadId, 0), c0, adminToken, { "Content-Type": "application/octet-stream", "X-Chunk-Sha256": sha256(c0) });
      assert(put0again.status === 200 && put0again.data?.deduplicated === true, `幂等重传应返回 deduplicated：${put0again.text.slice(0, 160)}`);
      // 状态查询（断点信息）
      const st1 = await agentApi("GET", API.uploadStatus(uploadId), undefined, adminToken);
      assert(st1.status === 200 && st1.data?.receivedChunks === 1 && Array.isArray(st1.data?.missing) && st1.data.missing.length === totalChunks - 1, `上传状态异常：${st1.text.slice(0, 200)}`);
      // 断点续传：重新 init 同内容 → resumed + 同一 uploadId
      const init2 = await agentApi("POST", API.uploadsInit(), { appId: upAppId, fileName: "v1-up.ndpack", size: pkg.length, sha256: sha, chunkSize }, adminToken);
      assert(init2.status === 200 && init2.data?.resumed === true && init2.data?.uploadId === uploadId, `应恢复未完成会话：${init2.status} ${init2.text.slice(0, 200)}`);
      // 上传剩余分块
      for (let i = 1; i < totalChunks; i++) {
        const ch = chunkOf(i);
        const put = await agentApi("PUT", API.uploadChunk(uploadId, i), ch, adminToken, { "Content-Type": "application/octet-stream", "X-Chunk-Sha256": sha256(ch) });
        assert(put.status === 200 && put.data?.index === i, `分块 ${i} 上传失败：${put.status} ${put.text.slice(0, 160)}`);
      }
      // complete
      const comp = await agentApi("POST", API.uploadComplete(uploadId), {}, adminToken);
      assert(comp.status === 200 && comp.data?.ok === true && comp.data?.status === "completed" && comp.data?.verified === true, `complete 失败：${comp.status} ${comp.text.slice(0, 240)}`);
      assert(comp.data.artifactId === sha && comp.data.bundleId === pack.bundle.bundleId, `complete 校验字段异常：${JSON.stringify({ artifactId: comp.data.artifactId, bundleId: comp.data.bundleId })}`);
      // complete 幂等
      const comp2 = await agentApi("POST", API.uploadComplete(uploadId), {}, adminToken);
      assert(comp2.status === 200 && comp2.data?.idempotent === true, `重复 complete 应幂等：${comp2.status}`);
      // 去重：同内容再 init → alreadyExists/dedupe
      const initDup = await agentApi("POST", API.uploadsInit(), { appId: upAppId, fileName: "v1-up.ndpack", size: pkg.length, sha256: sha, chunkSize }, adminToken);
      assert(initDup.status === 200 && initDup.data?.alreadyExists === true && initDup.data?.dedupe === true, `去重 init 异常：${initDup.status} ${initDup.text.slice(0, 200)}`);
      const q1 = await agentApi("GET", API.artifactQuery(sha), undefined, adminToken);
      assert(q1.status === 200 && q1.data?.exists === true && q1.data?.bundleId === pack.bundle.bundleId, "产物查询应存在");
      // 用 uploadId 发布（JSON deploy 引用已上传产物）
      const depArt = await agentApi("POST", `/apps/${upAppId}/deploy`, { uploadId }, adminToken);
      assert(depArt.status === 200 && depArt.data?.status === "succeeded" && depArt.data?.version === 1, `按 uploadId 发布失败：${depArt.status} ${depArt.text.slice(0, 300)}`);
      const cur = fs.readlinkSync(path.join(appDirOf("v1-up"), "current"));
      assert(cur.endsWith("v1"), "current 应指向 v1");
      const html = fs.readFileSync(path.join(appDirOf("v1-up"), "releases", "v1", "artifacts", "dist", "index.html"), "utf8");
      assert(html.includes("v1 static chunked"), "上传产物内容异常");
      // 哈希校验失败：init 声明错误 sha → complete 422 ND_E_BUNDLE_HASH_MISMATCH
      const badSha = sha256(Buffer.from("not-the-package"));
      const initBad = await agentApi("POST", API.uploadsInit(), { appId: upAppId, fileName: "bad.ndpack", size: pkg.length, sha256: badSha, chunkSize, forceUpload: true }, adminToken);
      assert(initBad.status === 201 && initBad.data?.uploadId, `错误哈希 init 应创建会话：${initBad.status} ${initBad.text.slice(0, 160)}`);
      for (let i = 0; i < initBad.data.totalChunks; i++) {
        const ch = pkg.subarray(i * chunkSize, Math.min(pkg.length, (i + 1) * chunkSize));
        await agentApi("PUT", API.uploadChunk(initBad.data.uploadId, i), ch, adminToken, { "Content-Type": "application/octet-stream" });
      }
      const compBad = await agentApi("POST", API.uploadComplete(initBad.data.uploadId), {}, adminToken);
      assert(compBad.status === 422 && compBad.data?.code === "ND_E_BUNDLE_HASH_MISMATCH", `整体哈希不符应 422 ND_E_BUNDLE_HASH_MISMATCH：${compBad.status} ${compBad.text.slice(0, 200)}`);
      // abort
      const initAbort = await agentApi("POST", API.uploadsInit(), { appId: upAppId, fileName: "abort.ndpack", size: pkg.length, sha256: sha256(Buffer.from("abort-pkg")), chunkSize, forceUpload: true }, adminToken);
      assert(initAbort.status === 201, "abort 用例 init 失败");
      const abortId = initAbort.data.uploadId;
      const putA = await agentApi("PUT", API.uploadChunk(abortId, 0), chunkOf(0), adminToken, { "Content-Type": "application/octet-stream" });
      assert(putA.status === 200, "abort 用例上传分块失败");
      const ab = await agentApi("POST", API.uploadAbort(abortId), {}, adminToken);
      assert(ab.status === 200 && ab.data?.status === "aborted", `abort 失败：${ab.status} ${ab.text.slice(0, 160)}`);
      const putAfter = await agentApi("PUT", API.uploadChunk(abortId, 1), chunkOf(1), adminToken, { "Content-Type": "application/octet-stream" });
      assert(putAfter.status === 409 && putAfter.data?.code === "ND_E_UPLOAD_ABORTED", `中止后上传分块应 409：${putAfter.status} ${putAfter.text.slice(0, 160)}`);
      const stAb = await agentApi("GET", API.uploadStatus(abortId), undefined, adminToken);
      assert(stAb.status === 200 && stAb.data?.status === "aborted", "中止后状态应为 aborted");
      return `分段上传 ${totalChunks} 块+断点续传+去重+按 uploadId 发布 v1；哈希不符 422；abort 409`;
    });

    /* ============ 16. 配额 ============ */
    await step("应用配额超限拦截：设置 diskMb=1 后发布 >1MB 的 v2 → 422 ND_E_QUOTA（不产生新版本）；用量接口返回分项与配额状态", async () => {
      const quotaDir = makeNodeProject("v1-quota", { version: "1.0.0", envExample: "" });
      const login = await cliJson(quotaDir, ["login", "--server", BASE, "--token", adminToken]);
      assert(login.code === 0, "quota login 失败");
      const d1 = await packAndDeploy(quotaDir);
      assert(d1.deploy?.status === "succeeded" && d1.deploy.version === 1, `quota v1 失败：${JSON.stringify(d1.deploy).slice(0, 400)}`);
      const qAppId = d1.deploy.appId;
      // 设置磁盘配额 1MB
      const putQ = await consoleApi("PUT", API.quotaConsole(qAppId), { diskMb: 1 });
      ensureImplemented(putQ, "应用配额 PUT /console/apps/{appId}/quota");
      assert(putQ.status === 200 && putQ.data?.ok === true, `设置配额失败：${putQ.status} ${putQ.text.slice(0, 240)}`);
      const getQ = await consoleApi("GET", API.quotaConsole(qAppId));
      assert(getQ.status === 200 && getQ.data?.quota?.diskMb === 1, `读取配额异常：${getQ.text.slice(0, 200)}`);
      // 用量接口
      const usage = await consoleApi("GET", API.usageConsole(qAppId));
      assert(usage.status === 200 && usage.data?.usage && typeof usage.data.usage.totalBytes === "number" && usage.data.usage.quota?.diskMb === 1, `用量接口异常：${usage.text.slice(0, 240)}`);
      assert(typeof usage.data.usage.releasesBytes === "number" && typeof usage.data.usage.dataBytes === "number", "用量分项缺失");
      // 新增 1.5MB 文件 → v2 发布被配额拦截
      fs.writeFileSync(path.join(quotaDir, "blob.txt"), crypto.randomBytes(1500 * 1024).toString("base64"));
      fs.writeFileSync(path.join(quotaDir, "version.txt"), "2.0.0\n");
      const packed = await packOnly(quotaDir);
      assert(packed.pkg.length > 1024 * 1024, `产物应大于 1MB：${packed.pkg.length}`);
      const d2 = await deployMultipart(qAppId, packed.bundleRaw, packed.pkg, adminToken);
      assert(d2.status === 422 && d2.data?.code === "ND_E_QUOTA", `超配额发布应 422 ND_E_QUOTA：${d2.status} ${d2.text.slice(0, 240)}`);
      if (d2.data?.details) assert(d2.data.details.resource === "disk" || d2.data.details.limitMb === 1, `配额错误 details 异常：${JSON.stringify(d2.data.details).slice(0, 200)}`);
      const st = await agentApi("GET", `/apps/${qAppId}/status`, undefined, adminToken);
      assert(st.data.app.currentVersion === 1 && st.data.app.status === "running", "配额拦截后不应产生新版本/影响运行");
      assert(!fs.existsSync(path.join(appDirOf("v1-quota"), "releases", "v2")), "配额拦截不应写入 releases/v2");
      // 调大配额后可正常发布
      const putBig = await consoleApi("PUT", API.quotaConsole(qAppId), { diskMb: 64 });
      assert(putBig.status === 200, "调大配额失败");
      const d2ok = await deployMultipart(qAppId, packed.bundleRaw, packed.pkg, adminToken);
      assert(d2ok.status === 200 && d2ok.data?.status === "succeeded" && d2ok.data?.version === 2, `调大配额后应发布成功：${d2ok.status} ${d2ok.text.slice(0, 240)}`);
      return "diskMb=1 拦截 >1MB 发布（422 ND_E_QUOTA，不落版本）；调大后发布成功";
    });

    /* ============ 17. 项目与批量发布 ============ */
    await step("项目与批量发布：创建项目 → 2 个应用归属项目 → POST /console/projects/{id}/deploy 批量发布（逐项结果）→ 项目状态接口 → 跨项目/未知应用逐项失败", async () => {
      const cr = await consoleApi("POST", API.projectsConsole(), { name: `v1-proj-${Date.now()}`, description: "v1 验收项目" });
      ensureImplemented(cr, "项目创建 POST /console/projects");
      assert(cr.status === 201 && cr.data?.project?.id?.startsWith("prj_"), `创建项目失败：${cr.status} ${cr.text.slice(0, 240)}`);
      const projectId = cr.data.project.id;
      const dirA = makeStaticProject("v1-proj-a", "proj-a");
      const dirB = makeStaticProject("v1-proj-b", "proj-b");
      const packA = await packOnly(dirA);
      const packB = await packOnly(dirB);
      // 创建/解析归属项目的两个应用
      const aA = await agentApi("POST", "/apps/resolve", { name: "v1-proj-a", environment: "prod", stack: "static", projectId }, adminToken);
      const aB = await agentApi("POST", "/apps/resolve", { name: "v1-proj-b", environment: "prod", stack: "static", projectId }, adminToken);
      assert(aA.status === 200 && aB.status === 200, `创建项目应用失败：${aA.status}/${aB.status} ${aA.text.slice(0, 160)}`);
      const appA = aA.data.app.appId;
      const appB = aB.data.app.appId;
      const dep = await consoleApi("POST", API.projectDeployConsole(projectId), {
        items: [
          { appId: appA, bundle: packA.bundleRaw, packageBase64: packA.pkg.toString("base64") },
          { appId: appB, bundle: packB.bundleRaw, packageBase64: packB.pkg.toString("base64") },
        ],
      });
      ensureImplemented(dep, "批量发布 POST /console/projects/{id}/deploy");
      assert(dep.status === 200 && dep.data?.ok === true && dep.data?.total === 2 && dep.data?.succeeded === 2 && dep.data?.failed === 0, `批量发布失败：${dep.status} ${dep.text.slice(0, 400)}`);
      assert(Array.isArray(dep.data.results) && dep.data.results.every((x) => x.ok === true && x.status === "succeeded" && x.version === 1 && String(x.deployId).startsWith("dep_")), `逐项结果异常：${JSON.stringify(dep.data.results).slice(0, 300)}`);
      const stA = await agentApi("GET", `/apps/${appA}/status`, undefined, adminToken);
      const stB = await agentApi("GET", `/apps/${appB}/status`, undefined, adminToken);
      assert(stA.data.app.currentVersion === 1 && stA.data.app.status === "running" && stB.data.app.currentVersion === 1 && stB.data.app.status === "running", "批量发布后应用应运行 v1");
      // 项目状态
      const pst = await consoleApi("GET", API.projectStatusConsole(projectId));
      ensureImplemented(pst, "项目状态 GET /console/projects/{id}/status");
      assert(pst.status === 200 && pst.data?.projectId === projectId && Array.isArray(pst.data.items) && pst.data.items.length === 2, `项目状态异常：${pst.text.slice(0, 240)}`);
      assert(pst.data.items.every((x) => x.currentVersion === 1 && x.status === "running"), "项目状态项版本/状态异常");
      // 未知应用 / 非本项目应用 → 逐项失败
      const otherDir = makeStaticProject("v1-proj-out", "out");
      const packOut = await packOnly(otherDir);
      const other = await agentApi("POST", "/apps/resolve", { name: "v1-proj-out", environment: "prod", stack: "static" }, adminToken);
      const partial = await consoleApi("POST", API.projectDeployConsole(projectId), {
        items: [
          { appId: "app_0000000000000000", bundle: packA.bundleRaw, packageBase64: packA.pkg.toString("base64") },
          { appId: other.data.app.appId, bundle: packOut.bundleRaw, packageBase64: packOut.pkg.toString("base64") },
        ],
      });
      assert(partial.status === 200 && partial.data?.ok === false && partial.data?.failed === 2, `非法条目应逐项失败：${partial.status} ${partial.text.slice(0, 240)}`);
      const codes = partial.data.results.map((x) => x.error?.code);
      assert(codes.includes("ND_E_APP_NOT_FOUND") && codes.includes("ND_E_VALIDATION"), `逐项错误码异常：${JSON.stringify(codes)}`);
      // 按项目筛选
      const list = await agentApi("GET", `/apps?projectId=${projectId}`, undefined, adminToken);
      assert(list.status === 200 && Array.isArray(list.data.items) && list.data.items.some((x) => x.projectId !== undefined), `按项目筛选响应异常：${list.status} ${list.text.slice(0, 200)}`);
      assert(list.data.items.length === 2 && list.data.items.every((x) => x.projectId === projectId), `按项目筛选异常：${list.text.slice(0, 200)}`);
      return `项目 ${projectId} 批量发布 2 应用成功；非法条目逐项失败；项目状态/筛选正常`;
    });

    /* ============ 18. Webhook ============ */
    await step("Webhook 投递（本地接收器）：创建订阅（secret 仅返回一次）→ 测试发送 HMAC-SHA256 签名校验 → 失败指数退避重试 → 发布触发 deploy.succeeded 事件", async () => {
      const receiver = state.receiver;
      const secret = "whsec_v1_verify_secret";
      receiver.clear();
      const cr = await consoleApi("POST", API.webhooksConsole(), { name: "v1-hook", url: receiver.url("/hook"), events: ["deploy.succeeded", "deploy.failed", "webhook.test"], secret, allowPrivate: true, timeoutMs: 3000, maxAttempts: 3, retryBaseMs: 80 });
      ensureImplemented(cr, "Webhook 管理 POST /console/webhooks");
      assert(cr.status === 201 && cr.data?.webhook?.id?.startsWith("wh_"), `创建 webhook 失败：${cr.status} ${cr.text.slice(0, 240)}`);
      const hookId = cr.data.webhook.id;
      assert(cr.data.secret === secret, "创建时应返回一次明文 secret");
      const list = await consoleApi("GET", API.webhooksConsole());
      assert(list.status === 200 && !JSON.stringify(list.data).includes(secret), "webhook 列表不应返回 secret");
      const waitDelivery = (deliveryId, pred = null, timeoutMs = 12000) =>
        waitFor(async () => {
          const r = await consoleApi("GET", API.webhookDeliveriesConsole(hookId, "?limit=50"));
          if (r.status !== 200) return null;
          const items = r.data.items || [];
          const d = items.find((x) => x.id === deliveryId || (pred && pred(x)));
          if (!d) return null;
          if (!["success", "failed"].includes(d.status)) return null;
          return d;
        }, timeoutMs, 120);
      // 测试发送
      const t = await consoleApi("POST", API.webhookTestConsole(hookId), {});
      assert(t.status === 200 && t.data?.queued === true && t.data?.deliveryId, `测试发送失败：${t.status} ${t.text.slice(0, 200)}`);
      const dl = await waitDelivery(t.data.deliveryId);
      assert(dl && dl.status === "success" && dl.attempts === 1 && dl.lastStatusCode === 200, `测试投递未成功：${JSON.stringify(dl)}`);
      const rec = receiver.requests.find((r) => r.headers["x-nebula-delivery"] === dl.id);
      assert(rec, "本地接收器未收到投递");
      assert(rec.headers["x-nebula-event"] === "webhook.test" && rec.headers["x-nebula-event-id"] === dl.eventId, `事件头异常：${rec.headers["x-nebula-event"]} / ${rec.headers["x-nebula-event-id"]}`);
      const expectedSig = "sha256=" + crypto.createHmac("sha256", secret).update(rec.body).digest("hex");
      assert(rec.headers["x-nebula-signature"] === expectedSig, `HMAC 签名不匹配：${rec.headers["x-nebula-signature"]}`);
      const env = JSON.parse(rec.body);
      assert(env.type === "webhook.test" && env.id === dl.eventId && env.data?.webhookId === hookId, "事件信封异常");
      // 发布触发 deploy.succeeded
      const before = receiver.requests.length;
      // 用独立小项目避免影响其它用例：创建 quick 项目并发布
      const hookDir = makeNodeProject("v1-hookapp", { version: "1.0.0", envExample: "" });
      const l = await cliJson(hookDir, ["login", "--server", BASE, "--token", adminToken]);
      assert(l.code === 0, "hook app login 失败");
      const d1 = await packAndDeploy(hookDir);
      assert(d1.deploy?.status === "succeeded", `hook 应用 v1 发布失败：${JSON.stringify(d1.deploy).slice(0, 300)}`);
      const evRec = await waitFor(() => receiver.since(before).find((r) => r.event === "deploy.succeeded" && r.json?.data?.appId === d1.deploy.appId), 12000, 120);
      assert(evRec, "未收到 deploy.succeeded webhook（本地接收器）");
      assert(evRec.headers["x-nebula-signature"] === "sha256=" + crypto.createHmac("sha256", secret).update(evRec.body).digest("hex"), "deploy.succeeded 签名不匹配");
      assert(evRec.json?.data?.version === 1 && evRec.json?.data?.status === "succeeded", `deploy.succeeded 载荷异常：${evRec.body.slice(0, 200)}`);
      // 重试：前 2 次 500 第 3 次 200 → success attempts=3
      const cr2 = await consoleApi("POST", API.webhooksConsole(), { name: "v1-hook-retry", url: receiver.url("/retry"), events: ["webhook.test"], secret: "whsec_retry_secret_v1", allowPrivate: true, timeoutMs: 2000, maxAttempts: 4, retryBaseMs: 60 });
      assert(cr2.status === 201, "创建 retry webhook 失败");
      const retryId = cr2.data.webhook.id;
      receiver.failPaths["/retry"] = 2;
      const t2 = await consoleApi("POST", API.webhookTestConsole(retryId), {});
      assert(t2.status === 200 && t2.data?.deliveryId, "retry 测试发送失败");
      const dl2 = await waitFor(async () => {
        const r = await consoleApi("GET", API.webhookDeliveriesConsole(retryId, "?limit=50"));
        const d = (r.data?.items || []).find((x) => x.id === t2.data.deliveryId);
        return d && ["success", "failed"].includes(d.status) ? d : null;
      }, 15000, 120);
      assert(dl2 && dl2.status === "success" && dl2.attempts === 3 && dl2.lastStatusCode === 200, `应重试 2 次后第 3 次成功：${JSON.stringify(dl2)}`);
      const retryReqs = receiver.requests.filter((r) => r.headers["x-nebula-delivery"] === dl2.id);
      assert(retryReqs.length === 3 && retryReqs.every((r) => r.headers["x-nebula-signature"] === "sha256=" + crypto.createHmac("sha256", "whsec_retry_secret_v1").update(r.body).digest("hex")), `重试次数/签名异常：${retryReqs.length}`);
      // 清理
      await consoleApi("DELETE", API.webhookConsole(hookId));
      await consoleApi("DELETE", API.webhookConsole(retryId));
      return `webhook=${hookId} 测试投递 HMAC 校验成功；deploy.succeeded 事件送达；失败重试 attempts=3 成功`;
    });

    /* ============ 19. 待确认推送 ============ */
    await step("待确认推送：GET /console/events/poll 收到 confirmation pending 与 rejected 事件（按 types 过滤、since 游标）", async () => {
      const probe = await consoleApi("GET", API.eventsPoll("?types=confirmation&since=999999999&timeoutSec=0"));
      ensureImplemented(probe, "事件长轮询 GET /console/events/poll");
      assert(probe.status === 200 && Array.isArray(probe.data?.events), `events/poll 响应异常：${probe.status} ${probe.text.slice(0, 160)}`);
      // 当前游标
      const base = await consoleApi("GET", API.eventsPoll("?types=confirmation&since=0&timeoutSec=0"));
      let lastSeq = Number(base.data?.lastEventId || 0);
      if (!lastSeq && Array.isArray(base.data?.events) && base.data.events.length) lastSeq = base.data.events[base.data.events.length - 1].seq;
      // 触发一个待确认：bind_domain（不 approve，稍后 reject）
      const domApp = await agentApi("POST", "/apps/resolve", { name: "v1-events", environment: "prod", stack: "static" }, adminToken);
      const evAppId = domApp.data.app.appId;
      const bind = await agentApi("POST", "/domains/bind", { appId: evAppId, domain: "events.v1-deploy.example" }, adminToken);
      assert(bind.status === 200 && bind.data?.status === "pending", `bind_domain 应 pending：${bind.text.slice(0, 200)}`);
      const cfmId = bind.data.confirmation.id;
      const poll1 = await consoleApi("GET", API.eventsPoll(`?types=confirmation&since=${lastSeq}&timeoutSec=3`));
      assert(poll1.status === 200 && Array.isArray(poll1.data?.events), `poll1 异常：${poll1.status}`);
      const evPending = poll1.data.events.find((e) => e.kind === "pending" && e.data?.confirmationId === cfmId);
      assert(evPending, `应收到 confirmation pending 事件：${poll1.text.slice(0, 300)}`);
      lastSeq = Math.max(lastSeq, Number(poll1.data.lastEventId || 0), evPending.seq || 0);
      // 拒绝 → rejected 事件
      const rej = await consoleApi("POST", API.confRejectConsole(cfmId), {});
      assert(rej.status === 200 && rej.data?.status === "rejected", "reject 失败");
      const poll2 = await consoleApi("GET", API.eventsPoll(`?types=confirmation&since=${lastSeq}&timeoutSec=3`));
      const evRej = (poll2.data?.events || []).find((e) => e.kind === "rejected" && e.data?.confirmationId === cfmId);
      assert(evRej, `应收到 confirmation rejected 事件：${poll2.text.slice(0, 300)}`);
      assert(poll2.data.events.every((e) => e.type === "confirmation"), "types=confirmation 过滤失效");
      return `收到 pending(seq=${evPending.seq}) 与 rejected(seq=${evRej.seq}) 事件，按类型过滤正常`;
    });

    /* ============ 20. 令牌作用域 ============ */
    await step("令牌作用域：限定应用的令牌不能访问其他应用（403 ND_E_TOKEN_SCOPE）；reader 档禁止发布（403）；撤销后 401", async () => {
      const scoped = await consoleApi("POST", "/tokens", { name: "v1-scoped", tier: "deployer", apps: [nodeAppId], expiresInDays: 30 });
      assert(scoped.status === 201, "创建作用域令牌失败");
      const scopedToken = scoped.data.token;
      const okList = await agentApi("GET", "/apps", undefined, scopedToken);
      assert(okList.status === 200 && okList.data.items.every((a) => a.appId === nodeAppId), "作用域令牌 list_apps 应只含授权应用");
      const stOk = await agentApi("GET", `/apps/${nodeAppId}/status`, undefined, scopedToken);
      assert(stOk.status === 200, "作用域内应用应可访问");
      // 作用域外应用（若外部库用例跳过则临时创建一个）
      let otherAppId = state.extAppId;
      if (!otherAppId) {
        const r = await agentApi("POST", "/apps/resolve", { name: "v1-scope-other", environment: "prod", stack: "static" }, adminToken);
        otherAppId = r.data?.app?.appId;
      }
      assert(otherAppId, "缺少作用域外测试应用");
      const stDeny = await agentApi("GET", `/apps/${otherAppId}/status`, undefined, scopedToken);
      assert(stDeny.status === 403 && stDeny.data?.code === "ND_E_TOKEN_SCOPE", `作用域外应用应 403 ND_E_TOKEN_SCOPE：${stDeny.status} ${stDeny.text.slice(0, 160)}`);
      const depDeny = await agentApi("POST", `/apps/${otherAppId}/rollback`, { toVersion: 1 }, scopedToken);
      assert(depDeny.status === 403 && depDeny.data?.code === "ND_E_TOKEN_SCOPE", `作用域外发布/回滚应 403：${depDeny.status}`);
      const readOnly = await consoleApi("POST", "/tokens", { name: "v1-reader", tier: "reader", apps: ["*"], expiresInDays: 30 });
      const readerToken = readOnly.data.token;
      const rDeploy = await deployMultipart(nodeAppId, "{}", Buffer.from("x"), readerToken);
      assert(rDeploy.status === 403 && rDeploy.data?.code === "ND_E_FORBIDDEN", `reader 发布应 403 ND_E_FORBIDDEN：${rDeploy.status} ${rDeploy.text.slice(0, 160)}`);
      const rGet = await agentApi("GET", `/apps/${nodeAppId}/status`, undefined, readerToken);
      assert(rGet.status === 200, "reader 应可读取状态");
      const revoke = await consoleApi("DELETE", `/tokens/${scoped.data.id}`);
      assert(revoke.status === 200, "撤销令牌失败");
      const afterRevoke = await agentApi("GET", `/apps/${nodeAppId}/status`, undefined, scopedToken);
      assert(afterRevoke.status === 401, `撤销后应 401：${afterRevoke.status}`);
      return "应用作用域 403/只读档 403/撤销 401 均正确";
    });

    /* ============ 21. 令牌 actions 作用域细化 ============ */
    await step("令牌 actions 作用域细化：actions=[read] 可读不可发布/域名/DB；actions=[db] 仅数据库；非法 action 400", async () => {
      const bad = await consoleApi("POST", "/tokens", { name: "v1-bad-actions", tier: "deployer", apps: ["*"], actions: ["superuser"], expiresInDays: 10 });
      ensureImplemented(bad, "令牌 actions 作用域");
      assert(bad.status === 400 && bad.data?.code === "ND_E_VALIDATION", `非法 actions 应 400：${bad.status} ${bad.text.slice(0, 160)}`);
      const tr = await consoleApi("POST", "/tokens", { name: "v1-actions-read", tier: "deployer", apps: ["*"], actions: ["read"], expiresInDays: 30 });
      assert(tr.status === 201 && tr.data?.info?.scopes?.actions?.includes("read"), `创建 read 作用域令牌失败：${tr.text.slice(0, 200)}`);
      const readTok = tr.data.token;
      assert((await agentApi("GET", "/apps", undefined, readTok)).status === 200, "read 令牌应可 list_apps");
      assert((await agentApi("GET", `/apps/${nodeAppId}/status`, undefined, readTok)).status === 200, "read 令牌应可 app_status");
      const r1 = await agentApi("POST", `/apps/${nodeAppId}/rollback`, { toVersion: 1 }, readTok);
      assert(r1.status === 403 && r1.data?.code === "ND_E_TOKEN_SCOPE", `read 令牌不应可回滚/发布：${r1.status} ${r1.text.slice(0, 160)}`);
      const r2 = await agentApi("POST", "/domains/bind", { appId: nodeAppId, domain: "no.v1-deploy.example" }, readTok);
      assert(r2.status === 403 && r2.data?.code === "ND_E_TOKEN_SCOPE", `read 令牌不应可绑定域名：${r2.status}`);
      const r3 = await agentApi("POST", `/databases/${state.nodeDbId}/backup`, {}, readTok);
      assert(r3.status === 403 && r3.data?.code === "ND_E_TOKEN_SCOPE", `read 令牌不应可备份数据库：${r3.status}`);
      const r4 = await agentApi("POST", API.rotateTokenAgent(), {}, readTok);
      assert(r4.status === 403 && r4.data?.code === "ND_E_TOKEN_SCOPE", `read 令牌不应可自查轮换：${r4.status}`);
      const tdb = await consoleApi("POST", "/tokens", { name: "v1-actions-db", tier: "deployer", apps: ["*"], actions: ["db"], expiresInDays: 30 });
      const dbTok = tdb.data.token;
      assert((await agentApi("GET", "/apps", undefined, dbTok)).status === 403, "db 令牌不应可 list_apps");
      if (state.nodeDbId) {
        const dbq = await agentApi("POST", API.dbQueryAgent(state.nodeDbId), { sql: "SELECT 1 AS n" }, dbTok);
        assert(dbq.status === 200, `db 令牌应可查询数据库：${dbq.status} ${dbq.text.slice(0, 160)}`);
        const bk = await agentApi("POST", `/databases/${state.nodeDbId}/backup`, {}, dbTok);
        assert(bk.status === 200 && bk.data?.backup?.id?.startsWith("bkp_"), `db 令牌应可备份数据库：${bk.status} ${bk.text.slice(0, 160)}`);
      }
      // 新增动作分类与集中路由映射：显式窄 actions 不得访问未授权的新增 Agent 路由
      const tDomOnly = await consoleApi("POST", "/tokens", { name: "v1-actions-domain-only", tier: "deployer", apps: ["*"], actions: ["domain"], expiresInDays: 30 });
      const domOnlyTok = tDomOnly.data.token;
      for (const [p, body, label] of [
        ["/usage", undefined, "GET /agent/usage"],
        ["/images", undefined, "GET /agent/images"],
        ["/images/warm", {}, "POST /agent/images/warm"],
        ["/uploads/init", { fileName: "x.ndpack", size: 1, sha256: sha256(Buffer.from("x")) }, "POST /agent/uploads/init"],
        [`/apps/${nodeAppId}/migrations`, undefined, "GET /agent/apps/{appId}/migrations"],
        [`/apps/${nodeAppId}/snapshots`, undefined, "GET /agent/apps/{appId}/snapshots"],
      ]) {
        const r = await agentApi(p === undefined ? "GET" : body === undefined ? "GET" : "POST", typeof p === "string" ? p : "", body, domOnlyTok);
        assert(r.status === 403 && r.data?.code === "ND_E_TOKEN_SCOPE", `domain 令牌不应可访问 ${label}：${r.status} ${r.text.slice(0, 160)}`);
      }
      // 未映射的 Agent 路由对显式 actions 默认拒绝（反向路由表测试在 Go 单测覆盖所有注册路由）
      const tMig = await consoleApi("POST", "/tokens", { name: "v1-actions-migrate-only", tier: "deployer", apps: ["*"], actions: ["migrate"], expiresInDays: 30 });
      const migTok = tMig.data.token;
      const migDenied = await agentApi("GET", "/apps", undefined, migTok);
      assert(migDenied.status === 403 && migDenied.data?.code === "ND_E_TOKEN_SCOPE", `migrate 令牌不应可 list_apps：${migDenied.status}`);
      const tUp = await consoleApi("POST", "/tokens", { name: "v1-actions-upload-only", tier: "deployer", apps: ["*"], actions: ["upload"], expiresInDays: 30 });
      const upTok = tUp.data.token;
      const upDenied = await agentApi("GET", "/apps", undefined, upTok);
      assert(upDenied.status === 403 && upDenied.data?.code === "ND_E_TOKEN_SCOPE", `upload 令牌不应可 list_apps：${upDenied.status}`);
      return "actions=read/db/domain/upload/migrate/usage/images 细粒度放行与拒绝（REST）正常；非法 action 400";
    });

    /* ============ 22. 令牌轮换 ============ */
    await step("令牌轮换：Console 轮换（新明文仅一次、旧令牌立即吊销 401、新令牌可用）；Agent 自查轮换；宽限期旧令牌仍可用；轮换列表不含明文", async () => {
      const c1 = await consoleApi("POST", "/tokens", { name: "v1-rotate-console", tier: "deployer", apps: ["*"], actions: ["deploy", "read"], expiresInDays: 90 });
      assert(c1.status === 201, "创建待轮换令牌失败");
      const oldRaw = c1.data.token;
      const oldId = c1.data.id;
      const rot = await consoleApi("POST", API.rotateTokenConsole(oldId), { expiresInDays: 30 });
      ensureImplemented(rot, "令牌轮换 POST /console/tokens/{id}/rotate");
      assert(rot.status === 200 && rot.data?.ok === true, `Console 轮换失败：${rot.status} ${rot.text.slice(0, 240)}`);
      assert(rot.data.token?.startsWith("ndt_") && rot.data.token !== oldRaw && rot.data.id && rot.data.id !== oldId, "轮换应返回新明文与新 id");
      assert(rot.data.oldToken?.id === oldId && rot.data.oldToken?.revokedAt, "旧令牌应立即吊销");
      assert(JSON.stringify(rot.data.info?.scopes?.actions || []).includes("deploy"), "新令牌应继承 actions 作用域");
      const newRaw = rot.data.token;
      const oldUse = await agentApi("GET", "/apps", undefined, oldRaw);
      assert(oldUse.status === 401 && oldUse.data?.code === "ND_E_UNAUTHORIZED", `旧令牌应 401：${oldUse.status}`);
      const newUse = await agentApi("GET", "/me", undefined, newRaw);
      assert(newUse.status === 200 && newUse.data?.token?.id === rot.data.id, "新令牌应可用");
      // 宽限期
      const c2 = await consoleApi("POST", "/tokens", { name: "v1-rotate-grace", tier: "deployer", apps: ["*"], expiresInDays: 90 });
      const rot2 = await consoleApi("POST", API.rotateTokenConsole(c2.data.id), { graceSeconds: 120 });
      assert(rot2.status === 200 && rot2.data?.ok === true, "grace 轮换失败");
      assert(!rot2.data.oldToken?.revokedAt && rot2.data.oldToken?.expiresAt && new Date(rot2.data.oldToken.expiresAt).getTime() > Date.now() + 60000, "grace 模式旧令牌应设未来过期而非吊销");
      assert((await agentApi("GET", "/apps", undefined, c2.data.token)).status === 200, "宽限期内旧令牌应仍可用");
      assert((await agentApi("GET", "/apps", undefined, rot2.data.token)).status === 200, "宽限期新令牌应可用");
      // Agent 自查轮换
      const c3 = await consoleApi("POST", "/tokens", { name: "v1-rotate-agent", tier: "deployer", apps: ["*"], expiresInDays: 90 });
      const selfRot = await agentApi("POST", API.rotateTokenAgent(), { expiresInDays: 30 }, c3.data.token);
      assert(selfRot.status === 200 && selfRot.data?.ok === true && selfRot.data.token?.startsWith("ndt_"), `Agent 自查轮换失败：${selfRot.status} ${selfRot.text.slice(0, 240)}`);
      assert(selfRot.data.oldToken?.id === c3.data.id && selfRot.data.oldToken?.revokedAt, "自查轮换应吊销旧令牌");
      assert((await agentApi("GET", "/me", undefined, c3.data.token)).status === 401, "自查轮换后旧令牌应 401");
      const meNew = await agentApi("GET", "/me", undefined, selfRot.data.token);
      assert(meNew.status === 200 && meNew.data.token.id === selfRot.data.id, "自查轮换后新令牌 /me 异常");
      const esc = await agentApi("POST", API.rotateTokenAgent(), { tier: "admin" }, selfRot.data.token);
      assert(esc.status === 403 && esc.data?.code === "ND_E_FORBIDDEN", `自查轮换不应可提权：${esc.status}`);
      // 列表不含明文
      const list = await consoleApi("GET", "/tokens?includeRevoked=1");
      assert(list.status === 200 && !list.text.includes(newRaw) && !list.text.includes(selfRot.data.token), "令牌列表不应返回明文");
      return `Console 立即吊销/宽限 ${rot2.data.oldToken.expiresAt}/Agent 自查轮换/提权拒绝 通过`;
    });

    /* ============ 23. 维护任务 ============ */
    await step("维护任务：GET /console/maintenance（任务注册表）→ POST /console/maintenance/run 立即运行（逐项结果）→ runs 历史记录 → 未知任务 400", async () => {
      const m = await consoleApi("GET", API.maintenanceConsole());
      ensureImplemented(m, "维护任务 GET /console/maintenance");
      assert(m.status === 200 && Array.isArray(m.data?.tasks) && m.data.tasks.length >= 4, `维护任务列表异常：${m.status} ${m.text.slice(0, 240)}`);
      const names = m.data.tasks.map((t) => t.name);
      for (const need of ["daily_backup", "cert_renew", "backup_cleanup", "upload_tmp_cleanup"]) assert(names.includes(need), `应注册 ${need}（实际：${names.join(",")}）`);
      const unk = await consoleApi("POST", API.maintenanceRunConsole(), { tasks: ["no_such_task_v1"] });
      assert(unk.status === 400 && unk.data?.code === "ND_E_VALIDATION", `未知任务应 400：${unk.status} ${unk.text.slice(0, 160)}`);
      const run = await consoleApi("POST", API.maintenanceRunConsole(), { tasks: ["metrics_sample", "upload_tmp_cleanup"] });
      assert(!(run.status === 400 && /metrics_sample/.test(run.text)), "维护任务名称与预期不同：" + run.text.slice(0, 160));
      assert(run.status === 200 && run.data?.ok === true && Array.isArray(run.data?.results) && run.data.results.length === 2, `立即运行维护任务失败：${run.status} ${run.text.slice(0, 300)}`);
      assert(run.data.results.every((r) => r.ok === true || r.status === "ok"), `维护任务结果异常：${JSON.stringify(run.data.results).slice(0, 240)}`);
      const runAll = await consoleApi("POST", API.maintenanceRunConsole(), {});
      assert(runAll.status === 200 && Array.isArray(runAll.data?.results) && runAll.data.results.length >= 4, `运行全部维护任务异常：${runAll.status} ${runAll.text.slice(0, 240)}`);
      const runs = await consoleApi("GET", API.maintenanceRunsConsole("?limit=20"));
      assert(runs.status === 200 && Array.isArray(runs.data?.items) && runs.data.items.length >= 2, `维护任务历史异常：${runs.status} ${runs.text.slice(0, 200)}`);
      assert(runs.data.items.some((x) => x.task === "metrics_sample" || x.task === "upload_tmp_cleanup"), "维护历史应记录已运行任务");
      return `注册 ${names.length} 项；立即运行 metrics_sample/upload_tmp_cleanup 与全部（${runAll.data.results.length} 项）成功；历史已记录`;
    });

    /* ============ 24. 域名状态机 ============ */
    await step("域名绑定/check/解绑状态机：bind_domain 待确认→确认→pending_dns；DNS 未就绪→dns_error；fake DNS 后→issuing/active；unbind 待确认→确认→unbound；冲突 409", async () => {
      // 用一个已运行的应用（v1-node，静态/节点均可）
      const domain = "app.v1-deploy.example";
      const bind = await agentApi("POST", "/domains/bind", { appId: nodeAppId, domain }, adminToken);
      assert(bind.status === 200 && bind.data?.status === "pending" && bind.data?.confirmation?.action === "bind_domain", `bind_domain 应返回 pending：${bind.text.slice(0, 240)}`);
      assert(bind.data.confirmation.requiresSecond !== true, "bind_domain 单次确认即可");
      const cfmId = bind.data.confirmation.id;
      const appr = await consoleApi("POST", API.confApproveConsole(cfmId), {});
      assert(appr.status === 200 && appr.data?.confirmation?.status === "executed", `bind 确认执行失败：${appr.text.slice(0, 300)}`);
      const dom0 = appr.data.confirmation.result?.domain;
      assert(dom0 && dom0.status === "pending_dns", `确认后应为 pending_dns：${JSON.stringify(dom0).slice(0, 200)}`);
      // DNS 未配置 → dns_error
      const c1 = await agentApi("GET", API.domainsCheckAgent(nodeAppId, domain), undefined, adminToken);
      assert(c1.status === 200 && c1.data?.domain?.status === "dns_error" && c1.data.domain.dnsOk === false, `DNS 未就绪应 dns_error：${c1.text.slice(0, 240)}`);
      // fake DNS → active（fake 模式下 cert/proxy 自动签发）
      const f = await consoleApi("POST", "/domains/fake-dns", { domain, ips: ["203.0.113.30"] });
      assert(f.status === 200 && f.data?.ok, `fake-dns 设置失败：${f.status}`);
      const c2 = await agentApi("GET", API.domainsCheckAgent(nodeAppId, domain), undefined, adminToken);
      assert(c2.status === 200 && c2.data?.domain?.status === "active" && c2.data.domain.dnsOk === true, `DNS 就绪后应 active：${c2.text.slice(0, 280)}`);
      assert(c2.data.domain.cert?.issued === true && c2.data.domain.cert?.expiresAt, `证书信息异常：${JSON.stringify(c2.data.domain.cert)}`);
      assert(c2.data.domain.httpsUrl === `https://${domain}`, `httpsUrl 异常：${c2.data.domain.httpsUrl}`);
      // 应用状态显示 url=主域名 + tempUrl 保留
      const st = await agentApi("GET", `/apps/${nodeAppId}/status`, undefined, adminToken);
      assert(st.data.app.url === `https://${domain}` && String(st.data.app.tempUrl).includes("/__nd/"), `应用 URL/tempUrl 异常：${JSON.stringify(st.data.app).slice(0, 200)}`);
      assert(st.data.domains.some((d) => d.domain === domain && d.status === "active"), "status.domains 缺少 active 域名");
      // 冲突：其他应用绑定同域名 → 409
      const other = await agentApi("POST", "/apps/resolve", { name: "v1-dom-other", environment: "prod", stack: "static" }, adminToken);
      const conflict = await agentApi("POST", "/domains/bind", { appId: other.data.app.appId, domain }, adminToken);
      assert(conflict.status === 409 && conflict.data?.code === "ND_E_DOMAIN_IN_USE", `已绑定域名冲突应 409 ND_E_DOMAIN_IN_USE：${conflict.status} ${conflict.text.slice(0, 160)}`);
      // 非法域名 400
      const bad = await agentApi("POST", "/domains/bind", { appId: nodeAppId, domain: "not a domain" }, adminToken);
      assert(bad.status === 400 && bad.data?.code === "ND_E_VALIDATION", `非法域名应 400：${bad.status}`);
      // 解绑：待确认 → 确认 → unbound
      const unb = await agentApi("POST", "/domains/unbind", { appId: nodeAppId, domain }, adminToken);
      assert(unb.status === 200 && unb.data?.status === "pending" && unb.data?.confirmation?.action === "unbind_domain", `unbind 应返回 pending：${unb.text.slice(0, 240)}`);
      const unbAppr = await consoleApi("POST", API.confApproveConsole(unb.data.confirmation.id), {});
      assert(unbAppr.status === 200 && unbAppr.data?.confirmation?.status === "executed" && unbAppr.data.confirmation.result?.status === "unbound", `unbind 确认执行失败：${unbAppr.text.slice(0, 300)}`);
      const st2 = await agentApi("GET", `/apps/${nodeAppId}/status`, undefined, adminToken);
      assert(!st2.data.domains.some((d) => d.domain === domain), "unbind 后域名应移除");
      assert(String(st2.data.app.tempUrl).includes("/__nd/"), "解绑后 tempUrl 仍应存在");
      // 可选 v1 端点探测：proxy/routes、domains/renew
      const routes = await consoleApi("GET", API.proxyRoutesConsole());
      ensureImplemented(routes, "代理路由 GET /console/proxy/routes");
      assert(routes.status === 200 && routes.data && typeof routes.data === "object", "proxy/routes 响应异常");
      const renew = await consoleApi("POST", API.domainsRenewConsole(), {});
      ensureImplemented(renew, "域名续期 POST /console/domains/renew");
      assert(renew.status === 200 && renew.data?.ok === true, "domains/renew 响应异常");
      return "bind(pending→确认→pending_dns) → dns_error → fake DNS → active（证书）→ 冲突 409 → unbind(确认→unbound) 全通过";
    });

    /* ============ 25. 审计与脱敏 ============ */
    await step("审计与脱敏：nd_audit 含 deploy/rollback/recover/upload_complete/maintenance_run 等，且不含令牌/外部连接串/数据库密码明文", async () => {
      // 触发一次只读查询，确保 db_query 审计记录（不依赖其它用例是否执行）
      if (state.nodeDbId) {
        const q = await agentApi("POST", API.dbQueryAgent(state.nodeDbId), { sql: "SELECT 1 AS n" }, adminToken);
        assert(q.status === 200 && q.data?.rowCount === 1, `只读查询失败：${q.status} ${q.text.slice(0, 160)}`);
      }
      const aud = await consoleApi("GET", "/audit?limit=500");
      assert(aud.status === 200 && Array.isArray(aud.data?.items) && aud.data.items.length > 10, "审计记录过少");
      const actions = new Set(aud.data.items.map((x) => x.action));
      const needActions = ["deploy", "rollback", "bind_domain"];
      if (state.nodeDbId) needActions.push("db_query");
      if (state.migrateAvailable) needActions.push("recover");
      for (const need of needActions) assert(actions.has(need), `审计缺少 ${need}（实际含：${[...actions].slice(0, 24).join(",")}）`);
      if (state.extAppId) assert([...actions].some((x) => /external|upload|maintenance|webhook|rotate_token/.test(x)), `审计缺少 v1 动作（实际含：${[...actions].filter((x) => /upload|maint|webhook|rotate|quota/.test(x)).slice(0, 8).join(",")}）`);
      const raw = JSON.stringify(aud.data);
      assert(!raw.includes(adminToken), "审计不应包含部署令牌明文");
      assert(!raw.includes("ExtS3cretPw1"), "审计不应包含外部库连接串明文");
      assert(!raw.includes("enc:v1:"), "审计不应包含加密密文");
      // 数据库概览与资产不泄露密码
      const ov = await agentApi("GET", "/databases", undefined, adminToken);
      assert(!/postgres:\/\/[^"]*:[^"]*@/.test(ov.text), "db_overview 不应包含带密码连接串");
      return `nd_audit ${aud.data.items.length} 条，动作 ${[...actions].length} 种，无明文泄露`;
    });
  } catch (err) {
    record("脚本执行", false, err instanceof Error ? err.message : String(err));
  } finally {
    if (state.receiver) {
      try {
        await state.receiver.close();
      } catch {
        /* ignore */
      }
    }
    await stopServer();
    // 清理 fake runtime 残留子进程（其 DATA_DIR 指向 deployRoot）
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

  /* ------------------------------ 汇总表 ------------------------------ */
  const passed = results.filter((r) => r.ok && !r.skipped).length;
  const skipped = results.filter((r) => r.skipped);
  const failed = results.filter((r) => !r.ok);
  const total = results.length;
  console.log("\n================ NEBULA Deploy v1 验收汇总 ================");
  const pad = (s, n) => {
    let w = 0;
    for (const ch of String(s)) w += ch.charCodeAt(0) > 255 ? 2 : 1;
    return String(s) + " ".repeat(Math.max(0, n - w));
  };
  for (const r of results) {
    const st = r.skipped ? "SKIP" : r.ok ? "PASS" : "FAIL";
    const brief = (r.detail || "").replace(/\s+/g, " ").slice(0, 110);
    console.log(`  [${st}] ${pad(r.name.slice(0, 46), 92)} ${brief}`);
  }
  if (skipped.length) {
    console.log("\n[SKIP 清单]（接口未由当前构建提供，集成合并后应自动通过）：");
    for (const s of skipped) console.log(`  - ${s.name}：${s.detail}`);
  }
  console.log(`\n[结果] 共 ${total} 项：PASS ${passed} · SKIP ${skipped.length} · FAIL ${failed.length}（耗时 ${((Date.now() - startedAt) / 1000).toFixed(1)}s）· 日志：${LOG_PATH}`);
  if (failed.length) {
    for (const f of failed) console.log(`  ✘ ${f.name} — ${f.detail}`);
    process.exit(1);
  }
  process.exit(0);
}

main();
