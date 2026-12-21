# 内置插件 `nginx-ssl` — Nginx SSL 证书管理（Let's Encrypt / 自定义上传 / 强制 HTTPS / 到期提醒）

> 通过内置 native 插件机制注册（`builtin.Register` + `builtin.RegisterNative`）的 **`nginx-ssl`** 插件：
> - native 导航面板：`{ID:"nginx-ssl", Title:"SSL 证书", Icon:"ShieldCheck", Type:"native", Entry:"NginxSslPanel", Order:63}`（导航 `nav-plugin-nginx-ssl` / 视图 `view-plugin-nginx-ssl`）
> - native HTTP API：`/api/plugins/nginx-ssl/api/*`（宿主插件分发去掉前缀后交给 `internal/ngssl` 的 handler）
> - 不修改 `internal/nginx/**`；与现有 nginx 面板的站点目录结构兼容（`sites-available` / `sites-enabled` / `conf.d` / `nginx.conf`）。

所有远程操作都通过 SSH（`internal/sshpkg`）在目标主机执行；非 root 时命令前加 `sudo -n`，无免密 sudo 时返回清晰中文错误「需要免密 sudo 权限（sudo -n）」。任何配置改动都会：**备份到 `/etc/nginx/.nebula-backups/<UTC时间戳>-<站点名>` → `nginx -t` 校验 → 失败自动回滚 → 成功后 `systemctl reload nginx`**。

---

## 1. 文件清单

| 路径 | 说明 |
| --- | --- |
| `internal/ngssl/validate.go` | 站点名/作用域、域名、邮箱、webroot、证书路径校验；`ShellQuote`；保留/内网域名判定 `IsReservedDomain`；`SafeCertName` |
| `internal/ngssl/parser.go` | nginx 配置词法/语法解析（带字节偏移的 directive AST）：`server{}` 的 listen（端口/`ssl` 标志）、server_name、ssl_certificate(_key)、root、return、`if ($scheme != https)`、`error_page 497`、`location` 等 |
| `internal/ngssl/openssl.go` | `openssl x509` 输出解析（subject/issuer/notBefore/notAfter/serial/SHA-256 指纹/SAN）、时间解析为 RFC3339、`daysLeft` 与状态判定（valid/expiring≤30 天/expired/error）、PEM 基础与证书/私钥/链校验、fullchain 拼接 |
| `internal/ngssl/rewrite.go` | 站点配置改写：`EnableSSLConfig`（添加/替换证书指令、TLS 参数、listen 规则）、`SetForceHTTPSConfig`（强制 HTTPS 开/关）、`RemoveSSLConfig`（移除 SSL 配置）、`AnalyzeSite`（站点 SSL 快照） |
| `internal/ngssl/scripts.go` | 全部远程 shell 脚本生成（overview 扫描 + 证书检查 + nginx -t + certbot/timer 探测、自签生成、上传证书、应用配置、certbot 安装/webroot/renew、timer 启停）；内容一律通过 SSH stdin 的 base64 传输，命令参数用 `ShellQuote` |
| `internal/ngssl/store.go` | 元数据存储 `<DataDir>/nginx-ssl.json`（原子写：临时文件 + fsync + rename，0600，目录 0700）；`CertMeta` 仅保存公开信息与附加标志（**不含私钥/PEM**） |
| `internal/ngssl/operations.go` | 业务操作：`GetOverview`、`IssueCertificate`（self-signed / webroot）、`UploadCert`、`SetForceHTTPS`、`RemoveSSL`、`RenewCertificates`、`SetAutoRenew`、`InstallCertbot`、`ProbeCertbot`；`Runner` 抽象便于单测注入 |
| `internal/ngssl/handler.go` | HTTP handler（Go 1.22 `ServeMux` 方法+路径）；读取 `builtin.GetDeps()`；错误统一 `{error:"中文"}`，校验失败附 `details`；所有响应 `Cache-Control: no-store` + `X-Content-Type-Options: nosniff`；审计 |
| `internal/ngssl/builtin.go` | `init()` 注册插件 manifest（无 Tools 贡献）与 native handler 工厂 |
| `internal/ngssl/ngssl_test.go` | Go 单测：openssl 解析、daysLeft/状态、校验、配置改写（非 80 端口 / 80 端口 / 显式 IP / 强制 HTTPS / 移除还原）、PEM 校验、元数据存储 0600、fake Runner 下的签发/上传/回滚/移除/续期/自动续期/审计与私钥不泄露 |
| `internal/api/ngssl_builtin.go` | 唯一一行 blank import `_ "github.com/nebula-console/nebula/internal/ngssl"` |
| `components/panels/ngssl/types.ts` | API 类型、`sslApi` fetch 封装（保留 `details`）、时间与证书类型格式化 |
| `components/panels/ngssl/NginxSslPanel.tsx` | 面板主组件（导出 `NginxSslPanel` 命名 + default）：主机选择器、汇总卡片、certbot 工具条、到期提醒横幅、站点证书卡片列表（强制 HTTPS / 自动续期 Switch、全部操作按钮） |
| `components/panels/ngssl/Dialogs.tsx` | 签发对话框 `IssueDialog`、上传自定义证书对话框 `UploadDialog`、详情对话框 `DetailDialog`、移除确认框 `RemoveDialog` |
| `components/plugins/nativePanels.tsx` | **共享文件**：`NATIVE_PANELS` 追加一项 `NginxSslPanel`（仅追加，未改动其它内容） |
| `scripts/verify-ngssl.mjs` | 后端真实端到端验证（端口 3202；真实 SSH + nginx + openssl） |
| `scripts/verify-ngssl-ui.mjs` | Playwright 真实浏览器 UI 验收（端口 3412）与截图 |
| `docs/screenshots/nginx-ssl/*` | UI 验收截图（`01-overview.png` … `08-mobile.png`）+ `report.json` |

