# 内置插件 `docker-manager` — Docker 可视化管理面板（宝塔第二批）

> 通过插件系统（方案 C+A）注册的**内置 native 插件** `docker-manager`：
> - native 导航面板：`DockerManagerPanel`（导航 `nav-plugin-docker-manager` / 视图 `view-plugin-docker-manager`，Order 67，图标 `Container`，标题 `Docker`）
> - native HTTP API：`/api/plugins/docker-manager/api/*`（由宿主插件分发去掉前缀后交给 `internal/dockermgr` 的 handler）
> - **不贡献 `contributes.tools`**：软件中心已内置 `docker` 工具（installer 工具 id `docker`），插件工具 id 冲突会被 `reservedTools` 拒绝；未安装空状态提供「前往软件中心安装 Docker」按钮以及 `apt install -y docker.io` / `sudo systemctl start docker` 引导。

所有远程操作都通过 SSH（`internal/sshpkg.DefaultPool().Get`）在目标主机执行 `docker` CLI；非 root 且不在 docker 组时自动使用 `sudo -n docker`（无免密 sudo 时返回清晰中文错误）。所有命令参数一律经严格正则校验 + `ShellQuote` 单引号转义，绝不把用户输入拼接进未引用的 shell。

---

## 1. 安全说明（重要）

- **严禁操作非本插件创建的容器/镜像/网络/卷**：
  - 本插件只对调用者显式指定的资源 ID/名称执行操作，不做任何隐式批量清理（不实现 `prune`、不提供「清理全部」按钮）。
  - UI 顶栏与容器 Tab 明确提示「只读展示全部容器 · 请勿误操作非本面板创建的容器」；本机当前存在的 `ai-oss-postgres`（镜像 `postgres:16`，`127.0.0.1:5433→5432`，卷 `ai-oss-pgdata`）在面板中**仅作只读展示**。
  - 删除容器默认需确认；运行中/暂停中的容器无 `force` 时后端**先行拒绝**（不执行 `docker rm`），必须在确认框中显式打开「强制删除（-f）」开关。
  - 删除镜像时后端先执行 `docker image inspect` + `docker ps -a --filter ancestor=<id>` 统计使用容器数：被任何容器（运行或停止）使用时**即使不带 force 也直接返回 400 中文错误**——避免多标签镜像（如 `postgres:16` 同时有 `docker.m.daocloud.io/library/postgres:16` 标签）被 `docker rmi <tag>` 仅摘除标签而返回成功。带 `force` 时遵循 docker 自身语义（对运行中容器使用的镜像仍会被 docker 拒绝）。
  - 内置网络 `bridge` / `host` / `none` 在 UI 中禁用删除且后端拒绝；使用中的网络/卷由 docker 拒绝并映射为中文提示。
- **参数校验（`internal/dockermgr/types.go`）**：
  - 镜像 `^[a-zA-Z0-9][a-zA-Z0-9._/:@-]{0,200}$`，拒绝 `; ' " \` $ | & < > ( ) { } [ ] * ? ! ~ # % ^` 空白、换行、NUL、`..`、`-` 开头。
  - 容器名 / 网络名 / 卷名 `^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,62}$`，拒绝 `..` 与 shell 元字符。
  - 端口 1–65535 纯数字；协议仅 `tcp`/`udp`；`hostIp` 仅 `[0-9a-fA-F:.]+`；同一宿主端口重复映射直接拒绝。
  - 环境变量键 `^[A-Za-z_][A-Za-z0-9_.-]{0,127}$`；值拒绝 NUL / `\r` / `\n`；重复键拒绝。
  - 宿主路径/容器路径必须为绝对路径、不含 `..` 段与 shell 元字符；只读挂载追加 `:ro`。
  - 命令：接受字符串（按 shell 风格拆分引号，**不经过 shell 执行**）或字符串数组；拒绝 NUL/换行与未闭合引号；每个参数作为独立 argv 经 `ShellQuote` 单引号传入。
  - 标签键 `^[A-Za-z0-9][A-Za-z0-9._/-]{0,253}$`，值拒绝 NUL/换行。
