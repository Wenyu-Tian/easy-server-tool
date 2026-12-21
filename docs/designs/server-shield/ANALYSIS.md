# 服务器安全防护产品截图拆解 & NEBULA Console 落地设计

> **截图编号说明**：按实际图片内容，`sec-25`=SSH 管理·基础设置，`sec-26`=SSH 系统账号管理（付费墙），`sec-27`=SSH 登录日志（付费墙，含顶部「SSH 服务」统计卡），`sec-28`=服务器安全总览，`sec-29`=「安全配置」弹窗，`sec-30`=入侵防御（付费墙），`sec-31`=系统加固（付费墙）。与任务文字里个别编号的描述略有出入，以下**以图片实际内容为准**。
> **仓库只读**：本次未修改任何文件。引用路径均基于 `/home/ubuntu/orca/workspaces/terminal-console/terminal-console`。

---

## A. 截图逐屏拆解

### A1. sec-25 — SSH 管理 → 基础设置（真实功能）

| 区块 | 控件 / 元素 | 推断行为与数据来源 |
| --- | --- | --- |
| 顶部子页签 | 基础设置（选中，绿色下划线）/ SSH 系统账号管理 / SSH 登录日志 | 同级子路由切换；后两者为付费墙 |
| SSH基础设置 卡片 | | |
| — SSH密码登录 | 开关（当前 **开**）+ 说明「允许使用密码进行SSH登录」 | 读写 `sshd_config` 的 `PasswordAuthentication`（当前值来自 `sshd -T`），切换后需校验+重载 sshd |
| — SSH密钥登录 | 开关（当前 **关**）+ 说明「允许使用密钥进行SSH登录」 | 读写 `PubkeyAuthentication` |
| — SSH端口 | 数字输入框「22」+ 内置刷新图标按钮 + 绿色「保存」+ 说明「当前SSH协议所使用的端口，默认为22」 | 读 `sshd -T \| port`；保存写 `Port` 并重载服务；刷新按钮=重新读取主机当前值 |
| Root设置 卡片 | | |
| — Root密码登录设置 | 下拉「yes - 可密码和密钥登录」 | 读写 `PermitRootLogin`（`yes` / `prohibit-password`（仅密钥） / `no` / `forced-commands-only`） |
| — Root密码 | 密码输入框（placeholder 请输入新密码）+ 随机/刷新图标按钮 + 绿色「重置」（输入为空时禁用态）+ 提示「修改后请及时保存，刷新页面会清空密码框」+ 橙色描边提示「修改密码会进行弱密码检测」 | 提交 root 新密码；前端做弱密码检测（或后端返回弱密码原因）；**明文不回显、不写入审计** |
| — Root密钥 | 绿色「查看密钥」+「下载」+ 提示「推荐使用密钥登录，关闭密码，安全性更高」 | 查看/导出 root 的密钥（推断为面板托管/生成的一对 root 密钥或 `/root/.ssh/authorized_keys`）；属高风险操作 |
| 安全功能 卡片 | | |
| — SSH登录告警 | 状态文字「告警通知未配置」（橙红）+ 绿色「设置登录告警」+ 说明（与上一行文案重复，疑为原产品 UI 瑕疵） | 未配置→弹告警配置/跳转告警通道；配置后显示已开启；数据来自面板告警通知配置 |
| — SSH安全防护 | 开关（开）+ 「配置」+「日志」+ 说明「结合fail2ban服务自动阻止恶意IP地址的攻击、暴力破解等行为；首次安装后，请手动刷新页面」 | 开关=fail2ban 对 sshd 的防护启停；「配置」=jail 参数（findtime/bantime/maxretry）；「日志」=f2b/sshd 日志查看 |
| 底部 | 链接「更多SSH安全设置请使用系统加固模块 >> 系统加固」 | 跨模块跳转（对应「系统加固」页签） |

**设计手法**：把「开关 + 配置 + 日志」三件套并列；危险操作旁放推荐语；把高级能力（账号管理、登录日志）放进子页签并用付费墙隔离。

---

### A2. sec-26 — SSH 系统账号管理（**付费墙 + 内嵌示意截图**）

- 页签：SSH系统账号管理（选中）。
- 付费墙区块：标题「SSH系统账号管理-功能介绍」；一段说明（创建/修改/删除 SSH 用户）；绿色「立即购买」；五个卖点：创建系统用户 / 修改系统用户密码 / 删除系统用户 / 记录日志 / 防入侵。
- 内嵌示意截图（非真实数据）：
  - 左侧菜单「概览」；上部复刻主界面 tab 与 SSH 开关条；按钮「添加用户」「系统用户」；
  - 表格列：**用户名 / 防入侵（开关） / 日志状态（开关） / 备注 / 操作**；
  - 行：`root`（备注「系统管理员用户(可登陆)」）、`www`（「www用户(不可登陆)」）、`bin`、`daemon`、`adm`、`lp`、`sync`、`shutdown`、`halt`、`mail`、`operator`、`games`、`ftp`、`nobody`、`systemd-network`…；防入侵开关多数关、日志状态开关多数开；操作列是「命令日志 / 编辑…」链接；
  - 底部说明：「开启防提权…」「不开启仅记录…」「默认只针对 www/redis/mysql」；最下方红字是消息推送插件版本提示（`2020-06-17` 前后版本）。
- **判定**：整个页签为付费墙，内嵌图是示意（有「立即购买」、demo 数据）。

---

### A3. sec-27 — SSH 管理页头 + SSH 登录日志（**顶部为真实功能，下方登录日志为付费墙**）

- 顶部（真实）：
  - 左卡「SSH服务」：开关（开）、绿色徽标「SSH服务已启用」、文字「当前状态: 运行中」→ 来自 `systemctl is-active ssh/sshd`；
  - 右卡：统计块「597 SSH成功登录」「67183 SSH失败尝试」+ 三条横条「今日 4 / 153」「昨日 6 / 172」「7天 597 / 67183」→ 近 7 天登录成功/失败计数（绿色=成功，红色=失败）。
- 子页签：SSH登录日志（选中）。
- 付费墙：标题「SSH登录日志-功能介绍」+ 说明「保障SSH服务器的安全性，发现和应对安全威胁。」+「立即购买」；四个卖点：SSH安全审计 / SSH登录溯源 / SSH暴破记录 / SSH入侵分析。
- 内嵌示意截图：
  - 左侧菜单「SSH登录日志」；
  - 工具栏：「导出日志」按钮；筛选按钮组「全部 / 登录成功 / 登录失败」；搜索框「请输入IP/用户名」+ 放大镜；
  - 表格列：**IP地址:端口 / 归属地 / 用户 / 状态 / 操作时间**；
  - 行示例：`125.93.*.*.* | 电信 中国/广东 东莞 | root | 登录成功 | 2021-06-27 11:35:58`、`180.101.88.250:13154 | 电信 中国/江苏/连云港 | root | 登录失败`…（IP 打码、含归属地、红/绿状态色）；
  - 底部分页「下一页 第 页」。
- **判定**：登录日志页的表格是 demo 截图（2021 年日期、IP 打码）；顶部统计是真实数据。

---

### A4. sec-28 — 服务器安全总览（**真实功能**）

- 顶栏 10 个页签：系统防火墙 / SSH管理 / 服务器安全（选中）/ 网站安全 / 安全检测 / 违规词检测 / PHP网站安全 / 入侵防御 / 系统加固 / 扫描感知。
- 区块：
  1. **统计卡（左）**：597 SSH成功登录 / 67183 SSH失败尝试 + 今日(4/153)、昨日(6/172)、7天(597/67183) 双色条。
  2. **最后登录信息（右）**：
     - SSH登录：状态「成功」+ IP `125.45.203.197` + 时间 `2026-12-21 21:18:39` + 端口 `55412`；
     - 面板登录：状态「成功」+ IP `117.181.50.229` + 时间 `2026-12-21 11:45:14` + 端口 `36948`。
  3. **SSH防护（左中）**：开关（开）+「配置」+「查看详情」链接；4 个指标卡：**9 封锁的IP总数 / 1821 连接失败总数 / 1 当前封锁IP数 / 0 当前连接失败次数**（对应 fail2ban 的 total banned / total failed / currently banned / currently failed）。
  4. **安全评分卡**：`30/100 不安全` + 右侧绿色「安全配置」（齿轮）→ 打开 sec-29 弹窗。10 个评分项（红色 ✗ = 未通过，绿色 ✓ = 通过）：
     - ✗ SSH默认端口 — 修改SSH默认端口，提高服务器安全性
     - ✗ 密码复杂度策略 — 启用密码复杂度检查，确保密码安全
     - ✓ 密码长度限制 — 设置最低密码长度要求
     - ✗ SSH登录告警 — SSH登录时发送告警通知
     - ✗ root登录设置 — 推荐仅允许密钥登录
     - ✓ SSH防爆破 — 防止SSH暴力破解攻击
     - ✗ 面板登录告警 — 面板登录时发送告警通知
     - ✗ 面板登录动态口令认证 — 启用TOTP动态口令增强安全性
     - ✗ 未登录响应状态码 — 设置未登录访问时的HTTP响应状态码
     - ✓ 面板开启SSL — 启用HTTPS加密传输（设置会重启面板）
  5. **SSH最近5条登录记录**（左）+「查看更多」：列 **IP地址 / 登录时间 / 端口 / 状态 / 用户**（如 `58.191.43.91 | 2026-12-21 22:53:56 | 42704 | 失败 | root`）。
  6. **宝塔面板最近5条登录记录**（右）：列 **IP地址 / 登录时间 / 端口 / 状态 / 浏览器**（`117.181.50.229 | 2026-12-21 11:45:14 | 36948 | 成功 | Chrome`）。列名暴露了产品品牌（宝塔面板）。
- **设计手法**：**评分卡（可量化、红绿对比制造改进动机）+ 总览页做“安全态势首页”**；分数阈值文字「不安全」；通过项也展示，形成清单式引导。

---

### A5. sec-29 — 「安全配置」弹窗（**真实功能**，对应总览的「安全配置」按钮）

- 标题「安全配置」+ 右上 X；内容区可滚动；每个配置项是一张独立卡片（标题+推荐语、右上控件、下方说明）。
- 卡片自上而下：
  1. **SSH端口修改（推荐：使用高位非22端口）** + 橙色「重要」徽标 + 输入框「22」+ 刷新图标 + 绿色「应用」；说明「修改SSH默认端口,避免恶意扫描」。
  2. **密码复杂度（推荐：使用大于3的等级）**：说明「启用密码复杂度检查，当前复杂度等级会包含 数字、大写字母、小写字母、特殊字符 其中 1 种字符类型」；滑块「复杂度等级:」4 段，当前 1，右侧显示 `1/4`。
  3. **密码长度限制（推荐：使用9-20位的密码）**：右侧「最低长度:」输入框「9」+「位」+ 绿色「设置」；说明「设置最低密码长度要求」。
  4. **SSH登录告警（推荐：开启SSH登录告警）**：右侧「未配置」+ 绿色「配置告警」；说明「SSH登录时发送告警通知」。
  5. **SSH防爆破（推荐：开启防SSH破解）**：开关（开）；说明「开启后后台进行部署,防止暴力破解攻击」。
  6. **面板登录告警（推荐：开启面板登录告警）**：右侧「未配置」+「配置告警」；说明「面板登录时发送告警通知」（截图底部被截断，后续项应对应总览里的面板 TOTP、未登录响应状态码、面板 SSL）。
- **设计手法**：**一键配置弹窗**——把评分项里所有“未通过”项集中到一个弹窗，每项自带“推荐值”和当前状态，用户不必在多个页签间跳转。

---

### A6. sec-30 — 入侵防御（**付费墙 + 内嵌示意截图**）

- 顶栏可见部分：网站安全 / 安全检测 / 违规词检测 / PHP网站安全 / 入侵防御（选中）/ 系统加固 / 扫描感知。
- 付费墙：标题「入侵防御-功能介绍」；说明「原防提权，防御大多数的入侵提权攻击造成的挂马和被挖矿,有效拦截webshell执行提权,并及时告警通知」；按钮「产品预览」（描边）+「立即购买」（绿色）；卖点：违规词内容检测 / 网页内容修改检测 / 输出检测报告。
- 内嵌示意截图：左侧菜单 **概览 / 进程白名单 / 操作日志**；表格列 **用户 / 总次数 / 当日次数 / 防提权（开关） / 日志状态（开关） / 备注 / 操作（命令日志）**；行：`www`（总次数 16 红色，当日 0，防提权开，日志状态开，备注「web启动用户(不可登陆)」）、`root`（0/0，防提权关，日志状态开，「系统管理员用户(可登陆)」）、`bin`、`daemon`、`adm`、`lp`、`sync`（日志状态关）、`shutdown`、`halt`、`mail`、`operator`、`games`…；底部说明：「开启防提权，系统会针对该用户操作命令进行限制，并记录跟踪」「不开启防提权，系统只针对该用户操作过的命令做记录跟踪」「目前防提权默认只针对www,redis,mysql操作引起的提权问题进行处理」+ 红字版本提示。
- **判定**：整页为付费墙，内嵌图是示意。**“防提权/拦截”需要主机端 agent/内核能力**，这是后面 E 节的关键取舍点。

---

### A7. sec-31 — 系统加固（**付费墙 + 内嵌示意截图**）

- 顶栏：… 入侵防御 / 系统加固（选中）/ 扫描感知。
- 付费墙：标题「系统加固-功能介绍」；说明「提供灵活的系统加固功能，防止系统被植入木马，支持服务器日志审计功能」；「立即购买」；卖点：阻止系统被植入木马 / 加固系统安全配置。
- 内嵌示意截图：左侧菜单 **防护配置 / 封锁IP（选中）/ 操作日志**；顶部 `IP地址` 输入框 + 绿色「添加」；表格列 **IP地址 / 解封时间 / 操作**；行：`127.0.0.1 | 2023/06/21 12:06:12 | 立即解封`、若干打码 IP `永久 | 立即解封`；底部说明：「【封锁IP】此处封锁的IP仅针对SSH服务，即被封锁的IP将无法连接SSH」「【添加】手动添加的封锁IP，解封时间为永久，只能手动解封！」。
- **判定**：付费墙 + 示意。值得注意的是：**手动封锁会自动带上“永久、仅手动解封”的语义**。

---

### A8. 截图体现的产品设计手法（汇总）

