#!/usr/bin/env node
/**
 * NEBULA Console (Go) — 核心 API 端到端验证脚本
 *
 * 覆盖：
 *   1. 构建并启动 Go 服务（/tmp/nebula-core，DATA_DIR=/tmp/nebula-core-data，PORT=3191，独立 cwd 以避免读取仓库 .env.local）
 *   2. /api/health（godVersion 为 go 版本、dbPath 为 <DATA_DIR>/nebula.db、dataDir、uptimeSec）与安全响应头
 *   3. 静态 SPA：GET / 返回构建后的 index.html（NEBULA Console），未知前端路由回退到 index.html，未知 /api/* 返回 JSON 404
 *   4. 主机 CRUD：创建 127.0.0.1 私钥主机（ubuntu + ~/.ssh/id_ed25519）与密码主机；校验错误；列表/详情不含明文或密文；
 *      PATCH keepSecret 保留密文；POST /api/hosts/{id}/test 成功 online + latencyMs + serverInfo + 审计 test；
 *      离线端口主机测试失败 offline + 审计 error；删除 + 重复删除 404
 *   5. 直接打开 SQLite（node:sqlite DatabaseSync）：WAL 模式、hosts 表 password/private_key 为 enc:v1: 开头且无明文
 *      （同时扫描 nebula.db / -wal 原始字节不含私钥/密码明文）；meta.encryption_key 已持久化
 *   6. 快捷命令 CRUD + tags 规范化 + seed（10 条预设；第二次 seed skipped=10）+ 审计
 *   7. 审计查询（hostId/type/q 筛选、分页、counts、totalAll）、按主机清空、全部清空
 *   8. 仪表盘 overview 字段齐备（system.cpuCount>0、memTotal>0、diskTotal>0、hosts.total、sessions.activeList 为数组等）
 *      与 host-stats（对 127.0.0.1 返回 ok:true 且 memTotalMb>0）
 *   9. 会话：GET /api/sessions 返回 sessions/active 数组；停止服务后直接向 SQLite 写入会话摘要与录制日志，重启（不传
 *      CONSOLE_ENCRYPTION_KEY，验证密钥来自 meta）后列表/日志/下载/删除、主机凭据解密仍可用、重启持久化
 *  10. 数据目录检查：仅存在 nebula.db*（无 JSON 文件）；清理临时数据目录与进程
 *
 * 用法：
 *   node scripts/verify-core.mjs                 # 构建 + 启动 + 验证 + 清理
 *   node scripts/verify-core.mjs --no-build      # 复用已有 /tmp/nebula-core
 *   node scripts/verify-core.mjs --keep-data     # 保留临时数据目录与服务日志
 *   node scripts/verify-core.mjs --no-start --base-url http://127.0.0.1:3191   # 复用已启动服务（跳过 SQLite/重启部分）
 *
 * 环境变量：PORT（默认 3191）、VERIFY_CORE_DATA_DIR（默认 /tmp/nebula-core-data）
 */
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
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

const NO_BUILD = flag("--no-build");
const KEEP_DATA = flag("--keep-data");
const NO_START = flag("--no-start");
const PORT = Number(opt("--port", process.env.PORT || 3191));
const DATA_DIR = opt("--data-dir", process.env.VERIFY_CORE_DATA_DIR || "/tmp/nebula-core-data");
const BIN = opt("--bin", "/tmp/nebula-core");
const CWD_DIR = "/tmp/nebula-core-cwd";
const LOG_PATH = "/tmp/nebula-core.log";
const BASE = (opt("--base-url", `http://127.0.0.1:${PORT}`)).replace(/\/+$/, "");
const ENC_KEY = crypto.randomBytes(32).toString("hex");

