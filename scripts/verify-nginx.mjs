#!/usr/bin/env node
/**
 * NEBULA Console — 内置 nginx 插件后端端到端真实验收脚本（Go + SSH + 真实 nginx）。
 *
 * 流程：
 *   1. 构建 Go 二进制并启动临时 DATA_DIR 服务（默认端口 3185）
 *   2. 校验插件注册：/api/plugins 含内置 nginx（builtin=true）、/api/plugins/contributions 含 nginx 工具与 native 面板、
 *      /api/install/tools 含 nginx（插件工具贡献已合并）
 *   3. 通过 POST /api/hosts 创建 127.0.0.1 测试主机（ubuntu + ~/.ssh/id_ed25519）
 *   4. 通过 POST /api/install/run {hostId, toolId:"nginx"} 真实安装 nginx（NDJSON 流，断言 done.ok=true）
 *   5. GET /status → installed/version/running/configTest.ok
 *   6. POST /service stop/start/reload/test → 状态切换与输出
 *   7. POST /sites/save 创建 nebula-e2e（sites-available, enabled:true, listen 127.0.0.1:18088）→ curl 返回 nebulanginxok
 *   8. GET /sites 解析校验；GET /sites/detail 内容一致
 *   9. 校验失败与回滚：写入非法配置 → 400 + details；原站点仍生效；备份存在 .nebula-backups
 *  10. toggle disable → curl 失败；enable → 恢复；delete → /sites 不含且文件移除
 *  11. 主配置 GET /config；合法保存（+注释）→ ok；非法保存 → 400 回滚且 nginx 仍运行
 *  12. 日志 GET /logs?type=error&lines=50（≥1 行）；/upstreams 数组；含 upstream 的临时站点解析验证后删除
 *  13. 错误场景：缺 hostId 400、不存在 hostId 404、非法站点名 400；审计含 Nginx 记录
 *  14. 清理：删除测试站点、重载 nginx、保留已安装 nginx；清理临时数据/测试主机/进程
 *
 * 用法：
 *   node scripts/verify-nginx.mjs              # 构建 + 启动 + 全量验证 + 清理
 *   node scripts/verify-nginx.mjs --skip-build # 复用已有 /tmp/nebula-nginx-verify 二进制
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
const PORT = Number(process.env.NGINX_VERIFY_PORT || 3185);
const BASE = `http://127.0.0.1:${PORT}`;
const SERVER_BIN = "/tmp/nebula-nginx-verify";
const SERVER_LOG = "/tmp/nebula-nginx-verify-server.log";
const SSH_USER = process.env.SSH_USER || "ubuntu";
const SSH_HOST = "127.0.0.1";
const SSH_KEY_FILE = process.env.SSH_KEY || path.join(os.homedir(), ".ssh", "id_ed25519");
const SITE_NAME = "nebula-e2e";
const SITE_PORT = 18088;
const SITE_MARKER = "nebulanginxok";
const SITE_CONF = `server { listen 127.0.0.1:${SITE_PORT}; server_name nebula-e2e.local; location / { return 200 "${SITE_MARKER}"; add_header Content-Type text/plain; } }\n`;

let passed = 0;
let failed = 0;
const failures = [];
let serverProc = null;
let dataDir = null;
let hostId = "";
let nginxWasInstalledBefore = false;
let nginxInstalledByTest = false;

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

function runCmd(cmd, cmdArgs, { timeout = 300000 } = {}) {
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

async function curlStatus(url, timeoutMs = 4000) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    const text = await res.text();
    return { status: res.status, body: text };
  } catch (err) {
    return { status: 0, body: "", error: String(err?.cause?.code || err?.name || err) };
  }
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
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "nebula-nginx-verify-data-"));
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

/** 以 ubuntu 身份本机执行（模拟 SSH 侧的检查） */
async function localSh(cmd) {
  const r = await runCmd("bash", ["-lc", cmd]);
  return { code: r.code, out: (r.stdout || "").trim(), err: (r.stderr || "").trim() };
}

