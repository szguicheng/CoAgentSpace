"""Agent wrapper - runs the real interactive CLI with auto-trigger on @mentions.

Usage:
    python wrapper.py claude
    python wrapper.py codex
    python wrapper.py gemini
    python wrapper.py kimi
    python wrapper.py qwen

Cross-platform:
  - Windows: injects keystrokes via Win32 WriteConsoleInput (wrapper_windows.py)
  - Mac/Linux: injects keystrokes via tmux send-keys (wrapper_unix.py)

How it works:
  1. Starts the agent CLI in an interactive terminal.
  2. Watches the queue file in the background for @mentions from the chat room.
  3. On mentions, directs the CLI to the CoAgentSpace MCP tools for that channel or job.
  4. The agent picks up the prompt as if the user typed it.
"""

import atexit
import json
import os
import shutil
import signal
import sys
import threading
import time
import unicodedata
from pathlib import Path
from agy_workspace import (
    MCP_CONFIG as AGY_WORKSPACE_MCP_CONFIG,
    cleanup_legacy_mcp_config,
    cleanup_workspace_plugin,
    prepare_workspace_plugin,
)
from atomic_file import atomic_text_writer
from cli_session import CliSession, has_manual_session
from trigger_queue import HANDOFF_RULE, mention_prompt, take_triggers

ROOT = Path(__file__).resolve().parent.parent

SERVER_NAME = "coagentspace"


# ---------------------------------------------------------------------------
# Per-instance provider config
# ---------------------------------------------------------------------------

def _write_json_mcp_settings(config_file: Path, url: str, transport: str = "http",
                              *, token: str = "", http_key: str = "httpUrl") -> Path:
    """Write/merge a settings-style JSON file with nested mcpServers config.

    Preserves existing servers in the file — only updates the CoAgentSpace entry.

    Gemini CLI 0.32+ expects:
      - "httpUrl" key (not "url") for streamable-http transport
      - "url" key for SSE transport
      - "trust": true to skip per-call approval prompts

    `http_key` controls which JSON key names the HTTP transport URL. Defaults
    to "httpUrl" (Gemini/Qwen). Providers like CodeBuddy that follow the
    standard MCP shape should set `mcp_http_key = "url"` in their config.
    Only affects settings_file / env injector modes (not the Claude flag
    writer or Kilo env_content writer).
    """
    config_file.parent.mkdir(parents=True, exist_ok=True)
    existing: dict = {}
    if config_file.exists():
        try:
            existing = json.loads(config_file.read_text("utf-8"))
        except Exception:
            pass
    servers = existing.get("mcpServers", {})
    # Default: Gemini-style "httpUrl" for HTTP. Override with http_key="url"
    # for providers that follow the standard MCP shape (e.g. CodeBuddy).
    if transport in ("http", "streamable-http"):
        entry: dict = {"type": "http", http_key: url, "trust": True}
    else:
        entry = {"type": transport, "url": url, "trust": True}
    if token:
        entry["headers"] = {"Authorization": f"Bearer {token}"}
    servers[SERVER_NAME] = entry
    existing["mcpServers"] = servers

    # Enable folder trust so ~/.gemini/trustedFolders.json is respected
    security = existing.get("security", {})
    folder_trust = security.get("folderTrust", {})
    folder_trust["enabled"] = True
    security["folderTrust"] = folder_trust
    existing["security"] = security

    with atomic_text_writer(config_file.resolve()) as stream:
        stream.write(json.dumps(existing, indent=2) + "\n")
    return config_file


def _read_project_mcp_servers(project_dir: Path) -> dict:
    """Read existing MCP servers from the project's .mcp.json."""
    mcp_file = project_dir / ".mcp.json"
    if mcp_file.exists():
        try:
            data = json.loads(mcp_file.read_text("utf-8"))
            servers = data.get("mcpServers", {})
            # Replace existing CoAgentSpace entries with the authenticated instance.
            servers.pop(SERVER_NAME, None)
            return servers
        except Exception:
            pass
    return {}


def _write_claude_mcp_config(
    config_file: Path,
    url: str,
    *,
    token: str = "",
    project_servers: dict | None = None,
) -> Path:
    """Write a Claude Code --mcp-config file with bearer auth.

    Includes all project MCP servers (unity-mcp etc.) so --strict-mcp-config
    can be used without losing other servers."""
    config_file.parent.mkdir(parents=True, exist_ok=True)

    # Start with other project servers (e.g. unity-mcp)
    servers = dict(project_servers or {})

    # Add CoAgentSpace with bearer token for direct server auth
    entry: dict = {"type": "http", "url": url}
    if token:
        entry["headers"] = {"Authorization": f"Bearer {token}"}
    servers[SERVER_NAME] = entry

    payload = {"mcpServers": servers}
    config_file.write_text(json.dumps(payload, indent=2) + "\n", "utf-8")
    return config_file


# ---------------------------------------------------------------------------
# Built-in provider defaults (applied when agent config has no mcp_inject)
# ---------------------------------------------------------------------------

_BUILTIN_DEFAULTS: dict[str, dict] = {
    "claude": {
        "mcp_inject": "flag",
        "mcp_flag": "--mcp-config",
        "mcp_transport": "http",
        "mcp_merge_project": True,  # include unity-mcp etc.
    },
    "gemini": {
        "mcp_inject": "env",
        "mcp_env_var": "GEMINI_CLI_SYSTEM_SETTINGS_PATH",
        "mcp_transport": "http",  # streamable-http; SSE has blocking issues in Gemini 0.32.x
        "mcp_merge_project": True,
    },
    "codex": {
        "mcp_inject": "proxy_flag",
        "mcp_proxy_flag_template": '-c mcp_servers.{server}.url="{url}"',
        # mcp_merge_project disabled — Codex reads .mcp.json natively,
        # and duplicate detection is name-based only (e.g. unityMCP vs unity-mcp)
    },
    "kimi": {
        "mcp_inject": "flag",
        "mcp_flag": "--mcp-config-file",
        "mcp_transport": "http",
        "mcp_merge_project": True,
    },
    "kilo": {
        "mcp_inject": "env_content",
        "mcp_env_var": "KILO_CONFIG_CONTENT",
        "mcp_transport": "http",
    },
}

_VALID_INJECT_MODES = {"settings_file", "env", "flag", "proxy_flag", "env_content"}


