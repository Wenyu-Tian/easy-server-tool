# SERVER-SHIELD 并行开发契约（宿主机即服务器 · 安全防护中心）

目标：NEBULA Console **server 端**安装到 Linux 主机后，**把宿主机本身当作一台可管理的服务器**（无需先添加 SSH 主机），内置一个仿「服务器安全卫士」的内置 native 插件 `server-shield`，覆盖 10 个页签：系统防火墙 / SSH管理 / 服务器安全 / 网站安全 / 安全检测 / 违规词检测 / PHP网站安全 / 入侵防御 / 系统加固 / 扫描感知。Windows 作为次要平台：同一抽象下能降级运行（只读/受限），Linux 优先。

## 0. 命名（所有代码必须使用）
- 插件 ID：`server-shield`；Go 包：`internal/servershield`；表前缀：`ss_`；面板组件：`ShieldPanel`（`components/panels/servershield/ShieldPanel.tsx`）；前端数据层：`lib/panels/servershield/`；验证脚本：`scripts/verify-shield.mjs`(3095) / `scripts/verify-shield-ui.mjs`(3431) / `scripts/verify-shield-install.mjs`(3096)；截图目录：`docs/screenshots/shield/`；临时目录 `/tmp/nebula-shield-*`；文档：`docs/GO-server-shield.md`。
- 插件元数据（`internal/servershield/builtin.go`）：
```go
ID: "server-shield", Name: "安全卫士", Version: "1.0.0",
Description: "宿主机安全防护中心：系统防火墙、SSH 管理、服务器安全评分、网站安全、安全检测、违规词检测、PHP 网站安全、入侵防御、系统加固、扫描感知。",
Author: "Nebula Console", Icon: "ShieldAlert", Color: "#f43f5e", Category: "security",
Permissions: []string{"hosts:read", "api:proxy", "notifications", "bots:admin"},
Backend: &builtin.Backend{Mode: "native"},
Contributes.Panels: []builtin.Panel{{ID: "server-shield", Title: "安全卫士", Icon: "ShieldAlert", Type: "native", Entry: "ShieldPanel",
  Order: 74, Category: "monitor", Description: "防火墙 · SSH · 安全评分 · 网站/PHP 安全 · 入侵防御 · 系统加固 · 扫描感知", FullBleed: false}},
```
- API 前缀 `/api/plugins/server-shield/api`（native handler 看到的相对路径：`/overview`、`/ssh/...`）。
- 所有写操作必须：先写审计 `a.audit("shield-<domain>", "中文摘要", "", "", map[string]any{...})`（`deps.Audit`，nil 安全）；带 `dryRun:true` 时只预览不执行；失败回滚。绝不在日志/响应中回显密码、私钥、TOTP secret 明文（secret 存 `enc:v1:` 加密）。

## 1. 宿主执行抽象（S01 提供，所有人使用）
宿主机命令通过接口执行，测试注入 FakeRunner（绝不真改宿主）：
```go
package servershield
type Runner interface {
    Run(ctx context.Context, name string, args ...string) (stdout, stderr string, exitCode int, err error)
    RunShell(ctx context.Context, script string, timeout time.Duration) (stdout, stderr string, exitCode int, err error) // sh -c / cmd /C
    GOOS() string
}
```
- 默认实现 `localRunner`（Linux/macOS 用 `exec.CommandContext` 参数数组；非 root 时写操作自动前缀 `sudo -n`；Windows 用 `cmd /C` 或 PowerShell，返回「当前宿主为 Windows，仅支持部分只读检测」）。
- 测试/演示通过环境变量 `NEBULA_SHIELD_FAKE=1` + `NEBULA_SHIELD_ROOT=<dir>` 启用 **文件根重定向**（读 `/etc/ssh/sshd_config`、`/var/log/auth.log` 等路径映射到 `<root>/etc/...`）与 FakeRunner 输出（fixtures 在 `scripts/fixtures/shield/`）。
- 便捷函数（S01 `hostfs.go`）：
```go
func (a *App) hostPath(p string) string   // 真实根或 NEBULA_SHIELD_ROOT 前缀
func (a *App) readHostFile(p string) ([]byte, error)
func (a *App) writeHostFileAtomic(p string, data []byte, perm os.FileMode) error // 备份到 <DataDir>/shield/backups/<ts>/... 并返回备份路径
func (a *App) run(ctx context.Context, name string, args ...string) CmdResult   // 自动 sudo -n
type CmdResult struct { Stdout, Stderr string; ExitCode int; Err string }
func (a *App) shell(ctx context.Context, script string, timeout time.Duration) CmdResult
func (a *App) isRoot() bool
func (a *App) osInfo() OsInfo // {GOOS, Distro, Kernel, Hostname, IPs, Timezone, CanSudo, IsRoot}
func (a *App) backupFile(ctx context.Context, path string) (backupID string, err error)
func (a *App) listBackups(prefix string) []BackupInfo
func (a *App) restoreBackup(ctx context.Context, backupID string) error
```
- App 结构（`app.go`，S01）：
```go
type App struct {
    deps builtin.Deps
    db   builtin.DBHandle
    mu   sync.Mutex
    runner Runner
    root   string          // "" = 真实根
    ctx    context.Context
    cancel context.CancelFunc
    schemaGen uint64
    cacheMu sync.Mutex
    cache map[string]cacheEntry
}
func NewApp(deps builtin.Deps) *App
func (a *App) Start(ctx context.Context) error
func (a *App) Stop(ctx context.Context) error
func (a *App) Refresh(ctx context.Context) error
func (a *App) Health() map[string]any
func (a *App) ServeHTTP(w http.ResponseWriter, r *http.Request) // mux：registerCore/registerSSH/registerFirewall/registerHardening/registerDetect/registerWeb/registerWord/registerIntrusion/registerScan
// 辅助：writeJSON/writeErr/decodeJSON/newID/nowISO/a.event(kind, payload)/a.audit(...)
// 通用缓存：a.cached(key string, ttl time.Duration, fn func() (any, error)) (any, error)
// 事件（告警/通知）：a.event(kind string, payload map[string]any) 写 wy_events 同构的 ss_events 表并可调用 deps.Events
func (a *App) event(kind string, payload map[string]any)
```
- `builtin.go`：`init()` 注册 Definition、`RegisterNative(PluginID, func(deps builtin.Deps) http.Handler { inst = NewApp(deps); return inst })`、`RegisterLifecycle(PluginID, Lifecycle{Start,Stop,Refresh,Health})`（用包级 `instance`，mutex 保护；未初始化返回错误/503）。`internal/api/servershield_builtin.go`：`import _ "github.com/nebula-console/nebula/internal/servershield"`。

