# 01 快速开始

## 1. 安装方式

### 1.1 Linux 服务器一键安装（推荐，宿主机即服务器）

> 安装后可直接使用「安全卫士」管理本机防火墙、SSH、站点、加固等，无需先添加 SSH 主机。

```bash
# 方式 A：便携包 / 源码目录中（已构建好 dist/bin/nebula-linux-amd64）
sudo scripts/install-linux.sh --binary dist/bin/nebula-linux-amd64 --port 3000

# 方式 B：安装 deb 包（内部自动执行 systemd enable --now nebula）
sudo dpkg -i nebula-console_1.0.0_linux_amd64.deb

# 方式 C：解压 tar.gz 后运行包内安装脚本
tar xzf nebula-console_1.0.0_linux_amd64.tar.gz
sudo nebula-console/install.sh --port 3000
```

安装脚本会：创建 `/var/lib/nebula`（数据目录）、`/opt/nebula/bin/nebula`（二进制）、`/etc/nebula/nebula.env`（自动生成 `CONSOLE_ENCRYPTION_KEY`）、安装 `nebula.service`（root 完整权限，安全卫士可用）、`systemctl enable --now nebula`。

- 安装前可演练：`scripts/install-linux.sh --prefix /tmp/preview --dry-run --binary ...`
- 只做远程主机管理（不给宿主机 root 权限）：加 `--unprivileged`
- 卸载：`sudo scripts/install-linux.sh --uninstall`（加 `--purge` 同时删除数据）

### 1.2 Windows 桌面版

下载并安装 `NEBULA-Console-Setup-1.0.0-amd64.exe`（或绿色版 `NEBULA-Console-Windows-x64.exe`），双击打开的是**原生 WebView2 窗口**（不是浏览器网页）。Windows 下安全卫士为只读/降级模式，其余功能完整。详见 [19 桌面端与 Windows 版](19-desktop.md)。

### 1.3 源码构建

```bash
npm ci && npm run build:web     # 构建前端并同步到 go:embed 目录
go build -o nebula ./cmd/nebula # Go 单二进制
./nebula -port 3000 -data-dir ./data
```

## 2. 首次登录

1. 浏览器打开 `http://<服务器IP>:3000`（默认监听 127.0.0.1，远程访问请配置 HTTPS 反向代理或设置 `-host 0.0.0.0`）。
2. 首次启动会自动生成管理员初始密码：登录页输入用户名 `admin` 与密码；初始密码在 `/var/lib/nebula/initial-admin-password.txt` 或 `journalctl -u nebula | grep 初始`。
3. 登录后进入默认首页 **仪表盘**；需要修改密码请在右上角账户菜单 →「修改密码」。

![登录页](../screenshots/auth/01-login.png)
![登录错误提示](../screenshots/auth/02-login-error.png)

通过环境变量 `NEBULA_AUTH_PASSWORD` 可指定初始密码；`NEBULA_AUTH_DISABLED=1` 可关闭登录鉴权（仅本地测试）。

## 3. 界面布局

```
┌──────────────────────── 顶栏：品牌 / 主机在线统计 / 指标 / 终端外观设置 / 搜索 / 时钟 / 铃铛 / 账户 ┐
├──────────────┬────────────────────────────────────────────────────────────────────────────────────┤
│ 主机侧栏     │ 视图标签：功能大全 · 仪表盘 · 终端 · 文件管理 · 软件中心 · 更多▾                    │
│ (主机列表)   │ ──────────────────────────────────────────────────────────────────────────────────  │
│              │ 主工作区（当前视图）                                                                │
└──────────────┴────────────────────────────────────────────────────────────────────────────────────┘
```

- 左侧主机侧栏：主机列表、搜索、分组、右上角「+ 新建主机」。终端视图可折叠为 48px 窄条；安全卫士/Bots 全宽视图下也可点击窄条上的按钮临时展开。
- 视图标签栏：快捷 5 项（功能大全、仪表盘、终端、文件管理、软件中心）＋「更多」下拉（其它内置视图与全部插件面板）。
- 顶栏右侧：放大镜（命令面板 `Ctrl+K`）、时钟、铃铛（Bots 待你处理数量）、账户菜单（修改密码 / 活跃会话 / API 令牌 / 系统设置 / 退出）。

![仪表盘与侧栏](../screenshots/go/A-02-dashboard.png)

## 4. 常用快捷键

| 快捷键 | 作用 |
| --- | --- |
| `Ctrl/⌘ + K` | 打开全局命令面板（搜索主机、页面、快捷命令） |
| `Alt + 1..5` | 快速切换 功能大全 / 仪表盘 / 终端 / 文件管理 / 软件中心 |
| `Alt + B` | 终端视图折叠 / 展开主机侧栏 |
| `Ctrl/⌘ + Shift + Enter` | 终端专注模式（隐藏顶栏、标签栏、侧栏） |
| 终端内 `Ctrl + =` / `Ctrl + -` / `Ctrl + 0` | 终端字号放大 / 缩小 / 重置 |

移动端（窄屏）：左上角菜单按钮打开主机侧栏抽屉；各面板均适配 390px 宽度。

## 5. 界面外观

- 顶栏调色板按钮「终端外观设置」：主题预设、字号、字体、光标样式（只影响终端）。
- 「系统设置 → 界面设置」：整站浅色/深色主题、强调色、Logo、网站图标、侧边栏配色（见 [15 系统设置](15-settings-center.md)）。
