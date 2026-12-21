# NEBULA Console 安全加固①：登录鉴权（W1）

单用户管理员登录 + 服务端会话（HttpOnly Cookie）+ API Token + WebSocket 鉴权 + 登录限速 + CSRF 防护。
**默认开启**；本地旧脚本/桌面端通过 `NEBULA_AUTH_DISABLED=1` 或 `-no-auth` 保持完全兼容。

> 基线说明：本 worktree 基于 `9390a21`，基线中**没有** `internal/plugins/**` 插件系统与 `internal/nginx/**` 面板；
> 鉴权中间件按**默认拒绝所有 `/api/*`** 的方式工作，因此将来合并进来的插件/nginx 等新 API 路由**自动受保护**，无需额外改动。

---

## 1. 认证模型

| 项 | 说明 |
| --- | --- |
| 账户 | 单用户，用户名 `NEBULA_AUTH_USER`（默认 `admin`），角色 `admin` |
| 密码哈希 | `bcrypt`（`golang.org/x/crypto/bcrypt`，DefaultCost），存于 SQLite `meta` 表键 `auth.password_hash` |
| 初始密码 | 首次启动（无 `auth.password_hash`）时：① `NEBULA_AUTH_PASSWORD` 提供 → bcrypt 入库，不写提示文件；② 否则生成 16 位随机强密码，**首次启动日志打印一次**，并写入 `<DATA_DIR>/initial-admin-password.txt`（权限 `0600`），同时设置 `meta.auth.first_run=1`（`/api/auth/me` → `firstRunHint:true`，登录页显示提示） |
| 改密 | `POST /api/auth/password`，需登录；新密码 ≥ 8 位；修改成功后删除 `initial-admin-password.txt` 并清除 `firstRunHint` |
| 重置密码 | 命令行 `nebula -reset-password`（或 `nebula-desktop -reset-password`）：生成新的 16 位随机密码、打印并写文件、注销全部会话；也可删除 `meta.auth.password_hash` 后重启重新生成 |
| 总开关 | 默认**开启**；`NEBULA_AUTH_DISABLED=1`（或 `-no-auth`，桌面端同）关闭；此时 `/api/auth/me` → `{authenticated:true, authEnabled:false}`，中间件全部放行，`/api/health` 返回完整信息，`/api/auth/*` 管理接口返回空/ok |
| 会话有效期 | `NEBULA_SESSION_TTL_HOURS`，默认 `168`（7 天） |
| Cookie Secure | 请求为 HTTPS（`r.TLS != nil`）或 `X-Forwarded-Proto: https` 或 `NEBULA_COOKIE_SECURE=1` 时自动加 `Secure` |

### 关于默认开启与旧验证脚本的兼容

按 owner 的安全底线，服务**默认开启鉴权**。现有回归脚本假定无鉴权，因此本 worktree 已批量在下列脚本启动服务处注入 `NEBULA_AUTH_DISABLED: "1"`：
`scripts/verify-all.mjs`、`verify-batch.mjs`、`verify-collapse-ui.mjs`、`verify-context-tmux-ui.mjs`、`verify-core.mjs`、
`verify-desktop.mjs`、`verify-dialogs-ui.mjs`、`verify-forward.mjs`、`verify-install-versions-ui.mjs`、`verify-install-versions.mjs`、
`verify-settings-ui.mjs`、`verify-settings.mjs`、`verify-storage.mjs`、`verify-terminal.mjs`、`ui-verify.mjs`。
（`verify-files.mjs` / `verify-install.mjs` 不启动服务，由外部启动时传入 `NEBULA_AUTH_DISABLED=1` 或使用 API Token；`verify-web.mjs` 复用外部服务。）
鉴权专属验证见 `scripts/verify-auth.mjs` 与 `scripts/verify-auth-ui.mjs`（开启鉴权模式）。

---

## 2. API 一览

### 公开（免鉴权）
| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `POST` | `/api/auth/login` | `{username, password}` → 200 `{ok:true,user:{name,role:"admin"},expiresAt}` + `Set-Cookie: nebula_session=<64 hex>; HttpOnly; SameSite=Lax; Path=/; Max-Age=<ttl>`；失败 401 `{error:"用户名或密码错误"}`；被锁 429 `{error:"尝试次数过多，请 X 秒后再试"}` + `Retry-After` |
| `GET` | `/api/auth/me` | 始终 200：`{authenticated, authEnabled, user?, expiresAt?, firstRunHint?}`（也会识别 Cookie 或 Bearer token） |
| `GET` | `/api/health` | 鉴权开启时仅返回 `{ok:true, version, authEnabled:true}`（不泄露 dataDir/dbPath/uptime） |

