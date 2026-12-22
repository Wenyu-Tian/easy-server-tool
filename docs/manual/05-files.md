# 05 文件管理（SFTP）

在主机侧栏点击「文件」图标或视图标签「文件管理」（`Alt+4`）进入。文件管理针对左侧选中的主机，通过 SFTP 协议操作远程文件。

## 1. 浏览目录

- 顶部路径栏（面包屑 + 可编辑路径输入），回车跳转；输入错误路径会显示友好错误并可重试。
- 双击目录进入；文件列表显示图标（按类型着色）、名称、大小、修改时间、权限。
- 工具栏：返回上级、刷新、显示/隐藏隐藏文件、新建文件夹、上传、下载、删除等；右上角搜索。

![文件列表](../screenshots/go/D-01-files-list.png)
![进入目录](../screenshots/go/D-02-files-directory.png)
![空目录](../screenshots/go/D-04-files-empty-dir.png)
![错误路径提示](../screenshots/go/D-10-files-error-path.png)

## 2. 上传与下载

- 点击「上传」选择文件，或直接把文件拖拽到列表区域；支持多文件，实时进度条。
- 下载：单击文件的下载图标（流式下载，大文件友好）；目录可打包为 zip 下载。
- 上传完成后列表自动刷新。

![上传中](../screenshots/go/D-05-files-uploading.png)
![上传完成](../screenshots/go/D-06-files-uploaded.png)

> 上传/下载等对话框的尺寸在各分辨率下都有上限（`min(85vh, 720px)`），移动端不溢出。

## 3. 新建、重命名、删除

- 新建文件夹：点击「新建文件夹」，输入名称回车。
- 重命名：菜单/图标「重命名」→ 对话框输入新名称。
- 删除：点击「删除」→ 确认对话框（可多选）→ 确认后刷新。
- 右键文件可看到 预览 / 编辑 / 下载 / 重命名 / 复制路径 / 权限 / 压缩 / 解压 / 删除。

![新建文件夹对话框](../screenshots/go/D-03-files-mkdir-dialog.png)
![重命名对话框](../screenshots/go/D-07-files-rename-dialog.png)
![删除确认](../screenshots/go/D-08-files-delete-confirm.png)
![删除后](../screenshots/go/D-09-files-after-delete.png)

## 4. 在线预览与编辑（CodeMirror 6）

内置代码编辑器基于 **CodeMirror 6**（按需懒加载），打开文本/脚本文件时可只读预览或进入编辑：

- **预览**：语法高亮、行号、换行开关、复制、下载、进入编辑；图片文件显示图片预览。
- **编辑**：多语言语法高亮（Go / JS / TS / Python / Shell / JSON / YAML / SQL / HTML / CSS / PHP / Java / C++ / Markdown 等）、行号、搜索替换、自动缩进、保存到远程（原子写入）、关闭前未保存提示、重新加载。
- 二进制/过大文件自动切换为提示，不尝试文本渲染。

![文本预览](../screenshots/ux/01-file-preview-text.png)
![代码编辑器](../screenshots/ux/02-file-editor.png)
![图片预览](../screenshots/ux/03-file-preview-image.png)

## 5. 权限、压缩与解压

- **修改权限**：右键 →「权限」，输入八进制权限（如 `755`、`644`），递归可选。
- **压缩**：选中多个文件/目录 → 右键 →「压缩」，输入目标 zip 名称，生成 zip 并刷新列表。
- **解压**：对 `.zip` 文件右键 →「解压」，解压到当前目录或指定目录。

![修改权限对话框](../screenshots/ux/04-file-chmod.png)
![压缩解压菜单](../screenshots/ux/05-file-compress-extract.png)
![压缩对话框](../screenshots/ux/05a-file-compress-dialog.png)
![压缩结果](../screenshots/ux/05b-file-compress-result.png)

## 6. 移动端

窄屏下文件列表横向可滚动，操作栏收进「⋯」菜单；上传/预览对话框全宽显示。

![移动端文件管理](../screenshots/ux/11-mobile-files.png)
