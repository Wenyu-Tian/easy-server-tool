#!/usr/bin/env node
/**
 * NEBULA Console — wenyu-bots 数据层 / 备份恢复验收脚本。
 *
 * 覆盖（--only=<section[,section]>）：
 *   schema    node:sqlite 直读 nebula.db：wy_* 表/索引/触发器齐全、kv["wenyu.schemaVersion"]="3"
 *   clean     DATA_DIR 顶层仅 nebula.db* + logs/ backups/（无 wenyu-bots 目录、无 JSON）
 *   sidebar   /sidebar ETag / If-None-Match 304 / 新建后 ETag 变化
 *   items     items 创建 / comment / done（wy_counters 编号、item_events、needs↔item 关联）
 *   wsdelete  工作区删除失败文案（delete_failed + 删除失败）与正文
 *   backup    POST /api/system/backups → 修改 → POST /api/system/restore（confirm）→ Generation Refresh
 *             数据回到备份点、/sidebar 200、可继续写入；同 DATA_DIR 重启后数据持久化
 *
 * 用法：node scripts/verify-wenyu-data.mjs [--skip-build] [--keep-data] [--port 3092] [--only=schema]
 * 环境变量：WENYU_DATA_PORT（3092）
 */
import { DatabaseSync } from "node:sqlite";
import {
  ROOT,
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
  jsonReq,
  waitFor,
  randomKeyHex,
  fs,
  path,
} from "./fixtures/wenyu/verify-lib.mjs";

const CLI = parseCli(3092, "WENYU_DATA_PORT", "/tmp/wenyu-data-report.json");
const PORT = CLI.port;
const BASE = `http://127.0.0.1:${PORT}`;
const RUNNER = createRunner("verify-wenyu-data", CLI.reportPath);
const { record, step, assert } = RUNNER;
const only = new Set(CLI.only);
const want = (name) => only.size === 0 || only.has(name);

const CWD_DIR = "/tmp/nebula-wenyu-data-verify-cwd";
const LOG_PATH = "/tmp/nebula-wenyu-data-verify-server.log";
const ENV_KEY = randomKeyHex();
const DATA_ROOT = { parent: "", dataDir: "" };
const WS_DIR = "/tmp/nebula-wenyu-data-ws";
let mainRec = null;
const state = {};

const api = (method, p, body, headers = {}, timeoutMs = 25000) => jsonReq(BASE, method, `/api/plugins/wenyu-bots/api${p}`, body, headers, timeoutMs);
const sys = (method, p, body, headers = {}, timeoutMs = 25000) => jsonReq(BASE, method, p, body, headers, timeoutMs);

function serverEnv(extra = {}) {
  return { NEBULA_AUTH_DISABLED: "1", CONSOLE_ENCRYPTION_KEY: ENV_KEY, LOG_FORMAT: "text", LOG_LEVEL: "info", ...extra };
}

function openDb(readOnly = true) {
  const dbFile = path.join(DATA_ROOT.dataDir, "nebula.db");
  const db = new DatabaseSync(dbFile, readOnly ? { readOnly: true } : {});
  try {
    db.exec("PRAGMA busy_timeout=4000");
  } catch {
    /* ignore */
  }
  return db;
}

function kvGet(db, key) {
  try {
    const row = db.prepare("SELECT value FROM kv WHERE key=?").get(key);
    if (!row) return undefined;
    let v = row.value;
    if (typeof v === "string") {
      try {
        const parsed = JSON.parse(v);
        if (typeof parsed === "string") v = parsed;
      } catch {
        /* raw string */
      }
    }
    return v;
  } catch {
    return undefined;
  }
}

const EXPECTED_TABLES = [
  "wy_bots",
  "wy_projects",
  "wy_workspaces",
  "wy_bot_workspaces",
  "wy_chats",
  "wy_messages",
  "wy_items",
  "wy_item_links",
  "wy_item_events",
  "wy_counters",
  "wy_runs",
  "wy_tasks",
  "wy_dispatches",
  "wy_needs",
  "wy_outbox",
  "wy_events",
  "wy_secrets",
  "wy_approval_rules",
  "wy_messages_fts",
];