### 需登录（Cookie 或 API Token）
| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `POST` | `/api/auth/logout` | 注销当前会话 + 清 Cookie |
| `POST` | `/api/auth/logout-all` | 注销全部会话（含当前，返回 `{ok:true, revoked:n}`）并清 Cookie |
| `POST` | `/api/auth/password` | `{currentPassword, newPassword}`；校验当前密码与强度（≥8 位） |
| `GET` | `/api/auth/sessions` | `{sessions:[{id,ip,ua,createdAt,lastSeenAt,expiresAt,current}]}` |
| `DELETE` | `/api/auth/sessions/{id}` | 踢下线指定会话（404 不存在） |
| `GET` | `/api/auth/tokens` | `{tokens:[{id,name,prefix,createdAt,lastUsedAt?,expiresAt?,expired}]}`（不回显明文/哈希） |
| `POST` | `/api/auth/tokens` | `{name, expiresInDays?}`（0/缺省=永不过期，上限 3650）→ 201 `{token:"nb_<64hex>", item:{...}}`，明文仅此一次；库中只存 SHA-256 哈希与前 11 位前缀 |
| `DELETE` | `/api/auth/tokens/{id}` | 撤销令牌（立即生效） |

Token 使用方式：`Authorization: Bearer <token>` 或 `X-API-Token: <token>`；请求时更新 `lastUsedAt`（节流 10s 落库）。
WebSocket 亦可用 query `?token=<api token>`。

### 登录限速
内存滑动窗口（窗口 10 分钟）：同一 IP（`X-Forwarded-For` 首项 → `X-Real-IP` → `RemoteAddr`）**连续 5 次失败**后锁定 **60 秒**，期间返回 429 + `Retry-After`；成功登录清零。429 时正确密码也会被拒绝。

### 持久化
- 会话：存 SQLite `kv` 表键 `auth.sessions`（JSON 数组）。**只存 token 的 SHA-256 哈希**，明文只在 Cookie 中；含 `id/ip/ua/createdAt/lastSeenAt/expiresAt`；重启后仍有效；`lastSeenAt` 每 15s 最多落库一次；过期会话自动清理。
- Token：存 `kv` 表键 `auth.tokens`（JSON 数组），只存 SHA-256 哈希与前缀；重启后仍有效。
- 因此 cookie 值（随机 32 字节 hex）重启后仍对应同一会话；`-reset-password` 会清空 `auth.sessions`。

---

## 3. 中间件（`internal/api/auth_middleware.go`）

`Server.Handler()` 最外层包裹 `s.authWrap(base)`（仅鉴权开启时生效）：

1. **非 `/api/` 且非 `/ws/` 的静态资源**（`/`、`/index.html`、`/assets/*`、favicon、SPA 回退）直接放行 → 登录页可加载。
2. 公开：`POST /api/auth/login`、`GET /api/auth/me`；`GET /api/health` 返回最小信息。
3. **WebSocket**（`/ws/terminal` 等）：校验 Cookie session 或 `?token=<api token>` / `X-API-Token`；无效 → HTTP 401 JSON 拒绝升级。
4. 其余 `/api/*`：必须携带有效 Cookie session 或 Bearer/Token，否则 401 `{error:"未登录或会话已过期"}`。
5. **CSRF**（仅对 Cookie 会话，Token 会话豁免；含 `POST /api/auth/logout`、`POST /api/auth/logout-all`、`POST /api/auth/password`）：
   - 非 GET/HEAD/OPTIONS 请求需满足其一：存在 `X-Requested-With` 请求头；或 `X-Nebula-CSRF: 1`；或 `Origin` 头存在且与请求 `Host`（或 `X-Forwarded-Host`）同源；
   - 否则 403 `{error:"CSRF 校验失败：缺少同源来源或 X-Requested-With 请求头"}`。
   - GET（下载/zip/预签名等）无需 CSRF 头。
   - 前端所有 `fetch`/`XMLHttpRequest` 已统一带 `X-Requested-With: XMLHttpRequest`（见 §5）。
6. 审计：登录成功/失败、退出、全部注销、改密成功/失败、创建/撤销 Token、踢会话、全部会话注销，均写 `audit_events`（`type="auth"`，`meta.action=login|login_failed|logout|logout_all|password_change|password_change_failed|token_create|token_revoke|session_revoke`，含 IP/UA/会话 ID/令牌前缀，不含密码或明文 Token）。

