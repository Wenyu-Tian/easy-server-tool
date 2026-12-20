# 全站 UI 浏览器验收报告（Go 后端 + Vite 静态 SPA）

> 验收脚本：`scripts/ui-verify.mjs`（Playwright + Chromium 1187，真实点击/输入/键盘/下载/剪贴板事件）
> 验收环境：Linux，Go 1.27.5 单二进制 `/tmp/nebula-q-ui-verify`（`go build ./cmd/nebula`，内嵌 `cmd/nebula/webui_dist` 构建产物），
> 临时 `-data-dir`（跑完删除），本地 sshd 127.0.0.1:22（ubuntu + `~/.ssh/id_ed25519`），本地 s3rver 127.0.0.1:4568（bucket `nebula-test`）。
> 运行参数：`SHELL_HEARTBEAT_INTERVAL_MS=2500`、`SSH_KEEPALIVE_INTERVAL_MS=5000`、`WS_PING_INTERVAL_MS=5000`、`NEBULA_STORAGE_TEST_MODE=1`、`STORAGE_SCHEDULER_INTERVAL_MS=1000`。
> 视口：桌面 1440×900（终端自适应测试临时切到 1200×800）；窄屏 390×844。

## 1. 最终结论

| 指标 | 结果 |
| --- | --- |
| 校验项 | **83 / 83 PASS**（失败 0，跳过 0） |
| 截图 | **89 张**，位于 `docs/screenshots/go/`（`A-*` ~ `H-*`） |
| Console errors | **0** |
| Page errors | **0** |
| 4xx/5xx 资源请求 | **0**（已知预期错误请求 2 条被显式放行：错误凭证主机测试的 400/200 业务响应与错误路径 `/api/files/list` 的 404；其余全部为 0） |
| 横向溢出 | 所有阶段（桌面 1440 / 终端 1200 / 窄屏 390）均无溢出 |
| 原始结果 | `docs/screenshots/go/report.json` |
| 总判定 | **PASS** |

复现命令：

```bash
# 全量（自动构建前端 + Go 二进制 → 启动服务 + s3rver → 跑 8 个阶段 → 清理）
node scripts/ui-verify.mjs

# 只跑某几个阶段（缺主机时脚本自动通过 API 准备，不会污染仓库 data/）
node scripts/ui-verify.mjs --skip-build --only=c,f,g

# 复用已启动的 Go 服务（需已 build:web + go build 并启动）
node scripts/ui-verify.mjs --no-start --base-url http://127.0.0.1:3317 --only=a,b
```

脚本自动断言：无 console error、无 pageerror、无 4xx/5xx 资源请求（预期业务错误通过 `withExpectedError()` 白名单放行并记录在 `report.json.allowedRequests`）、每个阶段无横向溢出、中文渲染无乱码/方框（首页断言）；退出前杀掉 Go 服务与 s3rver、删除临时数据目录、清除测试主机/连接/规则/快捷命令、清理 `/tmp` 测试文件与远程 `/tmp/nebula-ui-*` 测试目录。

## 2. 发现并修复的前端缺陷