## 2. 数据库 `ss_*`（S01 `schema.go`，幂等，版本 `kv["shield.schemaVersion"]="1"`）
- `ss_settings(key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL)` — 通用 KV（JSON 值）
- `ss_alerts(id TEXT PRIMARY KEY, kind TEXT NOT NULL, severity TEXT NOT NULL, title TEXT NOT NULL, detail TEXT NOT NULL DEFAULT '', host_target TEXT NOT NULL DEFAULT 'local', source TEXT NOT NULL DEFAULT '', ref_id TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'open', created_at TEXT NOT NULL, acknowledged_at TEXT NOT NULL DEFAULT '')`
- `ss_alert_rules(id TEXT PRIMARY KEY, name TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1, threshold_json TEXT NOT NULL DEFAULT '{}', action_json TEXT NOT NULL DEFAULT '{}', updated_at TEXT NOT NULL)` — 防爆破/扫描自动封禁等阈值配置
- `ss_blocklist(id TEXT PRIMARY KEY, ip TEXT NOT NULL, reason TEXT NOT NULL DEFAULT '', source TEXT NOT NULL DEFAULT 'manual', permanent INTEGER NOT NULL DEFAULT 0, expires_at TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, released_at TEXT NOT NULL DEFAULT '')`（未解封 `released_at=''`；同 IP 活动唯一）
- `ss_scans(id TEXT PRIMARY KEY, kind TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'running', summary_json TEXT NOT NULL DEFAULT '{}', findings_json TEXT NOT NULL DEFAULT '[]', started_at TEXT NOT NULL, finished_at TEXT NOT NULL DEFAULT '')` — 安全检测/违规词/webshell 等扫描结果
- `ss_integrity(id TEXT PRIMARY KEY, path TEXT NOT NULL, sha256 TEXT NOT NULL, size INTEGER NOT NULL DEFAULT 0, mode TEXT NOT NULL DEFAULT '', mtime TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL, UNIQUE(path))` — 入侵防御文件基线
- `ss_events(id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT NOT NULL, kind TEXT NOT NULL, payload_json TEXT NOT NULL DEFAULT '{}')`
- `ss_dismissed(id TEXT PRIMARY KEY, check_id TEXT NOT NULL, created_at TEXT NOT NULL)` — 忽略的检测项
- 时间格式 `2006-01-02T15:04:05.000Z`（UTC）；ID `newID(prefix)` = prefix + `_` + 16 hex；所有 SQL 用 `?`。

## 3. API 约定
统一响应 JSON 为 camelCase；错误 `{"error":"中文"}`（400/403/404/409/500/503）。列表返回 `{items:[], total:n}`；操作类返回 `{ok:true, ...}`。可选 `?refresh=1` 跳过缓存。`POST` 体均为 JSON。

权限/安全守卫：所有 `/api/plugins/server-shield/api/*` 走宿主登录态与 CSRF（`api()` 自动带 `X-Requested-With`）。若 `a.deps.HostCreds` 存在但本插件不依赖任何远程主机。

### 3.1 总览/评分（S01：`api_overview.go`）
- `GET /overview` → 
```json
{
 "host": {"hostname":"...","distro":"Ubuntu 22.04","kernel":"Linux 5.15","arch":"amd64","ips":["1.2.3.4"],"os":"linux","isRoot":true,"canSudo":true,"timezone":"Asia/Shanghai","uptimeSec":123,"time":"..."},
 "platform": "linux|windows",
 "metrics": {"sshSuccessTotal":597,"sshFailedTotal":67183,"today":{"success":4,"failed":153},"yesterday":{"success":6,"failed":172},"last7d":{"success":597,"failed":67183},
   "blockedIpsTotal":9,"connectionsFailedTotal":1821,"blockedIpsCurrent":1,"connectionsFailedCurrent":0,"firewallEnabled":true,"fail2banActive":true},
 "lastLogins": {"ssh": {"ip":"...","time":"...","port":5542,"status":"success","user":"root"},"panel": {"ip":"...","time":"...","port":36948,"status":"success","browser":"Chrome"}},
 "security": {"score": 30, "level": "unsafe|risky|safe", "checks": [
    {"id":"ssh-port","title":"SSH 默认端口","desc":"修改 SSH 默认端口，提高服务器安全性","passed":false,"recommend":"important|recommended|optional","action":"ssh_port","fix":true},
    {"id":"password-complexity","title":"密码复杂度策略","desc":"启用密码复杂度检查，确保密码安全","passed":false,"action":"password_complexity"},
    {"id":"password-length","title":"密码长度限制","desc":"设置最低密码长度要求","passed":false,"action":"password_length"},
    {"id":"ssh-login-alert","title":"SSH 登录告警","desc":"SSH 登录时发送告警通知","passed":false,"action":"alert_ssh"},
    {"id":"ssh-root-login","title":"root 登录设置","desc":"推荐仅允许密钥登录","passed":false,"action":"ssh_root"},
    {"id":"ssh-bruteforce","title":"SSH 防爆破","desc":"防止 SSH 暴力破解攻击","passed":false,"action":"ssh_f2b"},
    {"id":"panel-login-alert","title":"面板登录告警","desc":"面板登录时发送告警通知","passed":false,"action":"alert_panel"},
    {"id":"panel-totp","title":"面板登录动态口令认证","desc":"启用 TOTP 动态口令增强安全性","passed":false,"action":"panel_totp"},
    {"id":"panel-unauth-status","title":"未登录响应状态码","desc":"设置未登录访问时的 HTTP 响应状态码","passed":false,"action":"panel_unauth_status"},
    {"id":"panel-ssl","title":"面板开启 SSL","desc":"启用 HTTPS 加密传输（设置会重启面板）","passed":false,"action":"panel_ssl"}]},
 "recentSshLogins": [{"ip":"...","time":"...","port":42704,"status":"success|failed","user":"root"}],  // 最近 5 条
 "recentPanelLogins": [{"ip":"...","time":"...","port":36948,"status":"success","user":"admin","browser":"Chrome"}], // 最近 5 条，来自宿主 auth 审计
 "protection": {"enabled": true, "configurable": true}
}
```
- 评分：10 项每项通过得分（权重合计 100：ssh-port 10、password-complexity 10、password-length 10、ssh-login-alert 10、ssh-root-login 10、ssh-bruteforce 10、panel-login-alert 10、panel-totp 10、panel-unauth-status 10、panel-ssl 10）；`level`: ≥80 safe、≥60 risky、否则 unsafe。
- 评分数据来源（尽力而为，失败降级 passed=false）：
  - ssh-port：sshd 实际端口≠22
  - password-complexity / password-length：settings `ss_settings["password_policy"]`（`{enabled,minLength:9,classes:3}`）
  - ssh-login-alert / panel-login-alert：`ss_settings["alert_events"]` 中开启 ssh_login / panel_login 且配置了通知方式（站内或 Webhook）
  - ssh-root-login：sshd `PermitRootLogin` 为 `prohibit-password` 或 `no` 且 `PasswordAuthentication no`
  - ssh-bruteforce：fail2ban sshd jail active 或 `ss_settings["ssh_block_enabled"]=true` 且有封禁记录
  - panel-totp：宿主 auth 是否启用 TOTP（读宿主 `kv["auth.totp"]` 或 settings.center.totp.enabled；读不到按未启用）
  - panel-unauth-status：settings.center 的 `unauthStatus` 非 401（或设置存在）
  - panel-ssl：宿主配置 `cookie_secure` / 反代 https 提示或 settings.center `panelSsl` 为 true
