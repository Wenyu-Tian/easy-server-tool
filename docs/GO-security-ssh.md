# 安全加固 ②：SSH 主机密钥指纹校验（TOFU）+ HTTP 安全头 / CSP + 敏感数据与插件安全

> 工作分支：`ubuntu/w2-security`（基于 `d5c2949`）。
> 本 worktree 的基线**不含** `internal/plugins/**`、`components/plugins/**`、`internal/api/plugins.go`、`examples/plugins/**`（插件系统在主 worktree 尚未提交，`internal/nginx/builtin.go` 对该包有 import，因此基线在本 worktree 直接 `go build ./...` 会缺包；为本地编译/测试临时从主 worktree 拷贝了未跟踪的 `internal/plugins/` 与 `examples/`，**未纳入提交**，合并后由协调者统一收口）。因此本分支**未修改**插件系统源码（`internal/plugins/**` / `internal/api/plugins.go`），仅做了兼容预留与按现存源码的审计结论（见 §4），并将对应加固点列在 §4.3 交给协调者/插件 owner 落地。
> 所有新增后端逻辑集中在新增文件：`internal/sshpkg/hostkey.go`、`internal/api/sshkeys.go`、`internal/api/security.go`、`internal/store/sshkeys.go`、`internal/store/redact.go`、`components/hosts/HostKeyPanel.tsx`。

---

## 1. SSH 主机密钥指纹校验（TOFU：Trust On First Use）

### 1.1 策略与环境变量

| 环境变量 | 取值 | 默认 | 行为 |
| --- | --- | --- | --- |
| `SSH_HOST_KEY_POLICY` | `accept-new` | ✅ | 首次连接（kv 中无记录）→ 计算 `ssh.FingerprintSHA256(pubKey)` 并写入 `status: trusted`、`firstSeenAt/lastVerifiedAt`，审计 `sshkey`「已记录主机密钥指纹 …」；之后指纹不匹配 → **拒绝连接**，返回中文错误「主机密钥指纹不匹配！可能存在中间人攻击（期望 SHA256:xxx，实际 SHA256:yyy）…」，记录 `status: mismatch` + `actualFingerprint` + `lastMismatchAt`，写审计 `error`，主机 `lastError` 同步为不匹配文案。 |
| `SSH_HOST_KEY_POLICY` | `strict` | | 仅接受已记录且 `status: trusted` 的指纹。首次连接 → 记录为 `pending` 并**抛错**：`主机密钥指纹尚未信任（strict 模式）：请核对指纹 SHA256:… 后在主机设置中手动批准信任`（API 响应 `hostKeyUntrusted:true`）；需调用 `POST /api/hosts/{id}/hostkey/trust` 批准后连接才成功。指纹变化同样拒绝（`mismatch`）。 |
| `SSH_HOST_KEY_POLICY` | `off` | | 旧行为：不阻止连接，但仍记录指纹；指纹变化时把状态记为 `mismatch` 并写一条 `error` 审计（`meta.policy="off", meta.blocked=false`，消息后缀「当前策略为 off，未阻止连接」）。 |
| `NEBULA_TEST_HOOKS` | `1` | 未设置 | 仅测试用：启用 `POST /api/_test/hosts/{id}/hostkey/tamper` 篡改指纹钩子；未设置时该路径 404。 |

- 配置字段：`internal/config/config.go` 新增 `Config.SSHHostKeyPolicy`（经 `NormalizeSSHHostKeyPolicy` 归一化，未知值回退 `accept-new`）与 `Config.TestHooks`。`.env.example` 已补充注释示例。
- 策略传递：`api.Server.New` 调 `sshpkg.SetDefaultHostKeyPolicy(cfg.SSHHostKeyPolicy)` 设置进程默认策略；`dialHost` / `handleTestHost` 通过 `Options.HostKeyPolicy` 显式传入 `s.hostKeyPolicy()`（测试工程可单独覆盖）。`sshpkg.Dial` 的 `Options` 还新增 `HostKeyRecorder func(rec models.HostKeyInfo)` 回调。
- **统一生效范围**：所有经 `sshpkg.Dial` 的路径（`dialHost` → 终端 WebSocket、SFTP 文件、端口转发、批量执行、安装器/软件中心、tmux 快捷操作、对象存储备份/传输、仪表盘 host-stats、nginx native 插件默认 `sshpkg.Dial(rec, sshpkg.DefaultOptions)`）均自动走同一 `HostKeyCallback`。`ssh_test` 类 `ssh.ServerConfig` 单元测试使用假的 ed25519 密钥握手验证。

### 1.2 存储（SQLite `kv`，不改 hosts 表结构）

键：`ssh_hostkeys.json`，值为 JSON map：

```json
{
  "<hostId>": {
    "hostId": "host_xxx",
    "fingerprint": "SHA256:...",
    "keyType": "ssh-ed25519",
    "host": "127.0.0.1",
    "port": 22,
    "firstSeenAt": "2026-12-21T04:00:00.000Z",
    "lastVerifiedAt": "2026-12-21T04:00:05.000Z",
    "status": "trusted",            // trusted | pending | mismatch
    "actualFingerprint": "",        // 仅 mismatch 时记录实际观察到的指纹
    "lastMismatchAt": ""
  }
}
```

