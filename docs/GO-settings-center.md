# NEBULA Console · 系统设置配置中心（Settings Center）

本文件记录「系统设置」配置中心的功能、后端 API、数据结构、安全设计与风险提示、验证结果与截图清单。

- 分支：`ubuntu/settings-center`
- 入口：主导航「更多」/ Hub 卡片「系统设置」（`nav-settings` / `hub-card-settings`）/ 顶栏齿轮 `btn-open-settings-center` / 账户菜单「系统设置」（`account-menu-settings`）/ `?view=settings`
- 分区：常用设置（`general`）· 安全设置（`security`）· 界面设置（`ui`）· 告警通知（`alerts`）· 备份还原（`backup`）

## 1. 功能概览

### 1.1 常用设置 / 面板设置
| 能力 | 真实生效方式 |
| --- | --- |
| 面板别名、左侧菜单标题 | 持久化到 `kv.systemSettings.general`，`/api/settings/center/public` 公开；前端 `lib/system-settings.ts` 在启动最早阶段应用（`document.title`、顶栏、登录页品牌）并缓存到 localStorage 避免闪烁 |
| 面板端口 | 保存到 `general.port`（1024–65535）；`cmd/nebula/main.go` 在未显式传入 `-port` / `PORT` 时读取该值覆盖默认端口；「保存并重启」通过 `s.RestartCh()` 触发同进程优雅关闭并重新监听新端口（`restart: true`） |
| 安全入口路径 | `/api/settings/center/general.safeEntry`（如 `/hcnjadmin`）；`authWrap` 中 `enforceSafeEntry` 对非 `/api`、非 `/ws`、非静态资源的页面请求校验路径前缀，不匹配返回通用 404，不泄露 SPA 内容 |
| 绑定域名 | `general.bindDomain` + `allowIPAccess`；`panelHostAllowed` 校验 Host（受信代理的 `X-Forwarded-Host`），不匹配返回 403；开启 IP 调试访问时 `localhost` / IP 直连 / 服务器 IP 放行 |
| 开发者模式 | 仅持久化并在设置页展示调试信息与 `data-testid` 调试提示 |
| API 接口开关 | 关闭后 `apiInterfaceBlocked` 仅拦截携带 Bearer / `X-API-Token` 的 `/api/*` 请求（`/api/auth/*`、`/api/health` 除外）返回 403「API 接口已关闭」；Cookie 会话的 Web 控制台不受影响（页面已注明） |
| 面板 SSL | 标记配置（不自动改监听协议，需反向代理提供 HTTPS） |
| 登录归属地提示 | 开关控制登录响应中的 `loginHint`（记录登录 IP；GeoIP 归属地库未内置，页面与提示中已注明） |
| 面板菜单栏隐藏 | `general.hiddenMenu` 白名单校验；前端从顶栏快捷项与「更多」菜单中隐藏对应视图 |
| 超时时间（会话空闲超时） | `general.sessionTimeoutMinutes`（1–43200）；下发到 `auth.PasswordPolicy.IdleTimeout`，`AuthenticateSession` 按空闲时间失效会话（绝对过期时间仍为会话 TTL） |
| 默认建站目录 / 默认备份目录 | 校验为绝对路径且不含 `..`；默认备份目录与 `backup.dir` 双向同步，`store.backupDir()` 读取 `kv.systemSettings.backup.dir` 覆盖 `<DataDir>/backups` |
| 服务器 IP | 持久化（`bindDomain` 的 IP 调试白名单使用） |
| 服务器时间 / 时区 | `GET /api/settings/center/time` 只读展示；`POST /api/settings/center/time/sync` 通过 `exec.CommandContext` 参数数组调用 `timedatectl set-timezone`（Linux）或 `tzutil /s`（Windows），失败返回中文提示（无权限时仅展示，不伪造成功） |

参考产品中的绑定云账号、在线客服、云端请求方式、免端口访问、整机迁移依赖云端/跨机能力，本离线版本未实现，页面中以「不适用 / 后续支持」说明，不做假功能。

### 1.2 安全设置
> `NEBULA_AUTH_DISABLED=1`（未启用登录鉴权）时：所有安全项**可保存但不生效**，`GET /api/settings/center` 的 `effective.degraded` 与页面横幅明确标注；`NEBULA_AUTH_PASSWORD` 开启鉴权后完整生效。

