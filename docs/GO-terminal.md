# Go 终端 WebSocket 网关（交互终端 + 心跳保活 + 会话录制）

本文件描述 NEBULA Console Go 后端的交互终端网关实现，对应路由 `GET /ws/terminal`。
行为与旧 Node 实现（`server/terminal.mjs`）保持协议兼容，前端 `components/terminal/sessionClient.ts` 无需任何修改。

## 1. 文件清单

| 文件 | 说明 |
| --- | --- |
| `internal/api/terminal.go` | `terminalHub`：活动会话表（`map[string]*activeTerm`），`activeList()` / `closeSession(id, reason)` / `closeAll()` |
| `internal/api/ws_terminal.go` | WebSocket 升级、SSH 拨号 + PTY Shell、JSON 协议、心跳保活（SSH keepalive / Shell NUL 心跳 / WS Ping-Pong / 空闲超时）、会话录制与持久化、审计 |
| `scripts/verify-terminal.mjs` | 端到端验证脚本（自动构建并启动临时 Go 服务，覆盖全部需求点） |
| `docs/GO-terminal.md` | 本文档 |

> 已删除 `internal/api/stub_terminal.go`（原桩由上述文件完整替代）。
> `internal/api/server.go` 中已注册的 `/ws/terminal` 路由、`newTerminalHub` / `handleTerminalWS` / `activeList` / `closeSession` / `closeAll` 签名保持不变，未修改 `server.go`、`sshpkg`、`store`、`config`、`models`。

## 2. WebSocket 访问

```
GET /ws/terminal?hostId=<id>&cols=120&rows=32
```

- `hostId` 必填，需匹配 `^[a-zA-Z0-9_-]{1,64}$`；缺失或非法 → 发送 `error` 帧后以关闭码 **4400** 关闭。
- 主机不存在 → 发送 `error` 帧（`主机不存在`）后以关闭码 **4404** 关闭。
- `cols` 取值 2–500（默认 120），`rows` 取值 1–200（默认 32），越界回退默认值。
- 服务端始终根据 `hostId` 从 SQLite 解密凭据，绝不下发密钥。
- `Upgrader.CheckOrigin` 恒返回 `true`；读取上限 1 MiB/帧。
- SSH 拨号使用 `s.dialHost(hostId, 15s)`，随后 `conn.Shell(cols, rows, "xterm-256color")` 打开 PTY。

## 3. JSON 协议

### 服务端 → 客户端

| 帧 | 字段 |
| --- | --- |
| `ready` | `{type, sessionId, startedAt, host: HostPublic, heartbeat: {sshKeepaliveMs, sshKeepaliveCountMax, shellIntervalMs, wsPingMs}}` |
| `status` | `{type, status: "connecting" \| "connected" \| "error" \| "closed", message?}` |
| `data` | `{type, data}`（远端 PTY 输出文本；若出现非法 UTF-8 字节替换为 `\uFFFD`） |
| `heartbeat` | `{type, ts, count, intervalMs}`（Shell 层心跳计数，从 1 递增） |
| `exit` | `{type, reason?, code?, signal?}` |
| `error` | `{type, message}` |
| `pong` | `{type, ts, serverTs}`（`ts` 原样回显客户端 `ping.ts`） |

连接成功顺序：`status(connecting, "正在连接 …")` → `ready` → `status(connected)`。
所有写操作通过互斥锁串行化（gorilla/websocket 不允许并发写）。

### 客户端 → 服务端

| 帧 | 行为 |
| --- | --- |
| `{type:"input", data}` | 写入 PTY stdin；`bytesIn += len(data)`；重置 Shell 心跳空闲计时 |
| `{type:"resize", cols, rows}` | `cols` 2–500、`rows` 1–200 时调用 `session.WindowChange(rows, cols)` |
| `{type:"ping", ts}` | 回复 `{type:"pong", ts, serverTs}` |
| `{type:"disconnect"}` | 主动断开：发送 `exit` 帧并以 1000 关闭 |

## 4. 心跳保活（四层）

