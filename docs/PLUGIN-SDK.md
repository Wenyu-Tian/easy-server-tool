# NEBULA Console 插件 SDK

NEBULA Console 的插件系统采用 **方案 C（清单式数据贡献点）+ 方案 A（沙箱化前端 / Sidecar 后端可执行插件）** 的混合模型：

- **数据型插件（C）**：只需一个 `plugin.json`，通过 `contributes` 声明主题、快捷命令、软件中心工具、终端右键菜单等贡献点，不含任何可执行代码。
- **可执行插件（A）**：在 `plugin.json` 之外附带静态前端页面（运行在宿主沙箱 iframe 中）和/或 Sidecar 后端进程（由宿主托管启动、健康检查、日志收集与自动重启）。
- **内置插件（builtin）**：随二进制编译的原生 Go 后端 + 原生 React 面板（例如 `nginx`），通过 `internal/plugins/builtin` 的 `Register` / `RegisterNative` 注册，参与同样的贡献点合并与导航。

> 安全模型：插件以**当前运行 NEBULA 的用户权限**在本机运行，**不是操作系统级沙箱**。宿主提供清单校验、zip 解压安全校验、iframe `sandbox`、随机访问令牌、路径穿越防护等纵深防御，但请只安装来源可信的插件。

---

## 1. 插件包结构

插件是一个 zip 文件（≤ 20MB，解压后 ≤ 100MB），结构如下：

```
my-plugin.zip
├── plugin.json          # 必需：清单（位于 zip 根目录或单一顶层目录内，且唯一）
├── ui/                  # 可选：iframe 面板静态资源（入口必须是 .html）
│   └── index.html
└── server.js            # 可选：Sidecar 后端入口（node / python3 / sh / 相对可执行文件）
```

解压安全规则（安装时强制校验，违规返回 400 中文错误）：

- 拒绝绝对路径（`/etc/...`、`C:\...`）、任何 `..` 路径段、反斜杠、NUL 字符；
- 拒绝符号链接与非常规文件；
- 拒绝 zip 炸弹（总解压体积 ≤ 100MB，条目数 ≤ 5000，`plugin.json` ≤ 1MB）；
- 必须找到**唯一**的 `plugin.json`（根目录，或单一顶层目录如 `my-plugin/plugin.json`；顶层目录外的 `__MACOSX/` 等会被忽略）；
- 清单中声明的 `frontend.entry`、每个 iframe 面板的 `entry` 以及相对路径形式的 sidecar 启动命令必须在包内存在；
- 安装采用「临时目录解压 → 原子 rename」写入 `<DATA_DIR>/plugins/<id>/`。

---

## 2. `plugin.json` 清单字段

```json
{
  "id": "hello-panel",
  "name": "Hello 面板",
  "version": "1.0.0",
  "description": "一句话描述",
  "author": "Your Name",
  "homepage": "https://example.com",
  "icon": "Sparkles",
  "color": "#22d3ee",
  "category": "utility",
  "permissions": ["notifications", "clipboard:write", "terminal:write"],
  "contributes": { "panels": [], "tools": [], "snippets": [], "themes": [], "terminalMenu": [] },
  "backend": { "mode": "none", "command": [], "args": [], "env": {}, "healthPath": "/health", "startTimeoutMs": 8000 },
  "frontend": { "entry": "ui/index.html" }
}
```

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `id` | 是 | 插件唯一标识，正则 `^[a-z0-9][a-z0-9-]{1,40}$`；与内置插件冲突或已安装时返回 409 |
| `name` | 是 | 显示名称（≤ 80 字符） |
| `version` | 是 | `主.次.修订`（semver-ish，如 `1.0.0`、`1.1.0-beta.1`） |
| `description` | 否 | 描述（≤ 2000 字符） |
| `author` / `homepage` | 否 | `homepage` 必须是 `http(s)://` |
| `icon` | 否 | lucide-react 图标名（如 `Sparkles`、`Activity`、`Palette`），未知名称回退为 `Puzzle` |
| `color` | 否 | 主题色（`#rgb` / `#rrggbb` / `rgb()` / `rgba()`），默认 `#22d3ee` |
| `category` | 否 | 分类标签：`utility` / `theme` / `ops` / `dev` / `ai` / `runtime` / `package-manager`，默认 `utility` |
| `permissions` | 否 | 声明式权限数组（仅用于 UI 展示，宿主不会据此做运行时拦截），取值见下表 |
| `contributes` | 否 | 数据贡献点，见第 3 节 |
| `frontend` | 否 | `{ "entry": "ui/index.html" }`，iframe 面板默认入口 |
| `backend` | 否 | 见第 5 节；缺省 `{ "mode": "none" }` |

清单使用严格 JSON 解析（**拒绝未知字段**），避免拼写错误被静默忽略。

### 权限声明白名单

| 权限 | 含义 |
| --- | --- |
| `hosts:read` | 读取主机列表（名称/地址/分组） |
| `snippets:read` | 读取快捷命令 |
| `terminal:write` | 向活动终端发送命令 |
| `clipboard:write` | 写入剪贴板 |
| `notifications` | 显示宿主 Toast 通知 |
| `api:proxy` | 通过宿主代理访问插件 Sidecar 后端 |
| `storage:read` | 读取网盘连接概览 |
| `settings:read` | 读取界面设置 |
| `network` | 由 Sidecar 发起外部网络请求 |

> 权限为声明式，供用户在插件管理中审阅；真正的隔离边界由 iframe sandbox、Sidecar token 与路径校验提供。

---

## 3. 贡献点（方案 C）

所有贡献点都只在插件**启用**时生效；禁用/卸载后立即从 API、软件中心、快捷命令与导航中消失。

### 3.1 `panels` — 面板

```json
{ "id": "hello", "title": "Hello", "icon": "Sparkles", "type": "iframe", "entry": "ui/index.html", "order": 40 }
```

- `id`：`^[a-z0-9][a-z0-9-]{0,40}$`，同一插件内唯一；导航选择器为 `nav-plugin-<panelId>`，视图为 `view-plugin-<panelId>`。
- `type`：第三方插件仅允许 `"iframe"`；`"native"` 仅内置插件可用（`entry` 为前端组件映射键，如 `NginxPanel`）。
- `entry`：iframe 面板的入口必须是插件目录内的相对 `.html` 路径（不能以 `/` 开头、不能含 `..`）。
- `order`：导航排序（升序，默认 50）。

### 3.2 `tools` — 软件中心工具（字段对齐 `installer.InstallerTool`）