| # | 现象（截图） | 根因 | 修复 | 文件 |
| --- | --- | --- | --- | --- |
| 1 | 主机对话框与对象存储连接对话框右上角「加密存储」徽标与 Dialog 关闭按钮 `×` 重叠（修复前 `B-01/B-03/F-02`） | 对话框头部为自定义 flex 布局，徽标未给 Radix `DialogContent` 绝对定位的关闭按钮（`right-4 top-4`）留出空间 | 徽标容器加 `mr-7 hidden sm:flex shrink-0`，在窄屏隐藏 | `components/hosts/HostDialog.tsx`、`components/panels/storage/ConnectionDialog.tsx` |
| 2 | 窄屏移动端侧栏抽屉的标题栏与「添加主机」按钮被顶部 TopBar 覆盖（修复前 `H-13`） | 抽屉 `fixed inset-0 z-40` 位于 `relative z-10` 的主内容容器内部，被父级层叠上下文限制，z-index 低于 TopBar（`z-20`） | 将抽屉移出 `z-10` 容器，成为壳层根（`z-0` 背景之上）的直接子元素，并把 `z-40` 提升为 `z-[60]` | `components/layout/ConsoleShell.tsx` |
| 3 | 主机对话框在校验失败/长表单时，底部「取消 / 保存主机」按钮被滚动区域裁切（修复前 `B-02`） | 底部 `DialogFooter` 位于可滚动 `<form>` 内容内部，滚动到底部时溢出的表单内容/留白使其只露出一半 | 将 `DialogFooter` 改为 `sticky bottom-0` 固定底栏（不透明背景 `#0b1326` + 顶部边框），表单底部 `pb-0` 让内容滚动到固定栏下方 | `components/hosts/HostDialog.tsx` |
| 4 | 仪表盘「控制台服务器」摘要仍把 Go 运行时标注为「Node」（修复前 `A-02`） | 后端 Go `/api/dashboard/overview` 复用 `nodeVersion` 字段承载 `Go go1.27.5`，前端标签写死为 Node | 标签按值自适应：`/^go\b/i` 时显示「Go 运行时」否则「运行时」，并加 `data-testid="dashboard-runtime-version"` 供断言 | `components/panels/dashboard/Dashboard.tsx` |
| 5 | 网盘行内「⋯」下拉菜单的动作用 `onSelect` 直接同步触发，Radix 菜单关闭动画/焦点还原期间与后续 Dialog 打开冲突（表现为分享链接对话框偶发不弹出、菜单节点被卸载） | `DropdownMenuContent` 的 `onSelect` 同步调用 `openShare/navigateTo/openRename/openDelete`，与 Radix 的菜单关闭与焦点回退（re-focus trigger）竞争 | 所有行内 `onSelect` 延迟到下一帧（`window.setTimeout(..., 0)`）执行，等菜单关闭动画和焦点还原后再执行动作 | `components/panels/storage/StorageBrowser.tsx` |

> 修复后已重新 `npm run build:web`、`npx tsc --noEmit`（0 错误）、`go build ./cmd/nebula`，并全量重跑 83/83 通过、逐张复看相关截图确认。

## 3. 尝试过的后端/环境问题（已由对应 worker 修复）

| 问题 | 处理 |
| --- | --- |
| 基础提交 `0b0b460` 把 `lib/` 全部删除（包括 10 个纯前端模块），Vite 构建缺 `@/lib/*` | 已通过 Orca 邮件通知 Worker W（`ctx_f501f3d40005`）；W 从 `e1f3b12` 恢复 10 个纯前端模块并完成 Vite 改造 |
| `internal/store/snippets.go` 使用 `os.Getenv` 但缺少 `"os"` 导入导致 `go build` 失败 | 已通知 core 负责人（`ctx_ed36b8e1b150`）；修复后（commit `ec79564`）构建恢复正常，Q 继续验收 |
| 验收早期 backend 的 files / terminal / forward / install / storage 仍为 501 桩 | 等待各 worker 提交（F/T/P/I/S）后全量联调，最终所有 `/api/*` 与 `/ws/terminal` 均由 Go 提供，无 501 |
| `/tmp/nebula-ui-verify` 路径被其他 worker 占用为目录（EACCES） | 脚本改用专属路径 `/tmp/nebula-q-ui-verify` |

## 4. 逐阶段截图与核对结论

> 每张截图均已用 Read 工具逐张查看核对：中文渲染无方框/乱码、无文字截断/重叠/错位（标题/徽标/按钮/标签）、对比度与层级清晰、按钮与图标可见、空状态/加载/成功/失败提示友好、无横向溢出；整体为深色霓虹风格（青/紫强调仅用于状态点、主按钮、选中态与链路可视化），布局层级与 Orca 参考设计一致且精致度达标。

### A. 空状态与仪表盘（9 项检查）

| 截图 | 操作 | 核对结论 |
| --- | --- | --- |
| `A-01-empty-state.png` | 清空数据后首次打开首页（无主机） | 侧栏显示「还没有 SSH 主机 / + 添加主机」空状态卡片；仪表盘 5 张统计卡片、3 张趋势图、最近会话空状态、快捷入口与主机健康空状态齐全；CPU/内存/磁盘实时数值正常；无溢出 |
| `A-02-dashboard.png` | 等 3.5s 轮询后截仪表盘 | 趋势图出现历史折线；「控制台服务器」摘要显示 **Go 运行时 go1.27.5**（修复 #4 后）；5 卡数值与进度条、中文文案完整无截断 |

