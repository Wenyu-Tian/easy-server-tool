# GO-database：数据库管理（宝塔第三批）

内置 native 插件 `database-manager`，面板标题「数据库」，提供 **PostgreSQL / MySQL / MariaDB** 的实例检测、数据库与用户管理、表结构浏览、数据分页、SQL 查询控制台（只读保护）、备份/恢复与慢查询/状态查看。

- 插件 id：`database-manager`
- 面板 entry：`DatabaseManagerPanel`（`components/panels/dbmgr/DatabaseManagerPanel.tsx`，注册于 `components/plugins/nativePanels.tsx`）
- 主导航：`nav-plugin-database-manager` → 视图 `view-plugin-database-manager`
- API 前缀：`/api/plugins/database-manager/api/...`
- 后端包：`internal/dbmgr/**`；blank import：`internal/api/dbmgr_builtin.go`
- 验证脚本：`scripts/verify-dbmgr.mjs`（API，端口 `3207`）、`scripts/verify-dbmgr-ui.mjs`（UI，端口 `3417`）
- 截图目录：`docs/screenshots/database/`

## 1. 功能概览

| 模块 | 能力 |
| --- | --- |
| 引擎检测 | `GET /status` 一次 SSH 往返检测本机 PostgreSQL（`psql`、`/etc/postgresql/*/main/postgresql.conf`、`pg_lsclusters`、`systemctl is-active postgresql*`）与 MySQL/MariaDB（`mysql`、`mysqld.cnf`/`my.cnf`、`systemctl is-active mysql|mariadb`、`mysql --version`）；返回 installed/active/version/port/socket/dataDir/sudoAvailable/canConnect/connectError/databases 与主机名、磁盘占用 |
| 连接模式 | **本机模式（local，默认）**：SSH 到目标主机后通过 `sudo -n -u postgres -- psql`（peer/socket）或 `sudo -n mysql`（root auth_socket）免密操作；**自定义模式（custom）**：`POST /sessions` 校验连通性后生成随机 `sessionId`（30 分钟 TTL，仅内存存储），后续请求携带 `sid`，适用于远程/容器/非默认端口实例（包括测试用的 `postgres:16` 容器） |
| 数据库 | 列表（大小/编码/所有者/系统库标记/表数量）、新建（编码/所有者/排序规则）、删除（需 `confirm:true`，禁止系统库） |
| 用户 | 列表（管理员/可登录/已设密码/系统用户标记）、新建（`all`/`readonly`/`custom` 权限 + 指定数据库 + MySQL 主机 `%`/`localhost`）、修改密码、删除（需 `confirm:true`，禁止系统用户与当前连接用户） |
| 表 | 表/视图/物化视图/序列列表（行数估算、大小、注释、列数）；结构（列/类型/可空/默认值/主键/唯一/自增/备注、索引、外键、DDL）；数据（分页、点表头排序、字符串列 LIKE 搜索、NULL 灰色显示、长文本 512 字符截断、复制当前页 JSON） |
| SQL 控制台 | 数据库选择、只读模式开关（默认开启）、等宽 textarea、`Ctrl+Enter` 执行、写操作确认框（SQL 预览）、结果表格（NULL/截断提示/耗时/影响行数/command tag）、错误面板（中文摘要 + 引擎原始输出 details）、本会话最近 20 条查询历史 |
| 备份/恢复 | 备份到 `/var/backups/nebula-db/`（目录 0700、文件 0600、`nebula-db-<db>-<YYYYMMDD-HHMMSS>.sql[.gz]`）、列表、下载（流式 `Content-Disposition: attachment`）、恢复（`confirm:true`，恢复到现有数据库）、删除 |
| 加分项 | 收藏查询 `GET/POST/DELETE /saved-queries`（`<DataDir>/dbmgr.json`，0600 原子写）；`GET /slow-queries`（PG：`pg_stat_statements` 可用时启用，否则降级 `pg_stat_activity` + `pg_stat_database`；MySQL：`performance_schema` digest + `PROCESSLIST`，无权限降级）；`DELETE /sessions/{sid}` 销毁会话 |
| 审计 | 所有 SQL 为 `deps.Audit("command", "SQL(<engine>/<db>): <脱敏摘要>", hostID, hostName, meta)`；管理操作（建/删库、建/改密/删用户、备份/恢复/删除备份、建立自定义连接）为 `type:"plugin"`，消息以 `数据库管理:` 开头；密码绝不进入审计、响应或磁盘 |

## 2. 连接模式与密码安全处理

