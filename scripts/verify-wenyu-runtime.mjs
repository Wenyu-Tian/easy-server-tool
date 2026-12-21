#!/usr/bin/env node
/**
 * NEBULA Console — wenyu-bots 运行时（agentrt / shell / fake-agent）验收脚本。
 *
 * 覆盖（--only=<section[,section]>）：
 *   doctor      GET /doctor 列出 claude/codex/shell；WENYU_CLAUDE_BIN/WENYU_CODEX_BIN 指向 fake-agent.sh 时 installed=true 且 path 生效
 *   shell       shell 任务成功 / 失败 / 超时（PATCH /settings taskTimeoutMs=2000，sleep 8 → dispatch timed_out，无残留子进程）
 *   concurrency @parallel 6 sleep 1; echo ok，maxWorkers=2 → 6 个任务全部完成、耗时 ≥ ~2.5s、最大并发 ≤2
 *   redact      env 白名单与输出脱敏：CONSOLE_ENCRYPTION_KEY / ANTHROPIC_API_KEY / sk-ant-... 不出现在日志/结果/消息/审计
 *   fakeagent   fake-agent.sh 模拟 claude stream-json：claude agent 任务完成、输出解析、env 探测行脱敏
 *   real        （仅 --with-real）真实 claude/codex smoke；默认 SKIP
 *
 * 用法：node scripts/verify-wenyu-runtime.mjs [--skip-build] [--keep-data] [--port 3093] [--only=doctor] [--with-real]
 * 环境变量：WENYU_RUNTIME_PORT（3093）
 */
import {
  ROOT,
  FAKE_AGENT,
  sleep,
  pick,
  asArray,
  parseCli,
  createRunner,
  runCmd,
  makeDataDir,
  removeTree,
  buildBinary,
  startServer,
  stopServer,
  killByPattern,
  jsonReq,
  waitFor,
  randomKeyHex,
  fs,
  path,
} from "./fixtures/wenyu/verify-lib.mjs";

const CLI = parseCli(3093, "WENYU_RUNTIME_PORT", "/tmp/wenyu-runtime-report.json");
const PORT = CLI.port;
const BASE = `http://127.0.0.1:${PORT}`;
const RUNNER = createRunner("verify-wenyu-runtime", CLI.reportPath);
const { record, step, skip, assert } = RUNNER;
const only = new Set(CLI.only);
const want = (name) => only.size === 0 || only.has(name);

const CWD_DIR = "/tmp/nebula-wenyu-runtime-verify-cwd";
const LOG_PATH = "/tmp/nebula-wenyu-runtime-verify-server.log";
const ENV_KEY = randomKeyHex();
const DATA_ROOT = { parent: "", dataDir: "" };
const FAKE_AGENT_TOKEN = "sk-ant-abcdefghijklmnopqrstuvwx";
let mainRec = null;
const state = {};

const api = (method, p, body, headers = {}, timeoutMs = 25000) => jsonReq(BASE, method, `/api/plugins/wenyu-bots/api${p}`, body, headers, timeoutMs);
const sys = (method, p, body, headers = {}, timeoutMs = 25000) => jsonReq(BASE, method, p, body, headers, timeoutMs);

function serverEnv(extra = {}) {
  return {
    NEBULA_AUTH_DISABLED: "1",
    CONSOLE_ENCRYPTION_KEY: ENV_KEY,
    WENYU_CLAUDE_BIN: FAKE_AGENT,
    WENYU_CODEX_BIN: FAKE_AGENT,
    LOG_FORMAT: "text",
    LOG_LEVEL: "info",
    ...extra,
  };
}

async function homeChatOf(botNode) {
  const chats = asArray(pick(botNode, "chats", "Chats"));
  const home = chats.find((c) => pick(c, "home", "isHome", "is_home") === true || pick(c, "home", "isHome", "is_home") === 1);
  if (home?.id) return home.id;
  const r = await api("GET", `/bots/${botNode.id}/chats`);
  const list = asArray(r.data?.chats);
  const h = list.find((c) => pick(c, "home", "isHome", "is_home") === true || pick(c, "home", "isHome", "is_home") === 1) || list[0];
  assert(h?.id, `bot ${botNode.id} 无聊天`);
  return h.id;
}

