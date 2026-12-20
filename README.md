# NEBULA Console · 星云 SSH 终端管理控制台

> **架构说明（Go 版）**：后端已重写为 **Go 单二进制**（`cmd/nebula`：HTTP/WebSocket API + `//go:embed` 内嵌前端 + SQLite 单文件 `nebula.db`），前端为 **Vite + React 19 + TypeScript + Tailwind CSS v4 + xterm.js** 静态 SPA（`dist/web/` → `cmd/nebula/webui_dist/`），**不再需要 Node.js 运行时**。主机凭据使用 **AES-256-GCM** 加密存储。
>
> **桌面端与跨平台打包**：`cmd/nebula-desktop` 可在 Windows / macOS / Linux 上作为本地桌面应用运行（原生 WebView 窗口，或 Chrome/Edge `--app` 浏览器应用模式），并提供 `.deb` / `.tar.gz` / Inno Setup `.exe` / `.app`+`.dmg` 打包脚本与 GitHub Actions 三平台发布工作流 —— 详见 **[docs/DESKTOP.md](docs/DESKTOP.md)**。
>
> ```bash
> # 桌面端快速构建（Linux/macOS）
> npm ci && scripts/build-desktop.sh      # → dist/bin/*、dist/desktop/*.deb、*.tar.gz、*.zip
> node scripts/verify-desktop.mjs         # 交叉编译 + 无头/webview 运行 + 打包产物校验
> ```
>
> 下文「快速开始 / 技术栈 / 目录结构 / 自动化验证」等章节部分仍保留旧 Node 版描述，Go 版运行方式以 `docs/DESKTOP.md` 与 `docs/GO-frontend.md` 为准。

![仪表盘](docs/screenshots/02-dashboard.png)

---

## ✨ 功能总览

| 模块 | 能力 |
| --- | --- |
| 🖥 **主机管理** | 添加 / 编辑 / 删除 SSH 主机：名称、地址、端口、用户名、密码或私钥（含 passphrase）、分组/标签、霓虹标识色、备注；支持直接粘贴 `user@host:port` / `ssh://user@host:port` 自动拆分；侧栏搜索、分组筛选、状态总览（在线 / 离线 / 未检测）；一键「测试连接」并显示延迟与远端内核；编辑时凭据留空即保留原值。**任何接口都不会把密码或私钥明文返回给浏览器**，仅返回 `hasPassword` / `hasKey` 标记。 |
| 💻 **交互式终端** | 基于 xterm.js（WebGL 渲染，失败自动回退 Canvas）+ fit / search / web-links 插件，256 色 / TrueColor、5000 行回滚；**多标签并发会话**（CSS 隐藏保持常驻，不销毁终端与 WebSocket）；标签状态点（连接中 / 已连接 / 失败 / 已断开）；终端内搜索（`Ctrl+Shift+F` 或工具栏，高亮全部匹配并显示 `i/N` 计数）；选中复制（`Ctrl+Shift+C` / 右键 / 工具栏 + 复制提示与 toast）；粘贴（`Ctrl+Shift+V` / 工具栏）；清屏（`Ctrl+Shift+K`）；断开 / 重连；状态栏显示连接状态、`user@host:port`、`列 × 行`、WebSocket 延迟、会话时长、心跳保活计数、渲染器类型。 |
| 📁 **SFTP 文件管理** | 按主机浏览远程目录：面包屑、路径输入、返回上级、双击进入目录、按文件类型着色图标、大小 / 修改时间 / 权限；多文件上传（文件选择 + 拖拽，XMLHttpRequest 实时进度条，流式 multipart 直写 SFTP）；文件流式下载（大文件友好）；目录流式打包 zip 下载；新建文件夹、重命名、删除（带确认框）、刷新、显示/隐藏隐藏文件、文本文件预览。 |
| 🚀 **软件中心（一键安装）** | 13 款工具：**Claude Code**（`@anthropic-ai/claude-code`）、**Codex CLI**（`@openai/codex`）、**Node.js LTS（nvm，含 npm）**、pnpm、Yarn、Git、ripgrep、jq、curl、wget、tmux、htop、Docker。选择已保存主机 → 一键检测全部工具（已安装徽标 + 版本 + 路径 + 平台 / 包管理器 / sudo 能力）→ 安装时把安装脚本输出以 **NDJSON 流**实时写入终端风格日志查看器；已安装工具幂等跳过重复安装并验证版本；自动处理 sudo（root / 免密 sudo / 无 sudo 时安装到用户目录或给出明确提示）；适配 Ubuntu/Debian（apt）并提供其它发行版回退。 |
| 📊 **仪表盘** | 控制台宿主机 CPU / 内存 / 磁盘 / 负载实时指标（3 秒轮询，SVG 趋势图）、主机在线统计、最近会话、快捷入口、主机健康列表（可选通过 SSH 拉取远端 `uptime` / `free` / `df` 指标）。 |
| ⚡ **快捷命令** | 保存常用命令（名称、命令、描述、分类、标签、是否自动回车、发送或仅复制模式），支持搜索 / 分类 / 标签筛选，一键发送到活动终端或复制到剪贴板，内置预设模板。 |
| 📜 **会话记录 / 审计** | 记录终端连接 / 断开 / 失败、主机测试、文件上传下载删除、软件安装、快捷命令变更等事件；可按类型筛选、关键字搜索、自动刷新、清空（确认框）；终端会话输出录制到 `data/session-logs/<id>.log` 并可查看 / 下载；活动会话可终止。 |
| ⌨️ **全局命令面板** | `Ctrl/Cmd+K`（或顶栏按钮）唤起：搜索主机、页面、快捷命令与操作，支持键盘上下选择、Enter 执行、Esc 关闭、分组与键帽提示。 |
| ☁️ **网盘（对象存储）** | S3 兼容存储连接的浏览 / 上传 / 下载 / 预签名 / 重命名 / 删除，远程主机与存储桶之间传输，定时备份（由扩展模块提供）。 |
| 🔀 **端口转发** | 本地（`-L`）/ 远程（`-R`）/ 动态 SOCKS5（`-D`）隧道规则的创建、启停、状态与流量统计（由扩展模块提供）。 |
| 🧩 **批量执行** | 向多台主机并发下发命令，可配置超时与并发度，实时查看每台主机的输出与结果汇总（由扩展模块提供）。 |