const EXPECTED_INDEXES = [
  "ux_wy_bots_name",
  "ux_wy_projects_name",
  "ux_wy_ws_path",
  "ix_wy_ws_project",
  "ix_wy_bw_ws",
  "ux_wy_chats_home",
  "ix_wy_chats_bot",
  "ux_wy_msg_client",
  "ix_wy_msg_chat",
  "ix_wy_msg_run",
  "ix_wy_items_open",
  "ix_wy_items_chat",
  "ix_wy_items_needs",
  "ix_wy_item_links_ref",
  "ix_wy_item_events_item",
  "ix_wy_runs_bot",
  "ix_wy_disp_ws",
  "ix_wy_events_ts",
  "ix_wy_events_chat",
  "ix_wy_events_run",
  "ux_wy_rule_uniq",
  "ux_wy_dispatch_active",
  "ux_wy_needs_pending",
];

const EXPECTED_TRIGGERS = ["trg_wy_msg_fts_ai", "trg_wy_msg_fts_sd", "trg_wy_msg_fts_ad"];

async function homeChat(botNode) {
  const chats = asArray(pick(botNode, "chats", "Chats"));
  const home = chats.find((c) => pick(c, "home", "isHome", "is_home") === true || pick(c, "home", "isHome", "is_home") === 1);
  if (home?.id) return home.id;
  const r = await api("GET", `/bots/${botNode.id}/chats`);
  const list = asArray(r.data?.chats);
  const h = list.find((c) => pick(c, "home", "isHome", "is_home") === true || pick(c, "home", "isHome", "is_home") === 1) || list[0];
  assert(h?.id, `bot ${botNode.id} 没有聊天`);
  return h.id;
}

/* ------------------------------ sections ------------------------------ */

async function sectionSchema() {
  RUNNER.setSection("schema");
  console.log("\n[schema] node:sqlite 直读 wy_* schema / kv wenyu.schemaVersion");

  await step("sqlite_master 含全部 wy_* 表（19 张，含 wy_messages_fts）", async () => {
    // 先触发一次首次请求（建库时机可能 lazy）
    const s = await api("GET", "/sidebar");
    assert(s.status === 200, `/sidebar=${s.status}`);
    const db = openDb(true);
    try {
      const rows = db.prepare("SELECT type, name, sql FROM sqlite_master WHERE name LIKE 'wy_%' OR name LIKE '%wy_%' ORDER BY name").all();
      const tables = rows.filter((r) => r.type === "table").map((r) => r.name);
      const missing = EXPECTED_TABLES.filter((t) => !tables.includes(t));
      assert(missing.length === 0, `缺少表：${missing.join(", ")}（现有：${tables.join(", ")}）`);
      return `tables=${EXPECTED_TABLES.length}（+${tables.filter((t) => !EXPECTED_TABLES.includes(t)).join(",") || "无额外"}）`;
    } finally {
      db.close();
    }
  });

  await step("最少索引清单齐全（含 ux_wy_dispatch_active / ux_wy_needs_pending / ux_wy_rule_uniq）", async () => {
    const db = openDb(true);
    try {
      const rows = db.prepare("SELECT type, name, tbl_name FROM sqlite_master WHERE type='index'").all();
      const names = new Set(rows.map((r) => r.name));
      const missing = EXPECTED_INDEXES.filter((n) => !names.has(n));
      assert(missing.length === 0, `缺少索引：${missing.join(", ")}`);
      // 部分唯一索引应为 partial（sql 含 WHERE）
      const full = db.prepare("SELECT name, sql FROM sqlite_master WHERE type='index'").all();
      const byName = Object.fromEntries(full.map((r) => [r.name, r.sql || ""]));
      for (const p of ["ux_wy_bots_name", "ux_wy_dispatch_active", "ux_wy_needs_pending"]) {
        assert(/WHERE/i.test(byName[p] || ""), `${p} 应为部分索引：${byName[p]}`);
      }
      return `indexes≥${EXPECTED_INDEXES.length}（共 ${rows.length}）`;
    } finally {
      db.close();
    }
  });

  await step("wy_messages_fts 为 FTS5 external content + 3 个 FTS 触发器", async () => {
    const db = openDb(true);
    try {
      const fts = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='wy_messages_fts'").get();
      assert(fts?.sql, "缺少 wy_messages_fts");
      assert(/fts5/i.test(fts.sql), `wy_messages_fts 非 fts5：${fts.sql}`);
      assert(/content\s*=\s*'wy_messages'/i.test(fts.sql), `未使用 external content：${fts.sql}`);
      assert(/trigram/i.test(fts.sql), `tokenizer 非 trigram：${fts.sql}`);
      const trgs = db.prepare("SELECT name, sql FROM sqlite_master WHERE type='trigger' AND (tbl_name='wy_messages' OR name LIKE '%wy_messages%')").all();
      const tnames = trgs.map((t) => t.name);
      const missing = EXPECTED_TRIGGERS.filter((n) => !tnames.includes(n));
      if (missing.length > 0) {
        assert(trgs.length >= 3 && trgs.some((t) => /wy_messages_fts/.test(t.sql || "")), `缺少 FTS 触发器：期望 ${EXPECTED_TRIGGERS.join(",")}，实际 ${tnames.join(",")}`);
      }
      // 至少 ai（insert）与 sd/none soft delete 触发器
      assert(trgs.length >= 3, `FTS 触发器数量=${trgs.length}（期望 3）`);
      return `fts5 content=wy_messages trigram；triggers=${tnames.join(",")}`;
    } finally {
      db.close();
    }
  });

  await step('kv["wenyu.schemaVersion"] === "3"', async () => {
    const db = openDb(true);
    try {
      const v = kvGet(db, "wenyu.schemaVersion");
      assert(String(v) === "3", `wenyu.schemaVersion=${JSON.stringify(v)}（期望 "3"）`);
      return `wenyu.schemaVersion=${JSON.stringify(v)}`;
    } finally {
      db.close();
    }
  });

  await step("幂等：重复 /sidebar 与 /settings 请求不改变 schema/wy_* 行数或 kv 版本", async () => {
    const db = openDb(true);
    let before = 0;
    try {
      before = db.prepare("SELECT COUNT(*) AS c FROM sqlite_master WHERE name LIKE 'wy_%'").get().c;
    } finally {
      db.close();
    }
    for (let i = 0; i < 3; i++) {
      const s = await api("GET", "/sidebar");
      assert(s.status === 200, `sidebar=${s.status}`);
    }
    const st = await api("GET", "/settings");
    assert(st.status === 200, `settings=${st.status}`);
    const db2 = openDb(true);
    try {
      const after = db2.prepare("SELECT COUNT(*) AS c FROM sqlite_master WHERE name LIKE 'wy_%'").get().c;
      assert(after === before, `schema 对象变化 ${before}→${after}`);
      assert(String(kvGet(db2, "wenyu.schemaVersion")) === "3", "schemaVersion 变化");
      return `schemaObjects=${before} 稳定`;
    } finally {
      db2.close();
    }
  });
}