- 键为 `hostId`（受管主机）；无 `hostId` 的裸连接（直接 `sshpkg.Dial(&models.HostRecord{Host,Port})` 且未注入 store 时不会持久化，注入 store 时按 `net.JoinHostPort(host, port)` 存放）。
- `internal/store/sshkeys.go`：`LoadHostKeys`（每次从 SQLite 现读，不做内存缓存，因此外部直接改 kv 立即生效）、`GetHostKey`、`SaveHostKey`（`Store.Lock` 保护读改写）、`DeleteHostKey`。
- `internal/api/sshkeys.go` 中 `storeHostKeyStore` 适配器实现 `sshpkg.HostKeyStore` 接口，在 `api.New` 注入，避免 `sshpkg → store` 循环依赖（`sshpkg` 不 import `store`）。
- **host/port 变更**：`hostKeyStaleAfterLocationChange` 在 `PATCH/PUT /api/hosts/{id}` 且 `host` 或 `port` 变化时删除旧记录并写 `sshkey` 审计「主机地址已变更（旧 → 新），已清除旧主机密钥指纹」；仅改名/分组/备注/凭据时保留指纹。`verifyHostKey` 内部另有兜底：若记录中的 `host/port` 与当前拨号目标不一致，同样视为新主机重新记录并写 `host_changed` 审计（适用于 kv 被外部写入旧地址的情况）。删除主机时同步 `DeleteHostKey`。
- 测试环境 `127.0.0.1` 重复连接：命中 `trusted` 且指纹一致，仅刷新 `lastVerifiedAt`，连接正常。

### 1.3 数据结构与 API

- `internal/models/models.go`（仅 gfmt 重排 + 新增字段）：
  - `HostPublic` 新增 `hostKeyFingerprint?: string`、`hostKeyStatus?: "trusted"|"pending"|"mismatch"`、`hostKeyUpdatedAt?: string`（均 `omitempty`）。
  - 新增 `HostKeyInfo` 结构体（kv 存储与 API 共用）。
- API 层 `decorateHost/decorateHosts` 在 `/api/hosts`（列表）、`/api/hosts/{id}`（详情）、创建/更新/测试响应中合并指纹字段；`mismatch` 时 `lastError` 填充不匹配文案。`store.GetHostPublic` 保持不带这些字段（不改 DB schema）。

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/hosts/{id}/hostkey` | `{ hostId, fingerprint?, keyType?, status?, host?, port?, firstSeenAt?, lastVerifiedAt?, actualFingerprint?, lastMismatchAt?, policy }`；无记录时仅返回 `hostId` + `policy`；主机不存在 404。 |
| POST | `/api/hosts/{id}/hostkey/trust` | 手动批准/信任当前记录指纹：`pending → trusted`；`mismatch` 时把 `fingerprint` 轮换为 `actualFingerprint` 并清空 mismatch 细节（审计「已信任新的主机密钥指纹 …（原 …）」）；无记录返回 409「尚未记录主机密钥指纹，请先测试连接以获取指纹」。响应 `{ok, hostkey, host}`。 |
| DELETE | `/api/hosts/{id}/hostkey` | 忘记已记录指纹（审计「已重置主机密钥指纹」）；响应 `{ok, hostkey, host}`。 |
| POST | `/api/hosts/{id}/test` | 原有字段 `ok/latencyMs/error/serverInfo/host` 不变；mismatch 时额外返回 `hostKeyMismatch:true, expected, actual, hostKeyReason:"mismatch"`；strict 未信任时 `hostKeyUntrusted:true, hostKeyReason:"untrusted", expected, actual`；`error` 为中文错误。审计类型为 `sshkey`（含 `expected/actual/hostKeyMismatch/hostKeyReason` meta）。 |
| POST | `/api/_test/hosts/{id}/hostkey/tamper` | 仅 `NEBULA_TEST_HOOKS=1`；body `{fingerprint?}`（缺省 `SHA256:AAAA…`），用于 UI 自动化模拟服务器密钥变化。 |

- 审计类型：新增 `sshkey`（首次记录/待批准/地址变更/信任/重置）与不匹配时的 `error`；前端 `lib/audit-shared.ts` 的 `AUDIT_TYPES/AUDIT_TYPE_STYLES` 增加 `sshkey/system/storage/test/plugin` 标签与样式（`AuditLog` 筛选下拉同步）。

### 1.4 前端

- 新增 `components/hosts/HostKeyPanel.tsx`（编辑模式嵌入 `HostDialog`）：
  - 状态徽标（`data-testid="hostkey-status"`）：`已信任 ✓` / `首次信任 · 待批准` / `不匹配 ⚠` / `尚未记录`；指纹文本 `hostkey-fingerprint`（等宽、可复制 `btn-hostkey-copy`）；策略说明 `hostkey-policy`；`keyType / host:port / 最近校验 / 首次记录` 元信息。
  - 按钮：`btn-hostkey-test`（测试连接）、`btn-hostkey-trust`（待批准/不匹配时显示）、`btn-hostkey-reset`（重置指纹，弹出 `ConfirmDialog` 二次确认，`confirm-dialog` + `btn-confirm`）、`btn-hostkey-refresh`。
  - 失败且 `hostKeyMismatch` 时显示醒目警告框 `hostkey-mismatch-warning`（含 `hostkey-expected` / `hostkey-actual` 期望/实际指纹 + `btn-hostkey-trust-mismatch`「信任新指纹」）并 toast 告警。
  - 在 `HostDialog` 编辑模式放置于凭据区之后；新增可选 prop `onHostUpdated`，由 `ConsoleShell` 传入 `patchHostInList` 实时刷新列表徽标。
- `ConsoleShell.testHost`：主机卡片/侧栏「测试连接」遇到 `hostKeyMismatch` 时弹 12s 醒目错误 toast（标题「主机密钥指纹不匹配！可能存在中间人攻击」+ 期望/实际指纹），并带「信任新指纹」action（调用前 `window.confirm` 确认）→ 成功后刷新主机列表。
- 主机列表徽标：`Sidebar` 主机项与 `HostCard` 在 `hostKeyStatus === "mismatch"` 显示「密钥不匹配」（`data-testid="host-key-badge-<hostId>"`），`pending` 显示「待信任」。
- `lib/types.ts`：`HostPublic` 增加指纹字段；新增 `HostKeyInfo`、`HostTestResult`。

---

## 2. HTTP 安全头与响应加固

### 2.1 响应头（`internal/api/security.go`，由 `Handler()` 中间件统一注入）

| 头 | 值 |
| --- | --- |
| `Content-Security-Policy`（宿主 SPA / API） | `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self' ws: wss:; frame-src 'self'; frame-ancestors 'self'; base-uri 'self'; form-action 'self'; object-src 'none'` |
| `Content-Security-Policy`（插件静态资源 `/api/plugins/{id}/assets...`） | `default-src 'self' 'unsafe-inline' data: blob:; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self' http://127.0.0.1:* http://localhost:* ws://127.0.0.1:*; frame-ancestors 'self'; base-uri 'self'; form-action 'self'; object-src 'none'` |
| `X-Content-Type-Options` | `nosniff`（保持） |
| `Referrer-Policy` | `same-origin`（保持） |
| `X-Frame-Options` | `SAMEORIGIN`（保持） |
| `Permissions-Policy` | `camera=(), microphone=(), geolocation=(), payment=(), usb=()` |
| `Cross-Origin-Opener-Policy` | `same-origin-allow-popups`（保持跨源隔离，同时允许沙箱插件 iframe 弹窗保留 handle；比 `same-origin` 略宽，闭合度不变） |
| `Cross-Origin-Resource-Policy` | `same-origin` |
| `Strict-Transport-Security` | `max-age=31536000; includeSubDomains` — **仅当** `r.TLS != nil` 或 `X-Forwarded-Proto` 首段为 `https` |
| `Server` | 不设置（无泄露） |