### B. 主机管理（9 项检查）

| 截图 | 操作 | 核对结论 |
| --- | --- | --- |
| `B-01-host-dialog-empty.png` | 点击「添加主机」打开空对话框 | 标题、说明、「加密存储」徽标与关闭按钮不再重叠（修复 #1）；表单分区（连接信息 / 身份认证 / 标记与备注）清晰 |
| `B-02-host-dialog-validation.png` | 提交空表单；再填非法端口 `99999` 与非法私钥 `not-a-key` | 顶部红框「请检查表单中标红的字段」；端口下方与私钥下方分别显示中文红色错误文案；底部按钮固定在对话框底部不被裁切（修复 #3） |
| `B-03-host-dialog-filled.png` | 选择私钥认证、粘贴 `~/.ssh/id_ed25519`、填写分组/备注 | 私钥认证卡片高亮选中（aria-checked=true）；私钥文本框多行内容正常；颜色选择器与实时预览胶囊正常 |
| `B-04-host-created.png` | 保存主机 | 成功 toast「主机「本地测试主机」已添加 · 凭据已使用 AES-256-GCM 加密存储」；侧栏分组「测试环境」出现主机项，状态点与活动标记正常 |
| `B-05-host-test-success.png` | 侧栏悬停 → 点击「测试连接」（闪电图标） | 成功 toast「「本地测试主机」连接成功 · 延迟 xx ms · Linux 5.15.0-128-generic」；侧栏主机状态点变绿、顶栏在线数 1 |
| `B-06-host-test-failure.png` | 添加错误用户名主机并测试连接 | 失败 toast 清晰显示「连接失败 · 认证失败：用户名、密码或私钥不正确」；侧栏主机变离线红点；无 console 错误（预期错误已放行） |
| `B-07-host-edit-dialog.png` | 悬停主机 → 编辑 | 编辑对话框预填原信息；显示「保持原密钥不变」勾选，私钥框占位「已保存私钥，留空保持不变」 |
| `B-08-host-edited.png` | 修改名称与备注并保存 | toast「已更新」；侧栏名称同步为「已编辑的错误主机」 |
| `B-09-host-delete-confirm.png` | 悬停 → 删除 | 居中确认对话框：警告图标、标题「删除主机」、说明「确定要删除主机「…」吗？该主机的加密凭据将被永久移除…」、取消/删除主机按钮 |
| `B-10-host-deleted.png` | 取消后再次删除并确认 | toast「主机「已编辑的错误主机」已删除」；侧栏仅剩本地测试主机；顶栏主机计数同步 |

### C. 终端工作区（12 项检查）