- **敏感信息脱敏**：
  - `/containers/detail` 返回的 `inspect.Config.Env` 中，键名包含 `PASSWORD` / `PASSWD` / `SECRET` / `TOKEN` / `KEY` / `CREDENTIAL` / `AUTH`（含 `_KEY`、`KEYID` 等）的值统一替换为 `***`，并附带 `Config.EnvRedacted: true` 标记；前端详情对话框与原始 inspect JSON 均只显示脱敏后的内容，并提示「敏感值已脱敏」。
  - 运行容器对话框中环境变量值默认以密码框显示，可点击眼睛图标切换明文。
  - 验证脚本断言详情响应与原始 JSON 中不出现明文密码。
- **超时**：普通 docker 只读操作 15s；`docker stats` 30s；动作/删除 45–60s；拉取镜像 / 运行容器 300s；日志 20s。
- **审计**：所有变更操作（运行/启停/重启/暂停/恢复/强制终止/删除容器、拉取/删除镜像、创建/删除网络、创建/删除卷，含失败原因）写入 `deps.Audit("plugin", "Docker: ...", hostID, hostName, meta{plugin:"docker-manager", action, id/name/image, ok, error?})`；失败不影响主流程。

---

## 2. 文件清单

| 路径 | 说明 |
| --- | --- |
| `internal/dockermgr/types.go` | API 响应类型（`ContainerInfo`/`ContainerStats`/`ImageInfo`/`NetworkInfo`/`VolumeInfo`/`StatusResponse`/`RunRequest` 等）、`OpError`、全部校验函数（镜像/容器名/资源名/端口/env/路径/标签/命令拆分）、`ShellQuote`、敏感 env 脱敏（`IsSensitiveEnvKey`/`RedactEnvLine`/`RedactEnvList`） |
| `internal/dockermgr/operations.go` | `Runner` 抽象与 `sshRunner`、`Ops`（`GetStatus`、`ListContainers`、`InspectContainer`、`GetContainerDetail`、`GetStatsList`/`StatsResponse`、`ContainerAction`、`RemoveContainer`、`BuildRunArgs`/`BuildRunCommand`、`RunContainer`、`GetContainerLogs`、`ListImages`/`PullImage`/`RemoveImage`、`ListNetworks`/`CreateNetwork`/`RemoveNetwork`、`ListVolumes`/`CreateVolume`/`RemoveVolume`）；`docker inspect`/`stats`/`images`/`network`/`volume` 解析与错误中文映射 |
| `internal/dockermgr/handler.go` | HTTP handler（`net/http.ServeMux` 方法+路径模式）；从 `builtin.GetDeps()` 读取 `HostCreds`/`Audit`；`openHost` 经 SSH 连接池；统一 `{error:"中文"}` + `details` 输出 |
| `internal/dockermgr/builtin.go` | `init()` 中 `builtin.Register(...)`（manifest + `contributes.panels`，**无 tools**）与 `builtin.RegisterNative("docker-manager", ...)` |
| `internal/dockermgr/dockermgr_test.go` | Go 单测（见 §5） |
| `internal/api/dockermgr_builtin.go` | 一行 blank import `_ "github.com/nebula-console/nebula/internal/dockermgr"` |
| `components/panels/dockermgr/DockerManagerPanel.tsx` | 面板主组件：顶栏（主机选择器、自动刷新 Switch、刷新）、状态概览（版本/引擎徽章/容器·镜像·卷·网络统计/系统信息）、Tabs（容器/镜像/网络/卷）、未安装与未运行空状态 |
| `components/panels/dockermgr/ContainersTab.tsx` | 容器 Tab：搜索、状态过滤 chips、容器卡片（状态点、端口 chips、网络/IP、命令、相对创建时间、CPU/内存进度条、Net I/O）、行内操作（启动/停止/重启/暂停/恢复/日志/详情/删除） |
| `components/panels/dockermgr/ContainerDialogs.tsx` | 运行容器对话框、日志对话框、详情对话框、删除确认对话框 |
| `components/panels/dockermgr/ResourceTabs.tsx` | 镜像 Tab（列表/拉取/删除/从此镜像运行）、网络 Tab（卡片/新建/删除）、卷 Tab（列表/新建/删除） |
| `components/panels/dockermgr/types.ts` | 前端 API 类型、`dockerApi` fetch 封装、格式化工具（时间/相对时间/字节/百分比/状态文案/domSafe/imageKey） |
| `components/plugins/nativePanels.tsx` | **共享文件**：`NATIVE_PANELS` 追加一项 `DockerManagerPanel` |
| `scripts/verify-dockermgr.mjs` | 后端真实端到端验证（端口 3206，真实 SSH + 真实 Docker） |
| `scripts/verify-dockermgr-ui.mjs` | Playwright UI 验收 + 截图（端口 3416） |
| `docs/screenshots/docker/*.png` + `report.json` | UI 验收截图与报告 |

