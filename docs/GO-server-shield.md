# NEBULA Console — 内置「安全卫士」插件（server-shield）与 Linux 宿主机部署

> 目标：NEBULA Console **server 端**安装到 Linux 主机后，**把宿主机本身当作一台可管理的服务器**（无需先添加 SSH 主机），内置 native 插件 `server-shield`（安全卫士），提供仿「服务器安全卫士」的 10 个页签：系统防火墙 / SSH 管理 / 服务器安全 / 网站安全 / 安全检测 / 违规词检测 / PHP 网站安全 / 入侵防御 / 系统加固 / 扫描感知。
>
> 契约与设计：`docs/designs/server-shield/CONTRACT.md`；前端验证脚本：`scripts/verify-shield-ui.mjs`；后端验证脚本：`scripts/verify-shield.mjs`；安装/打包验证：`scripts/verify-shield-install.mjs`。

---

## 1. 功能总览（10 个页签）

| # | 页签 | 前端 testid 前缀 | 核心能力 | 后端 API 前缀 |
| --- | --- | --- | --- | --- |
| 1 | 系统防火墙 | `fw-*` | ufw/firewalld/nftables/iptables 状态与规则 CRUD、端口视角（监听与放行不匹配/高危端口）、规则模板、封禁黑名单、启停；**防锁死**：拒绝当前 SSH 端口时 409 需二次确认 | `/firewall/*` |
| 2 | SSH 管理 | `ssh-*` | SSH 服务启停/重启；基础设置（密码/密钥登录、端口、Root 登录、MaxAuthTries 等）写 drop-in + `sshd -t` 校验 + diff 预览 + 备份回滚；系统账号 CRUD（密码、锁定/解锁、shell、sudo、备注）；`authorized_keys` 管理（增删/停用）；登录日志筛选/搜索/分页；IP 封禁/解封；踢下线 | `/ssh/*` |
| 3 | 服务器安全 | `shield-*` | 登录统计（成功/失败、今日/昨日/7 天）、SSH 防护开关与指标、最后登录（SSH/面板）、**安全评分**（10 项权重合计 100，`safe≥80 / risky≥60 / unsafe`）、安全配置弹窗 | `/overview`、`/ssh/stats`、`/protection` |
| 4 | 网站安全 | `web-*` | 从 nginx 配置发现站点；WAF 片段（observe/block，SQLi/XSS/穿越/RCE/扫描器/敏感路径/危险 UA/危险方法）；限速；IP 黑白名单；**防篡改**（baseline/scan/restore）；**Webshell 扫描**（eval/assert/base64 混淆/命令函数等）与隔离/删除 | `/web/*` |
| 5 | 安全检测 | `detect-*` | 综合扫描：暴露面、弱口令/明文配置（不回显密码）、敏感文件（`.env` `.git` `*.sql` 备份等）、基线不合规、可疑 cron、恶意进程特征与临时目录可执行文件；忽略/取消忽略 | `/detect/*` |
| 6 | 违规词检测 | `words-*` | 内置示例词库 + 自定义词库 + 排除词；站点文本扫描（命中位置 + 掩码片段）；最新结果与 CSV 导出 | `/wordfilter/*` |
| 7 | PHP 网站安全 | `php-*` | PHP 版本/FPM/php.ini/pool 状态；危险配置清单（expose_php/display_errors/allow_url_include/allow_url_fopen/open_basedir/httponly/disable_functions）；一键修复写 `conf.d/99-nebula-shield.ini`；站点隔离 pool 片段；危险代码扫描 | `/php/*` |
| 8 | 入侵防御 | `intrusion-*` | 关键路径文件完整性基线（`/etc`、`/root/.ssh`、`/usr/bin`、cron 等）；账号异常（UID 0/空密码/新增 sudo 组）；SUID/SGID；可疑进程与外联；持久化位置；事件列表与处理；响应（封禁 IP / 结束进程需 confirm 且绝不 kill PID 1）；白名单 | `/intrusion/*` |
| 9 | 系统加固 | `hardening-*` | ssh/sysctl/password/perms/audit/service/mac/auto-update 检查项；生成计划（预览将写入内容）；批量应用（写前备份、sysctl 写 `/etc/sysctl.d/99-nebula-shield.conf`、SSH 写 drop-in、audit 规则、PAM 片段、chmod）；回滚与备份列表 | `/hardening/*` |
| 10 | 扫描感知 | `scan-detect-*` | 解析 `ufw.log`/iptables/nft/`ss`/auth.log/nginx access log，识别端口扫描（≥15 端口）、扫描探测（≥100 拒绝包）、SYN flood 疑似、Web 扫描特征；发现即告警；一键封禁；历史记录 | `/scan-detect/*` |

公共：告警 `/alerts`（ack / ack-all / 清空）、通用设置 `/settings`、页签元数据 `/categories`。

---

## 2. 架构

### 2.1 组件

