# NEBULA Console CI 说明

仓库包含两个 GitHub Actions 工作流：

| 工作流 | 文件 | 触发 | 作用 |
| --- | --- | --- | --- |
| **CI** | `.github/workflows/ci.yml` | `push`（`main` 及所有分支）、`pull_request`、`workflow_dispatch` | Go 质量门禁、前端构建、端到端集成验证（`verify-all.mjs`） |
| **desktop-release** | `.github/workflows/desktop-release.yml` | `push` tags `v*` / `main`、`pull_request`、`workflow_dispatch` | Linux `.deb` + `.tar.gz`、Windows Inno Setup `.exe` + zip、macOS `.app` + `.dmg` 三平台打包；tag 时创建 GitHub Release |

**不需要任何仓库 Secrets**（`GITHUB_TOKEN` 由 Actions 自动提供，仅 `desktop-release` 的 Release 步骤使用 `contents: write`）。

---

## 1. CI 工作流（`ci.yml`）

```
push / pull_request / workflow_dispatch
        │
        ├── job go   (ubuntu-latest)   gofmt -l · go vet ./... · go build ./... · go test ./... -race -count=1
        │
        └── job web  (ubuntu-latest)   npm ci · npx tsc --noEmit · npm run build:web (+ sync) → 上传 webui-dist artifact
                    │
                    ▼
            job integration (ubuntu-latest, needs [go, web])
              ├─ 安装 nginx / tmux / jq / s3rver（/tmp/nebula-s3rver-tool）
              ├─ 配置本地 sshd + ubuntu 用户 + ~/.ssh/id_ed25519 公钥登录（免密 sudo）
              ├─ 安装 Playwright Chromium（~/.cache/ms-playwright/chromium-1187）
              ├─ 下载 webui-dist artifact → dist/web → sync-webui.mjs / sync-desktop-web.mjs
              ├─ go build -o /tmp/nebula-all ./cmd/nebula
              ├─ 核心套件（阻塞）: verify-all.mjs --no-build --only=core,terminal,files,settings,batch,forward,web
              ├─ 扩展套件（continue-on-error）: verify-all.mjs --no-build --skip=core,terminal,files,settings,batch,forward,web
              └─ 上传 verify-reports（/tmp/*report*.json + docs/screenshots/**/report*.json）与 ui-screenshots（PNG）
```

### 1.1 `go` job

- `actions/setup-go@v5`，`go-version-file: go.mod`（当前 `go 1.27`），启用模块缓存。
- `gofmt -l cmd internal`：若有未格式化文件则列出并失败（本地修复：`make fmt` 或 `gofmt -w`）。
- `go vet ./...`、`go build ./...`。
- `go test ./... -race -count=1 -timeout 15m`：SQLite 使用纯 Go 驱动 `modernc.org/sqlite`，`-race` 依赖 runner 预装的 gcc；依赖本机 sshd / `~/.ssh/id_ed25519` 的测试在不可用时自动 `t.Skip`。

### 1.2 `web` job

- Node 24 + npm 缓存；`npm ci --no-audit --no-fund`。
  > 注意：`package-lock.json` 已与本仓库 `package.json` 同步（补充了 `@tailwindcss/oxide-*` / `lightningcss-*` 平台可选依赖条目），`npm ci` 在干净环境可用。
- `npx tsc --noEmit`（`tsconfig.json` 排除 `scripts/`、`cmd/`、`internal/`）。
- `npm run build:web`（`vite build && node scripts/sync-webui.mjs`）并 `node scripts/sync-desktop-web.mjs`，校验 `dist/web/index.html`、`cmd/nebula/webui_dist/index.html`、`cmd/nebula-desktop/webui_dist/index.html` 存在。
- 上传 artifact `webui-dist`（`dist/web` + 两个内嵌目录，保留 3 天）。

### 1.3 `integration` job

依赖 `go` 与 `web` 均通过。

环境准备：