```json
{
  "id": "tree", "name": "tree", "tagline": "以树状图列出目录内容",
  "description": "……", "category": "utility", "icon": "FolderTree", "color": "#4ade80",
  "bin": "tree", "versionCmd": "tree --version",
  "method": "apt", "pkg": "tree", "needsSudo": true, "eta": "约 15–45 秒", "note": "由插件提供"
}
```

| 字段 | 说明 |
| --- | --- |
| `id` | `^[a-z0-9][a-z0-9-]{1,40}$`；与软件中心内置工具或其它已安装插件的工具 id 冲突时**拒绝安装该插件**（409） |
| `name` / `tagline` / `description` / `icon` / `color` / `featured` / `eta` / `note` | 展示字段 |
| `category` | `ai` / `runtime` / `package-manager` / `dev` / `ops` / `utility`（默认 `utility`） |
| `bin` / `versionCmd` | 安装后验证的可执行文件名与版本命令；仅允许安全字符（`A-Za-z0-9._+-`，`versionCmd` 允许空格与 `=_/:@-`，**禁止任何 shell 元字符**） |
| `method` | 安装方式：`npm`（`pkg` 为 npm 包名，可带 `@版本`，`needsNode` 自动为 true）、`nvm`（`pkg` 为 Node 版本规格，如 `lts/*`、`22`）、`apt`（`pkg` 为 apt 包名） |
| `pkg` | 包名 / 版本规格，按 method 做严格正则校验 |
| `needsSudo` / `needsNode` | 是否需要免密 sudo / Node.js |

- 合并规则：`GET /api/install/tools` 返回内置工具 + 已启用插件的工具，每项带 `pluginId`（omitempty）；`categories[].count` 同步计入插件工具。
- `GET /api/install/check` 与 `POST /api/install/run` 对插件工具生效：`installer.GetTool(id)` 合并查询，`BuildInstallPlan` 复用同一套 npm / nvm / apt 逻辑与版本选择参数。
- 安装/卸载/禁用插件后无需重启服务。

### 3.3 `snippets` — 只读快捷命令

```json
{ "name": "查看端口监听", "command": "ss -tulnp | head -n 30", "description": "…", "category": "网络", "tags": ["network"] }
```

- `GET /api/snippets` 在普通快捷命令之后追加插件贡献项，每项带：
  - `id: "plugin:<pluginId>:<index>"`
  - `fromPlugin: "<pluginId>"`、`pluginName`、`readOnly: true`
- `GET /api/snippets/plugin:<pluginId>:<index>` 可读取；`PUT/PATCH/DELETE` 返回 400 中文错误（「插件贡献的快捷命令为只读…」）。
- 前端「快捷命令」面板将其显示为带「插件 · 名称」徽标的只读卡片，可发送到终端 / 复制，但不提供编辑与删除。

### 3.4 `themes` — 终端配色主题

```json
{
  "id": "neon-ocean", "label": "Neon Ocean", "light": false,
  "palette": {
    "background": "#05121f", "foreground": "#d6f1ff", "cursor": "#38bdf8", "cursorAccent": "#05121f",
    "selectionBackground": "rgba(56, 189, 248, 0.30)",
    "black": "#0b1d30", "red": "#ff5d8f", "green": "#2ee6a6", "yellow": "#ffd166",
    "blue": "#38bdf8", "magenta": "#c084fc", "cyan": "#22d3ee", "white": "#cfe9f7",
    "brightBlack": "#3c5a73", "brightRed": "#ff7aa2", "brightGreen": "#5ff0bd", "brightYellow": "#ffe08a",
    "brightBlue": "#7dd3fc", "brightMagenta": "#d8b4fe", "brightCyan": "#67e8f9", "brightWhite": "#f0faff"
  }
}
```

- 必需颜色键：`background`、`foreground`、`cursor`、`cursorAccent`、`selectionBackground`、`black`、`red`、`green`、`yellow`、`blue`、`magenta`、`cyan`、`white`、`brightBlack`、`brightRed`、`brightGreen`、`brightYellow`、`brightBlue`、`brightMagenta`、`brightCyan`、`brightWhite`。
- 可选键：`selectionForeground`、`selectionInactiveBackground`、`scrollbarSliderBackground`、`scrollbarSliderHoverBackground`、`scrollbarSliderActiveBackground`；其它键会被拒绝。
- 颜色值仅允许十六进制（`#rgb` / `#rrggbb`）或 `rgb()` / `rgba()`，禁止 CSS 注入。
- 运行时：`GET /api/plugins/contributions` 的 `themes` 会被前端 `TerminalAppearance` 动态合并到内置 `TERMINAL_THEME_PRESETS` 之后，出现在「终端外观设置」面板与终端右键主题子菜单中；当前选中的插件主题被禁用/卸载时自动回退到默认 `nebula` 主题。插件主题 id 与内置主题冲突时忽略插件主题。

### 3.5 `terminalMenu` — 终端右键菜单命令

```json
{ "id": "neon-ocean-uptime", "label": "查看系统负载", "command": "uptime && free -h", "description": "…" }
```

通过 `GET /api/plugins/contributions` 的 `terminalMenu` 数组（每项带 `pluginId`、`pluginName`）暴露给前端，终端右键菜单可据此追加「插件命令」分组。

---

## 4. 前端 iframe 面板（方案 A）

### 4.1 资源访问

- `GET /api/plugins/{id}/assets/{path...}`（仅 GET/HEAD，其它方法 405）：只对**已启用**插件开放，从 `<DATA_DIR>/plugins/<id>/` 安全读取。
- 空路径映射为 `frontend.entry`（或第一个 iframe 面板入口）；目录映射到 `index.html`。
- 路径校验：拒绝 `..`、`%2e` 编码、反斜杠、绝对路径；`EvalSymlinks` 后必须仍在插件目录内；错误分别返回 400（非法路径）/ 404（不存在）/ 409（插件未启用）。
- `Content-Type` 按扩展名映射（`.html`、`.js`、`.css`、`.json`、`.svg`、`.png`、`.woff2`、`.wasm` 等），`Cache-Control: no-cache`、`X-Content-Type-Options: nosniff`。

### 4.2 宿主 `<iframe>` 与 sandbox

```html
<iframe
  src="/api/plugins/hello-panel/assets/ui/index.html"
  sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-downloads"
></iframe>
```

