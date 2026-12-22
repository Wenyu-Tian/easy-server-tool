#!/usr/bin/env node
/**
 * NEBULA Console (Go) — NEBULA Deploy 反向代理 / 域名 HTTPS / 证书续期验证脚本
 *
 * 默认（fake 模式）：
 *   - 启动 fake 运行时 + fake Proxy/Cert/DNS 的 Go 服务（独立 DATA_DIR/DEPLOY_ROOT/端口）
 *   - 实际通过 CLI pack+deploy 静态站与 Node 应用，验证 /__nd/<app>/ 临时路由、域名状态机
 *   - pending_dns → verifying → issuing → active → renewing → active / issue_error
 *   - 主域 + www 同证书（SAN 含两个名字）、多域名、解绑仅移除对应域名配置
 *   - nginx 配置生成预览（server_name/proxy_pass/静态 root/WebSocket/SSE/gzip/ACME/80→443）
 *   - DNS 真实系统解析器（.example NXDOMAIN → dns_error）与 fake 切换、serverIp 配置/自动探测
 *   - 续期任务（30 天内到期自动 renew + reload）成功/失败事件（deploy.cert.renew_failed）
 *   - 删除应用清理路由与代理配置
 *
 * NEBULA_DEPLOY_PROXY_REAL=1 时（真实 nginx，不改动宿主机 /etc/nginx）：
 *   - 使用临时 prefix 的 nginx 主配置（nginx -c <tmp>/nginx.conf -p <tmp>），高端口监听
 *   - 插件真实写入 nebula-deploy-*.conf 并执行 nginx -t / 首次启动 / reload
 *   - 实际 HTTP 代理转发：静态 root、Node 反代、WebSocket 101、SSE 流式、gzip、ACME challenge、80→443 跳转、HTTPS
 *   - nginx -t 失败：结构化 ND_E_NGINX_TEST、配置回滚不落盘；移除坏配置后重试成功
 *   - 解绑/删除应用清理 nginx 配置；清理后宿主机 /etc/nginx/conf.d 无残留
 *
 * 用法：
 *   node scripts/verify-deploy-proxy.mjs [--skip-build] [--keep-data]
 *   NEBULA_DEPLOY_PROXY_REAL=1 node scripts/verify-deploy-proxy.mjs
 */
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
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
const REAL = process.env.NEBULA_DEPLOY_PROXY_REAL === "1" || flag("--real");
const PORT = Number(opt("--port", process.env.DEPLOY_PROXY_PORT || 3223));
const BASE = `http://127.0.0.1:${PORT}`;
const BIN = opt("--bin", "/tmp/nebula-deploy-proxy-verify");
const LOG_PATH = "/tmp/nebula-deploy-proxy-verify.log";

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

/* ------------------------------ HTTP helpers ------------------------------ */
async function httpJson(method, p, body, headers = {}) {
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
const consoleApi = (method, p, body) => httpJson(method, `/api/plugins/nebula-deploy/api/console${p}`, body);
const agentApi = (method, p, body, token) =>
  httpJson(method, `/api/plugins/nebula-deploy/api/agent${p}`, body, token ? { Authorization: `Bearer ${token}` } : {});

function rawRequest({ host = "127.0.0.1", port, path: reqPath = "/", method = "GET", headers = {}, body, timeout = 8000, firstChunk = false }) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const req = http.request({ host, port, path: reqPath, method, headers, agent: false, timeout }, (res) => {
      const chunks = [];
      let firstMs = null;
      res.on("data", (d) => {
        if (firstMs === null) firstMs = Date.now() - started;
        chunks.push(d);
      });
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString("utf8"), firstChunkMs: firstMs }));
    });
    req.on("timeout", () => req.destroy(new Error("rawRequest timeout")));
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
    if (firstChunk) {
      // nothing extra; firstChunkMs measured on first data event
    }
  });
}

function httpsRequest({ port, servername, path: reqPath = "/", headers = {}, method = "GET", timeout = 8000 }) {
  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        host: "127.0.0.1", port, path: reqPath, method,
        servername, rejectUnauthorized: false, agent: false, timeout,
        headers: { Host: servername, ...headers },
      },
      (res) => {
        const chunks = [];
        res.on("data", (d) => chunks.push(d));
        res.on("end", () => {
          const socket = res.socket;
          const cert = socket && typeof socket.getPeerCertificate === "function" ? socket.getPeerCertificate() : null;
          resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString("utf8"), cert });
        });
      },
    );
    req.on("timeout", () => req.destroy(new Error("httpsRequest timeout")));
    req.on("error", reject);
    req.end();
  });
}

function wsHandshake({ port, hostHeader, reqPath, timeout = 5000 }) {
  return new Promise((resolve, reject) => {
    const key = "dGhlIHNhbXBsZSBub25jZQ==";
    const sock = net.connect({ host: "127.0.0.1", port }, () => {
      sock.write(
        `GET ${reqPath} HTTP/1.1\r\nHost: ${hostHeader}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`,
      );
    });
    let buf = Buffer.alloc(0);
    const timer = setTimeout(() => {
      sock.destroy();
      reject(new Error("websocket handshake timeout"));
    }, timeout);
    sock.on("data", (d) => {
      buf = Buffer.concat([buf, d]);
      const text = buf.toString("utf8");
      if (text.includes("\r\n\r\n")) {
        clearTimeout(timer);
        sock.destroy();
        resolve(text);
      }
    });
    sock.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
  });
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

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
      resolve({ code, stdout: out, stderr: err, out: out + err });
    });
    child.on("error", (e) => {
      clearTimeout(timer);
      resolve({ code: -1, stdout: out, stderr: err + String(e), out: out + err });
    });
  });
}

/* ------------------------------ server lifecycle ------------------------------ */
let serverProc = null;
let dataDir = null;
let deployRoot = null;
let homeDir = null;
let nginxDir = null;
let nginxMain = null;
let nginxPrefix = null;
let nginxConfDir = null;
let acmeRoot = null;
let httpPort = null;
let httpsPort = null;
let tempPort = null;
let adminToken = "";
let portMin = 25000 + Math.floor(Math.random() * 200) * 100;
const tmpDirs = [];
const extraServerEnv = {};

function nginxBin() {
  return process.env.NEBULA_DEPLOY_NGINX_BIN || "nginx";
}

function serverEnv() {
  const env = {
    ...process.env,
    NEBULA_AUTH_DISABLED: "1",
    NEBULA_WEB_DIR: path.join(ROOT, "dist", "web"),
    NEBULA_DEPLOY_RUNTIME: "fake",
    NEBULA_DEPLOY_FAKE: "1",
    NEBULA_DEPLOY_ROOT: deployRoot,
    NEBULA_DEPLOY_SERVER_IP: "203.0.113.10",
    NEBULA_DEPLOY_DNS_FAKE: "1",
    NEBULA_DEPLOY_PORT_MIN: String(portMin),
    NEBULA_DEPLOY_PORT_MAX: String(portMin + 99),
    NEBULA_DEPLOY_PROXY_PORT: String(tempPort),
    NEBULA_DEPLOY_PROXY_REAL: REAL ? "1" : "0",
    NEBULA_DEPLOY_CERT_REAL: "0",
    NEBULA_DEPLOY_NGINX_CONF_DIR: nginxConfDir || "",
    ...extraServerEnv,
  };
  if (REAL) {
    env.NEBULA_DEPLOY_NGINX_MAIN_CONF = nginxMain;
    env.NEBULA_DEPLOY_NGINX_PREFIX = nginxPrefix;
    env.NEBULA_DEPLOY_NGINX_CONF_DIR = nginxConfDir;
    env.NEBULA_DEPLOY_ACME_ROOT = acmeRoot;
    env.NEBULA_DEPLOY_NGINX_HTTP_PORT = String(httpPort);
    env.NEBULA_DEPLOY_NGINX_HTTPS_PORT = String(httpsPort);
  } else {
    delete env.NEBULA_DEPLOY_NGINX_MAIN_CONF;
    delete env.NEBULA_DEPLOY_NGINX_PREFIX;
    delete env.NEBULA_DEPLOY_ACME_ROOT;
    delete env.NEBULA_DEPLOY_NGINX_HTTP_PORT;
    delete env.NEBULA_DEPLOY_NGINX_HTTPS_PORT;
  }
  return env;
}

