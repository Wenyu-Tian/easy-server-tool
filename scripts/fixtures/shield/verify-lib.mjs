// verify-lib.mjs — shared harness for scripts/verify-shield*.mjs (owned by S07).
// Adapted from scripts/fixtures/wenyu/verify-lib.mjs; follows the conventions of
// scripts/verify-*.mjs: PASS/FAIL lines, --skip-build, --keep-data, --port, --only=<sections>,
// temp DATA_DIR (0700) under /tmp/nebula-shield-*-data, NEBULA_AUTH_DISABLED=1,
// binary /tmp/nebula-shield-verify, report JSON in /tmp/shield-report.json.
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(HERE, "../../..");
export const FIXTURE_ROOT = path.join(HERE, "root");
export const BIN = "/tmp/nebula-shield-verify";

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const pick = (o, ...keys) => {
  for (const k of keys) if (o && o[k] !== undefined && o[k] !== null) return o[k];
  return undefined;
};
export const asArray = (v) => (Array.isArray(v) ? v : []);
export const stripAnsi = (s) => String(s ?? "").replace(/\x1b\[[0-9;]*[A-Za-z]/g, "");

export function opt(args, name, def) {
  const i = args.indexOf(name);
  if (i >= 0 && i + 1 < args.length) return args[i + 1];
  const eq = args.find((a) => a.startsWith(`${name}=`));
  return eq ? eq.slice(name.length + 1) : def;
}

export function parseCli(defaultPort, envPortName, reportPath) {
  const args = process.argv.slice(2);
  const only = (opt(args, "--only", "") || "").split(",").map((s) => s.trim()).filter(Boolean);
  const port = Number(opt(args, "--port", process.env[envPortName] || defaultPort));
  return {
    args,
    skipBuild: args.includes("--skip-build") || args.includes("--no-build"),
    keepData: args.includes("--keep-data"),
    withReal: args.includes("--real"),
    only,
    port,
    reportPath,
    cli: args,
  };
}

/* ------------------------------ runner ------------------------------ */

export function createRunner(scriptName, reportPath) {
  const results = [];
  let currentSection = "";
  const cleanups = [];
  const r = {
    scriptName,
    reportPath,
    results,
    cleanups,
    currentSection: () => currentSection,
    setSection(s) {
      currentSection = s;
    },
    record(name, ok, detail = "") {
      results.push({ name, ok: Boolean(ok), detail, section: currentSection });
      console.log(`  ${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
    },
    async step(name, fn, timeoutMs = 90000) {
      const started = Date.now();
      let timer;
      try {
        const detail = await Promise.race([
          fn(),
          new Promise((_, rej) => {
            timer = setTimeout(() => rej(new Error(`步骤超时（${Math.round(timeoutMs / 1000)}s）`)), timeoutMs);
          }),
        ]);
        r.record(name, true, `${detail || ""}${detail ? " · " : ""}${Date.now() - started}ms`);
        return true;
      } catch (err) {
        r.record(name, false, err instanceof Error ? err.message : String(err));
        return false;
      } finally {
        clearTimeout(timer);
      }
    },
    skip(name, reason) {
      results.push({ name, ok: true, skipped: true, detail: reason, section: currentSection });
      console.log(`  SKIP  ${name} — ${reason}`);
    },
    assert(cond, msg) {
      if (!cond) throw new Error(msg || "断言失败");
    },
    registerCleanup(fn) {
      cleanups.push(fn);
    },
    async runCleanups() {
      for (const fn of cleanups.reverse()) {
        try {
          await fn();
        } catch {
          /* ignore */
        }
      }
    },
    writeReport(extra = {}) {
      const passed = results.filter((x) => x.ok && !x.skipped).length;
      const skipped = results.filter((x) => x.skipped).length;
      const failedList = results.filter((x) => !x.ok);
      const report = {
        script: scriptName,
        ts: new Date().toISOString(),
        finishedAt: new Date().toISOString(),
        root: ROOT,
        passed,
        failed: failedList.length,
        skipped,
        results,
        ...extra,
      };
      try {
        fs.writeFileSync(reportPath, JSON.stringify(report, null, 2) + "\n");
      } catch {
        /* ignore */
      }
      return { passed, failed: failedList, skipped, report };
    },
  };
  return r;
}

/* ------------------------------ process / fs ------------------------------ */

export function runCmd(cmd, cmdArgs, { env, cwd = ROOT, timeout = 300000 } = {}) {
  return new Promise((resolve) => {
    let out = "";
    let err = "";
    let settled = false;
    let child;
    try {
      child = spawn(cmd, cmdArgs, { cwd, env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
    } catch (e) {
      resolve({ code: -1, stdout: "", stderr: String(e) });
      return;
    }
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

export function isPortOpen(port, host = "127.0.0.1") {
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

/** Create a temp DATA_DIR (0700) under /tmp/nebula-shield-<tag>-*. */
export function makeDataDir(tag) {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), `nebula-shield-${tag}-`));
  const dataDir = path.join(parent, "data");
  fs.mkdirSync(dataDir, { mode: 0o700 });
  try {
    fs.chmodSync(dataDir, 0o700);
  } catch {
    /* ignore */
  }
  return { parent, dataDir };
}

/** Copy the fixture host root tree (scripts/fixtures/shield/root/**) into a fresh temp dir. */
export function makeFixtureRoot(tag = "root") {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), `nebula-shield-${tag}-`));
  const rootDir = path.join(parent, "root");
  if (!fs.existsSync(FIXTURE_ROOT)) throw new Error(`缺少夹具目录：${FIXTURE_ROOT}`);
  fs.cpSync(FIXTURE_ROOT, rootDir, { recursive: true, preserveTimestamps: false });
  // *.log.fixture -> *.log：仓库 .gitignore 忽略 *.log，因此日志夹具以 .fixture 后缀存放，
  // 复制到临时根时还原协议路径（auth.log / ufw.log / nginx/access.log / fail2ban.log 等）。
  const restoreLogs = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) restoreLogs(p);
      else if (e.name.endsWith(".log.fixture")) fs.renameSync(p, p.slice(0, -".fixture".length));
    }
  };
  restoreLogs(rootDir);
  // keep fixture permissions sane regardless of git checkout (executable bits not tracked for data files)
  try {
    fs.chmodSync(path.join(rootDir, "root"), 0o750);
    fs.chmodSync(path.join(rootDir, "root", ".ssh"), 0o700);
    fs.chmodSync(path.join(rootDir, "root", ".ssh", "authorized_keys"), 0o600);
  } catch {
    /* ignore */
  }
  return { parent, rootDir };
}

/** Remove a fixture root tree (restores write perms first, since server-shield chmods files). */
export function removeFixtureRoot(parent) {
  if (!parent) return;
  const fix = (p) => {
    try {
      const st = fs.lstatSync(p);
      if (st.isDirectory()) {
        fs.chmodSync(p, 0o700);
        for (const n of fs.readdirSync(p)) fix(path.join(p, n));
      } else if (!st.isSymbolicLink()) {
        fs.chmodSync(p, 0o600);
      }
    } catch {
      /* ignore */
    }
  };
  try {
    fix(parent);
  } catch {
    /* ignore */
  }
  removeTree(parent);
}

export function removeTree(p, runner) {
  if (!p) return;
  try {
    fs.rmSync(p, { recursive: true, force: true });
  } catch (err) {
    if (runner) console.log(`[cleanup] 无法删除 ${p}: ${err instanceof Error ? err.message : err}`);
  }
}

export async function buildBinary(runner, { skipBuild, env = {} } = {}) {
  if (skipBuild && fs.existsSync(BIN)) return BIN;
  console.log(`[build] go build -o ${BIN} ./cmd/nebula`);
  const b = await runCmd("go", ["build", "-o", BIN, "./cmd/nebula"], { cwd: ROOT, timeout: 300000, env });
  if (b.code !== 0) throw new Error(`Go 构建失败：\n${(b.stderr || b.stdout).slice(-1800)}`);
  return BIN;
}

/** Read a file under a host root (fake root) as utf8; returns "" when missing. */
export function readUnder(rootDir, absPath) {
  try {
    return fs.readFileSync(path.join(rootDir, absPath.replace(/^\/+/, "")), "utf8");
  } catch {
    return "";
  }
}

/** Check whether a file exists under a host root. */
export function existsUnder(rootDir, absPath) {
  try {
    return fs.existsSync(path.join(rootDir, absPath.replace(/^\/+/, "")));
  } catch {
    return false;
  }
}

/* ------------------------------ server ------------------------------ */

export function makeBase(port) {
  return `http://127.0.0.1:${port}`;
}

export async function waitForHealth(base, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(2000) });
      if (res.status === 200) return true;
    } catch {
      /* retry */
    }
    await sleep(200);
  }
  return false;
}

