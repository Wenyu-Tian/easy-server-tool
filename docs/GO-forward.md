# 端口转发（Forward）— Go 后端实现

对齐旧 Node 实现（`lib/forward/rules.mjs`、`lib/forward/manager.mjs`、`lib/forward/service.ts`、`app/api/forward/**`、`docs/INTEGRATION-E.md` §3）与前端契约 `components/panels/forward/ForwardsPanel.tsx`。

## 文件

| 文件 | 说明 |
| --- | --- |
| `internal/store/forwards.go` | `forwards` 表 CRUD：`ListForwardRules` / `GetForwardRule` / `CreateForwardRule` / `UpdateForwardRule` / `DeleteForwardRule` |
| `internal/api/forward_manager.go` | `forwardManager` / `newForwardManager`（替代已删除的 `stub_forward.go`）、`ForwardStatus` / `ForwardRuleWithStatus`、规则校验与运行时生命周期（local / remote / dynamic）、autoStart、`stopAllForHost` / `stopAll`、SSH 断线检测、字节统计 |
| `internal/api/forward_rules.go` | `forwardInput`（宽松数字/布尔解析）、规则校验、9 个 HTTP 处理器（规则 CRUD + start/stop/restart + status）、审计写入 |
| `internal/api/forward_socks5.go` | dynamic (-D) 最小 SOCKS5 服务：无认证协商、CONNECT、ATYP IPv4/域名/IPv6、经 SSH `Client.Dial` 转发、成功/失败回复 |
| `scripts/verify-forward.mjs` | 端到端验证脚本（Node 内置 `node:net` / `node:http`，真实 SSH + local/remote/SOCKS5 + 错误场景 + 重启 autoStart + 审计 + 清理） |
| `internal/api/stub_forward.go` | 已删除（由上述文件取代） |

## 数据模型

`ForwardRule`（SQLite `forwards` 表）：

```json
{
  "id": "fwd_<16hex>", "name": "…", "type": "local|remote|dynamic",
  "hostId": "host_…", "hostName": "…",
  "listenHost": "127.0.0.1", "listenPort": 18081,
  "targetHost": "127.0.0.1", "targetPort": 18082,
  "autoStart": false, "enabled": true, "notes": "…",
  "createdAt": "2026-…Z", "updatedAt": "2026-…Z"
}
```

- `targetHost` / `targetPort` 仅 local/remote 存在；dynamic 规则忽略输入中的 target 字段并从保存结果中省略（与旧 API 一致）。
- `listenHost` 默认 `127.0.0.1`；`enabled` 默认 `true`；`notes` 截断到 300 字符；`name` ≤ 60 字符。

`ForwardStatus`（内存运行态，不持久化）：

```json
{
  "id": "fwd_…", "running": true, "status": "stopped|starting|running|error",
  "error": "…", "lastError": "…", "startedAt": "…",
  "connectionCount": 1, "bytesIn": 0, "bytesOut": 0, "sshConnected": true
}
```

列表接口返回 `(ForwardRule & ForwardStatus)` 扁平合并结构（`ForwardRuleWithStatus`：嵌入规则字段 + `running/status/error/lastError/startedAt/connectionCount/bytesIn/bytesOut/sshConnected`），前端 `ForwardsPanel.tsx` 的类型与轮询字段契约不变。

## API

| 方法与路径 | 说明 |
| --- | --- |
| `GET /api/forward/rules` | 触发惰性 autoStart，返回 `200 { rules: ForwardRuleWithStatus[] }` |
| `POST /api/forward/rules` | `201 { rule }`；校验失败 `400 { error }` |
| `GET /api/forward/rules/{id}` | `200 { rule }`（带状态）/ `404 { error: "转发规则不存在" }` |
| `PATCH｜PUT /api/forward/rules/{id}` | 部分更新；运行中先停止、保存后按新配置自动重启（重启失败体现在 `rule.status="error"` + `rule.error`）→ `200 { rule }` |
| `DELETE /api/forward/rules/{id}` | 先停止并释放端口/连接，再删除 → `200 { ok: true, id }` |
| `POST /api/forward/rules/{id}/start` | 成功 `200 { status, rule }`；失败 `400 { error, status, rule }`（`status.status="error"`、`status.error` 为中文原因；规则不存在 `404`） |
| `POST /api/forward/rules/{id}/stop` | `200 { status, rule }`（重置计数与 `error`，释放资源） |
| `POST /api/forward/rules/{id}/restart` | 先停止再启动；成功 `200 { status, rule }`，失败 `400 { error, status, rule }` |
| `GET /api/forward/status` | `200 { statuses: ForwardStatus[], rules: ForwardRuleWithStatus[], generatedAt }` |

