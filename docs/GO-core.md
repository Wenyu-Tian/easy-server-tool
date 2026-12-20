# 核心层验证：单元测试 + 端到端 + 总集成（Go）

> 本文档记录核心层（`internal/crypto`、`internal/store`、`internal/api` 核心处理器、`internal/config`）的单元测试、端到端验证脚本 `scripts/verify-core.mjs`、总集成入口 `scripts/verify-all.mjs` 的覆盖范围、结果与发现并修复的问题。

## 1. 文件清单（本模块所有权）

| 文件 | 说明 |
| --- | --- |
| `internal/crypto/crypto_test.go` | AES-256-GCM 加解密单元测试（含 Node 兼容格式固定向量） |
| `internal/store/store_test.go` | SQLite 持久层单元测试（WAL、hosts / snippets / audit / sessions / settings / meta / kv） |
| `internal/api/core_http_test.go` | `httptest` 核心 HTTP 测试（health / SPA / hosts / snippets / audit / sessions / dashboard）+ `parseRemoteStats` |
| `scripts/verify-core.mjs` | 核心 API 端到端验证（构建 → 启动 `/tmp/nebula-core` → 全部核心接口 + SQLite 直读 + 重启持久化） |
| `scripts/verify-all.mjs` | 总集成验证入口：依次运行 core / terminal / files / install / forward / batch / storage / desktop / web，汇总 PASS/FAIL |
| `docs/GO-core.md` | 本文档 |
| `README.md` | 重写为 Go 版（保留桌面/打包章节链接与说明，替换旧 Node/Next 描述） |

对核心生产代码的最小修复（均在下方 §4 列出）：`internal/crypto/crypto.go`、`internal/store/store.go`、`internal/store/snippets.go`、`internal/store/audit.go`、`internal/api/handlers_core.go`、`internal/api/dashboard.go`、`internal/api/server.go`。

## 2. 单元测试（`go test ./internal/...`）

运行：`go test ./internal/... -count=1`；环境：Go 1.27.5 linux/amd64，本机 sshd（`ubuntu@127.0.0.1:22` + `~/.ssh/id_ed25519`）可用。

**结果：37 个顶层测试（+ 33 个子测试）全部 PASS**：

| 包 | 顶层测试数 | 覆盖点 |
| --- | --- | --- |
| `internal/crypto` | 11 | 加解密往返（ASCII / 中文 / emoji / 长文本 / 空白 / 近似密文 JSON）；随机 IV 不复用；空串与明文透传；已加密不二次加密；`IsEncrypted`；**Node 兼容格式**固定向量（hex 密钥、base64 密钥及其 hex 等价、任意字符串 SHA-256 派生密钥，向量由 Node 24 `crypto.createCipheriv("aes-256-gcm")` 生成）；错误密钥报错；损坏/畸形密文报错（含非法 IV/tag 长度不 panic）；`parseKey` 各格式；自动生成密钥写回回调并可跨「重启」解密；环境变量密钥仅在 meta 为空时持久化一次 |
| `internal/store` | 14 | 临时目录打开（`nebula.db`、`journal_mode=wal`、`foreign_keys=1`、13 张表齐备、目录无 JSON）；关闭重开数据仍在且无环境变量密钥仍可解密；hosts 校验（14 种坏输入）+ CRUD；**密文落库 `enc:v1:` 且不含明文**；public JSON/结构体无密钥字段；`GetHostCredentials` 解密；`keepSecret` 保留密文；轮换密码生成新密文；password ↔ privateKey 切换（缺凭据报错、清理旧字段、passphrase 处理）；`UpdateHostStatus`；排序与删除；`NormalizeTags`（数组/逗号/中文逗号/分号/换行/`#` 前缀/大小写去重/截断/上限 10）；snippets CRUD + 校验 + 选项；audit 写入规范化（类型小写、消息 600、主机名 120、meta 4KB 上限、时间戳数字/字符串、默认文案）+ 筛选（hostId / 多类型 / 关键字含 meta）+ 分页 + counts/totalAll + 清空 + **裁剪到 2000 条**；`RecentAudit`；sessions upsert 合并（非零字段覆盖）+ 排序 + limit + 日志读写/截断标记/删除；settings（含 `SESSION_RECORDING=false` 默认值）；meta 与 kv；`NewID` 唯一性 |
| `internal/api` | 12 | `httptest.NewServer(srv.Handler())`：`/api/health`（字段 + 安全响应头 + no-store）；未知 `/api/*` JSON 404；SPA fallback / 静态资源缓存 / 非 GET 405；hosts 完整 CRUD（校验 `errors` 数组、keepSecret、PUT 轮换、删除 404、审计事件）；hosts test（缺失 404、离线端口快速失败 + `lastStatus=offline` + 审计 `error`、错误密码认证失败、**127.0.0.1 真实 SSH 成功**：online + latencyMs + serverInfo + 审计 `test` meta）；snippets CRUD + tags 规范化 + **seed 10 条 + 二次幂等** + 审计；audit HTTP 校验/筛选/分页/清空；sessions 列表/limit/日志 JSON/`?download=1` 头与内容/删除/404；dashboard overview（全部 system 字段、cpuCount/mem/disk > 0、按组聚合排序、recent 顺序与 `RecentAudit` 一致、数组不为 null）；host-stats 参数校验 + 缺失主机 + 真实 SSH `ok:true` 且 memTotalMb>0/loadAvg/disk；`parseRemoteStats`（标准 / 旧版 free / 含空格文件系统名 / 空输入） |

