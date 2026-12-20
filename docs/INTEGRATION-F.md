# 集成说明（Worker F — SQLite 数据存储层）

> 本文档由 Worker F 维护，说明 NEBULA Console 的 SQLite 单一持久化存储设计、迁移规则、环境变量、备份/恢复、排查方式与已知限制。
> 目标：owner 要求「数据存储使用 sqlite」以方便桌面端单机使用；本实现做到**单文件 `data/nebula.db`、WAL 模式、外键/事务**，同时保持所有既有 API / 模块导出 / 返回数据结构完全不变，其他 worker 的代码零改动自动落 SQLite。

## 1. 总体方案（透明映射 + 双轨兼容）

- 新增 `lib/server/sqlite.mjs`（类型声明 `sqlite.d.mts`）：SQLite 连接单例、建表、旧数据迁移、通用文档读写、会话日志读写、元数据、事务、信息查询、在线备份。
- 改造 `lib/server/paths.mjs`（导出签名保持兼容，新增少量辅助导出）：
  - `dataDir()` / `dataFile(name)` / `ensureDir(dir)`：保持原行为（`dataFile` 仍返回路径字符串，调用方无需改动）。
  - `writeFileAtomic(file, content)` / `readJsonFile(file, fallback)`：**当 `file` 位于 `dataDir()` 内时，自动改写/读取 SQLite**；数据目录之外的路径（`.env.local`、`/tmp/...` 等）仍走真实文件系统（原子写：临时文件 + rename）。
  - 新增辅助：`dataKey(file)`（路径 → kv key）、`readTextFile(file, fallback)`、`writeTextFile(file, content)`、`dataFileExists(file)`、`removeDataFile(file)`（同样对数据目录内路径透明映射 SQLite）。
- 因此以下模块**无需修改**即可自动把数据写入 SQLite：
  - `lib/server/store.mjs`（hosts.json / snippets.json / settings.json / sessions.json）——其中会话录制日志额外显式走 `session_logs` 表；
  - `lib/server/auditStore.mjs`（audit.json，含 `lib/audit.ts`、`lib/server/auditBus.mjs` 的读写，保留 2000 条上限）；
  - `lib/snippets.ts`（snippet-options.json sidecar）；
  - `lib/forward/rules.mjs`（forwards.json）；
  - `lib/batch/runner.mjs`（batch-history.json）；
  - `lib/storage/store.mjs`（storage-connections.json / storage-backups.json / storage-jobs.json，Worker D 的 S3 网盘）。
- 改造 `lib/server/crypto.mjs`（导出不变）：自动生成的 `CONSOLE_ENCRYPTION_KEY` 除写入 `.env.local`（根目录可写时）外，还写入 SQLite `meta` 表（`encryption_key`），读取优先级为：环境变量 / `.env.local` → SQLite `meta` → 自动生成。桌面端根目录只读时也能持久保存密钥；已有 `.env.local` 中的密钥继续沿用，**旧密文无需重新加密**。

### 驱动选择

- 默认使用 **`better-sqlite3`**（已加入 `package.json` 依赖与 `next.config.ts` 的 `serverExternalPackages`，同步 API，性能好）。
- 自动回退：若 `better-sqlite3` 原生模块加载失败，`sqlite.mjs` 会自动改用 Node 24 内置 **`node:sqlite`（`DatabaseSync`）**；也可用环境变量 `NEBULA_SQLITE_DRIVER=node` 强制使用内置驱动，`NEBULA_SQLITE_DRIVER=better-sqlite3` 强制 better-sqlite3（加载失败即抛错）。
- 两种驱动共用同一套封装接口（`exec` / `prepare().run/get/all` / `close`），产物文件格式完全一致（同一 SQLite 3 格式，可在两者间切换）。
- 连接 PRAGMA：`journal_mode=WAL`、`synchronous=NORMAL`、`foreign_keys=ON`、`busy_timeout=5000`。
- 单例：通过 `globalThis.__nebula_db__` 在 Next.js 多个 route bundle 与 `server.mjs` 之间共享同一连接；模块加载时进程 `exit` 钩子会自动 `closeDb()`，无需在 `server.mjs` 中额外调用（A 若愿意也可在优雅关闭时调用 `closeDb()`，非必需）。

