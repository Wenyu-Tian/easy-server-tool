# 计划任务（cron-manager）— 远程主机 systemd timer 可视化管理

内置 native 插件 `cron-manager`（面板 `{ID:"cron-manager", Title:"计划任务", Icon:"CalendarClock", Type:"native", Entry:"CronManagerPanel", Order: 66}`），
在目标主机上以 **systemd timer + oneshot service** 管理定时任务，同时**只读展示**系统现有 crontab（root `crontab -l`、`/var/spool/cron/crontabs/*` 与 `/etc/cron.d/*`）。

- 每个任务 = `nebula-cron-<name>.service` + `nebula-cron-<name>.timer`，写入 `/etc/systemd/system/`。
- 优点：不修改系统 crontab、不干扰系统原有任务；日志进入 journald；可 `systemctl list-timers`；支持立即执行（`run-now`）。
- 所有远程操作通过 SSH 执行，需要免密 sudo（`sudo -n`），无权限时返回中文提示。
- 本地元数据：`<DataDir>/cron-manager.json`（0600，原子写）。保存 `displayName / description / 原始 cron / onCalendar / 归一化表达式 / command / user / timeoutSec / createdAt / 最近一次 run-now 记录`。调度完全由 systemd `OnCalendar` 驱动，不依赖元数据。

## 调度表达式

- 支持 5 段 Cron：`分 时 日 月 周`，支持 `*`、数字、列表 `,`、范围 `-`、步长 `/`、月份/星期英文缩写（JAN–DEC / SUN–SAT）；星期 `0` 与 `7` 均为周日。
- `cronToOnCalendar(expr) (string, error)` 将 Cron 转换为 systemd `OnCalendar`：
  - `* * * * *` → `*-*-* *:*:00`
  - `*/5 * * * *` → `*-*-* *:00/5:00`
  - `30 3 * * *` → `*-*-* 03:30:00`
  - `30 4 * * 1` → `Mon *-*-* 04:30:00`
  - `30 4 * * 1-5` → `Mon..Fri *-*-* 04:30:00`
  - `0 3 * * 1,3,5` → `Mon,Wed,Fri *-*-* 03:00:00`
  - `0 2 1 * *` → `*-*-01 02:00:00`
  - `0 9-17/2 * * *` → `*-*-* 09..17/2:00:00`
  - 同时限制「日」与「星期」时（cron 为“或”语义，systemd 为“与”语义）返回错误，提示：`复杂表达式请直接填写 systemd OnCalendar（例如 "*-*-* 03:30:00" 或 "Mon..Fri 09:00"）`。
- 也支持直接填写 systemd `OnCalendar`（如 `Mon..Fri 09:00`、`*-*-* 03:30:00`、`daily`、`hourly`、`weekly`、`monthly`）。
- 校验：本地结构检查（非空、长度 ≤ 200、无换行/NUL/%、不以 `-` 开头）+ **目标主机** `systemd-analyze calendar --iterations=1 -- <expr>` 校验，失败返回 400 中文 + `details`（systemd-analyze 原始输出）；成功时解析 `Normalized form` 与 `Next elapse`。
- 人类可读描述：`每天 03:30`、`每 5 分钟`、`每小时整点`、`每周一 04:00`、`每周一至周五 04:30`、`每月 1 日 02:00` 等（前后端一致）。

## Unit 模板

`/etc/systemd/system/nebula-cron-<name>.service`：

```ini
[Unit]
Description=Nebula Cron: <displayName or name>
After=network-online.target

[Service]
Type=oneshot
User=<user>
ExecStart=/bin/sh -c '<escaped command>'
TimeoutStartSec=<timeoutSec>s
StandardOutput=journal
StandardError=journal
```

`/etc/systemd/system/nebula-cron-<name>.timer`：

```ini
[Unit]
Description=Nebula Cron Timer: <name>

[Timer]
OnCalendar=<onCalendar>
Persistent=true
AccuracySec=1s
Unit=nebula-cron-<name>.service

[Install]
WantedBy=timers.target
```