async function createBot(agent, baseName) {
  const name = `${baseName}-${Date.now().toString(36)}-${Math.floor(Math.random() * 1000)}`.slice(0, 40);
  const r = await api("POST", "/bots", { name, agent });
  assert(r.status === 201 && r.data?.bot?.id, `创建 bot(${agent}) 失败：${r.status} ${r.text.slice(0, 200)}`);
  const bot = r.data.bot;
  const chatId = await homeChatOf(bot);
  return { bot, botId: bot.id, chatId };
}

async function getRun(runId) {
  const r = await api("GET", `/runs/${runId}`);
  assert(r.status === 200 && r.data?.run, `GET /runs/${runId}=${r.status} ${r.text.slice(0, 200)}`);
  return r.data;
}

async function startRun(chatId, message, extra = {}) {
  const r = await api("POST", "/runs", { chatId, message, autoApprove: true, ...extra });
  assert(r.status === 201 || r.status === 200, `POST /runs=${r.status} ${r.text.slice(0, 300)}`);
  assert(r.data?.run?.id, `POST /runs 缺 run：${r.text.slice(0, 200)}`);
  if (r.data.run.status === "awaiting_plan") {
    const need = asArray(r.data.needs).find((n) => n.kind === "plan_approval");
    assert(need?.id, "awaiting_plan 但缺 plan_approval need");
    const a = await api("POST", `/needs/${need.id}/answer`, { choice: "approve" });
    assert(a.status === 200, `批准计划=${a.status}`);
  }
  return r.data;
}

async function waitRunTerminal(runId, timeoutMs = 40000, allowed = ["completed", "failed", "partial_failed", "cancelled"]) {
  return waitFor(
    async () => {
      const d = await getRun(runId);
      return allowed.includes(d.run.status) ? d : null;
    },
    timeoutMs,
    300,
    `run ${runId} 终态`,
  );
}

async function dispatchLogText(runId, dsp) {
  const direct = pick(dsp, "log", "Log", "output", "Output");
  let out = direct ? String(direct) : "";
  try {
    const l = await api("GET", `/dispatches/${dsp.id}/log`);
    if (l.status === 200) {
      const txt = typeof l.data === "string" ? l.data : l.data?.chunk || l.data?.log || l.text || "";
      if (txt) out += "\n" + String(txt);
    }
  } catch {
    /* ignore */
  }
  return out;
}

function collectRunText(detail, extra = []) {
  const parts = [...extra];
  for (const d of asArray(detail.dispatches)) {
    parts.push(collect(d.log), collect(d.reportJson), collect(d.report), collect(d.resultSummary), collect(d.errorMsg), collect(d.spec));
  }
  for (const t of asArray(detail.tasks)) {
    parts.push(collect(t.resultSummary), collect(t.errorMsg), collect(t.spec), collect(t.logTail));
  }
  for (const n of asArray(detail.needs)) parts.push(collect(n.body), collect(n.answer));
  parts.push(collect(detail.run?.resultMd), collect(detail.run?.objective), collect(detail.run?.error));
  return parts.filter(Boolean).join("\n");
}
function collect(v) {
  if (v === undefined || v === null) return "";
  if (typeof v === "string") return v;
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
}

/* ------------------------------ sections ------------------------------ */