- CSP 说明：Vite 构建产物为外部 JS/CSS（`dist/web/index.html` 仅 `<script type="module" src="/assets/index-*.js">` 与 `<link rel="stylesheet">`，无内联脚本），故 `script-src 'self'`、生产版无需 `unsafe-eval`；组件中大量 `style="..."` 行内属性、xterm.js / sonner toast 行内样式 → `style-src 'self' 'unsafe-inline'`；终端 WebSocket 同源 → `connect-src 'self' ws: wss:`；Radix Dialog 使用 portal（同文档）无需额外放宽。
- 插件 iframe 兼容：同源 iframe 文档会继承宿主 CSP，而示例插件 `examples/plugins/*/ui/index.html`（主 worktree）含内联 `<style>` 与 `<script>`，因此对 `/api/plugins/{id}/assets*`（精确前缀判定 `isPluginAssetRequest`）在中间件中覆盖为 `pluginCSP`；宿主页面与 `/api/plugins/{id}/api/*` 仍为严格 `hostCSP`。该覆盖在插件路由合并后自动生效（当前基线无插件路由，属预留；`PluginFrame.tsx` sandbox 为 `allow-scripts allow-same-origin allow-forms allow-popups allow-downloads`）。
- `Cache-Control: no-store`：`writeJSON` 统一为 API 响应设置（保持）。
- 历史问题修复（与 COOP 相关）：`COOP` 头会让无头 Chromium 的 `@media (hover: hover)` 判定为 false，而 Tailwind v4 的 `hover:`/`group-hover:` 工具类包在该媒体查询内，导致 `Sidebar` 主机项的悬停操作浮层（`group-hover:pointer-events-auto`）永远无法点击（既有 `verify-settings-ui.mjs` 等脚本依赖 `host-item-connect-*` 点击）。`src/styles/globals.css` 增加 `.group:hover .host-item-actions / .group:focus-within .host-item-actions` 普通选择器回退（`Sidebar.tsx` 给浮层加 `host-item-actions` 类与 `data-testid="host-item-actions-<id>"`），不依赖媒体查询，桌面/触屏（聚焦）均可用。

### 2.2 请求体限制与 404/405

- 全局中间件 `applyBodyLimit`：所有 `/api/*` 请求的 `r.Body` 用 `http.MaxBytesReader(w, r.Body, 64MB)` 包裹；超限时 `readJSONBody` 返回「请求体过大（上限 64 MB）」（400），multipart 上传（`/api/files/upload`、`/api/storage/connections/{id}/upload`）在解析/读写错误路径识别 `http.MaxBytesError` 并返回 413 同文案；服务保持正常。
- 各接口原有更小限制保留：`/api/settings` 16KB（413）、nginx handler 4MB、插件/文件上传等。
- `apiJSONWriter`：对 `/api/*` 的 `405 Method Not Allowed`（Go ServeMux 原生纯文本）重写为 `{"error":"不支持的请求方法"}` JSON（保留 `Allow` 头）；未知 `/api/*` 仍为 `{"error":"接口不存在"}` 404。
- `/api/*` 与静态资源响应统一带 `X-Content-Type-Options` 等安全头。

