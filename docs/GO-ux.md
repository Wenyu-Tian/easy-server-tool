# GO-ux — 体验增强：SFTP 在线编辑/预览/chmod/压缩解压、SSH config 导入导出、主机备份、终端广播

> Worker W4 交付文档。分支 `ubuntu/w4-ux`（基线 `d5c2949`，含 nginx 面板与 tmux 右键菜单；本 worktree 不含 `internal/plugins/**` 的提交版本，构建验证时见「基线说明」）。
> 所有改动均为**新增文件优先**，共享文件改动点集中在文末「共享文件改动点」一节。

## 1. 功能总览

| 模块 | 能力 | 主要文件 |
| --- | --- | --- |
| SFTP 在线编辑与预览 | 文本/代码/脚本/配置只读预览（CodeMirror 6 高亮 + 行号 + 换行/复制/下载）+ 图片内联预览 + 二进制定性信息卡片；在线编辑器（CodeMirror 6，多语言、查找替换、跳转行、注释、多光标、矩形选择、折叠、自动补全、JSON 语法诊断、Ctrl+S 保存、只读/超大文件保护、未保存关闭确认、全屏、缩进设置、状态栏） | `internal/api/files_ops.go`、`components/panels/files/FilePreviewDialog.tsx`、`FileEditorDialog.tsx`、`CodeEditorCore.tsx`、`fileEditorLanguage.ts`、`editorPrefs.ts` |
| chmod | 9 个 rwx 复选框 + 八进制输入 + 预设 644/755/600/700，实时显示 `-rwxr-xr-x` 与 `755` | `internal/api/files_ops.go`、`components/panels/files/FileOpsDialogs.tsx` |
| 压缩/解压 | 多选压缩为 `.tar.gz`（或名称以 `.zip` 结尾时用 zip，自动检测远端 tar/gzip/zip/unzip 回退）；解压 `.zip/.tar.gz/.tgz/.tar/.tar.bz2/.tar.xz`，默认同目录去后缀子目录，路径穿越校验，1GB 上限提示 | `internal/api/files_ops.go`、`FileOpsDialogs.tsx` |
| 复制到 | 文件/目录递归复制（保留权限，符号链接按链接复制） | `internal/api/files_ops.go`（`POST /api/files/copy`） |
| SSH config 导入 | `~/.ssh/config` 解析（Host 多别名、通配符跳过+默认值继承、HostName/User/Port/IdentityFile、ProxyJump/ProxyCommand 警告忽略）；粘贴/上传/读取服务端本机 `~/.ssh/config`；可编辑预览表格、统一私钥、选择性勾选；批量导入（同名 skip、失败项收集） | `internal/api/hosts_io.go`、`lib/sshconfig.ts`、`components/hosts/ImportHostsDialog.tsx` |
| 主机导出/备份 | 明文导出（不含任何密钥字段）与含密钥加密导出（scrypt(N=32768,r=8,p=1) + AES-256-GCM，口令派生）；备份导入（加密/明文、skip/overwrite、错误口令中文 400）；新 DATA_DIR 实例恢复后私钥可直接连接 | `internal/api/hosts_io.go`、`internal/store/hosts_import.go`、`components/hosts/HostBackupDialogs.tsx` |
| 终端广播输入 | 已连接标签 ≥2 时可用；开启后活动标签的键盘输入、粘贴、快捷命令/右键发送的命令同时写入所有其他已连接标签；顶部提示条 + Esc/再次点击关闭 | `components/terminal/terminalBroadcast.ts`、`TerminalPane.tsx`、`TerminalWorkspace.tsx`、`ConsoleShell.tsx` |

## 2. 所用代码编辑器：CodeMirror 6

