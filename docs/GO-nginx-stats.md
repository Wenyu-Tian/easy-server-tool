# 内置插件 `nginx-stats` — Nginx 访问日志分析（PV/UV、状态码、Top 列表、流量趋势、错误日志摘要）

> 通过内置 native 插件机制注册的 `nginx-stats` 插件（只读分析）：
>
> - native 导航面板：`NginxStatsPanel`，标题「访问统计」，图标 `BarChart3`，导航 `nav-plugin-nginx-stats` / 视图 `view-plugin-nginx-stats`，`Order: 64`
> - native HTTP API：`/api/plugins/nginx-stats/api/*`（由宿主插件分发去掉前缀后交给 `internal/ngstats` 的 handler）
> - 无新增 npm 依赖；图表全部为纯 SVG 自实现
>
> 所有远程读取都通过 SSH（`internal/sshpkg` 连接池）在目标主机执行；日志路径仅从 nginx 配置解析得到（`nginx -T`，不可用时回退读取 `nginx.conf` + `sites-enabled/*` + `conf.d/*.conf`），并做白名单校验，禁止任意文件读取。需要免密 `sudo -n`（读取 `/var/log/nginx/*` 通常为 `www-data:adm 0640`）；无权限时返回中文提示「需要免密 sudo 权限（sudo -n）」。

---

## 1. 文件清单

| 路径 | 说明 |
| --- | --- |
| `internal/ngstats/parse.go` | Nginx combined 日志行解析（含可选 `$host` 扩展字段、IPv6、ISO 转义/`\xNN`、请求含空格、异常行跳过）；UA 分类（Chrome/Firefox/Safari/Edge/Opera/IE/curl/Wget/Googlebot/bot/…）；私有 IP 判定 |
| `internal/ngstats/config.go` | nginx 配置解析：`access_log` / `error_log` 指令（引号/注释/块结构）、相对路径（相对 `/var/log/nginx`，`../`/`conf/` 相对 `/etc/nginx`）、`off` 跳过、多站点去重与 `sites` 归属、默认路径回退；日志路径白名单 `IsAllowedLogPath` |
| `internal/ngstats/aggregate.go` | 时间范围过滤（`1h/6h/24h/7d/all`）与趋势分桶（1 分钟 / 5 分钟 / 1 小时 / 6 小时 / all 自适应 ≤ 60 桶，升序并补齐空桶）；PV/UV/带宽/错误率/请求速率、状态类与状态码、方法分布、Top 路径/Referer/UA/IP、Bot 占比与浏览器分布 |
| `internal/ngstats/errors.go` | `error_log` 行解析（`YYYY/MM/DD HH:MM:SS [level] pid#tid: *cid message`）、level 统计、消息模板归一化（去数字/十六进制/引号内容/IP）与 Top 模板聚合、最近 N 行 |
| `internal/ngstats/ops.go` | 远程脚本生成（全部路径经 `ShellQuote`）：配置发现（`nginx -T` gzip+base64 回传）、`stat` 大小、读取尾部样本（`sudo -n tail -n N+1 | tail -c M+1`，最多 100000 行 / 32MB，超出设置 `truncated` 与 notice）；`Runner` 抽象；内存 TTL 缓存（默认 10s，`refresh=1` 绕过，`POST /clear-cache` 清空） |
| `internal/ngstats/handler.go` | HTTP handler（`net/http.ServeMux`，Go 1.22 方法+路径模式）；错误统一 `{error:"中文"}` |
| `internal/ngstats/builtin.go` | `init()` 中 `builtin.Register(...)`（manifest + `contributes.panels`）与 `builtin.RegisterNative("nginx-stats", ...)`；handler 单例以保留内存解析缓存 |
| `internal/ngstats/ngstats_test.go` | 单测：日志行解析（combined / 自定义字段 / IPv6 / 转义引号 / 异常行 / bot UA / 时间解析与时区）、范围过滤与分桶（补齐空桶）、聚合、error_log 解析与模板聚合、日志路径解析（主配置/相对路径/off/多站点/默认）、非法 logFile 拒绝、样本截断 notice、缓存与 refresh、HTTP handler 错误路径 |
| `internal/api/ngstats_builtin.go` | 唯一一行 blank import `_ "github.com/nebula-console/nebula/internal/ngstats"`，让插件包被链接并注册 |
| `components/panels/ngstats/NginxStatsPanel.tsx` | 面板主组件（导出 `NginxStatsPanel` 命名 + default）：顶栏（图标 + 说明 + 主机选择 + 时间范围分段 + 刷新 + 自动刷新 Switch）、日志来源状态条（路径/大小/解析行数/跳过行数/截断提示 + 日志文件选择器 + 仅浏览器 UA）、6 个指标卡、概览/错误日志二级 Tab |
| `components/panels/ngstats/Charts.tsx` | 纯 SVG 图表：趋势面积/折线图（requests 青色线 + errors 红色面积 + bytes 紫色虚线右轴，网格/刻度/悬停十字线与自定义 tooltip）、状态码环形图 + 图例 + 明细 chips、方法分布条、指标卡 sparkline |
| `components/panels/ngstats/Tables.tsx` | Top 路径（搜索/排序/显示更多/占比条）、Top Referer、Top User-Agent（截断 + title tooltip）、Top 客户端 IP（含流量 + 「私有」标记） |
| `components/panels/ngstats/ErrorLogTab.tsx` | 错误日志二级 Tab：级别徽章（可点选筛选）、Top 错误模板（计数 + 样例）、最近错误行等宽列表（复制/刷新；默认隐藏 notice/info/debug 噪声，可勾选「含提示日志」） |
| `components/panels/ngstats/types.ts` | API 类型、`statsApi` fetch 封装、数字/字节/百分比/时间格式化 |
| `components/plugins/nativePanels.tsx` | **共享文件**：在 `NATIVE_PANELS` 追加一项 `NginxStatsPanel: lazyNative(...)` |
| `scripts/verify-ngstats.mjs` | 后端真实端到端验证（真实 SSH + 真实 nginx + 临时测试站点） |
| `scripts/verify-ngstats-ui.mjs` | Playwright 真实浏览器 UI 验收 + 截图 |
| `docs/screenshots/nginx-stats/*.png` + `report.json` | UI 验收截图与结果报告 |

