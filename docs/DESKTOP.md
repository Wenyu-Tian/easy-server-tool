# NEBULA Console — 桌面端与跨平台打包（Go 架构）

> 本文档说明 NEBULA Console 的 Go 桌面端入口、跨平台二进制构建、Linux / Windows / macOS
> 安装包打包方式与 GitHub Actions 发布流程。**不依赖 Electron / Node 运行时**：核心是
> `CGO_ENABLED=0` 的纯 Go 单二进制（内嵌 Vite 前端 + SQLite），桌面窗口是可选的薄包装。

## 1. 架构

```
┌──────────────────────────── cmd/nebula-desktop ────────────────────────────┐
│  main.go                                                                   │
│   ├─ store.Open(dataDir)              SQLite <data-dir>/nebula.db (WAL)    │
│   ├─ api.New(cfg, db, webFS)          internal/api 全部 REST + WS 路由      │
│   ├─ net.Listen("tcp", 127.0.0.1:0)   随机空闲端口（或 -port / $PORT）      │
│   ├─ go http.Server.Serve(ln)         同一进程内提供 HTTP + /ws/terminal    │
│   └─ 打开界面：                                                             │
│        ├─ 原生窗口（-tags desktop，CGO）：                                  │
│        │    webview_go → Linux WebKitGTK / macOS WKWebView / Windows WebView2│
│        └─ 回退（默认纯 Go 构建 / --browser / 无图形显示）：                  │
│             Chrome/Edge/Chromium `--app=http://127.0.0.1:<port>` 应用窗口   │
│             （独立 profile：<config>/nebula-console/browser-profile）       │
│             → 找不到 Chromium 系浏览器时用系统默认浏览器打开                │
│   ├─ SIGINT / SIGTERM / 窗口关闭 → http.Server.Shutdown + api.Shutdown + DB │
└────────────────────────────────────────────────────────────────────────────┘
```

- **复用后端**：桌面入口只调用 `internal/store`、`internal/config`、`internal/api`，不另写服务。
- **前端内嵌**：`cmd/nebula-desktop/webui_dist` 与 `cmd/nebula/webui_dist` 都用
  `//go:embed all:webui_dist` 嵌入（`scripts/sync-desktop-web.mjs` / `scripts/sync-webui.mjs`
  从 `dist/web/` 同步）。运行期若存在 `NEBULA_WEB_DIR`、`./dist/web`、可执行文件旁 `web/`
  或 macOS `.app/Contents/Resources/web` 则优先使用（便于开发调试）。未构建前端时仓库保留
  `placeholder.txt` 保证 `go build` 通过。
- **双入口**：
  | 二进制 | 说明 | 构建条件 |
  | --- | --- | --- |
  | `nebula`（`cmd/nebula`） | 核心服务器：`-port -host -data-dir -open`，无桌面依赖，可作 systemd/服务器部署 | 始终 `CGO_ENABLED=0`，三平台交叉编译 |
  | `nebula-desktop`（`cmd/nebula-desktop`） | 桌面启动器：默认随机端口、用户配置目录、窗口/浏览器模式 | 默认同样 `CGO_ENABLED=0` 纯 Go；加 `-tags desktop` + CGO 得到原生窗口版 |

### 选型结论（webview_go vs 降级）

- 采用 **`github.com/webview/webview_go`**（`v0.0.0-20240831120633-6173450d4dd6`），仅通过
  `//go:build desktop && cgo && (linux || darwin || windows)` 标签引入
  （`cmd/nebula-desktop/webview_desktop.go`）；默认构建走 `webview_stub.go`，**不影响
  `cmd/nebula` 的 `CGO_ENABLED=0` 三平台交叉编译**。