### 本机模式（local）
- PostgreSQL：`sudo -n -u postgres -- env PGOPTIONS=... psql -X ... -f -`（本地 socket / peer 认证，无需密码）。需要 SSH 用户具备免密 sudo（`sudo -n true`）且本机存在 `postgres` 系统用户。
- MySQL/MariaDB：`sudo -n mysql ...`（Debian/Ubuntu 默认 root 使用 `auth_socket` 插件；root SSH 用户则直接 `mysql`）。
- 无 sudo / 无 postgres 用户 / 未装客户端 / 服务未启动时返回清晰中文错误（如「需要免密 sudo 权限（sudo -n）…」「未检测到 MySQL/MariaDB 服务（mysql 客户端）…」）。

### 自定义模式（custom）
- `POST /sessions {hostId, engine, mode:"custom", host, port, user, password, database?}` 在目标主机上通过 SSH 执行一次 `SELECT current_setting('server_version')` / `SELECT VERSION()` 验证连通性；成功后返回随机 `sessionId`（24 字节随机数 hex），有效期 30 分钟。
- 密码仅保存在服务端进程内存的 `SessionStore`（mutex map）中；销毁/过期时原地清零字节并移除引用。**不落盘、不写日志、不写审计、不出现在 API 响应或错误信息中**。
- 密码传递：自定义连接时密码经 **base64 编码后放在 SSH 会话的 stdin 第一行**；远端脚本 `read_pw_b64` 读取并 `base64 -d` 到 `PGPASSWORD` / `MYSQL_PWD` 环境变量，再 `unset` 临时变量。密码不会出现在远程命令行参数中，也不会以明文写入 stdin（stdin 中是 base64）。SQL 同样只通过 stdin 传入（自定义模式为「base64 密码行 + 换行 + SQL」）。
- 会话与主机绑定；请求中的 `hostId`/`engine` 与会话不一致返回 400。`DELETE /sessions/{sid}` 销毁会话；过期/不存在返回 400「连接会话不存在或已过期，请重新配置连接」。
- 面板中的连接配置保存在浏览器内存状态（切换主机/刷新后需重新配置），密码不会保存到 localStorage 等服务端以外的位置。

### 凭据与转义规则
- 标识符（数据库名/表名/Schema/列名/排序字段）：`^[A-Za-z0-9_][A-Za-z0-9_$-]{0,62}$`；PostgreSQL 新建库名更严格：`^[a-z_][a-z0-9_]{0,62}$`；MySQL 允许 `^[A-Za-z0-9_$-]{1,64}$`。
- 用户名：`^[A-Za-z_][A-Za-z0-9_-]{0,62}$`；密码：长度 8–256，拒绝 NUL/换行/回车/反斜杠/控制字符。
- SQL 引用：PostgreSQL 标识符 `"` → `""`，字符串 `'` → `''`；MySQL 标识符 `` ` `` → ``` `` ```，字符串 `\` → `\\`、`'` → `''`。Shell 参数统一单引号转义（`ShellQuote`）。
- 备份文件名严格校验：`^nebula-db-[A-Za-z0-9_$-]+-[0-9]{8}-[0-9]{6}(-[0-9]+)?\.sql(\.gz)?$`，拒绝 `/`、`..`，服务端始终拼接 `/var/backups/nebula-db/<file>`。

## 3. 只读保护与禁止的高危语句

SQL 控制台默认 `readonly: true`（后端字段 `readonly` 缺省为 `true`，UI 开关默认开启）。

- **只读模式关键字校验**：先剥离字符串字面量、双引号/反引号标识符、`$tag$...$tag$`、`--`/`#`/`/* */` 注释（引号内关键字不会被误判），再检查：
  - 首个关键字必须是 `SELECT / WITH / EXPLAIN / SHOW / DESCRIBE / DESC / VALUES / TABLE`；
  - 语句体中不得出现 `INSERT / UPDATE / DELETE / DROP / ALTER / CREATE / TRUNCATE / GRANT / REVOKE / COPY / CALL / DO / SET / LOCK / MERGE / VACUUM / ANALYZE / REINDEX / CLUSTER / REFRESH / COMMENT / LOAD / REPLACE / RENAME / IMPORT / ...` 等写关键字（`WITH ... DELETE`、`EXPLAIN ANALYZE INSERT` 也会被拒绝）。
  - 违反时返回 400「只读模式仅允许查询语句…」。
- **引擎层兜底**：
  - PostgreSQL：通过 `PGOPTIONS='-c default_transaction_read_only=on'` 强制会话只读，即使绕过关键字校验也会被引擎拒绝；
  - MySQL：只读请求包裹 `SET SESSION max_execution_time=...; START TRANSACTION READ ONLY; <sql>; ROLLBACK;`（DML 被引擎拒绝），DDL 由关键字校验拦截（MySQL 的 DDL 会隐式提交并绕过只读事务）。
