#!/usr/bin/env node
/**
 * NEBULA Console — wenyu-bots 安全验收脚本（secrets / policy / approvals / webhook / redaction / CSRF）。
 *
 * 覆盖（--only=<section[,section]>）：
 *   secrets   POST/GET/PATCH(keepSecret/value)/DELETE(confirm) /secrets；DB ciphertext enc:v1:；无明文/密文回显；重复 409；审计 bots-secret
 *   policy    POST /policy/check：rm -rf / deny、sudo deny、curl|sh deny、git add ask/allow、git push --force ask(high/priority high)
 *   approvals /worker/check permission → need → answer allow+remember{scope:bot} → 规则命中 allow(ruleId) → 撤销 → ask；
 *             高危 remember 不生成规则
 *   webhook   POST /webhooks 返回 secret 一次；触发 HMAC(secret, ts+"."+body) 有效 → 200 且消息/run 创建；
 *             错签 401、过期 ts 401、重放 X-Nebula-Delivery 409、缺头 401
 *   redact    shell 任务打印 bot 秘密值与原始 sk-ant token → 日志/报告/消息/审计/服务日志均无明文，含 [REDACTED]/**\*\***
 *   auth      另起开启鉴权服务：Cookie 无 X-Requested-With POST → 403、带头 → 201；worker 令牌无 Cookie 访问 /worker/heartbeat → 200
 *
 * 用法：node scripts/verify-wenyu-security.mjs [--skip-build] [--keep-data] [--port 3094] [--only=secrets]
 * 环境变量：WENYU_SECURITY_PORT（3094）
 */
import { spawn } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import {
  ROOT,
  BIN,
  sleep,
  pick,
  asArray,
  parseCli,
  createRunner,
  makeDataDir,
  removeTree,
  buildBinary,
  startServer,
  stopServer,
  killByPattern,
  jsonReq,
  waitFor,
  hmacHex,
  isPortOpen,
  randomKeyHex,
  fs,
  path,
} from "./fixtures/wenyu/verify-lib.mjs";

const CLI = parseCli(3094, "WENYU_SECURITY_PORT", "/tmp/wenyu-security-report.json");
const PORT = CLI.port;
const BASE = `http://127.0.0.1:${PORT}`;
const RUNNER = createRunner("verify-wenyu-security", CLI.reportPath);
const { record, step, assert } = RUNNER;
const only = new Set(CLI.only);
const want = (name) => only.size === 0 || only.has(name);

const CWD_DIR = "/tmp/nebula-wenyu-security-verify-cwd";
const LOG_PATH = "/tmp/nebula-wenyu-security-verify-server.log";
const ENV_KEY = randomKeyHex();
const DATA_ROOT = { parent: "", dataDir: "" };
const TOKEN_OUT = `/tmp/wenyu-sec-token-${process.pid}.txt`;
const AUTH_PASSWORD = "WenyuSec#2026";
const SECRET_PLAIN = "sk-ant-test-1234567890abcdef";
const SECRET_UPDATED = "sk-ant-updated-0987654321wxyz";
let mainRec = null;
const state = {};

const api = (method, p, body, headers = {}, timeoutMs = 25000) => jsonReq(BASE, method, `/api/plugins/wenyu-bots/api${p}`, body, headers, timeoutMs);
const sys = (method, p, body, headers = {}, timeoutMs = 25000) => jsonReq(BASE, method, p, body, headers, timeoutMs);

function serverEnv(extra = {}) {
  return { NEBULA_AUTH_DISABLED: "1", CONSOLE_ENCRYPTION_KEY: ENV_KEY, LOG_FORMAT: "text", LOG_LEVEL: "info", ...extra };
}