- **Linux**：webview_go 的 cgo 指令要求 `pkg-config: gtk+-3.0 webkit2gtk-4.0`。本机
  Ubuntu 22.04 可 `sudo apt-get install -y libwebkit2gtk-4.0-dev libgtk-3-dev pkg-config`
  （注意不是任务初稿写的 `libwebkit2gtk-4.1-dev`——webview_go 编译期查找 `webkit2gtk-4.0.pc`；
  运行时其代码会优先 dlopen `libwebkit2gtk-4.1.so`，其次 `4.0`）。
  本机已实测：`CGO_ENABLED=1 go build -tags desktop` 成功，`xvfb-run -a` 下窗口事件循环正常运行、
  HTTP 200、`SIGTERM` 干净退出（见 §5）。
- **macOS**：`-tags desktop` 仅需 CGO + 系统 WebKit 框架（Xcode CLT），无外部依赖。
- **Windows**：`-tags desktop && cgo` 需要 MinGW gcc/windows 交叉工具链；CI 的 windows runner
  上为可选步骤（`continue-on-error`），失败则用纯 Go 版（Edge `--app=` 窗口/系统浏览器）。
- **降级/回退始终可用**：默认（无 `-tags desktop`）或 `--browser`、或 Linux 下无
  `DISPLAY`/`WAYLAND_DISPLAY` 时，自动使用浏览器应用模式并打印提示（不会在无显示环境崩溃）。

### 运行参数

```
nebula-desktop [flags]
  -data-dir DIR   数据目录（默认 $DATA_DIR / $NEBULA_DATA_DIR，否则用户配置目录，见 §2）
  -port N         HTTP 端口（默认 $PORT 或 0 = 随机空闲回环端口）
  -host ADDR      监听地址（默认 $HOST 或 127.0.0.1）
  -browser        强制浏览器模式（不尝试原生 webview）
  -no-open        不打开任何窗口/浏览器（无头服务器模式，便于测试）
  -version        打印版本
```

## 2. 数据目录与 SQLite

| 平台 | 默认数据目录 | SQLite 文件 |
| --- | --- | --- |
| Linux | `~/.config/nebula-console/data`（遵循 `XDG_CONFIG_HOME`） | `~/.config/nebula-console/data/nebula.db` |
| macOS | `~/Library/Application Support/nebula-console/data` | `.../nebula-console/data/nebula.db` |
| Windows | `%AppData%\nebula-console\data` | `%AppData%\nebula-console\data\nebula.db` |

- 实现：`os.UserConfigDir()` + `/nebula-console/data`；`DATA_DIR` / `NEBULA_DATA_DIR` 或
  `-data-dir` 覆盖。目录权限 `0700`。
- 加密主密钥保存在 SQLite `meta` 表（也可用 `CONSOLE_ENCRYPTION_KEY` 环境变量覆盖）。
  **备份 `nebula.db` 即备份主机凭据与配置**。
- 桌面模式默认随机端口仅监听 `127.0.0.1`，不暴露到局域网。

## 3. 环境变量

| 变量 | 作用 |
| --- | --- |
| `PORT` | 默认端口（`nebula-desktop` 默认 0=随机；`nebula` 默认 3000） |
| `HOST` | 默认监听地址（默认 `127.0.0.1`） |
| `DATA_DIR` / `NEBULA_DATA_DIR` | 覆盖数据目录 |
| `CONSOLE_ENCRYPTION_KEY` | AES-256-GCM 主密钥（hex/base64/任意字符串经 SHA-256） |
| `NEBULA_WEB_DIR` | 指定外部前端目录（优先于内嵌） |
| `NEBULA_BROWSER` | 指定浏览器可执行文件（用于 `--app` 模式） |
| `NEBULA_NO_BROWSER` | 设置为非空时不在 `--browser` 下自动拉起浏览器（测试/无头用） |
| `SESSION_RECORDING` 等 | 见 `internal/config/config.go` |

## 4. 构建

### 4.1 本地一键构建（Linux/macOS）

