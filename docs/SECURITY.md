# NEBULA Console 安全说明

本文档描述 NEBULA Console 的威胁模型、安全边界、当前基线实现与部署加固建议。**部署前请通读**；其中明确区分「当前基线代码」与「并行开发分支合并后」的能力，避免误判实际防护水平。

> 基线：`d5c2949`（含内置 nginx 插件、tmux 右键菜单、软件中心版本选择等）。同一迭代并行开发的安全能力：
> - **W1 登录鉴权**（`docs/GO-security-auth.md`，合并后默认开启：管理员密码 + HttpOnly Cookie 会话 + API Token + WebSocket 鉴权 + 登录限速 + CSRF）
> - **W2 安全加固**（安全响应头 CSP/HSTS/Permissions-Policy/COOP/CORP、请求体上限、SSH 主机密钥校验 `SSH_HOST_KEY_POLICY`）
> - **W3 稳定性**（SQLite 自动备份/恢复、结构化日志、`/metrics` 指标、SSH 连接池）
>
> 下文标注「⚠ 基线」即当前代码尚未具备、需在合并后获得或由部署侧（反向代理 / 网络隔离）弥补；标注「✓ 基线」为当前代码已实现。

---

## 1. 定位与威胁模型

NEBULA Console 是一个**面向本机 / 可信内网的 SSH 终端管理与运维控制台**。它保存目标主机的 SSH 凭据，并能以这些凭据在目标主机上执行任意命令（终端、软件安装、文件管理、Nginx 配置、批量执行、端口转发、tmux 操作等）。

因此，**任何能访问 NEBULA HTTP/WebSocket 接口的人，都等价于拥有所有已保存主机的 SSH 控制权**。

| 资产 | 敏感度 | 保护手段 |
| --- | --- | --- |
| 已保存的主机密码 / 私钥 / passphrase、对象存储 `secret_access_key` | 极高 | AES-256-GCM 加密存储；接口只返回 `hasPassword`/`hasKey` 等布尔值；明文不出服务端 |
| `CONSOLE_ENCRYPTION_KEY` 主密钥 | 极高 | 环境变量或 SQLite `meta.encryption_key`；不通过 API 返回 |
| SQLite 数据库 `nebula.db`（含密文、终端录制、审计、设置） | 高 | 数据目录 `0700`；部署侧磁盘/卷加密、文件权限 |
| 录入的 SSH 私钥（发往目标主机） | 高 | 仅服务端解密后用于 `ssh.Dial`，不返回浏览器 |
| 终端会话输出录制（`session_logs`） | 高（可能含命令输出中的敏感信息） | 存于本地 SQLite；可 `SESSION_RECORDING=false` 关闭或缩短保留 |
| 插件代码 / Sidecar 进程 | 高（同用户权限执行） | zip 解压校验、清单白名单、iframe sandbox、Sidecar 令牌；非操作系统级沙箱 |

**信任边界**：

- 假设运行 NEBULA 的宿主机与数据目录受管理员控制，不被低权限本地用户读取。
- 假设管理员通过受信网络（localhost / VPN / HTTPS 反代 + 鉴权）访问控制台。
- **不假设**目标 SSH 主机可信：目标主机上的命令与文件内容属于不可信输入（但会作为终端输出 / 文件内容返回给已认证管理员）。
- **不假设**第三方插件可信：插件以运行 NEBULA 的用户权限执行，安装即授予同等权限。

**不在防护范围内**：已获得宿主机 root 或运行用户权限的攻击者；管理员终端/浏览器被入侵（会话 Cookie / 已登录页面被窃取）；对目标主机本身的恶意操作。

---

## 2. 网络暴露与访问控制

### 2.1 默认监听