- **单语句限制**：检测字符串/引用标识符/注释之外的分号；允许末尾分号后仅空白或注释，出现第二条语句返回 400「一次仅支持执行一条 SQL 语句」（只读与非只读模式均适用）。
- **始终禁止（无论只读/读写）** 返回 400「出于安全原因被禁止：…」：
  - 所有 psql/mysql 客户端元命令（以 `\` 开头的行，如 `\!`、`\copy`、`\i`、`\o`、`\.`）；
  - MySQL 客户端命令 `system`、`source`、`tee`、`pager`、`shell`、`connect`、`edit`；
  - PostgreSQL：`COPY ... PROGRAM`（可执行系统命令）；高危函数 `lo_import`、`lo_export`、`pg_read_file`、`pg_read_binary_file`、`pg_write_file`、`pg_write_binary_file`、`pg_ls_dir`、`pg_stat_file`、`pg_rotate_logfile`、`dblink`、`dblink_exec`；
  - MySQL：`INTO OUTFILE`、`INTO DUMPFILE`、`LOAD_FILE(...)`、`sys_exec(...)`、`sys_eval(...)`、`LOAD DATA ...`。
- **执行限制**：SQL 长度 ≤ 200KB；`maxRows` 默认 200、上限 1000（超出截断并返回 `truncated: true`）；`timeoutSec` 默认 10、上限 60。PostgreSQL 通过 `-c statement_timeout=<ms>`，MySQL 通过 `SET SESSION max_execution_time=<ms>`，并在 SSH 命令层超时兜底（超时返回 400 中文「SQL 执行超时（超过 N 秒）」）。
- **写操作**：非只读模式允许 DDL/DML；UI 在检测到非查询语句时弹出 `db-write-confirm-dialog`（展示 SQL 预览）需用户确认；后端不要求额外 confirm 字段，但全部写入审计。
- **审计脱敏**：审计消息中的 SQL 截断为 120 字符，并将 `PASSWORD '...'` / `IDENTIFIED BY '...'` 后的字面量替换为 `***`；密码修改/创建用户操作本身通过专用接口完成，SQL 和控制台均不返回密码。

## 4. API 列表（`/api/plugins/database-manager/api`）

所有查询参数需带 `hostId` 与 `engine`（`postgresql` | `mysql` | `mariadb`）；自定义连接额外带 `sid`（POST 请求也可放在 JSON 体 `sid` 字段，`mode:"custom"` 时无 `sid` 返回 400）。POST 体通用字段 `{hostId, engine, sid?, mode?}`。

| 方法 & 路径 | 说明 |
| --- | --- |
| `GET /` | 插件 API 自描述 |
| `GET /status?hostId=&sid?` | 引擎检测与服务器信息；带 `sid` 时把对应引擎覆写为 custom 模式（`installed/active/canConnect=true`、`mode:"custom"`、`customHost/customPort/customUser`、`serverVersion`、`databases` 计数） |
| `POST /sessions` | `{hostId, engine, mode:"custom", host, port, user, password, database?}` → `{ok, sessionId, engine, host, port, user, database?, serverVersion, expiresAt, session}`；连接失败 400 中文 |
| `DELETE /sessions/{sid}` | 销毁会话（404 不存在/已过期） |
| `GET /databases` | `{engine, databases:[{name, owner?, encoding?, collation?, sizeBytes, sizeHuman, tables?, description?, isSystem}]}` |
| `POST /databases/create` | `{name, encoding?, owner?, collate?}` → `{ok, name, engine}`；已存在 409；非法名 400 |
| `POST /databases/drop` | `{name, confirm:true}` → 缺 confirm 400；系统库（pg：postgres/template0/template1；mysql：mysql/information_schema/performance_schema/sys）400；不存在 404 |
| `GET /users` | `{engine, users:[{name, host?, isAdmin, canLogin, passwordSet, privilegesCount, canCreateDb?, system}]}` |
| `POST /users/create` | `{username, password, privileges?: "all"|"readonly"|"custom", database?, host? (mysql), grantAll?}` → `{ok, username, engine, privileges, database, host?}`；已存在 409；弱密码/非法名 400 |
| `POST /users/password` | `{username, password, host?}` → `{ok, username}`；禁止改系统用户密码 400 |
| `POST /users/drop` | `{username, host?, confirm:true}` → 禁止系统用户 / 当前连接用户 400；不存在 404 |
| `GET /tables?database=` | `{engine, database, tables:[{schema, name, type: table|view|materialized_view|sequence|foreign_table, rows, sizeBytes, sizeHuman, comment?, columns?}]}` |
| `GET /table/schema?database=&table=&schema?` | `{engine, database, schema, table, type?, columns:[{name, type, nullable, defaultValue?, primaryKey, unique, comment?, maxLength?, autoIncrement}], indexes:[{name, columns, unique, primary, type?, definition?}], foreignKeys:[{name, columns, refSchema?, refTable, refColumns, onDelete?}], ddl, ddlGenerated?}`；不存在 404 |
| `GET /table/data?database=&table=&schema?=&page=1&pageSize=50&orderBy?=&orderDir?=&search?=` | `{columns, columnTypes, rows: [[string|null]], total, page, pageSize, totalPages, orderBy?, orderDir, search?}`；`orderBy` 必须为已知列名（否则 400）；`search` 仅对字符串类列做 LIKE 安全转义；`orderDir` 仅 asc/desc；单元格超 512 字符截断加 `…`；默认按主键排序 |
| `POST /query` | `{database, sql, readonly?: true, maxRows?: 200, timeoutSec?: 10}` → `{ok, columns, rows, rowCount, affectedRows?, durationMs, truncated, message?, readonly, engine, database}`；校验失败 400 `{error, details?}` |
| `GET /saved-queries?hostId=&engine=` / `POST /saved-queries` / `DELETE /saved-queries/{id}` | 收藏查询（`{name, engine, sql, hostId?, database?}`），持久化 `<DataDir>/dbmgr.json`（0600） |
| `GET /slow-queries?engine=&database?=&limit=20` | `{engine, source, available, slowQueries:[{query, calls, totalMs, meanMs, rows}], activity:[{pid, user, database, state, duration, waitEvent?, query}], databaseStats:[...], note?}` |
| `POST /backup` | `{database, compress?: true}` → `{ok, file, database, sizeBytes, sizeHuman, durationMs}` |
| `GET /backups?engine=&database?=` | `{engine, backups:[{file, database, sizeBytes, sizeHuman, mtime, createdAt, compressed}]}` |
| `GET /backup/download?hostId=&engine=&sid?=&file=` | 流式下载（`Content-Disposition: attachment`、`Content-Type: application/gzip` 或 `application/sql`、`Content-Length`）；非法文件名 400，不存在 404 |
| `POST /restore` | `{database, file, confirm:true}` → 缺 confirm 400；非法文件名 400；不存在 404；失败 400 中文 + details；成功 `{ok, file, database, durationMs}` |
| `POST /backup/delete` | `{file}` → `{ok, file}`；非法名 400；不存在 404 |

错误格式：`{ "error": "中文摘要", "details": "引擎原始 stderr（可选）" }`；状态码 400（参数/校验/引擎执行失败）、404（对象不存在）、409（已存在）、502（SSH/解析异常）。

### 备份实现说明
- 备份目录 `/var/backups/nebula-db/` 由 `sudo install -d -m 0700 -o <ssh用户>` 创建，文件 `umask 077` 写入并 `chmod 600`；先写入 `/tmp/nebula-db-backup.XXXXXX` 临时文件（失败时保留 stderr 供错误摘要），成功后 gzip 或直接复制到备份目录并删除临时文件。
- PostgreSQL：`pg_dump --clean --if-exists --inserts --no-owner --no-privileges`（自动选择本机已安装的最高版本 `pg_dump` 以匹配服务端版本）；恢复：解压到临时文件后 `psql -X -q -v ON_ERROR_STOP=1 --dbname=<db> < tmp`，恢复到现有数据库（`--clean --if-exists` 会先 DROP 同名对象再重建）。
- MySQL：`mysqldump --single-transaction --routines --triggers --no-tablespaces --default-character-set=utf8mb4 <db>`；恢复：`mysql --default-character-set=utf8mb4 --database=<db> < tmp`。
- 建议数据库名与备份目录不包含跨引擎歧义；恢复时不校验备份文件的引擎来源（文件名不携带引擎信息，列表接口按数据库名过滤）。

## 5. 前端面板与 data-testid 清单

主组件：`components/panels/dbmgr/DatabaseManagerPanel.tsx`；子组件：`types.ts`、`DatabasesTab.tsx`、`QueryTab.tsx`、`UsersTab.tsx`、`BackupsTab.tsx`。

**顶栏 / 引擎 / 连接**
- `db-root`、`db-host-select`（`db-host-select-wrap`、`db-host-option-<hostId>`）、`btn-db-refresh`、`db-last-refreshed`
- `db-engine-postgresql`、`db-engine-mysql`（`data-state=loading|running|ready|stopped|not-installed|custom`）；`db-engine-state-<engine>`
- `btn-db-connection-settings`、`db-conn-dialog`、`select-db-conn-engine`、`select-db-conn-mode`、`input-db-conn-host`、`input-db-conn-port`、`input-db-conn-user`、`input-db-conn-password`、`btn-db-conn-toggle-password`、`input-db-conn-database`、`btn-db-conn-save`、`btn-db-conn-cancel`、`db-conn-error`
- `db-connection-status`（`data-mode=local|custom`）、`btn-db-conn-disconnect`
- `db-loading`、`db-status-error`、`btn-db-status-retry`、`db-status-warning`、`db-no-hosts`
- `db-engine-unavailable`（`data-engine`、`data-reason=not-installed|connect`）、`db-engine-unavailable-title`、`db-engine-unavailable-desc`、`btn-db-unavailable-open-settings`、`btn-db-switch-engine`

**Tabs**：`db-tabs`、`db-tab-databases`、`db-tab-query`、`db-tab-users`、`db-tab-backups`

**数据库 Tab**
- `db-databases-panel`、`db-database-grid`、`db-database-card-<name>`（`data-system`）、`db-system-badge-<name>`、`btn-db-open-db-<name>`、`btn-db-enter-db-<name>`、`btn-db-db-drop-<name>`、`btn-db-databases-refresh`、`btn-db-databases-retry`、`db-databases-loading`、`db-databases-error`、`db-databases-empty`、`db-open-favorite-db`
- 新建库：`btn-db-create-database`、`db-create-db-dialog`、`input-db-name`、`input-db-encoding`、`input-db-collate`、`input-db-owner`、`db-create-db-error`、`btn-db-create-cancel`、`btn-db-create-submit`
- 删除库：`db-drop-db-dialog`、`db-drop-db-error`、`btn-db-drop-cancel`、`btn-db-drop-confirm`
- 表列表：`db-tables-view`、`db-breadcrumb`、`btn-db-breadcrumb-root`、`db-breadcrumb-db`、`input-db-table-filter`、`btn-db-tables-refresh`、`db-tables-list`、`db-tables-loading`、`db-tables-empty`、`db-tables-error`、`db-tables-count`、`db-table-row-<name>`（`data-type`）、`btn-db-table-schema-<name>`、`btn-db-table-data-<name>`
- 表详情：`db-table-detail`、`db-breadcrumb-table`、`btn-db-table-back`、`db-table-tab-schema`、`db-table-tab-data`；结构：`db-schema-panel`、`db-schema-table`、`db-schema-row-<col>`、`db-index-table`、`db-index-row-<name>`、`db-fk-table`、`db-fk-empty`、`db-ddl-section`、`db-ddl-block`、`db-schema-loading`、`db-schema-error`、`btn-db-schema-refresh`；数据：`db-data-panel`、`input-db-data-search`、`btn-db-data-search`、`btn-db-data-search-clear`、`btn-db-data-clear-filter`、`select-db-data-pagesize`（10/25/50/100）、`btn-db-data-refresh`、`btn-db-data-copy`、`db-data-grid`、`db-data-col-<col>`（`data-sort=asc|desc|none`）、`db-data-row-<i>`、`db-cell-null`、`db-cell-value`、`db-data-empty`、`db-data-total`（`共 N 行 · 第 X / Y 页`）、`btn-db-data-prev`、`btn-db-data-next`、`db-data-loading`、`db-data-error`

**SQL 控制台 Tab**
- `db-query-panel`、`select-db-query-database`、`switch-db-readonly`（默认 checked）、`input-db-query-sql`、`btn-db-query-run`（支持 Ctrl+Enter）
- 结果：`db-query-result`、`db-query-message`、`db-query-duration`、`db-query-truncated`、`db-query-result-grid`、`db-query-col-<col>`、`db-query-row-<i>`、`db-query-cell-null`、`db-query-empty`、`db-query-write-result`
- 错误：`db-query-error`、`db-query-error-message`、`db-query-error-details`（可折叠/展开 `<details>` 显示引擎 stderr）
- 历史：`db-query-history`、`db-query-history-item-<i>`、`btn-db-query-history-clear`、`db-query-history-empty`
- 写确认：`db-write-confirm-dialog`、`db-write-confirm-sql`、`btn-db-write-cancel`、`btn-db-write-confirm`

**用户 Tab**
- `db-users-panel`、`btn-db-users-refresh`、`db-users-loading`、`db-users-error`、`db-users-empty`、`db-user-row-<name>`（`data-host`、`data-system`）、`btn-db-user-password-<name>`、`btn-db-user-drop-<name>`
- 新建：`btn-db-create-user`、`db-create-user-dialog`、`input-db-username`、`input-db-user-password`、`btn-db-toggle-password`、`db-password-strength`、`select-db-user-privileges`、`select-db-user-database`、`select-db-user-host`（MySQL）、`db-create-user-error`、`btn-db-create-user-cancel`、`btn-db-create-user-submit`
- 改密：`db-user-password-dialog`、`input-db-new-password`、`db-user-password-error`、`btn-db-user-password-cancel`、`btn-db-user-password-submit`
- 删除：`db-user-drop-dialog`、`db-user-drop-error`、`btn-db-user-drop-cancel`、`btn-db-user-drop-confirm`

**备份 Tab**
- `db-backups-panel`、`btn-db-backups-refresh`、`btn-db-backup-create`（空状态 `btn-db-backup-create-empty`）、`db-backup-last-result`、`db-backups-loading`、`db-backups-error`、`db-backups-empty`
- `db-backup-row-<file>`（`data-database`）、`btn-db-backup-download-<file>`（`<a download>`）、`btn-db-backup-restore-<file>`、`btn-db-backup-delete-<file>`
- 创建：`db-backup-create-dialog`、`select-db-backup-database`、`switch-db-backup-compress`、`db-backup-create-error`、`btn-db-backup-cancel`、`btn-db-backup-submit`
- 恢复：`db-backup-restore-dialog`、`select-db-restore-database`、`db-backup-restore-error`、`btn-db-backup-restore-cancel`、`btn-db-backup-restore-confirm`
- 删除：`db-backup-delete-dialog`、`db-backup-delete-error`、`btn-db-backup-delete-cancel`、`btn-db-backup-delete-confirm`

## 6. 验证结果

### 6.1 Go 单测 `go test ./internal/dbmgr/`
覆盖：库名/标识符/用户名/密码校验、SQL 引用转义（PG `"`/`'`、MySQL 反引号/`'`/`\`、ShellQuote）、只读关键字检查（允许 SELECT/WITH/EXPLAIN/SHOW，拒绝 INSERT/UPDATE/DELETE/DROP/ALTER/TRUNCATE/GRANT/CREATE/COPY/DO/SET 等；引号/注释/$$ 内关键字不误判）、高危语句检查（COPY PROGRAM、`\!`、`\copy`、lo_import/lo_export/pg_read_file/pg_ls_dir/pg_write_file/dblink；MySQL INTO OUTFILE/DUMPFILE/LOAD_FILE/sys_exec/sys_eval/LOAD DATA/system/source）、多语句检测、psql `--csv` 解析器（引号/逗号/嵌入换行/NULL 标记/空字符串）、CSV 分段解析器、MySQL TSV 解析器（`\t` `\n` `\\` 转义、NULL）、MySQL XML 解析器（`xsi:nil`、实体、多结果集/空结果集）、备份文件名校验与数据库名提取、系统库/系统用户判断、SessionStore（创建/随机 id/过期/销毁/密码不进入 Public/不落盘）、MetaStore（0600、原子写、CRUD）、命令构造（SQL 与密码均不出现在命令行、自定义模式密码 base64 经 stdin、只读 PGOPTIONS/MySQL 事务包装、超时参数）、备份/恢复脚本（路径引用、gzip、临时文件、不泄露密码）、RedactSQL/SQLSnippet、错误摘要与辅助函数。**全部 PASS**。

