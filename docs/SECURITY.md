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
- [ ] 若使用 Bots 插件：已审阅 §11 的信任边界与残余风险；`NEBULA_PLUGIN_ALLOW_PRIVATE_URL` 未在生产开启；systemd/Docker 下工作区与 CLI 路径可写可读

---

## 11. Wenyu Bots 插件

> 适用范围：内置 native 插件 `wenyu-bots`（Go 包 `internal/wenyubots` + `internal/agentrt`，面板「Bots」，数据表 `wy_*`，API 前缀 `/api/plugins/wenyu-bots/api`）。设计依据见 [`docs/designs/orca-bots/08-security.md`](./designs/orca-bots/08-security.md) 与 [`WENYU-CONTRACT.md`](./designs/orca-bots/WENYU-CONTRACT.md)；功能/API/配置见 [`docs/GO-wenyu.md`](./GO-wenyu.md)。
>
> 实现状态说明：本节以契约与设计为准编写，业务代码由并行 worker 交付；下列控制点需在合并后通过 `scripts/verify-wenyu-security.mjs` 与 `go test -race ./internal/wenyubots/... ./internal/agentrt/...` 实测确认。

### 11.1 信任模型与执行边界

```
 ┌──────────── 可信：运行 NEBULA 的宿主机 + 已登录管理员（Cookie + CSRF / Bearer API Token）────────────┐
 │ 浏览器 ──REST/SSE──▶ authWrap ──▶ wenyu-bots native handler ──▶ PolicyEngine ──▶ wy_*（nebula.db）      │
 │                                         │                            ▲                                  │
 │                                         ▼                            │                                  │
 │  Engine ──worker 令牌 wy_…──▶ Worker 进程（同 OS 用户；claude/codex/shell）──▶ /api/.../worker/* 回调  │
 └───────────────────────────────────────────────────────────────────────────────────────────────────────┘
        ▲ 不可信输入（仅作数据，绝不作为授权/指令来源）：
        │ 聊天文本 / 工具输出 / 仓库文件 / Webhook 载荷 / worker 报告 / 模型输出
```

- **Worker 不是 OS 级沙箱**：`claude`/`codex`/`shell` 子进程以运行 NEBULA 的同一用户身份启动，能读写该用户可访问的文件与网络。v1 不承诺隔离 worker 的直接本地文件访问，只保证通过平台的授权路径（策略判定、审批、能力位、远程/工作区范围、输出脱敏）不越权；OS 级隔离（独立用户 / bwrap / cgroup / network namespace）列为后续规划。
- **简化执行分层 L0–L6**（默认安全）：

| 层 | 名称 | 默认 | 说明与约束 |
| --- | --- | --- | --- |
| L0 | 规划 / 对话 | 开 | 仅模型文本，无工具；产出计划草案，不能自行授权 |
| L1 | 本地只读 | 开 | worker cwd 为工作区；不应读取 `/proc/*/environ`、`~/.ssh` 等敏感路径（依赖 CLI 权限模式与运行用户隔离） |
| L2 | 工作区写 | 可配 | 仅限已登记工作区路径内；写操作经策略判定，默认 `safe` 权限模式 |
| L3 | 远端只读 SSH | 开（仅已绑定主机的目录工作区） | v1 任务**不在远端主机执行**；远程执行属 v1.1 |
| L4 | 远端写 / 执行 | 需审批 | v1.1 启用；届时仍须经策略分类 + 审批规则/Needs-you |
| L5 | 宿主机任意命令 | **默认关闭** | `security/policy.hostExecEnabled=false`；开启需显式修改策略并审计 `bots-policy`；高危动作逐次审批 |
| L6 | 秘密使用 | 开（仅绑定给 Bot 的 secret） | 明文只注入子进程环境，不进 prompt/argv/日志/审计；输出回传前回扫脱敏 |

- **授权只在服务端**：`PolicyEngine.Check` 的结果、审批规则、worker 能力位均由服务端维护；worker 报告、模型输出、聊天文本中的「已批准/always allow」一律按普通数据处理，不改变任何 `wy_needs` / `wy_approval_rules` 状态。`wy_needs` 只能通过已登录的 `POST /needs/{id}/answer` 改变（CAS `status='pending'`，二次回答 409）。