- `GET /ssh/stats` → `{successTotal, failedTotal, today:{success,failed}, yesterday:{success,failed}, last7d:{success,failed}, hourly:[{hour,success,failed}], topFailedIps:[{ip,count,lastAt}], topFailedUsers:[{user,count}]}`（来自 S02 的登录日志解析，S01 可直接调用 `a.loginStats(ctx)` — 由 S02 在 `ssh_logs.go` 实现：`func (a *App) loginStats(ctx context.Context, refresh bool) (LoginStats, error)`）。
- `GET /protection` / `PUT /protection` `{enabled:bool}` → `{ok, enabled}`（总开关 `ss_settings["protection_enabled"]`；关闭时自动响应类后台任务不执行）。

### 3.2 SSH 管理（S02 `ssh*.go` + `api_ssh.go`）
- `GET /ssh/service` → `{available,active,enabled,serviceName:"ssh|sshd",version,port,listening:[22]}`；`POST /ssh/service` `{action:"start"|"stop"|"restart"|"reload"}` → `{ok, active}`（stop 需 `confirm:true` 否则 400「停止 SSH 服务将导致无法远程连接，请确认」）。
- `GET /ssh/config` → 解析后的有效配置 + 原始文件：`{file:"/etc/ssh/sshd_config",dropIn:"/etc/ssh/sshd_config.d/99-nebula-shield.conf",values:{port:[22],permitRootLogin:"yes",passwordAuthentication:true,pubkeyAuthentication:true,maxAuthTries:6,maxSessions:10,clientAliveInterval:0,clientAliveCountMax:3,loginGraceTime:120,useDNS:false,allowUsers:[],denyUsers:[],allowGroups:[],x11Forwarding:true},raw:"..."}`。生效值优先 `sshd -T`（root 或可执行时），否则解析文件（sshd_config + Include 的 drop-in，后者覆盖前者；多值 port 合并）。
- `PUT /ssh/config` `{port?,permitRootLogin?,passwordAuthentication?,pubkeyAuthentication?,maxAuthTries?,maxSessions?,clientAliveInterval?,clientAliveCountMax?,loginGraceTime?,useDNS?,allowUsers?,denyUsers?,allowGroups?,x11Forwarding?,dryRun?}` → 校验（port 1–65535 可多个；permitRootLogin ∈ yes|no|prohibit-password|forced-commands-only；禁用密码登录时若未检测到任何可用公钥（账户 authorized_keys 非空或 root 公钥）返回 409「未检测到可用公钥，禁用密码登录可能导致无法登录」除非 `force:true`）→ 写入 drop-in（原子 + 备份）→ 校验 `sshd -t`（失败回滚并 400 返回 stderr 行）→ `reload` → 返回 `{ok, applied, diff, backupId, message}`。当 `NEBULA_SHIELD_FAKE=1` 时跳过真实 `sshd -t`/reload 但做文件读写 + diff。
- `GET /ssh/accounts` → `{accounts:[{user,uid,gid,home,shell,gecos,sudo:bool,sudoNopasswd:bool,locked:bool,passwordStatus:"P|L|NP|*",lastLogin,lastFrom,hasKeys:bool,keyCount:int,loginable:bool,note}]}`（解析 `/etc/passwd`、`/etc/group`、`sudo -n -l` 或 `/etc/sudoers(.d)`、`/etc/shadow` 可读时取锁定状态、`~/.ssh/authorized_keys`、`lastlog`/`journalctl` 最新登录；读不到字段留空不报错）。风险标记：`uid0`、`emptyPassword`、`nopasswdSudo`、`weakKey`。
- `POST /ssh/accounts` `{username,password?,generatePassword?,shell?,groups?,sudo?,addKey?}` → 201 `{account, generatedPassword?}`（仅 generatePassword 时一次性返回随机强密码；校验用户名正则 `^[a-z_][a-z0-9_-]{0,31}$`；已存在 409；`useradd -m -s`、设置密码走 stdin `chpasswd` 绝不进 argv；加入 sudo/wheel 组；写 authorized_keys 0600/0700）。Fake 模式在 root 下模拟 passwd/group/shadow 文件。
- `PATCH /ssh/accounts/{user}` `{password?,lock?,unlock?,shell?,groups?,sudo?,note?}` → `{ok, account}`；`DELETE /ssh/accounts/{user}` `{removeHome?:bool, confirm:true 必需}` → 禁止删除 root 与 UID<1000 系统账号（403/400），禁止删除当前运行用户。锁定/解锁 `usermod -L/-U` 或 `passwd -l/-u`。
- `GET /ssh/accounts/{user}/keys` → `{keys:[{id,type,bits,fingerprint,comment,line,disabled,weak}], file:"~/.ssh/authorized_keys"}`；`POST .../keys` `{key, comment?}`（校验 `ssh-keygen -l -f -` 或 Go 解析公钥格式；重复 409）；`DELETE .../keys/{id}`（按行删除并备份）；`PATCH .../keys/{id}` `{disabled:bool}`（在行首加/去 `#disabled# ` 前缀）。
- `GET /ssh/logs?status=all|success|failed&user=&ip=&q=&from=&to=&page=1&pageSize=50` → `{items:[{ts,status:"success|failed",user,ip,port,authMethod,raw}], total, page, pageSize}`（来源：`journalctl -u ssh -u sshd -o short-iso`，或 `/var/log/auth.log`、`/var/log/secure`；Fake 模式读 `$NEBULA_SHIELD_ROOT/var/log/auth.log` 或 fixtures；解析 Accepted password/publickey、Failed password、Invalid user、Connection closed by authenticating user、maximum authentication attempts exceeded、Disconnected from authenticating user；失败也带尝试用户名/IP/端口；缓存结果 15s）。
- `POST /ssh/block` `{ip, permanent?:bool, minutes?:int, reason?}` → 立即封禁：写 `ss_blocklist`（永久或过期时间）+ 调 S03 `a.firewallBlockIP(ctx, ip, permanent, minutes, reason, "ssh")`（fail2ban-client set sshd banip 或 ipset/防火墙）→ `{ok, entry}`。`POST /ssh/block/release` `{ip}` → 解封（同步 S03 `a.firewallUnblockIP`）。`GET /ssh/blocks` → `{items:[ss_blocklist 活动+历史]}`。
- `POST /ssh/kick` `{user?, ip?, pid?}` → 结束对应 sshd 会话进程（`ss -K` 可选；通过解析 `who`/`ps -eo pid,user,tty,cmd | grep sshd`，校验不能踢自己所在会话：保守只按 pid 且确认 cmd 含 sshd；需 `confirm:true`）。
- 导出：`func (a *App) loginStats(ctx context.Context, refresh bool) (LoginStats, error)`（S01 调用）。