```
┌──────────────────────────── 浏览器（Vite/React SPA）───────────────────────────┐
│  Hub 卡片 hub-card-plugin-panel:server-shield:server-shield                      │
│  ShieldPanel（components/panels/servershield/ShieldPanel.tsx，data-testid=shield-root）│
│  10 个页签组件 + lib/panels/servershield/{api.ts,types.ts}                       │
└───────────────────────────────────┬─────────────────────────────────────────────┘
                                    │ /api/plugins/server-shield/api/*
┌───────────────────────────────────▼─────────────────────────────────────────────┐
│  internal/servershield（内置 native 插件，builtin.Mode=native）                   │
│   app.go / schema.go / hostfs.go / runner.go / cache.go                          │
│   api_overview.go · ssh*.go · firewall*.go · scandetect.go · hardening*.go        │
│   detect*.go · websec.go · phpsec.go · wordfilter.go · intrusion.go · alerts.go   │
│                                                                                  │
│   ┌──────────────┐   ┌─────────────────────────────┐   ┌──────────────────────┐ │
│   │ hostfs       │──▶│ 文件根重定向 NEBULA_SHIELD_ROOT │   │ 数据: nebula.db ss_* │ │
│   │ hostPath/    │   │ (FAKE=1 时 <root>/etc/...)    │   │      + <DataDir>/    │ │
│   │ readHostFile │   └─────────────────────────────┘   │        shield/       │ │
│   │ writeAtomic  │                                     └──────────────────────┘ │
│   └──────┬───────┘                                                               │
│          │ run()/shell()                                                         │
│   ┌──────▼───────────────────────────────────────────────────────────────────┐  │
│   │ Runner 接口（S01）：Run(ctx,name,args...) / RunShell(ctx,script,timeout)  │  │
│   │  ├─ localRunner：Linux/macOS 直接 exec（非 root 自动前缀 sudo -n）；Windows cmd/PowerShell │
│   │  └─ FakeRunner ：NEBULA_SHIELD_FAKE=1，读 $ROOT/fake/<bin>_<arg1>.out，绝不执行真实命令 │
│   └───────────────────────────────────────────────────────────────────────────┘  │
└──────────────────────────────────────────────────────────────────────────────────┘
```

### 2.2 宿主机执行抽象（Runner）

- 所有宿主命令经 `Runner.Run` / `Runner.RunShell` 执行，测试/演示通过环境变量切换 `FakeRunner`，**绝不真实修改宿主**。
- 文件读取统一走 `a.hostPath(p)` / `a.readHostFile(p)` / `a.writeHostFileAtomic(p, data, perm)`：
  - 真实模式：直接访问 `/etc/...`、`/var/log/...` 等；
  - 假模式（`NEBULA_SHIELD_FAKE=1` + `NEBULA_SHIELD_ROOT=<dir>`）：映射为 `<dir>/etc/...`、`<dir>/var/log/...` 等，且命令不会真正执行。
- `writeHostFileAtomic` 写前自动备份到 `<DataDir>/shield/backups/<ts>/…` 并返回备份路径/ID，失败可回滚（`restoreBackup`）。
- 假模式命令输出夹具位于 `scripts/fixtures/shield/root/fake/`（`<binary>_<sanitized first arg>.out`，详见该目录 `README.md`）；文件型数据源（`etc/`、`var/log/`、`www/`、`proc/`）位于 `scripts/fixtures/shield/root/`。
- 便捷函数：`a.run(ctx,name,args...) CmdResult`、`a.shell(ctx,script,timeout)`、`a.isRoot()`、`a.osInfo()`、`a.backupFile(ctx,path)`、`a.listBackups(prefix)`、`a.restoreBackup(ctx,id)`；缓存 `a.cached(key, ttl, fn)`（overview 15s、登录日志 15s 等）。

### 2.3 数据表（`ss_*`，全部位于 `nebula.db`，幂等建表，`kv["shield.schemaVersion"]="1"`）

| 表 | 用途 |
| --- | --- |
| `ss_settings(key, value, updated_at)` | 通用 KV JSON（`protection_enabled`、`ssh_block_*`、`scan_block_*`、`password_policy`、`wordfilter.words`、`web_baseline:<site>`、`notify_webhook` 等） |
| `ss_alerts(id, kind, severity, title, detail, host_target, source, ref_id, status, created_at, acknowledged_at)` | 告警（封禁/扫描/登录告警/入侵事件），`status=open|acknowledged` |
| `ss_alert_rules(id, name, enabled, threshold_json, action_json, updated_at)` | 防爆破/扫描自动封禁阈值规则 |
| `ss_blocklist(id, ip, reason, source, permanent, expires_at, created_at, released_at)` | IP 封禁记录（活动：`released_at=''`；同 IP 活动唯一） |
| `ss_scans(id, kind, status, summary_json, findings_json, started_at, finished_at)` | 扫描结果（`detect` / `wordfilter` / `webshell` / `php` / `scan-detect` 等） |
| `ss_integrity(id, path, sha256, size, mode, mtime, updated_at)` | 入侵防御文件完整性基线（UNIQUE path） |
| `ss_events(id, ts, kind, payload_json)` | 事件流（供通知/审计） |
| `ss_dismissed(id, check_id, created_at)` | 忽略的检测项 |
| `ss_web_files(site_id, path, sha256, size, mtime, updated_at)` | 网站防篡改文件基线（PRIMARY KEY(site_id,path)，schema 预建） |

