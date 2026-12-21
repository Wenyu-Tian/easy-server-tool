#!/usr/bin/env node
/**
 * NEBULA Console — 内置 wenyu-bots 插件后端主验收脚本（Go + shell agent + 本地 Webhook 接收服务）。
 *
 * 覆盖（可用 --only=<section[,section]> 过滤）：
 *   reg            插件注册 / contributions 面板 / API 根 / 禁用 409 / 重新启用后 Lifecycle.Start
 *   lifecycle      /health ok、内置不可卸载 400、SSE 首帧 retry
 *   data           Bot / Chat / Message（clientMsgId 幂等、分页、已读）/ 项目 / 工作区（删除失败 + 重试）
 *                  / 搜索 / settings / doctor 基本 CRUD
 *   orchestration  计划审批（@parallel 2）→ 批准 → 完成与结果消息；单任务自动运行；@step 顺序依赖；
 *                  exit 1 重试（maxAttempts 3）+ /tasks/{id}/retry；delete_failed 不自动重试；取消 sleep 20
 *   needs          /worker/ask → pending → answer（二次 409）→ worker 收到答案；deny；waitMs 500 超时 202
 *   worker         worker 令牌校验（无/伪造 401）、report 路径、越权 /runs /secrets 401/403、令牌吊销
 *   restart        kill -9 后同数据目录重启 → dispatch lost(host_restart)，任务重试/完成，服务正常启动
 *   audit          /api/audit 含 bots-run / bots-dispatch / bots-approve
 *   notify         webhook 通道 + 本地 18200 接收器：签名、事件头、outbox sent、/notify/test
 *   auth           另起关闭 NEBULA_AUTH_DISABLED 的服务：401 / CSRF 403 / Bearer / EventSource
 *
 * 用法：
 *   node scripts/verify-wenyu.mjs [--skip-build] [--keep-data] [--port 3091] [--only=reg,data]
 * 环境变量：WENYU_PORT（3091）、WENYU_WEBHOOK_PORT（18200）
 */
import http from "node:http";
import { spawn } from "node:child_process";
import {
  ROOT,
  isPortOpen,
  WORKER_CALL,
  FAKE_WORKER,
  sleep,
  pick,
  asArray,
  opt,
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
  hmacHex,
  randomKeyHex,
  fs,
  path,
  os,
} from "./fixtures/wenyu/verify-lib.mjs";

const CLI = parseCli(3091, "WENYU_PORT", "/tmp/wenyu-report.json");
const PORT = CLI.port;
const HOOK_PORT = Number(process.env.WENYU_WEBHOOK_PORT || 18200);
const AUTH_PASSWORD = "WenyuAuth#2026";
const BIN = "/tmp/nebula-wenyu-verify";
const RUNNER = createRunner("verify-wenyu", CLI.reportPath);
const { record, step, skip, assert } = RUNNER;
const only = new Set(CLI.only);
const want = (name) => only.size === 0 || only.has(name);

const BASE = `http://127.0.0.1:${PORT}`;
const CWD_DIR = "/tmp/nebula-wenyu-verify-cwd";
const LOG_PATH = "/tmp/nebula-wenyu-verify-server.log";
const DATA_ROOT = { parent: "", dataDir: "" };
const ENV_KEY = randomKeyHex();
const TEST_WS_A = "/tmp/nebula-wenyu-ws-a";
const TEST_WS_B = "/tmp/nebula-wenyu-ws-b";
const ASK_OUT = `/tmp/wenyu-ask-out-${process.pid}.json`;
const TOKEN_OUT = `/tmp/wenyu-worker-token-${process.pid}.txt`;
const REPORT_OUT = `/tmp/wenyu-report-out-${process.pid}.txt`;

let mainRec = null;
let authRec = null;
let hookServer = null;
const hookReceived = [];
const state = {};

/* ------------------------------ 小辅助 ------------------------------ */

function subst(s) {
  return String(s)
    .replaceAll("__ROOT__", ROOT)
    .replaceAll("__NODE__", process.execPath)
    .replaceAll("__WORKER_CALL__", WORKER_CALL)
    .replaceAll("__FAKE_WORKER__", FAKE_WORKER);
}

async function api(method, p, body, headers = {}, timeoutMs = 25000) {
  return jsonReq(BASE, method, `/api/plugins/wenyu-bots/api${p}`, body, headers, timeoutMs);
}

async function sys(method, p, body, headers = {}, timeoutMs = 25000) {
  return jsonReq(BASE, method, p, body, headers, timeoutMs);
}

function serverEnv(extra = {}) {
  const env = {
    NEBULA_AUTH_DISABLED: "1",
    CONSOLE_ENCRYPTION_KEY: ENV_KEY,
    LOG_FORMAT: "text",
    LOG_LEVEL: "info",
    ...extra,
  };
  return env;
}

// find home chat id for a bot: prefer embedded chats, else GET /bots/{id}/chats
async function homeChatOf(botNode) {
  const chats = asArray(pick(botNode, "chats", "Chats"));
  const home = chats.find((c) => pick(c, "home", "isHome", "is_home") === true || pick(c, "home", "isHome", "is_home") === 1);
  if (home) return home.id;
  if (chats[0]?.id) return chats[0].id;
  const r = await api("GET", `/bots/${botNode.id}/chats`);
  assert(r.status === 200, `GET /bots/${botNode.id}/chats = ${r.status} ${r.text.slice(0, 200)}`);
  const list = asArray(r.data?.chats);
  const h = list.find((c) => pick(c, "home", "isHome", "is_home") === true || pick(c, "home", "isHome", "is_home") === 1);
  assert(h?.id || list[0]?.id, `bot ${botNode.id} 无聊天`);
  return (h || list[0]).id;
}

async function listChats(botId) {
  const r = await api("GET", `/bots/${botId}/chats`);
  assert(r.status === 200, `GET /bots/${botId}/chats = ${r.status} ${r.text.slice(0, 200)}`);
  return asArray(r.data?.chats);
}

async function createShellBot(baseName) {
  const name = `${baseName}-${Date.now().toString(36)}-${Math.floor(Math.random() * 1000)}`.slice(0, 40);
  const r = await api("POST", "/bots", { name, agent: "shell" });
  assert(r.status === 201 && r.data?.bot?.id, `创建 bot 失败：${r.status} ${r.text.slice(0, 200)}`);
  const bot = r.data.bot;
  const chatId = await homeChatOf(bot);
  return { bot, botId: bot.id, chatId };
}

async function getRun(runId) {
  const r = await api("GET", `/runs/${runId}`);
  assert(r.status === 200 && r.data?.run, `GET /runs/${runId} = ${r.status} ${r.text.slice(0, 200)}`);
  return r.data;
}

async function waitRunTerminal(runId, timeoutMs = 40000, allowed = ["completed", "failed", "partial_failed", "cancelled"]) {
  return waitFor(
    async () => {
      const d = await getRun(runId);
      if (allowed.includes(d.run.status)) return d;
      return null;
    },
    timeoutMs,
    350,
    `run ${runId} 终态(${allowed.join("/")})`,
  );
}

async function startRun(chatId, message, extra = {}) {
  const r = await api("POST", "/runs", { chatId, message, ...extra });
  assert(r.status === 201 || r.status === 200, `POST /runs = ${r.status} ${r.text.slice(0, 300)}`);
  assert(r.data?.run?.id, `POST /runs 未返回 run：${r.text.slice(0, 200)}`);
  return r.data;
}

async function pendingNeeds(query = "") {
  const r = await api("GET", `/needs?status=pending${query ? `&${query}` : ""}`);
  assert(r.status === 200, `GET /needs = ${r.status} ${r.text.slice(0, 200)}`);
  return asArray(r.data?.needs);
}

async function waitPendingNeed(match, timeoutMs = 20000) {
  return waitFor(
    async () => {
      const list = await pendingNeeds();
      return list.find(match) || null;
    },
    timeoutMs,
    300,
    "pending need",
  );
}

async function approveRunIfNeeded(runData) {
  const run = runData.run;
  if (run.status !== "awaiting_plan") return runData;
  const detail = await getRun(run.id);
  let need = asArray(detail.needs).find((n) => (n.kind === "plan_approval" || n.Kind === "plan_approval") && n.status === "pending");
  if (!need) {
    const list = await pendingNeeds(`runId=${run.id}`);
    need = list.find((n) => n.kind === "plan_approval");
  }
  if (!need) {
    const list = await pendingNeeds();
    need = list.find((n) => n.kind === "plan_approval" && (!n.runId || n.runId === run.id));
  }
  assert(need?.id, `run ${run.id} awaiting_plan 但未找到 plan_approval need`);
  const a = await api("POST", `/needs/${need.id}/answer`, { choice: "approve", text: "approve" });
  assert(a.status === 200, `批准计划失败：${a.status} ${a.text.slice(0, 300)}`);
  assert(a.data?.applied !== false, `批准计划 applied=false：${a.text.slice(0, 200)}`);
  return getRun(run.id);
}

function collectStrings(...vals) {
  const out = [];
  for (const v of vals) {
    if (v === undefined || v === null) continue;
    if (typeof v === "string") out.push(v);
    else {
      try {
        out.push(JSON.stringify(v));
      } catch {
        /* ignore */
      }
    }
  }
  return out.join("\n");
}

/* ------------------------------ 段：reg ------------------------------ */

async function sectionReg() {
  RUNNER.setSection("reg");
  console.log("\n[reg] 插件注册 / contributions / 禁用与重新启用");

  let regBotId = "";
  await step("GET /api/plugins 含 wenyu-bots（builtin、enabled、removable=false、native）", async () => {
    const r = await sys("GET", "/api/plugins");
    assert(r.status === 200, `HTTP ${r.status}`);
    const list = asArray(r.data?.plugins);
    const p = list.find((x) => x.id === "wenyu-bots");
    assert(p, `未找到 wenyu-bots（实际：${list.map((x) => x.id).join(",")}）`);
    assert(p.builtin === true, `builtin=${p.builtin}`);
    assert(p.enabled === true, `enabled=${p.enabled}`);
    assert(p.removable === false, `removable=${p.removable}`);
    assert(p.backendMode === "native", `backendMode=${p.backendMode}`);
    return `status=${p.status} version=${p.version} mode=${p.backendMode}`;
  });

  await step("GET /api/plugins/contributions panels 含 wenyu-bots 完整元数据（含 fullBleed）", async () => {
    const r = await sys("GET", "/api/plugins/contributions");
    assert(r.status === 200, `HTTP ${r.status}`);
    const panels = asArray(r.data?.panels);
    const p = panels.find((x) => x.id === "wenyu-bots" && x.pluginId === "wenyu-bots");
    assert(p, `contributions 缺 wenyu-bots 面板（实际：${panels.map((x) => `${x.pluginId}:${x.id}`).join(",")}）`);
    const want = {
      id: "wenyu-bots",
      pluginId: "wenyu-bots",
      title: "Bots",
      category: "extension",
      icon: "Bot",
      color: "#22d3ee",
      order: 72,
      description: "多 bot 会话 · 项目工作区 · 任务编排 · Needs you",
      builtin: true,
      type: "native",
      entry: "WenyuBotsPanel",
      fullBleed: true,
    };
    for (const [k, v] of Object.entries(want)) {
      assert(p[k] === v, `panel.${k}=${JSON.stringify(p[k])}，期望 ${JSON.stringify(v)}`);
    }
    return `description=${p.description}`;
  });

  await step("GET /api/plugins/wenyu-bots/api/ → {plugin, version:1.0.0}", async () => {
    const r = await api("GET", "/");
    assert(r.status === 200, `HTTP ${r.status} ${r.text.slice(0, 200)}`);
    assert(r.data?.plugin === "wenyu-bots", `plugin=${r.data?.plugin}`);
    assert(r.data?.version === "1.0.0", `version=${r.data?.version}`);
    return `endpoints=${asArray(r.data?.endpoints).length}`;
  });

  await step("准备数据（创建 reg-bot）后禁用插件 → API 409、health ok=false", async () => {
    const b = await api("POST", "/bots", { name: "Reg Bot" });
    assert(b.status === 201 && b.data?.bot?.id, `创建 bot 失败：${b.status} ${b.text.slice(0, 200)}`);
    regBotId = b.data.bot.id;
    const dis = await sys("POST", "/api/plugins/wenyu-bots/disable");
    assert(dis.status === 200, `disable=${dis.status} ${dis.text.slice(0, 200)}`);
    const s = await api("GET", "/sidebar");
    assert(s.status === 409, `禁用后 /sidebar 应 409，实际 ${s.status} ${s.text.slice(0, 200)}`);
    const h = await sys("GET", "/api/plugins/wenyu-bots/health");
    assert(h.status === 200, `health=${h.status}`);
    assert(h.data?.ok === false, `禁用后 health.ok=${JSON.stringify(h.data)}`);
    const g = await sys("GET", "/api/plugins/wenyu-bots");
    assert(g.status === 200 && g.data?.plugin?.enabled === false, `plugin.enabled=${g.data?.plugin?.enabled}`);
    return `disable 后 /sidebar=409，health.ok=false`;
  });

  await step("重新启用插件 → API 200、health ok=true、Lifecycle.Start 重跑且数据保留", async () => {
    const en = await sys("POST", "/api/plugins/wenyu-bots/enable");
    assert(en.status === 200, `enable=${en.status} ${en.text.slice(0, 200)}`);
    // enable 可能异步 Start；等待 health ok
    const h = await waitFor(
      async () => {
        const r = await sys("GET", "/api/plugins/wenyu-bots/health");
        return r.status === 200 && r.data?.ok === true ? r.data : null;
      },
      15000,
      300,
      "enable 后 health.ok=true",
    );
    const s = await api("GET", "/sidebar");
    assert(s.status === 200, `enable 后 /sidebar=${s.status} ${s.text.slice(0, 200)}`);
    const bots = asArray(s.data?.bots);
    assert(bots.some((b) => b.id === regBotId), "启用后数据未保留（reg-bot 丢失）");
    const settings = await api("GET", "/settings");
    assert(settings.status === 200, `enable 后 GET /settings=${settings.status}`);
    return `health.ok=true status=${h.status ?? ""}，数据保留`;
  });
}

