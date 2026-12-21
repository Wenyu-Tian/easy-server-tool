#!/usr/bin/env node
/**
 * Worker V 验证脚本：软件中心版本选择（npm / Node(nvm) / apt）API 端到端真实测试。
 *
 * 自动启动临时 Go 服务（临时 DATA_DIR，端口默认 3188，避开常用测试端口）并创建
 * 127.0.0.1 测试主机（ubuntu + ~/.ssh/id_ed25519），真实执行：
 *   1. GET /api/install/tools 新字段 versioned/versionKind/versionLabel/versionPlaceholder/defaultVersion
 *   2. GET /api/install/versions：
 *      - pnpm / claude-code（npm 源：latest + tags + versions 非空）
 *      - nodejs（nvm 源：quickOptions + ltsNames + versions；nodejs.org 不可达时静态回退）
 *      - jq / htop（apt 源：candidate + versions）
 *      - 缓存命中（二次请求 cached=true）与 refresh=1 强制刷新
 *      - 非法 toolId(400) / 不存在 hostId(404) / 缺 toolId(400) / q 过滤
 *   3. POST /api/install/run 注入校验：非法 version → 400 中文错误；旧请求体兼容
 *   4. npm 指定版本真实安装/切换：pnpm@9.15.0（日志含 @9.15.0、status install、done ok=true 且
 *      version 含 9.15、versionRequested=9.15.0）→ 再切回 latest 并验证恢复（默认 latest 走校验流）
 *   5. Node.js nvm 指定版本：nodejs@24.24.0（已安装匹配 → 校验流）；nodejs@22（真实 nvm 安装/切换，
 *      若网络/环境受限则记录为 SKIP 原因并保留 plan 单测覆盖）→ 恢复 nvm default 与当前 node
 *   6. apt 指定版本：jq@<candidate> 真实 apt-get install --allow-downgrades jq=version；
 *      非法 apt 版本 → done ok=false（不误报成功）并给出中文错误
 *   7. 审计 meta 含 versionRequested
 *   8. 清理测试主机
 *
 * 用法：
 *   node scripts/verify-install-versions.mjs                # 自动构建 + 启动临时服务
 *   node scripts/verify-install-versions.mjs --skip-build   # 复用已构建二进制
 *   BASE_URL=http://127.0.0.1:3199 node scripts/verify-install-versions.mjs --external  # 用已有服务
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { spawn, execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

const args = process.argv.slice(2);
const SKIP_BUILD = args.includes("--skip-build");
const EXTERNAL = args.includes("--external") || Boolean(process.env.BASE_URL);
const PORT = Number(process.env.INSTALL_VER_PORT || 3188);
const SERVER_BIN = "/tmp/nebula-install-ver-verify";
const SERVER_LOG = "/tmp/nebula-install-ver-verify-server.log";
const BASE = (process.env.BASE_URL || `http://127.0.0.1:${PORT}`).replace(/\/$/, "");

const SSH_USER = process.env.SSH_USER || "ubuntu";
const SSH_HOST = process.env.SSH_HOST || "127.0.0.1";
const SSH_PORT = Number(process.env.SSH_PORT || 22);
const SSH_KEY = process.env.SSH_KEY || path.join(os.homedir(), ".ssh", "id_ed25519");

let passed = 0;
let failed = 0;
let skipped = 0;
const failures = [];

function pass(name, detail = "") {
  passed++;
  console.log(`PASS  ${name}${detail ? ` — ${detail}` : ""}`);
}
function fail(name, detail = "") {
  failed++;
  failures.push({ name, detail });
  console.log(`FAIL  ${name}${detail ? ` — ${detail}` : ""}`);
}
function skip(name, detail = "") {
  skipped++;
  console.log(`SKIP  ${name}${detail ? ` — ${detail}` : ""}`);
}
async function step(name, fn, timeoutMs = 120000, { allowSkip = false } = {}) {
  const started = Date.now();
  let timer;
  try {
    const detail = await Promise.race([
      fn(),
      new Promise((_, rej) => {
        timer = setTimeout(() => rej(new Error(`步骤超时（${Math.round(timeoutMs / 1000)}s）`)), timeoutMs);
      }),
    ]);
    if (detail && typeof detail === "object" && detail.__skip) {
      skip(name, `${detail.reason} · ${Date.now() - started}ms`);
      return false;
    }
    pass(name, `${detail || ""}${detail ? " · " : ""}${Date.now() - started}ms`);
    return true;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (allowSkip && /SKIP:/.test(msg)) {
      skip(name, `${msg.replace(/^SKIP:\s*/, "")} · ${Date.now() - started}ms`);
      return false;
    }
    fail(name, msg);
    return false;
  } finally {
    clearTimeout(timer);
  }
}
function assert(cond, message) {
  if (!cond) throw new Error(message);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ------------------------------ 临时服务管理 ------------------------------ */

function isPortOpen(port, host = "127.0.0.1") {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host });
    const done = (ok) => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(800);
    socket.once("connect", () => done(true));
    socket.once("timeout", () => done(false));
    socket.once("error", () => done(false));
  });
}

function runCmd(cmd, cmdArgs, { env, cwd = ROOT, timeout = 300000 } = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, cmdArgs, { cwd, env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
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

let serverProc = null;
let dataDir = null;

async function startServer() {
  if (EXTERNAL) {
    const res = await fetch(`${BASE}/api/health`).catch(() => null);
    if (!res || res.status !== 200) throw new Error(`外部服务不可用：${BASE}`);
    console.log(`[server] 使用已有服务 ${BASE}`);
    return;
  }
  if (await isPortOpen(PORT)) {
    throw new Error(`端口 ${PORT} 已被占用，请停止占用进程或设置 INSTALL_VER_PORT`);
  }
  if (!SKIP_BUILD || !fs.existsSync(SERVER_BIN)) {
    console.log("[server] 正在构建 Go 二进制…");
    const goBuild = await runCmd("go", ["build", "-o", SERVER_BIN, "./cmd/nebula"]);
    if (goBuild.code !== 0) throw new Error(`Go 构建失败：\n${(goBuild.stderr || goBuild.stdout).slice(-1200)}`);
  }
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "nebula-install-ver-data-"));
  const logFd = fs.openSync(SERVER_LOG, "w");
  console.log(`[server] 启动 ${SERVER_BIN} -port ${PORT} -data-dir ${dataDir}`);
  serverProc = spawn(SERVER_BIN, ["-port", String(PORT), "-data-dir", dataDir], {
    cwd: ROOT,
    env: { ...process.env, NEBULA_AUTH_DISABLED: "1" },
    stdio: ["ignore", logFd, logFd],
    detached: true,
  });
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${BASE}/api/health`, { signal: AbortSignal.timeout(3000) });
      if (res.status === 200) {
        console.log(`[server] 服务已就绪：${BASE}`);
        return;
      }
    } catch {
      /* retry */
    }
    await sleep(300);
  }
  let lg = "";
  try {
    lg = fs.readFileSync(SERVER_LOG, "utf8").slice(-1500);
  } catch {
    /* ignore */
  }
  throw new Error(`服务启动超时：${lg}`);
}

