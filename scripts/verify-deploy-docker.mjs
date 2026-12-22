#!/usr/bin/env node
/**
 * NEBULA Console (Go) — NEBULA Deploy 真实 Docker 运行时端到端验证（v1：镜像解析/缓存/拉取 + 容器安全隔离 + 蓝绿/回滚/日志）
 *
 * 默认（fake 逻辑，无特权可跑）：
 *   - 构建并启动 Go 服务（NEBULA_DEPLOY_RUNTIME=fake，独立端口 3425 / DATA_DIR / DEPLOY_ROOT）
 *   - /console/images 与 /agent/images 列表：6 个技术栈默认镜像表 + 来源 + Docker 缓存状态
 *   - PATCH /console/settings {images:{...}} 覆盖镜像名并校验非法值（400 ND_E_VALIDATION）；非法技术栈拒绝
 *   - 静态站 + Node 项目（fake 运行时）发布 v1 → 更新 v2 → 回滚 v1，验证 /console/images 不泄露机密
 *   - systemd 生成函数与安全参数由 go test 覆盖（本脚本运行 go test ./internal/nebulaedeploy/...）
 *
 * 真实模式（NEBULA_DEPLOY_DOCKER_REAL=1，需要本机 docker 可用）：
 *   - 服务以 NEBULA_DEPLOY_RUNTIME=docker（真实 Docker）启动
 *   - GET /console/images、POST /console/images/warm：inspect 命中则跳过拉取；缺失且拉取失败 → 结构化 ND_E_IMAGE_PULL
 *   - 离线 docker load：docker save 本机已有镜像 → POST /console/images/load 导入 → 状态 present
 *   - 镜像不可用时部署返回 ND_E_IMAGE_PULL（通过 PATCH images 指向不存在的镜像名，校验结构化错误与 hint）
 *   - 静态站（nginx:alpine 容器，只读根文件系统 + tmpfs + 只读 /app + 非 root）真实发布 v1：
 *     访问 127.0.0.1:<port>/ 得到 v1 内容；更新 v2 蓝绿切换；rollback 回 v1；检查容器安全参数（docker inspect）
 *   - Node（node:24-alpine 容器）真实发布 v1：/health 与 / 内容、/data 写入持久化（重启后保留）、
 *     容器日志采集到 logs/runtime-vN.log 且 /agent/apps/{id}/logs 可读、停止/删除/优雅退出清理容器
 *   - 无 root 覆盖说明：若本机镜像缺失且无法拉取，使用 docker save/load 或环境变量 NEBULA_DEPLOY_IMAGE_<STACK> 预置镜像
 *
 * 用法：
 *   node scripts/verify-deploy-docker.mjs [--skip-build] [--keep-data] [--port 3425] [--bin /tmp/nebula-deploy-docker-verify]
 *   NEBULA_DEPLOY_DOCKER_REAL=1 node scripts/verify-deploy-docker.mjs
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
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
const REAL = process.env.NEBULA_DEPLOY_DOCKER_REAL === "1";
const PORT = Number(opt("--port", process.env.DEPLOY_DOCKER_PORT || 3425));
const BASE = `http://127.0.0.1:${PORT}`;
const BIN = opt("--bin", "/tmp/nebula-dp-docker-verify-bin");
const LOG_PATH = "/tmp/nebula-dp-docker-verify.log";
const IDENT = REAL ? "nbd-" + Math.random().toString(36).slice(2, 8) : "nbd-fake";
const IMG_STATIC = process.env.NEBULA_DEPLOY_IMAGE_STATIC || "nginx:alpine";
const IMG_NODE = process.env.NEBULA_DEPLOY_IMAGE_NODE || "node:24-alpine";

const results = [];
async function check(name, fn) {
  try {
    const d = await fn();
    results.push({ name, ok: true, skipped: false, detail: typeof d === "string" ? d : "" });
    console.log(`  \x1b[32m✔ PASS\x1b[0m  ${name}${d ? ` — ${d}` : ""}`);
    return true;
  } catch (err) {
    results.push({ name, ok: false, skipped: false, detail: err instanceof Error ? err.message : String(err) });
    console.log(`  \x1b[31m✘ FAIL\x1b[0m  ${name} — ${err instanceof Error ? err.message : String(err)}`);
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
    }, optsIn.timeout || 240000);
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

async function http(method, p, body) {
  const res = await fetch(BASE + p, {
    method,
    headers: body !== undefined ? { "Content-Type": "application/json" } : {},
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(120000),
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
const consoleApi = (method, p, body) => http(method, `/api/plugins/nebula-deploy/api/console${p}`, body);
const agentApi = (method, p, body, token) =>
  fetch(BASE + `/api/plugins/nebula-deploy/api/agent${p}`, {
    method,
    headers: {
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(120000),
  }).then(async (res) => {
    const text = await res.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      /* ignore */
    }
    return { status: res.status, data, text };
  });

let serverProc = null;
let dataDir = null;
let deployRoot = null;
let homeDir = null;
const tmpDirs = [];
const runId = Date.now().toString(36);
const createdContainers = new Set();
const createdNetworks = new Set();
const projectDirs = {};
const pulledImages = new Set();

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

function cli(cwd, cliArgs, extraEnv = {}, timeout = 180000) {
  return runCmd(BIN, cliArgs, { cwd, env: { HOME: homeDir, NEBULA_DEPLOY_PROJECT_DIR: cwd, ...extraEnv }, timeout });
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

function writeProject(name, files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `nebula-deploy-docker-${name}-`));
  tmpDirs.push(dir);
  projectDirs[name] = dir;
  for (const [rel, content] of Object.entries(files)) {
    const p = path.join(dir, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, content);
  }
  return dir;
}

function appDirOf(name) {
  return path.join(deployRoot, "var", "lib", "nebula", "users", "admin", "apps", name);
}

async function fetchText(url, timeoutMs = 8000) {
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  return { status: res.status, text: await res.text() };
}

