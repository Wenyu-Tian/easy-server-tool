# NEBULA Console 部署指南

本文档覆盖 NEBULA Console 的生产部署方式：裸机二进制 + systemd、Docker / Docker Compose、HTTPS 反向代理、桌面端安装包、数据备份与升级、环境变量完整表与故障排查。

> 架构要点：单个 Go 二进制（`cmd/nebula`，默认内嵌 Vite 构建的静态 SPA），运行时**不需要 Node.js**；全部状态存于 `<DATA_DIR>/nebula.db`（SQLite，WAL 模式，纯 Go 驱动 `modernc.org/sqlite`，`CGO_ENABLED=0` 可交叉编译）。

---

## 1. 部署方式对比

| 方式 | 适用场景 | 入口文件 | 监听地址 |
| --- | --- | --- | --- |
| 裸机二进制（手动运行） | 本机 / 开发 / 临时验证 | `go build ./cmd/nebula` → `./nebula` | 默认 `127.0.0.1:3000` |
| 裸机二进制 + systemd | 长期运行的 Linux 服务器 / VM | `deploy/systemd/nebula.service` | `127.0.0.1:3000`（由反代对外） |
| Docker / Docker Compose | 容器化部署、隔离运行环境 | `Dockerfile`、`docker-compose.yml` | 容器内 `0.0.0.0:3000`，映射 `${NEBULA_PORT:-3000}:3000` |
| 桌面端安装包 | 单机个人使用 | `packaging/`、`scripts/build-desktop.sh` | 默认随机回环端口（见 [DESKTOP.md](DESKTOP.md)） |

> **安全默认**：`nebula` 默认只监听 `127.0.0.1`。如果直接改为 `0.0.0.0` 暴露到内网/公网，请先阅读 [SECURITY.md](SECURITY.md)，并务必配置登录鉴权与 HTTPS 反向代理。

---

## 2. 环境要求

- **构建时**：Go ≥ 1.27（`go.mod` 声明 `go 1.27`）；Node.js ≥ 20.9（推荐 22 / 24）与 npm（仅构建前端 `npm run build:web` 时需要）。
- **运行时**：无外部依赖（Linux/macOS/Windows 单二进制；SQLite 已静态内联）。
- 远端主机操作（SSH / SFTP / 软件安装 / 端口转发 / Nginx 面板）：服务所在机器需要能访问目标主机的 SSH 端口；软件安装需要目标主机具备 `apt` / `dnf` / `yum` / `apk` / `pacman` 或 npm / nvm 环境，非 root 用户需免密 `sudo -n`（否则返回明确中文错误）。
- 可选工具：`tmux`（终端右键 tmux 快捷操作）、`nginx`（内置 Nginx 插件可通过面板一键安装）、`jq`（部分验证脚本）。

---

## 3. 构建

### 3.1 本地构建二进制

```bash
# 1) 构建前端并同步到 go:embed 目录（dist/web → cmd/nebula/webui_dist + cmd/nebula-desktop/webui_dist）
npm ci
npm run build:web

# 2) 构建静态二进制（内嵌前端 + SQLite 驱动）
CGO_ENABLED=0 go build -trimpath -ldflags "-s -w -X main.version=$(node -p "require('./package.json').version")" \
  -o nebula ./cmd/nebula
```

或使用 Makefile：

```bash
make web       # npm run build:web + 同步桌面端嵌入目录
make build     # 检查 cmd/nebula/webui_dist/index.html 后构建 dist/bin/nebula-linux-amd64（带版本号）
make server    # 等价于直接 CGO_ENABLED=0 go build ./cmd/nebula
```

> 若未先构建前端（`webui_dist/index.html` 不存在），页面会返回 404/空白。`make build` 会提示先执行 `make web`；也可运行时用 `NEBULA_WEB_DIR=dist/web` 指定磁盘上的前端目录。

### 3.2 交叉编译

`CGO_ENABLED=0` 即可交叉编译，例如：

```bash
CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -trimpath -ldflags "-s -w" -o dist/bin/nebula-linux-amd64 ./cmd/nebula
CGO_ENABLED=0 GOOS=windows GOARCH=amd64 go build -trimpath -ldflags "-s -w" -o dist/bin/nebula-windows-amd64.exe ./cmd/nebula
```

