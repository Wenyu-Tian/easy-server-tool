# 集成约定（Worker A 发布 — 主机存储 / SSH / 外壳 / 终端）

> 本文件由 Worker A 维护，供 Worker B（文件管理 + 软件中心）与 Worker C（仪表盘 / 快捷命令 / 审计 / 命令面板）对接。

## 1. 主机存储与加解密

| 模块 | 说明 |
| --- | --- |
| `lib/db.ts`（推荐 import） | 统一 TS 入口，转发自 `lib/server/store.mjs` |
| `lib/server/store.mjs` | 实际实现（JSON 持久化在 `data/hosts.json`、`snippets.json`、`sessions.json`、`settings.json`，凭据 AES-256-GCM 加密） |
| `lib/crypto.ts` / `lib/server/crypto.mjs` | `encryptSecret(plain)`, `decryptSecret(enc)`, `isEncrypted(v)` |
| `lib/server/paths.mjs` | `dataDir()`, `dataFile(name)`, `writeFileAtomic(file, content)`, `readJsonFile(file, fallback)` |

从 `@/lib/db` 可 import：

```ts
import {
  listHosts, getHostPublic, getHostCredentials, getHostRecord,
  createHost, updateHost, deleteHost, updateHostStatus,
  listSnippets, createSnippet, updateSnippet, deleteSnippet,
  getSettings, updateSettings,
  upsertSession, listSessions, getSession, deleteSession,
  saveSessionOutput, readSessionOutput, deleteSessionOutput,
} from "@/lib/db";
```

- `listHosts(): HostPublic[]` — 安全视图（**无任何明文密钥**），含 `hasPassword / hasKey / hasPassphrase`、`lastStatus: "online" | "offline" | "unknown"`、`lastCheckedAt`、`lastError`、`group`、`color`。
- `getHostPublic(id): HostPublic | null`
- `getHostCredentials(id)` — **含明文** `{ id, name, host, port, username, authType, password?, privateKey?, passphrase? }`，仅在服务端使用，解密失败会抛中文错误。
- `createHost(input) -> { host } | { error }`，`updateHost(id, input) -> { host } | { error, status? }`，`deleteHost(id) -> { host } | { error, status? }`
- `updateHostStatus(id, "online" | "offline", error?)`

> 注意：Next.js 路由与 `server.mjs` 是不同模块实例，store 通过 `globalThis.__nebula_store__` 共享内存缓存；写操作总是原子写盘，读操作在缓存为空时读盘。若外部直接改了 `data/*.json`，调用 `invalidateStoreCache()` 刷新。

## 2. SSH / SFTP 连接工厂

`lib/ssh.ts`（推荐 import；转发自 `lib/server/ssh.mjs`）：

```ts
import {
  getHostConnectionConfig, connectSsh, execSshCommand, withSsh, testHostConnection, buildSshConfig, describeSshError,
} from "@/lib/ssh";
```

- `getHostConnectionConfig(hostId)` → 解密后的凭据对象（不存在抛 `code: "HOST_NOT_FOUND"`）。
- `connectSsh(hostOrCreds, readyTimeout?)` → `Promise<ssh2.Client>`（已 ready，事件监听已清理）。
- `withSsh(hostOrCreds, async (client) => T, timeoutMs?)` → 自动 `end()`。
- `execSshCommand(client, command, timeoutMs?, { maxBytes? })` → `{ code, stdout, stderr }`。
- `testHostConnection(hostIdOrCreds, timeoutMs?)` → `{ ok, latencyMs, error?, serverInfo? }`。
- `describeSshError(err)` → 中文错误说明。

SFTP 请用 `client.sftp((err, sftp) => ...)`；上传/下载路由对浏览器均可直接调用 `getHostConnectionConfig(hostId)` / `withSsh(hostId, ...)`。

## 3. API 约定