错误统一 `{ "error": "中文错误信息" }` + 非 2xx；响应由 `writeJSON` 设置 `Cache-Control: no-store`。

### 校验规则（400 中文错误）

- 名称：空 → `规则名称不能为空`；> 60 字符 → `规则名称不能超过 60 个字符`。
- 类型：非 `local/remote/dynamic` → `转发类型必须是 local（本地）、remote（远程）或 dynamic（动态 SOCKS5）`。
- 主机：空 → `请选择 SSH 主机`；`GetHostPublic` 不存在 → `所选 SSH 主机不存在，请重新选择`。
- 监听地址：默认 `127.0.0.1`；含空格/特殊字符或超过 255 → `监听地址无效（需为 IP 或主机名，不能包含空格或特殊字符）`。
- 监听端口：非整数或不在 1–65535（含 0 / 70000 / 非数字）→ `监听端口必须是 1-65535 之间的整数`。支持 JSON 数字与数字字符串（对齐旧 `parsePort`）。
- 目标地址（local/remote）：默认 `127.0.0.1`；含空格 → `目标地址无效（不能包含空格）`。
- 目标端口（local/remote）：必填，非整数或不在 1–65535 → `目标端口必须是 1-65535 之间的整数`。
- dynamic 不要求 target，提供的 target 字段被忽略。

## 运行时行为

### 连接与统计

- 启动时经 `s.dialHost(hostId, 15s)` 建立并持有常驻 `*sshpkg.Conn`（沿用 `SSH_KEEPALIVE_INTERVAL_MS` / `SSH_KEEPALIVE_COUNT_MAX` keepalive），`sshConnected=true`。
- 后台 goroutine 等待 `ssh.Client.Wait()`：SSH 意外断开时释放 listener、活跃连接与 conn，置 `status="error"`、`error=lastError="SSH 连接已断开，转发已停止"`、`startedAt=""`、`sshConnected=false`；不影响其它规则或进程。
- 每个转发连接双向 `io.Copy`，按方向用原子计数：`bytesIn` = 客户端→远端（入站侧读出的字节），`bytesOut` = 远端→客户端；连接建立 `connectionCount+1`。单连接错误只关闭该连接。
- 半关闭：`io.Copy` 结束后对支持 `CloseWrite` 的 TCP/SSH channel 做半关闭，双方都结束后关闭并反注册。
- 停止/删除/SSH 断开/`Shutdown()`（`s.fwd.stopAll()`）都会关闭 listener、所有活跃 conn 和 SSH conn；`stopAllForHost(hostId)` 在删除主机时停止该主机的全部规则。

### local (-L)

`net.Listen("tcp", listenHost:listenPort)`；每个 accept 的本地连接经 `sshClient.Dial("tcp", targetHost:targetPort)` 打开 `direct-tcpip` 通道（15s 超时）后双向转发。dial 失败只关闭该客户端连接。

### remote (-R)

`sshClient.Listen("tcp", listenHost:listenPort)`（x/crypto/ssh 内部发 `tcpip-forward` 并处理 `forwarded-tcpip` 通道），8s 超时；accept 后 `net.DialTimeout("tcp", targetHost:targetPort, 10s)` 连接目标并双向转发。停止时 `listener.Close()` 发送 `cancel-tcpip-forward`，远端监听端口随即关闭。

### dynamic (-D)

本地 TCP 监听 + 最小 SOCKS5（`internal/api/forward_socks5.go`）：

