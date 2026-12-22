# NEBULA Console · 星云 SSH 终端管理控制台

> 一个「赛博朋克 / 任务控制中心」风格的高科技 Web SSH 终端管理与运维控制台。
>
> 📖 **[软件使用手册（含全部功能真实操作截图）](docs/manual/README.md)** · 在线文档：https://wenyu-tian.github.io/easy-server-tool/

>
> **Go 单二进制架构**：后端 `cmd/nebula`（Go 1.27）提供 REST API + `/ws/terminal` WebSocket 网关，`//go:embed` 内嵌 Vite 构建的静态 SPA，全部数据存于单文件 SQLite `nebula.db`（WAL 模式，纯 Go 驱动 `modernc.org/sqlite`，无 CGO）。**运行时不再需要 Node.js**（仅构建前端时需要 npm）。主机凭据使用 **AES-256-GCM** 加密存储。
>
> **桌面端与跨平台打包**：`cmd/nebula-desktop` 可在 Windows / macOS / Linux 上作为本地桌面应用运行（原生 WebView 窗口，或 Chrome/Edge `--app` 浏览器应用模式），并提供 `.deb` / `.tar.gz` / Inno Setup `.exe` / `.app`+`.dmg` 打包脚本与 GitHub Actions 三平台发布工作流 —— 详见 **[docs/DESKTOP.md](docs/DESKTOP.md)**。
>
> ```bash
> # 桌面端快速构建（Linux/macOS）
> npm ci && scripts/build-desktop.sh      # → dist/bin/*、dist/desktop/*.deb、*.tar.gz、*.zip
> node scripts/verify-desktop.mjs         # 交叉编译 + 无头/webview 运行 + 打包产物校验
> ```
>
> **部署与交付**：提供多阶段 `Dockerfile`、`docker-compose.yml`、systemd 单元（`deploy/systemd/`）与 GitHub Actions CI，详见 **[docs/DEPLOYMENT.md](docs/DEPLOYMENT.md)**（部署 / 反代 HTTPS / 升级 / 故障排查）、**[docs/SECURITY.md](docs/SECURITY.md)**（威胁模型与安全加固）、**[docs/CI.md](docs/CI.md)**（CI 工作流与本地复现）。
>
> ```bash
> # Docker 快速运行（数据持久化在命名卷 nebula-data，端口 3000）
> docker compose up -d --build
> # 或手动构建运行
> docker build -t nebula-console:latest . && docker run -d -p 3000:3000 -v nebula-data:/data nebula-console:latest
> ```

![仪表盘](docs/screenshots/W-01-dashboard.png)

---

## ✨ 功能总览

| 模块 | 能力 |
| --- | --- |
| 🖥 **主机管理** | 添加 / 编辑 / 删除 SSH 主机：名称、地址、端口、用户名、密码或私钥（含 passphrase）、分组、霓虹标识色、备注；侧栏搜索、分组筛选、状态总览（在线 / 离线 / 未检测）；一键「测试连接」并显示延迟与远端内核；编辑时凭据留空并保持 `keepSecret` 即保留原密文。**任何接口都不会把密码或私钥明文（或密文）返回给浏览器**，仅返回 `hasPassword` / `hasKey` / `hasPassphrase` 标记。 |
| 💻 **交互式终端** | 基于 xterm.js（WebGL 渲染，失败自动回退 Canvas）+ fit / search / web-links 插件；**多标签并发会话**（CSS 隐藏保持常驻）；标签状态点（连接中 / 已连接 / 失败 / 已断开）；终端内搜索、复制、粘贴、清屏、断开 / 重连；状态栏显示连接状态、`user@host:port`、`列 × 行`、WebSocket 延迟、会话时长、心跳保活计数、渲染器类型。服务端经 `/ws/terminal` 用 `golang.org/x/crypto/ssh` 建立 PTY Shell，带 **四层心跳保活**（SSH keepalive / Shell NUL / WebSocket Ping-Pong / 空闲超时）。 |
| 📁 **SFTP 文件管理** | 按主机浏览远程目录：面包屑、路径输入、双击进入目录、按文件类型着色图标、大小 / 修改时间 / 权限；多文件流式上传（文件选择 + 拖拽，XMLHttpRequest 实时进度条）；流式下载（大文件友好）；目录流式打包 zip 下载；新建文件夹、重命名、删除（带确认框）、显示/隐藏隐藏文件、文本预览。基于 `github.com/pkg/sftp`。 |
| 🚀 **软件中心（一键安装）** | 13 款工具：**Claude Code**（`@anthropic-ai/claude-code`）、**Codex CLI**（`@openai/codex`）、**Node.js LTS（nvm，含 npm）**、pnpm、Yarn、Git、ripgrep、jq、curl、wget、tmux、htop、Docker。选择已保存主机 → 一键检测全部工具（已安装徽标 + 版本 + 路径 + 平台 / 包管理器 / sudo 能力）→ 安装输出以 **NDJSON 流**实时写入终端风格日志查看器；已安装工具幂等校验跳过；自动处理 sudo（root / 免密 sudo / 无 sudo 时安装到用户目录并给出明确提示）；适配 apt 并提供 dnf / yum / apk / pacman 回退。 |
| ☁️ **网盘（对象存储）** | S3 兼容存储连接的浏览 / 上传 / 下载 / 预签名分享 / 重命名 / 删除 / 新建目录；远程主机目录与存储桶之间的双向传输（`to-cloud` / `from-cloud`），可取消并实时查看进度日志；定时备份任务与调度器（`STORAGE_SCHEDULER_INTERVAL_MS`）。基于 `minio-go/v7`。 |
| 🔀 **端口转发** | 本地（`-L`）/ 远程（`-R`）/ 动态 SOCKS5（`-D`）隧道规则的创建、启停、重启、自动启动（`autoStart`）、端口冲突检测、状态与流量统计（连接数 / 字节数）、审计；删除主机时自动停止其规则。 |
| 🧩 **批量执行** | 向多台主机并发下发命令（可配置并发度与超时），实时轮询每台主机状态与输出，支持取消、结果汇总与导出；历史记录持久化到 SQLite（保留最近 50 条，重启后恢复，运行中任务会被标记中断）。 |
| 📊 **仪表盘** | 控制台宿主机 CPU / 内存 / 磁盘 / 负载实时指标（3 秒轮询，SVG 趋势图）、主机在线统计与分组聚合、最近会话、快捷入口、主机健康列表（可展开通过 SSH 拉取远端 `uptime` / `free -m` / `df -h /` 指标）。 |
| ⚡ **快捷命令** | 保存常用命令（名称、命令、描述、分类、标签、是否自动回车、发送或仅复制模式），支持搜索 / 分类 / 标签筛选，一键发送到活动终端或复制到剪贴板；内置 10 条预设（`POST /api/snippets/seed`，幂等）。 |
| 📜 **会话记录 / 审计** | 记录终端连接 / 断开 / 失败、主机测试、文件上传下载删除、软件安装、端口转发、批量执行、网盘操作、快捷命令与主机变更等事件；可按主机 / 类型 / 关键字筛选、分页、清空；终端会话输出录制到 SQLite `session_logs` 表（保留最近 2000 条审计事件），可在「会话记录」查看 / 下载，活动会话可终止。 |
| ⌨️ **全局命令面板** | `Ctrl/Cmd+K`（或顶栏按钮）唤起：搜索主机、页面、快捷命令与操作，支持键盘上下选择、Enter 执行、Esc 关闭、分组与键帽提示。 |
| 🎨 **终端外观设置** | 顶栏 / 终端面板入口打开「终端外观设置」：主题预设（nebula / matrix / light / 自定义背景色）、字号缩放（`Ctrl+=` / `Ctrl+-` / `Ctrl+0`）、字体族、光标样式与闪烁；设置即时生效并持久化到 SQLite（`GET/PATCH /api/settings`），跨刷新/重启保留。 |
| 📐 **折叠界面与专注模式** | 终端标签栏 / 头部栏 / 状态栏 / 侧栏可分别折叠，一键进入专注（zen）模式；布局自动重新 fit xterm 行列，窄屏自适应。 |
| 🖱 **右键菜单 + tmux 快捷操作** | 主机卡片、终端标签、终端区域右键上下文菜单：连接 / 文件 / 编辑 / 复制 / 关闭标签等快捷操作；终端内 tmux 快捷操作（新建会话 / 窗口、列出会话、发送命令、分离等）经 SSH 执行（`internal/api/tmux.go` + `components/context/**`）。 |
| 🔢 **软件中心版本选择** | npm 工具（pnpm / Claude Code / Codex 等）、Node.js（nvm）、apt 工具（jq / htop 等）支持选择/输入版本（`GET /api/install/versions`：latest、tags、版本列表、apt candidate、nvm LTS）；安装/切换版本经白名单校验后执行并写入审计。 |
| 🌐 **Nginx 运维面板（内置插件）** | 内置 native 插件 `nginx`：软件中心一键安装 nginx；可视化运维面板（`NginxPanel`）提供服务状态/启停/重载/配置测试、站点管理（5 种模板、`nginx -t` 校验、失败自动回滚、备份）、主配置编辑、access/error 日志查看、upstream 上游解析、主机搜索切换。远程操作全部经 SSH，非 root 需免密 sudo。API：`/api/plugins/nginx/api/*`（`internal/nginx/**`、`components/panels/nginx/**`、`docs/GO-nginx.md`）。**说明**：该插件依赖插件系统宿主（`internal/plugins/**`、`/api/plugins*` 路由与 `components/plugins/**`，在本迭代插件系统合并后完整生效；单独构建 `d5c2949` 基线需补该包才能编译）。 |