> 真实 SSH 测试在 `127.0.0.1:22` 或 `~/.ssh/id_ed25519` 不可用时会 `t.Skip` 并在输出中注明，不会伪造通过。

## 3. 端到端验证 `scripts/verify-core.mjs`

```bash
node scripts/verify-core.mjs                # 自动 go build -o /tmp/nebula-core，启动 PORT=3191，跑完清理
node scripts/verify-core.mjs --no-build     # 复用 /tmp/nebula-core
node scripts/verify-core.mjs --keep-data    # 保留 /tmp/nebula-core-data 与日志
```

脚本以独立 cwd（`/tmp/nebula-core-cwd`）启动二进制，避免仓库根目录 `.env.local` 中的密钥/配置影响验证；随机生成 `CONSOLE_ENCRYPTION_KEY` 验证环境变量路径，随后重启时**不传该环境变量**验证 SQLite `meta.encryption_key` 路径。使用 Node 24 内置 `node:sqlite` 的 `DatabaseSync` 直接检查数据库文件。

**最近一次运行结果（Go 1.27.5，本机 sshd 可用）：27 项全部 PASS**

| # | 步骤 | 断言要点 |
| --- | --- | --- |
| 0 | 构建与启动 | `go build -o /tmp/nebula-core ./cmd/nebula` 成功（约 25 MB）；`/api/health` 就绪 |
| 1 | health / 响应头 / SPA | `ok:true`、`godVersion` 以 `go` 开头、`version`、`uptimeSec>=0`、`dbPath=<DATA_DIR>/nebula.db`、`dataDir`；`nosniff` / `Referrer-Policy: same-origin` / `X-Frame-Options: SAMEORIGIN` / `no-store`；`GET /` 返回 200 `text/html`（含 `NEBULA Console` 与 `#root`）；未知前端路径回退 `index.html`；未知 `/api/*` 返回 404 JSON |
| 2 | 主机 CRUD | 非法输入 400 中文错误 + `errors` 数组（名称、端口、缺密码、空体、坏 JSON）；创建 127.0.0.1 私钥主机（`ubuntu` + `~/.ssh/id_ed25519`）、密码主机、离线端口主机（`:1`）；响应/列表/详情不含明文或密文，`hasKey`/`hasPassword` 正确；`PATCH` 改名/分组 + `keepSecret` 密文逐字节不变；`PUT` 轮换密码生成新密文且不含明文；`POST /api/hosts/{id}/test` 成功 → `ok:true` + `latencyMs` + `serverInfo` + `lastStatus=online` + 审计 `test`（meta.ok/latencyMs）；离线主机 → `ok:false` + `offline` + 审计 `error`（meta.ok=false）；缺失主机 404 |
| 3 | SQLite 直读 | `journal_mode=wal`；`hosts` 表 3 行，`password`/`private_key` 以 `enc:v1:` 开头且与更新后密文一致、无明文列；`meta.encryption_key` 与环境变量密钥一致；扫描数据目录所有文件原始字节不含私钥/密码明文；**目录仅含 `nebula.db`、`nebula.db-wal`、`nebula.db-shm`，无任何 JSON 文件** |
| 4 | 快捷命令 | 创建 + tags 规范化（`["ops"," ops ","#verify","OPS"]` → `["ops","verify"]`）+ `appendEnter:false`/`actionMode:"copy"` 持久化；校验 400；列表/详情/缺失 404；`PATCH`（字符串 tags `甲，乙;甲` → `["甲","乙"]`）；删除 + 重复删除 404；`POST /api/snippets/seed` 首次 `added=10`、二次 `added=0, skipped=10`，10 条预设命令齐全且无重复 |
| 5 | 审计 | `POST /api/audit` 必填校验 400；写入 7 条；`hostId` 筛选时 `counts`/`totalAll` 限定该主机；`type=system,file-upload` 多选；`q` 关键字（消息 / meta，大小写不敏感）；组合筛选；`type=all`/`hostId=all` 不过滤；分页 2+2+1 且 `hasMore` 正确、最新在前、越界页为空；默认 limit 50、上限 200；`DELETE ?hostId=` 按主机清空不误删其他主机；`DELETE` 全部清空后 `events=[]`、`counts={}` |
| 6 | 仪表盘 | overview：`generatedAt`；`system` 全部 24 个字段且 `cpuCount>0`、`memTotal>0`、`diskTotal>0`、`cpuUsagePercent`/`memPercent`/`diskPercent` ∈ [0,100]、`loadAvg` 长度 3、`nodeVersion` 为 `Go go1.27.x`；`hosts` 统计 3 台（1 在线 / 1 离线 / 1 未知）、`byGroup` 按数量倒序（验证 2 台、验证组 1 台含 1 在线）；`sessions.activeList`/`recent` 为数组；`snippets.total=10`；`audit.recent` 为数组且不泄露密钥；host-stats：127.0.0.1 返回 `ok:true`、`memTotalMb>0`、`memUsedMb<=memTotalMb`、`memPercent`、`loadAvg[3]`、`uptimeText`、`diskTotal`/`diskPercent`、`latencyMs`、`raw<=1200`；缺失主机 `ok:false, stats:null`；缺 `hostId` 400 |
| 7 | 会话与重启 | `GET /api/sessions` 空时为 `sessions:[] active:[]`，缺失日志/删除 404；停服后直接向 SQLite 插入 2 条会话摘要 + 1 条录制日志，**不带 `CONSOLE_ENCRYPTION_KEY` 重启**：列表按 `startedAt` 倒序、字段合并正确、`/log` 返回输出、`?download=1` 返回 `text/plain` + `attachment; filename="session-<id>.log"` + 中文头；删除 200、重复删除 404、日志随之删除；重启后主机 3 台、snippets 10 条、私钥仍可解密且 SSH test 成功、审计事件仍在 |
| 8 | 清理 | 删除 3 台主机 + 重复删除 404 + 审计含删除记录；数据目录仅 `nebula.db*` 且无明文；服务日志无 `panic:` / `DATA RACE`；清理临时数据目录与进程 |

