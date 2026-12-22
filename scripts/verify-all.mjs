#!/usr/bin/env node
/**
 * NEBULA Console (Go) — 总集成验证入口（自动发现 scripts/verify-*.mjs）
 *
 * 自动发现 scripts/ 目录下所有 `verify-*.mjs`（排除本脚本自身），按类别顺序执行并汇总每个脚本的
 * PASS / FAIL / SKIP。新增验证脚本无需修改本文件：放入 `scripts/verify-<key>.mjs` 即可被调度。
 *
 * 约定与分类：
 *   - 后端脚本（默认）：脚本自己构建/启动/停止服务，使用独立端口与临时 DATA_DIR。
 *   - server 模式（已知：files / install / web）：由本脚本在对应端口启动共享 Go 二进制服务
 *     （/tmp/nebula-all），通过 BASE_URL 与 --base-url 传入，结束后停止并清理。
 *   - ui 类（文件名以 `-ui.mjs` 结尾，及 ui-verify.mjs）：Playwright 浏览器验收，需要 Chromium；
 *     `--quick` 时跳过。
 *   - desktop 类（verify-desktop.mjs）：三平台交叉编译 + 安装包校验，`--quick` 时跳过。
 *
 * 用法：
 *   node scripts/verify-all.mjs                       # 运行全部发现的脚本
 *   node scripts/verify-all.mjs --only=core,terminal  # 只运行指定模块（逗号分隔，key = 文件名去掉 verify- 前缀与 .mjs）
 *   node scripts/verify-all.mjs --skip=desktop,ui     # 跳过指定模块/类别
 *   node scripts/verify-all.mjs --quick               # 快速模式：跳过 ui 与 desktop 类
 *   node scripts/verify-all.mjs --no-build            # 跳过共享 go build 与 web build（复用 /tmp/nebula-all 与 dist/web）
 *   node scripts/verify-all.mjs --keep-data           # 保留临时数据目录（排查用）
 *   node scripts/verify-all.mjs --timeout=600         # 单个模块超时秒数覆盖（默认按模块 120–1200）
 *   node scripts/verify-all.mjs --binary=/path/to/nebula   # 为需外部服务的模块指定已构建二进制
 *   node scripts/verify-all.mjs --list                # 列出发现的模块（key / 类别 / 端口 / 超时）后退出
 *   node scripts/verify-all.mjs --quiet               # 仅输出汇总
 *
 * 行为：
 *   - 每个模块独立端口与独立 DATA_DIR，顺序执行，互不抢端口。
 *   - 实时输出子脚本日志（前缀 [模块名]），按行统计 PASS/FAIL，并以子进程退出码为准；
 *     同时强制：子进程超时（SIGTERM → 5s 后 SIGKILL）记 FAIL；清理其残留进程。
 *   - 子进程环境统一注入 NEBULA_AUTH_DISABLED=1（若未来基线默认开启登录鉴权，旧回归脚本仍可免登录；
 *     鉴权专属脚本 verify-auth* 会自行删除该变量）。
 *   - 报告写入 /tmp/nebula-verify-all-report.json（同时更新 /tmp/nebula-verify-all-latest.json）。
 *   - 最终汇总表 + 「结果: PASS / FAIL」；任意模块 FAIL 时退出码 1。
 *
 * 退出码：0 = 全部 PASS 或 SKIP；1 = 有 FAIL；2 = 参数错误。
 */
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const SCRIPTS_DIR = path.join(ROOT, "scripts");

/* ------------------------------ 参数 ------------------------------ */
const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const opt = (name, def = "") => {
  const i = args.indexOf(name);
  if (i >= 0 && i + 1 < args.length) return args[i + 1];
  const eq = args.find((a) => a.startsWith(`${name}=`));
  return eq ? eq.slice(name.length + 1) : def;
};