## 2. 数据库表结构

数据库文件：`<DATA_DIR>/nebula.db`（伴随 WAL 文件 `nebula.db-wal`、`nebula.db-shm`，属正常现象）。

| 表 | 字段 | 说明 |
| --- | --- | --- |
| `kv` | `key TEXT PRIMARY KEY`, `value TEXT NOT NULL`, `updated_at TEXT NOT NULL` | 通用 JSON / 文本文档表；`key` = 相对数据目录的 posix 路径（如 `hosts.json`、`storage/foo.json`），`value` = 原 JSON 文本 / 文本内容（与旧文件内容形状完全一致，加密字段仍为 `enc:v1:` 密文） |
| `session_logs` | `session_id TEXT PRIMARY KEY`, `output TEXT NOT NULL`, `truncated INTEGER NOT NULL DEFAULT 0`, `updated_at TEXT NOT NULL` | 终端会话录制日志（替代 `data/session-logs/<id>.log`）；`truncated` 为录制是否被截断 |
| `meta` | `key TEXT PRIMARY KEY`, `value TEXT NOT NULL`, `updated_at TEXT NOT NULL` | 元数据：`schema_version`（当前 `"1"`）、`encryption_key`（仅在自动生成/从 env 同步时保存） |

`upsert` 均为 `INSERT ... ON CONFLICT(key) DO UPDATE`；写入单条文档为单条 SQL 语句（SQLite 原子性 + `synchronous=NORMAL`，WAL 下崩溃安全）。多步迁移通过 `BEGIN IMMEDIATE` / `COMMIT` 事务执行。

### 已确认数据文件 → SQLite key 映射

| 原文件 | SQLite 位置 | 写入模块 |
| --- | --- | --- |
| `data/hosts.json` | `kv['hosts.json']` | `lib/server/store.mjs` |
| `data/snippets.json` | `kv['snippets.json']` | `lib/server/store.mjs` |
| `data/settings.json` | `kv['settings.json']` | `lib/server/store.mjs` |
| `data/sessions.json` | `kv['sessions.json']` | `lib/server/store.mjs` |
| `data/session-logs/<id>.log` | `session_logs(session_id=<id>)` | `lib/server/store.mjs` |
| `data/audit.json` | `kv['audit.json']` | `lib/server/auditStore.mjs` |
| `data/pending-audit.json` | `kv['pending-audit.json']`（兼容保留，当前版本已不再产生） | — |
| `data/snippet-options.json` | `kv['snippet-options.json']` | `lib/snippets.ts` |
| `data/forwards.json` | `kv['forwards.json']` | `lib/forward/rules.mjs` |
| `data/batch-history.json` | `kv['batch-history.json']` | `lib/batch/runner.mjs` |
| `data/storage-connections.json` | `kv['storage-connections.json']` | `lib/storage/store.mjs` |
| `data/storage-backups.json` | `kv['storage-backups.json']` | `lib/storage/store.mjs` |
| `data/storage-jobs.json` | `kv['storage-jobs.json']` | `lib/storage/store.mjs` |

> 其他任何经 `paths.mjs` 的 `writeFileAtomic/readJsonFile` 写入数据目录的新文件（如未来新增 `*.json` 或子目录文件）也会自动映射到 `kv` 的相对路径 key，无需额外迁移；唯一特例是 `session-logs/<id>.log` 映射到 `session_logs` 表。

## 3. 旧 JSON 迁移规则

首次打开数据库（任意模块首次读写数据）时，`sqlite.mjs` 自动执行 `migrateLegacyData()`：