- 无鉴权 / 无 CSRF token 要求（定位为内网/本机控制台）。
- 所有 API 错误统一返回 `{ "error": "中文错误信息" }` + 非 2xx 状态码。
- 主机 API（Worker A 实现）：
  - `GET /api/hosts` → `{ hosts: HostPublic[] }`
  - `POST /api/hosts` body `HostInput` → `201 { host: HostPublic }`
  - `GET /api/hosts/:id` → `{ host: HostPublic }`
  - `PATCH /api/hosts/:id` body `Partial<HostInput> & { keepSecret?: boolean }` → `{ host }`
  - `DELETE /api/hosts/:id` → `{ ok: true }`
  - `POST /api/hosts/:id/test` → `{ ok, latencyMs, error?, serverInfo?, host: HostPublic }`（会更新 `lastStatus`）
  - `GET /api/sessions` → `{ sessions: (SessionSummary & { hasLog?: boolean })[] }`（支持 `?limit=50`）
  - `DELETE /api/sessions/:id` → `{ ok: true }`
  - `GET /api/sessions/:id/log` → `{ session, output, truncated }`
- 主机列表字段与 `lib/types.ts` 的 `HostPublic` 一致。
- 会话摘要（`data/sessions.json` / `GET /api/sessions`）字段：`{ id, hostId, hostName, host, port, username, title, startedAt, endedAt?, status: "connecting"|"connected"|"closed"|"error", bytesIn, bytesOut, closeReason?, clientIp?, hasLog? }`。终端会话由 Worker A 的 WebSocket 服务写入 `upsertSession` + `saveSessionOutput`。

## 4. 审计

`auditLog({ type, message, hostId?, hostName?, meta? })`（`@/lib/audit`，Worker C 提供）。

Worker A 通过 `lib/server/auditBus.mjs` 的 `emitAudit(event)` 上报终端连接/断开/错误及主机测试事件（`event = { type, message, hostId?, hostName?, meta? }`，`type` 取 `connect | disconnect | test | error | session`）。**Worker C 只需在 `lib/audit.ts` 模块顶层调用一次：**

```ts
import { bindAuditSink } from "@/lib/server/auditBus.mjs";
bindAuditSink((ev) => auditLog(ev));   // 未绑定时事件暂存在内存 + data/pending-audit.json，绑定后自动回放
```

C 自己的路由也可以直接 `import { emitAudit } from "@/lib/server/auditBus.mjs"` 来上报事件，或继续直接调用 `auditLog`（两者等价；用 `emitAudit` 可避免与 store 循环依赖）。

## 5. 设计 Token 与 UI 组件

- 全局样式：`app/globals.css`（Tailwind v4 `@theme inline`）。颜色变量：`--color-background` `--color-foreground` `--color-card` `--color-primary`（霓虹青 cyan）`--color-secondary`（量子紫 violet）`--color-muted` `--color-border` `--color-destructive` `--color-success` `--color-warning`，字体变量 `--font-sans` `--font-mono`。工具类：`.glass-panel`（玻璃拟态面板）、`.glow-border`、`.neon-text`、`.grid-bg`、`.scrollbar-thin`、`.animate-pulse-dot`、`.text-gradient`。圆角 `--radius: 0.75rem`。
- 可直接使用的 UI 组件（`components/ui/`，shadcn 风格）：
  - `@/components/ui/button` → `Button`（variant: `default | secondary | outline | ghost | destructive | success`, size: `default | sm | lg | icon | icon-sm`）
  - `@/components/ui/card` → `Card, CardHeader, CardTitle, CardDescription, CardContent, CardFooter`
  - `@/components/ui/input` → `Input`, `@/components/ui/textarea` → `Textarea`, `@/components/ui/label` → `Label`
  - `@/components/ui/badge` → `Badge`（variant: `default | secondary | outline | success | warning | destructive | info | violet`）
  - `@/components/ui/dialog` → `Dialog, DialogTrigger, DialogPortal, DialogOverlay, DialogContent, DialogHeader, DialogFooter, DialogTitle, DialogDescription, DialogClose`
  - `@/components/ui/select` → `Select, SelectTrigger, SelectValue, SelectContent, SelectItem, SelectGroup, SelectLabel`
  - `@/components/ui/switch` → `Switch`，`@/components/ui/tooltip` → `Tooltip, TooltipTrigger, TooltipContent, TooltipProvider`
  - `@/components/ui/dropdown-menu` → `DropdownMenu, DropdownMenuTrigger, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuLabel`
  - `@/components/ui/empty-state` → `EmptyState({ icon, title, description, action, className })`
  - `@/components/ui/spinner` → `Spinner`, `@/components/ui/progress` → `Progress({ value, className, indicatorClassName })`
  - Toast：`import { toast } from "sonner"`（`Toaster` 已在外壳挂载一次，勿重复挂载）。