### 3.3 系统防火墙 + 扫描感知（S03 `firewall*.go` `scandetect.go` + `api_firewall.go` `api_scan.go`）
- `GET /firewall/status` → `{backend:"ufw|firewalld|nftables|iptables|none", enabled:bool, defaultIncoming:"allow|deny|reject", defaultOutgoing:"allow|deny", active:bool, rulesCount:int, supportsWrite:bool, available:bool, note:"", ports:[{proto,port,state:"open|closed"}], dhcp:...}`
- `GET /firewall/rules` → `{rules:[{id,action:"allow|deny|limit",direction:"in|out",protocol:"tcp|udp|any",port:"22"|"80,443"|"",from:"any"|CIDR|IP,to:"",comment:"",order:int,source:"ufw|firewalld|nft|iptables",raw:""}], backend}`
- `POST /firewall/rules` `{action,protocol,port,from?,comment?,dryRun?}` → 201 `{rule, rules, message}`；校验端口格式（单个/范围 `a:b`/逗号列表 ≤ 20 项）、CIDR；安全保护：若规则是 deny 且会拒绝当前 SSH 端口（从 S02 取 sshd 端口，或 from 包含当前管理来源）→ 409「该规则可能阻断 SSH 连接」除非 `force:true`；若防火墙当前未启用，返回 `warning` 并先确保 SSH 端口 allow 规则存在。
- `DELETE /firewall/rules` `{rule}` 或 `POST /firewall/rules/delete` `{id}` → 删除；`POST /firewall/enable` `{force?:bool}` → 启用前检查 SSH 端口已放行否则 409 带 `sshPort`；`POST /firewall/disable` `{confirm:true}`。
- 端口视角：`GET /firewall/ports` → `{listening:[{proto,addr,port,process,pid,published:bool,firewallOpen:bool,risk:"high|medium|low"}], mismatches:[...]}`（`ss -ltnup` 解析 + 规则匹配；高危端口 2375/6379/3306/5432/27017/9200/11211/21/23/3389 标注 risk）。
- 规则模板：`GET /firewall/templates` → 常用放行模板列表（`http`,`https`,`ssh`, 只允许指定 IP 访问 22 等）；`POST /firewall/templates/{id}/apply`。
- 封禁接口（供 S02/S03 内部及扫描感知使用）：`func (a *App) firewallBlockIP(ctx context.Context, ip string, permanent bool, minutes int, reason, source string) error`、`func (a *App) firewallUnblockIP(ctx context.Context, ip string) error`：fail2ban（若 active 且有 sshd jail）优先 `fail2ban-client set sshd banip/unbanip`，否则 ufw insert deny / nft/ipset 自建集合（带超时）并记录 `ss_blocklist`+`ss_alerts`。
- **扫描感知**（`scandetect.go` + `api_scan.go`）：
  - `POST /scan-detect/analyze` `{dryRun?}` → 从数据源采集并检测：`$root/var/log/ufw.log`、`ufw` 日志（UFW BLOCK 行 src/dst/dpt）、iptables/nftables 日志、`journalctl -k` 含 `[UFW BLOCK]`、`ss -tan state syn-recv`、`conntrack` 可选、auth.log 中 Invalid user/扫描特征、nginx access log 中大量 404/敏感路径（读取 S05 网站列表或 `/var/log/nginx/*access.log`）；检测规则：同一 src 在窗口内访问 ≥15 个不同目标端口（端口扫描）、≥100 个被拒绝包（扫描/探测）、短时间 SYN_RECV 突增（SYN flood 疑似）、nginx 扫描特征；输出写入 `ss_scans(kind='scan-detect')`：`findings:[{type:"port_scan|syn_scan|web_scan|probe", srcIp, ports:[...], portCount, hits, firstAt, lastAt, severity:"high|medium|low", suggestBlock:bool}]`；有 findings 时写 `ss_alerts`。
  - `GET /scan-detect` → 最近一次分析结果 + 历史列表 `{lastRunAt, findings, scans:[{id,startedAt,findingsCount,status}]}`；`POST /scan-detect/block` `{ip}` → 封禁（同 firewallBlockIP）。
  - 解析函数须可单测（`ParseUFWLog`、`ParseSSListen`、`DetectPortScans`、`ParseNginxAccessLog`）。

### 3.4 系统加固 + 安全检测（S04 `hardening*.go` `detect*.go` + `api_hardening.go` `api_detect.go`）
- **系统加固**：`GET /hardening/checks` → `{items:[{id,category:"ssh|sysctl|password|perms|audit|service|mac|auto-update",title,desc,risk:"high|medium|low",current,expected,status:"passed|failed|unknown|skipped",autoFix:bool,requires:"",profile?}], summary:{passed,failed,total}}`。检查项（Linux 读取 $root 下文件/命令；Windows 返回 unknown+note）：
  - ssh：PermitRootLogin、PasswordAuthentication（有公钥时）、MaxAuthTries≤4、ClientAliveInterval>0、Port≠22（信息项）
  - sysctl：`tcp_syncookies=1`、`rp_filter`≥1、`accept_redirects=0`、`send_redirects=0`、`dmesg_restrict=1`、`kptr_restrict`≥1、`randomize_va_space=2`、`protected_hardlinks=1`、`protected_symlinks=1`、`unprivileged_bpf_disabled`
  - password：`/etc/login.defs` PASS_MIN_LEN≥8、PASS_MAX_DAYS≤90、pam_pwquality/pam_faillock 启用（检查 `/etc/pam.d/common-password`、`common-auth`）
  - perms：`/etc/shadow` ≤0640、`/etc/gshadow` ≤0640、`/etc/passwd` 0644、`/root` 0700 或 0750、`/tmp` sticky 1777、`/etc/ssh/sshd_config` 非 world-writable、无全局可写文件（采样）
  - audit：auditd active、`/etc/audit/rules.d` 有规则、journald `Storage=persistent`
  - service：telnet/ftp/rsh 未安装或未运行、无空密码账号（`/etc/shadow` 第二字段为空）、无多余 UID 0 账号
  - mac：SELinux/AppArmor 状态（nonlinux skipped）
  - auto-update：unattended-upgrades/dnf-automatic 存在
  - 数据源：读取文件 + 可选 `sysctl -n`（Fake 模式读 `$root/proc/sys/...` 或 `$root/etc/sysctl.d/*.conf`）。
  - `POST /hardening/plan` `{ids?:[]string}` → `{items:[{id,title,actions:[{type:"file|cmd",path?,content?|preview?,command?,description}],riskNote?}], combinedSysctlPreview:"...", requiresReboot:false}`（生成将写入的内容/命令，不执行）。
  - `POST /hardening/apply` `{ids:[...], dryRun?, confirm?:true}` → 备份涉及文件 → 应用到 `$root` 文件（sysctl 写 `/etc/sysctl.d/99-nebula-shield.conf`；SSH 写 drop-in 并可复用 S02 `applySSHDropIn` 思路（直接调用 S02 对外函数 `a.writeSSHDropIn(ctx, map[string]string)`，S02 必须提供：`func (a *App) writeSSHDropIn(ctx context.Context, kv map[string]string, dryRun bool) (diff string, backupID string, err error)`）；login.defs 最小改动；pam 追加片段文件；文件权限 `chmod`；audit 写 `/etc/audit/rules.d/99-nebula-shield.rules`）；非 `dryRun` 时执行 `sysctl --system`（Fake 跳过）→ 重新检查 → 返回 `{ok, applied:[...], failed:[...], backupId, results:[{id,status,message}]}`。回滚：`POST /hardening/rollback` `{backupId}` 或 `GET /hardening/backups`。注意：涉及 SSH 的项只写 drop-in 并 `sshd -t` 校验（Fake 模式不真 reload）。