```bash
# 前端（Vite SPA → dist/web → 同步到 cmd/nebula/webui_dist 与 cmd/nebula-desktop/webui_dist）
npm ci
npm run build:web
node scripts/sync-desktop-web.mjs        # build-desktop.sh 会自动执行

# 全部交叉编译 + 打包（输出 dist/bin 与 dist/desktop）
scripts/build-desktop.sh                 # 可加 --skip-web / --no-webview / --arches "amd64"

# 或 Makefile 目标
make web                                 # 仅前端
make desktop                             # 纯 Go 三平台交叉编译（--skip-web）
make package                             # 前端 + 二进制 + 全部本地可打包产物
make verify-desktop                      # 运行 scripts/verify-desktop.mjs
```

### 4.2 手动构建命令

```bash
# 核心服务器（纯 Go，静态，三平台）
CGO_ENABLED=0 GOOS=linux   GOARCH=amd64 go build -trimpath -ldflags "-s -w" -o dist/bin/nebula-linux-amd64   ./cmd/nebula
CGO_ENABLED=0 GOOS=windows GOARCH=amd64 go build -trimpath -ldflags "-s -w" -o dist/bin/nebula-windows-amd64.exe ./cmd/nebula
CGO_ENABLED=0 GOOS=darwin  GOARCH=arm64 go build -trimpath -ldflags "-s -w" -o dist/bin/nebula-darwin-arm64  ./cmd/nebula

# 桌面启动器（纯 Go 回退版）
CGO_ENABLED=0 GOOS=linux   GOARCH=amd64 go build -trimpath -ldflags "-s -w -X main.version=0.0.1" -o dist/bin/nebula-console-linux-amd64 ./cmd/nebula-desktop

# 原生窗口版（仅 Linux 本机需 WebKitGTK 开发库；macOS 需 Xcode CLT）
sudo apt-get install -y libwebkit2gtk-4.0-dev libgtk-3-dev pkg-config
CGO_ENABLED=1 go build -trimpath -tags desktop -ldflags "-s -w -X main.version=0.0.1" -o dist/bin/nebula-console-linux-amd64-webview ./cmd/nebula-desktop
```

> 版本号默认读取 `package.json` 的 `version`（当前 `1.0.0`），通过
> `-ldflags "-X main.version=<ver>"` 写入桌面入口，并回填到 `/api/health` 的 `version`。

### 4.3 打包产物（`dist/desktop/`）

| 文件 | 平台 | 说明 |
| --- | --- | --- |
| `nebula-console_<ver>_<arch>.deb` | Linux | `/opt/nebula-console/{nebula-console,nebula-console-browser,README.txt}`、`/usr/bin/nebula-console` 符号链接、`.desktop`、hicolor 16–512 PNG + SVG 图标、postinst/postrm 刷新缓存；`Depends: libc6, libgtk-3-0, libwebkit2gtk-4.0-37 \| libwebkit2gtk-4.1-0` |
| `nebula-console_<ver>_linux_<arch>.tar.gz` | Linux | 同上二进制的便携包 + `.desktop` + 图标 + README |
| `nebula-console_<ver>_windows_<arch>.zip` | Windows | 便携包：`nebula-console.exe`（桌面）、`nebula-server.exe`（核心）、`nebula.ico`、`README.txt`、`nebula.iss` |
| `nebula-console_<ver>_macos_<arch>.zip` | macOS | `NEBULA Console.app/Contents/{Info.plist,MacOS/nebula-console,MacOS/nebula-server,Resources/nebula.icns,Resources/README.txt,PkgInfo}` |
| `NEBULA-Console-Setup-<ver>-<arch>.exe` | Windows | 仅在 Windows + Inno Setup 上生成（CI 或本机） |
| `NEBULA-Console-<ver>-universal.dmg` | macOS | 仅在 macOS + `create-dmg` 上生成（CI 或本机） |