**未修改**：`internal/nginx/**`、`internal/plugins/**`、`internal/api/server.go`、`components/layout/ConsoleShell.tsx`。

---

## 2. 插件清单与贡献（`internal/ngstats/builtin.go`）

```go
builtin.Register(builtin.Definition{
    ID: "nginx-stats", Name: "Nginx 访问统计", Version: "1.0.0", Category: "ops",
    Icon: "BarChart3", Color: "#22d3ee",
    Permissions: []string{"hosts:read", "api:proxy"},
    Backend: &builtin.Backend{Mode: "native"},
    Contributes: builtin.Contributes{
        Panels: []builtin.Panel{
            {ID: "nginx-stats", Title: "访问统计", Icon: "BarChart3", Type: "native", Entry: "NginxStatsPanel", Order: 64},
        },
    },
})
builtin.RegisterNative("nginx-stats", http.HandlerFunc(... NewHandler(builtin.GetDeps()) ...))
```

- Native handler 通过 `sync.Once` 单例化（`NewHandler` 内部按请求懒读取 `builtin.GetDeps()`），使进程内解析缓存跨请求生效。
- 主机凭据/SSH 连接与 `internal/nginx` 同款：`builtin.Deps.HostCreds` → `*models.HostRecord` → `sshpkg.DefaultPool().Get` → `Runner`。

---

## 3. 后端 API（相对路径 = `/api/plugins/nginx-stats/api` + 路径）

### `GET /logs/sources?hostId=`

自动发现 nginx 配置中的日志文件并 `stat` 大小：

```json
{
  "accessLogs": [{"path": "/var/log/nginx/access.log", "sizeBytes": 12345, "sites": ["nginx.conf"]}],
  "errorLogs": [{"path": "/var/log/nginx/error.log", "sizeBytes": 6789, "sites": ["nginx.conf"]}],
  "available": true,
  "notices": []
}
```

- 配置发现：优先 `sudo -n nginx -T`（输出 `# configuration file <path>:` 分段，gzip+base64 经 SSH 回传，服务端解析）；若 `nginx -T` 不可用则回退读取 `/etc/nginx/nginx.conf`、`sites-enabled/*`、`conf.d/*.conf`。
- `access_log off;` 被跳过；相对路径相对 `/var/log/nginx`（`../` 或 `conf/` 开头相对 `/etc/nginx`）；含 `$` 变量的路径跳过；未发现任何 access/error 指令时回退默认 `/var/log/nginx/access.log` / `/var/log/nginx/error.log`。
- 同一日志文件被多个站点配置引用时合并 `sites` 列表；`missing: true` 表示配置中存在但文件不存在。

