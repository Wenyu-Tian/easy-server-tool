# 集成约定（Worker C 发布 — 仪表盘 / 快捷命令 / 会话审计 / 命令面板）

> 本文件由 Worker C 维护，供 Worker A（外壳/终端）、Worker B（文件/软件）对接。所有路径均已实现并提交。

## 1. 文件清单（Worker C 所有权）

| 类别 | 文件 | 说明 |
| --- | --- | --- |
| API | `app/api/dashboard/overview/route.ts` | `GET` 仪表盘总览（本机指标 + 主机/会话/快捷命令/审计聚合） |
| API | `app/api/dashboard/host-stats/route.ts` | `POST { hostId }` 通过 SSH 采集远程 `uptime; free -m; df -h /` |
| API | `app/api/snippets/route.ts` | `GET` 列表、`POST` 创建 |
| API | `app/api/snippets/[id]/route.ts` | `GET` / `PUT` / `PATCH` / `DELETE` |
| API | `app/api/snippets/seed/route.ts` | `POST` 加载内置示例（跳过已存在项） |
| API | `app/api/audit/route.ts` | `GET` 查询、`POST` 写入、`DELETE` 清空 |
| lib | `lib/audit.ts` | 服务端审计存储：`auditLog`, `listAudit`, `clearAudit`, `auditTypeCounts`, `recentAudit`；加载时自动 `bindAuditSink` 绑定 `auditBus` |
| lib | `lib/audit-shared.ts` | 纯类型/常量（前后端共享，无 Node 依赖）：`AuditEvent`, `AUDIT_TYPES`, `auditTypeLabel`, `auditTypeStyle` 等 |
| lib | `lib/dashboard.ts` | `getOverview`, `getSystemMetrics`, `getRemoteHostStats`, `parseRemoteStats` 及类型 `DashboardOverview`, `DashboardSystemMetrics`, `RemoteHostStats`, `RemoteHostStatsResult` |
| lib | `lib/snippets.ts` | `listSnippets`, `getSnippet`, `createSnippet`, `updateSnippet`, `deleteSnippet`, `loadPresets`, `normalizeTags`, `PRESET_SNIPPETS`（底层复用 `lib/server/store.mjs` 的 `snippets.json`，原生 `tags` 字段） |
| lib | `lib/nebula-events.ts` | 前端事件名与分发辅助：`NEBULA_EVENTS`, `emitNavigate`, `emitOpenHost`, `emitNewHost`, `emitSendCommand`, `emitToggleCommandPalette`, `emitOpenCommandPalette` |
| 组件 | `components/panels/dashboard/Dashboard.tsx` | `export function Dashboard(props?: DashboardProps)` + default |
| 组件 | `components/panels/snippets/Snippets.tsx` | `export function Snippets(props?: SnippetsProps)` + default |
| 组件 | `components/panels/audit/AuditLog.tsx` | `export function AuditLog(props?: AuditLogProps)` + default |
| 组件 | `components/CommandPalette.tsx` | `export function CommandPalette(props?: CommandPaletteProps)` + `useCommandPalette()` + default |
| 脚本 | `scripts/ui-verify.mjs` | Playwright 全面 UI 校验（截图 + 自动断言） |
| 文档 | `docs/UI-VERIFICATION.md`, `docs/screenshots/*.png` | 截图与逐项核对结论 |

## 2. API 约定

所有错误响应统一为 `{ "error": "中文错误信息" }` + 非 2xx 状态码。

### 2.1 `GET /api/dashboard/overview`
返回（`Cache-Control: no-store`）：

```ts
{
  generatedAt: string;
  system: {
    timestamp: number; hostname: string; platform: string; release: string; arch: string;
    uptimeSec: number; loadAvg: [number, number, number];
    cpuCount: number; cpuModel: string; cpuUsagePercent: number;
    memTotal: number; memUsed: number; memFree: number; memAvailable: number; memPercent: number;
    swapTotal: number; swapUsed: number;
    diskMount: string; diskTotal: number; diskUsed: number; diskAvailable: number; diskPercent: number;
    nodeVersion: string; currentTime: string;
  };
  hosts: {
    total: number; online: number; offline: number; unknown: number;
    byGroup: { group: string; count: number; online: number }[];
    list: HostPublic[];           // 最多 200 台
  };
  sessions: {
    total: number;
    active: number;               // 历史记录中 connected/connecting 的数量
    connected: number;            // 当前活动会话数（lib/server/sessions.mjs listActiveSessions）
    activeList: { id, hostId, hostName, status, startedAt }[];
    recent: SessionSummary[];     // 最近 8 条
  };
  snippets: { total: number };
  audit: { total: number; recent: AuditEvent[] };  // 最近 8 条
}
```

