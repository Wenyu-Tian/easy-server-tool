# fake/ — 安全卫士假模式命令输出夹具（FakeRunner）

`server-shield` 在 `NEBULA_SHIELD_FAKE=1` 时使用 S01 的 `FakeRunner`，绝不执行真实宿主命令。
按 S01 `internal/servershield/runner.go` 约定，命令 `name arg1 arg2...` 的输出从
`$NEBULA_SHIELD_ROOT/fake/<binary>_<sanitized(arg1)>.out` 读取（不带首参数时回落到
`<binary>.out`）；sanitized 仅保留 `[a-zA-Z0-9_.-]`，其余字符替换为 `_`。

**注意（契约尚未最终冻结）**：S01 的 `FakeKey` 命名在合入后可能调整（例如带服务名或完整参数），
`verify-shield.mjs` / `verify-shield-ui.mjs` 只依赖本目录的文件型数据源（`root/etc/**`、`root/var/log/**`、
`root/www/**`、`root/proc/**`），对命令输出做宽松断言；合并后由协调者按最终 FakeRunner 调整本目录。

已提供的夹具：
- `sshd_-T.out`：`sshd -T`（Port 22 / PermitRootLogin yes / PasswordAuthentication yes / MaxAuthTries 6 / ClientAliveInterval 0 / UseDNS no / X11Forwarding yes）
- `sshd.out`：`sshd`（无参数时的回落）
- `ufw_status.out`：`ufw status verbose`（active，default deny incoming）
- `ufw.out`：`ufw`
- `fail2ban-client_status.out`：`fail2ban-client status sshd`
- `systemctl_is-active.out`：`systemctl is-active <svc>` → `active`
- `systemctl_is-enabled.out`：`systemctl is-enabled <svc>` → `enabled`
- `systemctl.out`：其他 systemctl 子命令（空成功）
- `ss_-ltnup.out` / `ss_-ltnH.out` / `ss_-ltn.out` / `ss_-tan.out` / `ss.out`：监听端口（0.0.0.0:22, 443, 80, 3306, 6379, 2375 等；含风险端口用于暴露检测）
- `ps_-eo.out` / `ps.out`：进程列表（含 nginx/www-data、php-fpm、sshd；无恶意进程）
- `nginx_-v.out` / `nginx.out`：nginx 版本
- `php_-v.out` / `php.out`：PHP 8.1 版本
- `ip_-br.out` / `ip_-4.out` / `ip_addr.out` / `ip.out`：本机地址
- `uname_-r.out` / `uname_-a.out` / `uname.out`、`hostname.out`、`os-release.out`
- `last_-i.out` / `last.out`、`lastlog.out`、`who.out`
- `crontab_-l.out`：root crontab（正常任务）
- `journalctl_-u.out` / `journalctl.out`：空（登录日志使用 `root/var/log/auth.log`）
- `getenforce.out`（Disabled）、`aa-status___enabled.out`（`aa-status --enabled`）、`aa-status.out`
- `getent_passwd.out` / `getent_group.out`：与 `root/etc/passwd` / `root/etc/group` 一致的输出
- `auditctl_-s.out`：auditd 启用状态
- `netstat_-tulnp.out`：与 ss 一致
- `sudo_-n.out`：`sudo -n -l`（空/失败由缺少文件表达）