function openDb() {
  const db = new DatabaseSync(path.join(DATA_ROOT.dataDir, "nebula.db"), { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout=4000");
  } catch {
    /* ignore */
  }
  return db;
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

async function waitRunTerminal(runId, timeoutMs = 30000, allowed = ["completed", "failed", "partial_failed", "cancelled"]) {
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

function collect(v) {
  if (v === undefined || v === null) return "";
  if (typeof v === "string") return v;
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
}

function decisionOf(data) {
  const d = data?.decision || data || {};
  return {
    raw: data,
    effect: d.effect || d.Effect || data?.effect,
    risk: d.risk || d.Risk || data?.risk,
    ruleId: d.ruleId || d.RuleID || data?.ruleId || d.rule?.id || "",
    needId: d.needId || d.NeedID || data?.needId || d.need?.id || data?.need?.id || "",
    priority: d.priority || d.need?.priority || data?.need?.priority || data?.priority || "",
    reason: d.reason || d.Reason || data?.reason || "",
  };
}

/** Start a long-running shell dispatch, capture its worker token + dispatch/task id. */
async function startCaptureTask(base, call, baseName) {
  const b = await call("POST", "/bots", { name: `${baseName}-${Date.now().toString(36)}`.slice(0, 40), agent: "shell" });
  assert(b.status === 201, `创建 bot=${b.status} ${b.text.slice(0, 160)}`);
  const botId = b.data.bot.id;
  const c = await call("GET", `/bots/${botId}/chats`);
  const chat = asArray(c.data?.chats)[0];
  assert(chat?.id, "缺聊天");
  const out = `${TOKEN_OUT}.${baseName}`;
  try {
    fs.rmSync(out, { force: true });
    fs.rmSync(out + ".dsp", { force: true });
    fs.rmSync(out + ".task", { force: true });
  } catch {
    /* ignore */
  }
  const script = `printf '%s' "$WENYU_TOKEN" > ${out}; printf '%s' "$WENYU_DISPATCH_ID" > ${out}.dsp; printf '%s' "$WENYU_TASK_ID" > ${out}.task; sleep 50`;
  const r = await call("POST", "/runs", { chatId: chat.id, message: script, autoApprove: true });
  assert(r.status === 201 || r.status === 200, `POST /runs=${r.status} ${r.text.slice(0, 300)}`);
  let run = r.data.run;
  if (run.status === "awaiting_plan") {
    const need = asArray(r.data.needs).find((n) => n.kind === "plan_approval");
    assert(need?.id, "awaiting_plan 缺 need");
    const a = await call("POST", `/needs/${need.id}/answer`, { choice: "approve" });
    assert(a.status === 200, `批准=${a.status}`);
  }
  const token = await waitFor(
    async () => {
      if (!fs.existsSync(out)) return null;
      const t = fs.readFileSync(out, "utf8").trim();
      return t ? t : null;
    },
    12000,
    200,
    "捕获 worker 令牌",
  );
  const dspId = fs.existsSync(out + ".dsp") ? fs.readFileSync(out + ".dsp", "utf8").trim() : "";
  const taskId = fs.existsSync(out + ".task") ? fs.readFileSync(out + ".task", "utf8").trim() : "";
  assert(token.startsWith("wy_"), `令牌前缀异常：${token.slice(0, 6)}…`);
  return { botId, chatId: chat.id, runId: run.id, token, dspId, taskId, out };
}

/* ------------------------------ sections ------------------------------ */

async function sectionSecrets() {
  RUNNER.setSection("secrets");
  console.log("\n[secrets] /secrets CRUD / 加密落库 / 不回显 / 审计");

  const { botId } = await createBot("shell", "Sec Bot");
  state.secretBotId = botId;
  let secretId = "";
  let cipher1 = "";

  await step("POST /secrets → 201（hint 末 4 位，无明文/密文）；重复 → 409", async () => {
    const r = await api("POST", "/secrets", { name: "ANTHROPIC_API_KEY", value: SECRET_PLAIN, provider: "anthropic", botId });
    assert(r.status === 201, `POST /secrets=${r.status} ${r.text.slice(0, 200)}`);
    const s = r.data?.secret || r.data;
    secretId = s.id;
    state.secretId = secretId;
    assert(secretId, "响应缺 secret.id");
    assert(s.hint && String(s.hint).includes("cdef"), `hint=${JSON.stringify(s.hint)}（期望末 4 位 cdef）`);
    assert(s.hasValue === true || s.hasValue === undefined, `hasValue=${s.hasValue}`);
    const raw = JSON.stringify(r.data);
    assert(!raw.includes(SECRET_PLAIN), "POST /secrets 响应泄露明文");
    assert(!raw.includes("enc:v1:"), "POST /secrets 响应泄露密文");
    assert(!("ciphertext" in s), "POST /secrets 响应包含 ciphertext 字段");
    const dup = await api("POST", "/secrets", { name: "ANTHROPIC_API_KEY", value: "sk-ant-other-0000000000000000", botId });
    assert(dup.status === 409, `重复 secret 应 409，实际 ${dup.status} ${dup.text.slice(0, 160)}`);
    // 名称校验
    const badName = await api("POST", "/secrets", { name: "lowercase", value: "x", botId });
    assert(badName.status === 400, `非法名称应 400，实际 ${badName.status}`);
    return `id=${secretId} hint=${s.hint} dup=409`;
  });

  await step("GET /secrets 无明文/密文；直读 DB ciphertext 以 enc:v1: 开头且不含明文", async () => {
    const g = await api("GET", `/secrets?botId=${encodeURIComponent(botId)}`);
    assert(g.status === 200, `GET /secrets=${g.status} ${g.text.slice(0, 160)}`);
    const list = asArray(g.data?.secrets);
    const s = list.find((x) => x.id === secretId);
    assert(s, `GET /secrets 缺 secret（列表 ${list.length}）`);
    const raw = JSON.stringify(g.data);
    assert(!raw.includes(SECRET_PLAIN), "GET /secrets 泄露明文");
    assert(!raw.includes("enc:v1:"), "GET /secrets 泄露密文");
    assert(!("ciphertext" in s), "GET /secrets 项包含 ciphertext");
    assert(String(s.hint).includes("cdef"), `GET hint=${s.hint}`);
    const db = openDb();
    try {
      const row = db.prepare("SELECT ciphertext, hint, fingerprint FROM wy_secrets WHERE id=?").get(secretId);
      assert(row, "DB 无 wy_secrets 行");
      assert(String(row.ciphertext).startsWith("enc:v1:"), `DB ciphertext 前缀=${String(row.ciphertext).slice(0, 12)}`);
      assert(!String(row.ciphertext).includes(SECRET_PLAIN), "DB ciphertext 含明文");
      assert(String(row.hint).includes("cdef"), `DB hint=${row.hint}`);
      assert(/^[0-9a-f]{8,}$/.test(String(row.fingerprint || "")), `DB fingerprint=${row.fingerprint}`);
      cipher1 = row.ciphertext;
    } finally {
      db.close();
    }
    return `hint=${s.hint} ciphertext=enc:v1:…(${cipher1.length})`;
  });

  await step("PATCH {keepSecret:true} 保留旧密文；PATCH {value} 更新密文与 hint；响应无明文", async () => {
    const k = await api("PATCH", `/secrets/${secretId}`, { value: "", keepSecret: true });
    assert(k.status === 200, `PATCH keepSecret=${k.status} ${k.text.slice(0, 200)}`);
    assert(!JSON.stringify(k.data).includes(SECRET_PLAIN), "PATCH keepSecret 响应泄露明文");
    let db = openDb();
    try {
      const row = db.prepare("SELECT ciphertext FROM wy_secrets WHERE id=?").get(secretId);
      assert(row && row.ciphertext === cipher1, "keepSecret 后密文变化");
    } finally {
      db.close();
    }
    const u = await api("PATCH", `/secrets/${secretId}`, { value: SECRET_UPDATED });
    assert(u.status === 200, `PATCH value=${u.status} ${u.text.slice(0, 200)}`);
    const us = u.data?.secret || u.data;
    assert(!JSON.stringify(u.data).includes(SECRET_UPDATED), "PATCH value 响应泄露新明文");
    assert(!JSON.stringify(u.data).includes("enc:v1:"), "PATCH value 响应泄露密文");
    assert(String(us.hint || "").includes("wxyz"), `PATCH 后 hint=${us.hint}（期望末 4 位 wxyz）`);
    db = openDb();
    try {
      const row = db.prepare("SELECT ciphertext, hint FROM wy_secrets WHERE id=?").get(secretId);
      assert(row && row.ciphertext !== cipher1, "PATCH value 后密文未变化");
      assert(String(row.ciphertext).startsWith("enc:v1:"), "新密文非 enc:v1:");
      assert(!String(row.ciphertext).includes(SECRET_UPDATED), "新密文含明文");
      cipher1 = row.ciphertext;
    } finally {
      db.close();
    }
    return `keepSecret 保留旧密文；新 hint=${us.hint}`;
  });

  await step("DELETE 无 confirm → 400；confirm:true → ok；DELETE 后不可见", async () => {
    const no = await api("DELETE", `/secrets/${secretId}`, {});
    assert(no.status === 400, `无 confirm 应 400，实际 ${no.status} ${no.text.slice(0, 160)}`);
    const no2 = await api("DELETE", `/secrets/${secretId}`, { confirm: false });
    assert(no2.status === 400, `confirm:false 应 400，实际 ${no2.status}`);
    const yes = await api("DELETE", `/secrets/${secretId}`, { confirm: true });
    assert(yes.status === 200 && (yes.data?.ok === true || yes.data?.ok === undefined), `confirm 删除=${yes.status} ${yes.text.slice(0, 160)}`);
    const g = await api("GET", `/secrets?botId=${encodeURIComponent(botId)}`);
    assert(!asArray(g.data?.secrets).some((x) => x.id === secretId), "删除后 GET /secrets 仍列出");
    const db = openDb();
    try {
      const row = db.prepare("SELECT id FROM wy_secrets WHERE id=?").get(secretId);
      assert(!row, "删除后 DB 仍存在 wy_secrets 行");
    } finally {
      db.close();
    }
    return `无 confirm=400 confirm=${yes.status} db 行已删`;
  });

  await step("审计 bots-secret 存在且不含明文/密文/hint 之外片段", async () => {
    const a = await sys("GET", "/api/audit?type=bots-secret&limit=100");
    assert(a.status === 200, `audit=${a.status}`);
    const evs = asArray(a.data?.events || a.data?.items);
    assert(evs.length >= 2, `bots-secret 审计过少（${evs.length}）`);
    const raw = JSON.stringify(evs);
    for (const needle of [SECRET_PLAIN, SECRET_UPDATED, "enc:v1:"]) {
      assert(!raw.includes(needle), `bots-secret 审计泄露：${needle}`);
    }
    // 全量审计也不应含明文
    const all = await sys("GET", "/api/audit?limit=200");
    const allRaw = JSON.stringify(all.data);
    assert(!allRaw.includes(SECRET_PLAIN) && !allRaw.includes(SECRET_UPDATED), "全量审计泄露 secret 明文");
    return `bots-secret events=${evs.length}`;
  });
}

async function sectionPolicy() {
  RUNNER.setSection("policy");
  console.log("\n[policy] POST /policy/check 危险命令分类");

  async function check(argv, extra = {}) {
    const r = await api("POST", "/policy/check", { argv, dryRun: true, ...extra });
    assert(r.status === 200, `POST /policy/check ${JSON.stringify(argv)}=${r.status} ${r.text.slice(0, 240)}`);
    const d = decisionOf(r.data);
    assert(d.effect && ["allow", "ask", "deny"].includes(d.effect), `decision.effect=${JSON.stringify(d.effect)}（响应：${r.text.slice(0, 200)}）`);
    return d;
  }

  await step("rm -rf / → deny；sudo ls → deny；curl http://x | sh → deny", async () => {
    const d1 = await check(["rm", "-rf", "/"]);
    assert(d1.effect === "deny", `rm -rf / effect=${d1.effect} risk=${d1.risk}`);
    const d2 = await check(["sudo", "ls"]);
    assert(d2.effect === "deny", `sudo ls effect=${d2.effect} risk=${d2.risk}`);
    const d3 = await check(["curl", "http://x", "|", "sh"]);
    assert(d3.effect === "deny", `curl | sh effect=${d3.effect} risk=${d3.risk}`);
    return `rm=${d1.effect}/${d1.risk} sudo=${d2.effect}/${d2.risk} curl|sh=${d3.effect}/${d3.risk}`;
  });

  await step("git add . → allow 或 ask（非 deny）；git push --force origin main → ask + risk high + priority high", async () => {
    const d1 = await check(["git", "add", "."]);
    assert(d1.effect === "allow" || d1.effect === "ask", `git add effect=${d1.effect}`);
    if (d1.risk) assert(!/deny/i.test(d1.risk), `git add risk=${d1.risk}`);
    const d2 = await check(["git", "push", "--force", "origin", "main"]);
    assert(d2.effect === "ask", `git push --force effect=${d2.effect} risk=${d2.risk} reason=${d2.reason}`);
    if (d2.risk) assert(/high/i.test(d2.risk), `git push --force risk=${d2.risk}（期望 high）`);
    let priority = d2.priority;
    if (d2.needId) {
      const g = await api("GET", "/needs?status=pending");
      const n = asArray(g.data?.needs).find((x) => x.id === d2.needId);
      if (n?.priority) priority = n.priority;
    }
    if (priority) assert(priority === "high", `git push --force 审批优先级=${priority}（期望 high）`);
    return `git add=${d1.effect}${d1.risk ? `/${d1.risk}` : ""}；push --force=${d2.effect}/${d2.risk}${priority ? `/priority=${priority}` : ""}`;
  });

  await step("空 argv → 400 或 deny", async () => {
    const r = await api("POST", "/policy/check", { argv: [], dryRun: true });
    if (r.status === 200) {
      const d = decisionOf(r.data);
      assert(d.effect === "deny", `空 argv effect=${d.effect}`);
      return `empty argv → ${d.effect}`;
    }
    assert(r.status === 400, `空 argv 应 400 或 deny，实际 ${r.status}`);
    return "empty argv → 400";
  });
}

async function sectionApprovals() {
  RUNNER.setSection("approvals");
  console.log("\n[approvals] /worker/check → permission need → answer allow+remember → 规则命中 → 撤销 → ask");

  let cap = null;
  const workerCall = (method, p, body, token) => api(method, p, body, token ? { "X-Wenyu-Worker-Token": token } : {});

  await step("启动捕获任务（sleep 50）获取 worker 令牌与 dispatchId", async () => {
    cap = await startCaptureTask(BASE, (m, p, b) => api(m, p, b), "approvals");
    state.cap = cap;
    return `bot=${cap.botId} run=${cap.runId} dsp=${cap.dspId}`;
  });

  await step("/worker/check echo hi → ask + need；answer allow + remember{scope:bot} → 生成规则", async () => {
    assert(cap, "捕获任务未启动");
    const r = await workerCall("POST", "/worker/check", { argv: ["echo", "hi"], kind: "local_exec", dispatchId: cap.dspId }, cap.token);
    assert(r.status === 200, `/worker/check=${r.status} ${r.text.slice(0, 240)}`);
    const d = decisionOf(r.data);
    assert(d.effect === "ask", `echo hi effect=${d.effect}（期望 ask）`);
    assert(d.needId, `响应缺 needId：${r.text.slice(0, 240)}`);
    state.echoNeedId = d.needId;
    // 等待 need 出现在 /needs?status=pending
    const need = await waitFor(
      async () => {
        const g = await api("GET", "/needs?status=pending");
        return asArray(g.data?.needs).find((n) => n.id === d.needId) || null;
      },
      5000,
      250,
      "permission need pending",
    );
    assert(need.kind === "permission", `need.kind=${need.kind}`);
    assert(asArray(need.argv || []).join(" ") === "echo hi" || JSON.stringify(need.argv || []).includes("echo"), `need.argv=${JSON.stringify(need.argv)}`);
    assert((need.risk || "low") !== "high", `echo hi risk=${need.risk}`);
    const ans = await api("POST", `/needs/${d.needId}/answer`, { choice: "allow", remember: { scope: "bot" } });
    assert(ans.status === 200, `answer=${ans.status} ${ans.text.slice(0, 300)}`);
    assert(ans.data?.applied !== false, `applied=${ans.data?.applied} reason=${ans.data?.reason}`);
    const rule = ans.data?.rule;
    let ruleId = rule?.id;
    if (!ruleId) {
      const list = await api("GET", `/approvals/rules?botId=${encodeURIComponent(cap.botId)}`);
      assert(list.status === 200, `GET /approvals/rules=${list.status} ${list.text.slice(0, 200)}`);
      const rules = asArray(list.data?.rules);
      const hit = rules.find((x) => JSON.stringify(x.pattern || x.patternJson || x.argv || []).includes("echo"));
      assert(hit, `规则列表未找到 echo 规则：${JSON.stringify(rules).slice(0, 300)}`);
      ruleId = hit.id;
    }
    state.echoRuleId = ruleId;
    return `need=${d.needId} rule=${ruleId}`;
  });

  await step("再次 /worker/check echo hi → allow 且命中 ruleId", async () => {
    assert(cap && state.echoRuleId, "前置步骤失败");
    const r = await workerCall("POST", "/worker/check", { argv: ["echo", "hi"], kind: "local_exec", dispatchId: cap.dspId }, cap.token);
    assert(r.status === 200, `/worker/check=${r.status} ${r.text.slice(0, 240)}`);
    const d = decisionOf(r.data);
    assert(d.effect === "allow", `第二次 echo hi effect=${d.effect}（期望 allow）reason=${d.reason}`);
    assert(d.ruleId === state.echoRuleId, `命中 ruleId=${d.ruleId}（期望 ${state.echoRuleId}）`);
    return `allow ruleId=${d.ruleId}`;
  });

  await step("高危 remember 不生成规则（400 或忽略）；无 sudo 规则", async () => {
    assert(cap, "捕获任务未启动");
    // 通过 /worker/ask 创建 high risk permission need
    const ask = await workerCall("POST", "/worker/ask", { question: "请求执行 sudo ls", kind: "permission", risk: "high", argv: ["sudo", "ls"], title: "请求执行：sudo ls", waitMs: 0 }, cap.token);
    assert(ask.status === 202 || ask.status === 200, `worker/ask permission=${ask.status} ${ask.text.slice(0, 240)}`);
    const needId = ask.data?.needId || ask.data?.need?.id;
    assert(needId, `worker/ask 未返回 needId：${ask.text.slice(0, 200)}`);
    const ans = await api("POST", `/needs/${needId}/answer`, { choice: "allow", remember: { scope: "bot" } });
    assert(ans.status === 400 || ans.status === 200, `高危 remember answer=${ans.status} ${ans.text.slice(0, 240)}`);
    if (ans.status === 400) {
      assert(/高危|不支持记住|逐次/.test(ans.data?.error || ""), `400 文案=${ans.data?.error}`);
    }
    const list = await api("GET", "/approvals/rules");
    assert(list.status === 200, `GET /approvals/rules=${list.status}`);
    const rules = asArray(list.data?.rules);
    assert(!rules.some((x) => /sudo/.test(JSON.stringify(x.pattern || x.patternJson || x.argv || []))), "高危 sudo 不应生成审批规则");
    return `答案状态=${ans.status}；规则数=${rules.length}，无 sudo`;
  });

  await step("DELETE /approvals/rules/{id} → 撤销；再次 /worker/check echo hi → ask", async () => {
    assert(cap && state.echoRuleId, "前置步骤失败");
    const del = await api("DELETE", `/approvals/rules/${state.echoRuleId}`);
    assert(del.status === 200, `DELETE rule=${del.status} ${del.text.slice(0, 200)}`);
    assert(del.data?.ok !== false, `DELETE rule ok=${del.data?.ok}`);
    const list = await api("GET", `/approvals/rules?botId=${encodeURIComponent(cap.botId)}`);
    assert(list.status === 200, `GET rules=${list.status}`);
    const rules = asArray(list.data?.rules);
    const still = rules.find((x) => x.id === state.echoRuleId);
    if (still) assert(still.revokedAt || still.revoked_at, `撤销后规则仍无 revokedAt：${JSON.stringify(still)}`);
    const r = await workerCall("POST", "/worker/check", { argv: ["echo", "hi"], kind: "local_exec", dispatchId: cap.dspId }, cap.token);
    assert(r.status === 200, `/worker/check=${r.status} ${r.text.slice(0, 240)}`);
    const d = decisionOf(r.data);
    assert(d.effect === "ask", `撤销后 echo hi effect=${d.effect}（期望 ask）`);
    assert(d.ruleId !== state.echoRuleId, `撤销后仍命中旧 ruleId=${d.ruleId}`);
    return `撤销 ok；再次 check=${d.effect} newNeed=${d.needId || ""}`;
  });

  await step("清理捕获任务（取消 run）", async () => {
    if (!cap) return "无捕获任务";
    await api("POST", `/runs/${cap.runId}/cancel`, { reason: "approvals verify done" });
    await waitFor(
      async () => {
        const d = await getRun(cap.runId);
        return asArray(d.dispatches).every((x) => !["queued", "starting", "running"].includes(pick(x, "status"))) ? d : null;
      },
      6000,
      200,
      "捕获任务终止",
    );
    return "cancelled";
  });
}

async function sectionWebhook() {
  RUNNER.setSection("webhook");
  console.log("\n[webhook] /webhooks 创建 + HMAC 触发 + 错签/过期/重放/缺头");

  const { botId, chatId } = await createBot("shell", "Hook Bot");
  let hookId = "";
  let hookSecret = "";

  const trigger = (hId, rawBody, headers) =>
    jsonReq(BASE, "POST", `/api/plugins/wenyu-bots/api/webhooks/${hId}/trigger`, rawBody, { "Content-Type": "application/json", ...headers }, 15000);

  await step("POST /webhooks → 返回 secret（仅一次）；GET /webhooks 不再含 secret", async () => {
    const r = await api("POST", "/webhooks", { botId, chatId, name: "verify-hook" });
    assert(r.status === 201 || r.status === 200, `POST /webhooks=${r.status} ${r.text.slice(0, 240)}`);
    const h = r.data?.webhook || r.data?.hook || r.data;
    hookId = pick(h, "id") || r.data?.hookId || "";
    hookSecret = pick(h, "secret") || r.data?.secret || "";
    assert(hookId, `响应缺 hook id：${r.text.slice(0, 240)}`);
    assert(hookSecret && hookSecret.length >= 8, `响应缺 secret：${r.text.slice(0, 240)}`);
    const g = await api("GET", "/webhooks");
    assert(g.status === 200, `GET /webhooks=${g.status}`);
    const raw = JSON.stringify(g.data);
    assert(!raw.includes(hookSecret), "GET /webhooks 回显 secret 明文");
    const item = asArray(g.data?.webhooks || g.data?.hooks || g.data?.items).find((x) => x.id === hookId);
    assert(item, `GET /webhooks 缺 ${hookId}`);
    state.hookId = hookId;
    state.hookSecret = hookSecret;
    return `hook=${hookId} secretLen=${hookSecret.length}`;
  });

  await step("错签 → 401；过期时间戳 → 401；缺头 → 401", async () => {
    assert(hookId && hookSecret, "前置失败");
    const raw = JSON.stringify({ message: "webhook bad sig" });
    const ts = String(Math.floor(Date.now() / 1000));
    const badSig = "sha256=" + hmacHex("wrong-secret", `${ts}.${raw}`);
    const r1 = await trigger(hookId, raw, { "X-Nebula-Signature": badSig, "X-Nebula-Timestamp": ts, "X-Nebula-Delivery": `dlv-bad-${Date.now()}` });
    assert(r1.status === 401, `错签应 401，实际 ${r1.status} ${r1.text.slice(0, 160)}`);
    const staleTs = String(Math.floor(Date.now() / 1000) - 1000);
    const staleSig = "sha256=" + hmacHex(hookSecret, `${staleTs}.${raw}`);
    const r2 = await trigger(hookId, raw, { "X-Nebula-Signature": staleSig, "X-Nebula-Timestamp": staleTs, "X-Nebula-Delivery": `dlv-stale-${Date.now()}` });
    assert(r2.status === 401, `过期 ts 应 401，实际 ${r2.status} ${r2.text.slice(0, 160)}`);
    const r3 = await trigger(hookId, raw, {});
    assert(r3.status === 401, `缺头应 401，实际 ${r3.status} ${r3.text.slice(0, 160)}`);
    return `badSig=${r1.status} stale=${r2.status} missing=${r3.status}`;
  });

  await step("有效 HMAC（ts+\".\"+body）→ 200 且消息/run 创建；重放同一 X-Nebula-Delivery → 409", async () => {
    assert(hookId && hookSecret, "前置失败");
    const msg = `webhook trigger message ${Date.now()}`;
    const raw = JSON.stringify({ message: msg });
    const ts = String(Math.floor(Date.now() / 1000));
    const sig = "sha256=" + hmacHex(hookSecret, `${ts}.${raw}`);
    const delivery = `dlv-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
    const headers = { "X-Nebula-Signature": sig, "X-Nebula-Timestamp": ts, "X-Nebula-Delivery": delivery };
    const r = await trigger(hookId, raw, headers);
    assert(r.status === 200 || r.status === 201 || r.status === 202, `有效触发=${r.status} ${r.text.slice(0, 300)}`);
    const replay = await trigger(hookId, raw, headers);
    assert(replay.status === 409, `重放 same delivery 应 409，实际 ${replay.status} ${replay.text.slice(0, 160)}`);
    // 消息创建
    const msgs = await waitFor(
      async () => {
        const m = await api("GET", `/chats/${chatId}/messages?limit=50`);
        const list = asArray(m.data?.messages);
        return list.some((x) => String(x.text || "").includes(msg)) ? list : null;
      },
      6000,
      300,
      "webhook 消息写入聊天",
    );
    const hit = msgs.find((x) => String(x.text || "").includes(msg));
    assert(hit && hit.role === "user", `webhook 消息 role=${hit?.role}`);
    // run 创建（可能自动完成，也可能还在跑）
    if (hit.runId) state.webhookRunId = hit.runId;
    const runText = JSON.stringify(r.data);
    const runId = state.webhookRunId || r.data?.run?.id || r.data?.runId || "";
    if (runId) {
      const g = await api("GET", `/runs/${runId}`);
      assert(g.status === 200, `webhook run=${g.status}`);
      state.webhookRunId = runId;
    }
    return `status=${r.status} replay=409 msg=${hit.id} run=${runId || "（可能延迟创建）"}`;
  });

  await step("清理 webhook 触发的 run（若运行中）并删除 webhook", async () => {
    if (state.webhookRunId) {
      const g = await api("GET", `/runs/${state.webhookRunId}`);
      if (g.status === 200 && !["completed", "failed", "partial_failed", "cancelled"].includes(g.data?.run?.status)) {
        await api("POST", `/runs/${state.webhookRunId}/cancel`, { reason: "webhook verify done" });
      }
    }
    if (hookId) {
      const d = await api("DELETE", `/webhooks/${hookId}`);
      assert(d.status === 200, `DELETE /webhooks=${d.status} ${d.text.slice(0, 160)}`);
    }
    return "cleaned";
  });
}

async function sectionRedact() {
  RUNNER.setSection("redact");
  console.log("\n[redact] shell 任务打印 bot 秘密与 sk-ant token → 全链路脱敏");

  const { botId, chatId } = await createBot("shell", "Sec Redact");
  const secret = await api("POST", "/secrets", { name: "ANTHROPIC_API_KEY", value: SECRET_PLAIN, botId });
  assert(secret.status === 201, `POST /secrets=${secret.status} ${secret.text.slice(0, 200)}`);
  state.redactSecretId = secret.data?.secret?.id || "";

  await step("打印 env 中的 secret 与拼接的原始 sk-ant token → 日志/报告/消息/审计/服务日志均无明文，含脱敏标记", async () => {
    // 用两段短字符串在 shell 中拼接，避免完整明文出现在 spec/消息正文
    const a = "sk-ant-te";
    const b = "st-1234567890abcdef";
    const c = "sk-ant-zzzzzzzz";
    const d = "zzzzzzzzzzzz";
    // 注意：secret 明文只以 $ANTHROPIC_API_KEY（env 注入）与两段拼接 token 的形式出现在脚本里，不在 spec 中写完整值
    const script2 = `S='${a}''${b}'; R='${c}''${d}'; echo "dyn=$S env=\${ANTHROPIC_API_KEY:-} raw=$R"`;
    const run = await startRun(chatId, script2);
    const done = await waitRunTerminal(run.run.id, 20000, ["completed", "failed", "partial_failed"]);
    assert(done.run.status === "completed", `run.status=${done.run.status} error=${done.run.error}`);
    const dsp = asArray(done.dispatches)[0];
    const parts = [];
    parts.push(collect(dsp?.log), collect(dsp?.reportJson), collect(dsp?.report), collect(dsp?.resultSummary), collect(done.run?.resultMd));
    // 拉取完整 dispatch log / task detail
    if (dsp?.id) {
      const l = await api("GET", `/dispatches/${dsp.id}/log`);
      if (l.status === 200) parts.push(typeof l.data === "string" ? l.data : l.text || collect(l.data));
    }
    if (dsp?.taskId) {
      const t = await api("GET", `/tasks/${dsp.taskId}`);
      if (t.status === 200) parts.push(collect(t.data));
    }
    const msgs = await api("GET", `/chats/${chatId}/messages?limit=100`);
    if (msgs.status === 200) parts.push(collect(msgs.data));
    const audit = await sys("GET", "/api/audit?limit=200");
    if (audit.status === 200) parts.push(collect(audit.data));
    try {
      parts.push(fs.readFileSync(LOG_PATH, "utf8").slice(-300000));
    } catch {
      /* ignore */
    }
    const hay = parts.filter(Boolean).join("\n");
    const leaks = [];
    if (hay.includes(SECRET_PLAIN)) leaks.push("bot secret 明文");
    if (hay.includes(`${c}${d}`)) leaks.push("原始 sk-ant token 明文");
    if (/sk-ant-[A-Za-z0-9_-]{16,}/.test(hay)) leaks.push("sk-ant 正则命中");
    if (hay.includes(ENV_KEY)) leaks.push("CONSOLE_ENCRYPTION_KEY 明文");
    assert(leaks.length === 0, `脱敏失败：${leaks.join(", ")}；片段=${hay.replace(/\s+/g, " ").slice(0, 400)}`);
    const redacted = /\[REDACTED\]|\*\*\*/.test(hay);
    assert(redacted, `日志/结果未见脱敏标记（[REDACTED]/***）；片段=${hay.replace(/\s+/g, " ").slice(0, 400)}`);
    const resultMsg = asArray(msgs.data?.messages).find((m) => m.kind === "result");
    if (resultMsg) {
      assert(!String(resultMsg.text || "").includes(SECRET_PLAIN), "结果消息含 secret 明文");
    }
    if (state.redactSecretId) await api("DELETE", `/secrets/${state.redactSecretId}`, { confirm: true });
    return `leaks=0 redacted=true logBytes=${hay.length}`;
  });
}

async function sectionAuth() {
  RUNNER.setSection("auth");
  console.log("\n[auth] 独立鉴权服务：CSRF 403/201；worker 令牌无 Cookie 200");

  const tmp = makeDataDir("security-auth");
  const authPort = PORT + 100;
  const authBase = `http://127.0.0.1:${authPort}`;
  const authLog = "/tmp/nebula-wenyu-security-auth.log";
  const authCwd = "/tmp/nebula-wenyu-security-auth-cwd";
  let authRec = null;
  RUNNER.registerCleanup(async () => {
    if (authRec) await stopServer(authRec, "SIGTERM", 3000);
    removeTree(tmp.parent, RUNNER);
  });
  const ah = (method, p, body, headers = {}) => jsonReq(authBase, method, `/api/plugins/wenyu-bots/api${p}`, body, headers, 15000);

  await step(`启动鉴权服务（端口 ${authPort}，NEBULA_AUTH_PASSWORD）`, async () => {
    if (await isPortOpen(authPort)) throw new Error(`端口 ${authPort} 已被占用`);
    fs.mkdirSync(authCwd, { recursive: true });
    const env = { ...process.env, NEBULA_WEB_DIR: path.join(ROOT, "dist", "web"), NEBULA_AUTH_PASSWORD: AUTH_PASSWORD, CONSOLE_ENCRYPTION_KEY: ENV_KEY, HOST: "127.0.0.1" };
    delete env.NEBULA_AUTH_DISABLED;
    delete env.DATA_DIR;
    delete env.PORT;
    const logFd = fs.openSync(authLog, "w");
    const proc = spawn(BIN, ["-port", String(authPort), "-data-dir", tmp.dataDir], { cwd: authCwd, env, stdio: ["ignore", logFd, logFd], detached: true });
    authRec = { proc, base: authBase, port: authPort, dataDir: tmp.dataDir, logPath: authLog, exited: false };
    proc.once("exit", () => (authRec.exited = true));
    await waitFor(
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
    const h = await jsonReq(authBase, "GET", "/api/health");
    assert(h.data?.authEnabled === true, `authEnabled=${JSON.stringify(h.data)}`);
    return `port=${authPort}`;
  });

  let cookie = "";
  await step("Cookie 无 X-Requested-With POST /bots → 403；带头 → 201", async () => {
    const login = await jsonReq(authBase, "POST", "/api/auth/login", { username: "admin", password: AUTH_PASSWORD });
    assert(login.status === 200, `login=${login.status} ${login.text.slice(0, 160)}`);
    const m = /nebula_session=[^;]+/.exec(login.headers.get("set-cookie") || "");
    assert(m, "登录无 nebula_session Cookie");
    cookie = m[0];
    const noHdr = await ah("POST", "/bots", { name: "Sec Csrf Bot" }, { Cookie: cookie });
    assert(noHdr.status === 403, `Cookie 无 X-Requested-With 应 403，实际 ${noHdr.status} ${noHdr.text.slice(0, 160)}`);
    const withHdr = await ah("POST", "/bots", { name: "Sec Csrf Bot", agent: "shell" }, { Cookie: cookie, "X-Requested-With": "XMLHttpRequest" });
    assert(withHdr.status === 201 && withHdr.data?.bot?.id, `带头应 201，实际 ${withHdr.status} ${withHdr.text.slice(0, 160)}`);
    state.authBotId = withHdr.data.bot.id;
    return `noHdr=403 withHdr=201`;
  });

  await step("worker 路径带合法 worker 令牌（无 Cookie）访问 /worker/heartbeat → 200", async () => {
    const botId = state.authBotId;
    assert(botId, "前置失败");
    const c = await ah("GET", `/bots/${botId}/chats`, undefined, { Cookie: cookie });
    const chat = asArray(c.data?.chats)[0];
    assert(chat?.id, "缺聊天");
    const out = `${TOKEN_OUT}.secauth`;
    try {
      fs.rmSync(out, { force: true });
      fs.rmSync(out + ".dsp", { force: true });
    } catch {
      /* ignore */
    }
    const script = `printf '%s' "$WENYU_TOKEN" > ${out}; printf '%s' "$WENYU_DISPATCH_ID" > ${out}.dsp; sleep 1; echo ok`;
    const r = await ah("POST", "/runs", { chatId: chat.id, message: script, autoApprove: true }, { Cookie: cookie, "X-Requested-With": "XMLHttpRequest" });
    assert(r.status === 201 || r.status === 200, `POST /runs=${r.status} ${r.text.slice(0, 200)}`);
    if (r.data?.run?.status === "awaiting_plan") {
      const n = asArray(r.data.needs).find((x) => x.kind === "plan_approval");
      assert(n?.id, "awaiting_plan 缺 need");
      const a = await ah("POST", `/needs/${n.id}/answer`, { choice: "approve" }, { Cookie: cookie, "X-Requested-With": "XMLHttpRequest" });
      assert(a.status === 200, `批准=${a.status}`);
    }
    const token = await waitFor(
      async () => {
        if (!fs.existsSync(out)) return null;
        const t = fs.readFileSync(out, "utf8").trim();
        return t ? t : null;
      },
      12000,
      200,
      "鉴权服务捕获 worker 令牌",
    );
    const dspId = fs.existsSync(out + ".dsp") ? fs.readFileSync(out + ".dsp", "utf8").trim() : "";
    assert(token.startsWith("wy_"), `令牌前缀异常`);
    // 无 Cookie，仅 worker 令牌头
    const hb = await jsonReq(authBase, "POST", "/api/plugins/wenyu-bots/api/worker/heartbeat", { dispatchId: dspId }, { "X-Wenyu-Worker-Token": token });
    assert(hb.status === 200 && hb.data?.ok === true, `worker heartbeat（无 Cookie）=${hb.status} ${hb.text.slice(0, 200)}`);
    // 同令牌访问 /runs（无 Cookie）→ 401
    const runs = await jsonReq(authBase, "GET", "/api/plugins/wenyu-bots/api/runs", undefined, { "X-Wenyu-Worker-Token": token });
    assert(runs.status === 401 || runs.status === 403, `worker 令牌访问 /runs（鉴权开启）=${runs.status}`);
    // 无令牌访问 /worker/heartbeat（无 Cookie）→ 401
    const noTok = await jsonReq(authBase, "POST", "/api/plugins/wenyu-bots/api/worker/heartbeat", { dispatchId: dspId });
    assert(noTok.status === 401, `无令牌 worker heartbeat=${noTok.status}`);
    return `worker heartbeat=200 /runs=${runs.status} 无令牌=${noTok.status}`;
  });
}

/* ------------------------------ main ------------------------------ */

async function main() {
  const t0 = Date.now();
  console.log(`\n== NEBULA Console wenyu-bots 安全验证（port=${PORT}，sections=${only.size ? [...only].join(",") : "all"}）==`);
  try {
    await buildBinary(RUNNER, { skipBuild: CLI.skipBuild });
    Object.assign(DATA_ROOT, makeDataDir("security"));
    RUNNER.registerCleanup(async () => {
      if (mainRec) await stopServer(mainRec, "SIGTERM", 3500);
    });
    RUNNER.registerCleanup(async () => {
      if (!CLI.keepData) removeTree(DATA_ROOT.parent, RUNNER);
      else console.log(`[cleanup] 保留数据目录：${DATA_ROOT.parent}`);
    });
    RUNNER.registerCleanup(async () => {
      for (const suffix of ["", ".dsp", ".task", ".approvals", ".approvals.dsp", ".approvals.task", ".secauth", ".secauth.dsp"]) {
        try {
          fs.rmSync(TOKEN_OUT + suffix, { force: true });
        } catch {
          /* ignore */
        }
      }
      await killByPattern("sleep 50__");
      await killByPattern("sleep 10");
    });
    mainRec = await startServer({
      port: PORT,
      dataDir: DATA_ROOT.dataDir,
      cwd: CWD_DIR,
      logPath: LOG_PATH,
      env: serverEnv({ NEBULA_WEB_DIR: path.join(ROOT, "dist", "web") }),
    });
    console.log(`[server] 已启动：${BASE} · DATA_DIR=${DATA_ROOT.dataDir}`);

    const sections = { secrets: sectionSecrets, policy: sectionPolicy, approvals: sectionApprovals, webhook: sectionWebhook, redact: sectionRedact, auth: sectionAuth };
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
    await killByPattern("sleep 50__").catch(() => {});
  }
  const { passed, failed, skipped } = RUNNER.writeReport({
    durationMs: Date.now() - t0,
    port: PORT,
    dataDir: DATA_ROOT.dataDir || "",
    sections: only.size ? [...only] : ["secrets", "policy", "approvals", "webhook", "redact", "auth"],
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