## 4. 发现并修复的 core 问题

| 文件 | 问题 | 修复 |
| --- | --- | --- |
| `internal/crypto/crypto.go` | **`DecryptSecret` 对畸形密文 panic**：`base64` 解码得到的 IV 长度不是 12 字节（或 tag 不是 16 字节）时 `gcm.Open` 直接 panic，无法被 `hosts`/存储层 graceful 处理；被 `internal/crypto` 单测捕获 | 校验 `len(iv)==12`（否则「密文格式无效」）与 `len(tag)==16`（否则「解密失败：密钥不匹配或密文已损坏」） |
| `internal/crypto/crypto.go` | 环境变量提供的 `CONSOLE_ENCRYPTION_KEY` 未写入 SQLite `meta`（旧 Node 版会写入）；若首次启动用随机环境变量后重启不传该变量，已保存凭据将无法解密 | `getKey()` 在 env 有值且 `meta.encryption_key` 为空时调用 `keyDst` 持久化（不覆盖已有 meta 值）；与 Node 行为一致 |
| `internal/crypto/crypto.go` | `parseKey` 只接受带填充的标准 base64，无填充的 32 字节 base64 密钥会被错误地按 SHA-256 派生 | 增加 `base64.RawStdEncoding` 回落 |
| `internal/store/store.go` | `Open` 不重置已缓存的加密主密钥：同一进程内重新打开不同数据库（测试、桌面端切换数据目录）会沿用旧密钥 | `Open` 在 `crypto.Configure` 前调用 `crypto.Reset()` |
| `internal/store/snippets.go` | `GetSettings` 硬编码 `recordingEnabled: true`，未尊重 `SESSION_RECORDING=false`（旧 Node 默认值来自环境变量） | 默认值改为 `os.Getenv("SESSION_RECORDING") != "false"` |
| `internal/store/snippets.go` | `CreateSnippet` / `UpdateSnippet` 缺少旧 Node 的 `command ≤ 8000 字符` 校验（前端有 `maxLength=8000`） | 增加 8000 字符校验并返回中文 400 错误 |
| `internal/store/snippets.go` | `NormalizeTags` 字符串输入只按 `,` / `，` 切分（旧 Node 与前端 `parseTags` 还支持 `;` `；` 换行），且去重大小写敏感（旧 Node 不区分大小写） | 扩展分隔符并改为小写键去重 |
| `internal/store/audit.go` | `AppendAudit` 未把 `type` 转小写/截断 32 字符（旧 Node `type` 小写化并截断 32），导致 `TYPE=x,error` 大小写混合存储后 counts 出现两个键；空消息默认 `(空)` 与旧版 `（无描述）` 不一致 | `type` 小写化并截断 32；空消息改为 `（无描述）` |
| `internal/api/handlers_core.go` | `POST /api/snippets/seed` 未写入审计（旧 Node 会记 `snippet` 审计 `加载了 N 条示例快捷命令`），且去重比较区分大小写 | 增加审计（`meta.action=seed, added, skipped`）并统一大小写不敏感比较 |
| `internal/api/handlers_core.go` | `DELETE /api/sessions/{id}` 对不存在的会话也返回 200（旧 Node 返回 404）；`?download=1` 只输出裸内容，缺少旧版的日志头（主机/起止时间/关闭原因）与 `session-<id>.log` 文件名 | 不存在且无活动会话时返回 404；下载补全中文头、`session-<id>.log` 文件名与 `Cache-Control: no-store` |
| `internal/api/dashboard.go` | `parseRemoteStats` 缺少 `uptimeSec` 解析；`memUsedMb` 在存在 `available` 列时未按 `total - available` 口径（与旧 Node / 前端展示不一致）；`df` 行对含空格的文件系统名（列数 >6）解析错位 | 补全 `uptimeSec`；`memUsedMb = total - available`（无 available 列时回落 used）；df 取末 6 列并校验 `%` 格式 |
| `internal/api/dashboard.go` | 首次调用 `systemMetrics` 时 CPU 使用率恒为 0（没有前后两次采样差值；旧 Node 采样 150ms） | 无历史采样时短暂间隔后二次读取 `/proc/stat` 得到有效初始百分比 |
| `internal/api/dashboard.go` | overview `hosts.byGroup` 顺序依赖 hosts 遍历顺序，未按数量倒序（旧 Node 按 `count desc, group asc` 排序） | 增加稳定排序 |
| `internal/api/dashboard.go` | `handleHostStats` 当 dial 失败时未返回 `latencyMs`（旧 Node 恒带） | dial 失败分支也返回 `latencyMs` |
| `internal/api/server.go` | 缺少旧版 `X-Frame-Options: SAMEORIGIN` 安全响应头 | 在 `Handler()` 中间件补上 |