/**
 * Start a nebula server instance.
 * opts: { port, dataDir, cwd, logPath, env, appendLog, bin }
 * returns { proc, base, port, dataDir, logPath, exited, code }
 */
export async function startServer(opts) {
  const { port, dataDir, cwd, logPath, env = {}, appendLog = false, bin = BIN } = opts;
  const base = makeBase(port);
  if (await isPortOpen(port)) throw new Error(`端口 ${port} 已被占用，请停止占用进程或设置端口环境变量`);
  fs.mkdirSync(cwd, { recursive: true });
  const logFd = fs.openSync(logPath, appendLog ? "a" : "w");
  // env values set to undefined are removed from the inherited environment.
  const childEnv = { ...process.env, ...env };
  for (const k of Object.keys(env)) if (env[k] === undefined) delete childEnv[k];
  const proc = spawn(bin, ["-port", String(port), "-data-dir", dataDir], {
    cwd,
    env: childEnv,
    stdio: ["ignore", logFd, logFd],
    detached: true,
  });
  const rec = { proc, base, port, dataDir, logPath, exited: false, code: null };
  proc.once("exit", (code, signal) => {
    rec.exited = true;
    rec.code = code;
    rec.signal = signal;
  });
  const ok = await waitForHealth(base, 30000);
  if (!ok) {
    let lg = "";
    try {
      lg = fs.readFileSync(logPath, "utf8").slice(-2000);
    } catch {
      /* ignore */
    }
    try {
      process.kill(-proc.pid, "SIGKILL");
    } catch {
      /* ignore */
    }
    throw new Error(`服务启动超时（${base}）：${lg}`);
  }
  return rec;
}

