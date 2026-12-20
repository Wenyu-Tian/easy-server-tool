# Go 后端前端改造说明 — Vite 静态 SPA

> 本文档记录前端从 Next.js App Router 迁移为 **Vite + React 19 + TypeScript 单页静态应用** 的结果，
> 产物输出到 `dist/web/`，并由 `scripts/sync-webui.mjs` 同步到 `cmd/nebula/webui_dist/`，
> 通过 `//go:embed all:webui_dist` 打进 Go 单二进制。

## 1. 构建方式

```bash
# 1) 安装依赖（npmmirror 镜像）
npm install

# 2) 类型检查（0 错误）
npx tsc --noEmit        # 或 npm run typecheck

# 3) 构建前端并同步到 cmd/nebula/webui_dist/
npm run build:web       # = vite build && node scripts/sync-webui.mjs
#   -> dist/web/index.html + dist/web/assets/* + dist/web/icon.svg
#   -> cmd/nebula/webui_dist/{index.html,icon.svg,assets/*}（旧产物清空，保留 placeholder.txt）

# 4) 构建 Go 单二进制（前端产物已嵌入）
go build -o /tmp/nebula-w ./cmd/nebula
/tmp/nebula-w -port 3193 -data-dir /tmp/nebula-w-data
```

> ⚠️ `dist/` 与 `cmd/nebula/webui_dist/{index.html,icon.svg,assets/}` 均被 `.gitignore` 忽略（由构建脚本生成）。
> 仓库只保留 `cmd/nebula/webui_dist/placeholder.txt`，使未构建前端时 `go:embed all:webui_dist` 仍可编译。
> **发布二进制前请先执行 `npm run build:web` 再 `go build`。**

## 2. npm scripts

| 脚本 | 命令 | 说明 |
| --- | --- | --- |
| `dev` / `dev:web` | `vite` | 开发服务器，默认端口 5173，代理 `/api` → `http://127.0.0.1:3000`、`/ws`（`ws: true`）→ `http://127.0.0.1:3000` |
| `build` / `build:web` | `vite build && node scripts/sync-webui.mjs` | 生产构建 + 同步到 `cmd/nebula/webui_dist/` |
| `build:web:only` | `vite build` | 仅构建到 `dist/web/` |
| `build:web:sync` | `node scripts/sync-webui.mjs` | 仅同步 `dist/web/*` → `cmd/nebula/webui_dist/` |
| `preview:web` | `vite preview` | 预览 `dist/web` |
| `typecheck` | `tsc --noEmit` | TypeScript 严格模式检查 |
| `verify:web` | `node scripts/verify-web.mjs` | Playwright 联调校验（需先启动 Go 服务，见下） |

## 3. 开发模式

```bash
# 终端 1：启动 Go 后端（默认 127.0.0.1:3000）
go run ./cmd/nebula -port 3000 -data-dir ./data

# 终端 2：启动 Vite 开发服务器（http://localhost:5173）
npm run dev
```

Vite 开发服务器把 `/api/*` 与 `/ws/*`（WebSocket，`ws: true`）代理到 `http://127.0.0.1:3000`；
浏览器端始终使用同源路径（`components/terminal/sessionClient.ts` 用 `window.location.host` + `/ws/terminal`），
因此在 dev 模式下终端 WebSocket 也会经 Vite 代理到 Go 后端。
生产模式下 Go 直接提供 `dist/web` 或嵌入的 `webui_dist`，并对未知路径做 SPA fallback 到 `index.html`。

## 4. 目录变化