- `nginx`、`tmux`、`jq`、`openssh-client`（apt）；`s3rver@3.7.1` 安装到 `/tmp/nebula-s3rver-tool`（`scripts/verify-storage.mjs` 与 UI 脚本硬编码该路径）。
- **sshd**：集成脚本全部假定存在可通过 `~/.ssh/id_ed25519` 免密登录的 `ubuntu@127.0.0.1:22`（与开发机一致）。GitHub runner 默认用户是 `runner`，因此步骤会：
  1. 创建 `ubuntu` 用户（`/bin/bash`）并授予免密 sudo（`/etc/sudoers.d/90-nebula-ci`）；软件中心 `verify-install.mjs` 与 Nginx 面板脚本需要免密 `sudo -n`；
  2. 生成 `~/.ssh/id_ed25519` 并把公钥写入 `/home/ubuntu/.ssh/authorized_keys`；
  3. 启动 `ssh`/`sshd` 服务并循环验证 `ssh -i ~/.ssh/id_ed25519 ubuntu@127.0.0.1 true`。
- **Playwright Chromium**：`./node_modules/.bin/playwright-core install chromium`（锁定 `playwright-core@1.55.0` → Chromium 140 / revision `1187`，安装到 `~/.cache/ms-playwright/chromium-1187/chrome-linux/chrome`，与各 UI 脚本 `findChromium()` 的查找路径一致）；`playwright-core install-deps chromium` 安装系统库（若失败回退安装 `fonts-noto-cjk`）。不新增 npm 依赖。
- 下载 `webui-dist` artifact 并在工作区还原 `dist/web` 与内嵌目录；`go build -o /tmp/nebula-all ./cmd/nebula`。

运行验证：

- 所有子脚本通过 `scripts/verify-all.mjs --no-build` 调度：自动发现 `scripts/verify-*.mjs`（无需在 CI 里列举脚本名），`--no-build` 复用已构建的 `/tmp/nebula-all` 与 `dist/web`，子进程统一注入 `NEBULA_AUTH_DISABLED=1` 与 `NEBULA_WEB_DIR=dist/web`。
- **核心套件（阻塞）**：`--only=core,terminal,files,settings,batch,forward,web`。
  这些脚本仅依赖本机 SSH、Go 二进制与 Chromium，不访问公网（`forward` 使用共享二进制与独立端口 3196；`files`/`web` 由 verify-all 启动独立服务）。
- **扩展套件（非阻塞，`continue-on-error: true`）**：其余全部自动发现的脚本：
  - `storage`：需要 `/tmp/nebula-s3rver-tool`（已安装）；
  - `install` / `install-versions`：真实 apt / npm / nvm 安装/切换，依赖 `registry.npmjs.org`、`nodejs.org` 等外网源，可能较慢或受网络限制；
  - `plugins` / `nginx`：插件系统与内置 nginx 面板（真实安装 nginx 并重启服务，需要 sudo）；
  - `auth` / `security` / `stability` / `ux` 及各 `*-ui`：由并行分支合并后自动纳入发现列表（无需改动 workflow）；UI 套件需要 Chromium；
  - `desktop`：三平台交叉编译 + 打包校验（约数分钟）。
  扩展套件失败不会让 CI 失败，但结果仍写入 `verify-reports` artifact 供排查。
- 超时：核心步骤 `timeout-minutes: 30`，扩展步骤 `timeout-minutes: 45`，job 总超时 60 分钟。
- Artifacts：`verify-reports`（`/tmp/nebula-verify-all-report.json`、`/tmp/*report*.json`、`docs/screenshots/**/report*.json`）与 `ui-screenshots`（`docs/screenshots/**/*.png`），`if: always()`，保留 7 天。

### 1.4 已知限制与处理方式