- 图标：`lucide-react`。

## 6. 外壳与面板挂载

- 外壳 `app/page.tsx` 渲染 `<ConsoleShell />`（`components/layout/ConsoleShell.tsx`），主工作区视图 `view: "dashboard" | "terminal" | "files" | "software" | "snippets" | "audit"`，顶部/侧边导航切换。
- Worker A 在外壳中静态 import 并挂载：
  - `@/components/panels/files/FileManager` → `export function FileManager(props: FileManagerProps)`（props：`{ hostId: string; hostName?: string; hosts?: HostPublic[]; initialPath?: string; onNotify?: (msg: string, type?: "info" | "success" | "error") => void }`）
  - `@/components/panels/software/SoftwareCenter` → `export function SoftwareCenter(props: SoftwareCenterProps)`（props：`{ hosts?: HostPublic[]; hostId?: string; defaultHostId?: string; onNotify?: ... }`）
  - `@/components/panels/dashboard/Dashboard` → `export function Dashboard(props: { onNavigate?: (view: View) => void; onOpenHost?: (hostId: string) => void; onNewHost?: () => void })`
  - `@/components/panels/snippets/Snippets` → `export function Snippets(props: { onSendCommand?: (cmd: string) => void; activeSession?: { id: string; hostName: string } | null })`
  - `@/components/panels/audit/AuditLog` → `export function AuditLog(props?: {})`
  - `@/components/CommandPalette` → `export function CommandPalette(props: { onNavigate?, onOpenHost?, onNewHost?, onSendCommand? })`（外壳挂载一次，例如 `<CommandPalette onNavigate={navigate} onOpenHost={openHost} onNewHost={openNewHost} onSendCommand={sendCommand} />`）
- 若以上组件文件暂时不存在，外壳不会崩溃（用动态 `import().catch()` 懒加载 + 友好占位）；文件出现后自动渲染。
- 外发给面板的事件（`window.dispatchEvent(new CustomEvent(...))`）以及面板可直接调用的回调 props：
  - `nebula:navigate` detail `{ view }`（也兼容字符串）
  - `nebula:open-host` detail `{ hostId }`
  - `nebula:new-host` detail `{}`（可选）
  - `nebula:send-command` detail `{ command: string }` 或字符串（终端组件监听：写入当前活动会话的 pty + 回车）
  - `nebula:toggle-command-palette`（CommandPalette 自行监听，外壳也监听）
- 终端组件 `components/terminal/TerminalWorkspace.tsx` + `TerminalPane.tsx`：所有已打开标签常驻（`display:none` 切换），每个标签一个 `SessionClient`（`components/terminal/sessionClient.ts`，全局单例注册表，跨标签保持 WebSocket）。

## 7. 测试选择器约定（data-testid）

- 外壳：`shell-root`、`nav-dashboard|terminal|files|software|snippets|audit`、`sidebar-hosts`、`btn-add-host`、`host-card-<id>`、`host-item-<id>`、`cdp-trigger`（顶栏命令面板按钮）
- 主机表单：`host-dialog`、`input-host-name`、`input-host-address`、`input-host-port`、`input-host-username`、`input-host-auth-password`、`input-host-auth-key`、`input-host-password`、`input-host-private-key`、`input-host-passphrase`、`input-host-group`、`input-host-notes`、`btn-save-host`、`host-form-error`
- 主机卡片菜单：`host-menu-<id>` → `host-action-edit` / `host-action-test` / `host-action-delete` / `host-action-terminal` / `host-action-files`；确认框 `confirm-dialog` → `btn-confirm`
- 终端：`terminal-workspace`、`terminal-tab-<sessionId>`、`terminal-pane-<sessionId>`、`terminal-container-<sessionId>`、`terminal-status-<sessionId>`、`btn-term-search`、`terminal-search-input`、`btn-term-disconnect`、`btn-term-reconnect`、`btn-term-clear`、`btn-term-copy`
- 面板：B/C 在各自组件里加 `data-testid` 并与 Worker C 的 `scripts/ui-verify.mjs` 对齐。