- **为什么是 CodeMirror 6**：体积小、原生 ESM、Vite 8 零配置、无需 worker；编辑器内核 `CodeEditorCore.tsx` 通过 `React.lazy(() => import("./CodeEditorCore"))` 按需加载（构建产物 `CodeEditorCore-*.js` ≈ 54 KB / gzip 18 KB），不会进入主包。各语言包在 `fileEditorLanguage.ts` 内通过动态 `import()` 按需加载。
- **新增 npm 依赖**（`package.json` / `package-lock.json`）：`codemirror`、`@codemirror/state`、`@codemirror/view`、`@codemirror/language`、`@codemirror/commands`、`@codemirror/search`、`@codemirror/autocomplete`、`@codemirror/lint`、`@codemirror/theme-one-dark`、`@codemirror/lang-javascript`、`@codemirror/lang-python`、`@codemirror/lang-json`、`@codemirror/lang-yaml`、`@codemirror/lang-markdown`、`@codemirror/lang-html`、`@codemirror/lang-css`、`@codemirror/lang-sass`、`@codemirror/lang-sql`、`@codemirror/lang-xml`、`@codemirror/lang-cpp`、`@codemirror/lang-java`、`@codemirror/lang-go`、`@codemirror/lang-php`、`@codemirror/legacy-modes`。
  - 说明：`@codemirror/lang-shell` 在 npm 上不存在（404），Shell 使用 `@codemirror/legacy-modes/mode/shell`；Ruby/Lua/Rust/Properties(ini/conf/cfg/env/dockerfile/nginx/toml/powershell/perl) 同样通过 legacy-modes 提供。
- **语言自动识别**（扩展名 + 完整文件名 + 内容嗅探）：
  `sh/bash/zsh/ksh/fish`、`py`、`js/mjs/cjs`、`ts/mts/cts`、`jsx`、`tsx`、`json/jsonc`、`yaml/yml`、`md/markdown`、`html/htm/vue/svelte`、`css/scss/sass/less`、`sql`、`xml/svg`、`go`、`c/c++/h/hpp`、`java/kt/scala/groovy`、`php`、`rb`、`lua`、`rs`、`pst1/psm1`、`pl/pm`、`toml`、`ini/cfg/properties`、`env`、`.env`/`.env.*`、`.gitconfig`/`.npmrc`/`.profile`/`.bashrc`/`.zshrc`/`.pydistutils.cfg`/`.editorconfig` 等隐藏配置文件、`dockerfile`/`Containerfile`、`Makefile`、`*.conf`（内容含 `server/location/upstream/http/events/listen/server_name/proxy_pass` 等关键字或位于 nginx 目录时用 nginx 模式，否则 properties）、无扩展名文件按 `#!` shebang 嗅探；未知纯文本 `plaintext`。
- **编辑能力**：
  - 行号、当前行高亮、括号匹配、自动闭合括号（可关）、自动缩进（可关）、Tab/Shift+Tab 缩进（宽度 2/4/8 与 空格/Tab 可配，持久化到 localStorage `nebula:editor-prefs:v1`）、代码折叠与折叠 gutter、多光标（Alt/Mod 点击、Ctrl+D 选下一个匹配）、矩形选择（Alt+拖拽）、撤销/重做、查找替换面板（Ctrl+F / Ctrl+H，区分大小写/正则/全词/替换/全部替换/全选匹配）、跳转到行（Ctrl+G / Alt+G）、注释切换（Ctrl+/，工具栏亦有按钮）、选区匹配高亮、高亮尾随空白、关键字补全（各语言常用关键字；JSON 等由语言包内置）、JSON 语法诊断（lint gutter + 波浪下划线错误提示）、深色 oneDark + NEBULA 主题微调。
  - 文件功能：Ctrl+S/Cmd+S 保存（编辑器内与全局兜底）、保存按钮 loading、未保存关闭确认（继续编辑 / 放弃修改并关闭 / 保存并关闭）、重新加载确认、只读模式（二进制 → 占位 + 提示条 + 保存禁用；>2MB → 截断只读提示条）、全屏切换、复制全部、换行开关、状态栏（行列/选区字符数/语言/编码·换行符/大小·行数/已保存·已修改·只读）、保存失败错误横幅（中文原因，保留编辑器内容）。
  - 兼容 testid：编辑区容器保留 `file-editor-textarea`（`data-testid` 挂在 CodeMirror 宿主 div 上，另附 `data-language` / `data-readonly`）。

## 3. 后端 API（Go）

路由注册在 `internal/api/server.go` 的 `routes()`（+14 行）。

### 3.1 SFTP 文件操作 — `internal/api/files_ops.go`