| 手法 | 体现 | 对 NEBULA 的启发 |
| --- | --- | --- |
| 安全评分卡 | 总览 `30/100 不安全` + 10 项红绿清单 | 用可量化分数驱动用户完成配置；每项可点即修复 |
| 一键（安全）配置弹窗 | sec-29 把评分项集中到弹窗，每项带「推荐」 | 评分项右侧直接给修复入口，弹窗内就地改 |
| 免费 / 付费分层 | 基础设置、总览、安全配置免费；账号管理、登录日志、入侵防御、系统加固付费墙 | NEBULA 内置插件建议**全部免费**，不设立即购买；无法实现的能力用「当前模式不支持（需主机端 Agent）」明示，而不是伪装成付费 |
| 子页签隔离 | SSH 管理下三个子页签，仅第一个可用 | 面板内用 顶层 Tab + SSH 子页签；不可用页签不要假装有开关 |
| 统计数据前置 | 顶栏/总览只放成功/失败计数与条带 | 先给“态势”，再给“明细” |
| 危险操作提示 | 「重要」徽标、推荐语、弱密码检测、修改后及时保存 | 必须加**防锁死校验 + 自动回滚 + 二次确认**，比原产品更严（因为 NEBULA 自身靠 SSH 连主机） |
| 品牌文案 | “宝塔面板最近5条登录记录” | NEBULA 用「NEBULA 控制台登录」 |
| 状态/文案不一致 | sec-25 SSH登录告警下重复了推荐语 | 实现时文案逐项核对 |

---

## B. 汇总功能地图

> 10 个顶栏页签里，截图只展开了 **SSH管理**、**服务器安全** 以及 **入侵防御 / 系统加固** 的付费墙；其余页签仅见名称，按名称推断能力并标注「截图未展示」。后台列为通用专业产品的做法；是否纳入 NEBULA 见末列及 C/D 节。

| 功能域（页签/子页） | 子功能 | 界面要素 | 后台需要做什么（命令 / 配置文件 / 日志源 / 数据表） | 安全注意事项（防锁死、回滚、权限、审计） | NEBULA 本期 |
| --- | --- | --- | --- | --- | --- |
| **SSH管理 → 基础设置** | SSH 服务状态 | 开关、已启用徽标、「运行中」 | `systemctl is-active ssh\|sshd`（Debian/Ubuntu 单元 `ssh`，RHEL 为 `sshd`）；`systemctl is-enabled`；`ss -ltnp` | **不要提供停止 SSH 服务的写操作**：NEBULA 自身正通过 SSH 管理主机，停掉即刻失联。仅展示；如必须，需 `systemd-run --on-active=60 systemctl start ssh` 兜底+强确认 | 只读展示 |
| | 密码登录 / 密钥登录 | 两个开关 | 读：`sudo -n sshd -T`（回退解析 `/etc/ssh/sshd_config` + `sshd_config.d/*.conf`）；写：drop-in `/etc/ssh/sshd_config.d/00-nebula-shield.conf`；`sshd -t`；`systemctl reload ssh` | 防锁死：保存的主机凭据是密码→禁止 `PasswordAuthentication no`；是密钥→禁止 `PubkeyAuthentication no`；写前备份 `/etc/ssh/nebula-shield-backups/<ts>/`，校验失败自动还原 | **P1 受控写入** |
| | SSH 端口 | 输入框+刷新+保存 | 读：`sshd -T \| awk '/^port/{print $2}'`；写：`Port`；防火墙 `ufw allow`/`firewall-cmd --add-port`；SELinux `semanage port -a -t ssh_port_t -p tcp`；`ss -ltnH sport = :<new>` 查占用 | 工单式：先开新端口→改配置→`sshd -t`→`reload`→插件用新端口自连验证→`systemd-run --on-active=300` 自动回滚；确认后更新已保存主机端口；云安全组不归插件管，需提示用户放行 | **P1** |
| | Root 登录设置 | 下拉（yes / 仅密钥 / no / forced-commands-only） | `PermitRootLogin`；逐用户有效值：`sshd -T -C user=root,host=localhost,addr=127.0.0.1`（旧版 OpenSSH 不支持则忽略） | 凭据用户是 root 时：`no` 一律拒绝；`prohibit-password` 仅在登录方式为密钥且 `/root/.ssh/authorized_keys` 非空时允许 | **P1** |
| | Root 密码重置 | 密码框+重置+弱密码检测提示 | `printf '%s' <b64> \| base64 -d \| sudo -n chpasswd`（走 stdin，不上命令行）；弱密码检测在插件 Go 侧做（长度/字符类/常见词/与用户名相同） | 明文绝不入审计/日志/前端存储；成功后提示“已保存主机凭据可能失效，请同步修改主机记录中的 root 密码”；限速 | **P1** |
| | Root 密钥 查看/下载 | 查看密钥、下载按钮 | `sudo -n cat /root/.ssh/authorized_keys`（统计条目、类型、指纹 `ssh-keygen -lf -`、注释）；可选列出 `/root/.ssh/id_*.pub` | **只导出公钥/指纹，不导出私钥**；查看需二次确认+审计；更推荐“把 NEBULA 生成的公钥追加到 authorized_keys”而非持有 root 私钥 | **P2**（仅公钥/指纹） |
| | SSH 登录告警 | 未配置/已配置 + 设置登录告警 | 插件告警配置（webhook / 浏览器通知）+ 轮询登录事件触发；n 天内... | 告警内容不含密码/命令；登录失败告警按 IP 聚合防风暴；webhook 5s 超时、3 次重试、HMAC 签名 | **P1** |
| | SSH 安全防护（fail2ban） | 开关 + 配置 + 日志 | 写 `/etc/fail2ban/jail.d/nebula-shield-sshd.local`（`[sshd] enabled=true backend=systemd maxretry=5 findtime=10m bantime=1h`）；`fail2ban-client reload/status/get`；复用 `internal/monitor/f2b.go` 的 `F2BStatus/F2BJailDetail/F2BConfig/F2BAction` | 所有命令 `sudo -n`；jail 名/IP 校验；不封回环与自身 IP；已有 `monitor-center` 安全防护页，避免两个开关打架（本插件只做编排，状态复用 monitor） | **P1** |
| **SSH管理 → SSH系统账号管理** | 账号清点（只读） | 表格：用户名/UID/Shell/可登录/备注/操作 | `getent passwd`、`getent group sudo wheel admin`、`passwd -S <user>`（锁定/无密码状态）、`grep -cE '^(ssh-\|ecdsa-\|sk-)' ~user/.ssh/authorized_keys`、`/etc/shadow` 哈希前缀（`$6$`/`$y$`/`!`） | 只读不写；不返回 shadow 哈希原文，只返回算法与锁定标志 | **P0 只读** |
| | 创建/改密/删除系统用户 | 添加用户、编辑、删除 | `useradd`/`chpasswd`/`userdel -r`（或锁定 `usermod -L` 而非删除） | 极危险：可能删掉运行中服务的账号或锁死；不建议 P0/P1 提供，若做须强确认、禁止 root/系统账号、优先“锁定”而非删除、完整审计 | 不做 |
| | 防入侵 / 日志状态开关 | 每行两个开关 | 真实“防提权/命令日志”需主机端 agent（eBPF/ptrace/auditd）；无 agent 只能落库“期望状态”，无强制力 | 界面必须明确标注「仅声明，不拦截」 | **P2 仅声明** |
| **SSH管理 → SSH登录日志** | 统计（今日/昨日/7天 成功/失败） | 双色统计条、数字 | `journalctl -t sshd --since '7 days ago' -o short-iso --no-pager`（回退 `/var/log/auth.log` 或 `/var/log/secure`）按行正则统计；增量游标入表 | 大日志量主机需限幅（`tail -n`/时间窗）；时区统一处理；日志可能被篡改（非安全级证据） | **P0** |
| | 日志列表 | 表格：IP:端口/归属地/用户/状态/操作时间；筛选 全部/成功/失败；搜索 IP/用户；分页；导出 | 解析 `Accepted <method> for <user> from <ip> port <p>`、`Failed <method> for (invalid user )?<user> from <ip> port <p>`、`Invalid user <u> from <ip>`；成功登录另可用 `last -i -F`（wtmp）校对 | 分页/搜索在服务端 SQL；导出 CSV 防公式注入（前缀 `'`）；归属地无离线库时显示「—」或仅标「内网/公网」，不调外部 GeoIP API | **P0** |
| **服务器安全（总览）** | 统计/最后登录/指标卡/评分/最近5条 | 见 A4 | 聚合：SSH 统计+最近登录（`ss_login_events` / 实时探测）；面板登录来自宿主 `audit_events`（`type='auth'`, `meta.action` ∈ `login`/`login_failed`）；f2b 指标来自 `F2BStatus`（jails 汇总） | 评分只做建议；面板登录的 IP 若直接暴露在公网可被 `X-Forwarded-For` 伪造（见缺口） | **P0** |
| **安全配置弹窗** | 端口/复杂度/长度/登录告警/防爆破/面板告警/TOTP/未登录状态码/SSL | 见 A5 | 密码复杂度：`/etc/security/pwquality.conf` + `pwquality.conf.d/99-nebula-shield.conf`（`minlen`, `minclass`, `dcredit/ucredit/lcredit/ocredit`）；检查 `/etc/pam.d/common-password` 是否含 `pam_pwquality`/`pam_cracklib`；长度也可同步 `/etc/login.defs` 的 `PASS_MIN_LEN`（注意只对 `useradd`/PAM 旧路径生效，现代发行版以 pwquality 为准） | 改完写备份；无 `libpam-pwquality` 时返回明确错误而不是静默；面板 TOTP/告警是 NEBULA 自身，不是远端主机 | **P1** |
| **入侵防御** | 概览/进程白名单/操作日志 | 按用户：总次数/当日次数/防提权/日志状态/备注/命令日志 | 真实实现需主机端 agent 拦截 `execve`/`setuid` 或 auditd+eBPF；只读替代：`auditd` 的 `ausearch -m EXECVE`（需 root 且 auditd 已装）、或 `~/.bash_history`（不可靠） | **无 agent 不能实时拦截**；页面须标注“仅监测/不支持”，不得误导 | **P2 能力页** |
| **系统加固** | 防护配置 | （截图未展示子项） | 基线加固：`sysctl`、`/etc/modprobe.d`、文件权限等（需 agent 或批量 SSH 脚本） | 高风险，逐项确认+回滚 | 不做 |
| | 封锁 IP | 输入 IP+添加；表：IP/解封时间/操作；说明“仅 SSH、永久需手动解封” | 复用 fail2ban：新建自定义 jail `/etc/fail2ban/jail.d/nebula-shield.local`（`[nebula-shield] enabled=true filter=sshd logpath=... maxretry=999999 bantime=-1 action=iptables-allports` 之类，仅承载手动 ban；或手动 `fail2ban-client set nebula-shield banip <ip>`）；插件表 `ss_blocklist` 记录意图并对账 | 禁止封锁回环/保留/组播/当前操作者 IP/已保存主机地址；`monitor.F2BAction` 已禁止自动封 `sshd` 系统 jail；自定义 jail 上允许 ban；写操作审计 | **P2** |
| | 操作日志 | 表格 | 读 `ss_change_history` + 宿主 `audit_events` | 与审计页一致 | **P2** |
| **系统防火墙**（截图未展示） | 规则增删/端口放行 | 推断：规则表+开关 | `ufw`/`firewall-cmd`/`nft`/`iptables` | 易锁死；只作为后续独立模块 | 不做 |
| **网站安全**（未展示） | 目录权限、webshell、备份 | 推断 | nginx 配置检查、文件权限扫描 | — | 不纳入（nginx/nginx-ssl/ngstats 部分覆盖） |
| **安全检测**（未展示） | 基线/漏洞扫描 | 推断 | 本地脚本/包版本比对 | — | 不做 |
| **违规词检测**（未展示） | 内容扫描 | 推断 | 站点内容关键词匹配 | — | 不做 |
| **PHP网站安全**（未展示） | php.ini 加固、版本 | 推断 | `disable_functions`、`open_basedir`、PHP 版本 | — | 不做 |
| **扫描感知**（未展示） | 扫描源识别 | 推断 | 分析 nginx/sshd 日志中 404 频次、端口探测 | — | 不做（可选后续 ngstats 扩展） |

---

## C. 与本项目（NEBULA Console）的差距分析

### C1. 已有可直接复用 / 已覆盖