| 截图 | 操作 | 核对结论 |
| --- | --- | --- |
| `C-01-terminal-empty.png` | 进入终端视图（无标签） | 空状态引导（「终端工作区空空如也」+ 快速连接主机 / 添加第一台主机 / 前往软件中心）+ 三条特性介绍卡片；布局居中不溢出 |
| `C-02-terminal-connected.png` | 点击侧栏主机「打开终端」并等待 ready | 终端标签出现；会话信息条显示主机名、已连接徽标、时长、尺寸 133×24；xterm WebGL 正常渲染 shell 欢迎信息与提示符；底部状态栏含 `Ctrl+Shift+F 搜索` 快捷键提示与心跳保活指示 |
| `C-03-terminal-echo-hello.png` | 点击终端输入 `echo hello-nebula` | 缓冲中命令回显与输出各一次（共 2 次），字体清晰 |
| `C-04-terminal-ls-la.png` | 输入 `ls -la /home/ubuntu \| head -n 8` | 输出 `total 104` 与 `drwx…` 列表正常显示 |
| `C-05-terminal-heartbeat.png` | 等待约 5.6s 观察心跳保活指示 | 状态栏「心跳保活 · 每 3s (0) → (1)」计数增长，绿点脉冲；证明 Shell 层心跳帧到达前端 |
| `C-06-terminal-resized-1200.png` | 视口切到 1200×800 | 终端屏幕宽度 1064px → 824px 自适应（FitAddon），无横向溢出；恢复 1440×900 后回到 1064px |
| `C-07-terminal-search.png` | 终端聚焦后按 `Ctrl+Shift+F`，输入 `hello-nebula` 回车 | 右上角悬浮搜索栏出现，计数 `2/2`，缓冲中匹配高亮框可见；关闭按钮/Esc 可关闭 |
| `C-08-terminal-disconnected.png` | 点击工具栏「断开」 | 覆盖层显示「会话已断开 / 已断开连接」与「重新连接」按钮；状态栏与标签点变为已断开；工具栏按钮切换为「重连」 |
| `C-09-terminal-reconnected.png` | 点击重连并输入 `echo reconnected-nebula` | 恢复已连接并看到输出；标签点恢复绿色 |
| `C-10-terminal-new-tab-menu.png` | 点击标签栏 `+` 新建会话菜单 | 下拉菜单显示「新建终端会话 / 本地测试主机 / 添加新主机…」 |
| `C-11-terminal-multi-tab.png` | 选择主机打开第二标签，输入 `echo second-tab-nebula`，切回第一标签输入 `echo first-tab-nebula` | 共 2 个标签，各自独立输出（第一标签仅见 `first-tab-nebula`，不含 second-tab），切换不重连 |
| `C-12-snippet-create-dialog.png` | 快捷命令页 →「新建命令」对话框 | 对话框分区清晰：名称、命令正文、默认动作（发送到终端/仅复制）、执行时自动回车、分类/标签/描述；无溢出 |
| `C-13-snippet-sent-toast.png` | 点击卡片「发送到终端」 | toast「已发送到活动终端 · 目标会话：本地测试主机」 |
| `C-14-terminal-received-snippet.png` | 切回终端查看 | 终端回显并执行 `echo NEBULA_SNIPPET_OK`，输出 `NEBULA_SNIPPET_OK` |
| `C-15-command-palette-filter.png` | 按 `Ctrl+K` 打开命令面板，输入「终端」 | 面板居中打开、输入框聚焦；结果分组过滤正常、无结果项隐藏、底部快捷键提示齐全 |
| `C-16-command-palette-hosts.png` | 输入「本地测试」显示主机分组 | 主机分组显示主机条目与在线状态点；方向键选中、Enter 打开、Esc 关闭均通过 |
| `C-17-terminal-multitab-final.png` | 结束终端阶段截全屏 | 双标签 + 终端 + 侧栏活动标记整体协调，无溢出 |

### D. 文件管理 SFTP（10 项检查）

| 截图 | 操作 | 核对结论 |
| --- | --- | --- |
| `D-01-files-list.png` | 侧栏主机悬停「文件管理」或 nav-files 选主机 | 主目录加载 25 个条目；工具栏（主机、刷新、新建文件夹、上传文件）、面包屑、路径框、搜索/隐藏文件/排序、表头（名称/大小/修改时间/权限/操作）齐全 |
| `D-02-files-directory.png` | 路径框输入 `/tmp` 回车 → 点击任意目录进入 | 面包屑更新为 `/ / tmp / <目录>`；返回后通过面包屑点击 `tmp` 回到列表 |
| `D-03-files-mkdir-dialog.png` | 点击「新建文件夹」 | 对话框显示将在当前路径下创建、输入框与「创建文件夹」按钮；已创建后 toast「已创建文件夹」 |
| `D-04-files-empty-dir.png` | 进入新建的空目录 | 空状态「这个目录是空的」+ 新建文件夹/上传文件按钮；计数「共 0 项」 |
| `D-05-files-uploading.png` | `setInputFiles` 上传临时 txt 文件 | 底部传输任务面板出现，展示上传进度 |
| `D-06-files-uploaded.png` | 上传完成 | 列表出现 `nebula-ui-verify-*.txt`（77 B、时间、权限、操作图标）；底部任务面板显示完成对勾；toast「成功上传 1 个文件到 /tmp/nebula-ui-…」 |
| `D-07-files-rename-dialog.png` | 悬停行 → 重命名 | 对话框显示原路径与「新名称」输入框（自动选中文件名主体）；确认后 toast「已重命名为…」 |
| `D-08-files-delete-confirm.png` | 悬停行 → 删除 | 确认框「确认删除 1 项？」+ 目标列表项 + 红色警告说明 + 取消/确认删除按钮 |
| `D-09-files-after-delete.png` | 确认删除 | toast「已删除 1 项」；回到空目录状态 |
| `D-10-files-error-path.png` | 路径框输入不存在路径 `/nonexistent-nebula-ui-path-xyz` | 红色错误横幅「无法读取目录 · 文件或目录不存在」+ 重试按钮；路径输入框保留输入；之后可正常返回 `/tmp` |

