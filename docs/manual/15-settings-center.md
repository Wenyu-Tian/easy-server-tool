# 15 系统设置配置中心

入口：主导航「更多」→「系统设置」、功能大全 Hub 卡片「系统设置」、顶栏齿轮按钮，或账户菜单「系统设置」；也支持 `?view=settings` 深链。顶部 5 个分区页签：**常用设置 / 安全设置 / 界面设置 / 告警通知 / 备份还原**。

> 未启用登录鉴权（`NEBULA_AUTH_DISABLED=1`）时页面显示降级横幅：安全项可保存但**不生效**；开启鉴权（设置 `NEBULA_AUTH_PASSWORD` 或首次生成的密码）后全部生效。

![系统设置 · 常用设置](../screenshots/settings-center/01-general.png)

## 1. 常用设置

| 设置项 | 操作 | 生效方式 |
| --- | --- | --- |
| 面板账号 / 面板密码 | 输入后点击「设置」 | 修改登录用户名 / 密码（需满足密码策略） |
| 面板别名 | 输入后「保存」 | 浏览器标题、顶栏、登录页即时更新并持久化 |
| 左侧菜单标题 | 输入后「保存」 | 侧栏品牌标题 |
| 面板端口 | 输入端口（1024–65535）「设置」 | 保存并触发服务在进程内重启监听新端口（需重启提示） |
| 安全入口 | 如 `/hcnjadmin`，点击「设置」 | 之后访问非该前缀路径返回 404，隐藏面板；`/api` 与静态资源不受影响；清除则恢复 `/` |
| 绑定域名 | 输入域名「保存」 | 仅允许该 Host 访问（其他 Host 403）；可开启「允许 IP 调试访问」 |
| 超时时间 | 如 `30` 分钟「设置」 | 会话空闲超过该时间自动退出登录 |
| 默认建站目录 / 默认备份目录 | 输入绝对路径「保存」 | 建站向导默认根目录；备份文件写入该目录（默认 `<DataDir>/backups`） |
| 服务器 IP | 「保存」 | 用于外网 IP 展示与绑定域名调试白名单 |
| 开发者模式 | 开关 | 页面显示调试信息与 data-testid 提示 |
| API 接口 | 开关 + 配置 | 关闭后仅拦截带 API Token/Bearer 的 `/api/*` 请求（返回 403），Cookie 登录的 Web 控制台不受影响 |
| 面板 SSL | 开关 | 标记已通过 HTTPS 反代提供访问（不自动改监听协议） |
| 登录归属地提示 | 开关 | 登录时提示来源 IP（不内置 GeoIP 库） |
| 面板菜单栏隐藏 | 选择要隐藏的菜单「设置」 | 从顶栏快捷项与「更多」中隐藏所选视图 |
| 服务器时间 / 时区 | 展示当前时间；选择时区「保存」 | 调用 `timedatectl set-timezone`（Linux）或 `tzutil`（Windows），无权限时给出中文提示 |

参考产品中的绑定云账号、在线客服、云端请求方式、免端口访问、整机迁移依赖云端/跨机能力，本离线版本未实现（页面中标注「不适用 / 后续支持」）。

![面板别名即时生效](../screenshots/settings-center/02-general-alias.png)
![面板端口 / 安全入口设置](../screenshots/settings-center/03-general-panel.png)

## 2. 安全设置

![安全设置](../screenshots/settings-center/04-security.png)

### 2.1 面板安全告警

开启后，以下事件写入告警日志并可推送 Webhook：面板账号/密码变更、日志清空、开启/关闭 API 接口、API 令牌变更、面板配置变更。选择提醒方式（站内信 / Webhook）。

### 2.2 密码复杂度与长度

- 开启「密码复杂度验证」并设置最低长度（默认 8–9 位）与字符类别数（大写/小写/数字/特殊字符至少 3 类）。
- 开启后改密 / 设置面板密码时弱密码会被拒绝并说明原因。
- 「密码过期时间」设置天数（0=不过期），过期后登录会强制弹出改密对话框。

### 2.3 动态口令认证（TOTP）

1. 在「动态口令认证」点击「配置」：页面生成 Secret 与 `otpauth://` 链接（可复制到 Google Authenticator / Microsoft Authenticator 等）。
2. 输入 App 中显示的 6 位验证码并启用。
3. 之后登录需要额外输入 6 位动态口令（同一验证码不可重放）。
4. 关闭需输入当前密码。

![TOTP 设置](../screenshots/settings-center/20-auth-totp-setup.png)
![TOTP 登录](../screenshots/settings-center/21-auth-totp-login.png)

### 2.4 访问控制