三平台安装包（`.deb` / `.tar.gz` / Windows 便携 zip / macOS `.app` zip）见 `scripts/build-desktop.sh` 与 [DESKTOP.md](DESKTOP.md)。

---

## 4. 裸机部署（二进制 + systemd）

### 4.1 创建服务用户和目录

```bash
sudo useradd --system --home-dir /var/lib/nebula --shell /usr/sbin/nologin nebula
sudo install -d -m 0700 -o nebula -g nebula /var/lib/nebula
sudo install -d -m 0750 -o root -g nebula /etc/nebula

sudo install -m 0755 nebula /usr/local/bin/nebula
```

> 数据目录 `/var/lib/nebula` 必须由服务用户可写（`0700`）。数据库文件 `nebula.db*` 会以服务用户身份创建。

### 4.2 安装 systemd 单元与环境文件

```bash
sudo install -m 0644 deploy/systemd/nebula.service /etc/systemd/system/nebula.service
sudo install -m 0640 -o root -g nebula deploy/systemd/nebula.env.example /etc/nebula/nebula.env
sudo editor /etc/nebula/nebula.env        # 至少设置 CONSOLE_ENCRYPTION_KEY
```

生成主密钥并写入 `/etc/nebula/nebula.env`：

```bash
openssl rand -hex 32    # 将输出填入 CONSOLE_ENCRYPTION_KEY=
```