---

## 4. 前端

- `lib/api.ts`：`api()` 默认加 `X-Requested-With: XMLHttpRequest`、`credentials: "same-origin"`；非 `/api/auth/login|me` 的 401 → `window.dispatchEvent(new CustomEvent("nebula:unauthorized"))` 并抛 `ApiRequestError("未登录或会话已过期", 401)`；导出 `notifyUnauthorized()`。
- `components/auth/LoginScreen.tsx`：深色玻璃拟态登录页（NEBULA 品牌、用户名/密码、显示/隐藏密码、加载态、错误提示、429 倒计时、Enter 提交、首次启动密码提示）。
- `components/auth/AccountMenu.tsx`：顶栏账户入口（`btn-account-menu`）+ 下拉菜单；`components/auth/AccountDialogs.tsx`：修改密码 / 活跃会话 / API 令牌三个对话框。
- `src/App.tsx`：启动先调 `/api/auth/me`：加载中显示骨架（不闪登录页）；`authEnabled && !authenticated` → `LoginScreen`（不渲染外壳、不发起其他 API）；登录成功 → `ConsoleShell`；`authEnabled === false` 直接渲染 `ConsoleShell` 且不显示账户菜单；监听 `nebula:unauthorized` 回到登录页。
- 会话失效（踢掉当前会话/注销全部）→ 回到登录页。

### data-testid

| 区域 | testid |
| --- | --- |
| 登录页 | `login-screen`、`input-login-username`、`input-login-password`、`btn-toggle-password`、`btn-login-submit`、`login-error`、`login-first-run-hint` |
| 启动骨架 | `auth-boot-skeleton` |
| 账户菜单 | `btn-account-menu`、`account-menu-content`、`account-menu-change-password`、`account-menu-sessions`、`account-menu-tokens`、`account-menu-logout` |
| 修改密码 | `change-password-dialog`、`auth-current-password`、`auth-new-password`、`auth-confirm-password`、`btn-auth-change-password`、`auth-change-password-error` |
| 活跃会话 | `sessions-dialog`、`auth-session-item`（`data-current="true|false"`）、`btn-auth-refresh-sessions`、`btn-auth-kick-session`、`btn-auth-logout-all` |
| API 令牌 | `api-tokens-dialog`、`input-token-name`、`select-token-expiry`、`btn-token-create`、`token-error`、`token-created-panel`、`token-created-value`、`btn-token-copy`、`token-item`、`btn-token-refresh`、`btn-token-revoke` |

---

## 5. 共享文件改动清单（供合并）

**新增文件（无冲突）**
- `internal/auth/auth.go`、`sessions.go`、`tokens.go`、`ratelimit.go`、`auth_test.go`
- `internal/api/auth.go`、`internal/api/auth_middleware.go`、`internal/api/auth_test.go`
- `components/auth/LoginScreen.tsx`、`AccountMenu.tsx`、`AccountDialogs.tsx`
- `scripts/verify-auth.mjs`、`scripts/verify-auth-ui.mjs`
- `docs/GO-security-auth.md`、`docs/screenshots/auth/*`