| 方法 & 路径 | 请求 | 响应 | 说明 |
| --- | --- | --- | --- |
| `GET /api/files/read` | query: `hostId`, `path`, `maxBytes`（默认 262144，硬上限 4MiB） | `{path,name,size,content,truncated,binary,mode,permissions}` | 含 NUL 或非 UTF-8 → `binary:true`、`content:""`；超过 maxBytes 截断并 `truncated:true`（裁掉不完整 UTF-8 尾字节）；不存在 404；目录 400 |
| `POST /api/files/write` | `{hostId, path, content, encoding?:"utf-8"}` | `{ok, path, size, mode, permissions}` | 上限 2MiB（413 中文）；写同目录 `.nebula-tmp_*.part` 临时文件 → chmod 原权限 → `PosixRename`（回退 `Rename`；已有目标且服务器不支持覆盖时退化为先删后改名；写入前解析符号链接目标）→ 再次 chmod 兜底；保留原权限（原文件权限为 0 时用 644）；审计 `file-upload` 消息「保存文件 …」（meta.action=save） |
| `POST /api/files/chmod` | `{hostId, path, mode}` | `{ok, path, mode, modeNumeric, permissions}` | mode 接受 3/4 位八进制字符串（`755`/`0644`/`0o700`）或数字：3–4 位且仅含 0–7 的数字按八进制数字序列解释（`755`→0o755），其它数字按原始权限位（`493`→0o755）；范围 0–07777；非法 400、不存在 404；审计类型 `file-chmod`（同时已在 `lib/audit-shared.ts` 注册中文标签「权限」，旧 UI 对未知类型也有通用展示） |
| `POST /api/files/compress` | `{hostId, paths:[], name?}` | `{ok, path, name, size, format}` | 路径必须非空、非 `/`、同一父目录；名称经 `ValidateName`；默认 `<单名>.tar.gz` 或 `<父目录名>.tar.gz`；`.tar.gz/.tgz` → `tar -czf <out> -C <parent> -- <basenames...>`（检测 tar+gzip）；`.zip` → `cd <parent> && zip -r -q <out> ./<basenames...>`（检测 zip）；已存在 409；缺失 404；审计 `file-compress` |
| `POST /api/files/extract` | `{hostId, path, dest?}` | `{ok, dest, format, path}` | 支持 `.zip`(unzip -Z1/-o -q -d) / `.tar.gz|.tgz`(tar -tzf/-xzf) / `.tar`(-tf/-xf) / `.tar.bz2|.tbz2|.tbz`(-tjf/-xjf) / `.tar.xz|.txz`(-tJf/-xJf)；默认 dest 为同目录去后缀子目录；目标不存在用 `mkdir -p` 创建；**先列出条目并拒绝绝对路径、盘符、`..` 穿越**；压缩包 >1GB → 413 中文提示；缺失 404；目录 400；审计 `file-extract` |
| `POST /api/files/copy` | `{hostId, paths:[], destDir}` | `{ok, copied, failed:[{path,error}]}` | 递归复制目录/文件/符号链接到已存在的 destDir（同名覆盖、保留权限，不复制到自身/子目录）；审计 `file-upload`（meta.action=copy） |

### 3.2 SSH config 解析 / 批量导入 / 导出备份 — `internal/api/hosts_io.go`（+ `internal/store/hosts_import.go`）