其它细节：深色高科技主题（玻璃拟态面板、渐变描边、网格与光晕背景、霓虹状态点、平滑微动画）、全中文界面（保留英文技术术语）、sonner Toast 通知、空状态引导、移动端抽屉侧栏与窄屏适配、`Alt+1..9` 快速切换模块、`prefers-reduced-motion` 支持、favicon。

---

## 🧱 技术栈

- **框架**：Next.js 16.5（App Router、Turbopack 构建）+ React 19 + TypeScript 5.9
- **样式与 UI**：Tailwind CSS v4（`@theme inline` CSS 变量）、Radix UI 原语（Dialog / Select / Switch / Tooltip / DropdownMenu / Label / Slot）、shadcn/ui 风格的 `components/ui/*` 自研组件、`class-variance-authority`、`tailwind-merge`、`clsx`、`tw-animate-css`、`lucide-react` 图标、`sonner` Toast
- **字体**：Geist Sans / Geist Mono（`geist`）+ JetBrains Mono Variable（终端等宽字体，本地打包 `@fontsource-variable/jetbrains-mono`）
- **终端**：`@xterm/xterm`、`@xterm/addon-fit`、`@xterm/addon-search`、`@xterm/addon-web-links`、`@xterm/addon-webgl`
- **后端**：自定义 Node 服务器 `server.mjs`（Next.js 请求处理 + `ws` WebSocket 升级）、`ssh2`（SSH / SFTP）、`archiver`（zip 流式打包）、Node `crypto`（AES-256-GCM）
- **持久化**：`data/` 目录下的 JSON 文件（`hosts.json`、`snippets.json`、`sessions.json`、`session-logs/`、`audit.json`、`settings.json`、`forwards.json`、`storage*.json` 等），原子写入（临时文件 + rename），目录权限 `700`、文件权限 `600`
- **对象存储（网盘模块）**：`@aws-sdk/client-s3`、`@aws-sdk/lib-storage`、`@aws-sdk/s3-request-presigner`
- **校验**：`scripts/verify.mjs`（服务端端到端 API / SSH / SFTP / 安装流 / 心跳）、`scripts/ui-verify.mjs`（Playwright 真实浏览器全流程交互 + 截图）、`scripts/verify-panels.mjs`、`scripts/verify-ops.mjs`，以及 `eslint`（`eslint-config-next`）与 `tsc --noEmit`