| 🚀 **NEBULA Deploy（AI 应用发布，内置插件）** | 给 AI 用的服务器发布层（内置 native 插件 `nebula-deploy`，面板 `DeployPanel`）：AI 在本地 `nebula pack` 构建并试运行验证，只通过受控工具（CLI / 本地 MCP / 服务端 MCP / Console 状态页）把不可变 `.ndpack` 产物发布到服务器 —— 版本化 `releases/vN` + 蓝绿切换 + 健康检查失败自动回滚；任意版本回滚与多版本预热预览；发布前自动快照（数据目录 + 托管库 dump），失败可「恢复到发布前」一键还原代码与数据（Console 二次确认）；托管 PostgreSQL/MySQL 与外部数据库（连接串加密、只读查询脱敏）、每日备份与保留策略；绑定域名 + certbot 自动 HTTPS 与续期；真实 Docker（镜像缓存/预热/离线导入）与 systemd 隔离运行时；分段/断点上传与产物去重；事务化迁移与 dry-run/plan；应用配额/磁盘监控、项目与批量发布；Webhook 事件（HMAC 签名、指数退避重试）、SSE 实时部署日志与待确认推送；令牌权限档/应用作用域/操作细粒度与轮换；全程审计与脱敏，AI 永不获得 shell/SSH/写库/读密钥能力。文档：[使用指南](docs/manual/21-nebula-deploy.md) · [技术文档](docs/GO-nebula-deploy.md) · [契约](docs/designs/ai-deploy-plugin/CONTRACT.md)。 |

其它细节：深色高科技主题（玻璃拟态面板、渐变描边、网格与光晕背景、霓虹状态点、平滑微动画）、全中文界面（保留英文技术术语）、sonner Toast 通知、空状态引导、移动端抽屉侧栏与窄屏适配、`Alt+1..9` 快速切换模块、`prefers-reduced-motion` 支持、favicon。

---

## 🧱 技术栈与架构

