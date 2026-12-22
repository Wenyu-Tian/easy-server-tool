# 17 Bots 智能体工作台（wenyu-bots）

内置插件 `wenyu-bots`（「Bots」），功能大全「扩展」分类，进入后为全宽布局（宿主主机侧栏收为 48px 窄条，可点窄条上的按钮临时展开主机侧栏）。它提供仿 Orca 的多 Bot 聊天 / 项目工作区 / 任务编排 / 待办审批工作台，任务由本机的 `claude` / `codex` CLI 或内置 `shell` 执行器运行。

![Hub 中的 Bots 卡片](../screenshots/wenyu/01-hub-card.png)

## 1. 左栏：Bots 树与项目

- 顶部「Bots」标题、`+` 新建 Bot、齿轮进入设置；搜索框按 Bot 名、聊天标题、摘要、工作区、项目缩写过滤；过滤 chips：全部 / 待你处理 / 工作中。
- **Bots 区**：每个 Bot 一行——头像、名称、状态点（绿=工作中、黄=需要你、红=错误、灰=暂停/空闲）、摘要、相对时间、`💬 N` 待办徽标。展开后显示主聊天（🏠 主聊天）与其它聊天（未读点），以及绑定的工作区行（状态点、2 字缩写徽标、主机标签、活动 worker 数；失败时显示红色「删除失败」错误行）。
- **项目区**：项目行（2 字缩写徽标、名称、工作区数量、`+` 新建工作区），展开后列出项目工作区（离线/在线状态、时间、主机、绑定标识）。
- 底部「⚠ N 项待你处理」汇总条点击跳到待办视图。

![空状态](../screenshots/wenyu/02-empty.png)

## 2. 新建 Bot

点击 `+` 打开「新建 Bot」对话框：

| 字段 | 说明 |
| --- | --- |
| 名称 | 1–40 字 |
| Agent | **Claude Code**（`claude -p`）、**Codex**（`codex exec`）或 **Shell 命令**（内置 `sh -c` 执行器，非 AI，无需安装）。打开对话框时自动探测本机 CLI：未安装的 AI Agent 选项**置灰禁用**并显示红色「未安装 · 已禁用」徽标与提示「可在软件中心一键安装」；探测中显示「检测中…」；默认 Agent 未安装时自动回退到已安装的 Agent 或 Shell |
| 头像 / 主题色 / 专长 / 模型 | 预设头像、8 种主题色、可选专长与默认模型 |

保存后自动创建「主聊天」并选中。

![Bot 已创建](../screenshots/wenyu/03-bot-created.png)
![未安装 Claude Code / Codex 时按钮禁用并提示](../screenshots/wenyu/22-bot-dialog-agent-missing.png)

## 3. 聊天与任务分派

右侧主区顶部为页签：聊天 / 待办 / 设置；聊天头部显示 Bot 名 › 聊天标题、状态（空闲/工作中/需要你/已暂停/错误）、暂停/恢复、重命名、打开工作区、设置按钮。

### 3.1 发送消息

- 输入框下方模式按钮切换：**自动分派**（消息拆分为任务并执行）/ **仅聊天**（只记录消息，不运行任务）。
- `Ctrl/⌘ + Enter` 或点击发送；消息乐观显示，失败标记「发送失败」可重试；重复发送按 `clientMsgId` 幂等。
- 支持的计划语法：
  - `@parallel 2 <目标>`：拆成 2 个并行任务
  - `@step a | b | c`：顺序依赖任务
  - 多行列表：每行一个任务，默认顺序依赖；行尾加 `(parallel)` 表示与上一任务并行
- 多条任务默认需要**计划审批**：对话框/待办中出现「计划待审批」卡片，批准后开始运行；运行中显示任务进度与「取消运行」。

![仅聊天消息](../screenshots/wenyu/04-chat-message.png)
![自动分派 shell 任务结果](../screenshots/wenyu/05-task-result.png)

### 3.2 结果与错误

- 任务完成后聊天中出现结果卡片（汇总各任务成功/失败与输出）。
- 失败的任务可查看错误原因、重试任务/编辑规格后重试/放弃；永久性错误（如 `delete_failed`）不会自动重试并显示红色错误标记。