命令转义（`SystemdExecArg`）：先把命令按 POSIX 单引号包裹（`'` → `'\''`），再将参数内所有 `\` 与 `%` 分别翻倍为 `\\`、`%%`，以抵消 systemd 对引号内反斜杠与 `%` specifier 的二次解析；`$`、双引号、`&& ; |` 等 shell 语法在单引号内保持原样交给 `/bin/sh -c`。`Description` 中的 `%` 也转义为 `%%`。已通过真实 systemd oneshot 往返执行验证（单引号、反斜杠、百分号、`$(...)`、中文、管道/分号均与本地 `sh -c` 输出一致）。命令拒绝空值、`\0`、`\r`/`\n`（仅允许单行）与超过 4000 字节。

## 后端 API

前缀：`/api/plugins/cron-manager/api`

| 方法与路径 | 说明 |
| --- | --- |
| `GET /tasks?hostId=` | 返回 `{ hostId, tasks: TaskInfo[], systemCron: { rootCrontab: string[], userCrontabs: [{user, lines}], etcCronD: [{file, lines:[{schedule,user,command,raw}]}] }, cronService: { active, enabled, activeState, enabledState }, systemdTimers }`。单次 SSH 往返批量采集：`systemctl show --timestamp=us -- 'nebula-cron-*.timer' 'nebula-cron-*.service'`、`systemctl list-timers --all --no-legend --output=json 'nebula-cron-*'`、unit 文件内容（base64）与系统 crontab。 |
| `GET /tasks/detail?hostId=&name=` | 返回 `{ task, timerContent, serviceContent, recentLogs: string[], lastRuns: [{ts,result,exitCode?,message?}] }`；`recentLogs` 为 `journalctl -u nebula-cron-<name>.service -n 60 --no-pager -o short-iso`，`lastRuns` 从 journal 解析（`Starting` / `Main process exited, code=exited, status=N` / `Failed with result '...'` / `Failed to start` / `Finished` / `Deactivated successfully`），最多 10 条、按时间倒序。 |
| `POST /tasks/create` | `{hostId, name, displayName?, description?, cronExpr?, onCalendar?, command, user?="root", timeoutSec?=300, enabled?=true, start?=true}`。校验 name/command/user/timeout/schedule；在目标主机 `id -u <user>` 校验用户；`systemd-analyze calendar` 校验；unit 已存在 409；写文件（base64 → 临时文件 → `sudo install -m 644`）→ `daemon-reload` → `systemctl enable --now`（`start=false` 时仅 enable）→ 检查 `is-active` 与 `LoadState=loaded` → 失败自动回滚（disable --now、删文件、daemon-reload、reset-failed）返回 400；成功保存本地元数据，返回 `{ok:true, task, nextRun?}`。 |
| `POST /tasks/update` | `{hostId, name, displayName?, description?, cronExpr?, onCalendar?, command?, user?, timeoutSec?, enabled?}`。未提供字段沿用旧值；`cronExpr` 非空优先（`cronExpr:""` + `onCalendar` 切换到高级模式）。备份旧 unit 为 `*.bak-<ts>` → 写新文件 → `daemon-reload` → 启用并 `systemctl restart timer`；`enabled=false` 时 `systemctl disable --now timer`；校验失败恢复备份并恢复原运行状态，返回 400。 |
| `POST /tasks/action` | `{hostId, name, action}`，`action` ∈ `enable`（`enable --now`）\| `disable`（`disable --now`）\| `start` \| `stop` \| `restart`（均作用于 timer）。`run-now` = 记录 journal cursor → `timeout <timeoutSec+2> systemctl start --wait nebula-cron-<name>.service` → 读取 `--after-cursor` 日志与 `Result / ExecMainStatus`；始终返回 200 `{ok:true, run:{success, exitCode, result, output, durationMs, ts}, result:<同上>}`，失败时 `success:false` 并在 UI 中展示输出；`run-now` 结果写入本地元数据 `lastRunNow` 并审计。 |
| `DELETE /tasks?hostId=&name=`（亦支持 `POST /tasks/delete` `{hostId,name}`） | `systemctl disable --now timer`、`stop service` → 删除 timer/service 及其 `.bak-*` → `daemon-reload` → `reset-failed` → 删除本地元数据。不存在 404。 |
| `GET /tasks/logs?hostId=&name=&lines=200` | `{ hostId, name, lines: string[], runs: [{ts,result,exitCode?,message?}] }`（lines 上限 2000）。 |
| `GET /system-cron?hostId=` | 只读系统任务：`{ crontabs: [{user, lines:[{schedule,command,raw}]}], etcCronD: [{file, lines:[{schedule,user,command,raw}]}], errors? }`；`crontabs` 含 root（`crontab -l -u root`）与其他用户（`/var/spool/cron/crontabs/*`）。不提供写接口。 |
| `GET /` | 插件信息与端点列表。 |

### TaskInfo

`{ name, unit: "nebula-cron-<name>.timer", displayName, description?, schedule: { cron?, onCalendar, normalized?, human? }, command, user, enabled, activeState, status: "active"|"inactive"|"failed", nextRun?, lastRun?: { ts, exitCode?, result? }, serviceState, timeoutSec?, createdAt?, updatedAt? }`

- `status` 取自 timer 的 `ActiveState`（active → `active`，failed → `failed`，其余 `inactive`）。
- `nextRun` 优先取 `systemctl list-timers --output=json` 的 `next`（微秒），否则取 `NextElapseUSecRealtime`；输出 RFC3339 UTC。
- `lastRun` 取 service `ExecMainStartTimestamp` / timer `LastTriggerUSec`，`exitCode` 取 `ExecMainStatus`，`result` 取 `Result`；与本地 `lastRunNow` 合并（时间不早于 systemd 记录时使用本地记录）。`serviceState` 暴露 service 的 `ActiveState`（如失败后为 `failed`）。
- 元数据缺失时（如手工创建的 unit）从 unit 文件解析 `OnCalendar / User / ExecStart / TimeoutStartSec / Description` 回退。

### 校验与错误

- 任务名 `^[a-z0-9][a-z0-9-]{1,40}$`；用户名 `^[a-z_][a-z0-9_-]{0,31}$` 且在目标主机存在（`id -u`）；命令非空、不含 NUL/换行；`timeoutSec` 1–86400；`displayName` ≤ 100 字符单行；`description` ≤ 500 字符。
- 400 中文消息 + 可选 `details`（systemd-analyze / systemctl 输出）；409 重复名称；404 主机或任务不存在；502 SSH 失败；免密 sudo 不可用时 400 中文提示。
- 审计：`deps.Audit("plugin", "计划任务: 创建/更新/立即执行/启用/禁用/启动/停止/重启/删除 ...", hostId, hostName, meta)`（`meta.plugin="cron-manager"`），失败也记录。

## 前端面板 `CronManagerPanel`

位置：`components/panels/cronmgr/`（`CronManagerPanel.tsx`、`CronTaskDialog.tsx`、`CronResultDialogs.tsx`、`schedule.ts`、`types.ts`）；在 `components/plugins/nativePanels.tsx` 追加 `CronManagerPanel` 一项。

- 顶栏：`CalendarClock` 图标 + 说明文案 + 主机搜索组合框 + 刷新 + 新建任务。
- 概览条：任务数、已启用数、运行中 timer 数、异常数（失败时显示）、cron 服务状态徽章（`active · enabled` 等）、系统 timers 数。
- Tabs：任务列表 / 系统现有任务（只读）。
- 任务卡片：显示名 + slug + 状态徽章（运行中绿 / 未运行灰 / 失败红）+ 上次服务失败徽标 + 描述；调度人类可读徽章 + 原始 cron/OnCalendar 徽章 + 转换后 OnCalendar；命令等宽截断（tooltip 完整命令）；运行用户；下次运行相对时间（tooltip 绝对时间）；上次运行结果（成功/失败/超时 + exit code + 相对时间）；启用开关；立即执行（loading + 结果对话框）；编辑；日志；删除（确认框）。
- 新建/编辑对话框（`cron-dialog`）：名称 slug（编辑只读）、显示名称、描述；调度器模式切换（Cron 表达式 / 高级 · OnCalendar）；预设 chips（每分钟 / 每 5 分钟 / 每 15 分钟 / 每小时 / 每天 03:30 / 每周一 04:00 / 每月 1 日 02:00 / 自定义）；5 段 cron 输入 + 实时中文预览与 OnCalendar 预览 + 校验提示；高级模式 OnCalendar 输入 + 预览；命令等宽 textarea；运行用户（root/ubuntu 快捷 + 自定义）；超时秒；创建后立即启用开关；错误区展示中文错误 + systemd-analyze 输出；保存/取消。
- 立即执行结果对话框（`cron-run-dialog`）：运行中 loading、成功/失败、退出码、耗时、systemd Result、本次 journald 输出等宽查看器。
- 日志对话框（`cron-logs-dialog`）：最近运行记录列表（时间/结果徽章/退出码）+ journalctl 输出等宽查看器 + 刷新。
- 系统现有任务（只读）：说明条 + `/etc/cron.d` 按文件分组（调度/用户/命令）+ `root crontab` 原始行 + 其他用户 crontab；空状态提示；无任何写操作按钮。
- 视觉：深色玻璃拟态 + amber（主强调）/ cyan（次强调）；加载/错误/空状态；窄屏 390×844 无横向溢出。

### data-testid 清单

| 区域 | testid |
| --- | --- |
| 根/顶栏 | `cron-root`、`cron-host-select`（外层 `cron-host-select-wrap`、选项 `cron-host-option-<id>`）、`btn-cron-refresh`、`btn-cron-create` |
| 概览 | `cron-overview`、`cron-stat-total`、`cron-stat-enabled`、`cron-stat-active`、`cron-stat-failed`、`cron-service-badge` |
| Tabs | `cron-tab-tasks`、`cron-tab-system` |
| 状态 | `cron-loading`、`cron-error`、`btn-cron-retry`、`cron-no-host`、`cron-empty`、`btn-cron-empty-create`、`cron-tasks-panel`、`cron-task-list` |
| 任务卡片 | `cron-task-card-<name>`、`cron-task-title-<name>`、`badge-cron-status-<name>`、`cron-task-schedule-<name>`、`cron-task-expr-<name>`、`cron-task-command-<name>`、`cron-task-user-<name>`、`cron-task-next-<name>`、`last-run-<name>`、`switch-cron-enabled-<name>`、`btn-cron-run-<name>`、`btn-cron-edit-<name>`、`btn-cron-logs-<name>`、`btn-cron-delete-<name>` |
| 新建/编辑对话框 | `cron-dialog`、`input-cron-name`、`input-cron-display-name`、`input-cron-description`、`cron-mode-cron`、`cron-mode-oncalendar`、`cron-presets`、`btn-cron-preset-<every-minute\|every-5min\|every-15min\|hourly\|daily-0330\|weekly-mon-0400\|monthly-1-0200\|custom>`、`input-cron-expr`、`cron-preview`、`cron-preview-oncalendar`、`input-cron-oncalendar`、`cron-oncalendar-preview`、`input-cron-command`、`input-cron-user`、`btn-cron-user-root`、`btn-cron-user-ubuntu`、`input-cron-timeout`、`switch-cron-form-enabled`、`cron-form-error`、`cron-form-error-details`、`btn-cron-cancel`、`btn-cron-save` |
| 立即执行 | `cron-run-dialog`、`cron-run-loading`、`cron-run-error`、`cron-run-summary`、`cron-run-status`、`cron-run-exit-code`、`cron-run-duration`、`cron-run-output`、`btn-cron-run-close` |
| 日志 | `cron-logs-dialog`、`cron-logs-runs`、`cron-log-run-<i>`、`cron-logs-output`、`btn-cron-logs-refresh`、`btn-cron-logs-close` |
| 删除确认 | `cron-delete-dialog`、`btn-cron-delete-cancel`、`btn-cron-delete-confirm` |
| 系统现有任务 | `cron-system-panel`、`cron-system-etc`、`cron-system-etc-empty`、`cron-system-etc-file-<file>`、`cron-system-roottab`、`cron-system-roottab-empty`、`cron-system-usertabs` |

## 验证

### Go 单测

`go test ./internal/cronmgr/`（`internal/cronmgr/cronmgr_test.go`）覆盖：

- `cronToOnCalendar`：基础/步长/列表/范围/星期映射（0/7=Sun、MON-FRI、5-0）、月份名称、非法输入报错、复杂表达式错误中文提示；并在本机 `systemd-analyze calendar` 可用时对全部生成结果逐一校验通过。
- OnCalendar 本地结构校验、`systemd-analyze` 输出解析（Normalized/Next elapse、UTC 时间解析）。
- `DescribeCron` / `DescribeOnCalendar` 人类可读描述。
- `SystemdExecArg` / `UnescapeSystemdExecArg`（单引号、反斜杠、`%`、`$`、中文、`&&`）及往返一致；service/timer 模板与解析。
- 名称/用户/命令/超时校验；crontab（root、用户、/etc/cron.d、`@daily`、环境变量/注释跳过）解析；journal 运行记录解析（成功/失败/超时/上限 10 条/倒序）。
- 元数据存储（0600、原子写、CreatedAt/lastRunNow 保留、删除、内存模式）。
- Handler 路由与错误映射（缺 hostId 400、未知路径 404、重复名称 409、systemd-analyze 失败 400 带 details、不存在用户 400、复杂 cron 400、SSH 前置校验不触发）；fake Runner 覆盖 create / update（含备份与回滚、disable --now）/ action / run-now（成功/失败/404）/ delete / logs / system-cron 流程与脚本内容断言。

回归：`go build ./...`、`go vet ./...`、`go test ./internal/...`、`npx tsc --noEmit`、`npm run build:web`、`node scripts/verify-nginx.mjs` 全部通过。

### scripts/verify-cronmgr.mjs（端口 3205）

临时 DATA_DIR、`NEBULA_AUTH_DISABLED=1`、127.0.0.1 测试主机；结果：**PASS 27 / FAIL 0**。

1. 插件注册（`builtin=true`、native、默认启用）与贡献面板 `cron-manager/CronManagerPanel/order 66`；缺 hostId 400 / 不存在主机 404。
2. `/tasks` 空列表 + `systemCron`（root crontab、`/etc/cron.d` 解析、`userCrontabs`）与 `cronService`；`/system-cron` 结构正确。
3. 创建 `cron-test-echo`（`* * * * *`，user ubuntu）→ active/enabled/nextRun；unit 模板校验；`run-now` → `run.success=true`、输出含 `cron-ok-`、`/tmp/nebula-cron-test.out` 有内容；`/tasks/detail` 的 `recentLogs` 含 `cron-ok`、`lastRuns` 解析正确；`/tasks/logs` 正常。
4. 等待约 65 秒验证 timer 自动触发（输出行数增长）；`/tasks` 的 `lastRun` 为成功且 `nextRun` 有效。
5. 创建 `cron-test-fail`（`exit 3`）→ `run-now` 返回 `success:false`、`exitCode:3`、`result:"exit-code"`；`/tasks` 显示最近运行失败、`serviceState:"failed"`。
6. `update` `cron-test-echo`：命令与调度改为 `*/5 * * * *` → unit 含新值、生成 `*.bak-*` 备份、`nextRun` 对齐 5 分钟边界；disable → inactive/disabled；enable → active/enabled；stop/start/restart 状态切换。
7. 校验：非法 cron 400 中文；复杂 cron 400 提示；非法 OnCalendar `not a calendar` 400 带 `Failed to parse calendar specification`；重复名称 409；非法 name / 不存在用户 / NUL / 换行命令 400；update 校验失败 400 且原任务不变；不存在任务 update/run-now 404；不支持动作 400。
8. 审计含 `计划任务` 插件事件；`DELETE` 两个任务 → unit 文件与备份删除、`systemctl list-units --all 'nebula-cron-*'` 为空、本地元数据移除、列表为空；清理 `/tmp/nebula-cron-test.out`、临时主机、数据目录与进程。

可选参数：`--skip-build` 复用 `/tmp/nebula-cronmgr-verify`；`--skip-wait` 跳过 65 秒等待（仅调试）。

### scripts/verify-cronmgr-ui.mjs（端口 3415，Playwright）

结果：**PASS 11 / FAIL 0**；console error 0 / pageerror 0 / 未预期失败请求 0。

1. 导航 `nav-plugin-cron-manager` → 空状态 + 概览条 + cron 服务徽章 → `01-cron-empty.png`
2. 新建对话框：预设「每 5 分钟」→ 预览 `每 5 分钟` + `*-*-* *:00/5:00` → 填命令、用户 ubuntu → `02-cron-dialog.png`
3. 保存 → 卡片出现（运行中、下次运行 `2 分钟后`、用户 ubuntu、启用开关 checked）→ `03-cron-created.png`
4. 立即执行 → 结果对话框成功、退出码 0、耗时、输出含 `ui-cron-ok-` → `04-cron-run-now.png`
5. 编辑 → 预设「每天 03:30」→ 预览 `每天 03:30` → `05-cron-edit.png` → 保存后卡片更新为 `30 3 * * *`
6. 禁用开关 → 状态未运行 / 已禁用 → `06-cron-disabled.png`
7. 日志对话框 → 运行记录（成功·退出码 0）+ journalctl 输出（含 `ui-cron-ok-`）+ 刷新 → `07-cron-logs.png`
8. 系统现有任务 Tab → 只读说明、`/etc/cron.d` 分组与 root crontab 区域、无操作按钮 → `08-system-cron.png`
9. 删除确认框 → `09-cron-delete-confirm.png` → 确认删除 → 卡片移除、unit 文件移除、回到空状态
10. 窄屏 390×844 → 无横向溢出 → `10-mobile.png`

截图目录：`docs/screenshots/cron/`（`01-cron-empty.png`、`02-cron-dialog.png`、`03-cron-created.png`、`04-cron-run-now.png`、`05-cron-edit.png`、`06-cron-disabled.png`、`07-cron-logs.png`、`08-system-cron.png`、`09-cron-delete-confirm.png`、`10-mobile.png`）。

## 文件清单

- `internal/cronmgr/builtin.go` — 内置插件注册（`cron-manager`）
- `internal/cronmgr/schedule.go` — Cron 解析/转换、OnCalendar 本地校验与 systemd-analyze 输出解析、人类可读描述
- `internal/cronmgr/units.go` — 名称/用户/命令/超时校验、命令转义、unit 模板与解析、crontab 解析、journal 运行记录解析
- `internal/cronmgr/store.go` — `<DataDir>/cron-manager.json` 元数据存储（0600、原子写）
- `internal/cronmgr/runner.go` — Runner 抽象 / SSH Runner / 错误类型 / 远程输出分段解析
- `internal/cronmgr/scripts.go` — 远程 shell 脚本构造（base64 写文件、`sudo -n`、校验与回滚）
- `internal/cronmgr/operations.go` — 业务操作（列表/详情/创建/更新/动作/run-now/删除/日志/系统 crontab）
- `internal/cronmgr/handler.go` — HTTP 路由、错误映射、审计
- `internal/cronmgr/cronmgr_test.go` — Go 单测
- `internal/api/cronmgr_builtin.go` — blank import 注册
- `components/panels/cronmgr/*` — 前端面板（含 `schedule.ts` 预览辅助）
- `components/plugins/nativePanels.tsx` — 追加 `CronManagerPanel` 一项（共享文件）
- `scripts/verify-cronmgr.mjs`、`scripts/verify-cronmgr-ui.mjs` — 端到端与 UI 验证
- `docs/GO-cron.md`、`docs/screenshots/cron/*` — 文档与截图

## 已知限制

- 同时限制「日」与「星期」的 cron 表达式（cron 为“或”语义）无法用单条 OnCalendar 表达，需用户直接填写 systemd OnCalendar（或用多条语句）。
- `Persistent=true`：主机停机期间错过的触发在开机后会补跑一次（systemd 语义）。这是有意设计，可在 unit 中按需调整。
- 任务列表依赖于 host 处于 systemd 环境且 `systemd-analyze` / `journalctl` 可用（Ubuntu 自带）；非 systemd 主机不可用。
- `run-now` 通过 `systemctl start --wait` 同步等待，最长约 `timeoutSec+2` 秒；超过 `TimeoutStartSec` 时 systemd 会终止进程，结果为 `timeout`/失败。
- 系统 crontab 解析为只读展示：仅识别标准 5 段与 `@reboot`/`@daily` 等昵称；环境变量与注释行在 `/etc/cron.d` 解析中跳过（root crontab 原始行原样展示）。
- 远程主机用户名与本地系统用户一致（`id -u` 校验），不具备跨主机用户目录映射。
- `<DataDir>/cron-manager.json` 按 hostId 存储；删除主机后其元数据不会自动清理（unit 文件也不在主机之外管理）。
