# 内置插件 `apps-manager` — 应用管理（Node / Java / Go / Python / PHP-FPM 应用托管）

> 通过插件系统（方案 C+A）注册的**内置 native 插件** `apps-manager`：
> - native 导航面板：`AppManagerPanel`（导航 `nav-plugin-apps-manager` / 视图 `view-plugin-apps-manager`，标题「应用管理」）
> - native HTTP API：`/api/plugins/apps-manager/api/*`（宿主插件分发去掉前缀后交给 `internal/apphost` 的 handler）
> - 本地元数据：`<DataDir>/apps-manager.json`（原子写、0600；应用 `id` / 名称 / runtime / 创建时间 / 最近操作 / 配置与 env）
> - 全部远程操作通过 SSH 在目标主机执行（`internal/sshpkg.DefaultPool().Get` + 独立 SSH session runner），需要提权时使用 `sudo -n`，无免密 sudo 时返回中文错误「需要免密 sudo 权限（sudo -n）」。

统一的「应用」抽象：一个应用 = 一个 systemd 服务 `nebula-app-<name>.service`（前缀 `nebula-app-`），unit 位于 `/etc/systemd/system/nebula-app-<name>.service`，环境文件位于 `/etc/nebula-apps/<name>.env`（0600，root:root），默认工作目录 `/opt/nebula-apps/<name>`。对 Node 应用可选 `processManager: "pm2"`（需目标主机已安装 pm2，否则 400 中文提示）。应用状态实时从 `systemctl show` 查询（或 `pm2 jlist`），不落本地元数据。

---

## 1. 文件清单

