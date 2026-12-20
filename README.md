# NEBULA Console · 星云 SSH 终端管理控制台

> 一个「赛博朋克 / 任务控制中心」风格的高科技 Web SSH 终端管理与运维控制台。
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
│   ├── verify-core.mjs         # 核心 API 端到端验证（本 README 下文）
│   ├── verify-all.mjs          # 总集成验证入口（依次运行各模块脚本并汇总）
│   ├── verify-terminal.mjs / verify-files.mjs / verify-install.mjs / verify-forward.mjs /
│   │   verify-batch.mjs / verify-storage.mjs / verify-desktop.mjs / verify-web.mjs
│   ├── ui-verify.mjs           # Playwright 全流程浏览器验收 + 截图（docs/screenshots/go/）
│   ├── build-desktop.sh        # 三平台交叉编译 + 安装包打包
│   └── sync-webui.mjs / sync-desktop-web.mjs   # dist/web → 嵌入目录
├── docs/
│   ├── DESKTOP.md              # 桌面端与跨平台打包（三平台产物 / CI）
│   ├── GO-core.md              # 核心单元测试与验证结果（本模块）
│   ├── GO-terminal.md / GO-files.md / GO-install.md / GO-forward.md / GO-batch.md / GO-storage.md / GO-frontend.md
│   └── screenshots/            # W-*.png（Vite 联调）与 go/*.png（全流程 UI 验收）
├── packaging/                  # Linux .desktop / deb、Windows Inno Setup、macOS Info.plist、图标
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
| **`verify-all.mjs`** | **总集成入口**：依次运行上述模块脚本，各用独立端口与临时 `DATA_DIR`，汇总 PASS / FAIL | `node scripts/verify-all.mjs`；`--only=core,files`；`--quiet`；`--no-build`；`--timeout=600` |

```bash
# 总集成验证（推荐）
node scripts/verify-all.mjs                 # 全部存在的脚本；缺失的标记 SKIP
node scripts/verify-all.mjs --only=core     # 只跑核心
node scripts/verify-all.mjs --quiet         # 仅输出汇总
```

`verify-all.mjs` 会在开头执行一次 `go build -o /tmp/nebula-all ./cmd/nebula`，为需要外部服务的模块（`files` / `install` / `web`）在各自端口启动独立服务并在结束后停止清理；对 `forward` 使用共享二进制与独立数据目录；结果写入 `/tmp/nebula-verify-all-report.json`。任一模块 FAIL 时退出码为 1。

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

---

## 📄 许可

内部项目示例，仅用于演示与自用。