### 6.2 API 端到端 `node scripts/verify-dbmgr.mjs`（端口 3207）
脚本自建并清理专用容器 `nebula-dbtest-pg`（`postgres:16`，127.0.0.1:18110→5432）；**不触碰 `ai-oss-postgres` 与 5432/5433**。本机同时真实测试 PostgreSQL 14（local 模式只读检测）与 MySQL 8.0.46（本机 apt 安装并已启动，详见已知限制）。
结果：**PASS 11 / FAIL 0**：
1. 插件注册（`database-manager` builtin enabled，native 面板 `DatabaseManagerPanel`）
2. `/status`（PG installed/active/port/version、MySQL installed/active、server hostname/disk）、`POST /sessions` 自定义 PG16 连接（错误密码 400 中文、无效 sid 400、缺 hostId 400、带 sid status 覆写 custom）
3. 数据库列表/创建/重复 409/非法名 400（含 `"`、`;`、大写等）
4. 用户创建/列表/重复 409/改密码/弱密码与非法名 400/系统用户改密 400
5. SQL 控制台：CREATE/INSERT(3 行)/只读拒绝（INSERT、DROP、默认 readonly DELETE）/SELECT（列头、中文、NULL、durationMs、maxRows 截断）/WITH/SHOW/错误 SQL（中文 + details）/多语句 400/COPY PROGRAM 400（只读与读写均拒）/`\!` 400/pg_read_file 400/引号内关键字不误判
6. 表：`/tables`（table/view/sequence）、`/table/schema`（列/类型/主键/可空/自增/索引/DDL，不存在 404）、`/table/data`（pageSize=2 分页 2+1、totalPages=2、price desc 首行中文、asc 首行 banana、搜索 apple/中文、非法 orderBy/orderDir/table 400）
7. 备份/恢复：备份文件 0600、目录 0700、大小一致；列表；下载 gzip 可解且含 `CREATE TABLE`/`INSERT INTO`/中文；删数据→恢复→3 行；无 confirm 400；非法文件名 400；不存在 404；未压缩备份与删除备份；非法删除文件名 400
8. 删除库/用户：confirm 校验、系统库 `postgres`/`template1` 400、系统用户 `postgres` 400、删除成功、重复删除 404
9. 加分项：saved-queries CRUD + `<DataDir>/dbmgr.json` 0600 且不含密码；`/slow-queries` 结构（PG source=`pg_stat_activity`）；会话销毁 200 / 重复销毁 404 / 销毁后使用 400
10. 本机 MySQL 8 真实路径：建库/建用户/重复 409/改密/只读拒绝/INSERT/中文+NULL+tab 转义/INTO OUTFILE 400/错误 SQL 含 1146/多语句 400/表结构+DDL/分页排序搜索/备份内容含 INSERT/删除→恢复 3 行/慢查询 source=`performance_schema`/删备份/删用户/删库/系统库保护
11. 审计：68 条（SQL=33、管理=33），SQL 审计 type=`command` 且 meta 含 engine/database/readonly；无 `TestPass#123`/`NewPass#456`/`NebulaTest#2026`/`MyTestPass#2026` 明文

