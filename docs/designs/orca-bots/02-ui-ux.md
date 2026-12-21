# 02 UI/UX 信息架构与视觉设计（Orca 左栏逐元素拆解、Bots/项目树、状态徽章、交互、响应式、testid）

> 视角 02 / 10。只做设计，不改代码。把 Orca 桌面应用左栏「搜索 / Bots（主聊天 + 多聊天 + 工作区）/ 项目」的层级、状态语义与交互打磨，落成 NEBULA Console 内置 native 插件 `orca-bots` 面板 `OrcaBotsPanel` 的 UI 规范。运行时/状态机见 06/07，表结构以 05 为准，API 最终命名由 04/07 定稿；本文给出 UI 依赖的只读视图 DTO 与宿主扩展点。

## 1. 目标与范围

- **在**：左栏树的信息层级；每个元素的文案/图标/颜色/尺寸；状态徽章语义（working / retry / idle / needs-you / offline / error）；右侧详情区骨架；桌面与窄屏布局；鼠标/右键/键盘/无障碍；空/加载/错误/离线/过期态；`data-testid` 全量清单；需新增的宿主能力（精确到文件+函数）。
- **不在**：React 状态管理与 SSE 消费实现（03）、REST/SSE 最终契约（04/07）、CLI 驱动（06）、权限/脱敏（08）、里程碑（10）。
- **形态结论**：内置 native 面板 `plugin-panel:orca-bots:orca-bots`（`type:"native"`，`entry:"OrcaBotsPanel"`）。插件面板内部自带 Orca 风格左栏 `BotsRail` + 右侧 `BotsDetail`；不改写宿主 `Sidebar` 的主机列表。申请宿主新增 `fullBleed` 面板能力：在 Bots 视图把宿主 300px 主机侧栏收成已有 48px `sidebar-rail`（保留展开按钮），避免 300+300 双栏挤压主区。外部 iframe 插件做不到这点且无法调宿主打开终端/文件，故不选。

## 2. 现状分析

### 2.1 Orca 截图逐元素拆解（本会话附件截图实看 + 本机 `orca bot list/chats` 数据）

| # | Orca 元素（截图观察） | 语义 | 我们的映射 · 组件 · 数据字段 · 偏差 |
| --- | --- | --- | --- |
| 1 | 最左窄 icon rail：logo、层叠(选中)、铃铛、列表、时钟、电话、…、底部地球/分栏/头像 `W` | 应用级导航 | **不复制**。宿主 `TopBar`（`brand` / `global-status` / `active-session-count`）与 `sidebar-rail` 已承担导航；插件内不造二级 rail，入口走 `view-tabs` 的 `nav-plugin-orca-bots` |
| 2 | 顶部圆角搜索框「搜索」 | 跨 bots / chats / workspaces / projects 搜索 | `BotsSearch`（`bots-search`）；`/` 聚焦，Esc 清除；命中 `<mark>` 高亮 |
| 3 | 「Bots」分区头 + 右侧放大镜、`+` | 分区标题 / 过滤 / 新建 Bot | `bots-section-bots` + 过滤 chips（全部 / 待你处理 / 运行中）+ `btn-bot-new` |
| 4 | Bot 行：40px 圆角头像、名称（简单bot）、右上时间 `1分钟`/`1小时`/`2天`/`4天`、活跃行浅灰底 | `bot{name,avatar,lastActivityAt}` | `BotRow` 最小高 52px；头像 36px + 状态点；时间 `formatOrcaTime`（`现在`/`N分钟`/`N小时`/`N天`/`N月`），`title` 放绝对时间 |
| 5 | Bot 第二行：小图标 + `还在，都保留着： - **设计笔…`、`Bash: sleep 115; cd /home/…`、`目前北京时间 11:09，仍未到 13:52:05 …` | 最近一条输出（文本或工具动作） | `bot.lastPreview{kind:"text"|"tool"|"run", text}`；文本去 Markdown 截 60 字；`tool` 显示 `运行命令 · <cmd>`；11.5px `text-slate-400` 单行截断 |
| 6 | Bot 行右侧 `💬 1` / `? 1` / `? 3` / `? 5`（对话气泡+问号+数字，橙色） | 待答提问 / 待你处理（Needs you）数 | `NeedsBadge`：`MessageCircleQuestion` 12px + 计数；颜色 `border-orange-400/35 bg-orange-500/12 text-orange-200`；`aria-label="N 项待你处理"`，`data-count` |
| 7 | Bot 行右端旋转圈（服务器智模 行右侧橙色圆环） / 无指示（idle） | working / retrying | `StatusGlyph`：`working` 琥珀色 `Loader2 animate-spin`；`retrying` 同形 + 文案 `重试 2/3`；`idle` 静默圆点；`error` 玫红 `CircleAlert`；reduced-motion 时用静态图标+`aria-label` |
| 8 | 主聊天行：`🏠 主聊天` 左、右侧 `现在` / `2天` / `1天`、折叠箭头 `⌄`/`›` | Chat（Home Chat），可折叠 | `ChatRow` 28px 高；`Home` 图标；`title:"主聊天"`；右侧时间 + `ChevronDown/ChevronRight`（`aria-expanded`） |
| 9 | 非主聊天行：`💬 在么`、右侧 `20小时`、`⌄` | 一个 Bot 的多个聊天（本机 `orca bot chats --bot X` 实测：Home Chat + 自定义标题聊天，带 `lastActivityAt`） | `ChatRow` 同构；`MessageSquare` 图标；`isHome:false` |
| 10 | 聊天下嵌套工作区：`● 🖥 ✳ terminal-console`、`● 🖥 w4-ux`、`● 🖥 w3-stability`，右侧 `TC` 徽标 | 该聊天/主聊天关联的 Orca 工作区（项目 worktree / 目录） | `WorkspaceRow` 30px 高；左侧 `status-dot`（8px）+ `SquareTerminal` 图标 + 名称（13px）+ 右侧 `AbbrBadge`；`activeRun=true` 时名称前加琥珀 `Sparkles`；活跃项样式同 `Sidebar.tsx` L380 选中态（左边 2px 青色条 + 渐变底） |
| 11 | `在么` 下：`nadou-team-star`、`nadou-member-campaign`，右侧红色 `NO`；下一行 `ⓘ 删除失败`（玫红） | 工作区执行失败的领域错误（`delete_failed`） | `AbbrBadge` 出错时切玫红；`ErrorLine`：`CircleAlert` 12px + 文案，11px `text-rose-300`；`data-testid="bot-ws-error-<id>"`，点击打开任务/错误详情弹窗 |
| 12 | 项目区标题「项目」+ 右侧 `+` | 项目列表 | `bots-section-projects` + `btn-project-new` |
| 13 | 项目压缩行：`OS ossui`、`OB orca-browser`、`NA nadou`（彩色方缩写 + 名称） | 项目/分组头 | `ProjectRow`（可折叠）；缩写 18×18 rounded-md `text-[10px] font-mono`，底色 `${color}24` 文字 `color`；颜色由 `colorForHost(project.name)`（`lib/utils.ts` L73）稳定散列 |
| 14 | 项目下工作区行：`orca-browser` + 右侧 `离线`；下排 `tianwc-vm` 主机标签 | 项目工作区 + 状态 + 所属主机 | `ProjectWorkspaceRow`：名称 13px；右端 `StatusText`（`离线` 灰 / `22小时`+`Moon` 睡 / `working` 琥珀）；次行 `HostChip`（`tianwc-vm`，mono 10px 细边胶囊）+ `Plug` 图标（连接）/`WifiOff`（不可达） |
| 15 | `ubuntu` 下 `ubuntu` + `22小时` + `Moon` + `ecs-36` + 插头；`ai-oss` 下 `20261220` + `Home` 图标 + 橙色空心圈 + `ecs-36` + 插头；`terminal-console` 下 `main` + `Home` + `Moon` + `ecs-36` | 多工作区、当前/默认（Home）、运行中、主机 | `ProjectWorkspaceRow` 多行；`isHome` 显示 `Home` 12px；`activity:"working"` 显示琥珀空心圈（`Loader2` 或 `CircleDashed animate-spin`）；`HostChip` 可点（打开宿主终端） |
| 16 | 工作区名下方两枚小图标 `✳ ✳`（橙/黄） | 该工作区下的 worker/agent 活动 | `WorkerDots`：最多 4 个 6px 圆点（琥珀=working、绿=done、红=failed），溢出 `+N`，`title` 列 worker 名 |