时间格式统一 `2006-01-02T15:04:05.000Z`（UTC）；ID 为 `<prefix>_<16 hex>`。
文件备份/隔离位于 `<DataDir>/shield/backups/`、`<DataDir>/shield/webbak/`、`<DataDir>/shield/quarantine/`（均在数据目录内，不新增顶层文件）。

### 2.4 告警与事件

- `a.alert(ctx, kind, severity, title, detail, source, refID)`：写 `ss_alerts` + `ss_events`，按配置异步 POST Webhook（`X-Nebula-Signature: sha256=HMAC(secret, body)`，5s 超时，不重试），并调用 `deps.Events("shield.alert", …)`。
- 有发现的扫描（`scan-detect`、`intrusion`、封禁）自动产生告警；可在 `/alerts` 确认。
- 保护总开关 `ss_settings["protection_enabled"]`（`GET/PUT /protection`）：关闭后自动响应类后台任务（自动封禁、定时巡检）不执行，手动操作仍可用。
- 所有写操作先写审计 `a.audit("shield-<domain>", "中文摘要", "", "", map[string]any{...})`（`deps.Audit`），在宿主 `/api/audit?type=shield-*` 可查。

---

## 3. API 摘要（`/api/plugins/server-shield/api`）

统一响应 camelCase；错误 `{"error":"中文"}`（400/403/404/409/500/503）；列表 `{items,total}`；操作 `{ok:true,...}`；写接口支持 `dryRun:true` 仅预览。完整字段见 `docs/designs/server-shield/CONTRACT.md` §3。

| 域 | 方法与路径 | 说明 |
| --- | --- | --- |
| 总览 | `GET /overview`、`GET /categories`、`GET /settings`、`PUT /settings`、`GET/PUT /protection` | 评分（10 项）、统计、最近登录、保护开关 |
| 统计 | `GET /ssh/stats` | 成功/失败总数、今日/昨日/7 天、按小时、Top 失败 IP/用户 |
| SSH 服务/配置 | `GET/POST /ssh/service`、`GET/PUT /ssh/config` | 服务启停（stop 需 `confirm:true`）；配置读写（写 drop-in + diff + `sshd -t` + reload；禁用密码且无公钥 → 409，`force:true` 覆盖） |
| SSH 账号 | `GET/POST /ssh/accounts`、`PATCH/DELETE /ssh/accounts/{user}`、`GET/POST /ssh/accounts/{user}/keys`、`DELETE/PATCH /ssh/accounts/{user}/keys/{id}` | 创建（可生成随机密码，一次性返回）/改密/锁定/删除（禁止 root 与系统账号，`confirm:true`）；密钥增删/停用 |
| SSH 日志/封禁 | `GET /ssh/logs`、`POST /ssh/block`、`POST /ssh/block/release`、`GET /ssh/blocks`、`POST /ssh/kick` | 过滤/搜索/分页；封禁/解封；踢会话（需 `confirm:true`） |
| 防火墙 | `GET /firewall/status`、`GET/POST/DELETE /firewall/rules`、`POST /firewall/rules/delete`、`POST /firewall/enable`、`POST /firewall/disable`、`GET /firewall/ports`、`GET /firewall/templates`、`POST /firewall/templates/{id}/apply` | 规则校验（端口/≤20 项/CIDR）；拒绝 SSH 端口 409；启用前检查 SSH 放行 |
| 扫描感知 | `POST /scan-detect/analyze`、`GET /scan-detect`、`POST /scan-detect/block` | 分析并封禁 |
| 系统加固 | `GET /hardening/checks`、`POST /hardening/plan`、`POST /hardening/apply`、`POST /hardening/rollback`、`GET /hardening/backups` | 检查/计划/应用（`confirm:true`）/回滚 |
| 安全检测 | `POST /detect/run`、`GET /detect/latest`、`GET /detect/scans`、`POST /detect/dismiss`、`GET /detect/ignored`、`POST /detect/undismiss` | exposure/weak-password/web-files/baseline/cron/malware |
| 网站安全 | `GET /web/sites`、`GET /web/sites/{id}`、`POST /web/sites/{id}/waf|ratelimit|ip-rules`、`GET /web/sites/{id}/integrity`、`POST .../integrity/baseline|scan|restore`、`POST /web/webshell/scan`、`POST /web/webshell/quarantine|delete` | 站点发现、WAF/限速/IP 规则片段、防篡改、Webshell |
| PHP | `GET /php/status`、`GET /php/findings`、`POST /php/fix`、`POST /php/pool`、`GET /php/sites`、`POST /php/scan` | 状态、危险配置、修复、pool 隔离、代码扫描 |
| 违规词 | `GET/POST/DELETE /wordfilter/words`、`POST /wordfilter/import|exclude|scan`、`GET /wordfilter/latest`、`GET /wordfilter/report` | 词库、扫描、CSV/JSON 导出 |
| 入侵防御 | `GET /intrusion/status`、`POST /intrusion/scan`、`GET /intrusion/events`、`POST /intrusion/events/{id}/handle`、`POST /intrusion/respond`、`GET/POST /intrusion/whitelist` | 巡检/事件/响应/白名单 |
| 告警 | `GET /alerts`、`POST /alerts/{id}/ack`、`POST /alerts/ack-all`、`DELETE /alerts` | 告警列表与确认 |