---

## 3. 审计脱敏与日志

- `internal/store/redact.go`：
  - `RedactAuditMeta(meta)`：不修改入参，递归复制；键名（小写、`-` 归一为 `_`）包含 `password / secret / privatekey / passphrase / token / authorization / credential / apikey / accesskey / sessionkey / encryptionkey` 的值替换为 `"***"`；`accessKeyId`（非机密标识）保留；嵌套 map / slice 递归；字符串值内联的 `password=…`、`token=…`、PEM 私钥块、`AKIA/ASIA…` 访问密钥 ID 也被掩码。
  - `RedactAuditText(msg)`：对 `message` 做同样的内联密钥/PEM 私钥/AWS KeyId 掩码。
  - 在 `store.AppendAudit` 落库前统一调用（`ev.Message = RedactAuditText(...)`、`ev.Meta = RedactAuditMeta(...)`），因此所有 `s.audit(...)` 调用、`POST /api/audit` 外部写入、插件审计均被覆盖。
- 主机创建/更新、存储连接创建/更新、测试连接/存储测试等接口本身不把密码/私钥/SecretAccessKey 写入 `message/meta`（审计仅含名称、地址、端口、authType、endpoint、bucket 等）；响应不回传凭据（既有行为，回归验证覆盖）。
- `log.Printf` 审计（grep 全仓库）：仅打印文件路径/错误、批量/插件遥测、启动信息，不打印凭据；`cmd/nebula-desktop` 仅打印路径与 URL。
- 清空审计 `DELETE /api/audit`：评估后**未**追加「审计记录已被清空（原 N 条）」首条事件——既有回归 `verify-core.mjs` 明确断言全部清空后 `GET /api/audit` 的 `total===0`，写入标记事件会破坏该回归；改为在本文档记录该取舍（UI 侧保留二次确认对话框；事件表最多保留 2000 条由 `MaxAuditEvents` 自动裁剪）。

---

## 4. 插件与敏感操作安全

### 4.1 当前分支基线说明

本 worktree 基线（`d5c2949`）**没有**插件系统源码与路由（`internal/plugins/**`、`internal/api/plugins.go`、`components/plugins/**`、`examples/plugins/**` 均由主 worktree 的插件 worker 未提交改动提供），因此本分支未改动插件代码。对主 worktree 现存 `internal/plugins/**`（已本地拷贝用于编译/跑单测，未提交）的只读审计结论如下：

