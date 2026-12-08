<p align="center">
  <img src="./assets/logo.svg" width="96" height="96" alt="Anti-IDE Logo" />
</p>

<h1 align="center">Anti-IDE</h1>

<p align="center">
  <strong>在 Antigravity 侧边栏嵌套一个轻量级 Cursor IDE</strong><br/>
  <em>A lightweight Cursor-style IDE embedded right inside Antigravity's side pane — built on official MCP Apps.</em>
</p>

<p align="center">
  <a href="#中文说明">中文文档</a> · <a href="#english-guide">English Guide</a> · <a href="#-安装--install">快速安装 / Quick Install</a>
</p>

---

## 📸 使用截图 / Preview

![Anti-IDE Side Pane Preview](./docs/screenshot-main.jpg)

> **左（对话）+ 中（文件树）+ 右（CodeMirror 6 代码编辑器 & 悬浮引用条）**：选中任意代码行，上方立即弹出 Cursor 风格悬浮条，支持 **`+ 引用行号`**、**`+ 附带代码`**、**`💬 发送`**，与 Antigravity 对话无缝联动。

---

## 中文说明

**Anti-IDE** 是专为 **Google Antigravity** 打造的官方标准 **MCP App** 插件（由 `dsh-workbench-panel` 与 `dsh-devproc` 融合重构而来），无需任何 CDP 注入或破坏宿主进程，安装即用。

### ✨ 核心功能

- **CodeMirror 6 完整代码编辑器**
  - 原生支持 **Vue / WXML / HTML / CSS / SCSS / JS / TS / JSX / TSX / Python / JSON / Markdown** 语法高亮。
  - 代码折叠、括号匹配、`Ctrl+F` 查找替换、`Ctrl+S` 原子保存、深浅色主题自动跟随 Antigravity（Light+ / One Dark）。
  - 超过预览行数的大文件自动锁定只读保护，避免误覆盖截断；保留原文件 `CRLF / LF` 与末尾换行。
- **Cursor 风格选区联动**
  - 鼠标拖选任意代码行，选区正上方弹出悬浮条：**`+ 引用行号`**（轻量 `@路径 L17-28`）、**`+ 附带代码`**、**`💬 直接发送`**、**`📋 复制引用`**。
- **多文件标签 + `Ctrl+P` 快开 + 折叠文件树**
  - 最多同时保持 12 个文件标签页，保留未保存草稿与滚动位置。
  - `Ctrl+P`（或点顶部 `⌘P`）全局模糊检索并秒开文件；窄栏可点 `◧` 一键收起文件树。
  - 文件树支持**右键菜单**：新建文件/文件夹、重命名、删除、复制相对路径、在此目录运行命令、资源管理器定位。
- **Git 变更审查闭环（「变更」Tab）**
  - 点击顶部 **「变更」** 页签或文件头部的 Git 分支胶囊，查看所有未提交修改的红绿 Diff，并一键 **`📎 引用 Diff 到聊天框`**。
- **devproc 开发进程监控 + 微信开发者工具联动**
  - 顶部胶囊自动探测运行中的 uni-app（小程序/H5）/ Vite / Next / Python / Node / Java / Go / .NET 等开发进程与监听端口。
  - 一键复制 URL、浏览器打开、打开产物目录、**「微」直接拉起微信开发者工具并切到当前产物目录**（自动从 Windows 注册表识别 `cli.bat`）、以及关闭进程。
  - 支持文件变动监听与 `fde_report_status` 工具上报：**`正在修改`**（琥珀呼吸点）→ **`已改好 ✓`**（绿点，点击跳转源码）。
- **内置终端**
  - 支持 PowerShell / CMD 切换、快捷命令胶囊、单调游标实时输出，并支持 **`💬 发给 Agent`** 一键将报错日志丢给对话排查。
- **秒开金属启动页 & `/wb` 快捷指令**
  - 零白屏金属质感启动动画；在任意绑定了工作区的对话里输入 `/wb` 回车即可自动定位项目并打开侧栏。

### 🔒 安全与工程保障

- **服务端强制工作区授权**：所有文件/搜索/Git/终端工具均受 `resolveAuthorizedRoot` + `realpath` 校验约束，防止符号链接/Junction 逃逸与 NTFS ADS 路径注入。
- **原子写入 & 并发安全**：写入采用临时文件原子替换 + `mtimeMs:size` 版本冲突校验，冲突时保留草稿提示用户；轻量 `wb_stat` 自动重载。

---

## English Guide

**Anti-IDE** brings a fast, Cursor-like side-by-side coding workspace into **Google Antigravity** using the official **MCP App** (`ui://` + `aux_pane`) specification — zero host patching or CDP hacks required.

### ✨ Highlights

- **CodeMirror 6 Editor**: Multi-language syntax highlighting (`JS/TS/JSX/TSX/Vue/HTML/CSS/JSON/Python/Markdown`), folding, `Ctrl+F` search/replace, `Ctrl+S` atomic save, automatic Light/Dark theme sync, and read-only guard on truncated large files.
- **Cursor-style Selection Popover**: Highlight any lines in the editor to pop up **`+ Quote Lines`** (`@path L17-28`), **`+ With Code`**, **`💬 Send`**, and **`📋 Copy`**.
- **Multi-File Tabs, `Ctrl+P` Quick Open & Tree CRUD**: Up to 12 open tabs preserving drafts and scroll positions, `Ctrl+P` fuzzy file finder, collapsible tree (`◧`), and full right-click menu (New File/Folder, Rename, Delete, Copy Relative Path, Open in Terminal, Reveal in Explorer).
- **Git Changes & Diff Review**: Dedicated **Changes** tab with status badge, unified diff viewer, and one-click **`📎 Quote Diff to Chat`**.
- **Live Dev Process Monitor (`devproc`) & WeChat DevTools**: Auto-detects running dev servers (uni-app, Vite, Next, Python, Node, Java, Go, .NET), probes listening URLs, launches WeChat DevTools to the build output, and surfaces live Agent **`Editing` / `Done ✓`** status capsules.
- **Embedded Terminal & `/wb` Shortcut**: PowerShell/CMD runner with monotonic log cursor and one-click **`💬 Send to Agent`** for log debugging.

---

## 🚀 安装 / Install

### 方式一：克隆并一键安装 / Clone & Install (Recommended)

```bash
git clone https://github.com/2426834555-ui/Anti-IDE.git
cd Anti-IDE
node install.mjs
```

> 安装脚本会自动把插件复制到 `~/.gemini/config/plugins/fde-workbench` 并安装运行时依赖（已包含预构建好的单文件 `ui/dist/app.html`，无需重新编译）。
> Antigravity 会自动发现本地插件，无需重启即可使用。

### 卸载 / Uninstall

```bash
node install.mjs --remove
```

### 使用方法 / Usage

1. **右侧边栏打开**：在 Antigravity 对话界面右侧边栏点击 **`+`** → 选择 **`Anti-IDE`**。
2. **斜杠命令**：在已绑定项目目录的对话中输入 **`/wb`** 回车，自动定位当前项目并打开侧栏。
3. **快捷键**：
   - `Ctrl+P`：快速跳转文件 / Quick Open
   - `Ctrl+S`：保存当前修改 / Atomic Save
   - `Ctrl+F`：编辑器内查找替换 / Find & Replace

---

## 🛠️ 本地开发 / Development

```bash
npm install
npm run build   # Bundles ui/src/app.js + CodeMirror 6 + metallic splash into ui/dist/app.html
```

---

## 📄 License

[MIT](./LICENSE) © 2026 [2426834555-ui](https://github.com/2426834555-ui)