**未修改**：`internal/nginx/**`、`internal/plugins/**`、`internal/api/server.go`、`components/layout/ConsoleShell.tsx`、`package.json`（未新增 npm 依赖）。

---

## 2. 后端 API（`/api/plugins/nginx-ssl/api` + 路径）

错误统一为 `{"error":"中文"}`；校验/校验失败可附 `details`（`nginx -t` 或 certbot 输出）。全部响应 `Cache-Control: no-store`。

| 方法 | 路径 | 请求 | 成功响应 |
| --- | --- | --- | --- |
| GET | `/overview?hostId=` | — | `{hostId, sites: OverviewSite[], summary:{total, httpsSites, expiringSoon, expired, noSsl, errors}, certbot:{installed, version?, autoRenewTimer, timerEnabled?, timerActive?}, acmeAvailable, nginxTestOk?, nginxTestOut?, checkedAt}` |
| POST | `/certbot/install` | `{hostId}` | `{ok, installed:true, version:"certbot 1.21.0", alreadyInstalled, output?, message}`；失败 `400` + `details` |
| POST | `/issue` | `{hostId, name, scope, domains[], email?, method:"self-signed"\|"webroot", webroot?, staging?, agreeTos?, forceHttps?}` | `{ok, site, cert, type, tested, reloaded, backup, message}`；`webroot` 额外返回 `output` |
| POST | `/cert` | `{hostId, name, scope, certPem, keyPem, chainPem?}` | `{ok, site, cert, type:"custom", tested, reloaded, backup, message}` |
| POST | `/force-https` | `{hostId, name, scope, enabled: bool}` | `{ok, site, forceHttps, tested, reloaded, backup, message}` |
| POST | `/enable` / `/disable` | `{hostId, name, scope}` | 同上（强制 HTTPS 开/关别名） |
| POST | `/renew` | `{hostId, name?, scope?, all?}` | `{ok, type?, renewed[], output?, message}`；非 letsencrypt → `400`「自签/自定义证书不支持自动续期，请重新签发或上传」；`all:true` 无 LE 站点时返回 `200` 空结果（certbot 未装 → `400`） |
| POST | `/auto-renew` | `{hostId, name, scope, enabled: bool}` | `{ok, enabled, timerEnabled?, timerActive?, output?, message, site}`；无 certbot → `400` |
| POST | `/remove` | `{hostId, name, scope, deleteFiles?}` | `{ok, removed, filesDir, dirRemoved, tested, reloaded, backup, site, message}` |
| GET | `/` | — | 插件 API 索引 |
| 其它 | — | — | `404 {"error":"接口不存在：..."}` |

### 2.1 `OverviewSite` / `SiteSSLInfo` / `CertSummary`

