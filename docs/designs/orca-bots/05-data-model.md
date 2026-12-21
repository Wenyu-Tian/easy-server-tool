# 05 数据模型与持久化（bots / chats / projects / workspaces / messages / runs / items / needs-you、状态机、保留、搜索、备份）

> 视角 05 / 10。只写设计，不改代码。对应内置 native 插件 `orca-bots`。本文是 01（产品语义）/ 03（前端）/ 04（存储归属）/ 06（运行时）/ 07（编排）/ 08（安全）的**数据契约定稿**：主库 `nebula.db` 的 `ob_*` 表、DDL、状态机、搜索、保留、备份/迁移/导出、Go 接口。冲突处以 §2.3 收口表为准。

## 1. 目标与范围

- **负责**：`ob_*` 最终 DDL（bots/projects/workspaces/chats/messages/items/needs/runs/tasks/dispatches/events/outbox/secrets/approval_rules）、迁移、状态机与不变式、`/sidebar` 聚合与未读/ETag、FTS5 搜索、保留、备份恢复一致性、导出导入、仓储接口与数据层验收。**不负责**：编排细节（07）、凭据与审批（08）、CLI 进程（06）、UI（02/03）、路由全表（04 §3.8）。
- **约束**：不新建 SQLite 文件、不改 `internal/store/store.go` 的 `schema`（`internal/orcabots/schema.go` 自管幂等 DDL，同 04 §3.6）；继承 `MaxOpenConns(1)`、`busy_timeout=5000`、`foreign_keys=ON`，写全部为短事务；时间 `store.NowISO()`（UTC 毫秒），ID `store.NewID(prefix)`；每次写同事务追加 `ob_events`。

## 2. 现状分析（真实路径与符号）

### 2.1 宿主持久化基元（已核实）

| 能力 | 位置 | 对本文的约束/复用 |
| --- | --- | --- |
| 主库单文件 WAL | `internal/store/store.go` `schema`(L27–175)、`Open`(L178)、`SetMaxOpenConns(1)`(L188)、`foreign_keys=ON`(L30)、`busy_timeout=5000` | `ob_*` 同库同连接；级联仅在 `ob_*` 内；列表必分页、写必短 |
| KV 文档 | `store.go` `GetKV/SetKV`(L226/241)、`kv` 表(L170)；先例 `plugins.state.json`（`internal/plugins/manager.go` L18）、`auth.sessions` | 配置/版本用 `kv`：`orcabots.schemaVersion`、`orcabots.config`（04 §3.6） |
| 插件 JSON 文件 | `internal/cronmgr/store.go`、`internal/dbmgr/store.go` `MetaStore`（临时文件+`os.Rename`+`0600`）、`internal/monitor/types.go` | 小配置、**不随 DB 备份**；结构化数据一律进 `ob_*` |
| 备份/恢复 | `internal/store/backup.go` `vacuumInto`(L183)、`CreateBackup`(L199)、`pruneBackupsLocked`(L250)、`RestoreBackup`(L366)、`reopenLocked`(L447)；`internal/api/obs.go` `handleRestoreBackup`(L163)、`resetCachesAfterRestore`(L212)；`internal/api/health.go` `startupDBHealthCheck`(L14) | `VACUUM INTO` 自动含 `ob_*` 与 FTS；恢复换库后旧 `*sql.DB` 失效 → 依赖 04 的 `DBHandle.Generation()`+`Lifecycle.Refresh` |
| 审计环形表 | `internal/store/audit.go` `MaxAuditEvents=2000`(L12)、`AppendAudit`(L15, 裁剪 L64)、`redact.go` | 只记生命周期摘要；**绝不逐条消息写审计**（会冲掉 2000 环） |
| 主机状态 | `internal/store/hosts.go` `UpdateHostStatus`(L366)：`last_status∈online/offline/unknown`、`last_checked_at`、`last_error` | `/sidebar` 只 `LEFT JOIN hosts` 派生离线和主机标签，不探测、不读凭据列 |
| 设置/UI 偏好 | `internal/api/settings.go` `handleUpdateSettings`（16KB、一层嵌套合并、`ui` 整块替换）；`lib/ui-prefs.ts` 提交完整 `ui` | 折叠/选中放 `settings.ui.orcaBots.*`；服务端状态不进 settings |
| 代理/流式/鉴权 | `internal/api/plugins.go` `handlePluginAPIProxy`(L512, native 分支 L527–553)；`internal/api/security.go` `apiJSONWriter.Flush/Unwrap`；`internal/api/auth_middleware.go` `authWrap`(L111)、`csrfOK`(L82) | 数据端点走现有 Cookie/Token+CSRF；SSE 回放查 `ob_events` |
| SQLite 能力（临时探针实测） | `modernc.org/sqlite v1.64.0` → SQLite **3.54.1**：`ENABLE_FTS5`、`trigram`、JSON、部分索引、`RETURNING` | 搜索用 FTS5 trigram；外联触发器在级联硬删/软删下 `integrity-check` 通过 |

### 2.2 本机 Orca 数据模型（只读观察，仅借鉴语义，不直接读写）

- `~/.orca/bots/<dir>/bot.json`：`{id,name,agent,avatar:"mascot:A1",members[]}` + `SOUL.md`/`MEMORY.md`/`memory/`；`orca bot list --json`：`{id,name,agent,paused,linked,specialty,chats:{count,home,current}}`。
- `~/.config/orca/bot-items.sqlite`（schema 已导出）：`items(uid PK, number UNIQUE, owner_bot_id, chat_id, source JSON, title, description, done_means, status CHECK IN ('planned','working','waiting','needs_you','done','canceled'), version, last_event_id, last_activity_at, closed_at, snoozed_until)`；`item_events(id, item_uid, kind, actor JSON, data JSON, mail, action)`（样例 kind：`made/commented/status/linked`）；`item_links(item_uid, kind IN ('dispatch','pr','url','file','automation'), ref)`；`open_chat_items` 物化未关闭项；部分索引 `idx_items_needs_you_covering`。→ **Needs-you 不是独立表，而是 item 状态 + 事件流**。
- `bot-work.sqlite`：`bot_work(bot_id, source, external_id, generation, task_id, dispatch_id, host, asked_in_app, current, closed_at)`；`orca orchestration run-list/task-list/worker-list --json`：`task_<12hex>`（`pending|ready|dispatched|completed|failed|blocked`）、`ctx_<12hex>`、`workspace:"<wsId>::<绝对路径>"`。
- 取舍：保留 **items=用户可见长期条目（编号 `#n`、六态、只追加事件史）** 与 **needs-you 由待办驱动** 两个语义；执行层按 07/08，`ob_needs` 为可操作队列、`ob_items` 为长期条目，以 `item_id` 关联并同事务同步态（§3.6）。