- 本机 CPU 使用率为两次采样差值（约 150ms），全局缓存 2 秒；内存使用 `/proc/meminfo` 的 `MemAvailable`；磁盘使用 `fs.statfs('/')`。
- 数据来源：`lib/server/store.mjs`（`listHosts`, `listSessions`, `listSnippets`）、`lib/server/sessions.mjs`（`listActiveSessions`）、`lib/audit.ts`。

### 2.2 `POST /api/dashboard/host-stats`
请求体 `{ "hostId": "host_xxx" }`。响应恒为 200（除缺少 `hostId` 返回 400）：

```ts
{
  hostId: string;
  ok: boolean;
  stats: null | {
    timestamp: number;
    uptimeText?: string; uptimeSec?: number;
    loadAvg: [number, number, number] | null;
    memTotalMb?: number; memUsedMb?: number; memFreeMb?: number; memAvailableMb?: number; memPercent?: number;
    diskTotal?: string; diskUsed?: string; diskAvail?: string; diskPercent?: number; diskMount?: string;
  };
  error?: string;      // 失败时的中文说明（describeSshError）
  latencyMs?: number;
  raw?: string;        // 截断的原始输出（调试用，≤ 1200 字符）
}
```

- 通过 `lib/ssh.ts` 的 `withSsh(hostId, ...)` + `execSshCommand` 执行 `LC_ALL=C sh -c 'uptime; echo "@@SPLIT@@"; free -m; echo "@@SPLIT@@"; df -h /'`，总超时 8 秒，失败优雅返回 `ok:false, stats:null`。

### 2.3 快捷命令 `/api/snippets`
- `GET /api/snippets` → `{ snippets: Snippet[] }`（按创建时间倒序；`Snippet = { id, name, command, description, category, tags: string[], createdAt, updatedAt }`）。
- `POST /api/snippets` body `{ name, command, description?, category?, tags?: string[] | string }` → `201 { snippet }`；校验失败 `400 { error }`。`name` ≤ 80、`command` ≤ 8000、`description` ≤ 300、`category` ≤ 30、`tags` 最多 10 个 × 20 字符（支持逗号/中文逗号分隔字符串，自动去重、去 `#` 前缀）。
- `GET /api/snippets/:id` → `{ snippet }`；`PUT` / `PATCH /api/snippets/:id` body 同上（部分字段更新）→ `{ snippet }`；`DELETE /api/snippets/:id` → `{ ok: true, snippet }`。
- `POST /api/snippets/seed` → `{ ok: true, added, skipped, snippets }`：加载 10 条内置示例（`uname -a`, `df -h`, `htop`, `docker ps`, `pm2 list`, `ss -tulpn`, `ps aux --sort=-%mem`, `uptime`, `last -n 20`, `journalctl -f`），跳过同名或同命令的已存在项。
- 创建 / 更新 / 删除 / 加载示例都会写入审计（type `snippet`）。

### 2.4 审计 `/api/audit`
- `GET /api/audit?limit=50&offset=0&hostId=&type=&q=` → `{ events, total, limit, offset, hasMore, counts, totalAll }`
  - `events: AuditEvent[]`，按时间倒序；`type` 支持逗号分隔多个（如 `connect,error`）；`hostId=all` / `type=all` 等同不筛选；`q` 对 message / hostName / type / meta 做不区分大小写包含匹配；`limit` 上限 200。
  - `counts: Record<string, number>` 为当前 `hostId` 筛选下各类型计数（用于筛选 chips 徽标）；`totalAll` 为其总和。
- `POST /api/audit` body `{ type, message, hostId?, hostName?, meta?, ts? }` → `201 { event }`；`message` / `type` 必填。
- `DELETE /api/audit` 或 `DELETE /api/audit?hostId=xxx` → `{ ok: true, removed }`（清空全部或指定主机的事件）。