**未修改**：`internal/nginx/**`、`internal/plugins/**`、`internal/api/server.go`、`components/layout/ConsoleShell.tsx` 等其它 worker 文件。

---

## 3. 后端 API（`/api/plugins/docker-manager/api` + 路径）

所有响应带 `Cache-Control: no-store`；错误统一 `{"error":"中文"}`，部分失败附 `details`（docker 原始输出）或 `output`。

| 方法 | 路径 | 请求 | 成功响应 |
| --- | --- | --- | --- |
| GET | `/status?hostId=` | — | `{hostId, installed, running, version?, apiVersion?, rootless, containers:{total,running,paused,stopped,exited,created,dead,restarting}, images, volumes, networks, info?:{serverVersion,operatingSystem,architecture,cpus,memoryTotal,driver,storageDriver,dataRoot?,loggingDriver?,kernelVersion?,rootless}, error?}` |
| GET | `/containers?hostId=&all=1` | `all=0` 仅返回运行/暂停/重启中 | `{hostId, containers: ContainerInfo[]}`（运行中优先，再按名称排序） |
| GET | `/stats?hostId=` | — | `{hostId, stats: ContainerStats[]}`（`docker stats --no-stream --format '{{json .}}'`；字段 `id`(完整 ID), `name`, `cpuPercent`, `memoryUsage`, `memoryLimit`, `memoryPercent`, `netRx`, `netTx`, `blockRead`, `blockWrite`, `pids`, 以及 `*Raw` 原始字符串） |
| GET | `/containers/detail?hostId=&id=&lines=&timestamps=` | 可选 `lines` 附带日志 | `{container: ContainerInfo, inspect: 精简 inspect（Config.Env 已脱敏，EnvRedacted:true）, logs?:{id,lines,truncated?}}`；不存在 `404` |
| GET | `/container/logs?hostId=&id=&lines=200&timestamps=0` | lines 上限 2000 | `{id, lines: string[], truncated, linesRequested, timestamps}`（stdout+stderr 合并，`docker logs --tail N [--timestamps]`） |
| POST | `/containers/action` | `{hostId, id, action:"start"\|"stop"\|"restart"\|"pause"\|"unpause"\|"kill", timeoutSec?:0-600}` | `{ok, output, container?: ContainerInfo}`；不存在 `404`；运行态不符 `400` 中文 |
| POST | `/containers/run` | `{hostId, image, name?, command?: string\|string[], ports?: [{hostPort, containerPort, protocol?, hostIp?}], env?: [{key, value}], volumes?: [{hostPath, containerPath, readOnly?}], restartPolicy?: "no"\|"always"\|"unless-stopped"\|"on-failure"\|"on-failure:N", network?, labels?, autoPull?:true}` | `{ok, containerId, container?: ContainerInfo, pullLog?}`；名称已存在 `409`；端口占用/镜像不存在等 `400` 中文（`details` 原文） |
| POST / DELETE | `/containers/remove` | `{hostId, id, force?, removeVolumes?}`（DELETE 用 query 参数） | `{ok, deleted, output}`；运行中且未 force → `400 "容器正在运行，请先停止或使用强制删除（force）"`；不存在 `404` |
| GET | `/images?hostId=` | — | `{hostId, images: [{id, shortId, repoTags[], repoDigests[], size, sizeHuman, createdAt, containersUsing}]}`（同一 ID 多标签合并） |
| POST | `/images/pull` | `{hostId, ref}` | `{ok, output, ref, image?}`（超时 300s；`400`/`502` 中文区分不存在与网络不可达） |
| POST | `/images/remove` | `{hostId, id, force?}` | `{ok, deleted, output}`；被容器使用且未 force → `400 "镜像正在被 N 个容器使用..."`；不存在 `404` |
| GET | `/networks?hostId=` | — | `{hostId, networks: [{id, shortId, name, driver, scope, containers, containerNames[], subnet?, gateway?, builtin, createdAt?}]}` |
| POST | `/networks/create` | `{hostId, name, driver?:"bridge", subnet?, gateway?}` | `{ok, id, name, output}`；已存在 `409`；非法名/子网 `400` |
| POST | `/networks/remove` | `{hostId, id?/name?}` | `{ok, deleted, output}`；内置网络 `400 "内置网络（bridge/host/none）不可删除"`；有活动端点 `400` 中文；不存在 `404` |
| GET | `/volumes?hostId=` | — | `{hostId, volumes: [{name, driver, mountpoint, createdAt?, scope?, labels?, containersUsing}]}` |
| POST | `/volumes/create` | `{hostId, name, driver?:"local"}` | `{ok, name, output}`；已存在 `409` |
| POST | `/volumes/remove` | `{hostId, name, force?}` | `{ok, deleted, output}`；使用中 `400` 中文；不存在 `404` |
| GET | `/` | — | 插件 API 索引 `{plugin:"docker-manager", name, version, endpoints}` |
| 其它 | 未知路径 | — | `404 {error:"接口不存在：/api/plugins/docker-manager/api..."}` |