| 路径 | 说明 |
| --- | --- |
| `internal/apphost/builtin.go` | `init()` 注册插件 manifest（`ID:"apps-manager"`, `Icon:"Boxes"`, 面板 `{ID:"apps-manager", Title:"应用管理", Icon:"Boxes", Type:"native", Entry:"AppManagerPanel", Order:65}`）与 native handler 工厂 `func(deps builtin.Deps) http.Handler` |
| `internal/apphost/types.go` | API 模型（`Runtimes` / `AppInfo` / `AppDetail` / `PortInfo` / `PM2Info` 等）、参数校验（名称 `^[a-z0-9][a-z0-9-]{1,30}$`、启动命令禁换行/NUL、env key 正则与值禁换行/NUL、cwd 绝对路径且禁 `..`/空白/shell 元字符、端口 1–65535、内存限制、runtime/user 枚举、files 相对路径）与 env 输入解析（对象 `{K:V}` 或数组 `[{key,value}]`） |
| `internal/apphost/unit.go` | systemd unit 生成（`BuildUnit`：`Environment="PATH=..."`、`EnvironmentFile=`、`ExecStart=/bin/sh -c 'exec ...'`、`Restart=always/3`、`MemoryMax=<N>M`）、systemd ExecStart 安全转义（单引号包裹 + `'`→`'\''`、`\`→`\\`、`%`→`%%`、`$`→`$$`，实测验证 systemd 249 语义）、EnvironmentFile 序列化/解析（双引号值，`\`/`"` 转义）、unit 内容解析（孤儿 unit 字段回填）、`BuildServicePath`（把探测到的 node/nvm、python、java、go bin 目录并入 PATH） |
| `internal/apphost/meta.go` | `<DataDir>/apps-manager.json` 本地元数据存储（`MetaStore`，`sync.Mutex` + 临时文件 rename 原子写 + 0600，按 `hostId → name` 分层） |
| `internal/apphost/scripts.go` | 远程 shell 脚本生成：运行时探测、应用列表（`list-unit-files 'nebula-app-*.service'` + `list-units` + `systemctl show` 批量属性 + 可选 `pm2 jlist`）、详情（unit/env base64、journal、`du -sh`）、创建（含启动健康检查与失败回滚）、pm2 创建、action、更新（备份 + 校验 + 自动回滚）、删除、日志、端口（`ss -ltnp` + `/proc/<pid>/cgroup`） |
| `internal/apphost/ops.go` | 业务逻辑：`ProbeRuntimes` / `ListApps` / `GetAppDetail` / `CreateApp` / `UpdateApp` / `AppAction` / `DeleteApp` / `GetAppLogs` / `ListPorts`；`Runner` 接口 + `sshRunner`（独立 session，支持 stdin）；`OpError{Status, Msg, Details, Extra}`；`parseSystemdShow` / `parseSSLine` / `parsePortsOutput` / `parseCgroupMap` / `parsePM2List` |
| `internal/apphost/handler.go` | HTTP handler（`net/http.ServeMux`，Go 1.22 方法+路径模式）；`GET /runtimes` `/apps` `/apps/detail` `/apps/logs` `/ports`，`POST /apps/create` `/apps/action` `/apps/update` `/apps/delete`，`DELETE /apps?hostId=&name=`；统一 `{error:"中文"}`，校验失败附 `details` / `output` / `rolledBack` / `conflict` |
| `internal/apphost/apphost_test.go` | Go 单测：参数校验、unit 生成与 ExecStart 转义（单引号/空格/`$`/`%`/`\`）、env 文件序列化/解析、systemd show 解析、`ss -ltnp` 解析、cgroup 映射、pm2 jlist 解析、元数据原子写 0600、fake runner 下的创建/启动失败回滚/更新/回滚/删除安全限制/审计等 |
| `internal/api/apphost_builtin.go` | 唯一一行 blank import `_ "github.com/nebula-console/nebula/internal/apphost"`，让插件包 `init()` 被链接（未修改 `internal/api/server.go`） |
| `components/panels/apphost/types.ts` | 前端类型、`apphostApi` fetch 封装（保留 `details`/`output`/`rolledBack`/`conflict`）、运行时配色/占位命令/版本格式化、`formatBytes`/`formatUptime`/`isSafeDeleteDir`/`statusTone` |
| `components/panels/apphost/AppManagerPanel.tsx` | 面板主组件（命名 + default 导出 `AppManagerPanel`）：顶栏（Boxes 图标、标题「应用管理」、说明、主机搜索 ComboBox、刷新、新建）、运行时 chips 状态条、Tabs（应用 / 端口与进程）、应用卡片网格（卡片 `app-card-<name>`）、空状态 / 加载 / 错误态、启用开关、图标操作按钮（tooltip） |
| `components/panels/apphost/AppDialog.tsx` | 新建/编辑应用对话框（`app-dialog`）：运行时选择卡片（未安装置灰）、名称/显示名、工作目录（自动推导 + 自动创建目录 Switch）、启动命令 textarea（按运行时占位）、端口、运行用户、内存限制、自动重启 Switch、进程管理器（仅 Node，systemd/pm2）、环境变量编辑器（增删行 + 值显示/隐藏眼睛）、错误面板（可展开日志详情 + 已回滚提示） |
| `components/panels/apphost/AppLogsDialog.tsx` | 详情/日志对话框（`app-logs-dialog`）：状态徽标与指标、启动/停止/重启/刷新、自动滚动 Switch、行数选择（100/200/500）、复制日志、等宽深色日志查看器、systemd unit 文件内容折叠只读查看 + 目录占用 |
| `components/panels/apphost/AppDeleteDialog.tsx` | 删除确认框（`app-delete-dialog`）：应用目录/服务单元摘要、「同时删除应用目录」复选框（仅 cwd 在 `/opt/nebula-apps/` 下可勾选，否则禁用并提示）、确认删除 |
| `components/panels/apphost/PortsTab.tsx` | 「端口与进程」Tab（`apps-ports-tab`）：监听端口表（地址、端口、进程、PID、关联应用/unit）、搜索、仅托管应用筛选、刷新、关联应用按钮打开日志对话框 |
| `components/plugins/nativePanels.tsx` | **共享文件最小追加**：在 `NATIVE_PANELS` 中追加 `AppManagerPanel: lazyNative(...)` 一项 |
| `scripts/verify-apphost.mjs` | 后端真实端到端验证（真实 SSH + 真实 systemd + curl），端口 3204 |
| `scripts/verify-apphost-ui.mjs` | Playwright 真实浏览器 UI 验收 + 截图，端口 3414 |
| `docs/screenshots/apps/*.png` + `report.json` | UI 验收截图（11 张）与结果报告 |
| `docs/GO-apps.md` | 本文档 |

**未修改**：`internal/nginx/**`、`internal/plugins/**`、`internal/api/server.go`、`components/layout/ConsoleShell.tsx`、`package.json` 等其它 worker 文件。

---

## 2. 插件清单与贡献（`internal/apphost/builtin.go`）

```go
builtin.Register(builtin.Definition{
    ID: "apps-manager", Name: "应用管理", Version: "1.0.0", Category: "ops",
    Icon: "Boxes", Color: "#38bdf8",
    Permissions: []string{"hosts:read", "api:proxy", "notifications"},
    Backend: &builtin.Backend{Mode: "native"},
    Contributes: builtin.Contributes{
        Panels: []builtin.Panel{{ID: "apps-manager", Title: "应用管理", Icon: "Boxes", Type: "native", Entry: "AppManagerPanel", Order: 65}},
    },
})
builtin.RegisterNative("apps-manager", func(deps builtin.Deps) http.Handler { return NewHandler(deps) })
```

- 面板注册即被宿主默认启用并加入主导航：`nav-plugin-apps-manager` / `view-plugin-apps-manager`；`ConsoleShell` 通过 `PluginPanelHost` 渲染 `NATIVE_PANELS.AppManagerPanel`。
- `NewHandler(deps)` 从 `builtin.Deps` 获取 `HostCreds`（返回已解密的 `*models.HostRecord`）、`Audit` 与 `DataDir`；handler 工厂由 `builtin.SetDeps` 在 API 层启动时解析并缓存。
- 元数据存储在 `<DataDir>/apps-manager.json`，handler 按需懒加载（单进程内复用同一 `MetaStore`）。

---

## 3. 后端 API（相对路径 = `/api/plugins/apps-manager/api` + 路径）

所有响应带 `Cache-Control: no-store` 与 `X-Content-Type-Options: nosniff`。错误统一 `{"error":"中文"}`；校验/启动失败附 `details`（日志）与 `rolledBack:true`；端口冲突附 `conflict:true, port`；操作失败附 `output`。

| 方法 | 路径 | 请求 | 成功响应 |
| --- | --- | --- | --- |
| GET | `/runtimes?hostId=` | — | `Runtimes`：`{hostId, sudo:"root"\|"passwordless"\|"none", systemd:{installed,version,state}, node:{installed,version,path,realPath,binDir}, npm, pm2, java, go, python3, pip, php:{installed,version,path,fpmInstalled,fpmPath,fpmService,fpmSock,fpmState}, pathDirs, user, checkedAt}` |
| GET | `/apps?hostId=` | — | `{hostId, apps: AppInfo[]}`（按 `name` 排序；合并 systemd 单元 + pm2 应用 + 本地元数据） |
| GET | `/apps/detail?hostId=&name=` | — | `AppInfo` 字段 + `unitContent, env, envFileContent, recentLogs: string[], diskUsage?, unitExists`；不存在 `404` |
| POST | `/apps/create` | `{hostId, name, displayName?, runtime:"node"\|"java"\|"go"\|"python"\|"php-fpm"\|"custom", cwd?, createDir?:true, startCommand, scriptPath?, port?, env?: {K:V}\|[ {key,value} ], user?:"ubuntu"\|"root", args?: string[], memoryLimitMb?, autoRestart?:true, processManager?:"systemd"\|"pm2", files?: [{path, content}], start?:true, enable?:true}` | `{ok:true, app: AppInfo, logs: string[]}`；失败 `400 {error:"应用启动失败", details, rolledBack:true}`（已回滚）；重复名称/unit 已存在 `409`；运行时未安装 / pm2 未安装 / 端口占用 / 参数非法 `400` |
| POST | `/apps/action` | `{hostId, name, action:"start"\|"stop"\|"restart"\|"reload"\|"enable"\|"disable"}` | `{ok:true, app: AppInfo, output}`；失败 `400 {error:"<动作>失败…", output}`；不存在 `404` |
| POST | `/apps/update` | `{hostId, name, displayName?, startCommand?, scriptPath?, port?, env?, user?, memoryLimitMb?, cwd?, autoRestart?}` | `{ok:true, app, logs, envBackup, unitBackup, rolledBack:false}`；失败 `400 {error:"应用更新失败，已回滚到旧版本", details, rolledBack:true, oldState}`；不存在 `404` |
| POST | `/apps/delete` | `{hostId, name, deleteFiles?, forceFiles?}` | `{ok:true, deleted, filesDeleted, unitRemoved}`；目录不在 `/opt/nebula-apps/` 且 `deleteFiles:true` 无 `forceFiles` → `400 拒绝删除应用目录`；不存在 `404` |
| DELETE | `/apps?hostId=&name=&deleteFiles=&forceFiles=` | — | 同 `POST /apps/delete` |
| GET | `/apps/logs?hostId=&name=&lines=200` | `lines` 默认 200，上限 1000（自动截断） | `{lines: string[], unit:"nebula-app-<name>.service"}`（`journalctl -u … -n N --no-pager -o short-iso`）；不存在 `404` |
| GET | `/ports?hostId=` | — | `{hostId, ports: [{addr, port, pid?, process?, unit?, app?, managed?}], checkedAt}`（`ss -ltnp` + `/proc/<pid>/cgroup` 映射） |
| GET | `/` | — | 插件 API 索引 |
| 其它 | 未知路径 | — | `404 {error:"接口不存在：…"}` |

### AppInfo 字段

`{ id: "app_<8hex>"（本地元数据 id；孤儿 unit 为 nebula-app-<name>.service）, name, displayName, runtime, cwd, startCommand, port?, env: {K:V}, user, status: "active"|"inactive"|"failed"|"activating"|"deactivating"|"reloading", subState?, enabled, memoryBytes?, cpuPercent?, mainPID?, uptimeSeconds?, uptime?, restarts, exitStatus?, startedAt? (ActiveEnterTimestamp), unitPath, unitName, processManager: "systemd"|"pm2", pm2?, memoryLimitMb?, autoRestart, createdAt?, updatedAt?, lastAction?, lastActionAt?, managed }`。

- `enabled` 来自 `UnitFileState` 以 `enabled` 开头；`memoryBytes` 来自 `MemoryCurrent`（`[not set]` / uint64 哨兵值归零）；`uptime` = `/proc/uptime − ActiveEnterTimestampMonotonic/1e6`；`cpuPercent` = `CPUUsageNSec / (uptime × 1e9) × 100`（自启动以来平均 CPU%，非瞬时值）；`restarts` 来自 `NRestarts`。
- `env` 在列表接口中来自本地元数据；`/apps/detail` 返回从远端 `/etc/nebula-apps/<name>.env` 解析的当前值（二者在通过本服务创建/更新时保持一致）。**说明**：env 值以 0600 权限保存在本地元数据并以明文返回本管理界面，便于编辑；该界面仅管理员可见，请勿在共享主机上存储敏感密钥。
- 孤儿 unit（主机上已存在 `nebula-app-*.service` 但无本地元数据）也会出现在列表中（`id` 为 unit 名、`managed:false`、`runtime:"custom"`），可在详情中看到 unit 内容与日志，并可删除/操作；编辑时会从 unit 回填字段并纳入本地管理。

### 运行时探测与 unit 生成

- 探测顺序：`command -v node/npm/pm2/java/go/python3/pip3/php/php-fpm`，Node/Java/Go/Python 额外回退搜索 nvm (`/home/*/.nvm/versions/node/*/bin`, `/root/.nvm/...`)、`/usr/local/go/bin/go`、`/usr/lib/jvm/*/bin/java` 等；同时检测 `systemctl` 及 `sudo -n true` 能力。PHP-FPM 检测 `php*-fpm.service` 单元与 `/run/php/php*-fpm.sock`。
- 创建时按 runtime 校验已安装：node → `node.installed`；java → `java.installed`；go → `go.installed`；python → `python3.installed`；php-fpm → `php.fpmInstalled`；custom 不校验。未安装返回中文 400。
- **PATH**：`Environment="PATH=<node binDir>:<node realpath binDir>:<python binDir>:<java binDir>:<go binDir>:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"`，确保非交互 systemd 环境能找到 nvm 中的 node/npm（同时也覆盖 `/usr/local/bin` 下的符号链接）。
- **ExecStart**：`ExecStart=/bin/sh -c 'exec <startCommand>'`，使用 `SystemdExecWord` 转义：
  - 整个词单引号包裹；内部 `'` → `'\''`；`\` → `\\`；`%` → `%%`；`$` → `$$`（systemd 在单引号内仍会展开 `%` 说明符与 `$VAR`，已用真实 systemd 249 单元验证所有组合：单引号、空格、`$`、`%`、反斜杠、`#`、`;`、`&&` 均原样到达进程）。
  - `/bin/sh -c 'exec …'` 的 `exec` 让 `MainPID` 直接指向应用进程（PID/内存统计准确）。