---

## 🚀 快速开始

环境要求：Node.js **≥ 20.9**（推荐 22 / 24），npm；如需验证真实 SSH / SFTP 功能，本机需有可登录的 sshd。

```bash
# 1. 安装依赖
npm install

# 2. （可选）配置环境变量：不配置时会自动生成 .env.local 与加密主密钥
cp .env.example .env.local

# 3. 开发模式（自定义服务器 + HMR，默认端口 3000）
npm run dev

# 4. 生产模式
npm run build
npm start            # 等价于 NODE_ENV=production node server.mjs
# 自定义端口： PORT=3100 npm start
```

打开 <http://localhost:3000>（或 `PORT` 指定的端口）。

> ℹ️ 必须使用 `npm run dev` / `npm start`（即 `node server.mjs`）启动，而不是 `next start`，因为交互终端依赖挂载在同一 HTTP 服务器上的 `/ws/terminal` WebSocket 网关。

### 首次使用

1. 点击左侧「添加主机」，填写名称、地址、端口、用户名与密码或私钥（也可直接把 `ubuntu@192.168.1.10:22` 粘贴进主机地址栏自动识别）。
2. 保存后可点击卡片上的 ⚡ 一键「测试连接」。
3. 点击「连接终端」打开交互式终端；点击 📁 打开该主机的 SFTP 文件管理；在「软件中心」选择主机后可一键检测并安装 Claude Code / Codex / Node.js 等工具。
4. 按 `Ctrl+K` 可随时搜索主机与页面。

---

## 🔐 环境变量

配置文件为项目根目录的 `.env.local`（已被 `.gitignore` 忽略；`.env.example` 为模板）。首次启动若未提供 `CONSOLE_ENCRYPTION_KEY`，会自动生成 32 字节随机密钥并以 `600` 权限写入 `.env.local`。

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `PORT` | `3000` | HTTP / WebSocket 监听端口 |
| `HOST` | `0.0.0.0` | 监听地址（仅本机使用可设为 `127.0.0.1`） |
| `CONSOLE_ENCRYPTION_KEY` | 自动生成 | 主机密码 / 私钥加密主密钥（64 位 hex 或 32 字节 base64；其它字符串会经 SHA-256 派生）。**请备份**：丢失后已保存的凭据无法解密 |
| `DATA_DIR` | `./data` | 运行数据目录 |
| `SSH_KEEPALIVE_INTERVAL_MS` | `15000` | SSH 传输层 `keepalive@openssh.com` 心跳间隔（`0` 关闭） |
| `SSH_KEEPALIVE_COUNT_MAX` | `5` | 连续多少个心跳无响应判定连接断开 |
| `SHELL_HEARTBEAT_INTERVAL_MS` | `60000` | 会话层心跳：用户无输入达到该间隔后，向远端 Shell 通道发送一个不可见 NUL 字节（`0` 关闭） |
| `WS_PING_INTERVAL_MS` | `30000` | WebSocket 协议层 ping 间隔（`0` 关闭） |
| `WS_PONG_TIMEOUT_MS` | `max(2×ping+5s, 15s)` | 超过该时长未收到 pong / 消息则终止失效连接 |
| `SESSION_IDLE_TIMEOUT_MS` | `1800000` | 会话空闲上限（30 分钟） |
| `SESSION_RECORDING` | `true` | 是否将会话终端输出录制到 `data/session-logs/` |
| `SESSION_RECORD_LIMIT` | `200000` | 单会话录制字符上限 |
| `NEBULA_DISABLE_EXTENSIONS` | 未设置 | 设为 `1` 时不在启动时自动拉起端口转发 / 网盘定时备份等扩展模块 |

---

## 🛡 安全说明