### 2.2 NEBULA 现有 UI 基元与约束（真实路径 / 符号）

- **外壳**：`components/layout/ConsoleShell.tsx` L1191 `data-testid="shell-root"`；L1224 `sidebar-rail`（48px，终端折叠态）；L1244 主机侧栏容器 `hidden w-[300px] shrink-0 lg:block`；L1291 `view-tabs`（快捷项 + `nav-current-view` + `nav-more` 下拉，插件项 `nav-plugin-<panelId>` L1426）；L1620 `view-plugin-<panelId>` → `PluginPanelHost`；L1656 移动端抽屉 `fixed inset-0 z-[60] lg:hidden`；L1070 `sidebarRail = view === "terminal" && ...`；L1087 全局快捷键（`Ctrl+K`、`Alt+1..5`、`Alt+B` 仅终端、`Ctrl+Shift+Enter` 专注模式）。
- **插件面板宿主**：`components/plugins/PluginPanelHost.tsx` L10 `PluginPanelHostProps`（有 `onNavigate`，但只传给 iframe，**未传给 native**）；`components/plugins/nativePanels.tsx` L18 `NativePanelProps{pluginId,panelId,hosts,hostId,onNotify,onOpenPluginPanel}`、L65 `NATIVE_PANELS`；`internal/plugins/builtin/builtin.go` L107 `Deps`；`internal/plugins/manifest.go` L46 `PanelSpec`（`DisallowUnknownFields`，新增字段两处都要加）、L58 `PanelCategoryLabels`、L70 `PanelDescriptionMaxRunes=120`。
- **Hub / 命令面板**：`components/hub/HubView.tsx` L203 `PLUGIN_PANEL_DEFAULTS`、L215 `ICON_MAP`、L269 `DEFAULT_PINNED_KEYS`、L1012 `hub-footer-count`；`components/layout/ConsoleShell.tsx` L141 `PLUGIN_ICONS`；`components/CommandPalette.tsx` L148 `PALETTE_PLUGIN_ICONS`。三处图标表都需补 `Bot`，否则回落 `Puzzle`。
- **偏好存储**：`lib/ui-prefs.ts` `useUiPref(path, fallback)`，整体 PATCH `/api/settings {ui}`（300ms 防抖、localStorage `nebula:ui-prefs:v1` 备份）；`settings.go` 对 `ui` 整体替换，所以插件偏好放 `ui.bots.*` 且保持小体积（折叠 map 上限 80 键）。
- **视觉 token**：`src/styles/globals.css` `:root`（`--background #05070f`、`--card #0b1122`、`--border rgba(148,178,255,0.12)`、`--primary #22d3ee`、`--violet #a78bfa`）；`.glass-panel` L154、`.glass-subtle` L164、`.status-dot/.status-online/.status-offline/.status-unknown` L250–282、`.scrollbar-thin` L352、`.skeleton` L462、`.kbd` L517、`prefers-reduced-motion` L553；`.host-item:hover .host-item-actions` L534 注释指出 Tailwind v4 `hover:` 在 COOP 隔离 Chromium 可能失效，**悬停浮层须用普通 `:hover`/`:focus-within` 规则**。Orca 参考 token 见 `/home/ubuntu/.orca/bots/bot-2/orca-design-notes.md` §2（层级、7% 白边、0.625rem 圆角、11px 徽标）；原则：**底层对齐 Orca 的克制中性灰，霓虹只给状态点、选中态、主按钮、错误/待办**，不整体套玻璃发光。
- **组件**：`components/ui/{badge,button,card,dialog,dropdown-menu,input,progress,spinner,tooltip,empty-state}.tsx`；`components/common/ContextMenu.tsx` `openContextMenu({x,y,items,testId:"bot-ctx-menu"})`；`components/hosts/ConfirmDialog.tsx`；`lib/utils.ts` `fmt`/`formatRelativeTime` L44/`colorForHost` L73/`cn`。
- **鉴权**：`internal/api/auth_middleware.go` `csrfOK` L82 对 GET/HEAD/OPTIONS 放行；同源 `EventSource` 自动带 Cookie，可直接连 `GET /api/plugins/orca-bots/api/events`；`/api/plugins/{id}/api/*` 受 `authWrap` 保护，401 走 `notifyUnauthorized`。
- **脚本约束**：`scripts/verify-hub-ui.mjs` L395 断言卡片 `>= 18`（新增 1 张仍过）；`verify-hub-meta.mjs` L270 断言面板 `>= 9` 且逐项有非空 `description`（≤120 字）、合法 `category`、`icon`、`color`；`verify-plugins-ui.mjs` L571 内置卡片 `>= 9`；`internal/plugins/panelmeta/panelmeta_test.go` 校验内置面板按 `order` 升序（新面板 `Order: 72` 排最后即可）。

## 3. 详细设计

### 3.1 信息架构与布局

```
OrcaBotsPanel（h-full min-h-0 flex）
├─ BotsRail（左，默认 320px，lg 以上；可折叠为 0 由详情区按钮恢复）
│   ├─ Header：Bots 标题 + 过滤 chips + ＋新建
│   ├─ BotsSearch（sticky）
│   ├─ Scroll：Bots 区（BotRow → ChatRow → WorkspaceRow + ErrorLine）→ 分隔线 → 项目区（ProjectRow → ProjectWorkspaceRow）
│   └─ Footer：Needs-you 汇总胶囊（N 项待你处理 · 点击定位）
└─ BotsDetail（右，min-w-0 flex-1，min-h-0）
    ├─ DetailHeader：所选 Bot/Chat/Workspace 面包屑 + 状态 + 溢出菜单
    ├─ NeedsStrip（该 Bot 有 pending 时置顶，最多 2 张卡片）
    ├─ MessageList（用户/助手/工具/错误卡，虚拟滚动由 03 定）
    └─ Composer（模式：仅聊天 / 自动分派 / 计划审批；发送按钮）
```