### `GET /analyze?hostId=&range=1h|6h|24h|7d|all&site=&logFile=&limit=&source=all|web&refresh=1`

- 样本读取：对选中的每个 access_log 执行 `sudo -n tail -n <N+1> <path> | tail -c <M+1>`（默认 N=100000 行、M=32MB，可用 `NEBULA_NGSTATS_MAX_LINES` / `NEBULA_NGSTATS_MAX_BYTES` 覆盖），在服务端按行解析与聚合；超出上限时 `truncated: true` 且 `notices` 说明。
- `site`：`all`（默认，汇总所有发现的 access_log）/ 路径（精确匹配）/ 配置文件名（如 `default`、`example.com.conf`，去 `.conf`）。未知站点 → 400。
- `logFile`：必须是本次配置解析出的已知 access_log 路径，否则 **400**（`/etc/passwd`、`../../etc/passwd`、未发现的路径均拒绝）；服务端同时做白名单校验（`/var/log/nginx/**`、`/var/log/*nginx*`、`/etc/nginx/**`）。
- `source=web` 仅统计浏览器类 UA（Chrome/Firefox/Safari/Edge/Opera/IE），排除 bot/curl/探针。
- `limit`：Top 列表条数，1–100，默认 10。
- 缓存：相同 `hostId + site + logFile` 的解析样本缓存 10 秒（`NEBULA_NGSTATS_CACHE_TTL` 秒）；`refresh=1` 强制重读；响应 `cached: true/false`。

响应（`AnalyzeResponse`）：

```json
{
  "range": "24h", "rangeLabel": "最近 24 小时", "generatedAt": "2025-10-10T14:10:00Z",
  "sourcePaths": ["/var/log/nginx/access.log"], "source": "all",
  "windowStart": "...", "windowEnd": "...", "bucketSeconds": 3600,
  "totalRequests": 180, "linesParsed": 374, "linesSkipped": 0, "truncated": false,
  "uniqueVisitors": 8, "bandwidthBytes": 2926244, "avgBytesPerRequest": 16257,
  "requestsPerSec": 0.002, "errorRate": 0.1222,
  "statusClasses": {"2xx": 125, "3xx": 15, "4xx": 20, "5xx": 0},
  "statusCodes": [{"code": 200, "count": 125}, ...],
  "methodDist": [{"method": "GET", "count": 160}, ...],
  "topPaths": [{"path": "/a", "count": 16, "bytes": 307400, "errors": 0, "share": 0.1}],
  "topReferers": [{"referer": "-", "count": 104, "share": 0.65}],
  "topUserAgents": [{"ua": "curl/8.5.0", "count": 78, "share": 0.4875}],
  "topIps": [{"ip": "198.51.100.21", "count": 23, "bytes": 452700, "share": 0.1438, "private": false}],
  "trend": [{"bucket": "2025-10-10T13:00:00Z", "requests": 5, "errors": 1, "bytes": 12345, "uniqueVisitors": 3}],
  "botShare": 0.4875, "botRequests": 78, "browserRequests": 82,
  "browsers": [{"name": "Chrome", "count": 78, "share": 0.4875}],
  "notices": [], "maxLines": 100000, "cached": false, "available": true,
  "sourceFiles": [{"path": "/var/log/nginx/access.log", "sizeBytes": 55300, "sites": ["nginx.conf"]}]
}
```

分桶规则（桶按时间升序且补齐空桶，时间以 UTC RFC3339 输出）：

| range | 窗口 | 桶大小 | 桶数（无数据时） |
| --- | --- | --- | --- |
| `1h` | 最近 1 小时 | 1 分钟 | 60 |
| `6h` | 最近 6 小时 | 5 分钟 | 72 |
| `24h` | 最近 24 小时 | 1 小时 | 24 |
| `7d` | 最近 7 天 | 6 小时 | 28 |
| `all` | 全部（按样本时间跨度） | 自适应（≤ 60 桶） | 1（无数据时） |