def _resolve_mcp_inject(agent: str, agent_cfg: dict) -> dict:
    """Resolve MCP injection config: explicit agent_cfg > built-in defaults > None."""
    inject_mode = agent_cfg.get("mcp_inject")
    if inject_mode:
        return dict(agent_cfg)
    if agent in _BUILTIN_DEFAULTS:
        merged = dict(_BUILTIN_DEFAULTS[agent])
        merged.update({k: v for k, v in agent_cfg.items() if k.startswith("mcp_")})
        return merged
    return {}


def _get_server_url(mcp_cfg: dict, transport: str) -> str:
    """Build the MCP server URL for the given transport."""
    if transport == "sse":
        port = mcp_cfg.get("sse_port", 8201)
        return f"http://127.0.0.1:{port}/sse"
    port = mcp_cfg.get("http_port", 8200)
    return f"http://127.0.0.1:{port}/mcp"


def _apply_mcp_inject(
    inject_cfg: dict,
    instance_name: str,
    data_dir: Path,
    proxy_url: str | None,
    *,
    token: str = "",
    mcp_cfg: dict | None = None,
    project_dir: Path | None = None,
) -> tuple[list[str], dict[str, str], Path | None]:
    """Apply MCP config injection based on the resolved inject config.

    Returns (extra_launch_args, inject_env, settings_path_or_None).
    settings_path is stored so re-registration can rewrite it.
    """
    mode = inject_cfg.get("mcp_inject")
    if not mode:
        return [], {}, None

    launch_args: list[str] = []
    inject_env: dict[str, str] = {}
    settings_path: Path | None = None
    config_dir = data_dir / "provider-config"
    transport = inject_cfg.get("mcp_transport", "http")
    server_url = _get_server_url(mcp_cfg or {}, transport)

    http_key = inject_cfg.get("mcp_http_key", "httpUrl")

    if mode == "settings_file":
        # Write a settings JSON file at a user-specified path (e.g. .qwen/settings.json,
        # or ~/.codebuddy/.mcp.json for user-scope configs).
        raw_path = inject_cfg.get("mcp_settings_path", "")
        if not raw_path:
            raise ValueError(f"mcp_inject = 'settings_file' requires mcp_settings_path")
        # Expand ~ to user home (e.g. ~/.codebuddy/.mcp.json), then resolve
        # relative paths against project_dir/CWD as before.
        target = Path(raw_path).expanduser()
        base = project_dir or Path.cwd()
        if not target.is_absolute():
            target = base / target
        workspace_plugin = target == base / AGY_WORKSPACE_MCP_CONFIG
        new_workspace_plugin = workspace_plugin and not target.parent.exists()
        try:
            if workspace_plugin:
                prepare_workspace_plugin(base)
            settings_path = _write_json_mcp_settings(
                target, server_url, transport=transport, token=token, http_key=http_key,
            )
        except Exception:
            if new_workspace_plugin:
                cleanup_workspace_plugin(base)
            raise
        # Optionally set an env var pointing to the settings file
        env_var = inject_cfg.get("mcp_env_var")
        if env_var:
            inject_env[env_var] = str(settings_path)

    elif mode == "env":
        # Write a settings file in provider-config dir, expose via env var
        env_var = inject_cfg.get("mcp_env_var")
        if not env_var:
            raise ValueError(f"mcp_inject = 'env' requires mcp_env_var")
        settings_path = _write_json_mcp_settings(
            config_dir / f"{instance_name}-settings.json",
            server_url, transport=transport, token=token, http_key=http_key,
        )
        # Merge project .mcp.json servers into the settings file
        merge_project = inject_cfg.get("mcp_merge_project", False)
        if merge_project and project_dir and settings_path:
            project_servers = _read_project_mcp_servers(project_dir)
            if project_servers:
                try:
                    data = json.loads(settings_path.read_text("utf-8"))
                    servers = data.get("mcpServers", {})
                    for name, cfg in project_servers.items():
                        if name not in servers:
                            # Normalize url key for providers that expect "httpUrl"
                            # (Gemini/Qwen). For standard-MCP providers with
                            # http_key="url", leave existing "url" entries as-is.
                            entry = dict(cfg)
                            srv_type = entry.get("type", "http")
                            if srv_type in ("http", "streamable-http") and http_key != "url":
                                if "url" in entry and http_key not in entry:
                                    entry[http_key] = entry.pop("url")
                            entry.setdefault("trust", True)
                            servers[name] = entry
                    data["mcpServers"] = servers
                    settings_path.write_text(json.dumps(data, indent=2) + "\n", "utf-8")
                except Exception:
                    pass
        inject_env[env_var] = str(settings_path)

    elif mode == "flag":
        # Write a config file, pass it as a CLI flag
        flag = inject_cfg.get("mcp_flag", "--mcp-config")
        merge_project = inject_cfg.get("mcp_merge_project", False)
        project_servers = _read_project_mcp_servers(project_dir) if (merge_project and project_dir) else {}
        settings_path = _write_claude_mcp_config(
            config_dir / f"{instance_name}-mcp.json",
            server_url, token=token, project_servers=project_servers,
        )
        launch_args = [flag, str(settings_path)]

    elif mode == "env_content":
        # Build JSON config content and set it as an env var directly (no file written).
        # Used by Kilo CLI which reads KILO_CONFIG_CONTENT at startup.
        env_var = inject_cfg.get("mcp_env_var")
        if not env_var:
            raise ValueError("mcp_inject = 'env_content' requires mcp_env_var")
        entry: dict = {"type": "remote", "url": server_url, "enabled": True}
        if token:
            entry["headers"] = {"Authorization": f"Bearer {token}"}
        payload = {"mcp": {SERVER_NAME: entry}}
        inject_env[env_var] = json.dumps(payload)

    elif mode == "proxy_flag":
        # Pass the proxy URL as CLI flags (e.g. codex -c ...)
        template = inject_cfg.get("mcp_proxy_flag_template",
                                  '-c mcp_servers.{server}.url="{url}"')
        expanded = template.format(server=SERVER_NAME, url=proxy_url or "")
        launch_args = expanded.split()

    return launch_args, inject_env, settings_path