BotsRail 与 BotsDetail 之间 1px 竖线 `rgba(148,178,255,0.1)`；面板整体去圆角铺满 `view-plugin-orca-bots`（fullBleed），与宿主 `#070c1a` 侧栏同底色，不再套 `glass-panel` 大圆角外框。

### 3.2 桌面线框（1440×900，全宽铺满）

```
┌─TopBar（宿主，h-14）──────────────────────────────────────────────────────────────┐
├──┬────────── BotsRail 320px ───────────────┬──────────── BotsDetail ───────────────────┤
│▸ │ ⌕ 搜索 bots / 聊天 / 工作区…      [全部][待你 2][运行 3] │ 简单bot › 主聊天 › terminal-console │
│48│ ── Bots ─────────────────────────── [+] │  ● working · 2 个 worker 运行中 · ecs-36  [⋯]│
│px│ ┌─────────────────────────────────────┐ │ ┌─ 待你处理 (1) ────────────────────────┐ │
│  │ │🦉 简单bot                       1分钟│ │ │ ⚠ 需要授权: rm -rf …    [允许][拒绝]   │ │
│  │ │   💬 还在，都保留着： - **设计笔…  ?1│ │ └───────────────────────────────────────┘ │
│  │ │  🏠 主聊天                      现在│ │                                           │
│  │ │    ●▣  terminal-console      [TC]  │ │  你  12:04                                │
│  │ │    ●▣✳ w4-ux                 [TC]  │ │  把 /tmp 下的构建缓存清掉                    │
│  │ │    ●▣  w3-stability          [TC]  │ │                                           │
│  │ ├─────────────────────────────────────┤ │  bot 12:04                                │
│  │ │🐙 服务器智模             1小时 ⟳    │ │  ✅ 已清理 3 个目录；正在跑测试…             │
│  │ │   Bash: sleep 115; cd /home/…    ?1│ │                                           │
│  │ ├─────────────────────────────────────┤ │  ┌─ 结果 ───────────────────────────────┐ │
│  │ │🐷 纳豆商城                      1天 │ │  │ 3/3 任务完成 · 用时 4m12s  [查看日志]  │ │
│  │ │   目前北京时间 11:09，仍未到…        │ │  └──────────────────────────────────────┘ │
│  │ │  🏠 主聊天                       1天│ │                                           │
│  │ │  💬 在么                    20小时 ⌄│ │                                           │
│  │ │    ● nadou-team-star       [NO!]   │ │                                           │
│  │ │      ⓘ 删除失败                      │ │                                           │
│  │ │    ● nadou-member-campaign [NO!]   │ │  ┌───────────────────────────────────────┐ │
│  │ │      ⓘ 删除失败                      │ │  │ 发送给 简单bot · [仅聊天 ▾]      [发送] │ │
│  │ └─────────────────────────────────────┘ │  └───────────────────────────────────────┘ │
│  │ ═══════════════ 项目 ══════════════ [+] │                                           │
│  │ [OS] ossui                              │                                           │
│  │ [OB] orca-browser                       │                                           │
│  │   orca-browser                 离线     │                                           │
│  │   [tianwc-vm]                           │                                           │
│  │ [NA] nadou                              │                                           │
│  │   nadou                        离线     │                                           │
│  │   [tianwc-vm]                           │                                           │
│  │ [UB] ubuntu                             │                                           │
│  │   ubuntu                   ◔22小时      │                                           │
│  │   [ecs-36] 🔌                           │                                           │
│  │ [AO] ai-oss                             │                                           │
│  │   🏠 20261220               ◌ ⟳         │                                           │
│  │   [ecs-36] 🔌                           │                                           │
│  │ [TC] terminal-console                   │                                           │
│  │   🏠 main                  ○22小时      │                                           │
│  │   [ecs-36] 🔌                           │                                           │
│  └─ ⚠ 2 项待你处理 ────────────────────────┘                                           │
└──┴──────────────────────────────────────────┴───────────────────────────────────────────┘
```

左侧 48px 为宿主 `sidebar-rail`（fullBleed 时显示主机计数与 `btn-host-sidebar-open`，点击在桌面以现有抽屉样式覆盖展开主机侧栏，不挤压 BotsRail）。

### 3.3 Bots 区元素规格

| 元素 | 尺寸/布局 | 数据 | 交互 |
| --- | --- | --- | --- |
| BotRow | `min-h-[52px] px-2.5 py-2 rounded-xl`；左头像 36px `rounded-[10px]` + 右下 8px 状态点（ring 2px `#070c1a`）；中两行；右列纵向：时间（10.5px `tabular-nums`）、`NeedsBadge`、`StatusGlyph` | `bot.*` | 单击选中并展开最后活动聊天；双击聚焦 Composer；右键 `bot-ctx-menu`（新建聊天 / 重命名 / 停止当前运行 / 全部已读 / 归档 / 删除 Bot…）；悬停右侧浮出 `⋯` 按钮（`btn-bot-more-<id>`，触摸端可聚焦） |
| 嵌套缩进 | 聊天行 `padding-left: 34px`；工作区行 `padding-left: 46px`；左侧 1px 虚线引导线（`border-l border-[rgba(148,178,255,0.10)]`），折叠时隐藏子项 | — | 树语义 `role="tree"`；引导线用纯 CSS，不用字符 |
| ChatRow | `h-7 rounded-lg px-2`；`Home`/`MessageSquare` 13px；标题 `truncate`；右侧时间 + 折叠箭头（`aria-expanded`） | `chat{id,title,isHome,lastActivityAt,unread,status,workspaces[]}` | 单击选中并折叠/展开；双击重命名（`PATCH /chats/{id}`，03 定稿）；右键 `chat-ctx-menu`（重命名 / 标为已读 / 归档 / 删除…）；`unread>0` 标题加粗 + 6px 青点 |
| WorkspaceRow | `h-[30px] rounded-lg px-2`；`status-dot`（8px）+ 图标 + 名称 13px +（activeRun 时 `Sparkles` 琥珀 11px）+ 右侧 `AbbrBadge`；出错时行高 46px，第二行 `ErrorLine`（与名称左对齐） | `ws{id,name,projectId,projectName,abbr,color,hostId?,hostLabel?,activity,activeRun,lastActivityAt,error?{code,label,message},workers[]}` | 单击选中（详情切换为该工作区会话）；双击：有 `hostId` → `onOpenHost(hostId)` 打开宿主终端并 `cd` 到工作目录（仅首版为打开终端）；`ErrorLine` 点击打开 `TaskErrorDialog`（message、日志尾、重试/放弃，见 07 §3.8）；右键 `bot-ws-menu`（打开终端 / 打开文件 / 在聊天中继续 / 重试 / 移除工作区… 危险项走 `ConfirmDialog`） |
| ErrorLine | 11px `text-rose-300`；`CircleAlert` 12px；文案取 07 错误域名词表（删除失败/推送失败/合并冲突/校验失败/需要授权），后端只传 `code`，前端映射兜底 `error.label` | `ws.error` | `title=error.message`；`data-code="delete_failed"`；不自动弹窗，避免轰炸 |
| AbbrBadge | `h-[18px] min-w-[22px] px-1 rounded-md font-mono text-[10px] font-semibold tracking-wide`；正常 `bg-${color}22 text-${color}`（用 inline style 兼容任意 hex）；出错 `border border-rose-400/40 bg-rose-500/15 text-rose-200`；超过 2 字符取前 2 位大写 | `ws.abbr` 或 `project.abbr`，缺省 `initials(projectName)` | `title="项目 · <projectName>"`；同缩写碰撞靠颜色区分 |
| 项目区 ProjectRow | `h-8 rounded-lg px-2`；18px 方缩写 + 项目名 13.5px 半粗；右箭头 | `project{id,name,abbr,color,hosts[],workspaces[]}` | 单击折叠/展开（持久化 `ui.bots.collapsed.projects.<id>`）；右键 `project-ctx-menu`（在工作区新建终端 / 新建工作区 / 重命名 / 移除…） |
| ProjectWorkspaceRow | 两行：名 + 右状态；次行 `HostChip` + `Plug/WifiOff`；`h-[46px] px-2`；`isHome` 前置 `Home` 12px | `pws{id,name,branch?,isHome,hostId?,hostLabel,hostOnline,status,lastActivityAt,workers[]}` | 单击定位 Bots 区中引用同一项目工作区的条目（闪一下高亮 600ms）或直接打开工作区详情；双击 `onOpenHost`；`HostChip` 单击过滤该项目主机；状态文案：`idle` → `Moon` + 相对时间（超 24h 显示 `N天`，离线显示 `离线`）；`working` → 琥珀圈；`error` → 红点 |