| 领域 | 现有实现（文件/函数） | 能覆盖什么 |
| --- | --- | --- |
| 登录鉴权 / 会话 / API Token | `internal/auth/auth.go`（`MinPasswordLen=8`、`ValidatePassword`、`ChangePassword`、`ResetPassword`、`GeneratePassword`）；`internal/auth/sessions.go`（`Session` / `SessionView` 含 IP/UA/createdAt/lastSeenAt/expiresAt）；`internal/auth/tokens.go`（`nb_` 前缀、只存 SHA-256）；`internal/api/auth.go`（`handleAuthLogin`/`handleAuthPassword`/`loginClientIP`/`sessionCookieSecure`）；`internal/api/auth_middleware.go`（`authWrap`） | 面板登录记录的数据源（`audit_events` type=`auth`）、登录限速基础、会话踢下线；**可作为「面板登录告警 / TOTP / 最近登录」的宿主** |
| 登录限速 | `internal/auth/ratelimit.go`（`LoginLimiter`：10 分钟窗口内连续 5 次失败锁 60 秒，按 `loginClientIP`） | 面板登录防爆破已具备（对应评分项 SSH防爆破 的面板侧） |
| 安全响应头 / HTTPS 识别 | `internal/api/security.go`（`setSecurityHeaders`、`isHTTPSRequest`、`hostCSP`/`pluginCSP`、`applyBodyLimit`）；`cmd/nebula/main.go` 仅 `ListenAndServe` 明文 | 未登录 `/api/*` 返回 401 JSON（`authWrap` step 4）；HTTPS 检测可用于「面板开启SSL」评分；**无内置 TLS 监听** |
| 审计 | `internal/store/audit.go`（`AppendAudit`/`ListAudit`，保留 2000 条）、`internal/store/redact.go`（`RedactAuditMeta`/`RedactAuditText` 自动脱敏）；`internal/audit/` 目录为空（实际实现在 store） | 记录所有安全操作；注意**不要记录密码/私钥** |
| SSH 连接与主机密钥 | `internal/sshpkg/ssh.go`（`Dial`、`Conn.Exec`、`Options.HostKeyPolicy`、`DescribeError`）、`internal/sshpkg/pool.go`（`DefaultPool().Get`）、`internal/sshpkg/hostkey.go`（TOFU 指纹）、`internal/api/sshkeys.go`、`internal/store/sshkeys.go`（kv `ssh_hostkeys.json`）、`components/hosts/HostKeyPanel.tsx` | 所有远端探测/写入都走同一套连接与指纹校验；`host/port` 变化会清旧指纹重记（见 `docs/GO-security-ssh.md`） |
| fail2ban 管理 | `internal/monitor/f2b.go`（`F2BStatus`、`F2BJailDetail`、`F2BConfig`、`F2BAction`、`IsSystemJail`、`ValidateIP`、`ValidateJailName`、`ParseF2B*`）；`internal/monitor/handler.go` 路由 `/f2b/status|/f2b/action|/f2b/jail|/f2b/config`；`components/panels/monitor/F2BTab.tsx`；`internal/monitor/builtin.go` 贡献 `fail2ban` 软件中心工具 | SSH 安全防护开关的底层、封锁 IP 的 ban/unban 能力、jail 配置只读展示、状态指标卡数据源 |
| 远端命令执行范式 | `internal/monitor/ops.go`（`Runner` 接口、`sshRunner`、`execChecked` 识别 exit 97/`NEBULA_NEED_SUDO`、`ShellQuote`）、`internal/monitor/engine.go`（`openHost(hostID)` 解凭据+连接池、`Deps.NewRunner`/`Deps.Dial` 测试钩子）、`internal/monitor/scripts.go`（KEY=VALUE 解析） | 新插件的 SSH runner、sudo 检查、单次往返脚本解析、离线单测注入 |
| 远程配置写入 + 校验 + 回滚 | `internal/nginx/scripts.go`（`shSudoCheck`、`shReloadSnippet`）、`internal/nginx/operations.go`（`writeTempFile` 走 stdin base64 + `umask 077` + `chmod 600`；`SaveSite`/`SaveConfig`/`ToggleSite` 备份→`nginx -t`→失败回滚→reload） | 写 sshd/pwquality 配置的标准流水线直接照搬 |
| 证书 / HTTPS / 日志统计 | `internal/ngssl`（证书签发/续期/`ForceHTTPS`）、`internal/nginxwiz`（备份回滚）、`internal/ngstats`（access log 统计） | 网站安全/面板 SSL 的邻近能力（不直接做 SSH） |
| 远程 systemd timer | `internal/cronmgr` | 若需在远端排“延迟回滚”任务可参考其 systemd-run / unit 写法 |
| 策略/凭据封装 | `internal/wenyubots/policy.go`（命令分类 deny/high/low/medium 与审批规则）、`internal/crypto/crypto.go`（`EncryptSecret`/`DecryptSecret`，`enc:v1:` AES-256-GCM）、`internal/wenyubots/secrets.go` | TOTP 密钥、Webhook 密钥加密落库；命令风险分类思路可借鉴（Wenyu 仅本机执行，不直接用于远端） |
| native 插件宿主 | `internal/plugins/builtin/builtin.go`（`Register`、`RegisterNative`（支持 `func(Deps) http.Handler`）、`RegisterLifecycle`、`RegisterPublicAPI`、`Deps{DB,BaseURL,HostCreds,Audit,DataDir,Version}`、`DBHandle.Generation()`）；`internal/wenyubots/schema.go`（幂等 DDL + `kv`）；`internal/wenyubots/app.go`（`ensureSchema`/`Health`）；`components/plugins/nativePanels.tsx`（`NATIVE_PANELS`）；`components/plugins/PluginPanelHost.tsx`（`NativePanelProps{hosts,hostId,onNotify,onNavigate,...}`） | 新插件一整套骨架；参考 `monitor-center`（JSON 存储）与 `wenyu-bots`（SQLite 表）两种范例 |
| Hub/导航/元数据 | `components/hub/HubView.tsx`（`PLUGIN_PANEL_DEFAULTS`、`ICON_MAP`、`HUB_CATEGORY_ORDER` 含 `monitor`=「监控与安全」）、`components/hub/HubGlyph.tsx`（`HUB_GLYPH_IDS`）、`components/layout/ConsoleShell.tsx`（`PLUGIN_ICONS`）、`components/CommandPalette.tsx`（`PALETTE_PLUGIN_ICONS`）、`internal/plugins/panelmeta/panelmeta_test.go`、`scripts/verify-hub-meta.mjs`（`BUILTIN_PANELS` 10 项） | 新面板接入清单（见 D） |
| 面板 Tab 持久化 | `docs/GO-hub-panels.md`（`settings.ui.panelTabs.<key>`） | 新面板顶层 Tab 持久化 |
| 远端主机态势 | `internal/api/dashboard.go`（`/api/dashboard/overview`、`/api/dashboard/host-stats` 远端 `uptime; free -m; df -h /`）、`internal/api/sysinfo_unix.go` | 复用其主机选择/指标展示风格 |
| 配置 | `internal/config/config.go`（env 开关、`TestHooks`/`NEBULA_TEST_HOOKS`、`SSHHostKeyPolicy`） | 新插件测试开关 `NEBULA_SHIELD_TEST` |

### C2. 缺口清单（NEBULA 当前完全没有）

1. **sshd 配置读取与安全写入**：无 `sshd -T`/`sshd_config.d` 解析、无 `sshd -t` 校验、无 `PermitRootLogin`/`PasswordAuthentication`/`PubkeyAuthentication`/`Port` 的读写，也没有远端配置备份/回滚。
2. **SSH 登录日志采集与解析**：无 `journalctl -t sshd` / `/var/log/auth.log` / `secure` / `wtmp` / `btmp` 采集；无 SSH 成功/失败统计与分页明细；无登录事件表。
3. **安全基线评分**：无 10 项评分模型、无“安全配置”一键弹窗。
4. **SSH 登录告警**：NEBULA 的登录/终端连接审计只写本地 `audit_events`，没有“有人 SSH 登录了主机就通知我”的能力（monitor-center 只有指标阈值告警）。
5. **面板登录告警**：登录仅写 `audit_events`，无 webhook/浏览器通知。
6. **面板 TOTP 二次验证**：全仓库无 TOTP/2FA 代码；仅有密码 + 限速 + 会话。
7. **面板密码复杂度策略**：`auth.ValidatePassword` 只检查长度 ≥8，无字符类别/复杂度等级/常见弱密码检查；更无“面板自身密码策略”配置。
8. **远端系统密码策略读写**：无 `pwquality.conf`、`/etc/pam.d/common-password`、`/etc/login.defs` 的探测或写入。
9. **远端系统账号清点**：无 `/etc/passwd`、`passwd -S`、`authorized_keys` 统计；无 root 密钥查看。
10. **手动 IP 黑名单 / 永久封锁**：`monitor/f2b.go` 只提供对现有 jail 的 ban/unban，且禁止 ban 系统 jail；没有自定义 jail 的编排，也没有 `ss_blocklist` 意图表。
11. **SSH 防爆破开关编排**：monitor 只能展示/操作现有 fail2ban，不能“没装时引导装、没开时写 jail.d 开启、调参数”。
12. **面板未登录状态码配置**：现固定返回 401 JSON（静态页返回 SPA 200）；没有可配置 401/404 的开关。
13. **NEBULA 自身 TLS 监听**：Go 进程不支持证书监听，只能反代；「面板开启SSL」只能按请求头判断。
14. **本机/远端防提权、进程白名单、命令审计、防篡改、webshell、违规词、扫描感知**：完全没有；agent-less 模式也无法真正实现（见 E）。
15. **多主机安全态势聚合**：dashboard 只有 CPU/内存/磁盘等主机指标，无“多主机安全评分总览”。

### C3. NEBULA 特点带来的约束（设计前提）

- **Go 单二进制 + go:embed SPA + SQLite（`nebula.db`，`kv`/`meta`/各业务表）**：安全数据应落在主库 `ss_*` 表（自动纳入 `VACUUM INTO` 备份），**不要在 `<DataDir>` 顶层放新 JSON**（`verify-core.mjs` 断言空数据目录顶层仅 `nebula.db*`/`logs/`/`backups/`；monitor 的 JSON 是懒创建的历史做法，新插件不要跟）。
- **无 agent、仅对已保存主机的 SSH**：所有写操作都要 `root` 或 `sudo -n`（`NEBULA_NEED_SUDO` 中文错误）；所有“实时拦截”类能力都不成立，只能做到“轮询探测 + 登录后事后告警 + 配置基线”。
- **内置 native 插件体系成熟**：`internal/<name>` + `components/panels/<name>` + `nativePanels.tsx` + Hub 元数据 + `panelmeta_test.go` + `verify-hub-meta.mjs` 都要同步登记。
- **默认首页是 Hub 仪表盘**：用户通过「功能大全」→「监控与安全」卡片（`nav-plugin-server-shield` / `hub-card-plugin-panel:server-shield:server-shield`）或命令面板进入。
- **单管理员 + 可选登录鉴权**：`NEBULA_AUTH_DISABLED=1` 时 `/api/auth/*` 返回假数据、中间件放行；新插件端点自动被 `authWrap` 保护（插件无需自己鉴权）。插件“面板自身安全”评分在鉴权关闭时应显式标注「鉴权已禁用（仅测试环境）」。
- **Windows 桌面端（`cmd/nebula-desktop`）**：Go 后端 + WebView2，无 Linux 服务；插件只走远端 SSH 即可跨平台；但 `systemd-run` 等远端能力要求目标主机是 systemd Linux。

---

## D. 落地设计建议

### D0. 总体结论

**新增一个内置 native 插件 `server-shield`（「安全卫士」）**，把「服务器安全总览 + 安全配置弹窗 + SSH 管理（基础设置 / 账号只读 / 登录日志）+ 面板自身安全 + 系统加固（封锁 IP）」收拢在一个面板里；**不复制原产品的 10 个顶栏**，也**不做付费墙**；对“入侵防御”类 agent-less 做不到的能力，单独放一个「入侵防御」页签做**能力边界说明 + 只读线索**，绝不伪装成可拦截。

#### 插件元数据（照 `monitor-center` / `wenyu-bots` 约定）

| 项 | 建议值 |
| --- | --- |
| 插件 ID / 名称 | `server-shield` / 「安全卫士」 |
| Go 包 | `internal/shield`（`package shield`）；接线文件 `internal/api/shield_builtin.go`：`import _ "github.com/nebula-console/nebula/internal/shield"` |
| 面板 | `{ID:"server-shield", Title:"安全卫士", Icon:"Shield", Type:"native", Entry:"ServerShieldPanel", Order:69, Category:"monitor", Color:"#14b8a6", Description:"SSH 安全基线 · 登录审计 · 安全评分 · 防爆破"}`（description ≤120 字） |
| 前端组件 | `components/panels/shield/ServerShieldPanel.tsx`（+ `OverviewTab.tsx`、`SshTab.tsx`、`LoginLogs.tsx`、`AccountsTab.tsx`、`SecurityConfigDialog.tsx`、`IntrusionTab.tsx`、`HardeningTab.tsx`、`types.ts`）；数据层 `lib/panels/shield/api.ts` |
| API 前缀 | `/api/plugins/server-shield/api`（native handler 看到相对路径；`GET /` 自描述；未命中 404 `{"error":"接口不存在"}`；错误统一 `{"error":"中文"}`；`Cache-Control: no-store`） |
| 数据表前缀 | `ss_`（主库 `nebula.db`，经 `Deps.DB`；`ensureSchema` 在 `Generation()` 变化时重跑幂等 DDL） |
| 权限声明 | `["hosts:read","api:proxy","notifications","ssh:exec","security:admin"]` —— 新增 `security:admin` 标签到 `internal/plugins/manifest.go` `PermissionLabels` 与 `components/plugins/types.ts` `PERMISSION_LABELS`（照 `bots:admin` 先例） |
| 软件中心工具贡献 | 引用已有 `fail2ban`（由 `monitor-center` 贡献，不重复注册）；提示「可在 安全卫士 → SSH 管理 或 监控告警 → 安全防护 安装」 |
| 生命周期 | `builtin.RegisterLifecycle(PluginID, Lifecycle{Start,Stop,Refresh,Health})`：Start→`ensureSchema`→启动后台探测/告警 goroutine（`rootCtx` 可取消）；Stop→cancel+等待退出（幂等）；Refresh→比较 `DB.Generation()` 重跑 schema 并重载设置；Health→`{ok, schemaVersion, poller:"running", hostsPolled, lastPollAt, lastError}` |
| 注册方式 | 照 `wenyubots/builtin.go`：`init()` 里 `builtin.Register(...)`；`builtin.RegisterNative(PluginID, func(deps builtin.Deps) http.Handler { a := NewApp(deps); instance = a; return a })` |
| 可选宿主事件 | 在 `internal/api/server.go` `initPlugins` 的 `builtin.SetDeps` 里补 `Events`（目前未赋值）为一个小事件总线，供 monitor-center 与 shield 互发 `security.*` 事件；**P0 不依赖**，P1 可选 |

#### Hub / 前端接入清单（缺一项都会造成回归失败）

1. `components/plugins/nativePanels.tsx`：`NATIVE_PANELS` 增加 `ServerShieldPanel: lazyNative<NativePanelProps>("ServerShieldPanel", () => import("@/components/panels/shield/ServerShieldPanel").then(...))`。
2. `components/hub/HubView.tsx`：`PLUGIN_PANEL_DEFAULTS` 增加 `"server-shield": { title: "安全卫士", desc: "SSH 安全基线 · 登录审计 · 安全评分 · 防爆破", category: "monitor", color: "#14b8a6", icon: Shield }`；`ICON_MAP` 已有 `Shield`。
3. `components/layout/ConsoleShell.tsx` `PLUGIN_ICONS` 增加 `Shield`；`components/CommandPalette.tsx` `PALETTE_PLUGIN_ICONS` 增加 `Shield: <Shield .../>`。
4. `components/hub/HubGlyph.tsx`：`HUB_GLYPH_IDS` 加 `"server-shield"` + `GlyphBody` 加一个盾牌分支。
5. `internal/plugins/panelmeta/panelmeta_test.go`：blank import `internal/shield`，`want` map 加 `"server-shield": {"monitor", "SSH 安全基线 · 登录审计 · 安全评分 · 防爆破", 69, "Shield", "#14b8a6", "安全卫士"}`。
6. `scripts/verify-hub-meta.mjs`：`BUILTIN_PANELS` 加一行，并把「10 个」文案/计数改为 11（`>= 10` 断言本身不用改）；`docs/GO-hub-panels.md` §1.3 映射表补一行。
7. `lib/audit-shared.ts`：`AUDIT_TYPES` 加 `"shield"`，`AUDIT_TYPE_LABELS` 加 `shield: "安全卫士"`（或复用 `plugin`，推荐独立类型，审计页可按此筛选）。
8. 面板 Tab 持久化：`settings.ui.panelTabs.shield`，合法值 `overview | ssh | intrusion | hardening`，默认 `overview`（照 `docs/GO-hub-panels.md` §2.2 的模式）。
9. 面板顶部统一控件：主机选择器（来自 `NativePanelProps.hosts`，`shield-host-select`）+ 刷新（`btn-shield-refresh`）+ 自动刷新 Switch（`shield-auto-refresh-switch`，30s，仅页面可见时）+ 最近刷新时间（`shield-last-refreshed`）。

