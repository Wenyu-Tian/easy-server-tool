# 03 主机管理

主机管理位于左侧主机侧栏，是所有远程功能（终端、文件、软件安装、Nginx、Docker 等）的基础。凭据使用 AES-256-GCM 加密存储，接口只返回 `hasPassword / hasKey / hasPassphrase` 标记，绝不回显明文或密文。

## 1. 新建主机

点击侧栏右上角「+ 新建主机」（或空状态中的「添加主机」）打开对话框：

| 字段 | 说明 |
| --- | --- |
| 名称 | 显示名称（如 `生产-Web01`） |
| 主机地址 | IP 或域名 |
| 端口 | 默认 22 |
| 用户名 | 如 `ubuntu`、`root` |
| 认证方式 | **密码** 或 **私钥**（可带 passphrase） |
| 分组 / 颜色 / 备注 | 侧栏分组与标识色 |

- 必填项为空或格式错误时，输入框下方给出内联校验提示。
- 点击底部 **「测试连接」**：不保存主机，直接尝试 SSH 连接，显示「连接成功 · 延迟 xx ms · 远端内核」或友好失败原因（认证失败、超时、主机不可达等）。
- 点击「保存」创建主机；创建后侧栏出现主机卡片与状态点。

![新建主机对话框（空）](../screenshots/go/B-01-host-dialog-empty.png)
![表单校验提示](../screenshots/go/B-02-host-dialog-validation.png)
![填写完成](../screenshots/go/B-03-host-dialog-filled.png)
![测试连接成功](../screenshots/go/B-05-host-test-success.png)
![测试连接失败提示](../screenshots/go/B-06-host-test-failure.png)
![主机创建成功](../screenshots/go/B-04-host-created.png)

### 1.1 对话框中的测试连接（专用验收截图）

![新建主机测试成功](../screenshots/host-dialog/01-create-test-success.png)
![新建主机测试失败](../screenshots/host-dialog/02-create-test-failure.png)
![编辑主机：输入新密码自动取消保留旧凭据并可测试](../screenshots/host-dialog/03-edit-new-password-test-fails.png)
![编辑主机：保留已保存私钥测试成功](../screenshots/host-dialog/04-edit-kept-secret-test-success.png)
![移动端新建主机](../screenshots/host-dialog/05-mobile-host-dialog.png)
![主机对话框（弹窗优化）](../screenshots/dialogs/06-host-dialog.png)
![移动端主机对话框（弹窗优化）](../screenshots/dialogs/07-host-dialog-mobile.png)

## 2. 编辑主机

在主机卡片上点击「编辑」（或右键 → 编辑）：

- 密码 / 私钥留空且保持「保留已保存凭据」勾选时，继续使用原密文。
- **输入新密码或新私钥时会自动取消「保留已保存凭据」**，测试连接与保存都使用新输入的值（修复了修改密码后测试仍用旧密码导致失败的问题）。
- 保存后侧栏状态与指纹徽标同步更新。

![编辑主机](../screenshots/go/B-07-host-edit-dialog.png)
![编辑保存后](../screenshots/go/B-08-host-edited.png)

## 3. 测试连接、删除

- 主机卡片菜单「测试连接」：更新在线/离线状态与延迟。
- 删除主机：弹出确认框，确认后删除；该主机的端口转发规则会自动停止。

![删除确认](../screenshots/go/B-09-host-delete-confirm.png)
![删除后](../screenshots/go/B-10-host-deleted.png)
![通用确认对话框样式](../screenshots/dialogs/12-confirm-dialog.png)

## 4. 侧栏功能

- 搜索框：按名称、地址、分组过滤主机。
- 分组筛选 chips。
- 状态总览：在线（绿）/ 离线（红）/ 未检测（灰）。
- 右键菜单：打开终端、打开文件、测试连接、编辑、复制地址、删除等（见 [04 终端](04-terminal.md) 与 `context-tmux` 截图）。

![移动端侧栏抽屉](../screenshots/go/H-13-mobile-sidebar.png)

## 5. SSH 主机密钥校验（TOFU）

首次连接某主机时记录其主机密钥指纹（Trust On First Use）；后续连接指纹变化会阻止连接并提示风险，可在主机指纹面板中查看、信任新指纹或重置。

![主机指纹面板](../screenshots/security/02-host-fingerprint.png)
![主机密钥已记录](../screenshots/security/03-hostkey-recorded.png)
![指纹不一致警告](../screenshots/security/04-hostkey-mismatch.png)
![移动端主机密钥警告](../screenshots/security/05-mobile-hostkey.png)

策略由环境变量 `SSH_HOST_KEY_POLICY` 控制：`accept-new`（默认，首次接受并记录）、`strict`（只允许已信任）、`off`（仅记录不阻止）。

## 6. 导入 / 导出

- **导入 SSH 配置**：解析 `~/.ssh/config` 文本或上传文件，预览识别到的主机后批量导入。
- **导出主机**：导出为加密备份文件（scrypt + AES-GCM，需设置口令），可在另一台控制台「导入备份」恢复；也可导出为 ssh config。

![导入 SSH 配置](../screenshots/ux/06-import-sshconfig.png)
![导入结果预览](../screenshots/ux/07-import-result.png)
![导出主机](../screenshots/ux/08-export-hosts.png)
![导入主机备份](../screenshots/ux/09-import-backup.png)

## 7. 与宿主机的关系

如果 NEBULA Console 直接装在目标 Linux 服务器上，**宿主机本身**无需添加为主机即可通过 [16 安全卫士](16-shield.md) 管理；如需通过终端/文件管理操作宿主机，可添加 `127.0.0.1`（使用本机密钥）作为普通主机。