### 2.5 事件模型 `AuditEvent`
```ts
{
  id: string;              // aud_xxxxxxxxxxxxxxxx
  ts: string;              // ISO 时间
  type: AuditTypeInput;    // 常用：connect | disconnect | error | file-upload | file-download | install | command | session | rename | delete
                           // 额外：host | snippet | test（未知类型 UI 以通用图标展示）
  message: string;         // ≤ 600 字符
  hostId?: string;
  hostName?: string;
  meta?: Record<string, unknown>;   // 序列化后 ≤ 4000 字符，UI 以 key/value 小标签展示前 6 项
}
```
存储位置：`data/audit.json`（最多保留 2000 条），通过 `globalThis.__nebula_audit_store__` 在 Next.js 路由与 `server.mjs` 间共享缓存，写入使用原子写。

## 3. 审计写入方式（给 Worker A / B）

### 3.1 直接调用 helper（推荐给 Next.js 路由 / TS 模块）
```ts
import { auditLog } from "@/lib/audit";

await auditLog({
  type: "file-upload",
  message: "上传文件 app.log 到 /tmp",
  hostId, hostName,
  meta: { path: "/tmp/app.log", size: 1024 },
});
```
`auditLog` 永不抛错，可 `await` 也可 fire-and-forget。参数均会裁剪长度，`meta` 不可序列化时自动忽略。

### 3.2 通过审计总线（推荐给 `server.mjs` / `server/terminal.mjs` 等 MJS 模块）
```js
import { emitAudit } from "./lib/server/auditBus.mjs"; // 或相对路径
emitAudit({ type: "connect", message: `已连接 ${host.name}`, hostId: host.id, hostName: host.name });
```
`lib/audit.ts` 在加载时执行 `bindAuditSink((ev) => auditLog(ev))`。若尚未绑定，事件暂存在内存与 `data/pending-audit.json`，首次加载 `lib/audit.ts` 时自动回放（Worker A 已按此方式接入终端网关与主机测试路由）。

## 4. 前端事件约定（`lib/nebula-events.ts`）

| 事件名 | detail | 监听方 | 说明 |
| --- | --- | --- | --- |
| `nebula:navigate` | `{ view: "dashboard"\|"terminal"\|"files"\|"software"\|"snippets"\|"audit" }`（兼容字符串） | 外壳 `ConsoleShell` | 切换主视图 |
| `nebula:open-host` | `{ hostId: string }`（兼容字符串） | 外壳 `ConsoleShell` | 打开该主机的终端标签 |
| `nebula:new-host` | `{}` | 外壳 `ConsoleShell` | 打开“添加 SSH 主机”对话框 |
| `nebula:send-command` | `{ command: string }`（同时兼容字符串 detail） | 终端 `TerminalPane`（外壳同时传入 `onSendCommand` 回调） | 将命令写入活动会话 pty 并回车（多行命令逐行发送） |
| `nebula:toggle-command-palette` | 无 | `CommandPalette` / 外壳 | 切换命令面板 |
| `nebula:open-command-palette` | 无 | `CommandPalette` / 外壳 | 打开命令面板 |

**终端接入要求**：`TerminalPane` 监听 `nebula:send-command` 并写入 pty stdin + 回车（Worker A 已实现）；外壳可将 `sendCommandToActive` 作为 `onSendCommand` 传给 `Snippets` 与 `CommandPalette`（未传时组件自动分发事件）。

## 5. 组件导出 / Props / 测试选择器