| 项 | 说明 | 处理 |
| --- | --- | --- |
| 外部网络依赖 | `verify-install*` 访问 npm registry / nodejs.org（nvm）；部分 `verify-*` 使用 apt 源；s3rver 需要 npm 安装 | 放进扩展套件（`continue-on-error`）；本地/内网 CI 可预装 s3rver 并缓存 npm |
| 真实 apt 安装修改 runner | `verify-install.mjs` / `verify-nginx.mjs` 会通过 `sudo -n apt-get install` 安装工具；`verify-nginx.mjs` 保留已安装的 nginx | 仅在一次性 runner 上运行；本地执行前留意 |
| 端口/进程 | 脚本各自使用独立端口（3185–3189、3191–3199、3317–3326、4568、18081–18091），verify-all 顺序执行并在结束时清理服务与临时数据 | 不并行运行多个验证脚本；如有残留用 `ss -ltnp` 排查 |
| Playwright 浏览器版本 | UI 脚本 `findChromium()` 只认 revision `1187` 或系统 `/usr/bin/chromium-browser`、`/usr/bin/chromium`、`/usr/bin/google-chrome` | `ci.yml` 用锁定的 `playwright-core@1.55.0` 安装 `chromium-1187`；如升级 `playwright-core` 需同步更新脚本查找列表或 CI 安装的 revision |
| 鉴权默认开启（合并后） | 并行分支 W1 合并后服务默认要求登录；旧回归脚本靠 `NEBULA_AUTH_DISABLED=1` 兼容 | `verify-all.mjs` 已为所有子进程注入 `NEBULA_AUTH_DISABLED=1`；`verify-auth*.mjs` 自行删除该变量以测试鉴权 |
| 插件/nginx 基线 | 当前基线 `d5c2949` 包含 `internal/nginx/**` 与前端 `components/panels/nginx/**`，但插件系统 `internal/plugins/**` 尚未合并（主分支合并中） | 合并后 `verify-plugins*.mjs` 与 `/api/plugins` 路由自动生效并被自动发现；合并前 `verify-nginx.mjs` 在基线编译（临时补 `internal/plugins/builtin`）下会因缺插件路由 FAIL |
| Windows/macOS 安装包 | `ci.yml` 不构建桌面安装包；由 `desktop-release.yml` 在原生 runner 上实测 | 修改打包脚本后检查 `desktop-release` 的 `pull_request` 运行 |
| Go 版本 | `go.mod` 为 `go 1.27`；setup-go 直接读取 `go.mod` | 若镜像源尚未提供 1.27，可由 Actions 自动下载对应工具链（`GOTOOLCHAIN=auto` 默认） |

---

## 2. `desktop-release.yml` 检查与更新

已核对原有三平台发布工作流：

- `web` job：Node 版本由 `22` 更新为 **`24`**（与 `package.json`/CI 的 Node 24 一致），执行 `npm ci` → `npm run build:web` → `sync-desktop-web.mjs` → 校验两个内嵌目录 → 上传 `webui_dist` artifact。
- `linux` / `windows` / `macos` job：Go 版本由硬编码 `"1.24"`（低于 `go.mod` 的 `go 1.27`，会导致构建失败）更新为 **`go-version-file: go.mod`**，与本地/CI 使用的 1.27 工具链保持一致；其余步骤（三平台交叉编译、Linux deb/tar.gz、Windows Inno Setup + 便携 zip、macOS `.app` + `.dmg`、tag `v*` 时 `softprops/action-gh-release` 创建 Release）保持不变。
- `permissions: contents: write` 仅用于 tag Release；`pull_request` 场景不会写入仓库。

---

## 3. 本地复现 CI