#### 面板信息架构

```
ServerShieldPanel (shield-root)
├─ 顶栏：主机选择 / 刷新 / 自动刷新 / 最近刷新 / 「仅监测」徽标
├─ 顶层 Tabs（shield-tabs；持久化）
│  ├─ 总览（shield-tab-overview）
│  │   ├─ SSH 登录统计卡（成功/失败 + 今日/昨日/7天 条）
│  │   ├─ 最后登录信息（SSH 登录 / NEBULA 控制台登录）
│  │   ├─ SSH 防护卡（开关 + 配置 + 查看详情 + 4 指标卡）
│  │   ├─ 安全评分卡（总分 + 等级 + 10 项红绿 + 「安全配置」按钮）
│  │   └─ 最近 5 条：SSH 登录记录 | NEBULA 控制台登录记录
│  ├─ SSH 管理（shield-tab-ssh）
│  │   ├─ 页头：SSH 服务状态卡（只读徽标）+ 统计条
│  │   └─ 子页签（shield-ssh-subtabs）：基础设置 | SSH 系统账号管理 | SSH 登录日志
│  ├─ 入侵防御（shield-tab-intrusion）
│  │   └─ 说明 + 只读线索（会话录制/auditd 可选） + 进程白名单（仅声明）
│  └─ 系统加固（shield-tab-hardening）
│      ├─ 封锁 IP（列表 + 添加 + 立即解封）
│      └─ 操作日志（ss_change_history + audit_events）
└─ 弹窗：安全配置（shield-security-config-dialog）、各确认框
```

#### i18n / 文案要点（项目只有中文，无 i18n 框架）

- 统一中文、短句、动词开头；术语表：`SSH 服务`、`SSH 防护`、`SSH 防爆破`、`安全评分`、`安全配置`、`封锁 IP`、`SSH 系统账号管理`、`SSH 登录日志`、`NEBULA 控制台登录`（不出现「宝塔」「面板」原词）。
- 状态词：`已启用/已关闭`、`运行中/未运行/未安装`、`已配置/未配置`、`通过/未通过`、`不安全(0–59)/一般(60–79)/良好(80–89)/安全(90–100)`、`仅监测（不拦截）`、`当前模式不支持（需要主机端 Agent）`、`等待确认（N 分 M 秒后自动回滚）`、`已封锁/已解封`。
- 关键错误文案（全部中文、可操作）：
  - 「需要免密 sudo 权限（sudo -n）：当前用户无法免密执行 sudo，请为远程用户配置 NOPASSWD 或使用 root 账号连接」
  - 「为避免锁死当前连接，已拒绝：已保存的主机凭据使用 root 密码登录，关闭密码登录后将无法再连接」
  - 「新端口 2222 自检失败，已自动回滚到 22」
  - 「密码强度不足：至少 9 位，且需包含大写字母、小写字母、数字、特殊字符中的 4 类」
  - 「未检测到 pam_pwquality（libpam-pwquality），无法设置密码复杂度策略」
  - 「NEBULA 控制台未启用登录鉴权（仅测试环境可用）」
- 时间：后端统一 ISO UTC，前端格式化为本地 `YYYY-MM-DD HH:mm:ss`。
- 描述不要带「付费/购买/升级」；不可用能力用「当前模式不支持」。
- 安全评分项文案（10 项，逐字对齐截图含义，但把「面板」换成「NEBULA 控制台」）：SSH默认端口 / 密码复杂度策略 / 密码长度限制 / SSH登录告警 / root登录设置 / SSH防爆破 / 控制台登录告警 / 控制台动态口令认证 / 未登录响应状态码 / 控制台开启SSL。

#### 数据表（`ss_*`，`internal/shield/schema.go`，幂等 DDL）

```sql
CREATE TABLE IF NOT EXISTS ss_host_state (
  host_id TEXT PRIMARY KEY,
  probe_json TEXT NOT NULL DEFAULT '{}',   -- 最近一次探测快照：sshd/服务/端口/pwquality/accounts/f2b/panel
  score_json TEXT NOT NULL DEFAULT '{}',   -- 最近一次评分（含权重版本）
  alert_json TEXT NOT NULL DEFAULT '{}',   -- 该主机 SSH 登录告警配置
  poll_enabled INTEGER NOT NULL DEFAULT 0,
  poll_interval_sec INTEGER NOT NULL DEFAULT 60,
  last_probe_at TEXT NOT NULL DEFAULT '',
  last_error TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS ss_login_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  host_id TEXT NOT NULL, ts TEXT NOT NULL,
  ip TEXT NOT NULL DEFAULT '', port INTEGER NOT NULL DEFAULT 0,
  username TEXT NOT NULL DEFAULT '', method TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL CHECK(status IN ('success','failed')),
  source TEXT NOT NULL DEFAULT '',          -- journal | authlog | secure | wtmp
  dedupe_key TEXT NOT NULL, created_at TEXT NOT NULL,
  UNIQUE(host_id, dedupe_key)
);
CREATE INDEX IF NOT EXISTS ix_ss_login_host_ts ON ss_login_events(host_id, ts DESC);
CREATE INDEX IF NOT EXISTS ix_ss_login_host_status ON ss_login_events(host_id, status, ts DESC);
CREATE TABLE IF NOT EXISTS ss_account_prefs (
  host_id TEXT NOT NULL, username TEXT NOT NULL,
  protect INTEGER NOT NULL DEFAULT 0,       -- 仅声明（不拦截）
  log_cmds INTEGER NOT NULL DEFAULT 0,      -- 仅声明
  remark TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL,
  PRIMARY KEY(host_id, username)
);
CREATE TABLE IF NOT EXISTS ss_blocklist (
  id TEXT PRIMARY KEY, host_id TEXT NOT NULL, ip TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'manual', jail TEXT NOT NULL DEFAULT 'nebula-shield',
  reason TEXT NOT NULL DEFAULT '', permanent INTEGER NOT NULL DEFAULT 1,
  expires_at TEXT NOT NULL DEFAULT '', active INTEGER NOT NULL DEFAULT 1,
  created_by TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, released_at TEXT NOT NULL DEFAULT ''
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_ss_block_active ON ss_blocklist(host_id, ip) WHERE active=1;
CREATE TABLE IF NOT EXISTS ss_change_history (
  id TEXT PRIMARY KEY, host_id TEXT NOT NULL, kind TEXT NOT NULL,   -- ssh_config|port|root_password|policy|block|unblock|totp|alert
  before_json TEXT NOT NULL DEFAULT '{}', after_json TEXT NOT NULL DEFAULT '{}',
  backup_path TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'applied',  -- preflight|pending_confirm|applied|rolled_back|failed
  rollback_at TEXT NOT NULL DEFAULT '', detail TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_ss_change_host ON ss_change_history(host_id, created_at DESC);
CREATE TABLE IF NOT EXISTS ss_alert_outbox (
  id TEXT PRIMARY KEY, host_id TEXT NOT NULL DEFAULT '', kind TEXT NOT NULL,
  severity TEXT NOT NULL DEFAULT 'info', message TEXT NOT NULL DEFAULT '',
  payload_json TEXT NOT NULL DEFAULT '{}', dedupe_key TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, sent_at TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS ss_cursors (name TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL);
```

宿主 `kv` 键：`shield.settings`（`{pollIntervalSec:60, maxConcurrentProbes:4, retentionDays:30, browserNotify:true, webhook:{url,method,headers,secretEnc}, panelAlert:{enabled,events:{loginSuccess,loginFailed,newIp}}, sshAlertDefaults:{...}}`）；TOTP 相关在宿主 `kv["auth.totp"]`（`enc:v1:` 密文）与 `kv["auth.password_policy"]`。所有 `ss_*` 写入用短事务、查完即关 `rows`、清理分批 `LIMIT 500`。

---

### D1. P0 — 只读闭环（评分 + 登录审计 + 面板自身基线）

> 理由：只读探测零风险、能立刻给出评分卡和登录日志；先把数据管道、表结构、面板骨架和 Hub 接入打好，后续写操作只加“写端点”。

**P0-1 插件骨架与生命周期**
- 前端：`shield-root`、`shield-tabs`、`shield-tab-overview|ssh|intrusion|hardening`、`shield-host-select`、`btn-shield-refresh`、`shield-auto-refresh-switch`、`shield-last-refreshed`。
- 后端：`GET /`（自描述 + endpoints）；`GET /hosts`（从 `Deps.HostCreds` 无法列主机 → 用前端传入的 `hosts` 列表或宿主的 `Hosts`? 注意 `Deps` 只有 `HostCreds(id)`，没有列表；**主机列表由前端 `NativePanelProps.hosts` 提供**，后端只校验 `hostId` 存在）；`GET /health` 由宿主合并。
- 表：以上全部 `ss_*`；`ensureSchema` 按 `DB.Generation()` 重跑。
- 数据源：无。
- 风险控制：未启动/未初始化返回 `503 {"error":"安全卫士尚未启动"}`；Stop 幂等；所有 handler `recover` → 500 中文。

**P0-2 只读探测引擎（`internal/shield/probe.go` + `scripts.go` + `parse.go`）**
- 前端：无独立页面（数据供总览/SSH/账号页）。
- 后端：`GET /hosts/{hostId}/probe` → `{hostId, collectedAt, collectionMs, sshd:{installed,unit,active,enabled,port,passwordAuth,pubkeyAuth,kbdInteractive,permitRootLogin,permitEmptyPasswords,maxAuthTries,loginGraceTime,allowUsers,allowGroups,denyUsers,configPath,dropInDir,dropInSupported,managedBlockPresent,source:"sshd-T"|"config-parse",needsSudo}, listenPorts:[...], policy:{minlen,minclass,credits,source,hasPwquality,loginDefs:{passMaxDays,passMinLen,passMinDays,passWarnAge}}, accounts:[...], rootKeys:{authorizedCount,keys:[{type,bits,fingerprint,comment}],canRead}, f2b:{installed,active,jails:[...]（复用 monitor.F2BStatus 汇总为 4 指标）}, warnings:[...]}`
- 表：`ss_host_state.probe_json`。
- SSH 命令（**单次往返、只读**，`set +e; export LC_ALL=C`，`shSudoCheck` 范式取 `SUDO='sudo -n'` 或输出 `SHIELD_NO_SUDO=1`）：
  - 服务：`UNIT=ssh; systemctl list-unit-files sshd.service >/dev/null 2>&1 && UNIT=sshd; systemctl is-active $UNIT; systemctl is-enabled $UNIT`
  - 有效配置：`$SUDO sshd -T 2>/dev/null || sshd -T 2>/dev/null`；逐用户 root：`$SUDO sshd -T -C user=root,host=localhost,addr=127.0.0.1 2>/dev/null`（失败忽略）
  - 配置回退：`cat /etc/ssh/sshd_config; ls -1 /etc/ssh/sshd_config.d/ 2>/dev/null; for f in /etc/ssh/sshd_config.d/*.conf; do echo "@@FILE:$f"; cat "$f"; done`（支持 `Include` 与 `Match` 的近似解析；标记 `source:"config-parse"` 并给 warning「未能获得 sshd -T 结果，按配置文件解析，可能不精确」）
  - 端口占用：`ss -ltnH 2>/dev/null | awk '{print $4}'`
  - 密码策略：`grep -E '^(PASS_MAX_DAYS|PASS_MIN_LEN|PASS_MIN_DAYS|PASS_WARN_AGE)' /etc/login.defs`；`grep -vE '^\s*(#|$)' /etc/security/pwquality.conf 2>/dev/null`；`cat /etc/security/pwquality.conf.d/*.conf 2>/dev/null`；`grep -nE 'pam_(pwquality|cracklib)' /etc/pam.d/common-password /etc/pam.d/system-auth /etc/pam.d/password-auth 2>/dev/null`；`command -v pwscore`
  - 账号：`getent passwd | awk -F: '{print $1"|"$3"|"$4"|"$6"|"$7}'`；`getent group sudo wheel admin adm 2>/dev/null | cut -d: -f1,4`；`passwd -S <name>` 仅对 `uid=0` 或 `uid>=1000` 或 shell 非 nologin 的账号（减少调用）；`grep -E '^root:' /etc/shadow | cut -d: -f2 | cut -c1-3`（仅算法前缀/锁定 `!`/`*`，不回传哈希）
  - root 密钥：`$SUDO cat /root/.ssh/authorized_keys 2>/dev/null`（只回传类型/指纹所需内容，或回传后 Go 侧算指纹并截断 comment；`ssh-keygen -lf` 也可）
  - fail2ban：复用 `monitor.F2BStatus(runner, hostId)`（与 monitor 共用只读逻辑）
- 风险控制：探测失败不清空旧快照，写 `last_error`；单次命令超时 25s；并发探测上限 4；所有 `hostId` 先查 `HostCreds` 不存在→404；`sshd -T` 需要 root 时自动回退无 sudo 解析。

**P0-3 登录日志采集与解析（`internal/shield/logparse.go` + `poller.go`）**
- 前端：SSH 管理 → SSH 登录日志（`shield-login-logs`）。
- 后端：
  - `GET /hosts/{hostId}/login-logs?status=all|success|failed&q=&from=&to=&page=1&pageSize=20` → `{items:[{id,ts,ip,port,username,method,status,location,source}], total, page, pageSize}`（搜索匹配 IP 或用户名；`q` 限 64 字符；`pageSize` 1..100）。
  - `GET /hosts/{hostId}/login-logs/export?status=&q=` → `text/csv; charset=utf-8`（带 BOM 可选），`Content-Disposition: attachment; filename="ssh-login-<host>-<date>.csv"`，所有以 `=+-@` 开头的单元格前置 `'`。
  - `GET /hosts/{hostId}/login-stats` → `{successTotal, failedTotal, today:{success,failed}, yesterday:{success,failed}, days7:{success,failed}, lastSuccess:{ts,ip,port,username}|null, lastFailed?:...}`（DB 聚合 + 必要时实时探测补差）。
  - `POST /hosts/{hostId}/poll` → 立即执行一次探测+拉日志（前端「刷新」可调）。
