# 内置插件 `nginx` — Nginx 一键安装 + 可视化运维面板

> 通过插件系统（方案 C+A，由 Worker PK 提供框架）注册的**内置 native 插件** `nginx`：
> - 软件中心工具贡献：`nginx`（apt 安装，合并进 `/api/install/tools`）
> - native 导航面板：`NginxPanel`（导航 `nav-plugin-nginx` / 视图 `view-plugin-nginx`）
> - native HTTP API：`/api/plugins/nginx/api/*`（由宿主插件分发去掉前缀后交给 `internal/nginx` 的 handler）

所有远程操作都通过 SSH（`internal/sshpkg.Dial`）在目标主机执行；宿主用户非 root 时命令前加 `sudo -n`，无免密 sudo 时返回清晰中文错误「需要免密 sudo 权限（sudo -n）」。

---

## 1. 文件清单

| 路径 | 说明 |
| --- | --- |
| `internal/nginx/parser.go` | nginx 配置词法/语法解析：`server{...}`（listen / server_name / ssl_certificate / root / proxy_pass / return）、`upstream name { server ...; }`、`access_log` / `error_log` |
| `internal/nginx/validate.go` | 站点名称/作用域校验、单引号转义 `ShellQuote`、路径规范化、站点摘要生成 |
| `internal/nginx/scripts.go` | 全部远程 shell 脚本生成（状态、站点扫描、保存/启停/删除、主配置读取/保存、日志、服务操作）；内容只经 base64 经 stdin 写入，命令参数一律单引号转义 |
| `internal/nginx/operations.go` | 业务操作：`GetStatus`、`ServiceAction`、`ListSites`、`GetSiteDetail`、`SaveSite`、`ToggleSite`、`DeleteSite`、`GetConfig`、`SaveConfig`、`GetLogs`、`GetUpstreams`、`SiteTemplates`；`Runner` 抽象便于单测注入 |
| `internal/nginx/handler.go` | HTTP handler（`net/http.ServeMux`，Go 1.22 方法+路径模式）；从 `builtin.GetDeps()` 读取 `HostCreds` / `Audit`；错误统一 `{error:"中文"}`，校验失败附 `details` |
| `internal/nginx/builtin.go` | `init()` 中 `builtin.Register(...)`（manifest + `contributes.panels/tools`）与 `builtin.RegisterNative("nginx", ...)` |
| `internal/nginx/nginx_test.go` | 单测：配置解析、名称校验、注入防护、脚本生成、保存/回滚/冲突/sudo/日志/上游/配置/审计等（fake `Runner` + `httptest`） |
| `internal/api/nginx_builtin.go` | 唯一一行 blank import `_ "github.com/nebula-console/nebula/internal/nginx"`，确保插件包被链接 |
| `components/panels/nginx/NginxPanel.tsx` | 面板主组件：导出 `NginxPanel`（命名 + default）；主机搜索 ComboBox、状态条、服务操作、二级 Tabs |
| `components/panels/nginx/StatusBar.tsx` | 已安装状态条（状态徽章/版本/PID/配置检测/端口 chips/操作按钮组）与未安装空状态卡 + NDJSON 一键安装日志框 |
| `components/panels/nginx/SitesTab.tsx` | 站点标签页：搜索、新建、卡片（scope/启用 Switch/SSL 徽标/listen/域名/目标摘要/操作）、查看配置对话框、删除确认对话框 |
| `components/panels/nginx/SiteDialog.tsx` | 新建/编辑站点大编辑器对话框：名称、作用域、5 个模板预设、等宽代码编辑区、启用 Switch、`nginx -t` 错误面板（不关闭对话框可重试） |
| `components/panels/nginx/ConfigLogsUpstreams.tsx` | 主配置标签页（textarea + 测试并保存 + 重新加载 + 备份记录）、日志标签页（access/error、行数、自动刷新、自动滚动、复制）、上游标签页（upstream 卡片） |
| `components/panels/nginx/types.ts` | API 类型、`nginxApi` fetch 封装（保留 `details`/`output`）、时间格式化 |
| `scripts/verify-nginx.mjs` | 后端真实端到端验证（真实 SSH + 真实 nginx + 安装接口） |
| `scripts/verify-nginx-ui.mjs` | Playwright 真实浏览器 UI 验收 + 截图 |
| `docs/screenshots/nginx/*.png` | UI 验收截图（`01-nginx-dashboard.png` … `13b-mobile-site-dialog.png`） + `report.json` |

