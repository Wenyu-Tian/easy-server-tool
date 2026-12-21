#!/usr/bin/env node
/**
 * 批量执行（Batch）Go 后端端到端验证脚本。
 *
 * 用法：
 *   node scripts/verify-batch.mjs            # 自动构建 /tmp/nebula-b 并在 PORT=3195 启动，跑完清理
 *   node scripts/verify-batch.mjs --no-build # 复用已构建的 /tmp/nebula-b
 *   node scripts/verify-batch.mjs --no-restart-check  # 跳过重启持久化验证
 *
 * 前置：本机 127.0.0.1:22 可通过 ~/.ssh/id_ed25519 免密登录 ubuntu（与集成验证环境一致）。
 */
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const BIN = "/tmp/nebula-b";
const DATA_DIR = "/tmp/nebula-b-data";
const PORT = Number(process.env.PORT || 3195);
const BASE = `http://127.0.0.1:${PORT}`;
const args = new Set(process.argv.slice(2));
const NO_BUILD = args.has("--no-build");
const NO_RESTART_CHECK = args.has("--no-restart-check");

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok: Boolean(ok), detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
}
function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}
function assert(name, cond, detail = "") {
  check(name, cond, cond ? "" : detail);
  return Boolean(cond);
}

async function api(method, p, body) {
  const res = await fetch(`${BASE}${p}`, {
    method,
    headers: body !== undefined ? { "Content-Type": "application/json" } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  let json = null;
  try {
    json = await res.json();
  } catch {
    /* ignore */
  }
  return { status: res.status, json };
}

async function waitHealth(timeoutMs = 10000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const r = await api("GET", "/api/health");
      if (r.status === 200 && r.json?.ok) return true;
    } catch {
      /* retry */
    }
    await sleep(150);
  }
  return false;
}

let serverProc = null;
function startServer() {
  const logFd = fs.openSync("/tmp/nebula-b.log", "a");
  serverProc = spawn(BIN, [], {
    env: { ...process.env, DATA_DIR, PORT: String(PORT), HOST: "127.0.0.1", NEBULA_AUTH_DISABLED: "1", NEBULA_WEB_DIR: path.join(ROOT, "dist", "web") },
    stdio: ["ignore", logFd, logFd],
    detached: false,
  });
}
async function stopServer() {
  if (!serverProc) return;
  const p = serverProc;
  serverProc = null;
  try {
    p.kill("SIGTERM");
  } catch {
    /* ignore */
  }
  for (let i = 0; i < 30; i++) {
    if (p.exitCode !== null) break;
    await sleep(100);
  }
  if (p.exitCode === null) {
    try {
      p.kill("SIGKILL");
    } catch {
      /* ignore */
    }
  }
}

async function pollExecution(id, predicate, timeoutMs = 30000) {
  const start = Date.now();
  let last = null;
  while (Date.now() - start < timeoutMs) {
    const r = await api("GET", `/api/batch/executions/${encodeURIComponent(id)}`);
    if (r.status === 200) {
      last = r.json.execution;
      if (predicate(last)) return last;
    }
    await sleep(200);
  }
  return last;
}

const createdHostIds = [];