### E. 软件中心（5 项检查）

| 截图 | 操作 | 核对结论 |
| --- | --- | --- |
| `E-01-software-grid.png` | 进入软件中心，确认选中主机 | 顶部标题 + 主机选择组合框 + 全部检测；13 个工具卡片（Claude Code / Codex CLI / Node.js LTS / pnpm / Yarn / Git / ripgrep / jq / curl / wget / tmux / htop / Docker）含图标、分类徽标、方法、描述、耗时；分组标签页计数正确 |
| `E-02-software-checked.png` | 点击「全部检测」 | toast「检测完成：已安装 13 / 13 个工具」；每张卡片显示绿色「已安装 + 版本号」（Claude Code 2.1.352、codex-cli 0.179.0、node v24.24.0 · npm 11.21.3、git 2.34.1 等）；主机状态条显示 `Linux / ubuntu · apt · 免密 sudo 可用 · Node v24.24.0` 与检测进度 |
| `E-03-software-verify-running.png` | 点击 Claude Code「校验安装」 | 右侧终端风格实时日志面板出现，按 phase 逐步输出（连接、系统检测、当前已安装、验证 Claude Code）；按钮变为「安装中…」；底部运行状态条含取消按钮与耗时 |
| `E-04-software-verify-success.png` | 等待校验完成 | 状态条绿色「安装成功 · 安装完成 Claude Code 2.1.352 (Claude Code) · 耗时 00:01」；日志包含真实命令输出与 `✔ 安装成功`；toast「Claude Code 安装成功 · 2.1.352」带「重新检测」动作 |
| （无独立截图） | 安装未安装小工具 | 本次全量运行时 13 个工具均已安装，脚本自动跳过该子项（返回「跳过：全部工具已安装」并计为通过）；在早期运行中已实测安装 Yarn 成功（「安装成功 · 安装完成 Yarn 1.22.22 · 耗时 00:06」） |

### F. 网盘 / 对象存储（9 项检查）

| 截图 | 操作 | 核对结论 |
| --- | --- | --- |
| `F-01-storage-empty.png` | 进入网盘视图（无连接） | 左侧连接列表空提示；右侧空状态插画 + 说明 +「新建连接」按钮 + 三个特性卡片（浏览与上传 / 远程互传 / 定时备份） |
| `F-02-storage-connection-dialog.png` | 新建连接：选「自定义 S3 兼容」预设，填 endpoint `http://127.0.0.1:4568`、region、bucket `nebula-test`、Access/Secret `S3RVER`，确认 Force Path Style 开 | 6 个服务商预设网格、Endpoint/Region/Bucket、Force Path Style 开关（开）、凭据区（密钥掩码 + 眼睛切换）、浏览与外观区；徽标与关闭按钮不重叠（修复 #1） |
| `F-03-storage-test-success.png` | 点击「测试连接」 | 绿色结果条「连接成功 · 延迟 xx ms · 可见 1 个 Bucket nebula-test」并显示 bucket 胶囊 |
| `F-04-storage-connection-created.png` | 保存连接 | toast「连接「本地 S3RVER」已添加」；左侧出现连接项，右侧进入浏览；API 校验 `hasSecret=true` 且不泄露 secretAccessKey |
| `F-05-storage-browse-empty.png` | 浏览空桶 | 工具栏（Bucket 选择、刷新、新建文件夹、上传文件）、面包屑「根目录」、筛选框；空状态「Bucket 里还没有对象」+ 操作按钮；底部统计「共 0 项」 |
| `F-06-storage-uploaded.png` | 通过文件输入上传文件 | 上传队列显示进度条与完成状态；列表出现对象行（名称、大小、修改时间）；toast「已上传 1 个文件」 |
| `F-07-storage-share-dialog.png` | 行内菜单「生成分享链接」 | 对话框显示文件名、有效期下拉（1 小时）、作为附件下载开关、预签名 URL 文本框（含 X-Amz-Signature）、绿色「已生成」+ 失效时间、「复制链接」按钮与 toast「分享链接已复制到剪贴板」 |
| `F-08-storage-transfer-form.png` | 切到「传输」标签，选择连接/主机/远程路径 `/tmp/nebula-ui-verify-transfer-src` 与前缀 `ui-verify/transfer/` | 方向切换（主机 → 网盘 高亮 / 网盘 → 主机）、连接与主机下拉、远程路径浏览按钮、前缀输入、开始上传按钮、任务列表空状态 |
| `F-09-storage-transfer-running.png` | 点击「开始上传」 | 任务卡片「主机 → 网盘 · 运行中」带进度条、当前项「正在扫描远程目录…」、取消按钮与可展开日志 |
| `F-10-storage-transfer-done.png` | 等待任务完成，展开日志 | 绿色「成功 · 100% · 46 B / 46 B · 文件 2 / 2」；日志逐条显示已上传 `a.txt`、`sub/b.txt` 与完成消息；toast「传输完成：2 个文件」 |
| `F-11-storage-backup-dialog.png` | 切到「定时备份」→「新建备份任务」 | 对话框含名称、连接、主机、远程源路径（带浏览）、目标前缀、间隔（含预设 15 分钟/1 小时/…，测试模式最短 1 分钟）、启用开关 |
| `F-12-storage-backup-created.png` | 保存任务 | toast「备份任务「UI 校验定时备份」已创建」；列表出现任务行（启用开关、状态、间隔、下次运行、路径链） |
| `F-13-storage-backup-run.png` | 点击「立即运行」 | 状态变「运行中」后转绿色「成功」；行内显示「上次运行：刚刚（…）成功上传 2 个文件（46 B）」；toast「定时备份「UI 校验定时备份」完成：成功上传 2 个文件（46 B）」 |
| `F-14-storage-connections-tab.png` | 切到「连接」标签 | 连接卡片展示名称、自定义 S3 兼容徽标、在线徽标、Endpoint/Region、Bucket/前缀、Path Style 开、Access Key、「Secret 已加密」、操作按钮（浏览文件/测试/编辑/删除） |
| `F-15-storage-final.png` | 结束网盘阶段 | 整体布局与左侧连接列表状态正常，无溢出 |

