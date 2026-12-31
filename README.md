# 沉浸 AI 翻译 · Antigravity Chrome 插件

免 API Key 的网页双语沉浸式中文翻译插件，支持 **macOS / Windows / Linux**。  
通过本机零依赖 Node.js 桥接服务直接调用官方 **Antigravity CLI (`agy`)** 无头模式，复用当前本机 Antigravity (Gemini) 客户端登录态，无需单独购买或填写 API Key。

## 核心特性

- **零 API Key · 零第三方依赖**：本地服务端纯 Node.js 原生模块实现，Chrome 插件纯 Manifest V3 原生 JS/CSS，无需打包构建，克隆即可直接加载。
- **跨平台支持（macOS & Windows）**：
  - 自动定位本机 `agy` / `agy.exe`（并支持 `gemini` CLI 回退）。
  - 自动继承系统代理（macOS 读取 `scutil --proxy`，Windows 读取系统 Internet Settings 注册表代理），代理软件开着系统代理即可直连，无需每次手动配 `HTTPS_PROXY`。
  - 支持 Chrome **Native Messaging 插件内「一键启动本地服务」**（并支持按快捷键翻译时自动后台唤醒），以及可选的开机常驻脚本。
- **沉浸式双语体验**：
  - **双语对照 / 仅看译文** 无缝切换（支持快捷键 `Alt+Shift+T` / `Option+Shift+T` 秒切，不破坏原网页 DOM 结构与点击事件）。
  - **译文保留可点击超链接与行内代码**：即使在「仅看译文」模式下，文章中的 `<a>` 超链接依然可直接点击跳转，`<code>` 原样保留。
  - **4 套译文视觉样式**：左竖线、简洁无框、柔光底纹、虚线下划线，自动适配深浅色网页。
  - **首屏极速出字 + 提前一屏预取**：首屏优先小批直出，滚动时提前 900px 静默预取，自动跳过代码块/GitHub Diff/输入框与已是中文的段落。
- **高效交互、英语精学与省额度设计**：
  - **英语精学选词词典 + 右侧浮动生词伴侣面板**：
    - 划选英文单词/短语（或按住 `Option/Alt` 双击单词），结合所在原句生成**国际音标、语境精准释义、词根助记、常用搭配与双语例句**，内置**美音/英音朗读**；划选长句自动给出译文、核心生词拆解与句式亮点。
    - **阅读伴侣右侧浮动面板**：查过的生词自动记入右侧可折叠面板，支持 **「本页 / 生词本 / 🧠 复习」** 三视图切换、搜索过滤、星标永久收藏、**「🙈 遮挡自测」** 与 **艾宾浩斯 SM-2 间隔重复闪卡复习**，以及面板底部一键复制 Markdown / 导出 Anki CSV。
    - **原文生词高亮联动 + AI 一键挑词**：面板里的生词会在网页正文自动带淡黄虚线下划线高亮，点击词卡 `📍` 可直接滚动定位回原文；点 **「✨ AI 挑词」** 可先让本地 AI 精读全文生成导读总结并提炼 10 个核心难词。
  - **全网任意视频实时双语字幕（带字幕 + 无字幕日语生肉全支持）**：
    - **全网通配字幕翻译（含 iframe 穿透）**：支持 YouTube、B站、Netflix、Niconico、Coursera、Vimeo、DPlayer、ArtPlayer、Video.js、Plyr 及任意 HTML5 `<track>` 视频实时叠加中文字幕，支持全屏模式。
    - **无字幕日语生肉「实时语音听译」**：通过 Chrome `tabCapture` + Offscreen 0.35s 防截断重叠 VAD 捕获标签页音频 → **后台常驻 `whisper-server` 毫秒级热推理** → **两段式渐进字幕**（先秒出日语原文，紧接着原地补齐 `agy` 意译中文），页面顶部支持 **`A- / A+` 字号调节、`↑ / ↓` 字幕高度调节**（需运行一次 `./install-asr-macos.sh` 或 `.\install-asr-windows.ps1`）。
    - **英 / 日双语精学词典**：选词精学卡片同时支持英语（音标 + 美/英音）与日语（平假名 + 罗马音 + JLPT 级别 + `ja-JP` 日语发音），统一沉淀到右侧浮动生词面板复习。
    - **日语字幕专项增强**：结合前两句上文补全日语省略主语，自动识别假名及纯汉字短句（如「大丈夫」「了解」），过滤 Whisper 静音幻觉词。
  - **自动优选极速模型**：支持自动从本机 `agy models` 中优选 `Helium / Hydrogen` 极速模型，大幅缩短翻页等待时间并节省额度。
  - **输入框三击空格中译英**：在 GitHub Issue、邮件、社交平台输入框里打完中文，1 秒内连按 3 次空格即可自动替换成地道英文。
  - **自定义术语表（Glossary）**：支持在弹窗配置固定译法（如 `Agent=智能体`），整站译文统一口径。
  - 右侧可拖拽进度悬浮球、快捷键翻译（Windows `Alt + T` / macOS `Option + T`）、`Alt/Option` 点击单段翻译、划词气泡、按域名自动翻译与**网站黑名单（隐藏悬浮球）**。
  - 默认单路串行并发（`MAX_CONCURRENCY=1`）+ 持久化本地 LRU 缓存 + 弹窗实时统计（已译段数/缓存命中率/最近耗时）。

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
2. **注册插件内「一键启动服务」（强烈推荐，只需执行一次）**：
   ```bash
   ./install-native-host.sh
   ```
   注册后回到 Chrome 刷新一下插件，以后直接在插件弹窗点 **「一键启动本地服务」**（或直接按 `Option + T` 翻译时自动唤醒），无需再手动开终端！
   - 手动临时启动：`./start.sh`（或 `npm start`）
   - 开机自动常驻后台：`./install-launchagent.sh`
