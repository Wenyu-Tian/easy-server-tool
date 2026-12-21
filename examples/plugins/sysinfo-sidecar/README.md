# sysinfo-sidecar — Sidecar 后端 + iframe 面板示例（方案 A）

这个插件演示**可执行插件**的完整链路：

1. **Sidecar 进程**：`backend.mode = "sidecar"`，`command: ["node", "server.js"]`（零依赖 Node.js）。插件启用时，宿主 `internal/plugins` 的 supervisor：
   - 分配空闲的 `127.0.0.1` 端口并通过 `NEBULA_PLUGIN_PORT` 传入；
   - 注入 `NEBULA_PLUGIN_ID`、`NEBULA_PLUGIN_DIR`、`NEBULA_PLUGIN_TOKEN`（随机 token）、`NEBULA_DATA_DIR`、`NEBULA_API_BASE`；
   - 以插件安装目录为 cwd 启动进程，轮询 `GET {healthPath}`（默认 `/health`，超时 `startTimeoutMs`）；
   - 收集 stdout/stderr 到每插件 200 行的环形缓冲（`GET /api/plugins/sysinfo-sidecar/logs`）；
   - 进程异常退出时按 0.5s / 1s / 2s 退避自动重启，最多 3 次，超过后状态标为 `error` 并记录 `lastError`；
   - 禁用 / 卸载 / 服务退出时终止整个进程组。
2. **Token 校验**：`server.js` 校验请求头 `X-Nebula-Plugin-Token`，直连 sidecar 端口不带 token 会返回 `401`。宿主反向代理 `ANY /api/plugins/sysinfo-sidecar/api/{path...}` 时自动注入该请求头以及 `X-Nebula-Plugin-Id`、`X-Nebula-User-Id`。
3. **iframe 面板**：`ui/index.html` 通过 `fetch("/api/plugins/sysinfo-sidecar/api/info")` 读取数据并渲染。

## 接口

- `GET /health`（宿主健康检查）→ `{ ok, pluginId, pid, uptimeSec, requestCount }`
- `GET /api/ping` → `{ pong, pluginId, ts, requestCount }`
- `GET /api/info` → 宿主名、平台、PID、Node 版本、插件目录、内存占用、系统负载、请求计数等
- `GET /api/echo?msg=...` → 原样回显查询参数与宿主注入的请求头
- `POST /api/crash` → 立即以退出码 1 退出（演示宿主自动重启与日志）

## 安装

界面：插件 → 安装插件 → 示例插件 → 安装「系统信息（Sidecar）」；或 `POST /api/plugins/install {"sample":"sysinfo-sidecar"}`；或上传 `dist/sysinfo-sidecar.zip`。

> 注意：Sidecar 以当前用户权限在宿主机上运行，并非操作系统级沙箱。请只安装来源可信的插件。