- ✓ 基线：`nebula` 默认监听 `127.0.0.1:3000`（`HOST` 默认 `127.0.0.1`；`-host` 可覆盖）。**保持回环监听**，通过反向代理或 SSH 隧道对外。
- ✓ 基线：Docker 镜像内服务监听 `0.0.0.0:3000` 以便端口映射，`docker-compose.yml` 使用 `${NEBULA_PORT:-3000}:3000` 暴露到宿主机。如宿主机有公网 IP，请配合防火墙只允许 80/443（反代）或绑定 `127.0.0.1:${NEBULA_PORT}:3000`。
- systemd 单元 `deploy/systemd/nebula.service` 固定 `-host 127.0.0.1`，启用 `NoNewPrivileges`、`ProtectSystem=strict`、`ProtectHome=read-only`、`ReadWritePaths=/var/lib/nebula`。

### 2.2 登录鉴权

- ⚠ 基线：**基线代码未内置登录鉴权**，所有 `/api/*` 与 `/ws/terminal` 对能访问端口的人开放。
  在 W1 鉴权合并之前，若需暴露到非可信网络，**必须**在网络层/反代层加认证：
  - 方案 A（推荐）：上游仍未合并鉴权时，用 Nginx `auth_basic` + HTTPS（示例见 §6），或仅绑定 `127.0.0.1` 并通过 `ssh -L 3000:127.0.0.1:3000 user@server` 隧道访问。
  - 方案 B：合并 W1 后默认开启鉴权——单管理员用户名/密码（bcrypt）、HttpOnly + SameSite=Lax 会话 Cookie（HTTPS/`X-Forwarded-Proto: https` 或 `NEBULA_COOKIE_SECURE=1` 时加 `Secure`）、API Token（`Authorization: Bearer nb_...`，库中仅存 SHA-256 哈希）、CSRF 校验（Cookie 会话的非 GET 请求需 `X-Requested-With` / 同源 `Origin`）、登录限速（同 IP 连续 5 次失败锁定 60 秒）、WebSocket 鉴权（Cookie 或 `?token=`）。
  - 初始管理员密码：`NEBULA_AUTH_PASSWORD` 提供，或首次启动随机生成 16 位并打印一次 + 写入 `<DATA_DIR>/initial-admin-password.txt`（`0600`）。**首次登录后立即修改密码**并删除该文件（改密会自动删除）。`nebula -reset-password` 可重置并注销全部会话。
  - `NEBULA_AUTH_DISABLED=1` / `-no-auth` 仅用于本地测试与验证脚本，**禁止在生产环境使用**。
- 无论是否开启内置鉴权，暴露到公网都应使用 **HTTPS + 反向代理**，并建议叠加 VPN / IP 白名单 / `auth_basic` 纵深防御。

---

## 3. 凭据与加密

### 3.1 AES-256-GCM 加密（✓ 基线，`internal/crypto`）

- 主机密码、私钥、passphrase、对象存储 `secret_access_key` 落库前加密为：
  `enc:v1:<iv_b64>:<tag_b64>:<cipher_b64>`（12 字节随机 IV、16 字节 GCM 认证标签、标准 Base64；与旧 Node 版格式字节兼容，可解密旧库密文）。
- 每次加密使用新的随机 IV；已加密值不会二次加密；空值透传。
- 解密时校验格式、IV=12 字节、tag=16 字节、分段数量；密钥不匹配 / 密文损坏返回中文错误，不会 panic。
- 相关测试：`internal/crypto/crypto_test.go`、`internal/store/store_test.go`（断言密文落库不含明文）。

### 3.2 主密钥管理

- 解析顺序：
  1. 环境变量 `CONSOLE_ENCRYPTION_KEY`；
  2. SQLite `meta.encryption_key`；
  3. 都没有时：首次启动生成 32 字节随机密钥并写入 SQLite `meta`（同时设置进程环境变量）。
- 若环境变量提供了密钥且 `meta.encryption_key` 为空，也会持久化到 `meta`（与旧 Node 版一致），使重启后不依赖环境变量也能解密。
- 密钥格式：64 位 hex（推荐，`openssl rand -hex 32`）、32 字节标准/无填充 Base64；其它非空字符串经 SHA-256 派生（兼容旧版，强度取决于原始熵）。
- **备份与泄露处置**：
  - 备份 `nebula.db`（含 `meta.encryption_key`）或单独备份环境变量密钥；两者丢失任一都无法解密已有凭据。
  - 若数据库或密钥泄露：立即轮换所有已保存的主机密码/私钥/对象存储密钥（NEBULA 无自动重加密/轮换接口；修改密钥后旧密文不可解密，需重新录入），并更换 `CONSOLE_ENCRYPTION_KEY`。
  - 建议设置 `CONSOLE_ENCRYPTION_KEY` 时使用独立高熵密钥并限制 `/etc/nebula/nebula.env` 权限为 `0640 root:nebula`（或 `0600`）。