- **凭据加密**：主机密码、私钥、passphrase 使用 **AES-256-GCM**（随机 12 字节 IV + 认证标签）加密为 `enc:v1:<iv>:<tag>:<ciphertext>` 后写入 `data/hosts.json`。浏览器端永远拿不到明文：`GET /api/hosts` 等接口只返回 `hasPassword` / `hasKey` / `hasPassphrase` 布尔标记。编辑主机时留空并保持 `keepSecret` 即可沿用旧密文；切换认证方式需要重新填写凭据。
- **私钥不出服务端**：终端 WebSocket 只接受 `hostId` 与窗口尺寸，服务端根据 `hostId` 解密凭据后自行建立 SSH 连接，客户端无法指定任意目标或注入凭据。
- **会话安全**：会话 ID 由服务端生成并登记在活动会话表；浏览器标签关闭 / WebSocket 断开后立即结束远程 Shell 并清理；30 分钟空闲自动断开；无效 `hostId` 返回关闭码 `4404` 与中文错误帧。
- **输入与路径**：SFTP 路径统一规范化（拒绝空字节、`..` 越界与非法文件名），单次上传 / 删除 / 打包数量有上限；安装工具为固定白名单脚本，不拼接用户输入；主机表单与 API 均做字段校验。
- **安全响应头**：`X-Content-Type-Options: nosniff`、`X-Frame-Options: SAMEORIGIN`、`Referrer-Policy: same-origin`。
- **定位**：本控制台面向本机 / 可信内网运维场景，**未内置登录鉴权**。如需暴露到公网，请置于带认证的反向代理（并启用 HTTPS/WSS）或 VPN 之后。
- `data/`、`.env.local` 均已加入 `.gitignore`，仓库中不包含任何密钥或运行数据。

---

## 🫀 终端心跳保活设计

长时间无操作的 SSH 会话容易被执行 `ClientAliveInterval` 的服务器或中间网关断开，本项目实现了三层保活：

1. **SSH 传输层**：`ssh2` 的 `keepaliveInterval`（默认 15 s）周期性发送 `keepalive@openssh.com` 全局请求，`keepaliveCountMax`（默认 5）次无响应即判定链路死亡并提示「心跳超时」。
2. **会话层（Shell 通道）**：服务端每 `SHELL_HEARTBEAT_INTERVAL_MS`（默认 60 s）检查一次，仅当用户在该窗口内**没有输入**时，经 SSH `channelData` 发送单个 `NUL (0x00)` 字节。bash / readline 与常见行规程会忽略 NUL，不产生回显、不污染滚动缓冲，也不会干扰 vim / htop 等全屏 TUI 程序；通道上的任意数据都能重置服务端 / 网关的空闲计时。同时向浏览器发送 `{ type: "heartbeat", ts, count }` 帧。
3. **WebSocket 层**：服务端每 `WS_PING_INTERVAL_MS`（默认 30 s）发送协议层 ping 并跟踪 pong，超时则 `terminate` 死连接；浏览器端另有 JSON `ping/pong` 用于测量往返延迟。

终端状态栏实时显示「心跳保活 · 每 Ns (次数)」绿色脉冲指示与最后心跳时间；连接意外断开后标签保留为「已断开 / 连接失败」状态并提供「重连」按钮，不会自动无限重连打扰用户。

---

## 🏗 架构与目录结构