```json
{
  "name": "ssl-test1", "scope": "sites-available", "enabled": true,
  "path": "/etc/nginx/sites-available/ssl-test1",
  "domains": ["ssl-test1.local"],
  "listenPorts": [18094], "webroot": "/var/www/example",
  "ssl": {
    "enabled": true,
    "certPath": "/etc/nginx/ssl/ssl-test1/cert.pem",
    "keyPath": "/etc/nginx/ssl/ssl-test1/privkey.pem",
    "forceHttps": false,
    "type": "self-signed",            // letsencrypt | custom | self-signed | unknown
    "autoRenew": false,
    "lastIssueAt": "2026-12-21T05:02:14Z", "lastCheckAt": "...",
    "status": "valid",                // valid | expiring | expired | error（或 no-ssl）
    "error": "",
    "cert": {
      "subject": "CN=ssl-test1.local", "issuer": "CN=ssl-test1.local",
      "notBefore": "2026-12-21T05:02:14Z", "notAfter": "2027-12-21T05:02:14Z",
      "daysLeft": 364, "serial": "04D4...", "sans": ["ssl-test1.local"],
      "fingerprint": "E7:56:...", "status": "valid",
      "pemSummary": "SHA-256 指纹 E7:56:... · 序列号 04D4..."
    }
  }
}
```

- 扫描范围：`/etc/nginx/sites-available/*`、`/etc/nginx/conf.d/*.conf(.disabled)`、`/etc/nginx/nginx.conf`（用于提取 ssl_certificate 供检查）；每个站点文件 ≤256KB，最多 200 个文件 / 总 4MB。
- 证书信息：`openssl x509 -in <certPath> -noout -subject -issuer -dates -serial -fingerprint -sha256 -ext subjectAltName 2>/dev/null`；解析日期为 RFC3339 UTC；`daysLeft = floor(notAfter - now)`（已过期时为 `<=0`）。
- 状态判定：`notAfter <= now` → `expired`；`daysLeft <= 30` → `expiring`；否则 `valid`。证书文件不存在/不可读/无法解析 → `status:"error"`，`cert.error` 给出中文原因，`summary.errors` 计数。
- `forceHttps` 检测：80 server 块内存在 `return 301 https://...` 或 `if ($scheme != https) { return 301 https://...; }`，或 SSL 端口块内存在 `error_page 497 =301 https://...`。
- **每次 `GET /overview` 均以远端实际配置与证书文件为准**；元数据仅提供 `autoRenew`、`type`、`lastIssueAt`、`lastCheckAt` 等附加信息。
- 元数据文件 `<DataDir>/nginx-ssl.json`（0600，原子写）：按 `hostId -> "scope:name"` 存储 `domains/issuer/subject/notBefore/notAfter/type/autoRenew/certName/lastIssueAt/lastCheckAt/lastRenewAt/lastRenewResult/status/error/certPath/keyPath/fingerprint`。**不保存私钥或 PEM 内容。**

### 2.2 listen 规则（非 80 端口 vs 80 端口）

nginx 无法在同一端口同时无歧义地处理明文 HTTP 与 HTTPS，因此改写规则为：

1. **原站点 listen 为非 80 端口**（如 `listen 127.0.0.1:18094;`）：
   - 改为 `listen 127.0.0.1:18094 ssl;`（不新增 443）。
   - 启用强制 HTTPS 时添加 `error_page 497 =301 https://$host:$server_port$request_uri;`（nginx 对向 SSL 端口发起的明文 HTTP 请求返回 497，再被重写为 301，`Location` 保留原路径与查询串）；关闭时替换为 `error_page 497 =200 $uri;`，使同一端口上的明文 HTTP 仍可返回 200。
2. **原站点 listen 为 `80` / `[::]:80`**：保留 80 监听，新增 `listen 443 ssl;`（若原块有 `listen 80;` 则同时加 `listen [::]:443 ssl;`；显式 IP 如 `listen 127.0.0.1:80;` 则派生 `listen 127.0.0.1:443 ssl;`）。
   - 启用强制 HTTPS 时在块内添加 `if ($scheme != https) { return 301 https://$host$request_uri; }`；关闭时移除该 `if`（443 仍保留可用）。
3. 已有 SSL 块（重签/上传替换证书）：仅替换 `ssl_certificate` / `ssl_certificate_key` 路径并去重，不重复添加 listen。
4. 插入的 TLS 参数：`ssl_protocols TLSv1.2 TLSv1.3; ssl_ciphers HIGH:!aNULL:!MD5; ssl_session_cache shared:NebulaSSL:10m; ssl_session_timeout 10m;`。
5. `POST /remove`：移除 `ssl_certificate*`、TLS 参数、`if ($scheme...)`、`error_page 497`；非 80 端口去掉 `ssl` 标志；80 站点移除新增的 443 监听。

### 2.3 签发 / 上传 / 续期流程