1. 协商：`VER=0x05`；读取方法列表，仅接受 `0x00`（无认证），回复 `05 00`；否则回复失败 `05 ff` 并关闭。非 0x05 版本回复 `rep=0x01`。
2. 请求：仅支持 `CMD=0x01`（CONNECT），否则 `rep=0x07`；ATYP 支持 `0x01` IPv4、`0x03` 域名、`0x04` IPv6，其他 `rep=0x08`；空主机或端口 0 → `rep=0x01`。
3. 目标解析后经 `sshClient.Dial("tcp", dest)` 连接（12s 超时）；失败回复 `rep=0x05`（超时 `rep=0x04`）并关闭该连接；成功回复 `05 00 00 01 00 00 00 00 00 00`，并将握手时多读的字节写入远端计入 `bytesIn`，随后双向转发并统计。

### 冲突与错误映射

- 规则端口冲突（同处于 running/starting 的规则）：local/dynamic 之间按 `listenPort` + `hostsOverlap(listenHost)`（`0.0.0.0`/`::`/`localhost` 视为通配）判断 → `监听端口 host:port 已被规则「name」占用，请更换端口或先停止该规则`；两个 remote 规则在同一 `hostId` + `listenPort` + 重叠地址 → `远程转发端口 host:port 已被规则「name」占用`。冲突时该规则置 `status="error"` 并记录 `error/lastError`。
- 本地监听系统错误（`friendlyListenError`）：`EADDRINUSE` → `监听地址 host:port 已被占用，请更换端口或先停止占用该端口的程序`；`EACCES` → 无权限（1024 以下端口需管理员权限）；`EADDRNOTAVAIL` → 无法绑定该地址；DNS 失败 → 无法解析监听地址；其他 → `监听 host:port 失败：…`。
- SSH 连接/认证错误（`sshpkg.DescribeError` + `dialHost`）：认证失败 → `认证失败：用户名、密码或私钥不正确`；主机不存在 → `所选 SSH 主机不存在，请重新选择`；连接拒绝/超时/不可达等沿用 `sshpkg` 中文提示。
- 远程转发拒绝（`tcpip-forward` denied / `administratively prohibited` / `forwarding refused` / `open failed` 等）→ `远程主机拒绝监听 host:port（可能端口被占用，或 sshd 未开启 AllowTcpForwarding / GatewayPorts）`；8s 未响应 → `远程端口转发请求超时（host:port）`；SSH 断开 → `SSH 连接已断开，转发已停止`。

### autoStart 与并发

- `newForwardManager(s)` 在 `api.New` 中创建后立即后台调用 `ensureAutoStart()`；所有相关接口（列表、单条获取、status、start、restart）也等待 `ensureAutoStart()`，首次调用保证 `enabled && autoStart` 的规则已尝试启动；单次执行（`autoStartMu` + channel 单飞，幂等、并发安全）。单条失败只记录 `status="error"` 与中文原因，不影响其他规则，不阻塞进程。
- 规则持久化在 SQLite `forwards` 表；运行态只在内存（重启后计数归零，由 autoStart 重建）。
- `forwardManager` 内 `sync.Mutex` 保护 `entries` 与每条规则的状态/资源字段；启动流程按 `lifecycle` 代数判断是否被停止/删除抢占（stale 启动完成后自行关闭刚建立的资源，不覆盖新状态）；并发 start 等待进行中的 `startDone`；`trackConn`/`addConn` 校验生命周期后再登记连接，停止时统一摘除并关闭。状态查询返回副本，字节/连接数使用原子计数。
- 编辑（PATCH/PUT）：校验并保存 → 若原状态为 running/starting/有 SSH 连接则 `stopForward` 后按新规则（且 `enabled`）自动重启；否则仅停止清空运行态。重启失败保留 `status="error"` + `error`，接口仍返回 `200 { rule }`（与旧 `service.updateRule` 一致）。

## 审计

通过 `s.audit` 写入 `audit_events`（失败不影响主流程）：