/* ------------------------------ 段：lifecycle ------------------------------ */

async function sectionLifecycle() {
  RUNNER.setSection("lifecycle");
  console.log("\n[lifecycle] 生命周期 / 健康 / SSE 首帧");

  await step("GET /api/plugins/wenyu-bots/health → ok true", async () => {
    const r = await sys("GET", "/api/plugins/wenyu-bots/health");
    assert(r.status === 200, `HTTP ${r.status}`);
    assert(r.data?.ok === true, `health=${JSON.stringify(r.data)}`);
    return `ok=true status=${r.data?.status ?? ""} keys=${Object.keys(r.data || {}).join(",")}`;
  });

  await step("DELETE /api/plugins/wenyu-bots → 400（内置插件不可卸载）", async () => {
    const r = await sys("DELETE", "/api/plugins/wenyu-bots");
    assert(r.status === 400, `期望 400，实际 ${r.status} ${r.text.slice(0, 200)}`);
    assert(/内置|不可/.test(r.data?.error || ""), `error=${JSON.stringify(r.data?.error)}`);
    // 仍处于启用状态
    const g = await sys("GET", "/api/plugins/wenyu-bots");
    assert(g.status === 200 && g.data?.plugin?.enabled === true, "卸载被拒后插件应仍启用");
    return `400：${r.data?.error}`;
  });

  await step("GET /api/plugins/wenyu-bots/api/events SSE 首帧 retry 与 content-type", async () => {
    const ctrl = new AbortController();
    const res = await fetch(`${BASE}/api/plugins/wenyu-bots/api/events`, {
      headers: { Accept: "text/event-stream" },
      signal: ctrl.signal,
    });
    assert(res.status === 200 || res.status === 401, `events status=${res.status}`);
    const ct = res.headers.get("content-type") || "";
    const reader = res.body.getReader();
    let text = "";
    const deadline = Date.now() + 4000;
    try {
      while (Date.now() < deadline && text.length < 8192) {
        const chunk = await Promise.race([
          reader.read(),
          sleep(500).then(() => ({ timeout: true })),
        ]);
        if (chunk?.timeout) {
          if (text.includes("retry:")) break;
          continue;
        }
        if (chunk.done) break;
        text += Buffer.from(chunk.value).toString("utf8");
        if (text.includes("retry:")) break;
      }
    } finally {
      ctrl.abort();
    }
    assert(/text\/event-stream/.test(ct), `content-type=${ct}`);
    assert(/retry:\s*\d+/.test(text), `SSE 首帧未含 retry: ${JSON.stringify(text.slice(0, 120))}`);
    return `content-type=${ct.split(";")[0]}，首帧=${text.split("\n")[0]}`;
  });
}

/* ------------------------------ 段：data ------------------------------ */