```
┌──────────────────────────── 浏览器（单页应用） ────────────────────────────┐
│  Vite + React 19 + TypeScript + Tailwind CSS v4 + Radix UI + xterm.js     │
│  （src/ · components/ · lib/，构建产物 dist/web/ → go:embed webui_dist/）  │
└───────────────────────────────┬───────────────────────────────────────────┘
                                │ 同源 HTTP /api/*  +  WebSocket /ws/terminal
┌───────────────────────────────▼───────────────────────────────────────────┐
│  Go 1.27 单二进制  cmd/nebula（internal/api · internal/config）            │
│   ├─ net/http ServeMux（方法+路径路由，JSON API，安全响应头，SPA fallback）│
│   ├─ gorilla/websocket 终端网关（PTY、心跳、录制、会话 Hub）               │
│   ├─ golang.org/x/crypto/ssh + pkg/sftp（SSH / SFTP / 端口转发 / 批量）    │
│   ├─ minio-go/v7（S3 兼容对象存储）                                        │
│   ├─ internal/crypto  AES-256-GCM（enc:v1:iv:tag:cipher，兼容旧 Node 格式）│
│   ├─ internal/store   SQLite（modernc.org/sqlite，纯 Go 无 CGO，WAL）      │
│   └─ internal/installer · internal/storage · internal/sshpkg · internal/sftpfs │
└───────────────────────────────┬───────────────────────────────────────────┘
                                │
                  <DATA_DIR>/nebula.db（+ -wal / -shm，单文件）
```

- **后端**：Go 1.27 标准库 `net/http`（1.22+ 方法+路径模式路由）、`github.com/gorilla/websocket`、`golang.org/x/crypto/ssh`、`github.com/pkg/sftp`、`github.com/minio/minio-go/v7`、`modernc.org/sqlite`（内置 SQLite，`PRAGMA journal_mode=WAL`、`synchronous=NORMAL`、`foreign_keys=ON`、`busy_timeout=5000`）。
- **前端**：Vite 8 + React 19 + TypeScript 5.9、Tailwind CSS v4（`@tailwindcss/vite`）、Radix UI 原语、自研 `components/ui/*` 组件、lucide-react 图标、sonner Toast、`@xterm/xterm` + fit / search / web-links / webgl 插件、`@fontsource-variable/geist(-mono)` 与 JetBrains Mono。
- **桌面端**：`cmd/nebula-desktop` 进程内复用 `internal/api` + `internal/store`，默认随机回环端口；原生窗口通过 `webview_go`（`-tags desktop` + CGO）实现，默认纯 Go 构建回退为 Chrome/Edge `--app` 应用窗口或系统浏览器。详见 [docs/DESKTOP.md](docs/DESKTOP.md)。
- **持久化**：全部数据在 `<DATA_DIR>/nebula.db` 的专用表中（`hosts`、`snippets`、`sessions`、`session_logs`、`audit_events`、`settings`、`meta`、`forwards`、`batch_history`、`storage_connections`、`storage_backups`、`storage_jobs`、`kv`），**不再生成任何 JSON 文件**。目录权限 `0700`。

---

## 🚀 快速开始

环境要求：**Go ≥ 1.27**；构建前端需要 Node.js **≥ 20.9**（推荐 22 / 24）与 npm；如需真实 SSH / SFTP 验证，本机需有可登录的 sshd（如 `ssh -i ~/.ssh/id_ed25519 ubuntu@127.0.0.1 true`）。

```bash
# 1. 安装前端依赖并构建静态 SPA（输出 dist/web/，同步到 cmd/nebula/webui_dist/ 供 go:embed 嵌入）
npm install
npm run build:web

# 2. 构建 Go 单二进制（产物内嵌前端与 SQLite 驱动，无运行时依赖）
go build -o nebula ./cmd/nebula

# 3. 启动（默认 http://127.0.0.1:3000，数据目录 ./data）
./nebula
# 自定义端口 / 地址 / 数据目录 / 启动后打开浏览器
./nebula -port 3100 -host 127.0.0.1 -data-dir /var/lib/nebula -open
```

开发模式（前端热更新 + Vite 代理 `/api` 与 `/ws` 到 Go 后端）：

```bash
# 终端 1：启动 Go 后端（http://127.0.0.1:3000）
go run ./cmd/nebula -port 3000 -data-dir ./data

# 终端 2：启动 Vite 开发服务器（http://localhost:5173，代理 /api 与 /ws）
npm run dev:web      # 等价于 npm run dev / vite
```

> 也可直接 `go run ./cmd/nebula` 使用仓库中已构建/已内嵌的前端（无 `dist/web` 时回退到 `cmd/nebula/webui_dist` 内嵌产物）。
> 发布二进制前请先执行 `npm run build:web`，否则内嵌的只是 `placeholder.txt`（无页面）。

生产部署（Docker / Docker Compose / 二进制 + systemd / HTTPS 反向代理）请阅读 **[docs/DEPLOYMENT.md](docs/DEPLOYMENT.md)**；常用 Makefile 目标：

```bash
make web          # 构建前端并同步嵌入目录
make build        # 构建带版本号的静态二进制 dist/bin/nebula-linux-amd64
make run          # 本地运行（默认 http://127.0.0.1:3000）
make test vet fmt # Go 测试 / 静态检查 / 格式化
make verify       # 自动发现并运行 scripts/verify-*.mjs 总集成验证
make docker       # 构建容器镜像 nebula-console
make help         # 查看全部目标
```

### CLI 参数（`nebula`）

| 参数 | 默认 | 说明 |
| --- | --- | --- |
| `-port N` | `$PORT` 或 `3000` | HTTP / WebSocket 监听端口 |
| `-host ADDR` | `$HOST` 或 `127.0.0.1` | 监听地址（对局域网开放可设 `0.0.0.0`） |
| `-data-dir DIR` | `$NEBULA_DATA_DIR` / `$DATA_DIR` 或 `./data` | 数据目录（不可写时回退到 `<用户配置目录>/nebula-console/data`） |
| `-open` | `false` | 启动后用默认浏览器打开界面 |

桌面端 `nebula-desktop` 另有 `-browser`、`-no-open`、`-version`，默认端口 `0`（随机回环端口），详见 [docs/DESKTOP.md](docs/DESKTOP.md)。

### 首次使用

1. 点击左侧「添加主机」，填写名称、地址、端口、用户名与密码或私钥。
2. 保存后可点击卡片上的 ⚡ 一键「测试连接」。
3. 点击「连接终端」打开交互式终端；点击 📁 打开该主机的 SFTP 文件管理；在「软件中心」选择主机后可一键检测并安装 Claude Code / Codex / Node.js 等工具。
4. 按 `Ctrl+K` 可随时搜索主机、页面与快捷命令。

---

## 🔐 配置：环境变量与 `.env`

