# 软件中心一键安装 API（Go 后端）

> Worker I 维护。说明 Go 版 `GET /api/install/tools`、`GET|POST /api/install/check`、`POST /api/install/run` 的实现、与旧 Node 实现的兼容点及验证方式。

## 1. 文件清单

| 文件 | 说明 |
| --- | --- |
| `internal/installer/catalog.go` | `INSTALLER_TOOLS` 13 个工具逐字迁移（与 `lib/panels/installer-catalog.ts` 字段一致：id/name/tagline/description/category/icon/color/bin/versionCmd/method/pkg/featured?/needsNode?/needsSudo?/eta/note?/extraBins?），`GetTool` 白名单查询、`ToPublicTool`/`PublicTools`、`Categories`（6 个分类计数） |
| `internal/installer/platform.go` | `ShellPrefix`（`SHELL_PREFIX`）、`Quote`、`BuildCheckCommand`、`PlatformScript`（`PLATFORM_SCRIPT` 逐字照搬）、`DetectPlatform`、`CheckTool`、`CheckTools`（单 SSH 连接 4 并发、保持请求顺序）、`CheckToolsForHost` |
| `internal/installer/plan.go` | `aptInstallCommand`、`nvmSnippet`（`NVM_SNIPPET`）、`npmInstallCommand`（root/免密 sudo → npm 全局；可写前缀 → npm 全局；否则回退 `~/.npm-global` 并写 `~/.bashrc`）、`BuildInstallPlan`（nvm/npm/apt/dnf/yum/apk/pacman；超时 nvm 480s、npm 420s、apt 480s）、`BuildVerifyCommand`、`VerifySucceeded` |
| `internal/installer/exec.go` | `ExecStreaming`：SSH exec 流式输出按行（`\r?\n` 切分、去 ANSI CSI、`\r` 清除、单行截断 4000 字符、末行无换行时 flush、超长无换行分片防内存膨胀）、stderr 末 4000 字符 tail；取消 `ctx.Done()` → `SIGTERM`，1.5s 后 `SIGKILL` + `sess.Close()`，3.5s 强制结束（退出码 130）；超时 → `SIGTERM`，1.5s 后 `SIGKILL`，2.5s 强制结束（退出码 124） |
| `internal/api/install.go` | HTTP 处理器：`handleInstallTools`、`handleInstallCheck`、`handleInstallRun`（NDJSON 流、每事件 `http.Flusher` flush、审计 `install`） |
| `scripts/verify-install.mjs` | 真实 SSH 端到端验证脚本（12 项断言） |
| `docs/GO-install.md` | 本文档 |

已删除 `internal/api/stub_install.go`；未修改 `server.go` / `sshpkg` / 其他 worker 文件。

## 2. API 契约

### `GET /api/install/tools`
```json
{
  "tools": [ToolPublicInfo, ...13],
  "categories": [{ "id": "ai", "label": "AI 工具", "count": 2 }, ...6]
}
```
`ToolPublicInfo` 字段：`id, name, tagline, description, category, categoryLabel, icon, color, bin, method, pkg, featured, needsNode, needsSudo, eta, note?`（不含 `versionCmd`/`extraBins`/`featured?` 等内部字段；`featured/needsNode/needsSudo` 恒为布尔值，与旧 `toPublicTool` 的 `Boolean(...)` 一致）。
分类计数：ai 2、runtime 1、package-manager 2、dev 2、ops 3、utility 3。