Linux 包内两个启动器：
- `nebula-console`：`dist/desktop` 构建时若本机编出了原生 webview 版则用它（Debian 依赖已写入
  `libwebkit2gtk-4.0-37 | libwebkit2gtk-4.1-0` + `libgtk-3-0`），否则是纯 Go 版；
- `nebula-console-browser`：始终为纯 Go 版（无 WebKit 依赖，Edge/Chrome `--app` 或系统浏览器）。

## 5. 本机实测结果（Ubuntu 22.04 x86_64，`scripts/verify-desktop.mjs`）

- 依赖安装：`libwebkit2gtk-4.0-dev libgtk-3-dev pkg-config`（+ `librsvg2-bin` 仅用于从
  `public/icon.svg` 生成 PNG/ICO/ICNS，产物已提交到 `packaging/icons/`，构建机无需安装）。
- **交叉编译（全部 PASS）**：
  - `cmd/nebula`：linux/amd64（ELF x86-64 静态 ~15 MB）、linux/arm64（ELF aarch64 静态 ~14 MB）、
    windows/amd64、windows/arm64（PE32+ ~15/14 MB）、darwin/amd64、darwin/arm64（Mach-O ~15/14 MB）。
  - `cmd/nebula-desktop`：linux/amd64（~15 MB 静态）、linux/arm64、windows/amd64/arm64（PE32+）、
    darwin/amd64/arm64（Mach-O）；另 Linux amd64 webview 版（动态链接 WebKitGTK，~15 MB）。
- **无头运行**（`DISPLAY` 为空，`--browser -data-dir /tmp/nebula-d-data -port 3192`）：
  - 启动日志打印监听地址、数据目录、SQLite 路径与退出提示；
  - `GET /api/health` → `200` JSON：`{"ok":true,"version":"1.0.0","godVersion":"go1.27.5","dataDir":"/tmp/nebula-d-data","dbPath":"/tmp/nebula-d-data/nebula.db",...}`；
  - `GET /` → `200 text/html`（内嵌 Vite SPA 的 `index.html`）；
  - `POST /api/hosts` → 写入成功且响应不泄露密码；`GET /api/hosts` 可见；
  - `SIGTERM` → 退出码 `0`，`/tmp/nebula-d-data/nebula.db` 存在。
- **原生 webview**（`xvfb-run -a dist/bin/nebula-console-linux-amd64-webview -port 3195`）：
  - 日志 `运行模式: webview`，进程存活，`/api/health` → `200`；
  - `SIGTERM` 后日志输出 `NEBULA Console Desktop 已退出。`，退出码 0；
  - 无 `DISPLAY`/`WAYLAND_DISPLAY` 时即使带 `-tags desktop` 也会自动回退浏览器模式，不崩溃。
- **打包**：
  - `dpkg-deb --info` / `--contents` 校验通过；`dpkg-deb -x` 解包后 `/opt/nebula-console/nebula-console --version` 输出 `nebula-desktop 1.0.0 (linux/amd64, go1.27.5)`；
  - `tar -tzf` 列出二进制、`.desktop`、图标、README；
  - Windows exe 首字节 `MZ` + `file` 识别为 `PE32+ executable (console) x86-64, for MS Windows`；
  - macOS zip 含完整 `NEBULA Console.app` 结构，二进制为 `Mach-O 64-bit arm64`。

## 6. Windows 打包（在 Windows 或 CI 上）

1. 先在前端环境执行 `npm ci && npm run build:web && node scripts/sync-desktop-web.mjs`（把
   `index.html`/`assets/` 放入 `cmd/nebula/webui_dist` 与 `cmd/nebula-desktop/webui_dist`）。
2. 交叉/本机构建：
   ```powershell
   $env:CGO_ENABLED="0"; $env:GOOS="windows"; $env:GOARCH="amd64"
   go build -trimpath -ldflags "-s -w" -o dist\bin\nebula-windows-amd64.exe .\cmd\nebula
   go build -trimpath -ldflags "-s -w -X main.version=1.0.0" -o dist\bin\nebula-console-windows-amd64.exe .\cmd\nebula-desktop
   ```
   （可选原生 WebView2 窗口：在装有 MinGW gcc 的 Windows/MSYS2 环境执行
   `CGO_ENABLED=1 GOOS=windows GOARCH=amd64 go build -tags desktop ...`。）