### 3.4 状态徽章与视觉语义

| 状态 | 点/图标 | 颜色（Tailwind / hex） | 文案（中文） | 出现位置 |
| --- | --- | --- | --- | --- |
| `working` | `Loader2` 旋转 / 8px 脉冲点 | `#fbbf24` `text-amber-300` | 行内无文案（`aria-label="运行中"`）；详情头 `运行中 · N 个 worker` | Bot、工作区、项目工作区 |
| `retrying` | `Loader2` 旋转 + 小计数 | `#fbbf24`；重试耗尽转红 | `重试 2/3` | Bot、工作区 |
| `needs_you` | `MessageCircleQuestion` 12px + 数字胶囊 | `#fb923c` orange-400/500 | `N`（1–99，>99 显示 `99+`）；`Needs you` 摘要行 | Bot 行右侧、底栏汇总、NeedsStrip |
| `idle` / 睡 | 静默 8px 圆点；`Moon` 12px | `#64748b` slate-500 | 相对时间（`现在`/`22小时`） | 工作区右端、项目工作区 |
| `done` | 圆点/对勾（短时） | `#34d399` / `#c7a594`（Orca `workspace-status-done` 暖灰） | 无 | 工作区、worker 点 |
| `offline` | `WifiOff`（主机离线）或无 | Bot 离线：slate-500 灰点 + 整行 60% 不透明；主机离线：`#fb7185` rose-400 | `离线` | 项目工作区、HostChip |
| `error` | `CircleAlert` 12px；工作区红点 | `#fb7185` / `#f43f5e` rose-500 | 领域词：`删除失败` 等 + 详情内 `重试`/`放弃` | 工作区错误行、AbbrBadge 红态、详情错误卡 |
| `selected` | 左侧 2px 竖条 + 底渐变 | `#22d3ee` `from-cyan-400/12 to-violet-400/[0.06]`，`shadow-[0_0_24px_-12px_rgba(34,211,238,0.8)]` | 无 | BotRow/ChatRow/WorkspaceRow/ProjectWorkspaceRow（同 `Sidebar.tsx` L380 语言） |
| `stale` | 小圆点 | `#fbbf24` | 顶栏右侧 `轮询中` / `离线，5 分钟前` | BotsRail header 右侧 |

- 同屏强调色不超过 3 种高饱和：青（选中/主操作）、琥珀（运行）、橙（待你）或玫红（错误，优先级最高覆盖琥珀）。绝不给普通边框/文字加发光。
- 时间格式 `formatOrcaTime(iso, now)`：`<60s` → `现在`；`<60m` → `N分钟`；`<24h` → `N小时`；`<30d` → `N天`；否则 `MM-DD`。每 30s 重新渲染一次，`title` 给 `YYYY-MM-DD HH:mm:ss`。
- 状态点复用 `.status-dot`（脉冲环），`data-static="true"` 用于 idle/offline 防闪；working 用独立 `.bots-spin` 以免 `status-online` 的绿语义混用。

### 3.5 UI 读模型与 API 草案（只读视图，最终契约 04/07 定稿）

```
GET /api/plugins/orca-bots/api/sidebar            → 200 SidebarSnapshot（≤ 200KB）
GET /api/plugins/orca-bots/api/events             → SSE：bot.updated | workspace.updated | needs.created | needs.resolved | message.created | run.completed（`id=seq`，15s `: ping`）
GET /api/plugins/orca-bots/api/workspaces/{id}    → 工作区详情（head、worker 列表、最近任务、错误详情）
POST /api/plugins/orca-bots/api/needs/{id}/answer → {choice?, text?, remember?}（NeedsStrip 内联回答）
POST /api/plugins/orca-bots/api/bots             → 新建 Bot（名称/头像/agent/model/系统提示词）
```

```ts
// components/panels/orcabots/types.ts（前端只依赖这份 DTO；后端在 internal/orcabots 适配 05/07 表）
export type BotStatus = "idle" | "working" | "retrying" | "needs_you" | "offline" | "error";
export type Activity = "idle" | "working" | "retrying" | "done" | "offline" | "error";
export interface SidebarSnapshot {
  generatedAt: string; // RFC3339 UTC
  bots: Array<{
    id: string; name: string; avatar?: string; agent: "claude" | "codex" | string; model?: string;
    status: BotStatus; lastActivityAt?: string;
    lastPreview?: { kind: "text" | "tool" | "run"; text: string };
    unread: number; needsYou: number;
    chats: Array<{ id: string; title: string; isHome: boolean; lastActivityAt?: string;
      preview?: string; unread: number; status: BotStatus;
      workspaces: Array<{ id: string; name: string; projectId?: string; projectName?: string;
        abbr?: string; color?: string; hostId?: string; hostLabel?: string; hostOnline?: boolean;
        activity: Activity; activeRun: boolean; lastActivityAt?: string; unread: number;
        workers?: Array<{ id: string; name: string; status: Activity }>;
        error?: { code: string; label?: string; message: string } }> }>;
    needs: Array<{ id: string; kind: string; title: string; priority: "urgent" | "high" | "normal"; createdAt: string }>;
  }>;
  projects: Array<{ id: string; name: string; abbr?: string; color?: string;
    workspaces: Array<{ id: string; name: string; branch?: string; isHome: boolean;
      hostId?: string; hostLabel?: string; hostOnline?: boolean; activity: Activity; lastActivityAt?: string }> }>;
  counts: { needsYou: number; working: number; unread: number };
}
```