| 检查项 | 现状（主 worktree 插件系统） | 结论 |
| --- | --- | --- |
| zip-slip / 绝对路径 / `..` / 反斜杠 / NUL / 符号链接 / 设备文件 | `internal/plugins/zip.go` `inspectZip` 全部拒绝（`strings.ContainsRune(name,0)`, `\`, 绝对路径、盘符、`..` 段、`mode&ModeSymlink`、`!mode.IsRegular()`） | ✅ 已覆盖 |
| 解压大小与文件数限制 | `MaxZipBytes=20MB`、`MaxUnzipBytes=100MB`（流式写入时再次按剩余配额截断）、`MaxZipEntries=5000`（要求 ≤2000 更严，可调为 2000 并补单测） | ⚠️ 文件数上限建议 5000 → 2000 |
| manifest id 白名单 | `rePluginID = ^[a-z0-9][a-z0-9-]{1,40}$` | ✅ |
| sidecar `command[0]` | `manifest.go` 拒绝绝对路径、`\\`、`..`；允许 `allowedSidecarBinaries`（node/python3/sh/bash/deno/bun）或插件目录内相对路径（`safeRelPath`）；`sidecar.go` 启动时仅 `./` 前缀或白名单才直接执行，否则拼到插件目录 | ✅（可收紧为仅 `node/python3/sh/bash`，去掉 deno/bun 若不需要） |
| sidecar 环境变量 | manifest 拒绝 `NEBULA_` 前缀自定义 env；但 `sidecar.go` 以 `os.Environ()` 继承宿主全部环境变量 → **会继承 `CONSOLE_ENCRYPTION_KEY` 等宿主机密** | ❌ 缺口：需改为白名单环境（`PATH/HOME/LANG/TZ/TMPDIR` + 约定 `NEBULA_*`），显式剔除 `CONSOLE_ENCRYPTION_KEY` 等 |
| 代理仅回环 + token | 代理转发到 sidecar `127.0.0.1:<port>`，每次启动 `randomToken()` 注入 `X-Nebula-Plugin-Token`（剥离调用方同名头） | ✅ |
| `/assets/` 路径穿越 | `AssetPath` 校验 `safeRelPath`、`Abs` 前缀、`EvalSymlinks`；handler 额外拒绝 `%2e/%5c/..` | ✅ |
| 插件资源 CSP | 本分支 `security.go` 已按路径覆盖 `pluginCSP`（允许内联 script/style），宿主严格策略保持不变 | ✅（合并后生效） |
| 插件卸载/安装确认 UI | 主 worktree `PluginsPanel.tsx` 有 `UninstallDialog`（`plugin-uninstall-dialog`、`btn-plugin-uninstall-confirm`） | ✅ |

### 4.2 敏感操作二次确认复核（本分支前端）

- 删除主机：`ConsoleShell` → `ConfirmDialog` ✅
- 删除对象存储连接：`StoragePanel` → `StorageConfirmDialog`（`confirmTestId="btn-confirm-storage-connection-delete"`）✅
- 删除定时备份：`BackupsPanel` → `StorageConfirmDialog` ✅
- 删除转发规则：`ForwardsPanel` → `DeleteRuleDialog` ✅
- 清空审计：`AuditLog` 内置确认对话框 ✅
- 删除快捷命令：`Snippets` → `snippet-delete-dialog` ✅
- 删除文件/对象：`FileManager` `delete-confirm-dialog` / `StorageBrowser` `StorageConfirmDialog` ✅
- nginx 站点删除：`SitesTab` 确认对话框 ✅（基线 `d5c2949` 已含）
- 插件卸载：主 worktree `UninstallDialog` ✅（本分支基线不可见）
- 新增：重置主机密钥指纹 → `ConfirmDialog`；信任新指纹（from test toast）→ `window.confirm`；HostKeyPanel 内 mismatch 警告按钮直接信任（已在警告框内明示期望/实际指纹与风险提示）。

### 4.3 交给协调者 / 插件 owner 的后续加固点（合并后）

1. `internal/plugins/sidecar.go` `launch()`：不要用 `os.Environ()` 全量继承，改为白名单构造（`PATH/HOME/USER/LANG/LC_ALL/TZ/TMPDIR` + `NEBULA_PLUGIN_*` / `NEBULA_DATA_DIR` / `NEBULA_API_BASE`）并强制 `CONSOLE_ENCRYPTION_KEY` 不可见；补单测断言 `cmd.Env` 不含 `CONSOLE_ENCRYPTION_KEY`。
2. `internal/plugins/zip.go`：`MaxZipEntries` 5000 → 2000（≤2000 文件），并增加总解压字节的流式累计断言单测。
3. `internal/plugins/manifest.go`：`allowedSidecarBinaries` 如需严格按 spec 可收敛为 `node/python3/sh/bash`。
4. 合并本分支后验证插件 iframe：`GET /api/plugins/{id}/assets/ui/index.html` 响应头应为 `pluginCSP`（允许内联脚本）；宿主 `/` 仍为 `hostCSP`。

---

## 5. 共享文件改动点（供合并参考）

| 文件 | 改动摘要 | 与 W1/插件分支潜在冲突 |
| --- | --- | --- |
| `internal/api/server.go` | `New()` 注入 `sshpkg` 宿主密钥 store/策略/audit 钩子；`Handler()` 改为 `setSecurityHeaders` + 插件资源 CSP 覆盖 + `applyBodyLimit` + `/api/*` `apiJSONWriter`；`readJSONBody` 改读 `r.Body`（受 MaxBytesReader 限制）；`dialHost` 设 `HostKeyPolicy/HostKeyRecorder`；`routes()` 在 `/api/hosts/{id}/test` 后新增 4 条 hostkey 路由 | **与 W1**：W1 也改 `Handler()`/`routes()`（鉴权中间件）。合并时保留 W1 鉴权包裹在 `setSecurityHeaders` 之后、`s.Mux` 之前；hostkey 路由组紧邻 host 路由即可。**与插件分支**：主 worktree 已在 `routes()` 加 `s.registerPluginRoutes(m)`，并在 `New()` 加 `s.initPlugins`——两处均为独立插入点，合并无逻辑冲突（host key 路由不依赖 plugins 字段）。 |
| `internal/api/handlers_core.go` | 主机列表/详情/创建/更新/测试响应 `decorateHost(s)`；更新时地址变更清指纹；删除时删指纹；测试改用 `TestConnectionWithOptions` 并输出 mismatch/untrusted 字段与 `sshkey` 审计 | W1 若在 handlers 加鉴权包装，不影响函数体。 |
| `internal/api/storage.go` | 仅上传 multipart 错误路径识别 `isBodyTooLarge` → 413（+8 行） | 低 |
| `internal/api/files_upload.go` | 上传 `NextPart`/写入错误识别 `isBodyTooLarge` → 413（+8 行） | 低（W4 若改 SFTP 上传需保留该分支） |
| `internal/config/config.go` | 新增 `SSHHostKeyPolicy`、`TestHooks` 字段与 `NormalizeSSHHostKeyPolicy` | 低（W1 可能加鉴权配置字段，结构体追加即可） |
| `internal/models/models.go` | `HostPublic` 新增 3 个 omitempty 字段；新增 `HostKeyInfo`（文件其余为 gofmt 对齐） | 低 |
| `internal/sshpkg/ssh.go` | `Options` 新增 `HostKeyPolicy`/`HostKeyRecorder`；`Dial` 换用策略化 `HostKeyCallback`；`DescribeError` 优先识别 `*HostKeyError`；`TestConnection` 拆出 `TestConnectionWithOptions` 并补 hostKey 字段 | 低（W3 若改连接池/重连需保留 HostKeyCallback 逻辑与 Options 字段） |
| `internal/store/audit.go` | `AppendAudit` 落库前调用 `RedactAuditText`/`RedactAuditMeta` | 低（W3 日志相关若改 audit 写入需保留 redact） |
| `internal/store/store.go` | **仅 gofmt 空白对齐**（`Store` 结构体字段对齐），无逻辑改动 | 可忽略/冲突时取任意 |
| `components/layout/ConsoleShell.tsx` | `testHost` 处理 `hostKeyMismatch`/`hostKeyUntrusted`（告警 toast + 信任 action）；`HostDialog` 传 `onHostUpdated={patchHostInList}` | **与 W1**：W1 也改该文件（鉴权/登录态）。改点位于 `testHost`（约 713-785 行）与底部 `<HostDialog .../>`（约 1304 行），保持最小 insert。**与 W4** 若同改 `testHost` 需手工合并。 |
| `components/hosts/HostDialog.tsx` | 引入 `HostKeyPanel`（编辑模式）；新增 `onHostUpdated?` prop | 低（W4 的 SSH 导入可能加字段） |
| `components/hosts/HostCard.tsx` | 新增 mismatch/pending 徽标（`host-key-badge-<id>`） | 低 |
| `components/layout/Sidebar.tsx` | 主机项新增 mismatch/pending 徽标；悬停操作浮层加 `host-item-actions` 类与 `data-testid="host-item-actions-<id>"`（配合 globals.css 回退） | 低 |
| `components/panels/audit/AuditLog.tsx` | `FILTER_TYPES/EXTRA_TYPES` 加入 `sshkey/storage/plugin/test/system`；`Fingerprint` 图标 | 低 |
| `lib/types.ts` | `HostPublic` 指纹字段；新增 `HostKeyInfo`/`HostTestResult` | 低 |
| `lib/audit-shared.ts` | `AUDIT_TYPES` 与 `AUDIT_TYPE_LABELS/STYLES` 增加 `sshkey/system/storage/test/plugin` | 低 |
| `src/styles/globals.css` | 新增 `.host-item:hover .host-item-actions` / `.group:hover` / `:focus-within` 回退（修复 COOP 下 `@media (hover:hover)` 失效） | 低 |
| `.env.example` | 末尾追加 `SSH_HOST_KEY_POLICY` 注释 | 低 |

**新增文件**：`internal/sshpkg/hostkey.go`、`internal/sshpkg/hostkey_test.go`、`internal/api/sshkeys.go`、`internal/api/sshkeys_test.go`、`internal/api/security.go`、`internal/api/security_headers_test.go`、`internal/store/sshkeys.go`、`internal/store/redact.go`、`internal/store/redact_test.go`、`components/hosts/HostKeyPanel.tsx`、`scripts/verify-security.mjs`、`scripts/verify-security-ui.mjs`、`docs/GO-security-ssh.md`、`docs/screenshots/security/*`。

> 本分支**未修改** `components/settings/TerminalSettingsPanel.tsx`、`components/terminal/**`、`lib/api.ts`、`scripts/verify-*.mjs` 的启动 env（`verify-settings-ui/dialogs/core/web` 均未改），不触碰 W1 的登录鉴权逻辑。

---

## 6. 验证结果（真实执行）

### 6.1 后端单测（`go test ./internal/... -count=1`）

| 包 | 结果 | 说明 |
| --- | --- | --- |
| `internal/sshpkg` | ✅ PASS | `hostkey_test.go`：指纹计算（= `ssh.FingerprintSHA256`）、accept-new 首次记录 trusted、二次连接、mismatch 拒绝 + 中文错误 + `HostKeyError` expected/actual + 审计、`TestConnection` mismatch 字段、strict 首次 untrusted→pending→trust 后成功→篡改后 mismatch、off 不阻止但记录 mismatch + 审计、`Options.HostKeyPolicy` 覆盖、裸连接按 `host:port` 存、地址变化视为新主机 + 审计、`HostKeyRecorder` 回调（12 个用例，使用进程内 ed25519 假 SSH 服务）。 |
| `internal/api` | ✅ PASS | `sshkeys_test.go`：hostkey API 全流程（accept-new 记录/装饰列表/审计、tamper→mismatch→files/list 拒绝→trust→reset、strict pending→trust、off 放行、地址变更清除+保留改名、404/钩子关闭）；`security_headers_test.go`：CSP 11 指令 + Permissions-Policy/COOP/CORP/无 HSTS(HTTP)、X-Forwarded-Proto https→HSTS、API 405/404 JSON、65MB body→中文错误且服务存活、审计脱敏端到端（mock `/api/audit`、storage 连接、host 创建/更新）、插件资源路径判定/`pluginCSP`；原有 `core_http_test.go`、`settings_test.go`、`tmux_test.go` 全部通过。 |
| `internal/store` | ✅ PASS | `redact_test.go`：键名脱敏、非敏感字段保留、消息内联 `password=/token=/passphrase=/PEM 私钥/AKIA…` 掩码、`AppendAudit` 落库前脱敏；原有 `store_test.go` 通过。 |
| `internal/crypto` / `installer` / `nginx` / `plugins` | ✅ PASS | 本地临时拷贝主 worktree 未跟踪的 `internal/plugins/**` 与 `examples/**` 后全部通过（这些目录不纳入本分支提交）。 |

- `go build ./...`（含本地临时 `internal/plugins`）✅；`go vet ./internal/... ./cmd/nebula` ✅；`npx tsc --noEmit` ✅；`npm run build:web` ✅（产物 `dist/web/index.html` 无内联脚本）。

### 6.2 `node scripts/verify-security.mjs` — **20 PASS / 0 FAIL / 0 SKIP**

临时 DATA_DIR、端口 3171；覆盖：
1. accept-new：创建 127.0.0.1 主机 → `/test` 成功 → `/hostkey` 有 `SHA256:` 指纹且 `trusted`、`keyType`、`firstSeenAt/lastVerifiedAt` → `/api/hosts` 与 `/api/hosts/{id}` 带 `hostKeyFingerprint/hostKeyStatus/hostKeyUpdatedAt` → `sshkey` 审计「已记录主机密钥指纹」。
2. 直接开 SQLite（`node:sqlite`）把 kv `ssh_hostkeys.json` 改为 `SHA256:AAAA…` → `/test` 返回 `ok:false` + `hostKeyMismatch:true` + `expected=badFP` + `actual=真实指纹` + 中文错误（含期望/实际）；`/api/files/list` 同样 502 + 中文不匹配错误；主机列表 `hostKeyStatus=mismatch` 且 `lastError` 同步；审计 `error` 含 `expected/actual` meta；`POST /hostkey/trust` 后恢复成功并写「已信任新的主机密钥指纹」；`DELETE /hostkey` 清空后重新测试重新记录并写「已重置主机密钥指纹」。
3. `PATCH` 修改端口 → 指纹清除 + 审计「主机地址已变更」；改回 22 后首次测试重新记录不报 mismatch；仅改名保留指纹。
4. 安全头：`GET /` 断言 CSP 全 11 指令且无 `unsafe-eval`、`Referrer-Policy`、`X-Frame-Options`、`X-Content-Type-Options`、`Permissions-Policy`、`COOP=same-origin-allow-popups`、`CORP=same-origin`、无 HSTS（HTTP）、无 `Server`；`/api/health` 带安全头 + `no-store`；`X-Forwarded-Proto: https` 时 HTML 与 API 均下发 `Strict-Transport-Security: max-age=31536000; includeSubDomains`；不支持方法返回 JSON 405/404、未知 API 404 JSON。
5. 审计脱敏：创建含密码主机 + 含 `SecretAccessKey` 的对象存储连接 + PATCH 新密码 + `POST /api/audit` 带敏感 meta → 响应与 `GET /api/audit?limit=200` 均不含任何明文/密文（`enc:v1:`），meta 中敏感键为 `***`、非敏感字段保留、message 内联 `password=/token=` 掩码。
6. 65MB 请求体 → HTTP 400 `请求体过大（上限 64 MB）`，随后 `/api/health` 正常。
7. `SSH_HOST_KEY_POLICY=strict`：新主机首次 `/test` → `ok:false, hostKeyUntrusted:true`、错误含「尚未信任」、`/hostkey` 为 `pending` + 指纹、`/api/files/list` 拒绝；`trust` 后测试成功。`SSH_HOST_KEY_POLICY=off`：首次放行并记录；篡改 kv 后连接仍放行、状态记 `mismatch`、写 `error` 审计（「策略为 off」）。`NEBULA_TEST_HOOKS` 未启用时 `/api/_test/*` 404。

### 6.3 `node scripts/verify-security-ui.mjs` — **11 PASS / 0 FAIL**（真实 Chromium Playwright，端口 3172，`SSH_HOST_KEY_POLICY=accept-new`，`NEBULA_TEST_HOOKS=1`）

1. 主界面加载 + 仪表盘/文件/软件/网盘/转发/批量/快捷命令/会话记录 8 个视图切换 → console error 0（CSP 违规会被 Chromium 记为 console error）。
2. 终端连接（WebSocket + xterm.js WebGL）并 `echo NEBULA_CSP_TERMINAL_OK` 回显成功。
3. SFTP 文件视图打开并加载远程目录（无错误横幅）。
4. 外观设置面板（Radix/内联样式）+ 主机右键菜单（自定义 ContextMenu）渲染正常。
5. 插件 iframe 探测：当前分支基线无 `/api/plugins/contributions`（404）→ **SKIP**（已按预期错误处理，不计入 console error）；插件分支合并后由 `verify-plugins-ui.mjs` 覆盖，本分支 `pluginCSP` 为其预留。
6. HostDialog 编辑 127.0.0.1 主机：`hostkey-status` = 「已信任 ✓」、`hostkey-fingerprint` 与 API 一致。
7. 点击「重置指纹」→ 确认对话框（`confirm-dialog` 文案含「重置主机密钥指纹」）→ 确认后显示「尚未记录」→ 点击面板内「测试连接」→ 重新记录并回到「已信任 ✓」。
8. 直接改 SQLite kv 指纹为 `SHA256:AAAA…` → 点击「测试连接」→ 显示 `hostkey-mismatch-warning`（标题「主机密钥指纹不匹配！可能存在中间人攻击」+ `hostkey-expected`=错误值 + `hostkey-actual`=真实值）+ 状态「不匹配 ⚠」+「信任新指纹」按钮 + 侧栏主机项「密钥不匹配」徽标（`host-key-badge-<id>`）。
9. 点击「信任新指纹」→ 警告消失、状态回到「已信任 ✓」、API `status=trusted`、再次测试连接无警告。
10. 窄屏 390×844 HostDialog：指纹区 `scrollWidth-clientWidth=0`（无横向溢出）、指纹完整换行在对话框内、按钮可见。
11. 全程 console error 0 / pageerror 0 / 失败请求 0。

截图（`docs/screenshots/security/`，已逐张查看核对）：
| 文件 | 内容 |
| --- | --- |
| `01-console-after-csp.png` | 主界面（终端会话 + 侧栏主机列表）在严格 CSP 下加载，终端 echo 成功，无 CSP 违规 |
| `02-host-fingerprint.png` | HostDialog 编辑主机：指纹区显示「已信任 ✓」状态徽标、策略说明与可复制指纹（对话框主体滚动可见） |
| `03-hostkey-recorded.png` | 重置后重新测试连接：指纹重新记录、状态「已信任 ✓」、测试成功 toast |
| `04-hostkey-mismatch.png` | 篡改后测试连接：红色 mismatch 警告框（期望/实际指纹 + 「信任新指纹」）+ 状态「不匹配 ⚠」+ 醒目错误 toast |
| `05-mobile-hostkey.png` | 390×844 窄屏指纹区：单列换行完整显示、按钮并排不溢出 |

核对结论：`02/03/04` 中指纹区位于对话框滚动主体内（紧凑布局下需滚动到凭据区下方），未被固定头部/底部遮挡；mismatch 警告框与按钮完整可点；窄屏下指纹自动换行无溢出。

### 6.4 回归验证（真实执行，全部 PASS）

| 脚本 | 结果 | 备注 |
| --- | --- | --- |
| `node scripts/verify-core.mjs` | ✅ 28 / 28 PASS | 安全头（原有 3 头 + no-store）兼容；审计清空后 total=0 兼容（未写清空标记事件）；SSH 测试成功并写 `sshkey` 首次记录审计。 |
| `node scripts/verify-web.mjs --base-url http://127.0.0.1:3193` | ✅ 22 / 22 PASS | console error 0 / pageerror 0 / 404·500 0。 |
| `node scripts/verify-settings-ui.mjs --skip-build` | ✅ 18 / 18 PASS | 首轮因 COOP 令 `@media (hover:hover)` 失效导致 `host-item-connect-*` 不可点（13 FAIL）；补 `globals.css` 悬停回退后全 PASS。 |
| `node scripts/verify-dialogs-ui.mjs --skip-build` | ✅ 15 / 15 PASS | 含 HostDialog 1440×900 无需滚动断言（新增指纹区仅在编辑模式，不影响「添加主机」对话框）。 |
| `npx tsc --noEmit` | ✅ 0 错误 | |
| `npm run build:web` | ✅ | 产物同步至 `cmd/nebula/webui_dist`（gitignored）。 |

---

## 7. 已知取舍 / 说明

1. **插件系统未在本分支基线**：插件代码加固（sidecar 环境变量白名单、zip 文件数 2000 上限）未在本分支落地，已列 §4.3 交协调者/插件 owner；本分支已预留 `pluginCSP` 按 `/api/plugins/{id}/assets*` 路径覆盖并附单测。
2. **`DELETE /api/audit` 未写清空标记事件**：与既有 `verify-core.mjs` 断言冲突（清空后 total 必须为 0），已保留二次确认 UI 并在 §3 说明。
3. **COOP 取值**：使用 `same-origin-allow-popups`（而非 `same-origin`），以兼容插件 iframe 的 `allow-popups` 行为；隔离强度与 `same-origin` 基本一致（仅允许弹窗 opener）。
4. **COOP 与 Tailwind hover 媒体查询**：无头 Chromium 在 COOP 响应头下 `(hover:hover)` 为 false；已用不依赖媒体查询的 CSS 回退修复侧栏悬停操作浮层，真实桌面浏览器亦有同样风险（部分环境将 hover 能力报告为 none），因此回退是通用修复而非测试专用。
5. **`off` 策略**：仍写入 kv 记录与 mismatch 审计（仅放行连接），便于事后发现中间人迹象；strict 模式首次连接也会把待批准指纹存为 `pending` 供 UI 展示与「信任此指纹」。
6. **`localhost`/`127.0.0.1` 哈希标识**：主机键为 `hostId`，因此同一主机改地址后旧记录必被清除；裸连接无 hostId 时按 `host:port` 存储。


## 附：HostDialog「测试连接」与修改密码校验修复（2026-12-21）

- 后端新增 `POST /api/hosts/test-draft`（`internal/api/host_draft.go`）：用对话框当前表单值测试 SSH 连通性，**不落库、不写审计**；新建模式主机密钥校验为 dry-run（`sshpkg.Options.HostKeyDryRun`），编辑模式按 hostId 记录/校验（TOFU）；编辑时 `keepSecret` 且密钥留空则回退到已保存凭据。响应包含 `hostKeyFingerprint`，编辑模式附带最新 `host`（含指纹状态），供侧栏徽标刷新。
- `HostDialog` 底部新增「测试连接」`btn-test-host` 与内联结果条 `host-test-result`；编辑模式指纹区 `btn-hostkey-test` 也走草稿接口（使用表单当前值）；**输入新密码/私钥会自动取消「保留已保存凭据」**（此前保持勾选会导致保存/测试沿用旧密码 → 出现"密码正确却提示认证失败"）。
- `HostKeyPanel` 新增 `onTest` 可覆盖测试行为，测试成功后始终 `reload()` 指纹信息。
- 验证：`internal/api/host_draft_test.go`（无副作用/错误路径/校验/编辑 keepSecret）、`scripts/verify-host-test-dialog-ui.mjs` 7/7 PASS（截图 `docs/screenshots/host-dialog/`）、`verify-security-ui` 11/11 PASS、`verify-dialogs-ui` 15/15 PASS。