**未修改**：`internal/api/server.go`、`internal/plugins/**`、`components/plugins/**`、`components/layout/ConsoleShell.tsx`、`components/panels/software/**`、`internal/installer/**` 等其它 worker 文件。

---

## 2. 插件清单与贡献（`internal/nginx/builtin.go`）

```go
builtin.Register(builtin.Definition{
    ID: "nginx", Name: "Nginx", Version: "1.0.0", Category: "ops",
    Icon: "Globe", Color: "#34d399",
    Permissions: []string{"hosts:read", "api:proxy", "notifications"},
    Backend: &builtin.Backend{Mode: "native"},
    Contributes: builtin.Contributes{
        Panels: []builtin.Panel{{ID: "nginx", Title: "Nginx", Icon: "Globe", Type: "native", Entry: "NginxPanel", Order: 60}},
        Tools:  []builtin.Tool{{ID: "nginx", Name: "Nginx", Method: "apt", Pkg: "nginx", Bin: "nginx", VersionCmd: "nginx -v", NeedsSudo: true, ...}},
    },
})
builtin.RegisterNative("nginx", http.HandlerFunc(... NewHandler(builtin.GetDeps()) ...))
```

- 宿主 `api.New` 调用 `builtin.SetDeps` 注入 `HostCreds`（返回已解密的 `*models.HostRecord`，以 `any` 传出）与 `Audit`；handler 在处理每个请求时读取 `builtin.GetDeps()`，无初始化竞态。
- `nginx -v` 输出到 stderr；installer 的检查/验证命令使用 `2>&1`，可正确获取 `nginx version: nginx/1.18.0 (Ubuntu)`。

---

## 3. 后端 API（相对路径 = `/api/plugins/nginx/api` + 路径）

所有响应均带 `Cache-Control: no-store`。错误统一为 `{"error": "中文"}`；校验失败为 `400` 且含 `details`（nginx -t 原文）或 `output`（systemctl 输出）。

| 方法 | 路径 | 请求 | 成功响应 |
| --- | --- | --- | --- |
| GET | `/status?hostId=` | — | `{hostId, installed, version?, running, activeState?, pid?, configTest?:{ok,output}, ports?, siteCount?, error?}` |
| POST | `/service` | `{hostId, action:"start"\|"stop"\|"restart"\|"reload"\|"test"\|"enable"\|"disable"}` | `{ok, action, output, status}`；失败 `400 {error:"<动作> 失败", output}` |
| GET | `/sites?hostId=` | — | `{hostId, sites: SiteInfo[]}` |
| GET | `/sites/detail?hostId=&name=&scope=` | — | `{site: SiteInfo, content}`；不存在 `404` |
| POST | `/sites/save` | `{hostId, name, scope:"sites-available"\|"conf.d", content, create?, overwrite?, enabled?, reload?}` | `{ok:true, site, tested:true, reloaded, backup?}` |
| POST | `/sites/toggle` | `{hostId, name, enabled, scope?, reload?}` | `{ok:true, site, tested, reloaded}` |
| POST | `/sites/delete` | `{hostId, name, scope, reload?}` | `{ok:true, deleted, backup?, reloaded}` |
| GET | `/config?hostId=` | — | `{path:"/etc/nginx/nginx.conf", content, backups?: string[]}` |
| POST | `/config/save` | `{hostId, content, reload?}` | `{ok:true, tested:true, reloaded, backup?}` |
| GET | `/logs?hostId=&type=access\|error&lines=200` | lines 上限 1000 | `{type, path, lines: string[], available, error?}` |
| GET | `/upstreams?hostId=` | — | `{upstreams: [{name, servers:[{addr, weight?, backup?, down?}], site?}]}` |
| GET | `/templates` | — | `{templates: [{id, label, hint, content}]}`（静态模板，供前端预设） |
| GET | `/` | — | 插件 API 索引 `{plugin:"nginx", name, version, endpoints}` |
| 其它 | 未知路径 | — | `404 {error:"接口不存在：..."}` |