配置来自进程环境变量；同时启动时会从当前工作目录读取 `.env` 与 `.env.local`（不覆盖已存在的环境变量，已被 `.gitignore` 忽略；`.env.example` 为模板）。使用 `-data-dir` / `DATA_DIR` 时请留意 `.env.local` 仍按**当前工作目录**读取。

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `PORT` | `3000` | HTTP / WebSocket 监听端口（`-port` 优先） |
| `HOST` | `127.0.0.1` | 监听地址（`-host` 优先） |
| `DATA_DIR` / `NEBULA_DATA_DIR` | `./data` | 数据目录；`NEBULA_DATA_DIR` 优先（桌面端推荐），`-data-dir` 优先级最高 |
| `CONSOLE_ENCRYPTION_KEY` | 自动生成 | 凭据加密主密钥：64 位 hex 或 32 字节 base64，其它字符串经 SHA-256 派生。留空时首次启动自动生成 32 字节随机密钥并写入 SQLite `meta.encryption_key`（已设置环境变量时也会持久化到 meta，便于重启后不依赖环境变量解密）。**请备份 `nebula.db`**：密钥丢失后已保存的凭据无法解密 |
| `NEBULA_WEB_DIR` | 未设置 | 显式指定前端静态目录（优先于内嵌 `webui_dist` 与 `./dist/web`；开发调试用） |
| `NEBULA_VERSION` | `2.0.0-go` | `/api/health` 返回的 `version` 字段 |
| `SSH_KEEPALIVE_INTERVAL_MS` | `15000` | SSH 传输层 `keepalive@openssh.com` 心跳间隔（`0` 关闭） |
| `SSH_KEEPALIVE_COUNT_MAX` | `5` | 连续多少次心跳无响应判定连接断开 |
| `SHELL_HEARTBEAT_INTERVAL_MS` | `60000` | 会话层心跳：用户无输入达到该间隔后向远端 PTY 发送单个不可见 NUL 字节并推送 `heartbeat` 帧（`0` 关闭） |
| `WS_PING_INTERVAL_MS` | `30000` | WebSocket 协议层 ping 间隔（`0` 关闭） |
| `WS_PONG_TIMEOUT_MS` | `90000` | 超过该时长未收到 pong / 客户端消息则终止失效连接 |
| `SESSION_IDLE_TIMEOUT_MS` | `1800000` | 会话空闲上限（30 分钟） |
| `SESSION_RECORDING` | `true` | 是否录制终端输出到 SQLite `session_logs` 表（设 `false` 关闭） |
| `SESSION_RECORD_LIMIT` | `200000` | 单会话录制字符上限（超出标记 `logTruncated`） |
| `STORAGE_SCHEDULER_INTERVAL_MS` | `30000` | 网盘定时备份调度器检查间隔（最小 300，最大 3600000） |
| `NEBULA_STORAGE_TEST_MODE` | 未设置 | 设为 `1` 时调度器最小间隔放宽到 1 分钟、备份测试专用（验证脚本用） |
| `NEBULA_BROWSER` / `NEBULA_NO_BROWSER` | 未设置 | 桌面端 `--browser` 模式：指定浏览器可执行文件 / 设为非空时不自动拉起浏览器（测试用） |

---

## 🛡 数据与安全

- **SQLite 单文件**：数据位于 `<DATA_DIR>/nebula.db`（伴随 `nebula.db-wal`、`nebula.db-shm` 属正常现象）。备份只需在停服后拷贝 `nebula.db*`（或使用 SQLite 在线备份）；迁移/恢复后重新启动即可。桌面端默认数据目录为平台用户配置目录（见 [docs/DESKTOP.md](docs/DESKTOP.md)）。
- **凭据加密**：主机密码、私钥、passphrase 使用 **AES-256-GCM**（随机 12 字节 IV + 16 字节认证标签）加密为 `enc:v1:<iv_b64>:<tag_b64>:<cipher_b64>` 后写入 `hosts` 表（与旧 Node 版格式完全兼容，可直接解密旧库密文）。明文永远不会离开服务端：`GET /api/hosts` 等接口只返回 `hasPassword` / `hasKey` / `hasPassphrase` 布尔标记。编辑主机时留空并保持 `keepSecret` 即沿用旧密文；切换认证方式需要重新填写凭据。网盘连接的 `secret_access_key` 同样加密存储。
- **密钥来源**：`CONSOLE_ENCRYPTION_KEY` 环境变量 → SQLite `meta.encryption_key` → 首次启动自动生成并写入 `meta`。损坏/非法的密文（格式错误、IV/tag 长度不符、密钥不匹配）会返回中文错误而不是崩溃。
- **私钥不出服务端**：终端 WebSocket 只接受 `hostId` 与窗口尺寸，服务端根据 `hostId` 解密凭据后自行建立 SSH 连接，客户端无法指定任意目标或注入凭据。
- **会话安全**：会话 ID 由服务端生成并登记在活动会话 Hub；WebSocket 断开后立即结束远程 Shell 并清理；无效 `hostId` 返回关闭码 `4404` 与中文错误帧；管理员可通过 `DELETE /api/sessions/{id}` 终止活动会话。
- **输入与路径**：SFTP 路径统一规范化（拒绝空字节、`..` 越界与非法文件名），单次上传 / 删除 / 打包数量有上限；安装工具为固定白名单脚本，不拼接用户输入；主机表单与 API 均做字段校验（中文错误 + `errors` 数组）。
- **安全响应头**：`X-Content-Type-Options: nosniff`、`X-Frame-Options: SAMEORIGIN`、`Referrer-Policy: same-origin`；API 响应 `Cache-Control: no-store`，带哈希的 `assets/*` 长缓存。
- **定位**：本控制台面向本机 / 可信内网运维场景，**未内置登录鉴权**。如需暴露到公网，请置于带认证的反向代理（并启用 HTTPS/WSS）或 VPN 之后。
- **安全文档**：完整的威胁模型、主密钥管理、SSH 主机密钥策略（当前基线 `InsecureIgnoreHostKey`，安全分支合并后支持 TOFU/strict）、插件安全与部署加固见 **[docs/SECURITY.md](docs/SECURITY.md)**。
- `data/`、`.env.local` 均已加入 `.gitignore`，仓库中不包含任何密钥或运行数据。