- **EnvironmentFile**：`/etc/nebula-apps/<name>.env`（0600 root:root），每行 `KEY="value"`，仅转义 `\`→`\\` 与 `"`→`\"`（systemd 在 EnvironmentFile 中不展开变量/说明符，实测 `$`、`%`、`;`、`#`、Tab 原样保留）；即使无 env 也会写空文件，保证 `EnvironmentFile=` 有效。
- **unit 模板**：

```ini
[Unit]
Description=Nebula App: <displayName>
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=<ubuntu|root>
WorkingDirectory=<cwd>
Environment="PATH=..."
EnvironmentFile=/etc/nebula-apps/<name>.env
ExecStart=/bin/sh -c 'exec <startCommand>'
Restart=always          # autoRestart:false 时为 Restart=no
RestartSec=3
MemoryMax=<N>M          # memoryLimitMb>0 时
StandardOutput=journal
StandardError=journal

[Install]
WantedBy=multi-user.target
```

- **启动健康检查**：`daemon-reload` → `systemctl enable --now`（或按 `start`/`enable` 组合 `start` / `enable`）→ 等待 1.2s 后轮询 `ActiveState/SubState` 最多约 1.5s。由于 `Restart=always` 下崩溃进程会进入 `activating/auto-restart` 而非 `failed`，判定规则为：`ActiveState=active` 成功；`failed` / `inactive` / `SubState=auto-restart|start-limit-hit|dead` 视为启动失败。失败时抓取 `journalctl -u … -n 30 --no-pager -o cat`，执行回滚（`stop` → `disable` → 删 unit 与 env → `daemon-reload` → `reset-failed`），返回 `400 {error:"应用启动失败", details, rolledBack:true}`，不保存元数据（保留已创建目录与 files，便于排查或重试）。
- **更新**：先校验新参数与端口冲突（端口变更时）；远端脚本备份旧 env/unit 到 `/etc/nebula-apps/<name>.env.bak-<UTC时间戳>` 与 `/etc/nebula-apps/<name>.unit.bak-<UTC时间戳>`，写入新 env/unit → `daemon-reload` → 检查 `LoadState=loaded` → 若此前为 active 则 `systemctl restart` 并执行同样的健康检查。失败时恢复 unit/env 备份 → `daemon-reload` → `reset-failed` → `start` 旧版本并等待，返回 `400 {error:"应用更新失败，已回滚到旧版本", details, rolledBack:true, oldState}`；本地元数据保持不变。更新为非 active 应用时只重写文件，不启动。
- **删除**：远端脚本 `systemctl disable --now` → `stop` → 删 unit、env、pm2 wrapper、该应用的 `.bak-*` 备份 → `daemon-reload` → `reset-failed`；`deleteFiles:true` 时仅当 cwd 位于 `/opt/nebula-apps/` 子目录（且不含 `..`/空白/元字符）才 `rm -rf -- <cwd>`，否则除非显式 `forceFiles:true` 否则在远端调用前直接返回 400；最后删除本地元数据。
- **端口冲突**：创建/更新（端口变更）前探测 `ss -ltnpH`，端口被监听 → `400 {error:"端口 <P> 已被占用：进程 …（PID …），监听地址 …，请更换端口或先停止占用该端口的服务", conflict:true, port:<P>}`，不写入任何文件。
- **端口与进程**：`ss -ltnpH`（优先 `sudo -n`）解析 `addr/port/pid/process`，再用 `/proc/<pid>/cgroup` 批量映射 systemd 单元；单元以 `nebula-app-` 开头且名称合法时标记 `app` 与 `managed:true`。平台/容器环境无 `ss` 时返回空列表；`ss` 未带 `-p` 时 PID/进程为空。
- **pm2 模式（仅 Node，需目标主机已安装 pm2）**：写入 env 文件（0600，属主为运行用户）与 wrapper `/etc/nebula-apps/<name>.sh`（`set -a; . envfile; set +a; exec <startCommand>`，0755），执行 `pm2 start <wrapper> --name nebula-app-<name> --cwd <cwd> --update-env` + `pm2 save`，等待 1.2s 用 `pm2 jlist` 检查 `status=online`（否则 `pm2 delete` + 清理并返回 400）。列表/详情/日志/操作经由 `pm2 jlist` / `pm2 start|stop|restart|delete` 与 `~/.pm2/logs/` 映射；`enable/disable` 不适用（返回 400，由 `pm2 save` / `pm2 startup` 管理）。**注意**：本机测试环境未安装 pm2，pm2 仅验证了「未安装」提示路径与单测中的 jlist 解析，未做真实 pm2 端到端验证。
- **本地元数据**：`<DataDir>/apps-manager.json`：`{version:1, apps:{<hostId>:{<name>:{id, name, displayName, runtime, cwd, startCommand, port, env, user, memoryLimitMb, autoRestart, processManager, createdAt, updatedAt, lastAction, lastActionAt}}}}`；写入先写临时文件 `chmod 0600` 再 `rename` 原子替换。
- **审计**：所有变更均写 `deps.Audit("plugin", "应用管理: <动作> <name> 成功/失败…", hostID, hostName, meta)`，`meta` 含 `plugin:"apps-manager"`、`name`、`action`/`runtime`/`port`/`rolledBack`/`error` 等；审计失败不影响主流程。