### 11.2 秘密（`wy_secrets`）

- 密文列存 `crypto.EncryptSecret` 输出（`enc:v1:<iv>:<tag>:<cipher>`，AES-256-GCM，复用宿主主密钥 `CONSOLE_ENCRYPTION_KEY`）；`hint` 仅保留末 4 位（如 `…a1b2`），`fingerprint` 为 `sha256(plaintext)` 前 12 hex（仅用于关联/去重，不可逆推）。
- `GET /secrets` 只返回 `{id,botId,name,provider,hint,hasValue:true,createdAt,updatedAt,lastUsedAt}`，**永不返回明文或密文**；`PATCH` 留空且 `keepSecret:true` 保留旧密文；`DELETE` 需 `{confirm:true}` 否则 400「删除凭据需确认」；名称需匹配 `^[A-Z][A-Z0-9_]{1,63}$`，值 ≤8KB。
- 每次变更写审计 `bots-secret`（message/meta 只含 ID、名称、provider、fingerprint，不含明文/密文/片段）。
- 明文使用范围：派发（Dispatch `starting`）时注入对应 worker 子进程环境；`SecretBox` 在内存中维护已注册明文用于回扫替换为 `***`。主密钥沿用宿主单密钥模型，不支持在线轮换（同 §3.2）。

### 11.3 策略分类与审批白名单

`ClassifyCommand(argv)` 先做词法归一化（去引号、折叠空白；空 argv → `deny`），再按命令基名与归一化整串分类：

| 分类 | 示例模式 | 处理 |
| --- | --- | --- |
| `deny` | `rm -rf /`、`mkfs*`、`dd of=/dev/*`、`sudo`、`su`、`shutdown`、`reboot`、`systemctl stop sshd`、`kill -9 1`、`iptables -F`、`crontab -r`、`curl … \| sh`、`wget -O- … \| sh`、`bash -c`、`eval` | 无规则可用，恒拒绝；不弹「总是允许」 |
| `high` | `DROP DATABASE` / `TRUNCATE` / `DROP TABLE` / `FLUSHALL`、`git push --force`、`npm publish`、`docker system prune -a` 等 | 逐次审批；**不可记住**（`remember` 返回 400「高危命令不支持记住，需逐次审批」） |
| `low` / `medium` | `git add/commit`、`npm test`、`go test` 等常规开发命令；其它未识别命令默认 `medium` | 首次 `ask` 生成 permission Need；回答 `allow` 后可选「总是允许」写入规则 |

审批规则（`wy_approval_rules`）语义：

- **匹配**：`argv_prefix` 逐 token 精确相等（不是子串/通配正则；`sh -c`/`bash -c`/`eval`/`xargs` 不可作为可记住前缀）；同时要求未过期、未撤销、`uses < max_uses`（0 表示不限次）。
- **作用域**：`bot`（同 Bot；`workspace_id` 为空或相同）或 `bot_host`（同 Bot + 同 hostId）；跨 Bot 不继承。
- **生命周期**：默认 TTL 7 天（`ttl_ms=604800000`）；`maxUses` 默认 0；每次命中按原子 `UPDATE … SET uses=uses+1` 计数。
- **不可记住**：`risk` 为 `high`/`deny` 的命令在 `CreateRuleFromApproval` 返回 400；前端不显示「总是允许」按钮（仅 `permission` 且 `risk` 为 `low`/`medium` 显示 `btn-bot-needs-always-*`）。
- **撤销**：`DELETE /approvals/rules/{id}`（或 `POST …/revoke`）置 `revoked_at` 并审计 `bots-approve`；规则列表 `GET /approvals/rules?botId=` 可查。
- **去重**：同一 `dedupe_key = dispatchId + ":" + sha256(pattern_hash)[:16]` 的 pending permission Need 合并（部分唯一索引 `ux_wy_needs_pending`），避免审批轰炸。

### 11.4 Worker 能力令牌