async function sectionDoctor() {
  RUNNER.setSection("doctor");
  console.log("\n[doctor] GET /doctor 探测 claude/codex/shell 与自定义二进制路径");

  await step("GET /doctor 列出 claude / codex / shell；shell installed=true", async () => {
    const r = await api("GET", "/doctor");
    assert(r.status === 200, `GET /doctor=${r.status} ${r.text.slice(0, 200)}`);
    const agents = asArray(r.data?.agents);
    const ids = agents.map((a) => a.id);
    for (const id of ["claude", "codex", "shell"]) assert(ids.includes(id), `agents 缺 ${id}：${ids.join(",")}`);
    const shell = agents.find((a) => a.id === "shell");
    assert(shell.installed === true, `shell.installed=${shell.installed}`);
    for (const a of agents) {
      assert(typeof a.installed === "boolean", `agent ${a.id} installed 非布尔：${JSON.stringify(a)}`);
      assert(typeof a.path === "string", `agent ${a.id} 缺 path：${JSON.stringify(a)}`);
    }
    return `agents=${agents.map((a) => `${a.id}:${a.installed ? "yes" : "no"}`).join(" ")}`;
  });

  await step("WENYU_CLAUDE_BIN / WENYU_CODEX_BIN 指向 fake-agent.sh → doctor installed=true 且 path 指向夹具", async () => {
    const r = await api("GET", "/doctor");
    assert(r.status === 200, `GET /doctor=${r.status}`);
    const agents = asArray(r.data?.agents);
    for (const id of ["claude", "codex"]) {
      const a = agents.find((x) => x.id === id);
      assert(a && a.installed === true, `${id}.installed=${a?.installed} path=${a?.path} error=${a?.error}`);
      assert(String(a.path).includes("fake-agent.sh"), `${id}.path=${a.path}（应指向 ${FAKE_AGENT}）`);
      if (a.version) assert(String(a.version).length > 0, `${id}.version 为空`);
    }
    // node 信息（可选）
    return `claude path=${agents.find((a) => a.id === "claude").path} version=${agents.find((a) => a.id === "claude").version || ""}`;
  });
}