| 层 | 参数（环境变量） | 默认值 | 行为 |
| --- | --- | --- | --- |
| SSH 传输层 | `SSH_KEEPALIVE_INTERVAL_MS` / `SSH_KEEPALIVE_COUNT_MAX` | 15000 / 5 | 由 `dialHost` → `sshpkg.Dial` 启用 `keepalive@openssh.com`；连续 N 次无响应后 `Conn.Close()`。网关同时监听 `conn.Client.Wait()`，连接断开（keepalive 关闭 / 远端重置 / Shell `Read` EOF）时发送 `error` 帧（中文提示 `心跳超时：与远端主机的连接已失去响应`，或 `DescribeError` 翻译）+ `status(error)` + `exit`，以关闭码 1011 结束，会话 `status=error`。 |
| Shell 层心跳 | `SHELL_HEARTBEAT_INTERVAL_MS` | 60000（0 关闭） | 若一个周期内**没有用户输入**，向 PTY stdin 写入单个 NUL 字节 `\x00`（bash/readline/TUI 忽略，不产生可见输出、不进入录制、不回显），计数 +1 并发送 `heartbeat` 帧。用户输入会重置空闲计时。 |
| WebSocket Ping | `WS_PING_INTERVAL_MS` / `WS_PONG_TIMEOUT_MS` | 30000 / 90000（0 关闭 ping） | 服务端定时发送 WS Ping 控制帧，并设置 `SetReadDeadline(now + WS_PONG_TIMEOUT_MS)`；`SetPongHandler` 与任何客户端消息续期。超时（读 deadline 到期或周期检查发现超过 `WS_PONG_TIMEOUT_MS` 无活动）→ 发送 `error(心跳超时…)` + `status(error)` + `exit`，关闭连接，会话 `status=error`。 |
| 空闲超时 | `SESSION_IDLE_TIMEOUT_MS` | 1800000（30 分钟） | 仅当既无客户端消息/pong 也无远端输出超过该时长时，以 `exit` + 关闭码 1000 结束，`closeReason="空闲超时，会话已自动断开"`。 |

> 说明：启用 WS Ping（默认）时，浏览器/客户端会自动回 Pong，因此 WS 空闲计时会被持续续期；`SESSION_IDLE_TIMEOUT_MS` 只有在 `WS_PING_INTERVAL_MS=0` 或客户端不再有任何活动时才会触发（与旧 Node 行为一致）。
> Shell 心跳的 `\x00` 在远端处于 canonical 模式时可能只进入行缓冲，直到回车才会被行规程处理——与旧 Node 实现一致。

## 5. 会话生命周期与持久化

- `sessionId = store.NewID("sess")` → `sess_<16hex>`。
- 时序：`UpsertSession(status=connecting)` → 拨号 → `Shell` → `UpsertSession(status=connected)`，并发送 `ready`。
- 字节统计：`input` 计入 `bytesIn`，PTY 输出计入 `bytesOut`。
- 持久化：每 2 秒、每累计 64 KiB 流量、以及退出时调用 `store.UpsertSession`；录制缓冲（`SESSION_RECORDING`，默认 true；上限 `SESSION_RECORD_LIMIT` 字符，默认 200000，超出置 `truncated`）同样每 2 秒落库一次，退出时调用 `SaveSessionOutput`（无输出时先清理日志）。
- 字段：`id, hostId, hostName, host, port, username, title("<username>@<hostName>"), startedAt, endedAt, status, bytesIn, bytesOut, closeReason, clientIp, hasLog, logTruncated`。
- 结束状态：正常退出 / 主动断开 / 管理员终止 / 空闲超时 / 客户端断开 → `closed`；拨号失败、认证失败、Shell 启动失败、心跳超时、连接中断 → `error`。
- 远端 Shell 退出时，`exit` 帧携带退出码 `code` 与信号 `signal`（若有）。
- 并发安全：每个连接由多个 goroutine 组成（WS 读循环、SSH 输出泵、SSH 传输监听、ticker）；共享状态由 `activeTerm.mu` 保护，WS 写由 `wsMu` 保护，PTY stdin 写由 `stdinMu` 保护；`shutdown` 通过 `sync.Once` 保证只执行一次。退出时先关闭远端 Shell/SSH（让输出泵排空剩余字节，最多等待 2 秒），再发送 `exit` / 关闭 WS，最后写入最终会话记录与录制。

## 6. Hub 与管理接口

`terminalHub`（`internal/api/terminal.go`）：

- `activeList() []any`：返回活动会话视图 `{id, hostId, hostName, host, port, username, title, startedAt, status, bytesIn, bytesOut, clientIp, connectedAt}`，供 `GET /api/sessions` 的 `active` 字段和 `GET /api/dashboard/overview` 使用。
- `closeSession(id, reason) bool`：供 `DELETE /api/sessions/{id}` 管理员终止活动会话（发送 `exit`，原因 `管理员终止会话`）。
- `closeAll()`：服务关闭时终止所有活动会话。

## 7. 审计

- `connect`：`已连接 <name>（user@host:port）`，`meta.sessionId`
- `session`：`终端会话已建立：<name>（user@host:port）`，`meta.{sessionId, cols, rows}`
- `disconnect`：`终端会话已断开：<name>（user@host:port）— <reason>`，`meta.{sessionId, durationSec, bytesIn, bytesOut, reason}`
- `error`：`终端连接失败：<name> — <原因>` / `终端连接中断：<name> — <原因>`，`meta.sessionId`

## 8. 验证

### 运行方式

