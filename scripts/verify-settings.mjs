#!/usr/bin/env node
/**
 * NEBULA Console (Go) — 终端外观设置 API 验证脚本
 *
 * 覆盖：
 *   1. 构建并启动 Go 服务（/tmp/nebula-set，DATA_DIR=/tmp/nebula-set-data，PORT=3191，独立 cwd）
 *   2. GET /api/settings 默认返回 { settings: { recordingEnabled: true } }（保留旧键行为）
 *   3. PATCH /api/settings 写入 { terminal: { fontSize: 18, theme: "matrix" } } → 返回合并结果；GET 读回一致
 *   4. 局部 PATCH 嵌套合并（{ terminal: { cursorStyle: "block" } } 保留 theme/fontSize）；PUT 同义
 *   5. 顶层其它键（recordingEnabled）可写；不破坏 /api/health 与未知 /api/* 的 JSON 404
 *   6. 错误处理：空 body / 非法 JSON / 非对象 / 超过 16KB → 4xx + { error: 中文 }
 *   7. 重启服务（同一 DATA_DIR）后 GET 仍返回已保存的 terminal 设置（SQLite 持久化）
 *   8. 清理进程与临时数据目录
 *
 * 用法：
 *   node scripts/verify-settings.mjs              # 构建 + 启动 + 验证 + 清理
 *   node scripts/verify-settings.mjs --no-build   # 复用已有 /tmp/nebula-set
 *   node scripts/verify-settings.mjs --keep-data  # 保留 /tmp/nebula-set-data 与日志
 */
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const args = process.argv.slice(2);
const NO_BUILD = args.includes("--no-build");
const KEEP_DATA = args.includes("--keep-data");
const PORT = Number(process.env.VERIFY_SETTINGS_PORT || 3191);
const DATA_DIR = process.env.VERIFY_SETTINGS_DATA_DIR || "/tmp/nebula-set-data";
const BIN = "/tmp/nebula-set";
const CWD_DIR = "/tmp/nebula-set-cwd";
const LOG_PATH = "/tmp/nebula-set.log";
const BASE = `http://127.0.0.1:${PORT}`;

const results = [];
function record(name, ok, detail = "") {
  results.push({ name, ok, detail });
  console.log(`  ${ok ? "✓ PASS" : "✗ FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
}
function assert(cond, msg) {
  if (!cond) throw new Error(msg);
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
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let serverProc = null;

async function waitForServer(timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${BASE}/api/health`, { signal: AbortSignal.timeout(2000) });
      if (res.status === 200) return true;
    } catch {
      /* retry */
    }
    await sleep(200);
  }
  return false;
}

async function startServer() {
  fs.mkdirSync(CWD_DIR, { recursive: true });
  const out = fs.openSync(LOG_PATH, "a");
  serverProc = spawn(BIN, [], {
    cwd: CWD_DIR,
    env: { ...process.env, DATA_DIR, PORT: String(PORT), NEBULA_AUTH_DISABLED: "1" },
    stdio: ["ignore", out, out],
    detached: true,
  });
  const ok = await waitForServer();
  if (!ok) {
    let log = "";
    try {
      log = fs.readFileSync(LOG_PATH, "utf8").slice(-1500);
    } catch {
      /* ignore */
    }
    throw new Error(`服务启动超时：${log}`);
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
    }, 3000);
    proc.once("exit", () => {
      clearTimeout(t);
      resolve();
    });
  });
  // 等待端口释放
  for (let i = 0; i < 30; i++) {
    try {
      await fetch(`${BASE}/api/health`, { signal: AbortSignal.timeout(300) });
      await sleep(100);
    } catch {
      break;
    }
  }
}

async function req(method, p, body, rawBody) {
  const init = { method, headers: {} };
  if (rawBody !== undefined) {
    init.headers["Content-Type"] = "application/json";
    init.body = rawBody;
  } else if (body !== undefined) {
    init.headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(body);
  }
  const res = await fetch(BASE + p, init);
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  return { status: res.status, data, text };
}

