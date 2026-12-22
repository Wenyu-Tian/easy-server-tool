#!/usr/bin/env node
/**
 * NEBULA Console (Go) — NEBULA Deploy v1 实时推送 / 版本与预热 / 令牌作用域与轮换 验证脚本
 *
 * 覆盖（CONTRACT §14 v1）：
 *   1. SSE 实时部署日志：部署过程中按 deployId 订阅 SSE（Console 登录态 GET），收到步骤开始/结束（step_start/step_end）、
 *      日志行（log）、状态变更（status）、结束事件（done）；心跳（: heartbeat）；结束后连接自动关闭；
 *      Last-Event-ID 续传（只重放游标之后的事件）；部署步骤摘要与日志落库（nd_realtime_events + stages），
 *      Console 与 Agent API 均可查询部署步骤与日志。
 *   2. 待确认推送：GET /console/events（SSE，按用户与事件类型 deploy/confirmation/domain/db 过滤）收到
 *      确认 pending / approved / executed / rejected / expired、域名 bound、数据库 created 事件；
 *      长轮询 GET /console/events/poll（types 过滤、超时返回空）。
 *   3. 版本列表与多版本并存预热：版本历史（版本号/bundleId/时间/状态/current/previous/摘要/可回滚）；
 *      preheat 启动新版本不切流量（返回预览端口/临时地址，端口与数据目录/路径隔离）；
 *      指定版本回滚（任意版本）、回滚清理预热实例与保留策略剪枝、未知版本 404；
 *      并发发布同一应用互斥返回 409 ND_E_DEPLOY_BUSY。
 *   4. Token 轮换与作用域细化：{applications, actions} 子集（read/deploy/db/domain/admin）拒绝越权操作（REST + MCP）；
 *      Console 轮换（立即吊销 / graceSeconds 过期旧令牌）、Agent 自查轮换、令牌列表（含已撤销/过期）、
 *      吊销、过期清理。
 *
 * 用法：
 *   node scripts/verify-deploy-realtime.mjs [--skip-build] [--keep-data] [--port 3223] [--bin /tmp/nebula-deploy-realtime-verify]
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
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
const PORT = Number(opt("--port", process.env.DEPLOY_REALTIME_PORT || 3223));
const BASE = `http://127.0.0.1:${PORT}`;
const BIN = opt("--bin", "/tmp/nebula-deploy-realtime-verify");
const LOG_PATH = "/tmp/nebula-deploy-realtime-verify.log";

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

async function waitFor(fn, timeoutMs = 5000, intervalMs = 40) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = "";
  while (Date.now() < deadline) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (e) {
      lastErr = e instanceof Error ? e.message : String(e);
    }
    await sleep(intervalMs);
  }
  throw new Error(`waitFor 超时${lastErr ? `：${lastErr}` : ""}`);
}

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

async function agentDeployMultipart(appId, bundlePath, pkgPath, token, query = "") {
  const fd = new FormData();
  fd.append("bundle", new Blob([fs.readFileSync(bundlePath, "utf8")], { type: "application/json" }), "bundle.json");
  fd.append("package", new Blob([fs.readFileSync(pkgPath)], { type: "application/gzip" }), "pkg.ndpack");
  return agentApi("POST", `/apps/${appId}/deploy${query}`, fd, token);
}

/* ------------------------------ SSE 解析 ------------------------------ */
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

/**
 * Open an SSE stream. Returns { status, events, raw(), closed, done, abort }.
 * done resolves when the server closes the stream, stopWhen aborts, or timeout.
 */
async function openSSE(p, { headers = {}, stopWhen = null, maxMs = 30000 } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), maxMs);
  const res = await fetch(BASE + p, {
    method: "GET",
    headers: { Accept: "text/event-stream", ...headers },
    signal: ctrl.signal,
  });
  const events = [];
  let rawText = "";
  let buf = "";
  let resolveDone;
  const done = new Promise((r) => (resolveDone = r));
  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    clearTimeout(timer);
    resolveDone();
  };
  const contentType = res.headers.get("content-type") || "";
  if (res.status !== 200 || !contentType.includes("text/event-stream")) {
    const text = await res.text().catch(() => "");
    finish();
    return { status: res.status, contentType, events, raw: () => rawText || text, done, abort: () => {}, body: text };
  }
  if (!res.body) {
    finish();
    return { status: res.status, contentType, events, raw: () => rawText, done, abort: () => {} };
  }
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  (async () => {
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
          if (ev) events.push(ev);
          if (stopWhen && ev && stopWhen(ev)) {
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
      /* aborted or connection closed */
    }
    finish();
  })();
  return {
    status: res.status,
    contentType,
    events,
    raw: () => rawText,
    done,
    abort: () => {
      clearTimeout(timer);
      try {
        ctrl.abort();
      } catch {
        /* ignore */
      }
      finish();
    },
  };
}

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
    cwd: path.join(os.tmpdir(), "nebula-deploy-realtime-cwd"),
    env: {
      ...process.env,
      NEBULA_AUTH_DISABLED: "1",
      NEBULA_WEB_DIR: path.join(ROOT, "dist", "web"),
      NEBULA_DEPLOY_RUNTIME: "fake",
      NEBULA_DEPLOY_FAKE: "1",
      NEBULA_DEPLOY_ROOT: deployRoot,
      NEBULA_DEPLOY_SERVER_IP: "203.0.113.10",
      NEBULA_DEPLOY_CONFIRM_TTL_MIN: "30",
      NEBULA_DEPLOY_SSE_HEARTBEAT_MS: "150",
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
  if (!SKIP_BUILD || !fs.existsSync(BIN)) {
    console.log("[build] 构建 Go 二进制…");
    const b = await runCmd("go", ["build", "-o", BIN, "./cmd/nebula"]);
    if (b.code !== 0) throw new Error(`Go 构建失败：\n${(b.stderr || b.stdout).slice(-1500)}`);
  }
  fs.mkdirSync(path.join(os.tmpdir(), "nebula-deploy-realtime-cwd"), { recursive: true });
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
function cli(cwd, cliArgs) {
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

/* ------------------------------ 夹具项目 ------------------------------ */
function makeNodeProject(name, optsIn = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `nebula-deploy-rt-${name}-`));
  tmpDirs.push(dir);
  const healthDelayMs = optsIn.healthDelayMs ?? 350;
  fs.writeFileSync(
    path.join(dir, "server.js"),
    `const http = require('http');
const fs = require('fs');
const path = require('path');
const port = Number(process.env.PORT || 3000);
const dataDir = process.env.DATA_DIR || __dirname;
const counterFile = path.join(dataDir, 'counter.txt');
const version = fs.readFileSync(path.join(__dirname, 'version.txt'), 'utf8').trim();
const healthDelay = ${healthDelayMs};
http.createServer((req, res) => {
  if (req.url === '/health') {
    setTimeout(() => {
      res.writeHead(200, {'content-type':'application/json'});
      res.end(JSON.stringify({ok:true, version, pid: process.pid, port}));
    }, healthDelay);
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
  res.writeHead(200, {'content-type':'text/plain'}); res.end('hello node ' + version);
}).listen(port, '0.0.0.0', () => console.log('listening on', port, 'version', version));
`,
  );
  fs.writeFileSync(path.join(dir, "version.txt"), "1.0.0\n");
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name, version: "1.0.0", main: "server.js", scripts: { build: "node -e \"console.log('build ok')\"" } }, null, 2));
  fs.writeFileSync(
    path.join(dir, "nebula.config.json"),
    JSON.stringify({ app: name, port: 3000, health: { path: "/health", timeoutSec: 15, intervalMs: 150, checks: 3 } }, null, 2),
  );
  return dir;
}