- 兼容 `orca bot list --json` / `orca bot chats --bot X --json` 的只读镜像字段（06 §3.9 方案 B）：`{id,name,agent,chats:{count,home}}`、`{id,title,lastActivityAt,lastAsked,lastSaid,home,closed}` → 映射到上面的 `bot` / `chat` 字段；镜像 Bot 标 `external:"orca"`，行内置 `Plug` 小图标，不可写入（右键写入项禁用并 tooltip「外部 Orca Bot 只读」）。
- 事件补丁（03 实现）：`bot.updated`/`workspace.updated` 携带 `{botId, chatId, wsId, patch}`；`needs.*` 更新 `needsYou` 与 `needs[]`；未知 id 时重拉 `/sidebar` 去抖 500ms。EventSource `onerror` → 切 5s 轮询（可见时；`document.hidden` 时 30s）并在 header 显示 `轮询中`；连续成功 3 次且 SSE `onopen` 恢复 `实时`。

### 3.6 交互细节

| 操作 | 行为 | 反馈 |
| --- | --- | --- |
| 搜索 `/` 或点击框 | 聚焦；输入后对 bot 名、bot 摘要、chat 标题、workspace 名/项目名/主机标签做大小写不敏感子串匹配；匹配项所在 Bot 自动展开、无关 Chat 折叠；`<mark class="bg-cyan-400/25 text-cyan-100 rounded px-0.5">` | 显示 `N 个匹配`；无结果 `bots-no-match`（`EmptyState compact`：清空搜索/新建 Bot） |
| 过滤 chips | 全部 / 待你处理（`counts.needsYou`）/ 运行中（`counts.working`）；可多选；持久化 `ui.bots.filter` | chip 选中用 `.hub-chip-on` 同款青色渐变 |
| 折叠 | Chat / Project 折叠箭头；Bot 折叠可点头像左侧 chevron；紧凑模式（`ui.bots.compact=true`）隐藏摘要行与说明 | 箭头旋转 150ms；持久化 `ui.bots.collapsed` |
| 悬停浮层 | Bot 行右侧 `⋯`、工作区行右侧 `打开终端`/`错误详情`；参考 `.host-item-actions` 纯 `:hover`/`:focus-within` CSS（`globals.css` L534）避免 COOP 下 Tailwind `hover:` 失效 | `pointer-events` 只在可见时开启，避免遮挡名称 |
| 右键菜单 | `openContextMenu({testId:"bot-ctx-menu"|"bot-ws-menu"|"project-ctx-menu"})`，条目支持 `submenu`/`danger`/`kbd`/`disabled`；删除类走 `ConfirmDialog`（标题/对象加粗/不可撤销/红色确认） | 菜单关闭后 `setTimeout(0)` 再开 Dialog（见 `docs/UI-VERIFICATION.md` 修复 #5 的 Radix 竞争经验） |
| 键盘 | Rail 树 `role="tree"` roving tabindex：`↑/↓` 移动、`←` 折叠或回父、`→` 展开或进子、`Home/End`、`Enter` 选中、`F2` 重命名、`Delete` 移除工作区（确认）、`Esc` 清搜索/关菜单；详情区 `Ctrl+Enter` 发送 | 焦点环 `focus-visible:ring-2 ring-cyan-400/60`；`aria-activedescendant` 或 roving |
| 新建 Bot | `btn-bot-new` 打开 `BotDialog`（Radix Dialog，`glass-strong`）：名称、头像选择（8 个内置 emoji/图标 + 颜色）、Agent（claude/codex，来自 `GET /runtime/agents`）、Model、工作目录、系统提示词；提交 `toast.success("已创建 Bot「…」")` | 失败保留表单并内联中文错误 |
| Needs 回答 | `NeedsStrip` 卡片：标题、正文（≤ 4 行展开）、选项按钮：`允许一次` `总是允许` `拒绝…`（拒绝需填原因）；`Esc` 不关闭；提交时按钮 loading，409 已处理 → 刷新并 toast.info | 完成后卡片收起并播放 150ms 高度过渡；计数即时减少 |
| 错误详情 | 点击 `ErrorLine` → `TaskErrorDialog`（`max-w-2xl`）：错误码中文、message、退出码、最后 200 行日志（`<pre>` 等宽、可复制）、按钮 `重试` / `编辑规格后重试` / `放弃`；危险操作确认 | 重试后行变 `retrying`；放弃后错误行消失、工作区转 `idle` |
| 拖拽（v1.1） | 工作区行拖到另一个项目工作区 = 移动工作区（调用后端，需确认） | 拖拽高亮 `.hub-tile-dragover` 同款；v1 不启用 |
| 通知联动 | browser Notification / webhook 由 07 发；UI 收到 `needs.created`（urgent）时若面板未聚焦，只更新徽标 + 可选 toast（`onNotify`），不抢焦点 | 角标数字变化 `aria-live="polite"` 仅对底栏汇总 |

### 3.7 空 / 加载 / 错误 / 离线态

| 状态 | BotsRail | BotsDetail |
| --- | --- | --- |
| 首次加载 | 5 行 `skeleton`（头像圆 + 两行条），`bots-rail-loading`，`aria-busy` | 居中 `Spinner label="正在加载 Bots…"` |
| 无 Bot | `EmptyState compact`（`Bot` 图标）：「还没有 Bot」+ 说明 + `btn-bot-empty-new`（新建 Bot） | 三张引导卡：连接已有 Orca（只读镜像）/ 新建 Bot / 了解权限边界（链接 `#` 到 08 文案） |
| 快照失败 | 错误卡：`加载失败` + 中文 message + `重试`（`btn-bots-retry`）；保留上次成功快照并置 `stale` 标（有缓存时） | 上次选中内容保持只读，Composer 禁用并提示「连接中断，暂不可发送」 |
| 事件流断开 | header 右侧 `轮询中` 琥珀点；连续 30s 失败 → `离线 · x 分钟前` 玫红点；轮询恢复后自动回 `实时` | 顶部细条 `.hairline` 不阻塞阅读；不弹重复 toast |
| 插件被禁用 | 宿主已把 `nav-plugin-orca-bots` 与 Hub 卡片移除；若用户停留在旧视图，`ConsoleShell` L1057 回退 `plugins` 视图（既有行为） | — |
| 无权限/401 | `api()` 触发 `nebula:unauthorized` 回登录（既有） | — |
| 长文本 | 所有名称 `truncate` + `title`；摘要去 Markdown 换行变空格；错误 message tooltip 全文 | 消息内代码块等宽可复制 |

