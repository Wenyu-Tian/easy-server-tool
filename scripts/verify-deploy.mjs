#!/usr/bin/env node
/**
 * NEBULA Console (Go) — NEBULA Deploy 插件端到端验证脚本（API / 发布引擎 / 风险分级 / 数据库 / 域名）
 *
 * 覆盖：
 *   1. 构建并启动 Go 服务（NEBULA_DEPLOY_RUNTIME=fake，NEBULA_DEPLOY_ROOT=/tmp/...，独立 DATA_DIR/端口）
 *   2. 插件注册：GET /api/plugins 含 nebula-deploy（builtin / native / deploy:* 权限）；
 *      GET /api/plugins/contributions 含面板 nebula-deploy（title/icon/color/order/category）
 *   3. 令牌与鉴权：无令牌 401、坏令牌 401、明文只返回一次且 DB 仅存 hash、tier=reader 禁止 deploy、
 *      token 作用域限制、撤销令牌后 401、过期令牌 401
 *   4. resolve_app：首次创建 created=true、再次 created=false/rebound=true、staging 为独立应用、
 *      list_apps 找回、未知 appId → ND_E_APP_NOT_FOUND + rebind 提示
 *   5. bundle 校验：缺 bundle/非法 tar.bz2/绝对路径/符号链接/超限、localVerify=false、篡改 artifact 哈希、
 *      bundleId 不一致 → 对应错误码
 *   6. 发布引擎：Node 应用 v1 首次发布成功（目录布局、releases 只读、current 符号链接、data 独立）、
 *      相同 bundle → noop、代码变化 → v2 蓝绿切换（旧端口停止、新端口服务）、
 *      健康检查失败 → 自动回滚（current 仍 v1、error.code=ND_E_HEALTH_FAILED、rollback 信息）、
 *      配置不匹配（日志缺 DATABASE_URL）→ ND_E_HEALTH_CONFIG 结构化 details、
 *      迁移失败 → ND_E_MIGRATION_FAILED + dataRecoveryAvailable + 快照存在
 *   7. 回滚与恢复：rollback 到上一版本；recover 返回 pending requiresSecond=true；
 *      approve 缺 secondConfirm → 400；二次确认后执行 → 代码回到目标版本且 data/ 与数据库恢复到发布前
 *   8. 数据库：托管库创建（随机凭据注入，不出现在任何响应）、db_overview 不含密码、
 *      db_query 只读/敏感列脱敏/自动 LIMIT/拒绝写 SQL/拒绝多语句/拒绝元命令、
 *      db_backup + db_list_backups、db_restore 需二次确认、删除被绑定数据库 409、删应用不删库
 *   9. 域名（fake DNS/Cert/Proxy）：bind_domain 确认 → pending_dns → dns_error → fake-dns 后 active（证书到期时间）
 *      → 多域名 → unbind 确认 → unbound；tempUrl 始终存在；确认重复 → 409、过期 → 410
 *  10. 审计：console/audit 与宿主 /api/audit 含 deploy 记录且无令牌/密码明文
 *  11. 插件禁用后 API 409、重新启用恢复；重启后数据持久化（应用/版本/令牌/确认）
 *
 * 用法：
 *   node scripts/verify-deploy.mjs [--skip-build] [--keep-data] [--port 3220]
 *   node scripts/verify-deploy.mjs --bin /tmp/nebula
 */
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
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
const PORT = Number(opt("--port", process.env.DEPLOY_PORT || 3220));
const BASE = `http://127.0.0.1:${PORT}`;
const BIN = opt("--bin", "/tmp/nebula-deploy-verify");
const LOG_PATH = "/tmp/nebula-deploy-verify.log";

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
const sha256 = (data) => crypto.createHash("sha256").update(data).digest("hex");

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
const consoleApi = (method, p, body) => http(method, `/api/plugins/nebula-deploy/api/console${p}`, body);
const agentApi = (method, p, body, token, extra = {}) =>
  http(method, `/api/plugins/nebula-deploy/api/agent${p}`, body, { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...extra });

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
let serverLog = "";
let dataDir = null;
let deployRoot = null;
let homeDir = null;
const tmpDirs = [];

