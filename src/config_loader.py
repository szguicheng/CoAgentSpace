"""Shared config loader — merges config.toml + config.local.toml.

Used by run.py, wrapper.py, and wrapper_api.py so the server and all
wrappers see the same agent definitions.

Per-invocation overrides: the following environment variables, if set,
override values from config.toml. This lets dotfiles/launcher layers run
isolated instances per project without editing the repo's config file.

  COAGENTSPACE_DATA_DIR        → server.data_dir
  COAGENTSPACE_PORT            → server.port           (int)
  COAGENTSPACE_MCP_HTTP_PORT   → mcp.http_port         (int)
  COAGENTSPACE_MCP_SSE_PORT    → mcp.sse_port          (int)
  COAGENTSPACE_UPLOAD_DIR      → images.upload_dir

Relative paths in env var overrides resolve against the current working
directory (where the user invoked the command from), not CoAgentSpace's
install directory.
"""

import os
import re
import sys
import tomllib
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent


# Mapping: env var name → (config section, key, is_int)
_ENV_OVERRIDES = [
    ("COAGENTSPACE_DATA_DIR",      "server", "data_dir",   False),
    ("COAGENTSPACE_PORT",          "server", "port",       True),
    ("COAGENTSPACE_MCP_HTTP_PORT", "mcp",    "http_port",  True),
    ("COAGENTSPACE_MCP_SSE_PORT",  "mcp",    "sse_port",   True),
    ("COAGENTSPACE_UPLOAD_DIR",    "images", "upload_dir", False),
]

# Mapping: CLI flag → env var (for apply_cli_overrides)
CLI_OVERRIDE_FLAGS = [
    ("--data-dir",      "COAGENTSPACE_DATA_DIR"),
    ("--port",          "COAGENTSPACE_PORT"),
    ("--mcp-http-port", "COAGENTSPACE_MCP_HTTP_PORT"),
    ("--mcp-sse-port",  "COAGENTSPACE_MCP_SSE_PORT"),
    ("--upload-dir",    "COAGENTSPACE_UPLOAD_DIR"),
]


def get_env_override(suffix: str) -> str | None:
    return os.environ.get(f"COAGENTSPACE_{suffix}")


def tmux_room_prefix(port: int, session_prefix: str | None = None) -> str:
    if session_prefix:
        safe_prefix = re.sub(r"[^A-Za-z0-9_-]+", "-", session_prefix).strip("-")
        return f"coagentspace-{safe_prefix}-"
    return "coagentspace-" if port == 8300 else f"coagentspace-{port}-"


def agent_tmux_names(prefix: str, instance: dict) -> set[str]:
    base, slot = instance["base"], instance["slot"]
    names = {instance["name"], f"{base}-{slot}"}
    if slot == 1:
        names.add(base)  # Slot 1's terminal can predate its rename to base-1.
    return {prefix + name for name in names}


def apply_cli_overrides(argv: list[str] | None = None) -> None:
    """Scan argv for --data-dir/--port/etc and set matching env vars in-place.

    Called by run.py, wrapper.py, and wrapper_api.py BEFORE load_config() so
    all entry points respect the same overrides when launched with the same
    flags. No effect if a flag isn't present. Supports both `--flag value`
    and `--flag=value` forms.

    Arguments after a literal `--` are treated as pass-through (e.g. for the
    agent CLI in wrapper.py) and are NOT scanned — `python wrapper.py claude
    -- --port 9999` sets `--port 9999` on the agent, not on CoAgentSpace.
    """
    if argv is None:
        argv = sys.argv

    # Truncate at pass-through separator so agent CLI args don't leak in.
    try:
        end = argv.index("--")
        scan = argv[:end]
    except ValueError:
        scan = argv

    for flag, env in CLI_OVERRIDE_FLAGS:
        # Iterate in order; first match wins (ignore later duplicates).
        for i, arg in enumerate(scan):
            if arg == flag and i + 1 < len(scan):
                os.environ[env] = scan[i + 1]
                break
            if arg.startswith(flag + "="):
                os.environ[env] = arg.split("=", 1)[1]
                break


def _apply_env_overrides(config: dict) -> None:
    """Apply COAGENTSPACE_* env vars to the config dict in-place."""
    for env_var, section, key, is_int in _ENV_OVERRIDES:
        raw = get_env_override(env_var.removeprefix("COAGENTSPACE_"))
        if raw is None or raw == "":
            continue
        if is_int:
            try:
                value = int(raw)
            except ValueError:
                print(f"  Warning: {env_var}={raw!r} is not a valid integer, ignoring")
                continue
        else:
            # Path values: resolve relative paths against current working dir,
            # not against CoAgentSpace's install directory.
            p = Path(raw)
            if not p.is_absolute():
                p = (Path.cwd() / p).resolve()
            value = str(p)
        config.setdefault(section, {})[key] = value


def load_config(root: Path | None = None) -> dict:
    """Load config.toml and merge config.local.toml if it exists.

    config.local.toml is gitignored and intended for user-specific agents
    (e.g. local LLM endpoints) that shouldn't be committed.
    Local [agents] entries cannot replace built-ins. The [launch] section
    allows an explicit local opt-in to Claude's bypass permission mode.

    COAGENTSPACE_* environment variables override values from config.toml
    (see module docstring for the list).
    """
    root = root or ROOT
    config_path = root / "config.toml"

    with open(config_path, "rb") as f:
        config = tomllib.load(f)

    local_path = root / "config.local.toml"
    if local_path.exists():
        with open(local_path, "rb") as f:
            local = tomllib.load(f)

        # Merge [agents] section — local agents are added ONLY if they don't already exist.
        # This protects the "holy trinity" (claude, codex, gemini) from being overridden.
        local_agents = local.get("agents", {})
        config_agents = config.setdefault("agents", {})
        for name, agent_cfg in local_agents.items():
            if name not in config_agents:
                config_agents[name] = agent_cfg
            else:
                print(f"  Warning: Ignoring local agent '{name}' (already defined in config.toml)")

        if "claude" in config_agents and local.get("launch", {}).get("claude_bypass_permissions") is True:
            config_agents["claude"]["bypass_permissions"] = True

    _apply_env_overrides(config)

    return config