async function main() {
  // 0. 构建 & 启动
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
  fs.writeFileSync("/tmp/nebula-b.log", "");
  if (!NO_BUILD) {
    const build = spawnSync("go", ["build", "-o", BIN, "./cmd/nebula"], { cwd: ROOT, encoding: "utf8" });
    if (build.status !== 0) {
      console.error(build.stdout, build.stderr);
      check("go build -o /tmp/nebula-b ./cmd/nebula", false, "构建失败");
      return;
    }
  }
  check("go build", true);
  startServer();
  const healthy = await waitHealth();
  if (!assert("服务启动 /api/health", healthy, "健康检查超时")) return;

  // 1. 创建两台测试主机
  const keyPath = path.join(os.homedir(), ".ssh", "id_ed25519");
  const privateKey = fs.readFileSync(keyPath, "utf8");
  const hostNames = ["batch-test-A", "batch-test-B"];
  for (const name of hostNames) {
    const r = await api("POST", "/api/hosts", {
      name,
      host: "127.0.0.1",
      port: 22,
      username: "ubuntu",
      authType: "privateKey",
      privateKey,
    });
    if (r.status !== 201 || !r.json?.host?.id) {
      assert(`创建主机 ${name}`, false, JSON.stringify(r.json));
      return;
    }
    createdHostIds.push(r.json.host.id);
  }
  check("创建两台测试主机", createdHostIds.length === 2);
  const [h1, h2] = createdHostIds;

  // 2. 参数校验
  let r = await api("POST", "/api/batch/run", { hostIds: [], command: "echo hi" });
  assert("空 hostIds → 400 中文错误", r.status === 400 && /[\u4e00-\u9fa5]/.test(r.json?.error || ""), `${r.status} ${r.json?.error}`);
  r = await api("POST", "/api/batch/run", { hostIds: [h1], command: "   " });
  assert("空 command → 400 中文错误", r.status === 400 && /[\u4e00-\u9fa5]/.test(r.json?.error || ""), `${r.status} ${r.json?.error}`);
  r = await api("POST", "/api/batch/run", { hostIds: [h1, "host_doesnotexist"], command: "echo hi" });
  assert("不存在 hostId → 400 中文错误", r.status === 400 && /不存在/.test(r.json?.error || ""), `${r.status} ${r.json?.error}`);

  // 3. 正常执行（去重 + 顺序）
  r = await api("POST", "/api/batch/run", {
    hostIds: [h1, h2, h1],
    command: "echo batch-ok && hostname && uname -s",
    timeoutMs: 10000,
  });
  assert("POST /api/batch/run → 202 {executionId, execution}", r.status === 202 && /^batch_[0-9a-f]{16}$/.test(r.json?.executionId || "") && r.json?.execution?.total === 2, `${r.status} ${JSON.stringify(r.json).slice(0, 200)}`);
  const okId = r.json?.executionId;
  assert("execution 初始 results 顺序与 hostIds 一致（去重）", r.json?.execution?.results?.map((x) => x.hostId).join(",") === `${h1},${h2}`, JSON.stringify(r.json?.execution?.results?.map((x) => x.hostId)));

  // 轮询进度：应能看到 running → done
  let sawRunning = false;
  let progressed = false;
  {
    const start = Date.now();
    while (Date.now() - start < 15000) {
      const g = await api("GET", `/api/batch/executions/${okId}`);
      const ex = g.json?.execution;
      if (ex?.status === "running") sawRunning = true;
      if (ex && ex.finished > 0 && ex.status === "running") progressed = true;
      if (ex?.status !== "running") break;
      await sleep(80);
    }
  }
  let exec = await pollExecution(okId, (e) => e.status !== "running");
  assert("正常执行完成 status=done", exec?.status === "done", exec?.status);
  assert("正常执行 finished=total=2", exec?.finished === 2 && exec?.total === 2, `${exec?.finished}/${exec?.total}`);
  assert("两台主机均 success + exitCode 0 + stdout 含 batch-ok", exec?.results?.every((x) => x.status === "success" && x.exitCode === 0 && x.stdout.includes("batch-ok") && typeof x.durationMs === "number"), JSON.stringify(exec?.results?.map((x) => ({ s: x.status, c: x.exitCode, o: x.stdout.slice(0, 40) }))));
  assert("hostName / host 正确填充", exec?.results?.[0]?.hostName === "batch-test-A" && exec?.results?.[0]?.host === "127.0.0.1", `${exec?.results?.[0]?.hostName} ${exec?.results?.[0]?.host}`);
  console.log(`INFO  轮询观测: sawRunning=${sawRunning} progressed=${progressed}`);

  // 4. 退出码非 0 → error + exitCode 3
  r = await api("POST", "/api/batch/run", { hostIds: [h1], command: "echo out-line; echo err-line >&2; exit 3", timeoutMs: 10000 });
  exec = await pollExecution(r.json?.executionId, (e) => e.status !== "running");
  const e3 = exec?.results?.[0];
  assert("exit 3 → status=error, exitCode=3, 保留 stdout/stderr", e3?.status === "error" && e3?.exitCode === 3 && e3?.stdout.includes("out-line") && e3?.stderr.includes("err-line") && /3/.test(e3?.error || ""), JSON.stringify(e3));

  // 5. 超时 → timeout
  r = await api("POST", "/api/batch/run", { hostIds: [h2], command: "sleep 5", timeoutMs: 1500 });
  const t0 = Date.now();
  exec = await pollExecution(r.json?.executionId, (e) => e.status !== "running", 15000);
  const elapsed = Date.now() - t0;
  assert("sleep 5 timeoutMs 1500 → timeout + 中文 error", exec?.results?.[0]?.status === "timeout" && /超时/.test(exec?.results?.[0]?.error || "") && elapsed < 4500, JSON.stringify({ status: exec?.results?.[0]?.status, error: exec?.results?.[0]?.error, elapsed }));

  // 6. 取消测试：sleep 8，400ms 后 cancel
  r = await api("POST", "/api/batch/run", { hostIds: [h1, h2], command: "sleep 8", timeoutMs: 20000, concurrency: 1 });
  const cancelId = r.json?.executionId;
  assert("取消测试创建成功", r.status === 202 && cancelId, `${r.status}`);
  await sleep(400);
  const mid = await api("GET", `/api/batch/executions/${cancelId}`);
  assert("取消前执行处于 running", mid.json?.execution?.status === "running", mid.json?.execution?.status);
  const c = await api("POST", `/api/batch/executions/${cancelId}/cancel`);
  assert("cancel 返回 {ok:true, canceled:true, execution}", c.status === 200 && c.json?.ok === true && c.json?.canceled === true && c.json?.execution, JSON.stringify(c.json).slice(0, 200));
  exec = await pollExecution(cancelId, (e) => e.status !== "running", 10000);
  assert("取消后 execution.status=canceled 且 canceled=true", exec?.status === "canceled" && exec?.canceled === true, JSON.stringify({ status: exec?.status, canceled: exec?.canceled }));
  assert("取消后 finished=total=2", exec?.finished === 2 && exec?.total === 2, `${exec?.finished}/${exec?.total}`);
  const cancelledRunning = exec?.results?.find((x) => x.hostId === h1);
  const cancelledPending = exec?.results?.find((x) => x.hostId === h2);
  assert("正在执行的主机标记 error 且 error 含「已取消」/「中断」", cancelledRunning?.status === "error" && /取消/.test(cancelledRunning?.error || ""), JSON.stringify({ s: cancelledRunning?.status, e: cancelledRunning?.error }));
  assert("未开始的主机标记 error 且 error=任务已取消，未执行", cancelledPending?.status === "error" && cancelledPending?.error === "任务已取消，未执行", JSON.stringify({ s: cancelledPending?.status, e: cancelledPending?.error }));
  // 取消已完成任务
  const c2 = await api("POST", `/api/batch/executions/${okId}/cancel`);
  assert("取消已完成任务 → alreadyDone=true, canceled=false", c2.status === 200 && c2.json?.ok === true && c2.json?.canceled === false && c2.json?.alreadyDone === true, JSON.stringify(c2.json).slice(0, 120));
  // 不存在任务
  const c3 = await api("POST", "/api/batch/executions/batch_0000000000000000/cancel");
  assert("取消不存在任务 → 404", c3.status === 404, `${c3.status}`);
  const g404 = await api("GET", "/api/batch/executions/batch_0000000000000000");
  assert("GET 不存在任务 → 404", g404.status === 404, `${g404.status}`);

  // 6b. 输出截断（200KB stdout / 64KB stderr）
  r = await api("POST", "/api/batch/run", { hostIds: [h1], command: "head -c 250000 /dev/zero | tr '\\0' 'a'; head -c 90000 /dev/zero | tr '\\0' 'b' >&2", timeoutMs: 20000 });
  exec = await pollExecution(r.json?.executionId, (e) => e.status !== "running", 25000);
  const tr = exec?.results?.[0];
  assert("stdout 截断到 200KB 并带截断提示", tr?.status === "success" && tr?.stdout?.includes("输出过长已截断") && Buffer.byteLength(tr.stdout) <= 200 * 1024 + 200, `len=${Buffer.byteLength(tr?.stdout || "")}`);
  assert("stderr 截断到 64KB 并带截断提示", tr?.stderr?.includes("输出过长已截断") && Buffer.byteLength(tr.stderr) <= 64 * 1024 + 200, `len=${Buffer.byteLength(tr?.stderr || "")}`);

  // 7. 历史列表
  const list = await api("GET", "/api/batch/executions?limit=20");
  const items = list.json?.executions || [];
  assert("GET /api/batch/executions 返回摘要数组", list.status === 200 && Array.isArray(items) && items.length >= 5, `count=${items.length}`);
  const okSum = items.find((x) => x.id === okId);
  assert("历史摘要包含正常执行且 counts 正确", okSum?.status === "done" && okSum?.counts?.success === 2 && okSum?.counts?.error === 0 && okSum?.counts?.timeout === 0 && okSum?.counts?.pending === 0 && okSum?.counts?.running === 0 && Array.isArray(okSum?.hosts) && okSum.hosts.length === 2, JSON.stringify(okSum?.counts));
  assert("历史摘要不含完整 stdout", okSum && !("results" in okSum) && !("stdout" in (okSum.hosts?.[0] || {})), Object.keys(okSum || {}).join(","));
  const cancelSum = items.find((x) => x.id === cancelId);
  assert("历史摘要包含取消执行（status=canceled, counts.error=2）", cancelSum?.status === "canceled" && cancelSum?.counts?.error === 2 && cancelSum?.canceled === true, JSON.stringify({ s: cancelSum?.status, c: cancelSum?.counts }));
  const sortedDesc = items.every((x, i) => i === 0 || String(items[i - 1].startedAt) >= String(x.startedAt));
  assert("历史按 startedAt 倒序", sortedDesc);

  // 8. 审计
  const audit = await api("GET", "/api/audit?type=command&limit=100");
  const events = audit.json?.events || [];
  const ev = events.find((e) => e.meta?.executionId === okId);
  assert("审计含 command 事件且带 meta.executionId/total", Boolean(ev) && /^批量执行: echo batch-ok /.test(ev?.message || "") && /\(2 台主机\)$/.test(ev?.message || "") && ev?.meta?.total === 2, JSON.stringify(ev?.message));
  assert("审计 meta 含 success/error/timeout 计数", ev && "success" in (ev.meta || {}) && "error" in (ev.meta || {}) && "timeout" in (ev.meta || {}), JSON.stringify(ev?.meta || {}));

  // 9. 重启后历史仍在（可选）
  if (!NO_RESTART_CHECK) {
    await stopServer();
    startServer();
    const healthy2 = await waitHealth();
    assert("服务重启成功", healthy2);
    const list2 = await api("GET", "/api/batch/executions?limit=20");
    const got = (list2.json?.executions || []).find((x) => x.id === okId);
    assert("重启后历史从 SQLite 恢复", Boolean(got) && got?.status === "done" && got?.counts?.success === 2, JSON.stringify(got?.counts));
    const detail2 = await api("GET", `/api/batch/executions/${okId}`);
    assert("重启后仍可查看执行详情（含 stdout）", detail2.status === 200 && detail2.json?.execution?.results?.[0]?.stdout?.includes("batch-ok"), `${detail2.status}`);
  }
}

try {
  await main();
} catch (err) {
  check("未捕获异常", false, err instanceof Error ? err.stack || err.message : String(err));
} finally {
  // 清理主机、数据目录、服务
  if (createdHostIds.length) {
    for (const id of createdHostIds) {
      try {
        await api("DELETE", `/api/hosts/${id}`);
      } catch {
        /* ignore */
      }
    }
  }
  await stopServer();
  try {
    fs.rmSync(DATA_DIR, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
}

const failed = results.filter((r) => !r.ok);
console.log("\n================ 批量执行验证摘要 ================");
console.log(`总计 ${results.length} 项，通过 ${results.length - failed.length} 项，失败 ${failed.length} 项`);
if (failed.length) {
  for (const f of failed) console.log(`  FAIL: ${f.name}${f.detail ? ` — ${f.detail}` : ""}`);
  console.log("结果: FAIL");
  process.exitCode = 1;
} else {
  console.log("结果: PASS");
}