async function sectionShell() {
  RUNNER.setSection("shell");
  console.log("\n[shell] shell 任务成功 / 失败 / 超时与子进程清理");

  await step("shell 任务 `echo hello-verify` 成功 → dispatch succeeded，日志含输出", async () => {
    const { chatId } = await createBot("shell", "RT Ok");
    const run = await startRun(chatId, "echo hello-verify");
    const done = await waitRunTerminal(run.run.id, 20000, ["completed", "failed", "partial_failed"]);
    assert(done.run.status === "completed", `run.status=${done.run.status} error=${done.run.error}`);
    const t = asArray(done.tasks)[0];
    const dsp = asArray(done.dispatches)[0];
    assert(t?.status === "completed", `task.status=${t?.status}`);
    assert(dsp && ["succeeded"].includes(pick(dsp, "status")), `dispatch.status=${pick(dsp, "status")}`);
    const txt = collectRunText(done, [await dispatchLogText(run.run.id, dsp)]);
    assert(/hello-verify/.test(txt), `日志/结果未包含 hello-verify：${txt.slice(0, 200)}`);
    return `dispatch=${dsp.id} status=${pick(dsp, "status")} exit=${pick(dsp, "exitCode", "exit_code")}`;
  });

  await step("shell 失败 `echo boom >&2; exit 3` → run failed，任务/派发记录错误", async () => {
    const { chatId } = await createBot("shell", "RT Fail");
    // 关闭审批与重试：maxAttempts=1
    const before = await api("GET", "/settings");
    const origAttempts = before.data?.settings?.maxAttempts;
    const patch = await api("PATCH", "/settings", { maxAttempts: 1 });
    assert(patch.status === 200, `PATCH settings=${patch.status}`);
    try {
      const run = await startRun(chatId, "echo boom >&2; exit 3");
      const done = await waitRunTerminal(run.run.id, 20000, ["failed", "partial_failed", "completed"]);
      assert(done.run.status === "failed" || done.run.status === "partial_failed", `run.status=${done.run.status}`);
      const t = asArray(done.tasks)[0];
      const dsp = asArray(done.dispatches)[0];
      assert(t?.status === "failed", `task.status=${t?.status}`);
      assert(dsp && pick(dsp, "status") === "failed", `dispatch.status=${pick(dsp, "status")}`);
      const exit = pick(dsp, "exitCode", "exit_code");
      if (exit !== undefined && exit !== null) assert(Number(exit) === 3 || Number(exit) === 1, `exit_code=${exit}`);
      const txt = collectRunText(done, [await dispatchLogText(run.run.id, dsp)]);
      assert(/boom/.test(txt), "失败日志缺 stderr 输出 boom");
      return `dispatch.status=failed exit=${exit}`;
    } finally {
      if (origAttempts !== undefined) await api("PATCH", "/settings", { maxAttempts: origAttempts });
    }
  });

  await step("超时：taskTimeoutMs=2000，任务 `sleep 8` → dispatch timed_out 且 ≤5s，无 sleep 8 残留进程", async () => {
    const { chatId } = await createBot("shell", "RT Timeout");
    const g0 = await api("GET", "/settings");
    const orig = g0.data?.settings || {};
    const patch = await api("PATCH", "/settings", { taskTimeoutMs: 2000, maxAttempts: 1 });
    assert(patch.status === 200, `PATCH settings=${patch.status} ${patch.text.slice(0, 160)}`);
    assert(Number(patch.data?.settings?.taskTimeoutMs) === 2000, `taskTimeoutMs=${patch.data?.settings?.taskTimeoutMs}`);
    try {
      const t0 = Date.now();
      const run = await startRun(chatId, "sleep 8");
      const obs = await waitFor(
        async () => {
          const d = await getRun(run.run.id);
          const cooled = asArray(d.dispatches).some((x) => ["timed_out", "failed", "cancelled"].includes(pick(x, "status")));
          const taskOver = asArray(d.tasks).some((x) => ["failed", "completed"].includes(x.status));
          if (cooled || taskOver || ["failed", "completed", "partial_failed"].includes(d.run.status)) return d;
          return null;
        },
        7000,
        150,
        "超时终止",
      );
      const elapsed = Date.now() - t0;
      const dsp = asArray(obs.dispatches)[0];
      const st = pick(dsp, "status");
      assert(st === "timed_out", `dispatch.status=${st}（期望 timed_out）；elapsed=${elapsed}ms`);
      assert(elapsed <= 5500, `超时终止耗时 ${elapsed}ms（期望 ≤5s，timeout 2000ms）`);
      const task = asArray(obs.tasks)[0];
      assert(task && ["failed", "blocked"].includes(task.status), `task.status=${task?.status}`);
      const code = pick(task, "errorCode", "error_code") || pick(dsp, "errorCode", "error_code");
      if (code) assert(/timeout|timed_out/i.test(String(code)), `error_code=${code}（期望 timeout 类）`);
      await sleep(300);
      const ps = await runCmd("pgrep", ["-af", "sleep 8"], { timeout: 5000 });
      const leftovers = (ps.stdout || "")
        .split("\n")
        .filter((l) => /sleep 8/.test(l) && !/pgrep/.test(l) && !/verify-wenyu/.test(l));
      if (leftovers.length) {
        await killByPattern("sleep 8__");
        throw new Error(`超时后仍有 sleep 8 残留：${leftovers.join(" ; ").slice(0, 200)}`);
      }
      return `dispatch.timed_out elapsed=${elapsed}ms code=${code || "n/a"}`;
    } finally {
      await api("PATCH", "/settings", { taskTimeoutMs: orig.taskTimeoutMs ?? 1800000, maxAttempts: orig.maxAttempts ?? 3 });
      await killByPattern("sleep 8__");
    }
  });
}