### 3.8 响应式

| 断点 | 宿主侧栏 | BotsRail | BotsDetail | 要点 |
| --- | --- | --- | --- | --- |
| ≥ 1280px | fullBleed 收为 48px `sidebar-rail`（可点 `btn-host-sidebar-open` 抽屉展开） | 320px 常驻；可拖右缘 280–420px（持久化 `ui.bots.railWidth`，v1.1，CSS 变量 + pointer events） | `flex-1`，最小 520px | 完整三列信息 |
| 1024–1279px | 同上 | 288px | `flex-1` | 搜索框 placeholder 缩为 `搜索…`；过滤 chips 可滚动 `overflow-x-auto scrollbar-thin` |
| 768–1023px | 宿主 `lg:hidden` 不显示（`TopBar` 汉堡抽屉保留） | 272px | `flex-1` | 详情头面包屑截断到当前项 |
| < 768px | 同上 | 单栏（占满）；顶部搜索 sticky | 点击任意行 → 滑入详情（`translate-x` 150ms），左上 `bots-mobile-back` 返回；手机端隐藏 HostChip/AbbrBadge 以外次要信息（保错误徽标与 NeedsBadge） | 对应宿主 390×844 验收；`min-w-0` 防横向溢出；底部 Composer `env(safe-area-inset-bottom)` |
| < 480px | 同上 | 行高降到 46px；摘要 1 行；时间只显示 `N分钟/N天` | 全宽 | 与 `hub-grid` ≤480px 规则一致 |

- 面板根节点 `data-testid="orca-bots-root"` 输出 `data-rail-mode="split|single"`、`data-stale="0|1"`，便于 Playwright 断点断言。
- 移动端单栏状态保存在组件本地 state（不持久化），`history` 不拦截宿主路由；按浏览器返回键离开面板而非返回列表（可接受，v1.1 可用 `pushState` 优化）。

### 3.9 无障碍与动效

- 树：`<div role="tree" aria-label="Bots 与项目">`，分行 `role="treeitem" aria-level aria-expanded aria-selected`；计数徽标 `aria-label`；纯图标按钮一律 `aria-label` + `Tooltip`（`components/ui/tooltip.tsx`，`TooltipProvider delayDuration={300}` 已在外壳）。
- 状态不只靠颜色：`working` 有旋转图标 + `aria-label`，错误有图标 + 文案，待你有数字，离线有 `WifiOff` + 文案。
- 动效 150–200ms ease：折叠高度、选中背景、悬停浮层透明度；`prefers-reduced-motion`（`globals.css` L553 全局已把动画压到 0.01ms）下旋转改为静态 `CircleDashed` 且仍在 `aria-label` 标「运行中」；不自动滚动消息流（仅当用户在底部 48px 内才跟随）。
- 对比度：`text-slate-400` 用于 11px 辅助文字在 `#070c1a` 上 ≥ 4.5:1 的边界需实测，必要时用 `slate-300`；错误 `text-rose-300` on `bg-rose-500/10` 已验证配色（沿用 `Badge destructive`）。
- 焦点管理：切到工作区详情时焦点留在树项；Dialog 打开焦点入内、关闭回触发元素（Radix 默认）；`aria-live="polite"` 仅在底栏 Needs 汇总与错误行新增处。

### 3.10 `data-testid` 清单（全部 `orca-bots` 前缀语义组；`<id>` 为后端 id 或 `slug` 稳定键）

| 区域 | testid |
| --- | --- |
| 根/布局 | `orca-bots-root`(`data-rail-mode`, `data-stale`)、`bots-rail`、`bots-detail`、`bots-rail-loading`、`bots-rail-error`、`btn-bots-retry`、`bots-rail-empty`、`btn-bot-empty-new`、`bots-no-match`、`bots-mobile-back`、`bots-rail-resizer`（v1.1） |
| 搜索与过滤 | `bots-search`、`btn-bots-search-clear`、`bots-filter-all`、`bots-filter-needs`、`bots-filter-working`、`bots-filter-count`、`bots-needs-summary` |
| 分区/新建 | `bots-section-bots`、`btn-bot-new`、`bots-section-projects`、`btn-project-new`、`bot-dialog`、`bot-dialog-name`、`bot-dialog-agent`、`bot-dialog-submit` |
| Bot | `bot-row-<id>`（`data-status`, `data-active`）、`bot-avatar-<id>`、`bot-name-<id>`、`bot-time-<id>`、`bot-preview-<id>`、`bot-needs-badge-<id>`（`data-count`）、`bot-status-glyph-<id>`（`data-status`）、`btn-bot-more-<id>`、`bot-ctx-menu` |
| Chat | `bot-chat-<id>`（`data-home`, `data-expanded`, `data-unread`）、`bot-chat-toggle-<id>`、`bot-chat-time-<id>`、`bot-chat-unread-<id>`、`chat-ctx-menu` |
| Workspace | `bot-ws-<id>`（`data-activity`, `data-active`, `data-host-id`）、`bot-ws-dot-<id>`、`bot-ws-name-<id>`、`bot-ws-abbr-<id>`（`data-error="0|1"`）、`bot-ws-host-<id>`、`bot-ws-error-<id>`（`data-code`）、`bot-ws-worker-<id>-<n>`、`bot-ws-menu`、`bot-error-dialog`、`btn-bot-error-retry`、`btn-bot-error-abandon` |
| 项目 | `bot-project-<id>`（`data-expanded`）、`bot-project-abbr-<id>`、`bot-project-ws-<id>`（`data-activity`, `data-host-online`, `data-home`）、`bot-project-ws-time-<id>`、`bot-project-ws-host-<id>`（`data-online`）、`bot-project-ws-plug-<id>`、`project-ctx-menu` |
| 详情 | `bot-detail-header`、`bot-detail-title`、`bot-detail-status`、`bot-detail-back`、`bot-needs-strip`、`bot-needs-card-<id>`、`btn-bot-needs-allow-<id>`、`btn-bot-needs-always-<id>`、`btn-bot-needs-deny-<id>`、`bot-need-deny-reason`、`bot-messages`、`bot-msg-<id>`（`data-role`）、`bot-composer`、`bot-composer-input`、`bot-composer-mode`、`btn-bot-send`、`bot-result-card`、`btn-bot-result-logs` |
| 宿主联动 | `btn-host-sidebar-open`（新增，48px rail 上）、`bot-detail-host-open`（详情头「打开终端」） |
| 命中高亮 | `bots-match-mark`（`<mark>`） |

命名规则：与宿主现有 `sidebar-*`/`host-item-*`/`plugin-panel-*` 不重名；同一 testid 在 DOM 中唯一（菜单项同上，Portal 内打开时唯一）；列表项一律带 `data-id` 与状态 `data-*` 便于断言状态而不仅文案。

## 4. 集成点与需新增的宿主能力