## 4. Needs you 待办与审批

当 worker 请求权限、提问、计划需要审批或失败升级时，进入 Needs-you 队列：

- Bot 行显示 `💬 N` 徽标，顶栏铃铛显示红点数字，可弹出浏览器通知（设置中开启）。
- 聊天顶部 NeedsStrip 卡片：显示类型（权限请求 / 提问 / 决策 / 计划审批 / 失败升级 / 合并冲突）、风险级别、问题内容；按钮：允许 / 批准计划、**总是允许**（仅低中风险权限请求，记住后同类命令不再询问）、拒绝（可填写原因）。
- 「待办」页签列出所有 Bot 的待办，按 Bot 分组；回答为一次性（重复回答返回「已处理」）。

![待办徽标与铃铛](../screenshots/wenyu/06-needs-badge.png)
![批准后卡片消失、结果出现](../screenshots/wenyu/07-after-approve.png)
![待办视图](../screenshots/wenyu/08-needs-view.png)
![已回答/已解决](../screenshots/wenyu/09-needs-resolved.png)

## 5. 项目与工作区

- 点击项目区 `+` 新建项目：名称、2 字缩写、颜色。
- 项目行或空工作区提示中点击「+」新建工作区：所属项目、名称、路径（本机绝对路径或主机目录）、主机（本机或已保存主机）、分支。
- 工作区删除失败时（例如目录不存在或主机离线）侧栏显示红色「删除失败」错误行，点击打开错误对话框，可「重试删除」或「放弃」；重试成功后错误行消失。

![新建项目](../screenshots/wenyu/10-ws-delete-failed.png)
![错误对话框](../screenshots/wenyu/11-ws-error-dialog.png)
![重试删除后恢复](../screenshots/wenyu/12-ws-error-resolved.png)

### 工作区视图

点击工作区行进入详情：缩写/名称/项目/状态、路径（可复制）、分支、主机、绑定的 Bot（可解绑/绑定）、错误卡片（重试删除）、操作按钮「在终端打开」（主机工作区）/「复制 cd 路径」（本机工作区）、「在文件管理打开」；「任务与派发」列出该工作区的任务（状态、尝试次数、错误、重试/取消、展开日志尾）。

![工作区视图](../screenshots/wenyu/13-workspace-view.png)

## 6. 设置视图

- 连接状态：实时（SSE）/轮询/离线/已禁用/恢复中、事件序号、最近同步时间、重连按钮。
- 运行环境：探测本机 Claude Code / Codex / Shell 安装状态、路径、版本；未安装时提供跳转软件中心按钮。
- 浏览器通知开关；通知通道摘要与测试。
- 引擎设置：最大并发 worker、单任务最多尝试次数、任务超时、计划审批策略（自动/总是/从不）、心跳超时、保留天数；保存后生效。
- SSE 断线时自动降级为每 5 秒轮询并显示「实时连接已中断」横幅，恢复后自动回到实时。

![设置视图](../screenshots/wenyu/14-settings-view.png)
![全宽布局与宿主侧栏窄条](../screenshots/wenyu/15-fullbleed-host-drawer.png)
![搜索与过滤](../screenshots/wenyu/16-search-filter.png)
![SSE 降级轮询](../screenshots/wenyu/21-polling-fallback.png)

## 7. 响应式与刷新保持

- 1024 / 768 宽度：左栏变为抽屉，选中后关闭；390 宽度：单栏显示，聊天打开时显示返回按钮。
- 刷新后仍在 Bots 视图，选中的 Bot、聊天、页签与设置保持。

![1024 响应式](../screenshots/wenyu/17-responsive-1024.png)
![768 响应式](../screenshots/wenyu/18-responsive-768.png)
![390 手机](../screenshots/wenyu/19-responsive-390.png)
![刷新后保持](../screenshots/wenyu/20-after-reload.png)

## 8. 说明

- Worker 默认在本机运行；`claude` / `codex` 未安装时可用 Shell 命令执行器体验任务编排。；Windows 宿主同样支持（探测本机 CLI）。
- 更多技术细节见 [GO-wenyu.md](../GO-wenyu.md)。
