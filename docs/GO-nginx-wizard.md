# 内置插件 `nginx-wizard` — 建站向导 + 站点批量管理 + 站点备份还原（宝塔第一批 B1）

> **内置 native 插件** `nginx-wizard`（独立插件包 `internal/nginxwiz`，未修改 `internal/nginx/**`）：
> - native 导航面板：`{ID:"nginx-wizard", Title:"建站向导", Icon:"Wand2", Type:"native", Entry:"NginxWizardPanel", Order:62}`
>   - 导航入口：`nav-plugin-nginx-wizard`；视图：`view-plugin-nginx-wizard`
> - native HTTP API：`/api/plugins/nginx-wizard/api/*`
> - 不贡献软件中心工具（nginx 已由内置 `nginx` 插件贡献）；与 `internal/nginx` 的站点文件格式完全兼容（`sites-available` + `sites-enabled` 软链 + `conf.d/*.conf(.disabled)`），可在「Nginx 运维」面板继续管理向导创建的站点。
>
> 所有远程操作均通过 SSH（`sshpkg.DefaultPool().Get` 复用连接池）在目标主机执行；非 root 用户使用 `sudo -n`，无免密 sudo 时返回中文错误「需要免密 sudo 权限（sudo -n）…」。所有写入内容经 **stdin base64** 传输，不经过命令行参数；命令参数一律 `ShellQuote` 单引号转义；变更类操作均经 `nginx -t` 校验并自动回滚。

---

## 1. 文件清单

