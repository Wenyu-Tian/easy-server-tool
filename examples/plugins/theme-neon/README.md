# theme-neon — 数据型插件示例（方案 C）

这个插件**不含任何可执行代码**（`backend.mode = "none"`，无前端入口），只通过 `plugin.json` 声明数据贡献点：

- `contributes.themes`：1 套终端主题 `neon-ocean`（xterm `ITheme` 调色板），启用后出现在「终端外观设置」→ 主题列表中；
- `contributes.snippets`：2 条只读快捷命令，合并进 `GET /api/snippets`（`fromPlugin: "theme-neon"`，`readOnly: true`）并展示在「快捷命令」面板；
- `contributes.terminalMenu`：1 条终端右键菜单命令，通过 `GET /api/plugins/contributions` 暴露。

## 安装

- 界面：插件 → 安装插件 → 示例插件 → 安装「Neon Ocean 主题包」；
- API：`POST /api/plugins/install`，`{"sample":"theme-neon"}`，或上传 `dist/theme-neon.zip`。

## 打包

```bash
node scripts/build-sample-plugins.mjs   # 重新生成 examples/plugins/dist/theme-neon.zip
```