async function main() {
  console.log(`[verify-settings] root=${ROOT} base=${BASE} dataDir=${DATA_DIR}`);
  if (!NO_BUILD) {
    console.log("[verify-settings] 正在构建 Go 二进制…");
    const b = spawnSync("go", ["build", "-o", BIN, "./cmd/nebula"], { cwd: ROOT, encoding: "utf8", timeout: 300000 });
    if (b.status !== 0) {
      console.error(`go build 失败：\n${b.stderr || b.stdout}`);
      process.exit(1);
    }
  }
  if (!fs.existsSync(BIN)) {
    console.error(`找不到二进制 ${BIN}（请去掉 --no-build 重新构建）`);
    process.exit(1);
  }
  if (!KEEP_DATA) fs.rmSync(DATA_DIR, { recursive: true, force: true });
  try {
    fs.rmSync(LOG_PATH, { force: true });
  } catch {
    /* ignore */
  }

  let exitCode = 0;
  try {
    await startServer();

    await step("GET /api/settings 默认返回 { settings: { recordingEnabled: true } }", async () => {
      const r = await req("GET", "/api/settings");
      assert(r.status === 200, `HTTP ${r.status}`);
      assert(r.data && typeof r.data.settings === "object", `响应缺少 settings：${r.text}`);
      assert(r.data.settings.recordingEnabled === true, `recordingEnabled=${r.data.settings.recordingEnabled}`);
      return JSON.stringify(r.data.settings);
    });

    await step("PATCH /api/settings 写入 terminal.fontSize=18 / theme=matrix 并读回", async () => {
      const r = await req("PATCH", "/api/settings", { terminal: { fontSize: 18, theme: "matrix" } });
      assert(r.status === 200, `HTTP ${r.status} ${r.text}`);
      const t = r.data?.settings?.terminal;
      assert(t && t.fontSize === 18 && t.theme === "matrix", `响应 terminal=${JSON.stringify(t)}`);
      assert(r.data.settings.recordingEnabled === true, "recordingEnabled 被意外修改");
      const g = await req("GET", "/api/settings");
      assert(g.status === 200, `GET HTTP ${g.status}`);
      const gt = g.data?.settings?.terminal;
      assert(gt && gt.fontSize === 18 && gt.theme === "matrix", `GET terminal=${JSON.stringify(gt)}`);
      return `terminal=${JSON.stringify(gt)}`;
    });

    await step("局部 PATCH terminal 与已有字段合并（保留 theme）", async () => {
      const r = await req("PATCH", "/api/settings", { terminal: { cursorStyle: "block" } });
      assert(r.status === 200, `HTTP ${r.status} ${r.text}`);
      const t = r.data?.settings?.terminal;
      assert(t && t.theme === "matrix" && t.fontSize === 18 && t.cursorStyle === "block", `合并结果错误：${JSON.stringify(t)}`);
      return JSON.stringify(t);
    });

    await step("PUT /api/settings 与 PATCH 同义", async () => {
      const r = await req("PUT", "/api/settings", { terminal: { fontSize: 20, cursorBlink: false } });
      assert(r.status === 200, `HTTP ${r.status} ${r.text}`);
      const t = r.data?.settings?.terminal;
      assert(t && t.fontSize === 20 && t.cursorBlink === false && t.theme === "matrix", `PUT 合并结果错误：${JSON.stringify(t)}`);
      return JSON.stringify(t);
    });

    await step("顶层任意键可写入（recordingEnabled=false 等）", async () => {
      const r = await req("PATCH", "/api/settings", { recordingEnabled: false, uiHint: "设置测试" });
      assert(r.status === 200, `HTTP ${r.status}`);
      assert(r.data?.settings?.recordingEnabled === false, "recordingEnabled 未更新");
      assert(r.data?.settings?.uiHint === "设置测试", "顶层字符串键未保存");
      return "recordingEnabled=false · uiHint 已保存";
    });

    await step("错误请求返回 4xx + { error: 中文 }（空 body / 非法 JSON / 非对象 / 超 16KB）", async () => {
      const empty = await req("PATCH", "/api/settings", undefined, "");
      assert(empty.status === 400 && typeof empty.data?.error === "string" && empty.data.error.length > 0, `空 body：${empty.status} ${empty.text}`);
      const bad = await req("PATCH", "/api/settings", undefined, "{bad");
      assert(bad.status === 400 && typeof bad.data?.error === "string", `非法 JSON：${bad.status} ${bad.text}`);
      const arr = await req("PATCH", "/api/settings", undefined, "[1,2,3]");
      assert(arr.status === 400 && typeof arr.data?.error === "string", `数组：${arr.status} ${arr.text}`);
      const big = await req("PATCH", "/api/settings", undefined, JSON.stringify({ x: "a".repeat(17 * 1024) }));
      assert(big.status === 413 && typeof big.data?.error === "string", `超限：${big.status} ${big.text}`);
      assert(/[\u4e00-\u9fff]/.test(empty.data.error), `错误信息非中文：${empty.data.error}`);
      return `empty=${empty.status} bad=${bad.status} array=${arr.status} large=${big.status}`;
    });

    await step("不影响 /api/health 与未知 /api/* JSON 404", async () => {
      const h = await req("GET", "/api/health");
      assert(h.status === 200 && h.data?.ok === true, `health ${h.status} ${h.text}`);
      const nf = await req("GET", "/api/settings/unknown");
      assert(nf.status === 404 && typeof nf.data?.error === "string", `unknown ${nf.status} ${nf.text}`);
      return `health ok · 未知路由 404`;
    });

    await step("重启服务后 SQLite 持久化：GET 仍返回已保存设置", async () => {
      await stopServer();
      await startServer();
      const g = await req("GET", "/api/settings");
      assert(g.status === 200, `GET HTTP ${g.status}`);
      const t = g.data?.settings?.terminal;
      assert(t && t.fontSize === 20 && t.theme === "matrix" && t.cursorStyle === "block" && t.cursorBlink === false, `重启后 terminal=${JSON.stringify(t)}`);
      assert(g.data.settings.recordingEnabled === false, "重启后 recordingEnabled 丢失");
      return `terminal=${JSON.stringify(t)}`;
    });
  } catch (err) {
    record("脚本运行", false, err instanceof Error ? err.message : String(err));
    exitCode = 1;
  } finally {
    await stopServer();
    if (!KEEP_DATA) {
      try {
        fs.rmSync(DATA_DIR, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
      try {
        fs.rmSync(CWD_DIR, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
      try {
        fs.rmSync(LOG_PATH, { force: true });
      } catch {
        /* ignore */
      }
    }
  }

  const passed = results.filter((r) => r.ok).length;
  const failed = results.filter((r) => !r.ok).length;
  if (failed > 0) exitCode = 1;
  console.log("\n════════════════════════════════════════════");
  console.log(`  verify-settings 汇总：PASS ${passed} / FAIL ${failed} / 共 ${results.length}`);
  console.log("════════════════════════════════════════════");
  process.exit(exitCode);
}

main();