---

## 🫀 终端心跳保活设计

长时间无操作的 SSH 会话容易被服务器 `ClientAliveInterval` 或中间网关断开，Go 后端实现了四层保活：

1. **SSH 传输层**：`SSH_KEEPALIVE_INTERVAL_MS`（默认 15 s）周期发送 `keepalive@openssh.com` 全局请求，连续 `SSH_KEEPALIVE_COUNT_MAX`（默认 5）次无响应即关闭连接，会话标记 `error` 并提示中文原因。
2. **会话层（Shell 通道）**：每 `SHELL_HEARTBEAT_INTERVAL_MS`（默认 60 s）检查一次，仅当用户在该窗口内**没有输入**时，经 SSH 通道向 PTY stdin 写入单个 `NUL (0x00)` 字节（bash / readline 忽略，不回显、不进入录制、不污染滚动缓冲），同时向浏览器发送 `{ type: "heartbeat", ts, count, intervalMs }` 帧。
3. **WebSocket 层**：每 `WS_PING_INTERVAL_MS`（默认 30 s）发送协议层 Ping 并跟踪 Pong；超过 `WS_PONG_TIMEOUT_MS` 无活动则终止死连接；浏览器端另有 JSON `ping/pong` 测量往返延迟。
4. **空闲超时**：`SESSION_IDLE_TIMEOUT_MS`（默认 30 分钟）无任何活动时自动断开并记录 `closeReason`。

终端状态栏实时显示「心跳保活 · 每 Ns (次数)」指示与最后心跳时间；连接意外断开后标签保留为「已断开 / 连接失败」状态并提供「重连」按钮。

---

## 🏗 目录结构

```
.
├── cmd/
│   ├── nebula/                 # 核心服务器入口（内嵌 webui_dist；-port/-host/-data-dir/-open）
│   │   └── webui_dist/         # 前端产物嵌入目录（placeholder.txt 占位；构建后生成 index.html/assets/）
│   └── nebula-desktop/         # 桌面启动器（原生 webview 或浏览器 app 模式）
├── internal/
│   ├── api/                    # HTTP 路由与全部处理器：server.go、handlers_core.go（主机/快捷命令/审计/会话）、
│   │                           # dashboard.go、terminal.go + ws_terminal.go、files*.go、install.go、forward*.go、
│   │                           # batch.go、storage.go、disk_*.go、stub_misc.go（Shutdown）
│   ├── config/                 # 环境变量 / .env 加载与默认值
│   ├── crypto/                 # AES-256-GCM（enc:v1: 格式，兼容旧 Node 密文）+ 单元测试
│   ├── store/                  # SQLite 持久层（hosts/snippets/audit/sessions/settings/forwards/batch/storage/kv）+ 单元测试
│   ├── models/                 # 前后端共享的 JSON 数据模型
│   ├── sshpkg/                 # x/crypto/ssh 封装：拨号、keepalive、Exec、PTY Shell、SFTP、错误中文化
│   ├── sftpfs/                 # SFTP 路径规范化、自然排序、递归删除、zip 打包
│   ├── installer/              # 软件中心目录与安装脚本（apt/nvm/npm 等）
│   └── storage/                # 网盘引擎：S3 连接、对象操作、远程互传、定时备份调度
├── src/                        # Vite 入口（main.tsx、App.tsx）与全局样式
├── components/                 # React 组件：layout、hosts、terminal、panels/{dashboard,files,software,storage,forward,batch,snippets,audit}、ui、CommandPalette
├── lib/                        # 纯前端共享模块（api、utils、types、dashboard、audit-shared、batch/types、storage/types 等）
├── scripts/
│   ├── verify-*.mjs            # 自动发现的模块验证脚本（core / terminal / files / settings / batch / forward /
│   │                           # storage / install / install-versions / nginx / web 等；新增脚本放入即被调度）
│   ├── verify-all.mjs          # 总集成验证入口：自动发现 scripts/verify-*.mjs，顺序运行并汇总 PASS/FAIL/SKIP
│   ├── ui-verify.mjs           # Playwright 全流程浏览器验收 + 截图（docs/screenshots/go/）
│   ├── build-desktop.sh        # 三平台交叉编译 + 安装包打包
│   ├── build-sample-plugins.mjs # （插件系统合并后）打包 examples/plugins 示例 zip
│   └── sync-webui.mjs / sync-desktop-web.mjs   # dist/web → 嵌入目录
├── deploy/
│   ├── systemd/nebula.service  # systemd 单元（非 root、只读系统、StateDirectory、Restart=on-failure）
│   └── systemd/nebula.env.example  # /etc/nebula/nebula.env 模板
├── docs/
│   ├── DEPLOYMENT.md           # 部署（二进制+systemd / Docker / Compose / Nginx HTTPS 反代 / 备份升级 / 环境变量 / 排查）
│   ├── SECURITY.md             # 威胁模型、加密与密钥、SSH 主机密钥、鉴权、插件安全、加固清单
│   ├── CI.md                   # CI 工作流（go / web / integration）、desktop-release、本地复现
│   ├── DESKTOP.md              # 桌面端与跨平台打包（三平台产物 / CI）
│   ├── GO-nginx.md             # 内置 nginx 插件（API / 安全 / 测试 / 验证结果）
│   ├── GO-core.md              # 核心单元测试与验证结果（本模块）
│   ├── GO-terminal.md / GO-files.md / GO-install.md / GO-forward.md / GO-batch.md / GO-storage.md / GO-frontend.md
│   │   / GO-appearance.md / GO-collapse.md / GO-context-tmux.md / GO-dialogs.md
│   ├── PLUGIN-SDK.md           # （插件系统合并后）插件清单 / 贡献点 / Sidecar 协议
│   └── screenshots/            # W-*.png（Vite 联调）、go/*.png 与各模块 UI 截图
├── examples/plugins/           # （插件系统合并后）示例插件：theme-neon（数据型）、hello-panel（iframe）、sysinfo-sidecar（Sidecar）
├── internal/nginx/             # 内置 native 插件 nginx：配置解析、校验、脚本、SSH 操作、HTTP handler、单测
├── internal/plugins/           # （插件系统合并后）插件管理器、清单校验、zip 安全解压、Sidecar 进程托管、builtin 注册表
├── components/panels/nginx/    # Nginx 运维面板组件（主机组合框、状态条、站点/配置/日志/上游标签页、模板对话框）
├── components/context/         # 主机 / 终端 / 标签右键菜单与 tmux 快捷操作
├── components/settings/        # 终端外观设置面板
├── packaging/                  # Linux .desktop / deb、Windows Inno Setup、macOS Info.plist、图标
├── Dockerfile / .dockerignore / docker-compose.yml   # 容器化部署（多阶段：node 24 构建前端 → go 1.27 静态编译 → alpine 运行时，非 root 10001）
├── .github/workflows/ci.yml    # CI：gofmt/vet/build/test -race、tsc/build:web、集成 verify-all（sshd + nginx/tmux/jq + Playwright）
├── .github/workflows/desktop-release.yml   # 三平台构建与 Release 工作流
├── data/                       # 默认运行时数据目录（gitignored）
├── Makefile、.env.example、.gitignore、package.json、vite.config.ts、go.mod、README.md
```