### 3.1 远程命令实现要点

- 远端 shell 头部定义辅助函数 `D()`：root 直接用 `docker`；非 root 若 `docker info` 成功（用户在 docker 组）直接用 `docker`；否则 `sudo -n docker`。所有 docker 调用均为 `D <args...>`，每个参数经 `ShellQuote` 单引号包裹。
- `/status` 单次脚本完成：`command -v docker`、`docker --version`、`docker info --format '{{json .}}'`（base64 传回避免引号/换行问题）、`docker version --format '{{.Server.APIVersion}}'`、镜像/卷/网络数量与 `docker ps -a --format '{{.State}}'` 状态计数。未安装返回 `installed:false`（HTTP 200，不报错）；已安装但 daemon 未运行返回 `installed:true, running:false, error:"Cannot connect..."`。
- `/containers`：`docker ps -aq` 取全部 ID → 单次 `docker inspect <ids>` 严格 JSON 解析 `State/Config/HostConfig/NetworkSettings/Mounts/Name/Image`。`ports` 优先取 `NetworkSettings.Ports`，为空时回退 `HostConfig.PortBindings`；`networks` 含 name/ip/gateway；`mounts` 含 type/name/source/destination/rw；`restartPolicy` 将 `on-failure:N` 规范化。
- `/containers/run`：若指定 `name` 先 `docker inspect <name>` 检测已存在 → `409`；再 `docker image inspect <image>` 检查本地镜像，不存在时 `autoPull`（默认 true）则先 `docker pull`（300s），否则 `400 "本地不存在镜像..."`；最后执行 `docker run -d ...`，捕获 stdout 容器 ID 并重新 inspect 返回 `container`。失败经 `TranslateRunError` 映射：端口占用 →「端口已被占用：宿主端口正在被其他进程或容器使用，请更换宿主端口」等。
- `/stats`：`docker stats --no-stream --format '{{json .}}'`；解析 `CPUPerc`、`MemUsage "used / limit"`、`MemPerc`、`NetIO "rx / tx"`、`BlockIO`、`PIDs`（支持 `kB/MB/GB` 十进制与 `KiB/MiB/GiB` 二进制单位）。`Container` 字段（完整 ID）与 `docker ps -aq --no-trunc` / 名称对齐为完整容器 ID。
- `/images`：`docker images --no-trunc --digests --format '{{json .}}'` 按 ID 合并多标签/多 digest，`containersUsing` 由容器列表的 `ImageID`/镜像引用匹配统计，并与 docker 自身 `Containers` 字段取大值。
- `/networks`、`/volumes`：`ls --format '{{json .}}'` 与批量 `inspect` 分两段（`NEBULA_SPLIT` 分隔）一次取回；`containers` 数量/使用数来自 inspect 与容器列表。

---

## 4. 前端面板 `DockerManagerPanel` 与 `data-testid`

视觉：深色玻璃拟态 + Docker 蓝 `#2496ed` / cyan 强调；容器运行中绿色脉冲状态点，已停止灰色，异常/重启红色；所有操作有 loading / toast / 中文错误态；空状态；窄屏（390×844）自适应无横向溢出。

### 4.1 顶栏与状态概览