| 路径 | 说明 |
| --- | --- |
| `internal/nginxwiz/builtin.go` | `init()` 注册插件清单 `builtin.Register(...)` 与 `builtin.RegisterNative("nginx-wizard", ...)` |
| `internal/api/nginxwiz_builtin.go` | 唯一一行 blank import `_ "github.com/nebula-console/nebula/internal/nginxwiz"`（无需改 `server.go`） |
| `internal/nginxwiz/types.go` | `Runner` 接口（`Run(cmd, stdin, timeout)`）与 `OpError` |
| `internal/nginxwiz/models.go` | API 请求/响应结构体（Runtimes、WizardRequest/Plan/CreateResult、SiteSummary、Batch、Backup 等） |
| `internal/nginxwiz/validate.go` | 参数校验：站点名 / 作用域 / 域名（去重/小写/通配/IP）/ 端口 / env key/value / 启动命令注入拒绝 / 绝对路径 / 运行用户 / 代理目标 / 健康检查路径 / 备份 ID；`ShellQuote` |
| `internal/nginxwiz/parser.go` | 轻量 nginx 配置词法/语法解析（server/listen/server_name/ssl_certificate/root/proxy_pass/return） |
| `internal/nginxwiz/templates.go` | 请求规范化（`NormalizeWizardRequest`）、7 类站点 Nginx 配置模板、systemd unit、EnvironmentFile、index.html/index.php/package.json 模板、预览计划 `BuildPlan`（无副作用） |
| `internal/nginxwiz/ops_common.go` | Runner 调用封装、sudo 错误映射、响应标记解析、base64 工具 |
| `internal/nginxwiz/ops_runtimes.go` | 单条 SSH 脚本检测运行环境脚本 + `ParseRuntimesOutput` + `GetRuntimes` |
| `internal/nginxwiz/ops_sites.go` | 站点扫描脚本（base64 打包读取）+ `ParseSitesDump` + `ListSites` / `GetSiteDetail` / 端口冲突检测（按 `nginx -t` 兼容结构解析域名/监听/SSL/应用类型） |
| `internal/nginxwiz/scripts_create.go` | 建站执行脚本生成器：文件清单（pipe 分隔、base64 内容）、可选 `apt-get install -y php-fpm`、站点配置写入 + 软链、`nginx -t`、systemd enable/--now、reload；任一步失败调用 `rollback()` 回滚已创建站点/软链/单元/env/文件/目录 |
| `internal/nginxwiz/ops_create.go` | `PlanWizard` / `CreateWizard`：运行时检测 → 校验 → 同名 409 → 端口冲突 400 → 执行 → 解析步骤/服务状态 → 错误映射（400 + `{error, details, rolledBack, log, steps}`） |
| `internal/nginxwiz/ops_batch.go` | 批量操作脚本（快照 → 全部应用 → `nginx -t` → 失败整体回滚到操作前快照 → reload）+ `BatchSites`（enable/disable/delete/reload） |
| `internal/nginxwiz/ops_backups.go` | 备份存储 `/var/backups/nebula-nginx/<UTC时间戳>/`（`manifest.json` + `files/<scope>/<file>`）；创建/列表（倒序最多 50）/恢复（overwrite / skip-existing，`nginx -t` 失败回滚）/删除/下载（tar.gz 流） |
| `internal/nginxwiz/handler.go` | HTTP handler（Go 1.22 `ServeMux` 方法+路径模式）、SSH 连接池获取、统一 JSON/错误、安全响应头、审计 |
| `internal/nginxwiz/nginxwiz_test.go` | Go 单测：校验（名称/域名/端口/env/命令注入/路径/用户/代理/备份 ID）、7 类模板生成、plan 无副作用、create 流程与回滚、冲突/端口占用、站点 dump 解析、批量脚本生成与解析/回滚、备份清单解析/创建/恢复/删除/下载、HTTP handler 路由 |
| `components/panels/nginxwiz/types.ts` | 前端 API 类型、`wizApi` fetch 封装（保留 `details`/`rolledBack`/`log`/`steps`）、`splitDomains`/`formatBytes`/`formatTime` |
| `components/panels/nginxwiz/NginxWizardPanel.tsx` | 面板主组件：顶栏（Wand2 图标 + 说明 + 主机搜索组合框 + 刷新运行环境）+ 二级 Tabs（建站向导 / 批量管理 / 备份还原） |
| `components/panels/nginxwiz/WizardTab.tsx` | 建站向导 Tab：运行环境状态条、7 类型卡片组（可用/未安装徽标）、动态表单、预览配置、一键创建、步骤/结果卡、错误与回滚说明 |
| `components/panels/nginxwiz/BatchTab.tsx` | 批量管理 Tab：搜索、全选、站点表（复选框/名称/scope/域名/监听/状态/类型）、批量启用/禁用/删除（确认框）/重新加载、逐项结果与错误详情 |
| `components/panels/nginxwiz/BackupsTab.tsx` | 备份还原 Tab：备注 + 立即备份全部/备份选中、备份卡片（时间/备注/站点数/大小/站点标签）、恢复确认对话框（模式选择 + 站点列表）、下载 tar.gz、删除确认、恢复结果卡 |
| `components/plugins/nativePanels.tsx` | **共享文件最小追加**：`NATIVE_PANELS` 新增一项 `NginxWizardPanel` 懒加载映射 |
| `scripts/verify-nginxwiz.mjs` | 后端端到端验证（端口 3201，真实 SSH + nginx + systemd + curl） |
| `scripts/verify-nginxwiz-ui.mjs` | Playwright 真实浏览器 UI 验收 + 截图（端口 3411） |
| `docs/screenshots/nginxwiz/*.png` | UI 验收截图（`01-wizard-init.png` … `07-mobile.png`）+ `report.json` |

**未修改**：`internal/nginx/**`、`internal/plugins/**`、`internal/api/server.go`、`components/layout/ConsoleShell.tsx`、`components/panels/nginx/**` 及任何其它 worker 文件。

---

## 2. 插件注册

```go
builtin.Register(builtin.Definition{
    ID: "nginx-wizard", Name: "Nginx 建站向导", Version: "1.0.0",
    Icon: "Wand2", Color: "#a78bfa", Category: "ops",
    Permissions: []string{"hosts:read", "api:proxy", "notifications"},
    Backend: &builtin.Backend{Mode: "native"},
    Contributes: builtin.Contributes{
        Panels: []builtin.Panel{
            {ID: "nginx-wizard", Title: "建站向导", Icon: "Wand2", Type: "native", Entry: "NginxWizardPanel", Order: 62},
        },
    },
})
builtin.RegisterNative("nginx-wizard", http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
    NewHandler(builtin.GetDeps()).ServeHTTP(w, r)
}))
```
新增内置插件默认启用；`handler` 处理每个请求时从 `builtin.GetDeps()` 读取 `HostCreds` / `Audit`，无初始化竞态。

---

## 3. 后端 API（相对路径 = `/api/plugins/nginx-wizard/api` + 路径）