### 4.3 启动与检查

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now nebula
systemctl status nebula
journalctl -u nebula -f
curl -fsS http://127.0.0.1:3000/api/health
```

> **关于 `-data-dir` 与 `StateDirectory=`**：单元启用了 `StateDirectory=nebula`，systemd 会在启动前自动创建 `/var/lib/nebula`（`StateDirectoryMode=0700`）并归属 `User`/`Group`。若你手动创建目录，请保持 `-data-dir` 指向同一路径。

`deploy/systemd/nebula.service` 关键配置：

| 指令 | 值 | 说明 |
| --- | --- | --- |
| `ExecStart` | `/usr/local/bin/nebula -host 127.0.0.1 -port 3000 -data-dir /var/lib/nebula` | 命令行参数优先于环境变量 |
| `User` / `Group` | `nebula` / `nebula` | 非 root 运行 |
| `StateDirectory` | `nebula` | 自动创建并归属 `/var/lib/nebula`（`0700`） |
| `EnvironmentFile` | `-/etc/nebula/nebula.env` | `-` 前缀表示文件缺失也不报错 |
| `Restart` / `RestartSec` | `on-failure` / `3` | 异常退出自动重启 |
| `LimitNOFILE` | `65536` | 大量并发 SSH/SFTP/WebSocket 连接 |
| `NoNewPrivileges=true` | — | 禁止提权 |
| `ProtectSystem=strict` | — | 整个文件系统只读（仅 `ReadWritePaths` 例外） |
| `ProtectHome=read-only` | — | 不写用户 home |
| `ReadWritePaths=/var/lib/nebula` | — | 仅数据目录可写（SQLite、插件、日志、备份） |
| `After=network-online.target` / `WantedBy=multi-user.target` | — | 网络就绪后启动 |

> **注意**：单元启用了 `ProtectHome=read-only`，服务无法读取 `/home/*/.ssh` 下的私钥文件；但 NEBULA 的主机私钥保存在 SQLite 中（由 `POST /api/hosts` 写入并加密），因此不受影响。若未来使用本地文件路径凭据，请放在 `/var/lib/nebula` 下。
>
> 静态检查单元文件：`systemd-analyze verify deploy/systemd/nebula.service`（本机无 `/usr/local/bin/nebula` 时会提示该可执行文件不存在，属预期）。

### 4.4 修改端口 / 监听地址

- 修改 `ExecStart` 中的 `-host` / `-port` 后执行 `systemctl daemon-reload && systemctl restart nebula`。
- 不建议直接改为 `-host 0.0.0.0`；优先保持 `127.0.0.1` 并通过 Nginx/Caddy 做 TLS 终止（见 §6）。

### 4.5 桌面端安装包

桌面端（Windows `.exe` / macOS `.dmg` / Linux `.deb`）随用户身份运行，不需要 systemd。构建与安装见 [DESKTOP.md](DESKTOP.md)，CI 三平台发布见 [CI.md](CI.md) 与 `.github/workflows/desktop-release.yml`。

---

## 5. Docker / Docker Compose 部署

### 5.1 镜像结构

`Dockerfile` 为三阶段构建：

1. `web`（`node:24-alpine`）：`npm ci` → `npm run build:web` → 产出 `dist/web` 并同步到 `cmd/nebula/webui_dist` / `cmd/nebula-desktop/webui_dist`。
2. `build`（`golang:1.27`）：`go mod download` → 复制源码与前端产物 → `CGO_ENABLED=0 go build -trimpath -ldflags "-s -w -X main.version=..." -o /out/nebula ./cmd/nebula`。
3. `runtime`（`alpine:3.20`）：仅包含 `/usr/local/bin/nebula`、时区与 CA 证书（复用基础镜像自带 busybox `wget` 做健康检查），非 root 用户 `10001:10001`，`DATA_DIR=/data`、`HOST=0.0.0.0`、`PORT=3000`，`VOLUME ["/data"]`，`EXPOSE 3000`，`HEALTHCHECK` 调用 `/api/health`。

构建参数（按需覆盖）：

| Build Arg | 默认 | 说明 |
| --- | --- | --- |
| `VERSION` | `1.0.0` | 写入 `-X main.version` 与 OCI label |
| `GOPROXY` | `https://proxy.golang.org,direct` | Go 模块代理；网络受限地区可用 `https://goproxy.io,direct` 或 `https://goproxy.cn,direct` |
| `NPM_REGISTRY` | `https://registry.npmjs.org` | npm 源；构建时用 `--replace-registry-host=always` 忽略 lockfile 中记录的镜像源 |
| `NODE_IMAGE` / `GO_IMAGE` / `RUNTIME_IMAGE` | `node:24-alpine` / `golang:1.27` / `alpine:3.20` | 基础镜像（可替换为私有镜像仓库地址） |

### 5.2 构建与运行

```bash
docker build -t nebula-console:latest .

docker run -d --name nebula \
  -p 3000:3000 \
  -e CONSOLE_ENCRYPTION_KEY="$(openssl rand -hex 32)" \
  -v nebula-data:/data \
  --restart unless-stopped \
  nebula-console:latest

# 健康检查与日志
docker inspect --format '{{.State.Health.Status}}' nebula
curl -fsS http://127.0.0.1:3000/api/health
docker logs -f nebula
```

> **主机目录挂载权限**：容器内进程以 UID/GID `10001:10001` 运行。若使用绑定挂载（如 `-v /srv/nebula:/data`），请先 `sudo chown -R 10001:10001 /srv/nebula`，否则启动会报 `打开数据库失败: 初始化数据库失败: unable to open database file`。使用命名卷（`-v nebula-data:/data`）时 Docker 会自动按镜像内 `/data` 的属主初始化。
>
> **数据落盘验证**：容器内 `DATA_DIR=/data`，数据库路径为 `/data/nebula.db`（及 `-wal` / `-shm`）。实测创建主机后
> `/tmp/nebula-docker-data/nebula.db` 存在且后续重启数据仍在。

### 5.3 Docker Compose

```bash
# 生成主密钥（可写入同目录 .env，已被 .gitignore 忽略）
export CONSOLE_ENCRYPTION_KEY="$(openssl rand -hex 32)"
export NEBULA_PORT=3000

docker compose up -d --build
docker compose ps
docker compose logs -f nebula
curl -fsS http://127.0.0.1:3000/api/health
docker compose down          # 停止并删除容器（命名卷 nebula-data 保留数据）
docker compose down -v       # 连同数据卷一起删除（慎用）
```

`docker-compose.yml` 要点：

- 服务名 `nebula`，`build: .`，镜像 `nebula-console:${NEBULA_TAG:-latest}`，`restart: unless-stopped`。
- 端口映射 `${NEBULA_PORT:-3000}:3000`，数据卷 `nebula-data:/data`。
- 环境变量：`CONSOLE_ENCRYPTION_KEY`（留空时由服务首次启动自动生成并写入 SQLite `meta.encryption_key`，但仍**强烈建议**显式提供并单独备份）、`DATA_DIR=/data`、`HOST=0.0.0.0`、`PORT=3000`；注释中列出可选的 `SESSION_RECORDING`、`NEBULA_AUTH_PASSWORD`、`NEBULA_COOKIE_SECURE`、`SSH_HOST_KEY_POLICY` 等。
- `healthcheck` 同 Dockerfile；`security_opt: no-new-privileges:true`；`logging` 限制 `json-file` 单文件 10MB × 3。

### 5.4 镜像与体积

- 构建实测（2026-12-21，linux/amd64，BuildKit，冷缓存约 64s，取决于网络）：运行时镜像约 **39.6 MB**（未压缩），其中静态二进制约 19 MB。
- 镜像层顺序已优化：`go mod download` 与 `npm ci` 分别在复制源码前执行，修改业务代码可复用依赖缓存。

---

## 6. 反向代理与 HTTPS（Nginx 示例）

生产环境推荐：NEBULA 仅监听 `127.0.0.1:3000`，由 Nginx 终止 TLS 并反向代理。必须转发 WebSocket 升级头（`/ws/terminal`）以及 `X-Forwarded-Proto`（用于 Secure Cookie / HSTS 等判断）。

```nginx
# /etc/nginx/sites-available/nebula.conf
map $http_upgrade $connection_upgrade {
    default upgrade;
    ''      close;
}

server {
    listen 80;
    server_name nebula.example.com;
    return 301 https://$host$request_uri;
}

server {
    listen 443 ssl http2;
    server_name nebula.example.com;

    ssl_certificate     /etc/letsencrypt/live/nebula.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/nebula.example.com/privkey.pem;
    ssl_protocols TLSv1.2 TLSv1.3;

    # 可选：额外一层 HTTP Basic Auth（在 NEBULA 自身登录鉴权之外）
    # auth_basic "NEBULA Console";
    # auth_basic_user_file /etc/nginx/.htpasswd-nebula;

    # 文件上传 / 插件 zip 安装（服务端上限 64MB；按需调整）
    client_max_body_size 64m;

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Forwarded-Host $host;

        # WebSocket（终端 /ws/terminal）
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $connection_upgrade;
        proxy_read_timeout 3600s;
        proxy_send_timeout 3600s;
        proxy_buffering off;
    }
}
```

```bash
sudo ln -s /etc/nginx/sites-available/nebula.conf /etc/nginx/sites-enabled/
sudo nginx -t && sudo systemctl reload nginx
```

要点：

- `proxy_http_version 1.1` + `Upgrade`/`Connection` 头：否则终端 WebSocket 握手失败（400/502）。
- `proxy_read_timeout` 足够大（建议 ≥ 1h）：长连接终端不能被反代提前断开。
- `X-Forwarded-Proto $scheme`：HTTPS 请求到达 Go 服务后被视为安全请求（Cookie `Secure`、HSTS 等）。
- `client_max_body_size`：SFTP 上传 / 插件 zip 上传走 `/api/*`，服务端默认限制 64MB（单次上传另有更小限制）。
- 若使用 NEBULA 内置登录鉴权（见 [SECURITY.md](SECURITY.md)）：HTTPS 后建议设置 `NEBULA_COOKIE_SECURE=1`（或在反代正确传递 `X-Forwarded-Proto`）。
- 从 Nginx 自身可用性角度，`X-Real-IP` / `X-Forwarded-For` 也用于登录限速按 IP 统计。

---

## 7. 环境变量完整表

配置来源优先级：**命令行参数** > **进程环境变量** > 工作目录 `.env` / `.env.local`（不覆盖已有环境变量）> 默认值。

> 说明：下表按当前基线（`d5c2949`）代码核实；标注「本迭代合并后」的变量来自并行开发的安全/稳定分支（W1 登录鉴权、W2 安全头与 SSH 主机密钥、W3 备份/日志/指标），合并后生效，未合并前会被忽略。

### 7.1 核心

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `PORT` | `3000` | HTTP/WebSocket 监听端口（`-port` 优先） |
| `HOST` | `127.0.0.1` | 监听地址（`-host` 优先） |
| `DATA_DIR` / `NEBULA_DATA_DIR` | `./data` | 数据目录；`NEBULA_DATA_DIR` 优先，`-data-dir` 最高；不可写时回退 `<用户配置目录>/nebula-console/data` |
| `CONSOLE_ENCRYPTION_KEY` | 自动生成 | 凭据加密主密钥（64 位 hex / 32 字节 base64；其它字符串经 SHA-256 派生）。留空时首次启动生成 32 字节随机密钥并写入 SQLite `meta.encryption_key`（设置环境变量时也会持久化到 meta）。**务必与 `nebula.db` 一并备份** |
| `NEBULA_WEB_DIR` | 未设置 | 显式指定前端静态目录（优先于内嵌 `webui_dist` 与 `./dist/web`） |
| `NEBULA_VERSION` | `2.0.0-go` | `/api/health` 返回的 `version` 字段（二进制 `-X main.version` 用于桌面端与 `--version`） |
| `SESSION_RECORDING` | `true` | 是否录制终端输出到 SQLite `session_logs`（`false` 关闭） |
| `SESSION_RECORD_LIMIT` | `200000` | 单会话录制字符上限（超出标记 `logTruncated`） |
| `SSH_KEEPALIVE_INTERVAL_MS` | `15000` | SSH 传输层 keepalive 间隔（`0` 关闭） |
| `SSH_KEEPALIVE_COUNT_MAX` | `5` | 连续多少次 keepalive 无响应判定断线 |
| `SHELL_HEARTBEAT_INTERVAL_MS` | `60000` | 会话层 NUL 心跳间隔（仅空闲时发送；`0` 关闭） |
| `WS_PING_INTERVAL_MS` | `30000` | WebSocket 协议层 Ping 间隔（`0` 关闭） |
| `WS_PONG_TIMEOUT_MS` | `90000` | 超过该时长无 pong/消息则终止连接 |
| `SESSION_IDLE_TIMEOUT_MS` | `1800000` | 会话空闲上限（30 分钟） |
| `STORAGE_SCHEDULER_INTERVAL_MS` | `30000` | 网盘定时备份调度器检查间隔（最小 300，最大 3600000 ms） |
| `NEBULA_STORAGE_TEST_MODE` | 未设置 | `1` 时调度器最小间隔放宽到 1 分钟（仅验证脚本使用） |
| `NEBULA_BROWSER` / `NEBULA_NO_BROWSER` | 未设置 | 桌面端 `--browser` 模式：指定浏览器路径 / 非空时不自动拉起浏览器 |

### 7.2 插件（本迭代插件系统合并后）

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `NEBULA_EXAMPLES_DIR` | `<repo>/examples/plugins` | 示例插件目录（插件管理「示例」安装来源） |
| `NEBULA_PLUGIN_PORT` / `NEBULA_PLUGIN_ID` / `NEBULA_PLUGIN_DIR` / `NEBULA_PLUGIN_TOKEN` | 宿主注入 | 仅传给 Sidecar 子进程，由宿主自动生成/覆盖，无需手工配置 |

### 7.3 登录鉴权（本迭代 W1 合并后，默认开启）

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `NEBULA_AUTH_DISABLED` | `0` | `1` 关闭鉴权（等价 `-no-auth`）；**仅限受信任本地/验证脚本** |
| `NEBULA_AUTH_USER` | `admin` | 管理员用户名 |
| `NEBULA_AUTH_PASSWORD` | 未设置 | 首次启动初始化管理员密码；留空则随机生成 16 位密码，打印在日志一次并写入 `<DATA_DIR>/initial-admin-password.txt`（`0600`） |
| `NEBULA_SESSION_TTL_HOURS` | `168` | 登录会话有效期（小时） |
| `NEBULA_COOKIE_SECURE` | 未设置 | `1` 强制会话 Cookie 带 `Secure`（HTTPS 反代时自动判断，也可显式开启） |

命令行：`nebula -no-auth`、`nebula -reset-password`。详见 `docs/GO-security-auth.md`（合并后）。

### 7.4 SSH 主机密钥与安全响应头（本迭代 W2 合并后）

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `SSH_HOST_KEY_POLICY` | `accept-new` | SSH 主机密钥校验策略：`accept-new`（TOFU，首次信任并记录，变化拒绝）/ `strict`（仅信任预先记录的指纹）/ `off`（不校验，仅记录；兼容旧行为） |
| `NEBULA_TEST_HOOKS` | 未设置 | `1` 开启测试专用钩子（非生产） |

### 7.5 备份、日志与指标（本迭代 W3 合并后）

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `BACKUP_INTERVAL_HOURS` | `24` | 距上次自动备份超过该小时数则在启动时立即备份 |
| `BACKUP_INTERVAL_MINUTES` | `60` | 后台定时检查间隔；`0` 关闭启动与定时备份（手动备份 API 仍可用） |
| `BACKUP_KEEP` | `7` | 自动备份（`nebula-*.db`）保留份数 |
| `NEBULA_AUTO_RESTORE` | `0` | `1` 时启动完整性检查失败自动从最近一份合法备份恢复 |
| `LOG_LEVEL` | `info` | `debug` / `info` / `warn` / `error` |
| `LOG_FORMAT` | `text` | `text` 或 `json` |
| `LOG_MAX_MB` | `20` | 单日志文件轮转大小 |
| `LOG_MAX_FILES` | `5` | 日志保留文件数（含当前） |
| `LOG_HTTP` | `api` | HTTP 访问日志：`api`（仅 `/api/*`）/ `all` / `off` |
| `METRICS_DISABLED` | `0` | `1` 关闭 `GET /metrics`（返回 404） |
| `METRICS_TOKEN` | 未设置 | 设置后 `/metrics` 需要 `Authorization: Bearer <token>` |

---

## 8. 数据目录、备份与迁移

### 8.1 目录内容

| 路径 | 说明 |
| --- | --- |
| `<DATA_DIR>/nebula.db` | SQLite 主库（hosts/snippets/sessions/session_logs/audit_events/settings/meta/forwards/batch_history/storage_*/kv 等） |
| `<DATA_DIR>/nebula.db-wal` / `-shm` | WAL 日志与共享内存（运行期正常存在；停服或 checkpoint 后合并进主库） |
| `<DATA_DIR>/initial-admin-password.txt` | 仅登录鉴权构建且自动生成密码时存在（`0600`），改密后自动删除 |
| `<DATA_DIR>/plugins/` | 已安装插件（本迭代插件系统合并后） |
| `<DATA_DIR>/backups/` | SQLite 自动备份 `nebula-*.db` 与恢复前快照 `pre-restore-*.db`（W3 合并后） |
| `<DATA_DIR>/logs/nebula.log*` | 轮转日志（W3 合并后） |

