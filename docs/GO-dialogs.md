# 弹窗尺寸 / 布局优化（"新建对象存储连接"等所有大对话框）

> 对应 owner 反馈（附「新建对象存储连接」对话框截屏）：**「新建窗口，太大了，看看怎么优化」**——大型表单弹窗占满整屏高度、纵向一长条需要滚很久才能看到底部保存按钮，视觉压迫。
> 交付：统一 `DialogPanel` 大表单外壳（固定最大高度 `min(85dvh, 720px)`、头部/底部固定、主体独立滚动）+ 逐个收紧 7 类大弹窗尺寸与间距 + 真实浏览器尺寸验收脚本 `scripts/verify-dialogs-ui.mjs` + 12 张截图。

## 1. 优化点

### 1.1 对话框基础原语（`components/ui/dialog.tsx`）
- `DialogContent`：由 `grid` 改为 `flex flex-col`，增加 `max-h-[calc(100dvh-2rem)]`（`dvh` 兼容移动端地址栏）、`overflow-x-hidden overflow-y-auto scrollbar-thin`，默认内边距 `p-5 sm:p-6`，圆角 `rounded-2xl`、玻璃拟态遮罩/边框/阴影保持不变；小确认框（`max-w-md`）布局与视觉不变。
- 新增可选辅助导出：
  - `DialogPanel`：大表单弹窗标准外壳，`max-w-xl` + `max-h-[min(85dvh,720px)]` + `gap-0 p-0`，配合固定头部/底部使用；
  - `DialogBody`：`min-h-0 flex-1 overflow-y-auto overscroll-contain scrollbar-thin` 的滚动主体；
  - `DialogHeader` / `DialogFooter` 增加 `shrink-0`，在 flex 纵向布局中不被压缩。
- 对原有 `p-0` 自定义结构（如版本详情弹窗）完全兼容，未改变其尺寸与内部结构。

### 1.2 统一标准
| 项 | 优化前 | 优化后 |
| --- | --- | --- |
| 大表单宽度 | `max-w-2xl`（672px） | `max-w-xl`（576px），对象存储连接 `max-w-[680px]`（字段较多，两列排布） |
| 最大高度 | 无上限 / `max-h-[92vh]` / `max-h-[calc(100vh-13rem)]` 主体滚动 | `DialogPanel` 统一 `min(85dvh, 720px)` |
| 头部 | 图标 44px、`text-lg` 标题、两行描述、`pt-5 pb-4` | 图标 36px、`text-base` 标题、`text-xs` 单行截断描述、`py-2.5~3` |
| 底部按钮栏 | 随内容/主体滚动、无背景 | **固定于对话框底部**，`border-t bg-[#070c1a]/60 backdrop-blur py-2.5~3`，始终在视口内可点击 |
| 主体间距 | `space-y-4/5 px-6 py-5`，`gap-4` | `space-y-2~2.5 px-5 py-2.5~3.5`，`gap-3` |
| 字段辅助说明 | 多行小字 | `text-[11px] truncate` 单行 + `title` 悬浮完整说明；标签 `text-xs`、输入 `h-9` |
| 移动端 | 双列回退单列但部分区域溢出 | 单列、`w-[calc(100vw-2rem)]`、按钮栏 `flex-col-reverse` 纵向堆叠，全部在视口内 |

### 1.3 对象存储连接对话框（`components/panels/storage/ConnectionDialog.tsx`，重点）
- 宽度 `max-w-2xl` → `max-w-[680px]`；原 6 个纵向分区压缩为 4 个紧凑区块：
  1. **服务商预设**：6 个卡片由 2 行高卡片（图标+标题+副标题）改为紧凑 3×2 单行卡片（`h-9`，36px 图标球 + 名称），副标题/详情收进 `title` tooltip 与一行截断说明；
  2. **连接名称 + 默认 Bucket** 一行两列（`sm:grid-cols-2`）；
  3. **Endpoint** 独占一行；
  4. **Region + Force Path Style** 一行两列，Path Style 开关行内展示含义（`endpoint/bucket/key` ↔ `bucket.endpoint`），长说明收进 `title`；
  5. **访问凭据**：Access Key ID + Secret Access Key 并排两列，密钥提示单行截断；
  6. **更多选项**（默认折叠）：默认前缀、标识颜色、备注；编辑已有连接且已填写前缀/备注/自定义颜色时**自动展开**，避免隐藏已有数据。