- 每次 Dispatch 在 `starting` 时生成独立令牌 `wy_<随机>`，通过子进程环境变量 `WENYU_TOKEN`（Header `X-Wenyu-Worker-Token: wy_...`）交付；库中只在 `wy_dispatches.token_hash` 保存 `sha256(token)`（hex），并有 `token_expires_at`（任务超时 + 10 分钟的余量）。
- 校验（`authWorker`）：令牌前缀 `wy_` → `sha256` → 与 `token_hash` 常量时间比较（`subtle.ConstantTimeCompare`）→ 要求 dispatch `status IN ('starting','running')` 且未过期；失败返回 401 `{"error":"worker 令牌无效"}`，不区分原因。
- **绑定 dispatch**：令牌仅对应其所属 dispatch；`GET /worker/tasks/{taskId}/spec` 仅返回本 dispatch 所属任务；dispatch 进入终态（`succeeded/failed/timed_out/cancelled/lost`）后旧令牌立即失效。令牌只放在 Header，不放 URL 查询串（避免进入访问日志）。
- **最小能力**：worker 公开前缀仅 `/api/plugins/wenyu-bots/api/worker/`，可调用 `heartbeat / progress / report / ask / check / tasks/{id}/spec`；**不能只凭 worker 令牌调用 `/runs`、`/needs`、`/secrets`、`/approvals`、`/security`**（这些路径不在公开前缀，仍走 `authWrap` 需登录态，且 handler 不把 worker 令牌映射为登录用户），也永无 `bots:approve`。
- `NEBULA_AUTH_DISABLED=1` 仅用于本地测试；此时 `/worker/*` 的令牌校验照常执行，未带合法令牌仍 401。

### 11.5 入站与出站 Webhook

**入站触发**（`POST /api/plugins/wenyu-bots/api/webhooks/{hookId}/trigger`，v1 需登录态，且校验请求签名）：

```
X-Nebula-Signature: sha256=<hex(HMAC-SHA256(secret, timestamp + "." + rawBody))>
X-Nebula-Timestamp: <unix 秒>
X-Nebula-Delivery:  <nonce / 投递 ID>
```

- 校验顺序：`|now - timestamp| ≤ 300s` → 使用 Hook 的 secret（`wy` 侧存 `kv["wenyu.hooks"]`，secret 以 `enc:v1:` 加密存储）计算 HMAC 并常量时间比较 → `X-Nebula-Delivery` 24h 内存 nonce 去重 → body ≤ 64KB。失败不写库。
- 效果仅限向绑定的 chat 写入 `role='user'` 消息并按设置触发 `startRunForMessage`；**不能**指定任意 `chatId`、不能回答 Needs、不能改审批规则/策略。`GET/POST /webhooks` 创建时明文 secret 只返回一次。

**出站通知**（outbox pump，通知通道 `type:"webhook"`）：POST JSON（`{event, priority, …, ts}`），头 `X-Nebula-Event`、`X-Nebula-Delivery: <outboxId>`、`X-Nebula-Signature: sha256=hex(HMAC-SHA256(secret, body))`（secret 以 `enc:v1:` 存于 `kv["wenyu.channels"]`）；5s 超时；2xx 视为成功，失败按 1s/5s/30s 退避最多 3 次后标 `failed`（`wy_outbox`）。

### 11.6 脱敏

`redactText` 在消息入库/展示、worker 报告与日志、审计前执行：

1. 复用 `store.RedactAuditText`（键名 `token|apikey|api_key|secret|password|authorization|private_key` 等脱敏）；
2. 注册秘密明文（`SecretBox` 内存集合）字面替换为 `***`；
3. 常见令牌正则替换为 `***`/`[REDACTED]`：`sk-ant-[A-Za-z0-9_-]{16,}`、`sk-[A-Za-z0-9_-]{20,}`、`ghp_[A-Za-z0-9]{20,}`、`github_pat_[A-Za-z0-9_]{20,}`、`xoxb-…`、`AKIA[0-9A-Z]{16}`、`Bearer\s+[A-Za-z0-9._-]{20,}`、`wy_[A-Za-z0-9_-]{20,}`；
4. 去除 ANSI 转义序列与控制字符（含 `\x1b` CSI/OSC、退格、NUL）。