- 表：`ss_login_events`（`UNIQUE(host_id, dedupe_key)`，`INSERT OR IGNORE`）、`ss_cursors`（`login:<hostId>` 存上次成功拉取的时间戳/行游标）。
- SSH 数据源（**只读**）：
  - 优先 `journalctl -t sshd --since "<cursor|-7 days>" -o short-iso --no-pager 2>/dev/null`；若为空试 `journalctl -u $UNIT ...`；否则 `/var/log/auth.log` 或 `/var/log/secure`（`tail -n 20000`）。
  - 解析正则（Go 侧，逐行）：
    - 成功：`sshd\[\d+\]: Accepted (\S+) for (\S+) from (\S+) port (\d+)`
    - 失败：`sshd\[\d+\]: Failed (\S+) for (?:invalid user )?(\S+) from (\S+) port (\d+)`
    - 无效用户：`sshd\[\d+\]: Invalid user (\S*) from (\S+)(?: port (\d+))?`（与 Failed 行去重：同秒同 IP 同用户合并为一条 failed）
    - 断开/超限不计数（可留作扩展）
  - `dedupe_key` = `sha256(ts+ip+port+user+status+method)[:16]`；时间解析 `2006-01-02T15:04:05-0700` / `Jan _2 15:04:05`（auth.log 无年份，按当前年推断并处理跨年）。
  - 回填窗口默认 7 天（`SHIELD_LOGFILE_DAYS` 可配，最大 30 天）；后续增量从游标前推 2 分钟重叠去重。
  - 归属地：不调外部接口；仅用 `net.IP.IsPrivate()`、回环、CGNAT 判定 `内网`/`本机`，公网返回空，前端显示 `—`（可选未来接入本地 MaxMind mmdb）。
- 风险控制：日志单次拉取行数上限 5000；日志不落原文只落结构化事件；保留期 `retentionDays`（默认 30）分批清理；主机日志轮转/无 journal 时给 warning 而不是报错。

**P0-4 总览 + 安全评分（`internal/shield/score.go`）**
- 前端（总览）：`shield-stat-ssh-success`、`shield-stat-ssh-failed`、`shield-statbars`、`shield-last-login-ssh`、`shield-last-login-panel`、`shield-metrics`（`shield-metric-banned-total` / `-failed-total` / `-banned-current` / `-failed-current`）、`shield-score-value`、`shield-score-level`、`shield-score-item-<id>`（`data-pass="true|false"`，id：`ssh-port`、`password-complexity`、`password-length`、`ssh-alert`、`root-login`、`ssh-f2b`、`panel-alert`、`panel-totp`、`unauth-status`、`panel-ssl`）、`btn-shield-security-config`、`shield-ssh-recent`、`shield-panel-recent`、`shield-ssh-recent-more`。
- 后端：`GET /overview?hostId=` → `{hostId, hostName, collectedAt, stats:{...同 /login-stats...}, protection:{enabled, bannedTotal, failedTotal, bannedCurrent, failedCurrent（来自 F2BStatus 的 jails 汇总）}, lastLogin:{ssh, panel}, score:{total, level, weightsVersion:"v1", items:[{id,title,desc,weight,pass,detail,fixHint,fixAction:"open-config:<id>"|"goto:<view>"|""}]}, sshRecent:[5], panelRecent:[5]}`。
- 评分权重（总和 100，**与截图 30/100 的通过组合一致**：密码长度限制 10 + SSH防爆破 12 + 面板开启SSL 8 = 30）：

| id | 标题 | 权重 | 通过条件（数据来源） |
| --- | --- | --- | --- |
| `ssh-port` | SSH默认端口 | 10 | `sshd -T` 的 `port != 22`（主机） |
| `password-complexity` | 密码复杂度策略 | 10 | pwquality 已生效且有效 `minclass ≥ 3`（推荐 4）；仅配置了 `dcredit/ucredit/lcredit/ocredit` 也折算等级（主机） |
| `password-length` | 密码长度限制 | 10 | 有效 `minlen ≥ 9`（主机） |
| `ssh-alert` | SSH登录告警 | 8 | `ss_host_state.alert_json.enabled=true` 且有至少一个可用通道（主机） |
| `root-login` | root登录设置 | 10 | 有效 `permitrootlogin ∈ {prohibit-password, without-password, forced-commands-only}`（主机） |
| `ssh-f2b` | SSH防爆破 | 12 | fail2ban active 且存在启用中的 sshd/ssh jail（`F2BStatus`）（主机） |
| `panel-alert` | 控制台登录告警 | 10 | `kv["shield.settings"].panelAlert.enabled=true`（NEBULA 自身） |
| `panel-totp` | 控制台动态口令认证 | 12 | `kv["auth.totp"].enabled=true`（NEBULA 自身） |
| `unauth-status` | 未登录响应状态码 | 10 | 未登录访问 `/api/*` 返回 401（不重定向、不 200）→ NEBULA 现状 **通过**；`NEBULA_AUTH_DISABLED=1` 时该项与 panel-alert/panel-totp 标 `pass:false, detail:"鉴权已禁用（仅测试环境）"`（NEBULA 自身） |
| `panel-ssl` | 控制台开启SSL | 8 | 当前请求 `r.TLS != nil` 或 `X-Forwarded-Proto` 首段为 `https`（或 `kv["auth.cookie_secure"]`/`NEBULA_COOKIE_SECURE=1` 作为提示，但以实际请求协议判定）；否则 `fixHint:"请通过 HTTPS 反向代理访问（docs/SECURITY.md §6），并设置 NEBULA_COOKIE_SECURE=1"`（NEBULA 自身） |

  等级文案：0–59 `不安全`（红）、60–79 `一般`（黄）、80–89 `良好`（青）、90–100 `安全`（绿）。
- 表：`ss_host_state.score_json` 缓存 + `ss_login_events` 聚合；面板自身项每次请求实时计算。
- SSH 数据源：同 P0-2；面板数据源：`audit_events`（`type='auth'`）。
- 风险控制：评分只读，不写主机；每项的 `detail` 必须说明“为什么未通过/当前值”，避免“黑盒扣分”。

**P0-5 面板登录记录（NEBULA 自身）**
- 前端：总览「最后登录信息 → 控制台登录」与「NEBULA 控制台最近5条登录记录」（列：IP / 登录时间 / 端口 / 状态 / 浏览器），SSH 管理顶部不显示面板数据。
- 后端：读 `audit_events`：`SELECT ts, meta FROM audit_events WHERE type='auth' ORDER BY ts DESC LIMIT 500`，Go 侧 `json.Unmarshal(meta)` 取 `action ∈ {login, login_failed}`、`ip`、`username`、`ua`；`browser` 由 UA 正则派生（`Edg/`→Edge，`OPR/`→Opera，`Firefox/`→Firefox，`Chrome/`→Chrome，`Safari/`→Safari，否则 `其他`）；`port` 目前 audit 未记录 → 显示 `—`（P1 可选宿主小改：`handleAuthLogin` 里 `loginClientIP` 同处解析端口并写入 `meta.port`，UA 原文也已在 `meta.ua`）。
- 表：不新建；复用 `audit_events`（保留 2000 条，统计“今日/昨日/7天”面板登录也基于这 2000 条，若需要更久可增产 `ss_panel_login_events`，P0 不做）。
- 风险控制：只读；不回显 UA 中的敏感内容（截断 160 字符，沿用 `truncateUA` 的行为）。

**P0-6 SSH 系统账号管理（只读）**
- 前端：`shield-accounts-tab`、`shield-accounts-table`（列：用户名 / UID / 登录 Shell / 可登录 / 管理员 / 防入侵 / 日志状态 / 备注 / 操作），`shield-account-row-<name>`；防入侵/日志状态两个 Switch 在 P0 **禁用并带 tooltip「仅声明，不拦截（P2 开放）」**；操作列「查看公钥数/编辑备注」。
- 后端：
  - `GET /hosts/{hostId}/accounts` → `{items:[{username,uid,gid,home,shell,canLogin,isAdmin,passwordState:"set"|"locked"|"none"|"unknown",authorizedKeys:count|null,protect,logCmds,remark}], counts:{total,loginable}}`。
  - `GET /hosts/{hostId}/accounts/{name}/authorized-keys` → `{keys:[{type,bits,fingerprint,comment}], source:"~/.ssh/authorized_keys", readable:bool}`（仅统计，不返回私钥）。
- 表：`ss_account_prefs`（备注/声明开关）。
- SSH 数据源：见 P0-2 账号段（`getent passwd`、`getent group`、`passwd -S`、`/etc/shadow` 前缀、`authorized_keys` 指纹）。
- 风险控制：`name` 校验 `^[a-zA-Z_][a-zA-Z0-9_.-]{0,31}$` 且必须存在于 `getent passwd` 结果；不读 shadow 哈希；无 sudo 时 `authorizedKeys` 返回 `null` + 说明，不报错。

**P0-7 面板登录告警（NEBULA 自身，最简可用版）**
- 前端：安全配置弹窗中「控制台登录告警」项：`shield-cfg-panel-alert`（未配置/已配置 + 配置告警按钮）；配置对话框 `shield-panel-alert-dialog`：`shield-panel-alert-enabled`、`shield-panel-alert-webhook`、`shield-panel-alert-on-success`、`shield-panel-alert-on-failed`、`shield-panel-alert-failed-threshold`（默认 3）、`btn-shield-panel-alert-test`、`btn-shield-panel-alert-save`、`shield-panel-alert-error`。
- 后端：
  - `GET /self/security` → `{authEnabled, https, tls, cookieSecure, passwordPolicy:{minLen:8, complexityLevel:0}, totp:{enabled:false}, panelAlert:{enabled, events, hasWebhook}, unauthStatus:401, sessionTTLHours, limiter:{maxFailures:5, windowSec:600, lockoutSec:60}, lastPanelLogins:[...]}`
  - `GET /self/panel-alert` / `PUT /self/panel-alert`（存 `kv["shield.settings"].panelAlert`；webhook URL 校验 `http(s)` 且无空白/引号/控制字符）；`POST /self/panel-alert/test`（发 `{event:"shield.test", ...}`）。
  - 后台 watcher：每 10s（可配）读 `ss_cursors["panel_audit_seq"]`，查 `audit_events WHERE seq > ? AND type='auth' ORDER BY seq LIMIT 200`；`meta.action=="login"` → `kind:"panel_login"`；`"login_failed"` → 按 IP 10 分钟内计数 ≥ threshold 才发一条聚合（`dedupe_key = panel_login_failed:<ip>:<10min bucket>`）；写入 `ss_alert_outbox` 并即时尝试投递：webhook（`POST` JSON，5s 超时，3 次重试，可选 `X-Nebula-Signature: sha256=hex(HMAC-SHA256(secret, ts+"."+body))`）；browser 通道记录 `{ok:true,status:"browser"}`，前端在面板打开时每 15s 拉 `GET /alerts?since=` 并用 `onNotify`/Toast + 可选 `Notification`。
  - `GET /alerts?since=&limit=50`（返回 `ss_alert_outbox` 中 `sent_at`/新建的告警）。
- 表：`ss_alert_outbox`、`ss_cursors`。
- 数据源：`audit_events`（`internal/api/auth.go` 已在登录成功/失败时写 `action:"login"`/`"login_failed"` + `ip` + `username` + `ua`，无需改宿主）。
- 风险控制：webhook 只允许 http/https，禁止访问元数据地址（可选 `NEBULA_PLUGIN_ALLOW_PRIVATE_URL` 风格的私网开关，默认允许 127.0.0.1 供测试、可配黑名单）；告警内容不含密码/Token；失败重试上限 3；outbox 保留最近 200 条；**注意面板登录 IP 取自 `loginClientIP`，直接暴露公网时 `X-Forwarded-For` 可被伪造**（见 E 节建议）。

**P0 验证**：见 D4。

---

### D2. P1 — 受控写入 + 回滚 + 告警 + TOTP

> 理由：这些是评分卡里“未通过”项的实际修复动作，也是用户最想要的一键配置。全部是**远端配置变更**，必须统一走「预检 → 备份 → 写临时文件（stdin base64）→ 校验（`sshd -t` / 语法）→ 重载 → 期望值回读确认 → 失败自动回滚」流水线；每个端点先跑防锁死守卫。

**通用写入流水线（`internal/shield/ops.go`）**
1. 读取当前有效配置与备份到 `/etc/ssh/nebula-shield-backups/<UTC时间戳>/`（`cp -a`）。
2. `writeTempFile` 范式（`umask 077; base64 -d > tmp && chmod 600 tmp`，不把内容放命令行）；用 `sudo -n install -m 0644 tmp /etc/ssh/sshd_config.d/00-0-nebula-shield.conf`（`00-0-` 确保排序最前，sshd 先匹配者生效）。
3. 若主配置无 `Include /etc/ssh/sshd_config.d/*.conf`：在 `/etc/ssh/sshd_config` **最前面**插入 `# >>> nebula-shield managed begin >>>` … `# <<< nebula-shield managed end <<<` 块（放在第一个 `Match` 之前，保证全局生效且不破坏 Match 块）；多次修改只替换块内内容。
4. `sudo -n sshd -t -f /etc/ssh/sshd_config`（失败 → 立即还原备份并返回 400 + stderr 摘要）。
5. `sudo -n systemctl reload $UNIT`（优先 reload，保留现有连接；失败 → 还原 + reload 旧配置 + 400）。
6. 回读 `sshd -T` 断言目标项等于期望值；不等 → 还原 + reload + 409「配置未生效，已回滚」。
7. 写 `ss_change_history` + `deps.Audit("shield", ...)`（不含敏感值）。

**防锁死守卫（`internal/shield/guard.go`，对任何 sshd 写操作前置）**