- 测试连接结果条固定显示在按钮栏上方（不随主体滚动），测试后仍立即可见。
- 保持全部 `data-testid`（`storage-connection-dialog`、`input-storage-*`、`switch-storage-path-style`、`btn-test-storage`、`btn-save-storage`、`btn-cancel-storage`、`provider-option-*`、`storage-color-*`、`storage-test-result`、`storage-form-error`）与校验/测试/保存逻辑不变；新增 `btn-storage-advanced` 折叠按钮。

### 1.4 其他大弹窗
- **HostDialog**（`components/hosts/HostDialog.tsx`）：`max-w-2xl p-0` → `DialogPanel`（`max-w-xl`，最大 720px）。用户名与身份认证并排（认证选项改为紧凑单选按钮组）；标识颜色与备注并排；头部/底部固定，1440×900 下**无需滚动**全部可见。保留 `host-dialog`、`input-host-*`、`btn-auth-*`、`btn-save-host`、`host-form-error` 等全部 testid 与校验文案。
- **ForwardsPanel forward-dialog**：`max-h-[92vh] max-w-2xl overflow-y-auto` → `DialogPanel max-w-xl`，头部/底部固定；转发类型卡片改为紧凑单行（图标 + 名称 + `-L · 本地` 副行，说明收进 tooltip + 一行），自动启动与备注并排，1440×900 无需滚动。保留 `forward-dialog`、`select-forward-type-*`、`input-forward-*`、`switch-forward-autostart`、`btn-save-forward`、`forward-form-error`。
- **BackupsPanel backup-dialog**：改为 `DialogPanel`（`max-w-xl`）+ 固定头/底，头部图标 36px、`py-3` 紧凑间距，1440×900 无需滚动。`backup-dialog`、`input-backup-*`、`switch-backup-enabled`、`btn-save-backup` 等不变。
- **Snippets snippet-dialog**：`max-h-[92vh] max-w-xl overflow-y-auto` → `DialogPanel max-w-lg`（512px），头部/底部固定，命令/描述文本域略降高度；保留 `snippet-dialog`、`input-snippet-*`、`btn-snippet-mode-*`、`switch-snippet-append-enter`、`btn-save-snippet`。
- **StorageBrowser share-dialog**：`max-w-xl` → `max-w-lg` + `max-h-[min(85dvh,720px)]`，头部/间距收紧；rename/mkdir 对话框（`max-w-md`）保持不变。
- **common-ui RemotePathPicker**：`max-w-2xl p-0` → `DialogPanel`（`max-w-xl`），头部/工具栏/底栏固定、列表区 `h-[min(300px,40dvh)]` 独立滚动。
- **ConfirmDialog / StorageConfirmDialog / forward-delete / snippet-delete / audit-clear / FileManager mkdir/rename/delete**：保持 `max-w-md` 轻量不变，仅继承 `DialogContent` 新的 `max-h` 与 `p-5`（视觉一致）。

## 2. 各对话框前后尺寸对比（1440×900 视口，`scripts/verify-dialogs-ui.mjs` 实测）

| 对话框 | 优化前（宽×高 / 滚动） | 优化后（宽×高 / 滚动） | 备注 |
| --- | --- | --- | --- |
| 新建对象存储连接 | ~672×~900（贴满视口，主体长滚动，保存按钮在折叠下方） | **680×679** / 主体**无需滚动**；展开「更多选项」或编辑回填时 680×720 / 主体内部滚动 | 1280×800：680×679，无需滚动；390×844：358×717，主体滚动、底部按钮固定可见、单列 |
| 添加 SSH 主机 | 672×817（414px 宽内两列） | **576×621** / 无需滚动 | 390×844：358×717，主体滚动、底部按钮固定 |
| 新建端口转发 | 672×840（`max-h-[92vh]` 整框滚动） | **576×702** / 无需滚动 | 390×844：358×717 上限 |
| 新建定时备份 | 576×642（`calc(100vh-13rem)` 主体滚动） | **576×605** / 无需滚动 | — |
| 新建快捷命令 | 576×792（整框滚动） | **512×717** / 无需滚动 | — |
| 分享链接 | 576×~430 | **512×405** | — |
| 删除主机确认框 | 448×~226 | **448×226** | 保持轻量不变 |

所有 1440×900 大弹窗高度上限为 `min(85vh, 720px) = 720px`（900×0.85=765，取 720）；1280×800 上限为 680px；390×844 上限为 717px，均满足。

