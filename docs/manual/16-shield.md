# 16 安全卫士（宿主机安全防护）

内置插件 `server-shield`（「安全卫士」），功能大全「监控与安全」分类。它把 **NEBULA Console 所在的宿主机本身当作为一台服务器** 来管理和防护——无需先添加 SSH 主机。适用于 Linux 服务器（root 完整权限，`scripts/install-linux.sh` 默认安装）；Windows 宿主为只读/降级模式（页面顶部显示提示横幅）。

入口：Hub 卡片「安全卫士」或「更多 → 安全卫士」。面板顶部为 10 个页签，右侧为告警铃铛（SSH/安全事件数量）、防护总开关与刷新按钮；当前页签记忆在浏览器本地存储，刷新后保持。

![Hub 中的安全卫士卡片](../screenshots/shield/01-hub-card.png)

> **安全边界**：所有写操作先做参数与风险校验（防锁死），改动前自动备份并可回滚，全部写入审计 `shield-*`；不会回显密码/私钥/TOTP 密钥；不执行未经确认的危险操作。

## 1. 服务器安全（默认页签）

![服务器安全总览](../screenshots/shield/02-server-overview.png)

- **SSH 登录统计**：SSH 成功登录 / 失败尝试总数；今日 / 昨日 / 7 天成功（绿）与失败（红）比例条。失败数远超成功时提示疑似暴力破解。
- **SSH 防护**：总开关 +「配置」按钮；4 个指标卡：封锁的 IP 总数、连接失败总数、当前封锁 IP 数、当前连接失败次数。
- **最后登录信息**：最近一次 SSH 登录（IP/时间/端口/状态/用户）与最近一次面板登录（IP/时间/端口/状态/浏览器）。
- **安全评分**：0–100 分与等级（安全 ≥80 / 有风险 ≥60 / 不安全 <60），10 个评分项卡片（通过为绿色勾，未通过为红色叉，点击未通过项可打开对应的安全配置）：
  SSH 默认端口、密码复杂度策略、密码长度限制、SSH 登录告警、root 登录设置（推荐仅密钥）、SSH 防爆破、面板登录告警、面板登录动态口令认证（TOTP）、未登录响应状态码、面板开启 SSL。
- **安全配置弹窗**（右上「安全配置」按钮）：SSH 端口修改（重要，建议高位端口）、密码复杂度 1–4 级、密码最低长度、SSH 登录告警、SSH 防爆破、面板登录告警、面板登录动态口令、未登录响应状态码、面板 SSL。
- **最近 5 条 SSH 登录记录** / **最近 5 条面板登录记录** 表格。

![安全配置弹窗](../screenshots/shield/03-server-config-dialog.png)

## 2. SSH 管理

三个子页签：基础设置 / SSH 系统账号管理 / SSH 登录日志。顶部为 SSH 服务卡片（运行状态、自启、端口、启动/停止/重启/重载按钮）。

### 2.1 基础设置

- **SSH 密码登录** 开关、**SSH 密钥登录** 开关、**SSH 端口** 输入 + 保存、**Root 登录设置** 下拉（yes 可密码和密钥 / prohibit-password 仅密钥 / no 禁止 / forced-commands-only）、**Root 密码重置**（含弱密码检测提示，不显示明文）、最大认证次数、客户端保活间隔。
- **保存** 先展示配置 diff 预览对话框，确认后才写入独立 drop-in 文件 `/etc/ssh/sshd_config.d/99-nebula-shield.conf`，执行 `sshd -t` 校验，失败自动回滚并返回错误行，成功则 reload sshd。
- 「一键加固」：禁用 root 密码登录、禁用密码认证（若未检测到任何可用公钥会 409 提示「未检测到可用公钥，禁用密码登录可能导致无法登录」）、限制尝试次数、开启保活。
- **SSH 安全防护（防爆破）**：开关、配置（阈值/封禁时长）、日志（封禁历史）。