| 条件 | 判定 |
| --- | --- |
| 设置 `PasswordAuthentication=no` 且保存主机 `authType=="password"` | 400 拒绝 |
| 设置 `PubkeyAuthentication=no` 且保存主机 `authType=="key"` | 400 拒绝 |
| 设置 `PermitRootLogin` ∈ {`no`, `prohibit-password`, `forced-commands-only`} 且登录用户是 `root` | `authType=="password"` → 400 拒绝；`authType=="key"` 时 `no` → 400，`prohibit-password` → 仅当 `/root/.ssh/authorized_keys` 有 ≥1 条有效公钥才允许 |
| 设置 `PermitRootLogin=yes` | 允许但返回 warning（评分会判未通过） |
| 修改端口 | 见 P1-2 的预检；当前保存端口 ≠ 主机端口时提示“保存的主机记录端口可能已过期” |
| 任何“停止/禁用 SSH 服务” | **不提供写端点**，仅展示 |

**P1-1 SSH 基础设置写入（密码/密钥/root 登录）**
- 前端（SSH 管理 → 基础设置）：`shield-ssh-password-switch`、`shield-ssh-pubkey-switch`、`shield-ssh-root-login-select`（选项：`yes - 可密码和密钥登录` / `prohibit-password - 仅密钥登录` / `no - 禁止登录` / `forced-commands-only`）；每项变更弹 `shield-confirm-dialog`（`btn-shield-confirm`/`shield-confirm-cancel`）展示差异与守卫警告；成功定位到 `shield-ssh-basic-notice`。
- 后端：
  - `PUT /hosts/{hostId}/ssh/config` 请求 `{passwordAuth?:bool, pubkeyAuth?:bool, permitRootLogin?:string, expectedVersion?:string}` → 200 `{ok:true, applied:{...}, effective:{...}, backupPath, changeId}`；400 `{"error":"…","code":"LOCKOUT_GUARD"|"SSHD_TEST_FAILED"|"NEED_SUDO"}`。
  - `GET /hosts/{hostId}/changes?limit=50` → 变更历史（含 `backupPath`、`status`）。
  - `POST /hosts/{hostId}/changes/{id}/restore` → 用备份还原（仅限 `sshd_config` 类，先 `sshd -t` 再 reload）。
- 表：`ss_change_history`、`ss_host_state`。
- SSH 数据源：见通用流水线。
- 风险控制：防锁死守卫 + 备份 + `sshd -t` + 回读断言；`permitRootLogin` 值白名单 `^(yes|no|prohibit-password|without-password|forced-commands-only)$`。

**P1-2 SSH 端口修改（工单式 + 自动回滚）**
- 前端：安全配置弹窗与基础设置共用：`shield-cfg-ssh-port`（输入）、`btn-shield-cfg-ssh-port-apply`、`shield-port-preflight-dialog`（`shield-port-preflight-warnings`、`btn-shield-port-apply-confirm`）、`shield-port-pending-banner`（倒计时 `shield-port-rollback-countdown`、`btn-shield-port-confirm`、`btn-shield-port-rollback`）、`shield-port-result`。
- 后端：
  - `POST /hosts/{hostId}/ssh/port/preflight` `{port}` → 校验 1024–65535、≠ 当前端口、未被监听（`ss -ltnH`）、非 NEBULA 自身端口（解析 `Deps.BaseURL` 的端口 + 常见保留 3000）；检测防火墙（`ufw status`/`firewall-cmd --state`/`nft list ruleset`/`iptables -S`）、SELinux（`getenforce` + `semanage port -l | grep ssh_port_t`）、`sshd -t` 基线；返回 `{ticket, ok, warnings:[{code:"CLOUD_SG"|"FIREWALL_NONE"|"SELINUX", message}], ready:bool}`（ticket 存 `ss_change_history` 状态 `preflight`，10 分钟有效）。
  - `POST /hosts/{hostId}/ssh/port/apply` `{port, ticket}`：① 防火墙放行新端口（`sudo -n ufw allow <p>/tcp` 或 `firewall-cmd --permanent --add-port=<p>/tcp && firewall-cmd --reload`）；② SELinux enforcing 且端口不在 `ssh_port_t` 且 `semanage` 存在：`semanage port -a -t ssh_port_t -p tcp <p>`；③ 备份并写 drop-in `Port <p>` + 已有托管项；④ `sshd -t`；⑤ 写回滚脚本 `/etc/ssh/nebula-shield-backups/<ts>/rollback.sh`（还原备份文件、`sshd -t`、`systemctl reload $UNIT`、撤销 SELinux 标签、删除新端口防火墙规则、写入 `/run/nebula-shield-rollback/<id>.done`）并 `sudo -n systemd-run --unit=nebula-shield-rollback-<id> --on-active=300 /bin/sh <rollback.sh>`（无 `systemd-run` 时回退 `nohup sh -c 'sleep 300; sh rollback.sh' &` 并在响应中 warning）；⑥ `systemctl reload $UNIT`；返回 `{ok:true, ticket, port, rollbackAt, changeId}`。
  - `POST /hosts/{hostId}/ssh/port/confirm` `{ticket}`：① 用保存凭据的副本 `rec2 := *rec; rec2.Port = newPort` 新建独立 SSH 连接（`sshpkg.Dial`，8s 超时）执行 `echo ok` 验证；握手时主机密钥校验按现有 TOFU 记录（注意：`docs/GO-security-ssh.md` 说明 host/port 变化会清旧指纹重记，这是既有设计）；失败 → 500/502「新端口无法连通，将按计划自动回滚」且不取消定时器；② 成功 → `systemctl stop nebula-shield-rollback-<id>.timer`（或 touch 确认标记让脚本自检退出）；③ 返回 `{ok:true, verified:true, suggestUpdateHostPort:true}`；前端询问「是否把已保存主机的端口更新为 N？」→ 调宿主 `PATCH /api/hosts/{id}`（需先核对 `handleUpdateHost` 是否支持只传 `port` + `keepSecret:true`；不支持则改为在主机编辑对话框中由用户手动改端口，或补一个宿主小接口）。
  - `POST /hosts/{hostId}/ssh/port/rollback` `{ticket}`：立即执行回滚脚本并返回结果。
- 表：`ss_change_history`（`kind='port'`，状态机 `preflight → pending_confirm → applied | rolled_back | failed`）。
- SSH 数据源：`sshd -T`、`ss -ltnH`、`ufw`/`firewall-cmd`/`semanage`/`systemd-run`/`sshd -t`/`systemctl reload`。
- 风险控制：备份、自动回滚、新端口连通性自检、云安全组提示（`warnings: CLOUD_SG` 提示用户到云厂商控制台放行新端口，否则回滚时会失联风险提示）、**绝不停止 SSH 服务**、旧端口在确认前不关防火墙。回滚脚本须幂等。

**P1-3 SSH 密码复杂度 / 长度策略**
- 前端：安全配置弹窗 `shield-cfg-password-complexity`（滑块 1–4，显示 `N/4`，说明「当前复杂度等级会包含 数字、大写字母、小写字母、特殊字符 其中 N 种字符类型」）、`shield-cfg-password-minlen`（输入 9–20）+ `btn-shield-cfg-password-minlen-set`；基础设置/总览评分项可跳转。
- 后端：
  - `GET /hosts/{hostId}/policy` → `{complexityLevel:1..4, minlen, minclass, credits:{d,u,l,o}, hasPwquality, pamModule:"pwquality"|"cracklib"|"none", loginDefs:{...}, effective:bool}`。
  - `PUT /hosts/{hostId}/policy` `{complexityLevel?:1..4, minlen?:8..64}` → 校验 `hasPwquality`（否则 400「未检测到 pam_pwquality（libpam-pwquality），无法设置密码复杂度策略」）；写 `/etc/security/pwquality.conf.d/99-nebula-shield.conf`：`minlen = N`、level→`minclass = L`（1:1、2:2、3:3、4:4；并可选 `dcredit/ucredit/lcredit/ocredit = 0`/`-1` 组合）；备份原文件；语法自检 `pwscore`（`printf 'Test1234!x' | pwscore` 能跑通说明配置可加载）；写入后回读确认。
- 表：`ss_change_history`（`kind='policy'`）、`ss_host_state.probe_json.policy`。
- SSH 数据源：`/etc/security/pwquality.conf`、`pwquality.conf.d/*`、`/etc/pam.d/common-password`、`/etc/login.defs`、`pwscore`。
- 风险控制：不自动安装软件包；不修改 PAM 主文件（只在已存在 `pam_pwquality` 时生效；若只在 `common-password` 有 `pam_cracklib` 则写 `cracklib` 兼容键 `minlen/minclass` 并注明）；`minlen` 范围限制防误设；备份 + 回读。

**P1-4 SSH 防爆破开关（fail2ban 编排）**
- 前端：基础设置「SSH安全防护」`shield-ssh-f2b-switch`、`btn-shield-ssh-f2b-config`、`btn-shield-ssh-f2b-log`；配置对话框 `shield-f2b-config-dialog`（`shield-f2b-maxretry`、`shield-f2b-findtime`、`shield-f2b-bantime`、`shield-f2b-backend`（`systemd`/`auto`）、`btn-shield-f2b-config-save`）；「日志」打开 `shield-f2b-log-dialog`（只读 `journalctl -u fail2ban -n 200` / jail 状态）；未安装时提示并给「前往软件中心安装 fail2ban」。
- 后端：
  - `GET /hosts/{hostId}/f2b/sshd` → 复用 `monitor.F2BStatus` 过滤 `sshd`/`ssh` jail + 读取 `/etc/fail2ban/jail.d/nebula-shield-sshd.local` 内容与是否存在。
  - `PUT /hosts/{hostId}/f2b/sshd` `{enabled, maxretry?, findtimeSec?, bantimeSec?, backend?}` → enabled=true：确认 fail2ban 已安装（否则 400 提示安装），生成 `jail.d/nebula-shield-sshd.local`：
    ```ini
    [sshd]
    enabled = true
    backend = systemd
    maxretry = 5
    findtime = 10m
    bantime = 1h
    ```
    （若 `/var/log/auth.log` 存在且 `journalctl -t sshd` 无输出则 `backend = auto`/不写 backend）；`fail2ban-client -t`（若支持）校验语法 → `systemctl reload fail2ban` 或 `fail2ban-client reload`；回读 `F2BStatus` 确认 jail 存在且参数生效；失败还原旧文件并 reload。enabled=false：`enabled = false` + reload（或删除布丁文件）。
  - `GET /hosts/{hostId}/f2b/status|jail|config`：**前端直接复用 `monitor-center` 已有 API**（`/api/plugins/monitor-center/api/f2b/*`），不重复实现。
- 表：`ss_change_history`（`kind='f2b'`）。
- SSH 数据源：`fail2ban-client`、`/etc/fail2ban/jail.d/`、`systemctl reload fail2ban`。
- 风险控制：参数范围校验（maxretry 1–20，findtime 60–86400，bantime 60–604800 或 -1 永久但 UI 不暴露 -1 给自动 jail）；与 `monitor-center` 安全防护页共享同一 fail2ban 实例——说明“两处看到的是同一份状态”；不修改系统默认 `jail.local`，只加 `nebula-shield-sshd.local`；reload 失败还原。

**P1-5 SSH 登录告警**
- 前端：基础设置「SSH登录告警」`shield-ssh-alert-status`（`告警通知未配置`/`已配置`）、`btn-shield-ssh-alert-config`；对话框 `shield-ssh-alert-dialog`：`shield-ssh-alert-enabled`、`shield-ssh-alert-webhook`、事件勾选 `shield-ssh-alert-on-success` / `-on-root` / `-on-new-ip` / `-on-failed`（次数阈值 `shield-ssh-alert-failed-threshold`）、`btn-shield-ssh-alert-test`、`btn-shield-ssh-alert-save`。
- 后端：`GET/PUT /hosts/{hostId}/ssh/alert`（存 `ss_host_state.alert_json`）；`POST /hosts/{hostId}/ssh/alert/test`。后台 poller 写入新登录事件后评估告警：成功登录（可选仅 root / 仅新 IP——`ss_login_events` 历史里该 IP 首次出现）、失败阈值（同 IP 在 findtime 内失败 ≥ 阈值，聚合去重）→ 写 `ss_alert_outbox` 并投递（与 P0-7 共用投递器）。`GET /alerts` 返回。
- 表：`ss_alert_outbox`、`ss_host_state.alert_json`。
- 数据源：`ss_login_events`（P0-3 已采集）；不新增主机命令。
- 风险控制：失败告警按 IP+时间桶去重；webhook 校验同 P0-7；告警仅含 IP/用户/时间/方法/端口，不含任何凭据。

**P1-6 安全配置弹窗（一站式）**
- 前端：`shield-security-config-dialog`（Radix Dialog，可滚动），内含卡片与截图一一对应：SSH端口修改（+「重要」徽标）、密码复杂度滑块、密码长度限制、SSH登录告警、SSH防爆破开关、控制台登录告警、控制台动态口令认证、未登录响应状态码（只读展示当前 401，通过）、控制台开启 SSL（只读展示当前 HTTP/HTTPS 与修复提示）。每项右上角显示当前状态与操作按钮；保存后自动刷新评分卡。
- 后端：无新端点，聚合调用上面的 GET/PUT；评分项 `fixAction` 驱动弹窗定位。
- 表：无。
- 风险控制：弹窗内任何写操作都走各自端点的守卫与确认；弹窗只打开不自动执行。

**P1-7 Root 密码重置**
- 前端：基础设置「Root密码」`shield-ssh-root-password-input`（type=password，不持久化）、`btn-shield-ssh-root-password-reset`、弱密码提示 `shield-ssh-root-password-weak`、确认框 `shield-root-password-confirm-dialog`、结果 `shield-root-password-result`。
- 后端：`POST /hosts/{hostId}/ssh/root-password` `{password}` → Go 侧 `CheckPasswordStrength(password, policy)`（长度 ≥ max(minlen, 9) 且字符类 ≥ complexityLevel、不能与用户名相同、不能是常见弱口令、不能含连续序列）；不合格 → 400 `{error:"密码强度不足…", reasons:[...]}`；合格 → `printf '%s' '<base64>' | base64 -d | sudo -n chpasswd`（stdin 传明文，不经 argv，不落日志）；返回 `{ok:true, hostCredentialMayBeStale:true|false, hint:"已保存的主机凭据使用 root 密码，请同步更新主机记录"}`；审计只记「重置 root 密码（强度：4 类，长度 N）」。
- 表：`ss_change_history`（`kind='root_password'`，**before/after 不存密码**）。
- 数据源：`chpasswd`（无需 PAM 复杂度，由插件侧检查）。
- 风险控制：仅在 `rec.Username=="root"` 或 sudo 可用时允许；请求体 ≤1KB；限速（同一主机 5 次/10 分钟）；响应不回显密码；若保存凭据是 root 密码，强制提示同步更新（推荐后续提供“同时更新主机记录”选项，需宿主 API 配合）。