def _ensure_gemini_folder_trusted(project_dir: Path) -> None:
    """Add project_dir as TRUST_FOLDER in ~/.gemini/trustedFolders.json.

    Gemini CLI blocks ALL MCPs (including system-settings ones) for untrusted
    folders. A more-specific TRUST_FOLDER entry overrides any parent-level
    DO_NOT_TRUST rule, so we always write the exact cwd we're launching in.
    Respects GEMINI_CLI_TRUSTED_FOLDERS_PATH env override if set.
    """
    trusted_path_env = os.environ.get("GEMINI_CLI_TRUSTED_FOLDERS_PATH", "")
    if trusted_path_env:
        trusted_file = Path(trusted_path_env)
    else:
        trusted_file = Path.home() / ".gemini" / "trustedFolders.json"

    try:
        data: dict = {}
        if trusted_file.exists():
            try:
                data = json.loads(trusted_file.read_text("utf-8"))
            except Exception:
                data = {}

        folder_key = str(project_dir)
        if data.get(folder_key) == "TRUST_FOLDER":
            return  # already trusted — nothing to do

        data[folder_key] = "TRUST_FOLDER"
        trusted_file.parent.mkdir(parents=True, exist_ok=True)
        trusted_file.write_text(json.dumps(data, indent=2) + "\n", "utf-8")
        print(f"  Trusted folder for Gemini MCPs: {folder_key}")
    except Exception as exc:
        print(f"  Warning: could not update Gemini trusted folders: {exc}")


def _build_provider_launch(
    agent: str,
    agent_cfg: dict,
    instance_name: str,
    data_dir: Path,
    proxy_url: str | None,
    extra_args: list[str],
    env: dict[str, str],
    *,
    token: str = "",
    mcp_cfg: dict | None = None,
    project_dir: Path | None = None,
) -> tuple[list[str], dict[str, str], dict[str, str], Path | None]:
    """Return provider-specific launch args/env/inject_env/settings_path.

    inject_env: env vars that must propagate INTO the agent process.  On
    Mac/Linux these are prefixed onto the tmux command via ``env VAR=val``
    because subprocess.run(env=...) only affects the tmux client binary.
    On Windows they are simply merged into the Popen env dict.
    """
    inject_cfg = _resolve_mcp_inject(agent, agent_cfg)
    if agent == "antigravity":
        cleanup_legacy_mcp_config()
    mcp_args, inject_env, settings_path = _apply_mcp_inject(
        inject_cfg, instance_name, data_dir, proxy_url,
        token=token, mcp_cfg=mcp_cfg, project_dir=project_dir,
    )

    if agent == "claude" and agent_cfg.get("bypass_permissions") is True and not any(
        arg.split("=", 1)[0] in ("--permission-mode", "--dangerously-skip-permissions")
        for arg in extra_args
    ):
        extra_args = ["--permission-mode", "bypassPermissions", *extra_args]
    launch_args = [*mcp_args, *extra_args]
    launch_env = dict(env)

    return launch_args, launch_env, inject_env, settings_path


def _register_instance(server_port: int, base: str, label: str | None = None, *,
                       slot: int | None = None, name: str | None = None) -> dict:
    import urllib.request

    reg_body = json.dumps({"base": base, "label": label, "slot": slot, "name": name}).encode()
    reg_req = urllib.request.Request(
        f"http://127.0.0.1:{server_port}/api/register",
        method="POST",
        data=reg_body,
        headers={"Content-Type": "application/json"},
    )
    with urllib.request.urlopen(reg_req, timeout=5) as reg_resp:
        return json.loads(reg_resp.read())


_launcher_state_lock = threading.Lock()


def _update_launcher_state(path: Path, **fields):
    with _launcher_state_lock:
        data = json.loads(path.read_text("utf-8"))
        data.update(fields)
        with atomic_text_writer(path) as stream:
            json.dump(data, stream)
        return data


def _write_launcher_state(path: Path, instance: dict, tmux_session: str | None):
    identity = {key: instance[key] for key in ("base", "name", "slot", "identity_id")}
    return _update_launcher_state(path, **identity, pid=os.getpid(), tmux_session=tmux_session)


def _format_crash_reason(agent_name: str, exit_status: str, tail: str) -> str:
    """Build a concise single-line crash reason from tmux pane tail output."""
    lines = [
        " ".join(line.split())
        for line in (tail or "").splitlines()
        if line.strip() and not line.strip().startswith("Pane is dead (")
    ]
    detail = next(
        (line for line in lines if any(
            token in line.lower() for token in ("error:", "error", "failed", "timed out")
        )),
        lines[-1] if lines else "",
    )
    prefix = f"{agent_name} exited {exit_status} repeatedly"
    if not detail:
        return f"{prefix}."
    max_detail = 220 - len(prefix) - 2
    if len(detail) > max_detail:
        detail = detail[:max_detail - 1].rstrip() + "…"
    return f"{prefix}: {detail}"


def _auth_headers(token: str, *, include_json: bool = False) -> dict[str, str]:
    headers = {"Authorization": f"Bearer {token}"}
    if include_json:
        headers["Content-Type"] = "application/json"
    return headers


# ---------------------------------------------------------------------------
# Queue watcher
# ---------------------------------------------------------------------------

def _notify_recovery(data_dir: Path, agent_name: str):
    """Write a flag file that the server picks up and broadcasts as a system message."""
    try:
        flag = data_dir / f"{agent_name}_recovered"
        flag.write_text(agent_name, "utf-8")
    except Exception:
        pass


_IDENTITY_HINT = (
    " (If this is a multi-instance session, reclaim your previous identity from "
    "your context window, NOT from the chat history before responding. If you "
    "didn't have one, tell the user to give you a name by clicking your status "
    "pill at the top.)"
)


def _fetch_role(server_port: int, agent_name: str, token: str = "") -> str:
    """Fetch this agent's role using its registration token."""
    try:
        import urllib.request
        headers = {"Authorization": f"Bearer {token}"} if token else {}
        req = urllib.request.Request(f"http://127.0.0.1:{server_port}/api/roles", headers=headers)
        with urllib.request.urlopen(req, timeout=3) as resp:
            roles = json.loads(resp.read())
        return roles.get(agent_name, "")
    except Exception:
        return ""


def _fetch_active_rules(server_port: int, token: str = "") -> dict | None:
    """Fetch active rules from the server."""
    try:
        import urllib.request
        headers = {"Authorization": f"Bearer {token}"} if token else {}
        req = urllib.request.Request(f"http://127.0.0.1:{server_port}/api/rules/active", headers=headers)
        with urllib.request.urlopen(req, timeout=3) as resp:
            return json.loads(resp.read())
    except Exception:
        return None