鉴权：所有 `/api/plugins/server-shield/api/*` 走宿主登录态与 CSRF（前端 `api()` 自动带 `X-Requested-With`）；未登录 401，Cookie 写操作缺 `X-Requested-With` 403。

---

## 4. 安全边界

1. **root 运行 = 高权限**：完整权限单元 `nebula-shield.service`（安装为 `/etc/systemd/system/nebula.service`）以 `User=root` 运行，可以写 `/etc/ssh/sshd_config.d`、`/etc/sysctl.d`、`/etc/nginx`、`/etc/php`、`/etc/audit/rules.d`、`/etc/pam.d`、`/etc/login.defs`、`/etc/cron.d` 等并调用 `ufw`/`iptables`/`fail2ban`/`sshd -t`/`nginx -t`/`useradd`/`chpasswd`。**面板管理员口令一旦泄露等价于宿主机 root。** 请务必：
   - 保持默认监听 `127.0.0.1`，通过 HTTPS 反向代理对外（`docs/DEPLOYMENT.md` §6）；
   - 启用登录鉴权，建议开启 TOTP 与登录告警；
   - 仅授予可信管理员，限制访问来源 IP（云安全组/反代 allow）；
   - 不使用时可用 `--unprivileged` 安装旧非 root 单元（见 §6.2），或停止服务。
2. **单元沙箱取舍**：为支持上述写操作，`nebula-shield.service` 有意设置 `ProtectSystem=false`、`ProtectHome=false`、`ProtectKernelTunables=false`、`NoNewPrivileges=false`（见 unit 内注释）；若只需开放必要路径，可按注释中的 `ProtectSystem=strict` + `ReadWritePaths=...` 方案自行收窄。旧的 `deploy/systemd/nebula.service`（`User=nebula`，`ProtectSystem=strict`）保留给纯远程模式。
3. **防锁死校验**（NEBULA 自身依赖 SSH/远程访问）：
   - 关闭密码登录且未检测到任何可用公钥 → 409「未检测到可用公钥，禁用密码登录可能导致无法登录」，除非 `force:true`；
   - 防火墙添加会阻断当前 SSH 端口的拒绝规则 → 409「该规则可能阻断 SSH 连接」，除非 `force:true`；启用防火墙前检查 SSH 端口已放行；
   - 停止 SSH 服务需 `confirm:true`；删除账号禁止 root 与系统账号（UID<1000）且需 `confirm:true`；
   - `POST /intrusion/respond` 的 `kill_process` 绝不 kill PID 1 或自身，需 `confirm:true`；`POST /ssh/kick` 保守只按 pid 且需 `confirm:true`。
   - 修改 SSH 配置：先写 drop-in（原子写）→ 备份 → `sshd -t` 校验，失败自动回滚并返回 400；再 reload。假模式跳过真实校验与 reload，但做文件读写与 diff。
4. **写前备份 / 回滚**：`writeHostFileAtomic` 写入前备份到 `<DataDir>/shield/backups/<ts>/`；系统加固 `apply` 返回 `backupId`，可 `POST /hardening/rollback`；Web 防篡改 baseline 可选备份高风险文本文件，`restore` 仅恢复有备份的文件；Webshell `quarantine` 先备份后移入隔离区。
5. **假模式**：`NEBULA_SHIELD_FAKE=1`（配合 `NEBULA_SHIELD_ROOT`）用于测试/演示/截图，**绝不执行真实命令、绝不触碰真实宿主路径**；生产环境不得设置。
6. **绝不回显密钥**：密码、私钥、TOTP secret、生成的一次性密码仅在创建响应中出现一次；审计/告警/日志/检测证据均不包含明文（weak-password 检测只提示路径与行号）。
7. **诚实的能力边界**：本插件无主机端常驻 Agent，无法在内核 `execve`/`setuid` 前拦截；入侵防御/检测/扫描感知为**周期巡检 + 事后检测**；不执行任何外部扫描器，不做暴力破解；云安全组不受本插件管理。
8. **Windows 宿主降级**：见 §8。

---

## 5. 数据与目录

