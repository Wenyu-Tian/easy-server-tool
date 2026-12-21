# B8 — 监控告警与安全防护（内置插件 `monitor-center`）

> 主机指标采集与趋势 · 阈值告警规则 · Webhook / 浏览器站内通知 · 告警历史 · fail2ban 可视化管理

## 1. 插件与面板

| 项 | 值 |
|---|---|
| 插件 ID | `monitor-center`（内置 native 插件，默认启用） |
| 面板 | `{ID:"monitor-center", Title:"监控告警", Icon:"Activity", Type:"native", Entry:"MonitorCenterPanel", Order:68}` |
| 导航 testid | `nav-plugin-monitor-center` |
| 前端组件 | `components/panels/monitor/MonitorCenterPanel.tsx`（注册于 `components/plugins/nativePanels.tsx`） |
| 后端包 | `internal/monitor/**`（`init()` 中 `builtin.Register` + `builtin.RegisterNative(PluginID, NewHandlerWithDeps(Deps{}))`） |
| API 前缀 | `/api/plugins/monitor-center/api` |
| 软件中心工具贡献 | `fail2ban`（apt，`fail2ban-client`，`needsSudo:true`） |

> 说明：`builtin.RegisterNative` 传入的是一个**长生命周期**的 handler 实例（`NewHandlerWithDeps(Deps{})`），
> 首次请求时惰性读取 `builtin.GetDeps()`（HostCreds/Audit/DataDir）创建唯一 `Engine` 并启动后台采集 goroutine；
> 引擎在进程生命周期内共享（store、series 环、失败计数、冷却状态、后台采集）。

## 2. 本地存储

`<DataDir>/monitor-center.json`（临时文件 + fsync + rename 原子写，权限 `0600`）：

```jsonc
{
  "targets":  [{ "hostId": "...", "name": "...", "enabled": true, "intervalSec": 60 }],
  "rules":    [{ "id": "rule_...", "name": "...", "hostId": "", "metric": "cpu_percent", "comparator": ">",
                 "threshold": 85, "durationSec": 0, "failCount": 1, "severity": "warning",
                 "enabled": true, "cooldownSec": 300, "notifyResolved": false,
                 "target": { "url": "...", "processName": "..." } }],
  "channels": [{ "id": "ch_...", "name": "...", "type": "webhook|browser", "url": "...", "method": "POST",
                 "headers": {}, "enabled": true }],
  "history":  [{ "id": "alert_...", "ts": 1700000000, "ruleId": "...", "ruleName": "...", "hostId": "...",
                 "hostName": "...", "metric": "...", "value": 95.5, "threshold": 85, "severity": "critical",
                 "message": "...", "status": "firing|resolved",
                 "notified": [{ "channelId": "...", "ok": true, "error": "", "status": "" }] }],
  "latest":   { "<hostId>": { "ts": 0, "cpu": 12.3, "mem": 40.0, "disk": 9.1, "load1": 0.5, "...": "..." } },
  "series":   { "<hostId>": [{ "ts": 0, "cpu": 12.3, "mem": 40.0, "disk": 9.1, "load1": 0.5, "load5": 0, "load15": 0 }] }
}
```

- `history` 最多保留 **500** 条（超出丢弃最旧）；`series` 内存环每主机最多 **720** 点（12h@60s，落盘同环）；
- 每次采集（后台或 `collect-now`）即时保存（`latest`/`series` 快照随 store 落盘）。

## 3. 采集器

`internal/monitor/collector.go` / `scripts.go` / `engine.go`