![SSH 基础设置](../screenshots/shield/04-ssh-basic.png)
![SSH 配置 diff 预览](../screenshots/shield/05-ssh-diff-dialog.png)

### 2.2 SSH 系统账号管理

- 账号表：用户名、UID、状态（正常/锁定、可 sudo、NOPASSWD）、密钥数量、最近登录与来源、备注、操作。
- **新建用户**：用户名、密码（或勾选自动生成随机强密码，仅一次性显示）、Shell、是否加入 sudo 组、可选初始公钥。密码经 stdin 传给 `chpasswd`，不进命令行参数。
- **修改密码 / 锁定解锁 / 删除**（删除需确认；禁止删除 root、UID<1000 的系统账号及当前运行用户）。
- **SSH 密钥**：列出 `~/.ssh/authorized_keys` 中每把公钥（类型、指纹、备注、是否停用、弱密钥标记），支持添加、删除、停用/启用、检测弱密钥（DSA、RSA<2048）。

![SSH 系统账号](../screenshots/shield/06-ssh-accounts.png)
![新建账号对话框](../screenshots/shield/07-ssh-acct-dialog.png)

### 2.3 SSH 登录日志

- 解析 `journalctl -u ssh/sshd` 或 `/var/log/auth.log`、`/var/log/secure`：成功（Accepted publickey/password）与失败（Failed password、Invalid user、认证失败、超过最大尝试）。
- 列表：IP:端口、用户、状态（登录成功/登录失败）、认证方式、时间。
- 筛选：全部 / 登录成功 / 登录失败；按 IP/用户搜索；分页。
- Top 失败 IP / Top 失败用户名；对某 IP 一键**封禁**（10 分钟/1 小时/永久）或**解封**；对有效会话**踢下线**（需确认）。

![SSH 登录日志](../screenshots/shield/08-ssh-logs.png)

## 3. 系统防火墙

- 自动识别后端：ufw → firewalld → nftables/iptables（后两者只读展示规则）；状态卡显示后端、是否启用、默认入站/出站策略、规则数。
- **启用/停用防火墙**：启用前校验 SSH 端口已放行，否则返回 409 并提供一键放行 SSH 端口。
- **规则管理**：规则表（动作 allow/deny/limit、方向、协议、端口、来源、备注、删除）；添加规则表单（动作、协议、端口/范围/逗号列表、来源 CIDR/IP 或 any、备注）。
- **防锁死**：若规则会阻断 SSH 端口（如 `deny 22/tcp from any`），返回 409 提示，需在确认对话框点击「仍然添加」才会强制应用。
- **模板**：一键放行 HTTP / HTTPS / SSH / 仅允许指定 IP 访问 SSH。
- **端口视角**：本机监听端口（端口、协议、地址、进程）与防火墙规则对照，标注「已监听未放行 / 已放行未监听」及高危端口（Redis/MySQL/Docker API 等）。
- **黑名单**：活动与历史封禁记录，手动封禁 IP、解封；限时封禁到期自动解封。

![系统防火墙](../screenshots/shield/09-firewall.png)
![防锁死 409 确认对话框](../screenshots/shield/09b-firewall-lockout-confirm.png)

## 4. 网站安全

从 Nginx 配置自动发现站点（`/etc/nginx/conf.d/*.conf`、`sites-enabled/*`，也可在插件设置中手动登记站点）。选择站点后进入子页签：

