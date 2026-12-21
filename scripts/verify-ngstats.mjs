#!/usr/bin/env node
/**
 * NEBULA Console — 内置 nginx-stats 插件后端验收脚本（Go + SSH + 真实 nginx）。
 *
 * 流程：
 *   1. 构建 Go 二进制并启动临时 DATA_DIR 服务（默认端口 3203，关闭鉴权）
 *   2. 校验插件注册：/api/plugins 含 nginx-stats（builtin=true、enabled=true、native）、
 *      /api/plugins/contributions 含 native 面板 nginx-stats → NginxStatsPanel（order 64）
 *   3. 创建 127.0.0.1 测试主机（ubuntu + ~/.ssh/id_ed25519）
 *   4. 写入临时测试站点 /etc/nginx/sites-available/nebula-stats-test（监听 127.0.0.1:18096，
 *      access_log /var/log/nginx/nebula-stats-test.access.log，error_log /var/log/nginx/nebula-stats-test.error.log），
 *      启用并 nginx -t + reload
 *   5. 发送可控请求（不同 path /a /b /c?x=1 /missing(404) POST /api(405)、不同 UA：curl/Chrome/Googlebot、
 *      referer），再向测试访问日志追加带不同 IP（含 IPv6）的伪造行，向错误日志追加伪 error 行
 *   6. /logs/sources 发现测试日志（配置解析）；/analyze?range=1h 断言 PV/UV/状态码/Top 路径/方法/带宽/trend/UA/Referer/Top IP；
 *      source=web、site 过滤、range=all、limit、缓存与 refresh=1、非法 logFile 400、非法参数 400/404
 *   7. /errors?range=1h 断言 level 统计、Top 模板聚合、最近日志行
 *   8. 清理：删除测试站点与日志、reload nginx、删除测试主机、停止服务、清理临时数据目录
 *
 * 用法：
 *   node scripts/verify-ngstats.mjs
 *   node scripts/verify-ngstats.mjs --skip-build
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
const PORT = Number(process.env.NGSTATS_VERIFY_PORT || 3203);
const BASE = `http://127.0.0.1:${PORT}`;
const SERVER_BIN = "/tmp/nebula-ngstats-verify";
const SERVER_LOG = "/tmp/nebula-ngstats-verify-server.log";
const SSH_USER = process.env.SSH_USER || "ubuntu";
const SSH_HOST = "127.0.0.1";
const SSH_KEY_FILE = process.env.SSH_KEY || path.join(os.homedir(), ".ssh", "id_ed25519");
const SITE_NAME = "nebula-stats-test";
const SITE_PORT = 18096;
const ACCESS_LOG = "/var/log/nginx/nebula-stats-test.access.log";
const ERROR_LOG = "/var/log/nginx/nebula-stats-test.error.log";
const SITE_CONF = `# NEBULA nginx-stats 验证临时站点
server {
    listen 127.0.0.1:${SITE_PORT};
    server_name nebula-stats-test.local;

    access_log ${ACCESS_LOG};
    error_log ${ERROR_LOG};

    location = /a { return 200 "A"; add_header Content-Type text/plain; }
    location = /b { return 200 "BB"; add_header Content-Type text/plain; }
    location = /c { return 200 "CCCC"; add_header Content-Type text/plain; }
    location = /api { return 405 "method not allowed"; add_header Content-Type text/plain; }
    location / { return 404 "not found"; add_header Content-Type text/plain; }
}
`;

const UA_CURL = "curl/8.5.0";
const UA_CHROME =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";
const UA_FIREFOX = "Mozilla/5.0 (X11; Ubuntu; Linux x86_64; rv:127.0) Gecko/20100101 Firefox/127.0";
const UA_BOT = "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)";
const REFERER = "https://nebula.example/ref";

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

function runCmd(cmd, cmdArgs, { timeout = 300000, input } = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, cmdArgs, { cwd: ROOT, stdio: [input !== undefined ? "pipe" : "ignore", "pipe", "pipe"] });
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
    if (input !== undefined) {
      child.stdin.end(input);
    }
  });
}

async function localSh(cmd) {
  const r = await runCmd("bash", ["-lc", cmd]);
  return { code: r.code, out: (r.stdout || "").trim(), err: (r.stderr || "").trim() };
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
  return { status: res.status, ok: res.ok, data, text, headers: res.headers };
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
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "nebula-ngstats-verify-data-"));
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
    }, 2500);
    proc.once("exit", () => {
      clearTimeout(t);
      resolve();
    });
  });
}

/** 写入/删除测试站点并 reload nginx（如配置无效则回滚）。 */
async function installTestSite() {
  const b64 = Buffer.from(SITE_CONF, "utf8").toString("base64");
  const r = await localSh(
    `set -e
sudo -n rm -f ${ACCESS_LOG} ${ERROR_LOG}
printf '%s' '${b64}' | base64 -d | sudo -n tee /etc/nginx/sites-available/${SITE_NAME} >/dev/null
sudo -n ln -sf /etc/nginx/sites-available/${SITE_NAME} /etc/nginx/sites-enabled/${SITE_NAME}
if ! sudo -n nginx -t >/dev/null 2>&1; then
  sudo -n rm -f /etc/nginx/sites-enabled/${SITE_NAME} /etc/nginx/sites-available/${SITE_NAME}
  echo NGINX_TEST_FAILED
  exit 1
fi
sudo -n systemctl reload nginx
echo RELOADED
`,
  );
  if (r.code !== 0 || !r.out.includes("RELOADED")) {
    throw new Error(`安装测试站点失败：${r.err || r.out}`);
  }
}

