# NEBULA Console 软件使用手册

> NEBULA Console（星云）是一个 Go 单二进制（内嵌 Web 界面 + 内嵌 SQLite）的服务器运维控制台：
> SSH 终端、SFTP 文件、软件一键安装、网盘、端口转发、批量执行、Nginx/站点/SSL/统计、Docker、数据库、
> 监控告警、**系统设置中心**、**安全卫士（宿主机安全防护）**、**Bots 智能体工作台**、**NEBULA Deploy（AI 应用发布）**，以及 Windows/Linux/macOS 桌面端。

本手册按功能逐项说明**怎么操作**，每一步都配有程序真实运行时的截图（由 Playwright 真实浏览器操作生成，位于 `docs/screenshots/`）。

## 手册目录

| 章节 | 内容 |
| --- | --- |
| [01 快速开始](manual/01-quick-start.md) | 安装方式（Linux 一键 / Windows 桌面 / 源码）、首次登录、界面布局、快捷键 |
| [02 仪表盘与功能大全](manual/02-dashboard-hub.md) | 默认首页仪表盘、功能大全 Hub 卡片、搜索、常用固定、自定义布局 |
| [03 主机管理](manual/03-hosts.md) | 新建 / 编辑 / 测试连接 / 删除主机，SSH 密钥，指纹校验，导入导出 |
| [04 交互式终端](manual/04-terminal.md) | 多标签会话、心跳保活、搜索、字体主题、折叠与专注模式、右键与 tmux |
| [05 文件管理](manual/05-files.md) | SFTP 浏览、上传下载、压缩解压、权限、CodeMirror 在线编辑与预览 |
| [06 软件中心](manual/06-software.md) | Claude Code / Codex / npm / Node 等一键安装与版本选择 |
| [07 网盘 / 对象存储](manual/07-storage.md) | S3 兼容连接、上传下载、分享链接、远程传输、定时备份 |
| [08 端口转发与批量执行](manual/08-forwards-batch.md) | 本地/远程/SOCKS5 隧道、多主机并发命令、历史 |
| [09 快捷命令与会话记录](manual/09-snippets-audit.md) | 命令库与发送、审计筛选、终端录制回放、命令面板 |
| [10 Nginx 运维 / 建站 / SSL / 统计](manual/10-nginx.md) | Nginx 面板、建站向导、SSL 证书、访问统计 |
| [11 应用管理与计划任务](manual/11-apps-cron.md) | Node/Java/Go/Python 应用托管、cron / systemd timer |
| [12 Docker 与数据库](manual/12-docker-db.md) | 容器/镜像/网络/卷管理、PostgreSQL/MySQL 控制台与备份 |
| [13 监控告警与 fail2ban](manual/13-monitor.md) | 指标趋势、阈值规则、Webhook、告警历史、fail2ban |
| [14 登录鉴权与主机密钥](manual/14-security.md) | 登录、修改密码、API 令牌、会话、SSH 主机密钥 TOFU |
| [15 系统设置配置中心](manual/15-settings-center.md) | 常用 / 安全（TOTP、授权 IP、BasicAuth）/ 界面 / 告警 / 备份还原 |
| [16 安全卫士（宿主机安全）](manual/16-shield.md) | 防火墙、SSH 管理、安全评分、网站安全、安全检测、违规词、PHP、入侵防御、系统加固、扫描感知 |
| [17 Bots 智能体工作台](manual/17-wenyu-bots.md) | Bot、聊天、任务分派、Needs you 审批、项目与工作区、设置 |
| [18 插件管理](manual/18-plugins.md) | 内置/外部插件、示例插件、sidecar、主题与命令贡献 |
| [19 桌面端与 Windows 版](manual/19-desktop.md) | Windows 原生 WebView2 桌面端、安装包与便携版 |
| [20 部署与 Linux 一键安装](manual/20-deploy.md) | systemd、deb/tar.gz、Docker、环境变量、备份恢复 |
| [21 NEBULA Deploy 使用指南](manual/21-nebula-deploy.md) | 让 AI 帮你发布应用：令牌、发布/回滚/预热、一键恢复、数据库、域名 HTTPS、运维（用量/批量/Webhook/维护任务） |

## 截图约定

- 截图位于 `docs/screenshots/<模块>/`，命名 `序号-说明.png`。
- 每张截图右上角的小徽标为功能分类（核心 / 插件），界面文字全部为中文。
- 移动端截图统一为 390×844，桌面端为 1440×900。