- **网站防火墙（WAF）**：开关、模式（仅记录 observe / 拦截 block）、规则复选（SQL 注入、XSS、路径穿越、命令注入、扫描器 UA、敏感路径 `/.git /.env /phpinfo.php`、危险方法、恶意 UA）；保存后生成 Nginx 片段（`conf.d/99-nebula-shield-<site>.conf` 与 `conf.d/99-nebula-shield-<site>.inc` 并自动在站点 server 块内插入 include），执行 `nginx -t` 校验，失败回滚；页面显示片段预览。
- **CC / 频率限制**：开关、每分钟请求数、burst、限速维度（IP/URI），生成 `limit_req_zone` 与 `limit_req`。
- **IP 黑白名单**：站点级 allow / deny IP 或 CIDR 列表。
- **防篡改**：建立文件基线（哈希 + 可选备份）；「扫描变更」列出新增/修改/删除的文件与风险等级（新增可执行脚本、上传目录变动为高风险）；可对修改/删除文件「恢复」到基线备份。
- **Webshell 检测**：扫描站点目录 PHP/JSP/ASP/SH 等文件，规则如 `eval($_POST)`、`assert`、`preg_replace /e`、`create_function`、`base64_decode + gzinflate`、命令执行 + 用户输入、动态 include、图片内嵌 PHP；显示路径:行号、命中规则、级别、代码片段；可**隔离**（备份后移出）或删除（需确认）。

![网站 WAF 片段预览](../screenshots/shield/10-web-waf.png)
![防篡改变更](../screenshots/shield/11-web-integrity.png)
![Webshell 检测](../screenshots/shield/12-web-webshell.png)

## 5. 安全检测

按需或定时执行的体检扫描，结果按严重级别展示：

- 检测类型：暴露面（公网高危服务端口 Redis/MySQL/PostgreSQL/Mongo/ES/Memcached/Docker API 等、`ip_forward`、docker.sock）、弱口令（空密码账号、root 可密码登录、配置文件中明文数据库密码——只显示路径与键名，不回显密码值）、Web 敏感文件（`.git/HEAD`、`.env`、`wp-config.php.bak`、`phpinfo.php`、`backup.sql`、`shell.php`、autoindex on）、基线检查、计划任务可疑项（`curl|sh`、base64 解码管道、`/dev/tcp`、`nc -e`）、恶意进程（挖矿、反弹 shell）与临时目录可执行文件。
- 点击「开始检测」运行；显示安全评分与高/中/低/信息数量；findings 列表含标题、详情、证据路径与修复建议。
- 可「忽略」某项（进入已忽略列表，可恢复），保留检测历史。

![安全检测](../screenshots/shield/13-detect.png)

## 6. 违规词检测

- 词库管理：内置示例词库（标注「示例词库，请按需维护」）+ 自定义词（添加、导入：每行或逗号分隔、启用/停用=排除、删除）；排除词列表。
- 扫描：选择站点或目录、文本扩展名（html/js/css/txt/json/xml/md/php 等），点击「扫描」：结果列出路径、行号、类别、词条、掩码后的上下文片段（敏感词以首尾字符加 `***` 展示）。
- 导出报告：CSV / JSON。

![违规词检测](../screenshots/shield/14-words.png)

## 7. PHP 网站安全

- 状态卡：PHP 版本（及是否 EOL）、FPM 运行状态、php.ini 路径、FPM pool 列表。
- php.ini 体检：expose_php、display_errors、allow_url_include、allow_url_fopen、open_basedir、session.cookie_httponly/secure、disable_functions 等危险配置，列出当前值与建议值。
- 一键修复：勾选要修复的项 → 预览 → 写入 `/etc/php/<ver>/fpm/conf.d/99-nebula-shield.ini`（`php-fpm -t` 校验后 reload）。
- 按站点隔离：为站点生成独立 FPM pool（独立用户、`open_basedir` 限定站点目录、禁用危险函数、独立上传临时目录）。
- 代码扫描：检测站点 PHP 文件中的危险函数与混淆代码。

![PHP 网站安全](../screenshots/shield/15-php.png)

## 8. 入侵防御