async function sectionData() {
  RUNNER.setSection("data");
  console.log("\n[data] 核心 CRUD / 幂等 / ETag / 工作区删除失败 / 搜索 / 设置 / doctor");

  let bot = null;
  let botId = "";
  let homeChatId = "";
  let chat2 = "";
  let projectId = "";
  let wsFailId = "";
  let wsOkId = "";

  await step("POST /bots 创建「测试 Bot」→ 201，自动主聊天出现在 /sidebar", async () => {
    const r = await api("POST", "/bots", { name: "测试 Bot" });
    assert(r.status === 201, `期望 201，实际 ${r.status} ${r.text.slice(0, 200)}`);
    bot = r.data?.bot;
    assert(bot?.id, "响应缺少 bot.id");
    botId = bot.id;
    assert(bot.agent === "claude", `默认 agent 应为 claude，实际 ${bot.agent}`);
    const s = await api("GET", "/sidebar");
    assert(s.status === 200, `sidebar=${s.status}`);
    const node = asArray(s.data?.bots).find((b) => b.id === botId);
    assert(node, "sidebar 缺少新 bot");
    const chats = asArray(node.chats);
    const home = chats.find((c) => pick(c, "home", "isHome", "is_home") === true || pick(c, "home", "isHome", "is_home") === 1);
    assert(home, `sidebar 中该 bot 无主聊天：${JSON.stringify(chats)}`);
    assert(home.title === "主聊天", `主聊天标题=${JSON.stringify(home.title)}`);
    homeChatId = home.id;
    assert(typeof s.data?.counts === "object" && s.data.counts !== null, "sidebar 缺少 counts");
    return `bot=${botId} home=${homeChatId} counts=${JSON.stringify(s.data.counts)}`;
  });

  await step("POST /bots 校验：同名 409、空名 400、非法 agent 400", async () => {
    const dup = await api("POST", "/bots", { name: "测试 Bot" });
    assert(dup.status === 409, `同名应 409，实际 ${dup.status} ${dup.text.slice(0, 120)}`);
    assert(dup.data?.error, "409 缺 error");
    const empty = await api("POST", "/bots", { name: "" });
    assert(empty.status === 400, `空名应 400，实际 ${empty.status}`);
    const bad = await api("POST", "/bots", { name: "Bad Agent Bot", agent: "nope" });
    assert(bad.status === 400, `非法 agent 应 400，实际 ${bad.status}`);
    return `dup=${dup.status} empty=${empty.status} badAgent=${bad.status}`;
  });

  await step("PATCH /bots/{id} 修改字段、pause / resume", async () => {
    const p = await api("PATCH", `/bots/${botId}`, { specialty: "verify", color: "#ff8800", reasoningEffort: "low" });
    assert(p.status === 200, `PATCH=${p.status} ${p.text.slice(0, 200)}`);
    const b = p.data?.bot || p.data;
    assert(b.specialty === "verify" && b.color === "#ff8800", `PATCH 未生效：${JSON.stringify(b)}`);
    const pause = await api("POST", `/bots/${botId}/pause`);
    assert(pause.status === 200, `pause=${pause.status}`);
    const pb = pause.data?.bot || pause.data;
    assert(pb.paused === true, `pause 后 paused=${pb.paused}`);
    const s1 = await api("GET", "/sidebar");
    const n1 = asArray(s1.data?.bots).find((x) => x.id === botId);
    assert(n1?.status === "paused" || n1?.paused === true, `sidebar 暂停状态异常：${JSON.stringify({ status: n1?.status, paused: n1?.paused })}`);
    const resume = await api("POST", `/bots/${botId}/resume`);
    assert(resume.status === 200, `resume=${resume.status}`);
    const rb = resume.data?.bot || resume.data;
    assert(rb.paused === false || rb.paused === 0, `resume 后 paused=${rb.paused}`);
    return `specialty=verify paused→resumed`;
  });

  await step("GET /sidebar ETag：If-None-Match → 304；新建 bot 后新 ETag 200", async () => {
    const r1 = await api("GET", "/sidebar");
    assert(r1.status === 200, `sidebar=${r1.status}`);
    const etag = r1.headers.get("etag");
    assert(etag, "sidebar 缺少 ETag 响应头");
    const r304 = await api("GET", "/sidebar", undefined, { "If-None-Match": etag });
    assert(r304.status === 304, `If-None-Match 应 304，实际 ${r304.status}`);
    assert(!r304.text || r304.text.length === 0, `304 应空体，实际 ${r304.text.slice(0, 80)}`);
    const nb = await api("POST", "/bots", { name: "ETag Bot" });
    assert(nb.status === 201, `创建 ETag Bot 失败：${nb.status}`);
    state.etagBotId = nb.data?.bot?.id || "";
    const r2 = await api("GET", "/sidebar");
    assert(r2.status === 200, `sidebar2=${r2.status}`);
    const etag2 = r2.headers.get("etag");
    assert(etag2 && etag2 !== etag, `新建后 ETag 未变化：${etag} vs ${etag2}`);
    assert(asArray(r2.data?.bots).some((b) => b.id === state.etagBotId), "sidebar 缺 ETag Bot");
    return `etag=${etag} → 304；新建后 etag=${etag2}`;
  });

  await step("POST /bots/{id}/chats 创建第二聊天；默认标题「新聊天」；GET /chats/{id}", async () => {
    const r = await api("POST", `/bots/${botId}/chats`, { title: "第二聊天" });
    assert(r.status === 201, `期望 201，实际 ${r.status} ${r.text.slice(0, 200)}`);
    chat2 = r.data?.chat?.id;
    assert(chat2, "响应缺 chat.id");
    assert(r.data.chat.title === "第二聊天", `title=${r.data.chat.title}`);
    const d = await api("POST", `/bots/${botId}/chats`, {});
    assert(d.status === 201 && d.data?.chat?.title === "新聊天", `默认标题=${d.data?.chat?.title}`);
    const g = await api("GET", `/chats/${chat2}`);
    assert(g.status === 200 && g.data?.chat?.id === chat2 && g.data?.bot?.id === botId, `GET /chats/${chat2}=${g.status}`);
    const list = await listChats(botId);
    assert(list.length >= 3, `chats 数量=${list.length}`);
    return `chat2=${chat2} chats=${list.length}`;
  });

  await step("POST /chats/{id}/messages clientMsgId 幂等（重复 → duplicate true 且同 id）", async () => {
    const cid = `cmsg-verify-${Date.now()}`;
    const m1 = await api("POST", `/chats/${chat2}/messages`, { text: "hello one", clientMsgId: cid, mode: "chat", autoRun: false });
    assert(m1.status === 201, `首条应 201，实际 ${m1.status} ${m1.text.slice(0, 200)}`);
    const id1 = m1.data?.message?.id;
    assert(id1, "缺 message.id");
    const m2 = await api("POST", `/chats/${chat2}/messages`, { text: "hello one", clientMsgId: cid, mode: "chat", autoRun: false });
    assert(m2.status === 200 || m2.status === 201, `重复消息状态=${m2.status}`);
    assert(m2.data?.duplicate === true, `重复响应 duplicate=${m2.data?.duplicate}`);
    assert(m2.data?.message?.id === id1, `重复消息 id 不同：${id1} vs ${m2.data?.message?.id}`);
    state.cmsgId = id1;
    // text 校验
    const empty = await api("POST", `/chats/${chat2}/messages`, { text: "", mode: "chat", autoRun: false });
    assert(empty.status === 400, `空 text 应 400，实际 ${empty.status}`);
    return `id=${id1} duplicate=true`;
  });

  await step("GET messages 顺序 / limit / before；POST /chats/{id}/read", async () => {
    for (let i = 2; i <= 4; i++) {
      const m = await api("POST", `/chats/${chat2}/messages`, { text: `hello ${i}`, clientMsgId: `cmsg-verify-${i}-${Date.now()}`, mode: "chat", autoRun: false });
      assert(m.status === 201, `消息 ${i} 创建失败：${m.status}`);
    }
    const all = await api("GET", `/chats/${chat2}/messages?limit=200`);
    assert(all.status === 200, `GET messages=${all.status}`);
    const msgs = asArray(all.data?.messages);
    assert(msgs.length >= 4, `消息数=${msgs.length}`);
    for (let i = 1; i < msgs.length; i++) assert(msgs[i].seq > msgs[i - 1].seq, "消息未按 seq 升序");
    const texts = msgs.map((m) => m.text);
    assert(texts.includes("hello one") && texts.includes("hello 4"), `text 映射异常：${JSON.stringify(texts)}`);
    const lim = await api("GET", `/chats/${chat2}/messages?limit=2`);
    assert(lim.status === 200 && asArray(lim.data?.messages).length === 2, `limit=2 实际 ${lim.data?.messages?.length}`);
    assert(lim.data?.hasMore === true, `hasMore=${lim.data?.hasMore}`);
    const oldestSeq = asArray(lim.data.messages)[0].seq;
    const before = await api("GET", `/chats/${chat2}/messages?limit=2&before=${oldestSeq}`);
    assert(before.status === 200, `before=${before.status}`);
    const bmsgs = asArray(before.data?.messages);
    assert(bmsgs.length >= 1 && bmsgs.every((m) => m.seq < oldestSeq), `before 结果异常：${JSON.stringify(bmsgs.map((m) => m.seq))}`);
    const lastSeq = msgs[msgs.length - 1].seq;
    const read = await api("POST", `/chats/${chat2}/read`, { seq: lastSeq });
    assert(read.status === 200, `read=${read.status} ${read.text.slice(0, 160)}`);
    const chatRow = read.data?.chat;
    assert(chatRow?.lastReadSeq === lastSeq || chatRow?.lastReadSeq >= lastSeq, `lastReadSeq=${chatRow?.lastReadSeq} 期望 ${lastSeq}`);
    const s = await api("GET", "/sidebar");
    const node = asArray(s.data?.bots).find((b) => b.id === botId);
    const cnode = asArray(node?.chats).find((c) => c.id === chat2);
    assert(cnode && cnode.unreadCount === 0, `read 后 unreadCount=${cnode?.unreadCount}`);
    return `msgs=${msgs.length} limit=2 oldest=${oldestSeq} before=${bmsgs.length} readSeq=${chatRow?.lastReadSeq}`;
  });

  await step("项目 CRUD + 重名 409", async () => {
    const r = await api("POST", "/projects", { name: "Wenyu Verify", abbr: "WV" });
    assert(r.status === 201, `POST /projects=${r.status} ${r.text.slice(0, 200)}`);
    projectId = r.data?.project?.id;
    assert(projectId, "缺 project.id");
    const abbr = r.data.project.abbr;
    assert(abbr === "WV", `abbr=${JSON.stringify(abbr)}`);
    const dup = await api("POST", "/projects", { name: "Wenyu Verify" });
    assert(dup.status === 409, `项目重名应 409，实际 ${dup.status}`);
    const p = await api("PATCH", `/projects/${projectId}`, { description: "verify project", color: "#22d3ee" });
    assert(p.status === 200, `PATCH project=${p.status}`);
    const list = await api("GET", "/projects");
    assert(list.status === 200 && asArray(list.data?.projects).some((x) => x.id === projectId), "GET /projects 缺新项目");
    return `project=${projectId} abbr=${abbr}`;
  });

  await step("工作区创建 → 重复 (host,path) 409 → 绑定 bot", async () => {
    fs.mkdirSync(TEST_WS_A, { recursive: true });
    fs.mkdirSync(TEST_WS_B, { recursive: true });
    const w = await api("POST", "/workspaces", { projectId, name: "ws-a", path: TEST_WS_A });
    assert(w.status === 201, `POST /workspaces=${w.status} ${w.text.slice(0, 200)}`);
    wsFailId = w.data?.workspace?.id;
    assert(wsFailId, "缺 workspace.id");
    const dup = await api("POST", "/workspaces", { projectId, name: "ws-a-dup", path: TEST_WS_A });
    assert(dup.status === 409, `重复 (host,path) 应 409，实际 ${dup.status} ${dup.text.slice(0, 120)}`);
    const bind = await api("POST", `/bots/${botId}/workspaces`, { workspaceId: wsFailId });
    assert(bind.status === 200 && bind.data?.ok === true, `绑定工作区失败：${bind.status} ${bind.text.slice(0, 160)}`);
    const s = await api("GET", "/sidebar");
    const node = asArray(s.data?.bots).find((b) => b.id === botId);
    const wsBrief = asArray(node?.workspaces).find((x) => x.id === wsFailId);
    assert(wsBrief, `sidebar bot.workspaces 缺工作区：${JSON.stringify(asArray(node?.workspaces).map((x) => x.id))}`);
    assert(wsBrief.status === "active", `初始 workspace status=${wsBrief.status}`);
    return `ws=${wsFailId} 绑定成功 sidebar.status=${wsBrief.status}`;
  });

  await step("DELETE workspace {simulateError:true} → delete_failed + last_error 含「删除失败」+ sidebar 状态", async () => {
    const d = await api("DELETE", `/workspaces/${wsFailId}`, { simulateError: true });
    assert(d.status === 200, `DELETE workspace=${d.status} ${d.text.slice(0, 200)}`);
    const w = d.data?.workspace || d.data;
    const lifecycle = pick(w, "lifecycle", "status");
    assert(lifecycle === "delete_failed", `响应 lifecycle/status=${JSON.stringify(lifecycle)} (${d.text.slice(0, 200)})`);
    assert(String(pick(w, "lastError", "last_error") || "").includes("删除失败"), `last_error=${pick(w, "lastError", "last_error")}`);
    const s = await api("GET", "/sidebar");
    assert(s.status === 200, `sidebar=${s.status}`);
    const node = asArray(s.data?.bots).find((b) => b.id === botId);
    let brief = asArray(node?.workspaces).find((x) => x.id === wsFailId);
    if (!brief) {
      for (const prj of asArray(s.data?.projects)) {
        const found = asArray(prj.workspaces).find((x) => x.id === wsFailId);
        if (found) brief = found;
      }
    }
    assert(brief, "sidebar 找不到 delete_failed 工作区");
    assert(brief.status === "delete_failed", `sidebar workspace.status=${brief.status}`);
    assert(brief.error && String(brief.error.message || "").includes("删除失败"), `sidebar workspace.error=${JSON.stringify(brief.error)}`);
    assert(brief.error?.code === "delete_failed", `sidebar workspace.error.code=${brief.error?.code}`);
    state.wsBrief = brief;
    return `status=delete_failed error=${JSON.stringify(brief.error)}`;
  });

  await step("POST /workspaces/{id}/retry-delete 仍失败 → 保持 delete_failed", async () => {
    // 移除目录使重试仍判定失败（path 不存在 → delete_failed）
    removeTree(TEST_WS_A);
    const r = await api("POST", `/workspaces/${wsFailId}/retry-delete`, {});
    assert(r.status === 200, `retry-delete=${r.status} ${r.text.slice(0, 200)}`);
    const w = r.data?.workspace || r.data;
    const lifecycle = pick(w, "lifecycle", "status");
    assert(lifecycle === "delete_failed", `retry-delete 后 lifecycle/status=${JSON.stringify(lifecycle)}`);
    assert(String(pick(w, "lastError", "last_error") || "").includes("删除失败"), `last_error=${pick(w, "lastError", "last_error")}`);
    const g = await api("GET", "/workspaces");
    const row = asArray(g.data?.workspaces).find((x) => x.id === wsFailId);
    if (row) {
      const lc = pick(row, "lifecycle", "status");
      assert(lc === "delete_failed", `GET /workspaces 中 lifecycle=${JSON.stringify(lc)}`);
    }
    return `last_error=${String(pick(w, "lastError", "last_error")).slice(0, 40)}`;
  });

  await step("创建普通工作区并删除 → deleted（不再作为 active 显示）", async () => {
    fs.mkdirSync(TEST_WS_B, { recursive: true });
    const w = await api("POST", "/workspaces", { projectId, name: "ws-b", path: TEST_WS_B });
    assert(w.status === 201, `创建 ws-b=${w.status} ${w.text.slice(0, 200)}`);
    wsOkId = w.data?.workspace?.id;
    const d = await api("DELETE", `/workspaces/${wsOkId}`);
    assert(d.status === 200, `DELETE ws-b=${d.status} ${d.text.slice(0, 200)}`);
    const dw = d.data?.workspace || d.data;
    const lc = pick(dw, "lifecycle", "status");
    const s = await api("GET", "/sidebar");
    let visible = false;
    for (const b of asArray(s.data?.bots)) {
      if (asArray(b.workspaces).some((x) => x.id === wsOkId && x.status !== "deleted")) visible = true;
    }
    for (const prj of asArray(s.data?.projects)) {
      if (asArray(prj.workspaces).some((x) => x.id === wsOkId && x.status !== "deleted")) visible = true;
    }
    assert(lc === "deleted" || !visible, `删除后 workspace lifecycle=${lc} visible=${visible}`);
    return `ws=${wsOkId} lifecycle=${lc} visible=${visible}`;
  });

  await step("GET /search?q=bots 命中 Bot 名称（大小写不敏感）", async () => {
    const nb = await api("POST", "/bots", { name: "搜索 Bots 名称" });
    assert(nb.status === 201, `创建搜索 bot 失败：${nb.status}`);
    state.searchBotId = nb.data?.bot?.id || "";
    const r = await api("GET", "/search?q=bots");
    assert(r.status === 200, `GET /search=${r.status} ${r.text.slice(0, 200)}`);
    const bots = asArray(r.data?.bots || r.data?.groups?.bots);
    const hit = bots.find((b) => b.id === state.searchBotId || /bots/i.test(String(b.name || "")));
    assert(hit, `搜索未命中 bots：${JSON.stringify(r.data).slice(0, 300)}`);
    return `命中 ${hit.name}（bots=${bots.length}）`;
  });

  await step("GET /settings 缺省字段齐全；PATCH /settings 合并生效", async () => {
    const g = await api("GET", "/settings");
    assert(g.status === 200, `GET /settings=${g.status} ${g.text.slice(0, 200)}`);
    const s = g.data?.settings;
    assert(s && typeof s === "object", "缺 settings 对象");
    for (const k of ["maxWorkers", "maxAttempts", "taskTimeoutMs", "heartbeatTimeoutMs", "requirePlanApproval", "browserNotifyDefault", "retentionDays"]) {
      assert(k in s, `settings 缺字段 ${k}：${JSON.stringify(s)}`);
    }
    state.origSettings = s;
    const p = await api("PATCH", "/settings", { maxWorkers: Math.min(Number(s.maxWorkers) || 4, 6) });
    assert(p.status === 200, `PATCH /settings=${p.status} ${p.text.slice(0, 200)}`);
    assert(Number(p.data?.settings?.maxWorkers) === Math.min(Number(s.maxWorkers) || 4, 6), `maxWorkers=${p.data?.settings?.maxWorkers}`);
    const bad = await api("PATCH", "/settings", { maxWorkers: -5 });
    assert(bad.status === 400, `非法 maxWorkers 应 400，实际 ${bad.status}`);
    return `maxWorkers=${p.data.settings.maxWorkers} maxAttempts=${p.data.settings.maxAttempts} requirePlanApproval=${p.data.settings.requirePlanApproval}`;
  });

  await step("GET /doctor 含 shell（installed:true）以及 claude/codex 探测项", async () => {
    const r = await api("GET", "/doctor");
    assert(r.status === 200, `GET /doctor=${r.status} ${r.text.slice(0, 200)}`);
    const agents = asArray(r.data?.agents);
    const ids = agents.map((a) => a.id);
    assert(ids.includes("shell"), `agents 缺 shell：${ids.join(",")}`);
    const shell = agents.find((a) => a.id === "shell");
    assert(shell.installed === true, `shell.installed=${shell.installed}`);
    assert(ids.includes("claude") && ids.includes("codex"), `agents 缺 claude/codex：${ids.join(",")}`);
    return `agents=${agents.map((a) => `${a.id}:${a.installed}`).join(" ")}`;
  });
}