1. 扫描 `dataDir()` 下所有 `*.json`（含子目录，忽略 `nebula.db*`、`legacy-json-backup/`、`backups/`、隐藏文件）以及 `session-logs/*.log`。
2. 在单个 `BEGIN IMMEDIATE` 事务内逐个写入 SQLite：
   - 已存在于 DB 的 key **不覆盖**（幂等）；
   - `session-logs/<id>.log` 写入 `session_logs`，`truncated` 取自旧 `sessions.json` 中对应会话的 `logTruncated`；
   - 任意文件写入失败则整个事务回滚，旧文件保持原样，下次启动重试（绝不丢数据）。
3. 事务 `COMMIT` 成功后，再把旧文件移动（同盘 rename，跨盘 copy+unlink）到 **`data/legacy-json-backup/`**（保留原相对路径；重名时追加 `.dup-<时间戳>`）。
4. 迁移日志输出到 stdout：`[sqlite] 已迁移旧数据到 nebula.db：文档 N、会话日志 M，旧文件已备份至 legacy-json-backup/（K 个）`。
5. 迁移摘要保存在连接状态中，可通过 `getDbInfo().migration` 查看（再次打开且无新旧文件时为 `null`）。

旧 `.env.local` 中的 `CONSOLE_ENCRYPTION_KEY` 会被继续使用；若 `.env.local` 不存在但 `meta.encryption_key` 存在，也会沿用，保证旧密文可解密。

> 若根目录（或 `DATA_DIR`）下存在无法解析/损坏的 `.json`，也会原样作为文本导入 `kv`（读取方 `readJsonFile` 解析失败时仍返回 fallback，行为与旧逻辑一致）。

## 4. 环境变量

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `NEBULA_DATA_DIR` | — | **桌面端（Electron）推荐使用**：指定用户数据目录（相对路径按 `ROOT` 解析，绝对路径原样使用），优先级高于 `DATA_DIR` |
| `DATA_DIR` | `<ROOT>/data` | 数据目录；相对路径按 `ROOT` 解析 |
| `NEBULA_ROOT` | `process.cwd()` | 项目根目录（A 已有） |
| `NEBULA_SQLITE_DRIVER` | 自动（优先 `better-sqlite3`，失败回退 `node:sqlite`） | 可设为 `node` 或 `better-sqlite3` 强制驱动 |
| `CONSOLE_ENCRYPTION_KEY` | 自动生成 | 继续沿用；自动生成时同时写入 `.env.local`（可写时）与 `meta.encryption_key` |

未设置 `DATA_DIR` / `NEBULA_DATA_DIR` 且 `<ROOT>/data` 不可写（例如桌面端打包后的只读 asar）时，`dataDir()` 自动回退到 `~/.nebula-console/data`；开发与测试默认仍为 `<ROOT>/data`。

桌面端（Worker G / Electron 主进程）只需在启动服务前设置 `DATA_DIR`（或 `NEBULA_DATA_DIR`）指向 `app.getPath("userData")/data` 等可写目录即可；备份/恢复只需拷贝 `nebula.db`（建议停服后拷贝，或使用 `backupDatabase` 在线备份）。

## 5. 备份 / 恢复 / 查看

### Node API（`lib/server/sqlite.mjs`）

```js
import { getDbInfo, backupDatabase, closeDb, openDb, getDocument, listDocuments } from "./lib/server/sqlite.mjs";

getDbInfo();                       // { path, dataDir, driver, journalMode: "wal", fileSizeBytes, walSizeBytes, tables: { kv, session_logs, meta }, documentKeys: [...], sessionLogIds: [...], migration }
backupDatabase("/path/nebula-backup.db"); // 在线 VACUUM INTO，生成一致的单文件备份（目标必须不存在）；返回 { path, sizeBytes }
closeDb();                         // 关闭连接（下次访问自动重开；测试/优雅关闭用）
```

### 命令行