目录以 `0700` 创建。容器部署时以上均在 `/data` 卷中。

### 8.2 备份

- **最简单可靠**：停服后拷贝整个数据目录（或至少 `nebula.db` + `nebula.db-wal` + `nebula.db-shm`），例如：
  ```bash
  sudo systemctl stop nebula
  sudo tar -C /var/lib -czf nebula-backup-$(date +%F).tar.gz nebula
  sudo systemctl start nebula
  ```
- **在线备份**（不中断服务）：
  ```bash
  sqlite3 /var/lib/nebula/nebula.db ".backup '/var/lib/nebula/backups/manual-$(date +%F-%H%M).db'"
  # 或使用 SQLite 自身 VACUUM INTO：
  sqlite3 /var/lib/nebula/nebula.db "VACUUM INTO '/tmp/nebula-snapshot.db';"
  ```
  合并 W3 后也可在界面/API 直接创建、下载、恢复备份（`GET/POST /api/system/backups`、`POST /api/system/restore`）。
- **主密钥备份**：`CONSOLE_ENCRYPTION_KEY`（或 SQLite `meta.encryption_key`）与数据库同等重要。**丢失密钥 = 已保存的主机密码/私钥/对象存储密钥全部无法解密**（需要重新录入）。
- 备份文件包含加密后的凭据，仍应按机密数据保管（权限 `0600`）。