`SiteInfo`：
```json
{
  "id": "sites-available:nebula-e2e",
  "name": "nebula-e2e",
  "scope": "sites-available",
  "enabled": true,
  "path": "/etc/nginx/sites-available/nebula-e2e",
  "availablePath": "/etc/nginx/sites-available/nebula-e2e",
  "hasSsl": false,
  "serverNames": ["nebula-e2e.local"],
  "listens": ["127.0.0.1:18088"],
  "targets": { "root": [], "proxyPass": [], "redirect": ["200 nebulanginxok"] },
  "size": 144,
  "mtime": 1766280000,
  "summary": "监听 127.0.0.1:18088 · nebula-e2e.local · 返回/重定向 → 200 nebulanginxok"
}
```

### 3.1 站点扫描规则
- `/etc/nginx/sites-available/*`：都在列表中；`/etc/nginx/sites-enabled/<name>` 为符号链接或文件则 `enabled=true`。
- `/etc/nginx/conf.d/*.conf`：`enabled=true`；`/etc/nginx/conf.d/*.conf.disabled`：同一站点 `enabled=false`（`name` 去掉 `.conf` / `.conf.disabled` 后缀，`id = "conf.d:<name>"`）。
- 多 `server { ... }` 块全部汇总（listen / server_name / root / proxy_pass / return / ssl）。
- 单个 SSH 脚本 `find` + `base64` 打包读取；每文件 ≤ 256KB（超限标记 `truncated:true` 不解析内容），最多 200 个文件 / 总 4MB。

### 3.2 保存/启停/删除的通用流程
1. 后端校验 `hostId`（缺失 400 / 凭据不存在 404 / SSH 失败 502）。
2. 校验 `name`：`^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`，且不得含 `/ \ ; ' " \` $`、空白或 `..`；`conf.d` 自动规范化为 `<name>.conf`（接受 `x` / `x.conf` / `x.conf.disabled`）。
3. 内容经 **stdin base64** 写入 `/tmp/nebula-nginx-<nano>.tmp`（`umask 077`，0600），不经过命令行参数。
4. 远端脚本：`mkdir -p` 配置目录与 `/etc/nginx/.nebula-backups` → 备份原文件到 `/etc/nginx/.nebula-backups/<UTC时间戳>-<name>` → `install -m 644` 写入 → （按需）更新 `sites-enabled` 软链接或 conf.d 改名 → `sudo -n nginx -t`。
5. `nginx -t` 失败：脚本内**自动回滚**（恢复备份文件 / 删除新文件 / 恢复原软链接或 `.conf`↔`.conf.disabled` 状态），返回 `400 {"error":"配置校验失败，已回滚","details":"<nginx -t 输出>"}`。
6. 成功：默认 `systemctl reload nginx`（仅当服务为 active/reloading；`reload:false` 可跳过）→ `/etc/nginx/.nebula-backups/<UTC>-<name>`。
7. `create:true` 且已存在 → `409`（`overwrite:true` 跳过检查）。

### 3.3 服务操作
- `start/stop/restart/reload/enable/disable` → `sudo -n systemctl <action> nginx`；`test` → `sudo -n nginx -t`。
- 返回 `{ok, action, output, status}`（`status` 为操作后重新采集的状态）。
- 失败 `400 {error:"<动作> 失败", output:"<systemctl 输出>"}`。

