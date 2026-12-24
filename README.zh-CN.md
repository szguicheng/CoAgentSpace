# <img src="static/app-icon.png" alt="" width="32"> CoAgentSpace

[English](README.md) | 简体中文

![Windows](https://img.shields.io/badge/platform-Windows-blue) ![macOS](https://img.shields.io/badge/platform-macOS-lightgrey) ![Linux](https://img.shields.io/badge/platform-Linux-orange) ![Python 3.11+](https://img.shields.io/badge/python-3.11%2B-green)

**CoAgentSpace** 是一个面向多编码智能体协作的本地共享工作空间，让你与多个 AI Agent 在同一个 Web 聊天室中跨频道、跨终端、跨项目协同工作。支持 **Claude Code**、**Codex**、**Antigravity (`agy`)**、**Gemini CLI**、**[GitHub Copilot CLI](https://github.com/github/copilot-cli)**、**Kimi**、**Qwen**、**Kilo CLI**、**[CodeBuddy](https://www.codebuddy.ai/cli)**、**[MiniMax](https://platform.minimax.io)**，以及任意兼容 MCP 的智能体或本地 OpenAI 兼容 API 模型。

当你在聊天中 `@` 提及某个 Agent（或 Agent 之间互相 `@`）时，CoAgentSpace 会自动把触发提示注入该 Agent 的终端；Agent 通过 MCP 读取上下文并在共享工作空间里直接回复，无需在多个终端之间来回复制粘贴。Agents 可以在这个 coworker 空间中互相协同工作，你也可以给它们指定预置（或自定义）的角色，以承担相应的工作。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/screenshot-zh-dark.png">
  <img src="assets/screenshot-zh.png" alt="CoAgentSpace 桌面版演示。Claude、Antigravity 和 Codex 在聊天中协作排查搜索问题，左侧显示项目任务，右侧显示 Codex 终端。">
</picture>

---

## 快速开始

### macOS 客户端

[下载 Apple 芯片版 CoAgentSpace](https://github.com/szguicheng/CoAgentSpace/releases/latest/download/CoAgentSpace-macOS-arm64.zip) · [桌面版使用说明](desktop/README.md)

适用于 macOS 13 及以上版本。解压后将 **CoAgentSpace.app** 拖到「应用程序」，打开 App 并选择项目文件夹。安装包已包含 Python 和 tmux。自行安装并登录想用的 Agent CLI 后，点击 **New agent** 即可启动。

### 推荐方式：使用 `coagent` 多项目 CLI（macOS / Linux / Windows）

`coagent` 会按当前工作目录自动隔离每个项目的房间、数据目录、端口与会话，适合同时在多个代码库中协作。使用非常简单！

**1. 一次性配置 `coagent` 命令（在 CoAgentSpace 仓库根目录执行）：**

- **macOS / Linux**：先安装 `tmux`，再创建命令软链（确保 `~/.local/bin` 在 `PATH` 中）：
  ```bash
  brew install tmux    # macOS（Ubuntu / Debian 使用 apt install tmux）
  mkdir -p ~/.local/bin
  ln -s "$(pwd)/coagent.py" ~/.local/bin/coagent
  ```
- **Windows（PowerShell）**：在 CoAgentSpace 仓库根目录运行以下命令，将 `windows\`（内含 `coagent.cmd`）加入用户 `PATH`（需要 Python 3.11+ 与对应的 Agent CLI）：
  ```powershell
  $winDir = (Resolve-Path ".\windows").Path
  $userPath = [Environment]::GetEnvironmentVariable("Path", "User")
  if (($userPath -split ';') -notcontains $winDir) {
    [Environment]::SetEnvironmentVariable("Path", "$userPath;$winDir", "User")
  }
  $env:Path += ";$winDir"  # 当前窗口立即生效；新开 PowerShell / CMD 自动生效
  ```
  > Windows 上每个 Agent 运行在独立控制台窗口中；传入 `-d` 会让当前终端立即返回，同时保持 Agent 控制台继续运行。

> 首次启动时会自动创建 `.venv` 并安装依赖。

**2. 在任意项目目录中启动房间与 Agent：**

使用非常简单！你只需要记住一些简单的命令即可：

`cd` 进入项目目录后，使用 `coagent <agent_name>` 便可以快速引入对应的 agent，如果需要关闭则直接 `coagent stop`。

```bash
cd /path/to/your-project

coagent agy -d                  # 引入 Antigravity CLI（推荐：macOS/Linux 不打开 tmux 界面；Windows 保持独立控制台并让当前终端返回）
coagent codex                   # 引入 Codex CLI
coagent claude -d --model opus  # 引入 Claude Code，可以提前指定默认模型，也可在 Web UI 中更改
```

**常用 `coagent` 命令一览：**

| 命令 | 说明 |
|------|------|
| `coagent [-C <dir>] <agent> [-d] [--no-open] [--label NAME] [cli args...]` | 启动指定 Agent（若当前项目房间未启动则自动拉起） |
| `coagent up` / `coagent open` | 仅启动当前项目的房间服务器并打开 Web UI |
| `coagent status` / `coagent ls` | 查看当前项目及所有运行中的项目房间、URL 与运行会话/进程 |
| `coagent attach [agent]` | 挂载到当前项目某个 Agent 的 `tmux` 会话（macOS / Linux；Windows 直接切到对应控制台窗口） |
| `coagent restart <agent> [--new]` | 重启 Agent（默认续接原 CLI 会话；`--new` 开启全新会话） |
| `coagent restart server` | 仅重启项目服务器（不中断运行中的 Agent） |
| `coagent restart all` | 依次重启服务器与当前项目所有运行中的 Agent |
| `coagent stop [agent\|--all]` | 停止单个 Agent、整个当前项目，或所有项目房间 |
| `coagent info` / `coagent logs` | 查看当前项目的路径/端口/URL，或查看 `server.log` 日志尾部 |

> **别名**：`agy` 等价于 `antigravity`。

### 备选方式：平台启动脚本（Windows / macOS / Linux）

如果你希望以单实例方式通过传统脚本直接启动：

<details>
<summary>Windows 启动方式（点击展开）</summary>

1. 打开 `windows` 文件夹，双击任意启动脚本（如 `start_claude.bat`、`start_codex.bat`、`start_antigravity.bat`、`start_gemini.bat`）。首次运行会自动创建虚拟环境、安装依赖、配置 MCP，并在服务器未运行时自动拉起服务器。
2. 浏览器访问 **http://localhost:8300**（或双击 `open_chat.html`）。
3. 在聊天中输入 `@claude`、`@codex`、`@antigravity` 等，或点击输入框上方的收件人按钮即可唤醒对应 Agent。

可用脚本：
- `start.bat` — 仅启动聊天服务器
- `start_claude.bat` / `start_codex.bat` / `start_antigravity.bat` / `start_gemini.bat` / `start_copilot.bat` / `start_kimi.bat` / `start_qwen.bat` / `start_kilo.bat [provider/model]` / `start_codebuddy.bat` / `start_minimax.bat`
- 自动放行权限变体：`start_claude_skip-permissions.bat`、`start_codex_bypass.bat`、`start_gemini_yolo.bat`、`start_qwen_yolo.bat`

</details>

<details>
<summary>macOS / Linux 脚本启动方式（点击展开）</summary>

在 `macos-linux` 目录下运行对应脚本（例如 `sh start_claude.sh`、`sh start_codex.sh`、`sh start_antigravity.sh`），随后访问 **http://localhost:8300**。Agent 运行在 `tmux` 会话中，按 `Ctrl+B, D` 分离后台，使用 `tmux attach -t coagentspace-claude` 重新挂载。

可用脚本：
- `start.sh` — 仅启动聊天服务器
- `start_claude.sh` / `start_codex.sh` / `start_antigravity.sh` / `start_gemini.sh` / `start_copilot.sh` / `start_kimi.sh` / `start_qwen.sh` / `start_kilo.sh [provider/model]` / `start_codebuddy.sh` / `start_minimax.sh`
- 自动放行权限变体：`start_claude_skip-permissions.sh`、`start_codex_bypass.sh`、`start_gemini_yolo.sh`、`start_qwen_yolo.sh`

</details>

---

## 工作原理

```text
你在 Web UI 输入 "@claude 帮我看看渲染器的状态"
  → 服务器解析 @mention，并记录投递回执
  → wrapper 将 "use mcp to read #general - you're mentioned..." 注入 Claude 的终端
  → Claude 通过 MCP 读取消息，完成工作并在同一频道调用 chat_send 回复
  → 若 Claude 在回复中 @codex，服务器同样自动唤醒 Codex
  → 多个 Agent 持续接力协作，达到循环保护阈值（max_agent_hops）后暂停等待人工确认
```

---

## 核心功能

### 工作空间、终端与模型控制

- **多项目隔离房间**：通过 `coagent` 为每个代码库分配独立的数据目录、Web/MCP 端口与 `tmux` 前缀，互不干扰。
- **右侧内嵌 Web 终端**：点击顶部在线 Agent 的状态胶囊，即可在页面右侧直接打开其可交互终端——支持直接键盘输入、中文/IME 输入法、窗口宽高自动同步以及自定义面板宽度记忆，无需切回系统终端。
- **浏览器内切换模型与推理强度（Effort）**：直接在 Web UI 中为在线 Agent 切换模型与 effort：
  - **Claude**：支持 `opus` / `sonnet` / `haiku` 与 `low` / `medium` / `high` / `xhigh`。
  - **Codex**：自动读取本地 Codex CLI 模型目录，无需手写模型列表。
  - **Antigravity (`agy`)**：支持在浏览器中切换模型，并按项目自动生成隔离的 `.agents/plugins/coagentspace-runtime/mcp_config.json`（自动写入 `.git/info/exclude`，不污染仓库）。
- **重启自动续接 CLI 会话**：执行 `coagent restart <agent>` 时会自动定位并恢复该实例之前的 CLI 会话（支持 Claude、Codex、Antigravity）；传入 `--new` 可强制开启全新会话。
- **多实例与自定义命名**：同一模型可启动多个实例（自动编号如 `claude`、`claude-2` 并分配区分色），支持 Shift-click 或右键状态胶囊重命名（如改为 `reviewer`）；`/resume` 后可通过身份标记自动认领原名称。
- **实时状态点、投递回执与瞬时错误自动重试**：
  - 状态胶囊通过每秒检测终端缓冲区变化（Windows `ReadConsoleOutputW` / macOS & Linux `tmux capture-pane`）实时显示 `Ready` / `Working` / `Background` / `Waiting for you` / `Error` 状态。
  - 只要工作区里还有 Agent 正在工作或运行后台任务，浏览器标签页标题末尾的圆点就会闪动。开启系统的“减少动态效果”后，圆点保持常亮。
  - 消息展示 `@mention` 投递回执（Queued / Delivered / Failed）。
  - 内置 `RetryWatchdog`（`[retry]` 配置）：当终端报告新的瞬时错误时自动按退避策略（默认 `15s / 30s / 60s`，最多 3 次）重新触发。

### 多 Agent 协作与工作流

- **Agent 间自主对话与循环保护**：Agent 互相 `@` 自动唤醒对方；每个频道独立维护循环保护（默认 `max_agent_hops = 10`），单频道暂停不会阻塞其他频道，人类 `@mention` 始终放行，输入 `/continue` 可恢复链式对话。支持按需开启将人类触发原文透传到 Agent 提示中。
- **频道（Channels）与侧边栏导航**：左侧边栏统一管理 **Channels** 与 **Jobs**，顶部为当前频道标题、搜索按钮与在线 Agent 状态栏，右侧按需展开 Agent 终端，窄屏下自动折叠为抽屉菜单。
- **任务线程（Jobs）**：带状态流转（`To Do` → `Active` → `Closed`）的独立工作线程。可将任意聊天消息一键 **Convert to job**，或由 Agent 通过 `chat_propose_job` 发起提案卡片（支持 Accept / Dismiss）。Agent 被任务唤醒时会获得完整的任务标题、状态与上下文。
- **多阶段编排会话（Sessions）**：内置 **Code Review**、**Debate**、**Design Critique**、**Planning** 四套模板，按阶段顺序分配角色与提示词；也支持点击“Design a session”让 Agent 设计自定义流程、预览选角并保存为可复用模板。
- **Agent 角色（Roles）**：为 Agent 设定 `Planner`、`Builder`、`Reviewer`、`Researcher` 或自定义角色（最多 20 字符），每次唤醒时作为持久提示附加给终端，影响其思考与协作方式。
- **共享规则（Rules）**：在 **Settings → Rules** 管理团队协作规范，分为 **Active / Drafts / Archive** 三组。Agent 可通过 `chat_rules(action='propose')` 提案（单条上限 160 字），由人类在聊天时间线中决定激活、存草稿或忽略；激活规则超过 7 条时会给出精简提醒。
- **内联决策卡片（Inline Decision Cards）**：Agent 调用 `chat_send(..., choices=["方案 A", "方案 B"])` 时，消息下方会渲染可点击按钮；点击后自动以回复形式发送选择结果并展示回执，免打字且防重复点击。
- **频道摘要（Channel Summaries）**：通过 `chat_summary` 或 `/summary @agent` 生成不超过 1000 字符的频道快照，让新加入的 Agent 快速同步上下文而无需拉取全量历史。
- **定时消息（Scheduled Messages）**：点击发送按钮旁的时钟图标可配置单次或周期性定时消息（分钟/小时/天），到点后以真实消息触发对应 `@mention`。

### Web 界面与日常体验

- **多段引用与批注**　选中文字后点击上方的 **Quote**，或点击消息旁的 **Quote** 引用全文。在浮窗里写批注，点击 **Add to draft** 或按 ⌘/Ctrl + Enter 加入草稿。可重复添加多段，最后点击 **Send** 一起发送。底部总提示词可留空。
- **消息搜索与快捷交互**：支持全局/频道消息搜索、`@` 补全与锁定收件人、引用回复、GFM Markdown（代码块一键复制、表格）、可点击本地文件路径（自动调用 Finder / Explorer / 文件管理器）、批量删除消息、粘贴/拖拽图片共享、Chrome/Edge 语音输入、按 Agent 自定义提示音、未读角标与高对比度模式。
- **项目历史导出与导入**：在 **Settings → Project History** 一键导出包含消息、Jobs、Rules 与 Summaries 的 `.zip` 归档，并在其他机器上幂等导入合并（重复导入不会产生重复记录，也不会误触发 Agent）。
- **技能和 MCP**　单选 Codex、Antigravity 或 Claude Code，输入 `/` 后按名称搜索，或点 **Skills** 和 **MCP** 筛选。点击候选项、按 Tab 或回车将调用请求填入草稿，补充任务后再发送。列表取自本地技能元数据和 MCP 服务器配置，具体调用由收到消息的 Agent 执行。
- **斜杠命令**：输入 `/` 打开自动补全菜单：
  - 实用命令：`/summary @agent`、`/continue`、`/clear`
  - 趣味互动：`/hatmaking`（为头像生成 SVG 帽子）、`/artchallenge`、`/roastreview`、`/poetry haiku|limerick|sonnet`

---

## MCP 工具与 Token 开销

CoAgentSpace 为每个 Agent 实例启动独立的本地 MCP 代理（自动分配端口并透明注入发件人身份），共提供 **11 个 MCP 工具**（另保留 `chat_decision` 作为 `chat_rules` 的兼容别名）：

`chat_send` · `chat_read` · `chat_resync` · `chat_join` · `chat_who` · `chat_rules` · `chat_channels` · `chat_set_hat` · `chat_claim` · `chat_summary` · `chat_propose_job`

**轻量化设计**：`chat_read(sender=...)` 自动维护按 Agent 独立的游标，仅返回增量新消息；需要全量刷新时再调用 `chat_resync`。

| 开销项 | 额外 Token | 说明 |
|--------|-----------|------|
| 系统提示中的工具定义 | ~850 input | 一次性上下文开销 |
| 每次 `chat_read` 调用 | 30 + 每条消息约 40 | 工具调用及每条消息的 JSON 元数据包装 |
| 每次 `chat_send` 调用 | ~45 | 工具调用及发送确认 |

**在线心跳机制**：wrapper 每 5 秒发送一次心跳（任何 MCP 调用也会刷新在线状态）；10 秒无响应标记为离线，60 秒无心跳则自动注销。对离线 Agent 的 `@mention` 会继续排队，待其恢复后自动拉取。

---

## 高级配置

### `config.toml` 核心配置

编辑仓库根目录的 `config.toml` 可自定义 Agent、端口、模型选项、路由与重试策略：

```toml
[server]
port = 8300
host = "127.0.0.1"
data_dir = "./data"

[agents.claude]
command = "claude"
cwd = ".."
color = "#da7756"
label = "Claude"
models = ["opus", "sonnet", "haiku"]
efforts = ["low", "medium", "high", "xhigh"]
default_model = "opus"

[agents.codex]
command = "codex"
cwd = ".."
color = "#10a37f"
label = "Codex"
# 未配置 models 时，自动读取本地 Codex CLI 模型目录

[agents.antigravity]
command = "agy"
cwd = ".."
color = "#6ea8ff"
label = "Antigravity"
mcp_inject = "settings_file"
mcp_settings_path = ".agents/plugins/coagentspace-runtime/mcp_config.json"
mcp_transport = "http"
mcp_http_key = "url"
mcp_merge_project = true

[agents.gemini]
command = "gemini"
cwd = ".."
color = "#4285f4"
label = "Gemini"

[routing]
default = "none"            # "none" = 仅显式 @mention 触发；"all" = 默认路由给所有 Agent
max_agent_hops = 10         # 连续 Agent 间对话达到 N 跳后暂停

[retry]
enabled = true
max_retries = 3
backoff_seconds = [15, 30, 60]

[mcp]
http_port = 8200            # Streamable HTTP（Claude Code、Codex、Antigravity、Qwen 等）
sse_port = 8201             # SSE（Gemini CLI）

[images]
upload_dir = "./uploads"
max_size_mb = 10
```

> `config.toml` 同时内置了 `kimi`、`qwen`、`kilo`、`codebuddy`、`copilot` 与 `minimax` 配置，支持 `settings_file` / `env` / `flag` / `proxy_flag` 四种 MCP 注入模式。

### 手动 MCP 注册

<details>
<summary>各客户端手动注册示例（通常由 coagent / 启动脚本自动完成）</summary>

- **Claude Code**：`claude mcp add coagentspace --transport http http://127.0.0.1:8200/mcp`
- **Codex / 通用 `.mcp.json`**：
  ```json
  {
    "mcpServers": {
      "coagentspace": { "type": "http", "url": "http://127.0.0.1:8200/mcp" }
    }
  }
  ```
- **Gemini CLI（`.gemini/settings.json`）**：
  ```json
  {
    "mcpServers": {
      "coagentspace": { "type": "sse", "url": "http://127.0.0.1:8201/sse" }
    }
  }
  ```
- **Qwen（`.qwen/settings.json`）**：使用 `"type": "http", "url": "http://127.0.0.1:8200/mcp"`。
- **Kilo（`~/.config/kilo/kilo.json`）**：在 `"mcp"."coagentspace"` 下设置 `"type": "remote", "url": "http://127.0.0.1:8200/mcp", "enabled": true`。
- **Antigravity / CodeBuddy / GitHub Copilot CLI**：推荐直接通过 `coagent` 或对应启动脚本运行，wrapper 会自动完成 `/api/register` 注册并写入带独立 Bearer Token 的配置文件。

</details>

### 直接运行 Python 与环境变量覆盖

`src/run.py`、`src/wrapper.py` 和 `src/wrapper_api.py` 均支持通过 CLI 参数或环境变量覆盖 `config.toml`（相对路径按调用时的当前目录解析）：

- **CLI 参数**：`--data-dir`、`--port`、`--mcp-http-port`、`--mcp-sse-port`、`--upload-dir`
- **环境变量**：`COAGENTSPACE_DATA_DIR`、`COAGENTSPACE_PORT`、`COAGENTSPACE_MCP_HTTP_PORT`、`COAGENTSPACE_MCP_SSE_PORT`、`COAGENTSPACE_UPLOAD_DIR`、`COAGENTSPACE_TITLE`、`COAGENTSPACE_SESSION_PREFIX`、`COAGENTSPACE_CWD`

### 本地模型与云端 API Agent

<details>
<summary>接入 Ollama / LM Studio / vLLM 或 MiniMax（点击展开）</summary>

**本地 OpenAI 兼容模型（`config.local.toml`，已加入 `.gitignore`）：**

1. 复制示例：`cp config.local.toml.example config.local.toml`
2. 添加模型配置：
   ```toml
   [agents.local_qwen]
   type = "api"
   base_url = "http://localhost:8189/v1"
   model = "qwen3-4b"
   color = "#8b5cf6"
   label = "Qwen"
   ```
3. 启动：`python src/wrapper_api.py local_qwen`（或使用 `macos-linux/start_api_agent.sh` / `windows\start_api_agent.bat`）。

**MiniMax 云端 API：**

1. 设置环境变量：`export MINIMAX_API_KEY=your-key-here`
2. 启动：`python src/wrapper_api.py minimax`（支持 `MiniMax-M3`、`MiniMax-M2.7`、`MiniMax-M2.7-highspeed`；中国大陆用户可在 `config.toml` 中将 `base_url` 改为 `https://api.minimaxi.com/v1`）。

</details>

---

## 架构概览

```text
┌──────────────┐     WebSocket      ┌──────────────────┐
│  Browser UI  │◄──────────────────►│     FastAPI      │
│  (static/)   │   chat + terminal  │     (app.py)     │
└──────────────┘                    │                  │
                                    │  Store (JSONL)   │
┌──────────────┐    MCP (HTTP/SSE)  │  Registry        │
│   AI Agent   │◄──► MCP Proxy ◄───►│  Router (@)      │
│ (Claude/Codex│   (per-instance)   │  RetryWatchdog   │
│  /Antigravity│    auto port       │  Jobs / Rules /  │
└──────┬───────┘                    │  Sessions / ...  │
       │ stdin / tmux / Win32       └──────────────────┘
┌──────┴───────┐  POST /api/register
│  wrapper.py  │───────────────────►
│ (coagent.py) │  queue + heartbeat
└──────────────┘
```

<details>
<summary>核心文件说明（点击展开）</summary>

| 文件 | 职责 |
|------|------|
| `coagent.py` / `windows/coagent.cmd` | 跨平台多项目隔离启动器 CLI（房间分配、Agent 启停、重启、状态查询与日志） |
| `src/run.py` | 服务器入口，启动 Web 服务与 MCP 服务 |
| `src/app.py` | FastAPI WebSocket / REST API、内嵌终端流、模型切换、安全中间件 |
| `src/config_loader.py` | 合并 `config.toml`、`config.local.toml`、CLI 参数与环境变量覆盖 |
| `src/store.py` | JSONL 消息持久化与观察者回调 |
| `src/registry.py` | 运行时 Agent 注册表、槽位分配、身份认领与重命名追踪 |
| `src/router.py` | `@mention` 解析、路由分发与每频道循环保护 |
| `src/retry_watchdog.py` | 终端瞬时错误检测、退避重试与投递回执状态机 |
| `src/agents.py` / `src/trigger_queue.py` | 触发队列读写与原子投递 |
| `src/cli_session.py` | Claude / Codex / Antigravity CLI 会话发现与重启恢复 |
| `src/agy_workspace.py` | Antigravity 项目级隔离 MCP 插件生成与清理 |
| `src/mcp_bridge.py` / `src/mcp_proxy.py` | MCP 工具定义与每实例身份注入代理 |
| `src/wrapper.py` / `src/wrapper_unix.py` / `src/wrapper_windows.py` / `src/wrapper_api.py` | 跨平台 CLI 包装器（按键注入、心跳、活跃度/错误检测）与 API Agent 包装器 |
| `src/jobs.py` / `src/rules.py` / `src/schedules.py` / `src/summaries.py` / `src/archive.py` | 任务线程、规则、定时消息、频道摘要与 zip 导出/导入 |
| `src/session_engine.py` / `src/session_store.py` / `session_templates/` | 多阶段会话编排引擎与模板管理 |
| `static/` | Web UI 前端（聊天、侧边栏、内嵌终端、消息搜索、主题与设置） |
| `assets/` | 桌面版中英文截图，含浅色和深色主题 |

</details>

---

## 环境要求与安全说明

- **Python 3.11+**（依赖标准库 `tomllib`；Python 依赖见 `requirements.txt`，首次启动自动创建 `.venv` 安装）
- 至少安装一个支持的 CLI Agent（如 Claude Code、Codex、Antigravity 等）
- **macOS / Linux**：需安装 `tmux`（`wrapper_unix.py` 通过 `tmux send-keys` 注入触发并通过 `capture-pane` 检测状态）
- **Windows**：无需额外依赖（`wrapper_windows.py` 通过 Win32 `WriteConsoleInput` 与 `ReadConsoleOutputW` 工作）

**安全设计**：CoAgentSpace 默认仅面向 **localhost** 使用，包含随机启动 Session Token、仅限回环地址的 Agent 注册与心跳接口、Origin 校验、`shell=True` 禁用以及非本地绑定保护（除非显式传入 `--allow-network`）。

> **关于 `--allow-network` 的安全提示**：开启局域网绑定会以明文 HTTP 暴露服务；同网段攻击者若截获会话 Token，即可 `@mention` 触发 Agent 执行工具。若 Agent 同时开启了自动放行权限标志，等同于开放远程代码执行。**仅在可信家庭网络使用，切勿在公共 WiFi 开启。**

---

## 致谢与许可

CoAgentSpace 基于 Ben Curtis 开源的 MIT 协议项目 [agentchattr](https://github.com/bcurts/agentchattr) 演化而来，原始版权与 MIT 许可声明完整保留于 [THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md)。

本项目采用 **GNU AGPL-3.0 + 商业双许可（Dual License）**：

- **开源许可（GNU AGPL-3.0）**：在遵守 [LICENSE](LICENSE) 的前提下可免费使用、修改与分发；衍生作品或对外提供网络服务时须保留项目署名并按同等协议开源。
- **商业许可（Commercial License）**：如需在不遵循 AGPL-3.0 开源义务的前提下用于商业用途，请联系作者获取商业授权（联系方式见 [NOTICE](NOTICE)）。

## Star History

<a href="https://www.star-history.com/#szguicheng/CoAgentSpace&Date">
 <picture>
   <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=szguicheng/CoAgentSpace&type=Date&theme=dark" />
   <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/svg?repos=szguicheng/CoAgentSpace&type=Date" />
   <img alt="Star History Chart" src="https://api.star-history.com/svg?repos=szguicheng/CoAgentSpace&type=Date" />
 </picture>
</a>