### 8.3 恢复 / 迁移到新机器

1. 安装相同或更新版本的 `nebula` 二进制。
2. 停服，将备份的 `nebula.db`（以及 `-wal`/`-shm`，若存在）放入新机器的 `<DATA_DIR>`，属主设为服务用户。
3. 提供相同的 `CONSOLE_ENCRYPTION_KEY`（若之前显式设置过），或依赖数据库 `meta.encryption_key`（两者都在时须一致，否则无法解密——以环境变量为准）。
4. 启动并访问 `/api/health`、登录后检查主机列表。

---

## 9. 升级步骤

1. **备份**：停服或在线备份 `nebula.db` 与 `CONSOLE_ENCRYPTION_KEY`（见 §8.2）。
2. **替换二进制**：
   - 裸机/systemd：
     ```bash
     sudo systemctl stop nebula
     sudo install -m 0755 nebula-new /usr/local/bin/nebula
     sudo systemctl start nebula
     journalctl -u nebula -n 50
     ```
   - Docker：修改代码/tag 后 `docker compose up -d --build`（或 `docker pull` 新镜像后 `docker compose up -d`），命名卷 `nebula-data` 保留。
3. **数据兼容**：Go 版启动时执行 `CREATE TABLE IF NOT EXISTS` 等幂等 schema 初始化，旧库直接可用；本迭代新增功能（鉴权元数据、主机密钥指纹、备份、日志、插件目录）均存放在既有 SQLite 表/`kv`/`meta` 中，**无需手工迁移**。
4. **升级后验证**：
   - `curl -fsS http://127.0.0.1:3000/api/health`
   - 登录（鉴权构建）→ 主机列表、测试连接、终端连接正常。
   - 如合并了登录鉴权：首次启动会生成管理员密码（见 `journalctl -u nebula` 或 `/var/lib/nebula/initial-admin-password.txt`）。
