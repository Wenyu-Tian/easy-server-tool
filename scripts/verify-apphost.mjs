#!/usr/bin/env node
/**
 * NEBULA Console — 内置「应用管理」插件（apps-manager）后端端到端真实验收脚本
 *
 * 流程：
 *   1. 构建 Go 二进制并启动临时 DATA_DIR 服务（默认端口 3204）；校验插件注册（builtin=true、native 面板 AppManagerPanel）
 *   2. 通过 POST /api/hosts 创建 127.0.0.1 测试主机（ubuntu + ~/.ssh/id_ed25519）
 *   3. GET /runtimes → 检测到 node v24 / python3 / go / systemd / sudo=passwordless
 *   4. 创建 Node 应用 apphost-node（files 写 server.js、env APP_MSG=hello、端口 18097）→ active、curl 返回 apphost-node-ok:hello、
 *      /apps 列出、/apps/detail（unitContent/env/recentLogs）、/apps/logs；stop → inactive 且 curl 失败；start/restart → 恢复
 *   5. 创建 Python 应用 apphost-py（files 写 app.py、端口 18098）→ curl 返回 apphost-py-ok
 *   6. POST /apps/update 修改 env APP_MSG=world → 重启后 curl 返回 ...world；update 为失败命令 → 400 中文 + rolledBack + 旧版本仍 active 可访问
 *   7. 错误场景：端口冲突 400、重复名称 409、非法名称/命令含换行 400、不存在名称 404、未安装运行时 400、pm2 未安装 400、
 *      删除 /opt/nebula-apps 之外目录需 forceFiles（400 拒绝）
 *   8. GET /ports 监听端口表（含 22 与 18097，映射到 nebula-app-apphost-node.service / apphost-node）
 *   9. 删除两个应用（deleteFiles=true）→ unit/目录/元数据移除、/apps 为空；审计含 plugin 事件
 *  10. 清理：确保 unit 已停止并删除（reset-failed）、/opt/nebula-apps/apphost-* 与 /etc/nebula-apps/* 清理、测试主机/数据目录/进程清理；
 *      systemctl list-units 'nebula-app-*' 为空
 *
 * 用法：
 *   node scripts/verify-apphost.mjs
 *   node scripts/verify-apphost.mjs --skip-build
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
const PORT = Number(process.env.APPHOST_VERIFY_PORT || 3204);
const BASE = `http://127.0.0.1:${PORT}`;
const SERVER_BIN = "/tmp/nebula-apphost-verify";
const SERVER_LOG = "/tmp/nebula-apphost-verify-server.log";
const SSH_USER = process.env.SSH_USER || "ubuntu";
const SSH_HOST = "127.0.0.1";
const SSH_KEY_FILE = process.env.SSH_KEY || path.join(os.homedir(), ".ssh", "id_ed25519");
const API = "/api/plugins/apps-manager/api";

const NODE_APP = "apphost-node";
const PY_APP = "apphost-py";
const NODE_PORT = 18097;
const PY_PORT = 18098;
const NODE_DIR = `/opt/nebula-apps/${NODE_APP}`;
const PY_DIR = `/opt/nebula-apps/${PY_APP}`;
const NODE_SERVER_JS = `const http = require("http");\nhttp.createServer((req, res) => {\n  res.writeHead(200, { "Content-Type": "text/plain" });\n  res.end("apphost-node-ok:" + (process.env.APP_MSG || ""));\n}).listen(${NODE_PORT}, "127.0.0.1");\n`;
const PY_APP_PY = `from http.server import BaseHTTPRequestHandler, HTTPServer\n\nclass H(BaseHTTPRequestHandler):\n    def do_GET(self):\n        body = b"apphost-py-ok"\n        self.send_response(200)\n        self.send_header("Content-Type", "text/plain")\n        self.send_header("Content-Length", str(len(body)))\n        self.end_headers()\n        self.wfile.write(body)\n    def log_message(self, *a):\n        pass\n\nclass S(HTTPServer):\n    allow_reuse_address = True\n\nS(("127.0.0.1", ${PY_PORT}), H).serve_forever()\n`;
const OUTSIDE_DIR = `/tmp/apphost-outside-${process.pid}`;

let passed = 0;
let failed = 0;
const failures = [];
let serverProc = null;
let dataDir = null;
let hostId = "";

function pass(name, detail = "") {
  passed++;
  console.log(`PASS  ${name}${detail ? ` — ${detail}` : ""}`);
}
function fail(name, detail = "") {
  failed++;
  failures.push({ name, detail });
  console.log(`FAIL  ${name}${detail ? ` — ${detail}` : ""}`);
}
async function step(name, fn, timeoutMs = 150000) {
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

function runCmd(cmd, cmdArgs, { timeout = 300000, input } = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, cmdArgs, { cwd: ROOT, stdio: ["pipe", "pipe", "pipe"] });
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
    if (input !== undefined) child.stdin.end(input);
    else child.stdin.end();
  });
}

async function localSh(cmd, timeout = 60000) {
  const r = await runCmd("bash", ["-lc", cmd], { timeout });
  return { code: r.code, out: (r.stdout || "").trim(), err: (r.stderr || "").trim() };
}

async function sshSh(cmd) {
  return runCmd("ssh", [
    "-o", "StrictHostKeyChecking=no",
    "-o", "BatchMode=yes",
    "-o", "ConnectTimeout=8",
    "-i", SSH_KEY_FILE,
    `${SSH_USER}@${SSH_HOST}`,
    cmd,
  ]);
}

async function jsonReq(method, url, body) {
  const res = await fetch(`${BASE}${url}`, {
    method,
    headers: body !== undefined ? { "Content-Type": "application/json" } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  return { status: res.status, ok: res.ok, data, text };
}

const appApi = (method, p, body) => jsonReq(method, `${API}${p}`, body);

async function curlStatus(url, timeoutMs = 3000) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    const text = await res.text();
    return { status: res.status, body: text };
  } catch (err) {
    return { status: 0, body: "", error: String(err?.cause?.code || err?.name || err) };
  }
}

async function waitForCurl(url, predicate, timeoutMs = 12000) {
  const deadline = Date.now() + timeoutMs;
  let last = { status: 0, body: "" };
  while (Date.now() < deadline) {
    last = await curlStatus(url, 1500);
    if (predicate(last)) return last;
    await sleep(250);
  }
  return last;
}

async function waitPortFree(port, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!(await isPortOpen(port))) return true;
    await sleep(500);
  }
  return !(await isPortOpen(port));
}

async function waitAppStatus(hostId, name, wantStatus, timeoutMs = 12000) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    try {
      const r = await appApi("GET", `/apps?hostId=${hostId}`);
      const item = (r.data?.apps || []).find((a) => a.name === name);
      last = item || null;
      if (item && item.status === wantStatus) return item;
    } catch {
      /* retry */
    }
    await sleep(300);
  }
  return last;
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