| 方法 & 路径 | 请求 | 响应 | 说明 |
| --- | --- | --- | --- |
| `POST /api/hosts/parse-ssh-config` | `{text}` | `{hosts:[{name,alias,host,port,username,identityFile,proxyJump,proxyCommand,warnings}], warnings:[]}` | 与前端 `lib/sshconfig.ts`（`parseSSHConfig`）规则一致；`Host a b` 展开为多条；含 `* ? !` 的通配符块跳过并给文件级警告、其 User/Port 作为默认值继承（按首次出现优先）；ProxyJump/ProxyCommand 逐主机警告并忽略；默认 port 22 / user root / host=alias |
| `GET /api/hosts/ssh-config-local` | — | `{path, exists, content, keys:[{path, content}]}` | 读取控制台服务所在机器的 `~/.ssh/config`；对于 IdentityFile 指向 `~/.ssh` 内的私钥文件（含 `PRIVATE KEY`，≤64KB）一并返回内容用于自动填充（不写日志/审计） |
| `POST /api/hosts/import` | `{hosts:[{name,host,port,username,authType,password?,privateKey?,passphrase?,group?,color?,notes?}], skipExisting?:true, defaultAuthType?}` | `{ok: imported>0, imported, skipped, failed:[{name,error}], hosts:[HostPublic]}` | 默认 group「导入」；允许暂缺凭据的主机（`hasKey/hasPassword` 如实为 false）；**冲突键为大小写不敏感的主机名**（同批次内也按名称去重；SSH 多别名指向同一 HostName:Port 不会被误判重复）；`skipExisting=false` 时同名仍会新增；失败项收集不中断；审计 `host`「批量导入 N 台主机」 |
| `GET /api/hosts/export?format=json` | `includeSecrets=1` → 400（需 POST） | `{version:1, exportedAt, encrypted:false, hosts:[HostPublic]}` | 仅公开字段（`hasKey` 等布尔标记），不含 password/privateKey/passphrase 字段与任何密钥明文；审计 `host`「导出主机配置」 |
| `POST /api/hosts/export` | `{includeSecrets?:bool, hostIds?:[], passphrase?}` | 不含密钥：同 GET；含密钥：`{version:1, exportedAt, encrypted:true, kdf:"scrypt", salt, nonce, ciphertext, count}` | 含密钥必须提供非空口令（400）；读取解密后的主机记录序列化为 JSON，用 scrypt(N=32768,r=8,p=1, keylen=32,salt16) + AES-256-GCM(random 12B nonce) 加密整体 payload，Base64 输出；信封不含明文主机信息；审计 `host` |
| `POST /api/hosts/import-backup` | `{data: <导出 JSON 对象或字符串>, passphrase?, mode?:"skip"|"overwrite"}`（兼容 `skipExisting`） | `{ok, imported, updated, skipped, failed:[], hosts, mode}` | `encrypted:true` 时用口令解密（缺口令 / 错误口令 / 篡改 → 400 中文「口令错误或备份数据已损坏，无法解密」等）；明文备份创建的主机无凭据（hasKey/hasPassword=false）；overwrite 同名主机覆盖字段，备份中无密钥时保留原同类型凭据；保留 group/color/notes/port/username/authType/密钥/passphrase；审计 `host` |

> 导出备份文件不含 `HostPublic.id`、`lastStatus` 等运行态字段；去重按名称（不区分大小写）。

## 4. 前端文件清单

新增：
- `lib/sshconfig.ts` — 浏览器端 SSH config 解析器（`parseSSHConfig` / `splitSSHFields` / `hasSSHWildcard` / `expandHome`）
- `components/panels/files/fileEditorLanguage.ts` — 语言识别（`detectLanguage`）与惰性语言扩展加载（`loadLanguageExtension`）
- `components/panels/files/editorPrefs.ts` — 编辑器偏好（tab 宽度/空格/Tab/换行/行号/自动缩进/自动闭合）localStorage 持久化
- `components/panels/files/CodeEditorCore.tsx` — CodeMirror 6 内核（默认导出，React.lazy 加载）
- `components/panels/files/FilePreviewDialog.tsx` — 预览对话框（文本只读 CodeMirror / 图片 `<img>` inline / 二进制信息卡片）
- `components/panels/files/FileEditorDialog.tsx` — 在线编辑器对话框（默认导出 + 具名导出）
- `components/panels/files/FileOpsDialogs.tsx` — `ChmodDialog` / `CompressDialog` / `ExtractDialog` / `CopyMoveDialog` 及工具函数（`formatModeSymbolic` / `parseModeInput` / `modeToOctal` / `defaultExtractDest` 等）
- `components/hosts/ImportHostsDialog.tsx` — 导入 SSH 配置对话框
- `components/hosts/HostBackupDialogs.tsx` — `HostExportDialog` / `HostImportBackupDialog`
- `components/terminal/terminalBroadcast.ts` — 广播输入 dispatcher（`setBroadcastDispatcher` / `emitTerminalInput`）
- `internal/api/files_ops.go`、`internal/api/hosts_io.go`、`internal/api/ux_test.go`、`internal/store/hosts_import.go`