- 面板组件为 `components/plugins/PluginFrame.tsx`；导航视图通过 `components/plugins/PluginPanelHost.tsx` 渲染。
- 面板页面与宿主同源（受 `allow-same-origin` 影响），因此可直接 `fetch('/api/plugins/<id>/api/...')` 调用自己的 Sidecar，或读取 `/api/hosts` 等宿主 API（请按 `permissions` 声明克制使用）。
- `allow-scripts` + `allow-same-origin` 的组合理论上允许 iframe 内脚本访问宿主 DOM；宿主通过**仅向 iframe 传递 `{pluginId, theme, settings}`、不暴露特权句柄**以及 CSP/仅本地部署模型降低风险。不要把不可信插件安装到多用户共享的控制台。

### 4.3 postMessage 桥接协议

宿主在 iframe `onload` 后发送初始化消息（`targetOrigin: "*"`；iframe 可通过 `event.origin` 判断来源）：

| 方向 | `type` | 载荷 | 说明 |
| --- | --- | --- | --- |
| 宿主 → iframe | `nebula:init` | `{ pluginId, theme: "dark" \| "light", settings: {}, hostWindow: false }` | iframe 加载完成后的初始化握手 |
| 宿主 → iframe | `nebula:theme` | `{ theme }` | 宿主主题变化 |
| iframe → 宿主 | `nebula:resize` | `{ height }` | 请求宿主调整 iframe 高度（120–20000 px 夹取）；不发送时 iframe 撑满视图 |
| iframe → 宿主 | `nebula:notify` | `{ message, notifyType?: "info" \| "success" \| "error" }`（兼容 `type`） | 显示宿主 Toast |
| iframe → 宿主 | `nebula:copy` | `{ text }` | 写入剪贴板（失败时回退 `execCommand`） |
| iframe → 宿主 | `nebula:navigate` | `{ view }` | 切换宿主视图（`software`、`snippets`、`plugins` 等） |
| iframe → 宿主 | `nebula:ready` | `{ pluginId? }` | 插件主动握手：宿主会重新发送 `nebula:init` |

宿主只接受 `event.source === iframe.contentWindow` 的消息。示例实现见 `examples/plugins/hello-panel/ui/index.html` 与 `examples/plugins/sysinfo-sidecar/ui/index.html`。

---

## 5. Sidecar 后端（方案 A）

### 5.1 清单配置

```json
"backend": {
  "mode": "sidecar",
  "command": ["node", "server.js"],
  "args": [],
  "env": { "MY_VAR": "${NEBULA_PLUGIN_DIR}/data" },
  "healthPath": "/health",
  "startTimeoutMs": 8000
}
```

- `command[0]` 只能是白名单可执行名 `node` / `python3` / `python` / `sh` / `bash` / `deno` / `bun`，或插件目录内的相对路径（如 `./bin/run.sh`、`bin/run.py`，安装时校验文件存在于包内）。**拒绝绝对路径**（如 `/bin/sh`）。
- `args` 追加在 `command[1:]` 之后；`env` 的键不能以 `NEBULA_` 开头（保留给宿主），值支持 `${NEBULA_PLUGIN_DIR}` 等占位符展开。
- `healthPath` 默认 `/health`，必须以 `/` 开头且仅含 `[A-Za-z0-9_./-]`；`startTimeoutMs` 默认 8000（范围 200–60000）。

### 5.2 宿主注入的环境变量

| 变量 | 说明 |
| --- | --- |
| `NEBULA_PLUGIN_PORT` | 宿主挑选的空闲 `127.0.0.1` 端口（sidecar 必须监听 `127.0.0.1`） |
| `NEBULA_PLUGIN_ID` | 插件 id |
| `NEBULA_PLUGIN_DIR` | 插件安装目录（同时是进程 cwd） |
| `NEBULA_PLUGIN_TOKEN` | 每次启动随机生成的访问令牌（48 位十六进制） |
| `NEBULA_DATA_DIR` | 宿主数据目录 |
| `NEBULA_API_BASE` | 宿主 API 基址（如 `http://127.0.0.1:3000`） |

### 5.3 生命周期

1. **启动**：插件启用（或服务启动时对已启用插件异步）时，宿主分配空闲端口与随机 token，以插件目录为 cwd 启动进程（独立进程组，`Setpgid`），然后轮询 `GET http://127.0.0.1:<port><healthPath>`（带 `X-Nebula-Plugin-Token`），每 ~80ms 一次，直到返回 2xx、进程退出或超时。
2. **状态**：`running | starting | stopped | error`，并在 `GET /api/plugins` 中返回 `port` 与 `lastError`（中文）。
3. **日志**：stdout/stderr 逐行收集到内存环形缓冲（每插件最近 200 行），通过 `GET /api/plugins/{id}/logs?lines=200` 读取（`{ lines: [{ts, stream, line}], running }`）。启动失败时 `lastError` 附带日志尾部。
4. **崩溃自动重启**：进程在运行期间非预期退出时，按 0.5s → 1s → 2s 指数退避自动重启，最多 3 次；超过后标记 `error` 并记录 `lastError`。成功启动会重置重启计数。
5. **停止**：禁用、卸载、重启或宿主 `Shutdown()` 时，向进程组发送 `SIGTERM`，1.2s 未退出则 `SIGKILL`。
6. **健康检查**：`GET /api/plugins/{id}/health` 实时探测 `healthPath`（带 token），返回 `{ ok, pluginId, status, port, statusCode?, error? }`。

### 5.4 反向代理

- `ANY /api/plugins/{id}/api/{path...}` 与 `/api/plugins/{id}/api` 由宿主代理到 `http://127.0.0.1:<port>/api/{path...}`：
  - 宿主路径 `/api/plugins/sysinfo-sidecar/api/info` → sidecar `GET /api/info`；
  - `/api/plugins/sysinfo-sidecar/api/echo?msg=x` → sidecar `/api/echo?msg=x`（查询串保留）；
  - `/api/plugins/sysinfo-sidecar/api` → sidecar `/api`。
- 仅当插件已启用且 sidecar 处于 `running` 时代理；未启用返回 `409` 中文错误，已启用但未运行返回 `503` 中文错误（含 `lastError`），不存在返回 `404`。
- 注入请求头：`X-Nebula-Plugin-Token`（宿主总是覆盖为当前 token；调用方自带的同名头会被移除）、`X-Nebula-Plugin-Id: <id>`、`X-Nebula-User-Id: local`。
- 超时：响应头超时 30 秒；`FlushInterval: -1`，流式响应（SSE）不会被缓冲截断。
- Sidecar 必须校验 `X-Nebula-Plugin-Token`（常量时间比较更佳），对直连请求返回 401。示例见 `examples/plugins/sysinfo-sidecar/server.js`。

