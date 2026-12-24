#!/usr/bin/env python3
"""Short-lived JSON bridge between the macOS desktop app and coagent.py."""

from __future__ import annotations

import json
import contextlib
import io
import os
import re
import shutil
import subprocess
import sys
import tomllib
import urllib.error
import urllib.request
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
STATUS_TIMEOUT = 1.5
COMMAND_TIMEOUT = 30
MAX_STATUS_BYTES = 4 * 1024 * 1024
_AGENT_NAME = re.compile(r"[A-Za-z0-9][A-Za-z0-9_-]{0,63}\Z")
_VALID_STATES = {"working", "background", "waiting", "error", "ready", "offline"}
_SESSION_TOKEN = re.compile(r'window\.__SESSION_TOKEN__\s*=\s*("(?:\\.|[^"\\])*")\s*;')


if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

import coagent  # noqa: E402
import agent_quota  # noqa: E402


class BridgeError(Exception):
    pass


def _projects_root() -> Path:
    return Path(coagent.PROJECTS_ROOT).resolve()


def _read_json(path: Path):
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return None


def _trusted_meta(meta_file: Path) -> dict | None:
    projects_root = _projects_root()
    if meta_file.is_symlink() or meta_file.parent.is_symlink():
        return None
    try:
        project_root = meta_file.parent.resolve(strict=True)
        if project_root.parent != projects_root or meta_file.name != "meta.json":
            return None
    except OSError:
        return None

    raw = _read_json(meta_file)
    if not isinstance(raw, dict) or not isinstance(raw.get("project_dir"), str):
        return None
    project_path = Path(raw["project_dir"]).expanduser()
    if not project_path.is_absolute():
        return None
    try:
        project_path = project_path.resolve(strict=True)
        if not project_path.is_dir():
            return None
        project_id, _, session_prefix = coagent._project_id(project_path)
    except (OSError, RuntimeError):
        return None
    if project_id != project_root.name or raw.get("project_id", project_id) != project_id:
        return None
    if raw.get("session_prefix", session_prefix) != session_prefix:
        return None

    expected_data_path = project_root / "data"
    expected_uploads_path = project_root / "uploads"
    if expected_data_path.is_symlink() or expected_uploads_path.is_symlink():
        return None
    expected_data = expected_data_path.resolve()
    expected_uploads = expected_uploads_path.resolve()
    root_raw = raw.get("root", str(project_root))
    data_raw = raw.get("data_dir", str(expected_data))
    uploads_raw = raw.get("upload_dir", str(expected_uploads))
    if not all(isinstance(value, str) for value in (root_raw, data_raw, uploads_raw)):
        return None
    root_value = Path(root_raw).expanduser()
    data_value = Path(data_raw).expanduser()
    uploads_value = Path(uploads_raw).expanduser()
    try:
        if root_value.resolve() != project_root:
            return None
        if data_value.resolve() != expected_data or uploads_value.resolve() != expected_uploads:
            return None
    except OSError:
        return None

    port = raw.get("port")
    http_port = raw.get("mcp_http_port")
    sse_port = raw.get("mcp_sse_port")
    if not _valid_port(port, coagent.WEB_PORT_BASE):
        return None
    if not _valid_port(http_port, coagent.MCP_HTTP_BASE):
        return None
    if not _valid_port(sse_port, coagent.MCP_SSE_BASE):
        return None

    return {
        **raw,
        "project_id": project_id,
        "project_dir": str(project_path),
        "title": _clean_text(raw.get("title"), project_path.name, 120),
        "session_prefix": raw.get("session_prefix") or session_prefix,
        "root": str(project_root),
        "data_dir": str(expected_data),
        "upload_dir": str(expected_uploads),
        "port": port,
        "mcp_http_port": http_port,
        "mcp_sse_port": sse_port,
    }


def _valid_port(value, base: int) -> bool:
    return (
        isinstance(value, int) and not isinstance(value, bool)
        and base <= value < base + coagent.PORT_SLOTS
    )