### 5.1 `<Dashboard />` — `@/components/panels/dashboard/Dashboard`
```ts
export interface DashboardProps {
  onNavigate?: (view: NebulaView) => void;   // 未传则分发 nebula:navigate
  onOpenHost?: (hostId: string) => void;     // 未传则分发 nebula:open-host
  onNewHost?: () => void;                    // 未传则分发 nebula:new-host
}
```
- 自包含：每 3 秒轮询 `GET /api/dashboard/overview`（页面隐藏时暂停）；首次加载失败显示错误态 + 重试；轮询失败保留旧数据并显示温和提示；`刷新` 按钮可手动刷新。
- 内容：欢迎标题 + 在线/离线状态 + 时钟；5 张统计卡片（主机总数 / 活动会话 / CPU / 内存 / 磁盘，带进度条与霓虹光晕）；3 张纯 SVG 平滑面积折线图（最近 40 个采样点，保留历史点，0–100% 网格）；最近会话列表（时间、主机、状态、打开终端）；快捷入口（新建主机 / 打开终端 / 文件管理 / 软件中心 / 快捷命令）+ 控制台服务器摘要；主机健康列表（状态点、分组、最近检测时间，可展开调用 `POST /api/dashboard/host-stats` 查看远程负载/内存/磁盘）。无主机时显示空状态与“添加第一台主机”引导。
- 主要 `data-testid`：`dashboard-root`, `dashboard-error`, `dashboard-refresh`, `dashboard-stat-hosts|sessions|cpu|mem|disk`, `dashboard-chart-cpu|mem|disk`, `dashboard-recent-sessions`, `dashboard-quick-actions`, `quick-action-new-host|terminal|files|software|snippets`, `dashboard-host-health`, `dashboard-host-row-<id>`, `dashboard-host-stats-btn-<id>`, `dashboard-empty-hosts`, `dashboard-add-host-btn`。

### 5.2 `<Snippets />` — `@/components/panels/snippets/Snippets`
```ts
export interface SnippetsProps {
  onSendCommand?: (cmd: string) => void;                  // 未传则分发 nebula:send-command
  activeSession?: { id: string; hostName: string } | null; // 用于标题区“活动终端”提示
  showHeader?: boolean;                                    // 默认 true
}
```
- 功能：卡片列表（命令等宽代码块）；搜索（名称/命令/描述/分类/标签）；分类 chips；标签筛选；新建/编辑对话框（名称、命令等宽 textarea、分类带快捷建议、标签带实时解析预览、描述）；表单校验与错误提示；删除确认框（展示命令预览）；一键复制（clipboard API，失败回退 `execCommand`，toast 反馈）；一键发送到终端；`加载示例` 按钮；空状态（加载示例 / 新建命令）；加载骨架；错误态重试。
- 发送多行命令时 `TerminalPane` 逐行写入并回车。
- 主要 `data-testid`：`snippets-root`, `snippets-list`, `snippets-empty`, `snippets-no-results`, `snippet-card-<id>`, `snippet-command-<id>`, `snippet-copy-<id>`, `snippet-send-<id>`, `snippet-edit-<id>`, `snippet-delete-<id>`, `snippet-new-button`, `snippets-seed-button`, `snippets-empty-seed-button`, `snippet-search`, `snippet-category-all`, `snippet-category-<name>`, `snippet-tag-<tag>`, `snippet-dialog`, `input-snippet-name|command|category|tags|description`, `snippet-form-error`, `btn-save-snippet`, `snippet-delete-dialog`, `btn-confirm-delete-snippet`, `btn-cancel-delete-snippet`。

### 5.3 `<AuditLog />` — `@/components/panels/audit/AuditLog`
```ts
export interface AuditLogProps {
  showHeader?: boolean;   // 默认 true
  pageSize?: number;      // 默认 30
  autoRefresh?: boolean;  // 默认 true（每 5 秒，页面隐藏时暂停）
}
```
- 功能：事件列表（宽屏为表格布局，窄屏堆叠；时间 + 相对时间、类型图标与配色徽标、主机、事件详情 + meta 标签）；类型下拉 + 主机下拉 + 类型 chips（带计数）；搜索（250ms 防抖）；自动刷新开关（保持已加载条数）；加载更多；清空全部/当前主机（确认框）；加载骨架、空状态、错误重试；刷新失败温和 toast。
- 主要 `data-testid`：`audit-root`, `audit-list`, `audit-row`（含 `data-event-type`/`data-event-id`）, `audit-empty`, `audit-search-input`, `audit-host-filter`, `audit-type-filter`, `audit-type-chip-all`, `audit-type-chip-<type>`, `audit-clear-filters`, `audit-auto-refresh`, `audit-refresh-button`, `audit-clear-button`, `audit-clear-dialog`, `audit-clear-confirm`, `audit-clear-cancel`, `audit-load-more`。