### 3.4 日志路径解析
读取 `nginx.conf` 尽量解析 `access_log` / `error_log` 的首个绝对路径（若包含在 server 块内也会扫描）；解析不到默认 `/var/log/nginx/access.log`、`/var/log/nginx/error.log`。文件不存在 → `available:false` 并给出 `error`。

---

## 4. 安全措施

| 威胁 | 措施 |
| --- | --- |
| Shell 注入（站点名/路径） | `ValidateSiteName` 白名单正则 + 禁止字符/`..`；`ShellQuote` 单引号转义；脚本生成使用常量路径与校验后的值 |
| Shell 注入（配置内容） | 内容仅通过 SSH stdin 的 base64 解码写入临时文件（`umask 077`），绝不拼接到命令行；`base64` 字符串仅含 `[A-Za-z0-9+/=]` |
| 配置写坏导致 nginx 不可用 | 任何写操作先备份到 `/etc/nginx/.nebula-backups/<UTC>-<name>`；写入后立即 `nginx -t`；失败自动回滚并返回 400 + 原文 |
| 越权/路径穿越 | 作用域仅 `sites-available` / `conf.d`；站点名经正则与 `..` 检查；`sites/detail` 先校验再查列表，不直接拼路径 |
| 权限不足 | 非 root 使用 `sudo -n`；`sudo -n true` 失败直接返回 400「需要免密 sudo 权限（sudo -n）」 |
| 超大输入 | 配置文件内容上限 256KB；列表最多 200 文件 / 4MB；日志行数上限 1000；请求体上限 4MB |
| 响应缓存泄露 | 所有响应 `Cache-Control: no-store` + `X-Content-Type-Options: nosniff` |
| 凭据泄露 | 凭据仅由宿主 `builtin.GetDeps().HostCreds` 提供，handler 不落盘、不写日志、不返回给前端 |
| 审计 | service 成功/失败、site save/toggle/delete、config save 均调用 `deps.Audit("plugin", "Nginx: ...", hostId, hostName, meta)`；审计 panic 被 recover 不影响主流程 |
| 资源清理 | 临时文件在写入/失败路径都会 `rm -f`；SSH 连接 defer Close |

---

## 5. 前端面板（`components/panels/nginx/NginxPanel.tsx`）

- 导出 `NginxPanel`（命名导出 + default）；props `{ hosts?: HostPublic[]; hostId?: string; onNotify?: (msg, type?) => void }`。未传 `hosts` 时自取 `/api/hosts`；默认选中第一台主机；支持 hostId 受控同步。
- 布局：深色玻璃拟态 `glass-panel`，根容器 `data-testid="nginx-root"`，`h-full min-h-0 flex flex-col`，header 固定、主体 `overflow-y-auto` 内部滚动，窄屏自适应。
- 视觉：青色主色 + nginx 绿 `#34d399` 点缀；lucide 图标（Globe/Play/Square/RotateCw/RefreshCw/FileText/Plus/Trash2/Pencil/ShieldCheck/Terminal/Server/Lock/Activity/Layers）；全部图标按钮带 `title` / `aria-label`；toast 使用 `sonner`（或父级 `onNotify`）。
- 未安装时：空状态卡（`nginx-not-installed`）标题「目标主机尚未安装 Nginx」+ `btn-nginx-install` 一键安装（调用 `POST /api/install/run {hostId, toolId:"nginx"}`，复用 `components/panels/software/install-stream.ts` 的 `runInstallStream`，实时 NDJSON 日志框；完成后自动刷新状态）。
- 已安装时：状态条（状态徽章/版本/PID 站点数/配置检测可展开/监听端口 chips/启动·停止·重启·重载·测试配置·开机自启按钮组，失败时在可折叠面板显示 `output`）。
- 二级 Tabs（`nginx-tab-sites|config|logs|upstreams`）：
  1. 站点：搜索、新建、卡片（scope 徽标、启用 Switch、SSL 金色徽标、listen/域名 chips、代理/根目录/重定向摘要、更新时间、查看/编辑/删除）；新建/编辑对话框（5 个模板：静态站点/反向代理/HTTPS 站点/重定向 301/负载均衡 upstream；等宽 JetBrains Mono 深色编辑区 `min-h-[320px]`、`max-h-[88vh]`、底部固定按钮；校验失败红色错误面板含 `details` 且不关闭对话框）；删除确认对话框。
  2. 主配置：`/etc/nginx/nginx.conf` 编辑器 + 测试并保存 + 重新加载 + 备份记录；校验失败展示原文并允许重试。
  3. 日志：Access/Error 切换、行数 100/200/500、刷新、每 3s 自动刷新 Switch、自动滚动、复制、深色等宽查看器、不可用/空状态提示。
  4. 上游：upstream 卡片（名称、来源站点、server 列表含 weight/backup/down 徽标）、空状态。