### 6.3 UI 真实浏览器 `node scripts/verify-dbmgr-ui.mjs`（端口 3417）
脚本自建/清理 `nebula-dbtest-pg` 容器；结果：**PASS 12 / FAIL 0**，console error 0 / pageerror 0 / 非预期失败请求 0：
1. 导航 `nav-plugin-database-manager` → 连接设置对话框填写自定义 PG 连接 → 数据库列表（postgres 系统库/删除禁用）→ `01-db-overview.png`
2. 新建数据库对话框 `nebula_ui_db` → 卡片出现 → `02-db-create.png`
3. 造数（items 表/视图/orders 外键表/3 行含中文与 NULL）→ 进入库表列表 → `03-db-tables.png`
4. 表结构视图（orders 外键 CASCADE；items 4 列/NOT NULL/PK/AUTO/索引/DDL）→ `04-table-schema.png`
5. 数据视图（NULL 灰色、price 升/降序、搜索 apple、临时 13 行每页 10 行真实翻页 1→2→1 与按钮禁用态）→ `05-table-data.png`
6. SQL 控制台只读 SELECT 结果表格 + 历史 → `06-sql-console-result.png`
7. 只读模式 INSERT 被拒 + 错误面板/详情 + 行数仍 3 → `07-sql-readonly-error.png`
8. 关闭只读执行 INSERT → 写确认框（SQL 预览）→ 确认 → 影响 1 行（`INSERT 0 1`）→ 行数 3→4 → `08-sql-write-confirm.png`
9. 用户 Tab 新建 `nebula_ui_user`（强度提示/权限/数据库）→ 列表（postgres 管理员/系统/删除禁用）→ `09-users.png`
10. 备份 Tab 创建 gzip 备份 → 列表/结果提示 → 恢复确认框（覆盖警告）→ `10-backups.png`、`10b-backups-restore-confirm.png`
11. 窄屏 390×844：无横向溢出、卡片与连接对话框均在视口内 → `11-mobile.png`