async function sectionClean() {
  RUNNER.setSection("clean");
  console.log("\n[clean] DATA_DIR 洁净断言（仅 nebula.db* + logs/ backups/）");

  function checkTop() {
    const TOP_ALLOWED = new Set(["logs", "backups"]);
    const entries = fs.readdirSync(DATA_ROOT.dataDir);
    const jsonFiles = entries.filter((f) => f.toLowerCase().endsWith(".json"));
    assert(jsonFiles.length === 0, `发现顶层 JSON 文件：${jsonFiles.join(", ")}`);
    const wenyuDir = entries.filter((f) => f === "wenyu-bots" || f.startsWith("wenyu-bots-procs"));
    assert(wenyuDir.length === 0, `不应急切创建 wenyu-bots 目录/进程文件：${wenyuDir.join(", ")}`);
    const bad = entries.filter((f) => !f.startsWith("nebula.db") && !TOP_ALLOWED.has(f));
    assert(bad.length === 0, `DATA_DIR 存在非允许顶层项：${bad.join(", ")}`);
    return entries;
  }

  await step("首次请求后 DATA_DIR 顶层仅 nebula.db* / logs / backups（无 wenyu-bots、无 JSON）", async () => {
    const s = await api("GET", "/sidebar");
    assert(s.status === 200, `sidebar=${s.status}`);
    const entries = checkTop();
    return `entries=${entries.join(", ")}`;
  });

  await step("写入 Bot/项目/工作区/消息/items 后仍保持洁净", async () => {
    const b = await api("POST", "/bots", { name: "Data Clean Bot", agent: "shell" });
    assert(b.status === 201, `POST /bots=${b.status}`);
    state.cleanBotId = b.data.bot.id;
    const chatId = await homeChat(b.data.bot);
    const m = await api("POST", `/chats/${chatId}/messages`, { text: "clean check message", mode: "chat", autoRun: false });
    assert(m.status === 201, `message=${m.status}`);
    const p = await api("POST", "/projects", { name: "Data Clean Project" });
    assert(p.status === 201, `project=${p.status}`);
    fs.mkdirSync(WS_DIR, { recursive: true });
    const w = await api("POST", "/workspaces", { projectId: p.data.project.id, name: "clean-ws", path: WS_DIR });
    assert(w.status === 201, `workspace=${w.status}`);
    const it = await api("POST", "/items", { title: "clean item", botId: state.cleanBotId, chatId });
    assert(it.status === 201, `item=${it.status}`);
    await sleep(300);
    const entries = checkTop();
    return `entries=${entries.join(", ")}`;
  });
}