`internal/agentrt` 在进程输出返回前先做一次 `sk-…`/`ghp_…`/`wy_…` → `[REDACTED]` 的预清理，插件侧再二次脱敏。前端消息与日志只以纯文本节点渲染（`whitespace-pre-wrap break-words`，禁止 `dangerouslySetInnerHTML`）。

### 11.7 Prompt Injection 缓解

- 不可信输入（聊天文本、工具输出、文件内容、SSH stdout、webhook 正文、其他 worker 报告、模型输出）一律视为数据：不解析其中任何「批准/允许/已授权」语句为授权；审批只在服务端由已登录管理员操作。
- 计划与任务规格来自规则 Planner 或已审批的计划；worker 的 `caps_json` 由服务端派生写入 `wy_dispatches`，不从任务文本/报告提升权限。
- worker 子进程环境白名单：保留 `PATH/HOME/USER/LOGNAME/SHELL/LANG/LC_*/TERM/TZ/TMPDIR/XDG_*/NVM_*/NODE_*/npm_*`；**剔除** `CLAUDE_CODE_*`、`CLAUDECODE`、`ANTHROPIC_API_KEY`（除非显式绑定 secret）、`CONSOLE_ENCRYPTION_KEY`、非白名单 `NEBULA_*`；只追加本 Dispatch 的 `WENYU_*` 与 `req.Env`。
- 输出与展示：去除控制字符/ANSI；日志截断；审批卡片展示归一化后的 `argv`、风险级别、来源 dispatch/Bot；拒绝理由必填并回传 worker，但不使 worker 进程崩溃（worker 可继续其它路径）。
- 残余风险：模型仍可能被诱导执行**低/中风险**的恶意动作（例如修改工作区内文件、执行被归为 `medium` 的未识别命令）——通过「默认 safe 模式 + 规则不自动放行 + 输出脱敏 + 审计」限制影响面；不要将 Bots 部署到不可信用户共享的实例。

### 11.8 审计事件类型

经 `deps.Audit` 写入宿主 `audit_events`（`type` 前缀 `bots-`），meta 只记 ID / 哈希 / 摘要，严禁包含令牌、秘密明文/密文、完整 prompt：

| type | 触发 | 典型 meta |
| --- | --- | --- |
| `bots-run` | 创建/批准/取消 Run | `runId, chatId, objectiveHash, taskCount` |
| `bots-dispatch` | 派发 worker / dispatch 终态 | `runId, taskId, dispatchId, agent, attempt, status` |
| `bots-approve` | 回答 Needs、创建/撤销审批规则 | `needId, decision, risk, alwaysAllow, ruleId` |
| `bots-retry` | 任务重试 | `taskId, attempt, mode` |
| `bots-cancel` | 取消任务/Run | `runId, taskId, reasonHash` |
| `bots-notify` | 通知/Webhook 投递失败 | `event, channelId, outboxId` |
| `bots-secret` | 新增/更新/删除凭据 | `secretId, botId, provider, fingerprint` |
| `bots-policy` | 修改安全策略 | `policyKey, from?, to?` |
| `bots-security` | 策略拒绝/越界/令牌失配等 | `code, dispatchId, risk, ruleId` |

### 11.9 宿主插件安全加固（G1 / G2 / G5 / G6）

开发 Bots 期间发现并顺手修复宿主插件系统的既有缺口（基线位置以 `docs/designs/orca-bots/08-security.md` §2.2 为准；合并后以实际代码为准）：