修改（共享文件，详见 §6）：`internal/api/server.go`、`lib/audit-shared.ts`、`components/panels/files/FileManager.tsx`、`components/layout/Sidebar.tsx`、`components/layout/ConsoleShell.tsx`、`components/terminal/TerminalPane.tsx`、`components/terminal/TerminalWorkspace.tsx`、`package.json`、`package-lock.json`。

## 5. UI 入口与 data-testid 清单

### 5.1 文件管理（`FileManager.tsx`）
- 行内悬浮按钮（保留原有 download/rename/copy/delete 的 testid 与行为不变）：
  - `file-row-preview`（预览，仅文件）、`file-row-edit`（在线编辑，仅文件）、`file-row-more`（更多操作 → 打开同一右键菜单：权限/解压/压缩/复制到…）；移动端（<640px）隐藏下载/重命名按钮，改由「更多」/右键菜单触达
  - 行右键菜单 `file-row-ctx-menu`（复用 `components/common/ContextMenu`）：`file-action-preview`、`file-action-edit`、`file-action-chmod`、`file-action-extract`（仅压缩包）、`file-action-compress`、`file-action-copy`、`file-action-delete`；双击文件 = 预览
- 批量选择栏：`file-batch-preview` / `file-batch-edit` / `file-batch-chmod` / `file-batch-extract`（单选时）、`btn-file-compress`（压缩为 .tar.gz）、`file-batch-copy`（复制到…）、`file-batch-delete`
- 预览对话框：`file-preview-dialog`、`file-preview-body`、`file-preview-loading`、`file-preview-error`、`file-preview-text`（只读 CodeMirror，含 `data-language`）、`file-preview-image`（`<img>`，src 含 `inline=1`）、`file-preview-binary`、`file-preview-truncated`、`file-preview-notice`、`btn-file-preview-wrap`、`btn-file-preview-copy`、`btn-file-preview-reload`、`btn-file-preview-download`、`btn-file-preview-edit`、`btn-file-preview-close`、`btn-file-preview-binary-download`
- 编辑器对话框：`file-editor-dialog`（`data-fullscreen`/`data-readonly`/`data-dirty`）、`file-editor-toolbar`、`file-editor-body`、`file-editor-textarea`（CodeMirror 宿主，`data-language`/`data-readonly`）、`file-editor-loading`、`file-editor-load-error`、`file-editor-binary`、`file-editor-readonly-banner`、`file-editor-readonly-badge`、`file-editor-unsaved-badge`、`file-editor-error`、`file-editor-saved-flash`、`file-editor-status`、`file-editor-position`、`file-editor-language`、`file-editor-encoding`、`file-editor-size`、`file-editor-dirty`、`btn-file-editor-save`、`btn-file-editor-search`、`btn-file-editor-replace`、`btn-file-editor-goto`、`btn-file-editor-undo`、`btn-file-editor-redo`、`btn-file-editor-comment`、`btn-file-editor-wrap`、`btn-file-editor-copy`、`btn-file-editor-reload`、`btn-file-editor-indent`、`btn-editor-tabsize-2/4/8`、`btn-editor-insert-spaces`、`btn-editor-insert-tabs`、`btn-editor-toggle-linenumbers`、`btn-editor-toggle-autoclose`、`btn-editor-toggle-autoindent`、`btn-file-editor-fullscreen`、`btn-file-editor-close`、`file-editor-close-confirm`、`file-editor-reload-confirm`、`file-editor-keep-editing`、`file-editor-discard`、`btn-file-editor-save-close`
- chmod 对话框：`file-chmod-dialog`、`file-chmod-preview`、`file-chmod-symbolic`、`file-chmod-octal`、`file-chmod-bit-0..8`、`input-file-chmod-mode`、`file-chmod-preset-644/755/600/700`、`file-chmod-error`、`btn-file-chmod-confirm`
- 压缩对话框：`file-compress-dialog`、`input-file-compress-name`、`file-compress-error`、`btn-file-compress-confirm`
- 解压对话框：`file-extract-dialog`、`input-file-extract-dest`、`file-extract-error`、`btn-file-extract-confirm`
- 复制对话框：`file-copy-dialog`、`input-file-copy-dest`、`btn-file-copy-confirm`