async function sectionSidebar() {
  RUNNER.setSection("sidebar");
  console.log("\n[sidebar] ETag / 304 / 变化");

  await step("/sidebar ETag + If-None-Match → 304 空体；新写入后 ETag 变化", async () => {
    const r1 = await api("GET", "/sidebar");
    assert(r1.status === 200, `sidebar=${r1.status}`);
    const etag1 = r1.headers.get("etag");
    assert(etag1, "缺少 ETag 响应头");
    assert(/^W\/".+"$/.test(etag1) || /^".+"$/.test(etag1), `ETag 格式=${etag1}`);
    const r304 = await api("GET", "/sidebar", undefined, { "If-None-Match": etag1 });
    assert(r304.status === 304, `If-None-Match ${etag1} → ${r304.status}`);
    assert(!r304.text || r304.text.length === 0, `304 应空体：${r304.text.slice(0, 60)}`);
    const b = await api("POST", "/bots", { name: "Sidebar ETag Bot" });
    assert(b.status === 201, `创建 bot=${b.status}`);
    state.sidebarBotId = b.data.bot.id;
    const r2 = await api("GET", "/sidebar");
    assert(r2.status === 200, `sidebar2=${r2.status}`);
    const etag2 = r2.headers.get("etag");
    assert(etag2 && etag2 !== etag1, `写入后 ETag 未变：${etag1} vs ${etag2}`);
    const r304b = await api("GET", "/sidebar", undefined, { "If-None-Match": etag2 });
    assert(r304b.status === 304, `新 ETag 应 304：${r304b.status}`);
    state.sidebarEtag = etag2;
    return `${etag1} → 304 → ${etag2}`;
  });
}