```
.
├── server.mjs                  # 自定义服务器：Next.js 请求处理 + /ws/terminal WebSocket 网关 + 可选扩展钩子
├── server/
│   └── terminal.mjs            # 终端 WS 网关：SSH shell 通道、resize、心跳、会话登记、录制、审计
├── app/
│   ├── layout.tsx / page.tsx   # 根布局（字体/元数据）与入口页（渲染 ConsoleShell）
│   ├── globals.css             # Tailwind v4 主题 token、玻璃拟态/霓虹工具类、动画
│   ├── icon.svg                # 站点图标
│   └── api/
│       ├── hosts/…             # 主机 CRUD 与 POST /api/hosts/:id/test
│       ├── sessions/…          # 会话历史 / 活动会话 / 录制日志（支持 ?download=1）
│       ├── files/…             # SFTP：list / upload / download / mkdir / rename / delete / zip
│       ├── install/…           # 软件中心：tools / check / run（NDJSON 流）
│       ├── dashboard/…         # overview 系统指标 / host-stats 远端 SSH 指标
│       ├── snippets/…          # 快捷命令 CRUD 与种子数据
│       ├── audit/…             # 审计事件查询 / 写入 / 清空
│       ├── forward/…           # 端口转发规则与运行状态
│       ├── batch/…             # 批量执行
│       └── storage/…           # 网盘（S3 兼容）接口（扩展模块）
├── components/
│   ├── layout/                 # ConsoleShell（外壳/状态/视图路由）、TopBar、Sidebar
│   ├── hosts/                  # HostDialog（表单/校验）、HostCard、ConfirmDialog
│   ├── terminal/               # TerminalWorkspace（多标签）、TerminalPane（xterm）、sessionClient（WS 状态机）
│   ├── panels/
│   │   ├── dashboard/          # 仪表盘
│   │   ├── files/              # SFTP 文件管理
│   │   ├── software/           # 软件中心
│   │   ├── snippets/           # 快捷命令
│   │   ├── audit/              # 会话记录 / 审计
│   │   ├── storage/            # 网盘
│   │   ├── forward/            # 端口转发（+ OpsCenter）
│   │   └── batch/              # 批量执行
│   ├── CommandPalette.tsx      # Ctrl+K 全局命令面板
│   └── ui/                     # button / card / input / dialog / select / badge / tooltip … 基础组件
├── lib/
│   ├── server/                 # 服务端共享模块（.mjs + .d.mts）：store、crypto、ssh、sessions、auditStore、auditBus、paths、http
│   ├── db.ts / crypto.ts / ssh.ts   # 服务端模块的 TS 入口
│   ├── panels/                 # SFTP、安装器、multipart 流解析等能力模块
│   ├── forward/ · batch/ · storage/ # 端口转发 / 批量执行 / 网盘 能力模块
│   ├── audit.ts · dashboard.ts · snippets.ts · nebula-events.ts
│   ├── types.ts · utils.ts · api.ts
├── scripts/
│   ├── verify.mjs              # 服务端端到端验证（本文件下文详述）
│   ├── ui-verify.mjs           # Playwright 真实浏览器 UI 交互校验 + 截图
│   ├── verify-panels.mjs       # 文件管理 / 软件中心面板校验
│   └── verify-ops.mjs          # 端口转发 / 批量执行 校验
├── docs/
│   ├── UI-VERIFICATION.md      # 浏览器截图校验清单与逐张核对结论
│   ├── INTEGRATION-A/B/C.md    # 模块间接口与事件契约
│   └── screenshots/            # UI 校验截图
├── data/                       # 运行时数据（gitignored）
├── .env.example / .gitignore
└── README.md
```

### 关键设计

- **单一进程、双通道**：`server.mjs` 把 Next.js 的请求处理器与 `ws` 的 WebSocket 升级挂在同一个 `http.Server` 上；`/ws/terminal` 自行处理，其余升级请求（开发模式 HMR）交还 Next.js `getUpgradeHandler()`。
- **跨模块共享状态**：Next.js 路由（各自独立打包）与自定义服务器之间通过 `globalThis` 上的单例 Map / 缓存共享主机、会话、审计数据，并以原子写文件持久化。
- **WebSocket 协议**（`/ws/terminal?hostId=<id>&cols=120&rows=32`）：服务端 → 客户端 `ready`（含 `sessionId`、`heartbeat` 配置）、`status`、`data`、`exit`、`error`、`pong`、`heartbeat`；客户端 → 服务端 `input`、`resize`、`ping`、`disconnect`。
- **前端会话状态机**：`SessionClient`（每个标签一个实例）管理 WebSocket 生命周期、延迟测量、连接前输出缓冲；`TerminalPane` 保留 xterm 实例，切换标签只切换 CSS `display`。
- **跨组件事件**：`nebula:navigate`、`nebula:open-host`、`nebula:new-host`、`nebula:send-command`（支持 `{ command, appendEnter, mode: "insert" }` 不回车写入）、`nebula:toggle-command-palette` 等。

---

## ✅ 自动化验证

### 1. 服务端端到端验证 `scripts/verify.mjs`

```bash
node scripts/verify.mjs               # 自动 next build → 启动 PORT=3100 生产服务 → 验证 → 清理 → 停止
node scripts/verify.mjs --no-build    # 源文件有更新时自动重新构建；--no-start --base-url … 可复用已启动服务
```

脚本会：