- **`self-signed`（已实现并真实端到端验证）**：在目标主机执行
  `openssl req -x509 -newkey rsa:2048 -nodes -sha256 -days 365 -subj "/CN=<domains[0]>" -addext "subjectAltName=DNS:d1,DNS:d2" -keyout /etc/nginx/ssl/<name>/privkey.pem -out /etc/nginx/ssl/<name>/cert.pem`；
  目录 `0700`、私钥 `0600`、证书 `0644`；随后备份站点配置 → 写入改写后的配置 → `nginx -t` → 失败恢复备份/旧证书/删除新建目录并返回 `400 {"error":"配置校验失败，已回滚（nginx -t 未通过）","details":"<nginx -t 输出>"}` → 成功 reload → 更新元数据（`type:"self-signed", autoRenew:false`）。
- **`webroot`（Let's Encrypt，代码路径完整实现）**：
  - 校验：`agreeTos:true`、邮箱格式、webroot 绝对路径、域名必须为**公网可解析域名**（`.local`/`.internal`/`.test`/`example.com|.net|.org`/IP/localhost 等直接 `400`，提示改用自签或上传自定义证书）；
  - 探测 certbot，未安装 → `400 {"error":"未安装 certbot，请先点击「一键安装 certbot」"}`；
  - 执行 `certbot certonly --non-interactive --agree-tos -m <email> --webroot -w <webroot> --cert-name <domains[0]> -d d1 -d d2 [--staging]`；
  - 失败按 stderr 归类为友好中文（速率限制 / DNS 解析或 HTTP-01 失败 / 80 端口不可达 / 邮箱无效 等），原文放在 `details`；
  - 成功读取 `/etc/letsencrypt/live/<lineage>/fullchain.pem` 与 `privkey.pem`，改写站点配置启用 SSL（同备份+校验+回滚+reload 流程），记录 `type:"letsencrypt", autoRenew:true, certName:<lineage>`。
  - **⚠️ 需公网域名 + 80 端口可从公网访问的环境才能成功；本机/内网不可达，自动化测试仅验证错误提示、未安装提示与校验拦截（不发起真实 ACME 请求）**。
- **`dns-manual`**：不实现，返回 `400`「dns-manual 方式暂未实现：请使用 webroot（需公网域名 + 80 端口可达）或上传自定义证书」。
- **上传自定义证书 `POST /cert`**：
  - 本服务侧：PEM 尺寸 ≤64KB（证书链合计 ≤128KB）、`-----BEGIN CERTIFICATE-----` / `PRIVATE KEY` 结构校验（拒绝加密私钥）；
  - 远端脚本（经 stdin 传入 base64 三元组，不经命令行）：`openssl x509 -noout -subject` 解析证书、`openssl pkey -noout -passin pass:` 解析私钥、`openssl x509 -pubkey -noout | sha256sum` 与 `openssl pkey -pubout | sha256sum` 比对公钥 → 必须匹配；不匹配返回 `400 "证书与私钥不匹配：请确认上传的私钥对应此证书"`；非法 PEM 返回 `400` 中文；
  - 写入 `/etc/nginx/ssl/<name>/fullchain.pem`（certPem + chainPem）与 `privkey.pem`（0600，目录 0700）；备份配置 → `nginx -t` → 回滚/重载；记录 `type:"custom"`。
  - **私钥不落本服务磁盘、不回显、不写日志、不写审计**（请求对象在指纹计算后立即清空 `KeyPEM` 字段；审计 meta 仅含站点/作用域/类型/域名/颁发者/序列号/有效期/证书指纹）。
- **`POST /renew`**：仅 `type=letsencrypt` 站点可续期：`certbot renew --non-interactive --cert-name <name>`（`all:true` 时 `certbot renew --non-interactive`）；self-signed/custom 返回 `400` 中文；更新 `lastRenewAt/lastRenewResult`。真实 LE 续期同样需公网环境，自动化仅验证中文提示与空结果/未安装提示。
- **`POST /auto-renew`**：记录站点 `autoRenew` 标志到元数据，并在目标主机 `systemctl enable --now certbot.timer`（关闭时 `disable --now`）返回 `timerEnabled/timerActive`；无 certbot → `400`。
- **`POST /certbot/install`**：已安装直接返回版本；未安装执行 `sudo -n env DEBIAN_FRONTEND=noninteractive apt-get install -y certbot`（失败时 `apt-get update -qq` 重试一次），返回 `{ok, version}`，审计。

### 2.4 安全措施