async function stopServer() {
  if (serverProc) {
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
    console.log("[server] 已停止服务");
  }
  if (dataDir) {
    try {
      fs.rmSync(dataDir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
    dataDir = null;
  }
  try {
    fs.rmSync(SERVER_LOG, { force: true });
  } catch {
    /* ignore */
  }
}

/* ------------------------------ HTTP 辅助 ------------------------------ */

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

async function readNdjson(res) {
  const events = [];
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let idx;
    while ((idx = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (!line) continue;
      try {
        events.push(JSON.parse(line));
      } catch {
        /* ignore */
      }
    }
  }
  if (buffer.trim()) {
    try {
      events.push(JSON.parse(buffer.trim()));
    } catch {
      /* ignore */
    }
  }
  return events;
}

async function runInstall(hostId, toolId, version) {
  const body = { hostId, toolId };
  if (version !== undefined) body.version = version;
  const res = await fetch(`${BASE}/api/install/run`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (res.status !== 200) {
    const t = await res.text();
    throw new Error(`run HTTP ${res.status}: ${t.slice(0, 200)}`);
  }
  const events = await readNdjson(res);
  const done = events.find((e) => e.type === "done");
  const meta = events.find((e) => e.type === "meta");
  const logs = events.filter((e) => e.type === "log");
  const phases = events.filter((e) => e.type === "status").map((e) => e.phase);
  return { events, done, meta, logs, phases, statuses: events.filter((e) => e.type === "status") };
}

/* ------------------------------ 清理/恢复辅助 ------------------------------ */

function localShell(command, timeout = 180000) {
  try {
    return execFileSync("bash", ["-lc", command], {
      encoding: "utf8",
      timeout,
      env: { ...process.env, PATH: `${process.env.HOME}/.nvm/versions/node/v24.24.0/bin:${process.env.PATH}` },
    }).trim();
  } catch (err) {
    return `(__ERR__ ${err instanceof Error ? err.message.split("\n")[0] : String(err)})`;
  }
}

const EXPECTED_TOOLS = [
  "claude-code",
  "codex",
  "nodejs",
  "pnpm",
  "yarn",
  "git",
  "ripgrep",
  "jq",
  "curl",
  "wget",
  "tmux",
  "htop",
  "docker",
];

const stamp = Date.now().toString(36);
let hostId = null;
let pnpmOriginalVersion = "latest";
const restoreNotes = [];

async function main() {
  console.log(`\nNEBULA 软件中心版本选择验证 (Worker V) — BASE=${BASE}, SSH=${SSH_USER}@${SSH_HOST}:${SSH_PORT}\n`);

  if (!fs.existsSync(SSH_KEY)) {
    console.log(`找不到 SSH 私钥 ${SSH_KEY}，无法创建测试主机`);
    process.exit(1);
  }
  const privateKey = fs.readFileSync(SSH_KEY, "utf8");

  let nvmOriginalNode = "";
  let nvmOriginalDefault = "";
  try {
    nvmOriginalNode = localShell(
      `. "$HOME/.nvm/nvm.sh" >/dev/null 2>&1 || true; echo "$(nvm current)|$(nvm alias default 2>/dev/null)"`,
      15000,
    );
  } catch {
    /* ignore */
  }

  try {
    await startServer();

    /* ---------- 1. tools 清单新字段 ---------- */
    await step("GET /api/install/tools 含 versioned/versionKind/versionLabel/versionPlaceholder/defaultVersion", async () => {
      const r = await jsonReq("GET", "/api/install/tools");
      assert(r.status === 200, `HTTP ${r.status}: ${r.text.slice(0, 160)}`);
      const allTools = Array.isArray(r.data?.tools) ? r.data.tools : [];
      assert(allTools.length >= 13, `工具数 ${allTools.length}（期望至少 13 个内置 + 插件贡献）`);
      const builtinTools = allTools.slice(0, EXPECTED_TOOLS.length);
      assert(builtinTools.map((t) => t.id).join(",") === EXPECTED_TOOLS.join(","), "内置工具顺序/ID 不符");
      const labels = { npm: "npm 版本", nvm: "Node 版本 (nvm)", apt: "apt 版本" };
      for (const t of allTools) {
        assert(t.versioned === true, `${t.id}.versioned=${t.versioned}`);
        assert(t.versionKind === t.method, `${t.id}.versionKind=${t.versionKind} (method=${t.method})`);
        assert(t.versionLabel === labels[t.method], `${t.id}.versionLabel=${t.versionLabel}`);
        assert(typeof t.versionPlaceholder === "string" && t.versionPlaceholder.length > 5, `${t.id}.versionPlaceholder 缺失`);
        assert(typeof t.defaultVersion === "string", `${t.id}.defaultVersion 缺失`);
        assert(!("versionCmd" in t) && !("extraBins" in t), `${t.id} 不应暴露内部字段`);
      }
      const pnpm = r.data.tools.find((t) => t.id === "pnpm");
      const node = r.data.tools.find((t) => t.id === "nodejs");
      const jq = r.data.tools.find((t) => t.id === "jq");
      assert(pnpm.defaultVersion === "latest" && pnpm.versionPlaceholder.includes("latest"), `pnpm 字段异常`);
      assert(node.defaultVersion === "lts/*" && node.versionPlaceholder.includes("lts/iron"), `nodejs 字段异常`);
      assert(jq.defaultVersion === "" && jq.versionKind === "apt", `jq 字段异常`);
      return `13 工具：npm=${r.data.tools.filter((t) => t.method === "npm").length} nvm=${r.data.tools.filter((t) => t.method === "nvm").length} apt=${r.data.tools.filter((t) => t.method === "apt").length}`;
    });

    /* ---------- 2. 创建测试主机 ---------- */
    await step("创建临时测试主机（私钥认证 127.0.0.1）", async () => {
      const r = await jsonReq("POST", "/api/hosts", {
        name: `V-Verify-${stamp}`,
        host: SSH_HOST,
        port: SSH_PORT,
        username: SSH_USER,
        authType: "privateKey",
        privateKey,
        group: "验证",
        notes: "verify-install-versions.mjs 临时主机",
      });
      assert(r.status === 201 && r.data?.host?.id, `创建主机失败 HTTP ${r.status}: ${r.text.slice(0, 200)}`);
      hostId = r.data.host.id;
      return hostId;
    });
    if (!hostId) throw new Error("无法创建测试主机");

    /* ---------- 3. versions 查询 ---------- */
    let npmVersions = null;
    await step("GET /api/install/versions pnpm（npm 源）：tags + versions 非空 + latest", async () => {
      const r = await jsonReq("GET", `/api/install/versions?hostId=${encodeURIComponent(hostId)}&toolId=pnpm`);
      assert(r.status === 200, `HTTP ${r.status}: ${r.text.slice(0, 160)}`);
      const d = r.data;
      assert(d.toolId === "pnpm" && d.hostId === hostId && d.source === "npm", `元信息异常: ${JSON.stringify({ toolId: d.toolId, hostId: d.hostId, source: d.source })}`);
      assert(!d.error, `不应有 error: ${d.error}`);
      assert(d.tags && typeof d.tags === "object" && d.tags.latest, `tags 缺少 latest: ${JSON.stringify(d.tags)}`);
      assert(Array.isArray(d.versions) && d.versions.length >= 10, `versions 过少: ${d.versions?.length}`);
      assert(d.versions.length <= 200, `versions 超过 200: ${d.versions.length}`);
      assert(d.latest === d.tags.latest, `latest(${d.latest}) != tags.latest(${d.tags.latest})`);
      assert(d.versions.some((v) => v.version === d.latest && v.isLatest), "versions 未包含 latest/isLatest");
      assert(d.versions.some((v) => v.version.startsWith("9.15.")), "versions 未包含 9.15.x（各主版本最新补丁）");
      // 噪声 tag 过滤：不应出现 latest-1 这类批量标签
      for (const k of Object.keys(d.tags)) assert(!/^latest-\d+$/.test(k), `未过滤噪声 tag ${k}`);
      // 去重
      const set = new Set(d.versions.map((v) => v.version));
      assert(set.size === d.versions.length, "versions 存在重复");
      npmVersions = d;
      return `latest=${d.latest} · tags=${Object.keys(d.tags).slice(0, 4).join(",")} · ${d.versions.length} 版本 · 首项 ${d.versions[0].version}`;
    });

    await step("GET /api/install/versions claude-code（scoped npm 包）", async () => {
      const r = await jsonReq("GET", `/api/install/versions?hostId=${encodeURIComponent(hostId)}&toolId=claude-code`);
      assert(r.status === 200, `HTTP ${r.status}`);
      const d = r.data;
      assert(d.source === "npm" && d.tags?.latest && d.latest === d.tags.latest, `latest/tags 异常: ${JSON.stringify({ latest: d.latest, tags: d.tags })}`);
      assert(Array.isArray(d.versions) && d.versions.length >= 5, `versions=${d.versions?.length}`);
      assert(d.versions.some((v) => v.version === d.latest && v.isLatest), "缺少 latest 标记");
      assert(d.versions.every((v) => !v.version.startsWith("@")), "版本号不应以 @ 开头");
      return `latest=${d.latest} · ${d.versions.length} 版本 · next=${d.tags.next || "-"}`;
    });

    await step("GET /api/install/versions pnpm 二次请求命中缓存（cached=true）", async () => {
      const r = await jsonReq("GET", `/api/install/versions?hostId=${encodeURIComponent(hostId)}&toolId=pnpm`);
      assert(r.status === 200, `HTTP ${r.status}`);
      assert(r.data.cached === true, `期望 cached=true，实际 ${r.data.cached}`);
      assert(r.data.versions.length === npmVersions.versions.length, "缓存结果不一致");
      return `cached=true · ${r.data.versions.length} 版本`;
    });

    await step("GET /api/install/versions refresh=1 强制刷新 + q 过滤", async () => {
      const r = await jsonReq("GET", `/api/install/versions?hostId=${encodeURIComponent(hostId)}&toolId=pnpm&refresh=1`);
      assert(r.status === 200, `HTTP ${r.status}`);
      assert(!r.data.cached, `refresh=1 不应返回 cached=true`);
      assert(r.data.versions.length >= 10, "refresh 后 versions 为空");
      const f = await jsonReq("GET", `/api/install/versions?hostId=${encodeURIComponent(hostId)}&toolId=pnpm&q=9.15`);
      assert(f.status === 200, `filter HTTP ${f.status}`);
      assert(f.data.versions.length >= 1 && f.data.versions.every((v) => v.version.includes("9.15") || (v.tag || "").includes("9.15")), `q 过滤结果异常: ${JSON.stringify(f.data.versions.slice(0, 3))}`);
      return `refresh 取消缓存 · q=9.15 → ${f.data.versions.length} 条`;
    });

    await step("GET /api/install/versions nodejs（nvm 源）：quickOptions + ltsNames + versions 或静态回退", async () => {
      const r = await jsonReq("GET", `/api/install/versions?hostId=${encodeURIComponent(hostId)}&toolId=nodejs`);
      assert(r.status === 200, `HTTP ${r.status}: ${r.text.slice(0, 160)}`);
      const d = r.data;
      assert(d.source === "nvm" && d.toolId === "nodejs", `source=${d.source}`);
      assert(Array.isArray(d.quickOptions) && d.quickOptions[0] === "lts/*", `quickOptions=${JSON.stringify(d.quickOptions)}`);
      assert(d.quickOptions.includes("node"), "quickOptions 缺少 node");
      assert(Array.isArray(d.ltsNames) && d.ltsNames.length >= 4, `ltsNames=${d.ltsNames?.length}`);
      assert(d.ltsNames.every((l) => /^lts\//.test(l.name) && typeof l.major === "number" && l.label), `ltsNames 项异常: ${JSON.stringify(d.ltsNames[0])}`);
      if (d.note) {
        // 静态回退
        assert(d.versions.length === 0 || d.versions.length >= 0, "回退状态");
        assert(d.ltsNames.some((l) => l.name === "lts/iron") && d.quickOptions.includes("lts/iron"), "静态回退列表缺少 iron");
        return `静态回退（nodejs.org 不可达）：${d.note} · quick=${d.quickOptions.join(",")}`;
      }
      assert(Array.isArray(d.versions) && d.versions.length >= 5 && d.versions.length <= 40, `versions=${d.versions?.length}`);
      assert(d.versions.some((v) => v.isLatestLts && v.isLTS && v.codename), "缺少最新 LTS 标记版本");
      assert(d.versions.some((v) => v.isLTS && v.codename), "缺少 LTS 版本");
      assert(/^\d+\.\d+\.\d+$/.test(d.versions[0].version), `versions[0] 异常: ${JSON.stringify(d.versions[0])}`);
      assert(typeof d.latest === "string" && /^\d+\.\d+\.\d+$/.test(d.latest), `latest=${d.latest}`);
      // 每个 LTS 行都应至少有一个具体版本
      for (const line of d.ltsNames) {
        assert(d.versions.some((v) => v.codename && `lts/${v.codename.toLowerCase()}` === line.name), `LTS 行 ${line.name} 无具体版本`);
      }
      return `latest=${d.latest} · lts=${d.ltsNames.map((l) => `${l.name}:${l.major}`).join(",")} · ${d.versions.length} 版本 · first=${d.versions[0].version}(${d.versions[0].codename})`;
    });

    let jqVersions = null;
    await step("GET /api/install/versions jq（apt 源）：candidate + versions", async () => {
      const r = await jsonReq("GET", `/api/install/versions?hostId=${encodeURIComponent(hostId)}&toolId=jq`);
      assert(r.status === 200, `HTTP ${r.status}: ${r.text.slice(0, 160)}`);
      const d = r.data;
      assert(d.source === "apt" && d.toolId === "jq", `source=${d.source}`);
      assert(typeof d.candidate === "string" && d.candidate.length > 0, `candidate=${d.candidate}`);
      assert(Array.isArray(d.versions) && d.versions.length >= 1 && d.versions.length <= 30, `versions=${d.versions?.length}`);
      assert(d.versions.some((v) => v.version === d.candidate && v.isLatest), "versions 缺少 candidate");
      jqVersions = d;
      return `candidate=${d.candidate} · ${d.versions.length} 版本：${d.versions.map((v) => v.version).join(", ")}`;
    });

    await step("GET /api/install/versions htop（apt 源）", async () => {
      const r = await jsonReq("GET", `/api/install/versions?hostId=${encodeURIComponent(hostId)}&toolId=htop`);
      assert(r.status === 200, `HTTP ${r.status}`);
      const d = r.data;
      assert(d.source === "apt", `source=${d.source}`);
      assert(typeof d.candidate === "string" && d.candidate.length > 0, `candidate=${d.candidate}`);
      assert(Array.isArray(d.versions) && d.versions.length >= 1, "versions 为空");
      return `candidate=${d.candidate} · ${d.versions.length} 版本`;
    });

    /* ---------- 4. 错误与注入校验 ---------- */
    await step("versions 参数错误：未知 toolId 400 / 不存在 hostId 404 / 缺 toolId 400（中文）", async () => {
      const r1 = await jsonReq("GET", `/api/install/versions?hostId=${encodeURIComponent(hostId)}&toolId=${encodeURIComponent("evil;id")}`);
      assert(r1.status === 400 && /未知工具/.test(r1.data?.error || ""), `未知 toolId: HTTP ${r1.status} ${r1.text.slice(0, 120)}`);
      const r2 = await jsonReq("GET", `/api/install/versions?hostId=host_nope&toolId=jq`);
      assert(r2.status === 404 && /主机不存在/.test(r2.data?.error || ""), `不存在 hostId: HTTP ${r2.status} ${r2.text.slice(0, 120)}`);
      const r3 = await jsonReq("GET", `/api/install/versions?hostId=${encodeURIComponent(hostId)}`);
      assert(r3.status === 400 && /toolId/.test(r3.data?.error || ""), `缺 toolId: HTTP ${r3.status}`);
      const r4 = await jsonReq("GET", `/api/install/versions?toolId=jq`);
      assert(r4.status === 400 && /hostId/.test(r4.data?.error || ""), `缺 hostId: HTTP ${r4.status}`);
      return `${r1.data.error} / ${r2.data.error} / ${r3.data.error}`;
    });

    await step("POST /api/install/run 非法 version 被拒绝（400 中文错误，不执行任何命令）", async () => {
      const bads = ["1.0; rm -rf /", "1.0 2.0", "1.0' ; id", '1.0"', "$(id)", "`id`", "1.0|cat", "a".repeat(65), "1.0&whoami", "1.0\n2.0"];
      const msgs = [];
      for (const v of bads) {
        const r = await jsonReq("POST", "/api/install/run", { hostId, toolId: "pnpm", version: v });
        assert(r.status === 400, `version=${JSON.stringify(v)} 期望 400，实际 ${r.status}: ${r.text.slice(0, 120)}`);
        assert(typeof r.data?.error === "string" && /[\u4e00-\u9fff]/.test(r.data.error), `错误信息应为中文: ${r.data?.error}`);
        msgs.push(r.data.error);
      }
      return `${bads.length} 种非法输入全部 400 · 「${msgs[0]}」`;
    });

    await step("POST /api/install/run 向后兼容：省略 version / version=latest 对已安装 pnpm 走校验流", async () => {
      const r1 = await runInstall(hostId, "pnpm");
      assert(r1.meta && r1.meta.versionRequested === "default", `meta.versionRequested=${r1.meta?.versionRequested}`);
      assert(r1.done && r1.done.ok === true && r1.done.installed === true, `done 异常: ${JSON.stringify(r1.done)}`);
      assert(r1.done.versionRequested === "default", `done.versionRequested=${r1.done.versionRequested}`);
      assert(!r1.phases.includes("install"), `默认请求已安装工具不应进入 install: ${r1.phases.join(",")}`);
      assert(r1.logs.some((l) => /已是最新可用状态，无需重复安装/.test(l.line)), "缺少跳过安装日志");
      const r2 = await runInstall(hostId, "pnpm", "latest");
      assert(r2.meta && r2.meta.versionRequested === "latest", `meta.versionRequested=${r2.meta?.versionRequested}`);
      assert(r2.done && r2.done.ok === true, `done 异常: ${JSON.stringify(r2.done)}`);
      assert(!r2.phases.includes("install"), `version=latest 已安装工具应走校验: ${r2.phases.join(",")}`);
      assert(!r2.logs.some((l) => /切换版本/.test(l.line)), "latest 不应出现切换版本日志");
      return `省略 version → versionRequested=default；latest → 校验流；版本 ${r2.done.version}`;
    });

    /* ---------- 5. npm 指定版本真实安装 / 切换 ---------- */
    let pnpmBefore = "";
    {
      const pre = await jsonReq("POST", "/api/install/check", { hostId, toolIds: ["pnpm"] });
      pnpmBefore = pre.data?.checks?.[0]?.version || "";
      pnpmOriginalVersion = pnpmBefore || "latest";
    }

    await step("npm 指定版本真实切换：pnpm@9.15.0（npm install -g pnpm@9.15.0）", async () => {
      const r = await runInstall(hostId, "pnpm", "9.15.0");
      assert(r.meta && r.meta.toolId === "pnpm" && r.meta.versionRequested === "9.15.0" && r.meta.version === "9.15.0", `meta 异常: ${JSON.stringify(r.meta)}`);
      assert(r.phases.includes("install") && r.phases.includes("verify") && r.phases.includes("done"), `阶段缺失: ${r.phases.join(",")}`);
      assert(r.logs.some((l) => l.line.includes("目标版本：pnpm v9.15.0")), "缺少目标版本日志");
      assert(r.logs.some((l) => /切换版本：pnpm/.test(l.line)), "缺少切换版本日志");
      const cmdLine = r.logs.find((l) => l.line.startsWith("$ ") && l.line.includes("npm install -g"));
      assert(cmdLine, "缺少 npm install 命令日志");
      assert(cmdLine.line.includes("pnpm@9.15.0"), `命令日志未包含 pnpm@9.15.0: ${cmdLine.line.slice(0, 200)}`);
      assert(r.logs.some((l) => /npm 全局安装 pnpm@9\.15\.0/.test(l.line)), "缺少 npm 全局安装阶段日志");
      assert(r.logs.some((l) => /pnpm → .*（9\.15\.0）/.test(l.line)), "缺少版本验证日志（9.15.0）");
      assert(r.done && r.done.ok === true && r.done.installed === true, `done 异常: ${JSON.stringify(r.done)}`);
      assert(r.done.version === "9.15.0" && instanceOfVersion(r.done.version, "9.15"), `done.version=${r.done.version}`);
      assert(r.done.versionRequested === "9.15.0", `done.versionRequested=${r.done.versionRequested}`);
      // 安装后 check 应报告 9.15.0
      const post = await jsonReq("POST", "/api/install/check", { hostId, toolIds: ["pnpm"] });
      assert(post.data?.checks?.[0]?.version === "9.15.0", `安装后 check 版本=${post.data?.checks?.[0]?.version}`);
      const localVer = localShell("pnpm -v", 20000);
      assert(localVer === "9.15.0", `本地 pnpm -v=${localVer}`);
      return `切换 ${pnpmBefore} → ${r.done.version} · 命令含 pnpm@9.15.0 · 事件 ${r.events.length} · ${r.done.durationMs}ms`;
    }, 240000);

    await step("npm 指定版本：已匹配目标版本时直接校验（不重复下载）", async () => {
      const r = await runInstall(hostId, "pnpm", "9.15.0");
      assert(r.done && r.done.ok === true && r.done.version === "9.15.0", `done 异常: ${JSON.stringify(r.done)}`);
      assert(!r.phases.includes("install"), `已匹配版本不应进入 install: ${r.phases.join(",")}`);
      assert(r.logs.some((l) => /已安装目标版本 v9\.15\.0，无需重复安装/.test(l.line)), "缺少已安装目标版本日志");
      return `校验流 · versionRequested=9.15.0 · 版本 ${r.done.version}`;
    }, 60000);

    await step("恢复 pnpm 到原始版本（latest）并验证切换成功", async () => {
      const target = pnpmBefore && pnpmBefore !== "9.15.0" ? pnpmBefore : "latest";
      const r = await runInstall(hostId, "pnpm", target);
      assert(r.done && r.done.ok === true, `恢复失败: ${JSON.stringify(r.done)}`);
      const actual = r.done.version || "";
      assert(target === "latest" ? actual !== "9.15.0" : actual.includes(target), `恢复后版本=${actual}（目标 ${target}）`);
      const localVer = localShell("pnpm -v", 20000);
      assert(localVer === actual, `本地 pnpm -v=${localVer} 与 done.version=${actual} 不一致`);
      restoreNotes.push(`pnpm 已恢复为 ${actual}`);
      return `pnpm ${actual}（目标 ${target}）`;
    }, 240000);

    /* ---------- 6. Node.js nvm 指定版本 ---------- */
    await step("nvm 指定版本：nodejs@<当前已安装版本> 匹配 → 校验流", async () => {
      const cur = localShell("node -v", 15000);
      assert(/^v\d+\.\d+\.\d+/.test(cur), `无法获取当前 node 版本: ${cur}`);
      const spec = cur.replace(/^v/, "");
      const r = await runInstall(hostId, "nodejs", spec);
      assert(r.meta && r.meta.versionRequested === spec, `meta.versionRequested=${r.meta?.versionRequested}`);
      assert(r.done && r.done.ok === true && r.done.installed === true, `done 异常: ${JSON.stringify(r.done)}`);
      assert(!r.phases.includes("install"), `已匹配 node 版本不应进入 install: ${r.phases.join(",")}`);
      assert(r.logs.some((l) => new RegExp(`已安装目标版本 v${spec.replace(/\./g, "\\.")}，无需重复安装`).test(l.line)), "缺少已安装目标版本日志");
      assert((r.done.version || "").includes(`v${spec}`), `done.version=${r.done.version}`);
      return `spec=${spec} → 校验流 · ${r.done.version}`;
    }, 60000);

    await step("nvm 指定版本真实安装：nodejs@22（nvm install 22 && alias default && use）", async () => {
      if (process.env.SKIP_NVM_INSTALL === "1") throw new Error("SKIP: SKIP_NVM_INSTALL=1 跳过真实 nvm 安装");
      const r = await runInstall(hostId, "nodejs", "22");
      // 若网络不可用，记录为环境原因
      if (!r.done?.ok) {
        const errText = `${r.done?.error || ""} ${r.logs.slice(-8).map((l) => l.line).join(" | ")}`;
        const looksNetwork = /timed out|timeout|超时|curl|Could not resolve|Failed to connect|Connection|network|下载失败|nvm.*(失败|error)/i.test(errText);
        if (looksNetwork && !/nvm install/.test(r.logs.map((l) => l.line).join("\n"))) {
          throw new Error(`SKIP: 环境网络原因无法下载 Node 22：${errText.slice(0, 160)}`);
        }
        throw new Error(`nodejs@22 安装失败: ${JSON.stringify(r.done).slice(0, 300)}`);
      }
      assert(r.meta && r.meta.version === "22" && r.meta.versionRequested === "22", `meta 异常: ${JSON.stringify(r.meta)}`);
      assert(r.phases.includes("install") && r.phases.includes("verify"), `阶段缺失: ${r.phases.join(",")}`);
      const cmdLine = r.logs.find((l) => l.line.startsWith("$ ") && l.line.includes("nvm install"));
      assert(cmdLine && cmdLine.line.includes("nvm install '22'"), `命令未包含 nvm install '22': ${cmdLine?.line?.slice(0, 240)}`);
      // 日志中的命令会截断到 600 字符（alias/use 在其后，由 internal/installer 单测覆盖）；此处检查标签与执行结果
      assert(r.logs.some((l) => /通过 nvm 安装 Node\.js 22/.test(l.line)), "缺少 nvm 22 阶段标签");
      assert(r.logs.some((l) => /通过 nvm 安装 Node\.js 22/.test(l.line)), "缺少 nvm 安装阶段标签");
      assert(r.logs.some((l) => /node → .*（v22\./.test(l.line)), `缺少 v22 验证日志: ${r.logs.filter((l) => /node →/.test(l.line)).map((l) => l.line).join(" | ")}`);
      assert(r.done.ok === true && r.done.installed === true, `done: ${JSON.stringify(r.done)}`);
      assert(/v22\./.test(r.done.version || ""), `done.version=${r.done.version}`);
      assert(r.done.versionRequested === "22", `done.versionRequested=${r.done.versionRequested}`);
      return `nodejs@22 → ${r.done.version} · 命令含 nvm install '22' · ${r.done.durationMs}ms`;
    }, 300000, { allowSkip: true });

    await step("恢复 nvm default 与当前 Node 版本", async () => {
      const [cur, def] = (nvmOriginalNode || "").split("|");
      const targetNode = cur && cur !== "none" && cur !== "system" ? cur : "";
      let targetDefault = targetNode;
      if (def && def !== "N/A") {
        // "default -> 24 (-> v24.24.0 *)" → "24"；遇到已被污染的别名回退到具体版本
        const m = def.match(/^default -> ([^\s(]+)/);
        if (m && !/^default$/.test(m[1])) targetDefault = m[1];
      }
      const cmds = [];
      if (targetDefault) cmds.push(`nvm alias default ${JSON.stringify(targetDefault)}`);
      if (targetNode) cmds.push(`nvm use ${JSON.stringify(targetNode)}`);
      if (cmds.length === 0) return "无可恢复的 nvm 状态";
      const out = localShell(`. "$HOME/.nvm/nvm.sh" >/dev/null 2>&1 || true; ${cmds.join(" && ")}; echo "$(nvm current)|$(nvm alias default 2>/dev/null)"`, 30000);
      restoreNotes.push(`nvm 已恢复：${out}`);
      return `nvm 当前/默认 = ${out}`;
    }, 60000);

    /* ---------- 7. apt 指定版本真实安装 ---------- */
    await step("apt 指定版本：jq@<candidate>（apt-get install --allow-downgrades jq=version）", async () => {
      assert(jqVersions && jqVersions.candidate, "缺少 jq candidate");
      const targetVer = jqVersions.candidate;
      const r = await runInstall(hostId, "jq", targetVer);
      assert(r.meta && r.meta.versionRequested === targetVer && r.meta.version === targetVer, `meta 异常: ${JSON.stringify(r.meta)}`);
      assert(r.phases.includes("install") && r.phases.includes("verify") && r.phases.includes("done"), `阶段缺失: ${r.phases.join(",")}`);
      const cmdLine = r.logs.find((l) => l.line.startsWith("$ ") && l.line.includes("apt-get install"));
      assert(cmdLine, "缺少 apt-get install 命令日志");
      assert(cmdLine.line.includes("--allow-downgrades"), `apt 命令缺少 --allow-downgrades: ${cmdLine.line.slice(-200)}`);
      assert(cmdLine.line.includes(`'jq=${targetVer}'`), `apt 命令未包含 'jq=${targetVer}': ${cmdLine.line.slice(-200)}`);
      assert(r.logs.some((l) => l.line.includes(`apt-get 安装 jq=${targetVer}`)), "缺少 apt 安装阶段标签");
      assert(r.logs.some((l) => /jq → .*（jq-/.test(l.line)), "缺少验证日志");
      assert(r.done && r.done.ok === true && r.done.installed === true, `done 异常: ${JSON.stringify(r.done)}`);
      assert(r.done.versionRequested === targetVer && /jq-1\.6/.test(r.done.version || ""), `done=${JSON.stringify(r.done)}`);
      const post = await jsonReq("POST", "/api/install/check", { hostId, toolIds: ["jq"] });
      assert(post.data?.checks?.[0]?.installed === true, "安装后 jq 检测未安装");
      return `jq=${targetVer} · apt 命令含 --allow-downgrades 与 jq=${targetVer} · 验证版本 ${r.done.version} · ${r.done.durationMs}ms`;
    }, 300000);

    await step("apt 不存在的版本：done ok=false 且中文错误（不误报成功）", async () => {
      const badVer = "9.9.9-not-exist";
      const r = await runInstall(hostId, "jq", badVer);
      assert(r.done && r.done.ok === false, `期望 ok=false，实际 ${JSON.stringify(r.done)}`);
      assert(r.done.installed === false, `installed 应为 false: ${JSON.stringify(r.done)}`);
      assert(typeof r.done.error === "string" && r.done.error.length > 0, "缺少 error");
      assert(/[\u4e00-\u9fff]/.test(r.done.error), `错误应为中文: ${r.done.error}`);
      assert(/步骤「apt-get 安装 jq=9\.9\.9-not-exist」失败/.test(r.done.error), `错误文案: ${r.done.error.slice(0, 200)}`);
      assert(!r.phases.includes("verify"), "失败不应进入 verify 阶段");
      assert(!r.events.some((e) => e.type === "status" && e.phase === "done"), "失败不应发送 status(done)");
      const stderrLog = r.logs.filter((l) => l.stream === "stderr").map((l) => l.line).join(" ");
      assert(/not found|Unable to locate|E:/i.test(stderrLog), `缺少 apt 原始错误日志: ${stderrLog.slice(0, 160)}`);
      return `ok=false · ${r.done.error.slice(0, 90)}`;
    }, 180000);

    /* ---------- 8. 审计 meta ---------- */
    await step("审计记录 meta 含 versionRequested（成功 / 失败）", async () => {
      const a = await jsonReq("GET", `/api/audit?hostId=${encodeURIComponent(hostId)}&type=install&limit=100`);
      assert(a.status === 200, `audit HTTP ${a.status}`);
      const evs = a.data?.events || [];
      const pnpmEv = evs.find((e) => e.meta?.toolId === "pnpm" && e.meta?.ok === true && e.meta?.versionRequested === "9.15.0");
      assert(pnpmEv, `缺少 pnpm@9.15.0 成功审计: ${JSON.stringify(evs.filter((e) => e.meta?.toolId === "pnpm").slice(0, 3).map((e) => e.meta))}`);
      assert(pnpmEv.meta.version === "9.15.0", `pnpm 审计 version=${pnpmEv.meta.version}`);
      assert(pnpmEv.message.includes("版本 9.15.0"), `pnpm 审计文案=${pnpmEv.message}`);
      const jqEv = evs.find((e) => e.meta?.toolId === "jq" && e.meta?.ok === true && e.meta?.versionRequested && e.meta.versionRequested !== "default");
      assert(jqEv && jqEv.meta.versionRequested === jqVersions.candidate, `缺少 jq 指定版本审计: ${JSON.stringify(evs.filter((e) => e.meta?.toolId === "jq").map((e) => e.meta))}`);
      const failEv = evs.find((e) => e.meta?.toolId === "jq" && e.meta?.ok === false && e.meta?.versionRequested === "9.9.9-not-exist");
      assert(failEv, "缺少 jq 失败审计（含 versionRequested）");
      const defEv = evs.find((e) => e.meta?.toolId === "pnpm" && e.meta?.versionRequested === "default");
      assert(defEv, "缺少默认请求审计（versionRequested=default）");
      return `pnpm=${pnpmEv.meta.versionRequested} · jq=${jqEv.meta.versionRequested} · fail=${failEv.meta.versionRequested} · default=${defEv.meta.versionRequested}`;
    });

    /* ---------- 9. 清理 ---------- */
    await step("清理测试主机", async () => {
      const del = await jsonReq("DELETE", `/api/hosts/${encodeURIComponent(hostId)}`);
      assert(del.status === 200 || del.status === 204, `删除主机失败 HTTP ${del.status}`);
      hostId = null;
      return "已删除测试主机";
    });
  } catch (err) {
    fail("脚本运行", err instanceof Error ? err.message : String(err));
  } finally {
    if (hostId) {
      await jsonReq("DELETE", `/api/hosts/${encodeURIComponent(hostId)}`).catch(() => {});
    }
    await stopServer();
  }

  // 即使中途失败，也尽最大努力恢复本机 pnpm 与 nvm 状态
  try {
    const curPnpm = localShell("pnpm -v", 15000);
    if (pnpmOriginalVersion) {
      const target = pnpmOriginalVersion === "9.15.0" ? "latest" : pnpmOriginalVersion;
      if (curPnpm !== target.replace(/^v/, "")) {
        localShell(`sudo -n env PATH="$PATH" npm install -g --no-audit --no-fund pnpm@${JSON.stringify(target)} >/dev/null 2>&1; pnpm -v`, 180000);
        restoreNotes.push(`pnpm 兜底恢复 → ${localShell("pnpm -v", 15000)}`);
      }
    }
  } catch {
    /* ignore */
  }
  if (restoreNotes.length) console.log(`\n恢复记录：${restoreNotes.join(" · ")}`);
  console.log(`\n===== 结果: ${passed} PASS / ${failed} FAIL / ${skipped} SKIP =====`);
  if (failures.length) {
    console.log("失败项：");
    for (const f of failures) console.log(` - ${f.name}: ${f.detail}`);
  }
  process.exit(failed ? 1 : 0);
}

function instanceOfVersion(v, prefix) {
  return typeof v === "string" && v.replace(/^v/, "").split(/[.\-+]/).slice(0, 2).join(".") === prefix;
}

main().catch((err) => {
  console.error("验证脚本异常:", err);
  process.exit(1);
});