1. 检查本地 SSH 环境：确保 `ssh` 服务运行（必要时用免密 sudo 安装/启动 `openssh-server`），生成 / 复用 `~/.ssh/id_ed25519` 并把公钥加入 `~/.ssh/authorized_keys`（`chmod 600`），用 `BatchMode` 实测公钥登录 `127.0.0.1`。
2. **首页**：`GET /` 返回 200 且 HTML 含中文 `lang`、品牌、`shell-root` 等关键标记；未知路径 404；安全响应头存在。
3. **主机 CRUD 与加密**：创建密码主机（201，响应无明文、`hasPassword=true`）→ 检查 `data/hosts.json` 仅含 `enc:v1:` 密文 → 非法输入 400 中文错误 → 列表 → `PATCH` 保留密钥改名 → 单独改密码后仍为密文 → 错误密码测试返回明确失败 → 删除并验证重复删除 404。
4. **真实 SSH**：
   - 创建私钥主机（响应与磁盘均无私钥明文）→ `POST /api/hosts/:id/test` 成功并返回延迟与远端内核；
   - WebSocket 终端连接 127.0.0.1 → 执行 `echo hello` 捕获输出；`resize` 与 `ping/pong` 延迟；`printf 'NEBULA_%s' $((40+2))` 验证远程计算；
   - **心跳保活**：验证时以 `SHELL_HEARTBEAT_INTERVAL_MS=1500`（默认 60 s）启动服务，空闲等待两个周期后确认会话仍在线、收到 `heartbeat` 帧、终端无任何可见杂散输出，且随后命令仍可执行；
   - 活动会话出现在 `/api/sessions`；发送 `disconnect` 后 WebSocket 关闭、活动列表清理、录制日志可读取且包含终端输出；无效 `hostId` 被 4404 拒绝；
   - SFTP：上传临时文件到 `/tmp`（远端 `stat` 校验字节数）→ 列表包含 → 下载回本地**逐字节比对一致** → 新建目录 / 重命名 / 删除 → 目录打包 zip 下载（校验 `PK` 头）→ 删除远端临时文件。
5. **软件中心**：`GET /api/install/tools` 清单（含 claude-code、codex、nodejs 等 13 项）；对本地主机检测 nodejs / git / curl / jq 并返回版本与平台；`POST /api/install/run`（jq，已安装则幂等跳过并验证）读取 NDJSON 流，确认收到多条实时 `log` / `status` 事件与 `done` 成功事件；未知工具 ID 被白名单拒绝（400）。
6. **快捷命令 / 审计 / 仪表盘**：快捷命令 CRUD 与 tags 规范化；审计日志包含 `connect` / `disconnect` / `test` 事件且带主机名；仪表盘 overview 返回 CPU / 内存 / 磁盘指标。
7. **清理**：删除本次创建的主机、临时会话记录与 `/tmp` 临时文件，确认无残留（验证前已存在的主机保持不变），停止服务。

**最近一次运行结果：37 / 37 全部 PASS（ALL PASS）。** 其中包括真实 SSH 终端 `echo hello`、心跳保活、SFTP 上传下载逐字节一致、zip 打包、流式安装日志等全部条目。若运行环境无法提供本地 sshd / 公钥登录，脚本会明确报告失败原因并跳过依赖 SSH 的条目（不会伪造通过）。

### 2. 浏览器 UI 校验 `scripts/ui-verify.mjs`

使用 `playwright-core` + 本机 Chromium 无头浏览器真实点击 / 输入 / 键盘操作，逐项断言并截图到 `docs/screenshots/`，同时检查 Console error、pageerror、失败请求与横向溢出：

```bash
node scripts/ui-verify.mjs            # 自动构建并启动 PORT=3100 服务，跑完整流程后关闭
node scripts/ui-verify.mjs --no-start --base-url http://127.0.0.1:3100
```

覆盖：空状态 → 仪表盘 → 添加主机（表单填写与校验）→ 测试连接成功 / 失败提示 → 编辑 / 取消删除 / 确认删除 → 终端连接 / `echo` / `ls -la` / 多标签 / 窗口缩放 / 搜索 / 断开重连 → SFTP 浏览 / 进目录 / 上传 / 新建文件夹 / 重命名 / 下载 / 删除 → 软件中心选择主机 / 全部检测 / 流式安装日志 / 成功状态 → 快捷命令空状态 / 创建 / 搜索筛选 / 复制 / 发送到终端 / 编辑 / 删除 → 会话记录筛选 / 搜索 / 清空确认 / 自动刷新 → `Ctrl+K` 命令面板过滤 / 键盘导航 / 打开主机 → 窄屏（390×844）仪表盘 / 快捷命令 / 命令面板。完整截图清单与逐张人工核对结论见 [`docs/UI-VERIFICATION.md`](docs/UI-VERIFICATION.md)。