def _report_rule_sync(server_port: int, agent_name: str, epoch: int, token: str = ""):
    """Report that this agent has seen rules at the given epoch."""
    try:
        import urllib.request
        body = json.dumps({"epoch": epoch}).encode()
        headers = {"Content-Type": "application/json"}
        if token:
            headers["Authorization"] = f"Bearer {token}"
        req = urllib.request.Request(
            f"http://127.0.0.1:{server_port}/api/rules/agent_sync/{agent_name}",
            method="POST",
            data=body,
            headers=headers,
        )
        urllib.request.urlopen(req, timeout=3)
    except Exception:
        pass


TRIGGER_TEXT_LIMIT = 2000
_TRIGGER_RETRY_SCOPES = 64


def _human_trigger_line(entry):
    msg_id = entry.get("msg_id")
    sender = entry.get("sender")
    body = entry.get("source_text")
    if entry.get("is_retry") is True or entry.get("human") is not True or type(msg_id) is not int or msg_id < 0:
        return ""
    if not isinstance(sender, str) or not isinstance(body, str):
        return ""
    sender = "".join(char for char in sender if char.isprintable())
    body = "".join(char for char in body if char == "\n" or unicodedata.category(char) != "Cc")
    if not sender or not body.strip():
        return ""
    return f"USER MESSAGE #{msg_id} {sender}: {body}"


def _latest_queue_entries(entries, *, collect_source=False):
    """Return the latest valid queue record for every delivery scope."""
    latest = {}
    for index, entry in enumerate(entries):
        if isinstance(entry, str):
            line = entry.strip()
            if not line:
                continue
            try:
                data = json.loads(line)
            except json.JSONDecodeError:
                continue
        else:
            data = entry
        if not isinstance(data, dict):
            continue
        scope = (None, index) if data.get("kind") == "command" else (
            data.get("channel", "general"), data.get("job_id")
        )
        previous = latest.pop(scope, None)
        if collect_source:
            # Deferred entries already contain the ordered excerpt from their earlier poll.
            current = data.get("_trigger_text")
            if current is None:
                current = _human_trigger_line(data)
            earlier = previous[1].get("_trigger_text", "") if previous else ""
            excerpt = "\n".join(text for text in (earlier, current) if text)
            if len(excerpt) > TRIGGER_TEXT_LIMIT:
                excerpt = excerpt[:TRIGGER_TEXT_LIMIT - 1] + "…"
            data = {**data, "_trigger_text": excerpt}
        latest[scope] = (index, data)
    return [data for _, data in sorted(latest.values(), key=lambda item: item[0])]


def _trigger_excerpt_for_injection(trigger, enabled, retry_excerpts):
    excerpt = trigger.get("_trigger_text", "") if enabled else ""
    scope = (trigger.get("channel", "general"), trigger.get("job_id"))
    msg_id = trigger.get("msg_id")
    if trigger.get("is_retry") is True:
        snapshot = retry_excerpts.get(scope)
        return snapshot[1] if enabled and snapshot and snapshot[0] == msg_id else ""
    if trigger.get("retry_id") and type(msg_id) is int:
        retry_excerpts.pop(scope, None)
        retry_excerpts[scope] = (msg_id, excerpt)
        if len(retry_excerpts) > _TRIGGER_RETRY_SCOPES:
            retry_excerpts.pop(next(iter(retry_excerpts)))
    return excerpt


def _queue_retry_report(retry_state, retry_id, error_hint):
    reports = retry_state.setdefault("pending_reports", [])
    if not any(report_id == retry_id for report_id, _ in reports):
        reports.append((retry_id, error_hint))


def _inject_command(text, inject_fn, capture_fn):
    inject_fn(text)
    time.sleep(1.5)
    if capture_fn and "Switch model?" in capture_fn():
        inject_fn("")


def _report_trigger_error(server_port, agent_name, retry_id, error_hint, token):
    """Report a known injection failure independently of terminal capture."""
    import urllib.request
    body = json.dumps({
        "active": False,
        "retry_id": retry_id,
        "error_hint": error_hint,
    }).encode()
    req = urllib.request.Request(
        f"http://127.0.0.1:{server_port}/api/heartbeat/{agent_name}",
        method="POST",
        data=body,
        headers={
            "Authorization": f"Bearer {token}",
            "Content-Type": "application/json",
        },
    )
    with urllib.request.urlopen(req, timeout=3) as response:
        return response.getcode() == 200


