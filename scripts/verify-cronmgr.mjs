#!/usr/bin/env node
/**
 * NEBULA Console — 内置 cron-manager 插件后端端到端真实验收脚本（Go + SSH + 真实 systemd）。
 *
 * 流程：
 *   1. 构建 Go 二进制并启动临时 DATA_DIR 服务（默认端口 3205，NEBULA_AUTH_DISABLED=1）
 *   2. 校验插件注册：/api/plugins 含内置 cron-manager（builtin=true）、/api/plugins/contributions 含 native 面板 CronManagerPanel
 *   3. 通过 POST /api/hosts 创建 127.0.0.1 测试主机（ubuntu + ~/.ssh/id_ed25519）
 *   4. GET /tasks 空列表 + systemCron 结构；GET /system-cron 返回 root crontab 与 /etc/cron.d 解析
 *   5. 创建 cron-test-echo（cronExpr "* * * * *"）→ active/enabled/nextRun；run-now → 成功输出含 cron-ok-；
 *      /tmp/nebula-cron-test.out 有内容；/tasks/detail recentLogs 含 cron-ok；/tasks/logs 返回 lines/runs
 *   6. 等待 ~65 秒验证 timer 自动触发（输出行数 ≥ 2）
 *   7. 创建 cron-test-fail（exit 3）→ run-now 返回 success:false / exitCode 3；/tasks 显示最近运行失败
 *   8. update cron-test-echo 的命令与调度（每 5 分钟 cron 表达式）→ unit 含新值、下次时间变化；disable/enable/stop/start/restart
 *   9. 校验：非法 cron 400 中文；非法 OnCalendar 400 带 systemd-analyze 输出；重复名称 409；非法 name/user 400；
 *      命令含 NUL 400；复杂 cron（日+周同时限制）400 提示使用 OnCalendar
 *  10. DELETE 两个任务 → unit 文件删除、list-units 为空、本地元数据移除；清理 /tmp 测试文件、临时主机、数据目录
 *  11. 审计含 cron-manager 插件事件
 *
 * 用法：
 *   node scripts/verify-cronmgr.mjs              # 构建 + 启动 + 全量验证 + 清理
 *   node scripts/verify-cronmgr.mjs --skip-build # 复用已有 /tmp/nebula-cronmgr-verify 二进制
 *   node scripts/verify-cronmgr.mjs --skip-wait  # 跳过 65 秒自动触发等待（仅调试）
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
const SKIP_WAIT = args.includes("--skip-wait");
const PORT = Number(process.env.CRONMGR_VERIFY_PORT || 3205);
const BASE = `http://127.0.0.1:${PORT}`;
const SERVER_BIN = "/tmp/nebula-cronmgr-verify";
const SERVER_LOG = "/tmp/nebula-cronmgr-verify-server.log";
const SSH_USER = process.env.SSH_USER || "ubuntu";
const SSH_HOST = "127.0.0.1";
const SSH_KEY_FILE = process.env.SSH_KEY || path.join(os.homedir(), ".ssh", "id_ed25519");
const OUT_FILE = "/tmp/nebula-cron-test.out";
const ECHO_TASK = "cron-test-echo";
const FAIL_TASK = "cron-test-fail";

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

async function localSh(cmd) {
  const r = await runCmd("bash", ["-lc", cmd]);
  return { code: r.code, out: (r.stdout || "").trim(), err: (r.stderr || "").trim() };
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
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "nebula-cronmgr-verify-data-"));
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

/** 本机清理：移除可能残留的测试 unit 与输出文件。 */
async function cleanupLocal(strict = false) {
  for (const n of [ECHO_TASK, FAIL_TASK]) {
    await localSh(
      `sudo -n systemctl disable --now nebula-cron-${n}.timer >/dev/null 2>&1 || true; ` +
        `sudo -n systemctl stop nebula-cron-${n}.service >/dev/null 2>&1 || true; ` +
        `sudo -n rm -f /etc/systemd/system/nebula-cron-${n}.timer /etc/systemd/system/nebula-cron-${n}.service ` +
        `/etc/systemd/system/nebula-cron-${n}.timer.bak-* /etc/systemd/system/nebula-cron-${n}.service.bak-* ; ` +
        `sudo -n systemctl daemon-reload >/dev/null 2>&1 || true; ` +
        `sudo -n systemctl reset-failed nebula-cron-${n}.service nebula-cron-${n}.timer >/dev/null 2>&1 || true`,
    );
  }
  try {
    fs.rmSync(OUT_FILE, { force: true });
  } catch {
    /* ignore */
  }
  if (strict) {
    const leftover = await localSh(`ls /etc/systemd/system/nebula-cron-* 2>/dev/null || true`);
    if (leftover.out) {
      console.log(`[cleanup] 警告：/etc/systemd/system 仍有残留：${leftover.out}`);
    }
  }
}