### 6.4 回归
- `go build ./...`、`go vet ./...`、`go test ./internal/...` 全部通过
- `npx tsc --noEmit`、`npm run build:web` 通过
- `node scripts/verify-nginx.mjs --skip-build`：PASS 24 / FAIL 0（nginx 面板无回归）

## 7. 已知限制

- **MySQL 环境**：本机最初未安装 MySQL；测试期间通过 `apt-get install -y mysql-server` 安装了 MySQL 8.0.46（8.0.46-0ubuntu0.22.04.6）并启动，因此 `verify-dbmgr.mjs` 对 MySQL 路径做了真实全链路验证（`/status` 中 `mysql` 现为 `installed=true, active=true`）。若部署环境中未安装 MySQL/MariaDB，`/status` 返回 `installed:false` 与中文 `connectError`「未检测到 MySQL/MariaDB 服务（mysql 客户端）」，前端显示 `db-engine-unavailable`（未检测到 MySQL/MariaDB 服务）并引导切换 PostgreSQL 或配置自定义连接；相关本机调用返回 400 中文错误（该分支由代码与单测覆盖）。MariaDB 按 `mysql` 引擎处理，检测到版本含 MariaDB 时名称显示为 MariaDB。
- **PostgreSQL 客户端版本**：`pg_dump` 要求客户端版本 ≥ 服务端版本。为测试 PG16 容器，本机通过 PGDG 源安装了 `postgresql-client-16`（`/usr/lib/postgresql/16/bin/psql`、`pg_dump`），备份/恢复/查询脚本会自动选择本机已安装的最高版本 psql/pg_dump。若目标主机仅有低版本客户端而服务端版本更高，`pg_dump` 会报版本不匹配（返回中文「备份失败：…」并附原始 stderr）。
- **PostgreSQL 元数据查询走本机默认实例**：local 模式下所有管理查询（`/databases`、`/users`、建/删库、建/删用户）连接本机默认 socket 的 PostgreSQL 集群（`/run/postgresql/.s.PGSQL.5432`）；若目标主机有多个 PG 集群或非 5432 端口，请使用自定义连接并指定 `port`。PostgreSQL 用户列表中 `privilegesCount` 字段目前恒为 0（未统计授权数量），创建时间不可用故省略。
- **DDL 生成**：PostgreSQL 无 `SHOW CREATE TABLE`，结构接口按 `information_schema` 元数据合成 `CREATE TABLE`（标记 `ddlGenerated: true`，不包含注释/权限/触发器/分区等）；MySQL 使用 `SHOW CREATE TABLE` 原文。
- **备份恢复语义**：恢复到现有数据库（不自动建库、不删库）；PostgreSQL 备份包含 `--clean --if-exists`，恢复时会 DROP 同名对象后重建；MySQL 备份默认不带 `CREATE DATABASE`/`USE`，恢复到选定数据库。备份文件名不包含引擎信息，跨引擎恢复未做内容校验（请使用对应引擎恢复）。
- **慢查询**：`pg_stat_statements` 未启用时 PostgreSQL 降级为 `pg_stat_activity` 当前活动 + `pg_stat_database` 统计；MySQL 无 `performance_schema` 权限时降级为 `PROCESSLIST`。`/slow-queries` 仅 API 提供，面板未单独展示（可在后续版本加入）。
- **MySQL 只读/执行细节**：MySQL 的 DDL 在 `START TRANSACTION READ ONLY` 中仍会隐式提交执行，因此只读模式对 MySQL 的 DDL 依赖关键字校验拦截；MySQL 查询结果使用 `mysql --xml` 解析（可区分 NULL 与字符串 `"NULL"`、正确还原制表符/换行），因此 **0 行结果集不返回列名**（`columns: []`，界面显示「查询成功，无返回行」），TSV 解析器作为单元测试覆盖。
- **SQL 控制台**：一次仅允许单条语句（`WITH ... INSERT ... RETURNING` 会按查询解析为 CSV，属于边缘情况）；psql 元命令（`\d` 等）出于安全全部禁止；`COPY` 仅允许非 PROGRAM 的常规形式；不支持在控制台切换连接/数据库之外的会话参数持久化；查询历史仅保存在当前浏览器会话内存（最近 20 条），收藏查询持久化到 `<DataDir>/dbmgr.json`。
- **标识符限制**：为避免 SQL 注入，所有表/列/Schema/库名需匹配 `^[A-Za-z0-9_][A-Za-z0-9_$-]{0,62}$`；包含空格、点号、中文或其他特殊字符的既有对象无法在面板中浏览/操作（控制台 SQL 仍可直接查询）。
- **系统用户保护**：`postgres`、`root`、`pg_*`、`mysql.*`、`debian-sys-maint` 禁止通过面板删除或修改密码；PostgreSQL 删除仍被授权/对象依赖的用户会返回中文提示，需先删库或撤销授权。
- **密码字符限制**：密码拒绝反斜杠、换行、回车、NUL 与控制字符；自定义连接密码可为任意非 NUL ≤1024 字节字符（base64 经 stdin 传递）。会话固定 TTL 30 分钟（不滑动续期）；面板刷新后自定义连接配置不保留（需重新填写）。
- **本机测试容器**：测试仅使用自建临时容器 `nebula-dbtest-pg`（`postgres:16`，127.0.0.1:18110），脚本结束自动删除；未触碰 `ai-oss-postgres`（5433）与本机 5432 服务数据（测试期间本机 PG 曾因 UI 脚本早期失败用例残留 `nebula_ui_db`/`nebula_ui_user`，已手动清理）。