| # | 文件 + 函数/位置 | 改动 | 必要性 |
| --- | --- | --- | --- |
| 1 | `internal/orcabots/builtin.go`（新，06/07 §4 同款） | `builtin.Register(Definition{ID:"orca-bots", Name:"Orca Bots", Version:"1.0.0", Description:"仿 Orca 的 Bots / 聊天 / 工作区 / 项目面板", Icon:"Bot", Color:"#f472b6", Category:"ai", Permissions:[]string{"api:proxy","notifications"}, Backend:&builtin.Backend{Mode:"native"}, Contributes: Panels:{{ID:"orca-bots", Title:"Bots", Icon:"Bot", Type:"native", Entry:"OrcaBotsPanel", Order:72, Description:"Bots / 聊天 / 工作区 / 项目 一体化面板", Category:"extension", FullBleed:true}}})`；`internal/api/orcabots_builtin.go` 空白 import（仿 `internal/api/nginx_builtin.go`） | 必需（骨架） |
| 2 | `internal/plugins/builtin/builtin.go` `Panel` 结构（L16）+ `internal/plugins/manifest.go` `PanelSpec`（L46）+ `ValidateManifest` 面板循环（L282） | 新增 `FullBleed bool \`json:"fullBleed,omitempty"\``；仅在 `builtin=true` 且 `type=="native"` 时允许 `true`，否则 400 中文错误；`builtinToManifest` 走 JSON 往返自动带过；`cloneDefinition` 值拷贝自动包含 | 必需（否则 `DisallowUnknownFields` 拒绝清单） |
| 3 | `components/plugins/nativePanels.tsx` `NativePanelProps`（L18）/ `NATIVE_PANELS`（L65） | 扩展 props：`onNavigate?: (view: string) => void; onOpenHost?: (hostId: string) => void; onOpenFiles?: (hostId: string) => void`（可选，向后兼容 9 个现有面板）；映射 `OrcaBotsPanel: lazyNative("OrcaBotsPanel", () => import("@/components/panels/orcabots/OrcaBotsPanel")...)` | 必需 |
| 4 | `components/plugins/PluginPanelHost.tsx` `PluginPanelHostProps`（L10）与 native 分支（L64–73） | 透传 `onNavigate`（现只给 `PluginFrame`）、`onOpenHost`、`onOpenFiles` 给 `Native`；`PluginPanelHostProps` 新增 `onOpenHost?/onOpenFiles?` | 必需 |
| 5 | `components/layout/ConsoleShell.tsx` L1620–1637 调用处 | 传入 `onOpenHost={handleOpenHost}`、`onOpenFiles={openFilesForHost}`（已有回调和类型）；`activePluginPanel` 增加 `fullBleed` 字段判断 | 必需 |
| 6 | `components/layout/ConsoleShell.tsx` `sidebarRail`（L1070）、rail（L1224）、Sidebar 容器（L1244）、抽屉（L1656） | `const fullBleed = Boolean(activePluginPanel?.fullBleed)`；`sidebarRail = !hideChrome && ((view==="terminal" && terminalLayout.sidebarCollapsed) || fullBleed)`；fullBleed 时隐藏 300px 容器；48px rail 在 fullBleed 下渲染 `btn-host-sidebar-open`（`PanelLeftOpen`）与主机计数，终端路径仍渲染 `btn-sidebar-rail-expand`（`verify-collapse-ui` 不受影响）；抽屉 class 改为 `cn("fixed inset-0 z-[60]", !fullBleed && "lg:hidden")`，`navigate()` 内已 `setMobileNavOpen(false)`（L471） | 强烈建议（避免双 300 栏）；可回退为 `ui.bots.fullBleed=false` 时保留宿主侧栏 |
| 7 | `components/layout/ConsoleShell.tsx` `PLUGIN_ICONS`（L141）、`components/hub/HubView.tsx` `ICON_MAP`（L215）/ `PLUGIN_PANEL_DEFAULTS`（L203）、`components/CommandPalette.tsx` `PALETTE_PLUGIN_ICONS`（L148） | 各补 `Bot` 图标（lucide `Bot` 已存在于 1.94）；`PLUGIN_PANEL_DEFAULTS["orca-bots"] = {title:"Bots", desc:"Bots / 聊天 / 工作区 / 项目", category:"extension", color:"#f472b6", icon: Bot}` 作元数据缺失兜底 | 必需（否则显示 Puzzle） |
| 8 | `src/styles/globals.css`（追加到文件末 `.hub-*` 块后） | `.bots-rail`、`.bots-tree-guides`、`.bots-hover-actions`（纯 `:hover`/`:focus-within`）、`.bots-spin`（`@keyframes bots-spin`）、`.bots-match`；不改现有 token | 建议 |
| 9 | `lib/nebula-events.ts` `NEBULA_EVENTS`（L8） | v1 不需要；v1.1 增 `openBot:{botId, chatId?}` 与 `NEBULA_VIEW_LABELS` 补充「Bots」（若 09 要让其他面板跳到某 Bot） | 可选 |
| 10 | `components/layout/TopBar.tsx` 通知占位（L279） | v1 不动；v1.1 可将铃铛变为可点按钮显示 total needs-you 角标（`topbar-needs`），数据从 `orca-bots` SSE 汇总或宿主事件总线取 | 可选 |
| 11 | `internal/plugins/panelmeta/panelmeta_test.go`、`scripts/verify-hub-meta.mjs` | 现有断言是「≥ 9 个内置」「9 个映射一致」，新增面板不破；若后续改为精确相等需同步（10 负责） | 回归确认 |
| 12 | `scripts/verify-orcabots-ui.mjs`（新，自动被 `verify-all.mjs` 发现；端口约定避开已用端口） | Playwright 验收 §6；截图目录 `docs/screenshots/orcabots/`；`NEBULA_AUTH_DISABLED=1` 启动临时服务（仿 `verify-hub-ui.mjs` L165–200） | 必须（验收） |

**不新增的宿主能力**：不改 `lib/ui-prefs.ts`（`useUiPref("bots.…")` 直接可用，注意 300ms 防抖与 16KB 请求上限：折叠表裁剪到最近 80 个键）；不改 `internal/api/plugins.go` `handlePluginAPIProxy`（native 分支已剥前缀、SSE Flush 由 `apiJSONWriter` 支持）；不改 `ConsoleShell` `ViewKey`/`BASE_VIEW_KEYS`（面板走 `plugin-panel:` 动态键，已在 L124–137 支持，且 L734 过滤 `BASE_VIEW_KEYS` 不冲突）；不改 `Sidebar.tsx`（主机侧栏保持原样）。

**与 `ui.bots.*` 偏好 schema**：`{filter:"all"|"needs"|"working", collapsed:{bots:<id>:bool, chats:<id>:bool, projects:<id>:bool, sections:{projects:bool}}, selectedWorkspaceId, railWidth:320, compact:false, hostSidebarPinned:false}`。

## 5. 风险与取舍