/* ------------------------------ 段：orchestration ------------------------------ */

async function allRunIds() {
  const r = await api("GET", "/runs?limit=100");
  return new Set(asArray(r.data?.runs).map((x) => x.id));
}

async function runForMessage(chatId, text, extra = {}) {
  const before = await allRunIds();
  const m = await api("POST", `/chats/${chatId}/messages`, { text, mode: "auto", ...extra });
  assert(m.status === 201 || m.status === 200, `POST message=${m.status} ${m.text.slice(0, 300)}`);
  const respRun = m.data?.run || asArray(m.data?.runs)[0];
  if (respRun?.id) return respRun;
  return waitFor(
    async () => {
      const r = await api("GET", "/runs?limit=100");
      const list = asArray(r.data?.runs);
      return list.find((x) => x.chatId === chatId && !before.has(x.id)) || null;
    },
    10000,
    250,
    "消息触发 run 出现",
  );
}

function taskSpecOf(t) {
  return pick(t, "spec", "Spec", "title", "Title") || "";
}
function dispatchStatus(d) {
  return pick(d, "status", "Status");
}
function dispatchLogOf(d) {
  return pick(d, "log", "Log", "output", "Output") || "";
}

async function dispatchLog(runId, dispatchId) {
  const d = await getRun(runId);
  const row = asArray(d.dispatches).find((x) => x.id === dispatchId);
  const direct = dispatchLogOf(row);
  if (direct && direct.length > 0) return direct;
  const l = await api("GET", `/dispatches/${dispatchId}/log`);
  if (l.status === 200) {
    const txt = typeof l.data === "string" ? l.data : l.text || JSON.stringify(l.data);
    if (txt) return txt;
  }
  const t = await api("GET", `/tasks/${row?.taskId || ""}`);
  if (t.status === 200) return collectStrings(t.data?.logTail, t.data?.dispatches, t.data?.task);
  return direct;
}

async function sectionOrchestration() {
  RUNNER.setSection("orchestration");
  console.log("\n[orchestration] 计划审批 / 自动运行 / 顺序依赖 / 重试 / 永久错误 / 取消");

  // 读取当前设置（maxAttempts 可能被先前运行或环境改过）
  const st = await api("GET", "/settings");
  assert(st.status === 200, `GET /settings=${st.status}`);
  const settings = st.data?.settings || {};
  const maxAttempts = Number(settings.maxAttempts) || 3;
  state.settingsBeforeOrch = settings;

  await step("@parallel 2 echo hello（mode auto）→ awaiting_plan + plan_approval → 批准 → 完成 + 结果消息", async () => {
    const { botId, chatId } = await createShellBot("Orch Parallel");
    const run = await runForMessage(chatId, "@parallel 2 echo hello");
    assert(run.id, "缺 run.id");
    state.parallelRunId = run.id;
    state.parallelChatId = chatId;
    state.parallelBotId = botId;
    // 等待 awaiting_plan
    const awaiting = await waitFor(
      async () => {
        const d = await getRun(run.id);
        return d.run.status === "awaiting_plan" ? d : d.run.status === "running" || d.run.status === "completed" ? d : null;
      },
      8000,
      250,
      "run awaiting_plan/running",
    );
    let need = null;
    if (awaiting.run.status === "awaiting_plan") {
      const list = await pendingNeeds(`runId=${run.id}`);
      need = list.find((n) => n.kind === "plan_approval");
      if (!need) need = (await pendingNeeds()).find((n) => n.kind === "plan_approval" && n.runId === run.id);
      assert(need?.id, `awaiting_plan 但没有 plan_approval need（needs=${JSON.stringify(asArray(awaiting.needs))}）`);
      assert(asArray(awaiting.tasks).length === 0 || awaiting.run.status === "awaiting_plan", "awaiting_plan 阶段应尚未物化任务");
      const ans = await api("POST", `/needs/${need.id}/answer`, { choice: "approve" });
      assert(ans.status === 200, `批准计划=${ans.status} ${ans.text.slice(0, 200)}`);
      assert(ans.data?.applied !== false, `批准 applied=${ans.data?.applied}`);
      state.planNeedId = need.id;
    } else {
      // requirePlanApproval 关闭（false/never）时允许直接 running——记录但仍验证任务数
      console.log("    [info] 当前设置未要求计划审批，run 直接进入", awaiting.run.status);
    }
    const done = await waitRunTerminal(run.id, 30000, ["completed", "partial_failed", "failed"]);
    assert(done.run.status === "completed", `run.status=${done.run.status} error=${done.run.error}`);
    assert(asArray(done.tasks).length === 2, `任务数=${asArray(done.tasks).length}（期望 2）`);
    assert(asArray(done.tasks).every((t) => t.status === "completed"), `任务状态=${asArray(done.tasks).map((t) => t.status).join(",")}`);
    // dispatch log 含 hello
    const logs = asArray(done.dispatches).map((d) => collectStrings(dispatchLogOf(d), d.reportJson, d.report, d.spec));
    const hasHello = logs.some((l) => /hello/.test(l));
    if (!hasHello) {
      // 尝试拉取 /dispatches/{id}/log 与 report
      for (const d of asArray(done.dispatches)) {
        const lg = await dispatchLog(run.id, d.id);
        if (/hello/.test(lg)) {
          state.parallelSawHello = true;
          break;
        }
      }
    }
    // 结果消息
    const msgs = await waitFor(
      async () => {
        const m = await api("GET", `/chats/${chatId}/messages?limit=100`);
        const list = asArray(m.data?.messages);
        return list.some((x) => x.kind === "result" && x.role === "bot") ? list : null;
      },
      6000,
      300,
      "结果消息 kind=result",
    );
    const resultMsg = msgs.find((x) => x.kind === "result");
    return `run=${run.id} status=completed tasks=2 resultMsg=${resultMsg.id} helloInLog=${hasHello || state.parallelSawHello === true}`;
  });

  await step("单任务消息 `echo hi`（mode auto）自动运行并完成", async () => {
    const { chatId } = await createShellBot("Orch Single");
    const run = await runForMessage(chatId, "echo hi");
    assert(run.id, "缺 run.id");
    const first = await getRun(run.id);
    if (first.run.status === "awaiting_plan") {
      // 单任务不应要求审批（auto 仅 >1）；若实现如此仍批准以验证结果，但记录
      await approveRunIfNeeded(first);
    }
    const done = await waitRunTerminal(run.id, 20000, ["completed", "partial_failed", "failed"]);
    assert(done.run.status === "completed", `run.status=${done.run.status} error=${done.run.error}`);
    assert(asArray(done.tasks).length === 1 && done.tasks[0].status === "completed", `tasks=${JSON.stringify(asArray(done.tasks).map((t) => [t.id, t.status]))}`);
    const msgs = await api("GET", `/chats/${chatId}/messages?limit=50`);
    const resultMsg = asArray(msgs.data?.messages).find((x) => x.kind === "result");
    assert(resultMsg, "缺少结果消息（kind=result）");
    return `run=${run.id} completed`;
  });

  await step("`@step echo a | echo b` 顺序依赖：2 个任务、第二个依赖第一个、均完成", async () => {
    const { chatId } = await createShellBot("Orch Step");
    const run = await runForMessage(chatId, "@step echo a | echo b");
    assert(run.id, "缺 run.id");
    let d = await getRun(run.id);
    if (d.run.status === "awaiting_plan") {
      d = await approveRunIfNeeded(d);
    }
    const done = await waitRunTerminal(run.id, 30000, ["completed", "partial_failed", "failed"]);
    assert(done.run.status === "completed", `run.status=${done.run.status} error=${done.run.error}`);
    const tasks = asArray(done.tasks);
    assert(tasks.length === 2, `任务数=${tasks.length}`);
    assert(tasks.every((t) => t.status === "completed"), `任务状态=${tasks.map((t) => t.status).join(",")}`);
    const tA = tasks.find((t) => /echo a/.test(taskSpecOf(t)));
    const tB = tasks.find((t) => /echo b/.test(taskSpecOf(t)));
    assert(tA && tB && tA.id !== tB.id, `未找到 echo a / echo b 任务：${tasks.map((t) => `${t.id}:${taskSpecOf(t).slice(0, 30)}`).join(" | ")}`);
    // 依赖：从 planJson/task 的 deps 字段或 dispatch 时间顺序判定
    let depEvidence = "";
    const rawPlan = pick(done.run, "planJson", "plan_json", "plan");
    if (rawPlan) {
      try {
        const plan = typeof rawPlan === "string" ? JSON.parse(rawPlan) : rawPlan;
        const pt = asArray(plan?.tasks);
        if (pt.length === 2) {
          const second = pt[1];
          const deps = asArray(second.dependsOn || second.depends_on || second.deps);
          assert(deps.length > 0, `plan 第二个任务无 dependsOn：${JSON.stringify(second)}`);
          depEvidence = `plan.dependsOn=${JSON.stringify(deps)}`;
        }
      } catch (e) {
        if (e instanceof SyntaxError) {
          /* 忽略非 JSON plan */
        } else throw e;
      }
    }
    const tBDeps = pick(tB, "deps", "depsJson", "deps_json", "dependsOn", "parentId");
    if (!depEvidence && tBDeps !== undefined) {
      depEvidence = `taskB.deps=${JSON.stringify(tBDeps)}`;
      assert(JSON.stringify(tBDeps).length > 2, `taskB 依赖为空：${JSON.stringify(tBDeps)}`);
    }
    if (!depEvidence) {
      // 回退：B 的 dispatch 不得早于 A 的 dispatch 结束
      const dA = asArray(done.dispatches).filter((x) => x.taskId === tA.id);
      const dB = asArray(done.dispatches).filter((x) => x.taskId === tB.id);
      const endA = pick(dA[0] || {}, "endedAt", "ended_at");
      const startB = pick(dB[0] || {}, "startedAt", "started_at");
      assert(endA && startB && new Date(startB).getTime() >= new Date(endA).getTime() - 50, `无法证明顺序依赖：endA=${endA} startB=${startB}`);
      depEvidence = `timing endA=${endA} <= startB=${startB}`;
    }
    return `tasks=${tasks.length} dep: ${depEvidence}`;
  });

  await step(`exit 1 自动重试（maxAttempts=${maxAttempts}）→ run failed；POST /tasks/{id}/retry 成功`, async () => {
    const { chatId } = await createShellBot("Orch Retry");
    const run = await startRun(chatId, "exit 1");
    let d = await getRun(run.run.id);
    if (d.run.status === "awaiting_plan") d = await approveRunIfNeeded(d);
    const done = await waitRunTerminal(run.run.id, 45000, ["failed", "partial_failed", "completed"]);
    assert(done.run.status === "failed" || done.run.status === "partial_failed", `run.status=${done.run.status}`);
    const task = asArray(done.tasks)[0];
    assert(task && task.status === "failed", `task.status=${task?.status}`);
    const disps = asArray(done.dispatches);
    assert(disps.length >= 2, `应自动重试（dispatch 数=${disps.length}，期望 >=2）`);
    assert(Number(task.attempt) >= 2 || disps.length >= 2, `attempt=${task.attempt}`);
    const beforeAttempts = disps.length;
    const retry = await api("POST", `/tasks/${task.id}/retry`, { mode: "retry" });
    assert(retry.status === 202 || retry.status === 200, `POST /tasks/${task.id}/retry=${retry.status} ${retry.text.slice(0, 300)}`);
    assert(retry.data?.task || retry.data?.dispatch || retry.data, "retry 响应为空");
    await waitFor(
      async () => {
        const g = await getRun(run.run.id);
        return asArray(g.dispatches).length > beforeAttempts;
      },
      12000,
      300,
      "retry 后新 dispatch",
    );
    // 等重试链结束，避免后台运行干扰后续
    const final = await waitRunTerminal(run.run.id, 45000, ["failed", "partial_failed", "completed"]);
    const finalDisps = asArray(final.dispatches);
    return `autoRetries=${beforeAttempts} → retry 后 dispatches=${finalDisps.length} final=${final.run.status}`;
  });

  await step("permanent：stderr 含 delete_failed → error_code delete_failed，仅 1 次不重试", async () => {
    const { chatId } = await createShellBot("Orch Permanent");
    const run = await startRun(chatId, "echo 'delete_failed: cannot remove dir' >&2; exit 1");
    const done = await waitRunTerminal(run.run.id, 20000, ["failed", "partial_failed", "completed"]);
    assert(done.run.status === "failed" || done.run.status === "partial_failed", `run.status=${done.run.status}`);
    const task = asArray(done.tasks)[0];
    assert(task?.status === "failed", `task.status=${task?.status}`);
    const code = pick(task, "errorCode", "error_code");
    const msg = pick(task, "errorMsg", "error_msg");
    assert(code === "delete_failed", `task.error_code=${JSON.stringify(code)}（期望 delete_failed）；error_msg=${JSON.stringify(msg)}`);
    assert(msg && String(msg).length > 0, "task.error_msg 为空");
    await sleep(2500); // 等待潜在错误重试发生（不应有）
    const again = await getRun(run.run.id);
    assert(asArray(again.dispatches).length === 1, `delete_failed 不应重试，dispatch 数=${again.dispatches.length}`);
    const t2 = asArray(again.tasks)[0];
    assert(Number(pick(t2, "attempt", "Attempt")) <= 1, `attempt=${pick(t2, "attempt", "Attempt")}`);
    return `error_code=${code} attempt=${pick(t2, "attempt", "Attempt")} dispatches=1 error_msg=${String(msg).slice(0, 50)}`;
  });

  await step("取消运行中 sleep 20：4s 内 dispatch cancelled、任务非运行、无残留进程", async () => {
    const { chatId } = await createShellBot("Orch Cancel");
    const run = await startRun(chatId, "sleep 20");
    // 等 dispatch 进入 running/starting
    await waitFor(
      async () => {
        const d = await getRun(run.run.id);
        return asArray(d.dispatches).some((x) => ["starting", "running"].includes(dispatchStatus(x)));
      },
      10000,
      200,
      "dispatch 启动",
    );
    const t0 = Date.now();
    const c = await api("POST", `/runs/${run.run.id}/cancel`, { reason: "verify cancel" });
    assert(c.status === 200 || c.status === 202, `cancel=${c.status} ${c.text.slice(0, 200)}`);
    const done = await waitFor(
      async () => {
        const d = await getRun(run.run.id);
        const active = asArray(d.dispatches).filter((x) => ["queued", "starting", "running"].includes(dispatchStatus(x)));
        const taskRunning = asArray(d.tasks).some((t) => ["dispatched", "ready", "pending"].includes(t.status));
        return active.length === 0 && !taskRunning ? d : null;
      },
      4000,
      150,
      "cancel 后 dispatch 终态",
    );
    const elapsed = Date.now() - t0;
    const disps = asArray(done.dispatches);
    assert(disps.length >= 1, "无 dispatch 记录");
    assert(disps.every((x) => dispatchStatus(x) === "cancelled" || dispatchStatus(x) === "failed" || dispatchStatus(x) === "lost"), `dispatch 状态=${disps.map(dispatchStatus).join(",")}`);
    assert(disps.some((x) => dispatchStatus(x) === "cancelled"), `期望 dispatch cancelled：${disps.map(dispatchStatus).join(",")}`);
    assert(done.run.status === "cancelled" || done.run.status === "failed" || done.run.status === "partial_failed", `run.status=${done.run.status}`);
    await sleep(400);
    const ps = await runCmd("pgrep", ["-af", "sleep 20"], { timeout: 5000 });
    const leftover = (ps.stdout || "")
      .split("\n")
      .filter((l) => /sleep 20/.test(l) && !/pgrep/.test(l) && !/verify-wenyu/.test(l));
    // 仅当残留进程的父进程属于本服务 pid 时记失败；宽松处理：记录数量
    if (leftover.length > 0) {
      await killByPattern("sleep 20__");
      throw new Error(`取消后仍有 sleep 20 残留：${leftover.join(" ; ").slice(0, 200)}`);
    }
    return `run=${run.run.id} status=${done.run.status} dispatches=${disps.map(dispatchStatus).join(",")} elapsed=${elapsed}ms`;
  });

  await step("GET /runs?status=&limit= 列表包含以上运行", async () => {
    const r = await api("GET", "/runs?limit=20");
    assert(r.status === 200, `GET /runs=${r.status}`);
    const runs = asArray(r.data?.runs);
    assert(runs.length >= 4, `runs 数量=${runs.length}`);
    return `runs=${runs.length}`;
  });
}