**修改的共享文件与具体位置**
| 文件 | 改动 |
| --- | --- |
| `internal/config/config.go` | `Config` 结构体末尾新增 4 字段 `AuthEnabled/AuthUser/SessionTTLHours/CookieSecure`；`Load()` 末尾新增赋值（`NEBULA_AUTH_DISABLED`、`NEBULA_AUTH_USER`、`NEBULA_SESSION_TTL_HOURS`、`NEBULA_COOKIE_SECURE`）；新增 `isTruthy()` |
| `internal/api/server.go` | import `internal/auth`；`Server` 结构体新增 `auth *auth.Manager`；`New()` 中 `wsHub` 之后初始化 `s.auth`（仅 `cfg.AuthEnabled`）；`Handler()` 末尾 `return s.authWrap(base)`（原匿名 handler 改为 `base`）；`routes()` 中 `/ws/terminal` 之前新增 10 条 `/api/auth/*` 路由 |
| `cmd/nebula/main.go` | import `internal/auth`；新增 flags `-no-auth`、`-reset-password`；`store.Open` 后处理 `-reset-password`；启动日志增加「登录鉴权: 已启用/已禁用」一行 |
| `cmd/nebula-desktop/main.go` | 同上：import、`-no-auth`、`-reset-password` 及 `cfg.AuthEnabled = false` |
| `lib/api.ts` | 新增 `notifyUnauthorized()`、`isAuthEndpoint()`；`api()` 加 `X-Requested-With`/`credentials`；401 分支触发事件并抛 401 错误 |
| `src/App.tsx` | 整体替换为鉴权门控（加载骨架 / LoginScreen / ConsoleShell + 401 监听） |
| `components/layout/ConsoleShell.tsx` | 新增 `ConsoleShellProps { auth? }` 与 `ConsoleShell({ auth } = {})`；`<TopBar>` 传递 `authUser/onLogout/onSignedOut`；心跳 `fetch("/api/hosts")` 加 `X-Requested-With` |
| `components/layout/TopBar.tsx` | import `AccountMenu`；`TopBarProps` 新增 `authUser/onLogout/onSignedOut`；通知铃铛前渲染 `<AccountMenu>`；指标 `fetch` 加 `X-Requested-With` |
| `components/terminal/TerminalChrome.ts` | 两处 `/api/settings` fetch 加 `X-Requested-With` |
| `components/terminal/TerminalAppearance.ts` | 两处 `/api/settings` fetch 加 `X-Requested-With` |
| `components/panels/files/FileManager.tsx` | 上传 XHR `setRequestHeader("X-Requested-With", "XMLHttpRequest")` |
| `components/panels/storage/StorageBrowser.tsx` | 上传 XHR `setRequestHeader("X-Requested-With", "XMLHttpRequest")` |
| `components/panels/software/install-stream.ts` | `POST /api/install/run` fetch 加 `credentials: "same-origin"` 与 `X-Requested-With` |
| `scripts/verify-*.mjs` / `ui-verify.mjs` | 各启动服务 env 增加 `NEBULA_AUTH_DISABLED: "1"`（共 15 个文件，每处 1 行） |
| `.env.example` | 末尾追加鉴权 env 说明 |

---

## 6. 验证结果（本 worktree 实测）

| 项目 | 结果 |
| --- | --- |
| `go build ./...` | PASS |
| `go vet ./...` | PASS |
| `go test ./internal/...` | PASS（`internal/auth`、`internal/api`、`internal/store`、`internal/crypto`、`internal/installer` 全绿；新增 `internal/auth/*_test.go`、`internal/api/auth_test.go`） |
| `npx tsc --noEmit` | PASS |
| `npm run build:web` | PASS |
| `node scripts/verify-auth.mjs` | PASS 33/33 |
| `node scripts/verify-auth-ui.mjs` | PASS 14/14（无 pageerror / console error / 非预期 4xx-5xx） |
| `node scripts/verify-core.mjs`（disabled 模式） | PASS 28/28 |
| `node scripts/verify-web.mjs`（disabled 模式，外部服务） | PASS 22/22 |
| `node scripts/verify-settings-ui.mjs`（disabled 模式） | PASS 18/18 |

### 截图（`docs/screenshots/auth/`）
- `01-login.png` — 登录页（1440×900）
- `02-login-error.png` — 错误密码提示
- `03-logged-in.png` — 登录后仪表盘（顶栏显示 `admin` 账户入口）
- `04-account-menu.png` — 账户下拉菜单（修改密码 / 活跃会话 / API 令牌 / 退出登录）
- `05-change-password.png` — 修改密码对话框
- `06-api-tokens.png` — API 令牌管理（一次性明文 + 复制按钮 + 列表前缀）
- `07-sessions.png` — 活跃会话（当前会话标记 + 踢下线）
- `08-logged-out.png` — 退出登录后回到登录页
- `09-mobile-login.png` — 窄屏 390×844 登录页
- `report.json` — 浏览器断言报告

---

## 7. 已知限制与说明

- 登录限速为**进程内存**实现（重启清零），适用于单实例部署；反向代理后请确保传递 `X-Forwarded-For`。
- 会话/Token 以 JSON 数组存于 `kv` 表，适合单用户少量会话的场景；未做分页。
- 修改密码不会注销其它已有会话（仅清除 firstRunHint 与提示文件）；如需全部下线可使用「注销全部会话」。
- 本基线无插件系统与 nginx 面板；合并后新增的 `/api/*` 路由自动受默认拒绝策略保护，无需修改中间件。
- 桌面端（nebula-desktop）与 `nebula` 使用同一 `config.Load`/鉴权逻辑：默认开启；测试脚本以 `NEBULA_AUTH_DISABLED=1` 运行。