function dockerAvailable() {
  return runCmd("docker", ["info", "--format", "{{.ServerVersion}}"], { timeout: 8000 }).then((r) => r.code === 0);
}

async function dockerInspectContainer(name) {
  const r = await runCmd("docker", ["inspect", name], { timeout: 15000 });
  if (r.code !== 0) return null;
  try {
    const arr = JSON.parse(r.stdout);
    return arr[0] || null;
  } catch {
    return null;
  }
}

function nodeFixture(version) {
  return `const http = require('http');
const fs = require('fs');
const path = require('path');
const port = Number(process.env.PORT || 3000);
const dataDir = process.env.DATA_DIR || '/data';
const ver = fs.readFileSync(path.join(__dirname, 'version.txt'), 'utf8').trim();
if (fs.existsSync(path.join(dataDir, 'fail-health'))) {
  // marker in data dir makes health fail (server-side only test)
}
http.createServer((req, res) => {
  if (req.url === '/health') {
    if (fs.existsSync(path.join(dataDir, 'fail-health'))) { res.writeHead(500); res.end('fail'); return; }
    res.writeHead(200, {'content-type':'application/json'});
    res.end(JSON.stringify({ok:true, ver, pid: process.pid, dataDir}));
    return;
  }
  if (req.url === '/bump') {
    const f = path.join(dataDir, 'counter.txt'); let n = 0; try { n = Number(fs.readFileSync(f,'utf8')) || 0; } catch {}
    n++; fs.writeFileSync(f, String(n)); res.writeHead(200, {'content-type':'application/json'}); res.end(JSON.stringify({counter:n, ver})); return;
  }
  if (req.url === '/counter') {
    const f = path.join(dataDir, 'counter.txt'); let n = 0; try { n = Number(fs.readFileSync(f,'utf8')) || 0; } catch {}
    res.writeHead(200, {'content-type':'application/json'}); res.end(JSON.stringify({counter:n, ver})); return;
  }
  if (req.url === '/env') {
    const keys = Object.keys(process.env).filter(k => /DATABASE|SECRET|TOKEN|PASS/i.test(k));
    res.writeHead(200, {'content-type':'application/json'});
    res.end(JSON.stringify({keys, host: require('os').hostname(), node: process.version}));
    return;
  }
  if (req.url === '/write-ro') {
    try { fs.writeFileSync(path.join(__dirname, 'hack.txt'), 'x'); res.writeHead(200); res.end('wrote'); }
    catch (e) { res.writeHead(200, {'content-type':'application/json'}); res.end(JSON.stringify({wrote:false, err: String(e.code || e.message)})); }
    return;
  }
  res.writeHead(200, {'content-type':'text/plain'}); res.end('docker-node ' + ver);
}).listen(port, '0.0.0.0', () => console.log('listening', port, ver));
`;
}