### 2.3 与兄弟视角的收口（命名/列定稿）

| 冲突点 | 各稿写法 | 本文定稿 | 理由 |
| --- | --- | --- | --- |
| 消息列 | 07 `ob_messages(kind,type,body,priority)`；03 `{role,kind,text}` | 列 `seq,id,chat_id,run_id,task_id,dispatch_id,role,kind,priority,body,payload_json,client_msg_id,created_at,deleted_at`；DTO `text`←`body` | 消歧 `type`/`kind`；`seq` 兼分页游标与 FTS rowid |
| 凭据存储 | 06 文件 `orca-bots-creds.json`；08 `ob_secrets` | **`ob_secrets`（08 §3.2）唯一源真值**；06 CredStore 改为读表适配器 | 进 DB 备份；同用 `crypto.EncryptSecret` |
| 08/06 追加列 | 08 `ALTER ob_dispatches/ob_needs`；06 `spec`/usage/sessionId | migrations/002 并入最终 CREATE（存量库 ALTER，§3.3） | fresh DB 无 ALTER 成本 |
| 人格记忆 | 01/06 用 `SOUL.md`/`MEMORY.md` 文件 | 源真值 `ob_bots.soul_md/memory_md`（各 ≤64KB），运行时物化到 `<DataDir>/orca-bots/bots/<id>/`（0600）供 CLI 读 | 随备份导出；物化可重建 |
| 事件表 | Orca `item_events` 永久；04 要 `ob_events` 7 天清理 | 拆 `ob_item_events`（随 item，180 天）+ `ob_events`（7 天，仅 UI 推送） | 清推送不丢条目审计史 |

## 3. 详细设计

### 3.1 存储归属总览

```
DATA_DIR/
├─ nebula.db        ← 唯一结构化源真值（WAL，单连接）：宿主表 hosts/settings/kv/audit_events + 以下 ob_* + kv:orcabots.schemaVersion/config
│   ├─ ob_bots ─┬─ ob_chats ── ob_messages(seq) ── ob_messages_fts(FTS5 trigram 影子表)
│   │           ├─ ob_bot_workspaces ── ob_workspaces ── ob_projects
│   │           └─ ob_items ── ob_item_links / ob_item_events
│   ├─ ob_runs ── ob_tasks ── ob_dispatches        ob_needs ── ob_secrets / ob_approval_rules(08)
│   └─ ob_events(seq, 7d)  ob_outbox  ob_counters
├─ backups/nebula-*.db   ← VACUUM INTO 自动包含全部 ob_* 与 FTS
└─ orca-bots/            ← 仅可重建/临时物：bots/<id>/{SOUL.md,MEMORY.md}、dispatches/<id>/ 临时凭据(0600，结束即删)
```

### 3.2 实体与关系

| 实体 | 表 | 关键语义 | 生命周期 |
| --- | --- | --- | --- |
| Bot / 指派 | `ob_bots`、`ob_bot_workspaces` | 长期配置+人格（不是进程）；`paused`/`archived_at` 为事实态，显示态由 `/sidebar` 派生；bot↔workspace 多对多，左栏 Bot 下的工作区即被指派项 | 活跃 ↔ 暂停 → 归档（7 天内可恢复，30 天后硬删）；指派随任一方级联 |
| Project / Workspace | `ob_projects`、`ob_workspaces` | 项目=工作区集合，`abbr` 为徽标（`TC`/`NO`，缺省取名称前 2 字大写）；工作区=一个检出（本机目录或主机目录，可选 git worktree），`lifecycle` 为事实态，busy/离线/错误为派生 | 项目软归档；ws：active → deleting → deleted / delete_failed |
| Chat / Message | `ob_chats`、`ob_messages` | 每 bot 恰一个 `is_home=1` 主聊天；`last_read_seq` 定未读；消息不可变（无 body UPDATE）、`client_msg_id` 幂等、`(chat_id,seq)` 分页 | 活跃 → closed → archived；消息软删（移出 FTS）或随 chat 级联硬删 |
| Item | `ob_items`、`ob_item_links`、`ob_item_events` | 用户可见交付物/决策，编号 `#n`，六态，事件史只追加 | 关闭后保留 180 天或永久 |
| Need | `ob_needs` | 待你处理的审批/提问/计划确认/失败升级；可关联 `item_id`；pending 按 `dedupe_key` 去重 | pending → answered/denied/expired/dismissed/superseded |
| 执行 / 推送 | `ob_runs`、`ob_tasks`、`ob_dispatches`、`ob_outbox`、`ob_events` | 执行域按 07，本文补列（§3.3）；outbox 投递通知；events 为 SSE 增量日志 | run 终态 90 天；outbox 已发/失败 30 天；events 7 天或 10 万行 |

### 3.3 DDL 定稿（`internal/orcabots/schema.go`：001 身份域 + 002 编排域 + 003 搜索）