---

## 4. 前端面板 `AppManagerPanel`

- 顶栏：Boxes 图标 + 标题「应用管理」+ `native plugin` 徽标 + 运行统计（`apps-summary`，如 `1/2 运行中`）+ 说明「在远程主机上托管 Node / Java / Go / Python 应用（systemd），启停、日志、环境变量、端口一站管理」+ 主机选择器 `apps-host-select`（搜索组合框，自动选中首个主机）+ 刷新 `btn-apps-refresh` + 新建应用 `btn-app-create`。
- 运行时状态条（`apps-runtime-chips`）：`chip-node` / `chip-java` / `chip-go` / `chip-python` / `chip-php-fpm` / `chip-pm2` / `chip-systemd` / `chip-sudo`（`data-installed="true|false"`；版本精简显示，sudo 显示 `root`/`免密`/`不可用`）。
- Tabs：`apps-tab-apps`（应用）/ `apps-tab-ports`（端口与进程，带监听端口计数）。
- 应用卡片网格（`apps-grid`；`app-card-<name>`，`data-status` / `data-enabled` / `data-runtime` / `data-port`）：
  - 名称 + 显示名 + 运行时徽标（`app-runtime-<name>`：Node 绿 / Java 橙 / Go 青 / Python 蓝 / PHP-FPM 紫 / Custom 灰；pm2 额外粉色 `pm2` 徽标）+ 单元名；
  - 状态徽章 `app-status-<name>`（`data-status` / `data-substate`：运行中绿色脉冲 / 已停止灰 / 失败红 / 启动中黄 / 重启中黄）；
  - 指标：端口 `app-port-<name>`、PID `app-pid-<name>`、内存 `app-memory-<name>`（格式化 MB）、运行时长（`uptime`）、重启次数、运行用户；失败时显示异常退出提示条（含退出码）；
  - 开机自启开关 `switch-app-enabled-<name>`（`systemctl enable/disable`，不停止运行中的进程）；
  - 图标操作按钮组（均带 Tooltip）：启动 `btn-app-start-<name>` / 停止 `btn-app-stop-<name>`（二选一）、重启 `btn-app-restart-<name>`、日志 `btn-app-logs-<name>`、编辑 `btn-app-edit-<name>`、删除 `btn-app-delete-<name>`；操作中显示 spinner 并禁用。