- 日志时间按 `02/Jan/2006:15:04:05 -0700` 解析并转换为绝对时刻；窗口终点对齐到下一个桶边界。
- `uniqueVisitors` 按客户端 IP 去重（不排除 bot）；`path` 已去掉查询串并截断至 1024 字节；`botShare = botRequests / totalRequests`；`browsers` 为 UA 分类计数。
- 非法 `range` / `source` / `limit` / 未知 `site` / 非法 `logFile` → 400；缺 `hostId` → 400；主机不存在 → 404；SSH 失败 → 502；缺 sudo → 400 中文提示。

### `GET /errors?hostId=&range=&limit=100&site=&logFile=&refresh=1`

解析 error_log 尾部（默认最近 100000 行 / 32MB）：

```json
{
  "lines": [{"ts": "2025-10-10T13:50:00+08:00", "level": "error", "message": "open() \"...\" failed ..."}],
  "byLevel": {"error": 3, "warn": 1, "crit": 1},
  "topMessages": [{"pattern": "open() \"...\" failed (#: No such file or directory), client: <ip>, server: x, request: \"...\"", "count": 3, "sample": "open() \"/var/www/a.html\" failed ...", "level": "error"}],
  "total": 5, "linesParsed": 5, "linesSkipped": 0,
  "sourcePaths": ["/var/log/nginx/error.log"],
  "truncated": false, "notices": [], "available": true,
  "range": "24h", "rangeLabel": "最近 24 小时"
}
```

- 模板归一化：引号内容 → `"..."`，十六进制 → `0x…`，IP → `<ip>`，数字 → `#`；`topMessages` 按 count 降序取前 20。
- `lines` 为范围内最近 `limit` 条（1–1000，默认 100）；`range` 过滤按 error 行时间戳（无时间戳的行始终保留，如 `signal process started` 的 `notice` 行）。
- `site` 指定站点且无专属 error_log 时回退全部 error_log（nginx 常共享 error_log）。

### `POST /clear-cache`

清空内存解析缓存，返回 `{"ok": true, "cleared": true}`。

### 安全实现

- 远程脚本中路径一律 `ShellQuote` 单引号转义；`P=<quoted>` 赋值后统一使用 `"$P"`。
- `logFile` 参数永不被直接用于命令：先与配置解析出的已知列表比对，不在列表 → 400；即使进入 `IsAllowedLogPath` 也仅允许 `/var/log/nginx/**`、`/var/log/*nginx*`、`/etc/nginx/**`。
- 读取使用 `$SUDO tail -n N -- "$P"`，不经 shell 解释文件内容；样本 gzip+base64 回传后由服务端解码解析。
- 不写审计（只读操作，避免噪音）；不修改任何 nginx 配置或日志。

---

## 4. 前端面板（`NginxStatsPanel`，标题「访问统计」）

- 顶栏：`BarChart3` 图标 + 说明 + 主机选择器 `stats-host-select`（列表项 `stats-host-option-<hostId>`）+ 时间范围分段控件 `btn-stats-range-1h|6h|24h|7d|all` + 刷新 `btn-stats-refresh` + 自动刷新 Switch `stats-auto-refresh`（每 10s）。
- 日志来源状态条 `stats-source-bar`：日志文件选择 `stats-log-select`（全部日志汇总 / 单文件）、路径 chips `stats-source-paths`（路径 + 文件大小）、样本行数 `stats-lines-parsed` / 跳过行数 `stats-lines-skipped`、最近刷新 `stats-last-refreshed`、「仅浏览器 UA」`stats-source-web`、截断/提示 `stats-notices`。
- 指标卡 `stats-tiles`（6 个，`tabular-nums`，右侧淡色 sparkline）：
  - `stats-pv` 总请求数 PV
  - `stats-uv` 独立访客 UV
  - `stats-bandwidth` 总流量（B/KB/MB/GB）
  - `stats-avg-bytes` 平均响应字节
  - `stats-error-rate` 错误率（4xx+5xx 占比）
  - `stats-rps` 请求速率（req/s）
- 图表区（纯 SVG，深色霓虹 + 渐变填充）：
  - `stats-trend-card` / `stats-trend-chart`：requests 折线+面积、errors 红色面积/线、bytes 紫色虚线（右轴），网格与坐标轴刻度；鼠标悬停显示十字线与自定义 tooltip `stats-trend-tooltip`（请求/错误/流量/独立访客），也支持触摸。
  - `stats-status-card` / `stats-status-chart`：环形图 + 图例 `stats-status-legend-2xx|3xx|4xx|5xx`（2xx 绿 / 3xx 蓝 / 4xx 橙 / 5xx 红，数量 + 占比，可悬停高亮）+ 状态码明细 chips `stats-status-codes`（如 `200 × 143`）。
  - `stats-method-card` / `stats-method-dist`：GET/POST/HEAD… 小条；Bot/非浏览器占比条与浏览器分布 `stats-browsers`。
