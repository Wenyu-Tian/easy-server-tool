# 09 快捷命令与会话记录

## 一、快捷命令

「快捷命令」视图保存常用命令，随时一键发送到终端或复制到剪贴板。

### 1. 列表、搜索、筛选

- 列表显示每条命令的名称、命令内容、描述、分类、标签。
- 顶部搜索框按名称/命令/描述/标签过滤；分类与标签 chips 可快速筛选。
- 首次使用可点击「载入预设」写入 10 条内置常用命令（幂等）。

![快捷命令列表](../screenshots/go/H-06-snippets-list.png)
![搜索快捷命令](../screenshots/go/H-07-snippets-search.png)

### 2. 新建 / 编辑 / 删除

点击「新建命令」或编辑图标打开对话框，填写：

| 字段 | 说明 |
| --- | --- |
| 名称 | 必填，如「查看磁盘占用」 |
| 命令 | 实际执行的命令文本，如 `df -h` |
| 描述 | 可选说明 |
| 分类 / 标签 | 用于筛选 |
| 自动回车 | 发送后是否自动回车执行（关闭则仅写入命令行可先编辑） |
| 发送方式 | 发送到活动终端 / 复制到剪贴板 |

- 点击命令的「发送」按钮：把命令写入当前活动终端（无活动终端时提示先连接主机）或复制到剪贴板，并弹出 Toast。
- 删除需确认。

![新建快捷命令](../screenshots/go/C-12-snippet-create-dialog.png)
![编辑对话框](../screenshots/go/H-08-snippets-edit-dialog.png)
![删除确认](../screenshots/go/H-09-snippets-delete-confirm.png)
![删除后](../screenshots/go/H-10-snippets-after-delete.png)
![快捷命令对话框（弹窗优化）](../screenshots/dialogs/10-snippet-dialog.png)
![发送到终端 Toast](../screenshots/go/C-13-snippet-sent-toast.png)

## 二、会话记录 / 审计

「会话记录」视图展示所有操作审计与终端会话录制。

### 1. 审计事件

- 记录：终端连接/断开/失败、主机测试与变更、文件上传/下载/删除、软件安装、端口转发启停、批量执行、网盘操作、快捷命令发送、插件变更、安全卫士操作、系统设置变更等。
- 支持按主机筛选、按类型筛选、关键字搜索、分页；可开启自动刷新（活动会话时每秒刷新）。
- 「清空」需确认，清空动作本身也会写入审计。
- 敏感字段（密码、私钥、Token）在写入前自动脱敏。

![审计列表](../screenshots/go/H-01-audit-log.png)
![按主机筛选](../screenshots/go/H-02-audit-filtered.png)
![搜索](../screenshots/go/H-03-audit-search.png)
![自动刷新](../screenshots/go/H-04-audit-auto-refresh.png)
![清空确认](../screenshots/go/H-05-audit-clear-confirm.png)

### 2. 终端录制与回放

- 终端会话输出录制到 SQLite `session_logs` 表（每会话保留上限 `SESSION_RECORD_LIMIT`，超出标记截断；可通过 `SESSION_RECORDING=false` 关闭）。
- 在审计/会话记录中可以查看会话输出（回放）、下载日志；活动会话可终止（踢下线）。

## 三、全局命令面板里的快捷命令

命令面板（`Ctrl+K`）会列出快捷命令，输入关键字过滤后回车即可复制或发送。

![命令面板过滤](../screenshots/go/C-15-command-palette-filter.png)
![移动端快捷命令](../screenshots/go/H-12-mobile-snippets.png)
![移动端仪表盘](../screenshots/go/H-11-mobile-dashboard.png)
