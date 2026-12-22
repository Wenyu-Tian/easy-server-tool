# 12 Docker 与数据库

## 一、Docker 管理（docker-manager）

内置插件，对所选主机上的 Docker 引擎做可视化管理（经 SSH 调用 `docker` CLI）。未安装 Docker 时显示引导空状态（可在软件中心一键安装）。

> 安全说明：面板不会自动删除数据卷；删除容器默认不带 `-v`，除非在对话框中显式勾选「同时删除数据卷」。本控制台自身不会修改或重启当前正在运行的非测试容器，所有操作均需人工确认。

### 1. 容器

- 概览：引擎版本、容器/镜像/网络/卷数量、运行中数量。
- 容器列表：名称、镜像、状态（运行中/已停止/退出码）、端口映射、创建时间。
- **运行容器**：点击「运行容器」填写镜像、容器名、端口映射（主机端口:容器端口）、环境变量、挂载卷、重启策略、启动命令；可选拉取镜像。
- 容器操作：启动 / 停止 / 重启 / 删除（确认框，可选强制删除与删除卷）、查看日志（尾部实时刷新）、查看详情（IP、挂载、环境变量、命令）。

![Docker 概览](../screenshots/docker/01-docker-overview.png)
![运行容器对话框](../screenshots/docker/02-docker-run-dialog.png)
![容器已创建](../screenshots/docker/03-container-created.png)
![容器日志](../screenshots/docker/04-container-logs.png)
![容器详情](../screenshots/docker/05-container-detail.png)
![容器已停止](../screenshots/docker/06-container-stopped.png)
![删除对话框](../screenshots/docker/07b-remove-dialog.png)
![强制删除对话框](../screenshots/docker/07a-remove-dialog-force.png)
![删除后](../screenshots/docker/07-container-removed.png)
![未安装 Docker 引导](../screenshots/docker/11b-not-installed.png)
![移动端 Docker](../screenshots/docker/11-mobile.png)
![移动端运行容器](../screenshots/docker/11c-mobile-run-dialog.png)

### 2. 镜像 / 网络 / 卷

- **镜像**：列表（仓库、标签、大小、ID）、拉取镜像（输入 `name:tag`）、删除。
- **网络**：列表（名称、驱动、范围）、创建网络（名称、驱动 bridge/overlay 等）、删除。
- **卷**：列表（名称、驱动、挂载点）、创建卷、删除（需确认）。

![镜像页签](../screenshots/docker/08-images-tab.png)
![拉取镜像对话框](../screenshots/docker/08b-pull-dialog.png)
![网络页签](../screenshots/docker/09-networks-tab.png)
![创建网络](../screenshots/docker/09a-network-create-dialog.png)
![卷页签](../screenshots/docker/10-volumes-tab.png)
![创建卷](../screenshots/docker/10a-volume-create-dialog.png)

## 二、数据库管理（database-manager）

内置插件，支持 PostgreSQL 与 MySQL/MariaDB 的可视化运维。数据库连接可使用主机本机 socket/默认端口，也可自定义连接地址、端口、用户名、密码（加密存储）。

### 1. 概览与连接

- 顶部显示本机 PostgreSQL / MySQL 运行状态，可添加/切换自定义连接（如远程数据库或 Docker 中的数据库）。
- 数据库列表：名称、大小、编码、拥有者；系统库删除按钮禁用。

![数据库概览](../screenshots/database/01-db-overview.png)
![新建连接](../screenshots/database/02-db-create.png)

### 2. 表结构与数据

- 选择数据库 → 表列表（表名、行数估算、大小）；点击表查看「结构」（列名、类型、是否可空、默认值、索引）与「数据」（分页浏览）。
- 用户管理：列出用户/角色及其权限。

![表列表](../screenshots/database/03-db-tables.png)
![表结构](../screenshots/database/04-table-schema.png)
![表数据](../screenshots/database/05-table-data.png)
![用户管理](../screenshots/database/09-users.png)

### 3. SQL 控制台

- 选择数据库，输入 SQL，点击执行：显示结果表格（列头、行、NULL、耗时）并写入历史记录。
- 默认只读保护：写操作（INSERT/UPDATE/DELETE/DDL）在只读模式下被拒绝并给出提示；切换到允许写入后仍需二次确认（高危语句如 DROP/TRUNCATE 禁止）。
- 可切换只读/读写，执行结果可复制/导出。

![SQL 查询结果](../screenshots/database/06-sql-console-result.png)
![只读模式拒绝写操作](../screenshots/database/07-sql-readonly-error.png)
![写操作二次确认](../screenshots/database/08-sql-write-confirm.png)

### 4. 备份

- 备份列表：文件名、数据库、大小、时间，可下载、删除。
- 创建备份（选择数据库与格式），恢复备份需确认。

![备份列表](../screenshots/database/10-backups.png)
![恢复确认](../screenshots/database/10b-backups-restore-confirm.png)
![移动端数据库面板](../screenshots/database/11-mobile.png)
