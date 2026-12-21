# 软件中心一键安装 API（Go 后端）

> Worker I 维护，Worker V 扩展「版本选择」。说明 Go 版 `GET /api/install/tools`、`GET|POST /api/install/check`、`POST /api/install/run`、`GET /api/install/versions` 的实现、与旧 Node 实现的兼容点及验证方式。

## 1. 文件清单

| 文件 | 说明 |
| --- | --- |
| `internal/installer/catalog.go` | `INSTALLER_TOOLS` 13 个工具逐字迁移（与 `lib/panels/installer-catalog.ts` 字段一致：id/name/tagline/description/category/icon/color/bin/versionCmd/method/pkg/featured?/needsNode?/needsSudo?/eta/note?/extraBins?），`GetTool` 白名单查询、`ToPublicTool`/`PublicTools`（含版本字段 versioned/versionKind/versionLabel/versionPlaceholder/defaultVersion）、`Categories`（6 个分类计数） |
| `internal/installer/platform.go` | `ShellPrefix`（`SHELL_PREFIX`）、`Quote`、`BuildCheckCommand`、`PlatformScript`（`PLATFORM_SCRIPT` 逐字照搬）、`DetectPlatform`、`CheckTool`、`CheckTools`（单 SSH 连接 4 并发、保持请求顺序）、`CheckToolsForHost` |
| `internal/installer/plan.go` | `aptInstallCommand(Version)`（指定版本 → `--allow-downgrades pkg=version`）、`nvmSnippet(spec)`、`npmInstallCommand(Version)`（`pkg@version`；root/免密 sudo → npm 全局；可写前缀 → npm 全局；否则回退 `~/.npm-global` 并写 `~/.bashrc`）、`BuildInstallPlan(toolID, platform, version...)`（nvm/npm/apt/dnf/yum/apk/pacman；超时 nvm 480s、npm 420s、apt 480s）、`BuildVerifyCommand`、`VerifySucceeded` |
| `internal/installer/exec.go` | `ExecStreaming`：SSH exec 流式输出按行（`\r?\n` 切分、去 ANSI CSI、`\r` 清除、单行截断 4000 字符、末行无换行时 flush、超长无换行分片防内存膨胀）、stderr 末 4000 字符 tail；取消 `ctx.Done()` → `SIGTERM`，1.5s 后 `SIGKILL` + `sess.Close()`，3.5s 强制结束（退出码 130）；超时 → `SIGTERM`，1.5s 后 `SIGKILL`，2.5s 强制结束（退出码 124） |
| `internal/installer/version.go` | `ValidateVersion`（白名单 `[A-Za-z0-9._+^~@/:-]{1,64}` + `lts/*` 特例）、`IsDefaultVersion`、`VersionMatches`、`DisplayVersion` |
| `internal/installer/versions.go` | 版本查询：`QueryVersions`（10 分钟内存缓存 + refresh）、`queryNpmVersions`（远端 `npm view <pkg> versions dist-tags --json`）、`queryNvmVersions`（控制台服务器拉取 `https://nodejs.org/dist/index.json`，3s 超时、缓存 10 分钟、失败回退静态列表）、`queryAptVersions`（远端 `apt-cache madison` + `apt-cache policy`）、`FilterVersionOptions` |
| `internal/installer/version_test.go` | `BuildInstallPlan` 版本命令单测（npm/nvm/apt、非法输入拒绝、空 version 旧行为、VersionMatches、apt 解析、nvm 远端/静态回退） |
| `internal/api/install.go` | HTTP 处理器：`handleInstallTools`、`handleInstallVersions`、`handleInstallCheck`、`handleInstallRun`（NDJSON 流、`version?` 参数、每事件 `http.Flusher` flush、审计 `install`） |
| `components/panels/software/VersionDialog.tsx`、`version-utils.ts` | 前端版本选择面板（搜索、刷新、默认项、快速选项 chips、版本列表、自定义版本号、校验、已安装标记）与版本比较/格式化辅助 |
| `scripts/verify-install.mjs` | 真实 SSH 端到端验证脚本（12 项断言，原样保持兼容） |
| `scripts/verify-install-versions.mjs` | 版本选择 API 真实端到端验证脚本（22 项，自动起临时服务，端口 3188） |
| `scripts/verify-install-versions-ui.mjs` | 版本选择 Playwright UI 验证脚本（11 项 + 8 张截图，自动起临时服务，端口 3189） |
| `docs/screenshots/install-versions/*.png` | UI 截图与 `report.json` |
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