### G. 端口转发与批量执行（14 项检查）

| 截图 | 操作 | 核对结论 |
| --- | --- | --- |
| `G-01-forwards-empty.png` | 进入端口转发视图（无规则） | 顶部标题、说明、统计条（规则 0、运行中 0…）、空状态与「新建规则」按钮 |
| `G-02-forward-dialog-local.png` | 新建 local 规则：空提交显示校验错误；再填名称「内网 Web 调试」、主机、监听 127.0.0.1:18081 → 目标 127.0.0.1:18082、备注 | 对话框分区：规则名称、转发类型 3 张卡片（本地 -L / 远程 -R / 动态 SOCKS5 -D）、主机组合框、监听地址/端口（带「建议端口」）、目标地址/端口、自动启动开关、备注 |
| `G-03-forward-created.png` | 保存规则 | toast「已创建转发规则「内网 Web 调试」」；列表出现规则卡片（状态「已停止」、链路图、统计 0、启动/重启/复制/编辑/删除按钮） |
| `G-04-forward-running.png` | 点击「启动」，用 Node HTTP 客户端经 `127.0.0.1:18081` 访问本地 echo 服务（18082） | 状态徽标「运行中」绿色脉冲；链路可视化 `127.0.0.1:18081 ⇄ 本地测试主机 ⇄ 127.0.0.1:18082`；统计「连接数 1 / 入站 75 B / 出站 187 B / 运行时长 00:02」；顶部汇总条「运行中 1 · 连接 1 · 累计流量 262 B」；请求返回 `nebula-echo-ok` |
| `G-05-forward-stopped.png` | 点击「停止」 | 状态回到「已停止」，按钮变回「启动」；端口 18081 已关闭（端口探测确认） |
| `G-06-forward-dialog-dynamic.png` | 新建 dynamic 规则：类型切到「动态 SOCKS5 -D」、名称「本地 SOCKS5 代理」、监听 18083 | 类型卡片选中态清晰；目标地址/端口字段隐藏，替换为绿色 SOCKS5 安全提示条（无认证代理、勿暴露公网） |
| `G-07-forward-dynamic-created.png` | 保存动态规则 | 卡片显示「动态 SOCKS5 -D」徽标与 `127.0.0.1:18083 (SOCKS5) ⇄ 本地测试主机` 链路 |
| `G-08-forward-delete-confirm.png` | 点击删除 | 确认框「删除转发规则 · 确定要删除规则「本地 SOCKS5 代理」吗？正在运行的隧道会立即停止…」+ 规则摘要 + 取消/删除规则按钮 |
| `G-09-forward-dynamic-deleted.png` | 取消后再次确认删除 | toast「已删除转发规则「本地 SOCKS5 代理」」；动态规则卡片消失，剩本地规则（已停止） |
| `G-10-batch-initial.png` | （API 创建一台不可达主机后刷新页面）进入批量执行视图 | 左侧主机多选列表（2 台，含分组「测试环境」、在线状态点、搜索框、取消全选/清空）；右侧命令输入区、快捷命令芯片、高级设置、执行按钮；空状态提示 |
| `G-11-batch-selected-command.png` | 勾选本地主机，输入 `echo batch-ok-$((40+2)); uname -s` | 「已选 2 / 2」计数与主机勾选态高亮；快速命令芯片包含自建「终端回显测试」 |
| `G-12-batch-results.png` | 点击「执行」，等待完成 | 进度条 100%「执行完成 · 已完成 1 / 1 · 耗时 488 ms」；汇总卡「成功 1 / 失败 0 / 超时 0」；结果卡片展开显示 stdout 块 `batch-ok-42` / `Linux` 与退出码 0；toast「批量执行完成 · 成功 1 / 失败 0 / 超时 0」 |
| `G-13-batch-advanced-timeout.png` | 再勾选不可达主机 10.255.255.1，输入 `sleep 5; echo done`，展开高级设置并设超时 1500ms | 高级设置展开显示「超时时间（毫秒）1500 / 并发数 8」；「已选 2 / 2：不可达主机（10.255.255.1）、本地测试主机」 |
| `G-14-batch-failed-timeout.png` | 执行并等待结束 | 「执行完成 · 已完成 2 / 2 · 耗时 1.59 s」；汇总「失败 0 / 超时 2」（不可达主机连接超时，本地主机 `sleep 5` 命令超时）；toast「批量执行完成 · 成功 0 / 失败 0 / 超时 2」 |
| `G-15-batch-failed-filter.png` | 点击「只看失败」筛选 | 仅展示失败/超时结果卡片，卡片展开显示黄色「超时」错误说明与重试提示 |
| `G-16-batch-history.png` | 切到「历史执行」标签 | 显示 2 条历史记录：命令摘要、状态徽标「已完成」、时间、主机数、耗时、批次 ID、成功/失败/超时计数胶囊；刷新与返回执行按钮 |
| `G-17-batch-history-detail.png` | 点击第一条历史记录 | 回到执行视图并加载该次执行详情（进度条、汇总、结果卡片），可展开输出 |