## 8. WebSocket 协议（`/ws/terminal`）

- 连接：`ws://<host>:<port>/ws/terminal?hostId=<id>&cols=120&rows=32`（不存在的 hostId → 关闭码 4404；缺参数 → 4400）。
- 服务端 → 客户端 JSON 帧：`{ type: "ready", sessionId, host: HostPublic }`、`{ type: "status", status, message? }`、`{ type: "data", data }`、`{ type: "exit", code?, signal? }`、`{ type: "error", message }`、`{ type: "pong", ts }`。
- 客户端 → 服务端 JSON 帧：`{ type: "input", data }`、`{ type: "resize", cols, rows }`、`{ type: "ping", ts }`、`{ type: "disconnect" }`。
- 连接成功后服务端写入会话摘要与录制日志（`data/session-logs/<sessionId>.log`）；空闲 30 分钟自动断开；socket 关闭即清理并 `end()` SSH 通道。

## 9. 扩展视图（Worker D / E）与外壳整合

- 外壳 `ConsoleShell` 的视图键已扩展为：`dashboard | terminal | files | software | snippets | audit | storage | forwards | batch`（`storage` 网盘 / `forwards` 端口转发 / `batch` 批量执行）。
- 懒加载路径与期望导出：
  - `@/components/panels/storage/StoragePanel` → `StoragePanel`（可选 prop `onNotify?`）
  - `@/components/panels/forward/ForwardsPanel` → `ForwardsPanel`（可选 props `hosts?`, `onNotify?`）
  - `@/components/panels/batch/BatchPanel` → `BatchPanel`（可选 props `hosts?`, `onNotify?`）
  - 若上述文件不存在，外壳显示友好的「模块暂不可用」占位，不影响构建与其它功能。
- `server.mjs` 启动后会尝试调用 `lib/forward/manager.mjs` 的 `ensureAutoStartForwards()` 与 `lib/storage/scheduler.mjs` 的 `ensureStorageScheduler()`（存在才调用）。
- 快捷键：`Ctrl/Cmd+K` 命令面板；`Alt+1..9` 依次切换导航视图；终端内 `Ctrl+Shift+F` 搜索、`Ctrl+Shift+C` 复制、`Ctrl+Shift+V` 粘贴、`Ctrl+Shift+K` 清屏。

## 10. 终端心跳保活（环境变量）

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `SSH_KEEPALIVE_INTERVAL_MS` | `15000` | ssh2 传输层 `keepalive@openssh.com` 全局请求间隔（`lib/server/ssh.mjs`） |
| `SSH_KEEPALIVE_COUNT_MAX` | `5` | 连续无响应的 keepalive 次数，超过即判定链路断开 |
| `SHELL_HEARTBEAT_INTERVAL_MS` | `60000` | 会话层心跳：用户无输入达到该间隔后，经 SSH 通道发送单个 NUL 字节保活（`0` 关闭） |
| `WS_PING_INTERVAL_MS` | `30000` | WebSocket 协议层 ping 间隔（`0` 关闭） |
| `WS_PONG_TIMEOUT_MS` | `max(2×ping+5s, 15s)` | 超过该时长未收到 pong/消息即终止失效 WebSocket |
| `SESSION_IDLE_TIMEOUT_MS` | `1800000` | 会话空闲上限（30 分钟） |
| `SESSION_RECORD_LIMIT` | `200000` | 单会话录制字符上限 |
| `SESSION_RECORDING` | `true` | 是否录制终端输出到 `data/session-logs/` |

心跳在终端状态栏显示为「心跳保活 · 每 Ns (次数)」，`ready` 帧的 `heartbeat` 字段携带各间隔配置，心跳帧为 `{ type: "heartbeat", ts, count, intervalMs }`。