5. **回滚**：停服 → 恢复旧二进制与升级前的 `nebula.db` → 启动。跨版本新增表结构对旧二进制通常忽略，但降级前恢复备份最稳妥。

---

## 10. 故障排查

| 现象 | 可能原因 | 处理 |
| --- | --- | --- |
| 启动报 `listen tcp ...: bind: address already in use` | 端口被占用 | `ss -ltnp \| grep 3000` 找到占用进程；或 `-port 3100` / `PORT=3100` |
| 启动报 `打开数据库失败: unable to open database file` | 数据目录不存在/权限不足（如容器以 UID 10001 绑定挂载 root 目录） | `chown -R nebula:nebula /var/lib/nebula`（容器为 `10001:10001`）；检查 `ProtectSystem`/`ReadWritePaths` |
| 启动报 `database is locked` / 写入超时 | 多个进程共用同一 `nebula.db`，或磁盘满 | 只运行一个实例；`df -h` 检查磁盘；检查是否有残留进程 |
| systemd 启动失败 `status=226/NAMESPACE` 或读写被拒 | 数据目录不在 `ReadWritePaths` 内 | 修改单元 `ReadWritePaths=` 指向实际 `-data-dir` |
| 页面空白 / 404 / 只有 JSON | 构建时未嵌入前端（`webui_dist/index.html` 缺失） | 执行 `npm run build:web` 后重新构建；或 `NEBULA_WEB_DIR=/path/to/dist/web` |
| `/api/health` 正常但 HTTPS 下登录态不保持（鉴权构建） | Cookie `Secure` 与反代协议不匹配 | 反代传 `X-Forwarded-Proto https`；或在 HTTPS 环境设置 `NEBULA_COOKIE_SECURE=1` |
| 浏览器控制台报 CSP 阻止内联脚本/样式 | 合并 W2 安全头后 CSP 收紧了 `script-src 'self'` / `style-src 'self' 'unsafe-inline'` | 确认使用最新前端构建；自定义反向代理不要注入内联脚本；插件 iframe 使用独立宽松策略 |
| 终端连接失败（`认证失败：用户名、密码或私钥不正确`） | 主机凭据错误 / 私钥 passphrase 不匹配 / 目标 sshd 未开启密码或公钥认证 | 在目标主机验证 `ssh -i key user@host true`；检查 `sshd_config` 的 `PasswordAuthentication` / `PubkeyAuthentication` |
| 终端连接失败（`connection refused` / 超时） | 目标 22 端口不可达、防火墙、`sshd` 未运行 | `systemctl status ssh`；`nc -vz host 22`；检查安全组 |
| 软件中心安装提示「需要免密 sudo 权限（sudo -n）」 | 目标用户无免密 sudo | 配置 `/etc/sudoers.d/nebula` 或改用 root / 用户目录安装方式 |
| 软件中心安装日志停在 `apt-get update` 慢/失败 | 目标主机外网/软件源不可达 | 在目标主机检查 `/etc/apt/sources.list` 与网络；或选择 npm/nvm 方式 |
| SSH 主机密钥校验失败（W2 合并后：`HostKeyMismatch` / 指纹变化） | 目标主机重装或中间人攻击 | 在主机详情核对指纹后手动信任/更新；确认无误前不要设 `SSH_HOST_KEY_POLICY=off` |
| 端口转发 / 批量执行异常 | 目标 sshd 禁止 `AllowTcpForwarding` / 并发连接超限 | 检查目标 `sshd_config`、`MaxStartups`；减少并发度 |
| 插件 sidecar 启动失败（`status=error`） | 插件入口命令不存在或端口冲突/超时 | 查看 `GET /api/plugins/{id}/logs`；确认插件依赖（如 node / python3）在当前运行用户 PATH 中 |
| Nginx 面板操作提示 `nginx -t` 失败已回滚 | 配置语法错误或证书路径不存在 | 查看返回的 `details` 输出；面板已自动恢复备份文件 |
| tmux 右键操作失败 | 目标主机未安装 tmux | 在软件中心安装 tmux，或 `apt-get install -y tmux` |

