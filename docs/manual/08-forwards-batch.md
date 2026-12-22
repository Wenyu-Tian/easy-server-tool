# 08 端口转发与批量执行

## 一、端口转发

「端口转发」视图管理基于已保存主机的 SSH 隧道规则：

| 类型 | 说明 | 示例 |
| --- | --- | --- |
| 本地转发 `-L` | 把本机端口转发到远程主机可访问的目标地址 | `127.0.0.1:13306 → db.internal:3306` |
| 远程转发 `-R` | 把远程主机的端口转发回本机（或本机可达地址） | `远程 0.0.0.0:8080 → 127.0.0.1:3000` |
| 动态 SOCKS5 `-D` | 在本地开放 SOCKS5 代理，流量经 SSH 主机转发 | `127.0.0.1:1080` |

### 操作步骤

1. 点击「新建转发」填写名称、选择主机、类型、本地/远程绑定地址与端口、目标地址与端口；可勾选「自动启动」（连接控制台时自动建立）。
2. 保存后规则出现在列表；点击「启动」开始监听，状态变为运行中并显示连接数/流量统计。
3. 可随时「停止」「重启」「编辑」「删除」；删除带确认。端口冲突会在保存或启动时给出明确错误。
4. 删除主机时其转发规则自动停止。

![空状态](../screenshots/go/G-01-forwards-empty.png)
![新建本地转发](../screenshots/go/G-02-forward-dialog-local.png)
![转发已创建](../screenshots/go/G-03-forward-created.png)
![转发运行中](../screenshots/go/G-04-forward-running.png)
![转发已停止](../screenshots/go/G-05-forward-stopped.png)
![新建动态 SOCKS5](../screenshots/go/G-06-forward-dialog-dynamic.png)
![动态转发已创建](../screenshots/go/G-07-forward-dynamic-created.png)
![删除确认](../screenshots/go/G-08-forward-delete-confirm.png)
![删除后](../screenshots/go/G-09-forward-dynamic-deleted.png)
![转发对话框（弹窗优化）](../screenshots/dialogs/08-forward-dialog.png)

## 二、批量执行

「批量执行」视图向多台主机并发下发同一命令（脚本），并汇总结果。

1. 勾选目标主机（支持全选、按分组/搜索过滤）。
2. 输入命令（多行脚本也支持）；展开「高级选项」设置并发度与超时时间。
3. 点击「执行」：每台主机实时显示状态（等待/运行/成功/失败/超时）与输出；可取消运行中的任务。
4. 结果可筛选（全部/成功/失败）、导出。
5. 历史记录持久化在 SQLite（保留最近 50 条），重启后仍可查看详情；运行中被中断的任务会标记为中断。

![批量执行初始](../screenshots/go/G-10-batch-initial.png)
![选择主机与命令](../screenshots/go/G-11-batch-selected-command.png)
![执行结果](../screenshots/go/G-12-batch-results.png)
![高级选项超时](../screenshots/go/G-13-batch-advanced-timeout.png)
![失败与超时](../screenshots/go/G-14-batch-failed-timeout.png)
![失败筛选](../screenshots/go/G-15-batch-failed-filter.png)
![历史记录](../screenshots/go/G-16-batch-history.png)
![历史详情](../screenshots/go/G-17-batch-history-detail.png)