1. **fullBleed 改宿主外壳**：触及 `ConsoleShell` 侧栏/抽屉逻辑，可能影响 `verify-collapse-ui`（终端折叠）与 `ui-verify` 移动端抽屉（`H-13`）。缓解：仅当 `fullBleed` 为真时改变分支，终端/其他视图保持原逻辑；测试分别覆盖「终端折叠」「Bots fullBleed」「Bots 展开宿主侧栏」。若不改宿主，500px 面板内 300+300 在 1024 宽会挤爆详情，所以**推荐做**，但作为独立提交可回滚。
2. **信息密度 vs 可读性**：Orca 截图 9px 级信息很多；我们按 11/12/13px 三档、行高 28/30/52px，保证 390px 屏不溢出；紧凑模式隐藏摘要。牺牲：一屏可见 Bot 数少约 20%，可接受。
3. **状态语义偏差**：Orca 的「N 徽标」是 questions/asks，而 07 统一为 `ob_needs`（含权限、计划审批、失败升级）；UI 统一叫「待你处理」并沿用橙色问号图标，避免两套计数。07 §3.7 要求的 `Needs you · <title>` 摘要行放在 Bot 行下方（当 `unread` 摘要优先级低时替换摘要）。
4. **错误文案**：后端返回 `code` + `message`，前端维护领域词表；未知 code 显示 `message.slice(0,24)` 并加 `ⓘ` 图标；不把 stderr 原样塞进行内（只进错误弹窗并脱敏，08）。
5. **SSE 与鉴权**：同源 EventSource 自动带 Cookie，但若未来支持 API Token 登录/跨域嵌入，EventSource 需改 `fetch` 流式（03 处理）；断线时轮询兜底避免「UI 永远转圈」。
6. **外部 Orca 镜像**：只读行与本地 Bot 同树展示可能让用户误以为可写；用 `external` 标记、禁用写操作右键项、tooltip 说明；镜像刷新频率低（30s 轮询），不混入本地 SSE。
7. **图标表遗漏**：`PLUGIN_ICONS`/`ICON_MAP`/`PALETTE_PLUGIN_ICONS` 三处任一处未加 `Bot` 都只表现为 Puzzle 图标，不易被单测发现 → 验收清单专门检查。
8. **卡片数断言**：`verify-hub-ui.mjs` 断言 `cards >= 18`（新增后 19 通过）；`hub-footer-count` 文案动态，不断言具体数；`panelmeta_test.go` 按 `want` 表查询不枚举总数。
9. **不做的事**：不复刻 Orca 最左 rail；不在 v1 做拖拽排序与 rail 宽度拖拽（CSS 变量预留）；不把宿主 `Sidebar` 改写为 Bots 侧栏（主机管理仍走原侧栏，Bots 面板只读主机并跳转）。

## 6. 验收检查点

1. **构建与注册**：`npm run typecheck`、`npm run build:web`、`go test ./internal/plugins/... ./internal/orcabots/...` 通过；`GET /api/plugins/contributions` 含 `{id:"orca-bots", pluginId:"orca-bots", builtin:true, type:"native", entry:"OrcaBotsPanel", fullBleed:true, category:"extension", icon:"Bot", color:"#f472b6", order:72, description.length<=120}`；`nav-plugin-orca-bots` 出现在 `nav-more` 菜单；Hub 出现 `hub-card-plugin-panel:orca-bots:orca-bots`；命令面板出现 `command-palette-item-nav-plugin-orca-bots-orca-bots`。
2. **面板打开与 fullBleed**：点击入口后 `view-plugin-orca-bots` 可见、`orca-bots-root` 存在；1440×900 下宿主 300px 侧栏隐藏、`sidebar-rail` 可见；点击 `btn-host-sidebar-open` 打开主机抽屉且 `sidebar-hosts` 可见，选主机后抽屉关闭；访问终端视图仍可通过 `btn-sidebar-rail-expand` 折叠/展开（原回归不变）。
3. **快照渲染（fixture：2 Bot、3 Chat、4 工作区、3 项目、含 2 条 `delete_failed`、1 条 pending needs）**：`bot-row-*` 数量正确；`bot-needs-badge-*` `data-count="1"` 且 `aria-label` 正确；`bot-ws-error-*` `data-code="delete_failed"` 文案「删除失败」；`bot-ws-abbr-*` 出错项 `data-error="1"`；working 行 `bot-status-glyph-*` `data-status="working"` 且 reduced-motion 下无旋转动画；`bot-project-ws-host-*` `data-online="0"` 显示 `WifiOff`。
4. **搜索/过滤/折叠**：`/` 聚焦 `bots-search`，输入 `w4` 只剩匹配工作区且父项展开；`bots-filter-needs` 只显示有待办的 Bot；无匹配 `bots-no-match` 可见，点击清空恢复；折叠 `bot-chat-toggle-*` 后刷新仍折叠（`settings.ui.bots.collapsed` 持久化），`collapsed` 键数 ≤80。
5. **交互**：点击 `bot-ws-*` 详情头更新；右键 Bot 出现 `bot-ctx-menu`，选「删除 Bot…」弹 ConfirmDialog，取消后无变化、确认后行消失并 toast；点击 `bot-ws-error-*` 打开 `bot-error-dialog` 并含中文 message 与日志；Needs 卡片点「允许一次」触发 POST，成功后徽标计数减 1（模拟 SSE `needs.resolved` 2s 内反映）。
6. **键盘与无障碍**：Tab 进树后 `↓/→/Enter` 可选中工作区；`aria-expanded`/`aria-selected` 与 DOM 状态一致；所有纯图标按钮有 `aria-label`；axe 扫描无 critical（或人工核对无缺 label）。
7. **实时与降级**：SSE 推送 `needs.created` 2s 内更新徽标与底栏；阻断 `/events` 后 10s 内 header 显示 `轮询中` 且 `orca-bots-root[data-stale]` 变化；恢复后回 `实时`；API 500 时显示 `bots-rail-error` 与 `btn-bots-retry`，点击重试恢复。开启鉴权（不设 `NEBULA_AUTH_DISABLED`）未登录访问 `/api/plugins/orca-bots/api/sidebar` 返回 401。
8. **响应式**：1440×900、1024×768、768×1024、390×844 四档截图于 `docs/screenshots/orcabots/`；每档 `document.documentElement.scrollWidth <= innerWidth`、面板内无横向溢出；390px 下 `data-rail-mode="single"`，点行进入详情、`bots-mobile-back` 返回；`/*` 文本截断不撑破行。
9. **回归**：`verify-all` 既有模块 `hub-ui`、`hub-meta`、`hub-tabs-ui`、`plugins-ui`、`collapse-ui`、`web` 全 PASS；`pageshow` 后无 console error / pageerror / 非预期 4xx；`verify-orcabots-ui.mjs` 全 PASS 并被 `verify-all --list` 自动发现。
10. **视觉验收**：1440×900 截图与 Orca 参考截图并排核对：层级（搜索 → Bots → 聊天 → 工作区 → 项目）、缩写徽标、主机标签、`离线`/`N小时`/旋转圈/月亮/插头/错误行的存在与位置一致；霓虹仅出现在选中条、主按钮、状态点与待办/错误徽标；无重叠、无截断错位。