更多运行日志：`journalctl -u nebula -f`（systemd）、`docker logs -f nebula`（容器）、合并 W3 后 `<DATA_DIR>/logs/nebula.log` 或 `LOG_FORMAT=json LOG_LEVEL=debug` 排查。

---

## 11. Linux 一键安装（含安全卫士）

面向 Linux 服务器（Ubuntu/Debian/RHEL/Rocky/Alma/Fedora/Arch/Alpine，amd64/arm64）的「宿主机即服务器」场景：一条命令安装 NEBULA Console 并以**完整权限**运行，内置 `server-shield`（安全卫士）插件即可管理本机防火墙、SSH、网站/PHP 安全、系统加固、入侵防御与扫描感知，无需先添加 SSH 主机。完整说明见 **[GO-server-shield.md](GO-server-shield.md)**。

```bash
# 1) 构建发布二进制与安装包（产出 dist/bin/ 与 dist/desktop/*.tar.gz / *.deb）
scripts/build-linux-install.sh --arch amd64
#    或直接使用发布产物 nebula-console_<ver>_linux_amd64.tar.gz（内含 nebula、install.sh、nebula.service、README.txt）

# 2) 一键安装（需 root；自动生成 /etc/nebula/nebula.env 的 CONSOLE_ENCRYPTION_KEY，创建 /var/lib/nebula 0700）
sudo scripts/install-linux.sh --binary dist/bin/nebula-linux-amd64 --port 3000
#    或使用 .deb（postinst 自动 daemon-reload + enable --now）
sudo dpkg -i dist/desktop/nebula-console_1.0.0_linux_amd64.deb

# 3) 首次登录
#    管理员密码：sudo cat /var/lib/nebula/initial-admin-password.txt  或  journalctl -u nebula | grep -i '初始\|initial'
curl -fsS http://127.0.0.1:3000/api/health
```

