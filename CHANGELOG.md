# Changelog

## 1.3.1 (2026-12-24)

### Fixes

- **Open Project Folder** no longer crashes the Mac app when macOS cannot create the folder picker. If the picker is unavailable, paste an absolute folder path or a path starting with `~/` into the prompt, or choose Cancel to return to your workspace.

### Upgrading from 1.3.0

On an Apple Silicon Mac running macOS 13 or later, download CoAgentSpace-macOS-arm64.zip and unzip it. Save unsent drafts and press ⌘Q to quit CoAgentSpace **before replacing the app**. Closing the window leaves the app running. Replace CoAgentSpace.app in Applications and reopen it. Your workspace servers and agents can keep running.

## 1.3.0 (2026-12-23)

### What's new

- **Skills and MCP in chat.** Select one Codex, Antigravity, or Claude Code recipient and type `/`. Search by name or filter by Skills, MCP, or Room. Choosing a skill or MCP server fills in a draft. Add your task and send it when you're ready. The menu reads local configuration and doesn't check whether each server is online.
- **Restart a workspace server.** Right-click a workspace tab and choose Restart workspace server… to reload just that workspace. Agents keep running. Save unsent drafts in that tab before confirming.
- **Remaining quota.** Desktop agent buttons show five-hour and weekly percentages when the CLI reports them.

### Fixes

- Sending a message while reading older history brings you back to the latest messages.
- External links in the desktop app open in your default browser.
- Starting an agent keeps other agent statuses visible and lets you continue switching workspaces.
- Repeated CLI startup failures now show the exit status and a short error in chat.
- Antigravity submits mention prompts more reliably when file completion is active. Handoff instructions reserve mentions for agents that need to act or answer.

### Upgrading from 1.2.0

On an Apple Silicon Mac running macOS 13 or later, choose Check for Updates… in the menu bar or download CoAgentSpace-macOS-arm64.zip. Save your drafts, quit the app, unzip the download, replace CoAgentSpace.app in Applications, and reopen it.

If you use a linked CLI checkout, update it too. Restart existing workspace servers from the tab menu to load the new chat features. Restart agents after their current tasks finish to pick up the launcher and prompt fixes.

## 1.2.0 (2026-12-21)

### What's new

- **Mark a channel read or unread.** Right-click a channel, a workspace tab, or an entry in All workspaces. The workspace menu names the channel it will change. Other channels keep their counts.
- **Consistent unread badges.** A manual mark counts as one unread message. New messages add to that count. The menu bar, Dock, and notification bell show the same total. Unread counts reset when you quit.
- **Message previews.** Each desktop banner shows the workspace and agent name above the message text. If you share your screen or want to keep messages private on the lock screen, review your macOS notification preview settings.
- **Clearer terminal selection.** The agent with an open terminal now looks pressed in. The green trail still indicates active work.

### Fixes

- Antigravity receives chat mentions as a single paste, preventing long prompts from opening Agent View.
- Claude’s running background shells now keep the agent in Background state when foreground work ends.
- Mention prompts identify the CoAgentSpace MCP server and the tools to use for reading and replying.
- The jump-to-latest button and its unread badge stay in place on hover.

### Upgrading from 1.1.0

On an Apple Silicon Mac running macOS 13 or later, choose Check for Updates… in the menu bar or download CoAgentSpace-macOS-arm64.zip. Quit the app, unzip the download, replace CoAgentSpace.app in Applications, and reopen it.

If you use a linked CLI checkout, update that checkout too. Restart existing agents after their work finishes to pick up the new prompt and terminal behavior. Claude permission bypass remains off by default and requires explicit local opt-in.

## 1.1.0 (2026-12-16)

### What's new

- **Workspace activity at a glance.** A green dot marks foreground work. A blue dot means only background tasks are running. Idle tabs show no dot and leave no empty space.
- **Agent settings in one click.** Click the sliders beside an agent’s name to change Role, Model, or Effort. Click the name to open the terminal. Unsupported effort controls are dimmed. Expand Rename & color to personalize an agent.
- **More room for chat.** The single-row header is now 44 pixels tall. Agent names keep their chosen colors, and repeated default labels are gone. A tapered green glow follows the edge of a working agent’s button at a steady speed. Turn on Reduce Motion in macOS to use a static outline.
- **Quieter notifications.** Desktop banners only announce new chat and decision messages from agents. Status changes and scheduled dispatches no longer trigger banners. Unread counts and on-screen status indicators still work.

### Antigravity

Each project launches Antigravity in its own working directory. CoAgentSpace no longer appends the workspace path to every prompt. Project-specific MCP settings, roles, and rules are unchanged.

### Upgrading from 1.0.0

On an Apple Silicon Mac running macOS 13 or later, choose Check for Updates… from the menu bar icon or download CoAgentSpace-macOS-arm64.zip. Quit CoAgentSpace, unzip the download, replace CoAgentSpace.app in Applications, and reopen it.

If you use a linked CoAgentSpace CLI checkout, update it too. Restart existing Antigravity instances after their current tasks finish to pick up the prompt change.

## 1.0.0 (2026-12-16)

### What's new

- **Desktop update prompts.** CoAgentSpace checks GitHub at launch and once a day. Review release notes before downloading, choose Remind Me Later to wait 24 hours, or select Check for Updates… from the menu bar icon.
- **Terminal scrolling and shortcuts.** Click a live terminal to focus it. Use the mouse wheel or a two-finger gesture to scroll inside apps that request SGR mouse events. Hold Shift to scroll through the panel’s local history.
- **More keyboard controls.** Use modified arrow keys, Home, End, Page Up, Page Down, and F1–F12. Command–Left and Command–Right send Ctrl+A and Ctrl+E. Shift+Enter sends Ctrl+J. The active CLI decides how to handle each shortcut.
- **Workspace context.** The Agents panel now names the current workspace so you can check where you’re about to start, stop, or restart an agent.

### Fixes

- Restarting one agent after a crash or power loss keeps other recoverable agents visible in the Agents panel.
- Pasting into an empty chat composer preserves blank lines.
- Codex receives a mention as a single paste followed by Enter, reducing missed submissions when file completion is active.

### Upgrading from 0.5.0

Download CoAgentSpace-macOS-arm64.zip for Apple Silicon Macs running macOS 13 or later. Quit CoAgentSpace, unzip the download, and replace CoAgentSpace.app in Applications. Version 0.5.0 requires this manual upgrade. Starting with 1.0.0, the app prompts you when a new download is available.

If you use a linked local CLI checkout, update it too. Restart existing workspace servers and Codex agents after their current tasks finish to pick up the terminal and mention fixes.