### 5.2 导入 SSH 配置 / 导出 / 导入备份
- 侧栏：`btn-import-hosts`（标题旁图标按钮）、`btn-export-hosts`、`btn-import-backup`（侧栏底部）；三个入口在移动端抽屉侧栏同样存在
- 导入 SSH 配置：`import-hosts-dialog`、`import-sshconfig-text`、`import-sshconfig-file`、`btn-import-local-config`、`btn-import-parse`、`import-parse-error`、`import-config-warnings`、`input-import-group`、`check-import-skip-existing`、`import-shared-key`、`import-shared-passphrase`、`btn-import-apply-shared-key`、`import-preview-row-<i>`（`data-selected`/`data-alias`）、`import-preview-check-<i>`、`import-name-<i>`、`import-host-<i>`、`import-port-<i>`、`import-username-<i>`、`import-authtype-<i>`、`import-password-<i>`、`import-privatekey-<i>`、`btn-import-confirm`、`import-result-summary`
- 导出主机：`export-hosts-dialog`、`switch-export-secrets`、`input-export-passphrase`、`input-export-passphrase-confirm`、`btn-export-download`、`export-hosts-error`、`export-hosts-done`
- 导入主机备份：`import-backup-dialog`、`input-import-backup-file`、`btn-import-backup-choose`、`input-import-backup-passphrase`、`import-backup-mode-skip`、`import-backup-mode-overwrite`、`btn-import-backup-confirm`、`import-backup-file-error`、`import-backup-error`、`import-backup-summary`

### 5.3 终端广播输入
- `btn-term-broadcast`（标签栏右侧，`data-active`，仅当已连接标签 ≥2 时可用）、`term-broadcast-banner`、`btn-term-broadcast-off`
- 实现：`TerminalWorkspace` 注册 dispatcher；`TerminalPane` 通过 `sendInput`/`sendCommand` 包装器发送输入，开启广播时调用 `emitTerminalInput(tabId, data)` 写入其他 `state==="connected"` 标签的 `SessionClient.sendInput`，排除发起者自身，避免回环与重复。关闭方式：再次点击按钮、顶部提示条按钮、或焦点不在 xterm/输入框时按 Esc；当已连接标签少于 2 个时自动关闭。

## 6. 共享文件改动点（合并参考）

| 文件 | 改动 | 行数级 |
| --- | --- | --- |
| `internal/api/server.go` | `routes()` 内新增 14 条路由：`/api/hosts/import`、`/api/hosts/parse-ssh-config`、`/api/hosts/ssh-config-local`、`GET/POST /api/hosts/export`、`/api/hosts/import-backup`、`/api/files/read`、`/api/files/write`、`/api/files/chmod`、`/api/files/compress`、`/api/files/extract`、`/api/files/copy` | +14 |
| `lib/audit-shared.ts` | `AUDIT_TYPES` 增加 `file-chmod` / `file-compress` / `file-extract`；`AUDIT_TYPE_LABELS` 与 `AUDIT_TYPE_STYLES` 增加中文标签与配色（审计面板类型筛选会自动多出 3 项） | +7 |
| `components/panels/files/FileManager.tsx` | 行按钮（预览/编辑/更多）、右键菜单、批量栏按钮、4 个新对话框宿主；表格列在 <640px 响应式收窄（名称+操作）；其余既有 testid/行为不变（`file-row-download/rename/copy/delete`、`file-batch-delete` 等保留） | ~+300 |
| `components/layout/Sidebar.tsx` | props `onImportHosts?`/`onExportHosts?`/`onImportBackup?`；标题旁导入按钮、底部导出/导入备份按钮（可选 prop，未传时不渲染） | ~+65 |
| `components/layout/ConsoleShell.tsx` | 状态 `terminalBroadcast` 与三个对话框开关；渲染 `ImportHostsDialog`/`HostExportDialog`/`HostImportBackupDialog`；向 `Sidebar`（桌面+移动）传 3 个回调；向 `TerminalWorkspace` 传 `broadcast`/`onBroadcastChange` | ~+90 |
| `components/terminal/TerminalPane.tsx` | prop `broadcast?`；`sendInput`/`sendCommand` 包装器（onData、Ctrl+Shift+V 粘贴、handlePaste、快捷命令、右键/tmux 发送命令全部走包装器） | ~+45 |
| `components/terminal/TerminalWorkspace.tsx` | props `broadcast?`/`onBroadcastChange?`；注册 dispatcher；广播按钮 + 提示条 + Esc 关闭；向 `TerminalPane` 传 `broadcast` | ~+110 |
| `package.json` / `package-lock.json` | 新增 CodeMirror 6 相关依赖（见 §2） | 依赖 |
| `cmd/nebula/webui_dist/**` | 由 `npm run build:web` 生成（`.gitignore` 忽略，未提交） | — |

