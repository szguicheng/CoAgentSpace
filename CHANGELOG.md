# Changelog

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