**版本字段（Worker V 新增，向后兼容）**：每个 `ToolPublicInfo` 额外包含
`versioned: true`（是否支持版本选择）、`versionKind: "npm"|"nvm"|"apt"`（同 method）、
`versionLabel`（`"npm 版本"` / `"Node 版本 (nvm)"` / `"apt 版本"`）、
`versionPlaceholder`（npm：`如 1.2.3、latest、next、^18`；nvm：`如 lts/*、lts/iron、22、20.11.1、node`；apt：`如指定 apt 源中可用版本（可留空=仓库最新）`）、
`defaultVersion`（npm：`"latest"`；nvm：`"lts/*"`；apt：`""`）。原有字段与顺序不变。

### `GET /api/install/versions?hostId=&toolId=&q=&refresh=1`
查询某工具在目标主机上可安装的版本列表。结果在服务端内存缓存 10 分钟（`cached: true`）；`refresh=1` 强制刷新（不回写旧缓存前先查远端）；不缓存软错误（主机未装 npm 等），下次打开会重试。
- 参数错误：缺 `hostId` → 400「缺少 hostId 参数」；主机不存在 → 404「主机不存在，请刷新主机列表后重试」；缺 `toolId` → 400「缺少 toolId 参数」；未知 `toolId` → 400「未知工具：不在允许安装的白名单中」；SSH 连接失败 → 502「连接主机失败：…」。
- `q` 可选：按版本号 / tag / codename 子串过滤（服务端过滤）。
- 返回 200（软错误也 200，字段形状固定）：