- **安全检测**（扫描器 `ss_scans(kind=...)`，同步执行 ≤30s 或后台任务 + 轮询；简化：全同步）：
  - `POST /detect/run` `{types?:["exposure","weak-password","web-files","baseline","cron","malware"], dryRun?}` → `{scanId, summary:{high,medium,low,info,total,score}, findings:[{id,type,severity,title,detail,evidence,path?,fix?,dismissible}]}` 存 `ss_scans(kind='detect')`；`GET /detect/latest`、`GET /detect/scans`、`POST /detect/dismiss` `{findingId}`（写 `ss_dismissed`）、`GET /detect/ignored`、`POST /detect/undismiss`。
  - 检查内容：
    - exposure：监听 `ss -ltnup` 高危端口暴露（redis/mysql/postgres/mongo/elasticsearch/memcached/docker 2375/RDP）标注绑定地址是否 0.0.0.0/::；`ip_forward` 开启提示；Docker socket 文件存在 `/var/run/docker.sock` 权限；云元数据（仅提示，不外连）。
    - weak-password：`/etc/shadow` 空密码字段、锁定状态；root 可否密码登录；配置文件中明文数据库密码（扫描 `/var/www`、`/opt` 下 `wp-config.php` `config.php` `*.env` 的 `password=` 行，仅提示路径不显示明文密码）；SSH 密码认证开启 + 弱口令提示。**不做暴力破解**。
    - web-files：对 S05 的站点列表（或 `/var/www`、`/usr/share/nginx/html`）检查敏感文件：`.git/HEAD`、`.svn/entries`、`.env`、`wp-config.php.bak`、`phpinfo.php`、`*.sql`、`*.tar.gz`/`*.zip` 备份、目录列表（`autoindex on`）、`.htaccess` 无关等；发现即 finding（含路径与修复建议）。
    - baseline：复用 `/hardening/checks` 的 failed 项作为 findings。
    - cron：扫描 `/etc/crontab`、`/etc/cron.d/*`、`/var/spool/cron/*`、`crontab -l` 中 `curl|wget ... | sh`、base64 解码管道、`/dev/tcp/`、`nc -e` 等可疑项。
    - malware：进程列表 `ps -eo pid,user,args` 匹配已知挖矿/反弹 shell 特征（`xmrig`、`minerd`、`kdevtmpfsi`、`kinsing`、`stratum+tcp`、`bash -i >& /dev/tcp`、`nc -e`、`socat exec`、`python -c ... socket`），`/tmp` `/var/tmp` `/dev/shm` 下可执行文件（>0 字节、有 x 权限且近期修改）。不实际执行任何外部扫描器。

### 3.5 网站安全 / PHP / 违规词 / 入侵防御（S05 `websec.go` `phpsec.go` `wordfilter.go` `intrusion.go` + `api_web.go` `api_word.go` `api_intrusion.go`）
- **网站来源**：从 nginx 配置发现站点：读取 `$root/etc/nginx/conf.d/*.conf`、`$root/etc/nginx/sites-enabled/*`（解析 `server_name`、`root`/`alias`、`listen`、`ssl_certificate`、`fastcgi_pass`/php、`location`），也可读宿主 `ss_settings["sites"]` 手动添加覆盖；提供 `GET /web/sites` → `{sites:[{id,name,serverNames:[],root,configFile,hasPhp,ssl,sslCert,sslExpiresAt?,enabled,wafEnabled,wafMode:"off|observe|block",rateLimitEnabled,rateLimitRate,rateLimitBurst,ipRules:{allow:[],deny:[]},protected:bool,integrity:{baselineAt,files,changes}}]}`。
- **WAF / 限速 / IP 规则 / 防篡改**（按站点生成独立的 nginx include 片段写入 `$root/etc/nginx/conf.d/99-nebula-shield-<site>.conf` 或站点配置同目录 `shield-<site>.inc`，并在 UI 明确「需 `nginx -t` 通过并 reload」，Fake 模式只写文件 + diff，不执行 nginx）：
  - `GET /web/sites/{id}?refresh=1` → 站点详情（同上述 + 片段预览 `snippet`）；`POST /web/sites/{id}/waf` `{enabled, mode:"observe|block", rules:{sqli,xss,traversal,rce,scanner,sensitivePath,badMethod,userAgent}, dryRun?}` → 生成/更新片段（含 `map`/`if` 规则写 `$shield_block`，observe 模式只写日志 `access_log ... shield-waf.log`；block 返回 403；敏感路径 `/.git|/.env|/wp-config.php.bak|/phpinfo.php`；危险 UA `sqlmap|nikto|nmap|masscan|acunetix|dirbuster|wpscan`）；`POST /web/sites/{id}/ratelimit` `{enabled, ratePerMinute:60, burst:20, zoneKey:"ip"}` → 生成 `limit_req_zone` + `limit_req`；`POST /web/sites/{id}/ip-rules` `{allow:[], deny:[]}` → `allow/deny` 指令；以上写片段后校验（若 nginx 存在且非 Fake：写临时配置 `nginx -t -c` 测试失败则回滚 400）。
  - **防篡改**：`GET /web/sites/{id}/integrity` → `{baselineAt, files:count, changes:[{path,change:"added|modified|deleted",size,oldSha256?,newSha256?,mtime,risk:"high|medium|low"}]}`；`POST /web/sites/{id}/integrity/baseline` 建立基线（存 `ss_settings["web_baseline:"+id]` = `{path:{sha256,size,mtime}}` 或独立表 `ss_web_files(site_id,path,sha256,size,mtime,updated_at,PRIMARY KEY(site_id,path))` — 加表请在 schema 中声明，S01 预建此表）；`POST /web/sites/{id}/integrity/scan` 比对；`POST /web/sites/{id}/integrity/restore` `{path}`（仅能恢复有备份文件的：`<DataDir>/shield/webbak/...` 在 baseline 时对高风险目录可选备份 ≤2MB 文本文件）。
  - **Webshell 检测**：`POST /web/webshell/scan` `{siteId?}` → findings（php/jsp/asp/aspx/sh 文件）：规则（`eval($_POST|$_GET|$_REQUEST|$_COOKIE` 等变量函数、`assert(`、`preg_replace.*/e`、`create_function(`、`base64_decode(` + `gzinflate|gzuncompress|str_rot13`、`system|shell_exec|passthru|exec|popen|proc_open` 与 `$_` 同文件、`${\`...\`}` 混淆、超长单行/高熵串 >5000、图片文件内含 `<?php`）→ `{scanId, findings:[{path,line,severity,rule,snippet(截断 120 字),size,mtime}]}`；`POST /web/webshell/quarantine` `{path}` / `delete` `{path,confirm:true}`（备份后移入 `<DataDir>/shield/quarantine/`）。