- 后台 goroutine 在首次请求 `ensureStarted()` 时启动（随宿主进程退出；`NEBULA_MONITOR_DISABLE_COLLECTOR=1` 可在单测中关闭；`Engine.StopCollector()` 供测试）。每秒 tick 一次，按每个启用 target 的 `intervalSec` 节流（默认 60s，正式最小 15s；`NEBULA_MONITOR_TEST=1` 时允许 1s）。
- 单次 SSH 往返执行采集脚本（`set +e; LC_ALL=C`）：两次 `/proc/stat` 间隔 0.25s 求 CPU 差值；`/proc/meminfo`、`/proc/loadavg`、`nproc`、`df -Pk /`、`/proc/uptime`、`ps -e` 计数、`/proc/net/dev`（排除 lo 累计值，Go 侧用前后两次采样的差值计算 `netRxRate/netTxRate` 字节/秒）、`ps -eo pid=,pcpu=,pmem=,comm= --sort=-pcpu/-pmem | head -5`。
- 输出为 `KEY=VALUE` 行（`CPU=`, `MEM_TOTAL_KB=`, `MEM_AVAIL_KB=`, `SWAP_TOTAL_KB=`, `SWAP_FREE_KB=`, `LOAD1/5/15=`, `CORES=`, `DISK_TOTAL/USED/AVAIL=`, `UPTIME=`, `PROCS=`, `NET_RX/NET_TX=`）+ `@@TOPCPU` / `@@TOPMEM` 段（每行 `pid|pcpu|pmem|comm`）+ `@@END`。
- `Metrics` 字段：`ts, cpuPercent, memTotal, memUsed, memAvailable, memPercent, swapTotal, swapUsed, swapPercent, load1, load5, load15, loadPerCore, cpuCores, diskMount:"/", diskTotal, diskUsed, diskAvailable, diskPercent, uptimeSec, processCount, netRxBytes, netTxBytes, netRxRate?, netTxRate?, topCpu[], topMem[], collectedAt, collectionMs`。
- 站点/服务探测（规则内 target）：
  - `site_down`：目标主机上 `curl -s -o /dev/null -w '%{http_code} %{time_total}' -m 5 --max-time 5 <url>`；状态码 `< 500`（且 rc=0）视为 up。仅提供 `{domain, port}` 时探测 `http://127.0.0.1:<port>/`（可带 `Host: <domain>` 头）。URL 必须为 http/https，且不含空白/引号/反引号/反斜杠/尖括号/控制字符。
  - `process_missing`：`pgrep -f -- "$P"`（进程名经 base64 传输，避免远程命令行自匹配；仅允许 `[a-zA-Z0-9_.@:+-]`，1–64 位）。
  - `nginx_down`：`systemctl is-active nginx` != `active` 触发。
  - `host_down`：SSH 连接/采集失败即视为 down（采集失败路径 `handleHostUnreachable` 评估 `host_down` 规则；正常采集评估为 0）。

## 4. 告警评估与通知

- 每次采样后评估启用规则：`hostId` 为空（且 `target.hostId` 为空）= 所有采集主机；指定 `hostId` 仅匹配该主机。`host_down` 在采集失败时也会被评估。
- 条件：`>` `>=` `<` `<=` `==` `!=` `down`（布尔指标仅允许 `down`/`==`/`!=`；数值指标不允许 `down`）。
- 持续时间/连续次数：`failCount`（默认 1）或 `durationSec`（按 `ceil(durationSec/intervalSec)` 折算连续次数）；未达到前不触发，条件恢复后计数清零。
- 冷却：同一规则两次 firing 通知间隔 `>= cooldownSec`（默认 300s）；冷却期内不重复写 history / 通知。
- 恢复通知（加分项）：规则的 `notifyResolved=true` 时，已触发规则在条件恢复后发送一次 `status:"resolved"` 记录与通知。
- 通知：
  - `webhook`：`POST`（或 `PUT`）JSON 到 channel URL，`Content-Type: application/json`，附加自定义 headers，超时 5s；2xx 视为成功。payload：
    `{event:"nebula.alert", id, ruleId, ruleName, severity, metric, value, threshold, hostId, hostName, message, ts, status:"firing"|"resolved"}`
  - `browser`：不发起外部请求（记录 `{ok:true,status:"browser"}`）；前端轮询 `/alerts` 新条目 → Toast + 系统 `Notification` API（需授权，顶栏有「开启系统通知」按钮）。
  - `POST /channels/{id}/test` 发送 `{event:"nebula.test", id, channelId, channelName, message, ts}`。
- 审计（仅告警触发/恢复与配置变更）：规则创建/更新/删除、渠道创建/更新/删除、目标添加/更新/删除、清空历史、f2b 操作、告警触发（`critical` 级别写 `error`，其余与恢复写 `plugin`，`meta.plugin="monitor-center"`）。