- 表格卡片区（`stats-top-paths-card`、`stats-top-uas-card`、`stats-top-ips-card`、`stats-top-referers-card`）：
  - Top 路径 `stats-top-paths-table`：路径、请求数、占比条、流量、错误数；支持搜索 `stats-path-search`、点击列头排序（路径/请求/流量/错误）、「显示更多」`stats-show-more-top-paths`。
  - Top User-Agent `stats-top-uas-table`：截断 + `title` 完整 UA tooltip、占比条、显示更多。
  - Top 客户端 IP `stats-top-ips-table`：IP（IPv6 完整显示）、请求数、流量、占比、私有/本地地址「私有」徽章。
  - Top 来源 Referer `stats-top-referers-table`：`-` 显示为「（直接访问 / 无来源）」。
  - 空状态提示（无数据/无匹配），卡片内滚动。
- 二级 Tab：`stats-overview-tab` 概览、`stats-errors-tab` 错误日志：
  - `stats-errors-panel`：`stats-errors-summary` 级别徽章 `stats-errors-level-<level>`（点击筛选）、`stats-errors-top` Top 错误模板（计数 ×N + 样例）、`stats-errors-recent` 最近错误日志等宽列表 `stats-errors-list`（复制/刷新 `stats-errors-refresh`；默认隐藏 notice/info/debug 噪声，可勾选 `stats-errors-show-noise` 显示全部）。
  - 空/不可用提示 `stats-errors-empty`，错误重试 `stats-errors-error`。
- 加载骨架 `stats-loading`、错误态 `stats-error` + 重试 `btn-stats-retry`（sudo 权限不足时标题提示「需要免密 sudo 权限」）、无日志 `stats-empty`、无主机 `stats-no-hosts`。
- 窄屏 390×844 自适应（指标卡 2 列、sparkline 隐藏、无横向溢出）。

---

## 5. 验证

### 5.1 单元测试

```bash
go test ./internal/ngstats/
```

覆盖：日志行解析（combined / `$host` 扩展 / IPv6 / 转义引号 / `\xNN` / 绝对 URI / `-` 请求 / 异常行）、UA 分类与 bot 判定、私有 IP、时间解析与时区、范围过滤与分桶（1h/6h/24h/7d/all，升序与空桶补齐）、聚合（PV/UV/带宽/平均字节/错误率/Bot 占比/状态类/方法/Top 列表 share/limit）、error_log 解析与模板聚合、日志路径解析（主配置/相对路径/off/多站点合并 sites/默认回退/白名单）、非法 logFile 拒绝、样本截断 notice、缓存命中与 `refresh=1` / `clear-cache`、HTTP handler 400/404 错误路径。

### 5.2 后端端到端 `scripts/verify-ngstats.mjs`（端口 3203）

```bash
node scripts/verify-ngstats.mjs
```

- 临时 `DATA_DIR`，`NEBULA_AUTH_DISABLED=1`，创建 127.0.0.1 测试主机；
- 写入临时站点 `/etc/nginx/sites-available/nebula-stats-test`（监听 `127.0.0.1:18096`，`access_log /var/log/nginx/nebula-stats-test.access.log; error_log /var/log/nginx/nebula-stats-test.error.log;`），`nginx -t` + reload；
- 发送 36 条真实请求（`/a`、`/b`、`/c?x=1`、`/missing` 404、`POST /api` 405、`HEAD /a`；curl / Chrome / Firefox / Googlebot；含 referer），再追加 4 行伪造访问日志（203.0.113.10×2、203.0.113.11、IPv6 `2001:db8::5`，带 `$host` 扩展字段）与 6 行伪 error_log（error×3、warn×1、crit×1、一条 2020 年旧行）；
- 断言 `/logs/sources` 发现测试日志；`/analyze?range=1h&site=nebula-stats-test`：PV=40、UV=4、2xx=29 / 4xx=11、状态码 200×29 / 404×7 / 405×4、方法 GET×34 / POST×4 / HEAD×2、Top 路径 `/a`×14 `/b`×9 `/c`×6 `/missing`×7、UA 含 Googlebot/Chrome/curl、Referer 计数、Top IP 含 `127.0.0.1`（私有）与 IPv6、`botShare=0.475`、trend 60 桶且请求和=40 错误和=11；`source=web`=21；`site=<path>`、`limit`；`range=all/6h/24h/7d`（trend 1/72/24/28 桶）；缓存与 `refresh=1`、`/clear-cache`；非法 `logFile`（`../../etc/passwd`、`/etc/passwd`、未发现日志）400、未知 `site` 400、非法参数 400；`/errors` level 统计与 Top 模板聚合（open() ×3）；清理测试站点/日志、测试主机、nginx reload 正常。