- 新建/编辑对话框 `app-dialog`（`DialogPanel`，最大高 85dvh，主体滚动）：
  - `input-app-name`（slug，创建后只读）、`input-app-display-name`；
  - 运行时卡片 `runtime-card-<runtime>`（`data-selected` / `data-available`；未安装运行时置灰禁用并显示「未安装」；编辑模式仅当前运行时可选）；
  - `input-app-cwd`（输入合法名称后自动推导为 `/opt/nebula-apps/<name>`，手动修改后不再覆盖）+ `switch-app-create-dir`（自动创建目录，创建模式默认开）；
  - `input-app-start-command`（等宽 textarea，占位示例按运行时：`node server.js` / `java -jar app.jar` / `./app` / `python3 app.py`）；
  - `input-app-port`、`select-app-user`（ubuntu/root）、`input-app-memory-limit`（MB，空=不限制）；
  - `switch-app-auto-restart`（Restart=always/3 vs no）、`select-app-process-manager`（仅 Node 显示，systemd/pm2；pm2 未安装时选项禁用并提示）；
  - 环境变量编辑器：行 `input-app-env-key-N` / `input-app-env-val-N`（默认 `type=password`，眼睛按钮 `btn-app-env-toggle-N` 切换显示）、添加 `btn-app-env-add`、删除 `btn-app-env-remove-N`；
  - 底部按钮 `btn-app-cancel` / `btn-app-save`（「创建并启动」/「保存修改」）；
  - 校验错误中文提示（`app-dialog-error`，`role=alert`）；服务端启动/更新失败展示日志详情 `app-dialog-error-details`（`details` 默认展开）与「已自动回滚，旧配置未受影响」提示 `app-dialog-rolled-back`，对话框保持打开可修正重试。
  - 编辑模式预填当前配置与 env 值（通过 `/apps/detail` 的 `env` 返回，值默认隐藏、可点眼睛显示；服务端 `/apps/update` 省略 `env` 时保留原 env）。