```sql
-- migrations/001: 身份域
CREATE TABLE IF NOT EXISTS ob_bots (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, agent TEXT NOT NULL DEFAULT 'claude',
  model TEXT NOT NULL DEFAULT '', reasoning_effort TEXT NOT NULL DEFAULT '',
  specialty TEXT NOT NULL DEFAULT '', avatar TEXT NOT NULL DEFAULT 'mascot:A1', color TEXT NOT NULL DEFAULT '#22d3ee',
  soul_md TEXT NOT NULL DEFAULT '', memory_md TEXT NOT NULL DEFAULT '',      -- 各 ≤64KB，handler 校验
  paused INTEGER NOT NULL DEFAULT 0, archived_at TEXT NOT NULL DEFAULT '',
  sort_order INTEGER NOT NULL DEFAULT 0, rev INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE UNIQUE INDEX IF NOT EXISTS ux_ob_bots_name ON ob_bots(name) WHERE archived_at='';

CREATE TABLE IF NOT EXISTS ob_projects (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, abbr TEXT NOT NULL DEFAULT '', color TEXT NOT NULL DEFAULT '#22d3ee',
  description TEXT NOT NULL DEFAULT '', sort_order INTEGER NOT NULL DEFAULT 0, rev INTEGER NOT NULL DEFAULT 1,
  archived_at TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE UNIQUE INDEX IF NOT EXISTS ux_ob_projects_name ON ob_projects(name) WHERE archived_at='';

CREATE TABLE IF NOT EXISTS ob_workspaces (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES ob_projects(id) ON DELETE CASCADE,
  name TEXT NOT NULL,                        -- main / 20261220 / w4-ux
  host_id TEXT NOT NULL DEFAULT '',          -- ''=本机；否则 hosts.id（不建 FK：主机被删后条目降级为离线）
  path TEXT NOT NULL, branch TEXT NOT NULL DEFAULT '', base_branch TEXT NOT NULL DEFAULT '', is_worktree INTEGER NOT NULL DEFAULT 0,
  lifecycle TEXT NOT NULL DEFAULT 'active' CHECK(lifecycle IN ('active','deleting','delete_failed','deleted')),
  last_error_code TEXT NOT NULL DEFAULT '', last_error TEXT NOT NULL DEFAULT '', last_error_at TEXT NOT NULL DEFAULT '',
  rev INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, deleted_at TEXT NOT NULL DEFAULT '');
CREATE UNIQUE INDEX IF NOT EXISTS ux_ob_ws_path ON ob_workspaces(host_id, path) WHERE deleted_at='';
CREATE INDEX IF NOT EXISTS ix_ob_ws_project ON ob_workspaces(project_id, lifecycle);

CREATE TABLE IF NOT EXISTS ob_bot_workspaces (
  bot_id TEXT NOT NULL REFERENCES ob_bots(id) ON DELETE CASCADE,
  workspace_id TEXT NOT NULL REFERENCES ob_workspaces(id) ON DELETE CASCADE,
  assigned_at TEXT NOT NULL, PRIMARY KEY (bot_id, workspace_id));
CREATE INDEX IF NOT EXISTS ix_ob_bw_ws ON ob_bot_workspaces(workspace_id);

CREATE TABLE IF NOT EXISTS ob_chats (
  id TEXT PRIMARY KEY, bot_id TEXT NOT NULL REFERENCES ob_bots(id) ON DELETE CASCADE,
  title TEXT NOT NULL DEFAULT '', is_home INTEGER NOT NULL DEFAULT 0, last_read_seq INTEGER NOT NULL DEFAULT 0,
  last_message_at TEXT NOT NULL DEFAULT '', last_preview TEXT NOT NULL DEFAULT '', last_role TEXT NOT NULL DEFAULT '',
  active_run_id TEXT NOT NULL DEFAULT '', closed_at TEXT NOT NULL DEFAULT '', archived_at TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE UNIQUE INDEX IF NOT EXISTS ux_ob_chats_home ON ob_chats(bot_id) WHERE is_home=1 AND archived_at='';
CREATE INDEX IF NOT EXISTS ix_ob_chats_bot ON ob_chats(bot_id, archived_at, last_message_at DESC);

CREATE TABLE IF NOT EXISTS ob_messages (
  seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE,
  chat_id TEXT NOT NULL REFERENCES ob_chats(id) ON DELETE CASCADE,
  run_id TEXT NOT NULL DEFAULT '', task_id TEXT NOT NULL DEFAULT '', dispatch_id TEXT NOT NULL DEFAULT '',
  role TEXT NOT NULL CHECK(role IN ('user','bot','system','worker')),
  kind TEXT NOT NULL DEFAULT 'text' CHECK(kind IN ('text','result','status','question','error')),
  priority TEXT NOT NULL DEFAULT 'normal',
  body TEXT NOT NULL,                              -- 入库前已做 08 的 RedactKnownSecrets + 去控制符；≤32KB
  payload_json TEXT NOT NULL DEFAULT '{}',         -- 附件/产物/检查结果短元数据，≤8KB
  client_msg_id TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, deleted_at TEXT NOT NULL DEFAULT '');
CREATE UNIQUE INDEX IF NOT EXISTS ux_ob_msg_client ON ob_messages(chat_id, client_msg_id) WHERE client_msg_id<>'' AND deleted_at='';
CREATE INDEX IF NOT EXISTS ix_ob_msg_chat ON ob_messages(chat_id, seq DESC);
CREATE INDEX IF NOT EXISTS ix_ob_msg_run ON ob_messages(run_id) WHERE run_id<>'';

CREATE TABLE IF NOT EXISTS ob_items (
  uid TEXT PRIMARY KEY, number INTEGER NOT NULL UNIQUE,
  owner_bot_id TEXT NOT NULL REFERENCES ob_bots(id) ON DELETE CASCADE, chat_id TEXT NOT NULL DEFAULT '',
  source_json TEXT NOT NULL DEFAULT '{}', title TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', done_means TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'planned' CHECK(status IN ('planned','working','waiting','needs_you','done','canceled')),
  resume_status TEXT NOT NULL DEFAULT 'working',   -- 从 needs_you 恢复的目标态
  snoozed_until TEXT NOT NULL DEFAULT '', close_note TEXT NOT NULL DEFAULT '',
  version INTEGER NOT NULL DEFAULT 1, last_event_seq INTEGER NOT NULL DEFAULT 0,
  last_activity_at TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, closed_at TEXT NOT NULL DEFAULT '');
CREATE INDEX IF NOT EXISTS ix_ob_items_open ON ob_items(owner_bot_id, status, last_activity_at DESC) WHERE closed_at='';
CREATE INDEX IF NOT EXISTS ix_ob_items_chat ON ob_items(owner_bot_id, chat_id);
CREATE INDEX IF NOT EXISTS ix_ob_items_needs ON ob_items(owner_bot_id, last_activity_at DESC) WHERE status='needs_you';

CREATE TABLE IF NOT EXISTS ob_item_links (
  item_uid TEXT NOT NULL REFERENCES ob_items(uid) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK(kind IN ('dispatch','pr','url','file','automation')),
  ref TEXT NOT NULL, added_at TEXT NOT NULL, PRIMARY KEY (item_uid, kind, ref));
CREATE INDEX IF NOT EXISTS ix_ob_item_links_ref ON ob_item_links(kind, ref);

CREATE TABLE IF NOT EXISTS ob_item_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT, item_uid TEXT NOT NULL REFERENCES ob_items(uid) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK(kind IN ('made','status','commented','linked','reassigned')),
  actor_json TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(actor_json)),   -- {kind:"bot"|"owner"|"system",botId?,chatId?}
  data_json TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS ix_ob_item_events_item ON ob_item_events(item_uid, seq);
CREATE TABLE IF NOT EXISTS ob_counters (name TEXT PRIMARY KEY, value INTEGER NOT NULL); -- 'item.number'
```