def _clean_text(value, fallback: str, limit: int) -> str:
    if not isinstance(value, str) or not value.strip():
        return fallback[:limit]
    return " ".join(value.split())[:limit]


def _provider_configs() -> dict[str, dict]:
    try:
        from config_loader import load_config
        with contextlib.redirect_stdout(io.StringIO()):
            config = load_config(ROOT)
    except (OSError, ValueError, tomllib.TOMLDecodeError):
        return {}
    agents = config.get("agents", {})
    if not isinstance(agents, dict):
        return {}
    providers = {}
    for name, values in agents.items():
        if not isinstance(name, str) or not _AGENT_NAME.fullmatch(name) or name in coagent.BUILTIN_COMMANDS or not isinstance(values, dict):
            continue
        command = values.get("command")
        is_api = values.get("type") == "api"
        if is_api:
            key = values.get("api_key_env")
            available = values.get("base_url") and values.get("model") and (not key or os.environ.get(key))
        elif isinstance(command, str) and command.strip():
            available = shutil.which(command) is not None
        else:
            continue
        providers[name] = {
            "name": name,
            "label": _clean_text(values.get("label"), name.capitalize(), 80),
            "command": command,
            "api": is_api,
            "type": "api" if is_api else "cli",
            "available": bool(available),
        }
    return providers


def _provider_rows() -> list[dict]:
    return [
        {
            "name": provider["name"],
            "label": provider["label"],
            "available": provider["available"],
            "type": provider["type"],
        }
        for provider in sorted(_provider_configs().values(), key=lambda item: item["name"])
    ]


def _registry_entries(meta: dict) -> dict[str, dict]:
    entries: dict[str, dict] = {}
    for key, item in coagent._restart_instances(meta).items():
        name = item.get("name", key) if isinstance(item, dict) else ""
        base = item.get("base") if isinstance(item, dict) else ""
        if not isinstance(name, str) or not _AGENT_NAME.fullmatch(name):
            continue
        if not isinstance(base, str) or not _AGENT_NAME.fullmatch(base):
            continue
        slot = item.get("slot", 1)
        if not isinstance(slot, int) or isinstance(slot, bool) or slot < 1:
            continue
        entries[name] = {
            "name": name,
            "base": base,
            "slot": slot,
            "tmux_session": item.get("tmux_session"),
            "label": _clean_text(item.get("label"), base.capitalize(), 80),
        }
    return entries


def _owned_server(meta: dict) -> bool:
    pid = coagent._read_pid(Path(meta["root"]) / "server.pid")
    if not pid or not coagent._pid_alive(pid):
        return False
    try:
        process = subprocess.run(
            ["ps", "-ww", "-p", str(pid), "-o", "command="],
            capture_output=True, text=True, timeout=1, check=False,
        )
    except (OSError, subprocess.TimeoutExpired):
        return False
    # macOS ps joins argv without escaping spaces in paths.
    command = f" {process.stdout.strip()} "
    required = (f"{ROOT / 'src' / 'run.py'} --data-dir {meta['data_dir']}", f"--port {meta['port']}")
    if process.returncode or not all(f" {part} " in command for part in required):
        return False
    return coagent._is_port_open(meta["port"])


def _read_status(meta: dict) -> dict | None:
    class RejectRedirects(urllib.request.HTTPRedirectHandler):
        def redirect_request(self, request, response, code, message, headers, new_url):
            return None

    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), RejectRedirects())
    root_url = f"http://127.0.0.1:{meta['port']}/"
    try:
        with opener.open(urllib.request.Request(root_url), timeout=STATUS_TIMEOUT) as response:
            html = response.read(MAX_STATUS_BYTES + 1)
        if len(html) > MAX_STATUS_BYTES:
            return None
        match = _SESSION_TOKEN.search(html.decode("utf-8"))
        if not match:
            return None
        token = json.loads(match.group(1))
        if not isinstance(token, str) or not token:
            return None

        status_url = f"http://127.0.0.1:{meta['port']}/api/status"
        request = urllib.request.Request(
            status_url,
            headers={"Accept": "application/json", "X-Session-Token": token},
        )
        with opener.open(request, timeout=STATUS_TIMEOUT) as response:
            data = response.read(MAX_STATUS_BYTES + 1)
        if len(data) > MAX_STATUS_BYTES:
            return None
        result = json.loads(data.decode("utf-8"))
        return result if isinstance(result, dict) else None
    except (OSError, ValueError, urllib.error.URLError, TimeoutError):
        return None


