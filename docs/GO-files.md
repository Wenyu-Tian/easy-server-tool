# Go 后端 — SFTP 文件管理 API（Worker F）

对齐旧 Node 实现（`app/api/files/*/route.ts`、`lib/panels/sftp.ts`、`lib/panels/session.ts`、`lib/panels/multipart.ts`、`lib/panels/http.ts`），前端契约兼容 `components/panels/files/FileManager.tsx` 与 `lib/panels/sftp.ts` 类型。

## 文件清单

| 文件 | 说明 |
| --- | --- |
| `internal/sftpfs/sftpfs.go` | 新 package：`NormalizePath` / `ValidateName` / `Join` / `Parent`、`DescribeFileInfo` / `ModeToPermissions`、自然排序（`golang.org/x/text/collate` zh-CN + numeric + loose）、`DescribeError`（SSH/SFTP → 中文 + HTTP 状态码）、`RemoveTree`（递归删除，不跟随符号链接）、`CollectTree`（zip 树收集，上限 4000 项 / 16 层，含空目录与符号链接）、`ContentDisposition`（RFC 5987，ASCII fallback + `filename*=UTF-8''`）、`GuessMime` |
| `internal/api/files.go` | `handleFilesList`、`handleFilesDownload`；共享 helper `filesRequireHost` / `filesDial`（`s.dialHost(hostId, 15s)` + `conn.SFTP()`，defer 关闭）/ `writeFilesErr` |
| `internal/api/files_mutate.go` | `handleFilesMkdir`、`handleFilesRename`、`handleFilesDelete` |
| `internal/api/files_upload.go` | `handleFilesUpload`（`r.MultipartReader()` 流式逐 part 写入 `sftp.OpenFile(O_WRONLY\|O_CREATE\|O_TRUNC)`，不整读内存；文件名取 basename 防穿越） |
| `internal/api/files_zip.go` | `handleFilesZip`（`archive/zip` 流式写入 `http.ResponseWriter`，`File.WriteTo`/分块读取边读边写，不整读内存） |
| `internal/api/stub_files.go` | **已删除**（原 501 桩） |
| `scripts/verify-files.mjs` | 端到端验证脚本（Node fetch / FormData / Blob + `unzip` 解压比对） |
| `docs/GO-files.md` | 本文件 |

未修改 `server.go`、`sshpkg`、`store` 或其他 worker 文件；路由沿用 `server.go` 中已注册的 7 条 `/api/files/*`。

## API 契约（前端兼容）

所有错误统一 `{ "error": "中文" }`；hostId 缺失 → 400 `缺少 hostId 参数`，hostId 不存在 → 404 `主机不存在`（旧 Node `requireHost` 抛 404）。
SFTP/SSH 错误经 `sftpfs.DescribeError` 映射：不存在 404、无权限 403、远端 failure 409、不支持 501、连接/认证失败 502。

### `GET /api/files/list?hostId=&path=&showHidden=0|1`
- `path` 省略 / `.` / `~` → 主目录（SFTP `RealPath(".")`）；`~/xxx` 相对主目录；其余经 `NormalizePath`（拒绝 NUL、反斜杠转 `/`、折叠 `/./..`、长度 ≤ 4096）。
- `showHidden` 默认 **true**（仅 `0` / `false` 关闭），与旧 route 一致；`total` 为过滤前总条目数（旧实现语义）。
- 条目：`{ name, path, type:"file"|"dir"|"symlink"|"other", size, mtime(ms 数字), mode(权限位 & 0o7777), permissions(10 字符如 drwxr-xr-x), isHidden, target? }`。
- 前 40 个符号链接补充 `target`（`ReadLink`）并跟随 `Stat` 回填 size/mtime/mode/permissions；悬空链接保留 lstat 信息。
- 排序：目录在前，名称自然排序（数字感知、大小写/变音不敏感、中文按拼音），与旧 `localeCompare("zh-CN", {numeric:true, sensitivity:"base"})` 对齐。
- 响应：`{ hostId, hostName, path, parent, home, isRoot, entries, total }`。目标非目录 → 400，不存在 → 404，无权限 → 403。

### `GET /api/files/download?hostId=&path=[&inline=1]`
- 流式分块写入（64 KiB buffer，chunked），不整读内存；`Content-Type` 按扩展名推断（`sftpfs.GuessMime`）；`inline=1|true|yes` 时 `Content-Disposition: inline`，否则 `attachment`，均含 ASCII fallback 与 `filename*=UTF-8''...`（中文 RFC 5987）。
- 根目录 → 400、目录 → 400 `目标是目录，请使用“打包下载 (zip)”`、不存在 → 404 `文件不存在或无法访问`。
- 审计：`file-download`（读前记录，含 path/size）。`Content-Length` 不设置（保持 chunked）。

