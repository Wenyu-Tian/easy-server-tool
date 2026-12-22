# 14 登录鉴权与主机密钥

NEBULA Console 默认启用单管理员登录鉴权（bcrypt 哈希、HttpOnly 会话 Cookie、登录限速、CSRF 防护）。环境变量 `NEBULA_AUTH_DISABLED=1` 可关闭（仅建议本地测试）。

## 1. 登录与登出

- 访问任何页面未登录时跳转登录页；输入用户名与密码（已启用 TOTP 时还需输入 6 位动态口令）。
- 连续输错多次会触发登录限速（显示剩余等待时间）。
- 登录成功后进入默认首页仪表盘（设有 `lastView` 时回到上次视图）。
- 账户菜单「退出登录」清除会话并回到登录页；「退出全部会话」使所有已登录设备失效。

![登录页](../screenshots/auth/01-login.png)
![登录错误](../screenshots/auth/02-login-error.png)
![登录后](../screenshots/auth/03-logged-in.png)
![已退出](../screenshots/auth/08-logged-out.png)
![移动端登录页](../screenshots/auth/09-mobile-login.png)

## 2. 账户菜单

顶栏右侧账户头像菜单：修改密码 / 活跃会话 / API 令牌 / 系统设置 / 退出登录。

![账户菜单](../screenshots/auth/04-account-menu.png)

## 3. 修改密码

输入当前密码、新密码、确认新密码。若「系统设置 → 安全设置」开启了密码复杂度/长度策略，弱密码会被拒绝并提示规则；修改成功后其他会话失效需重新登录。

![修改密码](../screenshots/auth/05-change-password.png)

## 4. 活跃会话

列出当前所有已登录会话：创建时间、最后活动时间、IP、User-Agent（浏览器），当前会话有标记；可逐个「踢下线」或「注销全部」。

![活跃会话](../screenshots/auth/07-sessions.png)

## 5. API 令牌

用于脚本/CI/外部调用 REST API：

- 点击「新建令牌」，输入名称与可选有效期，生成 `nb_...` 令牌（**仅创建时显示一次**）；列表显示名称、前缀、创建时间、最后使用时间。
- 调用方式：`Authorization: Bearer nb_...`（或 `X-API-Token`），令牌请求免 CSRF。
- 可随时吊销令牌，吊销后立即失效。

![API 令牌](../screenshots/auth/06-api-tokens.png)

## 6. 安全响应头与 CSP

控制台页面和 API 响应带 CSP、`X-Content-Type-Options`、`X-Frame-Options`、`Referrer-Policy` 等安全头；中间件对 API 请求体限 64MB，设置接口限 16KB。

![CSP 生效后的控制台](../screenshots/security/01-console-after-csp.png)

## 7. SSH 主机密钥（TOFU）

首次连接记录主机指纹，后续不一致时阻止并告警（详见 [03 主机管理 §5](03-hosts.md)）。

策略 `SSH_HOST_KEY_POLICY=accept-new|strict|off`；`strict` 下需先在主机指纹面板确认信任。

## 8. 更多安全能力

- 系统设置中心的 TOTP 动态口令、授权 IP、BasicAuth、UA 限制、临时访问授权、密码过期等见 [15 系统设置](15-settings-center.md)。
- 宿主机防火墙、SSH 加固、入侵防御等见 [16 安全卫士](16-shield.md)。
- 威胁模型与部署加固见 [SECURITY.md](../SECURITY.md)。