```bash
# 依赖：Go 1.27、Node 24、npm；可选 nginx / tmux / jq / sshd（本地 sshd + ubuntu + ~/.ssh/id_ed25519）

# 1) Go 质量门禁
gofmt -l cmd internal            # 应无输出
go vet ./...
go build ./...
go test ./... -race -count=1 -timeout 15m

# 2) 前端
npm ci --no-audit --no-fund
npx tsc --noEmit
npm run build:web
node scripts/sync-desktop-web.mjs

# 3) 集成验证（等价于 CI 的核心套件）
go build -o /tmp/nebula-all ./cmd/nebula
node scripts/verify-all.mjs --no-build --only=core,terminal,files,settings,batch,forward,web

# 4) 查看自动发现的全部模块并运行快速模式（跳过 UI 与桌面打包）
node scripts/verify-all.mjs --list
node scripts/verify-all.mjs --quick --no-build --binary=/tmp/nebula-all

# 5) 运行某个模块或单个 UI 脚本
node scripts/verify-all.mjs --only=storage --no-build --binary=/tmp/nebula-all
node scripts/verify-all.mjs --only=settings-ui --no-build --binary=/tmp/nebula-all

# 6) 准备 Playwright Chromium（本地已有系统 chromium 时可跳过）
./node_modules/.bin/playwright-core install chromium
./node_modules/.bin/playwright-core install-deps chromium

# 7) 准备 s3rver（verify-storage / dialogs-ui 需要）
mkdir -p /tmp/nebula-s3rver-tool
npm install --prefix /tmp/nebula-s3rver-tool --no-save s3rver@3.7.1

# 8) Docker 与 systemd 静态检查
docker build -t nebula-console:test .
docker compose config
systemd-analyze verify deploy/systemd/nebula.service
```

`verify-all.mjs` 常用参数：

| 参数 | 说明 |
| --- | --- |
| `--list` | 列出自动发现的模块（key / 类别 / 模式 / 端口 / 超时），不执行 |
| `--only=core,web` / `--only=ui` | 只运行指定模块或类别（`backend` / `ui` / `desktop`） |
| `--skip=desktop,storage` | 跳过指定模块或类别 |
| `--quick` | 跳过 `ui` 与 `desktop` 类模块 |
| `--no-build` | 不执行 `npm run build:web` / `go build`，复用已有 `/tmp/nebula-all` 与 `dist/web` |
| `--binary=/path/to/nebula` | 指定共享二进制路径 |
| `--timeout=600` | 覆盖单模块超时秒数 |
| `--quiet` | 仅输出汇总（不逐行回显子脚本日志） |
| `--keep-data` | 保留临时 DATA_DIR 排查 |

报告：`/tmp/nebula-verify-all-report.json`（及副本 `/tmp/nebula-verify-all-latest.json`），包含每个模块的 `status`（PASS/FAIL/SKIP）、`passCount`、`failCount`、`exitCode`、`durationMs` 与总耗时。

---

## 4. 新增验证脚本的约定

`scripts/verify-all.mjs` 会自动发现 `scripts/verify-*.mjs`（排除自身），无需修改 `verify-all.mjs`：

- 文件名 `verify-<key>.mjs` → 模块 key 为 `<key>`（如 `verify-auth.mjs` → `auth`）。
- 文件名以 `-ui.mjs` 结尾（或 `ui-verify.mjs`）自动归为 `ui` 类，`--quick` 时跳过；`verify-desktop.mjs` 为 `desktop` 类。
- 默认按 `self` 模式运行（脚本自行构建/启动/停止服务，使用独立端口与临时 `DATA_DIR`）；若脚本只读取 `process.env.BASE_URL` 且不 `spawn` 子进程，会自动按 `server` 模式由 verify-all 在端口 `31xx` 启动共享服务并提供 `BASE_URL` / `--base-url`。如需固定端口或超时，在 `verify-all.mjs` 顶部 `KNOWN` 表登记。
- 启动的服务应支持 `NEBULA_AUTH_DISABLED=1`（合并 W1 后）；鉴权专属脚本自行删除该环境变量。
- 退出码 0 记为 PASS，非 0 记为 FAIL；脚本未找到 Chromium 并以退出码 2 退出且输出「Chromium/浏览器」相关提示时记为 SKIP。
- 新脚本应保证：清理自身进程与临时目录；使用与其他脚本不冲突的端口（避免 3185–3199、3317–3326、4568 等已占用端口）。