---

## 6. 安装、更新与卸载

| 操作 | 方式 |
| --- | --- |
| 上传 zip | `POST /api/plugins/install`，`multipart/form-data` 字段 `file`；可选 `enable=0/1`（或 `?enable=0`） |
| Base64 | `POST /api/plugins/install`，`{ "zipBase64": "...", "enable": true }` |
| URL | `POST /api/plugins/install`，`{ "url": "https://...", "enable": true }`（http/https，≤ 20MB，超时 20 秒，最多 5 次重定向） |
| 示例插件 | `POST /api/plugins/install`，`{ "sample": "hello-panel", "enable": true }`；`GET /api/plugins/samples` 列出 `examples/plugins/` 下的示例 |
| 升级 | `POST /api/plugins/{id}/upgrade`，请求体同上（zip 内 id 必须等于目标 id；返回 200 与最新视图） |
| 卸载 | `DELETE /api/plugins/{id}`（内置插件返回 400「内置插件不可卸载」；停止 sidecar 并删除目录与状态） |

- 成功安装返回 `201 { plugin: PluginView }`（升级返回 200）。若插件立即启用且 sidecar 启动失败，安装本身仍成功（201），响应附带 `warning`，`plugin.status = "error"` 与 `lastError`。
- 重复安装同 id 返回 `409`；与内置插件 id 冲突返回 `409`；工具 id 冲突返回 `409`。
- 安装默认启用；`enable=false` 时仅落盘不启动。
- 所有安装/升级/启用/禁用/重启/卸载操作都会写入审计事件（`type: "plugin"`）。

### 持久化

插件启用状态、来源、时间戳与清单哈希存放在 SQLite 的 `kv` 表键 `plugins.state.json` 中（不新增表结构）。插件文件位于 `<DATA_DIR>/plugins/<id>/`。内置插件首次发现时默认启用；状态中不再存在的插件条目会被自动清理。

---