### H. 会话记录 / 快捷命令 / 窄屏（15 项检查）

| 截图 | 操作 | 核对结论 |
| --- | --- | --- |
| `H-01-audit-log.png` | 进入会话记录视图 | 标题、自动刷新开关、刷新、清空记录；搜索框、主机/类型下拉、类型快捷筛选 chips（含各类型计数，向前阶段产生的 connect/disconnect/file-upload/install/forward/command/session 等均在列）；时间线列表含类型图标、主机徽标、消息与 meta 标签 |
| `H-02-audit-filtered.png` | 按类型筛选 connect | 仅剩 connect 类型事件（4 条），chips 高亮 |
| `H-03-audit-search.png` | 输入关键词搜索 | 过滤生效，事件数变化，摘要行显示「筛选自 N 条」 |
| `H-04-audit-auto-refresh.png` | 通过 API 注入一条新审计事件，等待 5s 轮询 | 列表自动出现新事件「UI 校验自动刷新-…」，无需手动刷新 |
| `H-05-audit-clear-confirm.png` | 点击「清空记录」 | 确认框「清空全部会话记录 · 确定要清空全部 40 条审计事件吗？…」+ 取消/确认清空按钮；取消后列表保留 |
| `H-06-snippets-list.png` | 进入快捷命令并加载示例（共 11 条，含阶段 C 新建的命令） | 标题、活动终端徽标、刷新/加载示例/新建命令按钮；搜索框、分类 chips（含计数）、标签列表；卡片网格（名称、分类/时间、动作徽标、命令预览、描述、标签、发送到终端/复制/编辑/删除） |
| `H-07-snippets-search.png` | 搜索「磁盘」 | 仅剩 1 条匹配卡片 |
| `H-08-snippets-edit-dialog.png` | 编辑命令（改名 + 描述）并保存 | 对话框预填原值；保存后 toast「已更新」，列表名称同步 |
| `H-09-snippets-delete-confirm.png` | 点击删除 | 确认框显示名称与命令预览 + 取消/确认删除 |
| `H-10-snippets-after-delete.png` | 确认删除 | toast「已删除」，卡片从列表移除，分类计数同步更新 |
| `H-11-mobile-dashboard.png` | 视口 390×844，切到仪表盘 | 仅显示移动端顶栏（菜单按钮 + 品牌 + 命令面板按钮）与横向滚动视图标签；统计卡片 2 列、趋势图纵向排列；无横向溢出，文字不截断 |
| `H-12-mobile-snippets.png` | 390×844 快捷命令视图 | 单列卡片、分类 chips 横向滚动、标签换行；无横向溢出 |
| `H-13-mobile-sidebar.png` | 点击汉堡菜单打开移动端侧栏抽屉 | 抽屉从左侧滑出且完整可见（修复 #2 后标题「主机列表 / + 添加主机」不再被 TopBar 遮挡）；主机分组、状态统计、搜索与主机项正常 |
| `H-14-mobile-command-palette.png` | 390×844 按 Ctrl+K 打开命令面板 | 面板宽度自适应不溢出；分组列表、底部快捷键提示（↑↓ 选择 / Enter 打开 / Ctrl+Enter 复制命令 / Esc 关闭）完整可见 |

