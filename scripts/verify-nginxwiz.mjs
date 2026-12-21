#!/usr/bin/env node
/**
 * NEBULA Console — 内置 nginx-wizard 插件后端端到端真实验收脚本（Go + SSH + 真实 nginx/systemd）。
 *
 * 流程：
 *   1. 构建 Go 二进制并启动临时 DATA_DIR 服务（默认端口 3201，NEBULA_AUTH_DISABLED=1）
 *   2. 校验插件注册（nginx-wizard，builtin/native）+ 面板贡献（NginxWizardPanel）
 *   3. 创建 127.0.0.1 测试主机（ubuntu + ~/.ssh/id_ed25519）
 *   4. GET /runtimes 检测 nginx 1.18.0 / node v24 / python3；php 未安装时 installed=false
 *   5. POST /wizard/plan（static/node/proxy/php）预览不落盘（文件不存在）
 *   6. 创建 static 站点 wiz-static（listen 18091）→ curl HTML 含站点名
 *   7. 创建 node 应用站点 wiz-node（app.port 18092，nginx 18093）→ systemd active + curl wiznodeok
 *   8. 创建 proxy 站点 wiz-proxy 指向 18092 → curl wiznodeok
 *   9. PHP 未安装提示 400；installPhp plan 给出 installPackages
 *  10. 重复同名 409；非法输入 400（名称/端口/env/启动命令/域名）；端口冲突 400
 *  11. 批量 disable/enable/delete + curl 验证；reload；不存在站点 404
 *  12. 备份 create → list → 删除站点 → restore（overwrite / skip-existing）→ 站点回来且 curl 可访问
 *  13. 下载 tar.gz 校验可解压；删除备份；备份不存在 404
 *  14. 审计包含 建站向导 / 站点批量管理 / 站点备份 记录
 *  15. 清理测试站点/服务/目录/备份/临时主机；保持 nginx active 且无测试站点残留
 *
 * 用法：
 *   node scripts/verify-nginxwiz.mjs              # 构建 + 启动 + 全量验证 + 清理
 *   node scripts/verify-nginxwiz.mjs --skip-build # 复用已有 /tmp/nebula-nginxwiz-verify 二进制
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const args = process.argv.slice(2);
const SKIP_BUILD = args.includes("--skip-build");
const PORT = Number(process.env.NGINXWIZ_VERIFY_PORT || 3201);
const BASE = `http://127.0.0.1:${PORT}`;
const SERVER_BIN = "/tmp/nebula-nginxwiz-verify";
const SERVER_LOG = "/tmp/nebula-nginxwiz-verify-server.log";
const SSH_USER = process.env.SSH_USER || "ubuntu";
const SSH_HOST = "127.0.0.1";
const SSH_KEY_FILE = process.env.SSH_KEY || path.join(os.homedir(), ".ssh", "id_ed25519");

const STATIC_NAME = "wiz-static";
const STATIC_PORT = 18091;
const NODE_NAME = "wiz-node";
const APP_PORT = 18092;
const NODE_SITE_PORT = 18093;
const PROXY_NAME = "wiz-proxy";
const PROXY_PORT = 18094;
const BATCH_A = "wiz-batch-a";
const BATCH_B = "wiz-batch-b";
const BATCH_PORT_A = 18095;
const BATCH_PORT_B = 18096;
const NODE_START_CMD = `node -e "require('http').createServer(function(q,s){s.end('wiznodeok')}).listen(${APP_PORT})"`;
const ALL_SITES = [STATIC_NAME, NODE_NAME, PROXY_NAME, BATCH_A, BATCH_B, "wiz-conflict"];

let passed = 0;
let failed = 0;
const failures = [];
let serverProc = null;
let dataDir = null;
let hostId = "";
let backupId = "";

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
  const buf = Buffer.from(await res.arrayBuffer());
  const text = buf.toString("utf8");
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  return { status: res.status, ok: res.ok, data, text, headers: res.headers, buf };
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

async function waitForHttp(url, pred, timeoutMs = 6000) {
  const deadline = Date.now() + timeoutMs;
  let last = { status: 0, body: "" };
  while (Date.now() < deadline) {
    last = await curlStatus(url, 1500);
    if (pred(last)) return last;
    await sleep(200);
  }
  return last;
}

async function waitForDown(url, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  let last = { status: 1, body: "" };
  while (Date.now() < deadline) {
    last = await curlStatus(url, 1200);
    if (last.status === 0) return last;
    await sleep(200);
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
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "nebula-nginxwiz-verify-data-"));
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

async function localSh(cmd) {
  const r = await runCmd("bash", ["-lc", cmd]);
  return { code: r.code, out: (r.stdout || "").trim(), err: (r.stderr || "").trim() };
}

const wizApi = (method, p, body) => jsonReq(method, `/api/plugins/nginx-wizard/api${p}`, body);

function validNodeBody(extra = {}) {
  return {
    hostId,
    type: "node",
    name: NODE_NAME,
    domains: ["wiz-node.local"],
    listenPort: NODE_SITE_PORT,
    app: {
      port: APP_PORT,
      startCommand: NODE_START_CMD,
      cwd: `/opt/nebula-apps/${NODE_NAME}`,
      user: "ubuntu",
      env: [{ key: "NODE_ENV", value: "production" }, { key: "GREETING", value: "hello world" }],
    },
    ...extra,
  };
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
  const api = (method, p, body) => jsonReq(method, p, body);

  /* 1. 插件注册与贡献 */
  await step("内置插件 nginx-wizard 已注册（builtin=true、native 后端、默认启用）", async () => {
    const r = await api("GET", "/api/plugins");
    assert(r.status === 200, `status=${r.status}`);
    const p = (r.data.plugins || []).find((x) => x.id === "nginx-wizard");
    assert(p, "插件列表缺少 nginx-wizard");
    assert(p.builtin === true, `builtin=${p.builtin}`);
    assert(p.enabled === true, `enabled=${p.enabled}`);
    assert(p.backendMode === "native", `backendMode=${p.backendMode}`);
    return `builtin=${p.builtin} enabled=${p.enabled} backend=${p.backendMode}`;
  });

  await step("/api/plugins/contributions 含 nginx-wizard 面板（NginxWizardPanel, order 62）", async () => {
    const r = await api("GET", "/api/plugins/contributions");
    assert(r.status === 200, `status=${r.status}`);
    const panels = r.data.panels || [];
    const p = panels.find((x) => x.id === "nginx-wizard");
    assert(p && p.type === "native" && p.entry === "NginxWizardPanel", `panel=${JSON.stringify(p)}`);
    assert(p.title === "建站向导" && p.icon === "Wand2", `panel=${JSON.stringify(p)}`);
    return `panel=${p.id}(${p.type}/${p.entry}) order=${p.order}`;
  });

  await step("native API 基础路由：缺 hostId 400 / 不存在 hostId 404", async () => {
    const a = await wizApi("GET", "/runtimes");
    assert(a.status === 400 && typeof a.data?.error === "string", `缺 hostId 期望 400，实际 ${a.status} ${a.text}`);
    const b = await wizApi("GET", "/runtimes?hostId=does-not-exist");
    assert(b.status === 404, `不存在主机期望 404，实际 ${b.status} ${b.text}`);
    const idx = await wizApi("GET", "/");
    assert(idx.status === 200 && idx.data?.plugin === "nginx-wizard", `index=${idx.status}`);
    return `400=${a.data.error} · 404=${b.data.error}`;
  });

  /* 2. 创建测试主机 */
  try {
    const key = fs.readFileSync(SSH_KEY_FILE, "utf8");
    const created = await api("POST", "/api/hosts", {
      name: "建站向导验证测试主机",
      host: SSH_HOST,
      port: 22,
      username: SSH_USER,
      authType: "privateKey",
      privateKey: key,
      group: "测试环境",
      notes: "verify-nginxwiz.mjs 临时主机",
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

  // 预清理可能遗留的测试站点/服务
  await localSh(
    `sudo -n systemctl disable --now nebula-${NODE_NAME} >/dev/null 2>&1 || true; sudo -n rm -f /etc/systemd/system/nebula-${NODE_NAME}.service /etc/nebula-apps/${NODE_NAME}.env; sudo -n systemctl daemon-reload >/dev/null 2>&1 || true; for n in ${ALL_SITES.join(" ")}; do sudo -n rm -f /etc/nginx/sites-enabled/$n /etc/nginx/sites-available/$n /etc/nginx/conf.d/$n.conf /etc/nginx/conf.d/$n.conf.disabled; done; sudo -n rm -rf /opt/nebula-apps/${NODE_NAME} /var/www/${STATIC_NAME} /var/www/${BATCH_A} /var/www/${BATCH_B}; sudo -n nginx -t >/dev/null 2>&1 && sudo -n systemctl reload nginx >/dev/null 2>&1 || true`,
  );

  /* 4. 运行环境检测 */
  await step("GET /runtimes 检测 nginx/node/python3/systemd/sudo；php 未安装时 installed=false", async () => {
    const r = await wizApi("GET", `/runtimes?hostId=${hostId}`);
    assert(r.status === 200, `status=${r.status} ${r.text.slice(0, 300)}`);
    const d = r.data;
    assert(d.hostId === hostId, `hostId=${d.hostId}`);
    assert(typeof d.os === "string" && d.os.length > 0, `os=${d.os}`);
    assert(d.nginx && d.nginx.installed === true, `nginx=${JSON.stringify(d.nginx)}`);
    assert(/nginx\/1\./.test(d.nginx.version || ""), `nginx.version=${d.nginx.version}`);
    assert(d.nginx.running === true, `nginx.running=${d.nginx.running}`);
    assert(d.node.installed === true && /^v\d+/.test(d.node.version || ""), `node=${JSON.stringify(d.node)}`);
    assert(d.python3.installed === true, `python3=${JSON.stringify(d.python3)}`);
    assert(d.systemd === true, `systemd=${d.systemd}`);
    assert(["root", "passwordless", "none"].includes(d.sudo), `sudo=${d.sudo}`);
    assert(d.sudo === "passwordless" || d.sudo === "root", `sudo=${d.sudo}`);
    assert(typeof d.sites?.count === "number", `sites=${JSON.stringify(d.sites)}`);
    return `nginx=${d.nginx.version} node=${d.node.version} py=${d.python3.version} sudo=${d.sudo} php.installed=${d.php.installed} sites=${d.sites.count}`;
  });

  let phpInstalled = false;
  {
    const r = await wizApi("GET", `/runtimes?hostId=${hostId}`);
    phpInstalled = Boolean(r.data?.php?.installed);
  }

  /* 5. plan 预览不落盘 */
  await step("POST /wizard/plan 预览（static/node/proxy）不创建任何文件/服务", async () => {
    const p1 = await wizApi("POST", "/wizard/plan", {
      hostId, type: "static", name: STATIC_NAME, domains: ["Wiz-Static.Local", "wiz-static.local", "www.wiz-static.local"], listenPort: STATIC_PORT,
    });
    assert(p1.status === 200 && p1.data.ok === true, `plan static=${p1.status} ${p1.text.slice(0, 300)}`);
    assert(p1.data.files.some((f) => f.path === `/etc/nginx/sites-available/${STATIC_NAME}`), `files=${JSON.stringify(p1.data.files.map((f) => f.path))}`);
    assert(p1.data.files.some((f) => f.path === `/var/www/${STATIC_NAME}/index.html`), "plan 缺少 index.html");
    assert(p1.data.files.find((f) => f.path === `/etc/nginx/sites-available/${STATIC_NAME}`).content.includes("server_name wiz-static.local www.wiz-static.local;"), "域名未去重/小写");
    assert(p1.data.commands.some((c) => c.command.includes("nginx -t")), "commands 缺少 nginx -t");
    assert(p1.data.ports.includes(STATIC_PORT), `ports=${JSON.stringify(p1.data.ports)}`);
    assert(Array.isArray(p1.data.warnings), "warnings 应为数组");

    const p2 = await wizApi("POST", "/wizard/plan", validNodeBody());
    assert(p2.status === 200 && p2.data.ok === true, `plan node=${p2.status} ${p2.text.slice(0, 300)}`);
    const unit = p2.data.files.find((f) => f.path === `/etc/systemd/system/nebula-${NODE_NAME}.service`);
    assert(unit && unit.content.includes("WorkingDirectory=/opt/nebula-apps/wiz-node"), `unit=${JSON.stringify(unit)}`);
    assert(unit.content.includes("EnvironmentFile=-/etc/nebula-apps/wiz-node.env"), "unit 缺少 EnvironmentFile");
    assert(p2.data.files.some((f) => f.path === `/etc/nebula-apps/${NODE_NAME}.env`), "plan 缺少 env 文件");
    assert(p2.data.appSpec && p2.data.appSpec.port === APP_PORT, `appSpec=${JSON.stringify(p2.data.appSpec)}`);
    assert(p2.data.files.some((f) => f.path === `/etc/nginx/sites-available/${NODE_NAME}` && f.content.includes(`proxy_pass http://127.0.0.1:${APP_PORT};`)), "node 站点配置缺少 proxy_pass");

    const p3 = await wizApi("POST", "/wizard/plan", { hostId, type: "proxy", name: PROXY_NAME, domains: ["wiz-proxy.local"], listenPort: PROXY_PORT, proxyTarget: `http://127.0.0.1:${APP_PORT}` });
    assert(p3.status === 200 && p3.data.files[0].content.includes(`proxy_pass http://127.0.0.1:${APP_PORT};`), `plan proxy=${p3.status} ${p3.text.slice(0, 200)}`);

    const fsCheck = await localSh(`test -e /etc/nginx/sites-available/${STATIC_NAME} && echo BAD; test -e /etc/systemd/system/nebula-${NODE_NAME}.service && echo BAD; test -e /opt/nebula-apps/${NODE_NAME} && echo BAD; echo DONE`);
    assert(!fsCheck.out.includes("BAD"), `plan 意外创建了文件：${fsCheck.out}`);
    return `static files=${p1.data.files.length} node files=${p2.data.files.length} proxy ports=${JSON.stringify(p3.data.ports)}`;
  });

  /* 6. 创建 static 站点 */
  await step(`创建 static 站点 ${STATIC_NAME}（listen ${STATIC_PORT}）→ curl 返回含站点名 HTML`, async () => {
    const r = await wizApi("POST", "/wizard/create", {
      hostId, type: "static", name: STATIC_NAME, domains: ["wiz-static.local"], listenPort: STATIC_PORT,
    });
    assert(r.status === 200 && r.data.ok === true, `create=${r.status} ${r.text.slice(0, 400)}`);
    assert(r.data.site.name === STATIC_NAME && r.data.site.enabled === true && r.data.site.type === "static", `site=${JSON.stringify(r.data.site)}`);
    assert(r.data.site.listenPort === STATIC_PORT, `listenPort=${r.data.site.listenPort}`);
    assert(r.data.url === `http://wiz-static.local:${STATIC_PORT}`, `url=${r.data.url}`);
    assert(Array.isArray(r.data.steps) && r.data.steps.length >= 3 && r.data.steps.every((s) => s.ok), `steps=${JSON.stringify(r.data.steps)}`);
    assert(r.data.steps.some((s) => s.title.includes("nginx -t")), "steps 缺少 nginx -t");
    const c = await waitForHttp(`http://127.0.0.1:${STATIC_PORT}/`, (x) => x.status === 200 && x.body.includes(STATIC_NAME));
    assert(c.status === 200 && c.body.includes("<h1>wiz-static</h1>"), `curl=${c.status} ${c.body.slice(0, 120)}`);
    const en = await localSh(`readlink -f /etc/nginx/sites-enabled/${STATIC_NAME}`);
    assert(en.out === `/etc/nginx/sites-available/${STATIC_NAME}`, `symlink=${en.out}`);
    return `url=${r.data.url} steps=${r.data.steps.map((s) => s.title).join(" → ")}`;
  });

  /* 7. 创建 node 应用站点 */
  await step(`创建 node 应用站点 ${NODE_NAME}（app ${APP_PORT}，nginx ${NODE_SITE_PORT}）→ systemd active + curl wiznodeok`, async () => {
    const r = await wizApi("POST", "/wizard/create", validNodeBody());
    assert(r.status === 200 && r.data.ok === true, `create=${r.status} ${r.text.slice(0, 600)}`);
    assert(r.data.site.type === "node" && r.data.site.appPort === APP_PORT, `site=${JSON.stringify(r.data.site)}`);
    assert(r.data.service && r.data.service.name === `nebula-${NODE_NAME}` && r.data.service.active === true, `service=${JSON.stringify(r.data.service)}`);
    const act = await localSh(`systemctl is-active nebula-${NODE_NAME}`);
    assert(act.out === "active", `systemd=${act.out} ${act.err}`);
    const unit = await localSh(`cat /etc/systemd/system/nebula-${NODE_NAME}.service`);
    assert(unit.out.includes("Restart=always") && unit.out.includes("User=ubuntu"), `unit=${unit.out.slice(0, 200)}`);
    assert(unit.out.includes("WorkingDirectory=/opt/nebula-apps/wiz-node"), "unit 缺少 WorkingDirectory");
    const envPerm = await localSh(`sudo -n stat -c '%a %U' /etc/nebula-apps/${NODE_NAME}.env`);
    assert(envPerm.out.startsWith("600"), `env 权限=${envPerm.out}`);
    const c = await waitForHttp(`http://127.0.0.1:${NODE_SITE_PORT}/`, (x) => x.status === 200 && x.body.includes("wiznodeok"), 8000);
    assert(c.status === 200 && c.body === "wiznodeok", `curl=${c.status} body=${JSON.stringify(c.body)} err=${c.error || ""}`);
    assert(r.data.steps.every((s) => s.ok), `steps=${JSON.stringify(r.data.steps)}`);
    return `service=${r.data.service.name}(${r.data.service.status}) curl=${c.body} files=${r.data.files.length}`;
  });

  /* 8. 创建 proxy 站点 */
  await step(`创建 proxy 站点 ${PROXY_NAME} 指向 127.0.0.1:${APP_PORT} → curl 返回 wiznodeok`, async () => {
    const r = await wizApi("POST", "/wizard/create", {
      hostId, type: "proxy", name: PROXY_NAME, domains: ["wiz-proxy.local"], listenPort: PROXY_PORT, proxyTarget: `http://127.0.0.1:${APP_PORT}`,
    });
    assert(r.status === 200 && r.data.ok === true, `create=${r.status} ${r.text.slice(0, 400)}`);
    assert(r.data.site.type === "proxy" && r.data.service === undefined, `site=${JSON.stringify(r.data.site)} service=${JSON.stringify(r.data.service)}`);
    const c = await waitForHttp(`http://127.0.0.1:${PROXY_PORT}/`, (x) => x.status === 200 && x.body.includes("wiznodeok"), 8000);
    assert(c.status === 200 && c.body === "wiznodeok", `curl=${c.status} body=${JSON.stringify(c.body)}`);
    return `proxy ${PROXY_PORT} → ${APP_PORT} body=${c.body}`;
  });

  /* 9. PHP */
  await step("PHP 站点：未安装时 create 返回 400 中文提示；installPhp plan 给出 installPackages", async () => {
    const body = { hostId, type: "php", name: "wiz-php", domains: ["wiz-php.local"], listenPort: 18097 };
    if (!phpInstalled) {
      const bad = await wizApi("POST", "/wizard/create", body);
      assert(bad.status === 400, `期望 400，实际 ${bad.status} ${bad.text.slice(0, 200)}`);
      assert(typeof bad.data.error === "string" && bad.data.error.includes("PHP-FPM"), `error=${bad.data.error}`);
      const plan = await wizApi("POST", "/wizard/plan", { ...body, installPhp: true });
      assert(plan.status === 200 && plan.data.ok === true, `plan php installPhp=${plan.status} ${plan.text.slice(0, 300)}`);
      assert((plan.data.installPackages || []).includes("php-fpm"), `installPackages=${JSON.stringify(plan.data.installPackages)}`);
      assert(plan.data.files[0].content.includes("fastcgi_pass unix:/run/php/php"), `php conf=${plan.data.files[0].content}`);
      return `400=${bad.data.error.slice(0, 50)}… · installPackages=${plan.data.installPackages.join(",")}`;
    }
    const plan = await wizApi("POST", "/wizard/plan", body);
    assert(plan.status === 200 && plan.data.files[0].content.includes("fastcgi_pass unix:/run/php/php"), `plan php=${plan.status}`);
    return "本机已安装 PHP-FPM，plan 生成 fastcgi_pass";
  });

  /* 10. 校验错误 */
  await step("重复同名站点 → 409；端口冲突 → 400；非法输入（名称/端口/env/启动命令/域名/代理）→ 400", async () => {
    const dup = await wizApi("POST", "/wizard/create", { hostId, type: "static", name: STATIC_NAME, domains: ["dup.local"], listenPort: 18098 });
    assert(dup.status === 409, `同名期望 409，实际 ${dup.status} ${dup.text.slice(0, 200)}`);
    const portC = await wizApi("POST", "/wizard/create", { hostId, type: "static", name: "wiz-conflict", domains: ["conflict.local"], listenPort: STATIC_PORT });
    assert(portC.status === 400 && typeof portC.data.error === "string" && portC.data.error.includes("占用"), `端口冲突期望 400 占用，实际 ${portC.status} ${portC.text.slice(0, 200)}`);

    const cases = [
      ["名称含 ;", { hostId, type: "static", name: "bad;name", domains: ["x.local"], listenPort: 18098 }],
      ["名称含 ..", { hostId, type: "static", name: "../evil", domains: ["x.local"], listenPort: 18098 }],
      ["端口 70000", { hostId, type: "static", name: "wiz-badport", domains: ["x.local"], listenPort: 70000 }],
      ["端口 0 负数", { hostId, type: "static", name: "wiz-badport", domains: ["x.local"], listenPort: -1 }],
      ["域名非法", { hostId, type: "static", name: "wiz-baddomain", domains: ["evil.com;rm -rf /"], listenPort: 18098 }],
      ["域名空", { hostId, type: "static", name: "wiz-baddomain", domains: [], listenPort: 18098 }],
      ["通配符非法", { hostId, type: "static", name: "wiz-badwild", domains: ["a*b.example.com"], listenPort: 18098 }],
      ["env key 非法", validNodeBody({ name: "wiz-badenv", listenPort: 18098, app: { port: 18099, startCommand: NODE_START_CMD, env: [{ key: "1BAD-KEY", value: "x" }] } })],
      ["启动命令含 ;rm", validNodeBody({ name: "wiz-badcmd", listenPort: 18098, app: { port: 18099, startCommand: `${NODE_START_CMD};rm -rf /tmp/x` } })],
      ["启动命令含 &&", validNodeBody({ name: "wiz-badcmd", listenPort: 18098, app: { port: 18099, startCommand: `node a.js && rm -rf /` } })],
      ["启动命令含 $( )", validNodeBody({ name: "wiz-badcmd", listenPort: 18098, app: { port: 18099, startCommand: `node $(id)` } })],
      ["启动命令换行", validNodeBody({ name: "wiz-badcmd", listenPort: 18098, app: { port: 18099, startCommand: `node a.js\nrm -rf /` } })],
      ["应用端口非法", validNodeBody({ name: "wiz-badapp", listenPort: 18098, app: { port: 70000, startCommand: "node a.js" } })],
      ["应用端口与监听端口相同", validNodeBody({ name: "wiz-sameport", listenPort: 18098, app: { port: 18098, startCommand: "node a.js" } })],
      ["代理目标非法", { hostId, type: "proxy", name: "wiz-badproxy", domains: ["p.local"], listenPort: 18098, proxyTarget: "http://127.0.0.1:8080;rm -rf /" }],
      ["代理目标协议非法", { hostId, type: "proxy", name: "wiz-badproxy", domains: ["p.local"], listenPort: 18098, proxyTarget: "ftp://127.0.0.1:21" }],
      ["不支持的 type", { hostId, type: "bogus", name: "wiz-badtype", domains: ["x.local"], listenPort: 18098 }],
      ["scope 非法", { hostId, type: "static", name: "wiz-badscope", domains: ["x.local"], listenPort: 18098, scope: "../etc" }],
    ];
    const errs = [];
    for (const [label, payload] of cases) {
      const r = await wizApi("POST", "/wizard/create", payload);
      assert(r.status === 400, `${label} 期望 400，实际 ${r.status} ${r.text.slice(0, 160)}`);
      assert(typeof r.data.error === "string" && r.data.error.length > 0, `${label} 缺少 error 文案`);
      errs.push(label);
    }
    const leftover = await localSh(`ls /etc/nginx/sites-available/wiz-bad* /etc/nginx/sites-enabled/wiz-bad* /etc/nginx/sites-available/wiz-conflict 2>/dev/null | wc -l`);
    assert(leftover.out === "0", `非法请求残留文件：${leftover.out}`);
    return `409 + 端口冲突 400 + ${errs.length} 项非法输入 400`;
  });

  /* 11. 批量操作 */
  await step("批量管理：创建 wiz-batch-a/b → batch disable（curl 不通）→ enable（恢复）→ reload", async () => {
    for (const [name, port] of [[BATCH_A, BATCH_PORT_A], [BATCH_B, BATCH_PORT_B]]) {
      const r = await wizApi("POST", "/wizard/create", { hostId, type: "static", name, domains: [`${name}.local`], listenPort: port });
      assert(r.status === 200 && r.data.ok, `创建 ${name} 失败：${r.status} ${r.text.slice(0, 200)}`);
    }
    const list = await wizApi("GET", `/sites?hostId=${hostId}`);
    assert(list.status === 200 && Array.isArray(list.data.sites), `sites=${list.status}`);
    const sa = list.data.sites.find((s) => s.name === BATCH_A && s.scope === "sites-available");
    assert(sa && sa.enabled === true && sa.domains.includes(`${BATCH_A}.local`) && sa.listens.some((l) => l.includes(String(BATCH_PORT_A))), `site=${JSON.stringify(sa)}`);
    const det = await wizApi("GET", `/sites/detail?hostId=${hostId}&name=${BATCH_A}&scope=sites-available`);
    assert(det.status === 200 && det.data.content.includes("server_name wiz-batch-a.local"), `detail=${det.status}`);
    const det404 = await wizApi("GET", `/sites/detail?hostId=${hostId}&name=no-such&scope=sites-available`);
    assert(det404.status === 404, `detail missing=${det404.status}`);

    const refs = [{ name: BATCH_A, scope: "sites-available" }, { name: BATCH_B, scope: "sites-available" }];
    const dis = await wizApi("POST", "/sites/batch", { hostId, action: "disable", names: refs });
    assert(dis.status === 200 && dis.data.ok === true && dis.data.reloaded === true, `disable=${dis.status} ${dis.text.slice(0, 300)}`);
    assert(dis.data.results.length === 2 && dis.data.results.every((x) => x.ok && x.action === "disable"), `results=${JSON.stringify(dis.data.results)}`);
    for (const port of [BATCH_PORT_A, BATCH_PORT_B]) {
      const c = await waitForDown(`http://127.0.0.1:${port}/`);
      assert(c.status === 0, `disable 后端口 ${port} 仍可访问：${c.status}`);
    }
    const list2 = await wizApi("GET", `/sites?hostId=${hostId}`);
    const disSite = list2.data.sites.find((s) => s.name === BATCH_A && s.scope === "sites-available");
    assert(disSite.enabled === false && disSite.status === "disabled", `disabled site=${JSON.stringify(disSite)}`);

    const en = await wizApi("POST", "/sites/batch", { hostId, action: "enable", names: refs });
    assert(en.status === 200 && en.data.ok === true && en.data.results.every((x) => x.ok), `enable=${en.status} ${en.text.slice(0, 300)}`);
    for (const port of [BATCH_PORT_A, BATCH_PORT_B]) {
      const c = await waitForHttp(`http://127.0.0.1:${port}/`, (x) => x.status === 200, 6000);
      assert(c.status === 200, `enable 后端口 ${port} 未恢复：${c.status}`);
    }
    const rel = await wizApi("POST", "/sites/batch", { hostId, action: "reload", names: [] });
    assert(rel.status === 200 && rel.data.ok === true && rel.data.reloaded === true, `reload=${rel.status} ${rel.text.slice(0, 200)}`);
    return `disable/enable 2 站点 curl 行为验证通过，reload ok`;
  });

  await step("批量删除 wiz-batch-a/b → 文件移除且 curl 不通；不存在站点 404；非法 action 400", async () => {
    const refs = [{ name: BATCH_A, scope: "sites-available" }, { name: BATCH_B, scope: "sites-available" }];
    const del = await wizApi("POST", "/sites/batch", { hostId, action: "delete", names: refs });
    assert(del.status === 200 && del.data.ok === true && del.data.results.every((x) => x.ok), `delete=${del.status} ${del.text.slice(0, 300)}`);
    for (const port of [BATCH_PORT_A, BATCH_PORT_B]) {
      const c = await waitForDown(`http://127.0.0.1:${port}/`);
      assert(c.status === 0, `删除后端口 ${port} 仍可访问：${c.status}`);
    }
    const chk = await localSh(`ls /etc/nginx/sites-available/${BATCH_A} /etc/nginx/sites-enabled/${BATCH_A} /etc/nginx/sites-available/${BATCH_B} 2>/dev/null | wc -l`);
    assert(chk.out === "0", `删除后文件残留：${chk.out}`);
    const miss = await wizApi("POST", "/sites/batch", { hostId, action: "disable", names: [{ name: "no-such-site", scope: "sites-available" }] });
    assert(miss.status === 404, `不存在站点期望 404，实际 ${miss.status} ${miss.text.slice(0, 200)}`);
    const badAct = await wizApi("POST", "/sites/batch", { hostId, action: "explode", names: refs });
    assert(badAct.status === 400, `非法 action 期望 400，实际 ${badAct.status}`);
    const empty = await wizApi("POST", "/sites/batch", { hostId, action: "delete", names: [] });
    assert(empty.status === 400, `空 names 期望 400，实际 ${empty.status}`);
    return `删除 2 站点 OK；404=${miss.data.error.slice(0, 30)}`;
  });

  /* 12. 备份与还原 */
  await step("POST /backups/create 备份全部站点 → GET /backups 列表包含新备份", async () => {
    const r = await wizApi("POST", "/backups/create", { hostId, note: "verify-nginxwiz 全量备份" });
    assert(r.status === 200 && r.data.ok === true, `backup create=${r.status} ${r.text.slice(0, 400)}`);
    backupId = r.data.backup.id;
    assert(/^\d{8}T\d{6}Z(-\d+)?$/.test(backupId), `id=${backupId}`);
    assert(r.data.backup.note === "verify-nginxwiz 全量备份", `note=${r.data.backup.note}`);
    assert(r.data.backup.sites.some((s) => s.name === STATIC_NAME && s.enabled === true), `sites=${JSON.stringify(r.data.backup.sites)}`);
    assert(r.data.backup.sites.some((s) => s.name === NODE_NAME && s.scope === "sites-available"), "备份缺少 node 站点");
    assert(r.data.backup.sizeBytes > 0, `sizeBytes=${r.data.backup.sizeBytes}`);
    const list = await wizApi("GET", `/backups?hostId=${hostId}`);
    assert(list.status === 200 && Array.isArray(list.data.backups), `list=${list.status}`);
    const found = list.data.backups.find((b) => b.id === backupId);
    assert(found && found.sites.length === r.data.backup.sites.length, `list 未包含备份：${JSON.stringify(list.data.backups.map((b) => b.id))}`);
    return `id=${backupId} sites=${r.data.backup.sites.length} size=${r.data.backup.sizeBytes}B`;
  });

  await step("备份选中站点（names）→ 校验只含所选站点；不存在的站点 404", async () => {
    const r = await wizApi("POST", "/backups/create", { hostId, names: [{ name: STATIC_NAME, scope: "sites-available" }], note: "仅静态站点" });
    assert(r.status === 200 && r.data.ok === true, `create=${r.status} ${r.text.slice(0, 300)}`);
    assert(r.data.backup.sites.length === 1 && r.data.backup.sites[0].name === STATIC_NAME, `sites=${JSON.stringify(r.data.backup.sites)}`);
    const selId = r.data.backup.id;
    const del = await wizApi("POST", "/backups/delete", { hostId, id: selId });
    assert(del.status === 200 && del.data.ok === true, `delete=${del.status}`);
    const miss = await wizApi("POST", "/backups/create", { hostId, names: [{ name: "no-such-site", scope: "sites-available" }] });
    assert(miss.status === 404, `missing site backup=${miss.status}`);
    return `selected backup=${selId}（已删除）`;
  });

  await step("批量删除 wiz-static → 备份恢复（skip-existing / overwrite）→ 站点回来且 curl 可访问", async () => {
    const del = await wizApi("POST", "/sites/batch", { hostId, action: "delete", names: [{ name: STATIC_NAME, scope: "sites-available" }] });
    assert(del.status === 200 && del.data.ok === true, `delete=${del.status} ${del.text.slice(0, 300)}`);
    const down = await waitForDown(`http://127.0.0.1:${STATIC_PORT}/`);
    assert(down.status === 0, `删除后仍可访问：${down.status}`);

    const skip = await wizApi("POST", "/backups/restore", { hostId, id: backupId, mode: "skip-existing" });
    assert(skip.status === 200 && skip.data.ok === true, `restore skip=${skip.status} ${skip.text.slice(0, 300)}`);
    assert(skip.data.restored.includes(STATIC_NAME), `restored=${JSON.stringify(skip.data.restored)}`);
    assert(skip.data.skipped.includes(NODE_NAME), `skipped=${JSON.stringify(skip.data.skipped)}`);
    const up = await waitForHttp(`http://127.0.0.1:${STATIC_PORT}/`, (x) => x.status === 200 && x.body.includes(STATIC_NAME), 8000);
    assert(up.status === 200 && up.body.includes(STATIC_NAME), `restore 后 curl=${up.status}`);

    const ov = await wizApi("POST", "/backups/restore", { hostId, id: backupId, mode: "overwrite" });
    assert(ov.status === 200 && ov.data.ok === true && ov.data.restored.includes(NODE_NAME), `restore overwrite=${ov.status} ${ov.text.slice(0, 300)}`);
    const down2 = await waitForHttp(`http://127.0.0.1:${NODE_SITE_PORT}/`, (x) => x.status === 200 && x.body.includes("wiznodeok"), 8000);
    assert(down2.status === 200 && down2.body === "wiznodeok", `overwrite 后 node 站点=${down2.status}`);
    const badMode = await wizApi("POST", "/backups/restore", { hostId, id: backupId, mode: "bogus" });
    assert(badMode.status === 400, `非法 mode=${badMode.status}`);
    const noBackup = await wizApi("POST", "/backups/restore", { hostId, id: "20200101T000000Z" });
    assert(noBackup.status === 404, `不存在备份=${noBackup.status}`);
    return `skip-existing restored=${skip.data.restored.length} skipped=${skip.data.skipped.length}；overwrite restored=${ov.data.restored.length}`;
  });

  await step("GET /backups/download 下载 tar.gz 可解压且包含 manifest.json 与站点文件", async () => {
    const r = await wizApi("GET", `/backups/download?hostId=${hostId}&id=${backupId}`);
    assert(r.status === 200, `download=${r.status} ${r.text.slice(0, 200)}`);
    const cd = r.headers.get("content-disposition") || "";
    assert(cd.includes("attachment") && cd.includes(backupId) && cd.includes(".tar.gz"), `Content-Disposition=${cd}`);
    assert(r.headers.get("content-type") === "application/gzip", `content-type=${r.headers.get("content-type")}`);
    assert(r.buf.length > 100, `size=${r.buf.length}`);
    // gzip header check
    assert(r.buf[0] === 0x1f && r.buf[1] === 0x8b, "不是合法的 gzip 数据");
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nebula-nginxwiz-dl-"));
    const tgz = path.join(tmpDir, "backup.tar.gz");
    fs.writeFileSync(tgz, r.buf);
    const tarList = await runCmd("tar", ["-tzf", tgz]);
    assert(tarList.code === 0, `tar -tzf 失败：${tarList.stderr}`);
    assert(tarList.stdout.includes(`${backupId}/manifest.json`), `tar 不含 manifest：${tarList.stdout.slice(0, 300)}`);
    assert(tarList.stdout.includes(`${backupId}/files/sites-available/${STATIC_NAME}`), `tar 不含站点文件：${tarList.stdout.slice(0, 300)}`);
    fs.rmSync(tmpDir, { recursive: true, force: true });
    const bad = await wizApi("GET", `/backups/download?hostId=${hostId}&id=../../etc`);
    assert(bad.status === 400, `非法备份 id=${bad.status}`);
    const badDel = await wizApi("POST", "/backups/delete", { hostId, id: "../../etc" });
    assert(badDel.status === 400, `非法删除 id=${badDel.status}`);
    return `tar.gz ${r.buf.length}B，含 manifest.json + ${STATIC_NAME}`;
  });

  /* 14. 审计 */
  await step("审计包含 建站向导 / 站点批量管理 / 站点备份 记录（type=plugin）", async () => {
    const r = await api("GET", `/api/audit?hostId=${hostId}&limit=300`);
    assert(r.status === 200, `audit=${r.status}`);
    const events = r.data.events || r.data.items || r.data.audit || [];
    const mine = events.filter((e) => typeof e.message === "string" && (e.message.startsWith("建站向导:") || e.message.startsWith("站点批量管理:") || e.message.startsWith("站点备份:")));
    assert(mine.length >= 6, `审计记录过少（${mine.length}）：${mine.map((e) => e.message).join(" | ")}`);
    assert(mine.every((e) => e.type === "plugin"), "审计 type 应为 plugin");
    for (const kw of ["创建 static 站点", "创建 node 站点", "创建 proxy 站点", "批量禁用", "批量启用", "批量删除", "创建备份", "恢复备份", "删除备份"]) {
      assert(mine.some((e) => e.message.includes(kw)), `审计缺少「${kw}」`);
    }
    return `${mine.length} 条 nginx-wizard 审计`;
  });

  await cleanup();

  console.log("\n================ nginx-wizard 验证汇总 ================");
  console.log(`PASS: ${passed}  FAIL: ${failed}`);
  if (failures.length) {
    for (const f of failures) console.log(`  ✗ ${f.name} — ${f.detail}`);
  }
  process.exitCode = failed === 0 ? 0 : 1;
}

async function cleanup() {
  try {
    if (hostId) {
      // 通过 API 删除测试站点（若服务仍在运行）
      for (const name of ALL_SITES) {
        await jsonReq("POST", "/api/plugins/nginx-wizard/api/sites/batch", { hostId, action: "delete", names: [{ name, scope: "sites-available" }] }).catch(() => {});
      }
      if (backupId) {
        await jsonReq("POST", "/api/plugins/nginx-wizard/api/backups/delete", { hostId, id: backupId }).catch(() => {});
      }
      await jsonReq("DELETE", `/api/hosts/${hostId}`).catch(() => {});
    }
  } catch {
    /* ignore */
  }
  try {
    await localSh(
      `sudo -n systemctl disable --now nebula-${NODE_NAME} >/dev/null 2>&1 || true; sudo -n rm -f /etc/systemd/system/nebula-${NODE_NAME}.service /etc/nebula-apps/${NODE_NAME}.env; sudo -n rmdir /etc/nebula-apps 2>/dev/null || true; sudo -n systemctl daemon-reload >/dev/null 2>&1 || true; for n in ${ALL_SITES.join(" ")}; do sudo -n rm -f /etc/nginx/sites-enabled/$n /etc/nginx/sites-available/$n /etc/nginx/conf.d/$n.conf /etc/nginx/conf.d/$n.conf.disabled; done; sudo -n rm -rf /opt/nebula-apps/${NODE_NAME} /opt/nebula-apps /var/www/${STATIC_NAME} /var/www/${BATCH_A} /var/www/${BATCH_B} /var/backups/nebula-nginx 2>/dev/null || true; sudo -n rm -f /var/log/nginx/${STATIC_NAME}.* /var/log/nginx/${NODE_NAME}.* /var/log/nginx/${PROXY_NAME}.* /var/log/nginx/${BATCH_A}.* /var/log/nginx/${BATCH_B}.* 2>/dev/null || true; sudo -n nginx -t >/dev/null 2>&1 && sudo -n systemctl reload nginx >/dev/null 2>&1 || true`,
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
  console.log("[cleanup] 已清理测试站点/服务/目录/备份/临时主机/临时数据目录与测试服务进程");
}

main().catch(async (err) => {
  console.error("未捕获错误：", err);
  fail("未捕获错误", err instanceof Error ? err.message : String(err));
  await cleanup();
  console.log(`PASS: ${passed}  FAIL: ${failed}`);
  process.exitCode = 1;
});