所有响应带 `Cache-Control: no-store`、`X-Content-Type-Options: nosniff`、`X-Frame-Options: DENY`、`Referrer-Policy: no-referrer`。错误统一 `{"error":"中文"}`；校验/执行失败附 `details`（`nginx -t` 或 systemctl 输出）、`rolledBack`、`log`、`steps` 等扩展字段。

| 方法 | 路径 | 请求 | 成功响应 |
| --- | --- | --- | --- |
| GET | `/runtimes?hostId=` | — | `{hostId, os, distro, php:{installed,version?,fpmService?,fpmSock?}, node:{installed,version?,binPath?}, java:{...}, go:{...}, python3:{...}, pm2:{installed}, systemd, sudo:"root"\|"passwordless"\|"none", nginx:{installed,version?,running}, sites:{count}}` |
| POST | `/wizard/plan` | `WizardRequest` | `{ok:true, type, name, files:[{path,content,description,mode}], commands:[{description,command}], warnings:[], ports:[], installPackages?, appSpec?, service?, url, domain}`（**不落盘**） |
| POST | `/wizard/create` | `WizardRequest`（含 `hostId`） | `{ok:true, site:{name,scope,path,enabled,domains,listenPort,type,appPort?}, service?:{name,active,status}, files:[], steps:[{title,ok,output}], url}` |
| GET | `/sites?hostId=` | — | `{hostId, sites:[{name,scope,enabled,path,domains[],listens[],hasSsl,hasApp,appType?,updatedAt,status:"ok"\|"disabled",size,summary}]}` |
| GET | `/sites/detail?hostId=&name=&scope=` | — | `{site, content}`；不存在 `404` |
| POST | `/sites/batch` | `{hostId, action:"enable"\|"disable"\|"delete"\|"reload", names:[{name,scope}]}` | `{ok:true, action, results:[{name,scope,action,ok,error?}], reloaded}` |
| POST | `/backups/create` | `{hostId, names?:[{name,scope}], note?}`（省略 names = 全部站点） | `{ok:true, backup:{id, createdAt, note, sites:[{name,scope,enabled,path,size}], sizeBytes}}` |
| GET | `/backups?hostId=` | — | `{backups:[{id, createdAt, note, sites:[{name,scope,enabled,path,size}], sizeBytes}]}`（倒序，最多 50） |
| POST | `/backups/restore` | `{hostId, id, mode?:"overwrite"\|"skip-existing"}` | `{ok:true, restored:[...], skipped:[...], reloaded, backupId}` |
| POST | `/backups/delete` | `{hostId, id}` | `{ok:true, id}` |
| GET | `/backups/download?hostId=&id=` | — | `application/gzip` 流，`Content-Disposition: attachment; filename="nebula-nginx-sites-<id>.tar.gz"` |
| GET | `/` | — | API 索引 `{plugin:"nginx-wizard", name, version, endpoints}` |
| 其它 | 未知路径 | — | `404 {error:"接口不存在：..."}` |

### 3.1 `WizardRequest` 字段

```json
{
  "hostId": "host_xxx",
  "type": "static|php|node|java|go|python|proxy",
  "name": "my-site",
  "domains": ["example.com", "*.example.com"],
  "listenPort": 80,
  "scope": "sites-available|conf.d",
  "phpVersion": "8.1",
  "installPhp": false,
  "root": "/var/www/my-site",
  "proxyTarget": "http://127.0.0.1:8080",
  "ssl": false,
  "forceHttps": false,
  "createIndex": true,
  "app": {
    "port": 3000,
    "startCommand": "node index.js",
    "cwd": "/opt/nebula-apps/my-site",
    "user": "ubuntu",
    "env": [{"key": "NODE_ENV", "value": "production"}],
    "healthPath": "/health"
  }
}
```