```sql
-- migrations/002: 编排域（以 07 §3.3 为基线的定稿差异；fresh DB 并入 CREATE，存量库 ALTER）
--   ob_runs:       + bot_id TEXT NOT NULL DEFAULT '', rev INTEGER NOT NULL DEFAULT 1
--   ob_dispatches: + workspace_id, spec(≤64KB), session_id, usage_json, log(尾 256KB 环形), caps_json, token_hash, token_expires_at(08 §3.5)
--   ob_needs:      + item_id TEXT NOT NULL DEFAULT '', risk, argv_json, rule_id(08 §3.5)
--   ob_outbox / ob_secrets / ob_approval_rules 按 07 §3.3、08 §3.2/§3.5 原样落地
CREATE INDEX IF NOT EXISTS ix_ob_runs_bot ON ob_runs(bot_id, status);
CREATE INDEX IF NOT EXISTS ix_ob_disp_ws ON ob_dispatches(workspace_id) WHERE status IN ('queued','starting','running');
CREATE TABLE IF NOT EXISTS ob_events (              -- 定稿：替代 07/04 的列并集
  seq INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT NOT NULL,
  kind TEXT NOT NULL,  -- bot.updated|chat.updated|message.created|item.updated|workspace.updated|run.updated|task.updated|needs.updated|notify
  bot_id TEXT NOT NULL DEFAULT '', chat_id TEXT NOT NULL DEFAULT '', run_id TEXT NOT NULL DEFAULT '', item_id TEXT NOT NULL DEFAULT '',
  payload_json TEXT NOT NULL DEFAULT '{}');        -- 最小字段（id/status/计数），≤2KB，不放正文
CREATE INDEX IF NOT EXISTS ix_ob_events_ts ON ob_events(ts);
CREATE INDEX IF NOT EXISTS ix_ob_events_chat ON ob_events(chat_id, seq);
CREATE INDEX IF NOT EXISTS ix_ob_events_run ON ob_events(run_id, seq) WHERE run_id<>'';
```

```sql
-- migrations/003: 全文搜索（external content，rowid = ob_messages.seq）
CREATE VIRTUAL TABLE IF NOT EXISTS ob_messages_fts USING fts5(body, content='ob_messages', content_rowid='seq', tokenize='trigram');
CREATE TRIGGER IF NOT EXISTS trg_ob_msg_fts_ai AFTER INSERT ON ob_messages BEGIN
  INSERT INTO ob_messages_fts(rowid, body) VALUES (new.seq, new.body); END;
CREATE TRIGGER IF NOT EXISTS trg_ob_msg_fts_sd AFTER UPDATE OF deleted_at ON ob_messages
  WHEN old.deleted_at='' AND new.deleted_at<>'' BEGIN
  INSERT INTO ob_messages_fts(ob_messages_fts, rowid, body) VALUES('delete', old.seq, old.body); END;
CREATE TRIGGER IF NOT EXISTS trg_ob_msg_fts_ad AFTER DELETE ON ob_messages
  WHEN old.deleted_at='' BEGIN
  INSERT INTO ob_messages_fts(ob_messages_fts, rowid, body) VALUES('delete', old.seq, old.body); END;
```

不变式：① `ob_messages` 只 INSERT/软删、无 body UPDATE（故无 AU 触发器）；② 软删后的硬删跳过 `ad`（`WHEN old.deleted_at=''`），避免 FTS 二次删除；③ 删 chat/bot 级联硬删触发 `ad` 同步移出 FTS（实测 `INSERT INTO fts(fts) VALUES('integrity-check')` 通过）；④ `ob_chats.last_*`/`last_read_seq` 只由仓储事务维护；⑤ 写 `ob_items` 必须同事务写 `ob_item_events` 并更新 `last_event_seq`。

### 3.4 状态机（落库事实态；派生显示态不落库）