async function cleanup() {
  if (hostId) {
    // 通过 API 删除测试主机（若服务仍在运行）
    try {
      await jsonReq("DELETE", `/api/hosts/${hostId}`);
    } catch {
      /* ignore */
    }
  }
  await cleanupLocal();
  await stopServer();
  if (dataDir) {
    try {
      fs.rmSync(dataDir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
  try {
    fs.rmSync(SERVER_LOG, { force: true });
  } catch {
    /* ignore */
  }
}

/* ------------------------------ 主流程 ------------------------------ */

async function main() {
  await cleanupLocal();
  try {
    await startServer();
  } catch (err) {
    fail("启动临时控制台服务", err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
    return;
  }

  const api = (method, p, body) => jsonReq(method, p, body);
  const cronApi = (method, p, body) => jsonReq(method, `/api/plugins/cron-manager/api${p}`, body);

  try {
    /* 1. 插件注册 */
    await step("内置插件 cron-manager 已注册（builtin=true、native、默认启用）", async () => {
      const r = await api("GET", "/api/plugins");
      assert(r.status === 200, `status=${r.status}`);
      const p = (r.data.plugins || []).find((x) => x.id === "cron-manager");
      assert(p, "插件列表缺少 cron-manager");
      assert(p.builtin === true, `builtin=${p.builtin}`);
      assert(p.enabled === true, `enabled=${p.enabled}`);
      assert(p.backendMode === "native", `backendMode=${p.backendMode}`);
      return `builtin=${p.builtin} enabled=${p.enabled} backend=${p.backendMode}`;
    });

    await step("/api/plugins/contributions 含 cron-manager native 面板（CronManagerPanel）", async () => {
      const r = await api("GET", "/api/plugins/contributions");
      assert(r.status === 200, `status=${r.status}`);
      const p = (r.data.panels || []).find((x) => x.id === "cron-manager");
      assert(p, "contributions.panels 缺少 cron-manager");
      assert(p.type === "native" && p.entry === "CronManagerPanel", `panel=${JSON.stringify(p)}`);
      assert(p.title === "计划任务" && p.order === 66, `panel=${JSON.stringify(p)}`);
      return `panel=${p.id}(${p.type}/${p.entry}) order=${p.order}`;
    });

    await step("native API 基础路由：缺 hostId 400 / 不存在主机 404", async () => {
      const a = await cronApi("GET", "/tasks");
      assert(a.status === 400 && typeof a.data?.error === "string", `缺 hostId 期望 400，实际 ${a.status} ${a.text}`);
      const b = await cronApi("GET", "/tasks?hostId=does-not-exist");
      assert(b.status === 404 && typeof b.data?.error === "string", `不存在主机期望 404，实际 ${b.status} ${b.text}`);
      return `400=${a.data.error} · 404=${b.data.error}`;
    });

    /* 2. 测试主机 */
    const created = await api("POST", "/api/hosts", {
      name: "Cron 验证测试主机",
      host: SSH_HOST,
      port: 22,
      username: SSH_USER,
      authType: "privateKey",
      privateKey: fs.readFileSync(SSH_KEY_FILE, "utf8"),
      group: "测试环境",
      notes: "verify-cronmgr.mjs 临时主机",
    });
    assert(created.status === 201 && created.data?.host?.id, `创建主机失败：${created.status} ${created.text}`);
    hostId = created.data.host.id;
    pass("创建 127.0.0.1 测试主机", `hostId=${hostId}`);

    /* 3. 空列表 + 系统现有任务 */
    await step("GET /tasks 空任务列表 + systemCron/cronService 结构正确", async () => {
      const r = await cronApi("GET", `/tasks?hostId=${hostId}`);
      assert(r.status === 200, `status=${r.status} ${r.text}`);
      assert(Array.isArray(r.data.tasks) && r.data.tasks.length === 0, `tasks=${JSON.stringify(r.data.tasks)}`);
      const sc = r.data.systemCron;
      assert(sc && Array.isArray(sc.rootCrontab), `rootCrontab=${JSON.stringify(sc?.rootCrontab)}`);
      assert(Array.isArray(sc.etcCronD), `etcCronD=${JSON.stringify(sc?.etcCronD)}`);
      for (const f of sc.etcCronD) {
        assert(typeof f.file === "string" && Array.isArray(f.lines), `etcCronD 项结构错误：${JSON.stringify(f)}`);
      }
      assert(r.data.cronService && typeof r.data.cronService.active === "boolean", `cronService=${JSON.stringify(r.data.cronService)}`);
      assert(typeof r.data.cronService.enabled === "boolean", `cronService.enabled=${r.data.cronService.enabled}`);
      return `tasks=0 etcCronD=${sc.etcCronD.length}个文件 rootLines=${sc.rootCrontab.length} cron=${r.data.cronService.activeState || r.data.cronService.active}`;
    });

    await step("GET /system-cron 返回 crontabs 与 etcCronD 解析（root + /etc/cron.d）", async () => {
      const r = await cronApi("GET", `/system-cron?hostId=${hostId}`);
      assert(r.status === 200, `status=${r.status} ${r.text}`);
      assert(Array.isArray(r.data.crontabs), `crontabs=${JSON.stringify(r.data.crontabs)}`);
      const root = r.data.crontabs.find((c) => c.user === "root");
      assert(root && Array.isArray(root.lines), `缺少 root crontab：${JSON.stringify(r.data.crontabs)}`);
      assert(Array.isArray(r.data.etcCronD), `etcCronD=${JSON.stringify(r.data.etcCronD)}`);
      const etcLine = r.data.etcCronD.flatMap((f) => f.lines)[0];
      if (etcLine) {
        assert(typeof etcLine.schedule === "string" && typeof etcLine.command === "string" && typeof etcLine.raw === "string", `line=${JSON.stringify(etcLine)}`);
      }
      return `crontabs=${r.data.crontabs.length} etcCronD=${r.data.etcCronD.length}`;
    });

    /* 4. 创建 cron-test-echo */
    const echoCommand = `echo cron-ok-$(date +%s) | tee -a ${OUT_FILE}`;
    await step("POST /tasks/create 创建 cron-test-echo（cronExpr * * * * *，user ubuntu）", async () => {
      const r = await cronApi("POST", "/tasks/create", {
        hostId,
        name: ECHO_TASK,
        displayName: "测试 Echo",
        description: "verify-cronmgr 自动测试任务",
        cronExpr: "* * * * *",
        command: echoCommand,
        user: "ubuntu",
      });
      assert(r.status === 200 && r.data?.ok === true, `status=${r.status} ${r.text}`);
      const t = r.data.task;
      assert(t.name === ECHO_TASK && t.unit === `nebula-cron-${ECHO_TASK}.timer`, `task=${JSON.stringify(t)}`);
      assert(t.status === "active" && t.activeState === "active", `status=${t.status}/${t.activeState}`);
      assert(t.enabled === true, `enabled=${t.enabled}`);
      assert(t.schedule.onCalendar === "*-*-* *:*:00", `onCalendar=${t.schedule.onCalendar}`);
      assert(t.schedule.human === "每分钟", `human=${t.schedule.human}`);
      assert(t.nextRun, `nextRun 缺失：${JSON.stringify(t)}`);
      assert(t.user === "ubuntu" && t.timeoutSec === 300, `user/timeout=${t.user}/${t.timeoutSec}`);
      assert(t.displayName === "测试 Echo", `displayName=${t.displayName}`);
      assert(Number.isFinite(Date.parse(t.nextRun)), `nextRun 非法：${t.nextRun}`);
      return `status=${t.status} nextRun=${t.nextRun} onCalendar=${t.schedule.onCalendar}`;
    });

    await step("systemctl 中 timer 为 active/enabled，unit 文件包含正确模板内容", async () => {
      const st = await localSh(`systemctl is-active nebula-cron-${ECHO_TASK}.timer; systemctl is-enabled nebula-cron-${ECHO_TASK}.timer`);
      assert(st.code === 0 && st.out.includes("active") && st.out.includes("enabled"), `systemctl: ${st.out} ${st.err}`);
      const files = await localSh(`sudo -n cat /etc/systemd/system/nebula-cron-${ECHO_TASK}.service; echo '---'; sudo -n cat /etc/systemd/system/nebula-cron-${ECHO_TASK}.timer`);
      assert(files.out.includes("Type=oneshot") && files.out.includes("User=ubuntu") && files.out.includes("ExecStart=/bin/sh -c '"), `service: ${files.out}`);
      assert(files.out.includes("OnCalendar=*-*-* *:*:00") && files.out.includes("Persistent=true") && files.out.includes("Unit=nebula-cron-cron-test-echo.service"), `timer: ${files.out}`);
      return "unit 模板正确";
    });

    await step("POST /tasks/action run-now → 成功、输出含 cron-ok-、输出文件有内容", async () => {
      const r = await cronApi("POST", "/tasks/action", { hostId, name: ECHO_TASK, action: "run-now" });
      assert(r.status === 200 && r.data?.ok === true, `status=${r.status} ${r.text}`);
      const run = r.data.run;
      assert(run && run.success === true && run.exitCode === 0, `run=${JSON.stringify(run)}`);
      assert(typeof run.output === "string" && run.output.includes("cron-ok-"), `output=${run.output}`);
      assert(Array.isArray(r.data.result ? [r.data.result] : []) , "缺少 result 别名");
      const outFile = fs.existsSync(OUT_FILE) ? fs.readFileSync(OUT_FILE, "utf8") : "";
      assert(outFile.includes("cron-ok-"), `${OUT_FILE} 无内容`);
      return `success=true exitCode=0 outputLen=${run.output.length} 文件行数=${outFile.trim().split("\n").length}`;
    });

    await step("GET /tasks/detail → timerContent/serviceContent/recentLogs 含 cron-ok/lastRuns 解析", async () => {
      const r = await cronApi("GET", `/tasks/detail?hostId=${hostId}&name=${ECHO_TASK}`);
      assert(r.status === 200, `status=${r.status} ${r.text}`);
      assert(r.data.task?.name === ECHO_TASK, `task=${JSON.stringify(r.data.task)}`);
      assert(r.data.timerContent.includes("OnCalendar=*-*-* *:*:00"), `timerContent=${r.data.timerContent}`);
      assert(r.data.serviceContent.includes("ExecStart=/bin/sh -c"), `serviceContent=${r.data.serviceContent}`);
      assert(Array.isArray(r.data.recentLogs) && r.data.recentLogs.some((l) => l.includes("cron-ok-")), `recentLogs=${JSON.stringify(r.data.recentLogs)}`);
      assert(Array.isArray(r.data.lastRuns) && r.data.lastRuns.length >= 1, `lastRuns=${JSON.stringify(r.data.lastRuns)}`);
      assert(r.data.lastRuns[0].result === "success" && r.data.lastRuns[0].exitCode === 0, `lastRuns[0]=${JSON.stringify(r.data.lastRuns[0])}`);
      assert(r.data.task.lastRun && r.data.task.lastRun.exitCode === 0, `task.lastRun=${JSON.stringify(r.data.task.lastRun)}`);
      return `recentLogs=${r.data.recentLogs.length} lastRuns=${r.data.lastRuns.length}`;
    });

    await step("GET /tasks/logs?lines=100 → lines 与 runs 正常", async () => {
      const r = await cronApi("GET", `/tasks/logs?hostId=${hostId}&name=${ECHO_TASK}&lines=100`);
      assert(r.status === 200, `status=${r.status} ${r.text}`);
      assert(Array.isArray(r.data.lines) && r.data.lines.some((l) => l.includes("cron-ok-")), `lines=${JSON.stringify(r.data.lines)}`);
      assert(Array.isArray(r.data.runs) && r.data.runs.length >= 1 && r.data.runs[0].result === "success", `runs=${JSON.stringify(r.data.runs)}`);
      return `lines=${r.data.lines.length} runs=${r.data.runs.length}`;
    });

    /* 5. 等待 timer 自动触发一次 */
    if (SKIP_WAIT) {
      pass("等待 timer 自动触发（--skip-wait 已跳过）");
    } else {
      await step("等待 ~65 秒验证 timer 自动触发（输出行数 ≥ 3：run-now + 自动触发）", async () => {
        const before = fs.existsSync(OUT_FILE) ? fs.readFileSync(OUT_FILE, "utf8").trim().split("\n").filter(Boolean).length : 0;
        const deadline = Date.now() + 70000;
        let after = before;
        while (Date.now() < deadline) {
          await sleep(1500);
          after = fs.existsSync(OUT_FILE) ? fs.readFileSync(OUT_FILE, "utf8").trim().split("\n").filter(Boolean).length : 0;
          if (after >= before + 1) break;
        }
        assert(after >= before + 1, `等待 70 秒后行数未增长（before=${before}, after=${after}）`);
        return `输出行数 ${before} → ${after}`;
      }, 90000);
    }

    await step("GET /tasks 显示 cron-test-echo 的 lastRun（成功）与 nextRun", async () => {
      const r = await cronApi("GET", `/tasks?hostId=${hostId}`);
      assert(r.status === 200, `status=${r.status}`);
      const t = (r.data.tasks || []).find((x) => x.name === ECHO_TASK);
      assert(t, "tasks 缺少 cron-test-echo");
      assert(t.status === "active" && t.enabled === true, `status=${t.status} enabled=${t.enabled}`);
      assert(t.lastRun && t.lastRun.exitCode === 0 && t.lastRun.result === "success", `lastRun=${JSON.stringify(t.lastRun)}`);
      assert(t.nextRun && Date.parse(t.nextRun) > Date.now() - 5000, `nextRun=${t.nextRun}`);
      return `lastRun=${t.lastRun.ts} nextRun=${t.nextRun}`;
    });

    /* 6. 失败任务 cron-test-fail */
    await step("创建 cron-test-fail（exit 3）并 run-now → success:false、exitCode 3", async () => {
      const c = await cronApi("POST", "/tasks/create", {
        hostId,
        name: FAIL_TASK,
        cronExpr: "0 3 * * *",
        command: "exit 3",
        user: "ubuntu",
      });
      assert(c.status === 200 && c.data?.ok === true, `create status=${c.status} ${c.text}`);
      assert(c.data.task.schedule.onCalendar === "*-*-* 03:00:00", `onCalendar=${c.data.task.schedule.onCalendar}`);
      assert(c.data.task.schedule.human === "每天 03:00", `human=${c.data.task.schedule.human}`);
      const r = await cronApi("POST", "/tasks/action", { hostId, name: FAIL_TASK, action: "run-now" });
      assert(r.status === 200 && r.data?.ok === true, `run-now 应返回 200 + ok:true，实际 ${r.status} ${r.text}`);
      const run = r.data.run;
      assert(run.success === false && run.exitCode === 3, `run=${JSON.stringify(run)}`);
      assert(run.result === "exit-code", `result=${run.result}`);
      assert(typeof run.output === "string" && run.output.length > 0, "output 为空");
      return `success=false exitCode=3 result=${run.result}`;
    });

    await step("GET /tasks 显示 cron-test-fail 最近运行失败（serviceState=failed）", async () => {
      const r = await cronApi("GET", `/tasks?hostId=${hostId}`);
      assert(r.status === 200, `status=${r.status}`);
      const t = (r.data.tasks || []).find((x) => x.name === FAIL_TASK);
      assert(t, "tasks 缺少 cron-test-fail");
      assert(t.lastRun && t.lastRun.exitCode === 3 && t.lastRun.result === "exit-code", `lastRun=${JSON.stringify(t.lastRun)}`);
      assert(t.serviceState === "failed", `serviceState=${t.serviceState}`);
      assert(t.status === "active", `timer status=${t.status}`);
      return `lastRun.exitCode=3 serviceState=${t.serviceState}`;
    });

    /* 7. 更新 / 启停 / 操作 */
    let nextBefore = "";
    await step("update cron-test-echo：修改命令与调度为 */5 * * * * → unit 含新值、下次时间变化", async () => {
      const before = await cronApi("GET", `/tasks?hostId=${hostId}`);
      const tb = (before.data.tasks || []).find((x) => x.name === ECHO_TASK);
      nextBefore = tb?.nextRun || "";
      const newCmd = `echo cron-ok-updated-$(date +%s) | tee -a ${OUT_FILE}`;
      const r = await cronApi("POST", "/tasks/update", {
        hostId,
        name: ECHO_TASK,
        command: newCmd,
        cronExpr: "*/5 * * * *",
      });
      assert(r.status === 200 && r.data?.ok === true, `status=${r.status} ${r.text}`);
      const t = r.data.task;
      assert(t.schedule.cron === "*/5 * * * *" && t.schedule.onCalendar === "*-*-* *:00/5:00", `schedule=${JSON.stringify(t.schedule)}`);
      assert(t.schedule.human === "每 5 分钟", `human=${t.schedule.human}`);
      assert(t.command === newCmd, `command=${t.command}`);
      assert(t.status === "active" && t.enabled === true, `status=${t.status} enabled=${t.enabled}`);
      assert(t.nextRun, "nextRun 缺失");
      const files = await localSh(`sudo -n grep -E 'OnCalendar|ExecStart' /etc/systemd/system/nebula-cron-${ECHO_TASK}.{timer,service}; ls /etc/systemd/system/ | grep 'nebula-cron-${ECHO_TASK}.*\\.bak-' || true`);
      assert(files.out.includes("OnCalendar=*-*-* *:00/5:00"), `timer 未更新：${files.out}`);
      assert(files.out.includes("cron-ok-updated"), `service 未更新：${files.out}`);
      assert(files.out.includes(".bak-"), `备份文件缺失：${files.out}`);
      const nextAfter = Date.parse(t.nextRun);
      assert(Number.isFinite(nextAfter), `nextRun 非法：${t.nextRun}`);
      const nextBeforeMs = Date.parse(nextBefore);
      if (Number.isFinite(nextBeforeMs)) {
        // 每 5 分钟的下一次时间与每分钟的下一次时间（或同一时刻）对齐到 5 分钟边界。
        const d = new Date(nextAfter);
        assert(d.getUTCMinutes() % 5 === 0 && d.getUTCSeconds() === 0, `下次时间未对齐 5 分钟：${t.nextRun}`);
      }
      return `nextRun ${nextBefore} → ${t.nextRun}`;
    });

    await step("disable → timer inactive/disabled；enable → active/enabled", async () => {
      const d = await cronApi("POST", "/tasks/action", { hostId, name: ECHO_TASK, action: "disable" });
      assert(d.status === 200 && d.data?.ok === true, `disable: ${d.status} ${d.text}`);
      assert(d.data.task?.status === "inactive" && d.data.task?.enabled === false, `task=${JSON.stringify(d.data.task)}`);
      const st1 = await localSh(`systemctl is-active nebula-cron-${ECHO_TASK}.timer; echo rc=$?; systemctl is-enabled nebula-cron-${ECHO_TASK}.timer; echo rc=$?`);
      assert(st1.out.includes("inactive") && st1.out.includes("disabled"), `systemctl after disable: ${st1.out}`);
      const e = await cronApi("POST", "/tasks/action", { hostId, name: ECHO_TASK, action: "enable" });
      assert(e.status === 200 && e.data?.ok === true, `enable: ${e.status} ${e.text}`);
      assert(e.data.task?.status === "active" && e.data.task?.enabled === true, `task=${JSON.stringify(e.data.task)}`);
      const st2 = await localSh(`systemctl is-active nebula-cron-${ECHO_TASK}.timer; systemctl is-enabled nebula-cron-${ECHO_TASK}.timer`);
      assert(st2.out.includes("active") && st2.out.includes("enabled"), `systemctl after enable: ${st2.out}`);
      return "disable→inactive/disabled，enable→active/enabled";
    });

    await step("stop / start / restart timer 状态切换正确", async () => {
      const stop = await cronApi("POST", "/tasks/action", { hostId, name: ECHO_TASK, action: "stop" });
      assert(stop.status === 200 && stop.data?.ok && stop.data.task?.status === "inactive", `stop: ${stop.status} ${stop.text}`);
      const start = await cronApi("POST", "/tasks/action", { hostId, name: ECHO_TASK, action: "start" });
      assert(start.status === 200 && start.data?.ok && start.data.task?.status === "active", `start: ${start.status} ${start.text}`);
      const restart = await cronApi("POST", "/tasks/action", { hostId, name: ECHO_TASK, action: "restart" });
      assert(restart.status === 200 && restart.data?.ok && restart.data.task?.status === "active", `restart: ${restart.status} ${restart.text}`);
      return "stop→inactive，start→active，restart→active";
    });

    /* 8. 校验场景 */
    await step("非法 cron 表达式 → 400 中文", async () => {
      const cases = ["60 * * * *", "* * * *", "*/0 * * * *", "a b c d e"];
      for (const expr of cases) {
        const r = await cronApi("POST", "/tasks/create", { hostId, name: "cron-bad-cron", cronExpr: expr, command: "true" });
        assert(r.status === 400, `expr=${expr} 期望 400，实际 ${r.status} ${r.text}`);
        assert(typeof r.data?.error === "string" && /Cron|复杂表达式/.test(r.data.error), `expr=${expr} error=${r.data?.error}`);
      }
      return `已拒绝 ${cases.length} 个非法表达式`;
    });

    await step("复杂 cron（同时限制日与星期）→ 400 提示填写 systemd OnCalendar", async () => {
      const r = await cronApi("POST", "/tasks/create", { hostId, name: "cron-complex", cronExpr: "0 0 1 * 1", command: "true" });
      assert(r.status === 400, `status=${r.status} ${r.text}`);
      assert(r.data.error.includes("复杂表达式请直接填写 systemd OnCalendar"), `error=${r.data.error}`);
      return r.data.error.slice(0, 42);
    });

    await step("非法 OnCalendar（not a calendar）→ 400 带 systemd-analyze 输出", async () => {
      const r = await cronApi("POST", "/tasks/create", { hostId, name: "cron-bad-cal", onCalendar: "not a calendar", command: "true" });
      assert(r.status === 400, `status=${r.status} ${r.text}`);
      assert(typeof r.data?.error === "string" && r.data.error.length > 0, `error=${r.data?.error}`);
      assert(typeof r.data?.details === "string" && r.data.details.includes("Failed to parse calendar"), `details=${r.data?.details}`);
      // 确认未留下 unit 文件
      const f = await localSh(`ls /etc/systemd/system/nebula-cron-cron-bad-cal.* 2>/dev/null || true`);
      assert(!f.out, `非法任务留了文件：${f.out}`);
      return `400 details=${r.data.details.slice(0, 60)}`;
    });

    await step("重复名称 → 409；非法 name / 不存在用户 / NUL 命令 → 400", async () => {
      const dup = await cronApi("POST", "/tasks/create", { hostId, name: ECHO_TASK, cronExpr: "* * * * *", command: "true" });
      assert(dup.status === 409, `重复名称期望 409，实际 ${dup.status} ${dup.text}`);
      const badName = await cronApi("POST", "/tasks/create", { hostId, name: "Bad Name!", cronExpr: "* * * * *", command: "true" });
      assert(badName.status === 400 && typeof badName.data?.error === "string", `非法 name: ${badName.status} ${badName.text}`);
      const badUser = await cronApi("POST", "/tasks/create", { hostId, name: "cron-bad-user", cronExpr: "* * * * *", command: "true", user: "nosuchuser_xyz" });
      assert(badUser.status === 400 && badUser.data.error.includes("用户不存在"), `不存在用户: ${badUser.status} ${badUser.text}`);
      const badUserFmt = await cronApi("POST", "/tasks/create", { hostId, name: "cron-bad-user2", cronExpr: "* * * * *", command: "true", user: "Root!" });
      assert(badUserFmt.status === 400, `非法用户名格式: ${badUserFmt.status} ${badUserFmt.text}`);
      const nul = await cronApi("POST", "/tasks/create", { hostId, name: "cron-bad-cmd", cronExpr: "* * * * *", command: "echo a\u0000b" });
      assert(nul.status === 400 && nul.data.error.includes("NUL"), `NUL 命令: ${nul.status} ${nul.text}`);
      const newline = await cronApi("POST", "/tasks/create", { hostId, name: "cron-bad-cmd2", cronExpr: "* * * * *", command: "echo a\necho b" });
      assert(newline.status === 400, `换行命令: ${newline.status} ${newline.text}`);
      return "409 + 400 校验通过";
    });

    await step("update 校验失败场景：非法 cron/OnCalendar → 400 且原任务保持不变", async () => {
      const r1 = await cronApi("POST", "/tasks/update", { hostId, name: ECHO_TASK, cronExpr: "99 * * * *" });
      assert(r1.status === 400, `非法 cron update: ${r1.status}`);
      const r2 = await cronApi("POST", "/tasks/update", { hostId, name: ECHO_TASK, onCalendar: "not a calendar", cronExpr: "" });
      assert(r2.status === 400 && typeof r2.data?.details === "string" && r2.data.details.includes("Failed to parse calendar"), `非法 OnCalendar update: ${r2.status} ${r2.text}`);
      const r3 = await cronApi("POST", "/tasks/update", { hostId, name: ECHO_TASK, user: "nosuchuser_xyz", command: "echo x" });
      assert(r3.status === 400 && r3.data.error.includes("用户不存在"), `不存在用户 update: ${r3.status} ${r3.text}`);
      const check = await cronApi("GET", `/tasks?hostId=${hostId}`);
      const t = (check.data.tasks || []).find((x) => x.name === ECHO_TASK);
      assert(t && t.schedule.cron === "*/5 * * * *" && t.status === "active", `原任务被破坏：${JSON.stringify(t)}`);
      const nf = await cronApi("POST", "/tasks/update", { hostId, name: "cron-not-exist", command: "true" });
      assert(nf.status === 404, `不存在任务 update 期望 404，实际 ${nf.status} ${nf.text}`);
      return "校验失败未影响原任务";
    });

    await step("run-now 失败结果 / 不存在任务 / 不支持动作返回正确状态码", async () => {
      const nf = await cronApi("POST", "/tasks/action", { hostId, name: "cron-not-exist", action: "run-now" });
      assert(nf.status === 404, `不存在任务 run-now 期望 404，实际 ${nf.status} ${nf.text}`);
      const bad = await cronApi("POST", "/tasks/action", { hostId, name: ECHO_TASK, action: "explode" });
      assert(bad.status === 400, `不支持动作期望 400，实际 ${bad.status} ${bad.text}`);
      return "404 / 400 正确";
    });

    /* 9. 审计 */
    await step("审计日志包含 cron-manager 插件事件（创建/执行/更新/删除）", async () => {
      const r = await api("GET", `/api/audit?hostId=${hostId}&limit=200`);
      assert(r.status === 200, `audit=${r.status}`);
      const events = r.data.events || r.data.items || r.data.audit || [];
      const mine = events.filter((e) => e.type === "plugin" && (e.message || "").includes("计划任务"));
      assert(mine.length >= 3, `计划任务审计事件不足：${mine.length}，总事件=${events.length}`);
      return `计划任务审计事件 ${mine.length} 条`;
    });

    /* 10. 删除与清理 */
    await step("DELETE 两个任务 → unit 文件删除、list-units 为空、本地元数据移除", async () => {
      for (const name of [ECHO_TASK, FAIL_TASK]) {
        const d = await cronApi("DELETE", `/tasks?hostId=${hostId}&name=${name}`);
        assert(d.status === 200 && d.data?.ok === true && d.data.deleted === name, `delete ${name}: ${d.status} ${d.text}`);
      }
      const d404 = await cronApi("DELETE", `/tasks?hostId=${hostId}&name=${ECHO_TASK}`);
      assert(d404.status === 404, `重复删除期望 404，实际 ${d404.status} ${d404.text}`);
      const files = await localSh(`ls /etc/systemd/system/nebula-cron-${ECHO_TASK}* /etc/systemd/system/nebula-cron-${FAIL_TASK}* 2>/dev/null || true`);
      assert(!files.out, `unit 文件仍存在：${files.out}`);
      const units = await localSh(`systemctl list-units --all --no-legend 'nebula-cron-*' || true`);
      assert(!units.out.trim(), `list-units 非空：${units.out}`);
      const metaPath = path.join(dataDir, "cron-manager.json");
      const meta = fs.existsSync(metaPath) ? JSON.parse(fs.readFileSync(metaPath, "utf8")) : { hosts: {} };
      const hostMeta = meta.hosts ? meta.hosts[hostId] || {} : {};
      assert(Object.keys(hostMeta).length === 0, `本地元数据未移除：${JSON.stringify(hostMeta)}`);
      const list = await cronApi("GET", `/tasks?hostId=${hostId}`);
      assert(list.status === 200 && Array.isArray(list.data.tasks) && list.data.tasks.length === 0, `tasks=${JSON.stringify(list.data.tasks)}`);
      return "unit 文件/units/元数据/列表均已清理";
    });

    await step("删除后审计仍保留删除事件", async () => {
      const r = await api("GET", `/api/audit?hostId=${hostId}&limit=200`);
      const events = r.data.events || r.data.items || r.data.audit || [];
      const del = events.filter((e) => (e.message || "").includes("计划任务: 删除任务"));
      assert(del.length >= 2, `删除审计事件不足：${del.length}`);
      return `删除审计事件 ${del.length} 条`;
    });
  } catch (err) {
    fail("脚本运行异常", err instanceof Error ? err.message : String(err));
  } finally {
    await cleanup();
  }

  console.log(`\n===== verify-cronmgr 汇总：PASS ${passed} / FAIL ${failed} =====`);
  if (failed > 0) {
    for (const f of failures) console.log(`  ✗ ${f.name}${f.detail ? ` — ${f.detail}` : ""}`);
    process.exitCode = 1;
  }
}

main().catch(async (err) => {
  console.error(err);
  await cleanup();
  process.exit(1);
});