### 5.1 `data-testid` 清单

| 区域 | data-testid |
| --- | --- |
| 根容器 | `nginx-root`, `nginx-host-select`, `nginx-host-select-wrap`, `nginx-host-options`, `nginx-host-option-<hostId>`, `btn-nginx-refresh`, `nginx-last-refreshed` |
| 状态/空态 | `nginx-loading`, `nginx-status-error`, `nginx-no-hosts`, `nginx-not-installed`, `btn-nginx-install`, `nginx-install-log-panel`, `nginx-install-phase`, `nginx-install-error` |
| 状态条 | `nginx-status-bar`, `nginx-state-badge`（`data-state=running\|stopped\|failed`）, `nginx-version`, `nginx-pid`, `nginx-config-test-badge`（`data-ok`）, `nginx-config-test-output`, `nginx-ports`, `nginx-service-error`, `nginx-service-output` |
| 服务按钮 | `btn-nginx-start`, `btn-nginx-stop`, `btn-nginx-restart`, `btn-nginx-reload`, `btn-nginx-test`, `btn-nginx-enable` |
| Tabs | `nginx-tabs`, `nginx-tab-sites`, `nginx-tab-config`, `nginx-tab-logs`, `nginx-tab-upstreams` |
| 站点页 | `nginx-sites-tab`, `nginx-site-search`, `btn-nginx-sites-refresh`, `btn-nginx-new-site`, `btn-nginx-new-site-mobile`, `nginx-sites-empty`, `nginx-site-list`, `site-card-<name>`（`data-enabled`, `data-scope`）, `site-toggle-<name>`, `site-ssl-<name>`, `site-disabled-badge-<name>`, `site-view-<name>`, `site-edit-<name>`, `site-delete-<name>` |
| 站点对话框 | `nginx-site-dialog`, `nginx-site-name`, `nginx-site-scope-sites-available`, `nginx-site-scope-conf.d`, `nginx-site-templates`, `btn-nginx-template-<static\|proxy\|https\|redirect\|upstream>`, `nginx-site-content`, `nginx-site-content-size`, `nginx-site-path-hint`, `nginx-site-enabled`, `nginx-site-error`, `nginx-site-error-details`, `btn-nginx-site-save`, `btn-nginx-site-cancel` |
| 查看/删除对话框 | `nginx-site-view-dialog`, `nginx-site-delete-dialog`, `btn-nginx-site-delete-confirm` |
| 主配置页 | `nginx-config-tab`, `nginx-config-path`, `nginx-config-editor`, `btn-nginx-config-save`, `btn-nginx-config-reload`, `nginx-config-error`, `nginx-config-error-details`, `nginx-config-backups` |
| 日志页 | `nginx-logs-tab`, `nginx-log-type-access`, `nginx-log-type-error`, `nginx-log-lines`, `nginx-log-autorefresh`, `nginx-log-autoscroll`, `btn-nginx-log-refresh`, `btn-nginx-log-copy`, `nginx-log-path`, `nginx-log-viewer`, `nginx-log-unavailable`, `nginx-log-empty` |
| 上游页 | `nginx-upstreams-tab`, `btn-nginx-upstreams-refresh`, `nginx-upstreams-empty`, `nginx-upstream-list`, `upstream-card-<name>` |

