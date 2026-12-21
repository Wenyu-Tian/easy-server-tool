# scripts/fixtures/shield/root — 安全卫士假宿主文件系统夹具

`verify-shield.mjs` / `verify-shield-ui.mjs` 启动时把本目录整树复制到
`/tmp/nebula-shield-root-<random>/root`，并作为 `NEBULA_SHIELD_ROOT`（配合
`NEBULA_SHIELD_FAKE=1`）传给服务；服务对 `/etc/...`、`/var/log/...`、`/www/...`、
`/proc/...` 等宿主路径的读写全部重定向到该临时根，**绝不触碰真实宿主**。

## 约定

- 日志文件以 `*.log.fixture` 存放（仓库 `.gitignore` 忽略 `*.log`）；复制到临时根时
  `verify-lib.mjs` 的 `makeFixtureRoot()` 与 `verify-shield-ui.mjs` 会把后缀还原为 `*.log`
  （`var/log/auth.log`、`var/log/ufw.log`、`var/log/fail2ban.log`、`var/log/nginx/*.log`）。
- `root/` 下的 `root/.ssh/authorized_keys` 与 `home/deploy/.ssh/authorized_keys` 是测试
  ed25519 公钥（私钥已丢弃，非机密）；`www/html/.env`、`var/www/html/.env` 为
  虚构的测试明文配置（`SuperSecretFixturePassword123!`，仅用于验证检测不回显）。
- 测试公钥（`scripts/verify-shield.mjs` 中 `TEST_PUBKEY` / `ADDED_PUBKEY`）：
  - `ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAD0Fp8jI3FAuC1GOLU2h5zecUPX4BvdbZVjvgtafKvO shield-intruder@test`
  - `ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIJuSd/XLvuuS9JOU6kgN/vCFqqHeLDuMPb/G7LhTEbbZ shield-added@test`
  - `ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGt2l2cR1b6mjUa455HYcBmBCDH5tOb+D9kbicmkwwkB shield-fixture@test`
- `fake/` 存放 S01 `FakeRunner` 的命令输出夹具，命名说明见 `fake/README.md`。

## 关键数据

| 路径 | 要点 |
| --- | --- |
| `etc/ssh/sshd_config` + `etc/ssh/sshd_config.d/50-cloud-init.conf` | `Include`、`PermitRootLogin yes`、`PasswordAuthentication yes`、`MaxAuthTries 6`、`MaxSessions 10`、`LoginGraceTime 120`、`UseDNS no`、`X11Forwarding yes`、`Port 22`（注释） |
| `etc/passwd` / `etc/shadow` / `etc/group` / `etc/sudoers` / `etc/sudoers.d/90-cloud-init-users` | `root`(uid 0, sudo)、`deploy`(1000, sudo + NOPASSWD)、`alice`(1001, shadow `!` 锁定, sudo 组)、`bob`(1002 非 sudo)、`www-data`(33) |
| `etc/login.defs` | `PASS_MAX_DAYS 99999`、`PASS_MIN_DAYS 0`（不合规基线） |
| `etc/pam.d/*`、`etc/security/pwquality.conf` | 未启用 pwquality/faillock（不合规基线） |
| `etc/sysctl.d/99-local.conf`、`etc/sysctl.d/10-network-security.conf`、`proc/sys/**` | `tcp_syncookies=1`、`ip_forward=1`、`randomize_va_space=0`、`dmesg_restrict=0`、`kptr_restrict=0` 等 |
| `var/log/auth.log.fixture` | 5 条成功（deploy/alice/root）+ 10 条失败（10.9.8.7 爆破 root；198.51.100.23 Invalid user admin/test；maximum attempts exceeded 等） |
| `var/log/ufw.log.fixture` | 198.51.100.77 对 15+ 端口 `[UFW BLOCK]`（端口扫描）+ 1 条 `[UFW ALLOW]` |
| `var/log/nginx/access.log.fixture` | 含 sqlmap 扫描 `.git/.env/wp-config.php.bak/phpinfo.php` 的 404 行 |
| `etc/nginx/conf.d/site.conf` / `etc/nginx/sites-enabled/default` | 站点 `example.test → /var/www/site` 与默认 `_ → /var/www/html`（含 `fastcgi_pass php8.1-fpm`） |
| `www/html/*`、`var/www/html/*`、`var/www/site/*` | `index.html`（含自定义违规词「测试违规词」）、`shell.php`（`eval($_POST['x'])`）、`.env`、`about.php`、`backup.sql`；`var/www/site/about.html` |
| `etc/php/8.1/fpm/php.ini` + `pool.d/www.conf` | `expose_php=On`、`display_errors=On`、`display_startup_errors=On`、`allow_url_fopen=On`、`allow_url_include=Off`、`session.cookie_httponly=0`、`upload_max_filesize=2M`、`post_max_size=8M`、池 `www` |
| `etc/crontab`、`etc/cron.d/{backup,suspicious}`、`var/spool/cron/crontabs/root` | 正常 cron 任务（无恶意特征） |
| `etc/audit/auditd.conf`、`etc/systemd/journald.conf`、`etc/apt/apt.conf.d/20auto-upgrades`、`etc/os-release` | 基线检查辅助数据（Ubuntu 22.04） |