```bash
# 查看数据库信息（使用项目依赖的 better-sqlite3，或系统 sqlite3）
node -e 'const D=require("better-sqlite3");const db=new D("data/nebula.db",{readonly:true});
console.log(db.prepare("PRAGMA journal_mode").get());
console.log(db.prepare("SELECT key, length(value) AS bytes, updated_at FROM kv").all());
console.log(db.prepare("SELECT session_id, length(output) AS chars, truncated FROM session_logs").all());'

# 若系统安装了 sqlite3 CLI：
sqlite3 data/nebula.db "SELECT key, length(value) FROM kv;"
sqlite3 data/nebula.db "SELECT json_extract(value, '$.hosts[0].name') FROM kv WHERE key='hosts.json';"

# 在线备份（服务运行中也可）：
node -e 'import("./lib/server/sqlite.mjs").then(m=>console.log(m.backupDatabase("/tmp/nebula-backup.db")))'
```

### 恢复

1. 停止服务（`SIGTERM`）；
2. 用备份文件替换 `data/nebula.db`（并删除旧的 `nebula.db-wal`、`nebula.db-shm`，否则可能回放旧 WAL）；或把备份放到新的 `DATA_DIR`；
3. 重新启动服务，首次读写时自动打开。

## 6. 对其他 worker 的注意事项

- **无需改动**：继续使用 `lib/server/paths.mjs` 的 `dataFile/readJsonFile/writeFileAtomic` 或 `store.mjs/auditStore.mjs` 即可，底层已透明落 SQLite。
- **不要直接 `fs.readFileSync(path.join(ROOT,"data","*.json"))`**：新数据只存在于 `data/nebula.db` 中，磁盘上不再有这些 JSON 文件。需要读数据请用 `readJsonFile(dataFile("xxx.json"), fallback)` / `readTextFile` / `dataFileExists`（均来自 `lib/server/paths.mjs`），或调用对应模块的 API。
  - 已按此方式适配的脚本：`scripts/verify-ops.mjs`（Worker E 更新）；`scripts/verify-sqlite.mjs`（Worker F 新增）。
  - **尚未适配**：`scripts/verify.mjs` 中有 4 处直接 `fs.readFileSync(path.join(ROOT, "data", "hosts.json"))` 断言密文（第 464、501、550 行附近）。该脚本不归本 worker 修改，迁移后这些断言会因文件不存在而失败；建议改为 `readJsonFile(dataFile("hosts.json"), { hosts: [] })` 或读取 `data/nebula.db` 的 `kv['hosts.json']`（与 `verify-ops.mjs` 的改法一致）。`scripts/verify-panels.mjs`、`scripts/ui-verify.mjs` 仅走 HTTP API，不受影响。
  - 测试脚本若要隔离数据，请设置独立 `DATA_DIR`（如 `/tmp/...`）启动服务，避免污染 `data/nebula.db`。
- **缓存**：`store.mjs` / `auditStore.mjs` / `forward/rules.mjs` / `storage/store.mjs` 仍使用 `globalThis` 内存缓存；在服务进程内部通过模块 API 读写始终一致。跨进程（例如服务运行中由外部脚本直接改 DB）不会自动失效缓存，与迁移前的 JSON 文件行为相同；可调用各自 `invalidate*Cache()`，或重启服务。
- **数据库文件权限**：`data/` 目录权限 `700`；`nebula.db` 由 SQLite 创建，遵循进程 umask（默认 `644`，与旧 JSON 的 `600` 不同，如需更严格可手动 `chmod 600 data/nebula.db*` 或依赖目录 `700` 保护）。主机密码/私钥、网盘 Secret 仍为 AES-256-GCM 密文（`enc:v1:`）。
- **`sessionLogsDir()`** 仍导出以兼容旧 import，但不再创建/写入目录；会话日志实际在 `session_logs` 表。
- **`lib/storage/transfer.mjs` 构建修复**：Worker F 在集成期间修复了该文件一处导入错误（从 `./store.mjs` 导入了不存在的 `getHostPublic`，已改为使用已导入的 `getHostPublicRecord`），仅此 1 行改动，其余 D 的代码未动。

## 7. 验证脚本 `scripts/verify-sqlite.mjs`