3. 安装 Inno Setup 6：`choco install innosetup -y`（自带 `ISCC.exe` 于
   `C:\Program Files (x86)\Inno Setup 6\`）。
4. 编译安装脚本 `packaging/windows/nebula.iss`：
   ```powershell
   & "C:\Program Files (x86)\Inno Setup 6\ISCC.exe" `
       /DAppVersion=1.0.0 /DAppArch=amd64 `
       /DSourceExe=dist\bin\nebula-console-windows-amd64.exe `
       packaging\windows\nebula.iss
   ```
   输出 `dist\desktop\NEBULA-Console-Setup-1.0.0-amd64.exe`（开始菜单/可选桌面快捷方式、
   自带图标、卸载器；默认按用户安装无需管理员，`PrivilegesRequired=lowest`）。
   `packaging/windows/versioninfo.json` 为 `goversioninfo`/`go-winres` 可用的版本资源模板，
   可用于给 exe 写 VERSIONINFO（CI 目前未强制）。
5. 本机 Linux 无法运行 `ISCC.exe`，已用静态检查验证 `.iss` 包含 `[Setup]/[Files]/[Icons]/[Run]`
   等关键段落，且交叉编译的 exe 经 PE 头校验；真实安装包由 CI 的 `windows-latest` job 产出。

## 7. macOS 打包（在 macOS 或 CI 上）

- 本机 Linux 用 `GOOS=darwin` 交叉编译两个架构，并由 `scripts/build-desktop.sh` 组装
  `NEBULA Console.app`（`packaging/macos/Info.plist` 模板替换 `@VERSION@`，图标
  `packaging/icons/nebula.icns`）。
- 在 macOS 上获得原生 WKWebView 窗口（无需额外依赖）：
  ```bash
  CGO_ENABLED=1 GOOS=darwin GOARCH=arm64 go build -trimpath -tags desktop \
    -ldflags "-s -w -X main.version=1.0.0" -o dist/bin/nebula-console-darwin-arm64 ./cmd/nebula-desktop
  ```
- CI 的 `macos-latest` job 用 `lipo` 合并 amd64+arm64 为 universal 二进制，ad-hoc `codesign`，
  打 zip，并用 `create-dmg` 生成 `NEBULA-Console-<ver>-universal.dmg`（若 `create-dmg` 失败则保留 zip）。
- 未签名/未公证的 app 首次打开需右键「打开」或在「隐私与安全性」中允许。

## 8. GitHub Actions 工作流

文件：`.github/workflows/desktop-release.yml`

- 触发：push 到 `main`（相关路径变更）、PR、`workflow_dispatch`、以及 tag `v*`。
- 矩阵/阶段：
  1. `web`（ubuntu-22.04）：`npm ci` → `npm run build:web` → `sync-desktop-web.mjs` →
     上传 `webui_dist` artifact。
  2. `linux`（ubuntu-22.04）：安装 `libgtk-3-dev libwebkit2gtk-4.0-dev pkg-config` →
     `scripts/build-desktop.sh --skip-web --arches amd64`（产出 deb、tar.gz、无头/纯 Go/webview 三个二进制）
     → `dpkg-deb --info/--contents` 与 `tar -tzf` 校验 → 上传 `nebula-console-linux-amd64`。
  3. `windows`（windows-latest）：纯 Go 交叉构建 → 可选 MinGW `-tags desktop` WebView2 版 →
     `choco install innosetup` → `ISCC.exe` 生成安装包 → PowerShell 打便携 zip → 上传
     `nebula-console-windows-amd64`。
  4. `macos`（macos-latest）：`CGO_ENABLED=1 -tags desktop` 构建 amd64+arm64 → `lipo` 生成
     universal `NEBULA Console.app` → zip + `brew install create-dmg` 生成 dmg → 上传
     `nebula-console-macos-universal`。
  5. `release`（仅 `refs/tags/v*`）：下载三平台 artifact，`softprops/action-gh-release@v2`
     创建 Release 并附带 `.deb/.tar.gz/.zip/.exe/.dmg`（`permissions: contents: write`）。