```bash
# 自动构建 /tmp/nebula-t，启动临时服务 (PORT=3199, DATA_DIR=/tmp/nebula-t-data) 并跑完整个流程后清理
node scripts/verify-terminal.mjs

# 已有服务时
node scripts/verify-terminal.mjs --no-start --base-url http://127.0.0.1:3199
```

脚本优先使用 `ws` 包（可观测 WS Ping 控制帧），若工作区未安装 `ws` 则自动回退到 Node 22+ 内置 `WebSocket`（此时跳过协议层 ping 帧计数，其余断言不变；Pong 超时/空闲超时用 `ws` 包另行验证）。

测试环境：`SSH_KEEPALIVE_INTERVAL_MS=2000 SSH_KEEPALIVE_COUNT_MAX=3 SHELL_HEARTBEAT_INTERVAL_MS=1500 WS_PING_INTERVAL_MS=1000 WS_PONG_TIMEOUT_MS=15000 SESSION_IDLE_TIMEOUT_MS=300000`，主机 `ubuntu@127.0.0.1:22`（私钥 `~/.ssh/id_ed25519`）。

### 验证结果（2026-12-20）

- `go build ./...` 通过；`go vet ./internal/api/` 对 `terminal.go` / `ws_terminal.go` 无告警。
- `node scripts/verify-terminal.mjs`：**42/42 PASS**，覆盖：
  - 创建主机、缺 `hostId` → 关闭码 4400、不存在主机 → error 帧 + 关闭码 4404；
  - 错误凭证 → `error` 帧中文提示 `认证失败：用户名、密码或私钥不正确` + `status=error` + 关闭码 1011 + 会话记录 `status=error` + 审计 error；
  - 正常会话：`status(connecting)` → `ready`（heartbeat 参数 `{sshKeepaliveMs:2000, sshKeepaliveCountMax:3, shellIntervalMs:1500, wsPingMs:1000}`）→ `status(connected)`；
  - `echo hello-$((40+2))` 输出 `hello-42`；
  - 空闲等待约 4.8s：收到 2 次 `heartbeat` 帧（`count=1,2`，`intervalMs=1500`），心跳窗口内新增 `data` 为空（无 NUL、无多余可见字符/乱码），连接保持打开；
  - 心跳后 `echo after-idle` 正常输出；
  - JSON `ping ts=123` → `pong {"ts":123,"serverTs":...}`；
  - `resize 100x30` 后 `stty size` 输出 `30 100`；
  - `disconnect` → `exit` 帧（`用户主动断开`）+ WS 关闭码 1000；`/api/sessions` 含该会话（`status=closed`、`hasLog=true`、`bytesIn=47`、`bytesOut=1787`、`endedAt` 已写），活动列表为空；
  - `/api/sessions/{id}/log` 含 `hello`、`after-idle`、`30 100`，不含 NUL；
  - `/api/audit` 含 connect / disconnect（带 `durationSec`、`bytesIn`）/ error 事件；
  - 并发两个 WS 会话互不干扰，`DELETE /api/sessions/{id}` 可终止其中一个并收到 `exit`，另一个仍可用；dashboard `sessions.activeList` 为数组。
- 使用 `ws` 包补充验证：
  - 协议层 Ping 控制帧正常发送（4.2s 内 7 次，间隔 500ms 配置），客户端自动回 Pong 时连接保持；
  - 禁用自动 Pong（`autoPong:false`）的客户端：约 2.5s 后收到 `error(心跳超时：与远端主机的连接已失去响应)` + `status(error)` + `exit`，关闭码 1011，会话 `status=error`；
  - `WS_PING_INTERVAL_MS=0, SESSION_IDLE_TIMEOUT_MS=2000`：约 2s 后收到 `exit(空闲超时，会话已自动断开)`，关闭码 1000，会话 `status=closed`；
  - 通过 TCP 黑洞代理模拟网络中断（`SSH_KEEPALIVE_INTERVAL_MS=500, COUNT_MAX=3`）：冻结链路后约 1.9s 检测到 SSH keepalive 无响应，收到 `error(心跳超时：与远端主机的连接已失去响应)` + `status(error)` + `exit`，关闭码 1011，会话 `status=error`，审计 error 事件。
- 测试完成后已停止临时服务并删除 `/tmp/nebula-t-data` 等临时目录，未污染仓库 `data/`。

## 9. 遗留问题 / 说明

- `go.mod` 中 `github.com/gorilla/websocket` 仍标注为 `// indirect`（本次未修改共享的 `go.mod`；后续执行 `go mod tidy` 会自动转为直接依赖）。
- 工作区 `node_modules` 未直接安装 `ws` 包，验证脚本已做回退处理；如需强制使用 `ws` 可执行 `npm install --no-save ws` 或设置 `NODE_PATH`。
- 终端输出录制保留原始 ANSI 转义序列（与旧 Node 实现一致），`\x00` 心跳字节不会进入录制。
