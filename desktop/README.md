# CoAgentSpace for macOS

The Tauri 2 desktop client uses a Rust workspace manager, a local Python room service per project and the existing agent launchers. Antigravity designed the dedicated desktop layout and day/night styles. Desktop changes load only in the app. A regular browser can still use the same room.

## Using the app

- Open **CoAgentSpace.app**. Choose an existing workspace in the top left or use the folder button to open a project. The first visit starts its local service without launching any agents.
- If macOS cannot show the folder picker, paste the folder path into the prompt or cancel. Quit with ⌘Q and reopen the app to retry the native picker. Closing the window keeps the process running.
- **New agent** lists providers from the shared configuration. Install and authenticate each desired CLI separately. In Finder launches the app searches the standard Homebrew paths, `~/.local/bin`, `~/.bun/bin`, `~/.cargo/bin`, `~/.volta/bin`, `~/bin`, and the inherited PATH. An API agent needs its configured credentials in the app process environment.
- **Agents** offers terminal access, restart and stop for an individual instance. Restart and stop require confirmation. CLI instances use the existing interactive tmux viewer. API-backed instances have no terminal.
- Click the terminal to focus it. Scroll over a live TUI to send wheel events when it requests SGR mouse reporting. Hold Shift to use local scrollback. Use ⌘←/→ for Ctrl+A/E, ⌘Backspace for Ctrl+U, and Shift+Enter for Ctrl+J. The CLI determines what each key does. Press Ctrl+C twice to interrupt.
- Agent pills show remaining percentages for the five-hour (5h) and weekly (7d) windows when available. The desktop app reads local CLI status lines, Codex quota events and the Antigravity status line’s local quota snapshot. Claude uses only its CLI status line. Missing windows stay hidden. These are last reported values, and context capacity is excluded.
- Running workspaces appear as tabs in the toolbar. Click a tab or press ⌘1–9 to switch. Scroll the strip for more tabs. The × hides a tab without stopping its agents. Reopen it from **All workspaces** (⌘K). Drafts stay in their workspace during the app session. Background tabs pause live terminal streaming and reconnect when selected. Use the appearance button for day/night mode or choose System in the room settings.
- Drag a tab by its title to reorder workspaces. Pause at either end of the strip to scroll, or press Esc to cancel. With a tab focused, use ⌥← or ⌥→ to move it. The app remembers the order and uses it for ⌘1–9.
- Right-click a tab and choose **Restart workspace server…** to restart that workspace’s server while its agents keep running. Save unsent drafts first. Confirming reloads only that tab and leaves the selected workspace unchanged.
- Hover over a message or focus its controls with the keyboard to reveal Reply, Quote, Copy, Convert to job and Delete below the message. Delete opens selection mode before any messages are removed.
- Right-click a message, selected passage, attachment, input field, channel, job, agent, terminal or workspace tab for actions specific to that item. Use the arrow keys and Enter to choose, or Esc to dismiss. Removing an unsent image only removes it from the draft.
- **New job** opens a task form. In chat, opening a room jumps to its latest message. Mouse wheel steps and new messages scroll smoothly unless Reduce Motion is enabled. Scroll up to pause following, then use the down arrow to return to the latest messages.
- Attachments, voice input, sessions, scheduling and sending share the right end of the message field. In narrow spaces, hover over each icon for its label.
- **Settings → General → Chat width** adjusts the maximum width of the conversation and composer across workspaces. The default is 1440 px. Choose 640–1920 px in 20 px steps, move to the last stop for full width, or use **Reset**. The column shrinks to fit when the window narrows or the terminal opens.
- Use **Search** (⌘F) on the right of the channel header. **Clear chat** and `/clear` both ask for confirmation before permanently clearing that channel for everyone. Press Esc to cancel. Use ⌘/ to focus the composer, ⌘, for settings and ⌘K to switch workspaces.
- Unread counts appear on channels, workspace tabs, the notification bell, the menu bar and the Dock. The menu bar shows ✉ with the total unread count, then returns to agent status when the count reaches zero. Counts start when the desktop monitor opens and update on its next poll. Reading the latest messages in a focused channel clears only that channel. Other workspaces and channels keep their counts.
- Right-click a channel to mark it read or unread without opening it. Right-click a workspace tab or an entry in **All workspaces** to mark only the channel named in the menu. The app remembers the last channel per workspace and defaults to #general on first use. A manual unread mark counts as one, with later unread messages added to it. It stays visible until you mark the channel read or return to its latest messages. Unread counts reset when you quit.
- Click the bell to enable local notifications and allow notifications in macOS. Muting the bell leaves unread counts visible. Loaded rooms share a ten-second cooldown for message sounds. The app starts with alerts muted. Only new chat and decision messages from agents trigger banners. Each banner shows the workspace and agent name above the message text. Attachment-only messages show “Attachment”. Use macOS notification preview settings to hide message text on the lock screen. Agent status changes and scheduled dispatches stay silent.
- Closing the window keeps the app in the menu bar. Quit ends desktop monitoring. Detached room servers and agents have independent lifetimes. The app cannot run local tasks during computer sleep or guarantee delivery while quit.

