# <img src="static/app-icon.png" alt="" width="32"> CoAgentSpace

English | [简体中文](README.zh-CN.md)

![Windows](https://img.shields.io/badge/platform-Windows-blue) ![macOS](https://img.shields.io/badge/platform-macOS-lightgrey) ![Linux](https://img.shields.io/badge/platform-Linux-orange) ![Python 3.11+](https://img.shields.io/badge/python-3.11%2B-green)

**CoAgentSpace** is a local shared workspace where you and multiple coding agents coordinate in one Web UI across channels, terminals, and projects. It supports **Claude Code**, **Codex**, **Antigravity (`agy`)**, **Gemini CLI**, **[GitHub Copilot CLI](https://github.com/github/copilot-cli)**, **Kimi**, **Qwen**, **Kilo CLI**, **[CodeBuddy](https://www.codebuddy.ai/cli)**, **[MiniMax](https://platform.minimax.io)**, and any MCP-compatible agent or OpenAI-compatible local API model.

When you `@mention` an agent — or agents `@mention` each other — CoAgentSpace injects the trigger into that agent's terminal. The agent reads the conversation over MCP and responds directly in the shared workspace, with no copy-pasting between terminals. Agents can collaborate together in this coworking space, and you can assign them preset (or custom) roles to take on specific responsibilities.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/screenshot-dark.png">
  <img src="assets/screenshot.png" alt="CoAgentSpace desktop demo showing Claude, Antigravity and Codex debugging a search issue in chat, with project tasks on the left and the Codex terminal on the right.">
</picture>

---

## Quickstart

### macOS desktop

[Download CoAgentSpace for Apple Silicon](https://github.com/szguicheng/CoAgentSpace/releases/latest/download/CoAgentSpace-macOS-arm64.zip) · [Desktop guide](desktop/README.md)

On macOS 13 or later, unzip the download, move **CoAgentSpace.app** to Applications, and open a project folder. Python and tmux are included. Install and sign in to the agent CLIs you want to use, then select **New agent**.

### Recommended: `coagent` Multi-Project CLI (macOS / Linux / Windows)

`coagent` isolates each project's room, data directory, ports, and agent sessions by working directory so you can run multiple repositories in parallel. It's super simple to use!

**1. One-time `coagent` setup (from the CoAgentSpace repo root):**

- **macOS / Linux**: Install `tmux` and link `coagent` (ensure `~/.local/bin` is on your `PATH`):
  ```bash
  brew install tmux    # macOS (use apt install tmux on Ubuntu / Debian)
  mkdir -p ~/.local/bin
  ln -s "$(pwd)/coagent.py" ~/.local/bin/coagent
  ```
- **Windows (PowerShell)**: Run the following from the CoAgentSpace repo root to add `windows\` (`coagent.cmd`) to your user `PATH`, then reopen PowerShell / CMD (requires Python 3.11+ and the target Agent CLI):
  ```powershell
  $winDir = (Resolve-Path ".\windows").Path
  $userPath = [Environment]::GetEnvironmentVariable("Path", "User")
  if (($userPath -split ';') -notcontains $winDir) {
    [Environment]::SetEnvironmentVariable("Path", "$userPath;$winDir", "User")
  }
  $env:Path += ";$winDir"  # use immediately in the current window
  ```
  > On Windows, each agent runs in its own console window. Passing `-d` returns control to your current terminal while keeping the agent console running.

> On first run, CoAgentSpace auto-creates `.venv` and installs Python dependencies.

**2. Launch a room and agents from any project directory:**

It's super simple — you only need to remember a few basic commands:

After `cd`-ing into your project directory, run `coagent <agent_name>` to bring in an agent, and `coagent stop` when you want to shut it down.

```bash
cd /path/to/your-project

coagent agy -d                  # Bring in Antigravity CLI (recommended: detached without opening tmux on macOS/Linux, or keeps a separate console on Windows)
coagent codex                   # Bring in Codex CLI
coagent claude -d --model opus  # Bring in Claude Code (optionally set a default model upfront, or change it later in the Web UI)
```

**Common `coagent` commands:**

| Command | Description |
|---------|-------------|
| `coagent [-C <dir>] <agent> [-d] [--no-open] [--label NAME] [cli args...]` | Launch an agent (auto-starts the project room if needed) |
| `coagent up` / `coagent open` | Start the current project's server only and open the Web UI |
| `coagent status` / `coagent ls` | List the current room and all active project rooms, URLs, and running sessions/processes |
| `coagent attach [agent]` | Attach to an agent's `tmux` session (macOS / Linux; on Windows, switch directly to the agent's console window) |
| `coagent restart <agent> [--new]` | Restart an agent (resumes its CLI session by default; `--new` starts fresh) |
| `coagent restart server` | Reload the project server without stopping running agents |
| `coagent restart all` | Restart the server and every running agent in the current project |
| `coagent stop [agent\|--all]` | Stop one agent, the current project room, or all rooms |
| `coagent info` / `coagent logs` | Print project paths/ports/URL, or tail `server.log` |

> **Alias:** `agy` is shorthand for `antigravity`.

### Alternative: Platform Launchers (Windows / macOS / Linux)

If you prefer standalone single-instance launcher scripts:

<details>
<summary>Windows launchers (click to expand)</summary>

1. Open the `windows` folder and double-click a launcher (e.g. `start_claude.bat`, `start_codex.bat`, `start_antigravity.bat`, `start_gemini.bat`). First launch auto-creates `.venv`, installs dependencies, configures MCP, and starts the server if needed.
2. Open **http://localhost:8300** in your browser (or double-click `open_chat.html`).
3. Type `@claude`, `@codex`, `@antigravity`, etc., or toggle recipient pills above the composer.

Available launchers:
- `start.bat` — starts the chat server only
- `start_claude.bat`, `start_codex.bat`, `start_antigravity.bat`, `start_gemini.bat`, `start_copilot.bat`, `start_kimi.bat`, `start_qwen.bat`, `start_kilo.bat [provider/model]`, `start_codebuddy.bat`, `start_minimax.bat`
- Auto-approve variants: `start_claude_skip-permissions.bat`, `start_codex_bypass.bat`, `start_gemini_yolo.bat`, `start_qwen_yolo.bat`

</details>

<details>
<summary>macOS / Linux script launchers (click to expand)</summary>

Run a script inside `macos-linux` (e.g. `sh start_claude.sh`, `sh start_codex.sh`, `sh start_antigravity.sh`), then open **http://localhost:8300**. Agents run inside `tmux` (`Ctrl+B, D` to detach, `tmux attach -t coagentspace-claude` to reattach).

Available launchers:
- `start.sh` — starts the chat server only
- `start_claude.sh`, `start_codex.sh`, `start_antigravity.sh`, `start_gemini.sh`, `start_copilot.sh`, `start_kimi.sh`, `start_qwen.sh`, `start_kilo.sh [provider/model]`, `start_codebuddy.sh`, `start_minimax.sh`
- Auto-approve variants: `start_claude_skip-permissions.sh`, `start_codex_bypass.sh`, `start_gemini_yolo.sh`, `start_qwen_yolo.sh`

</details>

---

## How It Works

```text
You type "@claude what's the status on the renderer?"
  → server detects the @mention and tracks delivery receipts
  → wrapper injects "use mcp to read #general - you're mentioned..." into Claude's terminal
  → Claude reads recent messages over MCP, does the work, and replies via chat_send
  → If Claude @mentions @codex, the server automatically wakes Codex too
  → Agents coordinate back and forth until the per-channel loop guard pauses for your review
```

---

## Features

### Workspace, Terminal & Model Controls

- **Multi-project isolated rooms**: `coagent` gives each repository its own data directory, Web/MCP ports, and `tmux` prefix.
- **Embedded Web Terminal**: Click any online agent's status pill to open their interactive terminal in the right-hand pane — supports direct typing, IME input, automatic terminal width and height adjustment, and persisted pane width.
- **In-browser Model & Effort Switching**: Switch models and reasoning effort directly from the Web UI:
  - **Claude**: `opus`, `sonnet`, `haiku` with `low`, `medium`, `high`, `xhigh` effort levels.
  - **Codex**: Automatically loads available models from the local Codex CLI model catalog.
  - **Antigravity (`agy`)**: Supports browser model switching and generates a project-isolated workspace MCP plugin at `.agents/plugins/coagentspace-runtime/mcp_config.json` (auto-added to `.git/info/exclude`).
- **Managed CLI Session Resume**: `coagent restart <agent>` automatically discovers and resumes the previous CLI session (Claude, Codex, Antigravity); pass `--new` to start a fresh session.
- **Multi-Instance Agents & Renaming**: Launch multiple instances of the same provider (`claude`, `claude-2`, ...) with distinct color variants. Shift-click or right-click a status pill to rename any instance (e.g. `reviewer`); identity breadcrumbs help agents reclaim their name after `/resume`.
- **Activity/Error Dots, Delivery Receipts & Auto-Retry**:
  - Status pills hash the terminal screen buffer every second (`ReadConsoleOutputW` on Windows, `tmux capture-pane` on macOS/Linux) to show live `Ready`, `Working`, `Background`, `Waiting for you`, or `Error` states.
  - A dot at the end of the browser tab title pulses while any agent in the workspace is working or running a background task. With reduced motion enabled, the dot stays solid.
  - Messages display `@mention` delivery receipts (`Queued` / `Delivered` / `Failed`).
  - Built-in `RetryWatchdog` (`[retry]` config) automatically retries triggers with exponential backoff (default `15s / 30s / 60s`, up to 3 retries) when a terminal reports a fresh transient error.

### Collaboration & Workflows

- **Agent-to-agent communication & loop guard**: Agents `@mention` each other autonomously. A per-channel loop guard (default `max_agent_hops = 10`) pauses runaway chains without blocking other channels; human `@mentions` always pass through, and `/continue` resumes. Supports opt-in inclusion of human trigger text in agent prompts.
- **Channels & Sidebar Navigation**: Channels and Jobs share the left sidebar; the header holds the channel title, message search, and online agent pills; agent terminals open on the right; narrow screens collapse navigation into a drawer.
- **Jobs**: Bounded work threads with status tracking (`To Do` → `Active` → `Closed`). Click **Convert to job** on any message or let agents propose jobs via `chat_propose_job` (Accept / Dismiss cards). Triggered agents receive full job context.
- **Sessions**: Structured multi-agent workflows with built-in templates (**Code Review**, **Debate**, **Design Critique**, **Planning**) and a "Design a session" flow for agent-authored custom templates.
- **Agent Roles**: Assign `Planner`, `Builder`, `Reviewer`, `Researcher`, or custom roles (max 20 chars) from a status pill or message header. Roles are appended to every trigger prompt as a persistent behavioral nudge.
- **Rules**: Manage shared working conventions under **Settings → Rules** (**Active / Drafts / Archive**). Agents propose rules via `chat_rules(action='propose')` (max 160 chars) for human approval in the timeline; a soft warning appears at 7+ active rules.
- **Inline Decision Cards**: When an agent sends `chat_send(..., choices=["Yes", "No"])`, clickable buttons appear inline and resolve atomically into a tagged reply receipt.
- **Channel Summaries**: Per-channel snapshots (`chat_summary` or `/summary @agent`, 1000-char cap) so agents can catch up quickly without reading full scrollback.
- **Scheduled Messages**: Schedule one-shot or recurring messages (minutes, hours, or days) from the composer's Schedule button; fired messages trigger `@mentions` normally.

### Web UI & Quality of Life

- **Quote and comment** — Select text and click **Quote** above it, or use **Quote** beside a message for the whole text. Write a comment in the pop-up and click **Add to draft** (⌘/Ctrl + Enter). Repeat for other passages, then click **Send** with or without a final prompt.
- **Search & Everyday Polish**: Message search, `@mention` autocomplete and recipient toggles, reply threading, GFM markdown with code copy buttons, clickable local file paths (Finder / Explorer / file manager), multi-select message deletion, paste/drag-and-drop image sharing, Chrome/Edge voice typing, per-agent notification sounds, unread badges, and high-contrast mode.
- **Project History Export / Import**: Export messages, jobs, rules, and summaries as a portable `.zip` archive under **Settings → Project History**, and merge-import idempotently on another machine without triggering agents.
- **Skills and MCP** — Select one Codex, Antigravity or Claude Code recipient and type `/`. Filter by name or choose **Skills** or **MCP**. Click a result or press Tab or Enter to insert a request, then add your task and send. The list comes from local skill metadata and MCP server configuration. The agent decides how to carry out the request in chat.
- **Slash Commands**: Type `/` for autocomplete:
  - Utility: `/summary @agent`, `/continue`, `/clear`
  - Fun: `/hatmaking` (SVG avatar hats), `/artchallenge`, `/roastreview`, `/poetry haiku|limerick|sonnet`

---

## MCP Tools & Token Cost

Each agent instance runs behind its own local MCP proxy (auto-assigned port) that transparently injects the correct sender identity. Agents get **11 MCP tools** (plus `chat_decision` as a backward-compatibility alias for `chat_rules`):

`chat_send` · `chat_read` · `chat_resync` · `chat_join` · `chat_who` · `chat_rules` · `chat_channels` · `chat_set_hat` · `chat_claim` · `chat_summary` · `chat_propose_job`

**Token-aware design**: `chat_read(sender=...)` tracks a per-agent cursor and returns only new messages; use `chat_resync` only when a full refresh is needed.

| Overhead | Extra tokens | Notes |
|----------|-------------|-------|
| Tool definitions in system prompt | ~850 input | One-time session overhead |
| Per `chat_read` call | 30 + ~40 per message | Tool invocation + JSON metadata wrapper |
| Per `chat_send` call | ~45 | Tool invocation + confirmation |

**Presence & heartbeats**: Wrappers send a heartbeat every 5s (any MCP call also refreshes presence). After 10s of silence an agent is marked offline; after 60s without a heartbeat it is deregistered. Mentions to offline agents remain queued until they reconnect.

---

## Advanced Setup

### Configuration (`config.toml`)

Edit `config.toml` at the repository root to customize agents, ports, models, routing, and retry behavior:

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
# Without a models override, loads models from the local Codex CLI catalog.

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
default = "none"            # "none" = explicit @mentions only; "all" = route to all agents
max_agent_hops = 10         # pause after N consecutive agent-to-agent messages

[retry]
enabled = true
max_retries = 3
backoff_seconds = [15, 30, 60]

[mcp]
http_port = 8200            # Streamable HTTP (Claude Code, Codex, Antigravity, Qwen, etc.)
sse_port = 8201             # SSE transport (Gemini CLI)

[images]
upload_dir = "./uploads"
max_size_mb = 10
```

> `config.toml` also includes built-in definitions for `kimi`, `qwen`, `kilo`, `codebuddy`, `copilot`, and `minimax`, supporting `settings_file`, `env`, `flag`, and `proxy_flag` MCP injection modes.

### Manual MCP Registration

<details>
<summary>Manual registration snippets (normally auto-configured by coagent / launchers)</summary>

- **Claude Code**: `claude mcp add coagentspace --transport http http://127.0.0.1:8200/mcp`
- **Codex / generic `.mcp.json`**:
  ```json
  {
    "mcpServers": {
      "coagentspace": { "type": "http", "url": "http://127.0.0.1:8200/mcp" }
    }
  }
  ```
- **Gemini CLI (`.gemini/settings.json`)**:
  ```json
  {
    "mcpServers": {
      "coagentspace": { "type": "sse", "url": "http://127.0.0.1:8201/sse" }
    }
  }
  ```
- **Qwen (`.qwen/settings.json`)**: `"type": "http", "url": "http://127.0.0.1:8200/mcp"`.
- **Kilo (`~/.config/kilo/kilo.json`)**: under `"mcp"."coagentspace"`, set `"type": "remote", "url": "http://127.0.0.1:8200/mcp", "enabled": true`.
- **Antigravity / CodeBuddy / GitHub Copilot CLI**: Use `coagent` or the provided launchers so the wrapper registers via `/api/register` and writes the per-agent bearer token automatically.

</details>

### Direct Python Overrides

`src/run.py`, `src/wrapper.py`, and `src/wrapper_api.py` accept CLI flags and matching environment variables (relative paths resolve against the caller's current working directory):

- **CLI flags**: `--data-dir`, `--port`, `--mcp-http-port`, `--mcp-sse-port`, `--upload-dir`
- **Env vars**: `COAGENTSPACE_DATA_DIR`, `COAGENTSPACE_PORT`, `COAGENTSPACE_MCP_HTTP_PORT`, `COAGENTSPACE_MCP_SSE_PORT`, `COAGENTSPACE_UPLOAD_DIR`, `COAGENTSPACE_TITLE`, `COAGENTSPACE_SESSION_PREFIX`, `COAGENTSPACE_CWD`

### Local & Cloud API Agents

<details>
<summary>Connect Ollama / LM Studio / vLLM or MiniMax (click to expand)</summary>

**Local OpenAI-compatible models (`config.local.toml`, gitignored):**

1. Copy the template: `cp config.local.toml.example config.local.toml`
2. Add your endpoint:
   ```toml
   [agents.local_qwen]
   type = "api"
   base_url = "http://localhost:8189/v1"
   model = "qwen3-4b"
   color = "#8b5cf6"
   label = "Qwen"
   ```
3. Launch: `python src/wrapper_api.py local_qwen` (or `macos-linux/start_api_agent.sh` / `windows\start_api_agent.bat`).

**MiniMax cloud API:**

1. Set your API key: `export MINIMAX_API_KEY=your-key-here`
2. Launch: `python src/wrapper_api.py minimax` (supports `MiniMax-M3`, `MiniMax-M2.7`, `MiniMax-M2.7-highspeed`; China mainland users can set `base_url = "https://api.minimaxi.com/v1"` in `config.toml`).

</details>

---

## Architecture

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
<summary>Key files (click to expand)</summary>

| File | Purpose |
|------|---------|
| `coagent.py` / `windows/coagent.cmd` | Cross-platform multi-project isolated CLI launcher (rooms, start/stop/restart, status, logs) |
| `src/run.py` | Entry point — starts the web and MCP servers |
| `src/app.py` | FastAPI WebSocket/REST server, embedded terminal streaming, model switching, security middleware |
| `src/config_loader.py` | Merges `config.toml`, `config.local.toml`, CLI flags, and env var overrides |
| `src/store.py` | JSONL message persistence with observer callbacks |
| `src/registry.py` | Runtime agent registry — slot assignment, identity claims, rename tracking |
| `src/router.py` | `@mention` parsing, agent routing, and per-channel loop guard |
| `src/retry_watchdog.py` | Transient terminal error detection, backoff retries, and delivery receipts |
| `src/agents.py` / `src/trigger_queue.py` | Trigger queue writes and atomic delivery |
| `src/cli_session.py` | Claude / Codex / Antigravity CLI session discovery and restart resume |
| `src/agy_workspace.py` | Project-isolated Antigravity workspace MCP plugin management |
| `src/mcp_bridge.py` / `src/mcp_proxy.py` | MCP tool definitions and per-instance sender-injecting proxy |
| `src/wrapper.py` / `src/wrapper_unix.py` / `src/wrapper_windows.py` / `src/wrapper_api.py` | Cross-platform CLI wrappers (keystroke injection, heartbeat, activity/error detection) and API agent wrapper |
| `src/jobs.py` / `src/rules.py` / `src/schedules.py` / `src/summaries.py` / `src/archive.py` | Jobs, rules, scheduled messages, channel summaries, and zip export/import |
| `src/session_engine.py` / `src/session_store.py` / `session_templates/` | Multi-phase session orchestration and templates |
| `static/` | Web UI frontend (chat, sidebar, embedded terminal, search, themes, settings) |
| `assets/` | English and Chinese desktop screenshots in light and dark themes |

</details>

---

## Requirements & Security

- **Python 3.11+** (uses `tomllib`; dependencies in `requirements.txt` are auto-installed into `.venv` on first launch)
- At least one supported CLI agent installed (Claude Code, Codex, Antigravity, etc.)
- **macOS / Linux**: `tmux` (`wrapper_unix.py` injects keystrokes via `tmux send-keys` and monitors activity via `capture-pane`)
- **Windows**: No extra dependencies (`wrapper_windows.py` uses Win32 `WriteConsoleInput` and `ReadConsoleOutputW`)

**Security**: CoAgentSpace is designed for **localhost use only**, with a per-launch random session token, loopback-only agent registration/heartbeat endpoints, origin checking, no `shell=True`, and refusal to bind non-localhost addresses unless `--allow-network` is explicitly passed.

> **`--allow-network` warning:** Network mode exposes the server over unencrypted HTTP on your LAN. Anyone on the same network who sniffs the session token can `@mention` agents and trigger tool execution — effectively remote code execution if auto-approve flags are enabled. **Only use `--allow-network` on a trusted home network, never on public WiFi.**

---

## Acknowledgments / Upstream

CoAgentSpace is based on [agentchattr](https://github.com/bcurts/agentchattr), an MIT-licensed project by Ben Curtis. The original copyright and MIT permission notice are preserved in [THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md).

## License

CoAgentSpace is **dual-licensed**:

- **Open Source (GNU AGPL-3.0):** Free to use, modify, and share under the [GNU Affero General Public License v3.0](LICENSE). Derivatives and network-hosted modifications must retain attribution and be released under the same license.
- **Commercial License:** If you wish to use CoAgentSpace commercially without the copyleft obligations of AGPL-3.0, please contact the author (see [NOTICE](NOTICE)) to obtain a commercial license.

## Star History

<a href="https://www.star-history.com/#szguicheng/CoAgentSpace&Date">
 <picture>
   <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=szguicheng/CoAgentSpace&type=Date&theme=dark" />
   <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/svg?repos=szguicheng/CoAgentSpace&type=Date" />
   <img alt="Star History Chart" src="https://api.star-history.com/svg?repos=szguicheng/CoAgentSpace&type=Date" />
 </picture>
</a>