> 说明：`nodeVersion` 字段保持 `"Go " + runtime.Version()`（前端 Dashboard 用 `/^go\b/i` 判断显示「Go 运行时」并展示该字符串；`/api/health` 的 `godVersion` 为纯 `go1.27.x`，两者各自与前端/旧契约一致）。

## 5. 总集成验证 `scripts/verify-all.mjs`

```bash
node scripts/verify-all.mjs                    # 运行全部存在的脚本并汇总
node scripts/verify-all.mjs --only=core,files  # 只运行指定模块
node scripts/verify-all.mjs --quiet            # 仅输出模块摘要与汇总
node scripts/verify-all.mjs --no-build         # 复用 /tmp/nebula-all
```

行为：开头构建一次 `/tmp/nebula-all`；每个模块使用独立端口与独立 `DATA_DIR`（`/tmp/nebula-all-<key>-data`，独立 cwd 避免仓库 `.env.local` 干扰）；`files` / `install` / `web` 三个需要外部服务的脚本由 `verify-all` 启动并清理独立 Go 服务（`BASE_URL`）；`forward` 传入共享二进制与独立目录；`core` / `terminal` / `batch` / `storage` / `desktop` 自带构建与启停。缺失脚本标记 SKIP；按行统计 `PASS` / `FAIL` 并以子进程退出码为准；超时强制终止（SIGTERM → 5s 后 SIGKILL）记 FAIL；结果写入 `/tmp/nebula-verify-all-report.json`。