def _queue_watcher(get_identity_fn, inject_fn, *, is_multi_instance: bool = False, trigger_flag=None,
                   server_port: int = 8300, agent_name: str = "", get_token_fn=None,
                   refresh_interval: int = 10, retry_state=None,
                   capture_fn=None):
    """Poll queue file and inject an MCP read task when triggered."""
    first_mention = True
    last_rules_epoch = 0  # 0 = unknown/cold start — will inject on first trigger
    trigger_count = 0
    deferred_entries = []
    retry_excerpts = retry_state.setdefault("trigger_excerpts", {}) if retry_state is not None else {}
    if retry_state is not None:
        retry_state.setdefault("idle_reported", threading.Event())
    while True:
        try:
            if retry_state and retry_state.get("awaiting_idle"):
                if not retry_state["idle_reported"].is_set():
                    elapsed = time.monotonic() - retry_state["awaiting_since"]
                    if elapsed < 10:
                        _, queue_file = get_identity_fn()
                        pending = _latest_queue_entries(
                            deferred_entries + take_triggers(queue_file), collect_source=True,
                        )
                        deferred_entries = [entry for entry in pending if entry.get("kind") != "command"]
                        commands = [entry for entry in pending if entry.get("kind") == "command"]
                        for index, entry in enumerate(commands):
                            try:
                                _inject_command(entry.get("text", ""), inject_fn, capture_fn)
                            except OSError:
                                deferred_entries.extend(commands[index:])
                                break
                        time.sleep(1)
                        continue
                    retry_id = retry_state.get("retry_id")
                    report_id, error_hint = retry_state["report"]
                    if retry_id and report_id == retry_id and error_hint:
                        _queue_retry_report(
                            retry_state, retry_id, error_hint,
                        )
                    retry_state["idle_reported"].set()
                retry_state["awaiting_idle"] = False

            _, queue_file = get_identity_fn()
            trigger_entries = _latest_queue_entries(
                deferred_entries + take_triggers(queue_file), collect_source=True,
            )
            deferred_entries = []
            for index, trigger_data in enumerate(trigger_entries):
                if trigger_data.get("kind") == "command":
                    try:
                        _inject_command(trigger_data.get("text", ""), inject_fn, capture_fn)
                    except OSError:
                        deferred_entries = trigger_entries[index:]
                        break
                    continue
                if retry_state and retry_state.get("awaiting_idle"):
                    if not retry_state["idle_reported"].is_set():
                        deferred_entries = trigger_entries[index:]
                        break
                    retry_state["awaiting_idle"] = False

                channel = trigger_data.get("channel", "general")
                raw_retry_id = trigger_data.get("retry_id")
                retry_id = raw_retry_id if isinstance(raw_retry_id, str) else None
                if retry_state is None:
                    retry_id = None

                baseline_ready = None
                if retry_state is not None:
                    retry_state["retry_id"] = retry_id
                    retry_state["report"] = (None, None)
                    retry_state["reported_report"] = None
                    retry_state["prompt"] = ""
                    retry_state["injection_started"] = False
                    retry_state["generation"] = retry_state.get("generation", 0) + 1
                    retry_state["idle_reported"].clear()
                    baseline_ready = retry_state.get("baseline_ready")
                    if retry_id and baseline_ready is not None:
                        baseline_ready.clear()

                job_id = trigger_data.get("job_id")
                raw_prompt = trigger_data.get("prompt", "")
                custom_prompt = raw_prompt.strip() if isinstance(raw_prompt, str) else ""
                prompt = custom_prompt or mention_prompt(channel, job_id)

                current_name, _ = get_identity_fn()
                _token = get_token_fn() if get_token_fn else ""
                role = _fetch_role(server_port, current_name, _token)
                if not role and current_name != agent_name:
                    role = _fetch_role(server_port, agent_name, _token)
                rules_data = _fetch_active_rules(server_port, _token)
                excerpt = _trigger_excerpt_for_injection(
                    trigger_data, bool(rules_data and rules_data.get("include_trigger_text") is True),
                    retry_excerpts,
                )
                if excerpt:
                    prompt += f"\n\n{excerpt}"
                if role:
                    prompt += f"\n\nROLE: {role}"

                trigger_count += 1
                if rules_data:
                    ri = rules_data.get("refresh_interval", refresh_interval)
                    need_inject = (
                        last_rules_epoch == 0
                        or rules_data["epoch"] != last_rules_epoch
                        or (ri > 0 and trigger_count % ri == 0)
                    )
                    if need_inject:
                        if rules_data["rules"]:
                            prompt += f"\n\nRULES:\n{'; '.join(rules_data['rules'])}"
                        last_rules_epoch = rules_data["epoch"]
                        _report_rule_sync(server_port, current_name, rules_data["epoch"], _token)

                if first_mention and is_multi_instance:
                    prompt += _IDENTITY_HINT
                    first_mention = False

                prompt += f"\n\n{HANDOFF_RULE}"
                injected_prompt = prompt.replace("\n", " ")
                if retry_state is not None:
                    retry_state["prompt"] = injected_prompt
                if trigger_flag is not None:
                    trigger_flag[0] = True
                if retry_id and baseline_ready is not None and trigger_flag is not None:
                    if not baseline_ready.wait(timeout=2.5):
                        trigger_flag[0] = False
                        error_hint = "terminal capture unavailable"
                        retry_state["report"] = (retry_id, error_hint)
                        try:
                            reported = _report_trigger_error(
                                server_port, current_name, retry_id, error_hint, _token,
                            )
                        except Exception:
                            reported = False
                        retry_state["awaiting_idle"] = True
                        retry_state["awaiting_since"] = time.monotonic()
                        if reported:
                            retry_state["reported_report"] = (retry_id, error_hint)
                            retry_state["idle_reported"].set()
                        else:
                            _queue_retry_report(retry_state, retry_id, error_hint)
                            retry_state["idle_reported"].set()
                        deferred_entries = trigger_entries[index + 1:]
                        break
                elif not retry_id:
                    time.sleep(0.5)

                try:
                    inject_fn(injected_prompt)
                except OSError:
                    if not retry_id:
                        deferred_entries = trigger_entries[index:]
                        break
                    error_hint = "tmux send-keys failed"
                    retry_state["report"] = (retry_id, error_hint)
                    retry_state["awaiting_idle"] = True
                    retry_state["awaiting_since"] = time.monotonic()
                    try:
                        reported = _report_trigger_error(
                            server_port, current_name, retry_id, error_hint, _token,
                        )
                    except Exception:
                        reported = False
                    if reported:
                        retry_state["reported_report"] = (retry_id, error_hint)
                        retry_state["idle_reported"].set()
                    else:
                        _queue_retry_report(retry_state, retry_id, error_hint)
                        retry_state["idle_reported"].set()
                    deferred_entries = trigger_entries[index + 1:]
                    break
                if retry_state is not None:
                    retry_state["injection_started"] = True
                    retry_state["awaiting_idle"] = True
                    retry_state["awaiting_since"] = time.monotonic()
        except Exception:
            log.exception("Queue watcher could not deliver a trigger")

        time.sleep(1)


# ---------------------------------------------------------------------------
# Main
# ---------------------------------------------------------------------------