## 5. API 一览（`/api/plugins/monitor-center/api`）

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/` | 插件自描述与端点列表 |
| GET | `/hosts?hostId=` | SSH 一次性采集当前指标 + series + latest 缓存：`{hostId, hostName, metrics, series, collectedAt, error?, lastMetrics?}`；主机不存在 404，缺 hostId 400 |
| GET | `/series?hostId=&range=1h\|6h\|12h` | `{hostId, range, series:[{ts,cpu,mem,disk,load1,load5,load15}]}` |
| GET | `/targets` | `{targets:[{hostId, name, hostName, enabled, intervalSec, lastTs?, lastSnapshot?}]}` |
| POST | `/targets`（或 `/targets/save`） | 添加/更新监控目标 `{hostId, name?, enabled, intervalSec}`；间隔校验（测试模式下最小 1，否则 15）；未知主机 404 |
| DELETE | `/targets/{hostId}` | 移除目标及其 latest/series |
| POST | `/collect-now` | `{hostId}` 立即采集并评估规则；SSH 失败返回 `{error, lastMetrics?, latest?, series:[]}`（仍评估 host_down）；主机不存在 404 |
| GET | `/rules` | `{rules:[{..., condition, metricLabel, lastTriggeredAt?}]}` |
| POST | `/rules` | 创建规则（201）；完整中文校验 |
| PATCH / PUT | `/rules/{id}` | 更新规则（重置该规则运行时失败计数/触发状态） |
| DELETE | `/rules/{id}` | 删除规则 |
| POST | `/rules/{id}/test` | 立即评估一次（可带 `{hostId}`），返回 `{triggered, value, valueText, message, condition, requiredFails}`；不写 history、不发通知 |
| GET | `/channels` | `{channels, browserChannelBuiltin}` |
| POST | `/channels` | 创建渠道（201）；webhook URL 必须 http/https 且无非法字符；`headers` 校验 header 名称/值 |
| PATCH / PUT | `/channels/{id}` | 部分更新（`enabled` 等） |
| DELETE | `/channels/{id}` | 删除渠道 |
| POST | `/channels/{id}/test` | 发送测试 payload，返回 `{ok, status, message?, error?}`；browser 渠道直接 `{ok:true, status:"browser"}` |
| GET | `/alerts?limit=100&severity=&ruleId=&hostId=&since=&status=` | `{history:[...], latest:[最近 20 条], total}`（按时间升序，limit 取最近 N 条） |
| DELETE | `/alerts` | 清空历史并重置冷却/触发状态，返回 `{ok, cleared}` |
| GET | `/overview` | `{targets, rules:{total, enabled, firing}, channels, alertsToday, historyTotal, latestPerHost, serverTime}` |
| GET | `/f2b/status?hostId=` | `{hostId, installed, version?, active, state?, jails:[{name, currentlyFailed, totalFailed, currentlyBanned, totalBanned, bannedIps, bannedIpsDetail, findtime?, bantime?, maxretry?, logpath?, ignoreself?}], bannedTotal, error?}` |
| POST | `/f2b/action` | `{hostId, action:"ban"\|"unban"\|"reload"\|"start"\|"stop"\|"restart", jail?, ip?}` → `{ok, action, output, status?}` |
| GET | `/f2b/jail?hostId=&jail=` | jail 详情：status 解析 + `get <jail> bantime/findtime/maxretry/logpath/ignoreself/actions` |
| GET | `/f2b/config?hostId=` | 只读读取 `/etc/fail2ban/jail.local` + `jail.d` 文件列表 |

### fail2ban 安全约束

- jail 名 `^[a-zA-Z0-9_-]{1,40}$`；IP 用 `net.ParseIP` 校验（IPv4/IPv6）；所有参数经 `ShellQuote` 后执行 `sudo -n fail2ban-client set '<jail>' banip|unbanip '<ip>'`。
- **禁止对系统 jail（`sshd`/`ssh`/`sshd-ddos`/`recidive`/常见 web/mail jail）执行 `ban`**（400 中文提示）；仅允许 `unban`（安全 no-op/解封）。同时禁止封禁回环（`127.0.0.1`/`::1`）、未指定/组播地址。
- `reload/start/stop/restart` 使用 `sudo -n systemctl <action> fail2ban`，不接受任意字符串。
- 验证脚本仅做只读 `GET /f2b/status` 与参数校验（400）；未对本机 fail2ban 做任何写操作（未创建测试 jail、未 ban/unban、未 reload/restart）。

## 6. 前端面板 `MonitorCenterPanel`（标题「监控告警」）

顶栏：Activity 图标 + 说明「主机指标监控 · 阈值告警 · Webhook 通知 · fail2ban 防护」+ 主机选择器（安全防护/fail2ban 用）+ 刷新 + 自动刷新 Switch（每 10s；仅页面可见时）+ 最近刷新时间 + 告警中徽章。

Tabs：**总览** / 告警规则 / 通知渠道 / 告警历史 / 安全防护。

### 总览
- 统计卡（监控主机、告警规则、当前触发、今日告警）。
- 目标主机卡片：主机名、在线/离线状态点、CPU/内存/磁盘进度条、负载 1/5/15、运行时长、进程数、网络速率、最近采集时间、立即采集与移除按钮；点击选中。
- 选中主机大图：纯 SVG 折线图（CPU/内存/磁盘 % 与 1 分钟负载，hover tooltip、图例开关、时间轴、1h/6h/12h 范围）；6 个实时指标卡；Top CPU / Top 内存进程表；「立即采集」。
- 「添加监控主机」对话框（主机下拉、采集间隔、启用）。

### 告警规则 Tab
- 规则列表：名称、严重级别徽章、人类可读条件（如「CPU 使用率 > 85% 连续 2 次」）、冷却、恢复通知标识、目标主机、上次触发时间、启用 Switch、测试/编辑/删除。
- 新建/编辑对话框：规则名、监控目标（全部主机/指定主机）、指标类型下拉（10 种）、比较符、阈值（动态显示 %/数字/URL/端口/进程名字段）、严重级别、连续次数、冷却时间、启用、恢复通知；中文校验错误。
- 测试按钮调用 `/rules/{id}/test` 并在列表顶部展示结果条。

### 通知渠道 Tab
- 渠道卡片（Webhook URL/方法/Header 标签、启用 Switch、发送测试并展示成功/失败结果；Browser 站内通知说明）；内置「启用站内浏览器通知」按钮。
- 新建/编辑对话框：webhook（名称/URL/方法/可增删自定义 Headers）或 browser。

### 告警历史 Tab
- 筛选：级别 / 规则 / 主机 / 搜索；导出 JSON；清空历史（确认框含不可恢复提示）。
- 行：时间、级别徽章（info 蓝 / warning 黄 / critical 红，已恢复绿色）、规则名、主机、指标值与阈值、消息、各渠道通知结果（ok/失败图标 + 错误摘要）。空状态。

### 安全防护 Tab（fail2ban）
- 状态卡片：已安装/版本/运行中/未运行/未安装；未安装提示 `apt-get install fail2ban` 或软件中心；未运行时「启动服务」。
- Jail 列表：名称、当前失败/累计失败/当前封禁/累计封禁、封禁时长/重试次数；封禁 IP chips（每个带解封按钮 + 确认）；「封禁 IP」对话框（选择 jail + 输入 IP + 确认，前端校验）；「重载配置」/「重启服务」确认框；展开查看详情（findtime/bantime/maxretry/ignoreself/logpath）；只读查看 `/etc/fail2ban/jail.local`。
- 操作结果 toast + 最近操作输出行。

### 主要 `data-testid`

| 区域 | testid |
|---|---|
| 根/顶栏 | `monitor-root`, `mon-host-select`, `btn-mon-refresh`, `mon-auto-refresh-switch`, `mon-last-refreshed`, `mon-firing-badge`, `btn-mon-enable-system-notify` |
| Tabs | `mon-tabs`, `mon-tab-overview`, `mon-tab-rules`, `mon-tab-channels`, `mon-tab-alerts`, `mon-tab-f2b` |
| 总览 | `mon-overview-tab`, `btn-mon-add-target`, `mon-target-grid`, `mon-target-card-<hostId>`（`data-selected`/`data-online`）, `mon-target-status-dot-<hostId>`, `mon-target-cpu|mem|disk|load|ts-<hostId>`, `btn-mon-collect-<hostId>`, `btn-mon-remove-target-<hostId>`, `mon-remove-target-dialog`, `btn-mon-remove-target-confirm`, `mon-host-detail`, `mon-detail-hostname`, `mon-detail-error`, `mon-detail-uptime`, `mon-detail-procs`, `mon-metric-cpu|mem|disk|swap|load|net`, `mon-range-1h|6h|12h`, `mon-series-chart`（`-legend`, `-legend-cpu|mem|disk`, `-svg`, `-tooltip`, `-empty`）, `mon-load-chart`, `mon-top-procs` |
| 目标对话框 | `mon-target-dialog`, `mon-target-host`, `mon-target-interval`, `mon-target-enabled`, `mon-target-error`, `btn-mon-target-save` |
| 规则 | `mon-rules-tab`, `btn-mon-add-rule`, `btn-mon-add-rule-empty`, `mon-rules-list`, `mon-rule-row-<id>`（`data-enabled`）, `mon-rule-name-<id>`, `mon-rule-severity-<id>`, `mon-rule-condition-<id>`, `mon-rule-last-<id>`, `mon-rule-toggle-<id>`, `btn-mon-rule-test-<id>`, `btn-mon-rule-edit-<id>`, `btn-mon-rule-delete-<id>`, `mon-rule-test-result`（`data-triggered`）, `mon-rule-delete-dialog`, `btn-mon-rule-delete-confirm` |
| 规则对话框 | `mon-rule-dialog`, `mon-rule-name`, `mon-rule-host`, `mon-rule-metric`, `mon-rule-comparator`, `mon-rule-threshold`, `mon-rule-site-fields`, `mon-rule-site-url`, `mon-rule-site-port`, `mon-rule-site-domain`, `mon-rule-process-fields`, `mon-rule-process`, `mon-rule-severity`, `mon-rule-failcount`, `mon-rule-cooldown`, `mon-rule-enabled`, `mon-rule-notify-resolved`, `mon-rule-error`, `btn-mon-rule-save` |
| 渠道 | `mon-channels-tab`, `btn-mon-add-channel`, `btn-mon-add-channel-empty`, `btn-mon-enable-browser-channel`, `mon-browser-channel-hint`, `mon-channels-list`, `mon-channel-card-<id>`（`data-type`/`data-enabled`）, `mon-channel-name-<id>`, `mon-channel-toggle-<id>`, `btn-mon-channel-test-<id>`, `mon-channel-test-result-<id>`（`data-ok`）, `btn-mon-channel-edit-<id>`, `btn-mon-channel-delete-<id>`, `mon-channel-delete-dialog`, `btn-mon-channel-delete-confirm` |
| 渠道对话框 | `mon-channel-dialog`, `mon-channel-type-webhook`, `mon-channel-type-browser`, `mon-channel-name`, `mon-channel-url`, `mon-channel-method`, `btn-mon-channel-add-header`, `mon-channel-header-key-<i>`, `mon-channel-header-val-<i>`, `mon-channel-enabled`, `mon-channel-error`, `btn-mon-channel-save` |
| 历史 | `mon-alerts-tab`, `mon-alerts-search`, `mon-alerts-filter-severity`, `mon-alerts-filter-rule`, `mon-alerts-filter-host`, `mon-alerts-count`, `btn-mon-alerts-export`, `btn-mon-alerts-clear`, `mon-alerts-list`, `mon-alerts-no-match`, `mon-alert-row-<id>`（`data-severity`/`data-status`）, `mon-alert-severity-<id>`, `mon-alert-message-<id>`, `mon-alert-notify-<id>`, `mon-alert-notify-<id>-<channelId>`（`data-ok`）, `mon-alerts-clear-dialog`, `btn-mon-alerts-clear-confirm`, `btn-mon-alerts-clear-confirm-cancel` |
| 安全防护 | `mon-f2b-tab`, `mon-f2b-status-card`（`data-state=active|inactive|not-installed|loading`）, `mon-f2b-state-badge`, `mon-f2b-version`, `btn-mon-f2b-refresh`, `btn-mon-f2b-ban-ip`, `btn-mon-f2b-reload`, `btn-mon-f2b-restart`, `btn-mon-f2b-start`, `mon-f2b-not-installed`, `mon-f2b-inactive`, `mon-f2b-error`, `mon-f2b-last-output`, `mon-f2b-jails`, `mon-f2b-jail-<name>`, `btn-mon-f2b-jail-expand-<name>`, `mon-f2b-jail-stats-<name>`, `mon-f2b-banned-<name>`, `mon-f2b-banned-chip-<name>-<ip>`, `btn-mon-f2b-unban-<name>-<ip>`, `mon-f2b-jail-detail-<name>`, `btn-mon-f2b-config-toggle`, `mon-f2b-config-panel`, `mon-f2b-confirm-dialog`, `btn-mon-f2b-confirm`, `mon-f2b-ban-dialog`, `mon-f2b-ban-jail`, `mon-f2b-ban-ip`, `mon-f2b-ban-error`, `btn-mon-f2b-ban-confirm`, `mon-f2b-no-hosts` |
| 通用确认框 | `btn-mon-confirm-cancel`（各确认框另带 `<confirmTestId>-cancel`） |

## 7. 验证

### Go 单测

`go test ./internal/monitor/` — 覆盖：采集输出解析（KEY=VALUE + top 进程段、CRLF、缺 CPU/错误）、网络速率差值、比较符评估与 `down`/`!=`、连续次数/`durationSec`、规则校验（metric/comparator/threshold/url/port/processName/severity/cooldown、注入拒绝）、URL/进程名/jail/IP/Channel 校验、probe 输出解析、fail2ban 解析（`status` 总览、`status <jail>`、`get` 字段）、history 截断 500、存储原子写与 0600 权限、冷却与恢复通知、webhook payload/headers/非 2xx/连接失败、渠道投递（browser/disabled）、handler 集成（规则/渠道/目标/告警增删改查、host_down/process_missing/site_down/nginx_down 触发、f2b 动作与命令转义、审计）。

### 端到端验证

`node scripts/verify-monitor.mjs`（端口 3208，webhook 接收 18120，`--skip-build` 可复用 `/tmp/nebula-monitor-verify`）：**PASS 23 / FAIL 0**

覆盖：插件注册与贡献；根路由与基础错误；创建 127.0.0.1 测试主机与离线主机（端口 1）；`POST /targets`（`intervalSec=5` 测试模式）；`POST /collect-now` 指标合理性；`/hosts`、`/series`、`/overview`；创建 webhook + 发送 `nebula.test` + 自定义 Header；`mem_percent > 0` 触发（webhook firing payload、history notified 2 渠道 ok、冷却期内不重复通知）；`/rules/{id}/test`；更新规则后不再触发；`host_down`（离线主机 collect-now 返回 error 且 critical 告警）；`process_missing`（缺失触发 / sshd 不触发）；`site_down`（失败 URL 触发 / 本地运行端口不触发）；`nginx_down`（本机 active 不触发）；删除规则；告警筛选与 `DELETE /alerts`；`GET /f2b/status` 真实只读（本机 fail2ban 0.11.2 active，jail sshd）+ `GET /f2b/jail` + `GET /f2b/config`；fail2ban 非法参数 400（系统 jail ban / 回环 / 非法 IP / 非法 jail / 非法 action）；审计包含 plugin/error 记录；清理。

`node scripts/verify-monitor-ui.mjs`（端口 3418，webhook 18121，Playwright Chromium）：**PASS 9 / FAIL 0**，console error 0 / pageerror 0 / 失败请求 0。

截图（`docs/screenshots/monitor/`）：
- `01-monitor-overview.png` — 总览：目标卡片 + 实时指标 + 趋势图 + Top 进程
- `02-monitor-series.png` — 趋势图 hover tooltip / 图例开关 / 范围切换
- `03-rules-list.png` — 告警规则列表（已触发）
- `04-rule-dialog.png` — 新建规则对话框（进程不存在，含校验错误）
- `05-channels.png` — 通知渠道（webhook 测试成功）
- `06-alerts-history.png` — 告警历史（级别徽章 + 通知结果）
- `07-fail2ban.png` — 安全防护：fail2ban 状态卡片 + sshd jail 展开详情 + 只读配置
- `08-alerts-clear-confirm.png` — 清空历史确认框
- `09-mobile.png` — 窄屏 390×844 总览
- `report.json` — UI 验证报告

### 回归

- `go build ./...`、`go vet ./...`、`go test ./internal/...` 通过
- `tsc --noEmit`、`npm run build:web` 通过
- `node scripts/verify-nginx.mjs --skip-build`（需重新构建 `/tmp/nebula-nginx-verify`）：PASS 24 / FAIL 0

## 8. 已知限制

- 主机指标通过 SSH 单次往返采集（0.25s CPU 采样），高负载主机上 `collect-now` 约 0.3–0.8s；后台采集为每主机并发 goroutine，未做全局并发上限。
- `latest` 随每次采样整体落盘（含 series 环），高频/大间隔场景写放大可接受但未做节流；未落盘 `topCpu/topMem`（`latest` 仅快照）。
- `series` 落盘为完整 720 点环（遵循“可选落盘最近 200 点”的上限语义，规格允许 720 点内存环）。
- 恢复通知仅在规则开启 `notifyResolved` 时发送；重启后已触发的 firing 状态从 history 恢复。
- fail2ban 测试仅做只读与参数校验（本机 fail2ban 运行中的 sshd jail 未做任何写操作，以免影响 SSH 防护）；`ban/unban` 命令路径由 Go 单测（fake runner + 命令断言）与安全校验覆盖，未在真实系统 jail 上执行。
- 浏览器站内通知的系统 `Notification` 权限需用户点击顶栏「开启系统通知」授权；未授权时仅显示面板内 Toast。
- 测试模式（`NEBULA_MONITOR_TEST=1`）允许 `intervalSec=1`；正式环境最小 15 秒。