- 详情/日志对话框 `app-logs-dialog`：
  - 顶部标题、unit 名、状态徽标 `app-logs-status`（`data-status`）、runtime/端口/PID/内存/运行时长指标；
  - 操作：`btn-logs-stop` / `btn-logs-start`（按状态切换）、`btn-logs-restart`、`btn-logs-refresh`；右侧 `switch-logs-autoscroll`（自动滚动到底部，默认开）、`select-logs-lines`（100/200/500 行）、`btn-logs-copy`（复制日志）；
  - 深色等宽日志查看器 `app-log-viewer`（`journalctl -o short-iso`；加载/错误 `app-logs-error` 态；操作错误条 `app-logs-action-error`）；
  - `btn-toggle-unit-content` 折叠查看只读 unit 文件内容 `app-unit-content` + 目录占用。
- 删除确认框 `app-delete-dialog`：显示应用目录与应用名称、「同时删除应用目录」复选框 `checkbox-app-delete-files`（仅 cwd 以 `/opt/nebula-apps/` 开头时可勾选；否则禁用并在 `app-delete-files-hint` 说明原因）、`btn-app-delete-confirm` / `btn-app-delete-cancel`、错误显示 `app-delete-error`。
- 「端口与进程」Tab `apps-ports-tab`：搜索 `input-ports-search`、仅托管应用筛选 `btn-ports-only-managed`、刷新 `btn-ports-refresh`、摘要 `ports-summary`、错误 `apps-ports-error`；表格列：地址 / 端口 / 进程 / PID / 关联应用与 systemd 单元；行 `port-row-<port>-<addr>`（`data-port` / `data-managed` / `data-app`），托管应用行高亮并显示应用按钮（点击打开该应用日志对话框）与 unit 名；普通进程显示对应 systemd 单元（如 `ssh.service`、`nginx.service`）。
- 状态：主机加载/无主机 `apps-no-hosts`/未选主机/初始加载 `apps-loading`/错误 `apps-error`（带重试）/空状态 `apps-empty`（引导新建，按钮 `btn-app-create-empty` 及运行时示例）；窄屏下顶栏换行、卡片单列、表格横向滚动、对话框自适应。
- 视觉：沿用深色玻璃拟态（`glass-panel` / `glass-subtle` / `glass-strong`），天空蓝 `sky/cyan` + 紫 `violet` 强调，运行时/状态配色语义化。

### 全部 `data-testid` 一览

**面板 / 顶栏**：`apps-root`、`apps-host-select-wrap`、`apps-host-select`、`apps-host-options`、`apps-host-option-<hostId>`、`btn-apps-refresh`、`btn-app-create`、`apps-summary`、`apps-last-refreshed`、`apps-no-hosts`、`apps-loading`、`apps-error`、`apps-empty`、`btn-app-create-empty`、`apps-grid`、`apps-tab-apps-panel`、`apps-tabs`、`apps-tab-apps`、`apps-tab-ports`。

**运行时 chips**：`apps-runtime-chips`、`chip-node`、`chip-java`、`chip-go`、`chip-python`、`chip-php-fpm`、`chip-pm2`、`chip-systemd`、`chip-sudo`。

**应用卡片**：`app-card-<name>`、`app-status-<name>`、`app-runtime-<name>`、`app-port-<name>`、`app-pid-<name>`、`app-memory-<name>`、`switch-app-enabled-<name>`、`btn-app-start-<name>`、`btn-app-stop-<name>`、`btn-app-restart-<name>`、`btn-app-logs-<name>`、`btn-app-edit-<name>`、`btn-app-delete-<name>`。

**新建/编辑对话框**：`app-dialog`、`app-dialog-load-error`、`input-app-name`、`input-app-display-name`、`runtime-card-node`、`runtime-card-java`、`runtime-card-go`、`runtime-card-python`、`runtime-card-php-fpm`、`runtime-card-custom`、`input-app-cwd`、`switch-app-create-dir`、`input-app-start-command`、`input-app-port`、`select-app-user`、`input-app-memory-limit`、`switch-app-auto-restart`、`select-app-process-manager`、`btn-app-env-add`、`app-env-row-<N>`、`input-app-env-key-<N>`、`input-app-env-val-<N>`、`btn-app-env-toggle-<N>`、`btn-app-env-remove-<N>`、`app-dialog-error`、`app-dialog-rolled-back`、`app-dialog-error-details`、`btn-app-cancel`、`btn-app-save`。

**日志对话框**：`app-logs-dialog`、`app-logs-status`、`btn-logs-stop`、`btn-logs-start`、`btn-logs-restart`、`btn-logs-refresh`、`switch-logs-autoscroll`、`select-logs-lines`、`btn-logs-copy`、`app-logs-action-error`、`app-log-viewer`、`app-logs-error`、`btn-toggle-unit-content`、`app-unit-content`。