## 7. 验证

### 7.1 构建与静态检查
| 命令 | 结果 |
| --- | --- |
| `go build ./...` | PASS（见基线说明） |
| `go vet ./internal/...` | PASS |
| `go test ./internal/...` | 本任务相关包全部 PASS（`api`、`store`、`crypto`、`installer`、`nginx`；含新增 `internal/api/ux_test.go`：SSH config 解析、chmod 模式解析、归档路径穿越、UTF-8 截断、备份加解密、导入/导出 HTTP 测试）。唯一失败为 `internal/plugins` 的 `TestSamplesAndURLInstall`（示例插件资源未随基线提交），属基线/插件 worker 范围，与 W4 无关 |
| `npx tsc --noEmit` | PASS |
| `npm run build:web` | PASS（`CodeEditorCore-*.js` 54.44 kB / gzip 17.89 kB，按需加载） |

**基线说明**：基线提交 `d5c2949` 的 `internal/nginx/*` 引用了尚未提交到该提交的 `internal/plugins/builtin` 包（主 worktree 中该包为未跟踪文件）。为使 `go build ./...` / 测试可执行，本次在 worktree 本地从主 worktree 复制了 `internal/plugins/`（含 `builtin/builtin.go` 及插件管理器源码）用于编译验证；**`internal/plugins/` 不属于本任务的提交内容，未纳入 W4 提交**（协调者主工作树中已有该包）。

### 7.2 后端验证 `scripts/verify-ux.mjs`（`node scripts/verify-ux.mjs`）
启动临时 DATA_DIR 实例（3173 主实例 + 3175/3176 两个恢复用全新实例；本地 127.0.0.1 SSH ubuntu + ~/.ssh/id_ed25519）：

```
==== UX backend verify: 22 passed, 0 failed ====
```
覆盖：文本 write/read 一致、maxBytes 截断（UTF-8 前缀完整）、不存在 404、二进制 `\x00` → `binary:true`、chmod 755 后覆盖写仍 755 且无临时文件残留、>2MB → 413、上级目录不存在 404、文本/PNG inline 下载 200、chmod 755/600/750/493(→755)/非法 400/不存在 404、tar.gz 与 zip 压缩解压内容一致 + 默认名 + 根目录/空/非法名/重名/不存在/非压缩包/路径穿越 zip 拒绝、`/api/files/copy` 目录与文件复制、SSH config 解析（通配符跳过 + 默认值继承 + 多别名 + ProxyJump 警告 + ProxyCommand 警告）、批量导入（2 有效 + 1 同名 skip + 1 校验失败；导入后连接测试成功；重复导入 skip）、`ssh-config-local` 状态、明文导出无密钥字段与私钥明文、加密导出信封（scrypt/AES-GCM）、同实例明文导入全 skip、错误/缺失口令 400 中文、全新实例加密备份恢复 + 私钥连接测试成功、全新实例明文备份导入 hasKey/hasPassword 均为 false + overwrite 更新、审计类型与消息（保存文件/批量导入/导出主机配置/file-chmod/file-compress/file-extract）、清理临时文件与进程。