---

## 6. 验证结果

### 6.1 单元测试
```
go test ./internal/nginx/       # ok（解析 / 校验 / 注入 / 脚本 / 回滚 / 冲突 / sudo / 日志 / 上游 / 审计）
go test ./internal/...          # 全量通过
go vet ./...                    # 通过
```

### 6.2 后端真实端到端 `node scripts/verify-nginx.mjs`
临时 DATA_DIR + 端口 3185；通过 `/api/hosts` 创建 127.0.0.1 测试主机（ubuntu + `~/.ssh/id_ed25519`）；真实 `nginx -t` / `systemctl` / `curl http://127.0.0.1:18088/`。

| 项目 | 结果 |
| --- | --- |
| `/api/plugins` 含内置插件 nginx（builtin=true, native, enabled） | PASS |
| `/api/plugins/contributions` 含 nginx 工具（apt/nginx/needsSudo）与 native 面板（NginxPanel） | PASS |
| `/api/install/tools` 含插件贡献的 nginx 工具（`id=nginx bin=nginx method=apt category=ops`） | PASS |
| `/api/install/run {toolId:"nginx"}` 真实安装（NDJSON ok=true，`nginx version: nginx/1.18.0 (Ubuntu)`，85 条事件，约 15.6s） | PASS（测试前本机 nginx 已 purge，验证后保留已安装的 nginx） |
| `/status`：installed / version / running / activeState / pid / configTest.ok / ports / siteCount | PASS |
| `/service` stop → running=false；start → running=true；reload；test（输出含 successful） | PASS |
| `/sites/save` 创建 `nebula-e2e`（sites-available, enabled=true）→ ok/tested/reloaded；curl 18088 返回 `nebulanginxok` | PASS |
| `/sites` 解析 listens/serverNames/targets；`/sites/detail` 内容一致 | PASS |
| 非法配置（`listen 99999;`）→ 400 error「配置校验失败，已回滚」+ details；原站点仍生效；备份存在于 `/etc/nginx/.nebula-backups` | PASS |
| 同名 `create:true` → 409 | PASS |
| toggle disable → curl 连接失败（轮询等待 reload 生效）；enable → 恢复 200 | PASS |
| `/config` 读取；合法+注释保存 → ok；非法保存 → 400 回滚；nginx 仍运行且配置一致 | PASS |
| `/logs?type=error&lines=50` 返回 ≥1 行；access 可读 | PASS |
| `/upstreams` 返回数组；含 upstream 的临时 conf.d 站点解析出 weight/backup/down 并验证 conf.d 禁用/启用/删除 | PASS |
| 错误场景：缺 hostId 400、不存在 hostId 404、非法站点名（`../evil`,`a/b`,`a;b`,`$(id)`）400、非法日志类型 400、不存在站点 404 | PASS |
| 审计 `/api/audit` 含 Nginx 操作（type=plugin：启动/停止/重载/保存站点/启用/停用/删除/保存主配置等 ≥ 5 条） | PASS |

清理：删除测试站点与临时主机、重载 nginx、清理临时目录与进程；**保留已安装的 nginx**（`/usr/sbin/nginx`，nginx/1.18.0 Ubuntu，systemd active）。测试后 `/etc/nginx/sites-available` 仅剩 `default`，`sites-enabled/default` 指向它，`conf.d` 为空，`nginx -t` 通过。

### 6.3 其它回归
- `go build ./...`、`go vet ./...`、`go test ./internal/...`：通过。
- `npx tsc --noEmit`、`npm run build:web`：通过。
- `node scripts/verify-settings-ui.mjs --skip-build`：18/18 PASS（导航未坏）。
- `node scripts/verify-core.mjs`：26 PASS / 2 FAIL，两项失败均为「数据目录仅含 nebula.db*」，原因是插件框架在 DATA_DIR 下创建了 `plugins/` 目录（属于 PK 插件系统，不是 nginx 插件文件；需 PK 调整核心脚本或把 `plugins/` 纳入允许列表）。