| 威胁 | 措施 |
| --- | --- |
| Shell 注入 | 站点名/作用域/域名/邮箱/webroot/证书路径全部白名单校验 + `ShellQuote`；配置与 PEM 内容仅经 SSH stdin base64 传输 |
| 配置写坏 | 每次改写先 `cp -a` 备份到 `/etc/nginx/.nebula-backups/<UTC>-<name>`；`nginx -t` 失败自动恢复配置文件与旧证书（或删除新建 ssl 目录）并返回 `400` + 原文 |
| 私钥泄露 | 私钥仅在 SSH stdin 中传输一次；不落本服务磁盘、不写日志/审计/响应；上传对话框关闭即清空状态；页面输入默认 `-webkit-text-security: disc` |
| 目录穿越 | 证书目录名 `SafeCertName`；`remove` 仅允许删除 `/etc/nginx/ssl/*` 下的目录，绝不触碰 `/etc/letsencrypt`（脚本内 `case "$REMOVE_DIR" in /etc/nginx/ssl/*)` 双重保护） |
| 覆盖 LE 证书 | 当前使用 `/etc/letsencrypt/live/...` 的站点拒绝自签/上传覆盖（需先移除现有 SSL 配置） |
| 权限不足 | 非 root 使用 `sudo -n`；`sudo -n true` 失败返回 `400` 中文提示 |
| 输入大小 | 请求体 4MB 上限；PEM 64KB 上限；站点配置 256KB 解析上限 |
| 审计 | 签发/上传/强制 HTTPS/移除/续期/自动续期/certbot 安装成功与失败均调用 `deps.Audit("plugin", "SSL: ...", hostID, hostName, meta)`（panic recover） |

---

## 3. 前端面板 `NginxSslPanel`（`components/panels/ngssl/`）

- 导出 `NginxSslPanel`（命名 + default）；props `{ hosts?, hostId?, onNotify? }`。未传 `hosts` 时自取 `/api/hosts`，默认选中第一台主机。
- 视觉：深色玻璃拟态 `glass-panel` + emerald/cyan 强调；lucide 图标（ShieldCheck/ShieldAlert/ShieldOff/Lock/KeyRound/Upload/Clock/RefreshCw 等）；toast 使用 `sonner` 或 `onNotify`。
- 结构：顶栏（图标 ShieldCheck + 标题「SSL 证书」+ 说明「Let's Encrypt 申请 / 自定义上传 / 强制 HTTPS / 到期提醒」+ 主机选择器 + 刷新 + 最近刷新时间）→ 汇总卡片 5 张 → 工具条（certbot 状态徽标 + 一键安装 + 自动续期 timer 徽标 + nginx -t 状态 + 搜索 + 「为新站点签发」/「上传证书」）→ 到期提醒横幅（站点 chips 点击跳转卡片）→ 操作错误面板（可展开 `details`）→ 站点证书卡片列表 → 底部路径与扫描时间。
- 站点卡片：站点名、scope 徽标、启用状态、SSL 状态徽章（有效 绿色 / 即将到期 黄色 `即将到期 · 剩余 N 天` / 已过期 红色 / 证书错误 红色 / 未启用 SSL 灰色）、证书类型徽标、强制 HTTPS 徽章、域名 chips、颁发者、有效期起止 + 剩余天数、证书路径（title tooltip 含私钥路径）、错误信息；右侧强制 HTTPS Switch（`switch-ssl-force-https-<name>`）、自动续期 Switch（仅 letsencrypt，`switch-ssl-auto-renew-<name>`）、操作按钮：签发/重签（`btn-ssl-issue-<name>`）、上传证书（`btn-ssl-upload-<name>`）、详情（`btn-ssl-detail-<name>`）、续期（letsencrypt，`btn-ssl-renew-<name>`）、移除（`btn-ssl-remove-<name>`）。
- 对话框：
  - 签发 `ssl-issue-dialog`：站点选择（预选当前卡片或任意站点）、方式卡片（自签 / Let's Encrypt webroot）、域名输入（默认取 server_name，可编辑，chips 预览）、邮箱 / webroot / staging Switch / 同意条款（webroot 模式）、同时启用强制 HTTPS Switch；提交 `btn-ssl-issue-submit`，loading、错误框 `ssl-issue-error`（details 可展开），成功 toast 并静默刷新。
  - 上传 `ssl-upload-dialog`：站点选择、证书 PEM `input-ssl-cert-pem`、中间证书链 `input-ssl-chain-pem`、私钥 PEM `input-ssl-key-pem`（遮蔽显示 + `btn-ssl-toggle-key` 显示切换）、本地格式校验中文错误 `ssl-upload-error`、提交 `btn-ssl-upload-submit`（成功后清空私钥状态；对话框关闭即清空）。
  - 详情 `ssl-detail-dialog`：状态徽标、主题、颁发者、序列号、有效期起止、剩余天数、SAN chips、站点域名、证书/私钥路径、SHA-256 指纹、PEM 摘要、上次签发/检查时间、错误信息。
  - 移除确认 `ssl-remove-dialog`：站点名提示、删除证书文件目录勾选（`ssl-remove-delete-files`）、确认按钮 `btn-ssl-remove-confirm`、错误框 `ssl-remove-error`。