### 7.3 Playwright UI 验证 `scripts/verify-ux-ui.mjs`（`node scripts/verify-ux-ui.mjs`）
```
==== UX UI verify: 16 passed, 0 failed ====
console error 0 / pageerror 0 / 失败请求 0
```
覆盖：文本预览（CodeMirror 只读、行号、48 个高亮 token、换行切换、复制 toast）、预览→编辑跳转、编辑器（Shell 高亮、状态栏、Ctrl+F 查找 3 处匹配 + 替换面板）、修改后 Ctrl+S 保存（toast、脏标记清除、权限保留、远端内容校验）、未保存关闭确认 & 重新加载确认、JSON 语法诊断 lint 标记（撤销后清除）、行右键菜单入口（预览/编辑/权限/压缩/复制到/删除）、图片 inline 预览（120×72）+ 二进制信息卡片 + 二进制编辑只读、chmod 对话框（预设/复选框联动/确认后列表权限 `-rwxr-xr-x`）、多选压缩 .tar.gz → 解压确认 → 内容一致、导入 SSH 配置 4 台（通配符/ProxyJump 警告、私钥填写、列表出现、连接测试成功）、导出加密备份下载并校验信封、导入备份（错误口令中文报错 → 正确口令恢复 1 台并连接测试成功）、广播输入（2 个已连接标签，输入 `echo broadcast-ok`，两标签缓冲区均出现 2 次输出）、窄屏 390×844 预览/编辑/chmod 对话框无溢出。

### 7.4 截图清单（`docs/screenshots/ux/`，均已人工 Read 核对）
| 文件 | 内容 |
| --- | --- |
| `01-file-preview-text.png` | 文本/脚本只读预览（Shell 高亮 + 行号 + 只读/自动换行状态栏） |
| `02-file-editor.png` | CodeMirror 6 编辑器：Shell 高亮、查找替换面板高亮匹配、保存成功 toast、状态栏（行列/选区/Shell/UTF-8·LF/大小·行数/已保存） |
| `03-file-preview-image.png` | 图片 inline 预览（120×72、文件信息与权限） |
| `04-file-chmod.png` | 权限对话框（`-rwxr-xr-x`、`755`、9 个 rwx 复选框、预设） |
| `05-file-compress-extract.png` | 解压确认对话框（默认目标目录） |
| `05a-file-compress-dialog.png` | 压缩对话框（多选 → `.tar.gz`） |
| `05b-file-compress-result.png` | 压缩并解压后的目录列表（`bundle.tar.gz` 与 `bundle/`） |
| `06-import-sshconfig.png` | 导入 SSH 配置对话框（文本域、通配符警告、统一私钥、解析预览） |
| `07-import-result.png` | 导入结果摘要（成功导入 4 台 / 跳过 0 / 失败 0）+ 预览行 |
| `08-export-hosts.png` | 导出主机对话框（含密钥开关 + 口令确认） |
| `09-import-backup.png` | 导入备份对话框（加密信封识别、口令、冲突处理、摘要：新增 1/更新 0/跳过 1/失败 0） |
| `10-broadcast.png` | 广播输入开启：顶部提示条 + 活动标签执行 `echo broadcast-ok` |
| `11-mobile-files.png` | 窄屏 390×844 编辑器对话框（工具栏换行、保存按钮可见、无溢出） |
| `report.json` | UI 验证结构化报告 |

### 7.5 回归
| 脚本 | 结果 |
| --- | --- |
| `scripts/verify-files.mjs`（独立实例 :3198，`BASE_URL`） | PASS 33 / FAIL 0 |
| `scripts/ui-verify.mjs --skip-build --only=d`（文件管理阶段） | 通过 13 / 失败 0；Console errors 0，Page errors 0，失败请求 0 |
| `scripts/verify-core.mjs` | 28 PASS / 0 FAIL / 0 SKIP，结果 PASS |

## 8. 已知限制 / 说明
- 压缩/解压在远端通过 SSH `Exec` 调用 `tar` / `gzip` / `zip` / `unzip` 实现；远端缺少对应命令时返回 400 中文提示（不自动回退格式，由用户改用 `.tar.gz` 或 `.zip`）。
- ProxyJump / ProxyCommand 暂不支持导入，解析时逐主机警告并忽略。
- 备份去重与 `skipExisting` 以不区分大小写的主机名为准（保证 SSH config 多别名指向同一地址时可同时导入）。
- `GET /api/hosts/export?includeSecrets=1` 被拒绝（400），含密钥导出只能通过 `POST /api/hosts/export` 并携带口令，避免密钥经 GET/日志泄露。
- 预览上限：文本 256KB（超出截断提示），图片 10MB；编辑上限 2MB（超出只读提示）；解压压缩包上限 1GB。
- 广播输入不转发终端 resize，各标签保持自身尺寸；广播仅在 `state === "connected"` 的标签间生效。