### `GET|POST /api/install/check`
- POST `{ hostId, toolIds? }`；GET `?hostId=&toolIds=a,b`。
- `toolIds` 省略检测全部 13 个工具；POST 传数组时过滤非法 ID，过滤后为空 → 400「toolIds 不包含任何有效工具 ID」，>50 → 400「单次最多检测 50 个工具」；GET 传 `toolIds` 时过滤非法 ID，全部无效则回退为检测全部（与旧 route.ts 一致）。
- 缺少 `hostId` → 400「缺少 hostId 参数」；主机不存在 → 404「主机不存在，请刷新主机列表后重试」；SSH/检测失败 → 502（中文错误）。
- 响应：
```json
{
  "hostId": "...", "hostName": "...",
  "checks": [{ "id": "nodejs", "installed": true, "version": "v24.24.0 · npm 11.21.3", "path": "/.../node" }, { "id": "yarn", "installed": false, "detail": "未检测到可执行文件" }],
  "platform": { "os": "Linux", "distro": "ubuntu", "pkgManager": "apt", "sudo": "passwordless", "user": "ubuntu", "home": "/home/ubuntu", "node": "v24.24.0", "npmPrefixWritable": "...", "nvm": true },
  "checkedAt": "2026-12-21T00:00:00.000Z"
}
```
`ToolCheck` 使用 `installed: boolean`（前端 `SoftwareCenter.tsx` 与 `install-stream.ts` 实际消费字段，无 `status` 字段）；`platform.node/npmPrefixWritable` 为空时省略，`nvm` 为布尔。单 SSH 连接、4 并发检测。

### `POST /api/install/run`
- 请求 `{ hostId, toolId }`；`hostId` 缺失 400、不存在 404；`toolId` 不在白名单 → 400「未知工具：不在允许安装的白名单中」。
- 响应 `Content-Type: application/x-ndjson; charset=utf-8`，`Cache-Control: no-store, no-transform`，`X-Accel-Buffering: no`；每写一行即 `Flush`。
- 事件（均含毫秒 `ts`）：
  - `{ type: "meta", toolId, toolName, target: "user@host:port", ts }`
  - `{ type: "status", phase, message, ts }`，`phase` ∈ `connect|check|prep|install|verify|done|error|cancel`
  - `{ type: "log", stream: "stdout"|"stderr"|"system", line, ts }`
  - `{ type: "done", ok, toolId, installed, version?, error?, cancelled?, durationMs, ts }`（最后一条事件；`done` 之前先发 `status(done|error|cancel)`，成功时再发一条 `log(system)`「✔ 安装成功：…」）
- 流式执行期间每个输出行都通过 `log` 事件发送；阶段变化通过 `status` 事件发送（`connect` → `check` → 安装步骤 `install`/`prep` → `verify` → `done`/`error`/`cancel`）。
- 已安装且版本可读：跳过安装步骤，依次 `status(check)`、日志「当前已安装：…」、`status(verify)` + 版本验证日志（`  claude → /path（version）`）、日志「✔ 已是最新可用状态，无需重复安装」、nvm 提示（若有）、`status(done)`、`log ✔ 安装成功`、`done(ok=true, installed=true, version)`。
- 客户端断开：`r.Context().Done()` → 当前远端步骤收到 `SIGTERM`，1.5s 后 `SIGKILL` 并关闭 session/channel，3.5s 强制结束；审计写入 `取消安装 <工具名>`（`meta.cancelled=true`）。
- 步骤超时：`SIGTERM` → 1.5s `SIGKILL` → 2.5s 强制结束，失败信息「步骤「…」执行超时（N 秒），已终止远端进程。」。
- 审计：`type="install"`，成功「安装 <工具名> 成功（版本 <version>）」、取消「取消安装 <工具名>」、失败「安装 <工具名> 失败：<error>」；`meta` 含 `toolId, ok, version?, durationMs, cancelled`。

## 3. 安全说明
- 所有安装/检测/验证命令仅由静态白名单工具定义与平台检测枚举拼装；`toolId` 只查 `toolMap`；`hostId` 只查 SQLite；shell 参数一律单引号转义（`Quote`）。
- 固定远端脚本来自旧 TS：`SHELL_PREFIX`、`PLATFORM_SCRIPT`、`buildCheckCommand`、`aptInstallCommand`、`NVM_SNIPPET`、`npmInstallCommand`、`buildVerifyCommand`，行为保持一致。

## 4. 验证结果

```sh
go build ./... && go vet ./internal/installer ./internal/api
go build -o /tmp/nebula-i ./cmd/nebula
DATA_DIR=/tmp/nebula-i-data PORT=3197 /tmp/nebula-i &
BASE_URL=http://127.0.0.1:3197 node scripts/verify-install.mjs
```