| 来源 | 查询方式 | 响应字段 |
| --- | --- | --- |
| npm（claude-code / codex / pnpm / yarn） | 目标主机执行 `npm view <pkg> versions dist-tags --json`（20s 超时） | `source:"npm"`, `latest`, `tags`（过滤 `latest-1`/`next-12` 这类批量噪声 tag）, `versions:[{version, tag?, isLatest?}]`（dist-tag 版本优先 + 最近 30 个稳定版 + 各主版本最新补丁，最多 200 条、去重、semver 倒序）。主机未装 npm：`versions:[]`, `error:"目标主机未安装 npm，请先安装 Node.js"`, `note` 提示可先装 Node 或输入自定义版本 |
| nvm（nodejs） | 控制台服务器 `net/http` 拉取 `https://nodejs.org/dist/index.json`（3s 超时，服务端缓存 10 分钟）；失败回退静态列表 | `source:"nvm"`, `latest`（最新稳定版）, `quickOptions:["lts/*", "lts/<最新4个LTS代号>", "<对应主版本>", "node"]`, `ltsNames:[{name:"lts/iron", major:20, label:"v20 (Iron LTS)"}]`（最多 6 条）, `versions:[{version, codename?, isLTS?, isLatestLts?}]`（最近 2 个 LTS 各最多 6 个补丁版 + 更早 LTS 各 2 个 + 最新 Current 5 个，总 ≤ 40）。回退时 `versions:[]`, `note:"无法连接 nodejs.org …"`, `ltsNames`/`quickOptions` 仍含 lts/*、lts/krypton、lts/jod、lts/iron、lts/hydrogen、22、20、18、node |
| apt（其余 8 个） | 目标主机执行 `apt-cache madison <pkg>` + `apt-cache policy <pkg>`（15s 超时，无需 sudo） | `source:"apt"`, `candidate`, `latest`(=candidate), `versions:[{version, repo?, isLatest?}]`（最多 30 条，合并同名版本的多个仓库来源）；无可用版本时 `versions:[]`, `note`；主机无 apt-cache 时 `error:"目标主机未安装 apt-cache，无法查询可用版本"` |

通用字段：`toolId, hostId, source, versions, total, cached?, fetchedAt, error?, note?`。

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
- 请求 `{ hostId, toolId, version? }`；`hostId` 缺失 400、不存在 404；`toolId` 不在白名单 → 400「未知工具：不在允许安装的白名单中」。
- `version` 可选：省略 / 空 / npm `latest` / nvm `lts/*` 时与旧行为完全一致。校验白名单 `^[A-Za-z0-9._+^~@/:-]{1,64}$`（另允许 nvm 的 `lts/*`），禁止空格、引号、分号、`$(`、反引号、`|&<>`、逗号、换行等；非法 → 400「版本号格式不合法：仅允许字母、数字与 . _ + ^ ~ @ / : -（不能包含空格、引号、分号等字符）」（过长 → 400「版本号过长：最长 64 个字符」），在写 NDJSON 头之前返回。通过校验的值仍经 `Quote()` 单引号包裹后拼入固定命令模板。
- 各方法行为（`versionSwitch` = 非默认的请求版本）：
  - **npm**：`npm install -g --no-audit --no-fund '<pkg>@<version>'`（无 sudo 回退 `~/.npm-global` 分支同样带版本号）；步骤标签「npm 全局安装 pkg@version」。
  - **nvm**：`nvm install '<spec>' && nvm alias default '<spec>' && nvm use '<spec>'`（spec 可为 `lts/jod` / `22` / `22.11.0` / `node` 等）；步骤标签「通过 nvm 安装 Node.js <spec>」。npm 工具的 `needsNode` 预装步骤仍为 `lts/*`。
  - **apt**：`apt-get install -y -qq --allow-downgrades … '<pkg>=<version>'`；步骤标签「apt-get 安装 pkg=version」。仅 apt 系支持指定版本；dnf/yum/apk/pacman 传具体版本 → 400/失败「当前系统使用 … 暂不支持指定版本安装；请留空版本使用默认安装。」apt 源无该版本时 apt-get 退出码非 0 → `done.ok=false`，中文错误「步骤「apt-get 安装 …」失败（退出码 100）：E: Version 'x' for 'jq' was not found…」，不进入 verify，不误报成功。
- 已安装工具 + `version` 语义：
  - 默认请求（version 省略/`latest`(npm)/`lts/*`(nvm)）或 apt 未指定版本：保持原「跳过下载直接校验」行为。
  - npm/nvm 指定具体版本且与当前已安装版本**匹配**（去前导 v；完全相等或边界前缀，如目标 `9.15` 匹配 `9.15.0`、目标 `24` 匹配 `v24.24.0`）：只做校验，日志「✔ 已安装目标版本 vX，无需重复安装」，不进入 install 阶段。
  - 指定具体版本且不匹配：真实执行安装命令切换版本，日志「切换版本：<工具> <旧版本> → <目标版本>」+ `status(install)`「切换版本：…」，完成后 verify 校验实际版本。
  - apt 指定版本：总会执行 `apt-get install --allow-downgrades pkg=version`（apt 的版本命令通常只报上游版本，如 `jq-1.6`，不能据此跳过），日志「安装指定版本：jq <version>（当前 jq-1.6）」。
- 响应 `Content-Type: application/x-ndjson; charset=utf-8`，`Cache-Control: no-store, no-transform`，`X-Accel-Buffering: no`；每写一行即 `Flush`。
- 事件（均含毫秒 `ts`）：
  - `{ type: "meta", toolId, toolName, target: "user@host:port", versionRequested, version?, ts }`（`versionRequested` 为请求原值或 `"default"`；`version` 仅在指定了非默认版本时出现）
  - `{ type: "status", phase, message, ts }`，`phase` ∈ `connect|check|prep|install|verify|done|error|cancel`
  - `{ type: "log", stream: "stdout"|"stderr"|"system", line, ts }`（指定非默认版本时较早输出 `目标版本：<工具> <版本>`）
  - `{ type: "done", ok, toolId, installed, version?, versionRequested, error?, cancelled?, durationMs, ts }`（最后一条事件；`done` 之前先发 `status(done|error|cancel)`，成功时再发一条 `log(system)`「✔ 安装成功：…」；`version` 为 verify 后的实际版本）
- 流式执行期间每个输出行都通过 `log` 事件发送；阶段变化通过 `status` 事件发送（`connect` → `check` → 安装步骤 `install`/`prep` → `verify` → `done`/`error`/`cancel`）。
- 已安装且版本可读：跳过安装步骤，依次 `status(check)`、日志「当前已安装：…」、`status(verify)` + 版本验证日志（`  claude → /path（version）`）、日志「✔ 已是最新可用状态，无需重复安装」、nvm 提示（若有）、`status(done)`、`log ✔ 安装成功`、`done(ok=true, installed=true, version)`。
- 客户端断开：`r.Context().Done()` → 当前远端步骤收到 `SIGTERM`，1.5s 后 `SIGKILL` 并关闭 session/channel，3.5s 强制结束；审计写入 `取消安装 <工具名>`（`meta.cancelled=true`）。
- 步骤超时：`SIGTERM` → 1.5s `SIGKILL` → 2.5s 强制结束，失败信息「步骤「…」执行超时（N 秒），已终止远端进程。」。
- 审计：`type="install"`，成功「安装 <工具名> 成功（版本 <version>）」、取消「取消安装 <工具名>」、失败「安装 <工具名> 失败：<error>」；`meta` 含 `toolId, ok, version?, durationMs, cancelled, versionRequested`（默认请求为 `"default"`）。

### 前端版本选择 UI（`components/panels/software/`）
- 每张工具卡片新增版本选择触发按钮 `version-select-<toolId>`（显示当前选择：`最新版` / `LTS 最新` / `仓库最新` 或具体版本），点击打开 `version-dialog-<toolId>` 面板：
  - 顶部默认选项 `version-option-<toolId>-default`（使用最新版 / LTS 最新）、可搜索列表 `version-search-input-<toolId>`、刷新按钮 `version-refresh-<toolId>`（`refresh=1`）。
  - Node.js：快速选项 chips `version-quick-<toolId>-<spec>`（`lts/*`、`lts/<codename>`、主版本、`node`）+ 具体版本列表。
  - 版本列表项 `version-option-<toolId>-<version>`：版本号 + latest / dist-tag / LTS 代号 / apt 仓库标签 + `当前已安装`（`version-current-<toolId>`）标记；点击即选中高亮（不立即关闭）。
  - 自定义版本输入 `version-custom-input-<toolId>`（与列表选择二选一；前端同规则校验，非法时红框 + `version-custom-error-<toolId>` 错误提示并禁用确定按钮）。
  - 底部 `version-cancel-<toolId>` / `version-confirm-<toolId>`（文案随选择变化，如「确定 · 选择 v9.15.0」）。
  - 加载中骨架 `version-loading-<toolId>`；查询失败 `version-error-<toolId>`；软错误/提示 `version-note-<toolId>`；空列表 `version-empty-<toolId>`。
- 卡片行为：选中版本后显示徽标 `version-badge-<toolId>`（`已选: v9.15.0`，带清除按钮 `version-clear-<toolId>` 一键恢复默认）；按钮 `tool-install-<toolId>` 文案随状态变化：未安装 + 具体版本 → `安装 vX.Y.Z`（别名 → `安装指定版本`）；已安装且所选版本不同 → `切换版本`；已安装且版本匹配/默认 → 保持 `校验安装`；未安装 + 默认 → 保持 `一键安装`。
- 日志面板标题显示工具名与目标版本（如 `pnpm · v9.15.0 · 安装日志`）；完成后自动重新检测，卡片显示新版本；若具体版本与 verify 实际版本不符，toast 描述与日志/状态栏出现 `install-version-mismatch` 提示。
- 每主机+工具上次选择持久化在 `localStorage["nebula:install-versions:v1"]`（仅前端便利，不同步服务器）。
- 保持既有 testid（`software-root`、`software-host-select`、`software-check-all`、`tool-card-<id>`、`tool-status-<id>`、`tool-install-<id>`、`install-log-panel`、`install-status-bar` 等）不变。

## 3. 安全说明
- 所有安装/检测/验证命令仅由静态白名单工具定义、平台检测枚举与**经白名单校验的 version** 拼装；`toolId` 只查 `toolMap`；`hostId` 只查 SQLite；shell 参数一律单引号转义（`Quote`）。`version` 长度 ≤ 64 且仅允许 `[A-Za-z0-9._+^~@/:-]`（`lts/*` 特例），在 API 入口与 `BuildInstallPlan` 双重校验，被拒绝的输入不会进入任何命令。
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

### Worker V 版本选择验证（2026-12-21）

```sh
go build ./... && go vet ./... && go test ./internal/... && npx tsc --noEmit && npm run build:web
node scripts/verify-install-versions.mjs      # 自动构建并启动临时服务（端口 3188）
node scripts/verify-install-versions-ui.mjs   # 自动构建并启动临时服务（端口 3189）+ Chromium
node scripts/verify-install.mjs               # 既有回归（需外部 BASE_URL，如 3197）
```

- `go test ./internal/installer`：新增 `version_test.go` 全部 PASS（npm `pnpm@9.15.0`、scoped `@anthropic-ai/claude-code@next`、`latest`/空 → 旧命令；nvm `lts/jod`/`22`/`22.11.0`/`node` → `nvm install/alias default/use '<spec>'`、`lts/*` → 旧片；apt `jq=version` + `--allow-downgrades`、非 apt 发行版拒绝；非法 version 拒绝；VersionMatches；apt madison/policy 解析；nvm 远端合成数据 + 不可达回退静态；q 过滤）。
- `scripts/verify-install-versions.mjs`：**22 PASS / 0 FAIL / 0 SKIP**（真实 127.0.0.1 SSH 主机 ubuntu + id_ed25519）：
  - tools 13 项新字段完整；versions：pnpm `latest=12.30.1` / 44 版本（latest+各主版本最新补丁+dist-tags）、claude-code 32 版本、缓存命中 `cached=true`（42ms）、`refresh=1` 取消缓存、`q=9.15` 过滤；nodejs `latest=26.15.1`、`ltsNames` lithium/krypton/jod/iron/hydrogen/gallium、`quickOptions` 10 项、35 个具体版本；jq `candidate=1.6-2.1ubuntu3.4` 2 版本；htop `candidate=3.0.5-7build2` 1 版本；参数错误 400/404 中文。
  - 注入校验：10 种非法 version（`1.0; rm -rf /`、空格、引号、`$(id)`、反引号、`|`、`&`、换行、65 字符等）全部 400 中文错误。
  - 兼容：省略 version（`versionRequested=default`）与 `version=latest` 对已安装 pnpm 走校验流，无 install 阶段。
  - 真实切换：`pnpm@9.15.0` → 日志含 `npm 全局安装 pnpm@9.15.0`、`pnpm → …（9.15.0）`，done ok=true version=9.15.0；再次 `pnpm@9.15.0` 走校验流「已安装目标版本 v9.15.0，无需重复安装」；恢复 `pnpm@12.30.1` 后本机 `pnpm -v` 一致。
  - nvm：`nodejs@24.24.0`（匹配）→ 校验流；`nodejs@22` 真实 `nvm install 22 && nvm alias default 22 && nvm use 22` → verify `node → …（v22.24.0）` / `npm → …`，随后恢复 nvm default=24 与当前 node v24.24.0。
  - apt：`jq@1.6-2.1ubuntu3.4` 真实 `apt-get install --allow-downgrades jq=1.6-2.1ubuntu3.4` 成功（verify `jq-1.6`，退出码 0）；`jq@9.9.9-not-exist` → done ok=false、installed=false、中文错误「步骤「apt-get 安装 jq=9.9.9-not-exist」失败（退出码 100）：E: Version '9.9.9-not-exist' for 'jq' was not found…」，无 verify/done 阶段。
  - 审计：`meta.versionRequested` 记录 `9.15.0` / `1.6-2.1ubuntu3.4` / `9.9.9-not-exist` / `default`。
- `scripts/verify-install-versions-ui.mjs`：**11 PASS / 0 FAIL**，8 张截图（`docs/screenshots/install-versions/`，每条用 Read 人工核对无溢出/重叠/截断/乱码），console error 0 / pageerror 0 / 失败请求 0：
  1. `01-software-cards-with-version-selector.png` — 13 张卡片，全部带版本选择器，检测后显示已安装版本
  2. `02-version-dialog-npm.png` — pnpm 面板：latest、当前已安装标记、44 个版本、搜索 `9.15` 过滤为 1 条
  3. `03-version-dialog-node.png` — Node.js 面板：10 个快速选项 chips（lts/*、lts/lithium、lts/krypton、lts/jod、lts/iron、26/24/22/20、node）+ 35 个版本 + LTS 代号标签
  4. `04-version-dialog-apt.png` — jq 面板：Candidate 1.6-2.1ubuntu3.4 + 2 个 apt 版本与仓库来源
  5. `05-version-selected-custom.png` — 自定义 `9.15.0`（非法输入被拦截并禁用确定）→ 卡片出现 `已选: v9.15.0` 徽标、按钮变「切换版本」
  6. `06-install-version-running.png` — 实时日志面板标题 `pnpm · v9.15.0 · 安装日志`、目标版本日志与安装中状态
  7. `07-install-version-done.png` — 安装成功 toast、日志 `npm install -g … 'pnpm@9.15.0'` 与 `pnpm → …（9.15.0）`、卡片版本更新为 9.15.0、按钮回到「校验安装」
  8. `08-mobile-version-dialog.png` — 390×844 版本面板 348×646 居中、无横向溢出、列表可纵向滚动
  - UI 流程结束后已通过真实 API 把本机 pnpm 恢复为 12.30.1（`pnpm -v` 校验）。
- 既有回归 `node scripts/verify-install.mjs`：**12 PASS / 0 FAIL / 1 SKIP**（未改动脚本；SKIP 为 13 工具全部已安装时 install 阶段取消的既有路径 B；新增的 `done.versionRequested` / 审计 `meta.versionRequested` 字段不影响原断言）。
- `npx tsc --noEmit`：本次改动文件 0 错误（工作区中 `components/common/ContextMenu.tsx` 存在其他 worker 的未提交文件，其 3 个既有类型错误不在本任务范围）；`npm run build:web` 成功。

已知限制：
- apt 源的可用版本取决于目标主机已配置的 apt 仓库与 `apt-get update` 状态（Ubuntu jammy 上 jq 仅 2 个版本、htop 1 个）；指定旧版本需源中仍有该版本，否则 apt-get 失败并原样返回中文错误。
- 控制台服务器无法访问 `nodejs.org` 时，Node.js 版本列表回退为静态推荐（`lts/*`、`lts/krypton`、`lts/jod`、`lts/iron`、`lts/hydrogen`、22/20/18、`node`），仍可安装；npm 版本查询依赖目标主机上的 `npm` 与 npm registry 可达。
- apt 版本号与工具版本命令输出可能不同（如 `jq` 的 `jq --version` 为 `jq-1.6` 而 apt 包版本为 `1.6-2.1ubuntu3.4`），因此 apt 指定版本总是真实执行 apt-get，且在卡片/面板中按包版本展示。
- 前端记住的"已选版本"仅保存在浏览器 localStorage，不跨设备同步；安装完成后不会自动清除已选版本（匹配当前版本时按钮显示「校验安装」，可一键点 × 清除）。

## 5. 备注
- `stub_install.go` 已删除；`server.go` 中路由注册保持原样。
- `internal/installer` 保持独立包以便其他 handler（如批量执行）复用 `ExecStreaming`；若只需仓库内复用也可迁回 `internal/api`。
- 取消时前端断开连接，服务端仍写审计（`emitAudit` 对等）；`done(cancelled=true)` 事件在常规网络栈下可能因连接已断而无法到达客户端，前端 `install-stream.ts` 在 Abort 时本地返回 `{ok:false, cancelled:true}`，与旧 Node 实现一致。
- `scripts/verify-install.mjs` 取消用例（Worker H 反馈修复）：优先选取 check 中确实 missing 的工具在 `install`/`prep` 阶段 abort（覆盖 SIGTERM→SIGKILL）；若 13 个工具全部已安装，则记录一条 `SKIP`（原因：无 missing 工具无法进入 install 阶段），并对 `nodejs` 的校验流在 `connect` 阶段立即 abort，断言服务端取消审计（`cancelled=true`）与无遗留进程。遗留进程检测按 `/proc/<pid>/comm` 过滤掉调用脚本自身的 `bash -c`/shell-snapshot 包装进程，避免误报。