---

## ✅ 自动化验证

### 1. Go 单元测试

```bash
go test ./internal/...            # crypto + store + api 核心 HTTP（含真实 SSH 测试，sshd 不可用时自动跳过）
go test ./internal/api -run TestCore -v
```

- `internal/crypto`：加解密往返（ASCII / 中文 / emoji / 长文本 / 空白）、随机 IV、空串与明文透传、已加密不二次加密、**与 Node 兼容格式**的固定向量（hex / base64 / 任意字符串派生密钥）、错误密钥与损坏密文报错（含 IV/tag 长度校验，防止 `gcm.Open` panic）、密钥自动生成与持久化。
- `internal/store`：临时目录打开 SQLite（WAL / foreign_keys 校验）、重开数据仍在、hosts CRUD 与校验、**密文落库不含明文**、public 视图无密钥、`keepSecret` 与认证方式切换、snippets CRUD + tags 规范化 + 长度校验、audit 写入规范 / 筛选 / 分页 / counts / 清空 / 2000 条裁剪、sessions upsert/合并/list/日志读写删、settings、meta/kv。
- `internal/api`：用 `httptest.NewServer(srv.Handler())` 测试 `/api/health`、SPA fallback、安全响应头、`/api/hosts` CRUD + `test`（127.0.0.1 真实 SSH：成功 / 错误凭据 / 离线）、`/api/snippets` CRUD + seed、`/api/audit`、`/api/sessions` + 日志下载、`/api/dashboard/overview` 字段齐备与排序、`/api/dashboard/host-stats`（真实 SSH 远程指标 + 缺失参数）。

### 2. 端到端脚本（全部位于 `scripts/`）

| 脚本 | 覆盖内容 | 运行方式 |
| --- | --- | --- |
| `verify-core.mjs` | 核心 API：health / 静态 SPA / 主机 CRUD + 真实 SSH test / SQLite 落库扫描（`node:sqlite` 直读，密文 `enc:v1:`、无明文、无 JSON）/ 快捷命令 CRUD + seed / 审计筛选分页清空 / 仪表盘 overview + host-stats / 会话日志 / **重启后无环境变量密钥仍可解密** / 数据目录清理 | `node scripts/verify-core.mjs`（自动构建 `/tmp/nebula-core`，`PORT=3191`） |
| `verify-terminal.mjs` | WebSocket 终端：PTY、回显、心跳、resize、ping/pong、断线、录制日志、多标签、错误码 | `node scripts/verify-terminal.mjs`（端口 3199） |
| `verify-files.mjs` | SFTP：list / download / upload / mkdir / rename / delete / zip / 审计 | 需先启动服务：`BASE_URL=http://127.0.0.1:3198 node scripts/verify-files.mjs` |
| `verify-install.mjs` | 软件中心：13 工具清单、检测、NDJSON 流、校验安装、真实安装、取消、审计 | 需先启动服务：`BASE_URL=http://127.0.0.1:3197 node scripts/verify-install.mjs` |
| `verify-forward.mjs` | 端口转发：local / remote / SOCKS5、冲突、自动启动、审计 | `node scripts/verify-forward.mjs`（端口 3196） |
| `verify-batch.mjs` | 批量执行：并发、超时、取消、截断、历史、重启恢复、审计 | `node scripts/verify-batch.mjs`（端口 3195） |
| `verify-storage.mjs` | 网盘：s3rver 联调、上传下载、远程互传、定时备份 | `node scripts/verify-storage.mjs`（端口 3194） |
| `verify-desktop.mjs` | 桌面端：三平台交叉编译、无头 / webview 运行、打包产物校验 | `node scripts/verify-desktop.mjs` |
| `verify-web.mjs` | Vite SPA × Go 后端 Playwright 联调（需先 `npm run build:web`） | 启动 Go 服务后 `node scripts/verify-web.mjs --base-url=http://127.0.0.1:3193` |
| `ui-verify.mjs` | 全流程浏览器验收（各面板交互 + 截图 → `docs/screenshots/go/`） | `node scripts/ui-verify.mjs` |
| `verify-settings.mjs` | 终端外观/设置 API：`GET/PATCH/PUT /api/settings` 合并语义、顶层键、校验、重启后 SQLite 持久化 | `node scripts/verify-settings.mjs`（端口 3191） |
| `verify-install-versions.mjs` | 软件中心版本选择：`/api/install/versions`（npm / nvm / apt）、非法版本 400、指定版本真实安装/切换、审计 | `node scripts/verify-install-versions.mjs`（端口 3188） |
| `verify-nginx.mjs` | 内置 nginx 插件后端：插件注册与贡献点、真实安装 nginx、服务操作、站点保存/校验/回滚/启停/删除、主配置、日志、上游、审计（需插件系统宿主合并后） | `node scripts/verify-nginx.mjs`（端口 3185） |
| `verify-*-ui.mjs` | Playwright UI 验收：外观设置、折叠/专注模式、右键菜单 + tmux、弹窗、版本选择、Nginx 面板等（截图到 `docs/screenshots/<模块>/`） | `node scripts/verify-settings-ui.mjs` 等 |
| **`verify-all.mjs`** | **总集成入口（自动发现）**：自动发现 `scripts/verify-*.mjs` 与 `ui-verify.mjs`，按类别（backend / ui / desktop）顺序运行，各用独立端口与临时 `DATA_DIR`，汇总 PASS / FAIL / SKIP 并写报告 | `node scripts/verify-all.mjs`；`--list`；`--only=core,web`；`--skip=desktop`；`--quick`；`--quiet`；`--no-build`；`--binary=`；`--timeout=600` |