### 5.4 `<CommandPalette />` — `@/components/CommandPalette`
```ts
export interface CommandPaletteProps {
  open?: boolean;                       // 受控；不传则非受控并自行监听 Ctrl/Cmd+K
  onOpenChange?: (open: boolean) => void;
  onNavigate?: (view: NebulaView) => void;
  onOpenHost?: (hostId: string) => void;
  onNewHost?: () => void;
  onSendCommand?: (cmd: string) => void;
}
export function useCommandPalette(initialOpen?: boolean): { open; setOpen; toggle };
```
- 分组与动作：**页面导航**（仪表盘/终端/文件管理/软件中心/快捷命令/会话记录）、**快速连接主机**（打开时实时拉取 `/api/hosts`；空查询显示前 6 台；状态点 + `user@host:port`；Enter 打开终端）、**快捷命令**（拉取 `/api/snippets`；Enter 发送到活动终端；`Ctrl/⌘+Enter` 或点击带修饰键 → 复制到剪贴板）、**动作**（新建主机、刷新面板数据、前往终端）。
- 交互：`Ctrl+K` / `⌘K` 切换；`Esc` 关闭；`↑/↓` 循环选择；`Home/End`（Ctrl 组合）首尾；`Enter` 执行；鼠标移动/点击；多关键字空格分隔匹配；匹配文本 `<mark>` 高亮；底部快捷键提示栏（Mac 显示 ⌘，其它显示 Ctrl）。
- 无障碍：`role="dialog" aria-modal="true" aria-label="命令面板"`；输入框 `role="combobox" aria-expanded aria-controls aria-activedescendant aria-autocomplete="list"`；结果 `role="listbox"`，分组 `role="group" aria-labelledby"`，条目 `role="option" aria-selected`；打开时记录原焦点并把焦点移到输入框，关闭时（含 Esc / 遮罩点击）恢复原焦点；遮罩点击关闭。
- 主要 `data-testid`：`command-palette`, `command-palette-input`, `command-palette-list`, `command-palette-clear`, `command-palette-empty`, `command-palette-item-<kind>-<id|view>`（kind 为 `nav` / `host` / `snippet` / `action`）。
- 外壳集成：`ConsoleShell` 已按受控模式挂载（`<CommandPalette open={...} onOpenChange={...} onNavigate onOpenHost onNewHost onSendCommand />`），顶栏 `cdp-trigger` 按钮与全局快捷键同时可用。

## 6. 集成检查清单（给 Worker A）
- [x] `ConsoleShell` 已动态挂载 `Dashboard` / `Snippets` / `AuditLog` / `CommandPalette`，并传入对应 props。
- [x] 外壳监听 `nebula:navigate` / `nebula:open-host` / `nebula:new-host` / `nebula:toggle-command-palette` / `nebula:open-command-palette`。
- [x] `TerminalPane` 监听 `nebula:send-command`（字符串或 `{ command }`），写入活动会话 pty。
- [x] `Toaster`（sonner）在外壳挂载一次，面板不重复挂载。
- [x] `lib/audit.ts` 自动绑定 `auditBus`，终端连接/断开/错误与主机测试事件自动入库。
- [ ] （可选，UI 校验用）`TerminalPane` 可提供隐藏的 `data-testid="terminal-live-buffer"` 纯文本缓冲，便于自动化断言终端输出；未提供时 UI 校验以截图人工核对为准。

## 7. UI 校验脚本 `scripts/ui-verify.mjs`
- 用法：`npm run verify:ui`（默认自动 `next build` + 以 `PORT=3100` 启动 `server.mjs`，跑完后终止服务）；或 `node scripts/ui-verify.mjs --no-start --base-url http://127.0.0.1:3000`；`--headed` 非无头调试；`--only=` 预留阶段过滤。
- Chromium 查找顺序：`~/.cache/ms-playwright/chromium-1187/chrome-linux/chrome` → `chromium_headless_shell-1187/chrome-linux/headless_shell` → `/usr/bin/chromium-browser` → `/usr/bin/chromium`。
- 每步真实点击/输入/键盘操作并截图到 `docs/screenshots/NN-*.png`，同时记录自动断言结果、console error、pageerror、失败请求到 `docs/screenshots/report.json`。详见 `docs/UI-VERIFICATION.md`。