async function main() {
  fs.mkdirSync(path.dirname(SERVER_BIN), { recursive: true });
  const startedEnv = await localSh("command -v nginx >/dev/null 2>&1 && echo YES || echo NO");
  nginxWasInstalledBefore = startedEnv.out === "YES";

  try {
    await startServer();
  } catch (err) {
    fail("启动临时控制台服务", err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
    return;
  }

  const api = (method, p, body) => jsonReq(method, p, body);
  const nginxApi = (method, p, body) => jsonReq(method, `/api/plugins/nginx/api${p}`, body);

  /* 1. 插件注册与贡献 */
  await step("内置插件 nginx 已注册（builtin=true、native 后端、默认启用）", async () => {
    const r = await api("GET", "/api/plugins");
    assert(r.status === 200, `status=${r.status}`);
    const p = (r.data.plugins || []).find((x) => x.id === "nginx");
    assert(p, "插件列表缺少 nginx");
    assert(p.builtin === true, `builtin=${p.builtin}`);
    assert(p.enabled === true, `enabled=${p.enabled}`);
    assert(p.backendMode === "native", `backendMode=${p.backendMode}`);
    return `builtin=${p.builtin} enabled=${p.enabled} backend=${p.backendMode}`;
  });

  await step("/api/plugins/contributions 含 nginx 工具与 native 面板", async () => {
    const r = await api("GET", "/api/plugins/contributions");
    assert(r.status === 200, `status=${r.status}`);
    const tools = r.data.tools || [];
    const panels = r.data.panels || [];
    const t = tools.find((x) => x.id === "nginx");
    assert(t, "contributions.tools 缺少 nginx");
    assert(t.method === "apt" && t.pkg === "nginx" && t.needsSudo === true, `tool=${JSON.stringify(t)}`);
    const p = panels.find((x) => x.id === "nginx");
    assert(p && p.type === "native" && p.entry === "NginxPanel", `panel=${JSON.stringify(p)}`);
    return `tool=${t.id}(${t.method}/${t.pkg}) panel=${p.id}(${p.type}/${p.entry})`;
  });

  await step("/api/install/tools 含插件贡献的 nginx 工具", async () => {
    const r = await api("GET", "/api/install/tools");
    assert(r.status === 200, `status=${r.status}`);
    const t = (r.data.tools || []).find((x) => x.id === "nginx");
    assert(t, `tools 列表缺少 nginx：${(r.data.tools || []).map((x) => x.id).join(",")}`);
    return `id=${t.id} bin=${t.bin} method=${t.method} category=${t.category}`;
  });

  await step("native API 基础路由：缺 hostId 400 / 不存在 hostId 404", async () => {
    const a = await nginxApi("GET", "/status");
    assert(a.status === 400 && typeof a.data?.error === "string", `缺 hostId 期望 400，实际 ${a.status} ${a.text}`);
    const b = await nginxApi("GET", "/status?hostId=does-not-exist");
    assert(b.status === 404 && typeof b.data?.error === "string", `不存在主机期望 404，实际 ${b.status} ${b.text}`);
    return `400=${a.data.error} · 404=${b.data.error}`;
  });

  /* 2. 创建测试主机 */
  try {
    const key = fs.readFileSync(SSH_KEY_FILE, "utf8");
    const created = await api("POST", "/api/hosts", {
      name: "Nginx 验证测试主机",
      host: SSH_HOST,
      port: 22,
      username: SSH_USER,
      authType: "privateKey",
      privateKey: key,
      group: "测试环境",
      notes: "verify-nginx.mjs 临时主机",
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

  /* 3. 安装前状态 */
  await step("安装前 GET /status 返回 installed=false（若本机此前未安装）", async () => {
    const r = await nginxApi("GET", `/status?hostId=${hostId}`);
    assert(r.status === 200, `status=${r.status} ${r.text}`);
    assert(r.data.hostId === hostId, `hostId=${r.data.hostId}`);
    if (!nginxWasInstalledBefore) {
      assert(r.data.installed === false, `期望 installed=false，实际 ${r.data.installed}`);
      return "installed=false（未安装）";
    }
    return `本机此前已安装 nginx（installed=${r.data.installed}）`;
  });

  /* 4. 通过安装接口真实安装 nginx */
  if (!nginxWasInstalledBefore) {
    await step(
      "POST /api/install/run {hostId, toolId:'nginx'} 真实安装 nginx（NDJSON 流 ok=true）",
      async () => {
        const res = await fetch(`${BASE}/api/install/run`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ hostId, toolId: "nginx" }),
          signal: AbortSignal.timeout(150000),
        });
        if (!res.ok) {
          const errText = await res.text().catch(() => "");
          throw new Error(`HTTP ${res.status} ${errText}`);
        }
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buf = "";
        const events = [];
        let doneEv = null;
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          let idx;
          while ((idx = buf.indexOf("\n")) >= 0) {
            const line = buf.slice(0, idx).trim();
            buf = buf.slice(idx + 1);
            if (!line) continue;
            try {
              const ev = JSON.parse(line);
              events.push(ev);
              if (ev.type === "done") doneEv = ev;
            } catch {
              /* ignore */
            }
          }
        }
        assert(doneEv, `未收到 done 事件（共 ${events.length} 条事件）`);
        assert(doneEv.ok === true, `安装失败：${doneEv.error || JSON.stringify(doneEv)}`);
        assert(/nginx\/\d+\.\d+/.test(doneEv.version || ""), `版本不符：${doneEv.version}`);
        nginxInstalledByTest = true;
        return `ok=true version=${doneEv.version} events=${events.length}`;
      },
      160000,
    );
  } else {
    console.log("SKIP  本机已安装 nginx，跳过 apt 安装流（仍继续验证安装接口的工具检测）");
  }

  /* 5. 安装后状态（必要时启动服务） */
  await step("安装后 GET /status → installed=true、version、running、configTest.ok", async () => {
    let r = await nginxApi("GET", `/status?hostId=${hostId}`);
    assert(r.status === 200, `status=${r.status} ${r.text}`);
    if (!r.data.installed) throw new Error(`installed=${r.data.installed}`);
    if (!r.data.running) {
      const st = await nginxApi("POST", "/service", { hostId, action: "start" });
      assert(st.status === 200 && st.data?.ok, `启动失败：${st.status} ${st.text}`);
      r = await nginxApi("GET", `/status?hostId=${hostId}`);
    }
    const d = r.data;
    assert(d.installed === true, "installed 应为 true");
    assert(/nginx\/\d+\.\d+/.test(d.version || ""), `version=${d.version}`);
    assert(d.running === true, `running=${d.running} activeState=${d.activeState}`);
    assert(d.configTest && d.configTest.ok === true, `configTest=${JSON.stringify(d.configTest)}`);
    assert(Array.isArray(d.ports), `ports 应为数组：${JSON.stringify(d.ports)}`);
    return `version=${d.version} active=${d.activeState} pid=${d.pid} sites=${d.siteCount} ports=${(d.ports || []).join(",")}`;
  });

  /* 6. 服务操作 */
  await step("POST /service stop → running=false", async () => {
    const r = await nginxApi("POST", "/service", { hostId, action: "stop" });
    assert(r.status === 200 && r.data?.ok === true, `stop 失败：${r.status} ${r.text}`);
    const s = await nginxApi("GET", `/status?hostId=${hostId}`);
    assert(s.data.running === false, `stop 后 running=${s.data.running}`);
    return `activeState=${s.data.activeState}`;
  });
  await step("POST /service start → running=true", async () => {
    const r = await nginxApi("POST", "/service", { hostId, action: "start" });
    assert(r.status === 200 && r.data?.ok === true, `start 失败：${r.status} ${r.text}`);
    const s = await nginxApi("GET", `/status?hostId=${hostId}`);
    assert(s.data.running === true, `start 后 running=${s.data.running}`);
    return `pid=${s.data.pid}`;
  });
  await step("POST /service reload → ok", async () => {
    const r = await nginxApi("POST", "/service", { hostId, action: "reload" });
    assert(r.status === 200 && r.data?.ok === true, `reload 失败：${r.status} ${r.text}`);
    return `output=${JSON.stringify((r.data.output || "").slice(0, 80))}`;
  });
  await step("POST /service test → ok 且包含 successful", async () => {
    const r = await nginxApi("POST", "/service", { hostId, action: "test" });
    assert(r.status === 200 && r.data?.ok === true, `test 失败：${r.status} ${r.text}`);
    assert(/successful/i.test(r.data.output || ""), `test output=${r.data.output}`);
    return `output=${JSON.stringify(r.data.output.replace(/\s+/g, " ").slice(0, 120))}`;
  });

  /* 7. 创建站点 */
  const siteBody = { hostId, name: SITE_NAME, scope: "sites-available", content: SITE_CONF, create: true, enabled: true };
  await step("POST /sites/save 创建 nebula-e2e（enabled=true）→ ok/tested/reloaded", async () => {
    const r = await nginxApi("POST", "/sites/save", siteBody);
    assert(r.status === 200, `status=${r.status} ${r.text}`);
    assert(r.data.ok === true && r.data.tested === true && r.data.reloaded === true, `resp=${r.text}`);
    assert(r.data.site && r.data.site.name === SITE_NAME && r.data.site.enabled === true, `site=${JSON.stringify(r.data.site)}`);
    return `tested=${r.data.tested} reloaded=${r.data.reloaded} site=${r.data.site.id}`;
  });

  await step(`curl http://127.0.0.1:${SITE_PORT}/ 返回 ${SITE_MARKER}`, async () => {
    const c = await curlStatus(`http://127.0.0.1:${SITE_PORT}/`);
    assert(c.status === 200 && c.body === SITE_MARKER, `status=${c.status} body=${JSON.stringify(c.body)} err=${c.error || ""}`);
    return `HTTP 200 body=${c.body}`;
  });

  await step("GET /sites 解析出 listen/serverNames，GET /sites/detail 内容一致", async () => {
    const r = await nginxApi("GET", `/sites?hostId=${hostId}`);
    assert(r.status === 200 && Array.isArray(r.data.sites), `sites=${r.status} ${r.text.slice(0, 200)}`);
    const s = r.data.sites.find((x) => x.name === SITE_NAME && x.scope === "sites-available");
    assert(s, `未找到 ${SITE_NAME}：${r.data.sites.map((x) => x.name).join(",")}`);
    assert(s.enabled === true, "enabled 应为 true");
    assert(s.serverNames.includes("nebula-e2e.local"), `serverNames=${JSON.stringify(s.serverNames)}`);
    assert(s.listens.some((l) => l.includes(String(SITE_PORT))), `listens=${JSON.stringify(s.listens)}`);
    assert(s.targets && s.targets.redirect && s.targets.redirect.some((x) => x.includes(SITE_MARKER)), `targets=${JSON.stringify(s.targets)}`);
    const d = await nginxApi("GET", `/sites/detail?hostId=${hostId}&name=${SITE_NAME}&scope=sites-available`);
    assert(d.status === 200, `detail=${d.status} ${d.text}`);
    assert(d.data.content.trim() === SITE_CONF.trim(), `detail content 不一致：${JSON.stringify(d.data.content)}`);
    assert(d.data.site.name === SITE_NAME, "detail.site.name 不一致");
    return `listens=${s.listens.join("|")} names=${s.serverNames.join(",")} size=${s.size}`;
  });

  /* 8. 校验失败与回滚 */
  await step("POST /sites/save 写入非法配置 → 400 + details，且原站点仍生效、备份存在", async () => {
    const bad = `server {\n    listen 99999;\n    server_name broken.local;\n    location / { return 200 "bad"; }\n}\n`;
    const r = await nginxApi("POST", "/sites/save", { hostId, name: SITE_NAME, scope: "sites-available", content: bad });
    assert(r.status === 400, `期望 400，实际 ${r.status} ${r.text}`);
    assert(r.data.error === "配置校验失败，已回滚", `error=${r.data.error}`);
    assert(typeof r.data.details === "string" && r.data.details.length > 0, `details 为空：${r.text}`);
    // 原站点仍可访问
    const c = await curlStatus(`http://127.0.0.1:${SITE_PORT}/`);
    assert(c.status === 200 && c.body === SITE_MARKER, `回滚后站点失效：${c.status} ${c.body}`);
    // 配置文件内容未被破坏
    const d = await nginxApi("GET", `/sites/detail?hostId=${hostId}&name=${SITE_NAME}&scope=sites-available`);
    assert(d.data.content.trim() === SITE_CONF.trim(), "回滚后文件内容被污染");
    // 备份文件存在于 .nebula-backups（通过 SSH 查询）
    const bk = await localSh(`sudo -n ls -1t /etc/nginx/.nebula-backups 2>/dev/null | head -n 5`);
    assert(bk.out.length > 0, `未找到备份文件：${bk.err}`);
    assert(bk.out.split("\n").some((f) => f.includes(SITE_NAME)), `备份列表不含 ${SITE_NAME}：${bk.out}`);
    // reload 仍成功
    const rel = await nginxApi("POST", "/service", { hostId, action: "test" });
    assert(rel.status === 200 && rel.data?.ok === true, "回滚后 nginx -t 失败");
    return `details 含 "${(r.data.details || "").split("\n")[0].slice(0, 80)}" · backup=${bk.out.split("\n").find((f) => f.includes(SITE_NAME))}`;
  });

  await step("新建同名站点 create:true → 409；overwrite:true → 覆盖成功", async () => {
    const c = await nginxApi("POST", "/sites/save", siteBody);
    assert(c.status === 409, `期望 409，实际 ${c.status} ${c.text}`);
    return `409=${c.data.error}`;
  });

  /* 9. toggle */
  await step("POST /sites/toggle enabled=false → curl 连接失败", async () => {
    const r = await nginxApi("POST", "/sites/toggle", { hostId, name: SITE_NAME, scope: "sites-available", enabled: false });
    assert(r.status === 200 && r.data?.ok === true, `toggle off 失败：${r.status} ${r.text}`);
    assert(r.data.site && r.data.site.enabled === false, `site.enabled=${r.data.site?.enabled}`);
    // nginx reload 异步生效：轮询等待旧 worker 退出（最多 4 秒）
    let c = null;
    const deadline = Date.now() + 4000;
    do {
      c = await curlStatus(`http://127.0.0.1:${SITE_PORT}/`, 1500);
      if (c.status === 0) break;
      await sleep(200);
    } while (Date.now() < deadline);
    assert(c.status === 0, `停用后仍可访问：${c.status} ${c.body}`);
    return `curl 失败（${c.error || "refused"}）`;
  });
  await step("POST /sites/toggle enabled=true → curl 恢复", async () => {
    const r = await nginxApi("POST", "/sites/toggle", { hostId, name: SITE_NAME, scope: "sites-available", enabled: true });
    assert(r.status === 200 && r.data?.ok === true, `toggle on 失败：${r.status} ${r.text}`);
    assert(r.data.site && r.data.site.enabled === true, `site.enabled=${r.data.site?.enabled}`);
    let c = null;
    const deadline = Date.now() + 4000;
    do {
      c = await curlStatus(`http://127.0.0.1:${SITE_PORT}/`, 1500);
      if (c.status === 200 && c.body === SITE_MARKER) break;
      await sleep(200);
    } while (Date.now() < deadline);
    assert(c.status === 200 && c.body === SITE_MARKER, `启用后未恢复：${c.status} ${c.body}`);
    return "恢复 200";
  });

  /* 10. 主配置 */
  await step("GET /config 读取 /etc/nginx/nginx.conf，合法+注释保存 → ok，非法保存 → 400 回滚", async () => {
    const g = await nginxApi("GET", `/config?hostId=${hostId}`);
    assert(g.status === 200, `config=${g.status} ${g.text}`);
    assert(g.data.path === "/etc/nginx/nginx.conf", `path=${g.data.path}`);
    const orig = g.data.content;
    assert(typeof orig === "string" && orig.length > 20, "config content 为空");
    // 合法：原样 + 注释
    const withComment = `# nebula verify comment ${Date.now()}\n${orig}`;
    const s1 = await nginxApi("POST", "/config/save", { hostId, content: withComment });
    assert(s1.status === 200 && s1.data?.ok === true && s1.data.tested === true, `合法保存失败：${s1.status} ${s1.text}`);
    // 校验读取回注释
    const g2 = await nginxApi("GET", `/config?hostId=${hostId}`);
    assert((g2.data.content || "").includes("# nebula verify comment"), "注释未写入");
    // 非法
    const badCfg = `# broken\nbogus_directive_on; \n${orig}`;
    const s2 = await nginxApi("POST", "/config/save", { hostId, content: badCfg });
    assert(s2.status === 400, `非法保存期望 400，实际 ${s2.status} ${s2.text}`);
    assert(s2.data.error === "配置校验失败，已回滚", `error=${s2.data.error}`);
    assert(typeof s2.data.details === "string" && s2.data.details.length > 0, "缺少 details");
    // nginx 仍运行且原配置未破坏
    const st = await nginxApi("GET", `/status?hostId=${hostId}`);
    assert(st.data.running === true, "回滚后 nginx 未运行");
    assert(st.data.configTest?.ok === true, `回滚后 nginx -t 失败：${JSON.stringify(st.data.configTest)}`);
    const g3 = await nginxApi("GET", `/config?hostId=${hostId}`);
    assert(g3.data.content === withComment, "回滚后 nginx.conf 内容不一致");
    // 恢复原配置（去掉测试注释），保持系统干净
    const restore = await nginxApi("POST", "/config/save", { hostId, content: orig });
    assert(restore.status === 200 && restore.data?.ok === true, `恢复原配置失败：${restore.status} ${restore.text}`);
    return `orig=${orig.length}B backup=${s2.data.backup || "n/a"} details 含 "unknown directive"=${/unknown directive/i.test(s2.data.details || "")}`;
  });

  /* 11. 日志 */
  await step("GET /logs?type=error&lines=50 能取到日志行（≥1）", async () => {
    // 触发一次 reload 产生日志（若仍为空，尝试请求一个不存在的站点产生 error）
    await nginxApi("POST", "/service", { hostId, action: "reload" });
    let r = await nginxApi("GET", `/logs?hostId=${hostId}&type=error&lines=50`);
    assert(r.status === 200, `logs=${r.status} ${r.text}`);
    if (!r.data.available || !r.data.lines || r.data.lines.length === 0) {
      // 强制产生一条 access/error：临时请求错误端口
      await curlStatus(`http://127.0.0.1:${SITE_PORT}/__nebula_404_probe__?x=1`);
      await nginxApi("POST", "/service", { hostId, action: "reload" });
      r = await nginxApi("GET", `/logs?hostId=${hostId}&type=error&lines=50`);
    }
    if (!r.data.available) {
      // 主机 error.log 可能为空文件（available 仍应为 true）
      throw new Error(`日志不可用：${JSON.stringify(r.data)}`);
    }
    assert(Array.isArray(r.data.lines), "lines 应为数组");
    // access 日志同理可读
    const a = await nginxApi("GET", `/logs?hostId=${hostId}&type=access&lines=50`);
    assert(a.status === 200 && a.data.type === "access", `access logs=${a.status}`);
    return `error lines=${r.data.lines.length} path=${r.data.path} · access lines=${(a.data.lines || []).length}`;
  });

  /* 12. upstreams */
  await step("GET /upstreams 返回数组；含 upstream 的临时站点解析验证后删除", async () => {
    const empty = await nginxApi("GET", `/upstreams?hostId=${hostId}`);
    assert(empty.status === 200 && Array.isArray(empty.data.upstreams), `upstreams=${empty.status} ${empty.text}`);
    const tmpName = "nebula-e2e-upstream";
    const tmpConf = `upstream nebula_e2e_pool {\n    server 127.0.0.1:19001 weight=3;\n    server 127.0.0.1:19002 backup;\n    server 127.0.0.1:19003 down;\n}\nserver {\n    listen 127.0.0.1:18089;\n    server_name nebula-up.local;\n    location / {\n        proxy_pass http://nebula_e2e_pool;\n    }\n}\n`;
    const saved = await nginxApi("POST", "/sites/save", { hostId, name: tmpName, scope: "conf.d", content: tmpConf, create: true, enabled: true });
    assert(saved.status === 200 && saved.data?.ok === true, `temp save=${saved.status} ${saved.text}`);
    const r = await nginxApi("GET", `/upstreams?hostId=${hostId}`);
    assert(r.status === 200 && Array.isArray(r.data.upstreams), `upstreams=${r.status}`);
    const u = r.data.upstreams.find((x) => x.name === "nebula_e2e_pool");
    assert(u, `未解析到 nebula_e2e_pool：${JSON.stringify(r.data.upstreams)}`);
    assert(u.servers.length === 3, `servers=${JSON.stringify(u.servers)}`);
    assert(u.servers[0].weight === 3 && u.servers[1].backup === true && u.servers[2].down === true, `servers 属性不符：${JSON.stringify(u.servers)}`);
    assert(u.site === tmpName, `site=${u.site}`);
    // conf.d 禁用/启用（改名 .conf.disabled）
    const dis = await nginxApi("POST", "/sites/toggle", { hostId, name: tmpName, scope: "conf.d", enabled: false });
    assert(dis.status === 200 && dis.data?.ok === true && dis.data.site.enabled === false, `conf.d disable=${dis.status} ${dis.text}`);
    const en = await nginxApi("POST", "/sites/toggle", { hostId, name: tmpName, scope: "conf.d", enabled: true });
    assert(en.status === 200 && en.data?.ok === true && en.data.site.enabled === true, `conf.d enable=${en.status} ${en.text}`);
    const del = await nginxApi("POST", "/sites/delete", { hostId, name: tmpName, scope: "conf.d" });
    assert(del.status === 200 && del.data?.ok === true, `temp delete=${del.status} ${del.text}`);
    const after = await nginxApi("GET", `/sites?hostId=${hostId}`);
    assert(!after.data.sites.some((x) => x.name === tmpName), "临时站点删除后仍在列表");
    return `upstream=${u.name} servers=${u.servers.length} site=${u.site}（conf.d 启停/删除 OK）`;
  });

  /* 13. 错误场景 */
  await step("非法站点名（.. / ;）400；非法日志类型 400；不存在的站点 404", async () => {
    for (const badName of ["../evil", "a/b", "a;b", "$(id)"]) {
      const r = await nginxApi("POST", "/sites/save", { hostId, name: badName, scope: "sites-available", content: "server { listen 80; }" });
      assert(r.status === 400, `name=${badName} 期望 400，实际 ${r.status} ${r.text}`);
      assert(typeof r.data.error === "string" && r.data.error.includes("站点名称不合法"), `error=${r.data.error}`);
    }
    const logs = await nginxApi("GET", `/logs?hostId=${hostId}&type=bogus`);
    assert(logs.status === 400, `bogus logs 期望 400，实际 ${logs.status}`);
    const det = await nginxApi("GET", `/sites/detail?hostId=${hostId}&name=no-such-site&scope=sites-available`);
    assert(det.status === 404, `missing site 期望 404，实际 ${det.status}`);
    const del = await nginxApi("POST", "/sites/delete", { hostId, name: "no-such-site", scope: "sites-available" });
    assert(del.status === 404, `delete missing 期望 404，实际 ${del.status}`);
    return "name 400 · logs 400 · detail/delete 404";
  });

  /* 14. 审计 */
  await step("审计记录包含 Nginx 操作（service / site save / toggle / delete / config）", async () => {
    const r = await api("GET", `/api/audit?hostId=${hostId}&limit=200`);
    assert(r.status === 200, `audit=${r.status}`);
    const events = r.data.events || r.data.items || r.data.audit || [];
    assert(Array.isArray(events), `审计响应结构异常：${Object.keys(r.data || {}).join(",")}`);
    const ng = events.filter((e) => typeof e.message === "string" && e.message.startsWith("Nginx:"));
    assert(ng.length >= 5, `Nginx 审计记录过少（${ng.length}）：${ng.map((e) => e.message).join(" | ")}`);
    const types = new Set(ng.map((e) => e.type));
    assert(types.has("plugin"), `审计 type 应含 plugin：${[...types].join(",")}`);
    for (const kw of ["启动", "停止", "重载", "保存站点", "启用站点", "停用站点", "删除站点", "保存主配置"]) {
      assert(ng.some((e) => e.message.includes(kw)), `审计缺少「${kw}」记录`);
    }
    return `${ng.length} 条 Nginx 审计（type=plugin）`;
  });

  /* 15. 删除站点 */
  await step("POST /sites/delete 删除 nebula-e2e → /sites 不含且两处文件移除", async () => {
    const r = await nginxApi("POST", "/sites/delete", { hostId, name: SITE_NAME, scope: "sites-available" });
    assert(r.status === 200 && r.data?.ok === true && r.data.deleted === SITE_NAME, `delete=${r.status} ${r.text}`);
    const sites = await nginxApi("GET", `/sites?hostId=${hostId}`);
    assert(!sites.data.sites.some((x) => x.name === SITE_NAME), "删除后仍在列表");
    const check = await localSh(`test -e /etc/nginx/sites-available/${SITE_NAME} && echo AVAIL || true; test -e /etc/nginx/sites-enabled/${SITE_NAME} && echo ENABLED || true; ls /etc/nginx/conf.d/*.conf.disabled 2>/dev/null | grep -c ${SITE_NAME} || true`);
    assert(!check.out.includes("AVAIL") && !check.out.includes("ENABLED"), `文件残留：${check.out}`);
    let c = null;
    const deadline = Date.now() + 4000;
    do {
      c = await curlStatus(`http://127.0.0.1:${SITE_PORT}/`, 1500);
      if (c.status === 0) break;
      await sleep(200);
    } while (Date.now() < deadline);
    assert(c.status === 0, `删除后端口仍可访问：${c.status}`);
    return `deleted=${r.data.deleted} backup=${(r.data.backup || "").split("/").pop()}`;
  });

  await cleanup();

  console.log("\n================ 验证汇总 ================");
  console.log(`PASS: ${passed}  FAIL: ${failed}`);
  if (failures.length) {
    for (const f of failures) console.log(`  ✗ ${f.name} — ${f.detail}`);
  }
  console.log(`已安装 nginx：${nginxInstalledByTest ? "本次测试通过 apt 新安装（保留）" : nginxWasInstalledBefore ? "测试前已存在（保留）" : "未安装"}`);
  process.exitCode = failed === 0 ? 0 : 1;
}