- **PHP 网站安全**（`phpsec.go` + 路由在 `api_web.go`）：
  - `GET /php/status` → `{available,installed,version,eol:bool, fpmActive, iniFile:"/etc/php/X/fpm/php.ini", pools:[{name,user,group,listen,root?}], settings:{exposePhp,displayErrors,displayStartupErrors,allowUrlFopen,allowUrlInclude,disableFunctions:[],openBasedir,uploadMaxFilesize,postMaxSize,sessionCookieHttponly,sessionCookieSecure,sessionCookieSamesite,fileUploads}}`（解析 `php -v`、`php -i` 或 `$root/etc/php/*/fpm/php.ini` + `$root/etc/php/*/fpm/pool.d/*.conf`；Windows 可执行 php 存在则读配置，否则 available:false）。
  - `GET /php/findings` → 危险配置项清单 `[{id,title,severity,current,expected,fixable}]`（expose_php=On 中、display_errors=On 高、allow_url_include=On 高、allow_url_fopen=On 中、缺 open_basedir 中、session.cookie_httponly=Off 中、缺 disable_functions 低 等）。
  - `POST /php/fix` `{ids:[...], dryRun?}` → 写 `99-nebula-shield.ini` 到 `$root/etc/php/*/fpm/conf.d/`（`php -t` / `php-fpm -t` 校验，Fake 跳过）。
  - `POST /php/pool` `{siteId, user?, disableFunctions?:[], openBasedir?:bool, restrictUpload?:bool, dryRun?}` → 生成 FPM pool 片段（`$root/etc/php/*/fpm/pool.d/nebula-shield-<site>.conf`：独立 user/group、`php_admin_value[open_basedir]`、`php_admin_value[disable_functions]`、`php_admin_value[upload_tmp_dir]`）。
  - `GET /php/sites` / `POST /php/scan` `{siteId?}` → 危险代码扫描（复用 webshell 规则 + `$_GET/$_POST` 变量函数、`include($_` 等）→ findings。
- **违规词检测**（`wordfilter.go`）：
  - 词库：内置默认词库（`builtinWords` 若干类：涉政/色情/赌博/违禁品/暴恐 占位示例每类 5–10 个通用测试词，标注「示例词库，请按需维护」）+ 自定义词库 `ss_settings["wordfilter.words"]` = `[{word,category,enabled}]`；`GET /wordfilter/words` → `{items:[{word,category,enabled,builtin}], categories:[...]}`；`POST /wordfilter/words` `{word,category?}`；`DELETE /wordfilter/words` `{word}`；`POST /wordfilter/import` `{text:"每行一个或逗号分隔, category?}`；`POST /wordfilter/exclude` `{words:[]}`（排除词）。
  - `POST /wordfilter/scan` `{siteId?, path?, extensions?:["html","htm","js","css","txt","json","xml","md","php"], maxFileBytes?:1048576}` → 扫描站点根目录文本文件：匹配命中 `{path,line,word,category,snippet}`（snippet 截断；如命中词为敏感词仅返回位置+首尾字符掩码 `*`），存 `ss_scans(kind='wordfilter')`，`GET /wordfilter/latest`、`GET /wordfilter/report`（导出 JSON/CSV 文本 `text/csv`）。
- **入侵防御**（`intrusion.go`）：
  - `GET /intrusion/status` → `{enabled, lastScanAt, baselineAt, watchedPaths:["/etc","/usr/bin","/usr/sbin","/usr/local/bin","/root/.ssh","/var/spool/cron","/etc/cron.d"], events:[最近 50 条 {id,ts,type,severity,title,detail,evidence,handled}]}`；`POST /intrusion/scan` `{dryRun?}` 或 `POST /intrusion/run` → 执行一次巡检：关键路径文件完整性（遍历受限深度 ≤3、单目录文件数上限、跳过 >5MB；sha256 基线存 `ss_integrity`，首次生成基线；变化产生事件：新增可执行/SUID/`authorized_keys`/cron/systemd unit 变更高、普通修改中、删除中）、账号异常（UID 0 账号、空密码、新增 sudo 组用户、authorized_keys 数量变化）、SUID/SGID 扫描（`find / -perm -4000 -type f` 限系统目录或解析 `$root` mock）、进程可疑特征（同 detect malware 规则 + 父子进程 www-data/nginx/apache → `sh|bash|python|perl|nc`）、网络外联（`ss -tnp` 非 80/443 出站连接）、持久化位置检测（`ld.so.preload` 存在、`~/.bashrc` 尾部 curl|wget 管道、`/etc/rc.local` 可疑行）→ 写 `ss_events`/`ss_alerts`。`GET /intrusion/events?type=&severity=&page=`；`POST /intrusion/events/{id}/handle` `{action:"ignore|resolved"}`；`POST /intrusion/respond` `{type:"block_ip", ip}`（调 firewallBlockIP）或 `{type:"kill_process", pid, confirm:true}`（校验 pid 属于 www-data/nginx 等非关键进程且 cmd 命中可疑特征，绝不 kill PID 1/自身）；`GET /intrusion/whitelist` / `POST /intrusion/whitelist` `{path?, process?, ip?}`。
  - 入站检测间隔可在 `Start(ctx)` 中按 `ss_settings["intrusion.intervalSec"]`（默认关闭自动，可设 ≥60）后台 ticker 执行，受 `protection_enabled` 控制；`Stop` 停止。

### 3.6 告警与通用设置（S01）
- `GET /alerts?status=&severity=&page=&pageSize=` → `{items:[ss_alerts], total, counts:{open,high,medium,low}}`；`POST /alerts/{id}/ack` → `{ok}`；`POST /alerts/ack-all`；`DELETE /alerts` `{confirm:true}` 清空。
- `func (a *App) alert(ctx context.Context, kind, severity, title, detail, source, refID string)`：写 `ss_alerts`、`ss_events`、若配置了 Webhook（`ss_settings["notify_webhook"]={url,secret,events:[]}`）则异步 POST JSON（头 `X-Nebula-Signature: sha256=HMAC(secret, body)`，5s 超时，失败不计重试），并调用 `deps.Events("shield.alert", ...)`（如非 nil）。
- `GET /settings` / `PUT /settings`：通用 KV 读写（允许白名单键：`protection_enabled`,`notify_webhook`,`ssh_block_enabled`,`ssh_block_threshold`,`ssh_block_minutes`,`scan_block_enabled`,`scan_block_threshold`,`password_policy`? 保留由宿主 settings center 管理：本插件只读取宿主 settings.center 的密码策略/TOTP/未认证状态/panelSsl 作为评分依据，写回通过 `deps` 不可用则仅存本地并提示）。
- `GET /categories` → 10 个页签的元数据（id/title/icon/desc）供前端渲染。