const NO_BUILD = flag("--no-build");
const KEEP_DATA = flag("--keep-data");
const QUICK = flag("--quick");
const LIST_ONLY = flag("--list");
const QUIET = flag("--quiet");
const ONLY = (opt("--only", "") || "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
const SKIP = (opt("--skip", "") || "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
const TIMEOUT_OVERRIDE = Number(opt("--timeout", "0")) || 0;
const BIN_OVERRIDE = opt("--binary", "");

/* ------------------------------ 元数据 ------------------------------ */
// 已知脚本的附加元数据。未列出的 verify-*.mjs 会被自动发现并默认按 self 模式运行。
//   mode: "self"  = 脚本自己构建/启动/停止服务
//         "server" = 需本脚本预先启动 BASE_URL 指向的服务（独立端口）
//   category: backend | ui | desktop
//   args: 固定附加参数（可选）
//   timeoutSec: 默认超时秒数
const KNOWN = {
  core: { mode: "self", timeoutSec: 240, reuseShared: true },
  terminal: { mode: "self", timeoutSec: 240 },
  files: { mode: "server", port: 3198, timeoutSec: 300 },
  install: { mode: "server", port: 3197, timeoutSec: 900 },
  forward: { mode: "self", timeoutSec: 300, needsBin: "/tmp/nebula-all" },
  batch: { mode: "self", timeoutSec: 300 },
  storage: { mode: "self", timeoutSec: 600 },
  settings: { mode: "self", timeoutSec: 180 },
  "install-versions": { mode: "self", timeoutSec: 900 },
  plugins: { mode: "self", timeoutSec: 360 },
  nginx: { mode: "self", timeoutSec: 600 },
  web: { mode: "server", port: 3193, timeoutSec: 300, needsWeb: true },
  auth: { mode: "self", timeoutSec: 300 },
  security: { mode: "self", timeoutSec: 300 },
  stability: { mode: "self", timeoutSec: 300 },
  ux: { mode: "self", timeoutSec: 300 },
  wenyu: { mode: "self", timeoutSec: 480 },
  "wenyu-data": { mode: "self", timeoutSec: 420 },
  "wenyu-runtime": { mode: "self", timeoutSec: 420 },
  "wenyu-security": { mode: "self", timeoutSec: 420 },
  "wenyu-ui": { mode: "self", timeoutSec: 720 },
  shield: { mode: "self", timeoutSec: 420 },
  "shield-ui": { mode: "self", timeoutSec: 720 },
  "shield-install": { mode: "self", timeoutSec: 240 },
  deploy: { mode: "self", timeoutSec: 480 },
  "deploy-cli": { mode: "self", timeoutSec: 600 },
  "deploy-e2e": { mode: "self", timeoutSec: 480 },
  "deploy-db": { mode: "self", timeoutSec: 600 },
  "deploy-migrate": { mode: "self", timeoutSec: 720 },
  "deploy-upload": { mode: "self", timeoutSec: 720 },
  "deploy-proxy": { mode: "self", timeoutSec: 720 },
  "deploy-ui": { mode: "self", timeoutSec: 720 },
  "deploy-docker": { mode: "self", timeoutSec: 720 },
  "deploy-realtime": { mode: "self", timeoutSec: 480 },
  "deploy-ops": { mode: "self", timeoutSec: 480 },
  "deploy-ui-v1": { mode: "self", timeoutSec: 900 },
  "deploy-cli-v1": { mode: "self", timeoutSec: 1200 },
  "deploy-v1": { mode: "self", timeoutSec: 600 },
  desktop: { category: "desktop", timeoutSec: 1200 },
};

// 非 verify-*.mjs 的额外验证脚本（ui-verify.mjs）
const EXTRA_SCRIPTS = ["scripts/ui-verify.mjs"];

// 执行顺序（已知 key 优先；其余按字母序追加）
const ORDER = [
  "core",
  "terminal",
  "files",
  "settings",
  "batch",
  "forward",
  "storage",
  "install",
  "install-versions",
  "plugins",
  "nginx",
  "auth",
  "security",
  "stability",
  "ux",
  "wenyu",
  "wenyu-data",
  "wenyu-runtime",
  "wenyu-security",
  "wenyu-ui",
  "shield",
  "shield-install",
  "shield-ui",
  "deploy",
  "deploy-cli",
  "deploy-e2e",
  "deploy-db",
  "deploy-migrate",
  "deploy-upload",
  "deploy-proxy",
  "deploy-ui",
  "deploy-docker",
  "deploy-realtime",
  "deploy-ops",
  "deploy-ui-v1",
  "deploy-cli-v1",
  "deploy-v1",
  "web",
  "ui-verify",
  "desktop",
];

function discoverSuites() {
  const found = [];
  const files = fs.existsSync(SCRIPTS_DIR) ? fs.readdirSync(SCRIPTS_DIR).sort() : [];
  for (const file of files) {
    if (!/^verify-.*\.mjs$/.test(file)) continue;
    if (file === "verify-all.mjs") continue;
    const key = file.replace(/^verify-/, "").replace(/\.mjs$/, "");
    found.push({ key, script: `scripts/${file}` });
  }
  for (const rel of EXTRA_SCRIPTS) {
    if (!fs.existsSync(path.join(ROOT, rel))) continue;
    const base = path.basename(rel, ".mjs");
    if (found.some((f) => f.key === base)) continue;
    found.push({ key: base, script: rel });
  }
  const suites = found.map(({ key, script }) => {
    const meta = KNOWN[key] || {};
    let category = meta.category || (/-ui$/.test(key) || key === "ui-verify" ? "ui" : "backend");
    let mode = meta.mode || "self";
    let port = meta.port || 0;
    // 启发式：未知脚本若只读取 process.env.BASE_URL 且不 spawn 子进程，按 server 模式处理
    if (!meta.mode && category === "backend") {
      try {
        const src = fs.readFileSync(path.join(ROOT, script), "utf8");
        if (src.includes("process.env.BASE_URL") && !src.includes("spawn(") && !src.includes("spawnSync(")) {
          mode = "server";
          const m = src.match(/127\.0\.0\.1:(31\d\d)/);
          port = m ? Number(m[1]) : 3190;
        }
      } catch {
        /* ignore */
      }
    }
    return {
      key,
      script,
      category,
      mode,
      port,
      timeoutSec: meta.timeoutSec || (category === "ui" ? 600 : category === "desktop" ? 1200 : 420),
      needsBin: meta.needsBin || "",
      needsWeb: Boolean(meta.needsWeb),
      reuseShared: Boolean(meta.reuseShared),
      args: meta.args || [],
    };
  });
  const rank = (k) => {
    const i = ORDER.indexOf(k);
    return i < 0 ? ORDER.length : i;
  };
  suites.sort((a, b) => rank(a.key) - rank(b.key) || a.key.localeCompare(b.key));
  return suites;
}

const ALL_SUITES = discoverSuites();
const ALL_KEYS = new Set(ALL_SUITES.map((s) => s.key));
const ALL_CATS = new Set(ALL_SUITES.map((s) => s.category));
const CATEGORY_ALIASES = { ui: "ui", desktop: "desktop", backend: "backend", core: "core" };

if (ONLY.length) {
  const unknown = ONLY.filter((k) => !ALL_KEYS.has(k) && !ALL_CATS.has(k) && !CATEGORY_ALIASES[k]);
  if (unknown.length) {
    console.error(`未知模块：${unknown.join(", ")}（已发现：${[...ALL_KEYS].join(", ")}；类别：ui, desktop, backend）`);
    process.exit(2);
  }
}
if (SKIP.length) {
  const unknown = SKIP.filter((k) => !ALL_KEYS.has(k) && !ALL_CATS.has(k));
  if (unknown.length) {
    console.error(`--skip 包含未知模块：${unknown.join(", ")}（已发现：${[...ALL_KEYS].join(", ")}）`);
    process.exit(2);
  }
}

let selected = ALL_SUITES.filter((s) => {
  if (ONLY.length) {
    const ok = ONLY.some((k) => s.key === k || s.category === k);
    if (!ok) return false;
  }
  if (QUICK && (s.category === "ui" || s.category === "desktop")) return false;
  if (SKIP.length) {
    if (SKIP.some((k) => s.key === k || s.category === k)) return false;
  }
  return true;
});

if (LIST_ONLY) {
  console.log("发现的验证模块：");
  for (const s of ALL_SUITES) {
    const mark = selected.includes(s) ? "*" : " ";
    console.log(` ${mark} ${s.key.padEnd(18)} ${s.category.padEnd(8)} mode=${s.mode.padEnd(6)} port=${(s.port || "-").toString().padEnd(5)} timeout=${s.timeoutSec}s  ${s.script}`);
  }
  process.exit(0);
}

/* ------------------------------ 输出/解析工具 ------------------------------ */
const ANSI_RE = /\x1b\[[0-9;]*[A-Za-z]/g;
const stripAnsi = (s) => String(s).replace(ANSI_RE, "");
const PASS_LINE = /^(?:[✔✓✅]\s*PASS\b|[✔✓✅]\s+\S|PASS(?!:)\s)/;
const FAIL_LINE = /^(?:[✘✗❌]\s*FAIL\b|[✘✗❌]\s+\S|FAIL(?!:)\s)/;
const FAIL_DETAIL_LINE = /^(?:[-•]\s+\S|FAILED:\s|FAIL:\s)/;
const SUMMARY_LINE = /(结果\s*[:：]|摘要\s*[:：]|Summary\s*:|通过\s+\d+\s*\/\s*\d+|====\s*结果|==\s*摘要|passed\b.*failed|总计\s*\d+)/i;

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function httpJson(url, timeoutMs = 1500) {
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    /* ignore */
  }
  return { status: res.status, data };
}

/* ------------------------------ 共享二进制 / 前端 / 外部服务 ------------------------------ */
const ALL_BIN = BIN_OVERRIDE || "/tmp/nebula-all";
const ALL_CWD = "/tmp/nebula-all-cwd";
let sharedBinReady = false;
let sharedBinError = "";

const needsShared = () =>
  selected.some((s) => s.mode === "server") || selected.some((s) => s.needsBin) || selected.some((s) => s.reuseShared);

function resolveWebDir() {
  const dist = path.join(ROOT, "dist", "web");
  if (fs.existsSync(path.join(dist, "index.html"))) return dist;
  return "";
}

function ensureWebBuild() {
  if (NO_BUILD) {
    const emb = path.join(ROOT, "cmd", "nebula", "webui_dist", "index.html");
    if (resolveWebDir() || fs.existsSync(emb)) return true;
    console.log("    [web] --no-build 且未找到 dist/web 或 cmd/nebula/webui_dist/index.html");
    return false;
  }
  if (!fs.existsSync(path.join(ROOT, "node_modules"))) {
    console.log("    [web] 未安装 node_modules，跳过 npm run build:web（使用已有/内嵌前端）");
    return Boolean(resolveWebDir() || fs.existsSync(path.join(ROOT, "cmd", "nebula", "webui_dist", "index.html")));
  }
  if (!selected.some((s) => s.needsWeb || s.reuseShared || s.mode === "server" || s.key === "core")) {
    return Boolean(resolveWebDir() || fs.existsSync(path.join(ROOT, "cmd", "nebula", "webui_dist", "index.html")));
  }
  console.log("==> npm run build:web（构建前端并同步到 go:embed 目录）");
  const r = spawnSync("npm", ["run", "build:web"], { cwd: ROOT, encoding: "utf8", timeout: 300000 });
  if (r.status !== 0) {
    const tail = (r.stderr || r.stdout || "").trim().split("\n").slice(-6).join(" | ");
    console.log(`    前端构建失败（继续使用已有/内嵌前端）：${tail}`);
    return Boolean(resolveWebDir() || fs.existsSync(path.join(ROOT, "cmd", "nebula", "webui_dist", "index.html")));
  }
  console.log("    前端构建完成");
  return true;
}

function ensureSharedBinary() {
  if (sharedBinReady || sharedBinError) return sharedBinReady;
  if (!needsShared()) {
    sharedBinReady = true;
    return true;
  }
  const webOk = ensureWebBuild();
  if (BIN_OVERRIDE) {
    if (fs.existsSync(ALL_BIN)) {
      sharedBinReady = true;
      return true;
    }
    sharedBinError = `--binary 指定的文件不存在：${ALL_BIN}`;
    return false;
  }
  if (NO_BUILD && fs.existsSync(ALL_BIN)) {
    sharedBinReady = true;
    return true;
  }
  console.log(`==> go build -o ${ALL_BIN} ./cmd/nebula`);
  const r = spawnSync("go", ["build", "-o", ALL_BIN, "./cmd/nebula"], { cwd: ROOT, encoding: "utf8", timeout: 300000 });
  if (r.status !== 0) {
    sharedBinError = `go build 失败：${(r.stderr || r.stdout || "").trim().split("\n").slice(0, 4).join(" | ")}`;
    console.log(`    ${sharedBinError}`);
    return false;
  }
  sharedBinReady = true;
  console.log(`    ${(fs.statSync(ALL_BIN).size / 1048576).toFixed(1)} MB${webOk ? "" : "（前端未就绪）"}`);
  return true;
}

/* 给子脚本的通用环境：注入鉴权兼容开关与前端目录 */
function childEnv(extra = {}) {
  const env = { ...process.env, NEBULA_AUTH_DISABLED: "1", ...extra };
  const webDir = resolveWebDir();
  if (webDir && !env.NEBULA_WEB_DIR) env.NEBULA_WEB_DIR = webDir;
  return env;
}

let activeServer = null;
let activeLogPath = "";
let activeDataDir = "";

async function startServerFor(suite) {
  const dataDir = `/tmp/nebula-all-${suite.key}-data`;
  const logPath = `/tmp/nebula-all-${suite.key}.log`;
  activeDataDir = dataDir;
  activeLogPath = logPath;
  fs.rmSync(dataDir, { recursive: true, force: true });
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(ALL_CWD, { recursive: true });
  fs.rmSync(logPath, { force: true });
  const out = fs.openSync(logPath, "a");
  const env = childEnv({
    DATA_DIR: dataDir,
    PORT: String(suite.port),
    HOST: "127.0.0.1",
    // 回归脚本默认关闭登录鉴权（鉴权专用验证见 verify-auth.mjs / verify-auth-ui.mjs）
    NEBULA_AUTH_DISABLED: "1",
    CONSOLE_ENCRYPTION_KEY: crypto.randomBytes(32).toString("hex"),
  });
  delete env.BASE_URL;
  // 独立 cwd，避免读取仓库根目录 .env.local
  const proc = spawn(ALL_BIN, [], { cwd: ALL_CWD, env, stdio: ["ignore", out, out] });
  const rec = { proc, exited: false, code: null };
  proc.once("exit", (code) => {
    rec.exited = true;
    rec.code = code;
  });
  activeServer = rec;
  const base = `http://127.0.0.1:${suite.port}`;
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    if (rec.exited) {
      let tail = "";
      try {
        tail = fs.readFileSync(logPath, "utf8").slice(-600);
      } catch {
        /* ignore */
      }
      throw new Error(`服务进程提前退出 (code=${rec.code})：${tail}`);
    }
    try {
      const r = await httpJson(`${base}/api/health`);
      if (r.status === 200 && r.data?.ok) return base;
    } catch {
      /* retry */
    }
    await sleep(150);
  }
  throw new Error(`等待 ${base}/api/health 超时`);
}

async function stopServerFor() {
  const rec = activeServer;
  activeServer = null;
  if (!rec || rec.exited) {
    cleanupServerData();
    return;
  }
  await new Promise((resolve) => {
    const t = setTimeout(() => {
      try {
        rec.proc.kill("SIGKILL");
      } catch {
        /* ignore */
      }
      resolve();
    }, 5000);
    rec.proc.once("exit", () => {
      clearTimeout(t);
      resolve();
    });
    try {
      rec.proc.kill("SIGTERM");
    } catch {
      clearTimeout(t);
      resolve();
    }
  });
  await sleep(100);
  cleanupServerData();
}

function cleanupServerData() {
  if (KEEP_DATA) return;
  try {
    if (activeDataDir) fs.rmSync(activeDataDir, { recursive: true, force: true });
    if (activeLogPath) fs.rmSync(activeLogPath, { force: true });
  } catch {
    /* ignore */
  }
}

/* ------------------------------ 运行单个脚本 ------------------------------ */
function runChild(cmd, cmdArgs, { env, timeoutMs, key = "" }) {
  return new Promise((resolve) => {
    const started = Date.now();
    let child;
    try {
      child = spawn(cmd, cmdArgs, { cwd: ROOT, env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
    } catch (err) {
      resolve({ code: -1, timedOut: false, spawnError: err, durationMs: 0, passCount: 0, failCount: 0, skipCount: 0, summaryLines: [], failLines: [], lines: [] });
      return;
    }
    const lines = [];
    let passCount = 0;
    let failCount = 0;
    let skipCount = 0;
    const summaryLines = [];
    const failLines = [];
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill("SIGTERM");
      } catch {
        /* ignore */
      }
      setTimeout(() => {
        try {
          if (child.exitCode === null) child.kill("SIGKILL");
        } catch {
          /* ignore */
        }
      }, 5000).unref?.();
    }, timeoutMs);

    const onLine = (raw) => {
      const line = stripAnsi(raw).replace(/\r$/, "");
      lines.push(line);
      if (!QUIET) console.log(`[${key}] ${line}`);
      const trimmed = line.trim();
      if (PASS_LINE.test(trimmed)) passCount++;
      else if (FAIL_LINE.test(trimmed)) {
        failCount++;
        if (failLines.length < 8) failLines.push(trimmed);
      } else if (/^SKIP\s/.test(trimmed)) {
        skipCount++;
      } else if (FAIL_DETAIL_LINE.test(trimmed) && trimmed.length > 4 && failLines.length < 8) {
        // 失败摘要后的明细行（如 verify-install 的「 - 名称: 原因」、go test 风格的「  FAILED: ...」）
        if (!failLines.some((f) => f.includes(trimmed.replace(/^[-•]\s+/, "").split(/[:：]/)[0].trim()))) {
          failLines.push(trimmed);
        }
      }
      if (trimmed && SUMMARY_LINE.test(trimmed)) {
        summaryLines.push(trimmed);
        if (summaryLines.length > 4) summaryLines.shift();
      }
    };
    let bufOut = "";
    let bufErr = "";
    const pump = (stream, isErr) => {
      stream.setEncoding("utf8");
      stream.on("data", (chunk) => {
        let buf = (isErr ? bufErr : bufOut) + chunk;
        let idx;
        while ((idx = buf.indexOf("\n")) >= 0) {
          onLine(buf.slice(0, idx));
          buf = buf.slice(idx + 1);
        }
        if (isErr) bufErr = buf;
        else bufOut = buf;
      });
      stream.on("end", () => {
        const rest = isErr ? bufErr : bufOut;
        if (rest) onLine(rest);
        if (isErr) bufErr = "";
        else bufOut = "";
      });
    };
    pump(child.stdout, false);
    pump(child.stderr, true);
    child.once("error", (err) => {
      clearTimeout(timer);
      resolve({ code: -1, timedOut, spawnError: err, durationMs: Date.now() - started, passCount, failCount, skipCount, summaryLines, failLines, lines });
    });
    child.once("close", (code, signal) => {
      clearTimeout(timer);
      resolve({
        code: code === null ? (signal ? 128 : -1) : code,
        signal: signal || "",
        timedOut,
        durationMs: Date.now() - started,
        passCount,
        failCount,
        skipCount,
        summaryLines,
        failLines,
        lines,
      });
    });
  });
}