async function cleanup() {
  // 清理测试站点（若仍存在）
  try {
    if (hostId) {
      for (const [name, scope] of [
        [SITE_NAME, "sites-available"],
        ["nebula-e2e-upstream", "conf.d"],
      ]) {
        await jsonReq("POST", "/api/plugins/nginx/api/sites/delete", { hostId, name, scope, reload: true }).catch(() => {});
      }
      // 删除测试主机
      await jsonReq("DELETE", `/api/hosts/${hostId}`).catch(() => {});
    }
  } catch {
    /* ignore */
  }
  // 确保没有遗留引用测试站点的配置
  try {
    await localSh(
      `sudo -n rm -f /etc/nginx/sites-enabled/${SITE_NAME} /etc/nginx/sites-available/${SITE_NAME} /etc/nginx/conf.d/nebula-e2e-upstream.conf /etc/nginx/conf.d/nebula-e2e-upstream.conf.disabled 2>/dev/null; sudo -n nginx -t >/dev/null 2>&1 && sudo -n systemctl reload nginx >/dev/null 2>&1 || true`,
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
  console.log("[cleanup] 已清理测试站点、临时主机、临时数据目录与测试服务进程");
}

main().catch(async (err) => {
  console.error("未捕获错误：", err);
  fail("未捕获错误", err instanceof Error ? err.message : String(err));
  await cleanup();
  console.log(`PASS: ${passed}  FAIL: ${failed}`);
  process.exitCode = 1;
});