- ⚠ 基线：环境变量中的密钥可能被同机同用户进程通过 `/proc/<pid>/environ` 读取；systemd 部署下建议依赖 `EnvironmentFile` 权限与 `ProtectHome`/`ProtectSystem` 隔离。

### 3.3 凭据不出服务端

- `GET /api/hosts`、`GET /api/hosts/{id}` 等接口只返回 `hasPassword` / `hasKey` / `hasPassphrase` 布尔标记，不返回明文或密文；编辑时留空并保持 `keepSecret` 沿用旧密文。
- `/ws/terminal` 只接受 `hostId` 与窗口尺寸，服务端根据 `hostId` 解密凭据自行建立 SSH 连接，客户端无法指定任意目标或注入凭据。
- 会话 ID 由服务端生成并登记；无效 `hostId` 返回关闭码 `4404` 与中文错误帧。
- 验证：`scripts/verify-core.mjs` 用 `node:sqlite` 直读数据库断言密文 `enc:v1:`、无明文明文残留、数据目录仅含 `nebula.db*`。

---

## 4. SSH 主机密钥校验

- ⚠ **基线现状**：`internal/sshpkg/ssh.go` 使用 `HostKeyCallback: ssh.InsecureIgnoreHostKey()`——**不校验远端主机密钥**（首次连接与密钥变化均接受）。这无法防御目标网络中的中间人攻击（ARP/DNS 欺骗、恶意 Wi-Fi/代理）。
- **本迭代合并后（W2）**：引入 SSH 主机密钥指纹记录与校验：
  - 策略 `SSH_HOST_KEY_POLICY`：`accept-new`（默认，TOFU：首次连接记录 SHA256 指纹；之后指纹变化则拒绝连接并返回中文错误与 expected/actual 指纹，写入 `sshkey` 审计类型）、`strict`（仅接受预先记录/手动信任的指纹）、`off`（兼容旧行为：不拦截，仅记录）。
  - 主机详情可查看指纹与状态（`trusted` / `pending` / `mismatch`），支持确认信任/更新。
  - 在合并之前：请仅在受信网络使用，或在网络层使用 VPN / 跳板机 / 固定内网；合并后生产环境推荐 `SSH_HOST_KEY_POLICY=accept-new`（或预置指纹后 `strict`），不要设为 `off`。

---

## 5. 应用层防护

### 5.1 HTTP 安全响应头与输入限制

| 项 | 基线（d5c2949） | W2 合并后 |
| --- | --- | --- |
| `X-Content-Type-Options: nosniff` | ✓ | ✓ |
| `Referrer-Policy: same-origin` | ✓ | ✓ |
| `X-Frame-Options: SAMEORIGIN` | ✓ | ✓ |
| `Content-Security-Policy` | ⚠ 无 | ✓ `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self' ws: wss:; frame-src 'self'; frame-ancestors 'self'; base-uri 'self'; form-action 'self'; object-src 'none'`（插件 iframe 资产使用独立宽松策略） |
| `Permissions-Policy` / COOP / CORP | ⚠ 无 | ✓ `camera=(), microphone=(), geolocation=(), payment=(), usb=()` / `same-origin` / `same-origin` |
| `Strict-Transport-Security` | ⚠ 无 | ✓ HTTPS（直连 TLS 或 `X-Forwarded-Proto: https`）时返回 `max-age=31536000; includeSubDomains` |
| 请求体上限 | 部分接口各自限制；JSON 读取上限 32MB | ✓ `/api/*` 统一 `http.MaxBytesReader` 64MB（上传/插件另有限制）；超限返回 413/400 中文 JSON |