**最近一次全量运行（Go 1.27.5，9 个模块脚本全部存在）：8 PASS / 1 FAIL / 0 SKIP（耗时约 94s）**

| 模块 | 脚本 | 结果 | 行统计 / 摘要 |
| --- | --- | --- | --- |
| core | `scripts/verify-core.mjs` | **PASS** | 28 PASS / 0 FAIL（27 项 + 构建项） |
| terminal | `scripts/verify-terminal.mjs` | **PASS** | 42 PASS / 0 FAIL（42/42 通过） |
| files | `scripts/verify-files.mjs` | **PASS** | 33 PASS / 0 FAIL（`verify-all` 启动独立服务 :3198） |
| install | `scripts/verify-install.mjs` | **FAIL** | 11 PASS / 1 FAIL（见下） |
| forward | `scripts/verify-forward.mjs` | **PASS** | 30 PASS / 0 FAIL / 1 skipped |
| batch | `scripts/verify-batch.mjs` | **PASS** | 36 PASS / 0 FAIL |
| storage | `scripts/verify-storage.mjs` | **PASS** | 61 PASS / 0 FAIL |
| desktop | `scripts/verify-desktop.mjs` | **PASS** | 27 PASS / 0 FAIL |
| web | `scripts/verify-web.mjs` | **PASS** | 22 PASS / 0 FAIL（`verify-all` 启动独立服务 :3193） |

**install 模块唯一失败项**（属 Worker I 验证脚本与环境假设，非核心/后端缺陷）：

```
FAIL  POST /api/install/run 取消安装（慢工具 AbortController + 无遗留进程）
      — 未进入安装阶段即结束（tool=nodejs, 事件=meta:,status:connect,…,status:check,…,status:verify,…,status:done,log:,done:）
```

原因：本机 `docker`、`node`/npm、`yarn`、`pnpm`、`claude-code`、`codex` 均已安装，`verify-install.mjs` 的慢工具候选 `["docker","nodejs","yarn","pnpm","claude-code","codex"]` 中没有 `!installed` 项（`nodejs` 工具检测的是 `node` 二进制），脚本回退到对 `nodejs` 走「校验安装」流并断言必须出现 `prep`/`install` 阶段，而校验流按设计在 `verify` 后直接 `done`，因此断言失败。其余 11 项（工具清单、检测、NDJSON 流、校验安装、真实安装（全部已装故跳过）、审计、清理）均 PASS。该测试在缺少任一候选工具的环境下会进入真实安装流程并通过；在全部已装环境下脚本需要调整（不在本模块所有权内，已记录供协调者/Worker I 处理）。

### 已知环境依赖

- `verify-core.mjs` / `verify-terminal.mjs` / `verify-batch.mjs` / `verify-forward.mjs` / `verify-storage.mjs` / `verify-files.mjs` / `verify-install.mjs` 的真实 SSH 用例依赖本机 sshd（`127.0.0.1:22`，`ubuntu` + `~/.ssh/id_ed25519` 免密登录）。
- `verify-storage.mjs` 依赖 `/tmp/nebula-s3rver-tool/node_modules/s3rver`。
- `verify-web.mjs` 依赖 Playwright Chromium（`~/.cache/ms-playwright/chromium-1187`）与已构建的前端（`npm run build:web`）。
- `verify-desktop.mjs` 依赖 `go` 交叉编译工具链、`dpkg-deb`、`tar`、`unzip`、`file`（webview 部分可选 `xvfb-run` + WebKitGTK 开发库）。

## 6. 复现命令

```bash
# 单元测试（全部）
go test ./internal/... -count=1

# 核心端到端
node scripts/verify-core.mjs

# 总集成（全部模块）
node scripts/verify-all.mjs

# 仅核心 + 前端联调
node scripts/verify-all.mjs --only=core,web
```