async function removeTestSite() {
  await localSh(
    `sudo -n rm -f /etc/nginx/sites-enabled/${SITE_NAME} /etc/nginx/sites-available/${SITE_NAME} ${ACCESS_LOG} ${ERROR_LOG} 2>/dev/null; sudo -n nginx -t >/dev/null 2>&1 && sudo -n systemctl reload nginx >/dev/null 2>&1 || true`,
  );
}

async function hit(pathname, { method = "GET", ua = UA_CURL, referer, headers = {} } = {}) {
  const hdrs = { "User-Agent": ua, ...headers };
  if (referer) hdrs.Referer = referer;
  try {
    const res = await fetch(`http://127.0.0.1:${SITE_PORT}${pathname}`, { method, headers: hdrs, signal: AbortSignal.timeout(4000) });
    await res.arrayBuffer();
    return res.status;
  } catch (err) {
    throw new Error(`请求 ${method} ${pathname} 失败：${err}`);
  }
}

async function appendLines(file, lines) {
  const payload = lines.join("\n") + "\n";
  const b64 = Buffer.from(payload, "utf8").toString("base64");
  const r = await localSh(`printf '%s' '${b64}' | base64 -d | sudo -n tee -a '${file}' >/dev/null`);
  if (r.code !== 0) throw new Error(`追加日志失败：${r.err}`);
}

/** 生成当前本地时间（nginx 默认 error_log 为本地时间）。 */
async function nowNginxTimes() {
  const r = await localSh(`date '+%Y/%m/%d %H:%M:%S|%d/%b/%Y:%H:%M:%S %z'`);
  const [errTs, accTs] = r.out.split("|");
  return { errTs, accTs };
}

