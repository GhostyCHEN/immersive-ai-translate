# 沉浸 AI 翻译 · Antigravity Chrome 插件

免 API Key 的网页双语沉浸式中文翻译插件，支持 **macOS / Windows / Linux**。  
通过本机零依赖 Node.js 桥接服务直接调用官方 **Antigravity CLI (`agy`)** 无头模式，复用当前本机 Antigravity (Gemini) 客户端登录态，无需单独购买或填写 API Key。

## 核心特性

- **零 API Key · 零第三方依赖**：本地服务端纯 Node.js 原生模块实现，Chrome 插件纯 Manifest V3 原生 JS/CSS，无需打包构建，克隆即可直接加载。
- **跨平台支持（macOS & Windows）**：
  - 自动定位本机 `agy` / `agy.exe`（并支持 `gemini` CLI 回退）。
  - 自动继承系统代理（macOS 读取 `scutil --proxy`，Windows 读取系统 Internet Settings 注册表代理），代理软件开着系统代理即可直连，无需每次手动配 `HTTPS_PROXY`。
  - 提供一键启动与后台开机自启脚本（macOS LaunchAgent / Windows 静默无黑框自启）。
- **沉浸式双语体验**：
  - **双语对照 / 仅看译文** 无缝切换（不破坏原网页 DOM 结构与点击事件）。
  - **4 套译文视觉样式**：左竖线、简洁无框、柔光底纹、虚线下划线，自动适配深浅色网页。
  - **视口优先按需批处理**：`IntersectionObserver` 懒加载 + SPA 动态内容 `MutationObserver`，自动跳过代码块、输入框和已是中文的段落，保留行内 `<code>` 原样不误译。
- **高效交互与省额度设计**：
  - 右侧可拖拽进度悬浮球、快捷键翻译（Windows `Alt + T` / macOS `Option + T`）。
  - 按住 `Alt` / `Option` 点击任意段落单段即时翻译、划词翻译悬浮气泡、右键菜单翻译、按域名自动翻译。
  - 默认单路串行并发（`MAX_CONCURRENCY=1`）+ 持久化本地 LRU 缓存，温柔省配额，重复页面秒出译文。

---

## 快速开始

### 前置准备（macOS 与 Windows 通用）

1. 已安装 **Node.js >= 18**（[下载 Node.js](https://nodejs.org/)）
2. 已安装 **Antigravity CLI (`agy`)**，并在终端执行过一次 `agy` 完成账号登录（登录完成后输入 `/exit` 退出即可）。

---

### macOS / Linux 启动步骤

1. **拉取仓库**：
   ```bash
   git clone https://github.com/GhostyCHEN/immersive-ai-translate.git
   cd immersive-ai-translate
   ```
2. **启动本地翻译服务**（默认监听 `http://127.0.0.1:17865`）：
   - 临时使用：`./start.sh`（或 `npm start`）
   - 后台开机自启（无需每次开终端）：
     ```bash
     ./install-launchagent.sh
     ```
3. **加载浏览器插件**（见下方「在 Chrome / Edge 中安装插件」）。

---

### Windows 接入步骤（3 步上手）

1. **拉取仓库**（需已安装 Node.js >= 18 且终端已登录过 `agy`）：
   ```powershell
   git clone https://github.com/GhostyCHEN/immersive-ai-translate.git
   cd immersive-ai-translate
   ```
2. **启动本地翻译服务**（默认监听 `http://127.0.0.1:17865`）：
   - 临时使用：直接双击目录里的 **`start.bat`**（或在 PowerShell 运行 `.\start.ps1` / `npm start`），看到控制台输出 **`[就绪] 已通过本地 agy 授权`** 即表示成功。
   - 后台静默开机自启（无黑框窗口常驻）：
     ```powershell
     powershell -ExecutionPolicy Bypass -File .\install-startup-windows.ps1
     ```
   - 如需取消自启并停止后台服务：
     ```powershell
     powershell -ExecutionPolicy Bypass -File .\uninstall-startup-windows.ps1
     ```
3. **加载浏览器插件**：
   - 在 Chrome (`chrome://extensions/`) 或 Edge (`edge://extensions/`) 开启 **开发者模式（Developer mode）**
   - 点击 **加载已解压的扩展程序（Load unpacked）**，选中项目里的 **`extension`** 文件夹
   - 打开任意外语网页，按 **`Alt + T`** 或点击页面右侧悬浮球 **「译」** 即可开始沉浸式双语翻译。

---

### 在 Chrome / Edge 中安装插件（所有系统通用）

1. 打开浏览器扩展管理页：
   - Chrome：`chrome://extensions/`
   - Edge：`edge://extensions/`
2. 打开 **开发者模式（Developer mode）**。
3. 点击 **加载已解压的扩展程序（Load unpacked）**，选择本项目下的 **`extension`** 文件夹。
4. 点击工具栏插件图标，右上角显示绿点 **「已连接 · agy」** 即表示就绪。
5. 打开任意外语网页（如 GitHub、Hacker News、MDN），按 **`Alt + T`**（macOS 为 **`Option + T`**）或点击页面右侧悬浮球 **「译」** 即可体验！

---

## 常见问题

- **终端运行 `agy` 报 `EOF` / 连接中断**  
  服务端会自动读取 macOS / Windows 的系统代理；如果代理软件未开启「系统代理」，可开启代理软件的 TUN / 增强模式，或在启动前手动设置环境变量：
  - macOS / Linux：`HTTPS_PROXY=http://127.0.0.1:7890 ./start.sh`
  - Windows PowerShell：`$env:HTTPS_PROXY="http://127.0.0.1:7890"; .\start.ps1`
- **自定义端口 / 并发数 / `agy` 路径**  
  支持环境变量覆盖：`PORT`（默认 `17865`）、`MAX_CONCURRENCY`（默认 `1`）、`AGY_BIN`（手动指定 `agy` 可执行文件路径）。

---

## 目录结构

```text
immersive-ai-translate/
├── package.json                    # 跨平台 npm start 入口（零外部依赖）
├── start.sh                        # macOS / Linux 一键启动脚本
├── install-launchagent.sh          # macOS 后台开机自启安装脚本
├── start.bat                       # Windows 双击启动脚本 (CMD)
├── start.ps1                       # Windows PowerShell 启动脚本
├── install-startup-windows.ps1     # Windows 静默无黑框开机自启安装脚本
├── uninstall-startup-windows.ps1   # Windows 自启卸载脚本
├── server/
│   └── index.js                    # 零依赖本地桥接服务（跨平台 CLI 定位 + 系统代理自动继承 + LRU 缓存）
└── extension/
    ├── manifest.json               # Chrome Manifest V3 清单
    ├── background.js               # Service Worker 请求代理、快捷键与右键菜单
    ├── content.js / content.css    # 沉浸式 DOM 提取、视口批处理、悬浮球、单段/划词翻译
    ├── popup.html / .css / .js     # 弹出设置面板与服务健康检测
    └── icons/                      # 16 / 32 / 48 / 128 PNG 图标
```

## License

MIT