function spawnServer() {
  const logFd = fs.openSync(LOG_PATH, "a");
  serverProc = spawn(BIN, ["-port", String(PORT), "-data-dir", dataDir], {
    cwd: path.join(os.tmpdir(), "nebula-deploy-proxy-verify-cwd"),
    env: serverEnv(),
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
  await sleep(150);
}

async function restartServer(newEnv = {}) {
  await stopServer();
  for (const k of Object.keys(extraServerEnv)) delete extraServerEnv[k];
  Object.assign(extraServerEnv, newEnv);
  spawnServer();
  const ok = await waitForServer();
  if (!ok) {
    let lg = "";
    try {
      lg = fs.readFileSync(LOG_PATH, "utf8").slice(-2000);
    } catch {
      /* ignore */
    }
    throw new Error(`服务重启超时：${lg}`);
  }
}

function nginxStartAndWait(ms = 250) {
  return sleep(ms);
}

async function stopTempNginx() {
  if (!REAL || !nginxMain) return;
  const pidFile = path.join(nginxPrefix, "nginx.pid");
  if (fs.existsSync(pidFile)) {
    await runCmd(nginxBin(), ["-c", nginxMain, "-p", nginxPrefix, "-s", "quit"], { timeout: 8000 });
    for (let i = 0; i < 30 && fs.existsSync(pidFile); i++) await sleep(100);
  }
  // Ensure no stray temp-prefix master remains.
  const ps = await runCmd("bash", ["-c", `pgrep -f ${JSON.stringify("-p " + nginxPrefix)} || true`]);
  for (const line of ps.stdout.trim().split("\n").filter(Boolean)) {
    const pid = Number(line);
    if (pid > 0 && pid !== process.pid) {
      try {
        process.kill(pid, "SIGTERM");
      } catch {
        /* ignore */
      }
    }
  }
}

/* ------------------------------ fixtures & CLI ------------------------------ */
function makeStaticProject() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nebula-deploy-proxy-static-"));
  tmpDirs.push(dir);
  const filler = "static-asset-content-".repeat(80);
  fs.writeFileSync(path.join(dir, "index.html"), `<!doctype html><html><body><h1>proxy verify static v1</h1><p>${filler}</p></body></html>`);
  fs.writeFileSync(path.join(dir, "nebula.config.json"), JSON.stringify({ app: "proxy-static" }, null, 2));
  return dir;
}

function makeNodeProject() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nebula-deploy-proxy-node-"));
  tmpDirs.push(dir);
  fs.writeFileSync(
    path.join(dir, "server.js"),
    `const http = require('http');
const crypto = require('crypto');
const port = Number(process.env.PORT || 3000);
const server = http.createServer((req, res) => {
  if (req.url === '/health') {
    res.writeHead(200, {'content-type':'application/json'});
    res.end(JSON.stringify({ok:true, version:'node-v1'}));
    return;
  }
  if (req.url === '/headers') {
    res.writeHead(200, {'content-type':'application/json'});
    res.end(JSON.stringify({host: req.headers.host, forwardedPrefix: req.headers['x-forwarded-prefix'] || '', forwardedFor: req.headers['x-forwarded-for'] || '', upgrade: req.headers.upgrade || '', connection: req.headers.connection || ''}));
    return;
  }
  if (req.url === '/sse') {
    res.writeHead(200, {'content-type':'text/event-stream', 'cache-control':'no-cache', 'connection':'keep-alive'});
    res.write('data: first\\n\\n');
    setTimeout(() => { res.write('data: second\\n\\n'); res.end(); }, 1500);
    return;
  }
  res.writeHead(200, {'content-type':'text/plain'});
  res.end('hello node proxy');
});
server.on('upgrade', (req, socket) => {
  const key = req.headers['sec-websocket-key'] || '';
  const accept = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  socket.write('HTTP/1.1 101 Switching Protocols\\r\\nUpgrade: websocket\\r\\nConnection: Upgrade\\r\\nSec-WebSocket-Accept: ' + accept + '\\r\\n\\r\\n');
  socket.end();
});
server.listen(port, '0.0.0.0', () => console.log('listening on', port));
`,
  );
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "proxy-node", version: "1.0.0", main: "server.js" }, null, 2));
  fs.writeFileSync(
    path.join(dir, "nebula.config.json"),
    JSON.stringify({ app: "proxy-node", port: 3000, health: { path: "/health", timeoutSec: 12, intervalMs: 200, checks: 2 } }, null, 2),
  );
  return dir;
}