- 发布步骤：`git tag v1.0.0 && git push origin v1.0.0`，在 GitHub Actions 与 Releases 页面获取
  三平台安装包；本地 Linux 可直接运行 `scripts/build-desktop.sh` 得到 deb + tar.gz。

## 9. 文件清单（本模块所有权）

| 路径 | 说明 |
| --- | --- |
| `cmd/nebula-desktop/main.go` | 桌面入口：参数、数据目录、内嵌 UI、同进程 HTTP 服务、模式选择、优雅退出 |
| `cmd/nebula-desktop/webview_desktop.go` | `-tags desktop && cgo`：webview_go 原生窗口（含 Linux 无显示保护） |
| `cmd/nebula-desktop/webview_stub.go` | 默认构建桩（纯 Go 回退） |
| `cmd/nebula-desktop/openurl.go` | 浏览器应用模式（Chrome/Edge `--app=`）+ 系统浏览器回退 |
| `cmd/nebula-desktop/webui_dist/placeholder.txt` | go:embed 占位（生成产物被 `.gitignore` 忽略） |
| `scripts/sync-desktop-web.mjs` | 同步 `dist/web` → `cmd/nebula-desktop/webui_dist` |
| `scripts/build-desktop.sh` | 前端构建（可选）+ 三平台交叉编译 + Linux deb/tar.gz + Windows/macOS 归档 |
| `scripts/verify-desktop.mjs` | 端到端验证（编译、无头/webview 运行、打包产物校验） |
| `Makefile` | `web` / `desktop` / `package` / `server` / `verify-desktop` / `clean` |
| `packaging/linux/nebula-console.desktop`、`packaging/linux/deb/*` | Linux 桌面项与 Debian 控制文件模板 |
| `packaging/windows/nebula.iss`、`versioninfo.json`、`README-WINDOWS.txt` | Inno Setup 脚本与 Windows 辅助文件 |
| `packaging/macos/Info.plist`、`README-MACOS.txt` | macOS `.app` 配置 |
| `packaging/icons/*` | 由 `public/icon.svg` 生成的 SVG/PNG(16–512)/ICO/ICNS |
| `.github/workflows/desktop-release.yml` | 三平台 CI 构建与 Release |
| `docs/DESKTOP.md` | 本文档 |

## 10. 已知限制

- Windows 安装包（`.exe`）与 macOS `.dmg` 需在对应平台（或 CI runner）上生成；Linux 本机仅验证
  交叉编译产物（PE/Mach-O 头）、便携 zip 与 `.app` 结构，以及 `.iss`/`Info.plist` 静态检查。
- Windows 原生 WebView2 包装（`-tags desktop`）需要 MinGW + WebView2Loader 链接；CI 中为
  可选步骤，默认交付纯 Go 的 Edge `--app` 窗口版。macOS 原生窗口在 CI 上构建，未在本机运行。
- Linux 原生 webview 版依赖系统 `libgtk-3-0` 与 `libwebkit2gtk-4.0-37` 或 `4.1-0`（deb 已声明
  `Depends`）；无 WebKitGTK 的极简发行版可用 `nebula-console-browser` 或 `nebula` 核心二进制。
- 未实现单实例锁（多次启动会各自监听随机端口并共用同一 SQLite 文件，SQLite WAL 可安全并发）。
- 未做代码签名/公证（Windows SmartScreen、macOS Gatekeeper 会提示）。
