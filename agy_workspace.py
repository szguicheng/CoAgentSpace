"""Manage Antigravity's generated workspace MCP plugin."""

import json
import shutil
import subprocess
from pathlib import Path
from urllib.parse import urlsplit

from atomic_file import atomic_text_writer


PLUGIN_DIR = Path(".agents/plugins/coagentspace-runtime")
LEGACY_PLUGIN_DIR = Path(".agents/plugins/agentchattr-runtime")
MCP_CONFIG = PLUGIN_DIR / "mcp_config.json"


def prepare_workspace_plugin(project_dir: Path) -> None:
    project_dir = project_dir.resolve()
    _cleanup_plugin(project_dir, LEGACY_PLUGIN_DIR)
    plugin = project_dir / PLUGIN_DIR
    if plugin.resolve() != plugin or (project_dir / MCP_CONFIG).is_symlink():
        raise ValueError(f"Antigravity runtime plugin path crosses a symlink: {plugin}")

    if shutil.which("git"):
        result = subprocess.run(
            ["git", "rev-parse", "--git-path", "info/exclude", "--show-prefix"],
            cwd=project_dir, capture_output=True, text=True,
        )
        if result.returncode == 0:
            exclude_path, prefix = result.stdout.splitlines()
            exclude = project_dir / exclude_path
            pattern = f"{prefix}{PLUGIN_DIR.as_posix()}/"
            exclude.parent.mkdir(parents=True, exist_ok=True)
            with exclude.open("a+", encoding="utf-8") as stream:
                stream.seek(0)
                existing = stream.read()
                if pattern not in existing.splitlines():
                    separator = "\n" if existing and not existing.endswith("\n") else ""
                    stream.write(f"{separator}{pattern}\n")

    with atomic_text_writer(plugin / "plugin.json") as stream:
        json.dump({"name": PLUGIN_DIR.name}, stream)


def cleanup_workspace_plugin(project_dir: Path) -> None:
    project_dir = project_dir.resolve()
    _cleanup_plugin(project_dir, PLUGIN_DIR)
    _cleanup_plugin(project_dir, LEGACY_PLUGIN_DIR)


def _cleanup_plugin(project_dir: Path, plugin_dir: Path) -> None:
    plugin = project_dir / plugin_dir
    if plugin.resolve() != plugin:
        return
    try:
        shutil.rmtree(plugin)
    except FileNotFoundError:
        return
    for parent in (plugin.parent, plugin.parent.parent):
        try:
            parent.rmdir()
        except OSError:
            break


def cleanup_legacy_mcp_config(mcp_http_port: int | None = None) -> None:
    path = Path.home() / ".gemini/config/mcp_config.json"
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return
    servers = data.get("mcpServers") if isinstance(data, dict) else None
    if not isinstance(servers, dict):
        return
    removed = False
    for name in ("agentchattr", "coagentspace"):
        if name not in servers:
            continue
        entry = servers[name]
        if mcp_http_port is not None:
            if not isinstance(entry, dict):
                continue
            url = str(entry.get("url") or entry.get("httpUrl") or entry.get("serverURL")
                      or entry.get("serverUrl") or "")
            try:
                if urlsplit(url).port != mcp_http_port:
                    continue
            except ValueError:
                continue
        del servers[name]
        removed = True
    if not removed:
        return
    with atomic_text_writer(path.resolve()) as stream:
        stream.write(json.dumps(data, indent=2) + "\n")