- API 响应带 `Cache-Control: no-store`；带哈希的 `assets/*` 设置长缓存 `public, max-age=31536000, immutable`。
- 反向代理侧建议同时配置 HSTS（若 Go 层已输出则避免重复冲突）与 `X-Content-Type-Options`。

### 5.2 输入校验、命令执行与路径安全

- 主机表单与 API 字段校验（必填、端口 1–65535、认证类型枚举、中文错误 + `errors` 数组）。
- 软件中心：固定白名单工具目录（13 个内置工具 + 插件声明的工具，合并后）；安装脚本为固定模板，不拼接用户输入；版本号参数按工具类型白名单校验（npm / nvm / apt）后再传入远端命令。
- SFTP 路径：统一规范化，拒绝空字节、`..` 越界与非法文件名；单次上传 / 删除 / 打包数量有上限；目录 zip 打包不跟随符号链接删除。
- 内置 Nginx 插件（`internal/nginx`）：
  - 站点名称白名单正则 `^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`，拒绝路径分隔符、引号、`$`、空白与 `..`；
  - 所有文件内容经 **stdin base64** 写入临时文件（`umask 077`、`0600`），不经过命令行参数；命令参数一律单引号转义；
  - 保存前 `nginx -t` 校验，失败自动回滚备份；备份位于 `/etc/nginx/.nebula-backups`；
  - 远程命令仅在目标主机经 SSH 执行，非 root 用户需 `sudo -n`（无免密 sudo 直接返回中文错误，不尝试提权）。
- 前端 SPA：静态文件与 SPA fallback 只读 `webui_dist`/`dist/web`，路径 `..` 由 `http.FileServer` 规范化拒绝。
- ⚠ 基线注意：`/api/files/*` 的 `host`/`path` 参数指向的是**已保存主机**上的路径，认证用户本就拥有该主机的完整 SSH 权限；限制针对的是越界与注入，而非权限隔离。

### 5.3 审计与日志脱敏

- ✓ 基线：`audit_events` 表记录主机增删改/测试、终端连接/断开/失败（含时长/字节/原因）、文件上传下载删除、软件安装、端口转发、批量执行、网盘操作、快捷命令、插件/Nginx 操作等；保留最近 2000 条；终端输出录制在 `session_logs`（默认开关 `SESSION_RECORDING=true`，单会话上限 `SESSION_RECORD_LIMIT=200000`，NUL 心跳字节不进入录制）。
- 审计与录制**不记录**主机密码、私钥、passphrase、对象存储 `secret_access_key`；凭据接口不返回明文/密文。
- 合并 W1 后新增 `auth` 类型审计（登录成功/失败、退出、改密、Token 创建/撤销、踢会话；不记录密码或明文 Token）。W2 新增 `sshkey` 审计（指纹记录/信任/变更/不匹配）。W3 新增 `system` 审计（备份/恢复/删除）。
- **注意**：终端录制 `session_logs` 与审计 `meta` 可能包含用户执行的命令与输出（如打印环境变量、`cat` 配置文件），属于高敏感运维数据；请限制数据库访问权限、按合规要求定期清理（`DELETE /api/audit`、`DELETE /api/sessions/{id}` 或停服清理），或关闭录制（`SESSION_RECORDING=false`）。
- ⚠ 合并 W3 后：HTTP 访问日志（`LOG_HTTP`）默认只记录 `/api/*` 请求的方法、路径、状态码、耗时、字节数与远端 IP，不记录请求体；但 URL 查询串属于路径的一部分——WebSocket 鉴权支持 `?token=<API Token>`，若使用该方式请避免在反代访问日志与 NEBULA 请求日志中泄露，优先使用 `Authorization` 头或 Cookie。生产环境请保护日志文件权限（`<DATA_DIR>/logs` 位于 `0700` 目录内）。
- `Verify`/诊断请求的报错信息（如 SSH 认证失败、`nginx -t` 输出）会返回给已登录管理员，可能包含目标主机路径或配置片段；不要将接口匿名暴露。