| `data-testid` | 说明 |
| --- | --- |
| `docker-root` | 面板根容器 |
| `docker-host-select` / `docker-host-options` / `docker-host-option-<hostId>` | 主机搜索组合框 |
| `btn-docker-refresh` | 刷新状态与全部资源 |
| `docker-auto-refresh` | 自动刷新（stats，每 4s）Switch |
| `docker-last-refreshed` | 最近刷新时间 |
| `docker-loading` / `docker-status-error` / `docker-no-hosts` | 加载中 / 状态错误 / 无主机 |
| `docker-not-installed` / `docker-not-running` | 未安装 / 引擎未运行空状态卡（`btn-docker-open-software`、`btn-docker-retry`、`docker-unavailable-error`） |
| `docker-status-overview` | 状态概览行 |
| `docker-version` | Docker 版本徽章 |
| `docker-engine-badge`（`data-state="running\|stopped"`） | 引擎运行状态徽章 |
| `docker-system-info` / `docker-system-info-mobile` | OS / 架构 / CPU / 内存 / 存储驱动 |
| `docker-stat-containers` / `docker-stat-running` / `docker-stat-images` / `docker-stat-volumes` / `docker-stat-networks` | 统计卡片 |
| `docker-tabs`、`docker-tab-containers`、`docker-tab-images`、`docker-tab-networks`、`docker-tab-volumes`（`data-active`） | 胶囊 Tabs |

### 4.2 容器 Tab（`docker-containers-tab`）

| `data-testid` | 说明 |
| --- | --- |
| `input-docker-search` | 搜索名称/镜像/端口/ID |
| `docker-filter-all` / `docker-filter-running` / `docker-filter-stopped`（`data-active`） | 状态过滤 chips（含计数） |
| `btn-docker-containers-refresh` | 刷新容器列表 |
| `btn-docker-run-container` | 打开运行容器对话框 |
| `docker-containers-loading` / `docker-containers-error` / `docker-containers-empty` / `docker-container-action-error` | 加载/错误/空状态/操作错误条 |
| `docker-container-list` | 容器卡片列表 |
| `container-card-<name>`（`data-state`、`data-container-id`） | 容器卡片（`<name>` 为 `domSafe(name)`） |
| `container-name-<name>`、`container-state-<name>`（`data-state`）、`container-image-<name>`、`container-status-<name>` | 名称/状态徽章/镜像/状态文本 |
| `container-stats-<name>`、`container-cpu-<name>`、`container-mem-<name>`、`container-net-<name>` | 运行中容器的 CPU%/内存进度条与 Net I/O |
| `btn-container-start-<name>` / `btn-container-stop-<name>` | 启动 / 停止 |
| `btn-container-restart-<name>` | 重启 |
| `btn-container-pause-<name>` / `btn-container-unpause-<name>` | 暂停 / 恢复 |
| `btn-container-logs-<name>` | 打开日志对话框 |
| `btn-container-detail-<name>` | 打开详情对话框 |
| `btn-container-remove-<name>` | 打开删除确认框 |

> 注：`<name>` 为容器名经 `domSafe`（非 `[A-Za-z0-9_.-]` 替换为 `_`）处理后的值，例如 `ai-oss-postgres`、`nebula-dtest-ui`。

### 4.3 运行容器对话框（`docker-run-dialog`）

`input-docker-image`（带本地镜像自动补全 `docker-image-suggestions`）、`input-docker-name`、端口行 `input-docker-host-port-<N>` / `input-docker-container-port-<N>` / `select-docker-protocol-<N>` / `btn-docker-remove-port-<N>`、`btn-docker-add-port`、环境变量行 `input-docker-env-key-<N>` / `input-docker-env-value-<N>`（默认 password）/ `btn-docker-toggle-env-<N>`（眼睛切换）/ `btn-docker-remove-env-<N>`、`btn-docker-add-env`、卷挂载行 `input-docker-volume-host-<N>` / `input-docker-volume-container-<N>` / `docker-volume-ro-<N>`（只读开关）/ `btn-docker-remove-volume-<N>`、`btn-docker-add-volume`、`input-docker-command`、`select-docker-restart`、`select-docker-network`、`docker-auto-pull`、`docker-run-error`（中文错误+details）、`btn-docker-run-cancel`、`btn-docker-run-submit`。打开时会按初始镜像重置表单。

### 4.4 日志对话框（`docker-logs-dialog`）

`docker-logs-container-name`、`docker-logs-state`、`select-docker-log-lines`（100/200/500）、`docker-log-timestamps`、`docker-log-autorefresh`（2.5s）、`btn-docker-logs-refresh`、`btn-docker-logs-copy`、`btn-docker-logs-download`、`btn-docker-logs-start` / `btn-docker-logs-stop`（按运行状态启用）、`docker-logs-error` / `docker-logs-loading` / `docker-logs-empty` / `docker-log-viewer`（等宽带行号、自动滚动到底部）。