```
Bot:   active ─pause─▶ paused ─resume─▶ active ─archive─▶ archived ─restore(≤7d)─▶ active ; archived ─purge(确认名称或>30d)─▶ ∅
       显示态：paused > archived(隐藏) > pendingNeeds>0→needs_you > activeDispatches>0→working > 24h 内失败→error > idle
Chat:  active ─close─▶ closed ─reopen─▶ active ; active|closed ─archive─▶ archived(90d 清理)；Home 不可归档/删除；有运行中 run 拒绝归档(409)
Ws:    active ─DELETE─▶ deleting ─成功─▶ deleted(软删30d) ; ─失败─▶ delete_failed(last_error="删除失败：…")
       delete_failed ─DELETE ?retry=1─▶ deleting ; delete_failed|deleted ─?force=1─▶ deleted
       显示态：!hostOnline→offline(灰) ; activeDispatch>0→working(旋转) ; delete_failed 或最近 dispatch 展示类失败→error(红徽标)
Item:  planned ─▶ working ─▶ waiting ─▶ working ; working|planned|waiting ─(有待处理 need)─▶ needs_you(resume_status 记旧态)
       needs_you ─pending needs 清零─▶ resume_status ; 非终态 ─done(close_note)─▶ done ; 非终态 ─cancel(reason)─▶ canceled ; done ─reopen─▶ working
Need:  pending ─answer─▶ answered ; ─deny─▶ denied ; ─TTL(expires_at)─▶ expired ; ─忽略─▶ dismissed ; ─同 dedupe_key 新请求─▶ superseded
```

### 3.5 读侧：`/sidebar` 聚合、未读、ETag

- 单次水合（`GET /sidebar`，04 §3.8 结构）：bots（`WHERE archived_at='' ORDER BY sort_order, updated_at DESC`）；`pendingNeeds`（`ob_needs WHERE status='pending' GROUP BY bot_id`）与 `topNeed`（`priority high>normal>low, created_at ASC LIMIT 1`，行显示 `Needs you · <title>`）；`activeDispatches`（`ob_dispatches d JOIN ob_runs r WHERE d.status IN ('queued','starting','running') GROUP BY r.bot_id`）；chats（`is_home DESC, last_message_at DESC`）；工作区 `ob_bot_workspaces JOIN ob_workspaces LEFT JOIN ob_projects LEFT JOIN hosts ON hosts.id=host_id AND host_id<>''`（离线=`hosts.last_status='online'` 不成立，含主机已删）；items 按 `owner_bot_id,status` 计数。
- **未读**：`SELECT COUNT(*) FROM ob_messages WHERE chat_id=? AND seq>last_read_seq AND role<>'user' AND deleted_at=''`（走 `ix_ob_msg_chat` 只扫未读段，不冗余计数）；`POST /chats/{id}/read` 只前进 `last_read_seq=MAX(last_read_seq,?)`。
- **ETag**：`W/"v1-<eventsSeq>-<hostsStamp>"`，`eventsSeq=COALESCE(MAX(seq),0) FROM ob_events`，`hostsStamp=COALESCE(MAX(last_checked_at),'') FROM hosts`。任何 `ob_*` 写同事务写 `ob_events`，seq 单调即版本；主机状态由 hostsStamp 兜底；`If-None-Match` 命中返回 304 空体（03 轮询省流量）。

### 3.6 写侧事务（仓储函数内，单事务）

```go
// CreateMessage：1) client_msg_id 已存在 → 返回旧消息(200) 不重复写
//   2) INSERT ob_messages(…) RETURNING seq  3) UPDATE ob_chats SET last_message_at,last_preview=substr(?,1,120),last_role,updated_at
//   4) INSERT ob_events(kind='message.created', bot_id, chat_id, payload={messageId,seq,role,preview})
//   5) 带 run 指令的 user 消息：提交后投递 07 的 cmdCh（不把引擎执行放进事务）
// UpsertNeed(itemID<>''):
//   INSERT ob_needs(…, item_id, dedupe_key) ON CONFLICT(dedupe_key) WHERE status='pending' DO NOTHING
//   插入成功 → UPDATE ob_items SET status='needs_you', resume_status=CASE WHEN status='needs_you' THEN resume_status ELSE status END,
//     last_activity_at=?, updated_at=? WHERE uid=? AND status IN ('planned','working','waiting')
//     + INSERT ob_item_events(kind='status', data={from,to:'needs_you',needId}) ; INSERT ob_events(kind='needs.updated')
// ResolveNeed(id, outcome):
//   UPDATE ob_needs SET status=?, answer_json=?, resolved_at=?, resolved_by=? WHERE id=? AND status='pending' RETURNING item_id
//   0 行 → 409「该请求已处理或已过期」
//   item_id<>'' 且剩余 pending needs = 0 → UPDATE ob_items SET status=resume_status WHERE uid=? AND status='needs_you'
//     + INSERT ob_item_events(kind='status', data={from:'needs_you',to:resume_status}) ; INSERT ob_events(kind='needs.updated')
```

- **CAS/乐观锁**：迁移一律 `WHERE id=? AND status=<expected>` + `RowsAffected`；`ob_bots/projects/workspaces` PATCH 带 `rev`（或 `If-Match`），冲突 409 并附最新对象。
- **工作区删除**：`active|delete_failed → deleting`（CAS）→ 提交后锁外执行（本机 `os.RemoveAll` 前过 08 路径白名单；SSH 走 06 连接 `git worktree remove`/安全 `rm -rf -- <quoted>`）→ 成功 `deleted`+`deleted_at`；失败 `delete_failed`、`last_error="删除失败："+原因` + `ob_events(workspace.updated)` + 审计 `bots-workspace-delete-failed`。仅作用于登记的 `path` 自身；**不删主机凭据/项目/共享目录**；删 bot/chat/project 只删库内记录（级联），绝不删项目目录或主机文件（01 §5）。

### 3.7 搜索（FTS5 trigram + LIKE 回退）