| 能力 | 实现 |
| --- | --- |
| 面板安全告警 | `security.securityAlerts` + `alertMethods`（`inbox` 站内信 / `webhook`）；修改密码、开启/关闭 API、日志清空、API 令牌变更、面板配置变更等事件写审计并触发告警（写 `sys_alert_logs`，可选 Webhook） |
| BasicAuth 认证 | `security.basicAuthEnabled/basicAuthUser` + `basicAuthPassword`（AES-256-GCM 加密存储，接口只返回 `hasBasicAuthPassword`）；`checkBasicAuth` 在页面请求上叠加 HTTP Basic（无/错凭据 401 + `WWW-Authenticate`）；关闭不影响 |
| 动态口令认证（TOTP） | RFC 6238，HMAC-SHA1，30s 步长，6 位，±1 窗口，记录 `lastUsedStep` 防重放；`POST /api/auth/totp/setup` 生成 secret + `otpauth://` URI，`POST /api/auth/totp/enable {code}`，`POST /api/auth/totp/disable {password}`；secret 使用 `internal/crypto.EncryptSecret` 加密存 `kv`；登录接口支持 `{username,password,totp}`，`GET /api/auth/me` 返回 `totpEnabled`；前端登录页自动/手动展开验证码输入框 |
| 密码复杂度验证 | `security.passwordComplexity/passwordMinLength/passwordMinClasses`（默认关闭，避免破坏现有测试与默认密码）；开启后 `auth.ValidatePasswordWithPolicy` 校验长度与字符类别（大写/小写/数字/特殊字符至少 K 类），作用于改密接口与 `Manager.ChangePassword` |
| 密码过期时间 | `security.passwordExpireDays`（天，0=不过期）；记录 `auth.password_changed_at`；`Manager.PasswordExpired()` 为真时 `GET /api/auth/me` 返回 `passwordExpired`，受保护接口返回 403 `code=password_expired`（仅放行改密/登出/me），登录响应、前端 `App` 弹出不可关闭的强制改密对话框 |
| 授权 IP | `security.allowedIPs` 支持单个 IP、CIDR、区间（`2.2.2.1-2.2.2.2`）；开启鉴权时 `panelAccessAllowed` 校验客户端 IP（`X-Forwarded-For` 仅在来自 127.0.0.1/受信代理时采信），不在列表返回 403「当前 IP 不允许访问面板」并触发安全告警；`127.0.0.1` 始终放行避免锁死；保存时页面提示风险 |
| 未认证响应状态 | `security.unauthenticatedStatus` ∈ {401, 404, 403}；未登录访问 API/WS 返回配置的状态（404 时 JSON 为 `{error:"页面不存在", authRequired:true}`，并对 `/api/*` 隐藏面板特征）；页面根路径仍返回 SPA 以显示登录页（页面中已说明设计） |
| 面板端口 / 安全入口 / 绑定域名 | 安全设置页展示当前生效值并提供跳转到常用设置修改 |
| User-Agent 限制 | `security.userAgentMode`（off/blacklist/whitelist）+ `userAgentList` 子串规则；命中（黑名单）或不匹配（白名单）返回 403；关闭或空列表不生效 |
| 临时访问授权 | `POST /api/auth/temp-tokens` 生成一次性明文令牌（仅存 SHA-256 哈希）与过期时间/使用次数；`GET/POST /api/auth/temp/{token}`（或 `/api/auth/temp/redeem`）兑换独立会话 Cookie；超出次数/过期/撤销后返回 401；设置页可列表刷新与撤销 |
| 访问设备验证（客户端证书双向认证） | 本版不做，UI 禁用状态标注「后续支持」 |
| 地区登录限制 | 本版不做（需内置 GeoIP 库），UI 禁用状态标注「后续支持 · 需 GeoIP 库」 |