### 4.5 详情对话框（`docker-detail-dialog`）

`docker-detail-loading` / `docker-detail-error`；分区 `docker-detail-basic`（ID/名称/镜像/镜像 ID/命令/创建时间/状态/退出码/重启策略/PID/资源）、`docker-detail-network`（网络/IP/网关 + 端口映射表 + 默认网关/特权提示）、`docker-detail-mounts`（挂载卷表）、`docker-detail-env`（环境变量表，脱敏值 `***` 以琥珀色显示，行 `docker-detail-env-row-<N>`）、`docker-detail-labels`（标签 chips）、`docker-detail-raw-toggle` / `docker-detail-raw`（可折叠原始 inspect JSON，已脱敏）、`btn-docker-detail-close`。

### 4.6 删除确认框（`docker-remove-dialog`）

提示不可撤销；运行中/暂停中/重启中容器显示「强制删除（-f）」开关 `docker-remove-force`（未开启时 `btn-docker-remove-confirm` 禁用）；`docker-remove-volumes`（同时移除匿名卷 -v）；`docker-remove-error`；`btn-docker-remove-cancel`、`btn-docker-remove-confirm`。已停止容器不显示强制删除开关。

### 4.7 镜像 Tab（`docker-images-tab`）

`input-docker-image-search`、`btn-docker-images-refresh`、`btn-docker-pull-image`、`docker-images-loading/error/empty`、`docker-image-list`、`image-card-<key>`（`data-image-id`；`<key>` 取最短的无仓库前缀标签如 `postgres_16`、`busybox_latest`，否则 shortId）、`image-tag-<key>`、`image-using-<key>`（被 N 个容器使用）、`image-size-<key>`、`btn-image-run-<key>`（打开运行对话框并预填镜像）、`btn-image-remove-<key>`。
拉取对话框 `docker-pull-dialog`：`input-docker-pull-ref`、`docker-pull-error`、`btn-docker-pull-cancel`、`btn-docker-pull-submit`。
删除镜像确认 `docker-image-remove-dialog`：`docker-image-remove-force`、`docker-image-remove-error`、`btn-docker-image-remove-cancel` / `btn-docker-image-remove-confirm`。

### 4.8 网络 Tab（`docker-networks-tab`）

`btn-docker-networks-refresh`、`btn-docker-create-network`、`docker-networks-loading/error`、`docker-network-list`、`network-card-<name>`（`data-builtin`；`<name>`=`domSafe(name)`）、`network-builtin-<name>`、`network-containers-<name>`、`btn-network-remove-<name>`（内置禁用）。
新建对话框 `docker-network-create-dialog`：`input-docker-network-name`、`select-docker-network-driver`、`input-docker-network-subnet`、`docker-network-create-error`、`btn-docker-network-create-cancel`、`btn-docker-network-create-submit`。
删除确认 `docker-network-remove-dialog`：`docker-network-remove-error`、`btn-docker-network-remove-cancel` / `btn-docker-network-remove-confirm`。

### 4.9 卷 Tab（`docker-volumes-tab`）

`btn-docker-volumes-refresh`、`btn-docker-create-volume`、`docker-volumes-loading/error`、`docker-volume-list`、`volume-card-<name>`（`data-volume-name`）、`volume-using-<name>`、`btn-volume-remove-<name>`。
新建对话框 `docker-volume-create-dialog`：`input-docker-volume-name`、`docker-volume-create-error`、`btn-docker-volume-create-cancel`、`btn-docker-volume-create-submit`。
删除确认 `docker-volume-remove-dialog`：`docker-volume-remove-error`、`btn-docker-volume-remove-cancel` / `btn-docker-volume-remove-confirm`。

---

## 5. 验证结果

### 5.1 Go 单测（`go test ./internal/dockermgr/`）— PASS