> **运行单元区别**：默认安装 `deploy/systemd/nebula-shield.service` 为 `/etc/systemd/system/nebula.service`（`User=root`，`ProtectSystem=false`，允许安全卫士读写 `/etc/ssh`、`/etc/nginx`、`/etc/php`、`/etc/sysctl.d`、`/etc/pam.d` 等并调用 `ufw`/`fail2ban`/`sshd -t` 等）；旧的 `deploy/systemd/nebula.service`（`User=nebula`、`ProtectSystem=strict`）保留给纯远程模式，可用 `scripts/install-linux.sh --unprivileged` 安装。完整权限面板的口令等价于宿主机 root，请保持默认 `127.0.0.1` 监听 + HTTPS 反代 + 登录鉴权/TOTP，详见 [GO-server-shield.md](GO-server-shield.md) §4。

```bash
# 仅预览/暂存（不调用 systemctl、不触碰宿主目录）
scripts/install-linux.sh --dry-run --prefix /tmp/nebula-stage --binary dist/bin/nebula-linux-amd64
# 升级（保留 nebula.env 与 /var/lib/nebula，旧二进制备份为 /opt/nebula/bin/nebula.bak）
sudo scripts/install-linux.sh --binary /path/to/new/nebula
# 卸载（默认保留数据与配置；--purge 一并删除）
sudo scripts/install-linux.sh --uninstall
sudo scripts/install-linux.sh --uninstall --purge
# 安装/打包验证
node scripts/verify-shield-install.mjs
```