真实执行结果（2026-12-21，ubuntu@127.0.0.1）：**12 PASS / 0 FAIL / 0 SKIP**

| 项 | 结果 |
| --- | --- |
| GET tools：13 个工具顺序/字段/categories 计数 | PASS（与 `lib/panels/installer-catalog.ts` 的 `toPublicTool` 输出逐字段一致；完整 catalog 字段 JSON 对比通过） |
| 创建测试主机（id_ed25519 私钥） | PASS |
| POST check 全量：node v24.24.0 · npm 11.21.3、git 2.34.1、jq-1.6、claude 2.1.352 (Claude Code)、codex；platform Linux/ubuntu/apt/passwordless | PASS |
| GET check 子集 `?toolIds=jq,git` | PASS |
| POST check 子集 + 不存在主机 404 + 非法 toolIds 400 + 缺 hostId 400 | PASS |
| run 非法/未知工具 400（白名单）+ 不存在主机 404 + 空 toolId 400 | PASS |
| run claude-code（已安装 → 校验安装流）：meta/status(connect,check,verify,done)/log 9 行/done ok=true installed=true version 非空；无 install 阶段；status(done) 早于 done | PASS |
| run nodejs（已安装 → 校验流 + npm extraBin + nvm 提示）v24.24.0 · npm 11.21.3 | PASS |
| run htop（check 中 missing，apt 真实安装 ~17s）：status(install,verify,done)、apt 流式日志 42 行、版本 htop 3.0.5、安装后 check 一致、本地 `htop --version` 一致 | PASS |
| 取消测试（路径 A：存在 missing 工具时选其中慢工具发起 run，进入 install 后 500ms AbortController.abort + reader.cancel）：审计出现「取消安装 <工具>」`meta.cancelled=true`，无遗留 apt/dpkg/npm/nvm 进程 | PASS |
| 取消测试（路径 B：本机 13/13 工具全部已安装时） | 无 missing 工具可进入 install/prep 阶段：显式输出 `SKIP 取消安装：install 阶段 SIGTERM→SIGKILL 断言`，改为对 nodejs 校验流在 connect 阶段立即 abort，仍 PASS 验证取消审计与无遗留进程；汇总 `12 PASS / 0 FAIL / 1 SKIP` |
| 另外手工对 htop 真实 apt 安装中途 abort：审计「取消安装 htop」，无残留 apt/dpkg 进程，htop 未安装 | PASS |
| 审计 meta 校验（`toolId=claude-code, ok=true, version, durationMs`） | PASS |
| 清理测试主机 | PASS |

测试后已清理 `/tmp/nebula-i`、`/tmp/nebula-i-data`、临时主机与日志。

## 5. 备注
- `stub_install.go` 已删除；`server.go` 中路由注册保持原样。
- `internal/installer` 保持独立包以便其他 handler（如批量执行）复用 `ExecStreaming`；若只需仓库内复用也可迁回 `internal/api`。
- 取消时前端断开连接，服务端仍写审计（`emitAudit` 对等）；`done(cancelled=true)` 事件在常规网络栈下可能因连接已断而无法到达客户端，前端 `install-stream.ts` 在 Abort 时本地返回 `{ok:false, cancelled:true}`，与旧 Node 实现一致。
- `scripts/verify-install.mjs` 取消用例（Worker H 反馈修复）：优先选取 check 中确实 missing 的工具在 `install`/`prep` 阶段 abort（覆盖 SIGTERM→SIGKILL）；若 13 个工具全部已安装，则记录一条 `SKIP`（原因：无 missing 工具无法进入 install 阶段），并对 `nodejs` 的校验流在 `connect` 阶段立即 abort，断言服务端取消审计（`cancelled=true`）与无遗留进程。遗留进程检测按 `/proc/<pid>/comm` 过滤掉调用脚本自身的 `bash -c`/shell-snapshot 包装进程，避免误报。
