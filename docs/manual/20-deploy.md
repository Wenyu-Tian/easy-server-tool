# 20 部署与 Linux 一键安装

## 1. Linux 服务器一键安装（含安全卫士）

`scripts/install-linux.sh` 把 NEBULA Console 安装为 systemd 服务，**默认以 root 运行并使用完整权限单元**，这样安全卫士可以读写 `/etc/ssh`、`/etc/nginx`、`/etc/sysctl.d` 等并调用 ufw/fail2ban 等命令，实现「宿主机即服务器」。

```bash
sudo scripts/install-linux.sh --binary dist/bin/nebula-linux-amd64 --port 3000
```

| 参数 | 说明 |
| --- | --- |
| `--binary PATH` | 使用本地二进制；否则尝试从 `--base-url` 下载或使用 `dist/bin/nebula-linux-<arch>` |
| `--port` / `--host` | 监听端口（默认 3000）/ 地址（默认 127.0.0.1） |
| `--data-dir` | 数据目录（默认 `/var/lib/nebula`） |
| `--unprivileged` | 安装低权限旧单元（只做远程主机管理，安全卫士宿主机写操作不可用） |
| `--no-start` | 只安装不立即启动 |
| `--force` | 覆盖已有 env 文件 |
| `--prefix DIR` `--dry-run` | 仅把文件暂存到 DIR 并打印计划动作，不调用 systemctl、不改宿主目录（用于演练/测试） |
| `--uninstall`（`--purge`） | 停止并移除服务与程序（`--purge` 同时删除数据与配置） |

安装后的目录：

| 路径 | 内容 |
| --- | --- |
| `/opt/nebula/bin/nebula` | 服务端二进制（内嵌前端与 SQLite） |
| `/etc/systemd/system/nebula.service` | systemd 单元（root 完整权限版，来自 `deploy/systemd/nebula-shield.service`） |
| `/etc/nebula/nebula.env` | 环境变量文件（自动生成 `CONSOLE_ENCRYPTION_KEY`，权限 0640） |
| `/var/lib/nebula/` | 数据目录（`nebula.db`、`logs/`、`backups/`，权限 0700） |

常用管理命令：

```bash
systemctl status nebula
sudo systemctl restart nebula
journalctl -u nebula -f
```

首次启动后管理员初始密码：`/var/lib/nebula/initial-admin-password.txt` 或 `journalctl -u nebula | grep 初始`。

### 与低权限单元的区别

| | `nebula.service`（安装脚本默认，= `nebula-shield.service`） | `deploy/systemd/nebula.service`（低权限） |
| --- | --- | --- |
| 运行用户 | root | nebula |
| 安全卫士宿主机功能 | 全部可用（防火墙、SSH、加固、站点、入侵防御…） | 只读检测/部分不可用 |
| 文件系统保护 | `ProtectSystem=false`（需要写 `/etc` 配置） | `ProtectSystem=strict`、`ProtectHome=read-only` |
| 适合 | 把本机当作被管服务器的场景 | 只管理远程 SSH 主机的场景 |

## 2. 打包产物

```bash
scripts/build-linux-install.sh --arch amd64      # dist/desktop/nebula-console_1.0.0_linux_amd64.deb
                                                 # dist/desktop/nebula-console_1.0.0_linux_amd64.tar.gz
```

- `.deb`：`sudo dpkg -i nebula-console_1.0.0_linux_amd64.deb`，postinst 自动 `systemctl daemon-reload && systemctl enable --now nebula`。
- `.tar.gz`：包含 `nebula-console/{nebula, install.sh, nebula.service, nebula.env.example, README.txt}`，解压执行 `sudo nebula-console/install.sh`。

## 3. Docker

`Dockerfile` 多阶段构建（Node 24 构建前端 → Go 1.27 编译 → Alpine 运行，非 root 10001，`/data` 卷）。注意：容器内没有 `claude`/`codex` CLI，安全卫士也无法管理宿主机，仅适合远程主机管理与 Bots 的 shell 执行器。

```bash
docker compose up -d --build
```

## 4. 环境变量（常用）

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `PORT` / `HOST` / `DATA_DIR` | 3000 / 127.0.0.1 / `./data` | 监听与数据目录（`-port -host -data-dir` 优先） |
| `CONSOLE_ENCRYPTION_KEY` | 自动生成并存 SQLite | 凭据加密主密钥（64 位十六进制或 base64）；丢失后已存密码无法解密 |
| `NEBULA_AUTH_PASSWORD` | 空 | 指定初始管理员密码；不设则首次随机生成 |
| `NEBULA_AUTH_DISABLED=1` | 关 | 关闭登录鉴权（仅测试） |
| `CONSOLE_AUTH_USER` | admin | 管理员用户名 |
| `SSH_HOST_KEY_POLICY` | accept-new | SSH 主机密钥策略：accept-new / strict / off |
| `SSH_KEEPALIVE_INTERVAL_MS` 等 | 见 `.env.example` | 终端心跳保活参数 |
| `LOG_LEVEL` / `LOG_FORMAT` / `LOG_HTTP` | info / json / on | 日志；桌面端默认 `LOG_HTTP=off` |
| `BACKUP_*` | - | 自动备份策略 |
| `NEBULA_SHIELD_FAKE=1`、`NEBULA_SHIELD_ROOT` | - | 安全卫士假模式（仅测试，重定向到临时根目录） |
| `NEBULA_PLUGIN_ALLOW_PRIVATE_URL=1` | - | 允许插件从内网 URL 安装（默认禁止 SSRF） |

完整列表见 `.env.example` 与 [GO-server-shield.md](../GO-server-shield.md)。

## 5. HTTPS 反向代理

控制台默认只监听 127.0.0.1。对外访问请用 Nginx/Caddy 反代并配置 HTTPS（WebSocket 需要 `Upgrade`/`Connection` 头，SSE 需要关闭缓冲），同时建议开启登录鉴权 + TOTP + 授权 IP。示例配置见 [DEPLOYMENT.md](../DEPLOYMENT.md) §Nginx 反向代理。

## 6. 数据、备份与恢复

- 全部数据在 `<DATA_DIR>/nebula.db`（WAL 模式，伴随 `-wal`、`-shm`）。
- 控制台内「系统设置 → 备份还原」或仪表盘「数据备份」卡片可创建/下载/上传/恢复备份（`VACUUM INTO` 在线备份，恢复前自动 pre-restore 快照）。
- 备份文件包含凭据密文与自动生成的主密钥，请妥善保管并控制访问权限。

## 7. 升级

- 重新执行 `sudo scripts/install-linux.sh --binary <新二进制>`（保留 `nebula.env` 与数据，旧二进制备份为 `.bak`）。
- 或下载新版 deb 执行 `sudo dpkg -i`。
- 数据库结构由程序启动时自动迁移（幂等）。

## 8. 自动化验证

```bash
node scripts/verify-all.mjs --list          # 查看全部验证模块（含 shield / shield-ui / shield-install / settings-center-ui / wenyu*）
node scripts/verify-shield.mjs              # 安全卫士后端 75 项
node scripts/verify-shield-ui.mjs           # 安全卫士真实浏览器 31 项 + 26 张截图
node scripts/verify-shield-install.mjs      # Linux 安装脚本 dry-run + deb/tar.gz 构建校验
node scripts/verify-settings-center-ui.mjs  # 系统设置中心 26 项 + 23 张截图
node scripts/verify-wenyu.mjs               # Bots 后端
node scripts/verify-wenyu-ui.mjs            # Bots 浏览器
```