- 状态：开关、上次巡检/基线时间、监控路径（`/etc`、`/usr/bin`、`/usr/sbin`、`/usr/local/bin`、`/root/.ssh`、`/var/spool/cron`、`/etc/cron.d`、`/etc/systemd/system`）。
- **立即巡检**：首次建立文件完整性基线；之后比对发现新增/修改/删除（可执行文件、authorized_keys、cron、systemd unit 变动为高风险），以及新增 UID 0 账号、空密码、SUID 文件、可疑进程与父子关系（web 用户派生 shell、反弹 shell）、异常外联连接、持久化位置（`ld.so.preload`、`.bashrc` 可疑行、`rc.local`）。
- 事件列表：时间、类型、级别、标题、详情/证据；操作：**封禁 IP**、**结束进程**（仅限 web 用户且命令命中可疑特征）、忽略、标记已处理。
- 白名单：路径 / 进程 / IP 白名单避免误报。
- 可选定时巡检（间隔 ≥60 秒）。

![入侵防御](../screenshots/shield/16-intrusion.png)

## 9. 系统加固

- 检查项列表（按分类：ssh / sysctl / password / perms / audit / service / mac / auto-update）：每项显示当前值、期望值、风险级别、状态（已加固/未加固/未知/跳过），可勾选可自动修复项。
- **生成加固计划**：对话框列出将写入的文件内容/命令与 diff 预览，勾选后点击「应用」并二次确认。
- 应用时先备份被修改的文件，写入后重新检查；结果列表显示每项状态与备份 ID，可「回滚」到该备份。
- 典型项：sysctl 安全参数（`/etc/sysctl.d/99-nebula-shield.conf`）、SSH 加固（drop-in）、口令策略（`/etc/login.defs`、PAM pwquality/faillock）、文件权限（shadow/passwd/root/tmp sticky）、auditd 规则、journald 持久化日志等。
- 标记「不支持自动修复」的项仅给出建议，不做假操作；Windows 宿主检查项显示「未知/跳过」并说明。

![加固计划对话框](../screenshots/shield/17-hardening-plan-dialog.png)
![加固已应用](../screenshots/shield/18-hardening-applied.png)

## 10. 扫描感知

- 点击「分析扫描行为」：采集防火墙日志（ufw/iptables/nftables 拒绝记录）、内核日志、`ss` SYN_RECV 连接、SSH 认证失败来源、Nginx 访问日志，按源 IP 识别端口扫描（短时间访问多个端口）、SYN 扫描、SSH 暴力探测、Web 目录扫描。
- 结果：源 IP、类型、探测端口数、命中次数、首次/最近时间、严重级别；可一键**封禁**该 IP。
- 历史记录查看；可配置自动封禁开关与阈值。

![扫描感知](../screenshots/shield/19-scan-detect.png)

## 11. 告警与响应式

- 面板右上角告警入口显示未确认告警数；告警抽屉/列表可确认单条或全部确认。
- 告警可推送 Webhook（在插件设置 `notify_webhook` 配置 URL 与 Secret，请求头 `X-Nebula-Signature` 为 HMAC 签名）。
- 4 档分辨率无横向溢出；页签可横向滚动。

![告警](../screenshots/shield/20-alerts.png)
![1024 响应式](../screenshots/shield/21-responsive-1024.png)
![768 响应式](../screenshots/shield/22-responsive-768.png)
![390 手机响应式](../screenshots/shield/23-responsive-390.png)
![1440 响应式](../screenshots/shield/24-responsive-1440.png)
![刷新后页签保持](../screenshots/shield/25-after-reload.png)

## 12. 安全评分项与系统设置的联动

安全评分中的「密码复杂度」「密码长度」「SSH 登录告警」「面板登录告警」「未登录响应状态码」「面板 TOTP」「面板 SSL」会读取 [系统设置中心](15-settings-center.md) 的对应配置；两处修改保持同步。其余项读取宿主机 sshd 配置、fail2ban 状态与插件自身设置。

## 13. 演示 / 测试模式

环境变量 `NEBULA_SHIELD_FAKE=1` + `NEBULA_SHIELD_ROOT=<目录>` 时，安全卫士的所有读写都重定向到该临时目录（模拟 `/etc`、`/var/log` 等），不会改动真实宿主机——用于自动化验证与体验。真实宿主只读检查可运行 `node scripts/verify-shield.mjs --real`。