## Runtime and data

When `~/.local/bin/coagent` resolves to a compatible source checkout with a desktop bridge and virtual environment, the app shares that checkout and its `data/projects` with the CLI. Otherwise the release uses its packaged engine and `~/.local/share/coagentspace/projects`. The app never copies an existing room's private data into the bundle. The CLI provider programs and accounts are external.

## Local builds

Quit any copy running from the output directory before rebuilding or replacing its app bundle. Moving a running bundle to another volume can break the macOS folder picker for that process.

Use a Mac with Xcode developer tools and Rust. A development build needs the repository Python environment and tmux. The Apple Silicon release build needs CMake, pkg-config, uv and a uv-managed arm64 CPython 3.13. It builds tmux from checksum-verified source for macOS 13. Run from the repository root.

```sh
desktop/package.sh
desktop/package.sh --release
```

Output is `desktop/dist/CoAgentSpace.app`. The development package points to the current source tree. The release includes the Python runtime, locked Python dependencies, service code, desktop assets and tmux with its non-system libraries. Local builds use an ad hoc signature by default. For direct distribution, set `COAGENT_SIGN_IDENTITY` to your Developer ID Application identity when running the release build. This signs the helper binaries and app with a secure timestamp and hardened runtime. Submit a ZIP to Apple for notarization, staple the accepted ticket to the app and create a new ZIP for distribution.

The local macOS build uses a private WebKit preference in `src/refresh.m` to allow high refresh rates. If unavailable, scrolling uses the window’s default animation rate. Remove the private API calls before submitting to the Mac App Store.

## Update prompts and release notes

The app checks GitHub’s latest release at startup and daily. Choose **Check for Updates…** from the menu bar icon to check immediately. **Remind Me Later** postpones that version for 24 hours. **Download Update** opens the versioned ZIP in the default browser. Quit the app before replacing it.

For each release, keep the version in `VERSION`, `desktop/Cargo.toml`, `desktop/tauri.conf.json` and both version fields in `desktop/Info.plist` in sync. Refresh the Cargo lockfile before building. Tag the release `vMAJOR.MINOR.PATCH` and upload `CoAgentSpace-macOS-arm64.zip` before publishing it as the latest stable release.

Use the GitHub Release description as the update dialog text. Start with the most important user-visible changes, then mention any required migration or restart. Use simple headings and bullets. For example, pass a Markdown file to `gh release create` with `--notes-file` or paste its contents into GitHub.

## Verification

```sh
cargo test --locked --manifest-path desktop/Cargo.toml
cargo clippy --locked --manifest-path desktop/Cargo.toml --all-targets -- -D warnings
.venv/bin/python -m unittest discover -s tests -t .
PYTHONPATH=src node --test tests/*.js
app=desktop/dist/CoAgentSpace.app
engine="$app/Contents/Resources/engine"
"$engine/.venv/bin/python" -I -B desktop/smoke.py "$engine"
codesign --verify --deep --strict "$app"
```

The release smoke test creates a temporary workspace and private tmux socket. It exercises room reuse, terminal input and sizing, two instances of a test CLI, single-instance restart and stop, and an API wrapper with no model requests.