---

## 6. 反向代理与 HTTPS 加固

推荐部署形态：`Internet/VPN → HTTPS 反向代理（Nginx/Caddy）→ 127.0.0.1:3000`。

```nginx
# /etc/nginx/sites-available/nebula.conf（完整 WebSocket 配置见 docs/DEPLOYMENT.md §6）
server {
    listen 443 ssl http2;
    server_name nebula.example.com;

    ssl_certificate     /etc/letsencrypt/live/nebula.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/nebula.example.com/privkey.pem;
    ssl_protocols TLSv1.2 TLSv1.3;
    add_header Strict-Transport-Security "max-age=31536000; includeSubDomains" always;

    # 基线（未包含 W1 登录鉴权）时，务必至少加一层认证；合并 W1 后可保留作为纵深防御
    auth_basic "NEBULA Console";
    auth_basic_user_file /etc/nginx/.htpasswd-nebula;

    client_max_body_size 64m;

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_read_timeout 3600s;
        proxy_buffering off;
    }
}
```

生成 Basic Auth 口令文件：

```bash
sudo apt-get install -y apache2-utils
sudo htpasswd -c /etc/nginx/.htpasswd-nebula admin
```

其他建议：

- 仅允许必要来源 IP（防火墙 / 安全组 / Nginx `allow`/`deny`）；不直接暴露 3000 端口。
- 使用有效证书（Let's Encrypt / 企业 CA）；浏览器端 WebSocket 使用 `wss://`（同源 `/ws/terminal` 自动继承）。
- 若启用合并后的 W1 鉴权：HTTPS 下建议 `NEBULA_COOKIE_SECURE=1` 并确保反代传递 `X-Forwarded-Proto https`；`X-Forwarded-For` 仅在可信反代后使用（登录限速按该头首项计数）。
- 若合并 W3 指标：`/metrics` 包含主机数量、连接/转发计数等运行信息，如需外部 Prometheus 抓取请设置 `METRICS_TOKEN` 或仅在内网暴露；不需要时 `METRICS_DISABLED=1`。

---

## 7. 插件安全（本迭代插件系统合并后）

插件系统采用「清单式声明贡献点 + 沙箱 iframe 前端 + Sidecar 后端」模型（详见 `docs/PLUGIN-SDK.md`）。**核心边界：插件不是操作系统级沙箱**，Sidecar 进程以运行 NEBULA 的当前用户身份启动，能读写该用户可访问的文件与网络。

已实现的纵深防御：

- **安装包校验**：zip ≤ 20MB、解压总量 ≤ 100MB、条目 ≤ 5000、`plugin.json` ≤ 1MB；拒绝绝对路径、`..` 路径段、反斜杠、NUL、符号链接与非常规文件（防 zip slip / zip 炸弹）；要求唯一 `plugin.json`；清单严格 JSON 解析并拒绝未知字段；`id` 正则 `^[a-z0-9][a-z0-9-]{1,40}$`；工具 `bin`/`versionCmd` 仅允许安全字符（禁止 shell 元字符）。
- **安装落盘**：临时目录解压 → 原子 rename 到 `<DATA_DIR>/plugins/<id>/`；内置插件不可卸载/覆盖。
- **Sidecar 进程**：仅监听宿主分配的 `127.0.0.1` 随机端口；宿主生成随机访问令牌（`X-Nebula-Plugin-Token`），代理请求时强制覆盖为当前令牌，调用方自带同名头会被移除；直连 sidecar 无令牌返回 401；独立进程组便于停止/清理。
- **iframe 面板**：`sandbox` 属性限制（如无顶层导航、无表单/弹窗权限）；宿主只接受 `event.source === iframe.contentWindow` 的消息；插件静态资源仅对**已启用**插件开放，且做路径穿越校验。
- **权限声明**（`permissions`：`hosts:read`、`terminal:write`、`clipboard:write`、`notifications`、`api:proxy`、`network` 等）**仅用于 UI 展示，宿主不会据此做运行时拦截**——安装插件前请审阅其权限声明与代码来源。
- **审计**：插件安装/卸载/启用/禁用等写入 `audit`（`type=plugin`）。

