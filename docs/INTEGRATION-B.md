# 集成说明（Worker B — SFTP 文件管理 + 软件中心）

> 本文档由 Worker B 维护，说明后端模块、API 约定、前端组件导出与 props、测试选择器与验证方式。

## 1. 文件清单

### 服务端库（`lib/panels/`）
| 文件 | 说明 |
| --- | --- |
| `lib/panels/sftp.ts` | SFTP 工具：`withSftp(hostId, fn)`（复用 `@/lib/ssh` 的 `withSsh`）、`FilesApiError`、`describeSftpError`、`normalizeRemotePath`、`validateName`、`safeDeleteTree`（递归删除，不跟随符号链接）、`collectTree`（打包遍历）、`modeToPermissions` |
| `lib/panels/session.ts` | `openSftpSession(hostId)`：为流式下载/打包/上传提供显式生命周期管理的 SSH+SFTP 会话（`close()` 同时关闭 SFTP 与 SSH） |
| `lib/panels/streams.ts` | `nodeToWebStream`（Node 流→Web ReadableStream，取消时销毁远端流）、`lazySftpReadStream`（惰性打开远端文件句柄） |
| `lib/panels/multipart.ts` | 零依赖流式 multipart/form-data 解析器（边收边写远端，不整读进内存，支持逐文件错误回调） |
| `lib/panels/http.ts` | `requireHost`（校验 hostId 存在）、`toErrorResponse`（统一 `{error}` + 状态码）、`contentDisposition`（RFC 5987 中文文件名）、`audit`（转发 `emitAudit`） |
| `lib/panels/installer-catalog.ts` | 软件中心工具清单（纯数据，前后端共用）：13 个工具 + `toPublicTool`、`InstallStreamEvent` NDJSON 事件类型 |
| `lib/panels/installer.ts` | 平台检测（`detectPlatform`）、并发检测（`checkTools`/`checkToolsForHost`）、安装计划（`buildInstallPlan`：固定白名单命令，不拼接用户输入；npm 无 sudo 时回退 `~/.npm-global`；Node 缺失时用 nvm 安装 LTS）、流式执行（`execStreaming`，支持 AbortSignal/SIGTERM→SIGKILL 取消与超时） |
| `lib/panels/archiver.d.ts` | archiver v8 的最小类型声明（包本身未带 d.ts） |

### API 路由（`app/api/files/**`、`app/api/install/**`）
| 方法与路径 | 请求 | 响应 |
| --- | --- | --- |
| `GET /api/files/list?hostId=&path=&showHidden=0\|1` | `path` 省略/`.`/`~` 表示主目录；支持 `~/xxx` | `{ hostId, hostName, path, parent, home, isRoot, entries: [{ name, path, type: "file"\|"dir"\|"symlink"\|"other", size, mtime(ms), mode, permissions, isHidden, target? }], total }`；目录在前，按名称自然排序；UTF-8 名称正确 |
| `GET /api/files/download?hostId=&path=[&inline=1]` | 普通文件 | 流式响应（chunked），`Content-Disposition: attachment; filename="..."; filename*=UTF-8''...`，`Content-Type` 按扩展名推断 |
| `GET /api/files/zip?hostId=&path=` | 文件或目录（不支持 `/`） | 流式 zip（archiver 8 `ZipArchive`，保留目录/符号链接/中文文件名 UTF-8 标志）；上限 4000 项 / 16 层 |
| `POST /api/files/upload?hostId=&path=` | `multipart/form-data`，可多文件（字段名任意），另兼容 `?path` 省略时默认 `/` | `201`（全部成功）/`207`（部分失败）：`{ ok, count, uploaded: [{name,path,size}], failed: [{name,path,error}], results: [{name,path,size,ok,error?}] }`；文件名只取 basename 防穿越 |
| `POST /api/files/mkdir` | `{ hostId, path, name }` | `201 { ok, path, name }`；已存在 409，非法名 400，上级不存在 404 |
| `POST /api/files/rename` | `{ hostId, oldPath, newPath }` 或 `{ hostId, oldPath, newName }` | `{ ok, oldPath, newPath }`；目标已存在 409，不支持移动到自身子目录 |
| `POST /api/files/delete` | `{ hostId, paths: string[] }` | `{ ok, deleted, results: [{path, ok, error?}] }`；递归删除目录（不跟随符号链接）；禁止删除 `/` |
| `GET /api/install/tools` | — | `{ tools: ToolPublicInfo[], categories: [{id,label,count}] }` |
| `POST /api/install/check` | `{ hostId, toolIds? }`（也支持 `GET ?hostId=&toolIds=a,b`） | `{ hostId, hostName, checks: [{id, installed, version?, path?, detail?}], platform: {os,distro,pkgManager,sudo,user,home,node?,nvm?}, checkedAt }`；单 SSH 连接并发检测 |
| `POST /api/install/run` | `{ hostId, toolId }`（toolId 必须在白名单内，否则 400） | `Content-Type: application/x-ndjson` 流，逐行 JSON：`{type:"meta",...}`、`{type:"status",phase:"connect"\|"check"\|"prep"\|"install"\|"verify"\|"done"\|"error"\|"cancel",message}`、`{type:"log",stream:"stdout"\|"stderr"\|"system",line}`、`{type:"done",ok,installed,version?,error?,cancelled?,durationMs}`；关闭连接/Abort 会终止远端进程 |

错误格式统一 `{ "error": "中文错误信息" }`（与 A 的 `lib/server/http.mjs` 一致），状态码：400 参数/白名单错误、403 权限、404 不存在、409 冲突、502 SSH/SFTP 失败、504 超时。