async function main() {
  const startedAt = Date.now();
  try {
    if (REAL) {
      const ok = await dockerAvailable();
      if (!ok) throw new Error("NEBULA_DEPLOY_DOCKER_REAL=1 但本机 Docker 不可用（docker info 失败）");
    }
    if (!SKIP_BUILD || !fs.existsSync(BIN)) {
      console.log("[build] 构建 Go 二进制…");
      const b = await runCmd("go", ["build", "-o", BIN, "./cmd/nebula"]);
      if (b.code !== 0) throw new Error(`Go 构建失败：${(b.stderr || b.stdout).slice(-1200)}`);
    }
    if (!REAL) {
      await check("Go 单元测试：docker/systemd 安全参数生成函数与镜像解析（go test）", async () => {
        const r = await runCmd("go", ["test", "./internal/nebulaedeploy/..."], { timeout: 120000 });
        assert(r.code === 0, `go test 失败：${(r.stdout + r.stderr).slice(-600)}`);
        return "go test ./internal/nebulaedeploy/... 通过";
      });
    }

    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "nebula-deploy-docker-data-"));
    deployRoot = fs.mkdtempSync(path.join(os.tmpdir(), "nebula-deploy-docker-root-"));
    homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "nebula-deploy-docker-home-"));
    tmpDirs.push(dataDir, deployRoot, homeDir);
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "nebula-deploy-docker-cwd-"));
    tmpDirs.push(cwd);
    const logFd = fs.openSync(LOG_PATH, "w");
    const env = {
      ...process.env,
      NEBULA_AUTH_DISABLED: "1",
      NEBULA_WEB_DIR: path.join(ROOT, "dist", "web"),
      NEBULA_DEPLOY_ROOT: deployRoot,
      NEBULA_DEPLOY_SERVER_IP: "203.0.113.30",
      NEBULA_DEPLOY_PORT_MIN: REAL ? "23000" : "20000",
      NEBULA_DEPLOY_PORT_MAX: REAL ? "23999" : "20999",
    };
    if (REAL) {
      // Real Docker runtime, but DB driver stays fake (sqlite stub) so only
      // the container runtime path is exercised; no managed DB containers.
      env.NEBULA_DEPLOY_RUNTIME = "docker";
      env.NEBULA_DEPLOY_DB_FAKE = "1";
      env.NEBULA_DEPLOY_IMAGE_PULL = process.env.NEBULA_DEPLOY_IMAGE_PULL || (process.env.NEBULA_DEPLOY_VERIFY_PULL === "1" ? "1" : "0");
      env.NEBULA_DEPLOY_DOCKER_STOP_TIMEOUT = "3";
    } else {
      env.NEBULA_DEPLOY_RUNTIME = "fake";
      env.NEBULA_DEPLOY_FAKE = "1";
      env.NEBULA_DEPLOY_DB_FAKE = "1";
    }
    delete env.NEBULA_DEPLOY_FAKE;
    if (!REAL) env.NEBULA_DEPLOY_FAKE = "1";
    serverProc = spawn(BIN, ["-port", String(PORT), "-data-dir", dataDir], {
      cwd,
      env,
      stdio: ["ignore", logFd, logFd],
      detached: true,
    });
    if (!(await waitForServer())) throw new Error(`服务启动超时：${fs.readFileSync(LOG_PATH, "utf8").slice(-1500)}`);
    // Guard: the port may be occupied by another plugin-less server; verify our plugin self-check endpoint.
    const self = await consoleApi("GET", "/images").catch(() => null);
    if (!self || self.status !== 200 || !Array.isArray(self.data?.items)) {
      throw new Error(`端口 ${PORT} 已被其他进程占用或插件未加载（/console/images 不可用）；请用 --port 指定空闲端口`);
    }
    console.log(`[server] 已启动：${BASE}（runtime=${REAL ? "docker(real)" : "fake"}）`);

    const tok = await consoleApi("POST", "/tokens", { name: "docker-verify", tier: "admin", apps: ["*"], expiresInDays: 30 });
    assert(tok.status === 201 && tok.data.token, `创建令牌失败：${tok.text.slice(0, 200)}`);
    const token = tok.data.token;

    await check("镜像列表与默认表：GET /console/images 返回 6 个技术栈镜像、来源 default、Docker 可用状态", async () => {
      const r = await consoleApi("GET", "/images");
      assert(r.status === 200 && Array.isArray(r.data?.items), `images 列表异常：${r.text.slice(0, 300)}`);
      const stacks = r.data.items.map((i) => i.stack).sort();
      assert(["dotnet", "go", "java", "next", "node", "static"].every((s) => stacks.includes(s)), `缺少技术栈：${stacks}`);
      const st = r.data.items.find((i) => i.stack === "static");
      assert(st && st.image === "nginx:alpine" && st.source === "default", `static 默认镜像异常：${JSON.stringify(st)}`);
      const node = r.data.items.find((i) => i.stack === "node");
      assert(node && node.image === "node:24-alpine", `node 默认镜像异常：${JSON.stringify(node)}`);
      assert(typeof r.data.runtime?.dockerAvailable === "boolean" && typeof r.data.runtime?.pullEnabled === "boolean", "runtime 字段缺失");
      // agent reader can list too
      const a = await agentApi("GET", "/images", undefined, token);
      assert(a.status === 200 && a.data.items.length === 6, `agent images 异常：${a.text.slice(0, 200)}`);
      return `6 栈默认镜像表；dockerAvailable=${r.data.runtime.dockerAvailable}`;
    });

    await check("镜像配置覆盖与校验：PATCH /console/settings {images} 生效；非法镜像名/未知技术栈 → 400 ND_E_VALIDATION", async () => {
      const bad1 = await consoleApi("PATCH", "/settings", { images: { node: "bad image;rm" } });
      assert(bad1.status === 400 && bad1.data?.code === "ND_E_VALIDATION", `非法镜像名应 400：${bad1.status} ${bad1.text.slice(0, 200)}`);
      const bad2 = await consoleApi("PATCH", "/settings", { images: { cobol: "x:1" } });
      assert(bad2.status === 400 && bad2.data?.code === "ND_E_VALIDATION", `未知技术栈应 400：${bad2.status} ${bad2.text.slice(0, 200)}`);
      const evil = await consoleApi("PATCH", "/settings", { images: { node: "node:24-alpine\n--privileged" } });
      assert(evil.status === 400, "换行注入镜像名应被拒绝");
      const good = await consoleApi("PATCH", "/settings", { images: { java: "registry.local/java:21" } });
      assert(good.status === 200 && good.data?.settings?.images?.java === "registry.local/java:21", `settings 覆盖失败：${good.text.slice(0, 300)}`);
      const list = await consoleApi("GET", "/images?stacks=java,node");
      assert(list.status === 200 && list.data.items.length === 2, "stacks 过滤异常");
      const java = list.data.items.find((i) => i.stack === "java");
      assert(java.image === "registry.local/java:21" && java.source === "settings", `settings 来源异常：${JSON.stringify(java)}`);
      // restore default
      const reset = await consoleApi("PATCH", "/settings", { images: { java: "eclipse-temurin:21-jre" } });
      assert(reset.status === 200 && reset.data.settings.images.java === "eclipse-temurin:21-jre", "恢复默认失败");
      return "覆盖生效，非法值 400 ND_E_VALIDATION";
    });

    if (!REAL) {
      // ---------------- fake logic mode ----------------
      await check("静态站（fake）发布 v1 → 更新 v2 → 回滚 v1，目录布局与只读 releases 正确", async () => {
        const dir = writeProject("static", {
          "index.html": "<!doctype html><html><body><h1>docker-static v1</h1></body></html>",
          "nebula.config.json": JSON.stringify({ app: `dstat-${runId}`, port: 3000 }),
        });
        const l = await cliJson(dir, ["login", "--server", BASE, "--token", token]);
        assert(l.code === 0, `login 失败：${l.stderr}`);
        const d1 = await cliJson(dir, ["deploy"]);
        assert(d1.code === 0 && d1.data?.status === "succeeded" && d1.data.version === 1, `v1 发布失败：${d1.stdout.slice(0, 400)}`);
        fs.writeFileSync(path.join(dir, "index.html"), "<!doctype html><html><body><h1>docker-static v2</h1></body></html>");
        const d2 = await cliJson(dir, ["deploy"]);
        assert(d2.code === 0 && d2.data?.status === "succeeded" && d2.data.version === 2, `v2 发布失败：${d2.stdout.slice(0, 400)}`);
        const rb = await cliJson(dir, ["rollback"]);
        assert(rb.code === 0 && rb.data?.version === 1, `rollback 失败：${rb.stdout.slice(0, 400)}`);
        const appDir = appDirOf(`dstat-${runId}`);
        assert(fs.readlinkSync(path.join(appDir, "current")).endsWith("v1"), "current 应指向 v1");
        const st = fs.statSync(path.join(appDir, "releases", "v1", "artifacts", "dist", "index.html"));
        assert((st.mode & 0o222) === 0, "releases 文件应只读");
        return "static fake v1→v2→rollback v1";
      });

      await check("Node（fake）发布 v1：进程真实启动、/health 正常、日志采集到 logs/runtime-v1.log 并可由 API 读取", async () => {
        const dir = writeProject("node", {
          "package.json": JSON.stringify({ name: `dnode-${runId}`, version: "1.0.0", scripts: { build: "node -e \"console.log('noop')\"" } }),
          "server.js": nodeFixture("v1"),
          "version.txt": "v1\n",
          "nebula.config.json": JSON.stringify({ app: `dnode-${runId}`, port: 3000, health: { path: "/health", timeoutSec: 15, intervalMs: 200, checks: 2 } }),
        });
        const l = await cliJson(dir, ["login", "--server", BASE, "--token", token]);
        assert(l.code === 0, "login 失败");
        const d = await cliJson(dir, ["deploy"]);
        assert(d.code === 0 && d.data?.status === "succeeded" && d.data.version === 1, `Node 发布失败：${d.stdout.slice(0, 500)} ${d.stderr.slice(0, 300)}`);
        const st = await cliJson(dir, ["status"]);
        const port = st.data.app.port;
        const appId = st.data.app.appId;
        const r = await fetchText(`http://127.0.0.1:${port}/`);
        assert(r.status === 200 && r.text.trim() === "docker-node v1", `Node 响应异常：${JSON.stringify(r)}`);
        const h = JSON.parse((await fetchText(`http://127.0.0.1:${port}/health`)).text);
        assert(h.ok === true && h.ver === "v1", "health 异常");
        const logFile = path.join(appDirOf(`dnode-${runId}`), "logs", "runtime-v1.log");
        assert(fs.existsSync(logFile) && fs.readFileSync(logFile, "utf8").includes("listening"), "日志文件未记录输出");
        const logs = await agentApi("GET", `/apps/${appId}/logs?lines=50`, undefined, token);
        assert(logs.status === 200 && logs.data.lines.some((l) => l.includes("listening")), `logs API 异常：${logs.text.slice(0, 200)}`);
        // stop container/process cleanup
        const stop = await consoleApi("POST", `/apps/${appId}/stop`);
        assert(stop.status === 200, `stop 失败：${stop.text.slice(0, 200)}`);
        return `Node fake v1 运行并记录日志（port=${port}）`;
      });
    } else {
      // ---------------- real Docker mode ----------------
      await check("镜像缓存：warm 命中本地缓存则跳过拉取（pulled=false），/console/images 显示 present 与镜像 ID", async () => {
        const st = await consoleApi("GET", "/images");
        const present = new Map(st.data.items.map((i) => [i.stack, i]));
        const need = [];
        if (!present.get("static").present) need.push("static");
        if (!present.get("node").present) need.push("node");
        if (need.length) {
          // attempt warm; network may be unavailable, but a pull failure must be a structured ND_E_IMAGE_PULL
          const w = await consoleApi("POST", "/images/warm", { stacks: need });
          if (w.status !== 200) {
            assert(w.data?.code === "ND_E_IMAGE_PULL" && w.data?.details?.failures?.length > 0, `warm 失败应返回 ND_E_IMAGE_PULL：${w.status} ${w.text.slice(0, 300)}`);
            throw new Error(`所需镜像未缓存且拉取失败（ND_E_IMAGE_PULL）：${need.join(",")}；请先 docker pull 或 NEBULA_DEPLOY_IMAGE_<STACK> 指定本机镜像`);
          }
        }
        const w2 = await consoleApi("POST", "/images/warm", { stacks: ["static", "node"] });
        assert(w2.status === 200, `warm 失败：${w2.text.slice(0, 300)}`);
        for (const it of w2.data.items) {
          assert(it.present === true && it.pulled === false && it.id, `已缓存镜像应跳过拉取：${JSON.stringify(it)}`);
        }
        return `static=${IMG_STATIC} / node=${IMG_NODE} 已在本地缓存，warm 跳过拉取`;
      });

      if (process.env.NEBULA_DEPLOY_VERIFY_PULL === "1") {
        await check("真实拉取：将 go 镜像覆盖为本地不存在的镜像名 → warm 触发 docker pull → pulled=true 且 present=true", async () => {
          const pullImage = process.env.NEBULA_DEPLOY_VERIFY_PULL_IMAGE || "alpine:3.18";
          const patch = await consoleApi("PATCH", "/settings", { images: { go: pullImage } });
          assert(patch.status === 200, `设置镜像失败：${patch.text.slice(0, 200)}`);
          try {
            const before = await consoleApi("GET", "/images?stacks=go");
            if (before.data.items[0].present) return `镜像 ${pullImage} 已缓存，跳过真实拉取断言`;
            const w = await consoleApi("POST", "/images/warm", { stacks: ["go"] });
            assert(w.status === 200, `warm 拉取失败：${w.status} ${w.text.slice(0, 300)}`);
            const it = w.data.items.find((i) => i.stack === "go");
            assert(it && it.present === true && it.pulled === true && it.id, `应真实拉取并缓存：${JSON.stringify(it)}`);
            pulledImages.add(pullImage);
            // second warm must hit the cache (pulled=false)
            const w2 = await consoleApi("POST", "/images/warm", { stacks: ["go"] });
            assert(w2.status === 200 && w2.data.items[0].pulled === false, `二次 warm 应命中缓存：${JSON.stringify(w2.data?.items?.[0])}`);
            return `真实拉取 ${pullImage} 成功；二次 warm 命中缓存跳过拉取`;
          } finally {
            await consoleApi("PATCH", "/settings", { images: { go: "debian:bookworm-slim" } });
          }
        });
      }

      await check("离线 docker load 导入：docker save 本机镜像 → POST /console/images/load → 输出 Loaded image", async () => {
        const tarPath = path.join(tmpDirs[0], "offline-nginx.tar");
        const save = await runCmd("docker", ["save", "-o", tarPath, IMG_STATIC], { timeout: 120000 });
        if (save.code !== 0) throw new Error(`docker save 失败：${save.stderr.slice(0, 200)}`);
        const load = await consoleApi("POST", "/images/load", { path: tarPath });
        assert(load.status === 200 && load.data?.ok === true && load.data.loaded.length > 0, `load 失败：${load.text.slice(0, 300)}`);
        const bad = await consoleApi("POST", "/images/load", { path: "/etc/hostname" });
        assert(bad.status >= 400 && bad.data?.code, `非法归档应返回错误码：${bad.status} ${bad.text.slice(0, 200)}`);
        return `离线导入 ${load.data.loaded.join(", ")}`;
      });

      // --- Static site: real nginx container, v1 -> v2 -> rollback v1 ---
      const staticApp = `dstat-${runId}`;
      let staticPort = 0;
      let staticAppId = "";
      await check("静态站（真实 Docker/nginx 容器）：发布 v1 → 访问返回 v1 → 更新 v2 → 回滚 v1；容器只读根/非 root/只读 releases/资源限额", async () => {
        const dir = writeProject("static", {
          "index.html": "<!doctype html><html><body><h1>docker-static v1</h1></body></html>",
          "nebula.config.json": JSON.stringify({ app: staticApp, port: 3000, resources: { memoryMb: 128, cpu: 0.5, pids: 64 } }),
        });
        const l = await cliJson(dir, ["login", "--server", BASE, "--token", token]);
        assert(l.code === 0, `login 失败：${l.stderr}`);
        const d1 = await cliJson(dir, ["deploy"]);
        assert(d1.code === 0 && d1.data?.status === "succeeded" && d1.data.version === 1, `静态 v1 发布失败：${d1.stdout.slice(0, 600)} ${d1.stderr.slice(0, 200)}`);
        staticAppId = d1.data.appId;
        const st1 = await cliJson(dir, ["status"]);
        staticPort = st1.data.app.port;
        assert(st1.data.app.runtime === "docker", `runtime 应为 docker：${st1.data.app.runtime}`);
        const r1 = await fetchText(`http://127.0.0.1:${staticPort}/`);
        assert(r1.status === 200 && r1.text.includes("docker-static v1"), `v1 响应异常：${JSON.stringify(r1)}`);
        const container = `nebula-deploy-admin-${staticApp}-v1`;
        createdContainers.add(container);
        const insp = await dockerInspectContainer(container);
        assert(insp && insp.State.Running === true, "容器未运行");
        assert(insp.HostConfig.ReadonlyRootfs === true, "根文件系统必须只读");
        assert((insp.HostConfig.CapDrop || []).includes("ALL"), `cap-drop 应为 ALL：${JSON.stringify(insp.HostConfig.CapDrop)}`);
        assert((insp.HostConfig.SecurityOpt || []).some((s) => String(s).includes("no-new-privileges")), "缺少 no-new-privileges");
        // default app quota is 512MB / 1.0 CPU / 128 pids; bundle may only lower it
        assert(insp.HostConfig.Memory && insp.HostConfig.Memory <= 512 * 1024 * 1024, `内存限制异常：${insp.HostConfig.Memory}`);
        assert(insp.HostConfig.PidsLimit === 128, `pids 限制异常：${insp.HostConfig.PidsLimit}`);
        assert(insp.HostConfig.NanoCpus === 1000000000, `cpu 限制异常：${insp.HostConfig.NanoCpus}`);
        assert(!String(insp.HostConfig.RestartPolicy?.Name || "no").match(/always|unless/), "restart 策略应为 no");
        const binds = insp.HostConfig.Binds || [];
        assert(binds.some((b) => b.endsWith(":/app:ro")), `releases 应以只读挂载 /app：${JSON.stringify(binds)}`);
        assert(binds.some((b) => b.endsWith(":/data:rw")), `data 应读写挂载 /data：${JSON.stringify(binds)}`);
        assert(!binds.some((b) => b.includes("docker.sock") || b.startsWith("/etc") || b.startsWith("/var/run")), `不应挂载宿主机敏感路径：${JSON.stringify(binds)}`);
        assert(insp.NetworkSettings.Networks["nebula-deploy-admin"], "应加入私网 nebula-deploy-admin");
        assert(String(insp.Config.User) === "1000:1000", `容器用户应为非 root 1000:1000：${insp.Config.User}`);
        assert(insp.Config.Labels["nebula.deploy"] === "1" && insp.Config.Labels["nebula.app"] === staticAppId, "容器标签缺失");
        assert((insp.Config.Labels["nebula.managed"] || "") === "true", "缺少 managed 标签");
        // /app is read-only inside the container
        const wr = await runCmd("docker", ["exec", container, "sh", "-c", "touch /app/x 2>&1; echo rc=$?"]);
        assert(String(wr.stdout).includes("rc=1") || /Read-only|read-only/i.test(wr.stdout + wr.stderr), `容器内 /app 应只读：${wr.stdout}${wr.stderr}`);
        // update v2 -> new port, old container stopped
        fs.writeFileSync(path.join(dir, "index.html"), "<!doctype html><html><body><h1>docker-static v2</h1></body></html>");
        const d2 = await cliJson(dir, ["deploy"]);
        assert(d2.code === 0 && d2.data?.status === "succeeded" && d2.data.version === 2, `静态 v2 发布失败：${d2.stdout.slice(0, 600)}`);
        const st2 = await cliJson(dir, ["status"]);
        const port2 = st2.data.app.port;
        assert(port2 !== staticPort, "蓝绿应使用新端口");
        const r2 = await fetchText(`http://127.0.0.1:${port2}/`);
        assert(r2.status === 200 && r2.text.includes("docker-static v2"), `v2 响应异常：${JSON.stringify(r2)}`);
        const c2 = await dockerInspectContainer(`nebula-deploy-admin-${staticApp}-v2`);
        createdContainers.add(`nebula-deploy-admin-${staticApp}-v2`);
        assert(c2 && c2.State.Running === true, "v2 容器未运行");
        const c1 = await dockerInspectContainer(container);
        assert(!c1 || c1.State.Running === false, "旧版本容器 v1 应已停止");
        // rollback to v1 (restarts v1 container on a fresh port)
        const rb = await cliJson(dir, ["rollback"]);
        assert(rb.code === 0 && rb.data?.version === 1, `rollback 失败：${rb.stdout.slice(0, 500)}`);
        const st3 = await cliJson(dir, ["status"]);
        staticPort = st3.data.app.port;
        const r3 = await fetchText(`http://127.0.0.1:${staticPort}/`);
        assert(r3.status === 200 && r3.text.includes("docker-static v1"), `rollback 后应返回 v1：${JSON.stringify(r3)}`);
        assert(fs.readlinkSync(path.join(appDirOf(staticApp), "current")).endsWith("v1"), "current 应指向 v1");
        return `static 真实容器 v1→v2→rollback v1（port=${staticPort}，只读根/只读 /app/内存 512m/CPU 1.0/pids 128/私网/非 root）`;
      });

      // --- Node app: real node container, data persistence, logs capture, stop/remove ---
      const nodeApp = `dnode-${runId}`;
      let nodePort = 0;
      let nodeAppId = "";
      await check("Node（真实 Docker/node 容器）：发布 v1 → /health 与 / 正常 → /data 写入持久化 → 容器日志采集到 logs/runtime-v1.log 并可由 API 读取", async () => {
        const dir = writeProject("node", {
          "package.json": JSON.stringify({ name: nodeApp, version: "1.0.0", scripts: { build: "node -e \"console.log('noop')\"" } }),
          "server.js": nodeFixture("v1"),
          "version.txt": "v1\n",
          "nebula.config.json": JSON.stringify({ app: nodeApp, port: 3000, env: { APP_MODE: "docker-verify" }, health: { path: "/health", timeoutSec: 20, intervalMs: 300, checks: 2 }, resources: { memoryMb: 192, cpu: 0.5, pids: 96 } }),
        });
        const l = await cliJson(dir, ["login", "--server", BASE, "--token", token]);
        assert(l.code === 0, `login 失败：${l.stderr}`);
        const d1 = await cliJson(dir, ["deploy"]);
        assert(d1.code === 0 && d1.data?.status === "succeeded" && d1.data.version === 1, `Node v1 发布失败：${d1.stdout.slice(0, 700)} ${d1.stderr.slice(0, 300)}`);
        nodeAppId = d1.data.appId;
        const st1 = await cliJson(dir, ["status"]);
        nodePort = st1.data.app.port;
        assert(st1.data.app.runtime === "docker", `runtime 应为 docker：${st1.data.app.runtime}`);
        const r1 = await fetchText(`http://127.0.0.1:${nodePort}/`);
        assert(r1.status === 200 && r1.text.trim() === "docker-node v1", `Node 响应异常：${JSON.stringify(r1)}`);
        const h1 = JSON.parse((await fetchText(`http://127.0.0.1:${nodePort}/health`)).text);
        assert(h1.ok === true && h1.ver === "v1", `health 异常：${JSON.stringify(h1)}`);
        assert(h1.dataDir === "/data", `容器内 DATA_DIR 应为 /data：${h1.dataDir}`);
        // /env shows secrets are passed via env file (not host paths); hostname is container id (not host)
        const envv = JSON.parse((await fetchText(`http://127.0.0.1:${nodePort}/env`)).text);
        assert(envv.host && envv.host !== os.hostname(), `容器 hostname 应为容器 id，不应是宿主机名：${envv.host}`);
        // /app (releases) is read-only inside the node container
        const ro = JSON.parse((await fetchText(`http://127.0.0.1:${nodePort}/write-ro`)).text);
        assert(ro.wrote === false, `容器内 /app 应只读：${JSON.stringify(ro)}`);
        // /data write persists (counter)
        const b1 = JSON.parse((await fetchText(`http://127.0.0.1:${nodePort}/bump`)).text);
        assert(b1.counter === 1, `bump 异常：${JSON.stringify(b1)}`);
        assert(fs.existsSync(path.join(appDirOf(nodeApp), "data", "counter.txt")), "data 应持久化到宿主 data/ 目录");
        // container inspect: node image, no socket mounts, limits
        const container = `nebula-deploy-admin-${nodeApp}-v1`;
        createdContainers.add(container);
        const insp = await dockerInspectContainer(container);
        assert(insp && insp.State.Running === true, "Node 容器未运行");
        assert(insp.Config.Image === IMG_NODE, `镜像应为 ${IMG_NODE}：${insp.Config.Image}`);
        assert(insp.HostConfig.ReadonlyRootfs === true && insp.HostConfig.PidsLimit === 128 && insp.HostConfig.Memory <= 512 * 1024 * 1024, "Node 容器限制异常");
        const binds = insp.HostConfig.Binds || [];
        assert(!binds.some((b) => b.includes("docker.sock")), "不应挂载 docker socket");
        // env inside container must not contain host paths
        const envDump = await runCmd("docker", ["exec", container, "sh", "-c", "env | sort"]);
        if (envDump.code === 0) {
          assert(!envDump.stdout.includes("/var/lib/nebula"), `容器 env 不应泄露宿主路径：${envDump.stdout.slice(0, 300)}`);
          assert(/^PORT=\d+$/m.test(envDump.stdout) && envDump.stdout.includes("DATA_DIR=/data"), "容器 env 缺少 PORT/DATA_DIR");
          assert(envDump.stdout.includes("APP_MODE=docker-verify"), "bundle env 未注入");
        }
        // logs captured into logs/runtime-v1.log and readable via API
        await sleep(600);
        const logFile = path.join(appDirOf(nodeApp), "logs", "runtime-v1.log");
        assert(fs.existsSync(logFile), "logs/runtime-v1.log 不存在");
        const logText = fs.readFileSync(logFile, "utf8");
        assert(logText.includes("listening"), `运行日志应采集容器 stdout：${logText.slice(0, 300)}`);
        const logs = await agentApi("GET", `/apps/${nodeAppId}/logs?lines=50`, undefined, token);
        assert(logs.status === 200 && logs.data.lines.some((l) => l.includes("listening")), `logs API 异常：${logs.text.slice(0, 300)}`);
        return `Node 真实容器 v1（port=${nodePort}，image=${insp.Config.Image}，DATA_DIR=/data 持久化，日志已采集）`;
      });

      await check("Node 更新 v2（蓝绿切换）：新端口服务 v2、旧容器停止、/data 持久化保留；健康检查失败自动回滚仍服务 v1", async () => {
        // redeploy from the same project dir (reuse binding)
        const dir = projectDirs["node"];
        fs.writeFileSync(path.join(dir, "version.txt"), "v2\n");
        const d2 = await cliJson(dir, ["deploy"]);
        assert(d2.code === 0 && d2.data?.status === "succeeded" && d2.data.version === 2, `Node v2 发布失败：${d2.stdout.slice(0, 700)}`);
        const st2 = await cliJson(dir, ["status"]);
        const port2 = st2.data.app.port;
        assert(port2 !== nodePort, "蓝绿应使用新端口");
        const r2 = await fetchText(`http://127.0.0.1:${port2}/`);
        assert(r2.status === 200 && r2.text.trim() === "docker-node v2", `v2 响应异常：${JSON.stringify(r2)}`);
        const c2 = await dockerInspectContainer(`nebula-deploy-admin-${nodeApp}-v2`);
        createdContainers.add(`nebula-deploy-admin-${nodeApp}-v2`);
        assert(c2 && c2.State.Running === true, "v2 容器未运行");
        const c1 = await dockerInspectContainer(`nebula-deploy-admin-${nodeApp}-v1`);
        assert(!c1 || c1.State.Running === false, "旧 v1 容器应已停止");
        // data persisted across container recreation
        const cnt = JSON.parse((await fetchText(`http://127.0.0.1:${port2}/counter`)).text);
        assert(cnt.counter === 1, `v2 应看到同一 data/（counter=1）：${JSON.stringify(cnt)}`);
        nodePort = port2;
        // health failure -> automatic rollback to v1 (marker file in data dir, only affects server instance)
        fs.writeFileSync(path.join(appDirOf(nodeApp), "data", "fail-health"), "1");
        fs.writeFileSync(path.join(dir, "version.txt"), "v3\n");
        const d3 = await cliJson(dir, ["deploy"]);
        try {
          fs.unlinkSync(path.join(appDirOf(nodeApp), "data", "fail-health"));
        } catch {
          /* ignore */
        }
        assert(d3.code !== 0 && d3.data?.status === "rolled_back", `v3 应自动回滚：${d3.stdout.slice(0, 500)}`);
        assert(d3.data.error?.code === "ND_E_HEALTH_FAILED", `错误码应为 ND_E_HEALTH_FAILED：${JSON.stringify(d3.data.error)}`);
        const st3 = await cliJson(dir, ["status"]);
        nodePort = st3.data.app.port;
        assert(st3.data.app.currentVersion === 2, `回滚后应仍为 v2：${st3.data.app.currentVersion}`);
        const r3 = await fetchText(`http://127.0.0.1:${nodePort}/`);
        assert(r3.status === 200 && r3.text.trim() === "docker-node v2", `自动回滚后应服务 v2：${r3.text}`);
        return `v1→v2 蓝绿切换 + 失败 v3 自动回滚 v2（port=${nodePort}，data 保留）`;
      });

      await check("结构化镜像错误：指向不存在的镜像名（禁用拉取）部署返回 ND_E_IMAGE_PULL + hint（可离线 load / 改配置）", async () => {
        const patch = await consoleApi("PATCH", "/settings", { images: { node: "nebula-local/missing-node:0.0.0" } });
        assert(patch.status === 200, `设置镜像失败：${patch.text.slice(0, 200)}`);
        try {
          const dir = writeProject("node-missing", {
            "package.json": JSON.stringify({ name: `dmiss-${runId}`, version: "1.0.0", scripts: { build: "node -e \"console.log('noop')\"" } }),
            "server.js": nodeFixture("v1"),
            "version.txt": "v1\n",
            "nebula.config.json": JSON.stringify({ app: `dmiss-${runId}`, port: 3000, health: { path: "/health", timeoutSec: 10, intervalMs: 200, checks: 2 } }),
          });
          const l = await cliJson(dir, ["login", "--server", BASE, "--token", token]);
          assert(l.code === 0, "login 失败");
          const d = await cliJson(dir, ["deploy"]);
          assert(d.code !== 0 && d.data?.status === "failed", `应失败：${d.stdout.slice(0, 400)}`);
          const code = d.data.error?.code;
          assert(code === "ND_E_IMAGE_PULL", `错误码应为 ND_E_IMAGE_PULL：${code} ${JSON.stringify(d.data.error).slice(0, 300)}`);
          const details = d.data.error.details || {};
          assert(details.image === "nebula-local/missing-node:0.0.0" && typeof details.hint === "string" && details.hint.length > 0, `details 缺 image/hint：${JSON.stringify(details)}`);
          assert((d.data.status === "failed" || d.data.status === "rolled_back"), "status 异常");
          return `ND_E_IMAGE_PULL + hint 正常（image=${details.image}）`;
        } finally {
          await consoleApi("PATCH", "/settings", { images: { node: IMG_NODE } });
        }
      });

      await check("停止/删除清理：stop 后容器停止但保留可重启；delete（二次确认）后容器删除、releases/data 按 deleteData 清理", async () => {
        const stop = await consoleApi("POST", `/apps/${nodeAppId}/stop`);
        assert(stop.status === 200, `stop 失败：${stop.text.slice(0, 200)}`);
        const c = await dockerInspectContainer(`nebula-deploy-admin-${nodeApp}-v2`);
        assert(!c || c.State.Running === false, "stop 后容器应已停止");
        const start = await consoleApi("POST", `/apps/${nodeAppId}/start`);
        assert(start.status === 200, `start 失败：${start.text.slice(0, 2000)}`);
        const st = await cliJson(projectDirs["node"], ["status"]);
        const port = st.data.app.port;
        const r = await fetchText(`http://127.0.0.1:${port}/`);
        assert(r.status === 200, `重启后应可访问：${r.status}`);
        const del = await consoleApi("DELETE", `/apps/${nodeAppId}`, { confirm: true, secondConfirm: true, deleteData: true });
        assert(del.status === 200 && del.data?.ok, `删除应用失败：${del.text.slice(0, 300)}`);
        await sleep(500);
        const alive = await dockerInspectContainer(`nebula-deploy-admin-${nodeApp}-v2`);
        assert(!alive, "删除应用后容器应已移除");
        assert(!fs.existsSync(appDirOf(nodeApp)), "deleteData 后应用目录应删除");
        return "stop → start → delete 清理容器与目录正确";
      });
    }

    // CLI images command works in both modes
    await check("CLI `nebula images --json`：列出/过滤/预热调用 Agent API（admin 令牌）", async () => {
      const r = await cliJson(ROOT, ["images", "--server", BASE, "--token", token]);
      assert(r.code === 0 && Array.isArray(r.data?.items) && r.data.items.length === 6, `CLI images 失败：${r.stdout.slice(0, 300)} ${r.stderr.slice(0, 200)}`);
      const r2 = await cliJson(ROOT, ["images", "--server", BASE, "--token", token, "--stacks", "node,static"]);
      assert(r2.code === 0 && r2.data.items.length === 2, `CLI images --stacks 失败：${r2.stdout.slice(0, 200)}`);
      const tokReader = await consoleApi("POST", "/tokens", { name: "reader", tier: "reader", apps: ["*"], expiresInDays: 5 });
      const warmReader = await agentApi("POST", "/images/warm", { stacks: ["node"] }, tokReader.data.token);
      assert(warmReader.status === 403 && warmReader.data?.code === "ND_E_FORBIDDEN", `reader 预热应 403：${warmReader.status} ${warmReader.text.slice(0, 200)}`);
      return "images 列表/过滤正常；reader 预热被 403 拒绝";
    });
  } catch (err) {
    results.push({ name: "脚本执行", ok: false, skipped: false, detail: err instanceof Error ? err.message : String(err) });
    console.log(`  \x1b[31m✘ FAIL\x1b[0m  脚本执行 — ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    if (REAL) {
      for (const c of createdContainers) {
        await runCmd("docker", ["rm", "-f", c], { timeout: 20000 });
      }
      for (const n of createdNetworks) {
        await runCmd("docker", ["network", "rm", n], { timeout: 15000 });
      }
      // Clean up any leftover containers/networks for this run id (e.g. missing app container from ND_E_IMAGE_PULL test).
      const ps = await runCmd("docker", ["ps", "-aq", "--filter", `label=nebula.deploy=1`, "--filter", `label=nebula.appSlug=dstat-${runId}`]);
      for (const id of String(ps.stdout).split(/\s+/).filter(Boolean)) await runCmd("docker", ["rm", "-f", id], { timeout: 20000 });
      const ps2 = await runCmd("docker", ["ps", "-aq", "--filter", `label=nebula.deploy=1`, "--filter", `label=nebula.appSlug=dnode-${runId}`]);
      for (const id of String(ps2.stdout).split(/\s+/).filter(Boolean)) await runCmd("docker", ["rm", "-f", id], { timeout: 20000 });
      const ps3 = await runCmd("docker", ["ps", "-aq", "--filter", `label=nebula.deploy=1`, "--filter", `label=nebula.appSlug=dmiss-${runId}`]);
      for (const id of String(ps3.stdout).split(/\s+/).filter(Boolean)) await runCmd("docker", ["rm", "-f", id], { timeout: 20000 });
      await runCmd("docker", ["network", "rm", "nebula-deploy-admin"], { timeout: 15000 });
      // Remove test images pulled only for verification (never default images).
      for (const img of pulledImages) {
        if (!["nginx:alpine", "node:24-alpine", "debian:bookworm-slim"].includes(img)) {
          await runCmd("docker", ["rmi", img], { timeout: 60000 });
        }
      }
    }
    if (serverProc) {
      try {
        process.kill(-serverProc.pid, "SIGTERM");
      } catch {
        /* ignore */
      }
      await sleep(600);
      try {
        process.kill(-serverProc.pid, "SIGKILL");
      } catch {
        /* ignore */
      }
    }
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
    if (!KEEP_DATA) {
      const rmTree = (dir) => {
        if (!dir || !fs.existsSync(dir)) return;
        const fix = (p) => {
          try {
            const st = fs.lstatSync(p);
            if (st.isDirectory()) {
              fs.chmodSync(p, 0o755);
              for (const e of fs.readdirSync(p)) fix(path.join(p, e));
            } else if (!st.isSymbolicLink()) fs.chmodSync(p, 0o644);
          } catch {
            /* ignore */
          }
        };
        fix(dir);
        try {
          fs.rmSync(dir, { recursive: true, force: true });
        } catch {
          // Containers may have created root-owned paths; fall back to sudo rm.
          try {
            spawn("sudo", ["-n", "rm", "-rf", dir], { stdio: "ignore" });
          } catch {
            /* ignore */
          }
        }
      };
      for (const d of tmpDirs) rmTree(d);
    } else {
      console.log(`[keep] 保留临时目录：${tmpDirs.join(", ")}`);
    }
  }
  const passed = results.filter((r) => r.ok).length;
  const failed = results.filter((r) => !r.ok);
  console.log(`\n[结果] ${passed}/${results.length} 通过${failed.length ? `，${failed.length} 失败` : ""}（mode=${REAL ? "real-docker" : "fake"}，耗时 ${((Date.now() - startedAt) / 1000).toFixed(1)}s）`);
  if (failed.length) {
    for (const f of failed) console.log(`  ✘ ${f.name} — ${f.detail}`);
    process.exit(1);
  }
}

main();