部署建议：

- 仅安装来源可信的插件 zip；不要在不可信用户可写的目录运行 NEBULA 或存放插件目录。
- 生产环境可通过 systemd 隔离（`ProtectSystem=strict`、`ReadWritePaths=/var/lib/nebula`、`NoNewPrivileges`）限制 sidecar 可写的路径；以独立低权限用户运行 `nebula`（不要用 root 运行）。
- sidecar 环境变量 `NEBULA_PLUGIN_TOKEN` / `NEBULA_PLUGIN_DIR` 仅注入给该 sidecar，不会传给其它插件；不要将敏感宿主环境变量（如 `CONSOLE_ENCRYPTION_KEY`）放入 sidecar 可见的进程环境——注意子进程默认继承宿主环境，**若插件不可信，请视为宿主环境变量对其可见**。

---

## 8. 容器与系统服务安全基线

- 容器：非 root 用户 `10001:10001`；`docker-compose.yml` 启用 `no-new-privileges:true`；仅暴露 3000；数据在命名卷 `/data`；日志限制 10MB × 3。
- systemd：`User=nebula`、`NoNewPrivileges=true`、`ProtectSystem=strict`、`ProtectHome=read-only`、`ReadWritePaths=/var/lib/nebula`、`PrivateTmp=true`、`RestrictSUIDSGID=true`、`LockPersonality=true`。
- 环境文件 `/etc/nebula/nebula.env` 权限 `0640 root:nebula`（含主密钥）。不要将密钥写入命令行参数（`ps` 可见）或提交到仓库。
- 仓库 `.gitignore` 已忽略 `data/`、`.env.local`、`.env.*.local`、`dist/` 与运行时日志；Docker 构建 `.dockerignore` 排除 `data/`、`.env*`、`docs/`、`node_modules/` 等，避免机密进入镜像层。

---

## 9. 报告漏洞

本项目为内部/自用示例项目。如发现安全问题，请**不要**公开提交 Issue，而是通过项目维护者的内部渠道（或仓库安全策略中列出的联系方式）私下报告，并附带：

- 影响版本 / 提交 hash、部署方式（二进制 / 容器 / 桌面端）；
- 复现步骤或 PoC（请勿附带真实生产凭据或主机数据）；
- 影响评估（例如是否需要已登录/已访问端口）。

修复前的临时缓解：保持仅监听 `127.0.0.1` 并通过带认证的 HTTPS 反向代理/VPN 访问；轮换相关凭据与 `CONSOLE_ENCRYPTION_KEY`；升级后重新验证 `scripts/verify-core.mjs`、`scripts/verify-security.mjs`（合并后）等脚本。

---

## 10. 安全自检清单（部署前）

- [ ] 服务仅监听 `127.0.0.1` 或位于防火墙 + HTTPS 反向代理之后
- [ ] 已设置高强度、独立备份的 `CONSOLE_ENCRYPTION_KEY`（`openssl rand -hex 32`）
- [ ] `/etc/nebula/nebula.env` 或容器密钥管理权限受限（`0640`），未提交到仓库
- [ ] 已启用登录鉴权（合并 W1 后默认开启；合并前通过反代 `auth_basic`/VPN 保护）
- [ ] 首次登录后已修改初始管理员密码并确认 `initial-admin-password.txt` 已删除
- [ ] HTTPS 已启用（HSTS、`X-Forwarded-Proto https`、`NEBULA_COOKIE_SECURE=1`）
- [ ] `SSH_HOST_KEY_POLICY=accept-new` 或 `strict`（W2 合并后），未设为 `off`
- [ ] 已配置 `nebula.db` 与密钥的定期备份（离线 + 权限 `0600`）
- [ ] 运行用户为非 root（`nebula` / UID 10001），数据目录 `0700`
- [ ] 仅安装来源可信的插件；已审阅插件权限声明
- [ ] 已规划终端录制/审计数据的保留与清理策略（或 `SESSION_RECORDING=false`）