| 路径 | 内容 |
| --- | --- |
| `/opt/nebula/bin/nebula` | 单二进制（Go + 内嵌 Web UI + SQLite），0755 |
| `/etc/systemd/system/nebula.service` | 完整权限单元（来自 `deploy/systemd/nebula-shield.service`） |
| `/etc/nebula/nebula.env` | 环境变量（0640）：`HOST`、`PORT`、`CONSOLE_ENCRYPTION_KEY`（64 位 hex）等 |
| `/var/lib/nebula` | 数据目录（0700）：`nebula.db*`、`initial-admin-password.txt`、`shield/backups/`、`shield/webbak/`、`shield/quarantine/`、`logs/` |
| `/etc/ssh/sshd_config.d/99-nebula-shield.conf` | SSH 管理写出的 drop-in（运行后由面板生成） |
| `/etc/sysctl.d/99-nebula-shield.conf` | 系统加固 sysctl 配置 |
| `/etc/audit/rules.d/99-nebula-shield.rules` | 系统加固 audit 规则（如应用） |
| `/etc/php/<ver>/fpm/conf.d/99-nebula-shield.ini`、`pool.d/nebula-shield-<site>.conf` | PHP 加固与隔离 |
| `/etc/nginx/conf.d/99-nebula-shield-<site>.conf`（或站点目录 `shield-*.inc`） | 站点 WAF/限速/IP 规则片段（需 `nginx -t && reload`） |

---

## 6. Linux 一键安装与打包

### 6.1 一键安装 `scripts/install-linux.sh`

```bash
# 从本地已构建二进制安装（推荐先 scripts/build-linux-install.sh 生成 dist/bin/nebula-linux-amd64）
sudo scripts/install-linux.sh --binary dist/bin/nebula-linux-amd64 --port 3000

# 从发布地址下载（<base-url>/[v<version>/]nebula-linux-<arch>）
sudo scripts/install-linux.sh --base-url https://example.com/nebula/releases --version 1.0.0

# 预览/暂存（不要求 root，不调用 systemctl，不触碰宿主目录）
scripts/install-linux.sh --dry-run --prefix /tmp/nebula-stage --binary dist/bin/nebula-linux-amd64 --port 3999

# 非 root 纯远程模式（安装旧 deploy/systemd/nebula.service；安全卫士只读/降级）
sudo scripts/install-linux.sh --unprivileged --binary dist/bin/nebula-linux-amd64

# 卸载（默认保留 /var/lib/nebula 与 /etc/nebula；--purge 一并删除）
sudo scripts/install-linux.sh --uninstall
sudo scripts/install-linux.sh --uninstall --purge
```

| 选项 | 说明 |
| --- | --- |
| `--binary PATH` | 本地二进制（默认自动查找 `./nebula`、`dist/bin/nebula-linux-<arch>` 等） |
| `--base-url URL` / `--version X.Y.Z` | 通过 curl/wget 下载 `nebula-linux-<arch>` |
| `--port PORT` / `--host ADDR` | 写入 `/etc/nebula/nebula.env` 的 `PORT`/`HOST`（默认 `3000`/`127.0.0.1`） |
| `--data-dir DIR` | 数据目录说明（默认 `/var/lib/nebula`；systemd 单元 ExecStart 固定 `-data-dir /var/lib/nebula`） |
| `--unprivileged` | 安装旧非 root 单元 `deploy/systemd/nebula.service` |
| `--no-start` | 仅安装并 enable，不重启服务 |
| `--force` | 重写 `nebula.env`（**保留已有 CONSOLE_ENCRYPTION_KEY**）并强制重装 |
| `--uninstall` / `--purge` | 卸载 / 卸载并删除数据与配置 |
| `--prefix DIR` / `--dry-run` | 暂存根目录（所有文件写到 `DIR/opt`、`DIR/etc`、`DIR/var/lib`），`--dry-run` 必须配合 `--prefix` |

安装器行为：
- 检测 OS（Ubuntu/Debian/RHEL/CentOS/Rocky/Alma/Fedora/Arch/Alpine）、架构（amd64/arm64）、systemd 可用性（`systemctl` + `/run/systemd/system`）。
- 非 dry-run 且 prefix=/ 时要求 root；安装 `/opt/nebula/bin/nebula`（0755，旧二进制保留 `.bak`）、`/etc/systemd/system/nebula.service`（0644）、`/etc/nebula/nebula.env`（0640；缺失时生成 64 位 hex `CONSOLE_ENCRYPTION_KEY`，已存在则保留密钥并更新 HOST/PORT）、`/var/lib/nebula`（0700）。
- `systemctl daemon-reload` → `systemctl enable nebula` → 非 `--no-start` 时 `systemctl restart nebula` → 等待 `http://HOST:PORT/api/health` 最多 15 秒 → 打印访问地址与首次登录密码位置（`/var/lib/nebula/initial-admin-password.txt` 或 `journalctl -u nebula`）。
- 幂等：重复运行不改变密钥、不产生多余备份；输出以 `[nebula-install]` 为前缀；退出码 `0` 成功 / `1` 运行失败 / `2` 参数错误。

### 6.2 `nebula-shield.service` 与 `nebula.service` 的区别