```bash
# 总集成验证（推荐）
node scripts/verify-all.mjs                 # 自动发现并运行全部 scripts/verify-*.mjs（含 UI 与 desktop）
node scripts/verify-all.mjs --list          # 列出发现的模块（key / 类别 / 模式 / 端口 / 超时）
node scripts/verify-all.mjs --quick         # 快速模式：跳过 ui 与 desktop 类
node scripts/verify-all.mjs --only=core     # 只跑核心（支持模块 key 或类别：backend / ui / desktop）
node scripts/verify-all.mjs --skip=install  # 跳过指定模块 / 类别
node scripts/verify-all.mjs --quiet         # 仅输出汇总
```

`verify-all.mjs` 自动发现 `scripts/verify-*.mjs`（排除自身；`ui-verify.mjs` 作为 `ui` 类加入），**新增验证脚本无需改动入口**。开头先构建前端（非 `--no-build` 时执行 `npm run build:web`）与共享二进制 `go build -o /tmp/nebula-all ./cmd/nebula`；为需要外部服务的模块（`files` / `install` / `web`）在各自端口启动独立服务并在结束后停止清理；`forward` / `core` 复用共享二进制与独立数据目录；所有子进程注入 `NEBULA_AUTH_DISABLED=1`（兼容未来默认开启的登录鉴权；鉴权专属脚本自行移除）。UI 脚本找不到 Chromium 时记为 SKIP。结果写入 `/tmp/nebula-verify-all-report.json`（副本 `/tmp/nebula-verify-all-latest.json`），任一模块 FAIL 时退出码为 1。`package.json` 提供 `npm run verify:all` / `verify:quick` / `verify:list` / `verify:ui`。

> 新脚本约定与 CI 上的外部网络/依赖处理见 **[docs/CI.md](docs/CI.md)**。

---

## 🖼 界面截图

- Vite SPA 联调截图：`docs/screenshots/W-*.png`（`scripts/verify-web.mjs` 生成，含 `W-report.json`）。
- 全流程 UI 验收截图：`docs/screenshots/go/*.png`（`scripts/ui-verify.mjs` 生成，按阶段 a–h 命名，含 `report.json`）。
- 截图覆盖：仪表盘、主机对话框、终端多标签、文件管理、软件中心、网盘、端口转发、批量执行、快捷命令、会话记录、命令面板与 390 窄屏。

---

## 🖥 桌面端与打包

- 架构、参数、数据目录、构建与三平台安装包说明见 **[docs/DESKTOP.md](docs/DESKTOP.md)**。
- 一键构建：`npm ci && npm run build:web && scripts/build-desktop.sh`（或 `make package`）→ `dist/bin/*` 与 `dist/desktop/*`：
  - **Linux**：`nebula-console_<ver>_amd64.deb`、`nebula-console_<ver>_linux_<arch>.tar.gz`
  - **Windows**：`nebula-console_<ver>_windows_<arch>.zip`（便携包）、Inno Setup 脚本 `packaging/windows/nebula.iss`（CI 生成 `.exe`）
  - **macOS**：`nebula-console_<ver>_macos_<arch>.zip`（`NEBULA Console.app`；CI 生成 universal `.dmg`）
- CI：`.github/workflows/desktop-release.yml` 在 GitHub 上对 Linux / Windows / macOS 三平台矩阵构建，推送 `v*` tag 时自动创建 GitHub Release 并附带全部安装包。

---

## 🚢 部署、安全与 CI

- **[docs/DEPLOYMENT.md](docs/DEPLOYMENT.md)**：裸机二进制 + systemd（`deploy/systemd/nebula.service`、`nebula.env.example`）、Docker / Docker Compose（多阶段构建、非 root 10001、`/data` 卷、健康检查）、Nginx HTTPS 反向代理示例（WebSocket 升级 + `X-Forwarded-Proto`）、桌面端安装包、数据目录与备份、升级步骤、完整环境变量表、故障排查。
- **[docs/SECURITY.md](docs/SECURITY.md)**：威胁模型与安全边界、AES-256-GCM 与主密钥管理、凭据不出服务端、SSH 主机密钥策略（基线使用 `InsecureIgnoreHostKey`，W2 分支已计划/实现指纹记录与 TOFU 校验，合并后默认 `SSH_HOST_KEY_POLICY=accept-new`）、登录鉴权（W1 分支合并后默认开启；合并前部署到非可信网络须加反代 `auth_basic` + HTTPS 或 VPN）、插件安全、日志脱敏、漏洞报告与自检清单。
- **[docs/manual/README.md](docs/manual/README.md)**：**软件使用手册**（20 章，370+ 张真实操作截图，覆盖主机/终端/文件/软件中心/网盘/转发/批量/Nginx/SSL/统计/应用/计划任务/Docker/数据库/监控/鉴权/系统设置/安全卫士/Bots/插件/桌面端/Linux 一键安装），使用 mkdocs-material 发布到 GitHub Pages（`mkdocs.yml`、`.github/workflows/docs.yml`）。
- **[docs/GO-server-shield.md](docs/GO-server-shield.md)**：内置「安全卫士」插件 `server-shield`（宿主机安全防护 10 页签：防火墙 / SSH 管理 / 安全评分 / 网站安全 / 安全检测 / 违规词 / PHP / 入侵防御 / 系统加固 / 扫描感知）、架构与 `ss_*` 数据表、API 摘要、安全边界、Linux 一键安装（`scripts/install-linux.sh`、`deploy/systemd/nebula-shield.service`、`scripts/build-linux-install.sh` 产出 `.deb`/`.tar.gz`）、Windows 降级与验证/截图清单。
- **[docs/GO-nebula-deploy.md](docs/GO-nebula-deploy.md)**：内置「NEBULA Deploy」插件 `nebula-deploy`（给 AI 用的服务器发布层）：本地构建验证 `nebula pack` → 不可变 `releases/vN` + 蓝绿切换 + 健康检查/自动回滚 + 一键恢复（代码+数据，二次确认）、托管 PostgreSQL/MySQL、外部数据库、只读 `db_query` 脱敏、域名 HTTPS 状态机（真实 nginx + certbot 续期）、真实 Docker/systemd/fake 运行时与镜像缓存、分段/断点上传与产物去重、事务化迁移与 dry-run、应用配额与磁盘监控、项目与批量发布、Webhook（HMAC 签名/重试）、SSE 实时部署日志与待确认推送、版本列表/预热/指定版本回滚、`ndt_` 部署令牌作用域细化与轮换、本地 MCP/Skill 写入与 `install-ai`；小白使用指南见 `docs/manual/21-nebula-deploy.md`，设计契约见 `docs/designs/ai-deploy-plugin/CONTRACT.md`，v1 并行包集成指南见 `docs/designs/ai-deploy-plugin/V1-INTEGRATION.md`。
- **[docs/CI.md](docs/CI.md)**：`.github/workflows/ci.yml`（`go`：gofmt/vet/build/test -race；`web`：tsc/build:web；`integration`：本地 sshd + nginx/tmux/jq + Playwright Chromium 运行 `verify-all.mjs`，核心套件阻塞、扩展套件非阻塞并上传报告/截图 artifacts）与 `desktop-release.yml` 三平台发布说明，以及本地复现命令。