**P1-8 面板 TOTP 二次验证（宿主 `internal/auth` 改动）**
- 前端：
  - 登录页 `components/auth/LoginScreen.tsx`：密码验证通过后若响应 `totpRequired:true`，切换到第二步：`input-login-totp`（6 位数字）、`btn-login-totp-submit`、`login-totp-error`、`btn-login-totp-back`；支持恢复码（`input-login-recovery-code`）。已有登录第一步 testid 不变。
  - 账户菜单 `AccountDialogs.tsx` 新增「动态口令」对话框：`totp-dialog`、`btn-totp-setup`、`totp-secret`（仅展示一次）、`totp-otpauth-uri`、`input-totp-code`、`btn-totp-enable`、`btn-totp-disable`（需当前密码 + 当前口令）、`totp-recovery-codes`、`btn-totp-copy-secret`、`totp-error`；入口 `account-menu-totp`。
- 后端（`internal/auth/totp.go` 新增，`internal/api/auth.go` 增路由）：
  - TOTP 算法：RFC 6238 HMAC-SHA1、6 位、30s 步长、允许 ±1 步偏移；重放保护记 `lastUsedStep`；密钥 20 字节随机，base32（无填充）展示；`otpauth://totp/NEBULA:<user>?secret=...&issuer=NEBULA&algorithm=SHA1&digits=6&period=30`。纯 Go 标准库实现（`crypto/hmac`+`crypto/sha1`+`encoding/base32`），**不新增依赖**；二维码不强求（前端可不做，提供密钥+URI 手动录入；若做二维码用等价的小型 TS 实现而非引大包）。
  - 存储：`kv["auth.totp"] = {enabled, secretEnc: crypto.EncryptSecret(secret), recoveryHashes:[sha256...], createdAt, lastUsedStep}`。
  - 路由：`POST /api/auth/totp/setup`（需登录，返回 secret/otpauth/`setupToken` 或直接把 pending secret 存 kv `auth.totp_pending` 10 分钟）；`POST /api/auth/totp/enable {code}`；`POST /api/auth/totp/disable {password, code}`；`POST /api/auth/totp/recovery-codes`（重新生成）。
  - 登录流：`POST /api/auth/login` 密码通过且 TOTP 开启 → 不建会话，返回 `200 {ok:true, totpRequired:true, challenge:"<随机 32 hex>"}`（challenge 存内存 map 或 kv，5 分钟、一次性、绑定 IP/UA、最多 5 次尝试）；`POST /api/auth/login/totp {challenge, code}` 或 `{challenge, recoveryCode}` → 通过后创建会话（同一 `s.setSessionCookie`），失败走 `RecordFailure` + 审计 `action:"login_totp_failed"`；恢复码成功则消耗该码并审计 `action:"login_recovery"`。`/api/auth/me` 返回 `totpEnabled`。
  - 同时把面板密码策略做成可配：`kv["auth.password_policy"] = {minLen: 9, complexityLevel: 4}`，`auth.ValidatePassword` 升级为读取策略（默认值建议 `minLen=9, complexityLevel=0` 或 3，**改默认前先核对 `verify-auth.mjs`/`verify-auth-ui.mjs`/`verify-core.mjs` 里使用的测试密码长度并同步更新**；常量 `MinPasswordLen` 保持 8 作为兼容下限或统一提升）。`POST /api/auth/password` 校验当前策略并返回弱密码原因列表。
- 表：无新表（`kv`）。
- 数据源：无。
- 风险控制：TOTP 默认**关闭**，关闭时行为与现状完全一致（所有现有 `verify-auth*` 脚本不变）；challenge 一次性 + 尝试上限 + 限速；secret 仅 setup 响应返回一次，之后 API 只返回 `enabled`；恢复码只存哈希；禁用 TOTP 需要密码 + 当前口令（或恢复码）；`NEBULA_AUTH_DISABLED=1` 时 TOTP 端点返回 `400 {"error":"鉴权未启用"}`（照现有 `handleAuthCreateToken` 行为）。
- 对应评分项：`panel-totp` 通过；`ssh-alert`/`panel-alert` 配置后通过；`root-login`/`ssh-port`/`password-complexity`/`password-length` 写入后通过；评分可到 100。

---

### D3. P2 — 增强与能力边界

**P2-1 Root 密钥查看 / 公钥导出**
- 前端：`btn-shield-ssh-root-key-view`、`shield-root-keys-dialog`（指纹列表 `shield-root-key-row-<i>`）、`btn-shield-ssh-root-key-download`（仅下载公钥/指纹文本）。
- 后端：`GET /hosts/{hostId}/ssh/root-keys` → `{keys:[{type,bits,fingerprint,comment,options?}], publicKeys:[...], canRead, source:"/root/.ssh/authorized_keys"}`；`GET /hosts/{hostId}/ssh/root-keys/download` → `text/plain`（`authorized_keys` 或 `.pub`，非私钥）。
- 数据源：`sudo -n cat /root/.ssh/authorized_keys`；`sudo -n sh -c 'for f in /root/.ssh/id_*.pub; do [ -f "$f" ] && cat "$f"; done'`。
- 风险控制：**不读取、不下载、不落库 `/root/.ssh/id_rsa` 等私钥**；查看需二次确认 + 审计；comment 截断 64 字符；无 sudo 时 `canRead:false`。

**P2-2 系统加固 → 封锁 IP（自定义 jail + 意图表）**
- 前端：`shield-hardening-tab`、`shield-blocklist-ip-input`、`btn-shield-blocklist-add`、`shield-blocklist-confirm-dialog`（说明「仅封锁 SSH 连接；永久封锁需手动解封」）、`shield-blocklist-table`、`shield-blocklist-row-<ip>`、`btn-shield-blocklist-unban-<ip>`、`shield-blocklist-reason`、`shield-blocklist-log`（操作日志）。
- 后端：
  - `GET /hosts/{hostId}/blocklist` → 合并 `ss_blocklist`（active）与 `monitor.F2BStatus` 里自定义 jail 的 `bannedIps`（对账，修补漂移）。
  - `POST /hosts/{hostId}/blocklist` `{ip, reason?, permanent?:true, ttlSec?}` → 校验 IP（`net.ParseIP`）、拒绝回环/未指定/组播/保留（`IsLoopback/IsUnspecified/IsMulticast` + CGNAT + 本机保存地址 + 操作者客户端 IP）；首次使用时写 `/etc/fail2ban/jail.d/nebula-shield-manual.local`：
    ```ini
    [nebula-shield]
    enabled = true
    filter = sshd
    backend = polling
    logpath = /dev/null
    maxretry = 1000000
    bantime = -1
    ignoreip = 127.0.0.1/8 ::1
    ```
    （`logpath = /dev/null` 需实测 fail2ban 是否接受；若不接受用 `logpath = /var/log/auth.log` 且 `backend = systemd`，因无匹配行永不自动 ban），`fail2ban-client reload`，确认 `status nebula-shield`；然后调用 `monitor.F2BAction(runner, {Action:"ban", Jail:"nebula-shield", IP:ip})`（自定义 jail 不在 `IsSystemJail` 白名单，允许 ban）；写 `ss_blocklist`（`permanent=1` 时 `bantime=-1`，否则 `fail2ban-client set nebula-shield bantime <ttl>` 后 banip，或用主 jail 的 `bantime.increment=false`）。
  - `DELETE /hosts/{hostId}/blocklist/{ip}` → `monitor.F2BAction` `unban` + 更新 `ss_blocklist.released_at`。
  - `GET /hosts/{hostId}/hardening/logs` → `ss_change_history` + `audit_events` 过滤。
- 表：`ss_blocklist`、`ss_change_history`、`ss_host_state`。
- 风险控制：系统 `sshd` jail 不可手动 ban（沿用 `IsSystemJail` 原则，自动封禁交给 P1-4）；禁止封 loopback/当前 NEBULA 客户端 IP/已保存主机 IP；添加/解封都二次确认；unban 始终允许；jail 配置失败则整体回滚；`fail2ban-client set ... banip` 参数 `ShellQuote`。

**P2-3 入侵防御（能力边界页 + 只读线索）**
- 前端：`shield-intrusion-tab`、`shield-intrusion-notice`（醒目说明「当前为无 Agent 模式：仅支持只读线索与声明配置，不能实时拦截提权/webshell」）、`shield-intrusion-users`（表：用户 / 观测到的命令记录数（无则 `—`）/ 防提权 Switch（禁用+仅声明）/ 日志状态 Switch / 备注 / 操作）；子页签 `shield-intrusion-subtabs`：概览 / 进程白名单（`shield-whitelist-table`，仅存声明）/ 操作日志。
- 后端：`GET /hosts/{hostId}/intrusion/overview` → `{mode:"agentless", enforcement:false, users:[{username, admin, shell, protect, logCmds, commandEvents:0|null, source:"none"|"auditd"}], notes:[...]}`；`PUT /hosts/{hostId}/intrusion/user/{name}`（仅写 `ss_account_prefs` 声明）；`GET/POST/DELETE /hosts/{hostId}/intrusion/whitelist`（声明表 `ss_whitelist`，可选 P2）；`GET /hosts/{hostId}/intrusion/command-events?...`（仅当检测到 auditd 且用户显式开启：`sudo -n ausearch -m EXECVE -ts recent --format csv` 只读摘要，默认关闭）。
- 数据源：无（或可选 auditd 只读）。
- 风险控制：UI 绝不显示“已拦截/防提权已开启生效”；声明配置与真实状态分栏标注。

**P2-4 面板自身增强（可选宿主小改）**
- `NEBULA_UNAUTH_STATUS=404`（或 `kv["auth.unauth_status"]`）：`authWrap` 对未登录 `/api/*` 返回 404（伪装不存在），静态 `/` 仍返回登录页；对应评分项可展示当前值（401/404）。需同步 `verify-auth` 断言（默认 401 不变）。
- `NEBULA_TRUST_PROXY`：控制 `loginClientIP` 是否信任 `X-Forwarded-For`/`X-Real-IP`、`X-Forwarded-Proto`；默认仅在 `RemoteAddr` 为回环时信任，或由环境变量显式开启（**现状无条件信任 XFF 是限速绕过/日志伪造风险**）。
- `NEBULA_TLS_CERT`/`NEBULA_TLS_KEY`：`cmd/nebula/main.go` 在两者都设置时改用 `httpSrv.ListenAndServeTLS`，让「控制台开启SSL」可不依赖反代。桌面端不启用。
- `handleAuthLogin` 审计 meta 增 `port`（`loginClientPort(r)`）与 `browser`（Go 侧解析 UA），让“控制台最近登录”的端口列不再显示 `—`。

**P2-5 多主机安全总览 / 定期巡检**
- 前端：总览增加「全部主机」选项（`shield-host-select` 选「全部主机」→ `shield-fleet-table`：主机 / 评分 / SSH端口 / root登录 / 防爆破 / 最近异常登录 / 最后探测时间）；导出巡检 JSON/CSV（`btn-shield-export-report`）。
- 后端：`GET /fleet/overview`（聚合 `ss_host_state.score_json` 与 `ss_login_events` 最近 24h 失败 TopN）→ `{hosts:[{hostId,name,score,level,items:[],lastProbeAt,lastError,lastLogin}]}`；后台按 `pollIntervalSec` 对 `poll_enabled=1` 的主机轮询（并发上限 4）。
- 表：`ss_host_state`（`poll_enabled`/`poll_interval_sec`/`last_probe_at`/`last_error`）。
- 风险控制：轮询只读；跳过离线主机并记 `last_error`；可在设置中关闭自动轮询（默认）：**P0 默认只在用户打开面板/点刷新时探测，P1 后允许开启后台轮询（默认关）**。

**P2-6 明确不做**
- 系统防火墙（ufw/firewalld/nft 规则管理）、网站安全、安全检测、违规词检测、PHP网站安全、扫描感知、系统用户增删改、SSH 服务停止。文档写清现有 `nginx`/`nginx-ssl`/`ngstats`/`nginxwiz` 覆盖的部分，避免用户以为漏做。

---

### D4. 验证方案

#### 离线 mock 数据源单测（`internal/shield/*_test.go`，`go test -race ./internal/shield/...`）
- `parse_test.go`：`sshd -T` 输出（含 `permitrootlogin without-password`/`prohibit-password` 两种写法、多 `port` 行、缺字段）、`sshd_config` + `Include` + `Match` 解析、`journalctl -t sshd -o short-iso` 行（Accepted/Failed/Invalid user/重复行/时区/CRLF）、`/var/log/auth.log` 无年份行、`last -i` 输出、`login.defs`、`pwquality.conf` + `.d` 覆盖、`passwd -S`、`getent passwd`/group、`ufw status verbose`、`firewall-cmd --state`、`getenforce`/`semanage port -l`、`ss -ltnH`、`systemctl is-active/is-enabled`。
- `score_test.go`：10 项逐项 ✅/❌ 及权重总和 100；截图组合（长度+防爆破+SSL）= 30/100 不安全；`NEBULA_AUTH_DISABLED` 时面板项判定；HTTPS/HTTP 请求下 `panel-ssl`；等级阈值边界。
- `guard_test.go`：防锁死矩阵（password/key/root 三组合 × 各设置值）、端口范围/占用/保留端口。
- `ops_test.go`：fake `Runner`（照 `internal/monitor` 的 `Deps.NewRunner` 模式）断言生成的远端脚本：`sshd -t` 失败时发出还原命令且无 `systemctl reload`；reload 失败回滚；回读值不一致回滚；`Port` 流程顺序（防火墙放行在改配置之前、回滚定时器在 reload 之前）；密码通过 stdin base64 传递且命令字符串不含明文；`ShellQuote` 注入字符（jail、IP、hostId）；`checkPasswordStrength` 弱口令表。
- `handler_test.go`：`httptest.NewRecorder()` + `App.ServeHTTP`，注入临时 SQLite 文件的 `builtin.DBHandle` 假实现（`Generation()` 可手动递增验证 `ensureSchema` 重跑）；覆盖 `/overview`、`/login-logs` 筛选/搜索/分页/导出、`/accounts`、`/self/security`、`/self/panel-alert`、`/blocklist` 校验 400、未知路由 404、超大 body、未初始化 503。
- `internal/auth/totp_test.go`：RFC 6238 测试向量（SHA1）、±1 步窗口、重放拒绝、恢复码一次性、setup→enable→login 两步→disable 全流程、错误码限速、`NEBULA_AUTH_DISABLED` 行为、旧有登录测试全部回归。