async function runSuite(suite) {
  const scriptPath = path.join(ROOT, suite.script);
  const t0 = Date.now();
  if (!fs.existsSync(scriptPath)) {
    return { key: suite.key, category: suite.category, status: "SKIP", detail: `脚本不存在：${suite.script}`, failLines: [], passCount: 0, failCount: 0, skipCount: 0, durationMs: 0 };
  }
  if (
    (suite.mode === "server" || suite.needsBin || suite.reuseShared) &&
    !ensureSharedBinary()
  ) {
    return { key: suite.key, category: suite.category, status: "FAIL", detail: sharedBinError, failLines: [], passCount: 0, failCount: 0, skipCount: 0, durationMs: 0 };
  }
  const timeoutSec = TIMEOUT_OVERRIDE || suite.timeoutSec;
  const timeoutMs = timeoutSec * 1000;
  console.log(`\n\x1b[36m════════ [${suite.key}] ${suite.script} （${suite.category} · 超时 ${timeoutSec}s）════════\x1b[0m`);

  let base = "";
  let extraArgs = [...suite.args];
  const env = childEnv();
  if (suite.mode === "server") {
    if (!suite.port) {
      return { key: suite.key, category: suite.category, status: "FAIL", detail: "server 模式缺少端口配置", failLines: [], passCount: 0, failCount: 0, skipCount: 0, durationMs: Date.now() - t0 };
    }
    try {
      base = await startServerFor(suite);
      console.log(`[${suite.key}] 已启动独立服务 ${base}（DATA_DIR=${activeDataDir}）`);
    } catch (err) {
      await stopServerFor();
      return { key: suite.key, category: suite.category, status: "FAIL", detail: `启动服务失败：${err instanceof Error ? err.message : err}`, failLines: [], passCount: 0, failCount: 0, skipCount: 0, durationMs: Date.now() - t0 };
    }
    env.BASE_URL = base;
    extraArgs.push(`--base-url=${base}`);
  }

  if (suite.needsBin) {
    // forward 脚本不会自行构建 /tmp/nebula-p：统一使用共享二进制（/tmp/nebula-all）与独立数据目录
    extraArgs = [`--bin=${ALL_BIN}`, `--port=3196`, `--data-dir=/tmp/nebula-all-forward-data`];
    try {
      fs.rmSync("/tmp/nebula-all-forward-data", { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
  if (suite.reuseShared && base === "") {
    // core 等接受 --bin/--no-build 的脚本：复用共享二进制，避免重复构建与端口/数据目录冲突
    extraArgs = [`--no-build`, `--bin=${ALL_BIN}`, `--port=3191`, `--data-dir=/tmp/nebula-all-${suite.key}-data`];
    try {
      fs.rmSync(`/tmp/nebula-all-${suite.key}-data`, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
  if (suite.needsWeb && !resolveWebDir()) {
    // 内嵌前端未构建时脚本会因 404 失败；提前给出明确提示
    const emb = path.join(ROOT, "cmd", "nebula", "webui_dist", "index.html");
    if (!fs.existsSync(emb)) {
      await stopServerFor();
      return { key: suite.key, category: suite.category, status: "SKIP", detail: "前端未构建（先执行 npm run build:web）", failLines: [], passCount: 0, failCount: 0, skipCount: 0, durationMs: Date.now() - t0 };
    }
  }
  if (suite.category === "ui") {
    // UI 脚本使用 Playwright：若找不到 chromium 直接 SKIP 并说明原因
    if (!findChromium()) {
      await stopServerFor();
      return { key: suite.key, category: suite.category, status: "SKIP", detail: "未找到 Chromium（安装 playwright chromium 或系统 chromium）", failLines: [], passCount: 0, failCount: 0, skipCount: 0, durationMs: Date.now() - t0 };
    }
  }

  let res;
  try {
    res = await runChild(process.execPath, [scriptPath, ...extraArgs], { env, timeoutMs, key: suite.key });
  } finally {
    if (suite.mode === "server") await stopServerFor();
    if ((suite.needsBin || suite.reuseShared) && !KEEP_DATA) {
      try {
        fs.rmSync(suite.reuseShared ? `/tmp/nebula-all-${suite.key}-data` : "/tmp/nebula-all-forward-data", { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
  }
  let status = res.timedOut ? "FAIL" : res.code === 0 ? "PASS" : "FAIL";
  if (res.spawnError) status = "FAIL";
  if (res.code === 0 && res.failCount > 0 && res.passCount === 0) status = "FAIL";
  // 未找到浏览器/缺依赖等导致脚本直接以退出码 2 退出且无任何断言 → 记 SKIP 而非 FAIL（CI 友好）
  if (status === "FAIL" && res.code === 2 && res.passCount === 0 && res.failCount === 0 && /Chromium|chromium|浏览器|browser/i.test(res.lines.join("\n"))) {
    status = "SKIP";
  }
  const detail = [
    res.timedOut ? `超时（${timeoutSec}s）` : "",
    res.spawnError ? `spawn 失败：${res.spawnError.message}` : "",
    `退出码 ${res.code}${res.signal ? `/${res.signal}` : ""}`,
    `${res.passCount} PASS / ${res.failCount} FAIL 行${res.skipCount ? ` / ${res.skipCount} SKIP 行` : ""}`,
  ]
    .filter(Boolean)
    .join(" · ");
  return {
    key: suite.key,
    category: suite.category,
    status,
    detail,
    summary: res.summaryLines.slice(-2).join(" | "),
    failLines: status === "FAIL" ? res.failLines.slice(0, 5) : [],
    passCount: res.passCount,
    failCount: res.failCount,
    skipCount: res.skipCount,
    exitCode: res.code,
    durationMs: Date.now() - t0,
  };
}

function findChromium() {
  const home = process.env.HOME || "";
  const candidates = [
    process.env.CHROMIUM_PATH || "",
    path.join(home, ".cache/ms-playwright/chromium-1187/chrome-linux/chrome"),
    path.join(home, ".cache/ms-playwright/chromium_headless_shell-1187/chrome-linux/headless_shell"),
    path.join(home, ".cache/ms-playwright/chromium_headless_shell-1187/chrome-linux/chrome-headless-shell"),
    "/usr/bin/chromium-browser",
    "/usr/bin/chromium",
    "/usr/bin/google-chrome",
  ].filter(Boolean);
  for (const c of candidates) {
    try {
      if (fs.existsSync(c)) return c;
    } catch {
      /* ignore */
    }
  }
  return null;
}

/* ------------------------------ 主流程 ------------------------------ */
const t0 = Date.now();
if (!LIST_ONLY) {
  console.log("╔══════════════════════════════════════════════════════════════╗");
  console.log("║   NEBULA Console (Go) — 总集成验证 verify-all.mjs（自动发现） ║");
  console.log("╚══════════════════════════════════════════════════════════════╝");
  console.log(`工作区: ${ROOT}`);
  console.log(`模块: ${selected.length ? selected.map((s) => s.key).join(", ") : "（无）"}${ONLY.length ? "（--only）" : ""}${QUICK ? "（--quick）" : ""}`);
}

const reports = [];
for (const suite of selected) {
  let rep;
  try {
    rep = await runSuite(suite);
  } catch (err) {
    rep = { key: suite.key, category: suite.category, status: "FAIL", detail: `verify-all 异常：${err instanceof Error ? err.stack || err.message : err}`, failLines: [], passCount: 0, failCount: 0, skipCount: 0, durationMs: 0 };
  }
  reports.push(rep);
  // 清理前确保不遗留外部服务
  if (activeServer) await stopServerFor();
  console.log(`\x1b[1m── [${rep.key}] ${rep.status} · ${rep.detail}${rep.summary ? ` · ${rep.summary}` : ""}\x1b[0m`);
}

/* ------------------------------ 汇总 ------------------------------ */
const pad = (s, n) => String(s).padEnd(n);
console.log("\n╔══════════════════════════════════════════════════════════════╗");
console.log("║                     汇总 SUMMARY                              ║");
console.log("╚══════════════════════════════════════════════════════════════╝");
for (const r of reports) {
  const tag = r.status === "PASS" ? "\x1b[32mPASS\x1b[0m" : r.status === "SKIP" ? "\x1b[33mSKIP\x1b[0m" : "\x1b[31mFAIL\x1b[0m";
  const dur = `${(r.durationMs / 1000).toFixed(1)}s`;
  console.log(`  ${tag}  ${pad(r.key, 18)} ${pad(r.category || "", 8)} ${pad(dur, 8)} ${r.detail}`);
  if (r.summary) console.log(`         ${" ".repeat(18)} 摘要: ${r.summary}`);
  if (r.status === "FAIL") {
    for (const fl of r.failLines || []) console.log(`         \x1b[31m✘\x1b[0m ${fl}`);
    if (!(r.failLines || []).length) console.log(`         失败项请查看上方 [${r.key}] 输出中的 FAIL 行`);
  }
}
const nPass = reports.filter((r) => r.status === "PASS").length;
const nFail = reports.filter((r) => r.status === "FAIL").length;
const nSkip = reports.filter((r) => r.status === "SKIP").length;
const totalSec = (Date.now() - t0) / 1000;
console.log(`\n总计 ${reports.length} 个模块：${nPass} PASS / ${nFail} FAIL / ${nSkip} SKIP · 总耗时 ${totalSec.toFixed(1)}s`);

const reportPath = "/tmp/nebula-verify-all-report.json";
const report = {
  ts: new Date().toISOString(),
  root: ROOT,
  totalDurationMs: Date.now() - t0,
  discovered: ALL_SUITES.map((s) => s.key),
  suites: reports.map((r) => ({
    key: r.key,
    category: r.category,
    status: r.status,
    detail: r.detail,
    summary: r.summary,
    passCount: r.passCount,
    failCount: r.failCount,
    skipCount: r.skipCount,
    exitCode: r.exitCode,
    durationMs: r.durationMs,
  })),
};
try {
  fs.writeFileSync(reportPath, JSON.stringify(report, null, 2) + "\n");
  fs.writeFileSync("/tmp/nebula-verify-all-latest.json", JSON.stringify(report, null, 2) + "\n");
  console.log(`报告: ${reportPath}`);
} catch {
  /* ignore */
}

if (nFail > 0) {
  console.log("结果: FAIL");
  process.exit(1);
} else {
  console.log("结果: PASS");
  process.exit(0);
}
