# 19 桌面端与 Windows 版

NEBULA Console 除了作为服务器端 Web 服务运行，也提供桌面端程序 `cmd/nebula-desktop`：在进程内启动同样的 API 服务与内嵌界面，然后打开**原生桌面窗口**（Windows 使用 WebView2，Linux 使用 WebKitGTK，macOS 使用 WKWebView）。数据保存在当前用户的配置目录（Windows 为 `%AppData%\nebula-console\data`）。

## 1. Windows 桌面版（原生 WebView2）

### 1.1 安装包

- 文件名：`NEBULA-Console-Setup-1.0.0-amd64.exe`（NSIS 安装包，约 8 MB）。
- 双击安装：无需管理员权限（安装到 `%LOCALAPPDATA%\Programs\NEBULA Console`），创建开始菜单与桌面快捷方式及卸载器；安装完成可直接启动。
- 卸载：开始菜单「卸载 NEBULA Console」或 Windows 设置 → 应用；用户数据 `%AppData%\nebula-console` 保留（如需清除请手动删除）。

### 1.2 绿色版 / 便携版

- `NEBULA-Console-Windows-x64.exe`（单文件，约 26 MB）：双击即打开原生 WebView2 窗口，**不会出现黑色控制台窗口**（GUI 子系统），带应用图标、版本信息与 Per-Monitor V2 高 DPI 支持。
- `nebula-console_1.0.0_windows_amd64.zip`：包含 `nebula-console.exe`（桌面版）、`nebula-server.exe`（无界面服务端）、图标与说明。

### 1.3 运行要求与行为

- 需要 Windows 10/11（Windows 11 自带 Microsoft Edge WebView2 Runtime；Windows 10 一般已随 Edge 安装）。
- 若目标机缺少 WebView2 Runtime：程序会弹出中文提示框说明原因，并提供从微软官网安装 Evergreen Bootstrapper 的指引，同时回退用浏览器打开界面；安装 Runtime 后重启即可恢复原生窗口。
- 启动后在随机回环端口监听，仅本机可访问；首次启动的初始管理员密码写入日志 `%AppData%\nebula-console\data\logs\nebula.log`（搜索「初始」或 `initial`）。
- 命令行参数：`--browser`（强制浏览器应用窗口）、`--port 3192`、`--data-dir D:\nebula-data`、`--no-open`、`--version`、`--reset-password`。
- Windows 宿主下，安全卫士中依赖 Linux 的能力（防火墙/SSH/加固等）为只读或不可用，页面会显示「当前宿主为 Windows」提示；其余功能（终端、文件、Bots、系统设置等）正常使用。
- Windows 没有 sshd 时，连接 SSH 主机、终端、文件、软件中心等远程功能不受影响。

### 1.4 从源码构建 Windows 版（在 Linux 上交叉编译）

```bash
sudo apt-get install -y gcc-mingw-w64-x86-64 g++-mingw-w64-x86-64 nsis zip unzip
scripts/build-windows-desktop.sh            # 产出 dist/bin/NEBULA-Console-Windows-x64.exe、
                                            #      dist/desktop/NEBULA-Console-Setup-1.0.0-amd64.exe、
                                            #      dist/desktop/nebula-console_1.0.0_windows_amd64.zip
```

脚本使用 `CGO_ENABLED=1 GOOS=windows -tags desktop` 编译 WebView2 原生窗口版，并用 `packaging/windows/nebula-console.rc` 写入图标、版本信息与 DPI 清单。

## 2. Linux 桌面版

- `scripts/build-desktop.sh --arches amd64` 构建：`.deb`、`.tar.gz`、Linux 原生 WebKitGTK 窗口版（需 `libgtk-3-dev libwebkit2gtk-4.0-dev`，未装则提供纯 Go 浏览器应用窗口回退版）。
- 桌面端与服务器端共用同一个二进制内嵌界面和数据模型；Linux 服务器部署请直接使用 [20 部署与 Linux 一键安装](20-deploy.md) 的方式，服务器端即可使用安全卫士等全部功能。

## 3. macOS

- `scripts/build-desktop.sh` 生成 `NEBULA Console.app`（zip）。首次打开如提示未签名，可在「系统设置 → 隐私与安全性」中允许。

技术细节见 [docs/DESKTOP.md](../DESKTOP.md)。