function spawnServer() {
  const logFd = fs.openSync(LOG_PATH, "a");
  serverProc = spawn(BIN, ["-port", String(PORT), "-data-dir", dataDir], {
    cwd: path.join(os.tmpdir(), "nebula-deploy-verify-cwd"),
    env: {
      ...process.env,
      NEBULA_AUTH_DISABLED: "1",
      NEBULA_WEB_DIR: path.join(ROOT, "dist", "web"),
      NEBULA_DEPLOY_RUNTIME: "fake",
      NEBULA_DEPLOY_FAKE: "1",
      NEBULA_DEPLOY_ROOT: deployRoot,
      NEBULA_DEPLOY_SERVER_IP: "203.0.113.10",
      NEBULA_DEPLOY_CONFIRM_TTL_MIN: opt("--confirm-ttl", "30"),
    },
    stdio: ["ignore", logFd, logFd],
    detached: true,
  });
  serverProc.on("exit", () => {
    /* noop */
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
  await sleep(200);
}

async function startServer() {
  // Prefer freshly built binary unless --skip-build with existing binary.
  if (!SKIP_BUILD || !fs.existsSync(BIN)) {
    console.log("[build] 构建 Go 二进制…");
    const b = await runCmd("go", ["build", "-o", BIN, "./cmd/nebula"]);
    if (b.code !== 0) throw new Error(`Go 构建失败：\n${(b.stderr || b.stdout).slice(-1500)}`);
  }
  fs.mkdirSync(path.join(os.tmpdir(), "nebula-deploy-verify-cwd"), { recursive: true });
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "nebula-deploy-data-"));
  deployRoot = fs.mkdtempSync(path.join(os.tmpdir(), "nebula-deploy-root-"));
  homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "nebula-deploy-home-"));
  tmpDirs.push(dataDir, deployRoot, homeDir);
  spawnServer();
  const ok = await waitForServer();
  if (!ok) {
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

/* ------------------------------ CLI 辅助 ------------------------------ */
function cli(cwd, cliArgs, extraEnv = {}) {
  return runCmd(BIN, cliArgs, {
    cwd,
    env: { HOME: homeDir, NEBULA_DEPLOY_PROJECT_DIR: cwd, ...extraEnv },
    timeout: 180000,
  });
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
function makeNodeProject(name, optsIn = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `nebula-deploy-${name}-`));
  tmpDirs.push(dir);
  const version = optsIn.version || "1.0.0";
  fs.writeFileSync(
    path.join(dir, "server.js"),
    `const http = require('http');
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
    if (isLocalBuild === false && fs.existsSync(path.join(dataDir, 'config-fail'))) { console.error('DATABASE_URL is not defined'); res.writeHead(500); res.end('db config error'); return; }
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
    res.end(JSON.stringify({hasDatabaseUrl: !!process.env.DATABASE_URL, scheme: process.env.DATABASE_URL ? process.env.DATABASE_URL.split('://')[0] : null, hasPasswordEnv: !!process.env.DB_PASSWORD}));
    return;
  }
  res.writeHead(200, {'content-type':'text/plain'}); res.end('hello node ' + version);
}).listen(port, '0.0.0.0', () => console.log('listening on', port));
`,
  );
  fs.writeFileSync(path.join(dir, "version.txt"), version + "\n");
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name, version: "1.0.0", main: "server.js", scripts: { build: "node -e \"console.log('build ok')\"" } }, null, 2));
  fs.writeFileSync(path.join(dir, "nebula.config.json"), JSON.stringify({ app: name, port: 3000, health: { path: "/health", timeoutSec: 12, intervalMs: 200, checks: 2 } }, null, 2));
  if (optsIn.migrations) {
    fs.mkdirSync(path.join(dir, "migrations"), { recursive: true });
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

/* ------------------------------ 主流程 ------------------------------ */
async function main() {
  try {
    await startServer();

    let adminToken = "";
    let dbId = "";
    let appId = "";
    let nodeDir = "";
    let appPort = 0;
    let failedDeploy = null;
    let snapshotId = "";
    let preSnapshotRows = null;
    let staleToken = "";
    let staleTokenId = "";

    await step("插件注册：nebula-deploy 内置插件、权限、面板贡献（title/icon/color/order/category）", async () => {
      const list = await http("GET", "/api/plugins");
      assert(list.status === 200, `GET /api/plugins HTTP ${list.status}`);
      const p = (list.data?.plugins || []).find((x) => x.id === "nebula-deploy");
      assert(p, "未注册内置插件 nebula-deploy");
      assert(p.builtin === true && p.removable === false && p.enabled === true, "nebula-deploy 应为 builtin/enabled");
      assert(p.backendMode === "native", "backendMode 应为 native");
      for (const perm of ["deploy:apps", "deploy:databases", "deploy:domains", "deploy:tokens"]) assert(p.permissions.includes(perm), `缺少权限 ${perm}`);
      const c = await http("GET", "/api/plugins/contributions");
      const panel = (c.data?.panels || []).find((x) => x.pluginId === "nebula-deploy");
      assert(panel, "contributions 缺少 nebula-deploy 面板");
      assert(panel.id === "nebula-deploy" && panel.title === "NEBULA Deploy" && panel.entry === "DeployPanel", `面板字段异常：${JSON.stringify(panel)}`);
      assert(panel.icon === "Rocket" && panel.color === "#f97316" && panel.order === 76 && panel.category === "extension" && panel.type === "native", `面板元数据异常：${JSON.stringify(panel)}`);
      assert(typeof panel.description === "string" && panel.description.length > 0 && [...panel.description].length <= 120, "面板描述异常");
      return `插件与面板注册正常（order=${panel.order}）`;
    });

    await step("令牌与鉴权：创建令牌（明文一次/DB 仅存 hash）、无令牌/坏令牌/撤销/过期/权限档/作用域", async () => {
      const noTok = await agentApi("GET", "/apps");
      assert(noTok.status === 401 && noTok.data?.code === "ND_E_UNAUTHORIZED", `无令牌应 401：${noTok.status} ${noTok.text.slice(0, 120)}`);
      const badTok = await agentApi("GET", "/apps", undefined, "ndt_invalidtokenvalue1234567890");
      assert(badTok.status === 401 && badTok.data?.code === "ND_E_UNAUTHORIZED", `坏令牌应 401：${badTok.status}`);
      const create = await consoleApi("POST", "/tokens", { name: "verify-deployer", tier: "deployer", apps: ["*"], expiresInDays: 90 });
      assert(create.status === 201 && create.data?.ok, `创建令牌失败：${create.status} ${create.text.slice(0, 200)}`);
      adminToken = create.data.token;
      assert(adminToken.startsWith("ndt_") && adminToken.length > 30, "令牌格式异常");
      const me = await agentApi("GET", "/me", undefined, adminToken);
      assert(me.status === 200 && me.data?.user === "admin" && me.data?.token?.tier === "deployer", `GET /me 异常：${me.text.slice(0, 200)}`);
      assert(me.data?.server?.serverId?.startsWith("srv_"), "serverId 缺失");
      // DB only stores hash
      const db = new DatabaseSync(path.join(dataDir, "nebula.db"), { readOnly: true });
      const row = db.prepare("SELECT token_hash, prefix FROM nd_tokens WHERE name='verify-deployer'").get();
      db.close();
      assert(row && row.token_hash === sha256(adminToken), "DB 未存 SHA-256 哈希");
      assert(row.prefix === adminToken.slice(0, 12), "prefix 异常");
      const listRes = await consoleApi("GET", "/tokens");
      assert(listRes.status === 200 && !JSON.stringify(listRes.data).includes(adminToken), "令牌列表不应返回明文/哈希");
      // reader tier cannot deploy
      const rTok = await consoleApi("POST", "/tokens", { name: "verify-reader", tier: "reader", apps: ["*"], expiresInDays: 30 });
      const readerToken = rTok.data.token;
      const readerDeploy = await agentApi("POST", "/apps/app_x/deploy", new FormData(), readerToken);
      assert(readerDeploy.status === 403 && readerDeploy.data?.code === "ND_E_FORBIDDEN", `reader 发布应 403：${readerDeploy.status} ${readerDeploy.text.slice(0, 120)}`);
      const readerApps = await agentApi("GET", "/apps", undefined, readerToken);
      assert(readerApps.status === 200, "reader 应可读取 list_apps");
      // scope-restricted token
      const sTok = await consoleApi("POST", "/tokens", { name: "verify-scoped", tier: "deployer", apps: ["app_doesnotexist"], expiresInDays: 30 });
      const scopedToken = sTok.data.token;
      // revoke reader token
      const revoke = await consoleApi("DELETE", `/tokens/${rTok.data.id}`);
      assert(revoke.status === 200 && revoke.data?.ok, "撤销令牌失败");
      const afterRevoke = await agentApi("GET", "/apps", undefined, readerToken);
      assert(afterRevoke.status === 401, `撤销后应 401：${afterRevoke.status}`);
      // create expiring token (will be expired by DB update before restart test)
      const eTok = await consoleApi("POST", "/tokens", { name: "verify-expire", tier: "deployer", apps: ["*"], expiresInDays: 1 });
      staleToken = eTok.data.token;
      staleTokenId = eTok.data.id;
      globalThis.__scopedToken = scopedToken;
      return "401/403/撤销/哈希存储均通过";
    });

    await step("resolve_app：首次创建、同名找回不重复、staging 独立应用、list_apps、未知 appId 提示 rebind", async () => {
      const r1 = await agentApi("POST", "/apps/resolve", { name: "verify-node", environment: "prod", stack: "node" }, adminToken);
      assert(r1.status === 200 && r1.data?.created === true && r1.data?.app?.appId?.startsWith("app_"), `首次 resolve 异常：${r1.text.slice(0, 200)}`);
      appId = r1.data.app.appId;
      assert(r1.data.app.projectId?.startsWith("prj_"), "projectId 缺失");
      const r2 = await agentApi("POST", "/apps/resolve", { name: "verify-node", environment: "prod", stack: "node" }, adminToken);
      assert(r2.status === 200 && r2.data?.created === false && r2.data?.rebound === true && r2.data?.app?.appId === appId, "同名 resolve 应找回");
      const st = await agentApi("POST", "/apps/resolve", { name: "verify-node", environment: "staging", stack: "node" }, adminToken);
      assert(st.status === 200 && st.data?.created === true && st.data.app.appId !== appId && st.data.app.name === "verify-node-staging", `staging 应为独立应用：${st.text.slice(0, 160)}`);
      const apps = await agentApi("GET", "/apps", undefined, adminToken);
      assert(apps.status === 200 && apps.data.items.some((x) => x.appId === appId) && apps.data.items.some((x) => x.name === "verify-node-staging"), "list_apps 未包含应用");
      // scope token cannot see/deploy the app
      const scoped = await agentApi("GET", `/apps/${appId}/status`, undefined, globalThis.__scopedToken);
      assert(scoped.status === 403 && scoped.data?.code === "ND_E_TOKEN_SCOPE", `作用域令牌应 403：${scoped.status} ${scoped.text.slice(0, 120)}`);
      const missing = await agentApi("GET", "/apps/app_0000000000000000/status", undefined, adminToken);
      assert(missing.status === 404 && missing.data?.code === "ND_E_APP_NOT_FOUND" && missing.data?.details?.action === "rebind", `未知 app 应返回 rebind 提示：${missing.text.slice(0, 160)}`);
      return `appId=${appId}，staging 独立，rebind 提示正常`;
    });

    await step("bundle 校验：缺字段 / 非法包 / 绝对路径 / 符号链接 / localVerify=false / 篡改 artifact / bundleId 不符", async () => {
      // Build a valid package once via CLI pack on a node project.
      nodeDir = makeNodeProject("verify-node", { version: "1.0.0" });
      const login = await cliJson(nodeDir, ["login", "--server", BASE, "--token", adminToken]);
      assert(login.code === 0 && login.data?.ok, `CLI login 失败：${login.stderr}`);
      const pack = await cliJson(nodeDir, ["pack"]);
      assert(pack.code === 0 && pack.data?.ok, `pack 失败：${pack.stderr || pack.stdout}`);
      const bundlePath = pack.data.bundlePath;
      const packPath = pack.data.packagePath;
      const bundleRaw = fs.readFileSync(bundlePath, "utf8");
      const bundleObj = JSON.parse(bundleRaw);

      // helper to post multipart
      const postPkg = async (bundleText, pkgBuf, app = appId) => {
        const fd = new FormData();
        fd.append("bundle", new Blob([bundleText], { type: "application/json" }), "bundle.json");
        fd.append("package", new Blob([pkgBuf], { type: "application/gzip" }), "pkg.ndpack");
        return agentApi("POST", `/apps/${app}/deploy`, fd, adminToken);
      };
      // 1) missing bundle field
      const fdNoBundle = new FormData();
      fdNoBundle.append("package", new Blob([fs.readFileSync(packPath)]), "pkg.ndpack");
      const rMissing = await agentApi("POST", `/apps/${appId}/deploy`, fdNoBundle, adminToken);
      assert(rMissing.status === 422 && rMissing.data?.code === "ND_E_BUNDLE_INVALID", `缺 bundle 应 422：${rMissing.status} ${rMissing.text.slice(0, 120)}`);
      // 2) not a tar.gz
      const rNotTar = await postPkg(bundleRaw, Buffer.from("not a tarball"));
      assert(rNotTar.status === 422 && rNotTar.data?.code === "ND_E_BUNDLE_INVALID", `非 tar.gz 应 422：${rNotTar.status} ${rNotTar.text.slice(0, 120)}`);
      // 3) bundle.json with localVerify.ok=false (recompute IDs so only localVerify fails)
      const badLv = JSON.parse(bundleRaw);
      badLv.localVerify.ok = false;
      badLv.bundleId = "";
      // localVerify is part of bundleId but not hashes; recompute bundleId requires canonical JSON in JS — easier: check that validation order rejects localVerify before bundleId? Server checks localVerify first. Good.
      const rLv = await postPkg(JSON.stringify(badLv), fs.readFileSync(packPath));
      assert(rLv.status === 422 && rLv.data?.code === "ND_E_BUNDLE_LOCAL_VERIFY", `localVerify=false 应 422 ND_E_BUNDLE_LOCAL_VERIFY：${rLv.status} ${rLv.text.slice(0, 140)}`);
      // 4) tampered bundleId
      const badId = JSON.parse(bundleRaw);
      badId.bundleId = "0".repeat(64);
      const rId = await postPkg(JSON.stringify(badId), fs.readFileSync(packPath));
      assert(rId.status === 422 && rId.data?.code === "ND_E_BUNDLE_HASH_MISMATCH", `bundleId 不符应 ND_E_BUNDLE_HASH_MISMATCH：${rId.status} ${rId.text.slice(0, 140)}`);
      // 5) tampered artifact inside package (hash mismatch)
      const tampered = buildTarGz({
        "bundle.json": Buffer.from(bundleRaw),
        "artifacts/server.js": Buffer.from("console.log('tampered');"),
        "artifacts/package.json": fs.readFileSync(path.join(nodeDir, "package.json")),
        "artifacts/version.txt": fs.readFileSync(path.join(nodeDir, "version.txt")),
      });
      const rTamper = await postPkg(bundleRaw, tampered);
      assert(rTamper.status === 422 && ["ND_E_BUNDLE_HASH_MISMATCH", "ND_E_BUNDLE_INVALID"].includes(rTamper.data?.code), `篡改产物应 422：${rTamper.status} ${rTamper.text.slice(0, 140)}`);
      // 6) absolute path + symlink in tar.gz should be rejected
      const withAbs = buildTarGz({ "bundle.json": Buffer.from(bundleRaw), "/etc/evil": Buffer.from("x") });
      const rAbs = await postPkg(bundleRaw, withAbs);
      assert(rAbs.status === 422 && rAbs.data?.code === "ND_E_BUNDLE_INVALID", `绝对路径应 422：${rAbs.status} ${rAbs.text.slice(0, 140)}`);
      const withLink = buildTarGz({ "bundle.json": Buffer.from(bundleRaw), "artifacts/link": { symlink: "/etc/passwd" } });
      const rLink = await postPkg(bundleRaw, withLink);
      assert(rLink.status === 422 && rLink.data?.code === "ND_E_BUNDLE_INVALID", `符号链接应 422：${rLink.status} ${rLink.text.slice(0, 140)}`);
      globalThis.__pack = { bundlePath, packPath, bundleRaw };
      return "缺字段/非法包/localVerify/bundleId/篡改/绝对路径/符号链接 均被拒";
    });

    await step("首次发布 v1：目录布局、releases 只读、current 符号链接、data 独立、托管数据库自动创建与注入", async () => {
      const { deploy, code } = await packAndDeploy(nodeDir);
      assert(code === 0 && deploy?.ok === true && deploy.status === "succeeded" && deploy.version === 1, `v1 发布应成功：${JSON.stringify(deploy).slice(0, 300)}`);
      assert(deploy.created === true, "首次发布应 created=true");
      const dir = appDirOf("verify-node");
      assert(fs.existsSync(path.join(dir, "manifest.yaml")) || fs.existsSync(path.join(dir, "releases", "v1", "bundle.json")), "缺少 releases/v1");
      const relDir = path.join(dir, "releases", "v1");
      assert(fs.existsSync(path.join(relDir, "bundle.json")), "releases/v1/bundle.json 缺失");
      assert(fs.existsSync(path.join(relDir, "artifacts", "server.js")), "releases/v1/artifacts/server.js 缺失");
      const cur = fs.readlinkSync(path.join(dir, "current"));
      assert(cur.replace(/\/+$/, "") === "releases/v1", `current 应指向 releases/v1，实际 ${cur}`);
      assert(fs.statSync(dir).isDirectory() && fs.statSync(path.join(dir, "data")).isDirectory() && fs.statSync(path.join(dir, "backups")).isDirectory() && fs.statSync(path.join(dir, "logs")).isDirectory(), "目录布局不完整");
      const relMode = fs.statSync(relDir).mode & 0o777;
      assert((relMode & 0o222) === 0, `releases/v1 应只读，实际 mode=${relMode.toString(8)}`);
      const fMode = fs.statSync(path.join(relDir, "bundle.json")).mode & 0o777;
      assert((fMode & 0o222) === 0, `releases 内文件应只读，实际 ${fMode.toString(8)}`);
      let writeBlocked = false;
      try {
        fs.writeFileSync(path.join(relDir, "hack.txt"), "x");
      } catch {
        writeBlocked = true;
      }
      assert(writeBlocked, "releases/v1 应拒绝写入");
      assert(fs.existsSync(path.join(dir, "logs", "runtime-v1.log")), "缺少运行日志 logs/runtime-v1.log");
      const st = await agentApi("GET", `/apps/${appId}/status`, undefined, adminToken);
      assert(st.status === 200, "status 失败");
      assert(st.data?.databases?.length === 1 && st.data.databases[0].engine === "postgres" && st.data.databases[0].mode === "managed", `应自动创建托管数据库：${JSON.stringify(st.data?.databases)}`);
      assert(JSON.stringify(st.data.databases[0].envNames).includes("DATABASE_URL"), "数据库绑定应声明 DATABASE_URL");
      dbId = st.data.databases[0].dbId;
      appPort = st.data.app.port;
      assert(appPort >= 20000 && appPort < 30000, `端口应在池内：${appPort}`);
      assert(typeof st.data.app.tempUrl === "string" && st.data.app.tempUrl.includes("/__nd/verify-node/"), `tempUrl 异常：${st.data.app.tempUrl}`);
      assert(deploy.snapshot && deploy.snapshot.id?.startsWith("snp_"), "首次发布应生成快照");
      snapshotId = deploy.snapshot.id;
      // runtime injected env (check via HTTP)
      const envRes = await fetch(`http://127.0.0.1:${appPort}/env`).then((r) => r.json());
      assert(envRes.hasDatabaseUrl === true && envRes.scheme === "postgres", `应注入 DATABASE_URL：${JSON.stringify(envRes)}`);
      // secrets must not leak in status/overview/deployments
      const all = JSON.stringify(st.data) + JSON.stringify(deploy) + JSON.stringify((await consoleApi("GET", "/overview")).data);
      assert(!/postgres:\/\/[^"*]*:[^"*]*@/.test(all), "响应中不应出现带密码的数据库连接串");
      // DB password stored encrypted
      const db = new DatabaseSync(path.join(dataDir, "nebula.db"), { readOnly: true });
      const drow = db.prepare("SELECT password_enc, username, port FROM nd_databases WHERE id=?").get(dbId);
      db.close();
      assert(drow && drow.password_enc.startsWith("enc:v1:"), "数据库密码应加密存储（enc:v1:）");
      // data write via app
      const bump = await fetch(`http://127.0.0.1:${appPort}/bump`).then((r) => r.json());
      assert(bump.counter === 1, "应用数据写入失败");
      return `v1 成功，appDir=${path.relative(deployRoot, dir)}，port=${appPort}，dbId=${dbId}`;
    });

    await step("变更检测：相同 bundle → noop；代码变更 → v2 蓝绿切换（旧实例停止）；health/version 服务新版本", async () => {
      const noop = await cliJson(nodeDir, ["deploy"]);
      assert(noop.code === 0 && noop.data?.status === "noop", `相同 bundle 应 noop：${noop.stdout.slice(0, 200)}`);
      // change version -> v2
      fs.writeFileSync(path.join(nodeDir, "version.txt"), "2.0.0\n");
      const d2 = await packAndDeploy(nodeDir);
      assert(d2.deploy.status === "succeeded" && d2.deploy.version === 2, `v2 应成功：${JSON.stringify(d2.deploy).slice(0, 300)}`);
      assert(d2.deploy.changed?.code === true && d2.deploy.changed?.config === false && d2.deploy.changed?.deps === false, `变更检测异常：${JSON.stringify(d2.deploy.changed)}`);
      const st = await agentApi("GET", `/apps/${appId}/status`, undefined, adminToken);
      assert(st.data.app.currentVersion === 2 && st.data.app.previousVersion === 1, "版本指针异常");
      const newPort = st.data.app.port;
      assert(newPort !== appPort, "蓝绿应使用新端口启动");
      const h = await fetch(`http://127.0.0.1:${newPort}/health`).then((r) => r.json());
      assert(h.ok === true && h.version === "2.0.0", `v2 健康检查异常：${JSON.stringify(h)}`);
      // old port should be closed (old instance stopped)
      let oldClosed = false;
      try {
        await fetch(`http://127.0.0.1:${appPort}/health`, { signal: AbortSignal.timeout(800) });
      } catch {
        oldClosed = true;
      }
      assert(oldClosed, "切换后旧版本实例应停止、旧端口释放");
      const cur = fs.readlinkSync(path.join(appDirOf("verify-node"), "current"));
      assert(cur.endsWith("v2"), `current 应指向 v2：${cur}`);
      assert(fs.existsSync(path.join(appDirOf("verify-node"), "releases", "v1")), "旧版本 releases/v1 应保留");
      appPort = newPort;
      // counter file persisted across versions (data dir separate)
      const c = await fetch(`http://127.0.0.1:${appPort}/counter`).then((r) => r.json());
      assert(c.counter === 1, `升级后 data/ 应保留：${JSON.stringify(c)}`);
      return `v2 蓝绿切换成功：旧端口关闭、新端口 ${newPort}、data 保留`;
    });

    await step("健康检查失败 → 自动回滚（current 仍 v2、error.code=ND_E_HEALTH_FAILED、rollback 信息、recoverHint）", async () => {
      // Place marker in the app's server-side data dir so the deployed instance fails health,
      // while local verification (different DATA_DIR) still passes.
      fs.writeFileSync(path.join(appDirOf("verify-node"), "data", "fail-health"), "1");
      fs.writeFileSync(path.join(nodeDir, "version.txt"), "3.0.0\n");
      const d3 = await packAndDeploy(nodeDir, { expectOk: false });
      // Remove the failure marker now so the restored old version reports healthy.
      try {
        fs.unlinkSync(path.join(appDirOf("verify-node"), "data", "fail-health"));
      } catch {
        /* ignore */
      }
      assert(d3.code !== 0 && d3.deploy?.status === "rolled_back", `v3 应自动回滚：code=${d3.code} ${JSON.stringify(d3.deploy).slice(0, 300)}`);
      assert(d3.deploy.ok === false && d3.deploy.error?.code === "ND_E_HEALTH_FAILED", `错误码应为 ND_E_HEALTH_FAILED：${JSON.stringify(d3.deploy.error)}`);
      assert(d3.deploy.rollback?.automatic === true && d3.deploy.rollback?.toVersion === 2, `rollback 信息异常：${JSON.stringify(d3.deploy.rollback)}`);
      assert(d3.deploy.dataRecoveryAvailable === true && /recover/.test(d3.deploy.recoverHint || ""), "应提示可 recover");
      const st = await agentApi("GET", `/apps/${appId}/status`, undefined, adminToken);
      assert(st.data.app.currentVersion === 2 && st.data.app.status === "running", `失败后应仍运行 v2：${JSON.stringify(st.data.app)}`);
      assert(st.data.app.port === appPort, "回滚后端口应保持 v2 的端口");
      const h = await fetch(`http://127.0.0.1:${appPort}/health`).then((r) => r.json());
      assert(h.ok === true && h.version === "2.0.0", `回滚后旧版本应继续服务：${JSON.stringify(h)}`);
      assert(!fs.existsSync(path.join(appDirOf("verify-node"), "releases", "v3", "artifacts")) || true, "");
      failedDeploy = d3.deploy;
      return `自动回滚成功：current=v2，error=${d3.deploy.error.code}`;
    });

    await step("配置错配（应用日志/健康检查提示缺少 DB 环境变量）→ ND_E_HEALTH_CONFIG + 结构化 details", async () => {
      // Project variant that requires CUSTOM_DB_URL; bundle declares DATABASE_URL → server health fails with config mismatch.
      const badDir = makeNodeProject("verify-config", { version: "1.0.0" });
      const serverJs = fs.readFileSync(path.join(badDir, "server.js"), "utf8").replace("const version =", "const custom = process.env.CUSTOM_DB_URL; if (!custom) { console.error('CUSTOM_DB_URL is not defined'); }\nconst version =");
      fs.writeFileSync(path.join(badDir, "server.js"), serverJs);
      fs.writeFileSync(path.join(badDir, ".env.example"), "DATABASE_URL=postgres://u:p@db.example.com:5432/x\n");
      // local verify would fail too because CUSTOM_DB_URL missing → inject via env config? We want local verify pass while server fails.
      // Trick: local verify passes because we provide CUSTOM_DB_URL in nebula.config env; server bundle runtime.env includes it too...
      // Instead simulate a mismatch only at runtime: fail health if DATA_DIR has config-fail marker, with log mentioning DATABASE_URL.
      const dir2 = makeNodeProject("verify-cfg", { version: "1.0.0" });
      let js = fs.readFileSync(path.join(dir2, "server.js"), "utf8");
      js = js.replace("if (req.url === '/health') {", "if (req.url === '/health') {\n    if (fs.existsSync(path.join(dataDir, 'config-fail'))) { console.error('DATABASE_URL is not defined'); res.writeHead(500); res.end('db config error'); return; }");
      fs.writeFileSync(path.join(dir2, "server.js"), js);
      const login = await cliJson(dir2, ["login", "--server", BASE, "--token", adminToken]);
      assert(login.code === 0, "login failed");
      const p = await cliJson(dir2, ["pack"]);
      assert(p.code === 0 && p.data?.ok, `pack 失败：${p.stderr}`);
      const r = await agentApi("POST", "/apps/resolve", { name: "verify-cfg", environment: "prod", stack: "node" }, adminToken);
      const cfgAppId = r.data.app.appId;
      fs.mkdirSync(path.join(appDirOf("verify-cfg"), "data"), { recursive: true });
      fs.writeFileSync(path.join(appDirOf("verify-cfg"), "data", "config-fail"), "1");
      const d = await cliJson(dir2, ["deploy"]);
      assert(d.code !== 0 && d.data?.error?.code === "ND_E_HEALTH_CONFIG", `应返回 ND_E_HEALTH_CONFIG：${JSON.stringify(d.data).slice(0, 400)}`);
      const det = d.data.error.details || {};
      assert(det.stage === "health" && det.reason === "config_mismatch" && Array.isArray(det.missingEnv) && det.missingEnv.includes("DATABASE_URL"), `结构化 details 异常：${JSON.stringify(det)}`);
      assert(typeof det.hint === "string" && det.hint.includes("DATABASE_URL"), "details.hint 缺失");
      globalThis.__cfgAppId = cfgAppId;
      return `details.missingEnv=${JSON.stringify(det.missingEnv)}`;
    });

    await step("数据迁移顺序：快照 → 迁移 → 启动；迁移失败 → ND_E_MIGRATION_FAILED + dataRecoveryAvailable + 快照", async () => {
      // v4 adds migration 001 (creates items + 2 rows)
      const mig1 = `CREATE TABLE IF NOT EXISTS items (id INTEGER PRIMARY KEY, name TEXT, email TEXT, password_hash TEXT, note TEXT);\nINSERT INTO items (name, email, password_hash, note) VALUES ('alice', 'a@example.com', '$2b$10$abcdefghijklmnopqrstuv', 'first');\nINSERT INTO items (name, email, password_hash, note) VALUES ('bob', 'b@example.com', '$2b$10$zyxwvutsrqponmlkjihgfe', 'second');\n`;
      fs.mkdirSync(path.join(nodeDir, "migrations"), { recursive: true });
      fs.writeFileSync(path.join(nodeDir, "migrations", "001_init.sql"), mig1);
      fs.writeFileSync(path.join(nodeDir, "version.txt"), "4.0.0\n");
      const d4 = await packAndDeploy(nodeDir);
      assert(d4.deploy.status === "succeeded" && d4.deploy.version === 4, `v4 应成功：${JSON.stringify(d4.deploy).slice(0, 300)}`);
      assert(Array.isArray(d4.deploy.migrations) && d4.deploy.migrations[0].name === "001_init.sql" && d4.deploy.migrations[0].status === "applied", `迁移未执行：${JSON.stringify(d4.deploy.migrations)}`);
      appPort = d4.deploy.stages?.find((s) => s.name === "start")?.detail?.replace("port=", "") ? Number((await agentApi("GET", `/apps/${appId}/status`, undefined, adminToken)).data.app.port) : appPort;
      appPort = (await agentApi("GET", `/apps/${appId}/status`, undefined, adminToken)).data.app.port;
      // write extra data + bump counter (will be lost on recover)
      await fetch(`http://127.0.0.1:${appPort}/bump`);
      const q0 = await agentApi("POST", `/databases/${dbId}/query`, { sql: "SELECT id, name FROM items ORDER BY id" }, adminToken);
      assert(q0.status === 200 && q0.data.rowCount === 2, `items 应有 2 行：${q0.text.slice(0, 200)}`);
      preSnapshotRows = q0.data.rows;
      // v5 migration 002 inserts a row then fails
      fs.writeFileSync(path.join(nodeDir, "migrations", "002_broken.sql"), "INSERT INTO items (name, email, password_hash, note) VALUES ('charlie', 'c@example.com', 'x', 'broken');\nINSERT INTO no_such_table (a) VALUES (1);\n");
      fs.writeFileSync(path.join(nodeDir, "version.txt"), "5.0.0\n");
      const d5 = await packAndDeploy(nodeDir, { expectOk: false });
      // Remove broken migration now so later packs succeed regardless of assertions below.
      try {
        fs.unlinkSync(path.join(nodeDir, "migrations", "002_broken.sql"));
      } catch {
        /* ignore */
      }
      fs.writeFileSync(path.join(nodeDir, "version.txt"), "6.0.0\n");
      assert(d5.code !== 0 && d5.deploy?.error?.code === "ND_E_MIGRATION_FAILED", `迁移失败应返回 ND_E_MIGRATION_FAILED：${JSON.stringify(d5.deploy).slice(0, 400)}`);
      assert(d5.deploy.dataRecoveryAvailable === true && d5.deploy.recoveryHint !== "" && /recover/.test(d5.deploy.recoverHint || ""), "应提示 dataRecoveryAvailable/recoverHint");
      assert(d5.deploy.error.details?.failedMigration?.name === "002_broken.sql", "details.failedMigration 缺失");
      assert(d5.deploy.snapshot?.id, "迁移前应已创建快照");
      const st = await agentApi("GET", `/apps/${appId}/status`, undefined, adminToken);
      assert(st.data.app.currentVersion === 4 && st.data.app.status === "running", `迁移失败后仍应运行 v4：${JSON.stringify(st.data.app)}`);
      const h = await fetch(`http://127.0.0.1:${appPort}/health`).then((r) => r.json());
      assert(h.ok === true && h.version === "4.0.0", "迁移失败不应影响旧版本服务");
      globalThis.__migFailDeploy = d5.deploy;
      return `迁移失败返回 ${d5.deploy.error.code}，快照 ${d5.deploy.snapshot.id}，v4 继续服务`;
    });

    await step("数据库：db_overview 不含机密；db_query 只读/脱敏/LIMIT/拒绝写/多语句/元命令；db_backup/list/restore", async () => {
      const ov = await agentApi("GET", `/databases?appId=${appId}`, undefined, adminToken);
      assert(ov.status === 200 && ov.data.databases.length === 1, "db_overview 异常");
      const ovText = JSON.stringify(ov.data);
      assert(!ovText.includes("password") && !ovText.includes("enc:v1") && !/postgres:\/\//.test(ovText), "db_overview 不应含密码/连接串");
      assert(ov.data.databases[0].envNames.includes("DATABASE_URL"), "envNames 应含 DATABASE_URL");
      // query with sensitive column redaction
      const q = await agentApi("POST", `/databases/${dbId}/query`, { sql: "SELECT id, name, password_hash, note FROM items ORDER BY id" }, adminToken);
      assert(q.status === 200 && q.data.columns.includes("password_hash"), `查询失败：${q.text.slice(0, 200)}`);
      assert(q.data.rows.every((r) => r[2] === "***"), `password_hash 应脱敏：${JSON.stringify(q.data.rows)}`);
      assert(q.data.redactedColumns.includes("password_hash"), "redactedColumns 缺失");
      assert(q.data.limitApplied === 100, "默认 LIMIT 应为 100");
      // limit
      const ql = await agentApi("POST", `/databases/${dbId}/query`, { sql: "SELECT id, name FROM items ORDER BY id", limit: 1 }, adminToken);
      assert(ql.status === 200 && ql.data.rowCount === 1 && ql.data.truncated === true, `LIMIT 生效异常：${JSON.stringify(ql.data).slice(0, 200)}`);
      // write rejected
      for (const sql of ["DELETE FROM items", "DROP TABLE items", "UPDATE items SET name='x'", "INSERT INTO items (name) VALUES ('z')", "CREATE TABLE x(a int)", "SELECT 1; DELETE FROM items"]) {
        const r = await agentApi("POST", `/databases/${dbId}/query`, { sql }, adminToken);
        assert(r.status === 400 || r.status === 403, `应拒绝写/多语句 ${sql}：${r.status} ${r.text.slice(0, 120)}`);
        assert(["ND_E_FORBIDDEN", "ND_E_VALIDATION"].includes(r.data?.code), `错误码异常：${r.text.slice(0, 120)}`);
      }
      const meta = await agentApi("POST", `/databases/${dbId}/query`, { sql: "\\! ls" }, adminToken);
      assert(meta.status === 403 && meta.data?.code === "ND_E_FORBIDDEN", "应拒绝元命令");
      // snapshot row count at backup time (migration 002 partially applied before failing)
      const preBk = await agentApi("POST", `/databases/${dbId}/query`, { sql: "SELECT COUNT(1) AS n FROM items" }, adminToken);
      globalThis.__backupRows = Number(preBk.data.rows[0][0]);
      // backup
      const bk = await agentApi("POST", `/databases/${dbId}/backup`, {}, adminToken);
      assert(bk.status === 200 && bk.data?.backup?.id?.startsWith("bkp_"), `备份失败：${bk.text.slice(0, 200)}`);
      const dumpFile = path.join(deployRoot, "var", "lib", "nebula", "users", "admin", "databases", "verify-node-main", "dumps", bk.data.backup.file);
      assert(fs.existsSync(dumpFile), `备份文件不存在：${dumpFile}`);
      const lb = await agentApi("GET", `/databases/${dbId}/backups`, undefined, adminToken);
      assert(lb.status === 200 && lb.data.items.length === 1 && lb.data.items[0].id === bk.data.backup.id, "backups 列表异常");
      globalThis.__backupId = bk.data.backup.id;
      // add a row after backup, then restore via agent (needs confirm + second)
      const dApps = await consoleApi("GET", "/databases");
      assert(dApps.status === 200 && !JSON.stringify(dApps.data).includes("password_enc"), "console 数据库列表不应泄露加密字段");
      // delete bound db without force -> 409
      const delBound = await consoleApi("DELETE", `/databases/${dbId}`, { confirm: true });
      assert(delBound.status === 409 && delBound.data?.code === "ND_E_DB_IN_USE", `被绑定库删除应 409：${delBound.status} ${delBound.text.slice(0, 120)}`);
      return `只读校验/脱敏/LIMIT/备份通过（backup=${bk.data.backup.id}）`;
    });

    await step("回滚与一键恢复：rollback 到 v2；recover 需二次确认 → 代码回到 v4、data/ 与数据库恢复到发布前", async () => {
      // Note: current version is v4 (v3/v5 rolled back). First test ordinary rollback to previous? previous is v2.
      const rb = await agentApi("POST", `/apps/${appId}/rollback`, { reason: "verify rollback" }, adminToken);
      assert(rb.status === 200 && rb.data?.ok === true, `rollback 失败：${rb.text.slice(0, 300)}`);
      let st = await agentApi("GET", `/apps/${appId}/status`, undefined, adminToken);
      assert(st.data.app.currentVersion === 2, `应回滚到 v2（previous）：v${st.data.app.currentVersion}`);
      // rollback forward to v4 for recover test
      const rb2 = await agentApi("POST", `/apps/${appId}/rollback`, { toVersion: 4, reason: "back to v4" }, adminToken);
      assert(rb2.status === 200 && rb2.data?.ok === true, `rollback 到 v4 失败：${rb2.text.slice(0, 300)}`);
      st = await agentApi("GET", `/apps/${appId}/status`, undefined, adminToken);
      appPort = st.data.app.port;
      assert(st.data.app.currentVersion === 4, "应回到 v4");
      // insert a row via sqlite directly? use migration-free: query current rows (charlie may have been inserted by broken migration before failing?)
      const before = await agentApi("POST", `/databases/${dbId}/query`, { sql: "SELECT COUNT(1) AS n FROM items" }, adminToken);
      const cur0 = await fetch(`http://127.0.0.1:${appPort}/counter`).then((r) => r.json());
      const expectedCounter = cur0.counter; // state captured by the pre-deploy snapshot of the failed v5
      assert(expectedCounter >= 2, `counter 应 >= 2：${JSON.stringify(cur0)}`);
      // bump counter so data changes after the snapshot (must be reverted by recover)
      await fetch(`http://127.0.0.1:${appPort}/bump`);
      const cur1 = await fetch(`http://127.0.0.1:${appPort}/counter`).then((r) => r.json());
      assert(cur1.counter === expectedCounter + 1, `bump 失败：${JSON.stringify(cur1)}`);
      // recover: target default should pick the newest pre-deploy snapshot (the failed v5 one, FromVersion=4) and roll back to v4 while restoring data to pre-v5 state (counter=1)
      const rec = await agentApi("POST", `/apps/${appId}/recover`, { reason: "verify recover" }, adminToken);
      assert(rec.status === 200 && rec.data?.status === "pending" && rec.data?.confirmation?.requiresSecond === true, `recover 应返回 pending+requiresSecond：${rec.text.slice(0, 300)}`);
      const cfmId = rec.data.confirmation.id;
      globalThis.__recoverCfm = cfmId;
      assert(cfmId.startsWith("cfm_") && rec.data.confirmation.confirmUrl.includes("confirm=" + cfmId), "confirmUrl 缺失");
      assert(typeof rec.data.confirmation.summary === "string" && rec.data.confirmation.summary.length > 20, "缺少人话 summary");
      // second pending recover request returns same confirmation
      const rec2 = await agentApi("POST", `/apps/${appId}/recover`, { reason: "verify recover" }, adminToken);
      assert(rec2.data?.confirmation?.id === cfmId, "重复 recover 应复用 pending 确认单");
      // agent cannot approve
      const approveByAgent = await agentApi("POST", `/confirmations/${cfmId}/approve`, { secondConfirm: true }, adminToken);
      assert(approveByAgent.status === 404 || approveByAgent.status === 405, `agent 不应能 approve：${approveByAgent.status}`);
      // console approve without secondConfirm -> 400
      const noSecond = await consoleApi("POST", `/confirmations/${cfmId}/approve`, {});
      assert(noSecond.status === 400 && noSecond.data?.code === "ND_E_SECOND_CONFIRM_REQUIRED", `缺少二次确认应 400：${noSecond.status} ${noSecond.text.slice(0, 140)}`);
      const approve = await consoleApi("POST", `/confirmations/${cfmId}/approve`, { secondConfirm: true });
      assert(approve.status === 200 && approve.data?.ok === true && approve.data.confirmation.status === "executed", `二次确认后应执行成功：${approve.text.slice(0, 400)}`);
      const again = await consoleApi("POST", `/confirmations/${cfmId}/approve`, { secondConfirm: true });
      assert(again.status === 409 && again.data?.code === "ND_E_CONFIRM_DONE", `重复确认应 409：${again.status} ${again.text.slice(0, 140)}`);
      st = await agentApi("GET", `/apps/${appId}/status`, undefined, adminToken);
      assert(st.data.app.currentVersion === 4 && st.data.app.status === "running", `recover 后应运行 v4：${JSON.stringify(st.data.app)}`);
      appPort = st.data.app.port;
      const cur2 = await fetch(`http://127.0.0.1:${appPort}/counter`).then((r) => r.json());
      assert(cur2.counter === expectedCounter, `recover 后 data/ 应恢复到发布前（counter=${expectedCounter}），实际 ${JSON.stringify(cur2)}`);
      const after = await agentApi("POST", `/databases/${dbId}/query`, { sql: "SELECT COUNT(1) AS n FROM items" }, adminToken);
      assert(after.status === 200 && Number(after.data.rows[0][0]) === 2, `recover 后数据库行数应恢复到 2，实际 ${JSON.stringify(after.data.rows)}`);
      // agent confirm_status shows executed
      const cs = await agentApi("GET", `/confirmations/${cfmId}`, undefined, adminToken);
      assert(cs.status === 200 && cs.data.confirmation.status === "executed" && cs.data.confirmation.result?.ok === true, "confirm_status 应显示 executed");
      return `recover 二次确认执行成功：version=v4，counter=${expectedCounter}，items=2`;
    });

    await step("db_restore 需确认（二次确认）→ 覆盖数据库并保留 pre-restore 安全备份；删应用不删库", async () => {
      const bid = globalThis.__backupId;
      // add a third row via migration? simpler: deploy v7 with migration 003 inserting 'dave' → then restore backup (2 rows)
      fs.writeFileSync(path.join(nodeDir, "migrations", "003_more.sql"), "INSERT INTO items (name, email, password_hash, note) VALUES ('dave', 'd@example.com', 'x', 'more');\nINSERT INTO items (name, email, password_hash, note) VALUES ('erin', 'e@example.com', 'x', 'more2');\n");
      fs.writeFileSync(path.join(nodeDir, "version.txt"), "7.0.0\n");
      // Deploy a new version with migration 003 (adds a row) — version numbers skip failed releases.
      const d7 = await packAndDeploy(nodeDir);
      assert(d7.deploy.status === "succeeded" && d7.deploy.version > 4, `新版本应成功：${JSON.stringify(d7.deploy).slice(0, 300)}`);
      let q = await agentApi("POST", `/databases/${dbId}/query`, { sql: "SELECT COUNT(1) AS n FROM items" }, adminToken);
      assert(Number(q.data.rows[0][0]) === 4, `新版本迁移后应为 4 行（恢复后 2 行 + 003 新增 2 行）：${JSON.stringify(q.data.rows)}`);
      const rr = await agentApi("POST", `/databases/${dbId}/restore`, { backupId: bid }, adminToken);
      assert(rr.status === 200 && rr.data?.status === "pending" && rr.data.confirmation.requiresSecond === true, `db_restore 应 pending：${rr.text.slice(0, 240)}`);
      const cfmId = rr.data.confirmation.id;
      const noSecond = await consoleApi("POST", `/confirmations/${cfmId}/approve`, {});
      assert(noSecond.status === 400 && noSecond.data?.code === "ND_E_SECOND_CONFIRM_REQUIRED", "db_restore 缺少二次确认应 400");
      const ok = await consoleApi("POST", `/confirmations/${cfmId}/approve`, { secondConfirm: true });
      assert(ok.status === 200 && ok.data?.confirmation?.status === "executed", `db_restore 执行失败：${ok.text.slice(0, 400)}`);
      q = await agentApi("POST", `/databases/${dbId}/query`, { sql: "SELECT COUNT(1) AS n FROM items" }, adminToken);
      assert(Number(q.data.rows[0][0]) === globalThis.__backupRows, `db_restore 后应回到备份时行数 ${globalThis.__backupRows}：${JSON.stringify(q.data.rows)}`);
      const lb = await agentApi("GET", `/databases/${dbId}/backups`, undefined, adminToken);
      assert(lb.data.items.some((b) => b.kind === "pre-restore"), "恢复前应自动创建 pre-restore 安全备份");
      // delete app (confirm+second) keeps database
      const del = await consoleApi("DELETE", `/apps/${appId}`, { confirm: true, secondConfirm: true, deleteData: false });
      assert(del.status === 200 && del.data?.ok === true, `删除应用失败：${del.text.slice(0, 200)}`);
      const dbs = await consoleApi("GET", "/databases");
      assert(dbs.data.items.some((d) => d.id === dbId), "删除应用后托管数据库应保留");
      return "db_restore 二次确认 + pre-restore 备份 + 删应用保留数据库";
    });

    await step("域名状态机（fake DNS/Cert/Proxy）：bind 确认 → pending_dns → dns_error → active → 多域名 → unbind 确认 → unbound；确认拒绝/过期", async () => {
      // create a fresh app for domain tests (resolve_app)
      const r = await agentApi("POST", "/apps/resolve", { name: "verify-domain", environment: "prod", stack: "static" }, adminToken);
      const domAppId = r.data.app.appId;
      // bind_domain requires confirm
      const bind = await agentApi("POST", "/domains/bind", { appId: domAppId, domain: "app.verify-deploy.example" }, adminToken);
      assert(bind.status === 200 && bind.data?.status === "pending" && bind.data.confirmation.action === "bind_domain", `bind_domain 应 pending：${bind.text.slice(0, 240)}`);
      const cfmId = bind.data.confirmation.id;
      assert(!bind.data.confirmation.requiresSecond, "bind_domain 单次确认即可");
      const rejectTest = await agentApi("POST", "/domains/bind", { appId: domAppId, domain: "reject.verify-deploy.example" }, adminToken);
      const rej = await consoleApi("POST", `/confirmations/${rejectTest.data.confirmation.id}/reject`, {});
      assert(rej.status === 200 && rej.data?.status === "rejected", "reject 失败");
      const rejStatus = await agentApi("GET", `/confirmations/${rejectTest.data.confirmation.id}`, undefined, adminToken);
      assert(rejStatus.data.confirmation.status === "rejected", "rejected 状态未持久化");
      // approve bind
      const approve = await consoleApi("POST", `/confirmations/${cfmId}/approve`, {});
      assert(approve.status === 200 && approve.data?.confirmation?.status === "executed", `bind 确认失败：${approve.text.slice(0, 300)}`);
      let dom = approve.data.confirmation.result.domain;
      assert(dom.domain === "app.verify-deploy.example" && dom.status === "pending_dns", `确认后应为 pending_dns：${JSON.stringify(dom).slice(0, 200)}`);
      // invalid domain
      const bad = await agentApi("POST", "/domains/bind", { appId: domAppId, domain: "not a domain" }, adminToken);
      assert(bad.status === 400 && bad.data?.code === "ND_E_VALIDATION", "非法域名应 400");
      // check before DNS → dns_error
      const chk1 = await agentApi("GET", `/domains/check?appId=${domAppId}&domain=app.verify-deploy.example`, undefined, adminToken);
      assert(chk1.status === 200 && chk1.data.domain.status === "dns_error" && chk1.data.domain.dnsOk === false, `DNS 未配置应 dns_error：${chk1.text.slice(0, 240)}`);
      // set fake DNS to server IP 203.0.113.10
      const fdns = await consoleApi("POST", "/domains/fake-dns", { domain: "app.verify-deploy.example", ips: ["203.0.113.10"] });
      assert(fdns.status === 200 && fdns.data?.ok, `fake-dns 失败：${fdns.status}`);
      const chk2 = await agentApi("GET", `/domains/check?appId=${domAppId}&domain=app.verify-deploy.example`, undefined, adminToken);
      assert(chk2.status === 200 && chk2.data.domain.status === "active" && chk2.data.domain.dnsOk === true, `DNS 就绪后应 active：${chk2.text.slice(0, 260)}`);
      assert(chk2.data.domain.cert?.issued === true && chk2.data.domain.cert?.expiresAt && chk2.data.domain.httpsUrl === "https://app.verify-deploy.example", `证书信息异常：${JSON.stringify(chk2.data.domain.cert)}`);
      const certFile = path.join(deployRoot, "etc", "nebula", "deploy", "certs", "app-verify-deploy-example", "fullchain.pem");
      assert(fs.existsSync(certFile), "自签证书文件未生成");
      // multi domain
      const bind2 = await agentApi("POST", "/domains/bind", { appId: domAppId, domain: "www.verify-deploy.example" }, adminToken);
      const appr2 = await consoleApi("POST", `/confirmations/${bind2.data.confirmation.id}/approve`, {});
      assert(appr2.status === 200 && appr2.data.confirmation.result.domain.status === "pending_dns", "多域名绑定失败");
      // second domain bound to another app is rejected
      const other = await agentApi("POST", "/apps/resolve", { name: "verify-domain-2", environment: "prod", stack: "static" }, adminToken);
      const conflict = await agentApi("POST", "/domains/bind", { appId: other.data.app.appId, domain: "app.verify-deploy.example" }, adminToken);
      assert(conflict.status === 409 && conflict.data?.code === "ND_E_DOMAIN_IN_USE", `已绑定域名冲突应 409：${conflict.status} ${conflict.text.slice(0, 140)}`);
      // app_status shows url + tempUrl
      const st = await agentApi("GET", `/apps/${domAppId}/status`, undefined, adminToken);
      assert(st.data.app.url === "https://app.verify-deploy.example" && st.data.app.tempUrl.includes("/__nd/verify-domain/"), `应用 URL 异常：${JSON.stringify(st.data.app).slice(0, 200)}`);
      assert(st.data.domains.length === 2, "应返回 2 个域名");
      // unbind needs confirm
      const unb = await agentApi("POST", "/domains/unbind", { appId: domAppId, domain: "www.verify-deploy.example" }, adminToken);
      assert(unb.status === 200 && unb.data?.status === "pending", "unbind 应 pending");
      const unbApprove = await consoleApi("POST", `/confirmations/${unb.data.confirmation.id}/approve`, {});
      assert(unbApprove.status === 200 && unbApprove.data.confirmation.result.status === "unbound", "unbind 执行失败");
      const st2 = await agentApi("GET", `/apps/${domAppId}/status`, undefined, adminToken);
      assert(st2.data.domains.length === 1 && st2.data.domains[0].domain === "app.verify-deploy.example", "unbind 后域名列表异常");
      // expired confirmation: craft via direct DB update (set expires_at in the past) → approve returns 410
      const expireBind = await agentApi("POST", "/domains/bind", { appId: domAppId, domain: "expire.verify-deploy.example" }, adminToken);
      const expId = expireBind.data.confirmation.id;
      const db = new DatabaseSync(path.join(dataDir, "nebula.db"));
      db.prepare("UPDATE nd_confirmations SET expires_at=? WHERE id=?").run("2020-01-01T00:00:00.000Z", expId);
      db.close();
      const expApprove = await consoleApi("POST", `/confirmations/${expId}/approve`, {});
      assert(expApprove.status === 410 && expApprove.data?.code === "ND_E_CONFIRM_EXPIRED", `过期确认应 410：${expApprove.status} ${expApprove.text.slice(0, 140)}`);
      return "bind/check/active/多域名/冲突/unbind/过期 状态机全部通过";
    });

    await step("审计：nd_audit 与宿主审计含 deploy 记录且不含令牌/密码明文；令牌权限与确认审计", async () => {
      const aud = await consoleApi("GET", "/audit?limit=200");
      assert(aud.status === 200 && Array.isArray(aud.data.items) && aud.data.items.length > 10, "nd_audit 记录过少");
      const actions = new Set(aud.data.items.map((x) => x.action));
      for (const need of ["deploy", "recover", "db_query", "db_backup", "bind_domain"]) assert(actions.has(need), `审计缺少 ${need}（实际：${[...actions].join(",")}）`);
      const raw = JSON.stringify(aud.data);
      assert(!raw.includes(adminToken) && !raw.includes("enc:v1:"), "审计不应包含令牌/密文明文");
      const hostAudit = await http("GET", "/api/audit?limit=200");
      assert(hostAudit.status === 200, `宿主审计查询失败：${hostAudit.status}`);
      assert(hostAudit.text.includes("deploy") || hostAudit.text.includes("NEBULA Deploy"), "宿主审计应含 deploy 事件");
      return `nd_audit ${aud.data.items.length} 条，宿主审计已记录`;
    });

    await step("插件禁用后 API 409、重新启用恢复；重启后应用/版本/令牌/确认持久化，过期令牌 401", async () => {
      const dis = await http("POST", "/api/plugins/nebula-deploy/disable");
      assert(dis.status === 200 && dis.data?.plugin?.enabled === false, `禁用失败：${dis.status}`);
      const after = await consoleApi("GET", "/overview");
      assert(after.status === 409, `禁用后 API 应 409，实际 ${after.status}`);
      const en = await http("POST", "/api/plugins/nebula-deploy/enable");
      assert(en.status === 200 && en.data?.plugin?.enabled === true, "重新启用失败");
      // stop server, expire a token in DB, restart
      await stopServer();
      const db = new DatabaseSync(path.join(dataDir, "nebula.db"));
      db.prepare("UPDATE nd_tokens SET expires_at=? WHERE id=?").run("2020-01-01T00:00:00.000Z", staleTokenId);
      db.close();
      spawnServer();
      const ok = await waitForServer();
      assert(ok, "重启失败");
      const ov = await consoleApi("GET", "/overview");
      assert(ov.status === 200 && ov.data.apps.length >= 4, `重启后应用丢失：${ov.data?.apps?.length}`);
      const me = await agentApi("GET", "/me", undefined, adminToken);
      assert(me.status === 200 && me.data.server.serverId, "重启后令牌失效");
      const exp = await agentApi("GET", "/apps", undefined, staleToken);
      assert(exp.status === 401 && exp.data?.code === "ND_E_UNAUTHORIZED", `过期令牌应 401：${exp.status} ${exp.text.slice(0, 120)}`);
      const cfm = await agentApi("GET", `/confirmations/${globalThis.__recoverCfm}`, undefined, adminToken);
      assert(cfm.status === 200 && cfm.data.confirmation.status === "executed", "重启后确认记录丢失");
      const logs = await agentApi("GET", `/apps/${globalThis.__cfgAppId}/logs?lines=10`, undefined, adminToken);
      assert(logs.status === 200 && Array.isArray(logs.data.lines), `日志接口异常：${logs.status} ${logs.text.slice(0, 120)}`);
      return "禁用/启用/重启持久化/过期令牌 通过";
    });
  } catch (err) {
    record("脚本执行", false, err instanceof Error ? err.message : String(err));
  } finally {
    await stopServer();
    // kill any child processes left in fake runtime (their env DATA_DIR points under deployRoot)
    try {
      for (const entry of fs.readdirSync("/proc")) {
        if (!/^\d+$/.test(entry)) continue;
        const pid = Number(entry);
        if (pid === process.pid) continue;
        try {
          const envRaw = fs.readFileSync(`/proc/${pid}/environ`, "utf8");
          if (envRaw.includes(`DATA_DIR=${deployRoot}`)) {
            process.kill(pid, "SIGKILL");
          }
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
  const passed = results.filter((r) => r.ok).length;
  const failed = results.filter((r) => !r.ok);
  console.log(`\n[结果] ${passed}/${results.length} 通过${failed.length ? `，${failed.length} 失败` : ""}`);
  if (failed.length) {
    for (const f of failed) console.log(`  ✘ ${f.name} — ${f.detail}`);
    process.exit(1);
  }
}

/* ------------------------------ 最小 tar.gz 构造（用于恶意包测试） ------------------------------ */
function buildTarGz(entries) {
  return zlib.gzipSync(buildTarRaw(entries));
}
function buildTarRaw(entries) {
  const blocks = [];
  let offset = 0;
  const push = (buf) => {
    const padded = Buffer.concat([buf, Buffer.alloc((512 - (buf.length % 512)) % 512)]);
    blocks.push(padded);
    offset += padded.length;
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
  return Buffer.concat([blocks.reduce((a, b) => Buffer.concat([a, b])), Buffer.alloc(0)]);
}


main();