/* ------------------------------ 段：needs ------------------------------ */

function askCommand(outFile, question, waitMs) {
  const body = JSON.stringify({
    question,
    options: [
      { value: "yes", label: "是" },
      { value: "no", label: "否" },
    ],
    waitMs,
  });
  const q = body.replace(/'/g, "'\\''");
  return subst(`__NODE__ __WORKER_CALL__ POST /worker/ask '${q}' > ${outFile}; cat ${outFile}`);
}

async function readAskOut(file, timeoutMs = 12000) {
  return waitFor(
    async () => {
      if (!fs.existsSync(file)) return null;
      const txt = fs.readFileSync(file, "utf8").trim();
      return txt ? txt : null;
    },
    timeoutMs,
    250,
    `ask 输出文件 ${file}`,
  );
}

async function sectionNeeds() {
  RUNNER.setSection("needs");
  console.log("\n[needs] worker/ask → answer / 二次 409 / deny / waitMs 超时");

  for (const f of [ASK_OUT + "1", ASK_OUT + "2", ASK_OUT + "3"]) {
    try {
      fs.rmSync(f, { force: true });
    } catch {
      /* ignore */
    }
  }

  await step("worker/ask（waitMs 8000）→ /needs?status=pending 出现 question → answer 200 applied → 二次 409 → worker 收到答案", async () => {
    const { chatId } = await createShellBot("Needs Ask");
    const out = `${ASK_OUT}1`;
    const run = await startRun(chatId, askCommand(out, "请确认继续?", 8000));
    const need = await waitPendingNeed((n) => n.kind === "question" && String(n.title || n.question || "").includes("请确认继续"), 12000);
    state.needAnswerId = need.id;
    assert(need.status === "pending", `need.status=${need.status}`);
    assert(need.botId, `need.botId 为空：${JSON.stringify(need)}`);
    // options 解析
    const opts = asArray(need.options);
    assert(opts.length === 2, `need.options=${JSON.stringify(opts)}`);
    const ans = await api("POST", `/needs/${need.id}/answer`, { text: "yes" });
    assert(ans.status === 200, `answer=${ans.status} ${ans.text.slice(0, 300)}`);
    assert(ans.data?.applied === true, `applied=${ans.data?.applied} reason=${ans.data?.reason}`);
    const again = await api("POST", `/needs/${need.id}/answer`, { text: "yes" });
    assert(again.status === 409, `二次回答应 409，实际 ${again.status} ${again.text.slice(0, 160)}`);
    const fileText = await readAskOut(out, 12000);
    assert(/\b200\b/.test(fileText), `worker/ask 响应状态非 200：${fileText.slice(0, 200)}`);
    assert(fileText.includes(need.id), `worker 未收到 needId：${fileText.slice(0, 200)}`);
    assert(/yes/.test(fileText), `worker 未收到答案：${fileText.slice(0, 200)}`);
    const done = await waitRunTerminal(run.run.id, 15000, ["completed", "failed", "partial_failed"]);
    assert(done.run.status === "completed", `run.status=${done.run.status} error=${done.run.error}`);
    const pendingAfter = await pendingNeeds();
    assert(!pendingAfter.some((n) => n.id === need.id), "回答后 need 仍 pending");
    const g = await api("GET", `/needs?status=answered&botId=${need.botId}`);
    if (g.status === 200) {
      assert(asArray(g.data?.needs).some((n) => n.id === need.id), "answered 列表缺该 need");
    }
    return `need=${need.id} applied=true 二次=409 workerOut=${fileText.slice(0, 90)}`;
  });

  await step("deny 流程：另一个 ask → POST /needs/{id}/deny {reason:'不行'} → 200，worker 收到拒绝", async () => {
    const { chatId } = await createShellBot("Needs Deny");
    const out = `${ASK_OUT}2`;
    const run = await startRun(chatId, askCommand(out, "请确认拒绝流程?", 8000));
    const need = await waitPendingNeed((n) => n.kind === "question" && String(n.title || n.question || "").includes("请确认拒绝流程"), 12000);
    const deny = await api("POST", `/needs/${need.id}/deny`, { reason: "不行" });
    assert(deny.status === 200, `deny=${deny.status} ${deny.text.slice(0, 300)}`);
    assert(deny.data?.applied !== false, `deny applied=${deny.data?.applied}`);
    const fileText = await readAskOut(out, 12000);
    assert(fileText.includes(need.id), `worker 未收到 needId：${fileText.slice(0, 200)}`);
    assert(/deny|不行/.test(fileText), `worker 未收到拒绝：${fileText.slice(0, 200)}`);
    const done = await waitRunTerminal(run.run.id, 15000, ["completed", "failed", "partial_failed"]);
    assert(done.run.status === "completed", `deny 后 worker 应继续并完成任务：run.status=${done.run.status}`);
    const g = await api("GET", `/needs/${need.id}`);
    if (g.status === 200) {
      const n = g.data?.need || g.data;
      assert(n.status === "denied", `need.status=${n.status}`);
    }
    return `need=${need.id} denied；worker=${fileText.slice(0, 100)}`;
  });

  await step("ask waitMs 500 超时：快速返回 202 + needId（need 仍 pending）", async () => {
    const { chatId } = await createShellBot("Needs Timeout");
    const out = `${ASK_OUT}3`;
    const t0 = Date.now();
    const run = await startRun(chatId, askCommand(out, "超时提问?", 500));
    const need = await waitPendingNeed((n) => n.kind === "question" && String(n.title || n.question || "").includes("超时提问"), 10000);
    state.timeoutNeedId = need.id;
    const fileText = await readAskOut(out, 8000);
    const elapsed = Date.now() - t0;
    assert(/\b202\b/.test(fileText), `waitMs 超时应返回 202：${fileText.slice(0, 200)}`);
    assert(fileText.includes(need.id), `202 响应缺 needId：${fileText.slice(0, 200)}`);
    assert(elapsed < 6000, `返回耗时过长 ${elapsed}ms`);
    const done = await waitRunTerminal(run.run.id, 15000, ["completed", "failed", "partial_failed"]);
    assert(done.run.status === "completed", `run.status=${done.run.status}`);
    const g = await api("GET", `/needs?status=pending&botId=${need.botId}`);
    assert(asArray(g.data?.needs).some((n) => n.id === need.id), "超时提问的 need 应保持 pending");
    return `202 needId=${need.id} elapsed=${elapsed}ms`;
  });
}

/* ------------------------------ 段：worker ------------------------------ */

function rawFetch(method, urlPath, headers = {}, body, timeoutMs = 15000) {
  return jsonReq(BASE, method, urlPath, body, headers, timeoutMs);
}

async function sectionWorker() {
  RUNNER.setSection("worker");
  console.log("\n[worker] worker 令牌校验 / report 路径 / 越权 / 吊销");

  await step("无令牌与伪造令牌访问 /worker/heartbeat、/worker/report → 401", async () => {
    const h1 = await rawFetch("POST", "/api/plugins/wenyu-bots/api/worker/heartbeat", {}, { dispatchId: "dsp_x" });
    assert(h1.status === 401, `无令牌 heartbeat=${h1.status} ${h1.text.slice(0, 120)}`);
    const r1 = await rawFetch("POST", "/api/plugins/wenyu-bots/api/worker/report", {}, { outcome: "succeeded", summary: "x" });
    assert(r1.status === 401, `无令牌 report=${r1.status}`);
    const forged = "wy_" + "A".repeat(43);
    const h2 = await rawFetch("POST", "/api/plugins/wenyu-bots/api/worker/heartbeat", { "X-Wenyu-Worker-Token": forged }, { dispatchId: "dsp_x" });
    assert(h2.status === 401, `伪造令牌 heartbeat=${h2.status}`);
    const r2 = await rawFetch("POST", "/api/plugins/wenyu-bots/api/worker/report", { "X-Wenyu-Worker-Token": forged }, { outcome: "succeeded", summary: "x" });
    assert(r2.status === 401, `伪造令牌 report=${r2.status}`);
    const s2 = await rawFetch("POST", "/api/plugins/wenyu-bots/api/worker/ask", { "X-Wenyu-Worker-Token": forged }, { question: "x" });
    assert(s2.status === 401, `伪造令牌 ask=${s2.status}`);
    const err = h1.data?.error || "";
    assert(/令牌|token|无效/i.test(err), `401 错误文案=${JSON.stringify(err)}`);
    return `noToken=${h1.status} forged=${h2.status} err=${err}`;
  });

  await step("合法令牌（运行中捕获）：heartbeat 200、spec 200、跨 task spec 拒绝；结束后旧令牌 401", async () => {
    const { chatId } = await createShellBot("Worker Live");
    try {
      fs.rmSync(TOKEN_OUT, { force: true });
    } catch {
      /* ignore */
    }
    const marker = `__WENYU_MARKER_${Date.now()}`;
    const script = `printf '%s' "$WENYU_TOKEN" > ${TOKEN_OUT}; printf '%s' "$WENYU_DISPATCH_ID" > ${TOKEN_OUT}.dsp; printf '%s' "$WENYU_TASK_ID" > ${TOKEN_OUT}.task; sleep 8; echo '${marker}'`;
    const run = await startRun(chatId, script);
    const token = await waitFor(
      async () => {
        if (!fs.existsSync(TOKEN_OUT)) return null;
        const t = fs.readFileSync(TOKEN_OUT, "utf8").trim();
        return t ? t : null;
      },
      12000,
      200,
      "捕获 worker 令牌",
    );
    assert(token.startsWith("wy_"), `令牌前缀异常：${token.slice(0, 8)}… (len=${token.length})`);
    const dspId = fs.existsSync(TOKEN_OUT + ".dsp") ? fs.readFileSync(TOKEN_OUT + ".dsp", "utf8").trim() : "";
    const taskId = fs.existsSync(TOKEN_OUT + ".task") ? fs.readFileSync(TOKEN_OUT + ".task", "utf8").trim() : "";
    state.capturedToken = token;
    state.capturedDispatchId = dspId;
    // 保存到文件，供后续步骤（worker 越权检查）使用
    fs.writeFileSync(`${TOKEN_OUT}.captured`, JSON.stringify({ token, dspId, taskId }));
    const hb = await rawFetch("POST", "/api/plugins/wenyu-bots/api/worker/heartbeat", { "X-Wenyu-Worker-Token": token }, { dispatchId: dspId });
    assert(hb.status === 200 && hb.data?.ok === true, `合法令牌 heartbeat=${hb.status} ${hb.text.slice(0, 160)}`);
    const pg = await rawFetch("POST", "/api/plugins/wenyu-bots/api/worker/progress", { "X-Wenyu-Worker-Token": token }, { phase: "verify", note: "progress note" });
    assert(pg.status === 200, `progress=${pg.status} ${pg.text.slice(0, 120)}`);
    if (taskId) {
      const spec = await rawFetch("GET", `/api/plugins/wenyu-bots/api/worker/tasks/${taskId}/spec`, { "X-Wenyu-Worker-Token": token });
      assert(spec.status === 200, `spec=${spec.status} ${spec.text.slice(0, 160)}`);
      assert(spec.data?.task?.id === taskId, `spec.task.id=${spec.data?.task?.id}`);
      const other = await rawFetch("GET", "/api/plugins/wenyu-bots/api/worker/tasks/task_does_not_exist/spec", { "X-Wenyu-Worker-Token": token });
      assert(other.status === 403 || other.status === 404 || other.status === 401, `跨 task spec=${other.status}（期望 401/403/404）`);
    }
    // 结束运行（取消 sleep 8），dispatch 终态后旧令牌应失效
    const cancel = await api("POST", `/runs/${run.run.id}/cancel`, { reason: "worker token verify done" });
    assert(cancel.status === 200 || cancel.status === 202, `cancel=${cancel.status}`);
    const done = await waitFor(
      async () => {
        const d = await getRun(run.run.id);
        const active = asArray(d.dispatches).filter((x) => ["queued", "starting", "running"].includes(dispatchStatus(x)));
        return active.length === 0 ? d : null;
      },
      6000,
      200,
      "capture run 终止",
    );
    await sleep(300);
    const hb2 = await rawFetch("POST", "/api/plugins/wenyu-bots/api/worker/heartbeat", { "X-Wenyu-Worker-Token": token }, { dispatchId: dspId });
    assert(hb2.status === 401, `终态后旧令牌 heartbeat=${hb2.status}（期望 401）`);
    return `token=wy_…${token.slice(-4)} heartbeat=200 spec=${taskId ? "200" : "skip"} 吊销后=${hb2.status} run=${done.run.status}`;
  });

  await step("任务经 /worker/report 汇报 succeeded → dispatch/task/run completed 且记录 report", async () => {
    const { chatId } = await createShellBot("Worker Report");
    try {
      fs.rmSync(REPORT_OUT, { force: true });
    } catch {
      /* ignore */
    }
    const reportId = `rep-${Date.now()}`;
    const body = JSON.stringify({ reportId, outcome: "succeeded", summary: "worker report 汇总：全部完成", filesModified: ["a.txt"], exitCode: 0 });
    const script = subst(`__NODE__ __WORKER_CALL__ POST /worker/report '${body}' > ${REPORT_OUT}; sleep 0.5; cat ${REPORT_OUT}`);
    const run = await startRun(chatId, script);
    const outText = await waitFor(
      async () => {
        if (!fs.existsSync(REPORT_OUT)) return null;
        const t = fs.readFileSync(REPORT_OUT, "utf8").trim();
        return /\b200\b/.test(t) ? t : null;
      },
      12000,
      200,
      "worker/report 响应 200",
    );
    const done = await waitRunTerminal(run.run.id, 15000, ["completed", "failed", "partial_failed"]);
    assert(done.run.status === "completed", `run.status=${done.run.status} error=${done.run.error}`);
    const task = asArray(done.tasks)[0];
    assert(task?.status === "completed", `task.status=${task?.status}`);
    const dsp = asArray(done.dispatches)[0];
    assert(dsp && dsp.status === "succeeded", `dispatch.status=${dsp?.status}`);
    const reportText = collectStrings(dsp?.reportJson, dsp?.report, dsp?.resultSummary, task?.resultSummary, outText);
    assert(/全部完成/.test(reportText) || /succeeded/.test(reportText), `report 内容未记录：${reportText.slice(0, 200)}`);
    return `reportId=${reportId} dispatch.status=succeeded run=completed`;
  });

  await step("worker 令牌访问 /runs、/secrets、/needs/{id}/answer、/approvals/rules → 401/403（鉴权关闭模式记录实测）", async () => {
    let token = state.capturedToken;
    if (!token && fs.existsSync(`${TOKEN_OUT}.captured`)) {
      try {
        token = JSON.parse(fs.readFileSync(`${TOKEN_OUT}.captured`, "utf8")).token;
      } catch {
        /* ignore */
      }
    }
    if (!token) throw new Error("未捕获到 worker 令牌，前一步可能失败");
    const results = {};
    // 注意：鉴权关闭时宿主 authWrap 不拦，插件 handler 仍应拒绝非 /worker/* 的 worker 令牌请求（401/403）或忽略头（200）
    for (const p of ["/runs", "/needs", "/secrets", "/approvals/rules"]) {
      const r = await rawFetch("GET", `/api/plugins/wenyu-bots/api${p}`, { "X-Wenyu-Worker-Token": token });
      results[p] = r.status;
    }
    const denied = Object.values(results).every((s) => s === 401 || s === 403);
    if (!denied) {
      // 鉴权关闭时这是可接受的（宿主放行；开启鉴权的服务器在 auth 段严格断言 401）
      console.log(`    [info] NEBULA_AUTH_DISABLED=1 下 worker 令牌访问非 /worker 路径实测：${JSON.stringify(results)}（auth 段严格验证 401）`);
    }
    return `statuses=${JSON.stringify(results)}${denied ? "（全部拒绝）" : "（鉴权关闭，auth 段验证）"}`;
  });
}

/* ------------------------------ 段：restart ------------------------------ */

async function sectionRestart() {
  RUNNER.setSection("restart");
  console.log("\n[restart] kill -9 后同数据目录重启 → lost(host_restart) / 任务重试或完成");

  const { botId, chatId } = await createShellBot("Restart Bot");
  state.restartBotId = botId;
  state.restartChatId = chatId;

  await step("启动长任务 sleep 15 → kill -9 服务 → 同 DATA_DIR 重启 → 服务正常，dispatch lost(host_restart)", async () => {
    const run = await startRun(chatId, "sleep 15");
    const runId = run.run.id;
    state.restartRunId = runId;
    const started = await waitFor(
      async () => {
        const d = await getRun(runId);
        const dsp = asArray(d.dispatches).find((x) => ["starting", "running"].includes(dispatchStatus(x)));
        return dsp ? dsp : null;
      },
      10000,
      200,
      "长任务 dispatch 启动",
    );
    assert(started?.id, "未找到启动中的 dispatch");
    state.restartDispatchId = started.id;
    // kill -9 整个进程组
    const rec = mainRec;
    assert(rec?.proc, "主服务未运行");
    try {
      process.kill(-rec.proc.pid, "SIGKILL");
    } catch {
      try {
        rec.proc.kill("SIGKILL");
      } catch {
        /* ignore */
      }
    }
    await sleep(600);
    // 清理可能残留的 sleep 子进程（宿主被强杀后可能成为孤儿），避免干扰
    await killByPattern("sleep 15__");
    // 以同一数据目录重启
    mainRec = await startServer({
      port: PORT,
      dataDir: DATA_ROOT.dataDir,
      cwd: CWD_DIR,
      logPath: LOG_PATH,
      env: serverEnv(),
      appendLog: true,
    });
    RUNNER.registerCleanup(async () => {
      if (mainRec) await stopServer(mainRec, "SIGTERM", 3000);
    });
    const s = await api("GET", "/sidebar");
    assert(s.status === 200, `重启后 /sidebar=${s.status}`);
    assert(asArray(s.data?.bots).some((b) => b.id === botId), "重启后 bot 丢失");
    // 观察原 run：dispatch 应为 lost + error_code host_restart；任务 retried(ready/new attempt) 或 completed
    const obs = await waitFor(
      async () => {
        const d = await getRun(runId);
        const oldDsp = asArray(d.dispatches).find((x) => x.id === started.id);
        const st = dispatchStatus(oldDsp);
        const hasNew = asArray(d.dispatches).some((x) => x.id !== started.id);
        const task = asArray(d.tasks)[0];
        if (st === "lost" || st === "cancelled" || st === "failed") {
          return { d, oldDsp, hasNew, task };
        }
        if (d.run.status === "completed" || d.run.status === "failed") return { d, oldDsp, hasNew, task };
        return null;
      },
      8000,
      300,
      "重启后原 dispatch 状态",
    );
    const st = dispatchStatus(obs.oldDsp);
    const code = pick(obs.oldDsp, "errorCode", "error_code");
    assert(st === "lost", `原 dispatch.status=${st}（期望 lost）；error_code=${code}`);
    assert(code === "host_restart", `原 dispatch.error_code=${JSON.stringify(code)}（期望 host_restart）`);
    const task = obs.task;
    const taskOk = ["ready", "dispatched", "completed", "pending"].includes(task?.status);
    assert(taskOk, `task.status=${task?.status}（期望 ready/重试/完成）`);
    // 取消重启后的 run，避免 sleep 15 持续占用
    await api("POST", `/runs/${runId}/cancel`, { reason: "restart verify cleanup" });
    return `dispatch lost error_code=host_restart；task=${task?.status} attempt=${task?.attempt} newDispatch=${obs.hasNew} run=${obs.d.run.status}`;
  });
}

/* ------------------------------ 段：audit ------------------------------ */

async function sectionAudit() {
  RUNNER.setSection("audit");
  console.log("\n[audit] /api/audit 含 bots-run / bots-dispatch / bots-approve");

  await step("GET /api/audit 含 bots-run / bots-dispatch / bots-approve 事件", async () => {
    const r = await sys("GET", "/api/audit?limit=200");
    assert(r.status === 200, `GET /api/audit=${r.status} ${r.text.slice(0, 160)}`);
    const events = asArray(r.data?.events || r.data?.items || r.data?.audit);
    const types = events.map((e) => e.type);
    for (const t of ["bots-run", "bots-dispatch", "bots-approve"]) {
      assert(types.includes(t), `审计缺少 type=${t}（现有 bots-*：${[...new Set(types.filter((x) => String(x).startsWith("bots-")))].join(",")}）`);
    }
    const count = (t) => types.filter((x) => x === t).length;
    // 专项过滤也可查
    for (const t of ["bots-run", "bots-dispatch", "bots-approve"]) {
      const f = await sys("GET", `/api/audit?type=${t}&limit=50`);
      assert(f.status === 200, `audit?type=${t}=${f.status}`);
      const fe = asArray(f.data?.events);
      assert(fe.length >= 1 && fe.every((e) => e.type === t), `audit?type=${t} 返回 ${fe.length} 条 / types=${[...new Set(fe.map((e) => e.type))]}`);
    }
    return `bots-run=${count("bots-run")} bots-dispatch=${count("bots-dispatch")} bots-approve=${count("bots-approve")} (events=${events.length})`;
  });
}

/* ------------------------------ 段：notify ------------------------------ */

async function startHookServer() {
  await new Promise((resolve, reject) => {
    hookServer = http.createServer((req, res) => {
      let raw = "";
      req.on("data", (c) => (raw += c.toString()));
      req.on("end", () => {
        let json = null;
        try {
          json = JSON.parse(raw);
        } catch {
          /* ignore */
        }
        hookReceived.push({ method: req.method, url: req.url, headers: req.headers, body: json, raw, ts: Date.now() });
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      });
    });
    hookServer.once("error", reject);
    hookServer.listen(HOOK_PORT, "127.0.0.1", () => resolve());
  });
}

async function sectionNotify() {
  RUNNER.setSection("notify");
  console.log(`\n[notify] webhook 通道 + 本地接收器 127.0.0.1:${HOOK_PORT} / 签名 / outbox / test`);

  const secret = "s3cret";
  const channel = { id: "wh1", name: "test", type: "webhook", url: `http://127.0.0.1:${HOOK_PORT}/hook`, secret, events: ["run.completed", "run.failed", "needs.created"], enabled: true };
  state.hookSecret = secret;

  await step(`启动本地 webhook 接收器 127.0.0.1:${HOOK_PORT} 并 PUT /notify/channels`, async () => {
    try {
      await startHookServer();
      RUNNER.registerCleanup(async () => {
        if (hookServer) await new Promise((r) => hookServer.close(() => r()));
      });
    } catch (err) {
      throw new Error(`无法监听 ${HOOK_PORT}：${err instanceof Error ? err.message : err}`);
    }
    const put = await api("PUT", "/notify/channels", { channels: [channel] });
    assert(put.status === 200, `PUT /notify/channels=${put.status} ${put.text.slice(0, 200)}`);
    const get = await api("GET", "/notify/channels");
    assert(get.status === 200, `GET /notify/channels=${get.status}`);
    const chs = asArray(get.data?.channels);
    const ch = chs.find((c) => c.id === "wh1" || c.name === "test");
    assert(ch, `GET /notify/channels 缺 wh1：${JSON.stringify(chs).slice(0, 200)}`);
    assert(ch.type === "webhook", `type=${ch.type}`);
    // secret 不应回显明文
    assert(!JSON.stringify(ch).includes(secret), `GET /notify/channels 回显了明文 secret：${JSON.stringify(ch)}`);
    return `channels=${chs.length} ch=${ch.id || ch.name}`;
  });

  await step("触发 run completed → 接收器收到 POST，X-Nebula-Event/Delivery/Signature 验签通过", async () => {
    hookReceived.length = 0;
    const { chatId } = await createShellBot("Notify Bot");
    const run = await startRun(chatId, "echo notify");
    const done = await waitRunTerminal(run.run.id, 20000, ["completed", "failed", "partial_failed"]);
    assert(done.run.status === "completed", `run.status=${done.run.status}`);
    const hit = await waitFor(
      async () => hookReceived.find((h) => h.method === "POST") || null,
      15000,
      300,
      "webhook 接收",
    );
    assert(hit.url === "/hook", `url=${hit.url}`);
    assert(hit.headers["x-nebula-event"], `缺 X-Nebula-Event：${JSON.stringify(Object.keys(hit.headers))}`);
    assert(hit.headers["x-nebula-delivery"], "缺 X-Nebula-Delivery");
    const sig = String(hit.headers["x-nebula-signature"] || "");
    assert(/^sha256=[0-9a-f]{64}$/.test(sig), `X-Nebula-Signature 格式=${sig}`);
    const expected = "sha256=" + hmacHex(secret, hit.raw);
    assert(sig === expected, `签名不匹配：got=${sig} expected=${expected}`);
    assert(hit.body && typeof hit.body === "object", `body 非 JSON：${hit.raw.slice(0, 120)}`);
    assert(/run\.completed/.test(String(hit.headers["x-nebula-event"])) || /run\.completed/.test(hit.raw), `事件不是 run.completed：${hit.headers["x-nebula-event"]} ${hit.raw.slice(0, 120)}`);
    state.deliveryId = hit.headers["x-nebula-delivery"];
    return `event=${hit.headers["x-nebula-event"]} delivery=${state.deliveryId} sig=ok`;
  });

  await step("GET /notify/outbox 显示 sent；POST /notify/test 入队并投递", async () => {
    const outbox = await waitFor(
      async () => {
        const r = await api("GET", "/notify/outbox?limit=50");
        if (r.status !== 200) return null;
        const list = asArray(r.data?.outbox);
        return list.some((x) => x.status === "sent") ? list : null;
      },
      10000,
      300,
      "outbox sent",
    );
    const sent = outbox.find((x) => x.status === "sent");
    assert(sent, "outbox 无 sent 记录");
    const before = hookReceived.length;
    const t = await api("POST", "/notify/test", { channelId: "wh1" });
    assert(t.status === 200 || t.status === 202 || t.status === 201, `POST /notify/test=${t.status} ${t.text.slice(0, 200)}`);
    await waitFor(async () => hookReceived.length > before, 12000, 300, "notify.test 投递");
    const testHit = hookReceived[hookReceived.length - 1];
    const tExpected = "sha256=" + hmacHex(secret, testHit.raw);
    assert(String(testHit.headers["x-nebula-signature"]) === tExpected, "notify.test 签名不匹配");
    assert(/test/i.test(String(testHit.headers["x-nebula-event"] || "") + testHit.raw), `notify.test 事件头=${testHit.headers["x-nebula-event"]}`);
    return `outbox sent=${outbox.filter((x) => x.status === "sent").length} testDelivery=${testHit.headers["x-nebula-delivery"]}`;
  });
}

/* ------------------------------ 段：auth ------------------------------ */

async function sectionAuth() {
  RUNNER.setSection("auth");
  console.log("\n[auth] 独立服务（开启鉴权，NEBULA_AUTH_PASSWORD）：401 / CSRF 403 / Bearer / EventSource");

  const tmp = makeDataDir("auth");
  const authPort = PORT + 100;
  const authBase = `http://127.0.0.1:${authPort}`;
  const authLog = "/tmp/nebula-wenyu-auth-verify.log";
  const authCwd = "/tmp/nebula-wenyu-auth-verify-cwd";
  const env = { ...process.env, NEBULA_WEB_DIR: path.join(ROOT, "dist", "web"), NEBULA_AUTH_PASSWORD: AUTH_PASSWORD, CONSOLE_ENCRYPTION_KEY: ENV_KEY, HOST: "127.0.0.1" };
  delete env.NEBULA_AUTH_DISABLED;
  delete env.DATA_DIR;
  delete env.PORT;

  await step(`启动鉴权服务（端口 ${authPort}，NEBULA_AUTH_PASSWORD）→ /api/health authEnabled`, async () => {
    if (await isPortOpen(authPort)) {
      throw new Error(`端口 ${authPort} 已被占用`);
    }
    fs.mkdirSync(authCwd, { recursive: true });
    const logFd = fs.openSync(authLog, "w");
    const proc = spawn(BIN, ["-port", String(authPort), "-data-dir", tmp.dataDir], {
      cwd: authCwd,
      env,
      stdio: ["ignore", logFd, logFd],
      detached: true,
    });
    authRec = { proc, base: authBase, port: authPort, dataDir: tmp.dataDir, logPath: authLog, exited: false };
    proc.once("exit", () => (authRec.exited = true));
    RUNNER.registerCleanup(async () => {
      if (authRec) await stopServer(authRec, "SIGTERM", 3000);
      removeTree(tmp.parent, RUNNER);
    });
    const ok = await waitFor(
      async () => {
        try {
          const res = await fetch(`${authBase}/api/health`, { signal: AbortSignal.timeout(1500) });
          return res.status === 200;
        } catch {
          return false;
        }
      },
      30000,
      250,
      "鉴权服务健康检查",
    );
    assert(ok, "鉴权服务未就绪");
    const h = await jsonReq(authBase, "GET", "/api/health");
    assert(h.data?.authEnabled === true, `authEnabled=${JSON.stringify(h.data)}`);
    return `port=${authPort} authEnabled=true`;
  });

  const ah = (method, p, body, headers = {}) => jsonReq(authBase, method, p, body, headers, 15000);

  await step("未登录 GET /api/plugins/wenyu-bots/api/sidebar → 401；POST 消息 → 401", async () => {
    const r = await ah("GET", "/api/plugins/wenyu-bots/api/sidebar");
    assert(r.status === 401, `未登录 sidebar=${r.status} ${r.text.slice(0, 120)}`);
    const p = await ah("POST", "/api/plugins/wenyu-bots/api/bots", { name: "Anon" });
    assert(p.status === 401, `未登录 POST /bots=${p.status}`);
    return `sidebar=401 post=401（${r.data?.error || ""}）`;
  });

  let cookie = "";
  let apiToken = "";
  let createdBotId = "";
  await step("登录（NEBULA_AUTH_PASSWORD）→ Cookie；无 X-Requested-With POST → 403；带头 → 201", async () => {
    const login = await ah("POST", "/api/auth/login", { username: "admin", password: AUTH_PASSWORD });
    assert(login.status === 200, `login=${login.status} ${login.text.slice(0, 160)}`);
    const m = /nebula_session=[^;]+/.exec(login.headers.get("set-cookie") || "");
    assert(m, "登录未返回 nebula_session Cookie");
    cookie = m[0];
    // 无 CSRF 头
    const noHdr = await ah("POST", "/api/plugins/wenyu-bots/api/bots", { name: "Csrf Bot" }, { Cookie: cookie });
    assert(noHdr.status === 403, `Cookie 无 X-Requested-With 应 403，实际 ${noHdr.status} ${noHdr.text.slice(0, 160)}`);
    // 跨域 Origin + 无头
    const cross = await ah("POST", "/api/plugins/wenyu-bots/api/bots", { name: "Csrf Bot 2" }, { Cookie: cookie, Origin: "http://evil.example" });
    assert(cross.status === 403, `跨域 Origin POST=${cross.status}`);
    // 带 X-Requested-With
    const ok = await ah("POST", "/api/plugins/wenyu-bots/api/bots", { name: "Csrf Bot" }, { Cookie: cookie, "X-Requested-With": "XMLHttpRequest" });
    assert(ok.status === 201 && ok.data?.bot?.id, `带头 POST 应 201，实际 ${ok.status} ${ok.text.slice(0, 160)}`);
    createdBotId = ok.data.bot.id;
    // GET 不需要 CSRF 头
    const g = await ah("GET", "/api/plugins/wenyu-bots/api/sidebar", undefined, { Cookie: cookie });
    assert(g.status === 200, `Cookie GET sidebar=${g.status}`);
    assert(asArray(g.data?.bots).some((b) => b.id === createdBotId), "sidebar 缺 Csrf Bot");
    return `无头=403 跨域=403 带头=201 bot=${createdBotId}`;
  });

  await step("API Token Bearer 可读 REST（免 CSRF 写）", async () => {
    const t = await ah("POST", "/api/auth/tokens", { name: "wenyu-verify", expiresInDays: 7 }, { Cookie: cookie, "X-Requested-With": "XMLHttpRequest" });
    assert(t.status === 201 && t.data?.token, `创建 token=${t.status} ${t.text.slice(0, 200)}`);
    apiToken = t.data.token;
    const g = await ah("GET", "/api/plugins/wenyu-bots/api/sidebar", undefined, { Authorization: `Bearer ${apiToken}` });
    assert(g.status === 200, `Bearer GET sidebar=${g.status} ${g.text.slice(0, 120)}`);
    const w = await ah("POST", "/api/plugins/wenyu-bots/api/bots", { name: "Bearer Bot" }, { Authorization: `Bearer ${apiToken}` });
    assert(w.status === 201 || w.status === 200, `Bearer POST /bots=${w.status} ${w.text.slice(0, 160)}`);
    return `token=${apiToken.slice(0, 6)}… sidebar=200 post=${w.status}`;
  });

  await step("EventSource GET /events（Cookie）→ text/event-stream 且含 retry:", async () => {
    const ctrl = new AbortController();
    const res = await fetch(`${authBase}/api/plugins/wenyu-bots/api/events`, {
      headers: { Cookie: cookie, Accept: "text/event-stream" },
      signal: ctrl.signal,
    });
    assert(res.status === 200, `SSE status=${res.status}`);
    const ct = res.headers.get("content-type") || "";
    assert(/text\/event-stream/.test(ct), `content-type=${ct}`);
    const reader = res.body.getReader();
    let text = "";
    const deadline = Date.now() + 4000;
    try {
      while (Date.now() < deadline) {
        const chunk = await Promise.race([reader.read(), sleep(400).then(() => ({ timeout: true }))]);
        if (chunk?.timeout) {
          if (text.includes("retry:")) break;
          continue;
        }
        if (chunk.done) break;
        text += Buffer.from(chunk.value).toString("utf8");
        if (text.includes("retry:")) break;
      }
    } finally {
      ctrl.abort();
    }
    assert(/retry:\s*\d+/.test(text), `SSE 首帧无 retry: ${JSON.stringify(text.slice(0, 100))}`);
    return `content-type=${ct.split(";")[0]} 首帧=${text.split("\n")[0]}`;
  });

  await step("worker 令牌在鉴权开启时：/worker/heartbeat 无 Cookie 200；访问 /runs /secrets /needs /approvals → 401", async () => {
    // 在鉴权服务上跑一个 shell 任务获取真实 worker 令牌（shell 任务的 BaseURL 指向鉴权服务）
    const b = await ah("POST", "/api/plugins/wenyu-bots/api/bots", { name: "Auth Worker Bot", agent: "shell" }, { Cookie: cookie, "X-Requested-With": "XMLHttpRequest" });
    assert(b.status === 201, `创建 bot=${b.status}`);
    const botId = b.data.bot.id;
    const chats = await ah("GET", `/api/plugins/wenyu-bots/api/bots/${botId}/chats`, undefined, { Cookie: cookie });
    const chat = asArray(chats.data?.chats)[0];
    assert(chat?.id, "缺聊天");
    const outFile = `${TOKEN_OUT}.auth`;
    try {
      fs.rmSync(outFile, { force: true });
    } catch {
      /* ignore */
    }
    const script = `printf '%s' "$WENYU_TOKEN" > ${outFile}; printf '%s' "$WENYU_DISPATCH_ID" > ${outFile}.dsp; sleep 1; echo done`;
    const run = await ah("POST", "/api/plugins/wenyu-bots/api/runs", { chatId: chat.id, message: script }, { Cookie: cookie, "X-Requested-With": "XMLHttpRequest" });
    assert(run.status === 201 || run.status === 200, `POST /runs=${run.status} ${run.text.slice(0, 200)}`);
    if (run.data?.run?.status === "awaiting_plan") {
      const needs = asArray(run.data.needs);
      const n = needs.find((x) => x.kind === "plan_approval");
      assert(n?.id, "awaiting_plan 但响应无 plan_approval need");
      const ap = await ah("POST", `/api/plugins/wenyu-bots/api/needs/${n.id}/answer`, { choice: "approve" }, { Cookie: cookie, "X-Requested-With": "XMLHttpRequest" });
      assert(ap.status === 200, `批准计划=${ap.status} ${ap.text.slice(0, 160)}`);
    }
    const token = await waitFor(
      async () => {
        if (!fs.existsSync(outFile)) return null;
        const t = fs.readFileSync(outFile, "utf8").trim();
        return t ? t : null;
      },
      12000,
      200,
      "鉴权服务捕获 worker 令牌",
    );
    assert(token.startsWith("wy_"), `令牌前缀异常：${token.slice(0, 6)}`);
    const dspId = fs.existsSync(outFile + ".dsp") ? fs.readFileSync(outFile + ".dsp", "utf8").trim() : "";
    const hb = await ah("POST", "/api/plugins/wenyu-bots/api/worker/heartbeat", { dispatchId: dspId }, { "X-Wenyu-Worker-Token": token });
    assert(hb.status === 200 && hb.data?.ok === true, `鉴权开启时 /worker/heartbeat=${hb.status} ${hb.text.slice(0, 160)}`);
    // 无令牌访问 worker → 401
    const noTok = await ah("POST", "/api/plugins/wenyu-bots/api/worker/heartbeat", { dispatchId: dspId });
    assert(noTok.status === 401, `无令牌 /worker/heartbeat=${noTok.status}`);
    const statuses = {};
    for (const p of ["/runs", "/secrets", "/needs", "/approvals/rules"]) {
      const r = await ah("GET", `/api/plugins/wenyu-bots/api${p}`, undefined, { "X-Wenyu-Worker-Token": token });
      statuses[p] = r.status;
      assert(r.status === 401 || r.status === 403, `worker 令牌访问 ${p} 应 401/403，实际 ${r.status}`);
    }
    // 清理：等 run 完成后取消/结束
    await waitFor(
      async () => {
        const r = await ah("GET", `/api/plugins/wenyu-bots/api/runs/${run.data.run.id}`, undefined, { Cookie: cookie });
        return r.data?.run?.status === "completed" || r.data?.run?.status === "failed";
      },
      10000,
      250,
      "auth run 结束",
    );
    return `worker heartbeat=200 无令牌=401 越权=${JSON.stringify(statuses)}`;
  });
}

/* ------------------------------ 主流程 ------------------------------ */

async function main() {
  const t0 = Date.now();
  console.log(`\n== NEBULA Console wenyu-bots 验证（port=${PORT}，sections=${only.size ? [...only].join(",") : "all"}）==`);
  try {
    await buildBinary(RUNNER, { skipBuild: CLI.skipBuild });
    Object.assign(DATA_ROOT, makeDataDir("verify"));
    RUNNER.registerCleanup(async () => {
      if (mainRec) await stopServer(mainRec, "SIGTERM", 3500);
    });
    RUNNER.registerCleanup(async () => {
      if (!CLI.keepData) removeTree(DATA_ROOT.parent, RUNNER);
      else console.log(`[cleanup] 保留数据目录：${DATA_ROOT.parent}`);
    });
    RUNNER.registerCleanup(async () => {
      for (const f of [ASK_OUT + "1", ASK_OUT + "2", ASK_OUT + "3", TOKEN_OUT, TOKEN_OUT + ".dsp", TOKEN_OUT + ".task", TOKEN_OUT + ".auth", TOKEN_OUT + ".auth.dsp", TOKEN_OUT + ".captured", REPORT_OUT]) {
        try {
          fs.rmSync(f, { force: true });
        } catch {
          /* ignore */
        }
      }
      removeTree(TEST_WS_A);
      removeTree(TEST_WS_B);
      await killByPattern("sleep 20__");
      await killByPattern("sleep 15__");
    });
    mainRec = await startServer({
      port: PORT,
      dataDir: DATA_ROOT.dataDir,
      cwd: CWD_DIR,
      logPath: LOG_PATH,
      env: serverEnv({ NEBULA_WEB_DIR: path.join(ROOT, "dist", "web") }),
    });
    console.log(`[server] 已启动：${BASE} · DATA_DIR=${DATA_ROOT.dataDir}`);

    const sections = { reg: sectionReg, lifecycle: sectionLifecycle, data: sectionData, orchestration: sectionOrchestration, needs: sectionNeeds, worker: sectionWorker, restart: sectionRestart, audit: sectionAudit, notify: sectionNotify, auth: sectionAuth };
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
    // 确保没有遗留测试 sleep
    await killByPattern("sleep 20").catch(() => {});
    await killByPattern("sleep 15").catch(() => {});
  }
  const { passed, failed, skipped, report } = RUNNER.writeReport({
    durationMs: Date.now() - t0,
    port: PORT,
    dataDir: DATA_ROOT.dataDir || "",
    sections: only.size ? [...only] : Object.keys({ reg: 1, lifecycle: 1, data: 1, orchestration: 1, needs: 1, worker: 1, restart: 1, audit: 1, notify: 1, auth: 1 }),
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