- 状态：主机列表/概览加载中骨架、加载失败重试、无主机、无站点空状态、搜索无匹配。

### 3.1 data-testid 清单

| 区域 | data-testid |
| --- | --- |
| 根/顶栏 | `ssl-root`、`ssl-host-select`（`ssl-host-select-wrap`、`ssl-host-options`、`ssl-host-option-<id>`）、`btn-ssl-refresh`、`ssl-last-refreshed` |
| 汇总 | `ssl-summary`、`ssl-stat-total`、`ssl-stat-https`、`ssl-stat-expiring`、`ssl-stat-expired`、`ssl-stat-nossl` |
| 工具条 | `ssl-toolbar`、`ssl-certbot-badge`（`data-installed`）、`ssl-certbot-timer`、`btn-ssl-install-certbot`、`input-ssl-search`、`btn-ssl-new-issue`、`btn-ssl-new-upload` |
| 状态 | `ssl-loading`、`ssl-error`、`ssl-no-hosts`、`ssl-empty`、`ssl-no-match`、`ssl-action-error`、`ssl-checked-at` |
| 提醒 | `ssl-expiry-banner`、`ssl-alert-jump-<name>` |
| 站点卡片 | `ssl-site-list`、`ssl-site-card-<name>`（`data-ssl-enabled`、`data-status`）、`ssl-status-<name>`（`data-status`=valid/expiring/expired/error/no-ssl）、`ssl-force-badge-<name>`、`switch-ssl-force-https-<name>`、`switch-ssl-auto-renew-<name>`、`btn-ssl-issue-<name>`、`btn-ssl-upload-<name>`、`btn-ssl-detail-<name>`、`btn-ssl-renew-<name>`、`btn-ssl-remove-<name>` |
| 签发对话框 | `ssl-issue-dialog`、`ssl-issue-site`、`ssl-issue-method-selfsigned`、`ssl-issue-method-webroot`、`input-ssl-domains`、`input-ssl-email`、`input-ssl-webroot`、`switch-ssl-staging`、`ssl-issue-agree-tos`、`switch-ssl-issue-force-https`、`ssl-issue-error`、`btn-ssl-issue-submit` |
| 上传对话框 | `ssl-upload-dialog`、`ssl-upload-site`、`input-ssl-cert-pem`、`input-ssl-chain-pem`、`input-ssl-key-pem`、`btn-ssl-toggle-key`、`ssl-upload-error`、`btn-ssl-upload-submit` |
| 详情/移除 | `ssl-detail-dialog`、`ssl-remove-dialog`、`ssl-remove-delete-files`、`ssl-remove-error`、`btn-ssl-remove-confirm` |

---

## 4. 验证

### 4.1 Go 单测
`go test ./internal/ngssl/` —— 覆盖：
- `openssl x509` 输出解析（subject/issuer/notBefore/notAfter/serial/SAN/指纹；无扩展证书；非法输入）、时间解析、`daysLeft` 与状态边界（30 天 expiring、31 天 valid、已过期）；
- 站点名/域名/邮箱/webroot/证书路径校验、保留域名判定、`ShellQuote`；
- PEM 校验（证书/私钥/RSA 私钥/加密私钥/链/超大/错误类型）、fullchain 拼接；
- 配置改写：非 80 端口（`listen <addr> ssl` + 证书指令 + TLS 参数；重新应用幂等）、80 端口（`listen 443 ssl` + `[::]:443 ssl` + `if ($scheme != https)`）、显式 IP 80、强制 HTTPS 开关（含 `error_page 497 =301/200` 幂等）、移除 SSL 还原、`AnalyzeSite` 检测变体；
- 元数据存储：原子写、0600 权限、无临时文件残留、删除；
- fake Runner：自签签发流程与脚本关键字（`chmod 700/600`、备份、`nginx -t`、回滚）、`nginx -t` 失败回滚返回 400 + `details`、webroot 错误路径（未同意条款/内网域名/未装 certbot/非法邮箱/certbot 失败友好中文）、上传证书密钥不匹配 400 与成功流程、私钥不出现在响应/审计、续期 self-signed 400 中文、自动续期无 certbot 400、自动续期成功、overview 汇总计数/缺失证书错误、移除 SSL 流程与 `REMOVE_DIR` 脚本、force-https 失败回滚、handler 参数校验与索引。