| 旧（Next.js） | 新（Vite SPA） | 说明 |
| --- | --- | --- |
| `app/layout.tsx`、`app/page.tsx` | 删除；新增 `index.html` + `src/main.tsx` + `src/App.tsx` | `index.html` 含 `lang="zh-CN" class="dark"`、title、meta description/theme-color/viewport、favicon |
| `app/globals.css` | `src/styles/globals.css` | Tailwind v4 `@import "tailwindcss"; @import "tw-animate-css";` 保持；`@theme`/自定义 utilities 原样保留 |
| `app/icon.svg` | `public/icon.svg` | Vite public 资源，构建时复制到 `dist/web/icon.svg` |
| `next.config.ts`、`next-env.d.ts`、`postcss.config.mjs`、`eslint.config.mjs` | 删除；新增 `vite.config.ts` | Tailwind v4 使用 `@tailwindcss/vite` 插件（不再需要 PostCSS） |
| `geist`（`geist/font/sans`、`geist/font/mono`，Next 专用） | `@fontsource-variable/geist`、`@fontsource-variable/geist-mono` | 在 `src/main.tsx` 引入 `index.css`；`globals.css` 中 `--font-sans` 使用 `"Geist Variable"`，`--font-mono` 使用 `"JetBrains Mono Variable", "Geist Mono Variable"` |
| `components/layout/ConsoleShell.tsx` 的 `next/dynamic` | `React.lazy` + `React.Suspense`（本地 `lazyPanel()` 辅助函数） | 9 个懒加载面板 + 命令面板保留原有加载态 `<PanelLoading label=.../>` 与缺失时 `<PanelUnavailable>` 容错（`import(...).then(...).catch(...)` → `{ default: MissingPanel }`） |
| `lib/**`（`0b0b460` 中随 Node 服务端一起被删除） | 恢复 10 个纯前端模块 | `lib/api.ts`、`lib/utils.ts`、`lib/types.ts`、`lib/audit-shared.ts`、`lib/nebula-events.ts`、`lib/snippet-types.ts`、`lib/batch/types.ts`、`lib/storage/types.ts`、`lib/panels/installer-catalog.ts`、`lib/dashboard.ts`（从旧 `lib/dashboard.ts` 拆出的纯类型文件，无 Node 依赖；原服务端采集逻辑由 `internal/api/dashboard.go` 实现） |
| `package.json` | 移除 `next`、`eslint-config-next`、`eslint`、`geist`、`@tailwindcss/postcss`、`@aws-sdk/*`、`ssh2`、`ws`、`archiver`、`better-sqlite3` 等 Node 服务端依赖；新增 `vite`、`@vitejs/plugin-react`、`@tailwindcss/vite`、`vite-tsconfig-paths`、`@fontsource-variable/geist(-mono)`；设置 `"type": "module"` | 重新生成并提交 `package-lock.json` |
| `tsconfig.json` | 移除 `plugins: [{name:"next"}]`、`.next` include、`next-env.d.ts`；新增 `types: ["vite/client"]`，`include` 限定为 `src/`、`components/`、`lib/`、`vite.config.ts`；保留 `paths: {"@/*": ["./*"]}`、`jsx: react-jsx`、`strict` | 索引脚本、Go 目录不参与 `tsc` |
| — | 新增 `scripts/sync-webui.mjs`、`scripts/verify-web.mjs` | 同步产物 / Playwright 联调校验 |
| — | 新增 `docs/screenshots/W-*.png`、`docs/screenshots/W-report.json` | 本次验证截图与报告 |

> 说明：`components/**` 中的 `"use client"` 指令对 Vite 构建无影响，保留原样未批量删除。
> `grep -rn 'from "next/' components lib src` 为空；代码中无 `process.env.*` / `next/link` / `next/image` / `next/navigation` / `next/font` 引用。

## 5. 验证结果

环境：Linux，Node v24.24.0，npm 11.21.3，Chromium（playwright-core 1.55.0，`~/.cache/ms-playwright/chromium-1187`），
Go 服务 `/tmp/nebula-w -port 3193 -data-dir /tmp/nebula-w-data`。

| 项目 | 结果 | 备注 |
| --- | --- | --- |
| `npm install` | PASS | 新增 `vite@8.4.4`、`@vitejs/plugin-react@6.3.1`、`@tailwindcss/vite@4.3.5`、`vite-tsconfig-paths@6.1.1`、`@fontsource-variable/geist@5.3.1`、`@fontsource-variable/geist-mono@5.3.1` |
| `npx tsc --noEmit` | PASS | 0 错误 |
| `npm run build:web` | PASS | 49 个文件、约 1.78 MB 同步至 `cmd/nebula/webui_dist/`；产物：`dist/web/index.html`、`dist/web/icon.svg`、`dist/web/assets/*`（主 bundle `index-*.js` 997.76 kB / gzip 286.48 kB，CSS 173.41 kB / gzip 27.66 kB，各面板为独立懒加载 chunk） |
| `go build -o /tmp/nebula-w ./cmd/nebula` | PASS | 嵌入 `webui_dist` 成功 |
| Go 静态托管 / SPA fallback | PASS | `/` 200 `text/html`；`/assets/index-*.js` 200 `text/javascript`；`/some/deep/route` 200 且返回 `index.html` |
| Vite dev 代理 | PASS | Go 监听 3000 时，`http://127.0.0.1:5173/` 200，`/api/hosts` 200 `{"hosts":[]}`，`/api/dashboard/overview` 200，501 API 原样透传 501 |
| `node scripts/verify-web.mjs`（Playwright 联调） | PASS **22 / 22** | 见下 |