### 1.3 界面设置
- **预设主题**：`auto | light | dark`（默认深色霓虹）；通过 `<html data-theme>` 与 `globals.css` 中 `html[data-theme="light"]` 变量/表面覆盖实现可读浅色主题。
- **颜色主题**：预设 星云青 / 极光紫 / 翡翠绿 / 樱花粉 / 天空蓝 / 琥珀橙 + 自定义 `#RRGGBB` + 恢复默认；写入 `data-accent`、内联 `--accent` / `--accent-2` / `--accent-rgb`。
- **Logo 设置**：上传 SVG/PNG/JPEG/WebP（≤256KB，Data URL 存储于 `ui.logo`），显示在侧栏/顶栏品牌与登录页；可恢复默认。
- **网站图标**：上传 ICO/PNG/SVG（≤128KB，`ui.favicon`），动态替换 `<link rel="icon">`，刷新后保持（localStorage 缓存 + 启动最早应用）。
- **侧边栏设置**：`ui.sidebarEnabled` 开关；配色预设（深灰蓝/纯白色/宝塔绿/蔚蓝/森林绿/樱花粉/天空蓝/紫罗兰）+ 自定义 + 恢复默认；写入 `data-sidebar-*` 与 `--nebula-sidebar-bg`。
- 外观配置通过免登录接口 `GET /api/settings/center/public` 获取，登录页亦生效；与既有 `settings.ui`（`lib/ui-prefs.ts` 的 lastView / hub / sidebar 折叠等）完全分离、互不破坏。

### 1.4 告警通知
- 数据表：`sys_alerts`（任务：id、title、enabled、methods、events、created_at、updated_at）与 `sys_alert_logs`（触发日志：seq、id、ts、task_id、task_title、event、message、result、ok）。
- 子页签：告警列表 / 告警设置 / 告警日志。
- 告警列表：标题、状态（运行中/已停止）、告警方式（站内信/Webhook）、告警条件（事件类型标签）、操作（编辑/启停/立即测试/删除）；筛选（全部/运行中/已停止）+ 搜索；批量启动/停止/删除；空状态文案「告警列表为空」。
- 事件类型：`login_failed`、`login_success`、`config_change`、`api_toggle`、`audit_clear`、`password_change`、`token_change`、`security_alert`。
- 告警设置：Webhook URL + Secret（加密存储，请求头 `X-Nebula-Secret`）+ 测试发送。
- 告警日志：时间、任务、事件、内容、结果（成功/失败）；支持刷新与清空。
- 与「监控告警」插件（`internal/monitor`）相互独立，不冲突。

### 1.5 备份还原
- 复用 `/api/system/backups`（列表/创建/删除/下载）与 `/api/system/restore`；新增 `POST /api/settings/center/backup/upload`（原始二进制 + `X-Backup-Name` 或 multipart；校验 SQLite 文件头与 `integrity_check`；`tar.gz` 明确返回 400 说明暂不支持）。
- 备份列表：备份名称、状态、备份文件（大小 + 时间）、下载 / 恢复（二次确认对话框）/ 删除；批量下载 / 批量恢复 / 批量删除；空状态「您的列表为空」；说明文字。
- 默认备份目录：`backup.dir`（与 `general.defaultBackupDir` 同步），为空回退 `<DataDir>/backups`。

