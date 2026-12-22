# 06 软件中心（一键安装）

视图标签「软件中心」（`Alt+5`）面向已保存的主机，一键安装开发运维常用工具。

## 1. 工具列表

内置 13 + 款工具：**Claude Code**、**Codex CLI**、**Node.js LTS（nvm，含 npm）**、pnpm、Yarn、Git、ripgrep、jq、curl、wget、tmux、htop、Docker 等（插件还可贡献额外工具，如 fail2ban）。

1. 在页面顶部选择目标主机（已保存主机下拉）。
2. 点击「检测」：逐项显示「已安装（版本 / 路径）」或「未安装」，并显示远端平台、包管理器、sudo 能力。
3. 勾选需要安装的工具，点击「一键安装」。
4. 安装输出以 NDJSON 流实时显示在终端风格日志查看器中；完成后显示成功/失败徽标；已安装的工具会幂等跳过。

![软件中心网格](../screenshots/go/E-01-software-grid.png)
![检测完成与选择](../screenshots/go/E-02-software-checked.png)
![安装/校验运行中](../screenshots/go/E-03-software-verify-running.png)
![安装成功](../screenshots/go/E-04-software-verify-success.png)

## 2. 安全与权限

- 不保存或显示任何密码；安装命令经 SSH 执行，非 root 时使用 `sudo -n`（需要免密 sudo）；没有 sudo 时 npm 类工具自动安装到用户目录 `~/.npm-global` 并提示。
- 适配 apt，并提供 dnf / yum / apk / pacman 回退。
- 安装操作写入会话记录/审计。

## 3. 版本选择

对涉及版本的安装（npm 包、Node.js nvm、apt 包），点击卡片的「版本」按钮打开版本选择对话框：

- **npm 工具**（Claude Code、Codex、pnpm、Yarn 等）：显示 latest、各 dist-tag 与历史版本列表，可搜索/输入指定版本。
- **Node.js**：列出 nvm 可用的 LTS / 当前版本，可选指定版本安装。
- **apt 工具**（jq、htop 等）：显示候选版本（candidate）可选。
- 安装后列表显示所选版本；验证安装命令经白名单校验并写审计。

![卡片上的版本选择器](../screenshots/install-versions/01-software-cards-with-version-selector.png)
![npm 版本对话框](../screenshots/install-versions/02-version-dialog-npm.png)
![Node 版本对话框](../screenshots/install-versions/03-version-dialog-node.png)
![apt 版本对话框](../screenshots/install-versions/04-version-dialog-apt.png)
![已选择自定义版本](../screenshots/install-versions/05-version-selected-custom.png)
![安装指定版本运行中](../screenshots/install-versions/06-install-version-running.png)
![安装完成](../screenshots/install-versions/07-install-version-done.png)
![移动端版本对话框](../screenshots/install-versions/08-mobile-version-dialog.png)

## 4. 移动端

![移动端软件中心](../screenshots/go/E-01-software-grid.png)
