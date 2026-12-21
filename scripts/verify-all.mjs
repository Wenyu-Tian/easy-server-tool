#!/usr/bin/env node
/**
 * NEBULA Console (Go) — 总集成验证入口
 *
 * 顺序运行各模块的验证脚本并汇总每个脚本的 PASS/FAIL：
 *   core      scripts/verify-core.mjs       端口 3191（脚本自建/自停服务）
 *   terminal  scripts/verify-terminal.mjs   端口 3199（脚本自建/自停服务）
 *   files     scripts/verify-files.mjs      端口 3198（需外部服务：本脚本启动/清理）
 *   install   scripts/verify-install.mjs    端口 3197（需外部服务：本脚本启动/清理）
 *   forward   scripts/verify-forward.mjs    端口 3196（脚本自建/自停服务；复用或构建 /tmp/nebula-p）
 *   batch     scripts/verify-batch.mjs      端口 3195（脚本自建/自停服务）
 *   storage   scripts/verify-storage.mjs    端口 3194（脚本自建/自停服务 + s3rver）
 *   desktop   scripts/verify-desktop.mjs    无端口（交叉编译 + 无头/webview 运行 + 打包产物校验）
 *   web       scripts/verify-web.mjs        端口 3193（需外部服务：本脚本启动/清理；Playwright）
 *
 * 用法：
 *   node scripts/verify-all.mjs                       # 运行全部存在的脚本
 *   node scripts/verify-all.mjs --only=core,terminal  # 只运行指定模块（逗号分隔）
 *   node scripts/verify-all.mjs --no-build            # 跳过 verify-all 自身的 go build（/tmp/nebula-all）
 *   node scripts/verify-all.mjs --keep-data           # 保留临时数据目录（排查用）
 *   node scripts/verify-all.mjs --timeout=600         # 单个模块超时秒数覆盖（默认按模块 120–1200）
 *   node scripts/verify-all.mjs --binary=/path/to/nebula   # 为需外部服务的模块指定已构建二进制
 *
 * 行为：
 *   - 缺失的脚本 → 标记 SKIP（不视为失败）。
 *   - 每个模块独立端口与独立 DATA_DIR（/tmp/nebula-all-<key>-data 或脚本自身默认），互不干扰。
 *   - 实时输出子脚本日志（前缀 [模块名]），按行统计 PASS/FAIL，并以子进程退出码为准；
 *     同时强制：子进程超时（SIGTERM → 5s 后 SIGKILL）记 FAIL；清理其残留进程。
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
const ONLY = (opt("--only", "") || "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
const TIMEOUT_OVERRIDE = Number(opt("--timeout", "0")) || 0;
const BIN_OVERRIDE = opt("--binary", "");

/* ------------------------------ 模块清单 ------------------------------ */
/** mode: "self" = 脚本自己构建/启动/停止；"server" = 需预先存在 BASE_URL 指向的服务 */
const SUITES = [
  { key: "core", script: "scripts/verify-core.mjs", mode: "self", timeoutSec: 180 },
  { key: "terminal", script: "scripts/verify-terminal.mjs", mode: "self", timeoutSec: 240 },
  { key: "files", script: "scripts/verify-files.mjs", mode: "server", port: 3198, timeoutSec: 240 },
  { key: "install", script: "scripts/verify-install.mjs", mode: "server", port: 3197, timeoutSec: 900 },
  { key: "forward", script: "scripts/verify-forward.mjs", mode: "self", timeoutSec: 300, needsBin: "/tmp/nebula-p" },
  { key: "batch", script: "scripts/verify-batch.mjs", mode: "self", timeoutSec: 300 },
  { key: "storage", script: "scripts/verify-storage.mjs", mode: "self", timeoutSec: 600 },
  { key: "desktop", script: "scripts/verify-desktop.mjs", mode: "self", timeoutSec: 1200 },
  { key: "web", script: "scripts/verify-web.mjs", mode: "server", port: 3193, timeoutSec: 300 },
];

if (ONLY.length) {
  const known = new Set(SUITES.map((s) => s.key));
  const unknown = ONLY.filter((k) => !known.has(k));
  if (unknown.length) {
    console.error(`未知模块：${unknown.join(", ")}（可选：${[...known].join(", ")}）`);
    process.exit(2);
  }
}
const selected = ONLY.length ? SUITES.filter((s) => ONLY.includes(s.key)) : SUITES;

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