def _status_name(info: dict) -> str:
    if not info.get("available"):
        return "offline"
    for key, state in (("error", "error"), ("needs_input", "waiting"), ("busy", "working"), ("background_task", "background")):
        if info.get(key):
            return state
    return "ready"


def _agent_rows(meta: dict, status: dict | None) -> list[dict]:
    entries = _registry_entries(meta)
    if isinstance(status, dict):
        for name, info in status.items():
            if name == "paused" or not isinstance(name, str) or not _AGENT_NAME.fullmatch(name):
                continue
            if not isinstance(info, dict):
                continue
            base = info.get("base")
            if not isinstance(base, str) or not _AGENT_NAME.fullmatch(base):
                base = coagent._parse_instance_selector(name)[0]
            existing = entries.get(name, {})
            quota = {}
            if existing and info.get("available"):
                quota = agent_quota.remaining(existing, coagent._project_tmux_prefix(meta), meta["project_dir"])
            entries[name] = {
                "quota": quota,
                "name": name,
                "base": existing.get("base", base),
                "slot": existing.get("slot", 1),
                "label": _clean_text(info.get("label"), existing.get("label", base.capitalize()), 80),
                "state": _status_name(info),
            }
    rows = []
    for name, info in sorted(entries.items(), key=lambda pair: (pair[1]["base"], pair[1]["slot"], pair[0])):
        state = info.get("state", "offline")
        if state not in _VALID_STATES:
            state = "offline"
        rows.append({
            "name": name,
            "base": info["base"],
            "label": info["label"],
            "state": state,
            **({"quota": info["quota"]} if info.get("quota") else {}),
        })
    return rows


def _project_row(meta: dict) -> dict:
    running = _owned_server(meta)
    status = _read_status(meta) if running else None
    return {
        "id": meta["project_id"],
        "title": meta["title"],
        "path": meta["project_dir"],
        "port": meta["port"],
        "running": running,
        "agents": _agent_rows(meta, status),
    }


def _list_projects() -> list[dict]:
    root = _projects_root()
    if not root.is_dir():
        return []
    rows = []
    for meta_file in sorted(root.glob("*/meta.json")):
        meta = _trusted_meta(meta_file)
        if meta is not None:
            rows.append(_project_row(meta))
    return rows


def _project_dir(value: str) -> Path:
    if not value or "\x00" in value:
        raise BridgeError("Project directory is invalid.")
    path = Path(value).expanduser()
    if not path.is_absolute():
        path = Path.cwd() / path
    try:
        path = path.resolve(strict=True)
    except OSError:
        raise BridgeError("Project directory does not exist.") from None
    if not path.is_dir() or path == Path(path.anchor):
        raise BridgeError("Project directory must be an existing local folder.")
    return path


def _meta_for_path(path: Path) -> dict:
    project_id = coagent._project_id(path)[0]
    existing = _projects_root() / project_id / "meta.json"
    if existing.exists() or existing.is_symlink():
        trusted = _trusted_meta(existing)
        if trusted is None:
            raise BridgeError("Project metadata failed local validation.")
        return trusted
    meta = coagent._load_or_init_meta(path)
    if Path(meta["project_dir"]).resolve() != path:
        raise BridgeError("Project metadata does not match the selected directory.")
    return meta


def _run_coagent(project_dir: Path, args: list[str], action: str, agent: str | None = None) -> None:
    command = [sys.executable, "-I", "-B", str(ROOT / "coagent.py"), "-C", str(project_dir), *args]
    try:
        result = subprocess.run(
            command,
            cwd=str(ROOT),
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            timeout=COMMAND_TIMEOUT,
            check=False,
        )
    except subprocess.TimeoutExpired:
        detail = f" for '{agent}'" if agent else ""
        raise BridgeError(f"CoAgentSpace {action}{detail} timed out.") from None
    except OSError:
        raise BridgeError(f"Could not run CoAgentSpace {action}.") from None
    if result.returncode != 0:
        detail = f" for '{agent}'" if agent else ""
        raise BridgeError(f"CoAgentSpace {action}{detail} failed (exit {result.returncode}).")