## 3. 截图清单（`docs/screenshots/dialogs/`）

| 文件 | 内容 |
| --- | --- |
| `01-storage-conn-1440x900.png` | 新建对象存储连接 1440×900（默认折叠更多选项） |
| `02-storage-conn-1280x800.png` | 新建对象存储连接 1280×800 |
| `03-storage-conn-mobile.png` | 新建对象存储连接 390×844 单列 |
| `04-storage-conn-filled.png` | 填写 + 展开更多选项 + 测试连接成功（1440×900） |
| `05-storage-conn-edit.png` | 编辑已有连接回填（已保存密钥徽标、更多选项自动展开） |
| `06-host-dialog.png` | 添加 SSH 主机 1440×900 |
| `07-host-dialog-mobile.png` | 添加 SSH 主机 390×844 |
| `08-forward-dialog.png` | 新建端口转发规则 1440×900 |
| `09-backup-dialog.png` | 新建定时备份任务 1440×900 |
| `10-snippet-dialog.png` | 新建快捷命令 1440×900 |
| `11-share-dialog.png` | 生成分享链接（预签名 URL）1440×900 |
| `12-confirm-dialog.png` | 删除主机确认框（小框保持轻量） |
| `report.json` | 断言结果、各弹窗几何测量（`metrics`）、console/page error 记录 |

每张截图已人工查看核对：无遮挡、无截断、无重叠，深色玻璃拟态风格与对比度保持一致，按钮栏固定且对齐正常。

## 4. 验证结果（真实执行）

| 命令 / 脚本 | 结果 |
| --- | --- |
| `npx tsc --noEmit` | PASS（无输出） |
| `npm run build:web` | PASS（Vite 构建 + `sync-webui` 同步 46 个文件） |
| `go build ./...` | 本人改动完成后首次验证 PASS；最终收尾时并发 worker V 正在编辑 `internal/installer/plugin_tools.go`（`t.PluginID` 等符号暂未就绪）导致全量构建暂时失败，与本任务无关；`go build ./cmd/nebula` 在改动完成后已通过（回归脚本启动 Go 二进制成功） |
| `go test ./internal/...` | 除 `internal/plugins` 外全部 PASS；`internal/plugins` 为其他 worker 正在新增的包（`sidecar.go` `fmt.Sprintf` `%s` 参数类型 int64 的 vet 报错，非本次改动文件），与弹窗无关 |
| `node scripts/verify-dialogs-ui.mjs` | **PASS 15 / FAIL 0**；12 张截图；console error 0 / pageerror 0 / 失败请求 0 |
| `node scripts/verify-settings-ui.mjs` | **PASS 18 / FAIL 0**（终端外观面板未受影响） |
| `node scripts/ui-verify.mjs --only=b,d,f,g` | **通过 42 / 失败 0 / 跳过 0**（B 主机、D 文件、F 网盘含新建/编辑/分享/备份、G 端口转发 + 批量执行全部通过，无 console/page error、无 4xx/5xx） |

`scripts/verify-dialogs-ui.mjs` 复用了 `verify-settings-ui.mjs` 的临时 `DATA_DIR` + Go 二进制 + Chromium 启动模式，并额外启动 `s3rver`（若本机存在）用于真实测试连接；每个弹窗断言：
1. 对话框完全位于视口内且高度 ≤ `min(85vh, 720px)`；
2. 底部主按钮（`btn-save-storage` / `btn-save-host` / `btn-save-forward` / `btn-save-backup` / `btn-save-snippet` 等）的 `boundingBox` 在视口内，并用 Playwright `click({ trial: true })` 验证无需滚动即可点击；
3. 无横向溢出（对话框与主体 `scrollWidth ≤ clientWidth + 2`）；
4. 主体滚动状态（`scrollHeight` / `clientHeight`）；
5. 保存/测试/编辑回填流程仍可用，且保存后 API 数据正确（含前缀等折叠字段）。

## 5. 说明 / 遗留
- 未改动其他 worker 负责的文件（`components/terminal/*`、`components/layout/*`、`components/panels/software/**`、`components/context/**`、`internal/installer/**` 等）及回归脚本自动重写的其他截图（`docs/screenshots/go/**`、`docs/screenshots/settings/**` 未纳入本次提交）。
- `go test ./internal/...` 中 `internal/plugins` 的失败来自并发开发中的新包，不属于本次范围；收尾时 `internal/installer` 也因并发编辑短暂不可编译（域内无前端/弹窗改动）。