- 探针实测结论：trigram 按 3 字符滑窗建索引，**≥3 字符的词可命中；1–2 字符（「删除」「服务」）`MATCH` 返回 0**，需回退 LIKE。
- `internal/orcabots/search.go` `BuildSearchQuery(q)`：去空白、最多 8 词、总长 ≤128 rune；全部词 ≥3 rune → FTS：每词 `"`+转义(`"`→`""`)+`"`，空格连接（隐式 AND）；任一词 <3 rune → LIKE：`"%" + escapeLike(q) + "%" ESCAPE '\'`（`\`→`\\`、`%`→`\%`、`_`→`\_`），限定 `seq > MAX(seq)-50000`、`ORDER BY seq DESC LIMIT 100`，响应标 `mode:"like"`。

```sql
SELECT m.seq, m.id, m.chat_id, m.role, m.kind, m.created_at,
       snippet(ob_messages_fts, 0, char(1), char(2), '…', 12) AS snip, bm25(ob_messages_fts) AS rank
FROM ob_messages_fts JOIN ob_messages m ON m.seq = ob_messages_fts.rowid
WHERE ob_messages_fts MATCH ? AND m.deleted_at='' ORDER BY rank LIMIT ?;
```
- 实测外联模式下 `snippet` 对单字/多字/短语命中均输出 `\u0001…\u0002` 高亮标记（如 `\x01部署 terminal\x02-co…`）；前端仍做兜底：无标记时按首个词截取前后 ±40 字自高亮。
- 小表（千行级）走 LIKE：`ob_bots.name/specialty`、`ob_projects.name/abbr`、`ob_workspaces.name/path/branch`、`ob_items.title/description`，各取前 10；`q` 为空直接返回左栏。
- 线框：`GET /search?q=terminal&types=messages,chats,bots,projects,items&limit=20` → `{q, mode:"fts"|"like", groups:{messages:[{seq,messageId,chatId,botId,chatTitle,role,kind,snippet,createdAt}],…}, total}`；消息按 chat 去重每聊天 ≤3 条。
- 迁移 003 对存量执行 `rebuild`；`POST /admin/rebuild-search {confirm:true}` 可手动重建（低峰，写审计）。

### 3.8 保留与清理

| 数据 | 默认保留 | 机制 |
| --- | --- | --- |
| `ob_events` | 7 天 或 100,000 行 | 每批 `DELETE … WHERE seq IN (SELECT seq FROM ob_events WHERE ts<? ORDER BY seq LIMIT 500)`；SSE 发现 `Last-Event-ID < MIN(seq)-1` 改推 `snapshot` |
| `ob_dispatches.log` | 结束 7 天后置空（保留 `log_bytes`/`report_json`） | 批量 UPDATE |
| `ob_runs/tasks/dispatches` | 终态 90 天（`ended_at`）；仍被未关闭 item（`item_links kind='dispatch'`）引用的延后至 item 关闭后 30 天 | 先删 dispatch log/report，再删 run 级联 |
| `ob_items`/`ob_item_events`/`ob_item_links` | 关闭后 180 天；`itemsRetentionDays=0` 永久 | 级联删 |
| `ob_needs` 终态 / `ob_outbox` | 90 天 / `sent` 或 `failed` 后 30 天 | |
| 归档 bot | 7 天后不再提供恢复；30 天后硬删（级联 chats/messages/items/secrets/指派）；手动彻底删除需输入 bot 名称 | `botsArchiveRetentionDays` |
| 归档 chat / 软删 workspace | 90 天 / 30 天 | 硬删/级联 |
| `ob_messages` | **不自动删**（核心数据）；删 chat 级联硬删并触发 FTS 删除 | `messagesRetentionDays` 默认 0 |
| `ob_secrets`/`ob_approval_rules` | 不自动；随 bot 级联；过期规则 90 天清理 | 08 |
| `audit_events`（宿主） | 现有 2000 环，不动 | 提示：宿主 `session_logs` 当前无自动清理（W 系列另行处理） |

- **执行器**：`Lifecycle.Start` 后延迟 60s 首轮，随后每 6h tick；每轮 ≤20 批×500 行、批间 `Sleep(50ms)` 让出单连接；末尾 `PRAGMA optimize`；仅删除 >0 时记 `obs.L()` 与审计；**不执行整库 `VACUUM`**。策略来自 `kv["orcabots.config"].retention`（严格字段，未知字段 400）。

### 3.9 备份、恢复、迁移、导入导出

- **备份**：结构化数据全在 `nebula.db`，`store.CreateBackup`（`wal_checkpoint(TRUNCATE)`+`VACUUM INTO`）自动含 `ob_*`、FTS 影子表与 `kv`；`BACKUP_KEEP`/调度器不改。`<DataDir>/orca-bots/` 仅可重建物，**关键状态不得只放文件**。`ob_secrets` 密文与 `meta.encryption_key` 同库（同 `hosts` 性质；备份文件 0600；生产建议设 `CONSOLE_ENCRYPTION_KEY`）。
- **恢复**：`RestoreBackup` 换库 → 04 的 `Server.afterRestore()`（`pluginDB.set(s.DB)`、`gen.Add(1)`、`LifecycleRefresh`）→ `orcabots.Refresh` 丢内存引擎态、`ensureSchemaIfStale` 重跑幂等 DDL、FTS 落后由迁移 rebuild、向 SSE 推 `snapshot`。恢复窗口 `DBHandle` 返回 `errDBRestoring` → 503。
- **迁移框架**：
  ```go
  type migration struct { Version int; Name string; Stmts []string }
  func (s *Schema) ensure(ctx context.Context, db builtin.DBHandle) (int, error) {
      tx, _ := db.BeginTx(ctx, nil); defer tx.Rollback()
      cur := kvInt(tx, "orcabots.schemaVersion")                 // SELECT value FROM kv WHERE key=?  (ParseInt)
      for _, m := range migrations { if m.Version <= cur { continue }
          for _, st := range m.Stmts { if _, err := tx.ExecContext(ctx, st); err != nil { return 0, err } }
          upsertKV(tx, "orcabots.schemaVersion", m.Version) }
      return maxVersion, tx.Commit()
  }
  ```
  规则：只前向加列/建索引（DDL 在事务内）；`cur > len(migrations)`（旧程序打开新备份）→ 只读拒绝 503「数据库 schema 版本高于当前程序」；每请求入口 `ensureSchemaIfStale` 比较 `db.Generation()` 与内存 `schemaGen`。
- **导出**（v1；导入 merge 二期）：`GET /export?includeMessages=false` → `{format:"orca-bots-export", version:1, exportedAt, bots(含 soulMd/memoryMd), projects, workspaces, botWorkspaces, chats, items, itemLinks, itemEvents}`；**永不含 `ob_secrets`、`ob_approval_rules`、`ob_events`、审计、worker token**；`Content-Disposition: attachment`。

### 3.10 API 草案（数据层新增/补充；其余见 04 §3.8）与 Go 接口

| 方法/路径 | 说明 |
| --- | --- |
| `GET /sidebar?q=&lite=` | §3.5 聚合 + ETag/304；`lite=1` 仅 `{bots:[{id,name,status,needsCount}], counts}`（命令面板） |
| `GET /search?q=&limit=&types=` | §3.7；`q` 为空 → 400 或空组 |
| `GET /chats/{id}?before=<seq>&limit=50` | `seq DESC` 分页（上限 200），`{chat, messages, hasMore, nextBefore}`；`text`←`body` |
| `POST /chats/{id}/read` | `{throughSeq?}` 缺省 `MAX(seq)`，只前进 |
| `GET /items?status=&botId=&limit=&cursor=`；`POST/PATCH/DELETE /items…`、`/{uid}/comment`、`/link`、`/reopen` | 写 `ob_item_events`；`number` 由 `ob_counters` 分配（事务内 `UPDATE … RETURNING`） |
| `GET /admin/storage`；`POST /admin/prune`；`POST /admin/rebuild-search` | 各表行数/DB 与 WAL 大小/`schemaVersion`/保留策略/最近清理报告；手动触发需 `{confirm:true}` 并写审计 |
| `GET /export?includeMessages=` | §3.9 |

```go
// internal/orcabots/repo.go（方法均收 ctx、内部短事务；db 为 04 §3.5 的 builtin.DBHandle，不 import internal/store）
type Repo struct { db builtin.DBHandle; now func() time.Time }
func (r *Repo) EnsureSchema(ctx context.Context) (int, error)
func (r *Repo) Sidebar(ctx context.Context, in SidebarQuery) (SidebarSnapshot, string /*etag*/, error)
func (r *Repo) CreateMessage(ctx context.Context, in NewMessage) (Message, bool /*created*/, error)
func (r *Repo) MarkRead(ctx context.Context, chatID string, throughSeq int64) error
func (r *Repo) CreateItem(ctx context.Context, in NewItem) (Item, error)
func (r *Repo) TransitionItem(ctx context.Context, uid, to, note string, actor Actor) (Item, error)
func (r *Repo) UpsertNeed(ctx context.Context, in NeedInput) (Need, error)          // 含 item 同步
func (r *Repo) ResolveNeed(ctx context.Context, id string, out NeedOutcome, who string) (Need, error)
func (r *Repo) MarkWorkspaceDeleting(ctx context.Context, id string) (Workspace, error)
func (r *Repo) FinishWorkspaceDelete(ctx context.Context, id, errMsg string) error
func (r *Repo) Search(ctx context.Context, q SearchQuery) (SearchResult, error)
func (r *Repo) Prune(ctx context.Context, policy RetentionPolicy, budget int) (PruneReport, error)
func (r *Repo) RebuildSearch(ctx context.Context) error
func (r *Repo) Export(ctx context.Context, includeMessages bool) (ExportDoc, error)
```
所有写经 `ob_events` 后由 04 的 `bus.Publish` 唤醒 SSE；仓储不直接触碰网络/进程，便于单测。

## 4. 集成点与需新增的宿主能力（精确到文件 + 函数）

| # | 文件 / 函数 | 改动 | 数据层说明 |
| --- | --- | --- | --- |
| 1 | `internal/plugins/builtin/builtin.go` `Deps`(L107) | 采纳 04 §3.5：`DB DBHandle`（含 `Generation()`）、`BaseURL`、`RegisterLifecycle` | 持久化只经 `DBHandle` SQL，不 import `store` |
| 2 | `internal/api/server.go` `Server`/`initPlugins`(L85)；`internal/api/stub_misc.go` `Shutdown`(L14) | 采纳 04 §4：`pluginDB *builtinDB`、`afterRestore()`；关停顺序 `LifecycleStopAll` → `plugins.StopAll` → `DB.Checkpoint` | 停掉 prune/引擎后再 checkpoint |
| 3 | `internal/api/obs.go` `handleRestoreBackup`(L163)；`internal/api/health.go` `startupDBHealthCheck`(L14) | 两处恢复成功后调 `s.afterRestore()`（替代裸 `resetCachesAfterRestore()`） | 覆盖手动恢复与 `NEBULA_AUTO_RESTORE=1`，驱动 §3.9 Refresh/schema 重检 |
| 4 | `internal/api/plugins.go` `handlePluginAPIProxy`(L512) | 不改；native 分支 `Flush` 可用（已有），禁用返回 409 | 数据端点与 SSE 走现有代理与鉴权 |
| 5 | `internal/api/obs.go` `handleSystemInfo`(L219)；`internal/api/settings.go` `handleUpdateSettings`；`internal/store/backup.go` `reopenLocked`(L447) | 可选：`counts` 增 `bots/chats/items`（调插件 `/admin/storage`，宿主不 import 插件包）；settings 不改（16KB、`ui` 整块替换）；`reopenLocked` 只跑宿主 schema，`ob_*` 由插件 `ensureSchemaIfStale` 恢复 | 反向依赖为零；`store` 包零改动 |
| 6 | `internal/config/config.go` | 可选：仅少量默认值（如 `NEBULA_BOTS_RETENTION_DAYS`），优先 `orcabots.config` | 避免环境变量膨胀 |
| 7 | `internal/plugins/panelmeta/panelmeta_test.go`；新 `scripts/verify-orcabots-data.mjs`（或并入 10 的 `verify-orcabots.mjs`）；`internal/orcabots/*_test.go` | `want` 表追加 `"orca-bots"` 行；脚本自动被 `scripts/verify-all.mjs`（L125 正则）发现 | 覆盖 §6 检查点 |
| 8 | 现有 `internal/store/audit.go` / `redact.go` | 不改；按 08 §3.6 增 `deps.Audit("bots-*", …)` 与脱敏规则 | 不写消息级审计 |

## 5. 风险与取舍

| 风险/取舍 | 缓解 |
| --- | --- |
| 单连接 `MaxOpenConns(1)`：长查询/长事务拖垮全站；FTS 影子表放大 DB 体积（trigram 约正文 1–2 倍） | 仓储存取必走索引+上限，写 <5ms，`/sidebar` 单请求算完，prune 分批 500，`VACUUM`/大 rebuild 仅手动低峰；仅 `body` 入 FTS（`payload_json` 不入），`/admin/storage` 可见 |
| trigram 对 1–2 字中文无效；FTS 与软删/级联/清理不一致 | 回退 LIKE（限 5 万条窗口）并标 `mode:"like"`，UI 提示 ≥3 字，不引入中文分词器；三条触发器 + 不变式（无 body UPDATE、`WHEN old.deleted_at=''`），单测 `fts5 integrity-check` + rebuild 对照 |
| 恢复旧备份后 schema 回退 / 内存态与库脱节 | `Generation()`+`Refresh`+`ensureSchemaIfStale`；迁移只前向；高版本拒绝服务；恢复窗口 503 |
| 备份同时含密文与 `meta.encryption_key`（同现有 hosts） | 文档明示 + 推荐 `CONSOLE_ENCRYPTION_KEY`；`ob_secrets` 不导出；下载走既有鉴权 API |
| item `needs_you` 与 `ob_needs` 双写漂移；`ob_messages` 无上限增长 | 只经仓储同一事务修改 + 回滚单测 + 每日一致性校正 SQL 告警；消息 v1 接受增长（≤32KB 正文、worker 日志不入表），预留按天摘要，导出流式 |
| 工作区只是指向盘上目录的引用；与 Orca 原生库格式不同；误删数据 | 不存文件内容，离线由 `hosts.last_status` 派生，不自动扫描整机（01 Q4）；仅语义对齐（items 六态/编号/事件史、needs-you 由待办驱动），不读写 `~/.orca/`；删 bot/chat/project 只删库内记录，workspace 删除仅作用于登记路径且需确认，审计记 ID |

## 6. 验收检查点（`verify-orcabots-data.mjs` + `internal/orcabots/*_test.go`）

1. **建表幂等与约束**：空库首次请求后 `sqlite_master` 含全部 `ob_*` 表/索引/触发器，`kv["orcabots.schemaVersion"]`=最大迁移号；再次 `EnsureSchema` 无变化；恢复「仅迁移 001」旧备份 → 自动重放到 003 并 rebuild 后搜索可用；`schemaVersion=99` → 503 不写库；非归档同名 bot、每 bot 第二个 `is_home=1`、重复 `(chat_id,client_msg_id)`（返回同一条且仅 1 行）均按约束生效；非法 `role/status/kind` 经 API 返回 400 中文。
2. **未读与 ETag**：3 条非 user 消息 → `/sidebar` `unread=3`，`POST /read {throughSeq}` 后 0；带同 ETag 得 304；新消息/needs/workspace 后 ETag 变化；改 `hosts.last_checked_at` 后 ETag 变化。
3. **needs ↔ item**：给 working item 插入 permission need → item=`needs_you`、`ob_item_events` 多 1 条 `status`、bot `needsCount+1` 且摘要 `Needs you · <title>`；答完回 `resume_status`；挂 2 个只答 1 个仍 `needs_you`；重复回答 409 无副作用；注入第 2 步失败后回滚，item/needs/events 均未变。
4. **工作区删除失败**：模拟 `os.RemoveAll`/SSH 失败 → `lifecycle='delete_failed'`、`last_error` 以「删除失败：」开头、`/sidebar` `Workspaces[].error.message` 含该文案、审计 `bots-workspace-delete-failed`；`?retry=1` 成功后 `deleted` 且不再显示；主机被删后该 workspace 派生离线而不 500。
5. **搜索**：`q=terminal`、`q=部署 terminal` 走 FTS 命中且 `snippet` 含 `\u0001/\u0002`；`q=删除`（2 字）走 LIKE 命中且 `mode="like"`；`q='"'`、`q="100%_"`、全空白、>128 字不报错（转义正确、无注入）；软删消息不再命中；删 chat 后 `integrity-check` 通过且不命中；`POST /admin/rebuild-search` 后结果一致。
6. **保留**：预置 11 天前 `ob_events`、结束 8 天的 dispatch log、终态 100 天的 run、关闭 200 天的 item、归档 31 天的 bot → `POST /admin/prune` 后分别清理/置空/级联删除，仍被未关闭 item 链接的 run 保留；行数与 `PruneReport` 一致；`/admin/storage` 更新；`ob_messages` 未自动删。
7. **备份/恢复**：写数据 → `POST /api/system/backups` → 再改 → `POST /api/system/restore {confirm:true}` 及 `NEBULA_AUTO_RESTORE=1` 启动路径 → 数据回到备份点、`Generation()` 递增、SSE 收 `snapshot`、随后写与搜正常；禁用/重启 `orca-bots` 插件后数据仍在。
8. **导出**：`GET /export` 含 bots/projects/workspaces/chats/items，任何字段不含 `ob_secrets` 明文/密文、worker token、审计；`includeMessages=false` 不含正文；`Content-Disposition` 正确。
9. **性能与单测**：20 bots × 10 chats × 5 workspaces + 50,000 条消息后 `/sidebar` 冷请求 P95 < 50ms、`/search` P95 < 80ms；`go test ./internal/orcabots/...`（FTS 触发器、迁移、回滚、保留、转义）与 `panelmeta_test` 全 PASS。