| 文件 | 安装后路径 | 运行用户 | 沙箱 | 用途 |
| --- | --- | --- | --- | --- |
| `deploy/systemd/nebula-shield.service` | 默认 `/etc/systemd/system/nebula.service` | `root` | `ProtectSystem=false` 等（有意放宽，见注释） | **完整权限**：宿主机安全防护（server-shield 写操作）可用 |
| `deploy/systemd/nebula.service` | 手动或 `--unprivileged` 安装为 `nebula.service` | `nebula` | `ProtectSystem=strict`、`ReadWritePaths=/var/lib/nebula` | 纯远程模式（SSH/SFTP 管理远端主机）；安全卫士仅只读/降级 |

两者 `ExecStart` 分别为 `/opt/nebula/bin/nebula -host ${HOST} -port ${PORT} -data-dir /var/lib/nebula`（完整权限）与 `/usr/local/bin/nebula -host 127.0.0.1 -port 3000 -data-dir /var/lib/nebula`（旧 unit）。完整权限单元附带 `EnvironmentFile=-/etc/nebula/nebula.env`、`Environment=HOST=127.0.0.1`、`Environment=PORT=3000`、`StateDirectoryMode=0700`、`Restart=on-failure`、`RestartSec=3`、`TimeoutStopSec=15`、`LimitNOFILE=65536`。静态检查：`systemd-analyze verify deploy/systemd/nebula-shield.service`（本机无对应二进制时会提示路径不存在，属预期）。

### 6.3 打包 `scripts/build-linux-install.sh`

```bash
scripts/build-linux-install.sh                      # 默认 amd64 + arm64，自动 npm run build:web
scripts/build-linux-install.sh --skip-web --arch amd64 --version 1.0.0
```

产出：
- `dist/bin/nebula-linux-<arch>`（`CGO_ENABLED=0 GOOS=linux GOARCH=<arch> go build -trimpath -ldflags "-s -w -X main.version=<ver>" ./cmd/nebula`）
- `dist/desktop/nebula-console_<ver>_linux_<arch>.tar.gz`：`nebula-console/{nebula,install.sh,nebula.service,nebula.env.example,README.txt}`（`install.sh` 为 `scripts/install-linux.sh` 副本，`nebula.service` 为 `nebula-shield.service`，可在解包目录直接 `sudo ./install.sh --binary ./nebula`）
- `dist/desktop/nebula-console_<ver>_linux_<arch>.deb`（需要 `dpkg-deb`）：`Package: nebula-console`，`/opt/nebula/bin/nebula`、`/lib/systemd/system/nebula.service`（完整权限 root 单元）、`/etc/nebula/nebula.env.example`、`/opt/nebula/install-linux.sh`；`postinst` 创建 `/var/lib/nebula`（0700）、首次生成 `nebula.env` 与主密钥并 `systemctl daemon-reload; systemctl enable --now nebula || true`；`prerm` 停止/禁用服务；`postrm` 清理（`purge` 时删除数据与配置）。

校验：`dpkg-deb -I dist/desktop/nebula-console_<ver>_linux_amd64.deb`、`dpkg-deb -c ...`、`tar -tzf ...`（`scripts/verify-shield-install.mjs` 自动完成）。

### 6.4 升级 / 卸载

- **升级**：重新下载/构建二进制后再次运行 `sudo scripts/install-linux.sh --binary <new-binary>`（或 `sudo dpkg -i nebula-console_<ver>_linux_amd64.deb`）。脚本会备份旧二进制为 `/opt/nebula/bin/nebula.bak`，**保留** `/etc/nebula/nebula.env`（含密钥）、`/var/lib/nebula`（数据库与基线）。回滚：停服后把 `.bak` 恢复为 `nebula` 并启动。
- **卸载**：
  - 脚本：`sudo scripts/install-linux.sh --uninstall`（保留数据与配置）；加 `--purge` 一并删除 `/var/lib/nebula` 与 `/etc/nebula`（**会丢失密钥与全部数据**）。
  - .deb：`sudo dpkg -r nebula-console`（保留 `/var/lib/nebula` 与 `/etc/nebula`）；`sudo dpkg -P nebula-console` 清除。
- **主密钥备份**：`CONSOLE_ENCRYPTION_KEY` 与 `nebula.db` 同等重要，丢失后已保存的主机凭据与 TOTP secret 无法解密，请单独备份 `/etc/nebula/nebula.env`。
- **首次登录**：管理员密码在 `/var/lib/nebula/initial-admin-password.txt`（0600）或 `journalctl -u nebula | grep -i '初始\|initial'`；登录后请立即修改并建议开启 TOTP。

---

## 7. 验证