### 3.2 校验规则
- **站点名**：`^[A-Za-z0-9][A-Za-z0-9_-]{0,40}$`（不接受 `/ \ ; ' " \` $ 空格 ..`）。
- **域名**：去空格、小写、去重；支持逗号/空格分隔；字符白名单 `^[A-Za-z0-9.*_-]+$`；通配符仅允许 `*.example.com` 形式；允许 IPv4；至少 1 个、最多 32 个；禁止 `..`。
- **监听端口**：默认 80；范围 1–65535；应用端口不得等于监听端口，且不得与已有站点的 Nginx 监听端口冲突；监听端口被其他站点占用 → 400 中文提示。
- **作用域**：`sites-available`（默认，创建软链）或 `conf.d`（直接生效）；其它值拒绝。
- **环境变量 key**：`^[A-Za-z_][A-Za-z0-9_]*$`；重复 key 拒绝；value 禁止换行/空字节，最多 4KB；env 文件以 base64 经 stdin 传输，`0600` 权限并 `chown` 运行用户。
- **启动命令**：禁止 `;`、`&&`、`||`、`|`、`` ` ``、`$(`、`${`、`>`、`<`、换行与空字节（`=>` JS 箭头函数 token 允许）；最长 1024 字符；进入 systemd unit 时前缀裸命令 `node/java/go/python3` 会解析为绝对路径。
- **路径**（`root`/`cwd`）：必须是绝对路径、仅 `[A-Za-z0-9._/-]`、禁止 `..` 与 `//`。
- **运行用户**：`^[a-z_][a-z0-9_-]{0,31}$`，默认 `ubuntu`（可选 `root`）；主机上创建前校验用户存在。
- **代理目标**：`http://` 或 `https://`，允许裸 `host:port`（自动补 `http://`）；主机名白名单、端口 1–65535；禁止查询/锚点/`..`/特殊字符。

### 3.3 建站执行顺序与回滚
① 检测运行环境（缺 nginx / 缺对应运行时（node/java/go/python3）/ 缺 PHP-FPM 且未勾选 `installPhp` → 400 中文提示）→ ② 同名站点已存在 → 409；端口冲突 → 400 → ③ 远端脚本：写 manifest（stdin，`action|path|mode|owner|base64`）→ 可选 `apt-get install -y php-fpm`（记录到 steps，检测 socket `/run/php/php<ver>-fpm.sock`）→ 写应用目录/文件（静态 index.html 或 index.php 若缺；Node `package.json` 若缺；env 文件 `0600`；systemd unit `/etc/systemd/system/nebula-<name>.service`，含 `WorkingDirectory`/`ExecStart`/`EnvironmentFile=-/etc/nebula-apps/<name>.env`/`Restart=always`/`User=`）→ 写 Nginx 站点配置到 `sites-available` 并建 `sites-enabled` 软链（或 `conf.d/<name>.conf`）→ ④ `nginx -t` 失败 → 删除站点/软链/unit/env/已创建文件与空目录回滚 → ⑤ `systemctl daemon-reload && systemctl enable --now nebula-<name>`（检查 `is-active`，失败取 status+journal 日志并回滚）→ ⑥ `systemctl reload nginx`（失败回滚）→ 返回 `{ok:true, site, service?, files, steps, url}`。
- 类型模板：`static`（root/index/try_files/访问错误日志）、`php`（`location ~ \.php$ { include snippets/fastcgi-php.conf; fastcgi_pass unix:/run/php/php<ver>-fpm.sock; }`）、`node/java/go/python`（`proxy_pass http://127.0.0.1:<app.port>` + Upgrade/Connection/Host/X-Real-IP/X-Forwarded-* 头 + 可选 `healthPath` location）、`proxy`（`proxy_pass <proxyTarget>`）。
- 监听：`listen <port>;`（默认 80 时为 `listen 80;`，非 80 时为 `listen <port>;`，测试使用 127.0.0.1 上自定义端口）。
- 失败响应：`400 {error, details, rolledBack, log, steps}`（或 409 同名）；SSH/远端基础设施错误 502。
- `ssl` 为向导预留开关（仅生成警告"稍后可在「SSL 证书管理」中申请"），`forceHttps` 在未启用 SSL 时给出警告并忽略。

### 3.4 批量操作
- 先校验全部 `names`（`ValidateSiteRef`：accept 与 nginx 插件兼容的名称集，conf.d 自动去除 `.conf`/`.conf.disabled` 后缀），去重；不存在的站点在变更前即检测并返回 `404 {error:"站点不存在：..."}`。
- 远端脚本：逐项快照（文件 + 软链目标 / conf.d 双态）→ 依次应用（enable：建软链 / 去掉 `.disabled`；disable：删软链 / 改 `.disabled`；delete：备份到 `/etc/nginx/.nebula-backups/<ts>-<name>` 后删除软链+文件）→ `nginx -t` → 失败则**全部回滚到操作前快照**并返回 `400 {error, details, rolledBack:true, results, log}` → 成功 `systemctl reload nginx`（仅 active/reloading 时）→ `200 {ok:true, action, results:[{name,scope,action,ok,error?}], reloaded:true}`。
- `action:"reload"` 允许空 `names`，仅执行 `nginx -t` + reload。

### 3.5 备份与还原
- 存储：`/var/backups/nebula-nginx/<UTC时间戳[-n]>/`，`0700`，包含 `manifest.json`（`id/createdAt/note/sites[{name,scope,enabled,path,file,size}]`）与 `files/<scope>/<file>`；`id` 形如 `20261221T055147Z` 或冲突时 `20261221T055147Z-1`。
- `create`：省略 `names` 备份全部（sites-available 全部文件 + conf.d 全部 `.conf`/`.conf.disabled`）；指定 `names` 时逐个校验存在性（缺失 404）、记录当前启用状态；无任何站点（全量）→ 400「没有可备份的站点」。
- `restore`：读取 manifest；`overwrite` 覆盖同名文件并按 manifest 还原 enabled 软链/`.conf.disabled` 状态；`skip-existing` 跳过目标主机已存在的站点（文件或软链存在）；恢复前快照目标 → `nginx -t` 失败回滚到恢复前状态并返回 `400 {error, details, rolledBack:true}` → 成功 reload → `{ok:true, restored, skipped, reloaded, backupId}`。
- `download`：远端 `tar -czf - -C /var/backups/nebula-nginx <id> | base64`，Go 侧解码后以 `application/gzip` 流式返回，文件名 `nebula-nginx-sites-<id>.tar.gz`。
- 备份 ID 严格校验 `^\d{8}T\d{6}Z(-\d+)?$`，防止路径穿越。

### 3.6 审计
所有变更操作通过 `deps.Audit("plugin", "中文消息", hostID, hostName, meta)` 记录（`meta.plugin = "nginx-wizard"`）：
- `建站向导: 创建 <type> 站点 <name>` / `建站向导: 创建站点 <name> 失败：...`
- `站点批量管理: 批量启用/批量禁用/批量删除/重新加载 Nginx ...` / 失败记录
- `站点备份: 创建备份 <id>` / `恢复备份 <id>` / `删除备份 <id>` 及失败记录

---

## 4. 前端面板 `NginxWizardPanel`

导航：`nav-plugin-nginx-wizard`（视图 `view-plugin-nginx-wizard`）；根节点 `data-testid="nginxwiz-root"`。

### 4.1 顶栏与 Tabs
| testid | 说明 |
| --- | --- |
| `wizard-host-select` / `wizard-host-select-wrap` / `wizard-host-options` / `wizard-host-option-<hostId>` | 主机搜索组合框（未传 `hosts` 时自取 `/api/hosts`） |
| `btn-wizard-refresh-runtimes` | 刷新运行环境与站点列表 |
| `wizard-last-refreshed` | 最近刷新时间 |
| `wizard-tabs` / `wizard-tab-btn`（建站向导）/ `wizard-tab-batch`（批量管理，带站点数徽标）/ `wizard-tab-backups`（备份还原） | 二级 Tabs |
| `wizard-hosts-loading` / `wizard-no-hosts` | 加载/空主机状态 |

### 4.2 建站向导 Tab（`wizard-tab`）
| testid | 说明 |
| --- | --- |
| `wizard-runtime-bar` | 运行环境状态条 |
| `wizard-rt-nginx` / `wizard-rt-php` / `wizard-rt-node` / `wizard-rt-java` / `wizard-rt-go` / `wizard-rt-python3` / `wizard-rt-systemd` / `wizard-rt-sudo` | 各运行时徽标（已安装/未安装/运行中/sudo 模式） |
| `wizard-runtime-error` | 运行环境检测失败文案 |
| `wizard-nginx-missing` / `wizard-nginx-stopped` | Nginx 未安装/未运行提示条 |
| `wizard-type-cards` / `wizard-type-static` / `wizard-type-php` / `wizard-type-node` / `wizard-type-java` / `wizard-type-go` / `wizard-type-python` / `wizard-type-proxy` | 类型选择卡片（`data-active`；带可用/未安装徽标） |
| `wizard-type-unavailable` | 所选类型运行时未安装提示 |
| `wizard-form` | 表单容器 |
| `input-wizard-name` | 站点名称 |
| `input-wizard-domains` | 域名/绑定（逗号或空格分隔；下方实时显示 chips） |
| `input-wizard-port` | 监听端口（默认 80） |
| `select-wizard-scope` | 作用域（sites-available / conf.d） |
| `input-wizard-root` | 站点根目录（static/php） |
| `input-wizard-php-version` | PHP 版本（php） |
| `switch-wizard-install-php` | 自动安装 PHP-FPM 开关（PHP 未安装时显示） |
| `wizard-app-fields` | 应用进程配置容器（node/java/go/python） |
| `input-wizard-app-port` / `input-wizard-start-command` / `input-wizard-cwd` / `select-wizard-user` / `input-wizard-health-path` | 应用端口 / 启动命令 / 运行目录 / 运行用户（ubuntu/root）/ 健康检查路径 |
| `input-wizard-env-key-N` / `input-wizard-env-val-N` / `btn-wizard-env-add` / `btn-wizard-env-remove-N` | 环境变量键值对编辑 |
| `input-wizard-proxy-target` | 反向代理目标（proxy） |
| `switch-wizard-create-index` | 创建默认首页 index.html/index.php |
| `switch-wizard-ssl` / `switch-wizard-force-https` | SSL 预留开关 / 强制 HTTPS |
| `btn-wizard-plan` | 预览配置按钮 |
| `btn-wizard-create` | 一键创建站点按钮 |
| `wizard-output` | 右侧输出区容器 |
| `wizard-empty-preview` | 空状态（预览/结果占位） |
| `wizard-plan-loading` / `wizard-plan-error` | 预览加载中 / 预览错误 |
| `wizard-plan-panel` | 预览结果面板 |
| `wizard-plan-url` / `wizard-plan-warnings` / `wizard-plan-warning-N` / `wizard-plan-install` | 访问 URL / 警告列表 / 将安装软件包 |
| `wizard-plan-files` / `wizard-plan-file-N` / `wizard-plan-content-N` | 将写入的文件列表（路径/说明/权限 + 只读等宽代码块） |
| `wizard-plan-commands` / `wizard-plan-command-N` | 将执行的命令列表 |
| `wizard-creating` | 创建中提示 |
| `wizard-result` | 成功结果卡 |
| `wizard-result-url` / `wizard-result-service`（`data-active`）/ `wizard-steps` / `wizard-step-N`（`data-ok`） | 访问 URL / 应用服务状态 / 逐步骤结果（可展开输出） |
| `btn-wizard-open-nginx` | 「打开 Nginx 面板」按钮（`onOpenPluginPanel("nginx","nginx")`，回退 `nebula:navigate` 事件） |
| `wizard-error` / `wizard-error-message` / `wizard-error-rollback`（`data-rolled-back`）/ `wizard-error-step-N` / `wizard-error-details` | 失败错误、回滚说明、失败步骤与可展开的 details/log |

### 4.3 批量管理 Tab（`batch-tab`）
| testid | 说明 |
| --- | --- |
| `input-wizard-site-search` | 搜索站点名称/域名/端口/类型 |
| `btn-batch-enable` / `btn-batch-disable` / `btn-batch-delete` / `btn-batch-reload` / `btn-batch-refresh` | 批量操作工具条 |
| `batch-select-all-label` / `batch-select-all` | 全选当前过滤结果（支持半选） |
| `batch-table` | 站点表容器 |
| `batch-row-<scope>-<name>`（`data-selected` / `data-enabled`） | 站点行 |
| `batch-check-<scope>-<name>` | 行复选框 |
| `batch-site-name-<name>` / `batch-status-<name>` | 站点名 / 状态徽标（已启用/已禁用 + SSL） |
| `batch-results` / `batch-result-N`（`data-ok`） | 逐项操作结果 |
| `batch-error` / `batch-error-message` / `batch-error-details` | 批量失败错误 + 回滚说明 + details |
| `batch-empty` / `batch-loading` / `batch-load-error` / `batch-no-match` | 空状态/加载/错误/无匹配 |
| `batch-delete-dialog` / `batch-delete-list` / `btn-batch-delete-cancel` / `btn-batch-delete-confirm` | 批量删除确认框（列出 N 个站点名称） |

### 4.4 备份还原 Tab（`backups-tab`）
| testid | 说明 |
| --- | --- |
| `input-backup-note` | 备份备注 |
| `btn-backup-create-all` | 立即备份全部站点 |
| `btn-backup-create-selected` | 备份选中站点（来自批量管理 Tab 勾选） |
| `btn-backup-refresh` | 刷新备份列表 |
| `backup-card-<id>` / `backup-id-<id>` / `backup-note-<id>` | 备份卡片（时间、备注、站点数、大小、站点标签） |
| `btn-backup-restore-<id>` / `btn-backup-download-<id>` / `btn-backup-delete-<id>` | 恢复 / 下载 tar.gz / 删除 |
| `restore-dialog` / `restore-mode-overwrite` / `restore-mode-skip` / `restore-sites-list` / `btn-restore-cancel` / `btn-restore-confirm` | 恢复确认对话框（模式选择 + 将恢复的站点列表） |
| `backup-delete-dialog` / `btn-backup-delete-cancel` / `btn-backup-delete-confirm` | 删除备份确认框 |
| `restore-result` / `btn-restore-go-batch` | 恢复结果卡（恢复/跳过站点 + 重载状态 + 查看站点列表） |
| `backups-error` / `backups-error-details` | 操作错误 + details |
| `backups-empty` / `backups-loading` / `backups-load-error` / `backups-list` | 空状态/加载/错误/列表 |

---

## 5. 验证结果

### 5.1 后端端到端 `node scripts/verify-nginxwiz.mjs`（端口 3201）— **18 PASS / 0 FAIL**
- 插件注册（`builtin=true`、`native`、默认启用）、贡献面板 `nginx-wizard`（`NginxWizardPanel`/`Wand2`/order 62）、API 基础路由（缺 hostId 400 / 不存在 404 / 索引）。
- `/runtimes` 检测到 nginx 1.18.0（运行中）、node v24.24.0、python3 3.10.12、systemd、sudo=passwordless、php.installed=false。
- `/wizard/plan`（static/node/proxy）不创建任何文件/服务；域名去重/小写；systemd unit/proxy_pass/ports/warnings 正确。
- 创建 `wiz-static`（18091）→ curl 返回含站点名 HTML；`wiz-node`（app 18092，nginx 18093，`node -e` 启动命令）→ systemd active + env 0600 + unit 内容 + curl `wiznodeok`；`wiz-proxy`（18094 → 18092）→ curl `wiznodeok`。
- PHP 未安装：create 返回 400 中文提示；`installPhp` plan 给出 `installPackages:["php-fpm"]` 与 fastcgi_pass 配置。
- 重复同名 409；端口冲突 400；18 项非法输入（名称 `;`/`..`、端口 70000/-1、域名非法/空/通配非法、env key 非法、启动命令 `;rm`/`&&`/`$()`/换行、应用端口非法/等于监听端口、代理目标非法/协议非法、type/scope 非法）全部 400 且无残留文件。
- 批量 disable（curl 不通）/ enable（恢复）/ reload / delete（文件移除 + curl 不通）；不存在站点 404；非法 action 400；空 names 400。
- 备份全部（4 站点）/ 备份选中（仅 1 站点）/ 列表包含新备份 / 删除选中备份；删除 `wiz-static` 后 `skip-existing` 仅恢复缺失站点、`overwrite` 全部恢复，curl 可访问；非法 mode 400；不存在备份 404。
- 下载 tar.gz（2070B，`application/gzip`，`Content-Disposition` 含备份 ID）可 `tar -tzf` 解压且含 `manifest.json` 与站点文件；非法备份 ID 400。
- 43 条 `nginx-wizard` 审计记录（type=plugin），覆盖创建 static/node/proxy、批量禁用/启用/删除、创建/恢复/删除备份。
- 清理后 nginx active、无测试站点/服务/目录/备份残留。

### 5.2 UI 验收 `node scripts/verify-nginxwiz-ui.mjs`（端口 3411）— **8 PASS / 0 FAIL**
- 导航 `nav-plugin-nginx-wizard` 打开建站向导，运行环境状态条（nginx 运行中 / node / python3 等徽标）、7 类型卡片、表单与空状态预览；`01-wizard-init.png`。
- 选择 Node.js 应用 → 填名称/域名/监听端口/应用端口/启动命令/运行目录/用户/2 个环境变量 → 预览配置（4 个文件：站点配置、systemd unit、env、package.json；命令列表；警告）；预览未创建任何文件；`02-wizard-plan.png`。
- 一键创建 → 成功结果卡（URL `http://wiz-ui.local:18111`、服务 `nebula-wiz-ui-node` active、4 个步骤全部 ok、文件列表、打开 Nginx 面板按钮）→ curl 返回 `wiz-ui-ok`；`03-wizard-created.png`。
- 批量管理 Tab 搜索/勾选/批量禁用 → 逐项结果、状态徽标「已禁用」、curl 不通；`04-batch.png`。
- 批量启用恢复 → 备份还原 Tab 立即备份（备注「UI 验收备份」）→ 列表出现 → API 删除站点 → 恢复确认框（显示站点列表）→ 覆盖恢复 → 结果卡 + 站点回来且 curl 返回 `wiz-ui-ok`；`05-backup-restore.png`。
- 非法输入（名称 `bad;name` + 端口 70000）→ 错误面板中文文案 + 未产生回滚说明；`06-wizard-validation.png`。
- 窄屏 390×844：无横向溢出（root 366×716，docOverflow=0）；`07-mobile.png`。
- console error 0 / pageerror 0 / 未预期失败请求 0。

### 5.3 回归
- `go build ./...` ✅、`go vet ./...` ✅、`go test ./internal/...` ✅（含 `internal/nginxwiz` 全部单测）、`npx tsc --noEmit` ✅、`npm run build:web` ✅。
- `node scripts/verify-nginx.mjs`（nginx 面板回归）**24 PASS / 0 FAIL**。
- 清理后本机 nginx 保持 active，`/etc/nginx/sites-available` 仅 `default`，`/etc/nginx/conf.d` 为空，无 `/var/backups/nebula-nginx`、无 `nebula-wiz-*` 服务残留。

### 5.4 截图清单（`docs/screenshots/nginxwiz/`）
- `01-wizard-init.png` — 建站向导初始态（运行环境条/类型卡片/静态表单/空预览）
- `02-wizard-plan.png` — Node 应用表单 + 配置预览（文件/命令/警告）
- `03-wizard-created.png` — 创建成功结果卡 + 步骤列表
- `04-batch.png` — 批量管理（搜索、勾选、批量禁用结果）
- `05-backup-restore.png` — 备份还原（恢复结果 + 备份列表）
- `06-wizard-validation.png` — 非法输入校验错误面板
- `07-mobile.png` — 窄屏 390×844
- `report.json` — UI 验收结构化报告

---

## 6. 已知限制
- **PHP**：本机未安装 PHP-FPM，因此 `verify-nginxwiz.mjs` 仅验证「未安装提示 400 + installPhp plan 返回 installPackages/fastcgi_pass 模板」；真实 `apt-get install -y php-fpm` 流程已实现（脚本步骤 + socket 自动探测与配置重写），但因需联网 apt 安装未在自动化脚本中实际执行。
- **Java/Go/Python 应用**：模板/单元/代理配置由单测覆盖；e2e 仅真实创建了 Node 应用（本机 java 未安装；go/python 模板相同）。
- **SSL**：向导仅预留开关并给出警告，实际证书申请需在 SSL 证书管理（ng-ssl worker）中完成；未生成 443/HTTPS 配置。
- **批量操作失败回滚**：单测通过 fake runner 验证了 `nginx -t` 失败整体回滚路径与 400/details/rolledBack 响应；e2e 脚本验证了正常批量与不存在站点 404，未在真实主机写入非法站点来触发批量回滚（避免污染系统 nginx 配置）。
- **备份列表 sizeBytes**：列表接口的 `sizeBytes` 为 manifest 中站点文件大小之和的估算（创建时返回 `du -sb` 精确目录大小，仅对创建响应可见）；需要精确大小时可下载 tar.gz 查看。
- **conf.d 删除/恢复**：conf.d 站点以 `conf.d/<name>.conf` 或 `.conf.disabled` 管理；恢复时按 manifest 还原启用状态。
- **应用端口冲突检测**：向导会校验应用端口不被现有 Nginx 站点监听端口占用，但不会主动探测主机上其它进程是否已监听该端口（例如已有 node/python 服务）。