### 3. 其它脚本

```bash
npm run lint          # ESLint（eslint-config-next core-web-vitals + typescript）
npm run typecheck     # tsc --noEmit
node scripts/verify-panels.mjs   # 文件管理 / 软件中心 面板专项验证
node scripts/verify-ops.mjs      # 端口转发 / 批量执行 专项验证
```

---

## 🖼 界面截图说明

所有截图位于 `docs/screenshots/`（由 `scripts/ui-verify.mjs` 生成，1440×900 为主，另含 390×844 窄屏）：

- **整体布局**：顶部为品牌栏（Logo、控制台在线状态、主机与活动会话计数、CPU/内存/磁盘实时指标、命令面板入口、时钟）；左侧为「主机列表」侧栏（状态统计条、搜索、分组筛选、主机卡片 + 悬停快捷操作）；主区域顶部为图标 + 文字的视图导航（仪表盘 / 终端 / 文件管理 / 软件中心 / 网盘 / 端口转发 / 批量执行 / 快捷命令 / 会话记录）；底部无全局遮挡，终端内自带状态栏。
- **仪表盘**（`02-dashboard.png`）：5 张统计卡片（主机总数、活动会话、CPU、内存、磁盘）+ 3 张 SVG 趋势图（CPU 负载 / 内存使用 / 磁盘使用，LIVE 标记与每 3 秒刷新）+ 最近会话列表 + 快捷入口卡片 + 主机健康列表。
- **主机对话框**（`03-host-dialog-empty.png`、`04-host-dialog-filled.png`、`08-host-edit-dialog.png`）：分区表单（连接信息 / 身份认证 / 标记与备注）、密码与私钥认证方式切换卡片、颜色色板实时预览、编辑时「保留已保存凭据」提示。
- **终端**（`12–20-terminal-*.png`）：标签栏（状态点 + 关闭按钮 + 新建菜单）+ 会话信息条（主机名、状态徽标、时长、列×行、延迟、搜索 / 复制 / 粘贴 / 清屏 / 断开或重连 / 复制标签 / 关闭）+ 带霓虹描边与顶部发光线的主终端区 + 底部状态栏（状态、地址、尺寸、快捷键提示、心跳保活、WebGL 指示）。
- **文件管理**（`21–27-files-*.png`）：左侧主机与目录快捷入口、面包屑路径栏与路径输入、上传进度条与拖拽上传区、文件行（类型图标、名称、大小、修改时间、权限、行内下载 / 重命名 / 删除）。
- **软件中心**（`28–31-software-*.png`）：主机选择器 + 平台 / sudo / Node 信息条 + 分类筛选与搜索 + 3 列工具卡片（已安装徽标与版本、预计耗时、一键安装 / 重新安装/卸载）+ 底部滑出的终端风格实时日志抽屉。
- **快捷命令 / 会话记录 / 命令面板 / 窄屏**：见 `32–39-snippets-*.png`、`40–44-audit-*.png`、`45–49-command-palette-*.png`、`50–52-mobile-*.png`。

---

## 🧰 常见问题

- **`npm run dev` 与 `next start` 的区别？** 终端 WebSocket 依赖 `server.mjs`，请始终用 `npm run dev` / `npm start`。
- **忘记备份 `CONSOLE_ENCRYPTION_KEY` 怎么办？** 已保存的凭据无法解密，需要编辑主机重新填写密码 / 私钥。
- **连接本机 127.0.0.1 失败？** 确认 `systemctl status ssh` 为 active，且用户已授权公钥或密码认证开启。
- **安装软件时提示需要 sudo？** 当登录用户不是 root 且无免密 sudo 时，安装器会优先使用用户目录方案（如 nvm / `npm config set prefix ~/.local`），否则返回清晰的中文错误。
- **端口被占用？** 使用 `PORT=3100 npm start` 或 `PORT=3100 node scripts/verify.mjs`。

---

## 📄 许可

内部项目示例，仅用于演示与自用。