## 7. 管理 API 一览

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/plugins` | `{ plugins: PluginView[] }`（内置优先，其次按名称） |
| GET | `/api/plugins/contributions` | 已启用插件的 `{ tools, themes, snippets, panels, terminalMenu }`（每项带 `pluginId`） |
| GET | `/api/plugins/samples` | 示例插件列表 `{ samples: SamplePlugin[] }` |
| POST | `/api/plugins/install` | 安装（zip 上传 / zipBase64 / url / sample），返回 201 |
| POST | `/api/plugins/{id}/upgrade` | 升级已安装插件，返回 200 |
| GET | `/api/plugins/{id}` | `{ plugin }` |
| POST | `/api/plugins/{id}/enable` | 启用（启动 sidecar），返回最新 `plugin`（失败时附 `warning`） |
| POST | `/api/plugins/{id}/disable` | 禁用（停止 sidecar） |
| POST | `/api/plugins/{id}/restart` | 重启 sidecar（未启用返回 400） |
| DELETE | `/api/plugins/{id}` | 卸载 → `{ ok: true, id }` |
| GET | `/api/plugins/{id}/logs?lines=200` | `{ lines, running }` |
| GET | `/api/plugins/{id}/health` | 健康探测结果 |
| GET/HEAD | `/api/plugins/{id}/assets/{path...}` | 插件静态资源（仅已启用） |
| ANY | `/api/plugins/{id}/api/{path...}` | Sidecar 代理（或内置插件 native handler） |

`PluginView` 字段：`id, name, version, description, author?, homepage?, icon, color, category, builtin, removable, enabled, status, port?, lastError?, permissions[], contributes{panels[], tools[{id,name}], snippets, themes, terminalMenu}, installDir?, source?, installedAt?, updatedAt?, hasBackend, hasFrontend, backendMode`。

失败响应统一为 `{ "error": "中文错误信息" }`，HTTP 状态码：400 校验失败、404 不存在、409 冲突/未启用、503 未运行。

---

## 8. 前端集成点

- **插件管理界面**：`components/panels/plugins/PluginsPanel.tsx`（主导航「插件」，`nav-plugins`）——卡片网格、统计条、启停开关、重启、健康检查、日志对话框、卸载确认、安装对话框（示例 / 上传 ZIP / URL 三个标签页）。
- **动态面板导航**：`ConsoleShell` 读取 `GET /api/plugins/contributions`，将已启用插件的 `panels` 追加到主导航（`nav-plugin-<panelId>`；视图容器 `view-plugin-<panelId>` 渲染 `<PluginPanelHost />`，内置 nginx 面板为 `nav-plugin-nginx` / `view-plugin-nginx`）。插件启用/禁用/安装/卸载后派发窗口事件 `nebula:plugins-changed`，`PluginsPanel`、`ConsoleShell` 与 `TerminalAppearance` 监听并刷新。
- **主题**：`TerminalAppearance` 的 `usePluginThemePresets()` / `getAllThemePresets()` / `setPluginTerminalThemes()`；`TerminalSettingsPanel` 与终端右键主题菜单展示插件主题。
- **快捷命令**：`Snippets` 面板识别 `fromPlugin` / `readOnly`，显示只读徽标并隐藏编辑/删除。
- **软件中心**：`/api/install/tools` 返回插件工具（带 `pluginId`），检查与安装流程无需改动。
- **终端右键菜单**：`GET /api/plugins/contributions` 的 `terminalMenu` 供终端右键菜单追加插件命令项（可选集成）。

---

## 9. 示例插件

仓库 `examples/plugins/` 提供三个示例，并已打包为 `examples/plugins/dist/*.zip`：

| 示例 | 类型 | 演示内容 |
| --- | --- | --- |
| `theme-neon` | 数据包（C） | 1 个终端主题 `neon-ocean`、2 条只读快捷命令、1 条终端菜单命令 |
| `hello-panel` | iframe 面板（A） | 独立 HTML/CSS/JS 面板 + postMessage 桥（notify / resize / copy / navigate）+ 1 个软件中心工具 `tree`（apt） |
| `sysinfo-sidecar` | Sidecar + iframe（A） | 零依赖 Node.js Sidecar（token 校验、`/health`、`/api/ping`、`/api/info`、`/api/crash`）+ 面板展示 + 日志/重启/崩溃恢复演示 |

重新打包（纯 Node.js，结果可复现）：

```bash
node scripts/build-sample-plugins.mjs          # 生成 examples/plugins/dist/*.zip
node scripts/build-sample-plugins.mjs --check  # 校验 dist zip 与源目录一致
```

自行开发插件的最小流程：

```bash
mkdir -p my-plugin/ui
cat > my-plugin/plugin.json <<'JSON'
{
  "id": "my-plugin", "name": "My Plugin", "version": "1.0.0",
  "frontend": { "entry": "ui/index.html" },
  "contributes": { "panels": [{ "id": "my", "title": "My", "icon": "Puzzle", "type": "iframe", "entry": "ui/index.html", "order": 50 }] }
}
JSON
echo '<!doctype html><h1>Hello from my-plugin</h1>' > my-plugin/ui/index.html
(cd my-plugin && zip -qr ../my-plugin.zip .)
# 上传 my-plugin.zip，或在插件管理 → 安装插件 → 上传 ZIP 中选择
```

---

## 10. 内置 native 插件范例：wenyu-bots（Bots）

`wenyu-bots`（包 `internal/wenyubots`，面板「Bots」，仿 Orca 的 Bots / 主聊天 / 项目工作区 / 任务编排面板）是首个**完整使用宿主扩展能力的 native 插件**：它通过 `Deps.DB` 直接读写主库 `wy_*` 表，通过 `Lifecycle` 管理后台引擎，通过 `RegisterPublicAPI` 开放 worker 回调前缀，并通过 `Panel.FullBleed` 占满主区。下文以它为范例说明内置 native 插件的宿主扩展接口；功能与 API 见 [`GO-wenyu.md`](./GO-wenyu.md)，安全见 [`SECURITY.md`](./SECURITY.md)。

> 说明：宿主扩展 API 的签名以 [`WENYU-CONTRACT.md`](./designs/orca-bots/WENYU-CONTRACT.md) §1 为准（由 W01 在 `internal/plugins/builtin/builtin.go`、`internal/plugins/manifest.go`、`internal/plugins/manager.go`、`internal/api/{builtin_db,auth_middleware,server,obs,stub_misc}.go`、`internal/store` 中实现）。现有内置插件（如 `nginx`）无需改动，新字段零值安全。

### 10.1 宿主 `builtin` 扩展接口

```go
// internal/plugins/builtin/builtin.go（扩展后）
type Panel struct {
    ID          string `json:"id"`
    Title       string `json:"title"`
    Description string `json:"description,omitempty"`
    Category    string `json:"category,omitempty"`
    Icon        string `json:"icon,omitempty"`
    Type        string `json:"type"`  // "iframe" | "native"
    Entry       string `json:"entry"`
    Order       int    `json:"order,omitempty"`
    FullBleed   bool   `json:"fullBleed,omitempty"` // 仅内置 native 面板允许
}

// DBHandle 由 internal/api 的 builtinDB 实现（每次调用取当前 *store.Store，备份恢复后自动指向新库）
type DBHandle interface {
    ExecContext(ctx context.Context, query string, args ...any) (sql.Result, error)
    QueryContext(ctx context.Context, query string, args ...any) (*sql.Rows, error)
    BeginTx(ctx context.Context, opts *sql.TxOptions) (*sql.Tx, error)
    Generation() uint64 // 数据库文件被恢复替换后递增
}

type Deps struct {
    HostCreds func(id string) (any, error) // 已解密 *models.HostRecord
    Audit     func(typ, message, hostID, hostName string, meta map[string]any)
    DataDir   string
    Version   string
    DB        DBHandle                  // 新增：主库句柄（单连接，短事务）
    BaseURL   string                    // 新增：http://127.0.0.1:<port>（worker 回调基址）
    Runtime   any                       // 新增：可选，由插件断言
    Events    func(kind string, payload any) // 新增：可选，宿主事件回调
}

type Lifecycle struct {
    Start   func(ctx context.Context, d Deps) error
    Stop    func(ctx context.Context) error
    Refresh func(ctx context.Context) error
    Health  func() map[string]any
}
func RegisterLifecycle(id string, lc Lifecycle)
func LifecycleStart(ctx context.Context, id string) error // 未注册返回 nil
func LifecycleStop(ctx context.Context, id string) error
func LifecycleStopAll(ctx context.Context)
func LifecycleRefresh(ctx context.Context)
func LifecycleHealth(id string) map[string]any

func RegisterPublicAPI(pluginID, prefix string, guard func(*http.Request) bool)
func PublicAPIAllowed(r *http.Request) (pluginID string, ok bool) // 路径匹配 prefix 且 guard(r) 为真
```

- **`Deps.DB` / `Generation()`**：`internal/api/builtin_db.go` 的 `builtinDB` 实现 `DBHandle`，每次调用 `s.DB.DB`（恢复后自动换到新库）；`store.Store.Generation()` 在 `RestoreBackup` 成功后递增。插件不应缓存 `*sql.DB` 指针，而应每次用 `a.db` 并在 `schemaGen != a.db.Generation()` 时重跑幂等 schema（`ensureSchema`）。
- **`Deps.BaseURL`**：由 `initPlugins` 注入 `fmt.Sprintf("http://127.0.0.1:%d", cfg.Port)`；插件用它拼 worker 回调前缀 `BaseURL + "/api/plugins/wenyu-bots/api"`（注入子进程的 `WENYU_API`）。
- **`Deps.Runtime` / `Deps.Events`**：可选扩展点（如跨插件事件、宿主运行期对象）；使用前必须类型断言并容错（`nil` 安全）。
- **注入时机**：`builtin.SetDeps` 由 `api.New` 调用；`RegisterNative` 的工厂 `func(Deps) http.Handler` 在 deps 就绪后（或注册时立即）调用。因此依赖 `Deps` 的插件应在工厂里创建实例并保存到包级变量，Lifecycle 回调再使用该实例，不要在 `init()` 里调用 `GetDeps()`。

### 10.2 注册范例（`internal/wenyubots/builtin.go`）

```go
package wenyubots

const PluginID = "wenyu-bots"
const WorkerTokenHeader = "X-Wenyu-Worker-Token"
const WorkerTokenPrefix = "wy_"

var (
    instanceMu sync.Mutex
    instance   *App
)

func init() {
    builtin.Register(builtin.Definition{
        ID: "wenyu-bots", Name: "Bots", Version: "1.0.0",
        Description: "仿 Orca 的 Bots / 主聊天 / 项目与工作区面板：多 bot 会话、任务编排、Needs you 待办与运行状态。",
        Author: "Nebula Console", Icon: "Bot", Color: "#22d3ee", Category: "ai",
        Permissions: []string{"hosts:read", "api:proxy", "notifications", "ssh:exec", "bots:admin"},
        Backend: &builtin.Backend{Mode: "native"},
        Contributes: builtin.Contributes{
            Panels: []builtin.Panel{{
                ID: "wenyu-bots", Title: "Bots", Icon: "Bot", Type: "native", Entry: "WenyuBotsPanel",
                Order: 72, Category: "extension", Description: "多 bot 会话 · 项目工作区 · 任务编排 · Needs you",
                FullBleed: true,
            }},
        },
    })
    builtin.RegisterNative(PluginID, func(deps builtin.Deps) http.Handler {
        a := NewApp(deps)
        instanceMu.Lock()
        instance = a
        instanceMu.Unlock()
        return a
    })
    builtin.RegisterLifecycle(PluginID, builtin.Lifecycle{
        Start:   func(ctx context.Context, d builtin.Deps) error { return currentApp().Start(ctx) },
        Stop:    func(ctx context.Context) error { return currentApp().Stop(ctx) },
        Refresh: func(ctx context.Context) error { return currentApp().Refresh(ctx) },
        Health:  func() map[string]any { return currentApp().Health() },
    })
    builtin.RegisterPublicAPI(PluginID, "/api/plugins/wenyu-bots/api/worker/", func(r *http.Request) bool {
        return r.Header.Get(WorkerTokenHeader) != ""
    })
}
```

宿主以 `internal/api/wenyubots_builtin.go` 一行空白 import 链接该包：

```go
package api

import _ "github.com/nebula-console/nebula/internal/wenyubots"
```

### 10.3 Lifecycle 语义

插件管理器（`internal/plugins/manager.go`）对**内置且无 sidecar** 的条目调用生命周期钩子（锁外执行）：

| 钩子 | 触发时机 | `wenyu-bots` 实现 |
| --- | --- | --- |
| `Start(ctx, deps)` | `StartAllAsync` 对已启用内置插件、`Enable`、`Restart`（先 Stop 再 Start）；宿主 `rootCtx` 可取消 | `ensureSchema` → 构造 `bus`/`policy`/`secrets` → `engine.Start(ctx)`（调度循环 + `Recover()` 孤儿清理）→ `startBackground(ctx)`（needs 过期 ticker + outbox pump） |
| `Stop(ctx)` | `Disable`、`Restart`、`StopAll`（`Shutdown()` 先调 `LifecycleStopAll`，3s 超时）、宿主取消 `rootCtx` | `engine.Stop` + `bus.Close`（结束所有 SSE 连接）+ `cancel`；幂等 |
| `Refresh(ctx)` | 备份恢复后 `resetCachesAfterRestore()` 调用 `LifecycleRefresh` | 比较 `db.Generation()` 重跑幂等 schema、`engine.Recover()`、`bus.Publish` snapshot 让前端全量刷新 |
| `Health()` | `GET /api/plugins/{id}/health`（或 `GET /api/plugins` 的 `Health` 合并） | 返回 `{ok, schemaVersion, sseClients, ...}`；宿主合并进返回 map，`ok` 取 `lc["ok"]` |

约定：

- 所有钩子必须**幂等**且对未初始化实例安全（返回中文错误或 `503`，不 panic）；`Health()` 在未启动/已停止时返回 `{ok:false, ...}`。
- 未注册 `Lifecycle` 的插件在 `LifecycleStart/Stop/Refresh` 时返回 `nil`（兼容现有 9 个内置插件）。
- 禁用插件后其 native API 经宿主代理返回 `409`；启用后 `Start` 重新拉起引擎，数据仍在 `nebula.db`。
- 关闭宿主时 `Shutdown()` 在 `httpSrv.Shutdown` 之前调用 `LifecycleStopAll(ctx 3s)`，保证 SSE/worker 进程组不会拖满关停超时。

### 10.4 RegisterPublicAPI 与 worker 回调

worker（`claude`/`codex`/`shell` 子进程）无法携带浏览器 Cookie/CSRF 头，因此本插件在 `authWrap` 中开一个精确前缀的免登录通道，但**令牌校验始终在 handler 内完成**：

```go
// builtin.go：前缀精确到 /worker/，且仅当请求带 worker 令牌头时才命中 guard
builtin.RegisterPublicAPI(PluginID, "/api/plugins/wenyu-bots/api/worker/", func(r *http.Request) bool {
    return r.Header.Get(WorkerTokenHeader) != ""
})

// internal/api/auth_middleware.go authWrap（步骤 4 之前）
if _, ok := builtin.PublicAPIAllowed(r); ok {
    next.ServeHTTP(w, r) // handler 自验 worker 令牌
    return
}
```

```go
// internal/wenyubots/worker_auth.go（handler 内强制校验）
func (a *App) authWorker(r *http.Request) (dispatchID string, token string, ok bool) {
    tok := r.Header.Get(WorkerTokenHeader)
    if !strings.HasPrefix(tok, WorkerTokenPrefix) {
        return "", "", false
    }
    sum := sha256.Sum256([]byte(tok))
    // 查 wy_dispatches.token_hash，subtle.ConstantTimeCompare 比较；
    // 要求 status IN ('starting','running') 且 token_expires_at 未过期
    ...
}
```

- 路径在插件 handler 中看到的仍是去前缀后的 `/worker/heartbeat`、`/worker/report` 等；不匹配前缀的请求继续走 `authWrap` 正常鉴权，`PublicAPIAllowed` 返回 false 时未登录访问返回 401。
- **`NEBULA_AUTH_DISABLED=1` 时 guard 仍不影响语义**：handler 的令牌校验不依赖 `s.auth`，测试环境同样不能无令牌调用 `/worker/*`。
- 公开前缀只有 `/worker/`；`/runs`、`/needs`、`/secrets`、`/approvals`、`/security` 等其他端点始终要求 Cookie/Bearer，worker 令牌不能用于它们。

### 10.5 FullBleed 面板与 ConsoleShell 渲染

`Panel.FullBleed` 仅允许**内置且 `type: "native"`** 的面板使用；第三方 manifest 或 iframe 面板声明 `fullBleed: true` 在 `ValidateManifest` 返回 `400`（`PanelSpec` 新增 `FullBleed bool json:"fullBleed,omitempty"`）。

- 前端 `PluginPanelSpec` 增加 `fullBleed?: boolean`；`ConsoleShell` 计算 `const fullBleed = Boolean(activePluginPanel?.fullBleed)`。
- 当 `fullBleed` 且桌面 `lg+` 时（`view === "plugin-panel:wenyu-bots:wenyu-bots"`）：
  - 宿主原有 300px 主机侧栏隐藏，改为 **48px rail** 形态（复用 `sidebarRail` 分支），rail 上新增按钮 `btn-host-sidebar-open`（`PanelLeftOpen` 图标）；
  - 点击该按钮打开宿主主机侧栏**抽屉**（`hostRailOpen`，宽 300px 可关闭，内部渲染 `<Sidebar />`）；
  - 主区容器 `p-0`，面板组件占满 `h-full min-h-0`（Bots 自己的 `bots-rail` 默认 320px + 右侧详情区）。
- 移动端保持不变：`<=1024px` 由面板自身处理左栏抽屉，`<=640px` 主区全屏 + `bots-mobile-back`。
- `onNavigate`、`onOpenHost` 经 `PluginPanelHost` 透传给 native 面板（`WenyuBotsPanel` 可跳转到宿主文件/终端视图或打开主机终端）；顶栏铃铛在 `pluginPanels` 含 `wenyu-bots` 时用 `useWenyuState()` 显示 `needsYou` 计数红点并跳转 Bots 视图。
- 面板元数据：`Category: "extension"`、`Order: 72`、`Icon: "Bot"`、`Color: "#22d3ee"`；Hub 卡片 key `hub-card-plugin-panel:wenyu-bots:wenyu-bots`，`PLUGIN_PANEL_DEFAULTS["wenyu-bots"]`、`PLUGIN_ICONS.Bot`、`CommandPalette` 图标表需同步补 `Bot`。

### 10.6 新权限标签

`internal/plugins/manifest.go` 的 `PermissionLabels`（白名单）与 `components/plugins/types.ts` 的 `PERMISSION_LABELS` 同步新增：

| 权限 | 后端标签 | 说明 |
| --- | --- | --- |
| `ssh:exec` | 远程 SSH 执行命令 | 通过宿主在已保存主机执行命令（强于 `hosts:read`） |
| `hosts:write` | 修改主机记录 | 预留 |
| `bots:read` | 读取 Bots 数据 | 读 bot/chat/run/task/needs/logs（脱敏后） |
| `bots:write` | 创建/修改 Bots 数据 | 建/改 bot、项目、工作区等 |
| `bots:run` | 触发 Bot 运行 | 发起/取消/重试 run |
| `bots:approve` | 审批 Bot 权限请求 | 回答 Needs、管理审批规则 |
| `bots:secrets` | 管理 Bot 凭据 | 只写/列掩码，永不读明文 |
| `bots:admin` | Bots 插件完整管理权限 | 以上 `bots:*` 的完整管理标签 |

`wenyu-bots` 声明 `["hosts:read","api:proxy","notifications","ssh:exec","bots:admin"]`。注意：v1 权限仍为**声明式**（用于 UI 展示与安装审阅），宿主不做运行时拦截；实际访问控制由登录态、策略引擎、worker 令牌与内置插件身份保证。外部插件声明 `bots:*` 不获得内置插件能力。

### 10.7 native handler 中的 SSE

Bots 面板的实时推送走 SSE（`GET /api/plugins/wenyu-bots/api/events`），不用 WebSocket（避免 `CheckOrigin` 问题并复用 Cookie GET 免 CSRF）。宿主 `apiJSONWriter` 实现了 `Flush()` 与 `Unwrap()`，native handler 应通过 `http.ResponseController` 获取 Flusher（兼容包装 writer）：

```go
func (a *App) handleEvents(w http.ResponseWriter, r *http.Request) {
    w.Header().Set("Content-Type", "text/event-stream; charset=utf-8")
    w.Header().Set("Cache-Control", "no-cache")
    w.Header().Set("Connection", "keep-alive")
    w.Header().Set("X-Accel-Buffering", "no")

    rc := http.NewResponseController(w)
    if _, err := io.WriteString(w, "retry: 3000\n\n"); err != nil {
        return
    }
    if err := rc.Flush(); err != nil {
        writeErr(w, 500, "当前连接不支持流式响应")
        return
    }
    ch, cancel := a.bus.Subscribe()
    defer cancel()
    for {
        select {
        case ev, ok := <-ch:
            if !ok { return } // 慢客户端被总线踢出，浏览器会自动重连并带 Last-Event-ID
            fmt.Fprintf(w, "id: %d\nevent: %s\ndata: %s\n\n", ev.Seq, ev.Kind, mustJSON(ev))
            if rc.Flush() != nil { return }
        case <-r.Context().Done():
            return
        }
    }
}
```

- `bus.Publish` 非阻塞：订阅者 chan 容量 64，满则标记 lag 并关闭该订阅；重连后按 `Last-Event-ID` 从 `wy_events` 回放（最多 512 条），若 seq 跳号先发 `event: resync` + `data: {"seq":<latest>}` 让前端补拉快照。
- 每 15s 写 `: ping\n\n` 注释保活；每个连接 `defer cancel()` 并递减 `sseClients`（`Health()` 可观测）。
- 浏览器端检测到 45s 无帧或 `onerror` 时降级为 5s `GET /sidebar`（`If-None-Match` → 304）轮询。

### 10.8 路由与前缀约定

- 宿主路径：`ANY /api/plugins/wenyu-bots/api/{path...}` 经 `handlePluginAPIProxy`：若插件为内置或 `mode == "native"`，取 `builtin.NativeHandler(id)`，剥去 `/api/plugins/wenyu-bots/api` 前缀后交给 handler（`.../api` → `/`），并注入 `X-Nebula-Plugin-Id`、`X-Nebula-User-Id`；查询串、方法、请求体原样透传。
- handler 内部使用 `http.NewServeMux()` 注册**相对路径**（Go 1.22 方法+路径模式）：

```go
func (a *App) ServeHTTP(w http.ResponseWriter, r *http.Request) {
    mux := http.NewServeMux()
    a.registerCore(mux)     // /sidebar /events /bots... /chats... /messages... /projects /workspaces /search /settings /doctor
    a.registerEngine(mux)   // /runs /tasks /dispatches
    a.registerNeeds(mux)    // /needs /items /notify /worker/*
    a.registerSecurity(mux) // /secrets /approvals /policy /security/policy /webhooks
    mux.ServeHTTP(w, r)
}
```

  未命中返回 `404 {"error":"接口不存在"}`；`GET /` 返回 `{plugin:"wenyu-bots",version:"1.0.0",endpoints:[...]}`。所有错误为 `{"error":"中文"}`, 请求体用 `decodeJSON` 限制 1MB（worker `report` ≤256KB、入站 webhook ≤64KB），响应带 `Cache-Control: no-store`。
- 前缀不匹配 `wenyu-bots` 的插件请求不会进入本 handler。

### 10.9 测试

```bash
# 单元测试（无需真实 CLI / SSH / 外网；-race）
go test -race ./internal/wenyubots/... ./internal/agentrt/...
go test -race ./internal/plugins/... ./internal/api/... ./internal/store/...

# 端到端验证脚本（自动发现，独立端口 + 临时 DATA_DIR + NEBULA_AUTH_DISABLED=1）
node scripts/verify-wenyu.mjs              # 3091 注册/CRUD/SSE/编排/Needs/通知/webhook/审计/鉴权
node scripts/verify-wenyu-data.mjs         # 3092 wy_* schema / 备份恢复 / FTS / ETag / 洁净数据目录
node scripts/verify-wenyu-runtime.mjs      # 3093 internal/agentrt 超时/取消/env 白名单/脱敏/doctor
node scripts/verify-wenyu-security.mjs     # 3094 秘密/策略/审批/worker 令牌/webhook HMAC/CSRF
node scripts/verify-wenyu-ui.mjs           # 3430 Playwright 真实浏览器 + 4 档响应式 + 截图
node scripts/verify-all.mjs --only=wenyu,wenyu-data,wenyu-runtime,wenyu-security
```

测试要点与可复用模式：

- **无宿主依赖的 handler 单测**：用 `httptest.NewRecorder()` + `App.ServeHTTP`；注入一个内存/临时 SQLite 的假 `builtin.DBHandle`（`Generation()` 可手控递增以测试 `Refresh`），不需要启动完整宿主。
- **公开前缀守卫单测**：在 `internal/plugins` / `internal/api` 测试 `RegisterPublicAPI` + `PublicAPIAllowed`：带 `X-Wenyu-Worker-Token` 命中 guard 放行，无头 → 401；未知前缀不匹配。
- **FullBleed 校验单测**：`ValidateManifest` 对内置 native + `fullBleed:true` 通过；第三方 manifest / iframe 面板 + `fullBleed:true` → 400 中文错误。
- **SSE**：用 `httptest.NewServer`（真实 Flusher）验证首帧 `retry: 3000`、事件 `id:` 顺序、`Last-Event-ID` 回放与 `: ping`；用 `ResponseController` 避免直接类型断言 `http.Flusher` 在包装 writer 下失败。
- **UI**：沿用 `scripts/verify-plugins-ui.mjs` 的 `findChromium` / `attachPageListeners`（console error / pageerror / failedRequests），截图输出到 `docs/screenshots/wenyu/`；测试用 `shell` agent 与假 worker，不依赖 `claude`/`codex`。

---

## 11. 内置插件注册（Go 侧）

内置插件编译进二进制，通过 `internal/plugins/builtin` 注册（在插件包自己的 `init()` 中调用，并由 `internal/api` 以空白 import 链接）：

```go
package nginx

import "github.com/nebula-console/nebula/internal/plugins/builtin"

func init() {
    builtin.Register(builtin.Definition{
        ID: "nginx", Name: "Nginx", Version: "1.0.0",
        Description: "…", Icon: "Globe", Color: "#34d399", Category: "ops",
        Permissions: []string{"hosts:read", "api:proxy", "notifications"},
        Backend: &builtin.Backend{Mode: "native"},
        Contributes: builtin.Contributes{
            Panels: []builtin.Panel{{ID: "nginx", Title: "Nginx", Icon: "Globe", Type: "native", Entry: "NginxPanel", Order: 60}},
            Tools: []builtin.Tool{{
                ID: "nginx", Name: "Nginx", Tagline: "高性能 Web 服务器与反向代理", Description: "…",
                Category: "ops", Icon: "Globe", Color: "#34d399", Bin: "nginx", VersionCmd: "nginx -v",
                Method: "apt", Pkg: "nginx", NeedsSudo: true, Eta: "约 30–90 秒",
            }},
        },
    })
    // handler 可以是 http.Handler、func(http.ResponseWriter, *http.Request) 或工厂 func(builtin.Deps) http.Handler
    builtin.RegisterNative("nginx", NewHandler)
}
```

API：

- `builtin.Register(Definition)` — 注册内置插件清单；`Backend` 缺省为 `native`；`Definition` 的 JSON 结构与 `plugin.json` 一致。
- `builtin.RegisterNative(id, handler)` — 注册 native handler；请求 `ANY /api/plugins/<id>/api/...` 会去掉 `/api/plugins/<id>` 前缀（即 `.../api/status?a=1` → `/status?a=1`，`.../api` → `/api`）后交给 handler，查询串、方法、请求头与请求体原样透传。
- `builtin.SetDeps(builtin.Deps{HostCreds, Audit, DataDir, Version})` / `builtin.GetDeps()` — 宿主 `api.New` 注入主机凭据（`HostCreds(id)` 返回解密后的 `*models.HostRecord`，以 `any` 传出）与审计函数等；native handler 在处理请求时读取。
- `builtin.All()` / `builtin.Get(id)` / `builtin.NativeHandler(id)` / `builtin.NativeIDs()`。

内置插件默认启用、可禁用/启用、**不可卸载**（`DELETE` 返回 400）；禁用后其 native API 返回 `409`，工具、面板与快捷命令贡献从各接口消失。前端 native 面板在 `components/plugins/nativePanels.tsx` 中按 `entry` 映射（如 `NginxPanel` → `@/components/panels/nginx/NginxPanel`）。

---

## 12. 限制与注意事项

- 插件与宿主同用户运行；Sidecar 可执行任意命令（受 `command[0]` 白名单/相对路径约束，但脚本内容不受限）。
- 插件工具仅支持 `npm` / `nvm` / `apt` 三种安装方式，且 `bin`、`versionCmd`、`pkg` 受严格字符集限制；不支持自定义安装脚本（避免在远端主机执行任意命令）。
- 第三方插件不支持 `native` 面板/后端；不支持 sidecar 监听非 `127.0.0.1` 以外的用途（宿主只代理本机端口）。
- 主题调色板不包含滚动条颜色时使用默认半透明值。
- 每个 sidecar 的日志仅在内存中保留最近 200 行，重启宿主后清空。
- 插件目录不随 `nebula.db` 备份；升级/卸载会直接替换/删除 `<DATA_DIR>/plugins/<id>/`。