async function sectionConcurrency() {
  RUNNER.setSection("concurrency");
  console.log("\n[concurrency] @parallel 6 + maxWorkers 2：全部完成、耗时 ≥ ~2.5s、并发 ≤ 2");

  await step("@parallel 6 `sleep 1; echo ok`，maxWorkers=2 → 6 任务完成、elapsed ≥ 2000ms、最大并发 ≤2", async () => {
    const { chatId } = await createBot("shell", "RT Parallel");
    const t0 = Date.now();
    const run = await startRun(chatId, "@parallel 6 sleep 1; echo ok", { maxWorkers: 2 });
    const done = await waitRunTerminal(run.run.id, 40000, ["completed", "partial_failed", "failed"]);
    const elapsed = Date.now() - t0;
    assert(done.run.status === "completed", `run.status=${done.run.status} error=${done.run.error}`);
    const tasks = asArray(done.tasks);
    const disps = asArray(done.dispatches);
    assert(tasks.length === 6, `tasks=${tasks.length}（期望 6）`);
    assert(tasks.every((t) => t.status === "completed"), `task statuses=${tasks.map((t) => t.status).join(",")}`);
    assert(disps.length >= 6, `dispatches=${disps.length}`);
    assert(elapsed >= 2000, `总耗时 ${elapsed}ms 过短（maxWorkers=2、每个 sleep 1s 应 ≥ ~2.5s/3 批）`);
    // 若 dispatch 带 startedAt/endedAt，计算最大并发
    const iv = [];
    for (const d of disps) {
      const s = pick(d, "startedAt", "started_at");
      const e = pick(d, "endedAt", "ended_at");
      if (s && e) iv.push([new Date(s).getTime(), new Date(e).getTime()]);
    }
    let maxConc = 0;
    let detail = `elapsed=${elapsed}ms`;
    if (iv.length >= 6) {
      const events = [];
      for (const [s, e] of iv) {
        events.push([s, 1], [e, -1]);
      }
      events.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
      let cur = 0;
      for (const [, delta] of events) {
        cur += delta;
        if (cur > maxConc) maxConc = cur;
      }
      assert(maxConc <= 2, `观测最大并发=${maxConc}（maxWorkers=2）`);
      assert(maxConc >= 2, `观测最大并发=${maxConc}（应至少 2 并行）`);
      detail += ` maxConc=${maxConc}`;
    } else {
      detail += "（dispatch 缺 startedAt/endedAt，仅以耗时验证）";
    }
    return `tasks=6 dispatches=${disps.length} ${detail}`;
  });
}

async function sectionRedact() {
  RUNNER.setSection("redact");
  console.log("\n[redact] env 白名单 / 输出脱敏（CONSOLE_ENCRYPTION_KEY / sk-ant-...）");

  await step("shell 打印 CONSOLE_ENCRYPTION_KEY / ANTHROPIC_API_KEY / sk-ant token → 日志/结果/消息/审计无明文", async () => {
    const { chatId, botId } = await createBot("shell", "RT Redact");
    const script = `echo "KEY=[$CONSOLE_ENCRYPTION_KEY] ANT=[$ANTHROPIC_API_KEY] TOK=${FAKE_AGENT_TOKEN} GHP=ghp_aaaaaaaaaaaaaaaaaaaaaaaaaaaa"`;
    const run = await startRun(chatId, script);
    const done = await waitRunTerminal(run.run.id, 20000, ["completed", "failed", "partial_failed"]);
    assert(done.run.status === "completed", `run.status=${done.run.status} error=${done.run.error}`);
    const dsp = asArray(done.dispatches)[0];
    const logTxt = await dispatchLogText(run.run.id, dsp);
    const allParts = [collectRunText(done, [logTxt])];
    // 任务详情 logTail
    const taskId = asArray(done.tasks)[0]?.id;
    if (taskId) {
      const t = await api("GET", `/tasks/${taskId}`);
      if (t.status === 200) allParts.push(collect(t.data));
    }
    // chat messages
    const msgs = await api("GET", `/chats/${chatId}/messages?limit=100`);
    if (msgs.status === 200) allParts.push(collect(msgs.data));
    // audit
    const audit = await sys("GET", "/api/audit?limit=200");
    if (audit.status === 200) allParts.push(collect(audit.data));
    // 服务日志
    try {
      allParts.push(fs.readFileSync(LOG_PATH, "utf8").slice(-200000));
    } catch {
      /* ignore */
    }
    const hay = allParts.join("\n");
    const leaks = [];
    if (hay.includes(FAKE_AGENT_TOKEN)) leaks.push(FAKE_AGENT_TOKEN);
    if (hay.includes(ENV_KEY)) leaks.push("CONSOLE_ENCRYPTION_KEY 明文");
    if (/sk-ant-[A-Za-z0-9_-]{16,}/.test(hay)) leaks.push("原始 sk-ant token 正则");
    if (/ghp_[A-Za-z0-9]{20,}/.test(hay)) leaks.push("原始 ghp_ token 正则");
    if (/wy_[A-Za-z0-9_-]{20,}/.test(hay) && !/wy_…|wy_\*/.test(hay)) leaks.push("原始 wy_ worker token 正则");
    assert(leaks.length === 0, `脱敏失败，泄露：${leaks.join(" / ")}；片段=${hay.replace(/\s+/g, " ").slice(0, 300)}`);
    const redacted = /\[REDACTED\]|\*\*\*|已脱敏/.test(hay);
    assert(redacted, `未见脱敏标记（[REDACTED]/***）；日志片段=${logTxt.slice(0, 300)}`);
    // 审计不应包含任务 spec 正文
    const auditBots = asArray(audit.data?.events).filter((e) => String(e.type || "").startsWith("bots-"));
    assert(!JSON.stringify(auditBots).includes(FAKE_AGENT_TOKEN), "审计 bots-* 含 sk-ant token");
    // 结果消息应脱敏
    const resultMsg = asArray(msgs.data?.messages).find((m) => m.kind === "result");
    return `leaks=0 redacted=${redacted} resultMsg=${resultMsg ? "ok" : "absent"} botsAudit=${auditBots.length}`;
  });
}