3. **加载浏览器插件**（见下方「在 Chrome / Edge 中安装插件」）。

---

### Windows 接入步骤（3 步上手）

1. **拉取仓库**（需已安装 Node.js >= 18 且终端已登录过 `agy`）：
   ```powershell
   git clone https://github.com/GhostyCHEN/immersive-ai-translate.git
   cd immersive-ai-translate
   ```
2. **注册插件内「一键启动服务」（强烈推荐，只需执行一次）**：
   ```powershell
   powershell -ExecutionPolicy Bypass -File .\install-native-host-windows.ps1
   ```
   注册后在 Chrome / Edge 刷新一下插件，以后直接在插件弹窗点 **「一键启动本地服务」**（或直接按 `Alt + T` 自动后台唤醒），无需手动开窗口！
   - 手动临时启动：直接双击目录里的 **`start.bat`**（或在 PowerShell 运行 `.\start.ps1` / `npm start`）
   - 开机静默常驻后台（无黑框窗口）：
     ```powershell
     powershell -ExecutionPolicy Bypass -File .\install-startup-windows.ps1
     ```
   - 取消开机自启并停止后台服务：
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
├── install-native-host.sh          # macOS / Linux 注册插件内「一键启动服务」
├── install-asr-macos.sh            # macOS 一键安装本地日语语音识别 (whisper.cpp + small 模型)
├── install-launchagent.sh          # macOS 后台开机自启安装脚本
├── start.bat                       # Windows 双击启动脚本 (CMD)
├── start.ps1                       # Windows PowerShell 启动脚本
├── install-native-host-windows.ps1 # Windows 注册插件内「一键启动服务」
├── install-asr-windows.ps1         # Windows 一键安装本地日语语音识别
├── install-startup-windows.ps1     # Windows 静默无黑框开机自启安装脚本
├── uninstall-startup-windows.ps1   # Windows 自启卸载脚本
├── server/
│   ├── index.js                    # 零依赖本地桥接服务（跨平台 CLI 定位 + 系统代理自动继承 + LRU 缓存）
│   ├── native-host.js              # Chrome Native Messaging 宿主（支持插件内一键启停服务）
│   ├── native-host.sh              # macOS / Linux Native Host 启动器
│   └── native-host.bat             # Windows Native Host 启动器
└── extension/
    ├── manifest.json               # Chrome Manifest V3 清单
    ├── background.js               # Service Worker 请求代理、快捷键与右键菜单
    ├── content.js / content.css    # 沉浸式 DOM 提取、视口批处理、悬浮球、单段/划词翻译
    ├── popup.html / .css / .js     # 弹出设置面板与服务健康检测
    └── icons/                      # 16 / 32 / 48 / 128 PNG 图标
```

## License

MIT
