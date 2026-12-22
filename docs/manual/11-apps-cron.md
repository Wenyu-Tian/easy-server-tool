# 11 应用管理与计划任务

两个内置插件，位于功能大全「Web 服务」分类。

## 一、应用管理（apps-manager）

托管并守护运行在主机上的 Node / Java / Go / Python 应用（本质是在主机生成 systemd 服务单元并管理生命周期）。

### 1. 概览

- 顶部显示该主机可用的运行时（Node / Python / Java / Go 等）及版本；
- 应用列表：名称、类型、端口、状态（运行中/已停止/失败）、开机自启、操作按钮；
- 未安装应用到主机时显示空状态与「新建应用」。

![应用管理空状态](../screenshots/apps/01-apps-empty.png)

### 2. 新建应用

点击「新建应用」填写：应用名称、运行时与版本、启动方式（命令 / 脚本文件 / 入口文件）、工作目录、启动参数、环境变量、监听端口、运行用户。保存后生成 systemd 单元并启动。

![应用创建成功](../screenshots/apps/02-app-created.png)
![端口列表](../screenshots/apps/07-ports.png)

### 3. 操作

- **查看日志**：实时查看该应用 `journalctl` 日志尾部。
- **编辑**：修改启动命令、环境变量、端口等，保存后自动重启。
- **停止 / 启动 / 重启**：按钮即时切换状态。
- **删除**：确认后停止服务并删除单元（可选删除目录）。

![应用日志](../screenshots/apps/03-app-logs.png)
![应用编辑](../screenshots/apps/04-app-edit.png)
![编辑对话框](../screenshots/apps/04b-app-edit-dialog.png)
![已停止](../screenshots/apps/05-app-stopped.png)
![删除确认](../screenshots/apps/06-app-delete.png)
![删除后](../screenshots/apps/06b-app-deleted.png)
![移动端](../screenshots/apps/08-mobile.png)
![移动端对话框](../screenshots/apps/08b-mobile-dialog.png)

## 二、计划任务（cron-manager）

可视化管理系统 crontab 与 systemd timer。

### 1. 概览与列表

- 顶部显示 cron 服务状态；页签：任务列表 / 系统 Cron。
- 任务列表：名称、调度表达式（人类可读解释）、命令、状态（启用/停用）、上次运行结果、操作（编辑 / 立即执行 / 启停 / 查看日志 / 删除）。
- 无任务时显示空状态与「新建任务」。

![计划任务空状态](../screenshots/cron/01-cron-empty.png)
![系统 Cron 列表](../screenshots/cron/08-system-cron.png)

### 2. 新建 / 编辑任务

填写：任务名称、调度方式（可视化选择 每分钟/每小时/每天/每周/自定义 Cron 表达式）、执行命令或脚本、运行用户、备注；可选择 systemd timer 类型或 crontab 类型；保存时校验 Cron 表达式合法性。

![新建任务对话框](../screenshots/cron/02-cron-dialog.png)
![任务已创建](../screenshots/cron/03-cron-created.png)
![编辑任务](../screenshots/cron/05-cron-edit.png)

### 3. 立即执行、日志、启停、删除

- 「立即执行」：立刻运行一次，弹出结果对话框显示成功/失败、退出码、耗时与输出。
- 「日志」：查看该任务最近运行记录与输出。
- 「停用/启用」：切换任务状态。
- 「删除」：确认后删除。

![立即执行结果](../screenshots/cron/04-cron-run-now.png)
![已停用](../screenshots/cron/06-cron-disabled.png)
![运行日志](../screenshots/cron/07-cron-logs.png)
![删除确认](../screenshots/cron/09-cron-delete-confirm.png)
![移动端计划任务](../screenshots/cron/10-mobile.png)
