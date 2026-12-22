# 13 监控告警与 fail2ban

内置插件「监控告警」（`monitor-center`），功能大全「监控与安全」分类。对所选主机周期性采集指标、评估阈值规则、发送告警，并集成了 fail2ban 可视化管理。

## 1. 指标总览与趋势

- 总览：目标主机卡片（在线状态、主机名、运行时间）与实时指标：CPU、内存、磁盘、负载、Swap、网络、Top 进程。
- 点击主机或指标进入趋势视图：可按时间范围查看 CPU/内存/磁盘/负载/网络 曲线（采集器按间隔通过 SSH 拉取并保存在本地）。
- 主机离线/采集失败显示明确状态。

![监控总览](../screenshots/monitor/01-monitor-overview.png)
![指标趋势](../screenshots/monitor/02-monitor-series.png)

## 2. 阈值告警规则

- 规则列表：名称、指标（CPU/内存/磁盘/负载/Swap/站点/主机可达/Nginx/进程）、条件（如 CPU > 90% 持续 5 分钟）、级别（严重/警告/提示）、启用状态。
- 新建/编辑规则：选择目标主机与指标、运算符与阈值、持续时间、告警级别、告警通道、静默/冷却时间。
- 可启停、删除（带确认）。

![规则列表](../screenshots/monitor/03-rules-list.png)
![规则编辑对话框](../screenshots/monitor/04-rule-dialog.png)

## 3. 通知通道与告警历史

- **通道**：配置 Webhook（URL + Secret，可选企业微信/钉钉/飞书/Slack 风格 JSON）与站内浏览器通知；支持测试发送。
- **告警历史**：列出已触发告警（级别徽章、消息、时间、通知结果 ok/failed 图标），可按级别/时间筛选、搜索、清理（需确认）。

![通知通道](../screenshots/monitor/05-channels.png)
![告警历史](../screenshots/monitor/06-alerts-history.png)
![清理告警确认](../screenshots/monitor/08-alerts-clear-confirm.png)

## 4. fail2ban 可视化

在「安全防护」页签（或插件 Tools 一键安装 fail2ban）：

- 状态概览：fail2ban 服务是否运行、jail 列表、当前封禁 IP 数。
- jail 详情：当前封禁 IP、封禁总数、日志路径、配置查看。
- 动作：手动封禁 IP（需确认不是本机/回环）、解封 IP、重载 fail2ban。
- 未安装 fail2ban 时引导到软件中心安装。

![fail2ban 面板](../screenshots/monitor/07-fail2ban.png)
![移动端监控告警](../screenshots/monitor/09-mobile.png)

## 5. 与安全卫士、系统设置的关系

- 安全卫士（[16](16-shield.md)）的「SSH 防爆破」「安全评分」会读取 fail2ban 状态与封禁记录；
- 「系统设置 → 告警通知」是面板自身的告警（登录、配置变更等），与监控告警插件相互独立，均通过 Webhook 发送。