- **授权 IP**：填写允许访问面板的 IP / CIDR / 区间（逗号分隔，如 `1.1.1.1,2.2.2.1-2.2.2.2,10.0.0.0/8`），保存后仅这些来源可访问；`127.0.0.1` 始终放行避免锁死。
- **绑定域名**：同常用设置。
- **未认证响应状态**：未登录访问 API 时返回 `401`（默认）/ `404 页面不存在`（隐藏面板特征）/ `403`；页面仍显示登录页。
- **User-Agent 限制**：黑名单/白名单模式，按子串匹配，命中返回 403。
- **BasicAuth 认证**：开启后访问页面在 Cookie 登录之前需先通过 HTTP Basic 认证（额外一道防线）。
- **临时访问授权**：生成限时/限次的临时访问链接（`/api/auth/temp/<token>`）给非管理员临时使用；可查看列表并撤销。

![鉴权模式下安全设置](../screenshots/settings-center/19-auth-settings-security.png)
![临时访问授权](../screenshots/settings-center/22-auth-security-temp.png)

### 2.5 后续支持项

- 访问设备验证（客户端证书双向认证）：本版不提供，UI 中禁用并标注「后续支持」。
- 地区登录限制：需要内置 GeoIP 库，本版标注「后续支持」。

## 3. 界面设置

- **预设主题**：自动 / 浅色 / 深色（默认深色霓虹，浅色主题提供完整可读配色）。
- **颜色主题**：星云青（默认）/ 极光紫 / 翡翠绿 / 樱花粉 / 天空蓝 / 琥珀橙 / 自定义颜色；「恢复默认」一键还原。
- **Logo 设置**：上传 SVG/PNG/JPG/WebP（≤256KB）替换侧栏/顶栏品牌与登录页 Logo；可恢复默认。
- **网站图标**：上传 ICO/PNG/SVG（≤128KB）替换浏览器标签页图标；刷新后保持。
- **侧边栏设置**：自定义侧边栏开关、配色预设或自定义色；立即生效。
- 主题、Logo、favicon 在页面启动最早阶段应用，登录页也生效。

![浅色主题](../screenshots/settings-center/05-ui-light.png)
![Logo 与网站图标](../screenshots/settings-center/06-ui-logo-favicon.png)
![侧边栏自定义配色](../screenshots/settings-center/07-ui-sidebar.png)

## 4. 告警通知

子页签：**告警列表 / 告警设置 / 告警日志**。

- **告警列表**：表格列（标题、状态、告警方式、告警条件、操作），支持筛选（全部/运行中/已停止）、搜索、批量操作、空状态「告警列表为空」。
- **添加任务**：填写告警标题、告警方式（站内信 / Webhook）、告警条件（登录失败、登录成功、配置变更、API 开关、日志清空、密码修改、令牌变更、安全告警）；可编辑、启停、立即测试、删除。
- **告警设置**：配置 Webhook URL 与 Secret（加密存储），「测试发送」验证连通性。
- **告警日志**：展示每次触发的告警（时间、任务、事件、内容、结果），可刷新与清空。

![告警列表空状态](../screenshots/settings-center/08-alerts-empty.png)
![告警任务列表](../screenshots/settings-center/09-alerts-list.png)
![告警设置（Webhook）](../screenshots/settings-center/10-alerts-settings.png)
![告警日志](../screenshots/settings-center/11-alerts-logs.png)

## 5. 备份还原

- 列出备份：备份名称、状态、备份文件（大小与时间）。
- **创建备份**：立即对 `nebula.db` 做在线备份（`VACUUM INTO`），出现在列表中。
- **上传文件**：上传 `.db` 格式的 SQLite 备份文件并校验完整性（`tar.gz` 暂不支持，会明确提示）。
- **下载 / 恢复 / 删除**：恢复需二次确认（恢复前自动创建 pre-restore 快照）；支持批量操作。
- 说明：备份文件包含加密凭据与主密钥（存于 `meta.encryption_key`），请妥善保管备份文件。

![备份列表](../screenshots/settings-center/12-backup-list.png)
![恢复确认对话框](../screenshots/settings-center/13-backup-restore-dialog.png)

## 6. 响应式与登录页

- 4 档分辨率（1440×900 / 1024×768 / 768×1024 / 390×844）无横向溢出。
- 登录页显示已配置的面板别名、Logo 与菜单标题；已启用 TOTP 时出现验证码输入框。

![1440 宽屏](../screenshots/settings-center/14-desktop-1440.png)
![1024 宽屏](../screenshots/settings-center/15-laptop-1024.png)
![768 平板](../screenshots/settings-center/16-tablet-768.png)
![390 手机](../screenshots/settings-center/17-mobile-390.png)
![登录页](../screenshots/settings-center/18-auth-login.png)
![登录页品牌定制](../screenshots/settings-center/23-auth-login-branding.png)