async function main() {
  try {
    await startServer();
  } catch (err) {
    fail("启动临时控制台服务", err instanceof Error ? err.message : String(err));
    await cleanup();
    process.exitCode = 1;
    return;
  }
  const api = (method, p, body) => jsonReq(method, p, body);
  const stats = (method, p, body) => jsonReq(method, `/api/plugins/nginx-stats/api${p}`, body);

  const T = await nowNginxTimes();

  /* 1. 插件注册 */
  await step("内置插件 nginx-stats 已注册（builtin=true、native、默认启用）", async () => {
    const r = await api("GET", "/api/plugins");
    assert(r.status === 200, `status=${r.status}`);
    const p = (r.data.plugins || []).find((x) => x.id === "nginx-stats");
    assert(p, "插件列表缺少 nginx-stats");
    assert(p.builtin === true, `builtin=${p.builtin}`);
    assert(p.enabled === true, `enabled=${p.enabled}`);
    assert(p.backendMode === "native", `backendMode=${p.backendMode}`);
    return `builtin=${p.builtin} enabled=${p.enabled} backend=${p.backendMode}`;
  });

  await step("/api/plugins/contributions 含 native 面板 nginx-stats → NginxStatsPanel（order 64）", async () => {
    const r = await api("GET", "/api/plugins/contributions");
    assert(r.status === 200, `status=${r.status}`);
    const panels = r.data.panels || [];
    const p = panels.find((x) => x.id === "nginx-stats");
    assert(p, `contributions.panels 缺少 nginx-stats：${panels.map((x) => x.id).join(",")}`);
    assert(p.type === "native" && p.entry === "NginxStatsPanel", `panel=${JSON.stringify(p)}`);
    assert(p.title === "访问统计", `title=${p.title}`);
    assert(p.icon === "BarChart3", `icon=${p.icon}`);
    assert(p.order === 64, `order=${p.order}`);
    return `panel=${p.id} (${p.type}/${p.entry}) title=${p.title} order=${p.order}`;
  });

  await step("native API 基础路由：缺 hostId 400 / 不存在主机 404 / 根信息 200", async () => {
    const a = await stats("GET", "/analyze");
    assert(a.status === 400 && typeof a.data?.error === "string", `缺 hostId 期望 400，实际 ${a.status} ${a.text}`);
    const b = await stats("GET", "/analyze?hostId=does-not-exist");
    assert(b.status === 404 && typeof b.data?.error === "string", `不存在主机期望 404，实际 ${b.status} ${b.text}`);
    const c = await stats("GET", "/");
    assert(c.status === 200 && c.data?.plugin === "nginx-stats", `根信息=${c.status} ${c.text.slice(0, 120)}`);
    return `400=${a.data.error} · 404=${b.data.error}`;
  });

  /* 2. 创建测试主机 */
  try {
    const key = fs.readFileSync(SSH_KEY_FILE, "utf8");
    const created = await api("POST", "/api/hosts", {
      name: "Nginx 访问统计验证主机",
      host: SSH_HOST,
      port: 22,
      username: SSH_USER,
      authType: "privateKey",
      privateKey: key,
      group: "测试环境",
      notes: "verify-ngstats.mjs 临时主机",
    });
    assert(created.status === 201 && created.data?.host?.id, `创建主机失败：${created.status} ${created.text}`);
    hostId = created.data.host.id;
    pass("创建 127.0.0.1 测试主机", `hostId=${hostId}`);
  } catch (err) {
    fail("创建 127.0.0.1 测试主机", err instanceof Error ? err.message : String(err));
    await cleanup();
    process.exitCode = 1;
    return;
  }

  /* 3. 安装测试站点并发送请求 */
  await step("写入测试站点配置（监听 127.0.0.1:18096，自定义 access_log/error_log）并 reload nginx", async () => {
    await installTestSite();
    let up = false;
    const deadline = Date.now() + 6000;
    while (Date.now() < deadline) {
      try {
        const res = await fetch(`http://127.0.0.1:${SITE_PORT}/a`, { headers: { "User-Agent": UA_CURL }, signal: AbortSignal.timeout(1000) });
        await res.arrayBuffer();
        up = true;
        break;
      } catch {
        await sleep(150);
      }
    }
    assert(up, `测试站点 127.0.0.1:${SITE_PORT} 未就绪`);
    // 清掉就绪探测写入的那一行，保证后续计数精确
    await localSh(`sudo -n truncate -s 0 ${ACCESS_LOG}`);
    return `站点 ${SITE_NAME} 已启用（reload 成功）`;
  });

  // 发送 36 条可控请求
  // /a: 10 次（curl×4 + chrome×4（含 referer）+ firefox×1 + googlebot×1）
  // /b: 8 次（curl×3 + chrome×4 + googlebot×1）
  // /c?x=1: 6 次（curl×2 + chrome×2 + firefox×2）
  // /missing: 6 次（curl×2(404) + chrome×2 + firefox×2）
  // POST /api: 4 次（curl×2 + chrome×2 → 405）
  // HEAD /a: 2 次（curl×1 + chrome×1 → 200）
  // 合计 36 条
  let sent = 0;
  let httpFailed = 0;

  await step("发送 36 条可控请求（/a /b /c?x=1 /missing(404) POST /api(405) HEAD /a；curl/Chrome/Firefox/Googlebot；含 referer）", async () => {
    const plan = [
      ["/a", "GET", UA_CURL, ""],
      ["/a", "GET", UA_CURL, ""],
      ["/a", "GET", UA_CURL, ""],
      ["/a", "GET", UA_CURL, REFERER],
      ["/a", "GET", UA_CHROME, ""],
      ["/a", "GET", UA_CHROME, REFERER],
      ["/a", "GET", UA_CHROME, REFERER],
      ["/a", "GET", UA_CHROME, ""],
      ["/a", "GET", UA_FIREFOX, ""],
      ["/a", "GET", UA_BOT, ""],
      ["/b", "GET", UA_CURL, ""],
      ["/b", "GET", UA_CURL, ""],
      ["/b", "GET", UA_CURL, ""],
      ["/b", "GET", UA_CHROME, ""],
      ["/b", "GET", UA_CHROME, ""],
      ["/b", "GET", UA_CHROME, REFERER],
      ["/b", "GET", UA_CHROME, ""],
      ["/b", "GET", UA_BOT, ""],
      ["/c?x=1", "GET", UA_CURL, ""],
      ["/c?x=1", "GET", UA_CURL, ""],
      ["/c?x=1", "GET", UA_CHROME, ""],
      ["/c?x=1", "GET", UA_CHROME, ""],
      ["/c?x=1", "GET", UA_FIREFOX, ""],
      ["/c?x=1", "GET", UA_FIREFOX, ""],
      ["/missing", "GET", UA_CURL, ""],
      ["/missing", "GET", UA_CURL, ""],
      ["/missing", "GET", UA_CHROME, ""],
      ["/missing", "GET", UA_CHROME, ""],
      ["/missing", "GET", UA_FIREFOX, ""],
      ["/missing", "GET", UA_FIREFOX, ""],
      ["/api", "POST", UA_CURL, ""],
      ["/api", "POST", UA_CURL, ""],
      ["/api", "POST", UA_CHROME, ""],
      ["/api", "POST", UA_CHROME, ""],
      ["/a", "HEAD", UA_CURL, ""],
      ["/a", "HEAD", UA_CHROME, ""],
    ];
    for (const [p, method, ua, ref] of plan) {
      const status = await hit(p, { method, ua, referer: ref || undefined });
      sent++;
      if (method === "GET" && (p === "/a" || p === "/b" || p === "/c?x=1") && status !== 200) httpFailed++;
      if (p === "/missing" && status !== 404) httpFailed++;
      if (p === "/api" && status !== 405) httpFailed++;
    }
    assert(httpFailed === 0, `有 ${httpFailed} 条请求状态码不符合预期`);
    await sleep(250); // 等待 nginx 刷写日志
    const tail = await localSh(`sudo -n wc -l < ${ACCESS_LOG}`);
    assert(Number(tail.out) === 36, `访问日志行数=${tail.out}，期望 36`);
    return `36 条请求完成，访问日志 36 行`;
  });

  // 追加伪造访问日志行：4 个不同 IP（含 IPv6），共 4 行
  await step("追加 4 行伪造访问日志（3 个不同 IPv4 + 1 个 IPv6，含自定义 $host 扩展字段）以验证 UV / Top IP", async () => {
    const forged = [
      `203.0.113.10 - - [${T.accTs}] "GET /a HTTP/1.1" 200 1234 "https://nebula.example/ref" "curl/8.5.0" "nebula-stats-test.local"`,
      `203.0.113.10 - - [${T.accTs}] "GET /b HTTP/1.1" 200 1000 "-" "curl/8.5.0" "nebula-stats-test.local"`,
      `203.0.113.11 - - [${T.accTs}] "GET /missing HTTP/1.1" 404 162 "-" "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)"`,
      `2001:db8::5 - - [${T.accTs}] "GET /a HTTP/1.1" 200 2048 "-" "Mozilla/5.0 (X11; Linux x86_64) Chrome/126.0.0.0 Safari/537.36"`,
    ];
    await appendLines(ACCESS_LOG, forged);
    const tail = await localSh(`sudo -n wc -l < ${ACCESS_LOG}`);
    assert(Number(tail.out) === 40, `追加后行数=${tail.out}，期望 40`);
    return "已追加 4 行（203.0.113.10×2、203.0.113.11、2001:db8::5）";
  });

  // 追加伪造错误日志行
  await step("追加 5 行伪 error_log（error×3 含 2 条同模板、warn×1、crit×1）并加 1 行旧时间 error 行", async () => {
    const lines = [
      `${T.errTs} [error] 4242#0: *9001 open() "/var/www/nebula-stats-test/missing.html" failed (2: No such file or directory), client: 203.0.113.11, server: nebula-stats-test.local, request: "GET /missing HTTP/1.1"`,
      `${T.errTs} [error] 4242#0: *9002 open() "/var/www/nebula-stats-test/other.html" failed (2: No such file or directory), client: 203.0.113.12, server: nebula-stats-test.local, request: "GET /other HTTP/1.1"`,
      `${T.errTs} [error] 4242#0: *9003 open() "/var/www/nebula-stats-test/third.html" failed (2: No such file or directory), client: 203.0.113.13, server: nebula-stats-test.local, request: "GET /third HTTP/1.1"`,
      `${T.errTs} [warn] 4242#0: *9004 upstream timed out (110: Connection timed out) while reading response header`,
      `${T.errTs} [crit] 4242#0: *9005 SSL_do_handshake() failed (SSL: error:1417D18C)`,
      `2020/01/01 00:00:00 [error] 1#0: *1 old error outside range`,
    ];
    await appendLines(ERROR_LOG, lines);
    const out = await localSh(`sudo -n wc -l < ${ERROR_LOG}`);
    assert(Number(out.out) >= 6, `错误日志行数=${out.out}`);
    return `已追加 ${lines.length} 行`;
  });

  let baseline = null;

  /* 4. /logs/sources */
  await step("GET /logs/sources 从 nginx 配置解析出测试站点的 access_log 与 error_log", async () => {
    const r = await stats("GET", `/logs/sources?hostId=${hostId}`);
    assert(r.status === 200, `status=${r.status} ${r.text.slice(0, 200)}`);
    const d = r.data;
    assert(d.available === true, `available=${d.available}`);
    const acc = (d.accessLogs || []).find((x) => x.path === ACCESS_LOG);
    assert(acc, `accessLogs 缺少 ${ACCESS_LOG}：${(d.accessLogs || []).map((x) => x.path).join(",")}`);
    assert(acc.sizeBytes > 0, `sizeBytes=${acc.sizeBytes}`);
    assert((acc.sites || []).includes(SITE_NAME), `sites=${JSON.stringify(acc.sites)}`);
    const err = (d.errorLogs || []).find((x) => x.path === ERROR_LOG);
    assert(err, `errorLogs 缺少 ${ERROR_LOG}：${(d.errorLogs || []).map((x) => x.path).join(",")}`);
    assert(err.sizeBytes > 0, `error sizeBytes=${err.sizeBytes}`);
    // 默认访问日志也应被发现
    assert((d.accessLogs || []).some((x) => x.path === "/var/log/nginx/access.log"), "应包含默认 /var/log/nginx/access.log");
    return `accessLogs=${d.accessLogs.length}（含测试站点） errorLogs=${d.errorLogs.length} accSize=${acc.sizeBytes}`;
  });

  /* 5. /analyze?range=1h */
  await step("GET /analyze?range=1h：PV/UV/带宽/状态类/方法/Top/趋势断言（验证默认站点 + 测试站点多日志汇总）", async () => {
    const r = await stats("GET", `/analyze?hostId=${hostId}&range=1h&limit=50`);
    assert(r.status === 200, `status=${r.status} ${r.text.slice(0, 300)}`);
    const d = r.data;
    baseline = d;
    assert(d.range === "1h", `range=${d.range}`);
    assert(d.available === true, `available=${d.available}`);
    assert(Array.isArray(d.sourcePaths) && d.sourcePaths.includes(ACCESS_LOG), `sourcePaths=${JSON.stringify(d.sourcePaths)}`);
    assert(d.bucketSeconds === 60, `bucketSeconds=${d.bucketSeconds}`);
    assert(d.truncated === false, `truncated=${d.truncated}`);
    // 多站点汇总：默认 access.log 可能有少量本地测试行，因此只断言 >= 40 且状态码至少包含我们的请求
    assert(d.totalRequests >= 40, `totalRequests=${d.totalRequests}（期望 ≥ 40）`);
    // 针对测试日志单站点精确断言
    return `totalRequests=${d.totalRequests} linesParsed=${d.linesParsed} skipped=${d.linesSkipped} uv=${d.uniqueVisitors} trend=${d.trend.length}`;
  });

  await step("site=nebula-stats-test 精确断言：PV=40、状态码（200×31 / 404×7 / 405×4）、方法分布、带宽、trend 非空", async () => {
    const r = await stats("GET", `/analyze?hostId=${hostId}&range=1h&limit=50&site=${SITE_NAME}`);
    assert(r.status === 200, `status=${r.status} ${r.text.slice(0, 300)}`);
    const d = r.data;
    assert(d.sourcePaths.length === 1 && d.sourcePaths[0] === ACCESS_LOG, `sourcePaths=${JSON.stringify(d.sourcePaths)}`);
    assert(d.totalRequests === 40, `totalRequests=${d.totalRequests} want 40`);
    assert(d.linesParsed === 40 && d.linesSkipped === 0, `linesParsed=${d.linesParsed} skipped=${d.linesSkipped}`);
    // 状态类：2xx = 31（/a 10 + /b 8 + /c 6 + HEAD /a 2 + forged 200×3 = 29? 重新计算：）
    // 真实请求：/a GET 10(200) + /b 8(200) + /c 6(200) + HEAD /a 2(200) = 26 个 200；
    // /missing 6(404) + POST /api 4(405)；
    // 伪造：200×3 + 404×1 → 200 共 29，404 共 7，405 共 4；合计 40。
    assert(d.statusClasses["2xx"] === 29, `2xx=${d.statusClasses["2xx"]} want 29`);
    assert(d.statusClasses["4xx"] === 11, `4xx=${d.statusClasses["4xx"]} want 11`);
    assert(d.statusClasses["5xx"] === 0, `5xx=${d.statusClasses["5xx"]}`);
    const codeMap = Object.fromEntries(d.statusCodes.map((c) => [c.code, c.count]));
    assert(codeMap[200] === 29 && codeMap[404] === 7 && codeMap[405] === 4, `statusCodes=${JSON.stringify(d.statusCodes)}`);
    // 错误率 = 11/40
    assert(Math.abs(d.errorRate - 0.275) < 0.001, `errorRate=${d.errorRate}`);
    // 带宽 > 0 且平均值一致
    assert(d.bandwidthBytes > 0, `bandwidthBytes=${d.bandwidthBytes}`);
    assert(Math.abs(d.avgBytesPerRequest - d.bandwidthBytes / 40) < 0.05, `avgBytesPerRequest=${d.avgBytesPerRequest}`);
    // 方法
    const methods = Object.fromEntries(d.methodDist.map((m) => [m.method, m.count]));
    assert(methods.GET === 34 && methods.POST === 4 && methods.HEAD === 2, `methodDist=${JSON.stringify(d.methodDist)}`);
    // Top 路径
    const pathMap = Object.fromEntries(d.topPaths.map((p) => [p.path, p]));
    assert(pathMap["/a"] && pathMap["/a"].count === 14, `topPaths /a=${JSON.stringify(pathMap["/a"])}`);
    assert(pathMap["/b"] && pathMap["/b"].count === 9, `topPaths /b=${JSON.stringify(pathMap["/b"])}`);
    assert(pathMap["/c"] && pathMap["/c"].count === 6, `topPaths /c=${JSON.stringify(pathMap["/c"])}（应去掉查询串 ?x=1）`);
    assert(pathMap["/missing"] && pathMap["/missing"].count === 7 && pathMap["/missing"].errors === 7, `topPaths /missing=${JSON.stringify(pathMap["/missing"])}`);
    assert(pathMap["/a"].share === 0.35, `/a share=${pathMap["/a"].share}`);
    assert(d.topPaths.length <= 50, `topPaths length=${d.topPaths.length}`);
    // UA
    const uaJoined = d.topUserAgents.map((u) => u.ua).join(" | ");
    assert(/Googlebot/.test(uaJoined), `topUserAgents 缺少 Googlebot：${uaJoined.slice(0, 200)}`);
    assert(/Chrome\/126/.test(uaJoined), `topUserAgents 缺少 Chrome：${uaJoined.slice(0, 200)}`);
    assert(/curl\/8\.5/.test(uaJoined), `topUserAgents 缺少 curl：${uaJoined.slice(0, 200)}`);
    const uaSum = d.topUserAgents.reduce((a, u) => a + u.count, 0);
    assert(uaSum === 40, `UA 计数和=${uaSum}`);
    // Referer
    const refMap = Object.fromEntries(d.topReferers.map((x) => [x.referer, x.count]));
    assert(refMap[REFERER] === 5, `referer 计数=${refMap[REFERER]} want 5`);
    assert(refMap["-"] === 35, `直接访问计数=${refMap["-"]} want 35`);
    // UV / Top IP：127.0.0.1 + 203.0.113.10 + 203.0.113.11 + 2001:db8::5 = 4
    assert(d.uniqueVisitors === 4, `uniqueVisitors=${d.uniqueVisitors} want 4`);
    const ipMap = Object.fromEntries(d.topIps.map((x) => [x.ip, x]));
    assert(ipMap["127.0.0.1"] && ipMap["127.0.0.1"].count === 36 && ipMap["127.0.0.1"].private === true, `topIps 127.0.0.1=${JSON.stringify(ipMap["127.0.0.1"])}`);
    assert(ipMap["203.0.113.10"] && ipMap["203.0.113.10"].count === 2 && ipMap["203.0.113.10"].bytes === 2234, `topIps 203.0.113.10=${JSON.stringify(ipMap["203.0.113.10"])}`);
    assert(ipMap["2001:db8::5"] && ipMap["2001:db8::5"].count === 1, `topIps IPv6=${JSON.stringify(ipMap["2001:db8::5"])}`);
    // Bot share：curl 8.5（15 条：/a 4 + /b 3 + /c 2 + /missing 2 + POST 2 + HEAD 1 + forged 2 = 16？）
    // 重新计算 curl：真实 /a 4 + /b 3 + /c 2 + /missing 2 + POST /api 2 + HEAD /a 1 = 14；伪造 2 行 curl = 16；
    // Googlebot：真实 /a 1 + /b 1 + 伪造 1 = 3；共 bot=19；browser = Chrome 真实 /a 4+/b 4+/c 2+/missing 2+/api 2+/HEAD 1 = 15 + 伪造 1 = 16；Firefox 1+2+2=5；总计 19+16+5=40
    assert(d.botShare === 0.475, `botShare=${d.botShare} want 0.475`);
    // trend
    assert(Array.isArray(d.trend) && d.trend.length === 60, `trend length=${d.trend?.length} want 60`);
    const trendSum = d.trend.reduce((a, b) => a + b.requests, 0);
    assert(trendSum === 40, `trend 请求和=${trendSum}`);
    const trendErr = d.trend.reduce((a, b) => a + b.errors, 0);
    assert(trendErr === 11, `trend 错误和=${trendErr}`);
    for (let i = 1; i < d.trend.length; i++) {
      assert(d.trend[i].bucket > d.trend[i - 1].bucket, "trend 桶未按时间升序");
    }
    // 缓存：第二次请求命中缓存
    const r2 = await stats("GET", `/analyze?hostId=${hostId}&range=1h&limit=50&site=${SITE_NAME}`);
    assert(r2.status === 200 && r2.data.cached === true, `二次请求应命中缓存：cached=${r2.data?.cached}`);
    const r3 = await stats("GET", `/analyze?hostId=${hostId}&range=1h&limit=50&site=${SITE_NAME}&refresh=1`);
    assert(r3.status === 200 && r3.data.cached === false, `refresh=1 应绕过缓存：cached=${r3.data?.cached}`);
    return `PV=40 UV=4 2xx=29 4xx=11 errRate=${d.errorRate} bytes=${d.bandwidthBytes} trend=60桶 botShare=${d.botShare}`;
  });

  await step("source=web 仅统计浏览器 UA（排除 curl/Googlebot），site 路径形式、limit 生效", async () => {
    const r = await stats("GET", `/analyze?hostId=${hostId}&range=1h&limit=50&site=${SITE_NAME}&source=web`);
    assert(r.status === 200, `status=${r.status}`);
    const d = r.data;
    // 浏览器：Chrome 16 + Firefox 5 = 21
    assert(d.totalRequests === 21, `source=web total=${d.totalRequests} want 21`);
    assert(d.botShare === 0, `source=web botShare=${d.botShare}`);
    assert(!d.topUserAgents.some((u) => /curl/.test(u.ua)), "source=web 不应含 curl");
    assert(d.notices.some((n) => n.includes("source=web")), `notices=${JSON.stringify(d.notices)}`);
    // 路径形式 site
    const r2 = await stats("GET", `/analyze?hostId=${hostId}&range=1h&limit=2&site=${encodeURIComponent(ACCESS_LOG)}`);
    assert(r2.status === 200 && r2.data.totalRequests === 40, `site=path total=${r2.data?.totalRequests}`);
    assert(r2.data.topPaths.length === 2, `limit=2 topPaths=${r2.data.topPaths.length}`);
    return `web=${d.totalRequests} topPaths(limit=2)=${r2.data.topPaths.length}`;
  });

  await step("range=all / 6h / 24h / 7d 与 range=1h 对比；异常参数校验（range/source/limit/非法 logFile/site）", async () => {
    const all = await stats("GET", `/analyze?hostId=${hostId}&range=all&limit=50&site=${SITE_NAME}`);
    assert(all.status === 200, `range=all status=${all.status}`);
    assert(all.data.totalRequests === 40, `range=all total=${all.data.totalRequests}`);
    assert(all.data.trend.length > 0 && all.data.trend.length <= 60, `range=all trend=${all.data.trend.length}`);
    assert(all.data.range === "all", `range=${all.data.range}`);
    assert(all.data.trend.reduce((a, b) => a + b.requests, 0) === 40, "range=all trend 和应为 40");
    for (const [rg, wantBuckets] of [
      ["6h", 72],
      ["24h", 24],
      ["7d", 28],
    ]) {
      const rr = await stats("GET", `/analyze?hostId=${hostId}&range=${rg}&limit=50&site=${SITE_NAME}`);
      assert(rr.status === 200, `range=${rg} status=${rr.status}`);
      assert(rr.data.totalRequests === 40, `range=${rg} total=${rr.data.totalRequests}`);
      assert(rr.data.trend.length === wantBuckets, `range=${rg} trend=${rr.data.trend.length} want ${wantBuckets}`);
    }
    const badRange = await stats("GET", `/analyze?hostId=${hostId}&range=3d`);
    assert(badRange.status === 400, `range=3d 期望 400 实际 ${badRange.status}`);
    const badSource = await stats("GET", `/analyze?hostId=${hostId}&source=bot`);
    assert(badSource.status === 400, `source=bot 期望 400 实际 ${badSource.status}`);
    const badLimit = await stats("GET", `/analyze?hostId=${hostId}&limit=0`);
    assert(badLimit.status === 400, `limit=0 期望 400 实际 ${badLimit.status}`);
    for (const lf of ["../../etc/passwd", "/etc/passwd", "/var/log/nginx/other-not-discovered.log", "/var/log/syslog"]) {
      const rA = await stats("GET", `/analyze?hostId=${hostId}&logFile=${encodeURIComponent(lf)}`);
      assert(rA.status === 400, `非法 logFile=${lf} 在 /analyze 期望 400 实际 ${rA.status} ${rA.text.slice(0, 120)}`);
      const rE = await stats("GET", `/errors?hostId=${hostId}&logFile=${encodeURIComponent(lf)}`);
      assert(rE.status === 400, `非法 logFile=${lf} 在 /errors 期望 400 实际 ${rE.status}`);
    }
    const badSite = await stats("GET", `/analyze?hostId=${hostId}&site=no-such-site`);
    assert(badSite.status === 400, `未知 site 期望 400 实际 ${badSite.status}`);
    return `all=${all.data.totalRequests}(trend ${all.data.trend.length}) · 6h=72 · 24h=24 · 7d=28 · 非法参数均 400`;
  });

  await step("多站点汇总：不限 site 时 /analyze 汇总全部发现的 access_log（含默认 access.log 与测试日志）", async () => {
    const r = await stats("GET", `/analyze?hostId=${hostId}&range=all&limit=50&refresh=1`);
    assert(r.status === 200, `status=${r.status}`);
    assert(r.data.sourcePaths.length >= 2, `sourcePaths 应 ≥ 2 个：${JSON.stringify(r.data.sourcePaths)}`);
    assert(r.data.sourcePaths.includes(ACCESS_LOG) && r.data.sourcePaths.includes("/var/log/nginx/access.log"), `sourcePaths=${JSON.stringify(r.data.sourcePaths)}`);
    assert(r.data.totalRequests >= 40, `汇总 total=${r.data.totalRequests}`);
    return `sourcePaths=${r.data.sourcePaths.length} 个 · total=${r.data.totalRequests}`;
  });

  /* 6. /errors */
  await step("GET /errors?range=1h：解析 error_log、level 统计、Top 模板聚合（去数字）、最近行", async () => {
    const r = await stats("GET", `/errors?hostId=${hostId}&range=1h&limit=50&site=${SITE_NAME}`);
    assert(r.status === 200, `status=${r.status} ${r.text.slice(0, 300)}`);
    const d = r.data;
    assert(d.available === true, `available=${d.available}`);
    assert(d.sourcePaths.includes(ERROR_LOG), `sourcePaths=${JSON.stringify(d.sourcePaths)}`);
    assert(d.total >= 5, `total=${d.total}`);
    assert((d.byLevel.error || 0) === 3, `byLevel.error=${d.byLevel.error} want 3`);
    assert((d.byLevel.warn || 0) === 1, `byLevel.warn=${d.byLevel.warn}`);
    assert((d.byLevel.crit || 0) === 1, `byLevel.crit=${d.byLevel.crit}`);
    // 2020 年的旧 error 行不应出现在 range=1h
    assert(d.total === 5, `range=1h total=${d.total} want 5（旧行应被过滤）`);
    const openPattern = d.topMessages.find((m) => m.pattern.includes("open()") && m.pattern.includes("failed"));
    assert(openPattern, `topMessages 缺少 open() 模板：${JSON.stringify(d.topMessages).slice(0, 300)}`);
    assert(openPattern.count === 3, `open() 模板聚合 count=${openPattern.count} want 3`);
    assert(openPattern.sample.includes("/var/www/nebula-stats-test/missing.html"), `sample=${openPattern.sample}`);
    assert(!/[0-9]/.test(openPattern.pattern), `模板仍含数字：${openPattern.pattern}`);
    assert(d.topMessages.some((m) => /upstream timed out/.test(m.pattern)), "缺少 upstream timed out 模板");
    assert(d.topMessages.some((m) => /SSL_do_handshake/.test(m.pattern)), "缺少 SSL_do_handshake 模板");
    assert(Array.isArray(d.lines) && d.lines.length === 5, `lines=${d.lines?.length}`);
    assert(d.lines.some((l) => l.level === "crit"), "lines 缺少 crit 行");
    assert(d.lines.every((l) => l.ts && l.message), "lines 缺少 ts/message");
    // range=all 包含 2020 年的旧行
    const all = await stats("GET", `/errors?hostId=${hostId}&range=all&limit=50&site=${SITE_NAME}`);
    assert(all.status === 200 && all.data.total >= 6, `range=all total=${all.data?.total} 期望 ≥ 6`);
    return `total=${d.total} levels=${JSON.stringify(d.byLevel)} patterns=${d.topMessages.length} all=${all.data.total}`;
  });

  /* 7. clear-cache */
  await step("POST /clear-cache 清理缓存；清理后再次请求重新读取日志", async () => {
    const r = await stats("POST", "/clear-cache", { hostId });
    assert(r.status === 200 && r.data.ok === true, `status=${r.status} ${r.text}`);
    const a = await stats("GET", `/analyze?hostId=${hostId}&range=1h&limit=50&site=${SITE_NAME}`);
    assert(a.status === 200 && a.data.cached === false, `clear-cache 后应未命中缓存：cached=${a.data?.cached}`);
    return "clear-cache ok，缓存已清空";
  });

  await cleanup();

  console.log("\n================ nginx-stats 后端验证汇总 ================");
  console.log(`PASS: ${passed}  FAIL: ${failed}`);
  if (failures.length) {
    for (const f of failures) console.log(`  ✗ ${f.name} — ${f.detail}`);
  }
  process.exitCode = failed === 0 ? 0 : 1;
}

async function cleanup() {
  await removeTestSite();
  try {
    if (hostId) await jsonReq("DELETE", `/api/hosts/${hostId}`).catch(() => {});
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
  const chk = await localSh(`sudo -n nginx -t >/dev/null 2>&1 && systemctl is-active nginx || true`);
  console.log(`[cleanup] 已删除测试站点/日志/主机/数据目录并停止服务；nginx=${chk.out || "unknown"}`);
}

main().catch(async (err) => {
  console.error("未捕获错误：", err);
  fail("未捕获错误", err instanceof Error ? err.message : String(err));
  await cleanup();
  console.log(`PASS: ${passed}  FAIL: ${failed}`);
  process.exitCode = 1;
});