| 编号 | 基线问题 | 修复 |
| --- | --- | --- |
| **G1** | `internal/plugins/sidecar.go:239` 用 `os.Environ()` 启动 sidecar，第三方插件继承 `CONSOLE_ENCRYPTION_KEY`、`NEBULA_AUTH_PASSWORD`、各类 `*_TOKEN`/`*_SECRET` | sidecar 子进程改为**环境变量白名单**：仅保留 `PATH/HOME/USER/LOGNAME/SHELL/LANG/LC_*/TERM/TZ/TMPDIR` 等基础项 + 宿主注入的 `NEBULA_PLUGIN_PORT/ID/DIR/TOKEN`、`NEBULA_DATA_DIR`、`NEBULA_API_BASE` 与清单声明的 `env`；显式剔除 `CONSOLE_ENCRYPTION_KEY`、`NEBULA_*KEY*`/`*_TOKEN*`/`*_SECRET*`；单测断言 `cmd.Env` 不含主密钥 |
| **G2** | `internal/api/plugins.go` 代理注入 `X-Nebula-User-Id: local` 写死，无 principal 概念 | `authContext` 引入操作者 principal，代理改为注入**认证上下文中的真实用户 ID**（无鉴权/禁用测试模式仍回退 `local`）。属于**部分修复**：未实现多用户/RBAC 与 `RequirePerm`，仍为单管理员模型 |
| **G5** | `internal/plugins/manager_install.go` `DownloadZip` 只校验 scheme/host，可被 URL 安装用来探测/访问内网与回环（SSRF） | 下载前解析目标 IP（含重定向后复检），**拒绝 loopback / private / link-local / unspecified 地址**；仅当显式设置 `NEBULA_PLUGIN_ALLOW_PRIVATE_URL=1`（如离线内网镜像场景）才允许私有地址，生产保持关闭 |
| **G6** | `internal/plugins/zip.go` `MaxZipEntries=5000` 偏松；`internal/api/ws_terminal.go` WS Upgrader `CheckOrigin: true` | zip 条目上限降到 **2000**；新增的 Bots 实时通道使用 **SSE**（同源 `EventSource`，GET 免 CSRF）而非新开 WS；`/ws/terminal` 的 Origin 校验改为同源检查（Bots 不新增 WS 端点） |

### 11.10 残余风险

- **G4（外部 iframe 同源权限，未修复）**：第三方 iframe 面板仍以 `sandbox="allow-scripts allow-same-origin"` 运行在宿主同源下，可携带用户 Cookie+CSRF 头调用任意 `/api/*` 与插件 API；`permissions` 声明仅为展示，无运行时拦截。**缓解**：只安装来源可信的插件；Bots 作为内置 native 插件运行，不受此路径影响；长期方案是 iframe 改为不透明源 + 宿主按权限 RPC 代理。
- **G2 部分修复**：无多用户/租户隔离与 Token 细粒度 scopes；`X-Nebula-User-Id` 仅用于归属标注，不是授权依据。
- **Worker 同 OS 用户**：worker 进程可绕过 CLI 钩子直接读写宿主机文件或外连；v1 依赖 CLI 权限模式（safe/yolo）与部署侧隔离（独立低权限用户、systemd 加固、容器网络限制）。不要把 `yolo` 权限模式用于不可信任务。
- **Prompt injection**：无法根治，见 §11.7。
- **策略分类绕过**：编码/别名/脚本解释器（`python -c`、base64）可能规避字符串规则；解释器执行任意代码类命令应归 `high`/`deny`，但分类器不是完备的沙箱。
- **Worker 令牌泄漏**：令牌通过子进程环境传入，同用户进程理论上可读取该进程环境；通过短 TTL、dispatch 绑定、终态吊销与输出脱敏降低窗口；不要将令牌放入 argv、URL 或日志。
- **入站 Webhook 非匿名**：v1 的 `POST /webhooks/{hookId}/trigger` 仍需登录态 + 签名校验，外部系统需持有登录会话/API Token 并共享签名 secret；免登录公开回调前缀若在后续版本开放，须额外限流（60/min/hook）、nonce 持久化去重与独立 secret 轮换。
- **单连接 SQLite**：`wy_*` 与宿主共用 `MaxOpenConns(1)`，恶意/失控的并发写可能导致 `SQLITE_BUSY` 或请求延迟；写事务短小、清理分批。部署上不要对 Bots API 做无上限并发压测/暴露公网。
- **主密钥单点**：`CONSOLE_ENCRYPTION_KEY` 泄露等同 `wy_secrets` 全部失守，按 §3.2 轮换并重新录入。
- **实现待验证**：本节加固项（G1/G2/G5/G6 与 `wenyu-bots` 控制点）在代码合并后需以 `scripts/verify-wenyu-security.mjs`、`go test ./internal/plugins/... ./internal/api/... ./internal/wenyubots/... ./internal/agentrt/... -race` 与 `scripts/verify-core.mjs` 复核；若个别加固未随合并落地，应视为基线问题并按 08 设计的修复项补齐。