| 脚本 | 端口 | 超时 | 作用 |
| --- | --- | --- | --- |
| `scripts/verify-shield.mjs` | 3095（`SHIELD_PORT`） | 420s | 后端全量：插件注册/overview/ssh/firewall/scan-detect/hardening/detect/web/php/words/intrusion/alerts/audit/auth；`--real` 时为真实宿主只读冒烟（不设 FAKE，仅 GET） |
| `scripts/verify-shield-ui.mjs` | 3431（`SHIELD_UI_PORT`） | 720s | Playwright 浏览器全流程 10 页签交互 + 截图 + 4 档响应式（1440/1024/768/390 无横向溢出）+ 刷新保持页签 + console error 0 |
| `scripts/verify-shield-install.mjs` | — | 240s | `install-linux.sh --dry-run --prefix` 校验（权限/unit/env 密钥/幂等/升级备份/`--unprivileged`/卸载）+ `build-linux-install.sh` 产物（tar.gz/deb 内容） |

```bash
node scripts/verify-shield-install.mjs          # 无需后端 plugin 代码即可运行
node scripts/verify-shield.mjs --skip-build     # 需先合并 internal/servershield
node scripts/verify-shield-ui.mjs --skip-build  # 需先构建 dist/web 与合并前端 ShieldPanel
node scripts/verify-shield.mjs --real --only=real-readonly   # 真实宿主只读冒烟（不写宿主）
node scripts/verify-all.mjs --list              # 已注册 shield / shield-install / shield-ui
```

夹具（`scripts/fixtures/shield/`）：
- `verify-lib.mjs`：后端验证公共库（构建/启动/停止/HTTP/断言/报告），由 `scripts/fixtures/wenyu/verify-lib.mjs` 适配。
- `root/`：假宿主文件系统（复制到 `/tmp/nebula-shield-root-*/root` 后作为 `NEBULA_SHIELD_ROOT`；目录说明见 `scripts/fixtures/shield/root/README.md`；日志夹具以 `*.log.fixture` 存放以规避 `.gitignore` 的 `*.log`，复制时还原为 `*.log`）：
  - `etc/ssh/sshd_config`（`Include sshd_config.d/*.conf`、`PermitRootLogin yes`、`MaxAuthTries 6`、`UseDNS no`、`X11Forwarding yes`、`LoginGraceTime 120`）、`etc/ssh/sshd_config.d/50-cloud-init.conf`（`PasswordAuthentication yes`）
  - `etc/passwd`（root + deploy(1000) / alice(1001) / bob(1002) + 系统账号）、`etc/shadow`（alice 以 `!` 锁定）、`etc/group`（sudo: deploy,alice）、`etc/sudoers` 与 `etc/sudoers.d/90-cloud-init-users`（`deploy NOPASSWD:ALL`）
  - `root/.ssh/authorized_keys` 与 `home/deploy/.ssh/authorized_keys`（测试 ed25519 公钥）
  - `var/log/auth.log`（5 成功 + 10 失败：10.9.8.7 爆破 root、198.51.100.23 Invalid user admin/test 等）、`var/log/ufw.log`（198.51.100.77 扫描 ≥15 端口）、`var/log/nginx/access.log`
  - `etc/nginx/conf.d/site.conf`（`example.test` → `/var/www/site`）、`etc/nginx/sites-enabled/default`（`_` → `/var/www/html`，含 `fastcgi_pass php8.1-fpm`）
  - `www/html/` 与 `var/www/html/`、`var/www/site/`：`index.html`（含自定义违规词「测试违规词」）、`shell.php`（`eval($_POST['x'])`）、`.env`（明文 DB_PASSWORD 测试不泄露）、`about.php`、`backup.sql`、`var/www/site/.git/HEAD`
  - `etc/php/8.1/fpm/php.ini`（expose_php=On、display_errors=On、allow_url_fopen=On、cookie_httponly=0、upload=2M/post=8M）、`etc/php/8.1/fpm/pool.d/www.conf`
  - `etc/sysctl.d/*.conf`、`proc/sys/...`（tcp_syncookies=1、ip_forward=1、randomize_va_space=0、dmesg_restrict=0 …）
  - `etc/login.defs`（PASS_MAX_DAYS 99999）、`etc/pam.d/{common-password,common-auth,sshd}`、`etc/security/pwquality.conf`
  - `etc/crontab`、`etc/cron.d/*`、`var/spool/cron/crontabs/root`、`etc/audit/auditd.conf`、`etc/systemd/journald.conf`、`etc/apt/apt.conf.d/20auto-upgrades`
  - `fake/*.out`：FakeRunner 命令输出夹具（`sshd_-T.out`、`ufw_status.out`、`fail2ban-client_status.out`、`systemctl_is-active.out`、`ss_-ltnup.out`、`ps_-eo.out`、`php_-v.out`、`nginx_-v.out`、`ip_-4.out`、`lastlog.out` 等；命名与局限见 `fake/README.md`）

> **假模式命令命名假设**：S01 的 `FakeRunner` 按 `$NEBULA_SHIELD_ROOT/fake/<binary>_<sanitized first arg>.out` 查表（当前实现见 `internal/servershield/runner.go`）。合入后如命名变化，由协调者调整 `scripts/fixtures/shield/root/fake/`；验证脚本对命令输出做宽松断言，文件型数据源断言确定性高。