/* ------------------------------ 共享二进制 / 外部服务 ------------------------------ */
const ALL_BIN = BIN_OVERRIDE || "/tmp/nebula-all";
const ALL_CWD = "/tmp/nebula-all-cwd";
let sharedBinReady = false;
let sharedBinError = "";

function ensureSharedBinary() {
  if (sharedBinReady || sharedBinError) return sharedBinReady;
  const needsShared = selected.some((s) => s.mode === "server") || selected.some((s) => s.needsBin);
  if (!needsShared) {
    sharedBinReady = true;
    return true;
  }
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
  console.log(`    ${(fs.statSync(ALL_BIN).size / 1048576).toFixed(1)} MB`);
  return true;
}

function resolveWebDir() {
  const dist = path.join(ROOT, "dist", "web");
  if (fs.existsSync(path.join(dist, "index.html"))) return dist;
  // 否则回退到内嵌 webui_dist（go:embed）
  return "";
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
  const env = {
    ...process.env,
    DATA_DIR: dataDir,
    PORT: String(suite.port),
    HOST: "127.0.0.1",
    // 回归脚本默认关闭登录鉴权（鉴权专用验证见 verify-auth.mjs / verify-auth-ui.mjs）
    NEBULA_AUTH_DISABLED: "1",
    CONSOLE_ENCRYPTION_KEY: crypto.randomBytes(32).toString("hex"),
  };
  delete env.BASE_URL;
  const webDir = resolveWebDir();
  if (webDir) env.NEBULA_WEB_DIR = webDir;
  else delete env.NEBULA_WEB_DIR;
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
  if (!rec || rec.exited) return;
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
  if (!KEEP_DATA) {
    try {
      if (activeDataDir) fs.rmSync(activeDataDir, { recursive: true, force: true });
      if (activeLogPath) fs.rmSync(activeLogPath, { force: true });
    } catch {
      /* ignore */
    }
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
      resolve({ code: -1, timedOut: false, spawnError: err, durationMs: 0, passCount: 0, failCount: 0, summaryLines: [], failLines: [], lines: [] });
      return;
    }
    const lines = [];
    let passCount = 0;
    let failCount = 0;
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
      // 可选：控制台回显（--quiet 时仅保留摘要）
      if (!QUIET) console.log(`[${key}] ${line}`);
      const trimmed = line.trim();
      if (PASS_LINE.test(trimmed)) passCount++;
      else if (FAIL_LINE.test(trimmed)) {
        failCount++;
        if (failLines.length < 8) failLines.push(trimmed);
      } else if (FAIL_DETAIL_LINE.test(trimmed) && trimmed.length > 4 && failLines.length < 8) {
        // 失败摘要后的明细行（如 verify-install 的「 - 名称: 原因」、go test 风格的「  FAILED: ...」）
        // 若与已记录的 FAIL 行指向同一失败项（名称已出现），不重复展示。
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
      resolve({ code: -1, timedOut, spawnError: err, durationMs: Date.now() - started, passCount, failCount, summaryLines, failLines, lines });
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
        summaryLines,
        failLines,
        lines,
      });
    });
  });
}
let QUIET = flag("--quiet");