#### 端到端脚本（遵循 `scripts/verify-*.mjs` 约定：自构建到 `/tmp/nebula-*-verify`、临时 `DATA_DIR`、独立端口、结束清理、支持 `--skip-build`/`--keep-data`/`--port`）

| 脚本 | 建议端口 | 说明 |
| --- | --- | --- |
| `scripts/verify-shield.mjs` | **3210**（`SHIELD_VERIFY_PORT`） | `NEBULA_AUTH_DISABLED=1` + `NEBULA_SHIELD_TEST=1`。覆盖：插件注册（`/api/plugins` 含 `server-shield`、builtin/native、contributions 面板元数据）；`GET /` 自描述；创建 127.0.0.1 测试主机 + 离线主机；`GET /overview` 只读探测（真实本机 `sshd -T`/`ss -ltn`/`journalctl`，若本机无 sshd 则断言 `installed:false` 且不报错）；`POST /_test/seed` 注入 30 条登录事件 → `/login-logs` 分页/筛选/搜索/导出 CSV；`/login-stats` 今日/昨日/7 天；`/accounts`（含 root、不可登录账号 `canLogin:false`）；`/policy` 只读；`/self/security`（401、https=false、totp=false）；`PUT /self/panel-alert` + `/test`（本地 webhook 端口 **1830** 接收 payload）；**写端点负向校验（不实际改系统）**：`PUT /ssh/config` 在守卫触发时 400、`POST /ssh/port/preflight` 端口 0/65536/22/占用端口 400、`PUT /policy` 无 pwquality 时 400、`POST /blocklist` 回环 IP 400、`PUT /f2b/sshd` 缺参 400；审计含 `shield` 记录；`_test` 钩子在未开 `NEBULA_SHIELD_TEST` 时 404（另起或复用第二段）；清理。 |
| `scripts/verify-shield-auth.mjs` | **3211**（`SHIELD_AUTH_PORT`，鉴权开启，`NEBULA_AUTH_PASSWORD` 提供初始密码） | TOTP + 面板登录告警 + 面板登录记录端到端：未登录访问 `/api/plugins/server-shield/api/overview` → 401；登录 → `/overview` 的 `panelRecent`/`lastLogin.panel` 出现记录；`/self/security` 的 `totp.enabled=false`、`unauth-status` pass；`POST /api/auth/totp/setup` → 用 Go 测试工具或 Node 内联 RFC 6238 算法生成验证码（脚本内实现，不引 npm 包）→ `enable`（错误码 400、正确码 200）→ 登出 → `POST /api/auth/login` 返回 `totpRequired:true` 无会话 Cookie → 错码 401 → 对码 200 得 Cookie → recovery code 登录 → 再登出 → `disable` → 密码登录恢复单步；`PUT /self/panel-alert` webhook 收到登录成功/失败聚合告警；`verify-auth` 兼容（`GET /api/auth/me` 增字段不破坏断言）。 |
| `scripts/verify-shield-ui.mjs` | **3423**（`SHIELD_UI_PORT`，`NEBULA_AUTH_DISABLED=1`，`NEBULA_SHIELD_TEST=1`；`--skip-build`/`--headed`） | 复用 `scripts/verify-monitor-ui.mjs` 的 `findChromium`/`attachPageListeners`/`expectedErrorDepth` 与 `scripts/lib/nav-compat.mjs` 的 `clickNavTestId(page, "nav-plugin-server-shield")`；Playwright Chromium 1440×900，截图输出 `docs/screenshots/shield/` + `report.json`。流程：Hub「监控与安全」卡片进入（断言 `hub-card-plugin-panel:server-shield:server-shield`、`hub-glyph-server-shield`）→ seed 数据 → 总览断言评分 `30/100 不安全`、10 项 `data-pass`、统计条、指标卡、最近 5 条（`01-overview.png`）→ SSH 管理基础设置（`02-ssh-basic.png`）→ 打开安全配置弹窗（`03-security-config-dialog.png`）→ 改密码长度/复杂度（seed 探测数据或 mock）后分数变化 → SSH 系统账号管理（`04-ssh-accounts.png`）→ 登录日志筛选/搜索/分页（`05-ssh-login-logs.png`）→ 入侵防御边界说明（`06-intrusion.png`）→ 系统加固封锁 IP 校验/确认框（`07-hardening-blocklist.png`）→ 面板自身安全/TOTP 对话框（`08-panel-self-totp.png`）→ 端口修改防锁死警告（mock 主机凭据为 root+密码时触发守卫）→ 390×844 移动端总览无横向溢出（`09-mobile-overview.png`）→ console error 0 / pageerror 0 / 非预期失败请求 0。 |
| 回归更新 | — | `scripts/verify-hub-meta.mjs`（11 个内置面板）；`internal/plugins/panelmeta/panelmeta_test.go`；`go test ./internal/shield/... ./internal/auth/... ./internal/plugins/... ./internal/api/...`；`node scripts/verify-hub-ui.mjs`、`verify-hub-meta.mjs`、`verify-auth.mjs`、`verify-auth-ui.mjs`、`verify-monitor*.mjs`、`verify-security*.mjs`、`verify-core.mjs`（数据目录洁净：`ss_*` 在 `nebula.db` 内，不新增顶层文件）。 |

- `scripts/verify-all.mjs`：`KNOWN` 增加 `shield: {mode:"self", timeoutSec:480}`、`"shield-auth": {mode:"self", timeoutSec:360}`、`"shield-ui": {mode:"self", timeoutSec:720}`；`ORDER` 放在 `wenyu-ui` 之后、`web` 之前（或 `security` 之后）。注意脚本自动发现未列出的 `verify-*.mjs`，但列出才能拿到正确 timeout 与顺序。
- 单测不依赖真实 sshd/外网/fail2ban：全用 fake `Runner` + 临时 SQLite + `httptest`；E2E 只对真实本机做**只读**探测与负向校验，**不在验证脚本中对本机 sshd/fail2ban 做任何写操作**（写路径靠 Go 单测断言脚本内容 + `sshd -t` 在临时目录的 `-f` 文件上测试）。

---

## E. 风险与取舍

1. **agent-less 的根本局限（必须向用户明示）**
   - 原产品的「入侵防御（防提权、拦截 webshell、命令日志）」「系统加固（防植入木马、防篡改）」依赖主机端常驻 agent/内核模块；NEBULA 只能通过 SSH 周期性拉日志与改配置文件，**无法在 `execve`/`setuid` 发生前拦截**，也无法保证命令日志完整（SSH 会话外的 cron/systemd、非 shell 进程都不经过 bash history）。
   - NEBULA 现有的“终端录制”（`sessions`/`session_logs`）只覆盖**经 NEBULA 建立的终端会话**，不是主机级命令审计；`~/.bash_history` 可被清空/禁用，不能当安全证据。
   - 因此：界面用「仅监测（不拦截）」「当前模式不支持（需要主机端 Agent）」；若客户强需求，路线是可选安装 auditd 规则只读采集 `execve`（仍是事后检测），或另行开发 agent（超出单二进制无 agent 定位）。
   - 同理：`网站安全 / 安全检测 / 违规词检测 / PHP网站安全 / 扫描感知` 不做；`nginx / nginx-ssl / ngstats` 只覆盖网站侧一部分。

2. **防锁死是最高优先级风险（NEBULA 自身依赖 SSH）**
   - 关闭密码/密钥登录、禁用 root 登录、改端口、停止 sshd，任何一项做错都会让 NEBULA 立即失去对主机的控制。必须实现 D1/D2 的守卫矩阵、备份、`sshd -t`、回读断言、端口自动回滚；界面在确认框里写清“逃生方式”（云控制台 VNC / 恢复 `/etc/ssh/nebula-shield-backups/<ts>/`）。
   - **主机凭据同步问题**：重置 root 密码、改 SSH 端口后，NEBULA 保存的主机记录（密码或端口）会失效 → 主机在侧栏显示离线。必须在操作成功时显著提示，并在确认框里提供“同步更新已保存主机记录”（依赖宿主 PATCH 主机 API 的局部更新语义，实现前核对 `handleUpdateHost`）。
   - 云厂商安全组 / 外部防火墙不归插件管：改端口预检只能给出 `CLOUD_SG` 警告，用户忘记放行会导致新端口不通（自动回滚会救回，但要写清楚）。

3. **sshd 配置写法的发行版差异**
   - Ubuntu/Debian 与 RHEL8+ 支持 `Include /etc/ssh/sshd_config.d/*.conf`，且 sshd 是“先匹配生效”；老的 RHEL7/CentOS7 没有 Include，需要在主配置最前面插入托管块（必须在第一个 `Match` 之前）。`PermitRootLogin` 的有效值输出在不同 OpenSSH 版本为 `without-password` 或 `prohibit-password`，解析时两者等价。必须用 `sshd -T` 回读验证真实生效值，不能只信自己写的文件。
   - 非 root 无 `sudo -n` 时：只读探测可回退到解析配置文件（世界可读），但**所有写入、`sshd -t`、`chpasswd`、读 `/root/.ssh/authorized_keys` 都不可用**——返回明确中文提示，不尝试提权。

4. **登录日志数据的局限**
   - 来源三选一（journald / auth.log / secure）且随发行版与日志轮转变化；`journalctl -t sshd` 在某些系统可能为空（sshd 以 syslog 写 auth.log），需要回退链；日志被清空或轮转后历史统计只靠插件自己入库的 `ss_login_events`（首次回填 7 天）。
   - **归属地**：离线无 GeoIP 库，不调用外部接口（避免泄露被探测 IP 与依赖外网），公网 IP 显示 `—`；截图里的“归属地”列为示意。
   - 大流量主机 7 天可能几十万行日志，单次 SSH 拉取必须限幅（行数上限、时间窗），首轮回填量大的主机标注“部分数据”。

5. **面板自身安全现状与风险点**
   - 限速/登录 IP 依赖 `loginClientIP` 无条件信任 `X-Forwarded-For`/`X-Real-IP`；若 NEBULA 直接监听公网或反代未清洗头，攻击者可轮换 XFF 绕过 `LoginLimiter` 并伪造告警/审计里的 IP。建议 P2 增加 `NEBULA_TRUST_PROXY`（默认只信任回环来源）并在 SECURITY.md 说明。
   - `auth.ValidatePassword` 目前只要求 ≥8 位，建议借 `auth.password_policy` 提升到 ≥9 并加复杂度（先核对现有验证脚本密码）。
   - 无内置 TLS：`panel-ssl` 评分取决于实际访问协议；如果用户用 HTTP 直连 `:3000` 会判未通过并提示走 HTTPS 反代（`docs/SECURITY.md §6` 已有 nginx 反代示例）。
   - TOTP：secret 加密存 `kv`（主密钥同 `CONSOLE_ENCRYPTION_KEY`），不提供“重置 TOTP”命令行以外的找回方式之外，恢复码是唯一后路；建议同时提供 `nebula -reset-totp`（类似 `-reset-password`）以防手机丢失锁死面板——这是 TOTP 引入的新锁死面，必须做。

6. **与 `monitor-center` 的职责边界**
   - `monitor-center` 已有 fail2ban 管理页与 `fail2ban` 软件中心工具；`server-shield` 的「SSH 防爆破」只做**编排**（写 jail.d、调参数、开/关），状态与日志复用 monitor 的 API/函数，细粒度封禁解封操作保持只以一个面板为主入口（文档写清“同一 fail2ban，两处显示同一状态”），避免两个页面各自读写配置造成不一致。
   - 若未来 `monitor-center` 改成 SQLite 存储，shield 对其复用仅限于导出的 `F2B*` 纯函数/脚本，不依赖其 JSON 文件。

7. **数据与存储取舍**
   - 安全事件（登录日志）含 IP/用户名，属于敏感运维数据：保留期默认 30 天并可清理；导出由已登录管理员触发并写审计；`nebula.db` 随备份一起走，提醒用户备份加密与权限（`docs/SECURITY.md` 已有）。放 `ss_*` 表而不是 JSON，避免破坏数据目录洁净断言。
   - 所有写操作经 `deps.Audit`（新增 `shield` 审计类型），宿主 `store.RedactAuditMeta/RedactAuditText` 自动兜底脱敏，但插件自身仍保证**密码/私钥/secret 从不进入 message/meta/日志**。

8. **平台范围**
   - Windows 桌面端（`cmd/nebula-desktop`，WebView2）仅作为前端 + Go 后端：对远端 Linux 主机的只读探测/受控写入可用；依赖 `systemd-run`/`systemctl`/`journalctl`/`fail2ban-client` 的功能对非 systemd 主机（Alpine/容器）优雅降级并提示不支持。
   - `sshd -T`、`ss`、`ufw`、`semanage` 的可用性需逐项探测，缺失时给 warning 而不是报错。

---

### 附：交付摘要（给后续 worker 的起点清单）

1. 新增 `internal/shield/{builtin,schema,handler,probe,scripts,parse,logparse,score,guard,ops,f2b,poller,notify,self}_*.go` 与单测；`internal/api/shield_builtin.go` 空白 import。
2. 新增 `components/panels/shield/*` 并在 `nativePanels.tsx` 注册 `ServerShieldPanel`；改 `HubView.tsx`/`HubGlyph.tsx`/`ConsoleShell.tsx`/`CommandPalette.tsx`/`lib/audit-shared.ts`。
3. 改 `internal/plugins/manifest.go`（`security:admin`）、`components/plugins/types.ts`（`PERMISSION_LABELS`）。
4. 改 `internal/plugins/panelmeta/panelmeta_test.go`、`scripts/verify-hub-meta.mjs`、`docs/GO-hub-panels.md`。
5. 宿主 TOTP/密码策略：`internal/auth/{totp.go,password_policy.go}`、`internal/api/auth.go` 路由与登录两步流、`components/auth/LoginScreen.tsx`、`AccountDialogs.tsx`、`AccountMenu.tsx`；`cmd/nebula/main.go` 可选 `-reset-totp`。
6. 新增 `scripts/verify-shield.mjs`、`verify-shield-auth.mjs`、`verify-shield-ui.mjs`；更新 `scripts/verify-all.mjs`。
7. 文档：`docs/GO-shield.md`（插件元数据、API、表、testid、验证）、`docs/SECURITY.md` 增补面板 TOTP/告警/代理信任说明、`README.md` 功能总览加一行。