### 前端组件
- `components/panels/files/FileManager.tsx`
  - 导出：`export function FileManager(props: FileManagerProps)`（同时 `export default FileManager`）
  - Props：`{ hostId: string; hostName?: string; hosts?: HostPublic[]; initialPath?: string; onNotify?: (msg: string, type?: "info" | "success" | "error") => void }`
  - 说明：`hosts` 可选；当 `hosts` 多于 1 台时显示顶部主机下拉（`file-host-select`）。`onNotify` 缺省时直接使用 sonner。支持全页面板与嵌入终端侧栏（组件占满父容器，`min-h-[420px]`，内部滚动）。
- `components/panels/software/SoftwareCenter.tsx`
  - 导出：`export function SoftwareCenter(props: SoftwareCenterProps)`（同时 `export default SoftwareCenter`）
  - Props：`{ hosts?: HostPublic[]; hostId?: string; defaultHostId?: string; onNotify?: ... }`
  - 说明：未传 `hosts` 时自行 `GET /api/hosts`；`hostId` 变化会同步选中主机；切换主机自动检测。
- 辅助：`components/panels/files/fileUtils.ts`、`kind-icons.tsx`、`components/panels/software/install-stream.ts`（NDJSON 流客户端）。

### 测试脚本
- `scripts/verify-panels.mjs`：真实 SSH（`ubuntu@127.0.0.1`）端到端 API 测试（28 项，含 SFTP 全部操作、中文/特殊字符文件名、zip 校验、检测版本、jq 流式重装、取消）。用法：`BASE_URL=http://127.0.0.1:<port> node scripts/verify-panels.mjs`。
- 截图：`docs/screenshots/B-*.png`。

## 2. 挂载方式（已与 ConsoleShell 对齐）
外壳 `components/layout/ConsoleShell.tsx` 已按以下方式挂载，无需额外改动：
```tsx
<FileManager hostId={filesHost.id} hostName={filesHost.name} hosts={hosts} onNotify={notifyFromPanel} />
<SoftwareCenter hosts={hosts} hostId={softwareHost?.id} defaultHostId={softwareHost?.id || hosts[0]?.id} onNotify={notifyFromPanel} />
```
若要嵌入终端会话侧栏，只需渲染 `<FileManager hostId={...} hostName={...} initialPath="/home/ubuntu" />` 并给容器一个确定高度（如 `h-full w-[380px]`）。组件宽度自适应，无固定像素宽度。

## 3. data-testid 约定
### 文件管理
`file-manager-root`、`file-host-select`（原生 select，值为主机 ID）、`file-refresh-button`、`file-new-folder-button`、`file-upload-button`、`file-upload-input`（隐藏 `input[type=file][multiple]`）、`file-up-button`、`file-home-button`、`file-breadcrumb`、`file-path-input`（回车跳转）、`file-go-button`、`file-search-input`、`file-hidden-toggle`、`file-occupy�`、`file-count`、`file-selection-bar`、`file-batch-delete`、`file-list`、`file-loading-skeleton`、`file-empty-state`、`file-search-empty`、`file-error-banner`、`file-drop-overlay`、`upload-progress-panel`、`upload-item[data-status]`、`upload-retry`、`upload-panel-restore`。
每行：`file-row`（`data-name`、`data-type="dir|file|symlink"`、`data-is-dir="true|false"`、`data-selected`），行内按钮 `file-row-download`、`file-row-rename`、`file-row-copy`、`file-row-delete`。
对话框：`mkdir-dialog`、`mkdir-input`、`mkdir-error`、`rename-dialog`、`rename-input`、`rename-error`、`delete-confirm-dialog`、`delete-target-list`、`delete-error`；确认按钮统一 `confirm-dialog-confirm`（输入框内按 Enter 也可提交）。

### 软件中心
`software-root`、`software-host-select`（自定义搜索组合框按钮，点击展开 `software-host-options`，选项 `software-host-option-<hostId>`；**不是** `<select>`）、`software-check-all`、`software-host-status`、`software-check-error`、`software-check-retry`、`software-summary`、`software-category-all|<id>`、`software-search-input`、`software-only-missing`、`software-grid`、`software-loading-skeleton`、`software-empty-state`。
工具卡片：`tool-card-<id>`（`data-installed`）、`tool-status-<id>`、`tool-install-<id>`（未安装显示「一键安装」，已安装显示「校验安装」：已在主机上存在时跳过重复下载，直接验证版本并返回 `done` 事件）。
日志面板：`install-log-panel`、`install-log`、`install-log-copy`、`install-log-close`、`install-log-restore`、`install-status-bar`、`install-cancel-button`、`install-retry-button`。完成状态条含文案「安装成功 · 安装完成」。

## 4. 审计
文件上传/下载/重命名/删除与安装成功/失败/取消均通过 `emitAudit`（`lib/server/auditBus.mjs`）上报，类型：`file-upload`、`file-download`、`rename`、`delete`、`install`。

## 5. 安全说明
- 工具命令全部来自静态清单（npm 包名/apt 包名固定），工具 ID 仅查白名单 Map；hostId 只查库；所有 shell 参数用单引号转义。
- 上传文件名取 basename 并拒绝 `/`、`\`、`..`、空字节；路径统一 `normalizeRemotePath`，禁止删除/打包 `/`。
- 下载/打包在客户端断开时销毁 SFTP 读流并关闭 SSH 连接；安装流取消时发送 SIGTERM，1.2–1.5s 后 SIGKILL 并关闭通道。