### 5.3 UI 验收 `scripts/verify-ngstats-ui.mjs`（端口 3413）

```bash
node scripts/verify-ngstats-ui.mjs
```

- 构建前端 `npm run build:web` + Go 二进制，临时 DATA_DIR，真实测试站点（`127.0.0.1:18097`）+ 24 条真实请求 + 跨 1h/24h/7d/60d 的约 350 行访问日志与 17 行错误日志；
- 导航 `nav-plugin-nginx-stats` → `stats-root` 加载 → 选择测试日志 → 指标/趋势/状态码/表格/错误日志 Tab → 悬停趋势图 tooltip → mock 空数据 → 窄屏 390×844；
- 断言 console error 0 / pageerror 0 / 未预期失败请求 0。

### 5.4 回归

```bash
go build ./...
go vet ./...
go test ./internal/...
npx tsc --noEmit
npm run build:web
node scripts/verify-nginx.mjs
```

---

## 6. 截图清单（`docs/screenshots/nginx-stats/`）

| 文件 | 内容 |
| --- | --- |
| `01-stats-overview.png` | 面板总览：顶栏/主机与范围控件、日志来源状态条、6 指标卡、趋势图（1h，60 桶） |
| `02-range-24h.png` | 切换范围到 24 小时后（24 桶）的指标与趋势 |
| `03-top-tables.png` | Top 路径表、Top User-Agent、Top 客户端 IP（含私有标记）、Top Referer |
| `04-error-logs.png` | 错误日志 Tab：级别统计徽章、Top 错误模板（计数 + 样例）、最近错误日志 |
| `05-chart-detail.png` | 趋势图悬停自定义 tooltip + 状态码环形图/图例/明细 chips + 方法分布 |
| `06-empty.png` | 空/无数据状态（mock `/analyze` 返回 `available:false`） |
| `07-mobile.png` | 窄屏 390×844 自适应 |

`report.json` 为最后一次 UI 验收的汇总结果。

---

## 7. 已知限制

- 样本上限：每个日志文件最多读取最近 `NEBULA_NGSTATS_MAX_LINES`（默认 100000 行）/ `NEBULA_NGSTATS_MAX_BYTES`（默认 32MB）；更早的日志不参与统计，界面显示「样本已截断」提示。大日志文件建议按需调大环境变量或使用日志轮转后的归档分析。
- UV 按客户端 IP 去重，未区分 NAT 后多用户，也未排除 bot IP；日志格式假定为 Nginx combined（或带尾部 `$host` 等扩展字段），自定义 `log_format` 缺少标准字段的行会被计入 `linesSkipped`。
- `access_log` 路径含变量（如 `$host`）无法静态解析，会被跳过；`nginx -T` 不可用且站点配置通过非标准 `include` 引入时可能漏发现（此时回退默认日志路径）。
- `range=all` 的请求速率按整个自适应窗口（最早样本桶 ~ 最新样本桶）计算；其他范围的窗口终点对齐到下一个桶边界，因此 `1h` 实际覆盖 60–61 个桶边界内的数据（最多比"最近 1 小时"多不到 1 个桶宽）。
- 错误日志 Top 模板展示前 20，最近行默认 100 行；`notice`/`info`/`debug` 噪声行在存在 error/warn/crit 等严重级别时默认从最近列表与 Top 模板中折叠（可勾选「含提示日志」或点击级别徽章查看）。
- 缓存为进程内 10 秒 TTL（按 `hostId+site+logFile`），多实例部署不共享；`refresh=1` 或点击「刷新」强制重读。
- 未实现「慢请求」列表（Nginx 默认 combined 日志不含 `$request_time`，未引入自定义 `slowRequests` 字段）。
- 自动刷新固定 10 秒；切换范围/主机立即重新请求。