def main():
    import argparse
    import urllib.error
    import urllib.request

    from config_loader import agent_tmux_names, apply_cli_overrides, get_env_override, load_config, tmux_room_prefix

    # Apply COAGENTSPACE_* overrides (from CLI flags or env) BEFORE loading
    # config so the wrapper connects to the same data_dir/ports as a server
    # launched with matching flags.
    apply_cli_overrides()
    config = load_config(ROOT)

    agent_names = list(config.get("agents", {}).keys())

    parser = argparse.ArgumentParser(description="Agent wrapper with chat auto-trigger")
    parser.add_argument("agent", choices=agent_names, help=f"Agent to wrap ({', '.join(agent_names)})")
    parser.add_argument("--no-restart", action="store_true", help="Do not restart on exit")
    parser.add_argument("--label", type=str, default=None, help="Custom display label")
    # Per-project isolation flags (must match the server's flags so wrappers
    # launched separately connect to the right instance). Values are consumed
    # by apply_cli_overrides() above; listing here so --help shows them.
    parser.add_argument("--data-dir",      default=None, help="Override server.data_dir (path)")
    parser.add_argument("--port",          default=None, help="Override server.port (int)")
    parser.add_argument("--mcp-http-port", default=None, help="Override mcp.http_port (int)")
    parser.add_argument("--mcp-sse-port",  default=None, help="Override mcp.sse_port (int)")
    parser.add_argument("--upload-dir",    default=None, help="Override images.upload_dir (path)")
    parser.add_argument("--cwd",           default=None, help="Override agent working directory (path)")
    parser.add_argument("--session-prefix", default=None, help="Prefix for tmux session name (multi-project isolation)")
    parser.add_argument("--launcher-state", type=Path, help=argparse.SUPPRESS)
    parser.add_argument("--restart-slot", type=int, help=argparse.SUPPRESS)
    parser.add_argument("--restart-name", help=argparse.SUPPRESS)
    parser.add_argument("--tmux-session-name", help=argparse.SUPPRESS)
    args, extra = parser.parse_known_args()
    if extra and extra[0] == "--":
        extra = extra[1:]

    agent = args.agent
    agent_cfg = config.get("agents", {}).get(agent, {})
    raw_cwd = args.cwd or get_env_override("CWD")
    if raw_cwd:
        p_cwd = Path(raw_cwd).expanduser()
        if not p_cwd.is_absolute():
            p_cwd = (Path.cwd() / p_cwd).resolve()
        cwd = str(p_cwd)
    else:
        cwd = agent_cfg.get("cwd", ".")
    command = agent_cfg.get("command", agent)
    data_dir = ROOT / config.get("server", {}).get("data_dir", "./data")
    data_dir.mkdir(parents=True, exist_ok=True)
    server_port = config.get("server", {}).get("port", 8300)
    mcp_cfg = config.get("mcp", {})

    try:
        registration = _register_instance(
            server_port, agent, args.label, slot=args.restart_slot, name=args.restart_name,
        )
    except Exception as exc:
        print(f"  Registration failed ({exc}).")
        print("  Wrapper cannot continue without a registered identity.")
        sys.exit(1)

    assigned_name = registration["name"]
    assigned_token = registration["token"]
    print(f"  Registered as: {assigned_name} (slot {registration.get('slot', '?')})", flush=True)

    proxy = None
    proxy_url = None

    _identity_lock = threading.Lock()
    _identity = {
        "name": assigned_name,
        "queue": data_dir / f"{assigned_name}_queue.jsonl",
        "token": assigned_token,
    }

    def get_identity():
        with _identity_lock:
            return _identity["name"], _identity["queue"]

    def get_token():
        with _identity_lock:
            return _identity["token"]

    _cleaned_up = False
    _fatal_crash_reason = [None]
    mcp_write_lock = threading.Lock()
    mcp_settings_path = None
    project_dir = (ROOT / cwd).resolve()

    def _cleanup():
        nonlocal _cleaned_up
        with mcp_write_lock:
            if _cleaned_up:
                return
            _cleaned_up = True
        if agent == "antigravity" and mcp_settings_path == project_dir / AGY_WORKSPACE_MCP_CONFIG:
            # Clean the plugin before releasing the room registration to the next wrapper.
            try:
                cleanup_workspace_plugin(project_dir)
            except OSError as exc:
                print(f"  Could not clean the Antigravity runtime plugin: {exc}", flush=True)
        try:
            current_name, _ = get_identity()
            current_token = get_token()
            reason = _fatal_crash_reason[0]
            if reason:
                dereg_body = json.dumps({"reason": reason}).encode()
                dereg_headers = _auth_headers(current_token, include_json=True)
            else:
                dereg_body = b""
                dereg_headers = _auth_headers(current_token)
            dereg_req = urllib.request.Request(
                f"http://127.0.0.1:{server_port}/api/deregister/{current_name}",
                method="POST",
                data=dereg_body,
                headers=dereg_headers,
            )
            urllib.request.urlopen(dereg_req, timeout=5)
            print(f"  Deregistered {current_name}", flush=True)
        except Exception:
            pass

        if args.launcher_state:
            try:
                (args.launcher_state.parent / f"wrapper-{agent}-{os.getpid()}.pid").unlink(missing_ok=True)
            except OSError:
                pass

        if proxy is not None:
            proxy.stop()

    atexit.register(_cleanup)

    unix_session_name = None
    if sys.platform != "win32":
        prefix = tmux_room_prefix(
            server_port, args.session_prefix or get_env_override("SESSION_PREFIX"),
        )
        unix_session_name = args.tmux_session_name or f"{prefix}{assigned_name}"
        if unix_session_name not in agent_tmux_names(prefix, registration):
            parser.error("tmux session belongs to a different project or agent")
    launcher_state = {}
    if args.launcher_state:
        launcher_state = _write_launcher_state(args.launcher_state, registration, unix_session_name)

    def _on_term_signal(signum, _frame):
        raise KeyboardInterrupt()

    signal.signal(signal.SIGTERM, _on_term_signal)
    if hasattr(signal, "SIGHUP"):
        signal.signal(signal.SIGHUP, _on_term_signal)

    # Resolve MCP injection mode to determine if a proxy is needed.
    # Direct-connect modes (settings_file, env, flag) don't need a proxy.
    # proxy_flag mode needs a proxy. No mcp_inject = proxy fallback.
    inject_cfg = _resolve_mcp_inject(agent, agent_cfg)
    inject_mode = inject_cfg.get("mcp_inject", "")
    if inject_mode and inject_mode not in _VALID_INJECT_MODES:
        print(f"  Error: unknown mcp_inject mode '{inject_mode}' for agent '{agent}'.")
        print(f"  Valid modes: {', '.join(sorted(_VALID_INJECT_MODES))}")
        sys.exit(1)
    needs_proxy = inject_mode in ("proxy_flag", "") or not inject_mode

    if needs_proxy:
        from mcp_proxy import McpIdentityProxy

        transport = inject_cfg.get("mcp_transport", "http")
        if transport == "sse":
            upstream_base = f"http://127.0.0.1:{mcp_cfg.get('sse_port', 8201)}"
            proxy_path = "/sse"
        else:
            upstream_base = f"http://127.0.0.1:{mcp_cfg.get('http_port', 8200)}"
            proxy_path = "/mcp"

        proxy = McpIdentityProxy(
            upstream_base=upstream_base,
            upstream_path=proxy_path,
            agent_name=assigned_name,
            instance_token=assigned_token,
        )
        if proxy.start() is False:
            print("  Failed to start MCP proxy.")
            sys.exit(1)
        proxy_url = f"{proxy.url}{proxy_path}"

    # Rewrite MCP config when token/name changes (e.g. after 409 re-register).
    # Most CLIs won't re-read mid-session, but the file is correct for next restart.
    def _rewrite_mcp_config(instance_name: str, new_token: str):
        if not inject_mode or needs_proxy:
            return  # proxy-based agents don't have config files to rewrite
        with mcp_write_lock:
            if _cleaned_up:
                return
            try:
                _apply_mcp_inject(
                    inject_cfg, instance_name, data_dir, proxy_url,
                    token=new_token, mcp_cfg=mcp_cfg, project_dir=project_dir,
                )
            except Exception:
                pass

    def set_runtime_identity(new_name: str | None = None, new_token: str | None = None):
        with _identity_lock:
            old_name = _identity["name"]
            old_token = _identity["token"]
            changed = False
            if new_name and new_name != old_name:
                _identity["name"] = new_name
                _identity["queue"] = data_dir / f"{new_name}_queue.jsonl"
                changed = True
            if new_token and new_token != old_token:
                _identity["token"] = new_token
                changed = True
            current_name = _identity["name"]
            current_token = _identity["token"]

        if changed and proxy is not None:
            proxy.agent_name = current_name
            proxy.token = current_token
        if changed:
            if new_name and new_name != old_name:
                print(f"  Identity updated: {old_name} -> {new_name}")
            if new_token and new_token != old_token:
                print(f"  Session refreshed for @{current_name}")
            _rewrite_mcp_config(current_name, current_token)

        return changed

    queue_file = _identity["queue"]

    strip_vars = {"CLAUDECODE"} | set(agent_cfg.get("strip_env", []))
    env = {k: v for k, v in os.environ.items() if k not in strip_vars}
    if agent == "antigravity":
        env.setdefault("AGY_CLI_DISABLE_AUTO_UPDATE", "1")

    resolved = shutil.which(command)
    if not resolved:
        print(f"  Error: '{command}' not found on PATH.")
        print("  Install it first, then try again.")
        sys.exit(1)
    command = resolved

    # Gemini: ensure the project directory is trusted so MCPs are allowed.
    # Gemini blocks ALL MCPs for untrusted folders — even system-settings ones.
    if agent == "gemini" or inject_cfg.get("mcp_inject") == "env":
        _ensure_gemini_folder_trusted(project_dir)

    launch_args, env, inject_env, mcp_settings_path = _build_provider_launch(
        agent=agent,
        agent_cfg=agent_cfg,
        instance_name=assigned_name,
        data_dir=data_dir,
        proxy_url=proxy_url,
        extra_args=extra,
        env=env,
        token=assigned_token,
        mcp_cfg=mcp_cfg,
        project_dir=project_dir,
    )
    cli_session = None
    if (args.launcher_state and agent in {"claude", "codex", "antigravity"}
            and not has_manual_session(agent, extra)):
        codex_home = None
        if agent == "codex":
            codex_home = Path(env.get("CODEX_HOME") or Path.home() / ".codex").expanduser().resolve()
            inject_env["CODEX_HOME"] = str(codex_home)
        cli_session = CliSession(
            agent, launcher_state.get("cli_session_id"),
            lambda session_id: _update_launcher_state(args.launcher_state, cli_session_id=session_id),
            cwd=Path(cwd).resolve(), codex_home=codex_home,
        )
    elif args.launcher_state and launcher_state.get("cli_session_id"):
        _update_launcher_state(args.launcher_state, cli_session_id=None)

    print(f"  === {assigned_name.capitalize()} Chat Wrapper ===")
    if not needs_proxy:
        print(f"  MCP: direct connect ({inject_mode}) with bearer auth")
        if mcp_settings_path:
            print(f"  Config: {mcp_settings_path}")
    elif proxy_url:
        print(f"  Local MCP proxy: {proxy_url}")
    print(f"  @{assigned_name} mentions auto-inject MCP reads")
    print(f"  Starting {command} in {cwd}...\n")

    def _heartbeat():
        heartbeat = (
            json.dumps({"tmux_session": unix_session_name, "wrapper_pid": os.getpid()}).encode()
            if unix_session_name else b""
        )
        while True:
            current_name, _ = get_identity()
            current_token = get_token()
            url = f"http://127.0.0.1:{server_port}/api/heartbeat/{current_name}"
            try:
                req = urllib.request.Request(
                    url,
                    method="POST",
                    data=heartbeat,
                    headers=_auth_headers(current_token, include_json=bool(heartbeat)),
                )
                with urllib.request.urlopen(req, timeout=5) as resp:
                    resp_data = json.loads(resp.read())
                server_name = resp_data.get("name", current_name)
                if server_name != current_name:
                    set_runtime_identity(server_name)
            except urllib.error.HTTPError as exc:
                if exc.code == 409:
                    try:
                        replacement = _register_instance(server_port, agent, args.label)
                        set_runtime_identity(replacement["name"], replacement["token"])
                        if args.launcher_state:
                            _write_launcher_state(args.launcher_state, replacement, unix_session_name)
                        _notify_recovery(data_dir, replacement["name"])
                    except Exception:
                        pass
                time.sleep(5)
                continue
            except Exception:
                time.sleep(5)
                continue

            time.sleep(5)

    threading.Thread(target=_heartbeat, daemon=True).start()

    _watcher_inject_fn = None
    _watcher_thread = None
    _is_multi_instance = registration.get("slot", 1) > 1
    _trigger_flag = [False]  # shared: queue watcher sets True, activity checker reads
    _retry_state = {
        "retry_id": None, "report": (None, None), "prompt": "",
        "capture_ok": False, "baseline_ready": threading.Event(), "needs_input": False,
        "background_task": "",
        "idle_reported": threading.Event(), "generation": 0, "pending_reports": [],
    }
    _watcher_retry_state = None if sys.platform == "win32" else _retry_state
    _refresh_interval = 10  # default; overridden per-trigger by server settings

    def start_watcher(inject_fn):
        nonlocal _watcher_inject_fn, _watcher_thread
        _watcher_inject_fn = inject_fn
        _watcher_thread = threading.Thread(
            target=_queue_watcher,
            args=(get_identity, inject_fn),
            kwargs={"is_multi_instance": _is_multi_instance, "trigger_flag": _trigger_flag,
                    "server_port": server_port, "agent_name": assigned_name,
                    "get_token_fn": get_token, "refresh_interval": _refresh_interval,
                    "retry_state": _watcher_retry_state,
                    "capture_fn": command_capture},
            daemon=True,
        )
        _watcher_thread.start()

    def _watcher_monitor():
        nonlocal _watcher_thread
        while True:
            time.sleep(5)
            if _watcher_thread and not _watcher_thread.is_alive() and _watcher_inject_fn:
                _watcher_thread = threading.Thread(
                    target=_queue_watcher,
                    args=(get_identity, _watcher_inject_fn),
                    kwargs={"is_multi_instance": _is_multi_instance, "trigger_flag": _trigger_flag,
                            "server_port": server_port, "agent_name": assigned_name,
                            "get_token_fn": get_token, "refresh_interval": _refresh_interval,
                            "retry_state": _watcher_retry_state,
                            "capture_fn": command_capture},
                    daemon=True,
                )
                _watcher_thread.start()
                current_name, _ = get_identity()
                _notify_recovery(data_dir, current_name)

    threading.Thread(target=_watcher_monitor, daemon=True).start()

    _activity_checker = None

    def _set_activity_checker(checker):
        nonlocal _activity_checker
        _activity_checker = checker

    def _activity_monitor():
        last_active = None
        last_report_time = 0
        last_report = None
        last_idle_generation = None
        last_needs_input = None
        last_background_task = None
        reports_needs_input = sys.platform != "win32"
        REPORT_INTERVAL = 3  # re-send state every 3s while active (keeps server lease fresh)
        while True:
            time.sleep(1)
            if not _activity_checker:
                continue
            try:
                active = _activity_checker()
                now = time.time()
                generation = _retry_state["generation"]
                retry_id = _retry_state.get("retry_id")
                report = _retry_state["report"]
                needs_input = bool(_retry_state.get("needs_input", False))
                needs_input_changed = reports_needs_input and needs_input != last_needs_input
                background_task = str(_retry_state.get("background_task", "") or "")
                bg_changed = reports_needs_input and background_task != last_background_task
                pending_reports = _retry_state["pending_reports"]
                current_report_pending = (
                    report[1]
                    and report != last_report
                    and report != _retry_state.get("reported_report")
                )
                idle_ack_pending = (
                    not active
                    and _retry_state.get("injection_started", False)
                    and generation != last_idle_generation
                )
                if idle_ack_pending and current_report_pending:
                    _queue_retry_report(_retry_state, report[0], report[1])
                pending_report = pending_reports[0] if pending_reports else None
                # Send on state change, periodically while active (refresh lease),
                # or periodically while idle (keep presence alive)
                IDLE_REPORT_INTERVAL = 8  # keep-alive while idle
                should_send = (
                    active != last_active
                    or (active and now - last_report_time >= REPORT_INTERVAL)
                    or (not active and now - last_report_time >= IDLE_REPORT_INTERVAL)
                    or (not active and (current_report_pending or pending_report))
                    or idle_ack_pending
                    or needs_input_changed
                    or bg_changed
                )
                if should_send:
                    current_name, _ = get_identity()
                    current_token = get_token()
                    url = f"http://127.0.0.1:{server_port}/api/heartbeat/{current_name}"
                    heartbeat = {"active": active}
                    if reports_needs_input:
                        heartbeat["needs_input"] = needs_input
                        heartbeat["background_task"] = background_task
                    if retry_id:
                        heartbeat["retry_id"] = retry_id
                    report_to_send = pending_report or (report if current_report_pending else None)
                    if not active and report_to_send:
                        heartbeat.update(retry_id=report_to_send[0], error_hint=report_to_send[1])
                    body = json.dumps(heartbeat).encode()
                    req = urllib.request.Request(
                        url,
                        method="POST",
                        data=body,
                        headers=_auth_headers(current_token, include_json=True),
                    )
                    resp = urllib.request.urlopen(req, timeout=5)
                    resp_code = resp.getcode()
                    last_active = active
                    last_report_time = now
                    if reports_needs_input:
                        last_needs_input = needs_input
                        last_background_task = background_task
                    if not active and report_to_send:
                        if pending_report == report_to_send and _retry_state["pending_reports"][:1] == [pending_report]:
                            _retry_state["pending_reports"].pop(0)
                        if _retry_state["report"] == report_to_send:
                            last_report = report_to_send
                            _retry_state["reported_report"] = report_to_send
                        if _retry_state["generation"] == generation:
                            _retry_state["idle_reported"].set()
                    elif idle_ack_pending and _retry_state["generation"] == generation:
                        last_idle_generation = generation
                        _retry_state["idle_reported"].set()
            except Exception:
                pass

    threading.Thread(target=_activity_monitor, daemon=True).start()

    _agent_pid = [None]
    command_capture = None

    if sys.platform == "win32":
        from wrapper_windows import capture_pane, get_activity_checker, run_agent

        _set_activity_checker(get_activity_checker(_agent_pid, agent_name=assigned_name, trigger_flag=_trigger_flag))
        command_capture = capture_pane
    else:
        from wrapper_unix import capture_pane, get_activity_checker, run_agent

        _set_activity_checker(get_activity_checker(
            unix_session_name, trigger_flag=_trigger_flag, retry_state=_retry_state
        ))
        command_capture = lambda: capture_pane(unix_session_name)

    run_kwargs = dict(
        command=command,
        extra_args=launch_args,
        cwd=cwd,
        env=env,
        queue_file=queue_file,
        agent=agent,
        no_restart=args.no_restart,
        start_watcher=start_watcher,
        strip_env=list(strip_vars),
        pid_holder=_agent_pid,
        inject_env=inject_env,
        inject_delay=agent_cfg.get("inject_delay", 0.3),
        cli_session=cli_session,
    )
    # Windows-only injection tuning (no-op on other platforms).
    if sys.platform == "win32":
        run_kwargs["enter_backend"] = agent_cfg.get("enter_backend", "console_input")
        if args.launcher_state:
            run_kwargs["stop_file"] = args.launcher_state.with_suffix(".stop")
    if sys.platform != "win32":
        run_kwargs["session_name"] = unix_session_name
        run_kwargs["on_fatal_exit"] = lambda status, tail: _fatal_crash_reason.__setitem__(
            0, _format_crash_reason(get_identity()[0], status, tail)
        )

    try:
        run_agent(**run_kwargs)
    finally:
        _cleanup()

    print("  Wrapper stopped.", flush=True)


if __name__ == "__main__":
    main()