## 8. 截图清单（`docs/screenshots/database/`）

| 文件 | 内容 |
| --- | --- |
| `01-db-overview.png` | 导航进入数据库面板，自定义连接 PostgreSQL 16（127.0.0.1:18110），数据库列表（postgres 系统库） |
| `02-db-create.png` | 新建数据库对话框（名称/编码/排序规则/所有者） |
| `03-db-tables.png` | 数据库 `nebula_ui_db` 表列表（items/cheap_items/orders 及序列，类型/行数/大小徽标） |
| `04-table-schema.png` | items 表结构（4 列/类型/NOT NULL/PK/AUTO/索引/外键/DDL） |
| `05-table-data.png` | items 数据视图（按 price 降序、中文行、NULL 灰色斜体、分页工具栏） |
| `06-sql-console-result.png` | SQL 控制台只读 SELECT 结果表格（4 列 3 行、耗时、历史） |
| `07-sql-readonly-error.png` | 只读模式执行 INSERT 被拒绝的红色错误面板 |
| `08-sql-write-confirm.png` | 关闭只读后的写操作确认框（SQL 预览、警告） |
| `09-users.png` | 用户 Tab（nebula_ui_user 普通用户 + postgres 管理员/系统，按钮禁用态） |
| `10-backups.png` | 备份 Tab（创建备份完成提示、备份文件行含 gzip/大小/时间/操作按钮） |
| `10b-backups-restore-confirm.png` | 恢复备份确认框（覆盖警告、目标数据库选择） |
| `11-mobile.png` | 390×844 窄屏面板（数据库卡片列表，无横向溢出） |
| `report.json` | UI 验证结果报告（PASS/FAIL、截图清单、console/page 错误统计） |