### 4.2 `scripts/verify-ngssl.mjs`（端口 3202）
启动临时 DATA_DIR 服务（`NEBULA_AUTH_DISABLED=1`），创建 127.0.0.1 测试主机，写入 `sites-available/ssl-test1`（监听 `127.0.0.1:18094`）与 `ssl-test2`（监听 `127.0.0.1:18095`）并 reload。结果：**PASS 14 / FAIL 0**，覆盖：
1. 插件注册：`/api/plugins` 含内置 `nginx-ssl`，`/api/plugins/contributions` 含 `nginx-ssl` native 面板（entry `NginxSslPanel`，title「SSL 证书」，order 63），API 索引；
2. `/overview` 列出站点且 `ssl.enabled=false`，summary 正确；
3. **自签签发**：`type=self-signed`、issuer 含 `ssl-test1.local`、`notAfter` 未来、status `valid`、SAN、`certPath/keyPath`、权限 `700 600 644`、`curl -k https://127.0.0.1:18094/` 返回内容、HTTP 仍 200、`nginx -t` OK、备份存在；
4. **强制 HTTPS**：`POST /force-https enabled:true` → `curl -si http://127.0.0.1:18094/abc?x=1` 返回 `301` 且 `Location: https://ssl-test1.local:18094/abc?x=1`；`enabled:false` → 200；`/enable` `/disable` 别名端点同样生效；
5. **上传自定义证书**（现场 openssl 生成 10 天证书 → `ssl-test2`）：`type=custom`、`daysLeft=9`、`status=expiring`、SAN、`summary.expiringSoon≥1`、HTTPS 握手证书为 custom-test.local、私钥 0600/fullchain 0644；
6. 上传校验：不匹配私钥 400「证书与私钥不匹配…」；非法 PEM/私钥 400；缺 hostId 400；失败不影响已有证书；
7. **私钥不泄露**：overview/审计/`nginx-ssl.json`/服务日志均不含私钥；`nginx-ssl.json` 权限 600；审计含 `SSL:` 事件；
8. **移除 SSL（deleteFiles=true）**：`enabled=false`、`/etc/nginx/ssl/ssl-test1` 目录 GONE、HTTP 200、元数据记录删除、重复移除 400；
9. **续期/自动续期**：self-signed/custom `POST /renew` 返回 400「自签/自定义证书不支持自动续期，请重新签发或上传」；`all:true` 返回 200 空结果；
10. webroot 错误路径：内网域名 400（提示自签/公网）、未同意条款 400、reserved 域名 400（未发起真实 ACME 请求）；
11. `POST /certbot/install`：返回 `ok:true, installed:true, version:"certbot 1.21.0"`（本机测试时已由 apt 安装 certbot 1.21.0-1build1；首次调用前未安装时脚本会真实执行 `apt-get install -y certbot`）；`POST /auto-renew enabled:true` 启用 `certbot.timer` 并返回 `enabled/active`，overview `autoRenewTimer:true`；`enabled:false` 停用；
12. 错误场景：缺 hostId 400、不存在主机 404、不存在站点 404、非法站点名（`../etc/passwd`）400、IP 域名 400、未知接口 404；
13. 清理确认：测试站点/证书目录/备份均无残留，`nginx -t` OK，nginx active。

> **校验失败回滚**：真实环境难以在不破坏配置的情况下构造 `nginx -t` 失败（改写器生成的配置总是合法），因此回滚路径由 Go 单测 `TestIssueSelfSignedRollbackOnNginxTestFail`、`TestForceHTTPSEndpointAndRollback`、`TestRemoveSSLCallsApplyAndDeletesDirFlag`（fake Runner 返回 `NEBULA_TEST_FAIL` 并断言 400 + details + 失败审计）覆盖；脚本本身自带 `rollback()` 恢复配置备份、旧证书并在新建目录时删除目录（`TestIssueSelfSignedFlowAndAudit` 校验脚本包含 `rollback`/`cp -a --`/`nginx -t`）。