## 4. 前端契约（S06）
- 数据层 `lib/panels/servershield/api.ts`：`SHIELD_API = "/api/plugins/server-shield/api"`，`shieldApi.*` 封装 §3 全部接口（`api<T>()` from `@/lib/api`）；类型 `lib/panels/servershield/types.ts`。可用模块级 store + `useSyncExternalStore` 或组件内 state + 轮询（简单优先；刷新按钮 + 15s 轮询 overview）。
- 组件（`components/panels/servershield/`）：`ShieldPanel.tsx`（根 `data-testid="shield-root"`，props 同 `NativePanelProps`：`pluginId,panelId,hosts?,hostId?,onNotify?,onNavigate?,onOpenHost?,onOpenPluginPanel?`；顶部 10 个页签 `shield-tab-firewall|ssh|server|web|detect|words|php|intrusion|hardening|scan`，内容区 `overflow-y-auto`；`ShieldPanel` 由 `nativePanels.tsx` 懒加载 `ShieldPanel`）。
  - `ServerTab.tsx`（服务器安全总览，参考 sec-28）：统计卡（成功/失败 + 今日/昨日/7天条）、SSH 防护开关+配置+4 指标卡、最后登录（SSH/面板）、安全评分大数字 `shield-score` + 10 个评分项卡（`shield-check-<id>` 带 `data-passed`；点击有 fix 的项跳转对应页签或打开安全配置弹窗 `shield-config-dialog`：SSH 端口 `cfg-ssh-port`+`btn-cfg-ssh-port`、密码复杂度滑块 `cfg-pw-complexity`、密码长度 `cfg-pw-length`+`btn-cfg-pw-length`、SSH 登录告警 `btn-cfg-alert-ssh`、SSH 防爆破开关 `cfg-ssh-f2b`、面板登录告警、面板 TOTP 提示、面板 SSL 提示）、SSH 最近 5 条登录记录、面板最近 5 条登录记录。
  - `SshTab.tsx`（参考 sec-25/26/27）：顶部 SSH 服务卡（开关 `ssh-service-toggle` + 状态）、统计条、子页签 `ssh-sub-basic|ssh-sub-accounts|ssh-sub-logs`；基础设置：SSH 密码登录 `ssh-opt-password-auth`、SSH 密钥登录 `ssh-opt-pubkey-auth`、SSH 端口 `ssh-opt-port` + `btn-ssh-save-port`、Root 登录设置 `ssh-opt-root-login` 下拉、Root 密码重置 `ssh-root-pw-input` + `btn-ssh-root-pw-reset`（弱密码检测提示；不显示明文）、允许的用户/最大尝试 `ssh-opt-max-auth-tries`、一键加固按钮 `btn-ssh-harden`、保存全部 `btn-ssh-save`（显示 diff 预览对话框 `ssh-diff-dialog`）、SSH 安全防护（防爆破）开关 `ssh-f2b-toggle` + 配置 `btn-ssh-f2b-config` + 日志 `btn-ssh-f2b-logs`；系统账号管理：表格 `ssh-accounts-table` 行 `ssh-account-<user>`（用户名/UID/锁定/可sudo/密钥数/最近登录/操作：改密 `btn-ssh-acct-pwd-<user>`、锁定/解锁 `btn-ssh-acct-lock-<user>`、SSH 密钥 `btn-ssh-acct-keys-<user>`（对话框列出/添加/删除/停用 key）、删除 `btn-ssh-acct-delete-<user>`）+ 新建用户 `btn-ssh-acct-new`（对话框 `ssh-acct-dialog`：用户名/密码或生成随机/加入 sudo/初始公钥）；登录日志：筛选按钮 `ssh-log-filter-all|success|failed`、搜索 `ssh-log-search`、表格 `ssh-logs-table` 行 `ssh-log-row-<idx>`（IP:端口、用户、状态、时间、操作：封禁 `btn-ssh-log-block-<ip>`、踢下线 `btn-ssh-log-kick-<pid>`）、分页。
  - `FirewallTab.tsx`：状态卡（后端/启用/默认策略）+ 启停按钮 `fw-enable-btn`/`fw-disable-btn`；规则表 `fw-rules-table`（`fw-rule-row-<idx>`，删除按钮）、添加规则表单 `fw-rule-action`/`fw-rule-proto`/`fw-rule-port`/`fw-rule-from`/`fw-rule-comment`/`btn-fw-add-rule`（安全阻断 409 时弹确认 `btn-fw-force`）；端口视角表 `fw-ports-table`；黑名单表 `fw-blocklist-table`（解封按钮 `btn-fw-unblock-<ip>`）；模板按钮 `fw-template-<id>`。
  - `WebTab.tsx`：站点列表 `web-sites-list`（`web-site-<id>`）；选中后子页签 `web-sub-waf|web-sub-ratelimit|web-sub-ip|web-sub-integrity|web-sub-webshell`：WAF 开关+模式+规则复选+保存 `btn-web-waf-save`+片段预览 `web-snippet-preview`；限速表单；IP 黑白名单；防篡改：建立基线 `btn-web-baseline`、扫描 `btn-web-integrity-scan`、变更表 `web-integrity-changes`；Webshell 扫描 `btn-web-webshell-scan` + 结果表 `web-webshell-findings`。
  - `DetectTab.tsx`：运行扫描 `btn-detect-run` + 类型复选；评分环/数字 `detect-score`；findings 分组表 `detect-finding-<id>`（严重级别徽标、证据、忽略 `btn-detect-dismiss-<id>`）；历史 `detect-scans`。
  - `WordsTab.tsx`：词库管理 `words-list`、添加输入 `word-input` + `btn-word-add`、导入 `btn-word-import`、排除词 `words-exclude`；扫描站点选择 `words-site` + `btn-words-scan`；结果 `words-findings`；导出 `btn-words-export`。
  - `PhpTab.tsx`：状态卡 `php-status`；危险配置表 `php-findings` + 修复 `btn-php-fix`；pool 表单 `php-pool-form`（站点、禁用函数、open_basedir）；站点隔离 `btn-php-pool-save`；扫描 `btn-php-scan` + 结果。
  - `IntrusionTab.tsx`：状态/开关 `intrusion-toggle`、立即巡检 `btn-intrusion-scan`、事件列表 `intrusion-events`（`intrusion-event-<id>`，封禁/结束进程/忽略/标记已处理按钮）、白名单 `intrusion-whitelist`。
  - `HardeningTab.tsx`：检查项列表 `hardening-checks`（`hardening-check-<id>` `data-status`，勾选）、生成计划 `btn-hardening-plan`→计划对话框 `hardening-plan-dialog`、应用 `btn-hardening-apply`（二次确认 `btn-hardening-confirm`）、结果 `hardening-result`、回滚 `btn-hardening-rollback`/备份列表 `hardening-backups`。
  - `ScanDetectTab.tsx`：分析按钮 `btn-scan-detect-run`、findings 表 `scan-detect-findings`（`scan-detect-finding-<idx>`，封禁 `btn-scan-detect-block-<ip>`）、历史 `scan-detect-history`。
  - 状态/错误/加载友好文案；移动端 390px 页签横向滚动、表格可横向滚动容器内滚动（页面本身不溢出）；顶部提示条「当前为 Windows 宿主，部分功能仅支持只读/不可用」当 `platform=windows`。
- 宿主集成（S06 同时改）：`components/plugins/nativePanels.tsx` 增加 `ShieldPanel` 懒加载；`components/hub/HubView.tsx` 增加 `"server-shield"` 到 `PLUGIN_PANEL_DEFAULTS`（title 安全卫士、desc 同 §0、category `monitor`、color `#f43f5e`、icon `ShieldAlert`，并在导入与 `ICON_MAP` 中加入 `ShieldAlert`；`components/layout/ConsoleShell.tsx` 的 `PLUGIN_ICONS` 加 `ShieldAlert`）；`components/CommandPalette.tsx` 图标表若有则加；`scripts/verify-hub-meta.mjs` BUILTIN_PANELS 增 `server-shield` 行并把数量文案 10→11；`internal/plugins/panelmeta/panelmeta_test.go` 增 import `_ ".../internal/servershield"` 与期望行（extension? 实际 `monitor`，order 74, icon `ShieldAlert`, color `#f43f5e`, title `安全卫士`, desc 同 §0）。