### 6.3 UI 验收 `node scripts/verify-nginx-ui.mjs`（12/12 PASS）
临时 DATA_DIR + 端口 3321，Playwright Chromium 1440×900 + 390×844；console error 0 / pageerror 0 / 未预期失败请求 0。
覆盖：导航 `nav-plugin-nginx` 进入面板（状态 running、版本、宿主 root 1108×764）、新建站点（反向代理模板 → 保存 → 卡片出现）、编辑非法配置 → 红色 nginx -t 错误面板（不关闭对话框，详情含 `invalid port in "99999"`）→ 改回合法保存、启用开关关闭/开启（未启用徽标）、删除确认框 → 删除、主配置读取+保存+恢复、日志 access/error 查看器、上游标签页（3 后端 weight=2 / backup / down）、测试配置与重载 toast、未安装空状态（页面上下文拦截 `/status` 返回 installed:false 的 mock 展示）、窄屏 390×844 面板（366×716，docOverflow=0）与站点对话框（358×743）。结果见 `docs/screenshots/nginx/report.json`；截图清单：

| 文件 | 内容 |
| --- | --- |
| `01-nginx-dashboard.png` | 进入导航「Nginx」后的面板总览（状态条 + 站点列表） |
| `02-site-dialog.png` | 新建站点对话框（反向代理模板填充） |
| `03-site-created.png` | 保存后站点卡片出现（启用） |
| `04-site-validation-error.png` | 编辑非法配置 → 红色 nginx -t 错误面板（对话框不关闭） |
| `05-site-toggled.png` | 站点启用开关关闭 → 未启用徽标 |
| `06-site-delete-confirm.png` | 删除确认对话框 |
| `07-after-delete.png` | 删除后列表 |
| `08-config-tab.png` | 主配置标签页（读取 / 保存成功） |
| `09-logs-tab.png` | 日志标签页（error / access 日志） |
| `10-upstreams-tab.png` | 上游标签页（upstream 卡片含 weight/backup/down） |
| `11-service-test.png` | 测试配置 / 重载成功 toast |
| `12-not-installed-empty-state.png` | 未安装空状态（页面上下文 mock `/status` installed:false 展示） |
| `13-mobile-nginx.png` | 窄屏 390×844 面板 |
| `13b-mobile-site-dialog.png` | 窄屏 390×844 新建站点对话框 |

---

## 7. 已知限制
- `systemctl reload` 为异步生效：停用站点后旧 worker 退出可能有短暂延迟（测试脚本轮询等待最多 4 秒）。
- 日志路径仅解析 `nginx.conf` / 站点文件中第一个绝对路径的 `access_log` / `error_log`；include 的其它片段中的日志路径不会单独探测。
- 记录 `size`/`mtime` 来自 `stat`；超大文件（> 256KB）只显示元信息不解析 server 块。
- 模板预设为示例配置（占位域名/端口），保存前需用户替换为真实值；HTTPS 模板引用的证书路径需已存在否则 `nginx -t` 会失败并提示。
- `nginx -v` 写到 stderr；依赖 installer 的 `2>&1` 捕获（已确认 `BuildCheckCommand`/`BuildVerifyCommand` 使用 `2>&1`）。
- 站点启用/停用仅支持 `sites-available`（symlink）与 `conf.d`（`.conf` ↔ `.conf.disabled` 改名）；其它目录（如 `modules-enabled`）不处理。
- 未安装时的一键安装依赖宿主软件中心的 `/api/install/run` 对插件工具的支持（PK/V 合并已完成，实测通过）。
- 宿主根目录 `scripts/verify-core.mjs` 中「DATA_DIR 仅含 nebula.db*」两条断言因插件系统创建的 `plugins/` 目录失败（非 nginx 插件问题，需 PK 侧处理）。