### 截图清单（`docs/screenshots/shield/`，`verify-shield-ui.mjs` 生成，含 `report.json`）

| 文件 | 内容 |
| --- | --- |
| `01-hub-card.png` | 功能大全 Hub 中的「安全卫士」卡片 |
| `02-server-overview.png` | 服务器安全总览：评分 `shield-score` + 10 项 `shield-check-*` + 统计卡 |
| `03-server-config-dialog.png` | 安全配置弹窗 `shield-config-dialog` |
| `04-ssh-basic.png` | SSH 管理·基础设置 `ssh-sub-basic` |
| `05-ssh-diff-dialog.png` | SSH 配置 diff 预览 `ssh-diff-dialog` |
| `06-ssh-accounts.png` | SSH 系统账号管理 `ssh-accounts-table` |
| `07-ssh-acct-dialog.png` | 新建账号对话框 `ssh-acct-dialog` |
| `08-ssh-logs.png` | SSH 登录日志 `ssh-logs-table` 与筛选 |
| `09-firewall.png`（及 `09b-firewall-lockout-confirm.png`） | 系统防火墙规则/端口/黑名单与防锁死 409 确认 |
| `10-web-waf.png` | 网站安全·WAF 与片段预览 |
| `11-web-integrity.png` | 防篡改基线 + 变更检测 |
| `12-web-webshell.png` | Webshell 扫描结果（命中 `shell.php`） |
| `13-detect.png` | 安全检测结果与评分 |
| `14-words.png` | 违规词词库 + 扫描命中 |
| `15-php.png` | PHP 状态 / 危险配置 / 修复 |
| `16-intrusion.png` | 入侵防御巡检与事件 |
| `17-hardening-plan-dialog.png` | 系统加固计划对话框 |
| `18-hardening-applied.png` | 系统加固应用结果 |
| `19-scan-detect.png` | 扫描感知分析结果与封禁 |
| `20-alerts.png` | 告警确认（抽屉/入口或 API ack 后的界面） |
| `21-responsive-1024.png` / `22-responsive-768.png` / `23-responsive-390.png` / `24-responsive-1440.png` | 响应式 4 档（无横向溢出） |
| `25-after-reload.png` | 刷新后仍停留在安全卫士且保持当前页签 |

---

## 8. Windows 宿主降级说明

`server-shield` 面向 Linux 宿主机设计。在 Windows（`platform: windows`）上：
- 前端顶部显示提示条「当前为 Windows 宿主，部分功能仅支持只读/不可用」，依赖 systemd/ufw/sshd/fail2ban/sysctl/PAM/PHP-FPM 的页签（系统防火墙、SSH 管理写操作、系统加固、入侵防御、扫描感知的部分数据源）显示「不支持（Windows 宿主）」或 `unknown`/`unavailable`，不会崩溃；
- `/hardening/checks` 的多数项返回 `unknown` + 说明；`/ssh/service`、`/firewall/status` 返回 `available:false` 等降级字段；
- 网站安全 / PHP 安全 / 违规词检测在可读取的目录范围内（站点的 nginx/php 配置与文本文件）可执行只读扫描；写操作与 `nginx -t`/`php-fpm -t` 需宿主具备相应工具；
- 任何写操作失败时返回明确中文错误，不尝试提权。

---

## 9. 已知限制与后续

已知限制（v1.0）：
- **无主机端 Agent**：入侵防御/检测/扫描感知为周期巡检与事后检测，无法在 `execve`/`setuid` 前拦截；不覆盖非 NEBULA 会话的命令审计。
- **登录日志来源有限**：依赖 `auth.log`/`secure`/`journalctl`，日志轮转/被清空后历史仅来自插件自身；大流量主机需限幅；离线无 GeoIP，不显示 IP 归属地。
- **外部安全组不受控**：云厂商安全组/外部防火墙不由本插件管理，改 SSH 端口后需自行放行。
- **假模式命令夹具**：`FakeRunner` 的查表命名随 S01 实现可能调整；假模式不执行真实主机命令，因此真实 systemd/sshd/ufw/nginx 的集成行为需在真实主机验证。
- **默认仅回环监听**：面板无内置 TLS；HTTPS 由反向代理终止（`panel-ssl` 评分据此判定）。
- **未提供**：rpm 包（可选）、GeoIP 归属地、客户端证书认证、整机迁移/容灾。

后续（v1.1 规划）：
- 真实 systemd 环境集成测试（在 CI 容器/VM 中真实执行 `systemd-analyze verify`、sshd -t、ufw/nft 演练，仍以可回滚临时配置为主）；
- `.rpm` / `.rpm`+dnf 仓库与签名；
- 扫描感知 GeoIP 地区限制（离线库）与 ASN 统计；
- 面板 mTLS / 客户端证书认证与更细粒度 RBAC；
- 整机安全配置迁移/导出（策略包），以及 auditd 规则只读采集 `execve` 的只读命令审计增强。