**删除确认框**：`app-delete-dialog`、`checkbox-app-delete-files`、`app-delete-files-hint`、`app-delete-error`、`btn-app-delete-cancel`、`btn-app-delete-confirm`。

**端口与进程 Tab**：`apps-ports-tab`、`input-ports-search`、`btn-ports-only-managed`、`btn-ports-refresh`、`ports-summary`、`apps-ports-error`、`port-row-<port>-<addr>`。

**宿主框架**：`nav-plugin-apps-manager`、`view-plugin-apps-manager`。

---

## 5. 验证

### Go 单测

`go test ./internal/apphost/` — 全部通过（校验、unit 生成与转义、env 序列化/解析、systemd show 解析、`ss -ltnp` 解析、cgroup 映射、pm2 jlist 解析、元数据原子写 0600、fake runner 创建/启动失败回滚/更新/更新失败回滚/删除安全限制/端口冲突/pm2 未安装/运行时未安装/HTTP handler 与审计等）。

### `node scripts/verify-apphost.mjs`（端口 3204，真实 SSH + systemd + curl）

最新结果：**PASS 22 / FAIL 0**。覆盖：

1. 插件注册（`builtin=true`、默认启用、`native`、面板 `apps-manager`/`AppManagerPanel`/「应用管理」）与基础 400/404；创建 127.0.0.1 测试主机。
2. `/runtimes` 检测到 node `v24.24.0`（nvm 路径）、Python `3.10.12`、Go `go1.27.5`、systemd 249、npm、`sudo=passwordless`、pm2 未安装。
3. 创建 Node 应用 `apphost-node`（`files` 写入 `server.js`、env `APP_MSG=hello`、端口 18097、MemoryMax=128M）→ `active`、`curl http://127.0.0.1:18097/` 返回 `apphost-node-ok:hello`；校验 unit 0644 / env 0600 / 目录属主 ubuntu / 元数据 0600 / PATH / ExecStart；`/apps`、`/apps/detail`（unitContent/env/recentLogs/diskUsage）、`/apps/logs`；`/ports` 映射 `18097 → nebula-app-apphost-node.service / apphost-node` 并含 22；`stop` → inactive 且 curl 失败、`start` → active 恢复、`restart` → active 且 PID 变化；`disable/enable` 开关不影响运行。
4. 创建 Python 应用 `apphost-py`（`files` 写入 `app.py`、数组形式 env、端口 18098）→ `curl` 返回 `apphost-py-ok`；`/apps` 按名称排序。
5. `update` 修改 env `APP_MSG=world` → 自动重启 → curl 返回 `apphost-node-ok:world`，生成 `.env.bak-*` / `.unit.bak-*` 备份；`update` 写入 `node nonexistent.js` → `400 应用更新失败，已回滚到旧版本` + `rolledBack:true` + details，旧 unit 恢复、旧版本仍 active 且 curl 返回 `world`、元数据未被修改；`update` MemoryMax/Restart 生效与恢复。
6. 端口冲突创建 → 400（`conflict:true`，未创建 unit）；重复名称 409；11 项参数校验 400（名称/命令换行或空/env/非法 cwd/端口越界/用户/运行时）；Java 未安装 400 中文；pm2 未安装 400 中文；不存在名称的 detail/logs/action/update/delete 均 404。
7. 启动失败回滚：创建 `node nonexistent-file.js` → `400 应用启动失败` + `rolledBack:true` + details，unit/env 被回滚删除、不在 `/apps` 中。
8. 删除目录安全：`/opt/nebula-apps` 之外的 cwd `deleteFiles:true` → 400 拒绝且目录保留；`forceFiles:true` 删除成功。
9. 审计：`/api/audit` 含 22 条 `type=plugin` 的「应用管理: …」记录（创建/启动/停止/重启/更新成功/更新失败/启动失败/删除等）。
10. `POST /apps/delete`（`deleteFiles:true`）删除两个应用 → unit 文件、env/备份、目录、元数据移除，`/apps` 为空，端口 curl 失败，`/ports` 仍含 22；`DELETE /apps?hostId=&name=` 路由可用。
11. 清理确认：`systemctl list-units 'nebula-app-*'` 与 `list-unit-files` 均为空，`/opt/nebula-apps/apphost-*`、`/etc/nebula-apps/apphost-*` 无残留；测试主机、临时数据目录与进程已清理。

### `node scripts/verify-apphost-ui.mjs`（Playwright，端口 3414）

最新结果：**PASS 9 / FAIL 0**，console error 0 / pageerror 0 / 未预期失败请求 0。流程：`nav-plugin-apps-manager` → 运行时 chips/空状态 → 新建 Node 应用对话框（含 env 行增删/眼睛切换、引号与 `$` 的启动命令、端口 18099、内存 128MB）→ 创建成功（curl `ui-node-ok:hello`）→ 日志对话框（journal 输出、100 行、展开 unit 内容）→ 编辑 env `APP_MSG=world` 保存（curl `ui-node-ok:world`）→ 停止（curl 失败）/开机自启开关/启动恢复 → 端口与进程 Tab（18099 映射 ui-node）→ 窄屏 390×844 → 删除确认框（勾选删除目录）→ 删除后空状态与 unit/目录/env 清理。

截图（`docs/screenshots/apps/`，逐张 Read 检查）：