覆盖：`docker inspect` JSON → `ContainerInfo` 解析（state/ports（含 HostConfig 回退）/networks/mounts/labels/restartPolicy/createdAt/exitCode/command、paused/created）；`docker stats` 解析（CPU% / MemUsage "12.3MiB / 256MiB" / MemPerc / NetIO / BlockIO / PIDs、字节单位十进制与二进制、`AttachStats` 按 ID/名称）；`docker images` 多标签合并与使用数；`docker info` 与未安装/daemon 未运行检测；镜像/容器名/网络/卷名/端口/env/hostPath 校验与注入拒绝（镜像含 `;`、反引号、env 换行/NUL、hostPath `../`、端口 70000、协议非法、重复端口、命令换行/未闭合引号等 23 组拒绝用例）；`BuildRunArgs`/`BuildRunCommand` 参数构造与逐项单引号转义；敏感 env 脱敏（含 `GetContainerDetail` 端到端不泄漏明文）；容器动作/删除运行中错误映射中文；镜像使用中删除拒绝（预检查 + docker conflict 映射）；网络内置拒绝/活动端点/冲突；卷使用中/名校验；`docker run` 端口占用错误映射；HTTP handler 路由、错误码、审计事件。

### 5.2 `node scripts/verify-dockermgr.mjs`（端口 3206）— **PASS: 24  FAIL: 0**

真实 SSH + 真实本机 Docker 29.10.2（`busybox:latest` 作为轻量测试镜像；测试资源统一前缀 `nebula-dtest-`）：

1. 插件注册（builtin/native/默认启用）与 `/api/plugins/contributions` 面板 `DockerManagerPanel`（Order 67，标题 Docker，图标 Container），且未贡献 tools；路由索引与 400/404。
2. 创建 127.0.0.1 测试主机；`/status`：installed=true、running=true、version=29.10.2、containers/images/volumes/networks 统计、系统信息（Ubuntu 22.04.5 LTS · x86_64 · 16 vCPU · 存储驱动 overlayfs）。
3. `/containers` 只读展示 `ai-oss-postgres`（running、`127.0.0.1:5433→5432/tcp`、bridge、卷 `ai-oss-pgdata`）；`/stats` 返回其 CPU/内存/网络数据。
4. 运行 `nebula-dtest-sleep`（`command:["sleep","infinity"]` + `POSTGRES_PASSWORD=secret123`）→ running；`/containers/detail` 返回 `POSTGRES_PASSWORD=***` 且响应不含明文 `secret123`，合并 stats；`/container/logs` 正常；`stop→exited`、`start→running`、`restart→running`、`pause→paused`、`unpause→running`。
5. 无 force 删除运行中容器 → 400「容器正在运行，请先停止或使用强制删除（force）」，容器仍在；force remove → 删除并从列表消失。
6. 端口映射：`nebula-dtest-web` 映射 `127.0.0.1:18100→5432/tcp`，`/containers` ports 正确解析；同端口 `nebula-dtest-dup` → 400「端口已被占用：宿主端口正在被其他进程或容器使用，请更换宿主端口」；清理。
7. 校验：非法镜像（含 `;`）400、名称非法 400、env 含换行 400、端口 99999 400、hostPath `../etc` 400、已存在名称（`ai-oss-postgres`）409、不存在容器 action 404 中文。
8. `/images` 12 个镜像含 `postgres:16`（使用数≥1）；`/images/remove postgres:16`（不带 force）→ 400「镜像正在被 2 个容器使用，无法删除；请先删除使用该镜像的容器」，镜像标签与 `ai-oss-postgres` 均未受影响；`/images/pull alpine:3.21` 成功（约 53s）→ 出现在 `/images` → `/images/remove` 删除测试镜像成功；非法 ref 400。
9. 网络：`bridge/host/none` 内置标记、bridge 子网/网关/容器数；删除内置网络 400；创建 `nebula-dtest-net` → 列出 → 重复创建 409 → 非法名 400 → 删除。
10. 卷：`ai-oss-pgdata` 使用数≥1；创建 `nebula-dtest-vol` → 列出 → 删除；非法名 400；使用中的 `ai-oss-pgdata` 删除（不带 force）→ 400 中文。
11. 审计 31 条 `Docker:` 记录（type=plugin，meta 含 plugin=docker-manager），覆盖运行容器/启停重启暂停恢复/删除容器/创建删除网络/创建删除卷等。
12. 清理确认：0 个 `nebula-dtest-*` 容器/网络/卷残留；`ai-oss-postgres` 仍 running，容器指纹（ID/状态/StartedAt/镜像/Binds/Ports/Mounts）与验证前完全一致，未被触碰。

### 5.3 `node scripts/verify-dockermgr-ui.mjs`（Playwright，端口 3416）— **PASS: 14  FAIL: 0**