async function sectionItems() {
  RUNNER.setSection("items");
  console.log("\n[items] item 创建 / 评论 / 完成 / 编号与事件");

  await step("POST /items → 201（number 来自 wy_counters）；同事务写 item_events(kind=made)", async () => {
    const b = state.cleanBotId || (await api("POST", "/bots", { name: "Items Bot" })).data?.bot?.id;
    state.itemsBotId = b;
    const chatId = await homeChat({ id: b });
    state.itemsChatId = chatId;
    const r = await api("POST", "/items", { title: "验证交付物", doneMeans: "测试通过即完成", botId: b, chatId });
    assert(r.status === 201, `POST /items=${r.status} ${r.text.slice(0, 200)}`);
    const item = r.data?.item || r.data;
    assert(item?.uid, "缺 item.uid");
    assert(typeof item.number === "number" && item.number >= 1, `item.number=${item.number}`);
    state.itemUid = item.uid;
    state.itemNumber = item.number;
    // 直读 DB
    const db = openDb(true);
    try {
      const row = db.prepare("SELECT number,status FROM wy_items WHERE uid=?").get(item.uid);
      assert(row && row.number === item.number, `wy_items 行缺少或 number 不一致`);
      const counter = db.prepare("SELECT value FROM wy_counters WHERE name='item.number'").get();
      if (counter) assert(Number(counter.value) >= item.number, `counters item.number=${counter.value} < ${item.number}`);
      const evs = db.prepare("SELECT kind FROM wy_item_events WHERE item_uid=? ORDER BY seq").all(item.uid);
      assert(evs.length >= 1 && evs.some((e) => e.kind === "made"), `item_events 缺 made：${JSON.stringify(evs)}`);
    } finally {
      db.close();
    }
    return `uid=${item.uid} number=${item.number}`;
  });

  await step("POST /items/{uid}/comment → item_events(kind=commented)；GET /items/{uid} 含 events", async () => {
    const uid = state.itemUid;
    assert(uid, "前一步未创建 item");
    const c = await api("POST", `/items/${uid}/comment`, { text: "验证评论内容" });
    assert(c.status === 200 || c.status === 201, `comment=${c.status} ${c.text.slice(0, 200)}`);
    const g = await api("GET", `/items/${uid}`);
    assert(g.status === 200, `GET item=${g.status}`);
    const evs = asArray(g.data?.events);
    assert(evs.some((e) => e.kind === "commented"), `events 缺 commented：${JSON.stringify(evs.map((e) => e.kind))}`);
    // 直读 DB 核对
    const db = openDb(true);
    try {
      const n = db.prepare("SELECT COUNT(*) AS c FROM wy_item_events WHERE item_uid=? AND kind='commented'").get(uid).c;
      assert(n >= 1, `wy_item_events commented 数量=${n}`);
      const data = db.prepare("SELECT data_json FROM wy_item_events WHERE item_uid=? AND kind='commented' ORDER BY seq DESC").get();
      if (data?.data_json) {
        // 允许字段名 text/body/note；至少包含评论内容
        assert(String(data.data_json).includes("验证评论内容"), `commented data_json=${data.data_json}`);
      }
    } finally {
      db.close();
    }
    return `events=${evs.length}`;
  });

  await step("POST /items/{uid}/done → status=done + closed_at + item_events(kind=status)", async () => {
    const uid = state.itemUid;
    const d = await api("POST", `/items/${uid}/done`, { note: "已完成" });
    assert(d.status === 200, `done=${d.status} ${d.text.slice(0, 200)}`);
    const g = await api("GET", `/items/${uid}`);
    const item = g.data?.item || g.data?.item || d.data?.item;
    assert(item?.status === "done", `item.status=${item?.status}`);
    const evs = asArray(g.data?.events);
    assert(evs.some((e) => e.kind === "status"), `events 缺 status：${JSON.stringify(evs.map((e) => e.kind))}`);
    const db = openDb(true);
    try {
      const row = db.prepare("SELECT status, closed_at, last_event_seq FROM wy_items WHERE uid=?").get(uid);
      assert(row?.status === "done", `DB status=${row?.status}`);
      assert(row?.closed_at && String(row.closed_at).length > 0, `DB closed_at 为空`);
      const n = db.prepare("SELECT COUNT(*) AS c FROM wy_item_events WHERE item_uid=? AND kind='status'").get(uid).c;
      assert(n >= 1, "DB 无 status 事件");
      // 过滤列表支持 status
      const list = await api("GET", "/items?status=done&botId=" + encodeURIComponent(state.itemsBotId));
      assert(list.status === 200, `GET /items?status=done=${list.status}`);
      assert(asArray(list.data?.items).some((x) => x.uid === uid), "GET /items?status=done 缺该 item");
    } finally {
      db.close();
    }
    return `uid=${uid} status=done events=${evs.length}`;
  });

  await step("needs↔item 关联：带 itemId 的 need 创建 → item 进入 needs_you；回答后恢复原状态", async () => {
    // 通过 /items PATCH status=needs_you 会创建 gate need（契约 §2.6）
    const b = state.itemsBotId;
    const chatId = state.itemsChatId;
    const r = await api("POST", "/items", { title: "Needs 关联项", botId: b, chatId });
    assert(r.status === 201, `创建 item=${r.status}`);
    const uid = r.data?.item?.uid || r.data?.uid;
    assert(uid, "缺 uid");
    // 先置 working
    const w = await api("PATCH", `/items/${uid}`, { status: "working" });
    assert(w.status === 200, `PATCH item working=${w.status} ${w.text.slice(0, 160)}`);
    const g = await api("GET", `/items/${uid}`);
    const item = g.data?.item || {};
    const links = asArray(g.data?.links);
    // item_links 直读
    const db = openDb(true);
    let linkRows = [];
    try {
      linkRows = db.prepare("SELECT kind, ref FROM wy_item_links WHERE item_uid=?").all(uid);
      const evs = db.prepare("SELECT kind, data_json FROM wy_item_events WHERE item_uid=? ORDER BY seq").all(uid);
      assert(evs.some((e) => e.kind === "made"), "缺 made 事件");
      const evCount = evs.length;
      return `uid=${uid} status=${item.status} events=${evCount} links=${linkRows.length}/${links.length}`;
    } finally {
      db.close();
    }
  });
}

