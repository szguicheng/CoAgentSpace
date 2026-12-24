"""Read local skill metadata and MCP names without launching providers or tools."""

import json
import os
from pathlib import Path
import re
import tomllib

import yaml


def _mapping(value):
    return value if isinstance(value, dict) else {}


def _config(path):
    try:
        if path.is_file():
            parse = tomllib.loads if path.suffix == ".toml" else json.loads
            return _mapping(parse(path.read_text("utf-8")))
    except (OSError, ValueError, RecursionError):
        pass
    return {}


def _skill(path):
    try:
        if path.is_file():
            with path.open("r", encoding="utf-8-sig") as file:
                header = file.read(16384)
            match = re.match(r"^---[ \t]*\n(.*?)^---[ \t]*$", header, re.M | re.S)
            if match:
                return _mapping(yaml.load(match[1], Loader=yaml.BaseLoader))
    except (OSError, ValueError, yaml.YAMLError, RecursionError):
        pass
    return {}


def _workspace_dirs(cwd):
    dirs = []
    for directory in (cwd, *cwd.parents):
        dirs.append(directory)
        if (directory / ".git").exists() or (directory / ".jj").exists():
            return dirs[::-1]
    return [cwd]


def agent_capabilities(base: str, cwd: Path) -> list[dict]:
    if base not in {"codex", "claude", "antigravity"}:
        return []
    home = Path.home()
    cwd = cwd.resolve()
    workspace = _workspace_dirs(cwd)
    roots = []
    servers = {"coagentspace": {}}
    disabled_paths = set()
    overrides = {}

    def add_servers(data):
        servers.update(_mapping(data.get("mcpServers")))

    def plugin(directory, prefix):
        roots.append((directory / "skills", prefix))
        data = _config(directory / ".mcp.json") or _config(directory / "mcp.json")
        servers.update(_mapping(data.get("mcpServers", data)))

    if base == "codex":
        codex = Path(os.getenv("CODEX_HOME") or home / ".codex").expanduser()
        plugins = {}
        for directory in [codex, *(p / ".codex" for p in workspace)]:
            data = _config(directory / "config.toml")
            servers.update(_mapping(data.get("mcp_servers")))
            plugins.update(_mapping(data.get("plugins")))
            entries = _mapping(data.get("skills")).get("config")
            for entry in entries if isinstance(entries, list) else []:
                if isinstance(entry, dict) and entry.get("enabled") is False and isinstance(entry.get("path"), str):
                    disabled_paths.add(Path(entry["path"]).expanduser())
        cache = codex / "plugins/cache"
        for folder in cache.glob("*/*"):
            key = f"{folder.name}@{folder.parent.name}"
            installed = (folder / ".codex-remote-plugin-install.json").is_file()
            if not _mapping(plugins.get(key)).get("enabled", installed):
                continue
            version = folder / "latest"
            if not version.is_dir():
                version = max((p for p in folder.glob("*") if p.is_dir()),
                              key=lambda p: p.stat().st_mtime, default=None)
            if version:
                plugin(version, folder.name + ":")
        roots.extend([(Path("/etc/codex/skills"), ""), (codex / "skills/.system", ""),
                      (codex / "skills", ""), (home / ".agents/skills", "")])
        for p in workspace:
            roots.extend([(p / ".codex/skills", ""), (p / ".agents/skills", "")])
    elif base == "claude":
        claude = Path(os.getenv("CLAUDE_CONFIG_DIR") or home / ".claude").expanduser()
        data = _config(claude / ".claude.json" if os.getenv("CLAUDE_CONFIG_DIR") else home / ".claude.json")
        add_servers(data)
        projects = _mapping(data.get("projects"))
        project = _mapping(projects.get(str(cwd), projects.get(str(workspace[0]))))
        add_servers(project)
        enabled = {}
        disabled = set()
        settings = [claude / "settings.json"]
        for p in workspace:
            settings.extend([p / ".claude/settings.json", p / ".claude/settings.local.json"])
        for data in [project, *map(_config, settings)]:
            enabled.update(_mapping(data.get("enabledPlugins")))
            overrides.update(_mapping(data.get("skillOverrides")))
            for key in ("disabledMcpServers", "disabledMcpjsonServers"):
                if isinstance(data.get(key), list):
                    disabled.update(x for x in data[key] if isinstance(x, str))
        installed = _config(claude / "plugins/installed_plugins.json")
        for key, entries in _mapping(installed.get("plugins")).items():
            if not isinstance(entries, list):
                continue
            for entry in entries:
                if not isinstance(entry, dict) or entry.get("projectPath") not in (None, str(cwd), str(workspace[0])):
                    continue
                if isinstance(entry.get("installPath"), str):
                    folder = Path(entry["installPath"])
                    manifest = _config(folder / ".claude-plugin/plugin.json")
                    if enabled.get(key, manifest.get("defaultEnabled")) is True:
                        plugin(folder, key.split("@")[0] + ":")
                        add_servers(manifest)
        roots.append((claude / "skills", ""))
        for p in workspace:
            roots.append((p / ".claude/skills", ""))
            add_servers(_config(p / ".mcp.json"))
        for name in disabled:
            servers.pop(name, None)
    else:
        gemini = home / ".gemini"
        roots.extend([(home / ".agents/skills", ""), (gemini / "skills", ""),
                      (gemini / "antigravity-cli/skills", "")])
        settings = _mapping(_config(gemini / "config/config.json").get("plugins"))
        for directory in [gemini / "antigravity-cli/builtin", gemini / "config", *(p / ".agents" for p in workspace)]:
            for folder in (directory / "plugins").glob("*"):
                manifest = _config(folder / "plugin.json")
                if not _mapping(settings.get(folder.name)).get("enabled", not manifest.get("disabled")):
                    continue
                roots.append((folder / "skills", ""))
                add_servers(_config(folder / "mcp_config.json"))
            roots.append((directory / "skills", ""))
            add_servers(_config(directory / "mcp_config.json"))

    skills = {}
    for root, prefix in roots:
        for path in root.glob("*/SKILL.md"):
            if path in disabled_paths:
                continue
            meta = _skill(path)
            if not meta or (base != "codex" and str(meta.get("disable-model-invocation")).lower() == "true"):
                continue
            name = meta.get("name", path.parent.name)
            if not isinstance(name, str) or not name:
                continue
            name = prefix + name
            if not re.fullmatch(r"[\w.-][\w.:-]{0,191}", name) or overrides.get(name) in ("off", "user-invocable-only"):
                continue
            desc = meta.get("description")
            skills[name] = " ".join(desc.split())[:240] if isinstance(desc, str) else ""

    result = [{"kind": "Skill", "name": name, "desc": skills[name]} for name in sorted(skills, key=str.lower)]
    for name, server in sorted(servers.items(), key=lambda pair: pair[0].lower()):
        if (isinstance(server, dict) and server.get("enabled") is not False and not server.get("disabled")
                and re.fullmatch(r"[\w.-][\w.:-]{0,127}", name)):
            result.append({"kind": "MCP", "name": name})
    return result