console error 0 / pageerror 0 / 未预期失败请求 0；测试容器 `nebula-dtest-ui`（`busybox:latest`，`127.0.0.1:18102→5432`），测试网络 `nebula-dtest-ui-net`，测试卷 `nebula-dtest-ui-vol` 均在流程内/收尾清理；`ai-oss-postgres` 指纹全程未变。

截图（`docs/screenshots/docker/`，逐张人工核对）：

| 文件 | 内容 |
| --- | --- |
| `01-docker-overview.png` | 面板总览：状态概览（Docker 29.10.2 / 引擎运行中 / 系统信息 / 统计）、容器列表含 `ai-oss-postgres` 只读展示与实时 CPU/内存/Net I/O |
| `02-docker-run-dialog.png` | 运行容器对话框：镜像/名称/端口/环境变量（密码框 + 眼睛切换）/命令/重启策略/网络/自动拉取 |
| `03-container-created.png` | 新容器 `nebula-dtest-ui` 卡片 running（端口 chip、网络/IP、命令） |
| `04-container-logs.png` | 日志对话框：容器名与状态徽章、行数/时间戳/自动刷新/刷新/复制/下载、日志查看器 |
| `05-container-detail.png` | 详情对话框：基本信息、端口与网络表、挂载、环境变量 `POSTGRES_PASSWORD=***` 脱敏、标签、原始 inspect JSON |
| `06-container-stopped.png` | 停止后 `已停止` 徽章、`Exited (137)`、启动按钮出现 |
| `07a-remove-dialog-force.png` | 运行中容器删除确认框：强制删除（-f）开关、确认按钮随开关启用 |
| `07b-remove-dialog.png` | 已停止容器删除确认框（无强制开关、不可撤销提示） |
| `07-container-removed.png` | 删除后卡片消失，`ai-oss-postgres` 仍 running |
| `08-images-tab.png` | 镜像 Tab：标签 chips、大小、创建时间、被 N 个容器使用徽标、运行/删除按钮 |
| `08b-pull-dialog.png` | 拉取镜像对话框 |
| `09-networks-tab.png` | 网络 Tab：bridge/host/none 内置标记与子网/网关/容器数、自定义网络卡片 |
| `09a-network-create-dialog.png` | 新建网络对话框（名称/驱动/子网） |
| `10-volumes-tab.png` | 卷 Tab：`ai-oss-pgdata` 使用中徽标、挂载点、新建的测试卷 |
| `10a-volume-create-dialog.png` | 新建卷对话框 |
| `11b-not-installed.png` | 未安装空状态（mock `/status`）：软件中心按钮 + `apt install -y docker.io` 引导 |
| `11-mobile.png` | 窄屏 390×844 面板自适应（无横向溢出） |
| `11c-mobile-run-dialog.png` | 窄屏运行容器对话框 |

`docs/screenshots/docker/report.json` 为脚本生成的完整断言与截图清单。

### 5.4 回归（本 worktree）

- `go build ./...` — PASS
- `go vet ./...` — PASS
- `go test ./internal/...` — PASS（含 `internal/dockermgr` 全部单测）
- `npx tsc --noEmit`（`tsc`）— PASS
- `npm run build:web` — PASS（UI 脚本内执行）
- `node scripts/verify-nginx.mjs --skip-build` — PASS: 24 FAIL: 0（未触碰 `internal/nginx/**`）

---

## 6. 已知限制与说明

- 仅支持单机 Docker Engine（通过 SSH 执行目标主机 `docker` CLI），不支持 Swarm/Kubernetes 资源；不实现镜像/容器/卷 prune 等批量清理操作（避免误删）。
- 卷大小（`size`）未计算（需挂载卷，耗时且需特权，`/volumes` 不返回该字段）。
- 未实现容器重命名、导出/导入、`docker exec`、端口/资源限制编辑、`docker create` 单独接口；运行容器支持镜像/名称/端口/环境变量/卷/命令/重启策略/网络/标签/自动拉取。
- `docker compose` 项目未单独分组展示（容器标签中可见 `com.docker.compose.*` 标签 chips）。
- 自动刷新仅刷新 `/stats`（每 4s）；容器列表与状态由手动刷新或操作后自动刷新。
- 镜像删除预检查与 docker 实际删除之间存在极短竞态窗口，此时由 docker 的 conflict 错误兜底映射为中文提示。
- `ai-oss-postgres` 等非本面板创建的资源仅只读展示；面板不会自动操作任何未显式选中的容器/镜像/网络/卷。