/* ------------------------------ 结果记录 ------------------------------ */
const results = [];
function record(name, ok, detail = "") {
  results.push({ name, ok: Boolean(ok), detail });
  console.log(`  ${ok ? "\x1b[32m✔ PASS\x1b[0m" : "\x1b[31m✘ FAIL\x1b[0m"}  ${name}${detail ? ` — ${detail}` : ""}`);
}
function skip(name, detail = "") {
  results.push({ name, ok: true, skipped: true, detail });
  console.log(`  \x1b[33m- SKIP\x1b[0m  ${name}${detail ? ` — ${detail}` : ""}`);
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
async function http(method, p, body, extraHeaders = {}) {
  const res = await fetch(BASE + p, {
    method,
    headers: {
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      ...extraHeaders,
    },
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
    signal: AbortSignal.timeout(20000),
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

/* ------------------------------ 服务进程 ------------------------------ */
let serverProc = null;
let serverLog = "";
let startedByUs = false;

function spawnServer({ withEnvKey }) {
  fs.mkdirSync(CWD_DIR, { recursive: true });
  const env = {
    ...process.env,
    DATA_DIR,
    PORT: String(PORT),
    HOST: "127.0.0.1",
    NEBULA_AUTH_DISABLED: "1",
    NEBULA_WEB_DIR: path.join(ROOT, "dist", "web"),
    // 隔离仓库根目录的 .env.local：cwd 指向空目录，确保主密钥只来自环境变量 / SQLite meta
    HOME: process.env.HOME || os.homedir(),
  };
  if (withEnvKey) env.CONSOLE_ENCRYPTION_KEY = ENC_KEY;
  else delete env.CONSOLE_ENCRYPTION_KEY;
  // 确认仓库 .env.local 不会通过任何路径注入
  const out = fs.openSync(LOG_PATH, "a");
  const proc = spawn(BIN, [], { cwd: CWD_DIR, env, stdio: ["ignore", out, out] });
  proc.once("exit", () => {
    if (serverProc === proc) serverProc = null;
  });
  serverProc = proc;
  return proc;
}

async function waitHealth(timeoutMs = 15000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (serverProc && serverProc.exitCode !== null) {
      throw new Error(`服务进程提前退出 (code=${serverProc.exitCode})，日志：\n${readLogTail()}`);
    }
    try {
      const r = await http("GET", "/api/health");
      if (r.status === 200 && r.data?.ok) return r;
    } catch {
      /* retry */
    }
    await sleep(150);
  }
  throw new Error("等待 /api/health 超时");
}

function readLogTail(n = 2000) {
  try {
    return fs.readFileSync(LOG_PATH, "utf8").slice(-n);
  } catch {
    return "";
  }
}

async function stopServer() {
  if (!serverProc) return;
  const proc = serverProc;
  serverProc = null;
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
    try {
      proc.kill("SIGTERM");
    } catch {
      clearTimeout(t);
      resolve();
    }
  });
  await sleep(150);
}

async function startServer(withEnvKey) {
  spawnServer({ withEnvKey });
  await waitHealth();
  startedByUs = true;
}

/* ------------------------------ SQLite 检查 ------------------------------ */
const dbPath = () => path.join(DATA_DIR, "nebula.db");

function openDb(readOnly = true) {
  return new DatabaseSync(dbPath(), readOnly ? { readOnly: true } : {});
}

function readHostSecrets(hostId) {
  const db = openDb(true);
  try {
    const row = db.prepare("SELECT password, private_key, passphrase FROM hosts WHERE id=?").get(hostId);
    if (!row) throw new Error(`hosts 表中找不到主机 ${hostId}`);
    return { ...row };
  } finally {
    db.close();
  }
}

/* ------------------------------ 主流程 ------------------------------ */
const state = {
  keyHostId: "",
  pwHostId: "",
  offlineHostId: "",
  snippetId: "",
  keyText: "",
  pwText: "PlaintextPass-1999-暗语",
  keyCipher: "",
  pwCipher: "",
};

async function main() {
  console.log("\n══════════ NEBULA Console 核心 API 端到端验证（Go） ══════════\n");
  console.log(`base=${BASE} bin=${BIN} dataDir=${DATA_DIR}`);

  if (!NO_START) {
    fs.rmSync(DATA_DIR, { recursive: true, force: true });
    fs.rmSync(CWD_DIR, { recursive: true, force: true });
    fs.rmSync(LOG_PATH, { force: true });
    if (!NO_BUILD) {
      const b = spawnSync("go", ["build", "-o", BIN, "./cmd/nebula"], { cwd: ROOT, encoding: "utf8", timeout: 300000 });
      if (b.status !== 0) {
        record("go build -o /tmp/nebula-core ./cmd/nebula", false, (b.stderr || b.stdout || "").trim().split("\n").slice(0, 6).join(" | "));
        return;
      }
      record("go build -o /tmp/nebula-core ./cmd/nebula", true, `${(fs.statSync(BIN).size / 1048576).toFixed(1)} MB`);
    } else if (!fs.existsSync(BIN)) {
      record("复用 /tmp/nebula-core", false, `找不到 ${BIN}`);
      return;
    }
    await startServer(true);
    record("启动服务（DATA_DIR/PORT/独立 cwd/随机加密密钥）", true, `pid=${serverProc?.pid}`);
  } else {
    const h = await http("GET", "/api/health");
    assert(h.status === 200 && h.data?.ok, "目标服务不可用");
  }

  const sshdOk = await (async () => {
    try {
      const keyPath = path.join(os.homedir(), ".ssh", "id_ed25519");
      state.keyText = fs.readFileSync(keyPath, "utf8");
      const r = spawnSync("ssh", ["-i", keyPath, "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=no", "-o", "ConnectTimeout=5", "ubuntu@127.0.0.1", "true"], {
        encoding: "utf8",
        timeout: 8000,
      });
      return r.status === 0;
    } catch {
      return false;
    }
  })();

  /* ---------- 1. health / headers / static ---------- */
  console.log("\n[1] 健康检查、安全响应头与静态 SPA");
  await step("/api/health 返回 ok / godVersion(go) / dbPath(<DATA_DIR>/nebula.db) / dataDir / uptimeSec", async () => {
    const r = await http("GET", "/api/health");
    assert(r.status === 200, `HTTP ${r.status}`);
    const d = r.data;
    assert(d.ok === true, `ok=${d.ok}`);
    assert(typeof d.version === "string" && d.version.length > 0, "version 缺失");
    assert(/^go\d/.test(d.godVersion || ""), `godVersion=${d.godVersion}`);
    assert(typeof d.uptimeSec === "number" && d.uptimeSec >= 0, `uptimeSec=${d.uptimeSec}`);
    assert(path.resolve(d.dbPath) === path.resolve(DATA_DIR, "nebula.db"), `dbPath=${d.dbPath}`);
    assert(path.resolve(d.dataDir) === path.resolve(DATA_DIR), `dataDir=${d.dataDir}`);
    return `godVersion=${d.godVersion} version=${d.version} dbPath=${d.dbPath} uptimeSec=${d.uptimeSec}`;
  });
  await step("API 响应带安全响应头（nosniff / Referrer-Policy / X-Frame-Options）与 no-store", async () => {
    const r = await http("GET", "/api/health");
    assert(r.headers.get("x-content-type-options") === "nosniff", `x-content-type-options=${r.headers.get("x-content-type-options")}`);
    assert(r.headers.get("referrer-policy") === "same-origin", `referrer-policy=${r.headers.get("referrer-policy")}`);
    assert(r.headers.get("x-frame-options") === "SAMEORIGIN", `x-frame-options=${r.headers.get("x-frame-options")}`);
    assert((r.headers.get("cache-control") || "").includes("no-store"), `cache-control=${r.headers.get("cache-control")}`);
    assert((r.headers.get("content-type") || "").includes("application/json"), `content-type=${r.headers.get("content-type")}`);
    return "nosniff / same-origin / SAMEORIGIN / no-store";
  });
  await step("GET / 返回 200 HTML（构建后的 NEBULA Console SPA）", async () => {
    const res = await fetch(BASE + "/", { signal: AbortSignal.timeout(10000) });
    const html = await res.text();
    assert(res.status === 200, `HTTP ${res.status}`);
    assert((res.headers.get("content-type") || "").includes("text/html"), `content-type=${res.headers.get("content-type")}`);
    assert(/NEBULA Console/i.test(html) && /<div id="root">/i.test(html), "index.html 缺少 NEBULA Console / #root");
    return `${html.length} 字节`;
  });
  await step("未知前端路由回退到 index.html；未知 /api/* 返回 JSON 404", async () => {
    const spa = await fetch(BASE + "/terminal/host_not_exist", { signal: AbortSignal.timeout(10000) });
    const text = await spa.text();
    assert(spa.status === 200 && /NEBULA Console/i.test(text), `SPA fallback HTTP ${spa.status}`);
    const api404 = await http("GET", "/api/no-such-endpoint");
    assert(api404.status === 404 && api404.data?.error === "接口不存在", `HTTP ${api404.status} ${api404.text.slice(0, 80)}`);
    return "SPA fallback 200；/api 未知 404 JSON";
  });

  /* ---------- 2. 主机 CRUD ---------- */
  console.log("\n[2] 主机 CRUD / 校验 / keepSecret");
  await step("非法输入返回 400 中文错误 + errors 数组；空体/坏 JSON 返回 400", async () => {
    const bad = await http("POST", "/api/hosts", { name: "", host: "127.0.0.1", port: 22, username: "ubuntu", authType: "password", password: "x" });
    assert(bad.status === 400 && bad.data?.error === "主机名称不能为空", `坏输入：${bad.status} ${bad.text.slice(0, 120)}`);
    assert(Array.isArray(bad.data?.errors) && bad.data.errors.length >= 1, "errors 数组缺失");
    const badPort = await http("POST", "/api/hosts", { name: "x", host: "127.0.0.1", port: 70000, username: "ubuntu", authType: "password", password: "x" });
    assert(badPort.status === 400 && /端口/.test(badPort.data?.error || ""), `端口校验：${badPort.status} ${badPort.text.slice(0, 120)}`);
    const empty = await http("POST", "/api/hosts", "");
    assert(empty.status === 400, `空体 HTTP ${empty.status}`);
    const badJson = await http("POST", "/api/hosts", "{bad json");
    assert(badJson.status === 400 && /JSON/.test(badJson.data?.error || ""), `坏 JSON：${badJson.status} ${badJson.text.slice(0, 80)}`);
    const noPw = await http("POST", "/api/hosts", { name: "x", host: "127.0.0.1", port: 22, username: "ubuntu", authType: "password" });
    assert(noPw.status === 400 && /密码/.test(noPw.data?.error || ""), `缺密码：${noPw.status} ${noPw.text.slice(0, 100)}`);
    return "校验错误 400 + errors";
  });

  await step("创建 127.0.0.1 私钥主机（ubuntu + id_ed25519）与密码主机；响应不含明文/密文", async () => {
    if (!sshdOk) throw new Error("本机 SSH 不可用（ssh -i ~/.ssh/id_ed25519 ubuntu@127.0.0.1 true 失败）");
    const h = await http("POST", "/api/hosts", {
      name: "验证-本地 SSH",
      host: "127.0.0.1",
      port: 22,
      username: "ubuntu",
      authType: "privateKey",
      privateKey: state.keyText,
      group: "验证",
      notes: "verify-core.mjs",
    });
    assert(h.status === 201 && h.data?.host?.id, `创建私钥主机失败 HTTP ${h.status}: ${h.text.slice(0, 200)}`);
    state.keyHostId = h.data.host.id;
    assert(h.data.host.hasKey === true && h.data.host.hasPassword === false && h.data.host.hasPassphrase === false, `flags=${JSON.stringify(h.data.host)}`);
    assert(!h.text.includes("PRIVATE KEY") && !h.text.includes("enc:v1:") && !("privateKey" in h.data.host), "创建响应泄露私钥/密文");

    const p = await http("POST", "/api/hosts", {
      name: "验证-密码主机",
      host: "10.255.255.1",
      port: 2222,
      username: "deploy",
      authType: "password",
      password: state.pwText,
      group: "验证",
    });
    assert(p.status === 201 && p.data?.host?.id, `创建密码主机失败 HTTP ${p.status}: ${p.text.slice(0, 200)}`);
    state.pwHostId = p.data.host.id;
    assert(p.data.host.hasPassword === true && p.data.host.hasKey === false, `flags=${JSON.stringify(p.data.host)}`);
    assert(!p.text.includes(state.pwText) && !p.text.includes("enc:v1:") && !("password" in p.data.host), "创建响应泄露密码/密文");

    const off = await http("POST", "/api/hosts", {
      name: "验证-离线端口主机",
      host: "127.0.0.1",
      port: 1,
      username: "nobody",
      authType: "password",
      password: "offline-dummy",
      group: "验证",
    });
    assert(off.status === 201 && off.data?.host?.id, `创建离线主机失败 HTTP ${off.status}`);
    state.offlineHostId = off.data.host.id;
    return `key=${state.keyHostId} pw=${state.pwHostId} offline=${state.offlineHostId}`;
  });

  await step("列表不含 privateKey/password 明文或密文，包含 hasKey:true / hasPassword:true", async () => {
    const r = await http("GET", "/api/hosts");
    assert(r.status === 200 && Array.isArray(r.data?.hosts), `HTTP ${r.status}`);
    assert(r.data.hosts.length === 3, `主机数量=${r.data.hosts.length}`);
    assert(!r.text.includes("PRIVATE KEY") && !r.text.includes(state.pwText) && !r.text.includes("enc:v1:"), "列表泄露密钥或密文");
    const kh = r.data.hosts.find((x) => x.id === state.keyHostId);
    const ph = r.data.hosts.find((x) => x.id === state.pwHostId);
    assert(kh && kh.hasKey === true && kh.hasPassword === false && !("privateKey" in kh) && !("password" in kh), `key host=${JSON.stringify(kh)}`);
    assert(ph && ph.hasPassword === true && ph.hasKey === false && !("password" in ph), `pw host=${JSON.stringify(ph)}`);
    // 详情
    const one = await http("GET", `/api/hosts/${state.keyHostId}`);
    assert(one.status === 200 && one.data?.host?.name === "验证-本地 SSH" && one.data.host.hasKey === true, `详情 HTTP ${one.status}`);
    const miss = await http("GET", "/api/hosts/host_missing_core");
    assert(miss.status === 404 && miss.data?.error === "主机不存在", `不存在 HTTP ${miss.status}`);
    return `共 ${r.data.hosts.length} 台；列表/详情均无密钥字段`;
  });

  await step("PATCH 更新（rename/group/notes）+ keepSecret 保留密文；PUT 轮换密码生成新密文", async () => {
    const beforeKey = readHostSecrets(state.keyHostId);
    state.keyCipher = beforeKey.private_key;
    state.pwCipher = readHostSecrets(state.pwHostId).password;

    const r = await http("PATCH", `/api/hosts/${state.keyHostId}`, { name: "验证-本地 SSH（已改名）", group: "验证组", notes: "keepSecret", keepSecret: true });
    assert(r.status === 200, `PATCH HTTP ${r.status}: ${r.text.slice(0, 160)}`);
    const h = r.data.host;
    assert(h.name === "验证-本地 SSH（已改名）" && h.group === "验证组" && h.hasKey === true, `更新结果=${JSON.stringify(h)}`);
    const afterKey = readHostSecrets(state.keyHostId);
    assert(afterKey.private_key === state.keyCipher, "keepSecret 更新改变了 private_key 密文");
    assert(afterKey.private_key.startsWith("enc:v1:"), "private_key 非 enc:v1: 密文");

    // PUT 轮换密码
    const newPw = "RotatedPass-2000-轮换";
    const p = await http("PUT", `/api/hosts/${state.pwHostId}`, { password: newPw, keepSecret: true });
    assert(p.status === 200 && p.data?.host?.hasPassword === true, `PUT HTTP ${p.status}`);
    const newCipher = readHostSecrets(state.pwHostId).password;
    assert(newCipher !== state.pwCipher && newCipher.startsWith("enc:v1:"), "轮换后密文未变化或格式错误");
    assert(!JSON.stringify(newCipher).includes(newPw), "新密文包含明文");
    // 还原密码避免后续干扰（记录新明文用于明文扫描）
    state.pwText2 = newPw;
    state.pwCipher = newCipher;

    const miss = await http("PATCH", "/api/hosts/host_missing_core", { name: "x" });
    assert(miss.status === 404 && miss.data?.error === "主机不存在", `不存在更新 HTTP ${miss.status}`);
    return "keepSecret 密文未变；PUT 轮换密码生成新密文";
  });

  await step("POST /api/hosts/{id}/test（127.0.0.1）成功 → online + latencyMs + serverInfo + 审计 test", async () => {
    if (!sshdOk) throw new Error("本机 SSH 不可用，无法验证真实连接测试");
    const r = await http("POST", `/api/hosts/${state.keyHostId}/test`);
    assert(r.status === 200, `HTTP ${r.status}: ${r.text.slice(0, 160)}`);
    const d = r.data;
    assert(d.ok === true, `ok=${d.ok} error=${d.error}`);
    assert(typeof d.latencyMs === "number" && d.latencyMs >= 0, `latencyMs=${d.latencyMs}`);
    assert(typeof d.serverInfo === "string" && d.serverInfo.length > 0, `serverInfo=${d.serverInfo}`);
    assert(!r.text.includes("PRIVATE KEY") && !r.text.includes("enc:v1:"), "test 响应泄露密钥");
    assert(d.host?.lastStatus === "online" && d.host.lastCheckedAt && !d.host.lastError, `host status=${JSON.stringify(d.host)}`);

    const a = await http("GET", `/api/audit?hostId=${encodeURIComponent(state.keyHostId)}&type=test&limit=10`);
    const evs = a.data?.events || [];
    assert(evs.length === 1, `test 审计数量=${evs.length}`);
    const ev = evs[0];
    assert(ev.type === "test" && ev.hostId === state.keyHostId && ev.hostName === "验证-本地 SSH（已改名）", `审计事件=${JSON.stringify(ev)}`);
    assert(/测试连接成功/.test(ev.message) && / ms/.test(ev.message), `审计文案=${ev.message}`);
    assert(ev.meta?.ok === true && typeof ev.meta?.latencyMs === "number", `审计 meta=${JSON.stringify(ev.meta)}`);
    return `latencyMs=${d.latencyMs} serverInfo=${d.serverInfo} 审计 meta.latencyMs=${ev.meta.latencyMs}`;
  });

  await step("离线端口主机测试失败 → ok:false + offline + 审计 error（meta.ok=false）", async () => {
    const r = await http("POST", `/api/hosts/${state.offlineHostId}/test`);
    assert(r.status === 200, `HTTP ${r.status}`);
    assert(r.data?.ok === false && typeof r.data?.error === "string" && r.data.error.length > 0, `结果=${r.text.slice(0, 160)}`);
    assert(r.data.host?.lastStatus === "offline" && r.data.host?.lastError, `host=${JSON.stringify(r.data.host)}`);
    const a = await http("GET", `/api/audit?hostId=${encodeURIComponent(state.offlineHostId)}&type=error&limit=10`);
    const evs = a.data?.events || [];
    assert(evs.length === 1, `error 审计数量=${evs.length}`);
    const ev = evs[0];
    assert(/测试连接失败/.test(ev.message) && ev.meta?.ok === false, `审计=${JSON.stringify(ev)}`);
    const miss = await http("POST", "/api/hosts/host_missing_core/test");
    assert(miss.status === 404, `不存在主机 test HTTP ${miss.status}`);
    return `error=${r.data.error}`;
  });

  /* ---------- 3. SQLite 落库 ---------- */
  if (!NO_START) {
    console.log("\n[3] SQLite 落库与加密检查（node:sqlite 直接读取）");
    await step("nebula.db 存在且 journal_mode=wal；hosts 表 password/private_key 为 enc:v1: 密文", async () => {
      assert(fs.existsSync(dbPath()), `${dbPath()} 不存在`);
      const db = openDb(true);
      try {
        const jm = db.prepare("PRAGMA journal_mode").get();
        assert(String(jm?.journal_mode || "").toLowerCase() === "wal", `journal_mode=${jm?.journal_mode}`);
        const rows = db.prepare("SELECT id,name,auth_type,password,private_key,passphrase FROM hosts").all();
        assert(rows.length === 3, `hosts 行数=${rows.length}`);
        const k = rows.find((r) => r.id === state.keyHostId);
        const p = rows.find((r) => r.id === state.pwHostId);
        assert(k && k.auth_type === "privateKey", `key row=${JSON.stringify(k)}`);
        assert(String(k.private_key).startsWith("enc:v1:") && !String(k.private_key).includes("PRIVATE KEY"), "private_key 非密文");
        assert(k.password === "" && k.passphrase === "", "私钥主机 password/passphrase 应为空");
        assert(p && p.auth_type === "password" && String(p.password).startsWith("enc:v1:"), `password 非密文: ${p?.password?.slice(0, 20)}`);
        assert(!String(p.password).includes("RotatedPass") && p.private_key === "", "password 行含明文或残留 private_key");
        assert(k.private_key === state.keyCipher && p.password === state.pwCipher, "密文与更新后的值不一致");
        // 全表扫描：任何列都不包含明文
        const dump = JSON.stringify(rows);
        assert(!dump.includes("PRIVATE KEY") && !dump.includes("PlaintextPass") && !dump.includes("RotatedPass"), "hosts 表出现明文凭据");
        // meta 中持久化了加密主密钥
        const meta = db.prepare("SELECT value FROM meta WHERE key=?").get("encryption_key");
        assert(meta && meta.value === ENC_KEY, `meta.encryption_key=${meta?.value ? "已写入(不匹配)" : "缺失"}`);
        return `journal_mode=${jm.journal_mode}，hosts=${rows.length} 行均为 enc:v1: 密文，meta.encryption_key 已持久化`;
      } finally {
        db.close();
      }
    });
    await step("数据目录文件原始字节中不含私钥/密码明文，且无任何 JSON 文件（仅 nebula.db* 与允许的日志/备份子目录）", async () => {
      // Top-level allowed entries: SQLite files (*.db, -wal, -shm) and the
      // logs/ backups/ subdirectories created by observability and backup.
      const TOP_ALLOWED = new Set(["logs", "backups"]);
      const entries = fs.readdirSync(DATA_DIR);
      const jsonFiles = entries.filter((f) => f.toLowerCase().endsWith(".json"));
      assert(jsonFiles.length === 0, `发现 JSON 文件：${jsonFiles.join(", ")}`);
      const bad = entries.filter((f) => !f.startsWith("nebula.db") && !TOP_ALLOWED.has(f));
      assert(bad.length === 0, `数据目录存在额外文件：${bad.join(", ")}`);
      const needles = ["BEGIN OPENSSH PRIVATE KEY", state.pwText, state.pwText2].filter(Boolean).map((s) => Buffer.from(s, "utf8"));
      // Scan plain files at top level and files in logs/ / backups/; skip SQLite
      // WAL/SHM which may legitimately be non-empty binary files.
      const scanFiles = [];
      for (const f of entries) {
        const full = path.join(DATA_DIR, f);
        const st = fs.statSync(full);
        if (st.isDirectory()) {
          for (const sub of fs.readdirSync(full)) {
            const sf = path.join(full, sub);
            if (fs.statSync(sf).isFile()) scanFiles.push(sf);
          }
        } else {
          scanFiles.push(full);
        }
      }
      for (const sf of scanFiles) {
        const buf = fs.readFileSync(sf);
        for (const n of needles) {
          assert(!buf.includes(n), `${path.relative(DATA_DIR, sf)} 中出现明文凭据字节`);
        }
      }
      return `目录内容：${entries.sort().join(", ")}；无 JSON / 无明文`;
    });
  } else {
    skip("SQLite 落库检查", "--no-start 模式下跳过");
  }

  /* ---------- 4. 快捷命令 ---------- */
  console.log("\n[4] 快捷命令 CRUD / tags 规范化 / seed");
  await step("创建快捷命令 + tags 规范化（去重/去# /大小写不敏感）+ 选项持久化", async () => {
    const r = await http("POST", "/api/snippets", {
      name: "验证命令",
      command: "echo verify-core",
      description: "verify-core.mjs",
      category: "测试",
      tags: ["ops", " ops ", "#verify", "OPS"],
      appendEnter: false,
      actionMode: "copy",
    });
    assert(r.status === 201 && r.data?.snippet?.id, `创建 HTTP ${r.status}: ${r.text.slice(0, 160)}`);
    state.snippetId = r.data.snippet.id;
    const s = r.data.snippet;
    assert(Array.isArray(s.tags) && s.tags.length === 2 && s.tags[0] === "ops" && s.tags[1] === "verify", `tags=${JSON.stringify(s.tags)}`);
    assert(s.appendEnter === false && s.actionMode === "copy", `options=${s.appendEnter}/${s.actionMode}`);
    const bad = await http("POST", "/api/snippets", { name: "", command: "ls" });
    assert(bad.status === 400 && bad.data?.error === "命令名称不能为空", `校验 HTTP ${bad.status}`);
    const badCmd = await http("POST", "/api/snippets", { name: "x", command: "" });
    assert(badCmd.status === 400 && badCmd.data?.error === "命令内容不能为空", `校验 HTTP ${badCmd.status}`);
    return `id=${s.id} tags=${s.tags.join(",")}`;
  });
  await step("列表 / 详情 / PATCH / 删除缺失 404", async () => {
    const list = await http("GET", "/api/snippets");
    assert(list.status === 200 && list.data.snippets.some((s) => s.id === state.snippetId), "列表未包含新命令");
    const get = await http("GET", `/api/snippets/${state.snippetId}`);
    assert(get.status === 200 && get.data.snippet.command === "echo verify-core", `详情 HTTP ${get.status}`);
    const miss = await http("GET", "/api/snippets/snip_missing_core");
    assert(miss.status === 404 && miss.data?.error === "快捷命令不存在", `缺失详情 HTTP ${miss.status}`);
    const upd = await http("PATCH", `/api/snippets/${state.snippetId}`, { name: "验证命令（改）", tags: "甲，乙;甲" });
    assert(upd.status === 200 && upd.data.snippet.name === "验证命令（改）", `PATCH HTTP ${upd.status}`);
    assert(JSON.stringify(upd.data.snippet.tags) === JSON.stringify(["甲", "乙"]), `tags=${JSON.stringify(upd.data.snippet.tags)}`);
    const del = await http("DELETE", `/api/snippets/${state.snippetId}`);
    assert(del.status === 200 && del.data?.ok === true && del.data.snippet.id === state.snippetId, `DELETE HTTP ${del.status}`);
    const del2 = await http("DELETE", `/api/snippets/${state.snippetId}`);
    assert(del2.status === 404, `重复删除 HTTP ${del2.status}`);
    return "CRUD 正常，tags 规范化：甲，乙;甲 → [甲,乙]";
  });
  await step("POST /api/snippets/seed 首次 added=10，第二次 skipped=10（幂等），含 10 条预设", async () => {
    const s1 = await http("POST", "/api/snippets/seed");
    assert(s1.status === 200 && s1.data?.ok === true, `seed1 HTTP ${s1.status}`);
    assert(s1.data.added === 10 && s1.data.skipped === 0, `seed1 added=${s1.data.added} skipped=${s1.data.skipped}`);
    assert(Array.isArray(s1.data.snippets) && s1.data.snippets.length === 10, `seed1 列表长度=${s1.data.snippets?.length}`);
    const cmds = new Set(s1.data.snippets.map((s) => s.command));
    for (const c of ["uname -a", "df -h", "htop", "docker ps", "pm2 list", "ss -tulpn", "uptime", "last -n 20", "journalctl -f"]) {
      assert(cmds.has(c), `缺少预设命令：${c}`);
    }
    const s2 = await http("POST", "/api/snippets/seed");
    assert(s2.status === 200 && s2.data.added === 0 && s2.data.skipped === 10, `seed2 added=${s2.data.added} skipped=${s2.data.skipped}`);
    assert(s2.data.snippets.length === 10, `seed2 列表长度=${s2.data.snippets.length}`);
    const list = await http("GET", "/api/snippets");
    assert(list.data.snippets.length === 10, "seed 后列表不是 10 条");
    return "首次 added=10；再次 added=0 skipped=10；列表保持 10 条";
  });

  /* ---------- 5. 审计 ---------- */
  console.log("\n[5] 审计查询 / 筛选 / 分页 / 清空");
  await step("POST /api/audit 写入 7 条事件（校验必填项）", async () => {
    const bad = await http("POST", "/api/audit", { type: "command" });
    assert(bad.status === 400, `缺 message HTTP ${bad.status}`);
    const bad2 = await http("POST", "/api/audit", { message: "x" });
    assert(bad2.status === 400, `缺 type HTTP ${bad2.status}`);
    for (let i = 0; i < 5; i++) {
      const r = await http("POST", "/api/audit", { type: "command", message: `分页测试事件-${i}`, hostId: "host_core_page", hostName: "分页主机", meta: { idx: i } });
      assert(r.status === 201 && r.data?.event?.id, `写入 ${i} HTTP ${r.status}`);
    }
    const r2 = await http("POST", "/api/audit", { type: "system", message: "系统提示-唯一关键字", hostId: "host_core_other" });
    assert(r2.status === 201 && r2.data.event.type === "system" && r2.data.event.message === "系统提示-唯一关键字", "写入 system 失败");
    const r3 = await http("POST", "/api/audit", { type: "file-upload", message: "上传日志 LOGFILE.TXT", hostId: "host_core_other" });
    assert(r3.status === 201, "写入 file-upload 失败");
    return "写入 7 条事件";
  });
  await step("GET /api/audit 按 hostId / type（逗号多选）/ q / 组合筛选 + counts / totalAll", async () => {
    const all = await http("GET", "/api/audit?limit=100");
    assert(all.status === 200 && Array.isArray(all.data.events), `HTTP ${all.status}`);
    assert(all.data.total >= 7 && all.data.total === all.data.totalAll, `total=${all.data.total} totalAll=${all.data.totalAll}`);
    assert(all.data.counts.command >= 5 && all.data.counts.system >= 1 && all.data.counts["file-upload"] >= 1, `counts=${JSON.stringify(all.data.counts)}`);
    // hostId 筛选：counts / totalAll 限定在该主机
    const byHost = await http("GET", "/api/audit?hostId=host_core_page&limit=100");
    assert(byHost.data.total === 5 && byHost.data.totalAll === 5, `host filter total=${byHost.data.total} totalAll=${byHost.data.totalAll}`);
    assert(byHost.data.events.every((e) => e.hostId === "host_core_page"), "hostId 筛选不纯");
    assert(byHost.data.counts.command === 5 && byHost.data.counts.system === undefined, `host counts=${JSON.stringify(byHost.data.counts)}`);
    // type 逗号多选
    const byType = await http("GET", "/api/audit?type=system,file-upload&limit=100");
    const types = new Set(byType.data.events.map((e) => e.type));
    assert(byType.data.total === 2 && types.has("system") && types.has("file-upload") && !types.has("command"), `type filter total=${byType.data.total} types=${[...types]}`);
    // q 关键字（message / meta）
    const byQ = await http("GET", `/api/audit?q=${encodeURIComponent("唯一关键字")}`);
    assert(byQ.data.total === 1 && byQ.data.events[0].message === "系统提示-唯一关键字", `q filter total=${byQ.data.total}`);
    const byMeta = await http("GET", `/api/audit?q=${encodeURIComponent("loGfIlE.tXt")}`);
    assert(byMeta.data.total === 1 && byMeta.data.events[0].type === "file-upload", `q 大小写不敏感 total=${byMeta.data.total}`);
    // 组合筛选
    const combo = await http("GET", "/api/audit?hostId=host_core_page&type=command&q=" + encodeURIComponent("分页测试事件-3"));
    assert(combo.data.total === 1 && combo.data.events[0].message === "分页测试事件-3", `组合筛选 total=${combo.data.total}`);
    // type=all / hostId=all 等同不筛选
    const allAlias = await http("GET", "/api/audit?type=all&hostId=all&limit=100");
    assert(allAlias.data.total === all.data.total, "all 别名不应筛选");
    return `total=${all.data.total}；counts=${JSON.stringify(all.data.counts)}`;
  });
  await step("分页（limit/offset/hasMore）与最新在前排序", async () => {
    const p1 = await http("GET", "/api/audit?hostId=host_core_page&limit=2&offset=0");
    const p2 = await http("GET", "/api/audit?hostId=host_core_page&limit=2&offset=2");
    const p3 = await http("GET", "/api/audit?hostId=host_core_page&limit=2&offset=4");
    assert(p1.data.events.length === 2 && p1.data.hasMore === true, `p1 len=${p1.data.events.length} hasMore=${p1.data.hasMore}`);
    assert(p2.data.events.length === 2 && p2.data.hasMore === true, `p2 len=${p2.data.events.length} hasMore=${p2.data.hasMore}`);
    assert(p3.data.events.length === 1 && p3.data.hasMore === false, `p3 len=${p3.data.events.length} hasMore=${p3.data.hasMore}`);
    assert(p1.data.limit === 2 && p2.data.offset === 2, "limit/offset 回显错误");
    const msgs = [...p1.data.events, ...p2.data.events, ...p3.data.events].map((e) => e.message);
    assert(new Set(msgs).size === 5, "分页结果有重复/缺失");
    // 最新在前：事件 -4 应最先出现
    assert(msgs[0] === "分页测试事件-4", `顺序错误：首条=${msgs[0]}`);
    // 越界页
    const over = await http("GET", "/api/audit?hostId=host_core_page&limit=2&offset=50");
    assert(over.data.events.length === 0 && over.data.hasMore === false, "越界分页异常");
    // 默认 limit=50；上限 200
    const def = await http("GET", "/api/audit");
    assert(def.data.limit === 50 && def.data.offset === 0, `默认 limit=${def.data.limit}`);
    const big = await http("GET", "/api/audit?limit=9999");
    assert(big.data.limit === 200, `上限 limit=${big.data.limit}`);
    return "三页 2+2+1，最新在前，hasMore 正确，limit 上限 200";
  });
  await step("DELETE /api/audit?hostId= 按主机清空；DELETE /api/audit 全部清空", async () => {
    const beforeOther = (await http("GET", "/api/audit?hostId=host_core_other&limit=10")).data.total;
    assert(beforeOther === 2, `host_core_other total=${beforeOther}`);
    const d1 = await http("DELETE", "/api/audit?hostId=host_core_page");
    assert(d1.status === 200 && d1.data?.ok === true && d1.data.removed === 5, `按主机清空 removed=${d1.data?.removed}`);
    const remain = await http("GET", "/api/audit?hostId=host_core_page");
    assert(remain.data.total === 0, "按主机清空后仍有残留");
    const other = await http("GET", "/api/audit?hostId=host_core_other");
    assert(other.data.total === 2, "按主机清空误删其他主机事件");
    const dAll = await http("DELETE", "/api/audit");
    assert(dAll.status === 200 && dAll.data?.ok === true && dAll.data.removed >= 2, `全部清空 removed=${dAll.data?.removed}`);
    const empty = await http("GET", "/api/audit");
    assert(empty.data.total === 0 && empty.data.events.length === 0 && empty.data.counts && typeof empty.data.counts === "object", "全部清空后仍有事件");
    return `按主机清空 5 条，全部清空 ${dAll.data.removed} 条，剩余 0`;
  });

  /* ---------- 6. 仪表盘 ---------- */
  console.log("\n[6] 仪表盘 overview 与 host-stats");
  await step("GET /api/dashboard/overview 字段齐备（system / hosts / sessions / snippets / audit）", async () => {
    const r = await http("GET", "/api/dashboard/overview");
    assert(r.status === 200, `HTTP ${r.status}`);
    const d = r.data;
    assert(typeof d.generatedAt === "string" && d.generatedAt.length > 0, "generatedAt 缺失");
    const s = d.system || {};
    for (const key of [
      "timestamp", "hostname", "platform", "release", "arch", "uptimeSec", "loadAvg",
      "cpuCount", "cpuModel", "cpuUsagePercent", "memTotal", "memUsed", "memFree", "memAvailable",
      "memPercent", "swapTotal", "swapUsed", "diskMount", "diskTotal", "diskUsed", "diskAvailable",
      "diskPercent", "nodeVersion", "currentTime",
    ]) {
      assert(key in s, `system.${key} 缺失`);
    }
    assert(s.cpuCount > 0, `cpuCount=${s.cpuCount}`);
    assert(s.memTotal > 0 && s.memUsed >= 0 && s.memPercent >= 0 && s.memPercent <= 100, `mem=${JSON.stringify({ t: s.memTotal, u: s.memUsed, p: s.memPercent })}`);
    assert(s.diskTotal > 0 && s.diskPercent >= 0 && s.diskPercent <= 100, `disk=${JSON.stringify({ t: s.diskTotal, p: s.diskPercent })}`);
    assert(Array.isArray(s.loadAvg) && s.loadAvg.length === 3, `loadAvg=${JSON.stringify(s.loadAvg)}`);
    assert(typeof s.nodeVersion === "string" && /Go/i.test(s.nodeVersion), `nodeVersion=${s.nodeVersion}`);
    assert(s.cpuUsagePercent >= 0 && s.cpuUsagePercent <= 100, `cpuUsagePercent=${s.cpuUsagePercent}`);
    assert(s.timestamp > 0 && typeof s.hostname === "string" && s.hostname.length > 0, "hostname/timestamp 异常");
    // hosts
    assert(d.hosts?.total === 3 && d.hosts.online === 1 && d.hosts.offline === 1 && d.hosts.unknown === 1, `hosts=${JSON.stringify({ t: d.hosts?.total, o: d.hosts?.online, off: d.hosts?.offline, u: d.hosts?.unknown })}`);
    assert(Array.isArray(d.hosts.list) && d.hosts.list.length === 3, "hosts.list 异常");
    assert(Array.isArray(d.hosts.byGroup) && d.hosts.byGroup.length === 2, `byGroup=${JSON.stringify(d.hosts.byGroup)}`);
    // 按数量倒序：验证(2 台) 在前，验证组(1 台) 在后
    assert(d.hosts.byGroup[0].group === "验证" && d.hosts.byGroup[0].count === 2 && d.hosts.byGroup[0].online === 0, `byGroup[0]=${JSON.stringify(d.hosts.byGroup[0])}`);
    assert(d.hosts.byGroup[1].group === "验证组" && d.hosts.byGroup[1].count === 1 && d.hosts.byGroup[1].online === 1, `byGroup[1]=${JSON.stringify(d.hosts.byGroup[1])}`);
    assert(!r.text.includes("PRIVATE KEY") && !r.text.includes("enc:v1:"), "overview 泄露密钥");
    // sessions
    assert(Array.isArray(d.sessions?.activeList) && Array.isArray(d.sessions?.recent), "sessions 数组字段异常");
    assert(d.sessions.activeList.length === 0 && typeof d.sessions.total === "number" && typeof d.sessions.active === "number" && typeof d.sessions.connected === "number", `sessions=${JSON.stringify(d.sessions)}`);
    // snippets / audit
    assert(d.snippets?.total === 10, `snippets.total=${d.snippets?.total}`);
    assert(typeof d.audit?.total === "number" && Array.isArray(d.audit?.recent), `audit=${JSON.stringify(d.audit)}`);
    return `cpu=${s.cpuCount}核 mem=${(s.memTotal / 1073741824).toFixed(1)}GB disk=${(s.diskTotal / 1073741824).toFixed(0)}GB hosts=3(1在线/1离线/1未知) snippets=10`;
  });
  await step("POST /api/dashboard/host-stats 对 127.0.0.1 返回 ok:true 且 memTotalMb>0 / loadAvg / disk", async () => {
    if (!sshdOk) throw new Error("本机 SSH 不可用，无法验证远程指标");
    const r = await http("POST", "/api/dashboard/host-stats", { hostId: state.keyHostId });
    assert(r.status === 200, `HTTP ${r.status}`);
    const d = r.data;
    assert(d.ok === true && d.hostId === state.keyHostId, `ok=${d.ok} error=${d.error}`);
    const st = d.stats;
    assert(st && st.memTotalMb > 0 && st.memUsedMb >= 0 && st.memUsedMb <= st.memTotalMb, `mem=${JSON.stringify({ t: st?.memTotalMb, u: st?.memUsedMb })}`);
    assert(typeof st.memPercent === "number" && st.memPercent >= 0 && st.memPercent <= 100, `memPercent=${st.memPercent}`);
    assert(Array.isArray(st.loadAvg) && st.loadAvg.length === 3, `loadAvg=${JSON.stringify(st.loadAvg)}`);
    assert(typeof st.uptimeText === "string" && st.uptimeText.length > 0, `uptimeText=${st.uptimeText}`);
    assert(typeof st.diskTotal === "string" && st.diskTotal.length > 0 && typeof st.diskPercent === "number", `disk=${JSON.stringify({ t: st.diskTotal, p: st.diskPercent })}`);
    assert(typeof d.latencyMs === "number" && d.latencyMs >= 0, `latencyMs=${d.latencyMs}`);
    assert(typeof d.raw === "string" && d.raw.length <= 1200, "raw 过长或缺失");
    // 失败路径：不存在的主机 / 缺少 hostId
    const missing = await http("POST", "/api/dashboard/host-stats", { hostId: "host_missing_core" });
    assert(missing.status === 200 && missing.data?.ok === false && missing.data?.stats === null && typeof missing.data?.error === "string", `不存在主机=${missing.text.slice(0, 120)}`);
    const noId = await http("POST", "/api/dashboard/host-stats", {});
    assert(noId.status === 400 && noId.data?.error === "缺少 hostId", `缺少 hostId HTTP ${noId.status}`);
    return `memTotalMb=${st.memTotalMb} memUsedMb=${st.memUsedMb} loadAvg=${st.loadAvg.join("/")} disk=${st.diskUsed}/${st.diskTotal}（${st.diskPercent}%）`;
  });

  /* ---------- 7. 会话 + 重启持久化 ---------- */
  console.log("\n[7] 会话列表 / 录制日志 / 重启持久化");
  await step("GET /api/sessions 返回 sessions 与 active 数组；/api/sessions/{id}/log 不存在返回 404", async () => {
    const r = await http("GET", "/api/sessions");
    assert(r.status === 200 && Array.isArray(r.data?.sessions) && Array.isArray(r.data?.active), `sessions=${r.text.slice(0, 120)}`);
    assert(r.data.sessions.length === 0 && r.data.active.length === 0, "全新数据目录会话应为空");
    const log = await http("GET", "/api/sessions/sess_missing_core/log");
    assert(log.status === 404 && log.data?.error === "会话不存在", `缺失日志 HTTP ${log.status}`);
    const del = await http("DELETE", "/api/sessions/sess_missing_core");
    assert(del.status === 404, `删除不存在会话 HTTP ${del.status}`);
    return "sessions=[] active=[]；缺失日志/删除 404";
  });

  if (!NO_START) {
    let restartedWithoutEnvKey = false;
    await step("停止服务 → 写入会话摘要与录制日志 → 不带 CONSOLE_ENCRYPTION_KEY 重启 → 列表/日志/下载/删除", async () => {
      await stopServer();
      const db = openDb(false);
      try {
        db.prepare(
          `INSERT INTO sessions(id,host_id,host_name,host,port,username,title,started_at,ended_at,status,bytes_in,bytes_out,close_reason,client_ip,has_log,log_truncated)
           VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        ).run(
          "sess_core_test", state.keyHostId, "验证-本地 SSH（已改名）", "127.0.0.1", 22, "ubuntu", "验证终端",
          "2026-01-01T10:00:00.000Z", "2026-01-01T10:01:00.000Z", "closed", 128, 256, "客户端断开", "127.0.0.1", 1, 0,
        );
        db.prepare(`INSERT INTO session_logs(session_id,output,truncated,updated_at) VALUES(?,?,?,?)`).run(
          "sess_core_test", "hello-core\r\n$ uname\r\nLinux\r\n", 0, "2026-01-01T10:01:00.000Z",
        );
        // 再插入一条 started_at 更晚的会话，验证列表按 started_at DESC 排序
        db.prepare(
          `INSERT INTO sessions(id,host_id,host_name,host,port,username,title,started_at,status) VALUES(?,?,?,?,?,?,?,?,?)`,
        ).run("sess_core_newer", state.pwHostId, "验证-密码主机", "10.255.255.1", 2222, "deploy", "第二会话", "2026-01-02T00:00:00.000Z", "closed");
      } finally {
        db.close();
      }
      // 不带 CONSOLE_ENCRYPTION_KEY 重启：主密钥来自 SQLite meta（证明 meta 持久化生效）
      await startServer(false);
      restartedWithoutEnvKey = true;
      const health = await http("GET", "/api/health");
      assert(health.status === 200 && health.data?.ok === true, "重启后 health 失败");

      const list = await http("GET", "/api/sessions?limit=10");
      assert(list.status === 200 && list.data.sessions.length === 2, `重启后会话数=${list.data?.sessions?.length}`);
      assert(list.data.sessions[0].id === "sess_core_newer", `排序错误：首条=${list.data.sessions[0].id}`);
      const s = list.data.sessions.find((x) => x.id === "sess_core_test");
      assert(s && s.status === "closed" && s.hasLog === true && s.closeReason === "客户端断开" && s.bytesIn === 128 && s.bytesOut === 256, `会话字段=${JSON.stringify(s)}`);
      assert(s.hostName === "验证-本地 SSH（已改名）" && s.endedAt === "2026-01-01T10:01:00.000Z", `会话 merge 字段=${JSON.stringify(s)}`);

      const log = await http("GET", "/api/sessions/sess_core_test/log");
      assert(log.status === 200 && log.data?.output?.includes("hello-core") && log.data?.truncated === false, `日志=${log.text.slice(0, 120)}`);
      assert(log.data.session?.id === "sess_core_test", "日志 session 字段缺失");

      const dl = await http("GET", "/api/sessions/sess_core_test/log?download=1");
      assert(dl.status === 200, `下载 HTTP ${dl.status}`);
      assert((dl.headers.get("content-type") || "").includes("text/plain"), `下载 content-type=${dl.headers.get("content-type")}`);
      assert((dl.headers.get("content-disposition") || "").includes(`session-sess_core_test.log`), `下载 disposition=${dl.headers.get("content-disposition")}`);
      assert(dl.text.includes("# NEBULA Console 会话录制日志") && dl.text.includes("验证-本地 SSH（已改名）") && dl.text.includes("hello-core"), "下载内容缺少头或输出");

      // 删除
      const del1 = await http("DELETE", "/api/sessions/sess_core_test");
      assert(del1.status === 200 && del1.data?.ok === true, `删除 HTTP ${del1.status}`);
      const del2 = await http("DELETE", "/api/sessions/sess_core_test");
      assert(del2.status === 404, `重复删除 HTTP ${del2.status}`);
      const log2 = await http("GET", "/api/sessions/sess_core_test/log");
      assert(log2.status === 404, `删除后日志 HTTP ${log2.status}`);
      const after = await http("GET", "/api/sessions?limit=10");
      assert(after.data.sessions.length === 1 && after.data.sessions[0].id === "sess_core_newer", `删除后列表=${JSON.stringify(after.data.sessions.map((x) => x.id))}`);
      return "重启后会话 2 条按 startedAt 倒序；日志/下载/删除正常";
    });
    await step("重启持久化：不传 CONSOLE_ENCRYPTION_KEY 时主机凭据仍可解密（来自 SQLite meta），snippets 仍在，SSH 测试仍成功", async () => {
      assert(restartedWithoutEnvKey, "前一步重启未成功");
      const hosts = await http("GET", "/api/hosts");
      assert(hosts.status === 200 && hosts.data.hosts.length === 3, `重启后主机数=${hosts.data?.hosts?.length}`);
      const snippets = await http("GET", "/api/snippets");
      assert(snippets.data.snippets.length === 10, `重启后 snippets=${snippets.data?.snippets?.length}`);
      // 关键：主密钥来自 meta，私钥仍能解密并连接
      const t = await http("POST", `/api/hosts/${state.keyHostId}/test`);
      assert(t.status === 200 && t.data?.ok === true, `重启后测试连接失败：${t.data?.error}`);
      // 重启后审计仍有 test 事件
      const audit = await http("GET", `/api/audit?hostId=${encodeURIComponent(state.keyHostId)}&type=test&limit=5`);
      assert(audit.data.events.length >= 1, "重启后审计事件丢失");
      return "hosts=3 snippets=10；无环境变量密钥仍可解密私钥并 SSH 测试成功";
    });
  } else {
    skip("重启持久化 / 会话日志", "--no-start 模式下跳过");
  }

  /* ---------- 8. 删除主机与数据目录检查 ---------- */
  console.log("\n[8] 删除主机与数据目录检查");
  await step("DELETE 三台主机（200），重复删除 404，列表清空", async () => {
    for (const id of [state.keyHostId, state.pwHostId, state.offlineHostId]) {
      const r = await http("DELETE", `/api/hosts/${id}`);
      assert(r.status === 200 && r.data?.ok === true && r.data?.id === id, `删除 ${id} HTTP ${r.status}`);
      const again = await http("DELETE", `/api/hosts/${id}`);
      assert(again.status === 404 && again.data?.error === "主机不存在", `重复删除 ${id} HTTP ${again.status}`);
    }
    const list = await http("GET", "/api/hosts");
    assert(list.data.hosts.length === 0, `删除后仍有 ${list.data.hosts.length} 台主机`);
    // 删除操作记录 host 审计
    const audit = await http("GET", "/api/audit?type=host&limit=20");
    assert(audit.data.events.some((e) => /删除主机/.test(e.message)), "删除审计缺失");
    return "3 台主机已删除，重复删除 404，审计含删除记录";
  });
  await step("数据目录仅含 nebula.db* 与 logs/backups 子目录（无 JSON 文件），无明文凭据残留", async () => {
    const TOP_ALLOWED = new Set(["logs", "backups"]);
    const entries = fs.readdirSync(DATA_DIR).sort();
    const json = entries.filter((f) => f.toLowerCase().endsWith(".json"));
    assert(json.length === 0, `存在 JSON 文件：${json.join(", ")}`);
    assert(entries.every((f) => f.startsWith("nebula.db") || TOP_ALLOWED.has(f)), `存在非 SQLite 文件：${entries.join(", ")}`);
    assert(entries.includes("nebula.db"), "缺少 nebula.db");
    const files = [];
    for (const f of entries) {
      if (f.startsWith("nebula.db")) files.push(f);
      else if (TOP_ALLOWED.has(f)) {
        const full = path.join(DATA_DIR, f);
        for (const sub of fs.readdirSync(full)) {
          const sf = path.join(full, sub);
          if (fs.statSync(sf).isFile()) files.push(path.join(f, sub));
        }
      }
    }
    for (const f of files) {
      const buf = fs.readFileSync(path.join(DATA_DIR, f));
      for (const n of [Buffer.from("BEGIN OPENSSH PRIVATE KEY"), Buffer.from("PlaintextPass"), Buffer.from("RotatedPass")]) {
        assert(!buf.includes(n), `${f} 中出现明文凭据`);
      }
    }
    return entries.join(", ");
  });
}

let fatal = null;
try {
  await main();
} catch (err) {
  fatal = err;
  record("未捕获异常", false, err instanceof Error ? err.stack || err.message : String(err));
} finally {
  if (startedByUs) {
    await stopServer();
    if (!KEEP_DATA) {
      try {
        fs.rmSync(DATA_DIR, { recursive: true, force: true });
        fs.rmSync(CWD_DIR, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
    // 检查服务日志无 panic / DATA RACE
    const log = readLogTail(20000);
    if (log.includes("panic:")) {
      record("服务日志无 panic", false, log.slice(Math.max(0, log.indexOf("panic:") - 100), log.indexOf("panic:") + 300));
    } else if (log.includes("DATA RACE")) {
      record("服务日志无 DATA RACE", false, "server log 中发现 DATA RACE");
    }
    if (!KEEP_DATA) fs.rmSync(LOG_PATH, { force: true });
  }
}

const failed = results.filter((r) => !r.ok);
const passed = results.filter((r) => r.ok && !r.skipped);
const skipped = results.filter((r) => r.skipped);
console.log("\n================ 核心 API 验证摘要 ================");
console.log(`总计 ${results.length} 项：${passed.length} PASS / ${failed.length} FAIL / ${skipped.length} SKIP`);
if (failed.length) {
  for (const f of failed) console.log(`  FAIL: ${f.name}${f.detail ? ` — ${f.detail}` : ""}`);
  console.log("结果: FAIL");
  process.exitCode = 1;
} else {
  console.log("结果: PASS");
}
if (fatal && !failed.length) process.exitCode = 1;