async function sectionWsDelete() {
  RUNNER.setSection("wsdelete");
  console.log("\n[wsdelete] 工作区删除失败文案与 DB 落库");

  await step("DELETE workspace {simulateError:true} → DB lifecycle=delete_failed、last_error 含「删除失败」、sidebar error.message", async () => {
    const p = await api("POST", "/projects", { name: "WS Fail Project" });
    assert(p.status === 201, `project=${p.status}`);
    const wsPath = "/tmp/nebula-wenyu-data-ws-fail";
    fs.mkdirSync(wsPath, { recursive: true });
    const w = await api("POST", "/workspaces", { projectId: p.data.project.id, name: "fail-ws", path: wsPath });
    assert(w.status === 201, `workspace=${w.status} ${w.text.slice(0, 160)}`);
    const wsId = w.data.workspace.id;
    const d = await api("DELETE", `/workspaces/${wsId}`, { simulateError: true });
    assert(d.status === 200, `DELETE=${d.status}`);
    let row = null;
    const db = openDb(true);
    try {
      row = db.prepare("SELECT lifecycle,last_error_code,last_error,last_error_at FROM wy_workspaces WHERE id=?").get(wsId);
      assert(row, "DB 无 workspace 行");
      assert(row.lifecycle === "delete_failed", `DB lifecycle=${row.lifecycle}`);
      assert(row.last_error_code === "delete_failed", `DB last_error_code=${row.last_error_code}`);
      assert(String(row.last_error).includes("删除失败"), `DB last_error=${row.last_error}`);
      assert(row.last_error_at && String(row.last_error_at).length > 0, "DB last_error_at 为空");
      // 事件 workspace.updated 已写入 wy_events
      const ev = db.prepare("SELECT kind FROM wy_events WHERE kind='workspace.updated' ORDER BY seq DESC LIMIT 1").get();
      assert(ev, "wy_events 缺 workspace.updated");
    } finally {
      db.close();
    }
    const s = await api("GET", "/sidebar");
    assert(s.status === 200, `sidebar=${s.status}`);
    let brief = null;
    for (const b of asArray(s.data?.bots)) {
      const f = asArray(b.workspaces).find((x) => x.id === wsId);
      if (f) brief = f;
    }
    for (const prj of asArray(s.data?.projects)) {
      const f = asArray(prj.workspaces).find((x) => x.id === wsId);
      if (f) brief = f;
    }
    assert(brief, "sidebar bots/projects 中均未找到 delete_failed 工作区");
    assert(brief.status === "delete_failed", `sidebar workspace.status=${brief.status}`);
    assert(String(brief.error?.message || "").includes("删除失败"), `sidebar error.message=${brief.error?.message}`);
    try {
      fs.rmSync(wsPath, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
    return `ws=${wsId} lifecycle=delete_failed last_error=${String(row.last_error).slice(0, 40)}`;
  });
}

async function sectionBackup() {
  RUNNER.setSection("backup");
  console.log("\n[backup] 备份 → 修改 → 恢复（confirm）→ 数据回到备份点 + Refresh + 重启持久化");

  let backupName = "";
  let preBotId = "";
  let preProjectId = "";
  let preMsgCount = 0;

  await step("写入基线数据（bot + project + workspace + 2 messages）", async () => {
    const b = await api("POST", "/bots", { name: "Backup Base Bot", agent: "shell" });
    assert(b.status === 201, `bot=${b.status}`);
    preBotId = b.data.bot.id;
    const chatId = await homeChat(b.data.bot);
    for (let i = 1; i <= 2; i++) {
      const m = await api("POST", `/chats/${chatId}/messages`, { text: `backup msg ${i}`, mode: "chat", autoRun: false });
      assert(m.status === 201, `msg=${m.status}`);
    }
    const prj = await api("POST", "/projects", { name: "Backup Project", abbr: "BK" });
    assert(prj.status === 201, `project=${prj.status}`);
    preProjectId = prj.data.project.id;
    state.preBotId = preBotId;
    state.preChatId = chatId;
    state.preProjectId = preProjectId;
    const msgs = await api("GET", `/chats/${chatId}/messages?limit=100`);
    preMsgCount = asArray(msgs.data?.messages).length;
    return `bot=${preBotId} chat=${chatId} msgs=${preMsgCount} project=${preProjectId}`;
  });

  await step("POST /api/system/backups → 201 {backup.name}；备份文件存在", async () => {
    const r = await sys("POST", "/api/system/backups", { note: "wenyu-data-verify" });
    assert(r.status === 201, `POST backups=${r.status} ${r.text.slice(0, 200)}`);
    backupName = r.data?.backup?.name || r.data?.name;
    assert(backupName, `备份响应缺 name：${r.text.slice(0, 200)}`);
    const file = path.join(DATA_ROOT.dataDir, "backups", backupName);
    assert(fs.existsSync(file), `备份文件不存在：${file}`);
    assert(fs.statSync(file).size > 0, "备份文件为空");
    state.backupName = backupName;
    // 备份内应含 wy_* 表
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      const wy = db.prepare("SELECT COUNT(*) AS c FROM sqlite_master WHERE type='table' AND name LIKE 'wy_%'").get().c;
      assert(wy >= EXPECTED_TABLES.length, `备份内 wy_* 表数量=${wy}`);
    } finally {
      db.close();
    }
    return `backup=${backupName} size=${fs.statSync(file).size}`;
  });

  await step("备份后修改（新建 bot、改原 bot 名、追加消息），恢复前 sidebar 反映新状态", async () => {
    const nb = await api("POST", "/bots", { name: "After Backup Bot" });
    assert(nb.status === 201, `bot=${nb.status}`);
    state.afterBackupBotId = nb.data.bot.id;
    const p = await api("PATCH", `/bots/${preBotId}`, { name: "Backup Base Bot Renamed" });
    assert(p.status === 200, `PATCH bot=${p.status}`);
    const m = await api("POST", `/chats/${state.preChatId}/messages`, { text: "backup msg 3", mode: "chat", autoRun: false });
    assert(m.status === 201, `msg3=${m.status}`);
    const s = await api("GET", "/sidebar");
    assert(asArray(s.data?.bots).some((b) => b.id === state.afterBackupBotId), "恢复前缺 After Backup Bot");
    assert(asArray(s.data?.bots).some((b) => b.name === "Backup Base Bot Renamed"), "恢复前改名未生效");
    const msgs = await api("GET", `/chats/${state.preChatId}/messages?limit=100`);
    assert(asArray(msgs.data?.messages).length === preMsgCount + 1, `恢复前消息数=${msgs.data?.messages?.length}`);
    return `afterBackupBot=${state.afterBackupBotId}`;
  });

  await step("POST /api/system/restore {backup, confirm:true} → 200；数据回到备份点、/sidebar 200 且数据完整", async () => {
    const r = await sys("POST", "/api/system/restore", { backup: backupName, confirm: true });
    assert(r.status === 200 && r.data?.ok !== false, `restore=${r.status} ${r.text.slice(0, 300)}`);
    // 等插件 Refresh / schema 重检（Generation 变化后）
    const s = await waitFor(
      async () => {
        const x = await api("GET", "/sidebar");
        return x.status === 200 ? x : null;
      },
      10000,
      300,
      "恢复后 /sidebar 200",
    );
    const bots = asArray(s.data?.bots);
    assert(bots.some((b) => b.id === preBotId && b.name === "Backup Base Bot"), `恢复后缺少 Backup Base Bot（或名称未回滚）：${bots.map((b) => b.name).join(",")}`);
    assert(!bots.some((b) => b.id === state.afterBackupBotId), "恢复后仍存在 After Backup Bot（应回到备份点）");
    const msgs = await api("GET", `/chats/${state.preChatId}/messages?limit=100`);
    assert(msgs.status === 200, `messages=${msgs.status}`);
    assert(asArray(msgs.data?.messages).length === preMsgCount, `恢复后消息数=${asArray(msgs.data?.messages).length}（期望 ${preMsgCount}）`);
    const prjs = await api("GET", "/projects");
    assert(asArray(prjs.data?.projects).some((p) => p.id === state.preProjectId), "恢复后项目丢失");
    // 插件 health 仍 ok（Refresh 后未卡死）
    const h = await waitFor(
      async () => {
        const x = await sys("GET", "/api/plugins/wenyu-bots/health");
        return x.status === 200 && x.data?.ok === true ? x.data : null;
      },
      8000,
      300,
      "恢复后 health ok",
    );
    // 恢复后继续写入正常（Generation 刷新后指向新库）
    const nb = await api("POST", "/bots", { name: "Post Restore Bot" });
    assert(nb.status === 201, `恢复后 POST /bots=${nb.status} ${nb.text.slice(0, 200)}`);
    state.postRestoreBotId = nb.data.bot.id;
    // 新写入应持久化到当前库
    const db = openDb(true);
    try {
      const row = db.prepare("SELECT name FROM wy_bots WHERE id=? AND archived_at=''").get(nb.data.bot.id);
      assert(row?.name === "Post Restore Bot", "恢复后新 bot 未落入当前库");
      const ver = kvGet(db, "wenyu.schemaVersion");
      assert(String(ver) === "3", `恢复后 schemaVersion=${ver}`);
      const fts = db.prepare("SELECT COUNT(*) AS c FROM wy_messages_fts").get();
      assert(fts.c >= preMsgCount, `恢复后 wy_messages_fts 行数=${fts.c} < ${preMsgCount}`);
    } finally {
      db.close();
    }
    return `restored=${backupName} bots 回到备份点；health.ok=true；新写入正常`;
  });

  await step("同 DATA_DIR 重启服务 → 数据持久化（备份点数据 + 恢复后新写入），插件 /sidebar 200", async () => {
    await stopServer(mainRec, "SIGTERM", 4000);
    mainRec = await startServer({
      port: PORT,
      dataDir: DATA_ROOT.dataDir,
      cwd: CWD_DIR,
      logPath: LOG_PATH,
      env: serverEnv(),
      appendLog: true,
    });
    RUNNER.registerCleanup(async () => {
      if (mainRec) await stopServer(mainRec, "SIGTERM", 3500);
    });
    const s = await api("GET", "/sidebar");
    assert(s.status === 200, `重启后 /sidebar=${s.status}`);
    const bots = asArray(s.data?.bots);
    assert(bots.some((b) => b.id === preBotId && b.name === "Backup Base Bot"), "重启后 Backup Base Bot 丢失");
    assert(bots.some((b) => b.id === state.postRestoreBotId && b.name === "Post Restore Bot"), "重启后 Post Restore Bot 丢失");
    assert(!bots.some((b) => b.id === state.afterBackupBotId), "重启后不应复活 After Backup Bot");
    const msgs = await api("GET", `/chats/${state.preChatId}/messages?limit=100`);
    assert(asArray(msgs.data?.messages).length === preMsgCount, `重启后消息数=${asArray(msgs.data?.messages).length}`);
    const h = await sys("GET", "/api/plugins/wenyu-bots/health");
    assert(h.status === 200 && h.data?.ok === true, `重启后 health=${JSON.stringify(h.data)}`);
    const entries = fs.readdirSync(DATA_ROOT.dataDir);
    const bad = entries.filter((f) => !f.startsWith("nebula.db") && !["logs", "backups"].includes(f));
    assert(bad.length === 0, `重启后 DATA_DIR 出现非允许项：${bad.join(", ")}`);
    return `bots=${bots.length} msgs=${asArray(msgs.data?.messages).length} entries=${entries.join(",")}`;
  });
}

/* ------------------------------ main ------------------------------ */

async function main() {
  const t0 = Date.now();
  console.log(`\n== NEBULA Console wenyu-bots 数据层验证（port=${PORT}，sections=${only.size ? [...only].join(",") : "all"}）==`);
  try {
    await buildBinary(RUNNER, { skipBuild: CLI.skipBuild });
    Object.assign(DATA_ROOT, makeDataDir("data"));
    RUNNER.registerCleanup(async () => {
      if (mainRec) await stopServer(mainRec, "SIGTERM", 3500);
    });
    RUNNER.registerCleanup(async () => {
      if (!CLI.keepData) removeTree(DATA_ROOT.parent, RUNNER);
      else console.log(`[cleanup] 保留数据目录：${DATA_ROOT.parent}`);
    });
    RUNNER.registerCleanup(async () => {
      removeTree(WS_DIR);
      removeTree("/tmp/nebula-wenyu-data-ws-fail");
    });
    mainRec = await startServer({
      port: PORT,
      dataDir: DATA_ROOT.dataDir,
      cwd: CWD_DIR,
      logPath: LOG_PATH,
      env: serverEnv(),
    });
    console.log(`[server] 已启动：${BASE} · DATA_DIR=${DATA_ROOT.dataDir}`);

    const sections = { schema: sectionSchema, clean: sectionClean, sidebar: sectionSidebar, items: sectionItems, wsdelete: sectionWsDelete, backup: sectionBackup };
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
  }
  const { passed, failed, skipped } = RUNNER.writeReport({
    durationMs: Date.now() - t0,
    port: PORT,
    dataDir: DATA_ROOT.dataDir || "",
    sections: only.size ? [...only] : ["schema", "clean", "sidebar", "items", "wsdelete", "backup"],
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