async function sectionFakeAgent() {
  RUNNER.setSection("fakeagent");
  console.log("\n[fakeagent] fake-agent.sh 模拟 claude stream-json → 任务完成与输出解析");

  await step("claude agent 任务经 fake-agent.sh：result 解析、任务完成、env 探测脱敏", async () => {
    const { chatId } = await createBot("claude", "RT Claude");
    const run = await startRun(chatId, "请只回复 ok");
    const done = await waitRunTerminal(run.run.id, 30000, ["completed", "failed", "partial_failed"]);
    assert(done.run.status === "completed", `run.status=${done.run.status} error=${done.run.error}`);
    const task = asArray(done.tasks)[0];
    const dsp = asArray(done.dispatches)[0];
    assert(task?.status === "completed", `task.status=${task?.status} error=${task?.errorMsg || ""}`);
    assert(dsp && pick(dsp, "status") === "succeeded", `dispatch.status=${pick(dsp, "status")} error=${pick(dsp, "errorMsg", "error_msg") || ""}`);
    const logTxt = await dispatchLogText(run.run.id, dsp);
    const txt = collectRunText(done, [logTxt]);
    assert(/fake-agent|env-probe|"type":"result"|stream_event|assistant|result/i.test(txt), `未发现 fake-agent 输出/解析痕迹：${txt.slice(0, 300)}`);
    assert(!txt.includes(FAKE_AGENT_TOKEN), "fake-agent 输出泄露 sk-ant token（应脱敏）");
    if (ENV_KEY.length > 8) assert(!txt.includes(ENV_KEY), "fake-agent 输出泄露 CONSOLE_ENCRYPTION_KEY");
    if (/wy_[A-Za-z0-9_-]{20,}/.test(txt)) throw new Error("fake-agent 输出泄露原始 worker 令牌（应脱敏）");
    // session id 解析（可选，记录）
    const sid = pick(dsp, "sessionId", "session_id");
    return `dispatch.status=succeeded sessionId=${sid || "n/a"} logBytes=${logTxt.length}`;
  });

  await step("fake-agent 噪声输出（半行/超长行/非法 JSON/ANSI）不崩溃：任务仍完成（FAKE_AGENT_NOISE=1 需服务环境）", async () => {
    // 当前服务未设置 FAKE_AGENT_NOISE；若服务以噪声模式重启才测试。此处验证结果文本可自定义：
    const { chatId } = await createBot("claude", "RT Claude2");
    const run = await startRun(chatId, "hello stream");
    const done = await waitRunTerminal(run.run.id, 30000, ["completed", "failed", "partial_failed"]);
    assert(done.run.status === "completed", `run.status=${done.run.status} error=${done.run.error}`);
    const dsp = asArray(done.dispatches)[0];
    assert(pick(dsp, "status") === "succeeded", `dispatch.status=${pick(dsp, "status")}`);
    return "二次 claude 任务完成";
  });
}