### 4.3 `scripts/verify-ngssl-ui.mjs`（Playwright，端口 3412）
结果：**PASS 10 / FAIL 0**，console error 0 / pageerror 0 / 失败请求 0。流程：导航 `nav-plugin-nginx-ssl` → `01-overview.png`（测试站点 `ssl-ui-site` 无 SSL）→ 签发对话框自签提交成功（有效徽章 + 剩余 364 天）→ `02-issued.png` → 强制 HTTPS 开关（远端 curl 验证 301）→ `03-force-https.png` → 上传自定义证书对话框（先验证非法 PEM 中文错误、私钥遮蔽显示与切换、填 10 天有效期证书提交）→ `04-upload-custom.png`（自定义上传 + 即将到期 + 剩余 9 天，DOM 无私钥）→ 详情对话框 → `05-cert-detail.png` → 到期提醒横幅与跳转 → `06-expiring-warning.png` → 移除确认框（取消）→ `07-remove-confirm.png` → 窄屏 390×844 → `08-mobile.png` → 确认移除（卡片 no-ssl、远端目录 GONE、HTTP 200）。

### 4.4 回归
- `go build ./...`、`go vet ./...`、`go test ./internal/...`：全部通过（含 `internal/api`、`internal/nginx`、`internal/ngssl`、`internal/plugins` 等）。
- `tsc --noEmit`（`npm run typecheck`）、`npm run build:web`：通过。
- `node scripts/verify-nginx.mjs`：PASS 24 / FAIL 0（未影响现有 nginx 插件）。

---

## 5. 截图清单（`docs/screenshots/nginx-ssl/`）

| 文件 | 内容 |
| --- | --- |
| `01-overview.png` | SSL 证书面板概览：汇总卡片、certbot 状态（已安装 certbot 1.21.0 + timer）、测试站点无 SSL 状态 |
| `02-issued.png` | 自签签发后：有效徽章、剩余天数、自签证书类型、证书路径 |
| `03-force-https.png` | 开启强制 HTTPS 开关：开关 checked、强制 HTTPS 徽章、toast |
| `04-upload-custom.png` | 上传 10 天自定义证书后：自定义上传类型、即将到期（剩余 9 天）、到期提醒横幅 |
| `05-cert-detail.png` | 证书详情对话框：主题/颁发者/序列号/有效期/剩余天数/SAN/域名/路径/SHA-256 指纹/PEM 摘要 |
| `06-expiring-warning.png` | 到期提醒横幅（1 个将在 30 天内到期）与预警站点卡片 |
| `07-remove-confirm.png` | 移除 SSL 配置确认框（含删除证书文件目录勾选） |
| `08-mobile.png` | 窄屏 390×844 自适应布局（无横向溢出） |
| `report.json` | UI 验证结果明细 |

---

## 6. 已知限制

- **Let's Encrypt（webroot）真实签发/续期**需要公网可解析域名且目标主机 80 端口可从公网访问；本机/内网环境无法通过 ACME HTTP-01 校验，自动化测试仅验证错误提示、校验拦截与未安装提示，不发起真实 ACME 请求。`dns-manual` 未实现。
- **非 80 端口的强制 HTTPS** 依赖 `error_page 497 =301`（明文 HTTP 请求进入 SSL 端口时触发）；nginx 在 SSL-only 端口上无法在同一端口同时提供真正的明文 HTTP 与 HTTPS 内容服务，关闭强制 HTTPS 时使用 `error_page 497 =200 $uri` 让明文 HTTP 仍可得到 200 响应（实际响应由 SSL 上下文处理）。80 端口站点使用标准 `listen 443 ssl` + `if ($scheme != https)`。
- 上传自定义证书时若站点当前使用 Let's Encrypt 证书（`/etc/letsencrypt/live/...`），会拒绝覆盖，需先移除 SSL 配置（避免破坏 certbot 管理的目录）。
- 移除 SSL 且 `deleteFiles:true` 时仅删除 `/etc/nginx/ssl/<dir>/`；`/etc/letsencrypt` 下的 LE 证书由 certbot 管理，不会被删除。
- 汇总中「即将到期」阈值为固定 30 天。
- `POST /certbot/install` 依赖目标主机 apt 源与网络（Ubuntu 22.04 提供 certbot 1.21）；安装失败会返回 apt 输出详情。
- 本机测试期间通过 `POST /certbot/install` 安装了 certbot 1.21.0（保留在系统中，`certbot.timer` 已按测试恢复为 disabled/inactive）。