## 2. 后端 API

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/settings/center` | 完整设置（脱敏）+ `effective`（生效状态/降级项）+ `server`（时间） |
| PATCH/PUT | `/api/settings/center` | 全量/分区补丁；支持 `restart: true`、`basicAuthPassword`、`webhookSecret`、`clearBasicAuthPassword`、`clearWebhookSecret`；返回 `settings/effective/server/warnings/restartRequired/restartRequested` |
| PATCH/PUT | `/api/settings/center/{section}` | section ∈ `general|security|ui|alerts|backup` |
| GET | `/api/settings/center/public` | 免登录：面板别名、菜单标题、主题/强调色/Logo/图标/侧边栏 |
| GET | `/api/settings/center/time` | 服务器时间（只读） |
| POST | `/api/settings/center/time/sync` | 同步时区/时间（timedatectl / tzutil，参数数组不经 shell） |
| POST | `/api/settings/center/restart` | 请求重启面板服务（同进程重新监听） |
| GET/POST | `/api/settings/center/alerts/tasks` | 告警任务列表 / 创建 |
| PATCH/DELETE | `/api/settings/center/alerts/tasks/{id}` | 更新 / 删除 |
| POST | `/api/settings/center/alerts/tasks/{id}/toggle` | 启停 |
| POST | `/api/settings/center/alerts/tasks/{id}/test` | 立即测试 |
| POST | `/api/settings/center/alerts/tasks/batch` | 批量 `enable|disable|delete` |
| POST | `/api/settings/center/alerts/test` | 测试 Webhook |
| GET/DELETE | `/api/settings/center/alerts/logs` | 告警日志列表 / 清空 |
| POST | `/api/settings/center/backup/upload` | 上传 `.db` 备份 |
| POST | `/api/settings/center/backup/restore` | 复用恢复流程（需 `confirm: true`） |
| GET | `/api/auth/totp/status` | TOTP 状态（`enabled`, `authEnabled`, `pending`） |
| GET/POST | `/api/auth/totp/setup` | 生成 pending secret + otpauth URI |
| POST | `/api/auth/totp/enable` | `{code}` 验证并启用 |
| POST | `/api/auth/totp/disable` | `{password}` 关闭 |
| GET/POST | `/api/auth/temp-tokens` | 临时访问授权列表 / 创建 |
| DELETE | `/api/auth/temp-tokens/{id}` | 撤销临时授权 |
| GET/POST | `/api/auth/temp/{token}`、`/api/auth/temp/redeem` | 兑换会话（GET 带 `Accept: text/html` 时 302 到 `/`） |
| POST | `/api/auth/login` | 新增可选 `totp` 字段；响应含 `passwordExpired`、`loginHint` |
| GET | `/api/auth/me` | 新增 `totpEnabled`、`passwordExpired`、`passwordChangedAt` |

所有写操作均调用 `s.audit(...)` 写审计事件；敏感响应不回显明文密码/密钥/密文。

## 3. 数据结构
- 存储位置：SQLite `kv` 表，key = `systemSettings`，JSON 文档分节 `general / security / ui / alerts / backup`；`security.basicAuthPasswordEnc` 与 `alerts.webhookSecretEnc` 为 `enc:v1:` AES-256-GCM 密文，GET 响应剥离。
- 读取时以默认值 map 深合并持久化文档后解码到强类型结构，保证新增字段有默认值且显式 `false`/空值不被默认值覆盖。
- 新表（`internal/store/store.go` schema）：
  - `sys_alerts(id TEXT PK, title, enabled INTEGER, methods TEXT, events TEXT, created_at, updated_at)`
  - `sys_alert_logs(seq INTEGER PK AUTOINCREMENT, id TEXT UNIQUE, ts, task_id, task_title, event, message, result, ok INTEGER)` + 索引 `idx_sys_alert_logs_ts`
- 新增 meta / kv 键：`auth.password_changed_at`（meta）、`auth.totp`（kv，`{enabled, secret(enc), lastUsedStep, enabledAt}`）、`auth.totp_pending`（kv）、`auth.temp_tokens`（kv）。
- 旧接口 `GET/PATCH/PUT /api/settings`（`settings.ui` / `settings.terminal`）完全保持兼容，中心设置独立存放。

## 4. 安全说明与风险提示
- **降级策略**：`NEBULA_AUTH_DISABLED=1` 时安全项只保存不生效，`effective.degraded` 列出降级项，页面横幅提示；`/api/settings/center` 在鉴权启用时受 401/配置状态码保护。
- **未认证响应状态 404** 仅作用于 `/api/*` 与 WebSocket；页面根路径仍加载 SPA 登录页（避免浏览器白屏，同时前端登录页不泄露业务数据）。如需彻底隐藏页面入口，请配合「安全入口路径」。
- **授权 IP**：`X-Forwarded-For` 仅在直连来源为回环地址（受信代理）时采信；`127.0.0.1` 永远放行以防配置错误锁死面板，生产环境请通过防火墙/安全组限制来源。保存时前端提示风险。
- **BasicAuth**：与 Cookie 会话叠加，仅作用于页面路径（API 不变），用于防御扫描器；密码不可回显，启用前必须设置至少 8 位密码。
- **TOTP**：secret AES-GCM 加密存储（`CONSOLE_ENCRYPTION_KEY`/meta 密钥），`lastUsedStep` 防重放；登录失败计数沿用登录限速（5 次失败锁定 60s）。未内置 QR 码图片，页面展示 Secret 与 `otpauth://` 链接供验证器添加（不引入新 npm/Go 依赖）。
- **密码策略**：复杂度默认关闭以保持既有部署/测试兼容，开启后改密与 `ChangePassword` 统一校验；默认初始密码不会因开启策略被追溯拒绝登录，仅影响后续改密。
- **密码过期**：过期后除改密/登出/`me`/公开外观接口外的受保护 API 返回 403 `password_expired`，前端弹强制改密框。
- **API 接口开关**：仅针对 API Token 调用（Bearer / `X-API-Token`）生效，Web 控制台 Cookie 会话不受影响，页面已明确说明。
- **面板端口重启**：`-port` 显式参数与 `PORT` 环境变量优先于持久化端口；「保存并重启」通过 `RestartCh` 让 `main.go` 优雅 `Shutdown` 后用新端口重新监听（`httpSrv.Shutdown` 超时 5s，DB 先 checkpoint），同一进程内生效；测试环境建议用独立数据目录。
- **上传备份**：限制 64MB，仅接受 `.db` 并校验 `SQLite format 3` 文件头 + `PRAGMA integrity_check`，拒绝路径穿越；`tar.gz` 不做假支持，明确提示。
- **系统命令**：时区同步使用 `exec.CommandContext(ctx, "timedatectl", ...)` / `tzutil`，参数数组不经 shell，8s 超时；无权限/失败返回中文提示，不影响其余功能。
- **保留字段**：`regionRestriction` / `deviceVerification` 恒为 false，不接受客户端开启。
- **审计/告警**：登录成功/失败、改密、令牌创建/撤销、API 开关、日志清空、系统设置修改均写审计（日志清空本身为保持审计表为空，通过告警事件与告警日志记录，不重新写回审计表）；告警日志上限 1000 条自动裁剪；Webhook 超时 3s，不阻塞主请求路径以外逻辑。
- **未完成 / 后续**：地区登录限制（需 GeoIP 库）、访问设备验证（客户端证书双向认证）、`.tar.gz` 备份上传还原、TOTP 二维码图形渲染（当前提供 Secret + otpauth 链接）、面板 SSL 证书自动配置（仅保存开关/标记）。

## 5. 验证结果

| 项目 | 命令 | 结果 |
| --- | --- | --- |
| TypeScript | `npx tsc --noEmit` | 通过 |
| 前端构建 | `npm run build:web` | 通过（同步至 `cmd/nebula/webui_dist/`） |
| Go 构建 | `go build ./...` | 通过 |
| Go 单测（全部） | `go test ./internal/... -count=1` | 全部通过（含 `internal/api/settings_center_test.go` 新增 15 个测试、`internal/auth`） |
| 系统设置中心 UI | `node scripts/verify-settings-center-ui.mjs --skip-build` | 26/26 通过 · 23 张截图 · console error 0 / pageerror 0 / 失败请求 0 |
| 现有回归：终端外观 | `node scripts/verify-settings-ui.mjs --skip-build` | 18/18 通过 |
| 现有回归：稳定性/备份 | `node scripts/verify-stability-ui.mjs --skip-build` | 6/6 通过 |
| 现有回归：Hub | `node scripts/verify-hub-ui.mjs --skip-build` | 18/18 通过 |
| 现有回归：鉴权 UI | `node scripts/verify-auth-ui.mjs` | 13/14（唯一失败「正确密码登录进入功能大全首页(view-hub)」在未改动的 HEAD 基线上同样失败：当前基线默认首页为仪表盘 dashboard，与本次改动无关） |

### Go 单测覆盖（`internal/api/settings_center_test.go`）
- 设置默认值/校验/合并/持久化/重载/审计、公开接口脱敏
- 安全入口（404 隐藏 / 带前缀放行 / API 与静态资源不受影响 / 清除恢复）
- 授权 IP（CIDR、区间、匹配语义、非授权 IP 403、X-Forwarded-For、清空）与 User-Agent 黑/白名单
- BasicAuth（启用校验、加密不回显、401+WWW-Authenticate、正确凭据、关闭）
- 未认证响应状态 401/404/403、绑定域名（Host 校验 + IP 调试开关）、API 接口开关（Token 403 / Cookie 可用 / `/api/auth/*`、`/api/health` 豁免）
- TOTP：生成/URI/启用/错误码/登录需口令/防重放/加密存储/关闭；RFC 6238 SHA1 测试向量
- 密码复杂度（少类别/短长度拒绝、强密码通过）、密码过期（`me.passwordExpired`、403 `password_expired`、改密恢复）
- 会话空闲超时下发与失效；面板端口持久化与 `RestartCh` 重启请求；面板别名/公开配置
- 服务器时间/时区同步（非法时区 400；合法时区 200 中文结果）
- 备份：创建、上传 `.db`、伪造/`.tar.gz` 拒绝、自定义备份目录、恢复 confirm 校验
- 告警任务：校验、创建/列表/编辑/启停/测试/批量/删除、Webhook 发送与 Secret 头、告警日志与事件触发、清空日志
- 临时访问授权：参数校验、生成、兑换会话、超次 401、GET 链接兑换、列表与撤销
- 界面外观：主题/自定义色/Logo/favicon/侧边栏保存与公开接口、超大 Logo 拒绝；与旧 `settings.ui` 兼容隔离

## 6. 截图清单（`docs/screenshots/settings-center/`）

| 文件 | 内容 |
| --- | --- |
| `01-general.png` | 系统设置中心 · 常用设置（默认） |
| `02-general-alias.png` | 面板别名 / 菜单标题保存后顶栏与标题更新 |
| `03-general-panel.png` | 面板设置：超时/目录/服务器 IP/时间时区/开发者模式等 |
| `04-security.png` | 安全设置（免登录降级提示 + 各安全项 + 禁用项标注） |
| `05-ui-light.png` | 界面设置：浅色主题 + 颜色主题 |
| `06-ui-logo-favicon.png` | Logo / 网站图标上传预览 |
| `07-ui-sidebar.png` | 自定义侧边栏配色 |
| `08-alerts-empty.png` | 告警通知 · 空状态 |
| `09-alerts-list.png` | 告警通知 · 告警列表（标题/状态/方式/条件/操作） |
| `10-alerts-settings.png` | 告警设置（Webhook URL/Secret/测试） |
| `11-alerts-logs.png` | 告警日志（时间/任务/事件/结果） |
| `12-backup-list.png` | 备份还原 · 备份列表（含上传） |
| `13-backup-restore-dialog.png` | 备份还原 · 恢复二次确认对话框 |
| `14-desktop-1440.png` | 1440×900 视口 |
| `15-laptop-1024.png` | 1024×768 视口 |
| `16-tablet-768.png` | 768×1024 视口（界面设置） |
| `17-mobile-390.png` | 390×844 视口（无横向溢出） |
| `18-auth-login.png` | 鉴权模式登录页 |
| `19-auth-settings-security.png` | 鉴权模式系统设置 · 安全设置（无降级提示） |
| `20-auth-totp-setup.png` | TOTP 动态口令配置（Secret + otpauth 链接 + 验证码） |
| `21-auth-totp-login.png` | 开启 TOTP 后的登录页验证码输入 |
| `22-auth-security-temp.png` | 临时访问授权管理列表 |
| `23-auth-login-branding.png` | 登录页显示面板别名 / 菜单标题 |

`report.json`：逐项结果、截图列表、console error / pageerror / 失败请求统计。

## 7. 主要改动文件

- 后端：`internal/api/settings_center.go`、`settings_center_types.go`、`settings_center_mw.go`、`settings_center_test.go`、`auth.go`、`auth_middleware.go`、`handlers_core.go`、`server.go`；`internal/auth/auth.go`、`sessions.go`、`policy.go`、`totp.go`、`temptoken.go`；`internal/store/store.go`、`backup.go`、`system_settings.go`；`cmd/nebula/main.go`
- 前端：`components/settings/SettingsCenter.tsx`、`centerShared.tsx`、`GeneralSettings.tsx`、`SecuritySettings.tsx`、`AppearanceSettings.tsx`、`AlertSettings.tsx`、`BackupSettings.tsx`；`lib/system-settings.ts`；`components/layout/ConsoleShell.tsx`、`TopBar.tsx`；`components/auth/LoginScreen.tsx`、`AccountMenu.tsx`、`AccountDialogs.tsx`；`components/hub/HubView.tsx`；`components/CommandPalette.tsx`；`lib/nebula-events.ts`；`src/App.tsx`；`src/styles/globals.css`
- 验证与文档：`scripts/verify-settings-center-ui.mjs`、`docs/GO-settings-center.md`、`docs/screenshots/settings-center/`