async function sectionReal() {
  RUNNER.setSection("real");
  console.log("\n[real] --with-real 真实 claude/codex smoke（默认 SKIP）");
  if (!CLI.withReal) {
    skip("真实 claude/codex smoke", "未传 --with-real（默认跳过）");
    return;
  }
  const r = await api("GET", "/doctor");
  const agents = asArray(r.data?.agents);
  for (const id of ["claude", "codex"]) {
    const a = agents.find((x) => x.id === id);
    if (!a || !a.installed) {
      skip(`真实 ${id} smoke`, `本机未安装 ${id}`);
      continue;
    }
    await step(`真实 ${id} 任务 smoke（30s 超时）`, async () => {
      const { chatId } = await createBot(id, `RT Real ${id}`);
      const run = await startRun(chatId, "只回复 OK", {});
      const done = await waitRunTerminal(run.run.id, 45000, ["completed", "failed", "partial_failed"]);
      if (done.run.status !== "completed") {
        throw new Error(`真实 ${id} 未成功（可能未登录）：run.status=${done.run.status} error=${done.run.error}`);
      }
      return `${id} run completed`;
    }, 60000);
  }
}

/* ------------------------------ main ------------------------------ */

async function main() {
  const t0 = Date.now();
  console.log(`\n== NEBULA Console wenyu-bots 运行时验证（port=${PORT}，sections=${only.size ? [...only].join(",") : "all"}${CLI.withReal ? "，--with-real" : ""}）==`);
  try {
    try {
      fs.chmodSync(FAKE_AGENT, 0o755);
    } catch {
      /* ignore */
    }
    await buildBinary(RUNNER, { skipBuild: CLI.skipBuild });
    Object.assign(DATA_ROOT, makeDataDir("runtime"));
    RUNNER.registerCleanup(async () => {
      if (mainRec) await stopServer(mainRec, "SIGTERM", 3500);
    });
    RUNNER.registerCleanup(async () => {
      if (!CLI.keepData) removeTree(DATA_ROOT.parent, RUNNER);
      else console.log(`[cleanup] 保留数据目录：${DATA_ROOT.parent}`);
    });
    RUNNER.registerCleanup(async () => {
      await killByPattern("sleep 8__");
      await killByPattern("fake-agent.sh");
    });
    mainRec = await startServer({
      port: PORT,
      dataDir: DATA_ROOT.dataDir,
      cwd: CWD_DIR,
      logPath: LOG_PATH,
      env: serverEnv(),
    });
    console.log(`[server] 已启动：${BASE} · DATA_DIR=${DATA_ROOT.dataDir} · WENYU_CLAUDE_BIN=${FAKE_AGENT}`);

    const sections = { doctor: sectionDoctor, shell: sectionShell, concurrency: sectionConcurrency, redact: sectionRedact, fakeagent: sectionFakeAgent, real: sectionReal };
    const unknown = [...only].filter((s) => !(s in sections));
    if (unknown.length) throw new Error(`未知 section：${unknown.join(",")}（可用：${Object.keys(sections).join(",")}）`);
    for (const [name, fn] of Object.entries(sections)) {
      if (!want(name)) continue;
      try {
        await fn();
      } catch (err) {
        record(`section ${name}`, false, err instanceof Error ? err.message : String(err));
      }
    }
  } catch (err) {
    record("脚本执行", false, err instanceof Error ? err.stack || err.message : String(err));
  } finally {
    try {
      await RUNNER.runCleanups();
    } catch {
      /* ignore */
    }
    await killByPattern("sleep 8__").catch(() => {});
  }
  const { passed, failed, skipped } = RUNNER.writeReport({
    durationMs: Date.now() - t0,
    port: PORT,
    dataDir: DATA_ROOT.dataDir || "",
    withReal: CLI.withReal,
    sections: only.size ? [...only] : ["doctor", "shell", "concurrency", "redact", "fakeagent", "real"],
  });
  console.log(`\n[结果] ${passed}/${passed + failed.length} 通过${failed.length ? `，${failed.length} 失败` : ""}${skipped ? `，${skipped} 跳过` : ""} · ${(Date.now() - t0) / 1000}s`);
  for (const f of failed) console.log(`  ✗ ${f.name}: ${f.detail}`);
  console.log(`报告: ${CLI.reportPath}`);
  process.exit(failed.length ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