export async function stopServer(rec, signal = "SIGTERM", killAfterMs = 3500) {
  if (!rec || !rec.proc) return;
  if (rec.exited) return;
  const p = rec.proc;
  await new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(t);
      resolve();
    };
    const t = setTimeout(() => {
      try {
        process.kill(-p.pid, "SIGKILL");
      } catch {
        try {
          p.kill("SIGKILL");
        } catch {
          /* ignore */
        }
      }
      finish();
    }, killAfterMs);
    p.once("exit", finish);
    try {
      if (signal === "SIGKILL") p.kill("SIGKILL");
      else process.kill(-p.pid, signal);
    } catch {
      try {
        p.kill(signal);
      } catch {
        /* ignore */
      }
    }
  });
}

/** Kill any leftover process whose command line matches pattern (e.g. test markers). */
export async function killByPattern(pattern) {
  const res = await runCmd("pgrep", ["-af", pattern], { timeout: 5000 });
  const killed = [];
  for (const line of (res.stdout || "").split("\n")) {
    const m = /^(\d+)\s+(.*)$/.exec(line.trim());
    if (!m) continue;
    const pid = Number(m[1]);
    if (pid === process.pid) continue;
    if (pattern && !m[2].includes(pattern)) continue;
    try {
      process.kill(pid, "SIGKILL");
      killed.push(pid);
    } catch {
      /* ignore */
    }
  }
  return killed;
}

/* ------------------------------ HTTP ------------------------------ */

export async function jsonReq(base, method, p, body, extraHeaders = {}, timeoutMs = 25000) {
  const res = await fetch(base + p, {
    method,
    headers: {
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      ...extraHeaders,
    },
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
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

/** Poll fn until it returns truthy; throws with label on timeout. */
export async function waitFor(fn, timeoutMs, intervalMs = 300, label = "条件") {
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  let lastVal;
  while (Date.now() < deadline) {
    try {
      lastVal = await fn();
      if (lastVal) return lastVal;
    } catch (err) {
      lastErr = err;
    }
    await sleep(intervalMs);
  }
  if (lastErr) throw new Error(`${label} 等待超时：${lastErr.message}`);
  throw new Error(`${label} 等待超时（最后值=${JSON.stringify(lastVal)?.slice(0, 200)}）`);
}

export function hmacHex(secret, data) {
  return crypto.createHmac("sha256", secret).update(data).digest("hex");
}

export function randomKeyHex() {
  return crypto.randomBytes(32).toString("hex");
}

/** Simple consistent JSON re-export for scripts */
export { spawn, fs, os, path, crypto };