| 动作 | type | message | meta |
| --- | --- | --- | --- |
| 创建 | `forward` | `新建转发规则「name」（类型标签 链路）` | `{action:"create", ruleId, type, listen:"host:port"}` |
| 更新 | `forward` | `更新转发规则「name」（…）` | `{action:"update", ruleId, type}` |
| 删除 | `forward` | `删除转发规则「name」` | `{action:"delete", ruleId}` |
| 启动成功 | `connect` | `启动转发「name」：类型标签 链路` | `{action:"start", ruleId, type, listen}` |
| 重启成功 | `connect` | `重启转发「name」：类型标签 链路` | `{action:"restart", ruleId, type}` |
| 停止 | `disconnect` | `停止转发「name」` | `{action:"stop", ruleId, bytesIn, bytesOut}` |
| 启动失败 | `error` | `启动转发「name」失败：中文原因` | `{action:"start-failed", ruleId, error}` |
| 重启失败 | `error` | `重启转发「name」失败：中文原因` | `{action:"restart-failed", ruleId, error}` |

均带 `hostId` / `hostName`（规则所属主机）。

## 验证

```sh
go build ./...
go build -o /tmp/nebula-p ./cmd/nebula
node scripts/verify-forward.mjs
# 可选：-race 构建 + 独立端口/数据目录
go build -race -o /tmp/nebula-p-race ./cmd/nebula
node scripts/verify-forward.mjs --bin=/tmp/nebula-p-race --port=3197 --data-dir=/tmp/nebula-p-race-data
# 可选：对外部已启动的服务执行（不管理进程/数据目录）
node scripts/verify-forward.mjs --no-start --base-url http://127.0.0.1:3196
```

脚本默认清理并重建 `--data-dir`（`/tmp/nebula-p-data`），以 `PORT=3196`、`HOST=127.0.0.1` 启动二进制，创建本机 SSH 主机（`ubuntu` + `~/.ssh/id_ed25519`），起本地 HTTP echo 服务（`[::]:18082` 双栈 + `127.0.0.1:18085`），并覆盖：

- 校验错误：缺主机、不存在 hostId、端口 0/70000、目标端口 70000、非法类型、名称超长、非法监听地址 → 400 中文错误；dynamic 忽略 target；不存在规则各接口 404。
- local -L：`127.0.0.1:18081 → 127.0.0.1:18082` start 后 HTTP GET 成功，`/api/forward/status` 显示 running、`connectionCount≥1`、`bytesIn/bytesOut` 增长；规则端口冲突 400 中文 + `status="error"`；OS 端口占用（EADDRINUSE）400 中文；编辑运行中规则自动重启；stop 后端口拒绝连接且计数归零；restart 恢复；删除运行中规则停止并释放端口。
- dynamic -D：`127.0.0.1:18083` SOCKS5 握手（无认证、IPv4 / 域名 / IPv6 ATYP）经 SSH 转发到 18082 并 HTTP GET 成功；拒绝仅提供 `0x02` 认证方法的客户端（`0xff`）；状态计数增长；stop 后端口关闭。
- remote -R：`127.0.0.1:18084 → 127.0.0.1:18085` 经 SSH 主机监听，HTTP GET 成功，状态计数增长；stop 后远端端口关闭；远程端口被占用时 sshd 拒绝 → 400 中文原因。
- SSH 认证失败 → 400「认证失败」中文原因。
- autoStart：`autoStart:true` 规则在服务重启后首次 `GET /api/forward/rules` 自动启动并可转发。
- 删除主机时 `stopAllForHost` 停止其规则并释放端口。
- 审计事件 `forward` / `connect` / `disconnect` / `error` 及 `meta.action` 校验。
- 清理规则、主机、echo 服务、服务进程与临时数据目录；`-race` 构建时若 `server.log` 出现 `DATA RACE` / `panic` 记为失败。

本机验证结果（2026-12-21）：普通构建与 `-race` 构建均为 `30 passed, 0 failed, 1 skipped`（跳过项为本机 IPv6 回环不可用时的 IPv6 CONNECT 成功路径，脚本仍验证了 ATYP `0x04` 被正确解析并返回 `0x05`）；`-race` 日志无数据竞争，autoStart 重启压力测试连续 30 次通过。