function appDirOf(name) {
  return path.join(deployRoot, "var", "lib", "nebula", "users", "admin", "apps", name);
}
async function pack(dir) {
  const p = await cliJson(dir, ["pack"]);
  assert(p.code === 0 && p.data?.ok, `pack 失败：${p.stderr || p.stdout}`);
  return p.data;
}
async function packAndDeploy(dir) {
  const p = await pack(dir);
  const d = await cliJson(dir, ["deploy"]);
  assert(d.code === 0 && d.data?.ok, `deploy 失败（exit=${d.code}）：${JSON.stringify(d.data || d.stderr).slice(0, 800)}`);
  return { pack: p, deploy: d.data };
}
async function fetchJSON(url, timeoutMs = 2000) {
  const r = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  return r.json();
}
async function portClosed(port, timeoutMs = 800) {
  try {
    await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(timeoutMs) });
    return false;
  } catch {
    return true;
  }
}

const TERMINAL = new Set(["succeeded", "failed", "rolled_back", "noop"]);

/* ------------------------------ 主流程 ------------------------------ */
async function main() {
  try {
    await startServer();

    let adminToken = "";
    let appId = "";
    let nodeDir = "";
    let livePort = 0;
    let depId = "";
    let dbId = "";
    let previewId = "";
    let previewPort = 0;

    await step("准备：创建 deployer 令牌、CLI login、resolve_app", async () => {
      const create = await consoleApi("POST", "/tokens", { name: "rt-admin", tier: "deployer", apps: ["*"], expiresInDays: 90 });
      assert(create.status === 201 && create.data?.token?.startsWith("ndt_"), `创建令牌失败：${create.status} ${create.text.slice(0, 200)}`);
      adminToken = create.data.token;
      assert(Array.isArray(create.data.info?.scopes?.applications), "令牌 scopes 缺失");
      nodeDir = makeNodeProject("rt-app", { healthDelayMs: 350 });
      const login = await cliJson(nodeDir, ["login", "--server", BASE, "--token", adminToken]);
      assert(login.code === 0 && login.data?.ok, `CLI login 失败：${login.stderr}`);
      const r = await agentApi("POST", "/apps/resolve", { name: "rt-app", environment: "prod", stack: "node" }, adminToken);
      assert(r.status === 200 && r.data?.created === true && r.data?.app?.appId?.startsWith("app_"), `resolve_app 失败：${r.text.slice(0, 200)}`);
      appId = r.data.app.appId;
      return `appId=${appId}`;
    });

    /* ============ 1. SSE 实时部署日志 + Last-Event-ID + 持久化 ============ */
    await step("SSE 实时部署日志：步骤事件/日志行/状态变更/心跳/结束关闭；Console 与 Agent 查询步骤与日志", async () => {
      const p = await pack(nodeDir);
      // 先启动部署（不等待），轮询部署列表拿到进行中的 deployId，再按 deployId 订阅 SSE。
      const deployPromise = agentDeployMultipart(appId, p.bundlePath, p.packagePath, adminToken);
      depId = await waitFor(async () => {
        const list = await agentApi("GET", `/apps/${appId}/deployments`, undefined, adminToken);
        const top = list.data?.items?.[0];
        if (!top) return "";
        if (!TERMINAL.has(top.status) || top.deployId) {
          if (top.deployId && (top.status === "succeeded" || top.finishedAt)) {
            // 若部署太快已结束，仍可用该 deployId 做回放验证
            return top.deployId;
          }
          return top.deployId;
        }
        return "";
      }, 8000, 20);
      assert(depId.startsWith("dep_"), `未获取到 deployId：${depId}`);
      const sse = await openSSE(`/api/plugins/nebula-deploy/api/console/deployments/${depId}/events`, {
        stopWhen: (ev) => ev.event === "done",
        maxMs: 20000,
      });
      assert(sse.status === 200 && sse.contentType.includes("text/event-stream"), `SSE 响应头异常：${sse.status} ${sse.contentType}`);
      const depRes = await deployPromise;
      assert(depRes.status === 200 && depRes.data?.ok === true && depRes.data?.status === "succeeded" && depRes.data?.version === 1, `v1 部署失败：${depRes.text.slice(0, 300)}`);
      await Promise.race([sse.done, sleep(8000)]);
      const evs = sse.events.filter((e) => e.event);
      assert(evs.length > 5, `SSE 事件过少：${evs.length}`);
      // 步骤事件：快照/迁移/启动/健康检查/切换（开始与结束）
      const stepStarts = evs.filter((e) => e.event === "step_start").map((e) => e.data.stage);
      const stepEnds = evs.filter((e) => e.event === "step_end").map((e) => e.data.stage);
      for (const need of ["start", "health", "switch"]) {
        assert(stepStarts.includes(need), `缺少 step_start ${need}：${JSON.stringify(stepStarts)}`);
        assert(stepEnds.includes(need), `缺少 step_end ${need}：${JSON.stringify(stepEnds)}`);
      }
      const healthEnd = evs.find((e) => e.event === "step_end" && e.data.stage === "health");
      assert(healthEnd?.data?.data?.status === "succeeded" && typeof healthEnd.data.data.durationMs === "number", `health step_end 异常：${JSON.stringify(healthEnd)}`);
      const logEvs = evs.filter((e) => e.event === "log");
      assert(logEvs.length >= 1 && logEvs.some((e) => String(e.data.message || "").length > 0), "缺少 log 事件");
      assert(evs.some((e) => e.event === "status" && ["validating", "succeeded"].includes(e.data.data?.status)), "缺少 status 事件");
      assert(evs[evs.length - 1].event === "done" && evs[evs.length - 1].data.data?.status === "succeeded" && evs[evs.length - 1].data.data?.ok === true, `缺少 done 事件：${JSON.stringify(evs[evs.length - 1])}`);
      assert(evs.every((e) => e.data?.deployId === depId && e.data?.type === "deploy"), "事件 deployId/type 异常");
      // id 严格递增
      for (let i = 1; i < evs.length; i++) assert(evs[i].id > evs[i - 1].id, `事件 id 非递增：${evs[i - 1].id} → ${evs[i].id}`);
      // 心跳（连接期间服务端每 150ms 发送注释帧）
      assert(sse.raw().includes(": heartbeat"), "SSE 未收到心跳帧");
      // 结束后服务端关闭连接（openSSE 的 done 已 resolve）
      const fullCount = evs.length;
      // Console 查询部署步骤与日志
      const detail = await consoleApi("GET", `/deployments/${depId}`);
      assert(detail.status === 200 && detail.data?.ok, `Console 部署详情失败：${detail.status} ${detail.text.slice(0, 160)}`);
      assert(Array.isArray(detail.data.steps) && detail.data.steps.length >= 3, "部署步骤摘要缺失");
      assert(detail.data.stepSummary?.total === detail.data.steps.length && detail.data.stepSummary.succeeded >= 3, `stepSummary 异常：${JSON.stringify(detail.data.stepSummary)}`);
      assert(Array.isArray(detail.data.logs) && detail.data.logs.length >= 1, "部署日志缺失");
      assert(detail.data.events.length >= fullCount, `事件落库数量异常：${detail.data.events.length} < ${fullCount}`);
      const depLog = await consoleApi("GET", `/deployments/${depId}/log`);
      assert(depLog.status === 200 && Array.isArray(depLog.data.logs) && depLog.data.logs.length >= 1, "部署日志接口异常");
      // Agent 查询部署步骤与日志
      const agDetail = await agentApi("GET", `/deployments/${depId}`, undefined, adminToken);
      assert(agDetail.status === 200 && agDetail.data?.steps?.length === detail.data.steps.length && agDetail.data?.logs?.length >= 1, "Agent 部署步骤/日志查询异常");
      // 部署记录（nd_deployments）保存步骤摘要
      const deps = await agentApi("GET", `/apps/${appId}/deployments`, undefined, adminToken);
      const item = deps.data?.items?.find((x) => x.deployId === depId);
      assert(item && Array.isArray(item.stages) && item.stages.length >= 3 && item.stepSummary?.total === item.stages.length, "部署记录缺少步骤摘要");
      globalThis.__fullEvents = evs;
      return `事件 ${fullCount} 个（step_start ${stepStarts.length} / step_end ${stepEnds.length} / log ${logEvs.length}），心跳已收到，连接已关闭`;
    });

    let canResume = true;
    await step("Last-Event-ID 续传：只重放游标之后的事件；Agent SSE 端点可回放", async () => {
      const evs = globalThis.__fullEvents;
      assert(Array.isArray(evs), "前置 SSE 步骤失败，无法继续续传验证");
      assert(evs.length > 4, "缺少全量事件");
      const pivotIdx = Math.floor(evs.length / 3);
      const pivot = evs[pivotIdx].id;
      const expected = evs.slice(pivotIdx + 1).map((e) => e.id);
      const replay = await openSSE(`/api/plugins/nebula-deploy/api/console/deployments/${depId}/events`, {
        headers: { "Last-Event-ID": String(pivot) },
        maxMs: 5000,
      });
      await replay.done;
      const replayed = replay.events.filter((e) => e.event);
      assert(replay.status === 200, `续传 HTTP ${replay.status}`);
      assert(replayed.length === expected.length, `续传事件数不符：${replayed.length} vs ${expected.length}`);
      assert(replayed.every((e) => e.id > pivot), "续传包含游标之前的事件");
      assert(JSON.stringify(replayed.map((e) => e.id)) === JSON.stringify(expected), "续传事件序列不符");
      assert(replayed[replayed.length - 1].event === "done", "续传缺少 done 关闭事件");
      // 查询参数 lastEventId 等价
      const replay2 = await openSSE(`/api/plugins/nebula-deploy/api/console/deployments/${depId}/events?lastEventId=${pivot}`, { maxMs: 5000 });
      await replay2.done;
      assert(replay2.events.filter((e) => e.event).length === expected.length, "lastEventId 查询参数续传不符");
      // Agent SSE（Bearer 头）可回放
      const ag = await openSSE(`/api/plugins/nebula-deploy/api/agent/deployments/${depId}/events`, {
        headers: { Authorization: `Bearer ${adminToken}`, "Last-Event-ID": String(pivot) },
        maxMs: 5000,
      });
      await ag.done;
      assert(ag.status === 200 && ag.events.filter((e) => e.event).length === expected.length, `Agent SSE 回放异常：${ag.status}`);
      // 落库校验
      const db = new DatabaseSync(path.join(dataDir, "nebula.db"), { readOnly: true });
      const row = db.prepare("SELECT COUNT(1) AS n FROM nd_realtime_events WHERE deploy_id=?").get(depId);
      db.close();
      assert(Number(row.n) >= evs.length, "nd_realtime_events 未落库");
      return `游标 ${pivot} 之后重放 ${expected.length}/${evs.length} 个事件，DB 落库 ${row.n} 条`;
    });

    /* ============ 2. 待确认推送 / Console 事件 SSE + 长轮询 ============ */
    await step("待确认推送：GET /console/events（confirmation pending/approved/executed/rejected/expired + domain + db）；长轮询与类型过滤", async () => {
      const sse = await openSSE("/api/plugins/nebula-deploy/api/console/events?types=confirmation,domain,db", { maxMs: 20000 });
      assert(sse.status === 200 && sse.contentType.includes("text/event-stream"), `console events SSE 异常：${sse.status}`);
      const waitEvent = (pred, label) =>
        waitFor(() => sse.events.find((e) => e.event && pred(e)) || null, 6000, 30).catch(() => {
          throw new Error(`等待事件超时：${label}（已收到 ${sse.events.filter((e) => e.event).map((e) => `${e.event}:${e.data?.kind}`).join(",")}）`);
        });
      // pending
      const bind1 = await agentApi("POST", "/domains/bind", { appId, domain: "a.realtime.example" }, adminToken);
      assert(bind1.status === 200 && bind1.data?.status === "pending", `bind_domain 应 pending：${bind1.text.slice(0, 160)}`);
      const cfm1 = bind1.data.confirmation.id;
      const evPending = await waitEvent((e) => e.event === "confirmation" && e.data.data?.confirmationId === cfm1 && e.data.kind === "pending", "confirmation pending");
      assert(evPending.data.user === "admin" && evPending.data.appId === appId, "事件 user/appId 异常");
      // approve -> approved + executed + domain bound
      const ap = await consoleApi("POST", `/confirmations/${cfm1}/approve`, {});
      assert(ap.status === 200 && ap.data?.confirmation?.status === "executed", `approve 失败：${ap.text.slice(0, 200)}`);
      await waitEvent((e) => e.event === "confirmation" && e.data.kind === "executed" && e.data.data?.confirmationId === cfm1, "confirmation executed");
      await waitEvent((e) => e.event === "confirmation" && e.data.kind === "approved" && e.data.data?.confirmationId === cfm1, "confirmation approved");
      await waitEvent((e) => e.event === "domain" && e.data.kind === "bound" && e.data.data?.domain === "a.realtime.example", "domain bound");
      // reject
      const bind2 = await agentApi("POST", "/domains/bind", { appId, domain: "b.realtime.example" }, adminToken);
      const cfm2 = bind2.data.confirmation.id;
      await waitEvent((e) => e.event === "confirmation" && e.data.kind === "pending" && e.data.data?.confirmationId === cfm2, "confirmation pending #2");
      const rej = await consoleApi("POST", `/confirmations/${cfm2}/reject`, {});
      assert(rej.status === 200 && rej.data?.status === "rejected", "reject 失败");
      await waitEvent((e) => e.event === "confirmation" && e.data.kind === "rejected" && e.data.data?.confirmationId === cfm2, "confirmation rejected");
      // expired（DB 回拨 expires_at → GET 触发过期并推送）
      const bind3 = await agentApi("POST", "/domains/bind", { appId, domain: "c.realtime.example" }, adminToken);
      const cfm3 = bind3.data.confirmation.id;
      await waitEvent((e) => e.event === "confirmation" && e.data.kind === "pending" && e.data.data?.confirmationId === cfm3, "confirmation pending #3");
      const wdb = new DatabaseSync(path.join(dataDir, "nebula.db"));
      wdb.prepare("UPDATE nd_confirmations SET expires_at=? WHERE id=?").run("2020-01-01T00:00:00.000Z", cfm3);
      wdb.close();
      const expGet = await consoleApi("GET", `/confirmations/${cfm3}`);
      assert(expGet.status === 200 && expGet.data?.confirmation?.status === "expired", "确认单应过期");
      await waitEvent((e) => e.event === "confirmation" && e.data.kind === "expired" && e.data.data?.confirmationId === cfm3, "confirmation expired");
      // db 事件
      const dbCreate = await consoleApi("POST", "/databases", { name: "rt-realtimedb", engine: "postgres", appId });
      assert(dbCreate.status === 201 && dbCreate.data?.database?.id?.startsWith("db_"), `创建数据库失败：${dbCreate.text.slice(0, 200)}`);
      dbId = dbCreate.data.database.id;
      await waitEvent((e) => e.event === "db" && e.data.kind === "created" && e.data.data?.dbId === dbId, "db created");
      const kinds = new Set(sse.events.filter((e) => e.event).map((e) => `${e.event}:${e.data.kind}`));
      const types = new Set(sse.events.filter((e) => e.event).map((e) => e.event));
      sse.abort();
      for (const need of ["confirmation:pending", "confirmation:approved", "confirmation:executed", "confirmation:rejected", "confirmation:expired", "domain:bound", "db:created"]) {
        assert(kinds.has(need), `缺少事件 ${need}（实际：${[...kinds].join(",")}）`);
      }
      assert(types.size === 3 && !types.has("deploy"), `types 过滤未生效：${[...types].join(",")}`);

      // 长轮询：先记录游标，再触发 bind(pending) → 按 types=confirmation 拉取
      const seqNow = Math.max(...sse.events.filter((e) => e.event).map((e) => e.id));
      const bind4 = await agentApi("POST", "/domains/bind", { appId, domain: "d.realtime.example" }, adminToken);
      assert(bind4.status === 200, "bind #4 失败");
      const cfm4 = bind4.data.confirmation.id;
      const poll1 = await consoleApi("GET", `/events/poll?types=confirmation&since=${seqNow}&timeoutSec=3`);
      assert(poll1.status === 200 && poll1.data?.ok && poll1.data.timedOut === false, `长轮询应立刻返回：${poll1.text.slice(0, 200)}`);
      assert(poll1.data.events.length >= 1 && poll1.data.events.every((e) => e.type === "confirmation"), "长轮询类型过滤异常");
      assert(poll1.data.events.some((e) => e.kind === "pending" && e.data?.confirmationId === cfm4), "长轮询未返回 pending 事件");
      const lastSeq = poll1.data.lastEventId;
      // 无新事件 → 超时返回空
      const pollEmpty = await consoleApi("GET", `/events/poll?types=confirmation&since=${lastSeq}&timeoutSec=1`);
      assert(pollEmpty.status === 200 && pollEmpty.data?.timedOut === true && pollEmpty.data.events.length === 0, `长轮询超时行为异常：${pollEmpty.text.slice(0, 200)}`);
      // types=domain 不应拿到 confirmation
      const pollDomainEmpty = await consoleApi("GET", `/events/poll?types=domain&since=${seqNow}&timeoutSec=0`);
      assert(pollDomainEmpty.status === 200 && pollDomainEmpty.data.timedOut === true, "长轮询类型过滤未排除 domain");
      // 再触发 approve → confirmation + domain 两类事件；分别按类型长轮询
      const ap4 = await consoleApi("POST", `/confirmations/${cfm4}/approve`, {});
      assert(ap4.status === 200 && ap4.data?.confirmation?.status === "executed", "approve #4 失败");
      const pollC = await consoleApi("GET", `/events/poll?types=confirmation&since=${lastSeq}&timeoutSec=2`);
      const pollD = await consoleApi("GET", `/events/poll?types=domain&since=${lastSeq}&timeoutSec=2`);
      assert(pollC.data.events.length >= 1 && pollC.data.events.every((e) => e.type === "confirmation"), "confirmation 类型长轮询异常");
      assert(pollD.data.events.length >= 1 && pollD.data.events.every((e) => e.type === "domain"), "domain 类型长轮询异常");
      assert(!pollD.data.events.some((e) => e.type === "confirmation"), "domain 长轮询混入 confirmation");
      return `SSE 收到 ${kinds.size} 种事件，长轮询过滤/超时正常`;
    });

    /* ============ 3. 版本列表 + 多版本部署 ============ */
    await step("版本历史与多版本部署：v2/v3 发布；版本列表含 bundleId/时间/状态/current/previous/摘要/可回滚", async () => {
      fs.writeFileSync(path.join(nodeDir, "version.txt"), "2.0.0\n");
      const d2 = await packAndDeploy(nodeDir);
      assert(d2.deploy.version === 2 && d2.deploy.status === "succeeded", `v2 失败：${JSON.stringify(d2.deploy).slice(0, 200)}`);
      fs.writeFileSync(path.join(nodeDir, "version.txt"), "3.0.0\n");
      const d3 = await packAndDeploy(nodeDir);
      assert(d3.deploy.version === 3 && d3.deploy.status === "succeeded", `v3 失败：${JSON.stringify(d3.deploy).slice(0, 200)}`);
      const st = await agentApi("GET", `/apps/${appId}/status`, undefined, adminToken);
      livePort = st.data.app.port;
      assert(st.data.app.currentVersion === 3 && st.data.app.previousVersion === 2, `版本指针异常：${JSON.stringify(st.data.app)}`);
      assert((await fetchJSON(`http://127.0.0.1:${livePort}/health`)).version === "3.0.0", "线上应服务 v3");
      // Console 与 Agent 版本列表
      for (const [label, res] of [
        ["console", await consoleApi("GET", `/apps/${appId}/versions`)],
        ["agent", await agentApi("GET", `/apps/${appId}/versions`, undefined, adminToken)],
      ]) {
        assert(res.status === 200 && Array.isArray(res.data?.items), `${label} versions 异常：${res.status}`);
        const v1 = res.data.items.find((x) => x.version === 1);
        const v2 = res.data.items.find((x) => x.version === 2);
        const v3 = res.data.items.find((x) => x.version === 3);
        assert(v1 && v2 && v3, `${label} 版本列表缺少 v1/v2/v3`);
        for (const v of [v1, v2, v3]) {
          assert(v.bundleId && v.bundleId.length === 64, "缺少 bundleId");
          assert(v.createdAt && v.status === "active", "缺少 createdAt/status");
          assert(v.summary && typeof v.summary.artifactCount === "number" && v.summary.stack === "node", "缺少摘要");
        }
        assert(v3.current === true && v3.isCurrent === true && v3.rollbackable === false, "v3 应为 current 且不可回滚");
        assert(v2.previous === true && v2.isPrevious === true && v2.rollbackable === true && v2.current === false, "v2 应为 previous 且可回滚");
        assert(v1.rollbackable === true && !v1.current && !v1.previous, "v1 应可回滚");
        assert(v3.summary.changedFromPrev?.code === true && v3.summary.changedFromPrev?.first === false, "v3 摘要变更检测异常");
        assert(res.data.currentVersion === 3 && res.data.previousVersion === 2, "版本列表指针字段异常");
      }
      return `v1..v3 版本列表完整（current=v3, previous=v2）`;
    });

    /* ============ 4. 预热 start-preview（隔离端口/路径，不切流量） ============ */
    await step("多版本并存预热：preheat 启动 v1 不切流量；预览端口/路径/数据目录隔离；停止预热释放端口", async () => {
      const pre = await agentApi("POST", `/apps/${appId}/preheat`, { version: 1, ttlSec: 120 }, adminToken);
      assert(pre.status === 200 && pre.data?.ok === true, `preheat 失败：${pre.status} ${pre.text.slice(0, 300)}`);
      previewId = pre.data.previewId;
      previewPort = pre.data.port;
      assert(previewId.startsWith("prv_"), `previewId 格式异常：${previewId}`);
      assert(previewPort > 0 && previewPort !== livePort, `预览端口应与线上隔离：${previewPort} vs ${livePort}`);
      assert(pre.data.version === 1 && pre.data.health?.ok === true, "预热版本/健康异常");
      assert(String(pre.data.directUrl).includes(`:${previewPort}`), "directUrl 异常");
      assert(String(pre.data.previewUrl).includes(`/__nd/rt-app/__preview/${previewId}/`), `预告临时地址/路径未隔离：${pre.data.previewUrl}`);
      assert(Number.isFinite(pre.data.customPort || 0) || pre.data.previewPort === previewPort, "previewPort 异常");
      // 预览实例实际服务 v1
      const ph = await fetchJSON(`http://127.0.0.1:${previewPort}/health`);
      assert(ph.version === "1.0.0" && ph.port === previewPort, `预览实例应服务 v1：${JSON.stringify(ph)}`);
      // 线上仍是 v3（未切流量）
      const lh = await fetchJSON(`http://127.0.0.1:${livePort}/health`);
      assert(lh.version === "3.0.0", `预热不应切流量，线上应为 v3：${JSON.stringify(lh)}`);
      const st = await agentApi("GET", `/apps/${appId}/status`, undefined, adminToken);
      assert(st.data.app.currentVersion === 3 && st.data.app.port === livePort, "预热后版本指针/端口不应变化");
      assert(fs.readlinkSync(path.join(appDirOf("rt-app"), "current")).endsWith("v3"), "current 符号链接不应变化");
      // 数据目录隔离：预览 /bump 写自己的 data，不影响线上
      const pb = await fetchJSON(`http://127.0.0.1:${previewPort}/bump`);
      assert(pb.counter === 1 && pb.version === "1.0.0", "预览写数据失败");
      const pc = await fetchJSON(`http://127.0.0.1:${previewPort}/counter`);
      const lc = await fetchJSON(`http://127.0.0.1:${livePort}/counter`);
      assert(pc.counter === 1 && lc.counter === 0, `预览与线上数据目录应隔离：preview=${pc.counter} live=${lc.counter}`);
      // 预览列表（含路径/端口）与版本列表中的 preview 标记
      const pv = await consoleApi("GET", `/apps/${appId}/previews?status=running`);
      assert(pv.status === 200 && pv.data.items.some((x) => x.id === previewId && x.port === previewPort && x.proxyPath.includes("__preview")), "预览列表异常");
      const vers = await agentApi("GET", `/apps/${appId}/versions`, undefined, adminToken);
      const v1item = vers.data.items.find((x) => x.version === 1);
      assert(v1item.preview?.id === previewId, "版本列表未关联预热实例");
      // 停止预热 → 端口关闭
      const stop = await agentApi("POST", `/apps/${appId}/previews/${previewId}/stop`, {}, adminToken);
      assert(stop.status === 200 && stop.data?.preview?.status === "stopped", `停止预热失败：${stop.text.slice(0, 200)}`);
      assert(await portClosed(previewPort), "停止预热后端口应关闭");
      assert((await fetchJSON(`http://127.0.0.1:${livePort}/health`)).version === "3.0.0", "停止预热不应影响线上");
      return `v1 预热端口 ${previewPort}（线上 ${livePort}），数据隔离，停止后端口释放`;
    });

    /* ============ 5. 指定版本回滚 + 回滚清理/保留策略 ============ */
    await step("指定版本回滚（非上一版）：rollback toVersion=1；回滚停止预热实例；保留策略剪枝；未知版本 404", async () => {
      // 再预热 v2，回滚时应在 cleanup 中停止
      const pre2 = await agentApi("POST", `/apps/${appId}/preheat`, { version: 2, ttlSec: 120 }, adminToken);
      assert(pre2.status === 200 && pre2.data?.ok, `预热 v2 失败：${pre2.text.slice(0, 200)}`);
      const pre2Id = pre2.data.previewId;
      const pre2Port = pre2.data.port;
      // 回滚到 v1（current=v3, previous=v2 → 指定 v1）
      const rb = await agentApi("POST", `/apps/${appId}/rollback`, { toVersion: 1, reason: "rt rollback to v1" }, adminToken);
      assert(rb.status === 200 && rb.data?.ok === true && rb.data?.version === 1, `回滚到 v1 失败：${rb.text.slice(0, 300)}`);
      assert(rb.data.cleanup && rb.data.cleanup.previewsStopped >= 1, `回滚清理未停止预热实例：${JSON.stringify(rb.data.cleanup)}`);
      assert(Array.isArray(rb.data.cleanup.prunedVersions), "cleanup.prunedVersions 缺失");
      assert(await portClosed(pre2Port), "回滚后预热端口应释放");
      const pv = await consoleApi("GET", `/apps/${appId}/previews?status=running`);
      assert(!pv.data.items.some((x) => x.id === pre2Id), "回滚后仍有 running 预热实例");
      let st = await agentApi("GET", `/apps/${appId}/status`, undefined, adminToken);
      livePort = st.data.app.port;
      assert(st.data.app.currentVersion === 1 && st.data.app.previousVersion === 3, `回滚后版本指针异常：${JSON.stringify(st.data.app)}`);
      assert((await fetchJSON(`http://127.0.0.1:${livePort}/health`)).version === "1.0.0", "线上应服务 v1");
      assert(fs.readlinkSync(path.join(appDirOf("rt-app"), "current")).endsWith("v1"), "current 应指向 v1");
      assert(fs.existsSync(path.join(appDirOf("rt-app"), "releases", "v2")) && fs.existsSync(path.join(appDirOf("rt-app"), "releases", "v3")), "未超保留窗口的版本应保留");
      // 未知版本 / 当前版本
      const unknown = await agentApi("POST", `/apps/${appId}/rollback`, { toVersion: 99 }, adminToken);
      assert(unknown.status === 404 && unknown.data?.code === "ND_E_VERSION_NOT_FOUND", `未知版本应 404：${unknown.status} ${unknown.text.slice(0, 160)}`);
      const same = await agentApi("POST", `/apps/${appId}/rollback`, { toVersion: 1 }, adminToken);
      assert(same.status === 400, `回滚到当前版本应 400：${same.status}`);

      // 保留策略：versionRetentionCount=0 → 回滚时剪枝非 current/previous 版本 v2
      const set = await consoleApi("PATCH", "/settings", { versionRetentionCount: 0 });
      assert(set.status === 200 && set.data?.settings?.versionRetentionCount === 0, `设置保留策略失败：${set.text.slice(0, 200)}`);
      const rb2 = await agentApi("POST", `/apps/${appId}/rollback`, { toVersion: 3, reason: "rt retention prune" }, adminToken);
      assert(rb2.status === 200 && rb2.data?.version === 3, `回滚到 v3 失败：${rb2.text.slice(0, 300)}`);
      globalThis.__rb2 = rb2.data;
      assert(rb2.data.cleanup?.prunedVersions?.includes(2), `应按保留策略剪枝 v2：${JSON.stringify(rb2.data.cleanup)}`);
      assert(!fs.existsSync(path.join(appDirOf("rt-app"), "releases", "v2")), "releases/v2 应已清理");
      assert(fs.existsSync(path.join(appDirOf("rt-app"), "releases", "v1")) && fs.existsSync(path.join(appDirOf("rt-app"), "releases", "v3")), "current/previous 版本必须保留");
      const vers = await consoleApi("GET", `/apps/${appId}/versions`);
      assert(!vers.data.items.some((x) => x.version === 2), "版本列表不应再包含已剪枝的 v2");
      st = await agentApi("GET", `/apps/${appId}/status`, undefined, adminToken);
      livePort = st.data.app.port;
      assert(st.data.app.currentVersion === 3 && st.data.app.previousVersion === 1, "剪枝后指针异常");
      assert((await fetchJSON(`http://127.0.0.1:${livePort}/health`)).version === "3.0.0", "线上应服务 v3");
      await consoleApi("PATCH", "/settings", { versionRetentionCount: 10 });
      return `回滚 v3→v1（清理预热 ${rb.data.cleanup.previewsStopped} 个）；保留策略剪枝 v2；未知版本 404`;
    });

    /* ============ 6. 并发发布同一应用互斥 ============ */
    await step("并发发布同一应用互斥：进行中再次发布返回 409 ND_E_DEPLOY_BUSY；首个发布最终成功", async () => {
      fs.writeFileSync(path.join(nodeDir, "version.txt"), "4.0.0\n");
      const p4 = await pack(nodeDir);
      const deployA = agentDeployMultipart(appId, p4.bundlePath, p4.packagePath, adminToken);
      let inProgress = "";
      inProgress = await waitFor(async () => {
        const list = await agentApi("GET", `/apps/${appId}/deployments`, undefined, adminToken);
        const top = list.data?.items?.[0];
        if (top && !TERMINAL.has(top.status)) return top.deployId;
        return "";
      }, 8000, 15);
      assert(inProgress.startsWith("dep_"), "未观察到进行中的部署");
      const deployB = await agentDeployMultipart(appId, p4.bundlePath, p4.packagePath, adminToken);
      assert(deployB.status === 409 && deployB.data?.code === "ND_E_DEPLOY_BUSY", `并发发布应 409 ND_E_DEPLOY_BUSY：${deployB.status} ${deployB.text.slice(0, 200)}`);
      assert(deployB.data?.details?.appId === appId, "busy 错误 details.appId 缺失");
      const resA = await deployA;
      assert(resA.status === 200 && resA.data?.ok === true && resA.data?.status === "succeeded" && resA.data?.version === 4, `首个并发发布应成功：${resA.text.slice(0, 300)}`);
      const st = await agentApi("GET", `/apps/${appId}/status`, undefined, adminToken);
      livePort = st.data.app.port;
      assert(st.data.app.currentVersion === 4, "并发后当前版本应为 v4");
      const vers = await consoleApi("GET", `/apps/${appId}/versions`);
      assert(vers.data.items.filter((x) => x.version >= 4).length === 1, "并发发布不应产生重复版本");
      return `A=${inProgress} 成功（v4），B 被拒 409 ND_E_DEPLOY_BUSY`;
    });

    /* ============ 7. Token 作用域细化、轮换、列表/吊销/过期清理 ============ */
    await step("令牌作用域细化 {applications, actions}：read/deploy/db/domain/admin 子集拒绝越权（REST + MCP）", async () => {
      // 非法 action
      const badAct = await consoleApi("POST", "/tokens", { name: "rt-bad-actions", tier: "deployer", apps: ["*"], actions: ["superuser"], expiresInDays: 10 });
      assert(badAct.status === 400 && badAct.data?.code === "ND_E_VALIDATION" && badAct.data?.details?.field === "actions", `非法 actions 应 400：${badAct.status} ${badAct.text.slice(0, 160)}`);

      // actions=["read"]
      const tRead = await consoleApi("POST", "/tokens", { name: "rt-read-only", tier: "deployer", apps: ["*"], actions: ["read"], expiresInDays: 30 });
      assert(tRead.status === 201 && JSON.stringify(tRead.data.info.scopes.actions) === JSON.stringify(["read"]), `创建 read 作用域令牌失败：${tRead.text.slice(0, 200)}`);
      const readTok = tRead.data.token;
      assert((await agentApi("GET", "/apps", undefined, readTok)).status === 200, "read 令牌应可 list_apps");
      assert((await agentApi("GET", `/apps/${appId}/status`, undefined, readTok)).status === 200, "read 令牌应可 app_status");
      assert((await agentApi("GET", `/apps/${appId}/versions`, undefined, readTok)).status === 200, "read 令牌应可查看版本");
      assert((await agentApi("GET", `/apps/${appId}/deployments`, undefined, readTok)).status === 200, "read 令牌应可查看部署");
      const r1 = await agentApi("POST", `/apps/${appId}/rollback`, { toVersion: 1 }, readTok);
      assert(r1.status === 403 && r1.data?.code === "ND_E_TOKEN_SCOPE" && r1.data?.details?.action === "rollback", `read 令牌 rollback 应 403 ND_E_TOKEN_SCOPE：${r1.status} ${r1.text.slice(0, 200)}`);
      const r2 = await agentApi("POST", "/domains/bind", { appId, domain: "nope.realtime.example" }, readTok);
      assert(r2.status === 403 && r2.data?.code === "ND_E_TOKEN_SCOPE", `read 令牌 bind_domain 应 403：${r2.status} ${r2.text.slice(0, 160)}`);
      const r3 = await agentApi("POST", `/apps/${appId}/preheat`, { version: 3 }, readTok);
      assert(r3.status === 403 && r3.data?.code === "ND_E_TOKEN_SCOPE", `read 令牌 preheat 应 403：${r3.status} ${r3.text.slice(0, 160)}`);
      const r4 = await agentApi("POST", `/databases/${dbId}/backup`, {}, readTok);
      assert(r4.status === 403 && r4.data?.code === "ND_E_TOKEN_SCOPE", `read 令牌 db_backup 应 403：${r4.status} ${r4.text.slice(0, 160)}`);
      const r5 = await agentApi("POST", "/me/token/rotate", { expiresInDays: 10 }, readTok);
      assert(r5.status === 403 && r5.data?.code === "ND_E_TOKEN_SCOPE", `缺 admin action 的令牌自查轮换应 403：${r5.status} ${r5.text.slice(0, 160)}`);
      // MCP 同样受 action 作用域约束
      const mcp = await agentApi("POST", "/mcp", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "rollback", arguments: { appId, toVersion: 1 } } }, readTok);
      assert(mcp.status === 200 && mcp.data?.result?.isError === true && mcp.data.result.content[0].text.includes("ND_E_TOKEN_SCOPE"), `MCP rollback 应受作用域限制：${mcp.text.slice(0, 240)}`);
      const stAfter = await agentApi("GET", `/apps/${appId}/status`, undefined, adminToken);
      assert(stAfter.data.app.currentVersion === 4, "越权回滚不应生效");

      // actions=["db"]
      const tDb = await consoleApi("POST", "/tokens", { name: "rt-db-only", tier: "deployer", apps: ["*"], actions: ["db"], expiresInDays: 30 });
      assert(tDb.status === 201, "创建 db 作用域令牌失败");
      const dbTok = tDb.data.token;
      assert((await agentApi("GET", "/apps", undefined, dbTok)).status === 403, "db 令牌不应可 list_apps");
      assert((await agentApi("GET", `/apps/${appId}/status`, undefined, dbTok)).status === 403, "db 令牌不应可 app_status");
      assert((await agentApi("GET", "/databases", undefined, dbTok)).status === 200, "db 令牌应可 db_overview");
      const bk = await agentApi("POST", `/databases/${dbId}/backup`, {}, dbTok);
      assert(bk.status === 200 && bk.data?.ok === true, `db 令牌应可 db_backup：${bk.status} ${bk.text.slice(0, 200)}`);

      // actions=["domain"]
      const tDom = await consoleApi("POST", "/tokens", { name: "rt-domain-only", tier: "deployer", apps: ["*"], actions: ["domain"], expiresInDays: 30 });
      const domTok = tDom.data.token;
      assert((await agentApi("GET", "/apps", undefined, domTok)).status === 403, "domain 令牌不应可 list_apps");
      const bind = await agentApi("POST", "/domains/bind", { appId, domain: "e.realtime.example" }, domTok);
      assert(bind.status === 200 && bind.data?.status === "pending", `domain 令牌应可 bind_domain：${bind.status} ${bind.text.slice(0, 160)}`);
      await consoleApi("POST", `/confirmations/${bind.data.confirmation.id}/reject`, {});

      // actions=["deploy","read"]
      const tDep = await consoleApi("POST", "/tokens", { name: "rt-deploy-only", tier: "deployer", apps: ["*"], actions: ["deploy", "read"], expiresInDays: 30 });
      const depTok = tDep.data.token;
      assert((await agentApi("GET", "/apps", undefined, depTok)).status === 200, "deploy+read 应可 list_apps");
      const r6 = await agentApi("POST", "/me/token/rotate", {}, depTok);
      assert(r6.status === 403 && r6.data?.code === "ND_E_TOKEN_SCOPE", "deploy+read 令牌自查轮换应 403（缺 admin）");

      // actions=["*"] 等价不限制
      const tAll = await consoleApi("POST", "/tokens", { name: "rt-wildcard", tier: "deployer", apps: ["*"], actions: ["*"], expiresInDays: 30 });
      assert(tAll.status === 201 && JSON.stringify(tAll.data.info.scopes.actions) === JSON.stringify(["*"]), "通配 actions 异常");
      assert((await agentApi("GET", "/apps", undefined, tAll.data.token)).status === 200, "通配 actions 应可 list_apps");
      return "read/deploy/db/domain/admin 子集拒绝与放行正常（REST + MCP）";
    });

    await step("令牌轮换：Console 轮换（立即吊销 / graceSeconds 过期旧令牌）、Agent 自查轮换、列表/吊销/过期清理", async () => {
      // Console 立即吊销
      const c1 = await consoleApi("POST", "/tokens", { name: "rt-rotate-1", tier: "deployer", apps: ["*"], actions: ["deploy", "read"], expiresInDays: 90 });
      const oldRaw = c1.data.token;
      const oldId = c1.data.id;
      const rot = await consoleApi("POST", `/tokens/${oldId}/rotate`, { expiresInDays: 30 });
      assert(rot.status === 200 && rot.data?.ok === true, `Console 轮换失败：${rot.status} ${rot.text.slice(0, 240)}`);
      assert(rot.data.token?.startsWith("ndt_") && rot.data.token !== oldRaw && rot.data.id !== oldId, "轮换应返回新明文与新 id");
      assert(rot.data.oldToken?.id === oldId && rot.data.oldToken?.revokedAt, "旧令牌应立即吊销（revokedAt）");
      assert(rot.data.info?.scopes?.actions?.includes("deploy") && rot.data.info.scopes.actions.includes("read"), "新令牌应继承 actions 作用域");
      const newRaw = rot.data.token;
      const newId = rot.data.id;
      const oldUse = await agentApi("GET", "/apps", undefined, oldRaw);
      assert(oldUse.status === 401 && oldUse.data?.code === "ND_E_UNAUTHORIZED", `旧令牌应 401：${oldUse.status}`);
      const newUse = await agentApi("GET", "/me", undefined, newRaw);
      assert(newUse.status === 200 && newUse.data?.token?.id === newId, "新令牌应可用");
      // 令牌列表含作用域/状态且不含明文
      const list = await consoleApi("GET", "/tokens?includeRevoked=1");
      assert(list.status === 200, "令牌列表失败");
      assert(!list.text.includes(newRaw) && !list.text.includes(oldRaw), "令牌列表不应返回明文");
      const oldItem = list.data.items.find((x) => x.id === oldId);
      const newItem = list.data.items.find((x) => x.id === newId);
      assert(oldItem && oldItem.revoked === true && oldItem.active === false && oldItem.revokedAt, "列表应标记旧令牌已撤销");
      assert(newItem && newItem.active === true && newItem.actions.includes("read") && newItem.scopes?.applications?.length >= 1, "列表新令牌字段异常");
      // 轮换不存在令牌
      const nf = await consoleApi("POST", "/tokens/tok_0000000000000000/rotate", {});
      assert(nf.status === 404, `不存在令牌轮换应 404：${nf.status}`);

      // graceSeconds：旧令牌在宽限期内仍可用，到期时间被设置
      const c2 = await consoleApi("POST", "/tokens", { name: "rt-rotate-2", tier: "deployer", apps: ["*"], expiresInDays: 90 });
      const graceOldRaw = c2.data.token;
      const graceOldId = c2.data.id;
      const rot2 = await consoleApi("POST", `/tokens/${graceOldId}/rotate`, { graceSeconds: 120 });
      assert(rot2.status === 200 && rot2.data?.ok, `grace 轮换失败：${rot2.text.slice(0, 200)}`);
      assert(rot2.data.oldToken?.revokedAt === "" || rot2.data.oldToken?.revokedAt === undefined, "grace 模式不应立即吊销");
      assert(rot2.data.oldToken?.expiresAt && new Date(rot2.data.oldToken.expiresAt).getTime() > Date.now() + 60000, `旧令牌应设置未来过期时间：${rot2.data.oldToken?.expiresAt}`);
      const graceUse = await agentApi("GET", "/apps", undefined, graceOldRaw);
      assert(graceUse.status === 200, `grace 期旧令牌应仍可用：${graceUse.status}`);
      const graceNew = await agentApi("GET", "/apps", undefined, rot2.data.token);
      assert(graceNew.status === 200, "grace 新令牌应可用");
      const db = new DatabaseSync(path.join(dataDir, "nebula.db"), { readOnly: true });
      const grow = db.prepare("SELECT expires_at, revoked_at FROM nd_tokens WHERE id=?").get(graceOldId);
      db.close();
      assert(grow.revoked_at === "" && grow.expires_at === rot2.data.oldToken.expiresAt, `DB 中旧令牌过期时间未更新：${JSON.stringify(grow)}`);

      // Agent 自查轮换（无 actions 限制的默认令牌）
      const c3 = await consoleApi("POST", "/tokens", { name: "rt-self-rotate", tier: "deployer", apps: ["*"], expiresInDays: 90 });
      const selfOldRaw = c3.data.token;
      const selfOldId = c3.data.id;
      const selfRot = await agentApi("POST", "/me/token/rotate", { expiresInDays: 30 }, selfOldRaw);
      assert(selfRot.status === 200 && selfRot.data?.ok === true && selfRot.data.token?.startsWith("ndt_"), `Agent 自查轮换失败：${selfRot.status} ${selfRot.text.slice(0, 240)}`);
      assert(selfRot.data.oldToken?.id === selfOldId && selfRot.data.oldToken?.revokedAt, "自查轮换应吊销旧令牌");
      assert((await agentApi("GET", "/me", undefined, selfOldRaw)).status === 401, "自查轮换后旧令牌应 401");
      const meNew = await agentApi("GET", "/me", undefined, selfRot.data.token);
      assert(meNew.status === 200 && meNew.data.token.id === selfRot.data.id, "自查轮换后新令牌 /me 异常");
      // 别名端点 /agent/me/rotate 也可用
      const selfRot2 = await agentApi("POST", "/me/rotate", {}, selfRot.data.token);
      assert(selfRot2.status === 200 && selfRot2.data?.ok === true, "/agent/me/rotate 别名失败");
      // 自查轮换不能提权
      const esc = await agentApi("POST", "/token/rotate", { tier: "admin" }, selfRot2.data.token);
      assert(esc.status === 403 && esc.data?.code === "ND_E_FORBIDDEN", `自查轮换提权应 403：${esc.status} ${esc.text.slice(0, 160)}`);

      // 吊销 + 过期清理
      const c4 = await consoleApi("POST", "/tokens", { name: "rt-revoke-me", tier: "deployer", apps: ["*"], expiresInDays: 30 });
      const del = await consoleApi("DELETE", `/tokens/${c4.data.id}`);
      assert(del.status === 200 && del.data?.ok, "吊销令牌失败");
      assert((await agentApi("GET", "/apps", undefined, c4.data.token)).status === 401, "吊销后应 401");
      const c5 = await consoleApi("POST", "/tokens", { name: "rt-expire-me", tier: "deployer", apps: ["*"], expiresInDays: 1 });
      const expId = c5.data.id;
      const wdb = new DatabaseSync(path.join(dataDir, "nebula.db"));
      wdb.prepare("UPDATE nd_tokens SET expires_at=? WHERE id=?").run("2020-01-01T00:00:00.000Z", expId);
      wdb.close();
      const expUse = await agentApi("GET", "/apps", undefined, c5.data.token);
      assert(expUse.status === 401, "过期令牌应 401");
      const clean = await consoleApi("POST", "/tokens/cleanup", { olderThanDays: 0 });
      assert(clean.status === 200 && clean.data?.ok === true && clean.data.removed >= 2, `过期清理应删除 >=2 条：${clean.text.slice(0, 200)}`);
      const db2 = new DatabaseSync(path.join(dataDir, "nebula.db"), { readOnly: true });
      const gone = db2.prepare("SELECT COUNT(1) AS n FROM nd_tokens WHERE id IN (?,?)").get(expId, c4.data.id);
      const auditRow = db2.prepare("SELECT COUNT(1) AS n FROM nd_audit WHERE action='rotate_token'").get();
      db2.close();
      assert(Number(gone.n) === 0, "清理后过期/已撤销令牌行应被删除");
      assert(Number(auditRow.n) >= 3, "轮换应写入审计");
      // 审计不含任何令牌明文
      const audit = await consoleApi("GET", "/audit?limit=200");
      assert(!audit.text.includes(newRaw) && !audit.text.includes(selfRot.data.token) && !audit.text.includes("enc:v1:"), "审计不应包含令牌明文");
      return `立即吊销/宽限过期/自查轮换/提权拒绝/清理 ${clean.data.removed} 条 全部通过`;
    });

    await step("回滚与恢复同样产生步骤事件与日志：rollback/recover 部署记录可通过 SSE/详情查询", async () => {
      const rb = globalThis.__rb2;
      assert(rb?.deployId?.startsWith("dep_"), "缺少回滚 deployId");
      const rbDetail = await consoleApi("GET", `/deployments/${rb.deployId}`);
      assert(rbDetail.status === 200 && rbDetail.data.deployment.kind === "rollback", `回滚详情异常：${rbDetail.text.slice(0, 200)}`);
      const rbKinds = new Set(rbDetail.data.events.map((e) => e.kind));
      for (const need of ["step_start", "step_end", "log", "status", "done"]) assert(rbKinds.has(need), `回滚事件缺少 ${need}：${[...rbKinds].join(",")}`);
      const rbStages = new Set(rbDetail.data.events.filter((e) => e.kind === "step_start").map((e) => e.stage));
      for (const need of ["start", "health", "switch"]) assert(rbStages.has(need), `回滚缺少步骤 ${need}`);
      assert(rbDetail.data.steps.some((x) => x.name === "cleanup" && x.status === "succeeded"), "回滚记录缺少 cleanup 步骤摘要");
      // 回滚 SSE 回放（按 deployId，结束后自动关闭）
      const rbSSE = await openSSE(`/api/plugins/nebula-deploy/api/console/deployments/${rb.deployId}/events`, { maxMs: 5000 });
      await rbSSE.done;
      assert(rbSSE.events.filter((e) => e.event === "done").length === 1, "回滚 SSE 应以 done 结束");
      assert(rbSSE.events.some((e) => e.event === "step_start" && e.data.data?.kind === "rollback"), "回滚步骤事件 kind 异常");

      // 恢复（需二次确认）：recover → pending → approve(secondConfirm) → 步骤事件
      const rec = await agentApi("POST", `/apps/${appId}/recover`, { toVersion: 4, reason: "rt recover sse" }, adminToken);
      assert(rec.status === 200 && rec.data?.status === "pending" && rec.data?.confirmation?.requiresSecond === true, `recover 应 pending：${rec.text.slice(0, 200)}`);
      const cfmId = rec.data.confirmation.id;
      const ap = await consoleApi("POST", `/confirmations/${cfmId}/approve`, { secondConfirm: true });
      assert(ap.status === 200 && ap.data?.confirmation?.status === "executed", `recover 执行失败：${ap.text.slice(0, 300)}`);
      const recDeployId = ap.data.confirmation.result?.deployId;
      assert(recDeployId?.startsWith("dep_"), "recover 结果缺少 deployId");
      const recDetail = await consoleApi("GET", `/deployments/${recDeployId}`);
      assert(recDetail.status === 200 && recDetail.data.deployment.kind === "recover", "恢复部署详情异常");
      const recKinds = new Set(recDetail.data.events.map((e) => e.kind));
      for (const need of ["step_start", "step_end", "log", "status", "done"]) assert(recKinds.has(need), `恢复事件缺少 ${need}`);
      const recStages = new Set(recDetail.data.events.filter((e) => e.kind === "step_start").map((e) => e.stage));
      for (const need of ["stop", "snapshot", "restore_data", "start", "health", "switch"]) assert(recStages.has(need), `恢复缺少步骤 ${need}：${[...recStages].join(",")}`);
      assert(recDetail.data.events.some((e) => e.kind === "done" && e.data?.status === "succeeded" && e.data?.kind === "recover"), "恢复 done 事件状态异常");
      const agDetail = await agentApi("GET", `/deployments/${recDeployId}`, undefined, adminToken);
      assert(agDetail.status === 200 && agDetail.data?.steps?.length === recDetail.data.steps.length, "Agent 无法查询恢复步骤");
      return `回滚（${rbDetail.data.events.length} 事件）/恢复（${recDetail.data.events.length} 事件，${recStages.size} 个步骤）事件完整`;
    });
  } catch (err) {
    record("脚本执行", false, err instanceof Error ? err.message : String(err));
  } finally {
    await stopServer();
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
  const passed = results.filter((r) => r.ok).length;
  const failed = results.filter((r) => !r.ok);
  console.log(`\n[结果] ${passed}/${results.length} 通过${failed.length ? `，${failed.length} 失败` : ""}`);
  if (failed.length) {
    for (const f of failed) console.log(`  ✘ ${f.name} — ${f.detail}`);
    process.exit(1);
  }
}

main();