Playwright 校验（1440×900 + 390×844 窄屏）：
- 首页 200，title 为 `NEBULA Console · 星云终端管理控制台`，`<html lang="zh-CN" class="dark">`，`[data-testid="shell-root"]` 可见；
- 仪表盘渲染正常（宿主机 CPU/内存/磁盘指标图表、0 台主机统计等）；
- 9 个导航项 `nav-dashboard / nav-terminal / nav-files / nav-software / nav-storage / nav-forwards / nav-batch / nav-snippets / nav-audit` 均可见；
- 逐个点击导航后对应 `view-*` 容器可见，**未出现**「模块暂不可用」占位或残留加载态（9 个懒加载面板全部正常渲染）；
- 仪表盘真实数据加载、各面板空状态/初始化页面正常；
- `Ctrl+K` 打开命令面板、`Esc` 关闭、`Ctrl+K` 再次切换关闭均通过；
- **console error：0**（另有 3 条浏览器网络错误 `Failed to load resource: 501` 来自尚未实现的 Go API，见下，不属前端问题，脚本单独归类为 `pendingConsoleErrors`）；
- **pageerror：0**；**404/500 资源或 API 请求：0**；1440 宽度无横向溢出；
- 截图（保存于 `docs/screenshots/`，已用 Read 逐张核对中文显示正常、布局无溢出、无乱码）：
  - `W-01-dashboard.png`、`W-02-dashboard.png`（仪表盘）
  - `W-03-terminal.png`（终端）、`W-04-files.png`（文件管理）、`W-05-software.png`（软件中心）
  - `W-06-storage.png`（网盘）、`W-07-forwards.png`（端口转发）、`W-08-batch.png`（批量执行）
  - `W-09-snippets.png`（快捷命令）、`W-10-audit.png`（会话记录）
  - `W-11-command-palette.png`（命令面板）、`W-12-mobile-dashboard.png`（390 窄屏）
  - 原始结果：`docs/screenshots/W-report.json`

### 后端尚未就绪的 API（记录，不判前端失败）

联调时以下 Go 路由仍返回 `501 {"error":"not implemented"}`（对应 worker 尚在实现，前端展示空状态/默认错误提示属预期）：

| 方法 | 路径 | 前端表现 |
| --- | --- | --- |
| GET | `/api/forward/rules` | 端口转发面板显示“转发规则加载失败 / not implemented”+ 重试按钮（同时弹出 toast） |
| GET | `/api/storage/connections` | 网盘面板左侧显示“读取连接失败 / not implemented”，右侧显示“无法加载对象存储连接”+ 重试按钮 |
| GET | `/api/install/tools` | 软件中心在无主机时展示“还没有可安装软件的主机”空状态；配置主机后调用该接口会提示 501 错误 |

其余已就绪接口（`/api/hosts`、`/api/dashboard/overview`、`/api/snippets`、`/api/audit`、`/api/sessions`、`/api/batch/executions`）均返回 200 且被前端正常消费。

## 6. 遗留

1. 上述 3 个 501 API 待对应后端 worker 完成后，重跑 `npm run build:web && go build && node scripts/verify-web.mjs` 可消除 3 条 501 网络错误（预期 console error 与 pending 均归零）。
2. 根目录遗留的旧 `scripts/ui-verify.mjs`（仍引用 `next build` / `server.mjs`）已失效；未在本次所有权内删除，建议统一清理或由 QA 替换为 `scripts/verify-web.mjs` / 新的 Go 版全流程 UI 脚本。
3. `README.md` 仍为 Next.js 时代的构建/启动说明（不在本 worker 所有权内）；新的前端构建方式以本文档为准，README 由负责文档的 worker 更新。
4. 主 JS bundle 约 1 MB（gzip 约 286 KB），主要来自 React、xterm.js 及 Radix 组件；面板均已按路由懒加载拆分，如后续需要可继续对 xterm / Radix 做 `manualChunks` 拆分。
5. `next/dynamic` 的 `ssr: false` 在纯 SPA 中无意义；`lazyPanel` 以 `React.lazy` + `Suspense` 等价替代，加载态文案（“正在加载{label}…”）与缺失容错（`PanelUnavailable`）保持一致。