```bash
npm run verify:sqlite                       # 等价于 node scripts/verify-sqlite.mjs
node scripts/verify-sqlite.mjs              # 自动 next build + 启动 PORT=3100 服务，测试结束后清理 /tmp/nebula-sqlite-test
node scripts/verify-sqlite.mjs --no-build   # 复用已有 .next
node scripts/verify-sqlite.mjs --keep-data  # 保留测试 DATA_DIR 便于手动查看
```

覆盖内容（20 项，全部 PASS）：
1. 旧 JSON 迁移：临时 `DATA_DIR` 放入 `hosts.json`（含 `encryptSecret` 生成的密文凭据）、`snippets.json`、`sessions.json`、`session-logs/sess_legacy1.log`、`audit.json`、`settings.json`、`forwards.json`、`batch-history.json`、`snippet-options.json` → 确认 `nebula.db` 生成、各模块可读、凭据可解密、旧文件移入 `legacy-json-backup/`、数据目录无残留 JSON；二次打开幂等不重复导入。
2. 驱动检查：`better-sqlite3` 与 `node:sqlite`（`NEBULA_SQLITE_DRIVER=node`）均可用且 `journal_mode=wal`。
3. 真实服务 HTTP/WebSocket 测试：`POST/PATCH/DELETE /api/hosts`、`POST /api/audit`、`POST/PUT/DELETE /api/snippets`（含 appendEnter/actionMode）、`POST/DELETE /api/forward/rules`、`POST /api/storage/connections`（Secret 加密落 SQLite）、`POST /api/hosts/:id/test`、`POST /api/batch/run` + `/api/batch/executions`、WebSocket `/ws/terminal` 会话录制 → 检查 `kv`/`session_logs` 表内容（无明文密码/Secret）、`PRAGMA journal_mode=wal`、数据目录仅含 `nebula.db`、`-wal`、`-shm` 与 `legacy-json-backup/`。
4. 重启服务后主机 / 快捷命令及选项 / 审计 / 转发规则 / 批量历史 / 网盘连接 / 会话日志全部从 SQLite 读回；删除操作同步更新 `kv`。

## 8. 已知限制

- 数据库仍是「整文档 JSON」存储（`kv.value` 为完整 JSON 文本）：更新任一主机/审计事件会重写整个文档（与旧 JSON 文件行为一致），适合单机/小团队规模（审计上限 2000 条、批量历史上限 50 条、会话 500 条、存储任务 100 条均已由现有模块限长）。未拆分为关系型表是为了零风险保持所有现有导出与数据形状不变，并让 D/E 的代码零改动生效。
- 不支持多进程同时写同一 `DATA_DIR` 之外的分布式场景；同一 `DATA_DIR` 下多进程访问依赖 SQLite WAL + `busy_timeout=5000`，但各进程的 `globalThis` 内存缓存彼此独立（与迁移前一致）。
- 直接修改 `data/*.json` 来注入数据的旧做法不再生效；数据在 `nebula.db` 中，应通过 API / 模块函数修改，或在停服后用 SQLite 工具修改 `kv` 表。
- `legacy-json-backup/` 不会自动清理；确认迁移无误后可手动删除（其中包含旧密文，仍受目录权限保护）。
- `scripts/verify.mjs` 的 4 处 `data/hosts.json` 直读断言尚未适配（该脚本不在 Worker F 可修改范围内），见第 6 节。
- 既有验证结果：`scripts/verify-ops.mjs`（Worker E，已用 `paths.mjs` 的 `dataFile/readJsonFile/dataFileExists` 适配 SQLite）在独立 `DATA_DIR=/tmp/nebula-ops-test` 下针对 SQLite 后端运行 **52 项全部 PASS**（含转发、批量历史落 `kv['batch-history.json']`、审计与清理，结束时数据目录仅存 `nebula.db`）；`scripts/verify-sqlite.mjs` 20 项全部 PASS。`scripts/verify.mjs` 因上述直读断言未运行完整通过，`scripts/verify-panels.mjs` / `scripts/ui-verify.mjs` 仅走 HTTP，本次未重跑（UI 校验由 Worker C 负责）。