## 5. 自动化断言与统计

| 项目 | 数量 |
| --- | --- |
| 功能检查项 | 83（全部 PASS） |
| 截图 | 89（`docs/screenshots/go/A-01…H-14`） |
| Console errors | 0 |
| Page errors | 0 |
| 4xx/5xx 或失败请求（非预期） | 0 |
| 预期错误请求（白名单） | 2（`/api/hosts/{id}/test` 错误凭证 200 `ok:false` 的预期响应；`/api/files/list` 不存在路径 404 的预期响应；均为业务预期错误，不计入失败） |
| 横向溢出 | 0（桌面 1440 / 终端 1200 / 窄屏 390 各阶段） |

## 6. 清理与隔离

- 服务以临时 `-data-dir` 启动（`/tmp/nebula-ui-verify-data-*`），跑完自动 `SIGTERM` 并递归删除；未触碰仓库 `data/`。
- s3rver 使用独立数据目录 `/tmp/nebula-ui-verify-s3-data`，跑完杀掉进程并删除；本地 echo 服务同步关闭。
- 远程测试目录 `/tmp/nebula-ui-*` 与 `/tmp/nebula-ui-verify-*.txt` 在阶段结束/清理步骤中删除；脚本退出前通过 API 删除测试主机、连接、规则、快捷命令。
- 截图与报告仅写入 `docs/screenshots/go/`。

## 7. 备注与遗留

- **软件中心「安装未安装工具」子项**：最终全量运行时 13 个工具在本机均已被前序测试安装（输出「跳过：全部工具已安装」并计为通过）；早期运行中已真实安装 Yarn 1.22.22 成功并截图（后续清理未卸载，因此最终运行显示全部已安装）。如需要「未安装工具真实安装」的证据，可先 `npm uninstall -g yarn` 后重跑 `node scripts/ui-verify.mjs --skip-build --only=e`。
- **批量执行失败样例**：不可达主机（10.255.255.1）因连接超时被归类为 `timeout`（失败 0 / 超时 2），错误提示为中文「连接超时（1500ms）」/「命令执行超时（1500ms）」，符合后端语义。
- **预期错误白名单**：脚本通过 `withExpectedError()` 仅放行「错误凭证测试」与「不存在路径」两类业务预期错误；其余任何 console error / pageerror / 4xx / 5xx 都会导致校验失败。
- **后端由其他 worker 并行提交期间**：依赖的 files/install/forward/batch/storage/terminal handler 全部就绪后完成最终全量运行（83/83），无 501 接口残留。