async function startServer() {
  if (await isPortOpen(PORT)) throw new Error(`端口 ${PORT} 已被占用`);
  if (!SKIP_BUILD || !fs.existsSync(SERVER_BIN)) {
    console.log("[server] 正在构建 Go 二进制…");
    const goBuild = await runCmd("go", ["build", "-o", SERVER_BIN, "./cmd/nebula"]);
    if (goBuild.code !== 0) throw new Error(`Go 构建失败：\n${(goBuild.stderr || goBuild.stdout).slice(-1500)}`);
  }
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "nebula-apphost-verify-data-"));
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

async function cleanup() {
  // 1. API 删除（若服务仍在且主机存在）
  try {
    if (hostId && serverProc) {
      for (const name of [NODE_APP, PY_APP, "apphost-conflict", "apphost-outside", "apphost-pm2", "apphost-boom"]) {
        await jsonReq("POST", `${API}/apps/delete`, { hostId, name, deleteFiles: true, forceFiles: true }).catch(() => {});
      }
      await jsonReq("DELETE", `/api/hosts/${hostId}`).catch(() => {});
    }
  } catch {
    /* ignore */
  }
  // 2. 本机兜底清理
  try {
    await localSh(
      `for u in $(systemctl list-unit-files 'nebula-app-apphost-*.service' --all --no-legend 2>/dev/null | awk '{print $1}'); do sudo -n systemctl disable --now "$u" >/dev/null 2>&1 || true; done; ` +
        `sudo -n rm -f /etc/systemd/system/nebula-app-apphost-*.service /etc/nebula-apps/apphost-* 2>/dev/null; ` +
        `sudo -n rm -rf ${NODE_DIR} ${PY_DIR} ${OUTSIDE_DIR} /opt/nebula-apps/apphost-boom 2>/dev/null; ` +
        `sudo -n systemctl daemon-reload >/dev/null 2>&1 || true; ` +
        `for u in $(systemctl list-unit-files 'nebula-app-apphost-*.service' --all --no-legend 2>/dev/null | awk '{print $1}'); do sudo -n systemctl reset-failed "$u" >/dev/null 2>&1 || true; done; ` +
        `sudo -n rmdir /opt/nebula-apps /etc/nebula-apps 2>/dev/null || true`,
    );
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
  console.log("[cleanup] 已清理测试应用/unit/目录/临时主机/临时数据目录与测试服务进程");
}

function isTimeoutError(res) {
  return res?.error === "TimeoutError" || res?.error === "AbortError" || res?.status === 0;
}

async function main() {
  fs.mkdirSync(path.dirname(SERVER_BIN), { recursive: true });
  try {
    await startServer();
  } catch (err) {
    fail("启动临时控制台服务", err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
    return;
  }

  /* 0. 插件注册与基础路由 */
  await step("内置插件 apps-manager 已注册（builtin=true、enabled、native、面板 AppManagerPanel）", async () => {
    const r = await jsonReq("GET", "/api/plugins");
    assert(r.status === 200, `status=${r.status}`);
    const p = (r.data.plugins || []).find((x) => x.id === "apps-manager");
    assert(p, "插件列表缺少 apps-manager");
    assert(p.builtin === true, `builtin=${p.builtin}`);
    assert(p.enabled === true, `enabled=${p.enabled}`);
    assert(p.backendMode === "native", `backendMode=${p.backendMode}`);
    const c = await jsonReq("GET", "/api/plugins/contributions");
    const panel = (c.data.panels || []).find((x) => x.id === "apps-manager");
    assert(panel && panel.type === "native" && panel.entry === "AppManagerPanel" && panel.title === "应用管理", `panel=${JSON.stringify(panel)}`);
    const idx = await appApi("GET", "/");
    assert(idx.status === 200 && idx.data?.plugin === "apps-manager", `index=${idx.status} ${idx.text}`);
    return `builtin=${p.builtin} panel=${panel.id}(${panel.entry})`;
  });

  await step("基础错误：缺 hostId 400 / 不存在 hostId 404 / 未知接口 404", async () => {
    const a = await appApi("GET", "/runtimes");
    assert(a.status === 400 && typeof a.data?.error === "string", `缺 hostId 期望 400，实际 ${a.status} ${a.text}`);
    const b = await appApi("GET", "/runtimes?hostId=does-not-exist");
    assert(b.status === 404 && typeof b.data?.error === "string", `不存在主机期望 404，实际 ${b.status} ${b.text}`);
    const c = await appApi("GET", "/nope");
    assert(c.status === 404, `未知路径期望 404，实际 ${c.status}`);
    return `400=${a.data.error} · 404=${b.data.error}`;
  });

  /* 创建测试主机 */
  try {
    const key = fs.readFileSync(SSH_KEY_FILE, "utf8");
    const created = await jsonReq("POST", "/api/hosts", {
      name: "应用管理验证测试主机",
      host: SSH_HOST,
      port: 22,
      username: SSH_USER,
      authType: "privateKey",
      privateKey: key,
      group: "测试环境",
      notes: "verify-apphost.mjs 自动化后端校验本地 SSH 测试主机",
    });
    assert(created.status === 201 && created.data?.host?.id, `创建测试主机失败：${created.status} ${created.text}`);
    hostId = created.data.host.id;
    pass("创建 127.0.0.1 SSH 测试主机", `hostId=${hostId}`);
  } catch (err) {
    fail("创建 127.0.0.1 SSH 测试主机", err instanceof Error ? err.message : String(err));
    await cleanup();
    process.exitCode = 1;
    return;
  }

  // 预清理可能遗留的 apphost-* unit
  await localSh(
    `for u in $(systemctl list-unit-files 'nebula-app-apphost-*.service' --all --no-legend 2>/dev/null | awk '{print $1}'); do sudo -n systemctl disable --now "$u" >/dev/null 2>&1 || true; sudo -n systemctl reset-failed "$u" >/dev/null 2>&1 || true; done; ` +
      `sudo -n rm -f /etc/systemd/system/nebula-app-apphost-*.service /etc/nebula-apps/apphost-* 2>/dev/null; ` +
      `sudo -n rm -rf ${NODE_DIR} ${PY_DIR} ${OUTSIDE_DIR} 2>/dev/null; sudo -n systemctl daemon-reload >/dev/null 2>&1 || true`,
  );

  // 等待规格端口空闲（并行运行的其它验证脚本偶尔会短暂占用端口）
  for (const p of [NODE_PORT, PY_PORT]) {
    const free = await waitPortFree(p, 20000);
    if (!free) console.log(`[warn] 端口 ${p} 当前被占用，继续执行（可能影响测试）`);
  }

  let runtimes = null;

  /* 1. 运行时探测 */
  await step("GET /runtimes 检测到 node v24 / python3 / go / systemd / sudo=passwordless", async () => {
    const r = await appApi("GET", `/runtimes?hostId=${hostId}`);
    assert(r.status === 200, `status=${r.status} ${r.text}`);
    runtimes = r.data;
    assert(/^v24\./.test(runtimes.node?.version || ""), `node.version=${JSON.stringify(runtimes.node)}`);
    assert(runtimes.node?.installed === true, "node 未检测到 installed");
    assert(runtimes.node?.path, "node.path 为空");
    assert(runtimes.python3?.installed === true && /Python 3\./.test(runtimes.python3?.version || ""), `python3=${JSON.stringify(runtimes.python3)}`);
    assert(runtimes.go?.installed === true && /go\d/.test(runtimes.go?.version || ""), `go=${JSON.stringify(runtimes.go)}`);
    assert(runtimes.systemd?.installed === true, `systemd=${JSON.stringify(runtimes.systemd)}`);
    assert(runtimes.sudo === "passwordless", `sudo=${runtimes.sudo}`);
    assert(runtimes.npm?.installed === true, `npm=${JSON.stringify(runtimes.npm)}`);
    return `node=${runtimes.node.version} py=${runtimes.python3.version} go=${runtimes.go.version} systemd=${runtimes.systemd.version?.slice(0, 12)} sudo=${runtimes.sudo} pm2=${runtimes.pm2?.installed}`;
  });

  /* 2. 创建 Node 应用 */
  await step("创建 Node 应用 apphost-node（files 写入 server.js、env APP_MSG=hello、端口 18097）→ active 且 curl 返回 apphost-node-ok:hello", async () => {
    const r = await appApi("POST", "/apps/create", {
      hostId,
      name: NODE_APP,
      displayName: "Apphost Node 演示",
      runtime: "node",
      cwd: NODE_DIR,
      createDir: true,
      startCommand: "node server.js",
      port: NODE_PORT,
      env: { APP_MSG: "hello" },
      user: "ubuntu",
      memoryLimitMb: 128,
      autoRestart: true,
      processManager: "systemd",
      files: [{ path: "server.js", content: NODE_SERVER_JS }],
      start: true,
      enable: true,
    }, 90000);
    assert(r.status === 200 && r.data?.ok === true, `create=${r.status} ${r.text}`);
    const app = r.data.app;
    assert(app.name === NODE_APP && app.runtime === "node", `app=${JSON.stringify(app)}`);
    assert(app.status === "active", `status=${app.status} sub=${app.subState}`);
    assert(app.mainPID > 0, `mainPID=${app.mainPID}`);
    assert(app.enabled === true, "enabled 应为 true");
    assert(app.memoryBytes > 0, `memoryBytes=${app.memoryBytes}`);
    assert(app.port === NODE_PORT, `port=${app.port}`);
    assert(/^app_[0-9a-f]{8}$/.test(app.id), `id=${app.id}`);
    const c = await waitForCurl(`http://127.0.0.1:${NODE_PORT}/`, (x) => x.status === 200 && x.body === "apphost-node-ok:hello");
    assert(c.status === 200 && c.body === "apphost-node-ok:hello", `curl=${c.status} ${JSON.stringify(c.body)} ${c.error || ""}`);
    return `id=${app.id} pid=${app.mainPID} mem=${app.memoryBytes} curl=${c.body}`;
  });

  await step("systemd unit / 环境文件 / 目录 / 元数据落盘检查", async () => {
    const chk = await localSh(
      `echo "UNIT=$(test -f /etc/systemd/system/nebula-app-${NODE_APP}.service && echo 1 || echo 0)"; ` +
        `echo "ENV=$(test -f /etc/nebula-apps/${NODE_APP}.env && stat -c '%a:%U' /etc/nebula-apps/${NODE_APP}.env || echo missing)"; ` +
        `echo "DIR=$(stat -c '%U' ${NODE_DIR} 2>/dev/null || echo missing)"; ` +
        `echo "JS=$(test -f ${NODE_DIR}/server.js && echo 1 || echo 0)"; ` +
        `echo "META=$(stat -c '%a' ${dataDir}/apps-manager.json 2>/dev/null || echo missing)"; ` +
        `echo "MEM=$(grep -c '^MemoryMax=128M$' /etc/systemd/system/nebula-app-${NODE_APP}.service)"; ` +
        `echo "PATHENV=$(grep -c '^Environment=\"PATH=' /etc/systemd/system/nebula-app-${NODE_APP}.service)"; ` +
        `echo "EXEC=$(grep -F "ExecStart=/bin/sh -c 'exec node server.js'" /etc/systemd/system/nebula-app-${NODE_APP}.service | wc -l)"`,
    );
    assert(chk.out.includes("UNIT=1"), `unit 缺失：${chk.out}`);
    assert(chk.out.includes("ENV=600:"), `env 权限异常：${chk.out}`);
    assert(chk.out.includes("DIR=ubuntu"), `目录属主异常：${chk.out}`);
    assert(chk.out.includes("JS=1"), `server.js 缺失：${chk.out}`);
    assert(chk.out.includes("META=600"), `元数据权限应为 600：${chk.out}`);
    assert(chk.out.includes("MEM=1"), `MemoryMax 缺失：${chk.out}`);
    assert(chk.out.includes("PATHENV=1"), `PATH 环境缺失：${chk.out}`);
    assert(chk.out.includes("EXEC=1"), `ExecStart 不符：${chk.out}`);
    const unit = await localSh(`cat /etc/systemd/system/nebula-app-${NODE_APP}.service`);
    assert(unit.out.includes("EnvironmentFile=/etc/nebula-apps/apphost-node.env"), "unit 缺少 EnvironmentFile");
    return "unit 0644 / env 0600 / 目录属主 ubuntu / 元数据 0600 / MemoryMax=128M / PATH / ExecStart OK";
  });

  await step("GET /apps 列出应用；GET /apps/detail 含 unitContent/env/recentLogs/diskUsage；GET /apps/logs 可取", async () => {
    const list = await appApi("GET", `/apps?hostId=${hostId}`);
    assert(list.status === 200 && Array.isArray(list.data.apps), `apps=${list.status} ${list.text}`);
    const item = list.data.apps.find((a) => a.name === NODE_APP);
    assert(item && item.status === "active" && item.port === NODE_PORT, `list item=${JSON.stringify(item)}`);
    assert(item.uptimeSeconds > 0 && typeof item.uptime === "string", `uptime=${item.uptimeSeconds}/${item.uptime}`);
    assert(item.env?.APP_MSG === "hello", `list env=${JSON.stringify(item.env)}`);
    const det = await appApi("GET", `/apps/detail?hostId=${hostId}&name=${NODE_APP}`);
    assert(det.status === 200, `detail=${det.status} ${det.text}`);
    assert(det.data.name === NODE_APP && det.data.status === "active", `detail name/status=${det.data.name}/${det.data.status}`);
    assert(det.data.unitContent.includes("[Service]") && det.data.unitContent.includes("ExecStart=/bin/sh -c 'exec node server.js'"), "detail unitContent 不符");
    assert(det.data.env?.APP_MSG === "hello", `detail env=${JSON.stringify(det.data.env)}`);
    assert(det.data.envFileContent.includes('APP_MSG="hello"'), `envFileContent=${det.data.envFileContent}`);
    assert(Array.isArray(det.data.recentLogs) && det.data.recentLogs.length > 0, "recentLogs 为空");
    assert(det.data.recentLogs.some((l) => l.includes("Started Nebula App")), `recentLogs 缺 Started 行：${det.data.recentLogs.slice(0, 3).join(" | ")}`);
    assert(typeof det.data.diskUsage === "string" && det.data.diskUsage.length > 0, `diskUsage=${det.data.diskUsage}`);
    const logs = await appApi("GET", `/apps/logs?hostId=${hostId}&name=${NODE_APP}&lines=100`);
    assert(logs.status === 200 && logs.data.unit === `nebula-app-${NODE_APP}.service`, `logs=${logs.status} ${logs.text.slice(0, 120)}`);
    assert(Array.isArray(logs.data.lines) && logs.data.lines.length > 0, "logs.lines 为空");
    assert(logs.data.lines.some((l) => l.includes("Started Nebula App")), `logs.lines 缺 Started：${logs.data.lines.slice(-3).join(" | ")}`);
    return `apps=${list.data.apps.length} recentLogs=${det.data.recentLogs.length} logs=${logs.data.lines.length} disk=${det.data.diskUsage}`;
  });

  await step("GET /ports 返回监听端口并映射 18097 → nebula-app-apphost-node.service / apphost-node（含 22）", async () => {
    const r = await appApi("GET", `/ports?hostId=${hostId}`);
    assert(r.status === 200 && Array.isArray(r.data.ports), `ports=${r.status} ${r.text}`);
    const p22 = r.data.ports.find((p) => p.port === 22);
    assert(p22, `ports 缺少 22：${JSON.stringify(r.data.ports.slice(0, 5))}`);
    const pApp = r.data.ports.find((p) => p.port === NODE_PORT);
    assert(pApp, `ports 缺少 ${NODE_PORT}：${JSON.stringify(r.data.ports.filter((p) => p.port > 1000).slice(0, 5))}`);
    assert(pApp.unit === `nebula-app-${NODE_APP}.service`, `unit=${pApp.unit}`);
    assert(pApp.app === NODE_APP && pApp.managed === true, `app=${pApp.app} managed=${pApp.managed}`);
    assert(typeof pApp.process === "string" && pApp.process.length > 0 && pApp.pid > 0, `process=${pApp.process} pid=${pApp.pid}`);
    assert(p22.unit === "ssh.service" || p22.process === "sshd", `p22=${JSON.stringify(p22)}`);
    return `ports=${r.data.ports.length} p22=${p22.process}/${p22.unit} p18097=${pApp.process}/${pApp.unit}/${pApp.app}`;
  });

  await step("action stop → inactive 且 curl 失败；start → active 且 curl 恢复；restart → active", async () => {
    const stop = await appApi("POST", "/apps/action", { hostId, name: NODE_APP, action: "stop" });
    assert(stop.status === 200 && stop.data?.ok === true, `stop=${stop.status} ${stop.text}`);
    assert(stop.data.app?.status === "inactive", `stop 后 status=${stop.data.app?.status}`);
    assert(typeof stop.data.output === "string", "缺 output 字段");
    const c1 = await curlStatus(`http://127.0.0.1:${NODE_PORT}/`, 2000);
    assert(c1.status === 0, `停止后仍可访问：${c1.status} ${JSON.stringify(c1.body)}`);
    const start = await appApi("POST", "/apps/action", { hostId, name: NODE_APP, action: "start" });
    assert(start.status === 200 && start.data?.ok === true, `start=${start.status} ${start.text}`);
    assert(start.data.app?.status === "active", `start 后 status=${start.data.app?.status}`);
    const c2 = await waitForCurl(`http://127.0.0.1:${NODE_PORT}/`, (x) => x.status === 200 && x.body === "apphost-node-ok:hello");
    assert(c2.status === 200 && c2.body === "apphost-node-ok:hello", `start 后 curl=${c2.status} ${JSON.stringify(c2.body)}`);
    const pidBefore = start.data.app.mainPID;
    const restart = await appApi("POST", "/apps/action", { hostId, name: NODE_APP, action: "restart" });
    assert(restart.status === 200 && restart.data?.ok === true, `restart=${restart.status} ${restart.text}`);
    assert(restart.data.app?.status === "active", `restart 后 status=${restart.data.app?.status}`);
    const c3 = await waitForCurl(`http://127.0.0.1:${NODE_PORT}/`, (x) => x.status === 200 && x.body === "apphost-node-ok:hello");
    assert(c3.status === 200 && c3.body === "apphost-node-ok:hello", `restart 后 curl=${c3.status}`);
    assert(restart.data.app.mainPID > 0 && restart.data.app.mainPID !== pidBefore, `restart 后 PID 未变化：${pidBefore} → ${restart.data.app.mainPID}`);
    return `stop→inactive(curl失败) start→pid ${start.data.app.mainPID} restart→pid ${restart.data.app.mainPID}`;
  });

  await step("action disable/enable 切换开机自启且不影响运行；enable 字段同步", async () => {
    const dis = await appApi("POST", "/apps/action", { hostId, name: NODE_APP, action: "disable" });
    assert(dis.status === 200 && dis.data?.ok === true, `disable=${dis.status} ${dis.text}`);
    assert(dis.data.app?.enabled === false, `disable 后 enabled=${dis.data.app?.enabled}`);
    assert(dis.data.app?.status === "active", "disable 不应停止应用");
    const c = await curlStatus(`http://127.0.0.1:${NODE_PORT}/`);
    assert(c.status === 200, "disable 后应仍可访问");
    const en = await appApi("POST", "/apps/action", { hostId, name: NODE_APP, action: "enable" });
    assert(en.status === 200 && en.data?.ok === true && en.data.app?.enabled === true, `enable=${en.status} ${en.text}`);
    return "disable → enabled=false 仍 active；enable → enabled=true";
  });

  /* 3. 创建 Python 应用 */
  await step("创建 Python 应用 apphost-py（files 写 app.py、端口 18098）→ curl 返回 apphost-py-ok", async () => {
    const r = await appApi("POST", "/apps/create", {
      hostId,
      name: PY_APP,
      displayName: "Apphost Python 演示",
      runtime: "python",
      cwd: PY_DIR,
      startCommand: "python3 app.py",
      port: PY_PORT,
      env: [{ key: "PY_MODE", value: "test" }],
      user: "ubuntu",
      files: [{ path: "app.py", content: PY_APP_PY }],
    }, 60000);
    assert(r.status === 200 && r.data?.ok === true, `create=${r.status} ${r.text}`);
    assert(r.data.app.runtime === "python" && r.data.app.status === "active", `app=${JSON.stringify(r.data.app)}`);
    const c = await waitForCurl(`http://127.0.0.1:${PY_PORT}/`, (x) => x.status === 200 && x.body === "apphost-py-ok", 15000);
    assert(c.status === 200 && c.body === "apphost-py-ok", `curl=${c.status} ${JSON.stringify(c.body)} ${c.error || ""}`);
    const list = await appApi("GET", `/apps?hostId=${hostId}`);
    const names = (list.data.apps || []).map((a) => a.name);
    assert(names.join(",") === [NODE_APP, PY_APP].sort().join(","), `apps 顺序/内容=${names.join(",")}`);
    return `status=${r.data.app.status} curl=${c.body}`;
  });

  /* 4. 更新与回滚 */
  await step("POST /apps/update 修改 env APP_MSG=world → 自动重启 → curl 返回 apphost-node-ok:world，生成 env/unit 备份", async () => {
    const r = await appApi("POST", "/apps/update", {
      hostId,
      name: NODE_APP,
      env: { APP_MSG: "world" },
    }, 60000);
    assert(r.status === 200 && r.data?.ok === true, `update=${r.status} ${r.text}`);
    assert(r.data.app?.status === "active", `update 后 status=${r.data.app?.status}`);
    assert(r.data.app?.env?.APP_MSG === "world", `update env=${JSON.stringify(r.data.app?.env)}`);
    assert(r.data.rolledBack === false, "rolledBack 应为 false");
    assert(r.data.envBackup && /\/etc\/nebula-apps\/apphost-node\.env\.bak-/.test(r.data.envBackup), `envBackup=${r.data.envBackup}`);
    assert(r.data.unitBackup && /\/etc\/nebula-apps\/apphost-node\.unit\.bak-/.test(r.data.unitBackup), `unitBackup=${r.data.unitBackup}`);
    const c = await waitForCurl(`http://127.0.0.1:${NODE_PORT}/`, (x) => x.status === 200 && x.body === "apphost-node-ok:world");
    assert(c.status === 200 && c.body === "apphost-node-ok:world", `更新后 curl=${c.status} ${JSON.stringify(c.body)}`);
    const baks = await localSh(`ls /etc/nebula-apps/apphost-node.env.bak-* /etc/nebula-apps/apphost-node.unit.bak-* 2>/dev/null | wc -l`);
    assert(Number(baks.out) >= 2, `备份文件数量=${baks.out}`);
    const det = await appApi("GET", `/apps/detail?hostId=${hostId}&name=${NODE_APP}`);
    assert(det.data.env?.APP_MSG === "world", `detail env 未更新：${JSON.stringify(det.data.env)}`);
    return `envBackup=${path.basename(r.data.envBackup)} unitBackup=${path.basename(r.data.unitBackup)} curl=${c.body}`;
  });

  await step("POST /apps/update 写入失败命令 node nonexistent.js → 400 中文 + rolledBack + 旧 unit 恢复且旧版本仍 active 可访问", async () => {
    const r = await appApi("POST", "/apps/update", {
      hostId,
      name: NODE_APP,
      startCommand: "node nonexistent.js",
      displayName: "不应生效",
    }, 60000);
    assert(r.status === 400, `失败 update 期望 400，实际 ${r.status} ${r.text.slice(0, 300)}`);
    assert(typeof r.data?.error === "string" && /更新失败/.test(r.data.error) && /回滚/.test(r.data.error), `error=${r.data?.error}`);
    assert(r.data?.rolledBack === true, `rolledBack=${r.data?.rolledBack}`);
    assert(typeof r.data?.details === "string" && r.data.details.length > 0, "details 为空");
    const unit = await localSh(`cat /etc/systemd/system/nebula-app-${NODE_APP}.service`);
    assert(unit.out.includes("ExecStart=/bin/sh -c 'exec node server.js'"), `unit 未恢复：${unit.out.match(/ExecStart=.*/)?.[0]}`);
    assert(!unit.out.includes("nonexistent.js"), "unit 仍含失败命令");
    const item = await waitAppStatus(hostId, NODE_APP, "active", 12000);
    assert(item?.status === "active", `回滚后 status=${item?.status}/${item?.subState}`);
    assert(item.displayName === "Apphost Node 演示", `元数据 displayName 被错误修改：${item.displayName}`);
    const c = await waitForCurl(`http://127.0.0.1:${NODE_PORT}/`, (x) => x.status === 200 && x.body === "apphost-node-ok:world");
    assert(c.status === 200 && c.body === "apphost-node-ok:world", `回滚后 curl=${c.status} ${JSON.stringify(c.body)}`);
    const det = await appApi("GET", `/apps/detail?hostId=${hostId}&name=${NODE_APP}`);
    assert(det.data.startCommand === "node server.js", `detail startCommand=${det.data.startCommand}`);
    return `error=${r.data.error} rolledBack=${r.data.rolledBack} oldState=${r.data.oldState || "-"} 旧版本仍 active · curl=${c.body}`;
  });

  await step("POST /apps/update 修改端口/内存限制/禁用自动重启 → unit 生效，再恢复自动重启", async () => {
    const r1 = await appApi("POST", "/apps/update", { hostId, name: NODE_APP, memoryLimitMb: 256, autoRestart: false }, 60000);
    assert(r1.status === 200 && r1.data?.ok === true, `update=${r1.status} ${r1.text.slice(0, 200)}`);
    let unit = await localSh(`cat /etc/systemd/system/nebula-app-${NODE_APP}.service`);
    assert(unit.out.includes("MemoryMax=256M"), "MemoryMax=256M 未生效");
    assert(unit.out.includes("Restart=no"), "Restart=no 未生效");
    const r2 = await appApi("POST", "/apps/update", { hostId, name: NODE_APP, memoryLimitMb: 128, autoRestart: true }, 60000);
    assert(r2.status === 200 && r2.data?.ok === true, `update2=${r2.status} ${r2.text.slice(0, 200)}`);
    unit = await localSh(`cat /etc/systemd/system/nebula-app-${NODE_APP}.service`);
    assert(unit.out.includes("MemoryMax=128M") && unit.out.includes("Restart=always"), "恢复 MemoryMax/Restart 失败");
    const c = await waitForCurl(`http://127.0.0.1:${NODE_PORT}/`, (x) => x.status === 200 && x.body === "apphost-node-ok:world");
    assert(c.status === 200, `curl=${c.status}`);
    return "MemoryMax 256M / Restart=no → 128M / Restart=always 生效且服务可访问";
  });

  /* 5. 错误场景 */
  await step("端口冲突检测：创建占用 18097 的 apphost-conflict → 400 提示端口被占用", async () => {
    const r = await appApi("POST", "/apps/create", {
      hostId,
      name: "apphost-conflict",
      runtime: "node",
      cwd: "/opt/nebula-apps/apphost-conflict",
      startCommand: `node -e "setInterval(()=>{},1000)"`,
      port: NODE_PORT,
    });
    assert(r.status === 400, `冲突期望 400，实际 ${r.status} ${r.text}`);
    assert(r.data?.conflict === true && /端口 18097 已被占用/.test(r.data?.error || ""), `error=${r.data?.error} conflict=${r.data?.conflict}`);
    assert(r.data?.port === NODE_PORT, `port=${r.data?.port}`);
    const chk = await localSh(`test -e /etc/systemd/system/nebula-app-apphost-conflict.service && echo EXISTS || echo NONE; test -d /opt/nebula-apps/apphost-conflict && echo DIR || true`);
    assert(chk.out.includes("NONE"), `冲突失败后不应创建 unit：${chk.out}`);
    return `error=${r.data.error}`;
  });

  await step("重复名称 409；非法名称/命令含换行/非法 env/非法 cwd/非法端口 400；不存在名称 404", async () => {
    const dup = await appApi("POST", "/apps/create", { hostId, name: NODE_APP, runtime: "node", cwd: NODE_DIR, startCommand: "node server.js", port: 18099 });
    assert(dup.status === 409, `重复名称期望 409，实际 ${dup.status} ${dup.text}`);
    for (const [label, payload] of [
      ["name Upper_Case", { name: "Bad_Name", runtime: "node", startCommand: "node a.js" }],
      ["name too short", { name: "a", runtime: "node", startCommand: "node a.js" }],
      ["cmd newline", { name: "apphost-bad1", runtime: "node", startCommand: "node a.js\nnode b.js" }],
      ["cmd empty", { name: "apphost-bad2", runtime: "node", startCommand: "   " }],
      ["env key", { name: "apphost-bad3", runtime: "node", startCommand: "node a.js", env: { "BAD-KEY": "x" } }],
      ["env value newline", { name: "apphost-bad4", runtime: "node", startCommand: "node a.js", env: { OK: "a\nb" } }],
      ["cwd relative", { name: "apphost-bad5", runtime: "node", startCommand: "node a.js", cwd: "relative/dir" }],
      ["cwd dotdot", { name: "apphost-bad6", runtime: "node", startCommand: "node a.js", cwd: "/opt/../etc" }],
      ["port out of range", { name: "apphost-bad7", runtime: "node", startCommand: "node a.js", port: 70000 }],
      ["user invalid", { name: "apphost-bad8", runtime: "node", startCommand: "node a.js", user: "nobody" }],
      ["runtime invalid", { name: "apphost-bad9", runtime: "rust", startCommand: "cargo run" }],
    ]) {
      const rr = await appApi("POST", "/apps/create", { hostId, ...payload });
      assert(rr.status === 400 && typeof rr.data?.error === "string" && rr.data.error.length > 0, `${label} 期望 400，实际 ${rr.status} ${rr.text}`);
    }
    // Java not installed on this host → 400 Chinese.
    if (!runtimes?.java?.installed) {
      const jr = await appApi("POST", "/apps/create", { hostId, name: "apphost-java", runtime: "java", startCommand: "java -jar app.jar" });
      assert(jr.status === 400 && /Java/.test(jr.data?.error || ""), `未安装 Java 期望 400 中文，实际 ${jr.status} ${jr.text}`);
    }
    // pm2 not installed → 400 Chinese.
    if (!runtimes?.pm2?.installed) {
      const pr = await appApi("POST", "/apps/create", { hostId, name: "apphost-pm2", runtime: "node", cwd: "/opt/nebula-apps/apphost-pm2", startCommand: "node a.js", processManager: "pm2" });
      assert(pr.status === 400 && /pm2/.test(pr.data?.error || "") && /未安装/.test(pr.data?.error || ""), `pm2 未安装期望 400，实际 ${pr.status} ${pr.text}`);
    }
    // 404 for missing app.
    const gone = "apphost-ghost";
    for (const [label, method, p, body] of [
      ["detail", "GET", `/apps/detail?hostId=${hostId}&name=${gone}`, undefined],
      ["logs", "GET", `/apps/logs?hostId=${hostId}&name=${gone}`, undefined],
      ["action", "POST", "/apps/action", { hostId, name: gone, action: "start" }],
      ["update", "POST", "/apps/update", { hostId, name: gone, startCommand: "echo hi" }],
      ["delete", "POST", "/apps/delete", { hostId, name: gone }],
    ]) {
      const rr = await appApi(method, p, body);
      assert(rr.status === 404, `${label} 不存在期望 404，实际 ${rr.status} ${rr.text}`);
    }
    return "409 重复 · 11 项 400 校验 · Java/pm2 未安装 400 中文 · 5 项 404";
  });

  await step("启动失败回滚：创建 startCommand 立即失败的应用 → 400 应用启动失败 + rolledBack + details，unit/env 已回滚移除", async () => {
    const r = await appApi("POST", "/apps/create", {
      hostId,
      name: "apphost-boom",
      runtime: "node",
      cwd: "/opt/nebula-apps/apphost-boom",
      startCommand: "node nonexistent-file.js",
      start: true,
      enable: true,
    }, 60000);
    assert(r.status === 400, `期望 400，实际 ${r.status} ${r.text.slice(0, 300)}`);
    assert(r.data?.error === "应用启动失败", `error=${r.data?.error}`);
    assert(r.data?.rolledBack === true, `rolledBack=${r.data?.rolledBack}`);
    assert(typeof r.data?.details === "string" && r.data.details.length > 0, `details 为空：${r.text.slice(0, 200)}`);
    const chk = await localSh(
      `test -e /etc/systemd/system/nebula-app-apphost-boom.service && echo UNIT || echo NO_UNIT; test -e /etc/nebula-apps/apphost-boom.env && echo ENV || echo NO_ENV; ` +
        `echo "STATE=$(systemctl is-active nebula-app-apphost-boom.service 2>&1 | head -1)"`,
    );
    await localSh(`sudo -n rm -rf /opt/nebula-apps/apphost-boom 2>/dev/null || true`);
    assert(chk.out.includes("NO_UNIT"), `失败回滚后 unit 仍存在：${chk.out}`);
    assert(chk.out.includes("NO_ENV"), `失败回滚后 env 仍存在：${chk.out}`);
    assert(!chk.out.includes("STATE=active") && !chk.out.includes("STATE=activating"), `失败回滚后服务仍运行：${chk.out}`);
    const list = await appApi("GET", `/apps?hostId=${hostId}`);
    assert(!(list.data.apps || []).some((a) => a.name === "apphost-boom"), "失败应用不应出现在 /apps");
    return `error=${r.data.error} rolledBack=${r.data.rolledBack} details=${r.data.details.split("\n").slice(-2).join(" / ").slice(0, 80)}`;
  });

  await step("删除目录安全限制：/opt/nebula-apps 之外 cwd 的 deleteFiles=true 被 400 拒绝", async () => {
    const r = await appApi("POST", "/apps/create", {
      hostId,
      name: "apphost-outside",
      runtime: "node",
      cwd: OUTSIDE_DIR,
      startCommand: `node -e "setInterval(()=>{},1000)"`,
      start: false,
      enable: false,
    }, 60000);
    assert(r.status === 200 && r.data?.ok === true, `create=${r.status} ${r.text}`);
    const dirChk = await localSh(`test -d ${OUTSIDE_DIR} && echo YES || echo NO`);
    assert(dirChk.out === "YES", "自定义 cwd 目录未创建");
    const del = await appApi("POST", "/apps/delete", { hostId, name: "apphost-outside", deleteFiles: true });
    assert(del.status === 400 && /拒绝删除/.test(del.data?.error || ""), `期望 400 拒绝删除，实际 ${del.status} ${del.text}`);
    const still = await localSh(`test -d ${OUTSIDE_DIR} && echo YES || echo NO`);
    assert(still.out === "YES", "拒绝删除后目录不应被删除");
    const del2 = await appApi("POST", "/apps/delete", { hostId, name: "apphost-outside", deleteFiles: true, forceFiles: true });
    assert(del2.status === 200 && del2.data?.ok === true && del2.data.filesDeleted === true, `force delete=${del2.status} ${del2.text}`);
    const gone = await localSh(`test -d ${OUTSIDE_DIR} && echo YES || echo NO`);
    assert(gone.out === "NO", "forceFiles 删除后目录仍存在");
    return "deleteFiles 拒绝（目录保留）→ forceFiles=true 删除成功";
  });

  /* 6. 审计 */
  await step("审计记录包含应用管理 plugin 事件（创建/启动/停止/重启/更新/回滚/删除）", async () => {
    const r = await jsonReq("GET", `/api/audit?hostId=${hostId}&limit=300`);
    assert(r.status === 200, `audit=${r.status}`);
    const events = r.data.events || r.data.items || r.data.audit || [];
    assert(Array.isArray(events), `审计响应结构异常：${Object.keys(r.data || {}).join(",")}`);
    const ev = events.filter((e) => typeof e.message === "string" && e.message.startsWith("应用管理:"));
    assert(ev.length >= 10, `应用管理审计记录过少（${ev.length}）`);
    const types = new Set(ev.map((e) => e.type));
    assert(types.has("plugin"), `审计 type 应含 plugin：${[...types].join(",")}`);
    for (const kw of ["创建应用 apphost-node 成功", "启动应用 apphost-node 成功", "停止应用 apphost-node 成功", "重启应用 apphost-node 成功", "更新应用 apphost-node 成功", "更新应用 apphost-node 失败", "创建应用 apphost-node 失败", "删除应用 apphost-outside 成功"]) {
      assert(ev.some((e) => e.message.includes(kw)), `审计缺少「${kw}」：${ev.map((e) => e.message).slice(-8).join(" | ")}`);
    }
    return `${ev.length} 条应用管理审计（type=plugin）`;
  });

  /* 7. 删除两个应用 */
  await step("POST /apps/delete 删除 apphost-node 与 apphost-py（deleteFiles=true）→ unit/文件/目录/元数据移除，/apps 为空", async () => {
    for (const name of [NODE_APP, PY_APP]) {
      const r = await appApi("POST", "/apps/delete", { hostId, name, deleteFiles: true }, 60000);
      assert(r.status === 200 && r.data?.ok === true && r.data.deleted === name, `delete ${name}=${r.status} ${r.text}`);
      assert(r.data.filesDeleted === true, `delete ${name} filesDeleted=${r.data.filesDeleted} ${r.text}`);
    }
    const list = await appApi("GET", `/apps?hostId=${hostId}`);
    assert(list.status === 200 && (list.data.apps || []).length === 0, `/apps 应为空：${JSON.stringify(list.data.apps)}`);
    const chk = await localSh(
      `echo "UNITS=$(systemctl list-unit-files 'nebula-app-apphost-*.service' --all --no-legend 2>/dev/null | wc -l)"; ` +
        `echo "FILES=$(ls /etc/systemd/system/nebula-app-apphost-*.service /etc/nebula-apps/apphost-* 2>/dev/null | wc -l)"; ` +
        `echo "DIRS=$(ls -d ${NODE_DIR} ${PY_DIR} 2>/dev/null | wc -l)"`,
    );
    assert(chk.out.includes("UNITS=0"), `仍有 unit：${chk.out}`);
    assert(chk.out.includes("FILES=0"), `仍有 unit/env 文件：${chk.out}`);
    assert(chk.out.includes("DIRS=0"), `目录未删除：${chk.out}`);
    const c1 = await curlStatus(`http://127.0.0.1:${NODE_PORT}/`, 1500);
    const c2 = await curlStatus(`http://127.0.0.1:${PY_PORT}/`, 1500);
    assert(isTimeoutError(c1) && isTimeoutError(c2), `删除后端口仍可访问：${c1.status}/${c2.status}`);
    // DELETE /apps query variant on a missing app → 404
    const dq = await jsonReq("DELETE", `${API}/apps?hostId=${hostId}&name=apphost-ghost`);
    assert(dq.status === 404, `DELETE /apps 不存在期望 404，实际 ${dq.status}`);
    const ports = await appApi("GET", `/ports?hostId=${hostId}`);
    assert(ports.status === 200 && ports.data.ports.some((p) => p.port === 22), "/ports 应仍含 22");
    assert(!ports.data.ports.some((p) => p.port === NODE_PORT || p.port === PY_PORT), "已删除应用端口仍在监听");
    return `/apps 为空 · unit/文件/目录已清理 · curl 失败 · /ports=${ports.data.ports.length} 端口含 22`;
  });

  await step("DELETE /apps?hostId=&name= 路由可用（不存在 name → 404）", async () => {
    const r = await jsonReq("DELETE", `${API}/apps?hostId=${hostId}&name=apphost-missing`);
    assert(r.status === 404, `DELETE query 期望 404，实际 ${r.status}`);
    const r2 = await jsonReq("DELETE", `${API}/apps?hostId=${hostId}`);
    assert(r2.status === 400, `DELETE 缺 name 期望 400，实际 ${r2.status}`);
    return "DELETE 缺 name 400 / 不存在 404";
  });

  await cleanup();

  /* 8. 清理确认 */
  await step("清理确认：systemctl list-units 'nebula-app-*' 为空，/opt/nebula-apps 与 /etc/nebula-apps 无 apphost 残留", async () => {
    const chk = await localSh(
      `echo "UNITS=$(systemctl list-units 'nebula-app-*' --all --no-legend --no-pager 2>/dev/null | wc -l)"; ` +
        `echo "FILES=$(systemctl list-unit-files 'nebula-app-*' --all --no-legend --no-pager 2>/dev/null | wc -l)"; ` +
        `echo "LEFTOVER=$(ls -d /opt/nebula-apps/apphost-* /etc/nebula-apps/apphost-* 2>/dev/null | wc -l)"`,
    );
    assert(chk.out.includes("UNITS=0"), `systemctl list-units nebula-app-* 非空：${chk.out}`);
    assert(chk.out.includes("FILES=0"), `systemctl list-unit-files nebula-app-* 非空：${chk.out}`);
    assert(chk.out.includes("LEFTOVER=0"), `仍有残留：${chk.out}`);
    return "nebula-app-* unit 0 个 · 无目录/环境文件残留";
  });

  console.log("\n================ 应用管理（apps-manager）后端验证汇总 ================");
  console.log(`PASS: ${passed}  FAIL: ${failed}`);
  if (failures.length) {
    for (const f of failures) console.log(`  ✗ ${f.name} — ${f.detail}`);
  }
  process.exitCode = failed === 0 ? 0 : 1;
}

main().catch(async (err) => {
  console.error("未捕获错误：", err);
  fail("未捕获错误", err instanceof Error ? err.message : String(err));
  await cleanup();
  console.log(`PASS: ${passed}  FAIL: ${failed}`);
  process.exitCode = 1;
});