def _registered_target(meta: dict, agent: str) -> str:
    if not _AGENT_NAME.fullmatch(agent):
        raise BridgeError("Agent name is invalid.")
    target = coagent._resolve_agent(agent)
    entries = _registry_entries(meta)
    if target in entries:
        chosen = target
    else:
        providers = _provider_configs()
        if target not in providers:
            raise BridgeError("Agent must be a configured provider or an instance registered in this project.")
        slot_one = sorted(
            (row for row in entries.values() if row["base"] == target and row["slot"] == 1),
            key=lambda row: row["name"],
        )
        if not slot_one:
            raise BridgeError(f"No registered instance of '{target}' exists in this project.")
        chosen = slot_one[0]["name"]
    try:
        if coagent._find_instance_state(meta, chosen) is None:
            raise BridgeError(f"No saved launcher instance matches '{chosen}'.")
    except (KeyError, OSError, TypeError, ValueError, RuntimeError):
        raise BridgeError(f"No saved launcher instance matches '{chosen}'.") from None
    return chosen


def _dispatch(argv: list[str]) -> dict:
    if not argv:
        raise BridgeError("Usage: bridge.py list | open|restart-server <dir> | start|restart|stop <dir> <agent>")
    action = argv[0]
    if action == "list":
        if len(argv) != 1:
            raise BridgeError("Usage: bridge.py list")
        return {"projects": _list_projects(), "providers": _provider_rows()}
    if action in {"open", "restart-server"}:
        if len(argv) != 2:
            raise BridgeError(f"Usage: bridge.py {action} <dir>")
        project_dir = _project_dir(argv[1])
        meta = _meta_for_path(project_dir)
        if action == "restart-server":
            if not _owned_server(meta):
                raise BridgeError("Could not verify the running workspace server.")
            _run_coagent(project_dir, ["restart", "server"], action)
        else:
            _run_coagent(project_dir, ["up", "--no-open"], action)
        meta_path = _projects_root() / coagent._project_id(project_dir)[0] / "meta.json"
        meta = _trusted_meta(meta_path)
        if meta is None:
            raise BridgeError("CoAgentSpace did not create trusted project metadata.")
        row = _project_row(meta)
        if action == "restart-server" and not row["running"]:
            raise BridgeError("Workspace server did not restart.")
        return row
    if action in {"start", "restart", "stop"}:
        if len(argv) != 3:
            raise BridgeError(f"Usage: bridge.py {action} <dir> <agent>")
        project_dir = _project_dir(argv[1])
        meta = _meta_for_path(project_dir)
        agent = argv[2]
        if not _AGENT_NAME.fullmatch(agent):
            raise BridgeError("Agent name is invalid.")
        if action == "start":
            provider_name = coagent._resolve_agent(agent)
            provider = _provider_configs().get(provider_name)
            if provider is None:
                raise BridgeError("Start accepts only a configured provider.")
            if not provider["available"]:
                raise BridgeError(f"Provider '{provider_name}' is not configured or unavailable.")
            _run_coagent(project_dir, [provider_name, "-d", "--no-open"], action, provider_name)
        else:
            target = _registered_target(meta, agent)
            _run_coagent(project_dir, [action, target], action, target)
        return {"ok": True}
    raise BridgeError("Unknown bridge action.")


def main(argv: list[str] | None = None) -> int:
    try:
        result = _dispatch(sys.argv[1:] if argv is None else argv)
    except BridgeError as exc:
        print(f"Error: {exc}", file=sys.stderr)
        return 1
    except Exception:
        print("Error: CoAgentSpace desktop request failed.", file=sys.stderr)
        return 1
    print(json.dumps(result, ensure_ascii=False, separators=(",", ":")))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