async function runSuite(suite) {
  const scriptPath = path.join(ROOT, suite.script);
  const t0 = Date.now();
  if (!fs.existsSync(scriptPath)) {
    return { key: suite.key, status: "SKIP", detail: `脚本不存在：${suite.script}`, failLines: [], passCount: 0, failCount: 0, durationMs: 0 };
  }
  if (!ensureSharedBinary()) {
    return { key: suite.key, status: "FAIL", detail: sharedBinError, failLines: [], passCount: 0, failCount: 0, durationMs: 0 };
  }
  const timeoutSec = TIMEOUT_OVERRIDE || suite.timeoutSec;
  const timeoutMs = timeoutSec * 1000;
  console.log(`\n\x1b[36m════════ [${suite.key}] ${suite.script} （超时 ${timeoutSec}s）════════\x1b[0m`);

  let base = "";
  let extraArgs = [];
  const env = {};
  if (suite.mode === "server") {
    try {
      base = await startServerFor(suite);
      console.log(`[${suite.key}] 已启动独立服务 ${base}（DATA_DIR=${activeDataDir}）`);
    } catch (err) {
      await stopServerFor();
      return { key: suite.key, status: "FAIL", detail: `启动服务失败：${err instanceof Error ? err.message : err}`, failLines: [], passCount: 0, failCount: 0, durationMs: Date.now() - t0 };
    }
    env.BASE_URL = base;
    extraArgs = [`--base-url=${base}`];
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
  if (suite.key === "web" && !resolveWebDir()) {
    // 内嵌前端未构建时 verify-web 仍可运行，但会因 404 失败；提前给出明确提示
    const emb = path.join(ROOT, "cmd", "nebula", "webui_dist", "index.html");
    if (!fs.existsSync(emb)) {
      return { key: suite.key, status: "SKIP", detail: "前端未构建（先执行 npm run build:web）", failLines: [], passCount: 0, failCount: 0, durationMs: Date.now() - t0 };
    }
  }
  if (suite.key === "storage" && !fs.existsSync("/tmp/nebula-s3rver-tool/node_modules/s3rver/bin/s3rver.js")) {
    // 仍运行，由脚本给出 FAIL 详情（s3rver 缺失）
  }

  let res;
  try {
    res = await runChild(process.execPath, [scriptPath, ...extraArgs], { env, timeoutMs, key: suite.key });
  } finally {
    if (suite.mode === "server") await stopServerFor();
    if (suite.needsBin && !KEEP_DATA) {
      try {
        fs.rmSync("/tmp/nebula-all-forward-data", { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
  }
  let status = res.timedOut ? "FAIL" : res.code === 0 ? "PASS" : "FAIL";
  if (res.spawnError) status = "FAIL";
  if (res.code === 0 && res.failCount > 0 && res.passCount === 0) status = "FAIL";
  // 对 web 脚本：若退出码 2 且未见到任何断言，通常为构建/浏览器前置缺失
  const detail = [
    res.timedOut ? `超时（${timeoutSec}s）` : "",
    res.spawnError ? `spawn 失败：${res.spawnError.message}` : "",
    `退出码 ${res.code}${res.signal ? `/${res.signal}` : ""}`,
    `${res.passCount} PASS / ${res.failCount} FAIL 行`,
  ]
    .filter(Boolean)
    .join(" · ");
  return {
    key: suite.key,
    status,
    detail,
    summary: res.summaryLines.slice(-2).join(" | "),
    failLines: status === "FAIL" ? res.failLines.slice(0, 5) : [],
    passCount: res.passCount,
    failCount: res.failCount,
    exitCode: res.code,
    durationMs: Date.now() - t0,
  };
}

/* ------------------------------ 主流程 ------------------------------ */
const t0 = Date.now();
console.log("╔══════════════════════════════════════════════════════════════╗");
console.log("║   NEBULA Console (Go) — 总集成验证 verify-all.mjs            ║");
console.log("╚══════════════════════════════════════════════════════════════╝");
console.log(`工作区: ${ROOT}`);
console.log(`模块: ${selected.map((s) => s.key).join(", ")}${ONLY.length ? "（--only）" : ""}`);

const reports = [];
for (const suite of selected) {
  let rep;
  try {
    rep = await runSuite(suite);
  } catch (err) {
    rep = { key: suite.key, status: "FAIL", detail: `verify-all 异常：${err instanceof Error ? err.stack || err.message : err}`, failLines: [], passCount: 0, failCount: 0, durationMs: 0 };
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
  console.log(`  ${tag}  ${pad(r.key, 9)} ${pad(dur, 8)} ${r.detail}`);
  if (r.summary) console.log(`         ${" ".repeat(9)} 摘要: ${r.summary}`);
  if (r.status === "FAIL") {
    for (const fl of r.failLines || []) console.log(`         \x1b[31m✘\x1b[0m ${fl}`);
    if (!(r.failLines || []).length) console.log(`         失败项请查看上方 [${r.key}] 输出中的 FAIL 行`);
  }
}
const nPass = reports.filter((r) => r.status === "PASS").length;
const nFail = reports.filter((r) => r.status === "FAIL").length;
const nSkip = reports.filter((r) => r.status === "SKIP").length;
console.log(`\n总计 ${reports.length} 个模块：${nPass} PASS / ${nFail} FAIL / ${nSkip} SKIP · 总耗时 ${((Date.now() - t0) / 1000).toFixed(1)}s`);

const reportPath = "/tmp/nebula-verify-all-report.json";
try {
  fs.writeFileSync(reportPath, JSON.stringify({ ts: new Date().toISOString(), root: ROOT, suites: reports.map((r) => ({ key: r.key, status: r.status, detail: r.detail, summary: r.summary, passCount: r.passCount, failCount: r.failCount, exitCode: r.exitCode, durationMs: r.durationMs })) }, null, 2) + "\n");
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