### `POST /api/files/upload?hostId=&path=`
- `multipart/form-data`（非 multipart → 400），多文件任意字段名；`hostId` 也兼容 `X-Host-Id` 头；`path` 省略默认 `/`（与旧 route 一致）。
- 使用标准库 `r.MultipartReader()` 流式处理，逐文件 `cl.OpenFile(O_WRONLY|O_CREATE|O_TRUNC)` + 64/128 KiB 分块写，失败时关闭并 `Remove` 半成品；文件名原始值先反斜杠转 `/` 取 basename 再 `ValidateName`。
- 目标目录不存在 → 404，非目录 → 400；无文件字段 → 400；全部失败 → 502 `上传失败：<首错>`。
- 返回：全部成功 `201`，部分失败 `207`：`{ ok, count, uploaded:[{name,path,size}], failed:[{name,path,error}], results:[{name,path,size,ok,error?}] }`；`count` 为成功数。
- 审计：每个成功文件一条 `file-upload`（`上传文件 <name> 到 <dir>（<size> 字节）`）。

### `POST /api/files/mkdir` `{ hostId, path, name }`
- `path` 省略默认 `/`；`ValidateName`：空、`.`、`..`、含 `/` `\` NUL、>255 字节 → 400。
- 上级不存在 → 404 `上级目录不存在`；已存在（`Lstat`，含悬空链接）→ 409 `「name」已存在`。
- 成功 → `201 { ok:true, path, name }`；审计 `mkdir`。

### `POST /api/files/rename` `{ hostId, oldPath, newPath }` 或 `{ hostId, oldPath, newName }`
- `newPath` 非空时优先；否则 `newName` 经 `ValidateName` 与 `oldPath` 父目录拼接。
- 根目录 → 400，新旧相同 → 400，目标为 `/` → 400；`newPath` 位于 `oldPath` 子树内 → 400 `不能把目录移动到其子目录中`。
- 源不存在（`Lstat`）→ 404；目标已存在 → 409（`Lstat` 预检 + SSH_FX_FAILURE 映射）。
- 成功 → `{ ok:true, oldPath, newPath }`；审计 `rename`（meta `{from,to}`）。

### `POST /api/files/delete` `{ hostId, paths: []string }`
- 路径经 `NormalizePath` 去重；空数组 → 400 `请选择要删除的文件或目录`；>500 → 400；含 `/` 或空路径归一为 `/` → 400 `禁止删除根目录`。
- `RemoveTree` 用 `Lstat` 递归：目录 `ReadDir` + `RemoveDirectory`，文件/符号链接 `Remove`（不跟随符号链接）；已不存在视为成功（与旧实现一致）。
- 返回 `{ ok: failed.length==0, deleted, results:[{path, ok, error?}] }`；全部失败且存在失败项 → 502 `删除失败：<首错>`（旧 Node 一致）；部分失败 200 + `ok:false`。
- 审计：每个成功项一条 `delete`（旧 Node type 为 `delete`）。

### `GET /api/files/zip?hostId=&path=`
- 根目录 → 400；不存在 → 404；不存在主机 → 404。
- 目录递归收集（`Lstat`，不跟随符号链接），保留相对路径、空目录条目（`dir/`）、符号链接条目（以链接目标文本为 body、设置 Unix symlink mode）；天然排序保证条目顺序确定。
- 上限 4000 项 / 16 层（超限 413 / 400）。
- `archive/zip` 流式写入 `http.ResponseWriter`；含非 ASCII 名称时标准库自动置 UTF-8 标志位（0x800）。`Content-Type: application/zip`；`Content-Disposition: attachment; filename="<base>.zip"; filename*=UTF-8''...`。
- 单文件归档名为 `<base>`，zip 名为 `<base>.zip`。
- 审计：`file-download`（`打包下载 <path>`，meta 含 `zip`、`entries`）。

### 审计类型说明
按旧 Node 代码保持一致：`file-upload`、`file-download`（download + zip）、`mkdir`、`rename`、`delete`。读操作（list）不写审计。

## 验证结果

命令（真实执行）：
```sh
go build ./... && go vet ./internal/api ./internal/sftpfs   # 通过（其余并行 worker 文件在本次运行时均已可编译）
go build -o /tmp/nebula-f ./cmd/nebula
DATA_DIR=/tmp/nebula-f-data PORT=3198 /tmp/nebula-f &
BASE_URL=http://127.0.0.1:3198 node scripts/verify-files.mjs
```

最终结果：**PASS 33 / FAIL 0**（真实 SSH `ubuntu@127.0.0.1:22`，私钥 `~/.ssh/id_ed25519` 经 `POST /api/hosts` 创建临时主机）。

覆盖明细：
- 错误场景：不存在 hostId（list/download/mkdir/zip → 404 `主机不存在`）、缺失 hostId → 400、不存在目录 → 404、文件当目录列 → 400、SFTP 认证失败 → 502 `认证失败：用户名、密码或私钥不正确`。
- `list`：`/tmp` 815 项、默认主目录 `/home/ubuntu`、`~` / `~/` / `.`、根目录 `isRoot`；子目录中文名 UTF-8、目录在前、`file2.txt < file10.txt` 自然排序、隐藏文件标记与 `showHidden=0` 过滤（`total` 仍为过滤前总数）、符号链接 `type=symlink` + `target`。
- `upload`：一次 3 文件（任意字段名 `files`/`whatever`/`another`，含中文名 `测试 文件.txt` 与 1 MiB+ 大文件）→ 201 内容逐字节一致；`../../evil.txt` 剥离为 `evil.txt` 落于目标目录；目标目录不存在 404；非 multipart 400；部分失败（非法文件名 `..`）→ 207 `{ok:false,count:1,uploaded,failed,results}`；无文件字段 → 400。
- `download`：中文文件内容一致 + `Content-Disposition: attachment; filename="__ __.txt"; filename*=UTF-8''%E6%B5%8B%E8%AF%95%20%E6%96%87%E4%BB%B6.txt` + `text/plain`；1 MiB+ 大文件 chunked 回读一致；`inline=1` → `inline;` + `application/json`；目录 400（提示 zip）、不存在 404。
- `mkdir`：201 多级创建；已存在 409；`../escape`、`a/b`、空名、`..` → 400；上级不存在 404。
- `rename`：`newName` 与 `newPath` 分别重命名文件与目录；冲突 409；移动到自身子目录 400；源不存在 404；根 400；非法名 400。
- `zip`：目录（含嵌套 `sub/deep/nested.txt`、空目录 `empty-dir/`、中文名 `中文文件.txt`、符号链接 `link-root`、1 MiB+ 文件）→ `Content-Type: application/zip`、`filename="zip-root.zip"`、PK 魔数，`unzip -Z1` 列出 9 个条目且 `unzip` 解压后各文件内容逐一比对一致、空目录与符号链接目标一致；单文件 `renamed2.txt.zip` 解压内容一致；根 400、不存在 404、不存在主机 404。
- `delete`：递归删除非空目录 + 文件 + 中文名 + 隐藏文件（重复路径去重）→ `{ok:true,deleted:4,results}`，指向目录外的符号链接被删除而目标文件保留；`/`、空路径、空数组 → 400；不存在路径视为成功；只读目录内文件删除失败 → 502 中文错误（`权限不足：无法访问该路径`）；清理 `/tmp/nebula-f-test` 成功。
- 审计：`/api/audit` 中确认 `file-upload`、`file-download`、`mkdir`、`rename`、`delete` 均已写入；`list` 不增加审计计数。

清理：脚本 `finally` 删除远端测试目录、临时 host 记录与本地 zip 临时目录；手动停止服务并 `rm -rf /tmp/nebula-f-data /tmp/nebula-f /tmp/nebula-f.log /tmp/nebula-f-verify.out`，确认无残留进程/目录。

## 遗留问题 / 说明
- `rename` 依赖 `sftp.Client.Rename`（OpenSSH 服务端非 posix-rename 语义下目标存在会失败，已预检 409 并映射 SSH_FX_FAILURE）。
- zip 流式写入在响应头已发送后若远端读取出错无法改状态码，仅记录日志并继续/终止（与旧 Node 流式行为一致）。
- 符号链接在 zip 中作为条目存储链接目标文本并设置 symlink mode；主流 `unzip` 解压会还原为符号链接。
- 上传采用 pkg/sftp 的 `OpenFile` 顺序分块写（未开 `UseConcurrentWrites`），流式不占内存；超大文件吞吐受单包 RTT 限制，如需更高吞吐可在后续启用并发写并配合 `Truncate`。