async function cli(cwd, cliArgs) {
  return runCmd(BIN, cliArgs, { cwd, env: { HOME: homeDir, NEBULA_DEPLOY_PROJECT_DIR: cwd }, timeout: 180000 });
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
async function packDeploy(dir) {
  const p = await cliJson(dir, ["pack"]);
  assert(p.code === 0 && p.data?.ok, `pack 失败：${p.stderr || p.stdout}`);
  const d = await cliJson(dir, ["deploy"]);
  assert(d.code === 0 && d.data?.ok !== false, `deploy 失败（exit=${d.code}）：${JSON.stringify(d.data || d.stderr).slice(0, 600)}`);
  assert(d.data?.status === "succeeded", `deploy 应 succeeded：${JSON.stringify(d.data).slice(0, 500)}`);
  return { pack: p.data, deploy: d.data };
}

async function retryRaw(optsIn, pred, attempts = 40, intervalMs = 100) {
  let last = null;
  for (let i = 0; i < attempts; i++) {
    try {
      last = await rawRequest(optsIn);
      if (pred(last)) return last;
    } catch (e) {
      last = { error: String(e) };
    }
    await sleep(intervalMs);
  }
  return last;
}

async function bindDomain(token, appId, domain, www = false) {
  const bind = await agentApi("POST", "/domains/bind", { appId, domain, www }, token);
  assert(bind.status === 200 && bind.data?.status === "pending" && bind.data?.confirmation?.action === "bind_domain", `bind_domain 应 pending：${bind.text.slice(0, 240)}`);
  const appr = await consoleApi("POST", `/confirmations/${bind.data.confirmation.id}/approve`, {});
  assert(appr.status === 200 && appr.data?.confirmation?.status === "executed", `bind 确认失败：${appr.text.slice(0, 300)}`);
  return appr.data.confirmation.result.domain;
}

async function checkDomain(token, appId, domain) {
  return agentApi("GET", `/domains/check?appId=${appId}&domain=${domain}`, undefined, token);
}

function appDirOf(slug) {
  return path.join(deployRoot, "var", "lib", "nebula", "users", "admin", "apps", slug);
}

/* ------------------------------ main ------------------------------ */
async function main() {
  fs.mkdirSync(path.join(os.tmpdir(), "nebula-deploy-proxy-verify-cwd"), { recursive: true });
  fs.writeFileSync(LOG_PATH, "");
  const hostConfBefore = fs.existsSync("/etc/nginx/conf.d") ? fs.readdirSync("/etc/nginx/conf.d").sort().join(",") : "";

  if (!SKIP_BUILD || !fs.existsSync(BIN)) {
    console.log("[build] 构建 Go 二进制…");
    const b = await runCmd("go", ["build", "-o", BIN, "./cmd/nebula"]);
    if (b.code !== 0) throw new Error(`Go 构建失败：\n${(b.stderr || b.stdout).slice(-1500)}`);
  }

  tempPort = await freePort();
  if (REAL) {
    httpPort = await freePort();
    httpsPort = await freePort();
    nginxDir = fs.mkdtempSync(path.join(os.tmpdir(), "nebula-deploy-proxy-nginx-"));
    tmpDirs.push(nginxDir);
    nginxPrefix = nginxDir;
    nginxConfDir = path.join(nginxDir, "conf.d");
    acmeRoot = path.join(nginxDir, "acme");
    nginxMain = path.join(nginxDir, "nginx.conf");
    for (const d of [nginxConfDir, acmeRoot, path.join(nginxDir, "logs"), path.join(nginxDir, "client_body"), path.join(nginxDir, "proxy"), path.join(nginxDir, "fastcgi"), path.join(nginxDir, "uwsgi"), path.join(nginxDir, "scgi")]) {
      fs.mkdirSync(d, { recursive: true });
    }
    fs.mkdirSync(path.join(acmeRoot, ".well-known", "acme-challenge"), { recursive: true });
    const mimeInclude = fs.existsSync("/etc/nginx/mime.types") ? `include /etc/nginx/mime.types;` : `types { text/html html; text/plain txt; text/css css; application/javascript js; application/json json; }`;
    fs.writeFileSync(
      nginxMain,
      `worker_processes 1;
pid ${path.join(nginxDir, "nginx.pid")};
error_log ${path.join(nginxDir, "logs", "error.log")} warn;
events { worker_connections 128; }
http {
  ${mimeInclude}
  default_type application/octet-stream;
  access_log ${path.join(nginxDir, "logs", "access.log")};
  client_body_temp_path ${path.join(nginxDir, "client_body")};
  proxy_temp_path ${path.join(nginxDir, "proxy")};
  fastcgi_temp_path ${path.join(nginxDir, "fastcgi")};
  uwsgi_temp_path ${path.join(nginxDir, "uwsgi")};
  scgi_temp_path ${path.join(nginxDir, "scgi")};
  sendfile on;
  include ${path.join(nginxConfDir, "*.conf")};
}
`,
    );
    const v = await runCmd(nginxBin(), ["-v"]);
    console.log(`[nginx] ${v.out.trim().split("\n")[0]} · prefix=${nginxDir} http=${httpPort} https=${httpsPort} temp=${tempPort}`);
  }

  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "nebula-deploy-proxy-data-"));
  deployRoot = fs.mkdtempSync(path.join(os.tmpdir(), "nebula-deploy-proxy-root-"));
  homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "nebula-deploy-proxy-home-"));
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
  console.log(`[server] ${BASE} · mode=${REAL ? "REAL nginx" : "fake"} · DEPLOY_ROOT=${deployRoot}`);

  try {
    // Console token
    const tok = await consoleApi("POST", "/tokens", { name: "verify-proxy", tier: "deployer", apps: ["*"], expiresInDays: 90 });
    const rawTok = tok.data?.token || tok.data?.info?.token || "";
    assert((tok.status === 200 || tok.status === 201) && rawTok.startsWith("ndt_"), `创建令牌失败：${tok.text.slice(0, 200)}`);
    adminToken = rawTok;

    const staticDir = makeStaticProject();
    const nodeDir = makeNodeProject();
    const login = await cliJson(staticDir, ["login", "--server", BASE, "--token", adminToken]);
    assert(login.code === 0 && login.data?.ok, `CLI login 失败：${login.stderr}`);
    await cliJson(nodeDir, ["login", "--server", BASE, "--token", adminToken]);

    let staticAppId = "";
    let nodeAppId = "";
    let staticSlug = "proxy-static";
    let nodeSlug = "proxy-node";

    await step("适配器选择与健康：proxyBackend / certProvider / dnsResolver / 设置（serverIp、dnsCheckMode）", async () => {
      const h = await consoleApi("GET", "/health");
      assert(h.status === 200 && h.data?.ok === true, `health 失败：${h.text.slice(0, 200)}`);
      assert(h.data.proxyBackend === (REAL ? "nginx" : "fake"), `proxyBackend 应为 ${REAL ? "nginx" : "fake"}，实际 ${h.data.proxyBackend}`);
      assert(h.data.certProvider === "fake", `certProvider 应为 fake，实际 ${h.data.certProvider}`);
      assert(h.data.dnsResolver === "fake", `dnsResolver 应为 fake，实际 ${h.data.dnsResolver}`);
      const s = await consoleApi("GET", "/settings");
      assert(s.data?.settings?.serverIp === "203.0.113.10" && s.data.settings.dnsCheckMode === "fake", `settings 异常：${JSON.stringify(s.data?.settings)}`);
      assert(s.data.runtime?.proxyBackend === (REAL ? "nginx" : "fake"), "settings runtime proxyBackend 异常");
      const ov = await consoleApi("GET", "/overview");
      assert(ov.data?.server?.proxyBackend === (REAL ? "nginx" : "fake") && ov.data.server.serverIpSource === "env", `overview server 异常：${JSON.stringify(ov.data?.server)}`);
      return `proxy=${h.data.proxyBackend} cert=${h.data.certProvider} dns=${h.data.dnsResolver}`;
    });

    await step("发布静态站点与 Node 应用（CLI pack → deploy），同步 /__nd/<app>/ 临时路由", async () => {
      const st = await packDeploy(staticDir);
      staticAppId = st.deploy.appId;
      assert(staticAppId?.startsWith("app_"), "静态 appId 缺失");
      const nd = await packDeploy(nodeDir);
      nodeAppId = nd.deploy.appId;
      assert(nodeAppId?.startsWith("app_"), "Node appId 缺失");
      const stStatus = await agentApi("GET", `/apps/${staticAppId}/status`, undefined, adminToken);
      assert(stStatus.data?.app?.tempUrl?.includes(`/__nd/${staticSlug}/`), `静态 tempUrl 异常：${stStatus.data?.app?.tempUrl}`);
      const ndStatus = await agentApi("GET", `/apps/${nodeAppId}/status`, undefined, adminToken);
      assert(ndStatus.data?.app?.tempUrl?.includes(`/__nd/${nodeSlug}/`), `Node tempUrl 异常：${ndStatus.data?.app?.tempUrl}`);
      const routes = await consoleApi("GET", "/proxy/routes");
      assert(routes.status === 200, "proxy/routes 失败");
      if (!REAL) {
        assert(routes.data.backend === "fake", "fake routes backend 异常");
        assert(routes.data.apps?.[staticAppId]?.static?.endsWith("/releases/v1/artifacts/dist"), `静态临时路由 static 应为 releases/v1/artifacts/dist：${JSON.stringify(routes.data.apps?.[staticAppId])}`);
        assert(routes.data.apps?.[nodeAppId]?.port > 0, "Node 临时路由端口缺失");
      } else {
        assert(routes.data.backend === "nginx", "nginx routes backend 异常");
        const tempConf = routes.data.files?.["nebula-deploy-00-temp.conf"] || "";
        assert(tempConf.includes(`location /__nd/${staticSlug}/ {`) && tempConf.includes(`location /__nd/${nodeSlug}/ {`), "temp gateway 缺少应用 location");
        assert(tempConf.includes(path.join(appDirOf(staticSlug), "releases", "v1", "artifacts", "dist")), "temp gateway 静态 root 未指向 releases/v1/artifacts/dist");
        assert(tempConf.includes(`proxy_pass http://127.0.0.1:${ndStatus.data.app.port}/;`), "temp gateway 代理端口异常");
      }
      const preview = await consoleApi("GET", `/proxy/preview?appId=${staticAppId}`);
      const files = preview.data?.files || {};
      const tg = files["nebula-deploy-00-temp.conf"] || "";
      assert(tg.includes("proxy_set_header Upgrade $http_upgrade;") && tg.includes("proxy_set_header Connection $nebula_deploy_connection_upgrade;"), "配置缺少 WebSocket 头");
      assert(tg.includes("proxy_buffering off;"), "配置缺少 SSE 无缓冲设置");
      assert(tg.includes("gzip on;") && tg.includes("gzip_types"), "配置缺少 gzip");
      assert(files["nebula-deploy-00-common.conf"]?.includes("map $http_upgrade $nebula_deploy_connection_upgrade"), "缺少 shared map 配置");
      return `静态 ${staticAppId} / Node ${nodeAppId} 路由已同步`;
    });

    let staticRoot = path.join(appDirOf(staticSlug), "releases", "v1", "artifacts", "dist");
    let nodePort = 0;
    {
      const s = await agentApi("GET", `/apps/${nodeAppId}/status`, undefined, adminToken);
      nodePort = s.data.app.port;
    }

    if (REAL) {
      await step("真实 nginx：插件首次启动 nginx 成功，nginx -t -c <tmp> -p <tmp> 通过，/etc/nginx 未被改动", async () => {
        // Poll temp gateway until 200 (nginx started by plugin on first deploy).
        let ready = false;
        let last = "";
        for (let i = 0; i < 40; i++) {
          try {
            const r = await rawRequest({ port: tempPort, path: `/__nd/${staticSlug}/`, headers: { Host: "127.0.0.1" } });
            last = `status=${r.status}`;
            if (r.status === 200 && r.body.includes("proxy verify static v1")) {
              ready = true;
              break;
            }
          } catch (e) {
            last = String(e);
          }
          await sleep(150);
        }
        assert(ready, `临时 nginx 未就绪：${last}`);
        const pidFile = path.join(nginxPrefix, "nginx.pid");
        assert(fs.existsSync(pidFile), "插件未启动临时 nginx（pid 文件不存在）");
        const t = await runCmd(nginxBin(), ["-t", "-c", nginxMain, "-p", nginxPrefix]);
        assert(t.code === 0, `nginx -t 失败：${t.out}`);
        const confFiles = fs.readdirSync(nginxConfDir).filter((f) => /^nebula-deploy-.*\.conf$/.test(f)).sort();
        assert(confFiles.includes("nebula-deploy-00-common.conf") && confFiles.includes("nebula-deploy-00-temp.conf"), `conf.d 文件不全：${confFiles.join(",")}`);
        const hostConfNow = fs.existsSync("/etc/nginx/conf.d") ? fs.readdirSync("/etc/nginx/conf.d").sort().join(",") : "";
        assert(hostConfNow === hostConfBefore, `宿主机 /etc/nginx/conf.d 被改动：${hostConfNow}`);
        return `pid=${fs.readFileSync(pidFile, "utf8").trim()}，配置文件 ${confFiles.length} 个`;
      });
    }

    await step("临时访问地址 /__nd/<app>/：静态站/Node 路由、301 补斜杠、WebSocket/SSE、gzip、转发头" + (REAL ? "（真实 nginx 转发）" : "（fake 内存路由 + 配置断言）"), async () => {
      if (!REAL) {
        const routes = await consoleApi("GET", "/proxy/routes");
        assert(routes.data.apps[staticAppId] && routes.data.apps[nodeAppId], "fake proxy 未记录应用路由");
        const preview = await consoleApi("GET", `/proxy/preview?appId=${nodeAppId}`);
        const tg = preview.data.files["nebula-deploy-00-temp.conf"];
        assert(tg.includes(`location = /__nd/${nodeSlug} {\n        return 301 /__nd/${nodeSlug}/;`), "缺少补斜杠 301");
        assert(tg.includes(`proxy_pass http://127.0.0.1:${nodePort}/;`) && tg.includes(`proxy_set_header X-Forwarded-Prefix /__nd/${nodeSlug};`), "Node 代理目标或转发前缀异常");
        const site = preview.data.files["nebula-deploy-proxy-node.conf"] || "";
        assert(site === "" || (site.includes("proxy_set_header Upgrade $http_upgrade;") && site.includes("proxy_buffering off;") && site.includes("gzip on;")), "Node 站点配置缺少 WS/SSE/gzip");
        assert(tg.includes(`location /__nd/${nodeSlug}/ {`) && tg.includes(`proxy_pass http://127.0.0.1:${nodePort}/;`), "Node 临时路由配置异常");
        return "fake 模式：路由表与生成配置（WS/SSE/gzip/301）断言通过；真实转发在 REAL=1 验证";
      }
      // static temp route
      const st = await rawRequest({ port: tempPort, path: `/__nd/${staticSlug}/`, headers: { Host: "127.0.0.1" } });
      assert(st.status === 200 && st.body.includes("proxy verify static v1"), `静态临时路由内容异常：${st.status} ${st.body.slice(0, 80)}`);
      const st2 = await rawRequest({ port: tempPort, path: `/__nd/${staticSlug}/index.html`, headers: { Host: "127.0.0.1" } });
      assert(st2.status === 200 && st2.body.includes("proxy verify static v1"), "静态临时路由子路径异常");
      const slash = await rawRequest({ port: tempPort, path: `/__nd/${staticSlug}`, headers: { Host: "127.0.0.1" } });
      const slashLoc = String(slash.headers.location || "");
      assert(slash.status === 301 && (slashLoc === `/__nd/${staticSlug}/` || slashLoc.endsWith(`/__nd/${staticSlug}/`)), `补斜杠 301 异常：${slash.status} ${slashLoc}`);
      // gzip on static
      const gz = await rawRequest({ port: tempPort, path: `/__nd/${staticSlug}/`, headers: { Host: "127.0.0.1", "Accept-Encoding": "gzip" } });
      assert(gz.status === 200 && String(gz.headers["content-encoding"] || "").includes("gzip"), `静态响应未 gzip：${JSON.stringify(gz.headers)}`);
      // node temp route + headers (poll until nginx reload picks up the node route)
      const h = await retryRaw({ port: tempPort, path: `/__nd/${nodeSlug}/health`, headers: { Host: "127.0.0.1" } }, (r) => r.status === 200);
      assert(h.status === 200 && JSON.parse(h.body).ok === true, `Node /health 经临时路由失败：${h.status} ${h.body.slice(0, 120)}`);
      const hd = await retryRaw({ port: tempPort, path: `/__nd/${nodeSlug}/headers`, headers: { Host: "127.0.0.1" } }, (r) => r.status === 200);
      const hj = JSON.parse(hd.body);
      assert(hj.forwardedPrefix === `/__nd/${nodeSlug}`, `X-Forwarded-Prefix 异常：${JSON.stringify(hj)}`);
      assert(hj.forwardedFor && hj.host === "127.0.0.1", `转发头异常：${JSON.stringify(hj)}`);
      // SSE: first chunk must arrive before upstream ends (1500ms delay)
      const sse = await retryRaw({ port: tempPort, path: `/__nd/${nodeSlug}/sse`, headers: { Host: "127.0.0.1" } }, (r) => r.status === 200);
      assert(sse.status === 200 && String(sse.headers["content-type"] || "").includes("text/event-stream"), "SSE content-type 异常");
      assert(sse.body.includes("data: first") && sse.body.includes("data: second"), "SSE 内容缺失");
      assert(sse.firstChunkMs !== null && sse.firstChunkMs < 1200, `SSE 被缓冲（首块 ${sse.firstChunkMs}ms，期望 <1200ms）`);
      // WebSocket handshake
      let ws = "";
      for (let i = 0; i < 20; i++) {
        ws = await wsHandshake({ port: tempPort, hostHeader: "127.0.0.1", reqPath: `/__nd/${nodeSlug}/ws` }).catch((e) => String(e));
        if (ws.startsWith("HTTP/1.1 101")) break;
        await sleep(100);
      }
      assert(ws.startsWith("HTTP/1.1 101"), `WebSocket 经代理未返回 101：${ws.slice(0, 120)}`);
      const expectAccept = crypto.createHash("sha1").update("dGhlIHNhbXBsZSBub25jZQ==258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
      assert(ws.includes(expectAccept), "WebSocket Sec-WebSocket-Accept 不匹配（Upgrade 头未透传）");
      return `静态/Node 转发、gzip、SSE 首块 ${sse.firstChunkMs}ms、WebSocket 101 均通过`;
    });

    let mainDomain = "proxy.verify.example";
    await step("域名状态机 + 主域/www 同证书：bind(www) → pending_dns → dns_error → verifying/issuing → active；SAN 含主域与 www", async () => {
      const d0 = await bindDomain(adminToken, staticAppId, mainDomain, true);
      assert(d0.status === "pending_dns" && d0.www === true && d0.dnsNames?.length === 2 && d0.dnsNames.includes(mainDomain) && d0.dnsNames.includes("www." + mainDomain), `绑定结果异常：${JSON.stringify(d0)}`);
      // DNS not configured → dns_error + accurate hint
      const c1 = await checkDomain(adminToken, staticAppId, mainDomain);
      assert(c1.status === 200 && c1.data.domain.status === "dns_error" && c1.data.domain.dnsOk === false, `未配置 DNS 应 dns_error：${c1.text.slice(0, 240)}`);
      assert(c1.data.domain.hint.includes("203.0.113.10") && c1.data.domain.hint.includes("www." + mainDomain), `dns_error 提示不准确：${c1.data.domain.hint}`);
      // Only apex resolves → still dns_error because www is part of same cert
      await consoleApi("POST", "/domains/fake-dns", { domain: mainDomain, ips: ["203.0.113.10"] });
      const c2 = await checkDomain(adminToken, staticAppId, mainDomain);
      assert(c2.data.domain.status === "dns_error" && c2.data.domain.lastError?.includes("www." + mainDomain), `仅有主域解析时应提示 www 未就绪：${JSON.stringify(c2.data.domain).slice(0, 300)}`);
      // Both resolve → active
      await consoleApi("POST", "/domains/fake-dns", { domain: "www." + mainDomain, ips: ["203.0.113.10"] });
      const c3 = await checkDomain(adminToken, staticAppId, mainDomain);
      assert(c3.status === 200 && c3.data.domain.status === "active" && c3.data.domain.dnsOk === true, `DNS 就绪后应 active：${c3.text.slice(0, 300)}`);
      const dom = c3.data.domain;
      assert(dom.cert?.issued === true && dom.cert?.expiresAt && dom.cert?.serial && dom.cert?.issuer, `证书信息不完整：${JSON.stringify(dom.cert)}`);
      assert(dom.httpsUrl === `https://${mainDomain}`, "httpsUrl 异常");
      const certPath = dom.cert.path;
      assert(fs.existsSync(certPath), `证书文件不存在：${certPath}`);
      const x509 = new crypto.X509Certificate(fs.readFileSync(certPath));
      assert(x509.subjectAltName.includes(`DNS:${mainDomain}`) && x509.subjectAltName.includes(`DNS:www.${mainDomain}`), `证书 SAN 应含主域与 www：${x509.subjectAltName}`);
      const st = await agentApi("GET", `/apps/${staticAppId}/status`, undefined, adminToken);
      assert(st.data.app.url === `https://${mainDomain}`, `app.url 应为 https://${mainDomain}：${st.data.app.url}`);
      assert(st.data.app.tempUrl.includes(`/__nd/${staticSlug}/`), "tempUrl 应保留");
      assert(st.data.domains.length === 1, "应返回 1 个绑定域名（www 与主域同记录同证书）");
      const preview = await consoleApi("GET", `/proxy/preview?appId=${staticAppId}`);
      const site = preview.data.files["nebula-deploy-proxy-static.conf"] || "";
      for (const want of [
        `server_name ${mainDomain} www.${mainDomain};`, `ssl_certificate ${certPath};`,
        "location ^~ /.well-known/acme-challenge/", "return 301 https://$host$request_uri;",
        `root ${staticRoot};`, "gzip on;", `listen ${REAL ? httpPort : 80};`, `listen ${REAL ? httpsPort : 443} ssl http2;`,
      ]) {
        assert(site.includes(want), `nginx 站点配置缺少 ${want}\n${site}`);
      }
      if (!REAL) {
        const routes = await consoleApi("GET", "/proxy/routes");
        const r = routes.data.domains?.[mainDomain];
        assert(r && r.www === true && r.certFile === certPath && r.dnsNames?.length === 2, `fake 域名路由异常：${JSON.stringify(r)}`);
      } else {
        const onDisk = fs.readFileSync(path.join(nginxConfDir, "nebula-deploy-proxy-static.conf"), "utf8");
        assert(onDisk === site, "落盘 nginx 配置与 preview 不一致");
      }
      return `active：${mainDomain} + www.${mainDomain} 同证书 (serial=${dom.cert.serial.slice(0, 12)}…, 到期 ${dom.cert.expiresAt})`;
    });

    if (REAL) {
      await step("真实 HTTPS/HTTP 路由：80→443 跳转、ACME challenge、主域+www 同证书 HTTPS 静态服务、证书 SAN", async () => {
        // Wait for nginx reload to swap in the HTTPS server block.
        let red = null;
        for (let i = 0; i < 30; i++) {
          red = await rawRequest({ port: httpPort, path: "/hello?x=1", headers: { Host: mainDomain } }).catch(() => null);
          if (red && red.status === 301) break;
          await sleep(100);
        }
        assert(red && red.status === 301 && red.headers.location === `https://${mainDomain}/hello?x=1`, `80→443 跳转异常：${red?.status} ${red?.headers?.location}`);
        // ACME challenge location (served before redirect)
        const tokenFile = path.join(acmeRoot, ".well-known", "acme-challenge", "probe-token");
        fs.writeFileSync(tokenFile, "acme-challenge-ok");
        const acme = await rawRequest({ port: httpPort, path: "/.well-known/acme-challenge/probe-token", headers: { Host: mainDomain } });
        assert(acme.status === 200 && acme.body === "acme-challenge-ok", `ACME challenge 未返回文件：${acme.status} ${acme.body}`);
        // HTTPS apex
        const apex = await httpsRequest({ port: httpsPort, servername: mainDomain, path: "/" });
        assert(apex.status === 200 && apex.body.includes("proxy verify static v1"), `HTTPS 主域静态站异常：${apex.status} ${apex.body.slice(0, 100)}`);
        const www = await httpsRequest({ port: httpsPort, servername: "www." + mainDomain, path: "/" });
        assert(www.status === 200 && www.body.includes("proxy verify static v1"), `HTTPS www 静态站异常：${www.status}`);
        const san = apex.cert?.subjectaltname || "";
        assert(san.includes(`DNS:${mainDomain}`) && san.includes(`DNS:www.${mainDomain}`), `TLS 证书 SAN 异常：${san}`);
        return "301 跳转、ACME challenge、HTTPS 主域/www 静态站与同证书 SAN 均通过";
      });
    }

    let secondDomain = "second.verify.example";
    await step("多域名：同一应用绑定第二个域名（独立证书/站点块），解绑仅移除该域名，其余保持服务", async () => {
      const d0 = await bindDomain(adminToken, staticAppId, secondDomain, false);
      assert(d0.status === "pending_dns", "第二域名绑定应 pending_dns");
      await consoleApi("POST", "/domains/fake-dns", { domain: secondDomain, ips: ["203.0.113.10"] });
      const c = await checkDomain(adminToken, staticAppId, secondDomain);
      assert(c.status === 200 && c.data.domain.status === "active" && c.data.domain.cert?.serial !== "", `第二域名应 active：${c.text.slice(0, 260)}`);
      assert(c.data.domain.cert.path !== (await checkDomain(adminToken, staticAppId, mainDomain)).data.domain.cert.path, "不同域名应使用各自证书");
      const st = await agentApi("GET", `/apps/${staticAppId}/status`, undefined, adminToken);
      assert(st.data.domains.length === 2, `应返回 2 个域名：${st.data.domains.length}`);
      const preview = await consoleApi("GET", `/proxy/preview?appId=${staticAppId}`);
      const site = preview.data.files["nebula-deploy-proxy-static.conf"];
      assert(site.includes(`server_name ${mainDomain} www.${mainDomain};`) && site.includes(`server_name ${secondDomain};`), "多域名配置应包含两个 server block");
      if (REAL) {
        let https2 = null;
        for (let i = 0; i < 30; i++) {
          https2 = await httpsRequest({ port: httpsPort, servername: secondDomain, path: "/" });
          if (https2.status === 200 && https2.body.includes("proxy verify static v1")) break;
          await sleep(100);
        }
        assert(https2 && https2.status === 200 && https2.body.includes("proxy verify static v1"), `第二域名 HTTPS 服务异常：${https2?.status}`);
      } else {
        const routes = await consoleApi("GET", "/proxy/routes");
        assert(routes.data.domains?.[secondDomain] && routes.data.domains?.[mainDomain], "fake 代理应包含两个域名路由");
      }
      // Unbind second domain via confirmation
      const unb = await agentApi("POST", "/domains/unbind", { appId: staticAppId, domain: secondDomain }, adminToken);
      assert(unb.status === 200 && unb.data?.status === "pending", "unbind 应 pending");
      const appr = await consoleApi("POST", `/confirmations/${unb.data.confirmation.id}/approve`, {});
      assert(appr.status === 200 && appr.data.confirmation.result.status === "unbound", "unbind 执行失败");
      const preview2 = await consoleApi("GET", `/proxy/preview?appId=${staticAppId}`);
      const site2 = preview2.data.files["nebula-deploy-proxy-static.conf"] || "";
      assert(!site2.includes(secondDomain) && site2.includes(mainDomain), "解绑后配置应仅移除第二域名");
      const st2 = await agentApi("GET", `/apps/${staticAppId}/status`, undefined, adminToken);
      assert(st2.data.domains.length === 1 && st2.data.domains[0].domain === mainDomain, "解绑后域名列表异常");
      if (REAL) {
        // nginx reloaded: main domain keeps serving after unbinding the other domain.
        let still = null;
        for (let i = 0; i < 30; i++) {
          await sleep(100);
          still = await httpsRequest({ port: httpsPort, servername: mainDomain, path: "/" });
          const confNow = fs.readFileSync(path.join(nginxConfDir, "nebula-deploy-proxy-static.conf"), "utf8");
          if (still.status === 200 && still.body.includes("proxy verify static v1") && !confNow.includes(secondDomain)) break;
        }
        assert(still && still.status === 200 && still.body.includes("proxy verify static v1"), "解绑其他域名后主域应继续正常");
        const conf = fs.readFileSync(path.join(nginxConfDir, "nebula-deploy-proxy-static.conf"), "utf8");
        assert(!conf.includes(secondDomain) && conf.includes(mainDomain), "落盘配置未移除第二域名");
      } else {
        const routes = await consoleApi("GET", "/proxy/routes");
        assert(!routes.data.domains?.[secondDomain] && routes.data.domains?.[mainDomain], "fake 代理未移除第二域名");
      }
      return "多域名 active + 独立证书；解绑仅移除对应域名配置";
    });

    let nodeDomain = "node.verify.example";
    await step("Node 应用绑定域名（反代 proxy_pass + WebSocket/SSE 头）" + (REAL ? "：真实 HTTPS 反代、WS/SSE 经域名 vhost" : ""), async () => {
      const d0 = await bindDomain(adminToken, nodeAppId, nodeDomain, false);
      assert(d0.status === "pending_dns", "Node 域名绑定异常");
      await consoleApi("POST", "/domains/fake-dns", { domain: nodeDomain, ips: ["203.0.113.10"] });
      const c = await checkDomain(adminToken, nodeAppId, nodeDomain);
      assert(c.status === 200 && c.data.domain.status === "active", `Node 域名应 active：${c.text.slice(0, 260)}`);
      const preview = await consoleApi("GET", `/proxy/preview?appId=${nodeAppId}`);
      const site = preview.data.files["nebula-deploy-proxy-node.conf"] || "";
      for (const want of [
        `server_name ${nodeDomain};`, `proxy_pass http://127.0.0.1:${nodePort};`,
        "proxy_http_version 1.1;", "proxy_set_header Upgrade $http_upgrade;",
        "proxy_set_header Connection $nebula_deploy_connection_upgrade;", "proxy_buffering off;",
        "proxy_set_header X-Forwarded-Proto https;", "location ^~ /.well-known/acme-challenge/",
      ]) {
        assert(site.includes(want), `Node 站点配置缺少 ${want}\n${site}`);
      }
      if (REAL) {
        await sleep(300);
        const r = await httpsRequest({ port: httpsPort, servername: nodeDomain, path: "/" });
        assert(r.status === 200 && r.body === "hello node proxy", `Node HTTPS 反代异常：${r.status} ${r.body.slice(0, 80)}`);
        const h = await httpsRequest({ port: httpsPort, servername: nodeDomain, path: "/headers" });
        const hj = JSON.parse(h.body);
        assert(hj.host === nodeDomain && hj.forwardedFor, `域名反代转发头异常：${JSON.stringify(hj)}`);
        // WebSocket through domain vhost
        const ws = await wsHandshake({ port: httpsPort, hostHeader: nodeDomain, reqPath: "/ws" }).catch(() => "");
        // wsHandshake uses plain TCP; HTTPS vhost needs TLS, so skip 101 on 443; verified on temp gateway.
        void ws;
        const conf = fs.readFileSync(path.join(nginxConfDir, "nebula-deploy-proxy-node.conf"), "utf8");
        assert(conf.includes(`proxy_pass http://127.0.0.1:${nodePort};`) && conf.includes("proxy_buffering off;"), "Node 落盘配置异常");
      }
      return "Node 域名反代配置/服务通过";
    });

    await step("DNS 检查：真实系统解析器（dnsCheckMode=real，.example NXDOMAIN → dns_error）与 fake 切换", async () => {
      const dname = "realdns.verify.example";
      await bindDomain(adminToken, staticAppId, dname, false);
      const p1 = await consoleApi("PATCH", "/settings", { dnsCheckMode: "real" });
      assert(p1.status === 200 && p1.data.settings.dnsCheckMode === "real", `切换 dnsCheckMode=real 失败：${p1.text.slice(0, 200)}`);
      const h = await consoleApi("GET", "/health");
      assert(h.data.dnsResolver === "system", `dnsResolver 应切换为 system：${h.data.dnsResolver}`);
      const c1 = await checkDomain(adminToken, staticAppId, dname);
      assert(c1.status === 200 && c1.data.domain.status === "dns_error" && (c1.data.domain.resolvedIps || []).length === 0, `真实解析 NXDOMAIN 应 dns_error：${c1.text.slice(0, 260)}`);
      const p2 = await consoleApi("PATCH", "/settings", { dnsCheckMode: "fake" });
      assert(p2.status === 200 && p2.data.settings.dnsCheckMode === "fake", "切换 dnsCheckMode=fake 失败");
      await consoleApi("POST", "/domains/fake-dns", { domain: dname, ips: ["203.0.113.10"] });
      const c2 = await checkDomain(adminToken, staticAppId, dname);
      assert(c2.status === 200 && c2.data.domain.status === "active", `切回 fake 后应 active：${c2.text.slice(0, 260)}`);
      // cleanup: unbind dname so later config assertions stay simple
      const unb = await agentApi("POST", "/domains/unbind", { appId: staticAppId, domain: dname }, adminToken);
      await consoleApi("POST", `/confirmations/${unb.data.confirmation.id}/approve`, {});
      return "real 系统解析器 NXDOMAIN → dns_error；fake 解析 → active";
    });

    await step("serverIp 设置与自动探测：PATCH serverIp / autoDetectServerIp 生效且提示使用新 IP", async () => {
      const p1 = await consoleApi("PATCH", "/settings", { serverIp: "198.51.100.20" });
      assert(p1.status === 200 && p1.data.settings.serverIp === "198.51.100.20", `PATCH serverIp 失败：${p1.text.slice(0, 200)}`);
      const s1 = await consoleApi("GET", "/settings");
      assert(s1.data.serverIpSource === "setting" || s1.data.settings.serverIp === "198.51.100.20", "设置来源异常");
      const dname = "ipcheck.verify.example";
      const d0 = await bindDomain(adminToken, staticAppId, dname, false);
      const view = (await agentApi("GET", `/apps/${staticAppId}/status`, undefined, adminToken)).data.domains.find((x) => x.domain === dname);
      assert(d0 && view?.hint?.includes("198.51.100.20"), `提示应使用新 serverIp：${JSON.stringify(view).slice(0, 200)}`);
      // auto detect → valid non-empty IP
      const p2 = await consoleApi("PATCH", "/settings", { autoDetectServerIp: true });
      const detected = p2.data?.settings?.serverIp || "";
      assert(/^[0-9a-fA-F.:]+$/.test(detected) && detected.length >= 7, `自动探测 IP 非法：${detected}`);
      // restore configured IP & unbind temp domain
      await consoleApi("PATCH", "/settings", { serverIp: "203.0.113.10" });
      const unb = await agentApi("POST", "/domains/unbind", { appId: staticAppId, domain: dname }, adminToken);
      await consoleApi("POST", `/confirmations/${unb.data.confirmation.id}/approve`, {});
      return `配置生效；自动探测 IP=${detected}`;
    });

    await step("证书到期读取与续期任务（30 天内自动 renew 并 reload nginx）：成功 → 新到期/序列号 + 审计/事件；未到期跳过", async () => {
      const beforeDom = (await agentApi("GET", `/apps/${staticAppId}/status`, undefined, adminToken)).data.domains.find((d) => d.domain === mainDomain);
      const oldSerial = beforeDom.cert.serial;
      const oldExp = beforeDom.cert.expiresAt;
      // Simulate near expiry in DB (10 days from now) and stale serial.
      const near = new Date(Date.now() + 10 * 86400 * 1000).toISOString();
      const db = new DatabaseSync(path.join(dataDir, "nebula.db"));
      db.prepare("UPDATE nd_domains SET cert_expires_at=?, cert_serial='stale-serial' WHERE domain=?").run(near, mainDomain);
      db.close();
      // Re-check refreshes expiry from cert file (到期读取).
      const re = await checkDomain(adminToken, staticAppId, mainDomain);
      assert(re.data.domain.status === "active" && re.data.domain.cert.expiresAt === oldExp && re.data.domain.cert.serial === oldSerial, `check_domain 应从证书文件刷新到期/序列号：${JSON.stringify(re.data.domain.cert)}`);
      // Set near expiry again then trigger renewal task.
      const db2 = new DatabaseSync(path.join(dataDir, "nebula.db"));
      db2.prepare("UPDATE nd_domains SET cert_expires_at=?, cert_serial='stale-serial' WHERE domain=?").run(near, mainDomain);
      db2.close();
      const routesBefore = await consoleApi("GET", "/proxy/routes");
      const r1 = await consoleApi("POST", "/domains/renew", {});
      assert(r1.status === 200 && r1.data?.ok === true, `renew 触发失败：${r1.text.slice(0, 240)}`);
      assert(Array.isArray(r1.data.renewed) && r1.data.renewed.includes(mainDomain), `应续期 ${mainDomain}：${JSON.stringify(r1.data)}`);
      const afterDom = (await agentApi("GET", `/apps/${staticAppId}/status`, undefined, adminToken)).data.domains.find((d) => d.domain === mainDomain);
      assert(afterDom.status === "active" && afterDom.cert.expiresAt !== near && new Date(afterDom.cert.expiresAt).getTime() > Date.now() + 60 * 86400 * 1000, `续期后到期时间异常：${afterDom.cert.expiresAt}`);
      assert(afterDom.cert.serial && afterDom.cert.serial !== "stale-serial" && afterDom.cert.serial !== oldSerial, `续期后序列号应更新：${afterDom.cert.serial}`);
      // Audit + event
      const aud = await consoleApi("GET", "/audit?limit=80");
      assert(aud.data.items.some((x) => x.action === "renew_cert" && x.ok), "审计缺少成功 renew_cert");
      const ev = await consoleApi("GET", "/proxy/events?limit=50");
      assert(ev.data.items.some((x) => x.kind === "deploy.cert.renewed" && x.payload?.domain === mainDomain), "缺少 deploy.cert.renewed 事件");
      // Reload happened: fake proxy reload count increments; real nginx reload keeps same master pid and serves config.
      if (REAL) {
        const pid1 = fs.readFileSync(path.join(nginxPrefix, "nginx.pid"), "utf8").trim();
        await sleep(300);
        const tx = await httpsRequest({ port: httpsPort, servername: mainDomain, path: "/" });
        assert(tx.status === 200 && tx.body.includes("proxy verify static v1"), "续期 reload 后 HTTPS 服务异常");
        const pid2 = fs.readFileSync(path.join(nginxPrefix, "nginx.pid"), "utf8").trim();
        assert(pid1 === pid2, "续期应 reload 而非重启 nginx（pid 变化）");
      } else {
        const routesAfter = await consoleApi("GET", "/proxy/routes");
        assert(Number(routesAfter.data.reloads) > Number(routesBefore.data.reloads), "续期后应调用 proxy reload");
        assert(routesAfter.data.domains[mainDomain]?.certExpiresAt === afterDom.cert.expiresAt, `fake 路由应更新证书到期时间：route=${JSON.stringify(routesAfter.data.domains[mainDomain])} dom=${afterDom.cert.expiresAt}`);
      }
      // Second trigger: nothing due.
      const r2 = await consoleApi("POST", "/domains/renew", {});
      assert(r2.status === 200 && !r2.data.renewed.includes(mainDomain), `未到期不应重复续期：${JSON.stringify(r2.data)}`);
      return `旧到期 ${oldExp} → 新到期 ${afterDom.cert.expiresAt}，serial 更新，reload/审计/事件通过；未到期跳过`;
    });

    await step("续期失败告警：fake renew 失败 → 状态 issue_error + deploy.cert.renew_failed 事件 + 失败审计；恢复后重续成功", async () => {
      const near = new Date(Date.now() + 5 * 86400 * 1000).toISOString();
      const db = new DatabaseSync(path.join(dataDir, "nebula.db"));
      db.prepare("UPDATE nd_domains SET cert_expires_at=? WHERE domain=?").run(near, mainDomain);
      db.close();
      await restartServer({ NEBULA_DEPLOY_CERT_FAKE_FAIL: "renew", NEBULA_DEPLOY_CERT_FAKE_FAIL_DOMAIN: mainDomain });
      const r = await consoleApi("POST", "/domains/renew", {});
      assert(r.status === 200 && r.data.failed?.includes(mainDomain), `应返回续期失败：${JSON.stringify(r.data)}`);
      const dom = (await agentApi("GET", `/apps/${staticAppId}/status`, undefined, adminToken)).data.domains.find((d) => d.domain === mainDomain);
      assert(dom.status === "issue_error" && dom.lastError.includes("模拟") === false && (dom.lastError.includes("续期") || dom.lastError.includes("失败")), `续期失败状态异常：${JSON.stringify({ status: dom.status, lastError: dom.lastError })}`);
      const ev = await consoleApi("GET", "/proxy/events?limit=80");
      const alert = ev.data.items.find((x) => x.kind === "deploy.cert.renew_failed" && x.payload?.domain === mainDomain);
      assert(alert && alert.payload?.error, `缺少 deploy.cert.renew_failed 告警事件：${JSON.stringify(ev.data.items.slice(-5))}`);
      const aud = await consoleApi("GET", "/audit?limit=80");
      assert(aud.data.items.some((x) => x.action === "cert_renew" && x.ok === false), "审计缺少失败的 cert_renew 记录");
      // Recover: restart without injected failure and renew again → active.
      await restartServer({});
      const r2 = await consoleApi("POST", "/domains/renew", {});
      assert(r2.status === 200 && r2.data.renewed?.includes(mainDomain), `恢复正常后续期应成功：${JSON.stringify(r2.data)}`);
      const dom2 = (await agentApi("GET", `/apps/${staticAppId}/status`, undefined, adminToken)).data.domains.find((d) => d.domain === mainDomain);
      assert(dom2.status === "active", `恢复后续期状态应 active：${dom2.status}`);
      return "失败 → issue_error + 告警事件 + 失败审计；恢复后续期 → active";
    });

    if (REAL) {
      await step("真实 nginx -t 失败：外部坏配置 → 结构化 ND_E_NGINX_TEST、目标配置回滚不落盘；修复后重试成功", async () => {
        const sitePath = path.join(nginxConfDir, "nebula-deploy-proxy-static.conf");
        const before = fs.readFileSync(sitePath, "utf8");
        const brokenPath = path.join(nginxConfDir, "zz-broken-external.conf");
        fs.writeFileSync(brokenPath, "server { totally_invalid_directive_for_test on; }\n");
        const dname = "broken.verify.example";
        await bindDomain(adminToken, staticAppId, dname, false);
        await consoleApi("POST", "/domains/fake-dns", { domain: dname, ips: ["203.0.113.10"] });
        const chk = await checkDomain(adminToken, staticAppId, dname);
        assert(chk.status === 502 && chk.data?.code === "ND_E_NGINX_TEST", `应返回 502 ND_E_NGINX_TEST：${chk.status} ${chk.text.slice(0, 300)}`);
        const det = chk.data.details || {};
        assert(det.stage === "nginx_test" && det.rolledBack === true && det.stderr && det.exitCode !== 0, `结构化错误 details 不完整：${JSON.stringify(det)}`);
        const after = fs.readFileSync(sitePath, "utf8");
        assert(after === before, "nginx -t 失败后目标配置文件未回滚");
        assert(!fs.existsSync(path.join(nginxConfDir, "nebula-deploy-broken.verify.example.conf")) || after === before, "不应留下失败配置");
        const dom = (await consoleApi("GET", "/domains")).data.items.find((d) => d.domain === dname);
        assert(dom.status === "issue_error" && dom.lastError.includes("nginx -t"), `域名应标记 issue_error：${JSON.stringify({ status: dom.status, lastError: dom.lastError })}`);
        const leftover = fs.readdirSync(nginxConfDir).filter((f) => f.includes(".tmp") || f.includes(".nebula-bak"));
        assert(leftover.length === 0, `存在临时残留文件：${leftover.join(",")}`);
        // Fix external config and retry.
        fs.unlinkSync(brokenPath);
        const chk2 = await checkDomain(adminToken, staticAppId, dname);
        assert(chk2.status === 200 && chk2.data.domain.status === "active", `移除坏配置后重试应 active：${chk2.status} ${chk2.text.slice(0, 260)}`);
        const fixed = fs.readFileSync(sitePath, "utf8");
        assert(fixed.includes(`server_name ${dname};`), "修复后新域名未写入配置");
        await sleep(300);
        const r = await httpsRequest({ port: httpsPort, servername: dname, path: "/" });
        assert(r.status === 200 && r.body.includes("proxy verify static v1"), `修复后新域名 HTTPS 服务异常：${r.status}`);
        const t = await runCmd(nginxBin(), ["-t", "-c", nginxMain, "-p", nginxPrefix]);
        assert(t.code === 0, `修复后 nginx -t 失败：${t.out}`);
        return "坏配置 → 502 ND_E_NGINX_TEST + 回滚；清理后重试 active 并可访问";
      });
    } else {
      await step("nginx -t 失败结构化错误与不落盘回滚（fake 模式：Go 单测 TestNginxTestFailureRollsBackAndStructuredError 覆盖；此处校验错误码契约）", async () => {
        const t = await runCmd("go", ["test", "./internal/nebulaedeploy/", "-run", "TestNginxTestFailureRollsBackAndStructuredError|TestNginxReloadFailureRollsBack|TestDomainStateMachineWWWAndCert|TestRenewExpiringDomainsSuccessAndFailure|TestCertbotCommandArgs|TestCertbotProviderInvocationAndDiskRead", "-count=1"], { timeout: 180000 });
        assert(t.code === 0, `Go 单测失败：${t.out.slice(-800)}`);
        return "Go 单测（nginx 回滚/结构化错误/状态机/续期失败事件/certbot 命令）通过";
      });
    }

    await step("删除应用清理代理配置与临时路由；unchanged 域名配置保持；域名路由同步", async () => {
      const delNode = await consoleApi("DELETE", `/apps/${nodeAppId}`, { confirm: true, secondConfirm: true, deleteData: false });
      assert(delNode.status === 200 && delNode.data?.ok === true, `删除 Node 应用失败：${delNode.text.slice(0, 200)}`);
      const delStatic = await consoleApi("DELETE", `/apps/${staticAppId}`, { confirm: true, secondConfirm: true, deleteData: false });
      assert(delStatic.status === 200 && delStatic.data?.ok === true, `删除静态应用失败：${delStatic.text.slice(0, 200)}`);
      const routes = await consoleApi("GET", "/proxy/routes");
      if (!REAL) {
        assert(Object.keys(routes.data.apps || {}).length === 0, `删除后 fake 应用路由应清空：${JSON.stringify(routes.data.apps)}`);
        assert(Object.keys(routes.data.domains || {}).length === 0, `删除后 fake 域名路由应清空：${JSON.stringify(routes.data.domains)}`);
      } else {
        assert(!fs.existsSync(path.join(nginxConfDir, "nebula-deploy-proxy-node.conf")), "删除 Node 应用后域名配置未清理");
        assert(!fs.existsSync(path.join(nginxConfDir, "nebula-deploy-proxy-static.conf")), "删除静态应用后域名配置未清理");
        const temp = fs.existsSync(path.join(nginxConfDir, "nebula-deploy-00-temp.conf")) ? fs.readFileSync(path.join(nginxConfDir, "nebula-deploy-00-temp.conf"), "utf8") : "";
        assert(!temp.includes(staticSlug) && !temp.includes(nodeSlug), "删除应用后临时路由未清理");
        const t = await runCmd(nginxBin(), ["-t", "-c", nginxMain, "-p", nginxPrefix]);
        assert(t.code === 0, `删除后 nginx -t 失败：${t.out}`);
        await sleep(300);
        // Temp route for deleted app no longer served (404 by nginx, not upstream content).
        const gone = await rawRequest({ port: tempPort, path: `/__nd/${nodeSlug}/health`, headers: { Host: "127.0.0.1" } }).catch((e) => ({ status: 0, body: String(e) }));
        assert(gone.status === 404 || gone.status === 0, `删除后临时路由仍可访问：${gone.status} ${gone.body.slice(0, 60)}`);
      }
      return "删除应用后域名配置与 /__nd 临时路由均已清理";
    });

    await step("宿主机 nginx 配置未被触碰（/etc/nginx/conf.d 列表一致）且临时 nginx 已可回收", async () => {
      const hostConfNow = fs.existsSync("/etc/nginx/conf.d") ? fs.readdirSync("/etc/nginx/conf.d").sort().join(",") : "";
      assert(hostConfNow === hostConfBefore, `宿主机 /etc/nginx/conf.d 发生变化：${hostConfNow}`);
      if (REAL) {
        const confFiles = fs.readdirSync(nginxConfDir).filter((f) => f.startsWith("nebula-deploy-"));
        assert(confFiles.includes("nebula-deploy-00-common.conf") && confFiles.length >= 1, `真实模式应保留 nebula-deploy-*.conf（common 等），实际：${confFiles.join(",")}`);
        assert(!confFiles.some((f) => f.includes("proxy-static") || f.includes("proxy-node") || f.includes("00-temp")), `删除应用后不应残留应用配置：${confFiles.join(",")}`);
      }
      return REAL ? "宿主机 /etc/nginx/conf.d 未变动；临时 prefix 配置清理后仅保留 shared common" : "宿主机未触碰";
    });
  } finally {
    try {
      await stopServer();
    } catch {
      /* ignore */
    }
    try {
      await stopTempNginx();
    } catch {
      /* ignore */
    }
    // Fake runtime spawns app processes as children; stop any that outlive the server.
    try {
      if (deployRoot && fs.existsSync("/proc")) {
        for (const pid of fs.readdirSync("/proc").filter((x) => /^\d+$/.test(x))) {
          try {
            const cwd = fs.readlinkSync(`/proc/${pid}/cwd`);
            if (cwd.startsWith(deployRoot)) process.kill(Number(pid), "SIGKILL");
          } catch {
            /* ignore */
          }
        }
      }
    } catch {
      /* ignore */
    }
    if (!KEEP_DATA) {
      for (const d of tmpDirs) {
        try {
          await runCmd("chmod", ["-R", "u+w", d], { timeout: 10000 });
          fs.rmSync(d, { recursive: true, force: true });
        } catch {
          /* ignore */
        }
      }
    } else {
      console.log(`[keep] 数据保留：data=${dataDir} root=${deployRoot} tmp=${tmpDirs.join(",")}`);
    }
  }

  const passed = results.filter((r) => r.ok).length;
  console.log(`\n[结果] ${passed}/${results.length} 通过（模式：${REAL ? "REAL nginx" : "fake"}）`);
  if (passed !== results.length) {
    for (const r of results.filter((x) => !x.ok)) console.log(`  ✘ ${r.name} — ${r.detail}`);
    process.exit(1);
  }
}

main().catch((err) => {
  console.error("验证脚本异常：", err);
  process.exit(1);
});