## 5. 打包 / Linux 安装（S07）
- 目标：Linux 服务器上可直接安装并自带上述全部能力（宿主机即服务器）：
  - `deploy/systemd/nebula.service` 更新：为支持宿主机安全防护写操作（读 /etc/ssh、/etc/nginx、/etc/php、/etc/sysctl.d、执行 ufw/iptables/fail2ban/nginx -t 等），新增一个「完整权限」unit 模板 `deploy/systemd/nebula-shield.service`（`User=root`，`ProtectSystem` 仅只读保护 `/usr`、`ReadWritePaths` 必要目录或 `ProtectSystem=false` 并注明；保留原 `nebula.service` 给纯远程模式）。实际上推荐新 `deploy/systemd/nebula-full.service` 名为 `nebula.service` 由安装脚本选择：安装脚本默认安装为 `nebula.service` 以 root 运行（`--unprivileged` 选项安装旧 unit）。说明文档写好安全边界。
  - `scripts/install-linux.sh`：一键安装/升级脚本（必须 root 或 sudo）：检测 systemd/架构、创建用户/目录（`/var/lib/nebula`、`/opt/nebula/bin/nebula`、`/etc/nebula/nebula.env` 含自动生成 `CONSOLE_ENCRYPTION_KEY`）、安装二进制、安装 unit、`daemon-reload`、`enable --now`、可选 `--port`、`--host`、`--no-start`、`--uninstall`；打印访问地址与首次登录密码提示（从日志/文件）；幂等。支持从本地已构建二进制 `--binary` 或从 release 下载占位。不得在未传 `--force` 时破坏已有数据。测试时支持 `--prefix <dir>` + `--dry-run`（只生成文件不调用 systemctl）用于 `verify-shield-install.mjs`。
  - `scripts/build-linux-install.sh`：构建 linux amd64/arm64 的 `.deb`（control/postinst 用 systemd enable）、`.tar.gz` 便携包（含 `install.sh`、二进制、unit、README）、（可选）`.rpm` 跳过。产出到 `dist/desktop/`：`nebula-console_<ver>_linux_<arch>.deb`（现有 deb 可能已存在，确保新 unit 被打包）、`nebula-console_<ver>_linux_<arch>.tar.gz`。`deploy/systemd/nebula.env.example` 补充 `NEBULA_SHIELD_*` 说明。
  - 注意：本机有 systemd 吗？若容器环境无 systemd，安装脚本 `--dry-run/--prefix` 测试即可。
- Windows：已有 `scripts/build-windows-desktop.sh` 与 `cmd/nebula`；只需在文档说明 Windows 宿主下 `server-shield` 为降级模式（`platform: windows`，SSH/防火墙/加固等多数显示「不支持（Windows 宿主）」、网站/PHP/日志扫描在可读取目录范围内的只读功能可用）。S01 的 `osInfo` 返回 `platform`，前端据此提示。

## 6. 验证（S07 写脚本，其他 worker 写单测）
- Go 单测（各 worker 自己包内 `*_test.go`，使用 `NEBULA_SHIELD_FAKE=1` + t.TempDir() 作为 root + FakeRunner）：解析函数表驱动（sshd_config、auth.log 各种行、ufw status/log、ss -ltnup、nginx conf、php.ini、shadow/passwd、sysctl）。`go test -race ./internal/servershield/...`。
- `scripts/verify-shield.mjs`（端口 3095 / `SHIELD_PORT`，timeout 420s，`--skip-build`，report `/tmp/shield-report.json`）：起服务（`NEBULA_AUTH_DISABLED=1`、`NEBULA_SHIELD_FAKE=1`、`NEBULA_SHIELD_ROOT=<tmp>`，预先写入 fixtures 到 tmp root：`etc/ssh/sshd_config`（含 Port 22 等）、`etc/passwd|shadow|group`、`var/log/auth.log`（含成功/失败行各若干）、`etc/nginx/conf.d/site.conf`、`www/html/index.html`（含违规词样例）、`www/html/shell.php`（含 `eval($_POST['x'])`）、`etc/php/8.1/fpm/php.ini`、`etc/sysctl.d/`、`proc/sys/...`、`var/log/ufw.log` 等；通过 API 验证：overview 评分与结构、ssh service/config 读写+diff+回滚+禁用密码无公钥 409、accounts CRUD/keys、logs 过滤分页统计、block/release、firewall status/rules CRUD/防锁死 409/ports、scan-detect analyze、hardening checks/plan/apply/dryRun/rollback、detect run/dismiss、web sites/waf/ratelimit/ip/integrity/webshell、php status/findings/fix/pool/scan、wordfilter words/scan/export、intrusion scan/events/respond、alerts/ack、settings、审计存在 `shield-*` 记录、鉴权段（另起端口 3195 开启登录：未登录 401、带 Cookie+CSRF 通过）。全部 PASS。也可用真实模式（不设 FAKE）跑只读接口冒烟（不写宿主）。
- `scripts/verify-shield-ui.mjs`（端口 3431 / `SHIELD_UI_PORT`，timeout 720s，Playwright，`--skip-build`，截图 `docs/screenshots/shield/01..NN-*.png` + `report.json`，console error 0）：以 `NEBULA_SHIELD_FAKE=1`+tmp root 启动服务，从 Hub 卡片进入（`hub-card-plugin-panel:server-shield:server-shield` 或 `nav-plugin-server-shield`），逐个页签操作并截图（服务器安全总览/安全配置弹窗、SSH 三个子页签+新建账号+差预览、防火墙添加规则/端口、网站安全各子页签、安全检测运行、违规词添加+扫描、PHP 状态+修复、入侵防御巡检、系统加固计划+应用、扫描感知分析+封禁），4 档响应式无横向溢出，刷新保持。
- `scripts/verify-shield-install.mjs`：对 `scripts/install-linux.sh --prefix <tmp> --dry-run` + 生成的 unit 文件检查（ExecStart/User/ReadWritePaths）；`build-linux-install.sh` 产物存在且 `.deb` 内含二进制+unit；`verify-all.mjs` KNOWN/ORDER 追加 `shield`(3095,420) / `shield-ui`(3431,720) / `shield-install`(3096,240)（本机已有 verify-all 追加方式）。
- 文档 `docs/GO-server-shield.md`：功能、架构（本地 Runner、fake 模式）、API 摘要、数据表、安全边界与防锁死、Linux 安装（systemd/deb/tar.gz）、Windows 降级说明、验证与截图清单、已知限制。

## 7. 工作方式
- 各 worker 在独立 worktree（`/home/ubuntu/orca/workspaces/terminal-console/shield-NN`，分支 `ubuntu/shield-NN`）工作，只改自己拥有的文件；完成后 `git commit`（`feat(shield-NN): ...`）。Go worker 在并行阶段包可能暂时无法编译（缺其他 worker 文件）：按契约签名严格编写，保证 `gofmt -l` 干净，不为了编译改写别人的文件。
- 前端 worktree 先 `ln -s /home/ubuntu/orca/workspaces/terminal-console/terminal-console/node_modules node_modules`（不提交）。
- 测试只在临时目录中运行，**绝不**真实修改本机 sshd/ufw/nginx/sysctl；真实宿主上只做只读接口检查。
- 不新增 Go/npm 依赖。