| 文件 | 内容 |
| --- | --- |
| `01-apps-empty.png` | 空状态：顶栏、运行时 chips、Tabs、引导新建 |
| `02-app-created.png` | 创建成功后的应用卡片（运行中、端口 18099、内存、PID、操作按钮、开机自启开关） |
| `03-app-logs.png` | 日志对话框（journal 输出、行数选择、自动滚动、unit 文件内容展开） |
| `04-app-edit.png` | 编辑保存后的卡片（显示名 v2、新 PID） |
| `04b-app-edit-dialog.png` | 编辑对话框（预填配置、环境变量 APP_MSG=world 显示、端口/内存/进程管理器） |
| `05-app-stopped.png` | 停止后的卡片（0/1 运行中、已停止徽标、指标清空、启动按钮） |
| `06-app-delete.png` | 删除确认框（应用目录、同时删除应用目录已勾选） |
| `06b-app-deleted.png` | 删除后回到空状态 |
| `07-ports.png` | 端口与进程 Tab（18099 → ui-node / nebula-app-ui-node.service 高亮行） |
| `08-mobile.png` | 窄屏 390×844 面板与卡片 |
| `08b-mobile-dialog.png` | 窄屏新建应用对话框 |

### 回归

- `go build ./...`、`go vet ./...`、`go test ./internal/...`、`npx tsc --noEmit`、`npm run build:web`、`node scripts/verify-nginx.mjs` — 见最终提交报告。

---

## 6. 已知限制

1. **pm2 模式未做真实端到端验证**：本机测试环境未安装 pm2，仅验证了「未安装」400 提示与单测中的 `pm2 jlist` 解析；pm2 启动使用 wrapper 脚本（`/etc/nebula-apps/<name>.sh`）+ `pm2 start --update-env` + `pm2 save`，实际 pm2 版本行为可能有差异。pm2 应用不支持 `enable/disable`（开机自启由 `pm2 save`/`pm2 startup` 管理），不支持在线编辑（需删除重建）。
2. **PHP-FPM 未安装于测试主机**：运行时可探测 `php*-fpm.service` 与 socket，`php-fpm` 运行时校验与 unit 生成逻辑与其它运行时一致，但本机未做真实验证；前端运行时选择卡片提供 6 项（Node / Java / Go / Python / PHP-FPM / 自定义），未安装项置灰。
3. **Java 未安装于测试主机**：探测逻辑（`command -v java` 及 `/usr/lib/jvm/*/bin/java` 回退）与「未安装 400 中文」已测，真实 Java 启动未测。
4. **CPU% 为平均值**：`cpuPercent` = 自本次启动累计 CPU 时间 / 运行时长，并非瞬时采样；前端卡片未显示 CPU（仅在 API 中提供）。
5. **启动健康检查**：Type=simple 应用以 1.2s + 轮询约 1.5s 判定 active；若进程启动后超过约 2.7s 才崩溃会被判为成功（之后由 Restart=always 重启）。`stop` 后状态立即反映；健康检查失败判定基于 `ActiveState=active`，极慢初始化的应用（极少见，因 `/bin/sh` 立即 exec）可能被误判失败并回滚。
6. **经典 `reload` 动作**：`/apps/action` 的 `reload` 直接执行 `systemctl reload`，生成的 unit 未定义 `ExecReload`，因此会返回 400 并提示使用重启；API 保留了该动作以兼容自定义/孤儿 unit。
7. **编辑模式可看到 env 明文**：管理界面（本服务管理员）编辑应用时预填并展示 env 值（默认隐藏可点眼睛显示）；env 以 0600 保存在 `<DataDir>/apps-manager.json`，并在 `/apps` 列表返回。请勿在共享主机上存放敏感密钥。
8. **孤儿 unit 与元数据**：主机上已存在但非本服务创建的 `nebula-app-*.service` 会以 `managed:false` 展示，详情可读 unit/env/日志，操作/删除可用；对孤儿 unit 更新时会据 unit 内容回填字段后纳入本地管理。删除孤儿 unit 时若 cwd 无法确定且 `deleteFiles:true` 会拒绝。
9. **端口冲突基于 `ss -ltn` 快照**：存在并发竞争窗口（检查与启动之间端口可能被占用），此时应用启动失败并自动回滚。
10. **cgroup 映射**：仅解析 `/proc/<pid>/cgroup` 首行中的 `*.service` 单元名；容器/用户会话内进程（无 `.service` 后缀）显示为无 unit。
11. **Go 运行时检测**：`runtime:"go"` 创建时校验主机已安装 `go`（按需求「runtime 对应运行时需已安装」），尽管运行编译后的二进制并不强制需要 Go 工具链；`custom` 可用于不依赖工具链的二进制。
12. **启动失败的目录保留**：回滚会删除 unit/env 并停止/禁用服务，但已创建的 cwd 目录及 `files` 写入的文件会保留（不自动 `rm -rf`，避免误删用户数据）；验证脚本与 UI 清理会移除测试目录。
13. **元数据按 hostId 隔离**：同一主机重新添加为新 hostId 时，旧元数据不会自动迁移；孤儿 unit 仍会显示，可重新编辑纳管。
14. **`env` 限制**：单文件最多 128 个变量、值最长 8192 字节、总计 64KB；`files` 最多 32 个、单个 1MB、总计 2MB。