```bash
# Docker Compose 快速部署
export CONSOLE_ENCRYPTION_KEY="$(openssl rand -hex 32)"   # 请妥善备份该主密钥
docker compose up -d --build
curl -fsS http://127.0.0.1:3000/api/health

# 裸机 systemd 部署（详见 docs/DEPLOYMENT.md §4）
make web build && sudo install -m 0755 dist/bin/nebula-linux-amd64 /usr/local/bin/nebula
sudo install -m 0644 deploy/systemd/nebula.service /etc/systemd/system/nebula.service
```

---

## 🔁 从 Node / Next.js 版迁移说明

- **旧实现已移除**：Next.js App Router（`app/`、`server.mjs`、`server/`）、`lib/server/*.mjs`、`better-sqlite3` / `ssh2` / `ws` / `archiver` / `@aws-sdk/*` 等 Node 服务端依赖以及旧版集成文档均已从仓库删除（旧快照仅保留在提交历史与本地 `/tmp` 备份中）。
- **API 兼容**：REST 路径、请求/响应字段、错误格式（`{ "error": "中文信息" }` + 状态码）、`/ws/terminal` 帧协议与前端事件约定均保持一致；`HostPublic` / `Snippet` / `SessionSummary` / `AuditEvent` / `DashboardOverview` 字段与旧版相同（`system.nodeVersion` 在 Go 版返回 `"Go go1.27.x"`）。
- **数据兼容**：AES-256-GCM 密文格式 `enc:v1:<iv>:<tag>:<cipher>` 及密钥派生规则（hex / base64 / SHA-256）与 Node 版逐字节兼容，可直接解密旧库中的密文。旧版 `data/nebula.db` 使用 `kv` 文档表加 `session_logs`，Go 版使用结构化表（`hosts`、`snippets` 等）；仓库中不包含自动迁移旧 `kv` 数据的代码，如需沿用旧数据请重新导入主机/快捷命令（或参考 `git show e1f3b12` 查看旧实现）。
- **前端构建**：`npm run dev` / `npm run build` 现由 Vite 驱动（`vite.config.ts`，产物 `dist/web/`）；`npm start` 不再存在，生产运行请使用 Go 二进制 `./nebula`。

---

## 🧰 常见问题

- **忘记备份 `CONSOLE_ENCRYPTION_KEY` 怎么办？** 已保存的凭据无法解密，需要编辑主机重新填写密码 / 私钥。主密钥自动生成时会写入 SQLite `meta.encryption_key`，因此备份 `nebula.db` 即同时备份了密钥。
- **连接本机 127.0.0.1 失败？** 确认 `systemctl status ssh` 为 active，且本机公钥已加入 `~/.ssh/authorized_keys`（`ssh -i ~/.ssh/id_ed25519 ubuntu@127.0.0.1 true`）。
- **构建出的二进制打开页面是空白 / 404？** 请先执行 `npm run build:web` 再 `go build`，以确保前端产物被 `go:embed` 嵌入；或临时设置 `NEBULA_WEB_DIR=dist/web` 使用磁盘目录。
- **`go build` 报 SQLite / CGO 错误？** Go 版使用纯 Go 的 `modernc.org/sqlite`，`CGO_ENABLED=0` 即可交叉编译；如遇网络问题请配置 `GOPROXY`。
- **安装软件时提示需要 sudo？** 当登录用户不是 root 且无免密 sudo 时，安装器会优先使用用户目录方案（如 nvm / `npm config set prefix ~/.local`），否则返回清晰的中文错误。
- **端口被占用？** 使用 `PORT=3100 ./nebula` 或 `./nebula -port 3100`。
- **Docker 启动报 `打开数据库失败: unable to open database file`？** 容器以 UID/GID `10001:10001` 运行；绑定挂载主机目录时请先 `sudo chown -R 10001:10001 /path/to/data`，或改用命名卷 `-v nebula-data:/data`。
- **浏览器访问出现 API 401 / 未登录？** 若合并了登录鉴权（W1，默认开启），请使用 `NEBULA_AUTH_PASSWORD` 设置的密码或日志/`DATA_DIR/initial-admin-password.txt` 中的初始密码登录；本地验证脚本使用 `NEBULA_AUTH_DISABLED=1`。
- **如何新增一个验证脚本？** 在 `scripts/` 放置 `verify-<name>.mjs`（约定见 docs/CI.md §4），`node scripts/verify-all.mjs` 会自动发现并调度，无需修改入口。

---

## 📄 许可

本项目基于 [MIT License](LICENSE) 开源，Copyright (c) 2026 Wenyu-Tian。可自由使用、修改、分发与商用，须保留版权声明与许可声明。
