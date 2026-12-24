#!/usr/bin/env python3
"""coagent — Multi-project isolated launcher for CoAgentSpace.

Run from any project directory to launch an isolated CoAgentSpace server
(dedicated ports, dedicated data/uploads dir, dedicated browser tab title,
and non-colliding tmux session names) with agents working directly in that
project directory.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import shlex
import signal
import socket
import subprocess
import sys
import time
import uuid
from pathlib import Path

COAGENTSPACE_ROOT = Path(__file__).resolve().parent
SRC_DIR = COAGENTSPACE_ROOT / "src"
if str(SRC_DIR) not in sys.path:
    sys.path.insert(0, str(SRC_DIR))

from cli_session import has_manual_session
from config_loader import tmux_room_prefix
from agy_workspace import cleanup_legacy_mcp_config, cleanup_workspace_plugin

IS_WINDOWS = sys.platform == "win32"
PROJECTS_ROOT = Path(os.environ.get("COAGENT_PROJECTS_ROOT", COAGENTSPACE_ROOT / "data" / "projects"))

WEB_PORT_BASE = 18300
MCP_HTTP_BASE = 18800
MCP_SSE_BASE = 19300
PORT_SLOTS = 500

BUILTIN_COMMANDS = {"up", "open", "status", "ls", "attach", "stop", "restart", "info", "logs", "help", "-h", "--help"}
AGENT_ALIASES = {
    "agy": "antigravity",
}


def _venv_python() -> Path:
    if os.environ.get("COAGENT_DESKTOP_PYTHON"):
        return Path(os.environ["COAGENT_DESKTOP_PYTHON"])
    venv = COAGENTSPACE_ROOT / ".venv"
    return venv / "Scripts" / "python.exe" if IS_WINDOWS else venv / "bin" / "python"


def _resolve_agent(name: str) -> str:
    return AGENT_ALIASES.get(name, name)


def _instance_states(meta: dict) -> list[tuple[Path, dict]]:
    states = []
    for path in Path(meta["root"]).glob("instance-*.json"):
        try:
            state = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            continue
        if isinstance(state, dict):
            states.append((path, state))
    return states


def _parse_instance_selector(agent: str) -> tuple[str, int]:
    target = _resolve_agent(agent)
    match = re.fullmatch(r"(.+)-(\d+)", target)
    return (match.group(1), int(match.group(2))) if match else (target, 1)


def _find_instance_state(meta: dict, agent: str) -> tuple[Path, dict] | None:
    target = _resolve_agent(agent)
    states = _instance_states(meta)
    instances = _restart_instances(meta, states)
    exact_live = []
    for path, state in states:
        instance = instances.get(target)
        if instance and instance.get("identity_id") == state.get("identity_id"):
            live_state = dict(state)
            live_state.update({
                "name": target,
                "base": instance["base"],
                "slot": instance["slot"],
                "identity_id": instance["identity_id"],
            })
            if instance.get("tmux_session"):
                live_state["tmux_session"] = instance["tmux_session"]
            if instance.get("wrapper_pid"):
                live_state["pid"] = instance["wrapper_pid"]
            exact_live.append((path, live_state))
    if len(exact_live) == 1:
        return exact_live[0]
    if len(exact_live) > 1:
        raise RuntimeError(f"More than one live instance matches '{target}'.")

    base, slot = _parse_instance_selector(target)
    by_identity = {
        instance.get("identity_id"): (name, instance)
        for name, instance in instances.items()
        if instance.get("identity_id")
    }
    live = []
    for path, state in states:
        current = by_identity.get(state.get("identity_id"))
        if current and current[1].get("base") == base and current[1].get("slot") == slot:
            live_state = dict(state)
            live_state.update({
                "name": current[0],
                "base": current[1]["base"],
                "slot": current[1]["slot"],
                "identity_id": state["identity_id"],
            })
            if current[1].get("tmux_session"):
                live_state["tmux_session"] = current[1]["tmux_session"]
            if current[1].get("wrapper_pid"):
                live_state["pid"] = current[1]["wrapper_pid"]
            live.append((path, live_state))
    if len(live) == 1:
        return live[0]
    if len(live) > 1:
        raise RuntimeError(f"More than one live instance matches '{target}'.")

    matches = [
        (path, state) for path, state in states
        if state.get("name") == target
        or (state.get("base") == base and int(state.get("slot", 0)) == slot)
    ]
    if matches:
        return max(matches, key=lambda match: match[0].stat().st_mtime_ns)
    return None


def _stored_agent_args(state: dict) -> list[str]:
    args = []
    if state.get("detach"):
        args.append("-d")
    if state.get("label"):
        args.extend(["--label", state["label"]])
    if state.get("no_restart"):
        args.append("--no-restart")
    if state.get("args"):
        args.extend(["--", *state["args"]])
    return args


def _write_instance_state(path: Path, state: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_suffix(".tmp")
    fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        json.dump(state, f, ensure_ascii=False, indent=2)
        f.write("\n")
    if not IS_WINDOWS:
        os.chmod(temporary, 0o600)
    temporary.replace(path)


def _read_registry(meta: dict) -> dict:
    try:
        data = json.loads((Path(meta["data_dir"]) / "registry.json").read_text("utf-8"))
    except (OSError, json.JSONDecodeError):
        return {}
    return data if isinstance(data, dict) else {}


def _registry_instances(meta: dict) -> dict:
    return _read_registry(meta).get("instances", {})


def _restart_instances(meta: dict, states=None) -> dict:
    """After server restart, untouched wrappers are reclaimable until they reconnect."""
    data = _read_registry(meta)
    instances = data.get("instances", {})
    pending = data.get("reclaimable")
    if not isinstance(instances, dict):
        return {}
    if not pending or not isinstance(pending, dict):
        return instances
    if states is None:
        states = _instance_states(meta)
    for name, item in pending.items():
        if not isinstance(item, dict) or not item.get("identity_id") or name in instances:
            continue
        if any(i.get("base") == item.get("base") and i.get("slot") == item.get("slot")
               for i in instances.values() if isinstance(i, dict)):
            continue
        if any(all(state.get(k) == item.get(k) for k in ("identity_id", "base", "slot"))
               for _, state in states):
            instances[name] = item
    return instances


def _instance_registered(meta: dict, identity_id: str) -> bool:
    return any(
        instance.get("identity_id") == identity_id
        for instance in _registry_instances(meta).values()
    )


def _is_default_instance_name(name: str, base: str, slot: int) -> bool:
    if slot == 1:
        return name in (base, f"{base}-1")
    return name == f"{base}-{slot}"


def _wrapper_command(
    meta: dict, agent: str, state_path: Path, passthrough: list[str],
    label: str | None = None, no_restart: bool = False, restart_state: dict | None = None,
) -> list[str]:
    wrapper = "wrapper.py"
    if not IS_WINDOWS:
        from config_loader import load_config
        if load_config(COAGENTSPACE_ROOT).get("agents", {}).get(agent, {}).get("type") == "api":
            wrapper = "wrapper_api.py"
    cmd = [
        str(_venv_python()), str(SRC_DIR / wrapper), agent,
        "--cwd", meta["project_dir"],
        "--data-dir", meta["data_dir"],
        "--upload-dir", meta["upload_dir"],
        "--port", str(meta["port"]),
        "--mcp-http-port", str(meta["mcp_http_port"]),
        "--mcp-sse-port", str(meta["mcp_sse_port"]),
        "--session-prefix", meta["session_prefix"],
        "--launcher-state", str(state_path),
    ]
    if restart_state:
        slot = int(restart_state["slot"])
        cmd.extend(["--restart-slot", str(slot)])
        if not _is_default_instance_name(restart_state.get("name", ""), agent, slot):
            cmd.extend(["--restart-name", restart_state["name"]])
        session_name = restart_state.get("tmux_session")
        if not IS_WINDOWS and session_name and session_name.startswith(_project_tmux_prefix(meta)):
            cmd.extend(["--tmux-session-name", session_name])
    if label:
        cmd.extend(["--label", label])
    if no_restart:
        cmd.append("--no-restart")
    if passthrough:
        cmd.append("--")
        cmd.extend(passthrough)
    return cmd


def _legacy_instance_state(meta: dict, agent: str) -> dict | None:
    if IS_WINDOWS:
        return None
    target = _resolve_agent(agent)
    base, slot = _parse_instance_selector(target)
    instances = _registry_instances(meta)
    identity = next((
        (name, value) for name, value in instances.items()
        if value.get("base") == base and value.get("slot") == slot
    ), None)

    prefix = _project_tmux_prefix(meta)
    candidates = []
    if target not in (base, f"{base}-{slot}", f"{base}-1"):
        candidates.append(target)
    candidates.append(base if slot == 1 else f"{base}-{slot}")
    if slot == 1:
        candidates.append(f"{base}-1")
    sessions = set(_list_tmux_sessions())
    family_sessions = [
        session.removeprefix(prefix) for session in sessions
        if session.startswith(prefix + base + "-") or session == prefix + base
    ]
    registered_session = identity[1].get("tmux_session") if identity else None
    if isinstance(registered_session, str) and registered_session.startswith(prefix):
        session = registered_session
    else:
        session = next((
            prefix + name for name in candidates
            if prefix + name in sessions
        ), None)
    if not session and not identity:
        return None

    name, registered = identity if identity else (target, {})
    pid_files = list(Path(meta["root"]).glob(f"wrapper-{base}-*.pid"))
    live_pids = sorted(set(
        [pid for path in pid_files
         if (pid := _read_pid(path)) and _pid_alive(pid)
         and _pid_matches_wrapper(pid, base, meta)]
        + _live_wrapper_pids(base, meta)
    ))
    family_count = max(
        sum(value.get("base") == base for value in instances.values()),
        len(family_sessions),
    )
    pid = registered.get("wrapper_pid")
    if not isinstance(pid, int) or not _pid_matches_wrapper(pid, base, meta):
        pid = live_pids[0] if len(live_pids) == 1 and family_count == 1 else None
    if pid and not _pid_matches_wrapper(pid, base, meta):
        pid = None
    launch_options = _legacy_launch_options(pid, base, meta) if pid else {
        "args": [], "label": None, "no_restart": False,
    }
    detached = bool(pid and any(_read_pid(path) == pid for path in pid_files))
    return {
        "base": base,
        "slot": slot,
        "name": name,
        "identity_id": registered.get("identity_id"),
        "tmux_session": session,
        "pid": pid,
        "legacy_pids": live_pids,
        "args": launch_options["args"],
        "detach": detached,
        "label": registered.get("label") or launch_options["label"],
        "no_restart": launch_options["no_restart"],
    }


def _stop_single_agent(meta: dict, agent: str, state: dict | None = None,
                       state_path: Path | None = None) -> None:
    """Stop one exact launcher instance and wait for its registry cleanup."""
    selected = state
    if selected is None:
        found = _find_instance_state(meta, agent)
        if found:
            state_path, selected = found
        else:
            selected = _legacy_instance_state(meta, agent)
    if not selected:
        raise RuntimeError(f"No running or saved instance matches '{agent}'.")

    session = None if IS_WINDOWS else selected.get("tmux_session")
    pid = selected.get("pid")
    legacy_pids = selected.get("legacy_pids", [])
    if pid and not _pid_matches_wrapper(pid, selected.get("base", _resolve_agent(agent)), meta, state_path):
        pid = None
    process_running = bool(pid and _pid_alive(pid))
    session_running = bool(session and session in _list_tmux_sessions())
    check_registry = bool(
        selected.get("identity_id") and (process_running or session_running) and _server_running(meta)
    )
    if process_running:
        if IS_WINDOWS:
            _request_windows_agent_stop(meta, pid)
        else:
            try:
                os.kill(pid, signal.SIGTERM)
                print(f"  Stopping {selected.get('name', agent)} wrapper PID {pid}")
            except OSError:
                pass
    elif session_running:
        subprocess.run(["tmux", "kill-session", "-t", "=" + session], capture_output=True)
        print(f"  Killed tmux session: {session}")

    def stopped():
        return (
            (not pid or not _pid_alive(pid))
            and (pid is not None or not legacy_pids
                 or len([candidate for candidate in legacy_pids if _pid_alive(candidate)]) < len(legacy_pids))
            and (not check_registry or not _instance_registered(meta, selected["identity_id"]))
            and (not session or session not in _list_tmux_sessions())
        )

    deadline = time.monotonic() + 12
    while not stopped() and time.monotonic() < deadline:
        time.sleep(0.15)
    if not stopped() and session and session in _list_tmux_sessions():
        subprocess.run(["tmux", "kill-session", "-t", "=" + session], capture_output=True)
    deadline = time.monotonic() + 8
    while not stopped() and time.monotonic() < deadline:
        time.sleep(0.15)
    if not stopped():
        raise RuntimeError(f"'{selected.get('name', agent)}' did not exit and deregister cleanly.")

    if pid:
        Path(meta["root"], f"wrapper-{selected['base']}-{pid}.pid").unlink(missing_ok=True)
    if selected.get("base") == "antigravity":
        cleanup_workspace_plugin(Path(meta["project_dir"]))
        cleanup_legacy_mcp_config(meta.get("mcp_http_port"))


def _slugify(name: str) -> str:
    slug = re.sub(r"[^A-Za-z0-9_-]+", "-", name).strip("-")
    return (slug or "project")[:24]


def _project_id(project_dir: Path) -> tuple[str, str, str]:
    resolved = project_dir.resolve()
    digest = hashlib.sha256(str(resolved).encode("utf-8")).hexdigest()[:8]
    slug = _slugify(resolved.name)
    return f"{slug}-{digest}", slug, f"{slug}-{digest[:4]}"


def _is_port_open(port: int) -> bool:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.settimeout(0.25)
        return s.connect_ex(("127.0.0.1", port)) == 0


def _pid_alive(pid: int) -> bool:
    if pid <= 0:
        return False
    if IS_WINDOWS:
        import _winapi

        try:
            handle = _winapi.OpenProcess(_winapi.SYNCHRONIZE, False, pid)
        except OSError:
            return False
        try:
            return _winapi.WaitForSingleObject(handle, 0) == _winapi.WAIT_TIMEOUT
        finally:
            _winapi.CloseHandle(handle)
    try:
        os.kill(pid, 0)
        return True
    except OSError:
        return False


def _process_argv(pid: int) -> list[str]:
    result = subprocess.run(
        ["ps", "-p", str(pid), "-o", "command="],
        capture_output=True,
        text=True,
    )
    if result.returncode != 0 or not result.stdout.strip():
        return []
    try:
        return shlex.split(result.stdout.strip())
    except ValueError:
        return []


def _command_matches_wrapper(args: list[str], agent: str, meta: dict) -> bool:
    wrapper_index = next(
        (i for i, part in enumerate(args) if Path(part).name in ("wrapper.py", "wrapper_api.py")),
        None,
    )
    if wrapper_index is None or args[wrapper_index + 1:wrapper_index + 2] != [agent]:
        return False
    wrapper_args = args[wrapper_index + 2:]
    return any(
        (arg == "--data-dir" and i + 1 < len(wrapper_args)
         and wrapper_args[i + 1] == meta["data_dir"])
        or arg == f"--data-dir={meta['data_dir']}"
        for i, arg in enumerate(wrapper_args)
    )


def _live_wrapper_pids(agent: str, meta: dict) -> list[int]:
    result = subprocess.run(
        ["ps", "-axo", "pid=,command="],
        capture_output=True,
        text=True,
    )
    pids = []
    for line in result.stdout.splitlines():
        parts = line.strip().split(None, 1)
        if len(parts) != 2:
            continue
        try:
            pid = int(parts[0])
            args = shlex.split(parts[1])
        except ValueError:
            continue
        if _command_matches_wrapper(args, agent, meta):
            pids.append(pid)
    return pids


def _pid_matches_wrapper(pid: int, agent: str, meta: dict, state_path: Path | None = None) -> bool:
    if IS_WINDOWS:
        return _windows_process_matches(pid, [
            str(SRC_DIR / "wrapper.py"), agent, "--cwd", meta["project_dir"],
            "--data-dir", meta["data_dir"],
        ])
    args = _process_argv(pid)
    if not _command_matches_wrapper(args, agent, meta):
        return False
    # After a reboot another wrapper for the same provider can reuse this PID.
    if state_path is not None and "--launcher-state" in args:
        index = args.index("--launcher-state") + 1
        return args[index:index + 1] == [str(state_path)]
    return True


def _windows_process_matches(pid: int, arguments: list[str]) -> bool:
    if not _pid_alive(pid):
        return False
    result = subprocess.run(
        ["powershell.exe", "-NoProfile", "-NonInteractive", "-Command",
         "$ErrorActionPreference = 'Stop'; [Console]::OutputEncoding = [Text.Encoding]::UTF8; "
         f'$line = (Get-CimInstance Win32_Process -Filter "ProcessId = {pid:d}").CommandLine; '
         "[Console]::Write([string]$line)"],
        capture_output=True, encoding="utf-8", errors="replace",
        creationflags=subprocess.CREATE_NO_WINDOW, timeout=10,
    )
    if result.returncode:
        raise RuntimeError(f"Could not inspect Windows process PID {pid}.")
    command = f" {result.stdout.strip()} "
    return f" {subprocess.list2cmdline(arguments)} " in command


def _request_windows_agent_stop(meta: dict, pid: int) -> None:
    for path, state in _instance_states(meta):
        if state.get("pid") == pid:
            path.with_suffix(".stop").touch()
            return
    raise RuntimeError(f"No launcher state for Windows wrapper PID {pid}.")


def _stop_windows_process(pid: int) -> None:
    result = subprocess.run(
        ["taskkill.exe", "/PID", str(pid), "/T", "/F"], capture_output=True,
        creationflags=subprocess.CREATE_NO_WINDOW, timeout=10,
    )
    if result.returncode and _pid_alive(pid):
        raise RuntimeError(f"Could not stop Windows process tree for PID {pid}.")


def _legacy_launch_options(pid: int, agent: str, meta: dict) -> dict:
    args = _process_argv(pid)
    wrapper_index = next(
        (i for i, part in enumerate(args) if Path(part).name in ("wrapper.py", "wrapper_api.py")),
        None,
    )
    if wrapper_index is None or args[wrapper_index + 1:wrapper_index + 2] != [agent]:
        return {"args": [], "label": None, "no_restart": False}

    label = None
    no_restart = False
    wrapper_args = args[wrapper_index + 2:]
    for index, arg in enumerate(wrapper_args):
        if arg == "--label" and index + 1 < len(wrapper_args):
            label = wrapper_args[index + 1]
        elif arg == "--no-restart":
            no_restart = True
        elif arg == "--":
            return {
                "args": wrapper_args[index + 1:],
                "label": label,
                "no_restart": no_restart,
            }
    return {"args": [], "label": label, "no_restart": no_restart}


def _read_pid(pid_file: Path) -> int | None:
    if not pid_file.exists():
        return None
    try:
        return int(pid_file.read_text(encoding="utf-8").strip())
    except Exception:
        return None


def _load_or_init_meta(project_dir: Path) -> dict:
    resolved = project_dir.resolve()
    pid_str, slug, session_prefix = _project_id(resolved)
    proj_root = PROJECTS_ROOT / pid_str
    meta_file = proj_root / "meta.json"

    if meta_file.exists():
        try:
            meta = json.loads(meta_file.read_text(encoding="utf-8"))
            meta.setdefault("project_dir", str(resolved))
            meta.setdefault("project_id", pid_str)
            meta.setdefault("title", resolved.name)
            meta.setdefault("session_prefix", session_prefix)
            meta.setdefault("root", str(proj_root))
            meta.setdefault("data_dir", str(proj_root / "data"))
            meta.setdefault("upload_dir", str(proj_root / "uploads"))
            return meta
        except Exception:
            pass

    slot = int(pid_str.rsplit("-", 1)[-1], 16) % PORT_SLOTS
    meta = {
        "project_dir": str(resolved),
        "project_id": pid_str,
        "title": resolved.name,
        "session_prefix": session_prefix,
        "root": str(proj_root),
        "data_dir": str(proj_root / "data"),
        "upload_dir": str(proj_root / "uploads"),
        "port": WEB_PORT_BASE + slot,
        "mcp_http_port": MCP_HTTP_BASE + slot,
        "mcp_sse_port": MCP_SSE_BASE + slot,
    }
    return meta


def _save_meta(meta: dict) -> None:
    proj_root = Path(meta["root"])
    proj_root.mkdir(parents=True, exist_ok=True)
    Path(meta["data_dir"]).mkdir(parents=True, exist_ok=True)
    Path(meta["upload_dir"]).mkdir(parents=True, exist_ok=True)
    (proj_root / "meta.json").write_text(json.dumps(meta, indent=2) + "\n", encoding="utf-8")


def _server_running(meta: dict) -> bool:
    pid = _read_pid(Path(meta["root"]) / "server.pid")
    running = bool(pid and _pid_alive(pid) and _is_port_open(meta["port"]))
    if running and IS_WINDOWS:
        return _windows_server_matches(pid, meta)
    return running


def _windows_server_matches(pid: int, meta: dict) -> bool:
    return _windows_process_matches(pid, [
        str(SRC_DIR / "run.py"), "--data-dir", meta["data_dir"],
    ])


def _ensure_free_ports(meta: dict) -> dict:
    """If any target port is occupied by an unrelated process, find the next free slot."""
    if _server_running(meta):
        return meta
    start_slot = (meta["port"] - WEB_PORT_BASE) % PORT_SLOTS
    for offset in range(PORT_SLOTS):
        slot = (start_slot + offset) % PORT_SLOTS
        p_web = WEB_PORT_BASE + slot
        p_http = MCP_HTTP_BASE + slot
        p_sse = MCP_SSE_BASE + slot
        if not (_is_port_open(p_web) or _is_port_open(p_http) or _is_port_open(p_sse)):
            meta["port"] = p_web
            meta["mcp_http_port"] = p_http
            meta["mcp_sse_port"] = p_sse
            return meta
    raise RuntimeError("No free port slot available in 18300-19799 range.")


def _start_server(meta: dict) -> bool:
    """Ensure server is running for this project. Returns True if newly started."""
    if _server_running(meta):
        return False

    python = _venv_python()
    if not python.exists():
        print(f"Error: CoAgentSpace venv not found at {python}", file=sys.stderr)
        sys.exit(1)

    meta = _ensure_free_ports(meta)
    _save_meta(meta)

    proj_root = Path(meta["root"])
    log_file = proj_root / "server.log"
    pid_file = proj_root / "server.pid"

    cmd = [
        str(python),
        str(SRC_DIR / "run.py"),
        "--data-dir", meta["data_dir"],
        "--upload-dir", meta["upload_dir"],
        "--port", str(meta["port"]),
        "--mcp-http-port", str(meta["mcp_http_port"]),
        "--mcp-sse-port", str(meta["mcp_sse_port"]),
        "--title", meta["title"],
        "--session-prefix", meta["session_prefix"],
    ]

    process_options = (
        {"creationflags": subprocess.CREATE_NO_WINDOW} if IS_WINDOWS else {"start_new_session": True}
    )
    with open(log_file, "ab") as lf:
        proc = subprocess.Popen(
            cmd,
            cwd=str(COAGENTSPACE_ROOT),
            env={**os.environ, "COAGENTSPACE_CWD": meta["project_dir"]},
            stdin=subprocess.DEVNULL,
            stdout=lf,
            stderr=subprocess.STDOUT,
            **process_options,
        )

    pid_file.write_text(f"{proc.pid}\n", encoding="utf-8")

    for _ in range(40):
        if proc.poll() is not None:
            print(f"Error: server exited early. Check {log_file}", file=sys.stderr)
            sys.exit(1)
        if _is_port_open(meta["port"]) and _is_port_open(meta["mcp_http_port"]):
            return True
        time.sleep(0.25)

    print(f"Warning: server started (PID {proc.pid}) but port {meta['port']} not ready yet. Check {log_file}")
    return True


def _open_browser(url: str) -> None:
    if IS_WINDOWS:
        os.startfile(url)
    elif sys.platform == "darwin":
        subprocess.run(["open", url], check=False)
    else:
        subprocess.run(["xdg-open", url], check=False)


def _project_tmux_prefix(meta: dict) -> str:
    return tmux_room_prefix(meta["port"], meta.get("session_prefix"))


def _list_tmux_sessions(prefix: str | None = None) -> list[str]:
    res = subprocess.run(
        ["tmux", "list-sessions", "-F", "#{session_name}"],
        capture_output=True,
        text=True,
    )
    if res.returncode != 0:
        return []
    sessions = [line.strip() for line in res.stdout.splitlines() if line.strip()]
    if prefix is not None:
        return [s for s in sessions if s.startswith(prefix)]
    return sessions


def _stop_project(meta: dict) -> None:
    if IS_WINDOWS:
        for _, state in _instance_states(meta):
            pid = state.get("pid")
            if pid and _pid_alive(pid):
                _stop_single_agent(meta, state.get("name") or state["base"], state)
        _stop_server(meta)
        cleanup_workspace_plugin(Path(meta["project_dir"]))
        cleanup_legacy_mcp_config(meta.get("mcp_http_port"))
        return

    proj_root = Path(meta["root"])
    prefix = _project_tmux_prefix(meta)

    # 1. Kill matching tmux sessions
    for sess in _list_tmux_sessions(prefix):
        subprocess.run(["tmux", "kill-session", "-t", "=" + sess], capture_output=True)
        print(f"  Killed tmux session: {sess}")

    # 2. Kill any wrapper processes belonging to this project
    for pid_file in proj_root.glob("wrapper-*.pid"):
        wpid = _read_pid(pid_file)
        if wpid and _pid_alive(wpid):
            try:
                os.kill(wpid, signal.SIGTERM)
                print(f"  Stopped wrapper PID {wpid} ({pid_file.stem})")
            except OSError:
                pass
        pid_file.unlink(missing_ok=True)

    # Also catch foreground wrapper processes matching this project's data_dir
    subprocess.run(
        ["pkill", "-f", f"wrapper\\.py.*{re.escape(meta['data_dir'])}"],
        capture_output=True,
    )

    _stop_server(meta)
    cleanup_workspace_plugin(Path(meta["project_dir"]))
    cleanup_legacy_mcp_config(meta.get("mcp_http_port"))


def _stop_server(meta: dict) -> None:
    """Stop only this project's server process."""
    proj_root = Path(meta["root"])
    pid_file = proj_root / "server.pid"
    spid = _read_pid(pid_file)
    if IS_WINDOWS:
        if spid and _windows_server_matches(spid, meta):
            _stop_windows_process(spid)
            ports = (meta["port"], meta["mcp_http_port"], meta["mcp_sse_port"])
            deadline = time.monotonic() + 5
            while any(_is_port_open(port) for port in ports):
                if time.monotonic() >= deadline:
                    raise RuntimeError(f"Server PID {spid} did not release the project ports.")
                time.sleep(0.15)
            print(f"  Stopped server PID {spid} (port {meta['port']})")
    elif spid and _pid_alive(spid):
        try:
            os.kill(spid, signal.SIGTERM)
            for _ in range(20):
                if not _pid_alive(spid):
                    break
                time.sleep(0.15)
            if _pid_alive(spid):
                os.kill(spid, signal.SIGKILL)
            print(f"  Stopped server PID {spid} (port {meta['port']})")
        except OSError:
            pass
    else:
        subprocess.run(
            ["pkill", "-f", f"run\\.py.*--port {meta['port']}\\b"],
            capture_output=True,
        )
    pid_file.unlink(missing_ok=True)


def _project_sessions(meta: dict, agent: str = "") -> list[str]:
    if not IS_WINDOWS:
        return _list_tmux_sessions(_project_tmux_prefix(meta) + agent)
    names = {inst.get("identity_id"): name for name, inst in _registry_instances(meta).items()}
    return [
        f"{names.get(state.get('identity_id'), state.get('name') or state['base'])} (PID {pid})"
        for _, state in _instance_states(meta)
        if (not agent or state.get("base") == agent) and (pid := state.get("pid"))
        and _pid_matches_wrapper(pid, state["base"], meta)
    ]


def _cmd_status(current_meta: dict) -> None:
    print(f"Current project: {current_meta['project_dir']}")
    cur_running = _server_running(current_meta)
    cur_sessions = _project_sessions(current_meta)
    print(f"  URL:      http://127.0.0.1:{current_meta['port']} ({'RUNNING' if cur_running else 'stopped'})")
    print(f"  MCP:      http={current_meta['mcp_http_port']} sse={current_meta['mcp_sse_port']}")
    print(f"  Data:     {current_meta['data_dir']}")
    print(f"  Sessions: {', '.join(cur_sessions) if cur_sessions else '(none)'}")

    if not PROJECTS_ROOT.exists():
        return

    rows = []
    for meta_file in sorted(PROJECTS_ROOT.glob("*/meta.json")):
        try:
            m = json.loads(meta_file.read_text(encoding="utf-8"))
        except Exception:
            continue
        running = _server_running(m)
        sessions = _project_sessions(m)
        if running or sessions:
            rows.append((m, running, sessions))

    if rows:
        print("\nActive projects:")
        for m, running, sessions in rows:
            state = "RUNNING" if running else "server-down"
            sess_str = ", ".join(sessions) if sessions else "-"
            terminal = "console" if IS_WINDOWS else "tmux"
            print(f"  - {m['title']}  http://127.0.0.1:{m['port']}  [{state}]  {terminal}: {sess_str}")
            print(f"    dir: {m['project_dir']}")


def _cmd_attach(meta: dict, agent: str | None) -> None:
    if IS_WINDOWS:
        print("Agents on Windows run in native console windows. Switch to the agent's console.")
        sys.exit(1)
    prefix = _project_tmux_prefix(meta)
    sessions = _list_tmux_sessions(prefix)
    if not sessions:
        print(f"No running tmux sessions for {meta['title']}.")
        sys.exit(1)
    if agent:
        resolved_agent = _resolve_agent(agent)
        target = prefix + resolved_agent
        matches = [s for s in sessions if s.startswith(target)]
        if not matches:
            print(f"Session for '{resolved_agent}' not found. Active: {', '.join(sessions)}")
            sys.exit(1)
        chosen = matches[0]
    elif len(sessions) == 1:
        chosen = sessions[0]
    else:
        print("Multiple sessions running; specify one:")
        for s in sessions:
            print(f"  coagent attach {s.removeprefix(prefix)}")
        sys.exit(1)
    os.execvp("tmux", ["tmux", "attach-session", "-t", "=" + chosen])


def _cmd_agent(
    meta: dict, agent: str, rest: list[str], *, state_path: Path | None = None,
    restart_state: dict | None = None, defaults: dict | None = None,
) -> None:
    agent = _resolve_agent(agent)
    defaults = defaults or {}
    detach = bool(defaults.get("detach", False))
    no_open = False
    label = defaults.get("label")
    no_restart = bool(defaults.get("no_restart", False))
    passthrough: list[str] = []

    i = 0
    while i < len(rest):
        tok = rest[i]
        if tok == "--":
            passthrough = rest[i + 1 :]
            break
        elif tok in ("-d", "--detach"):
            detach = True
        elif tok == "--no-open":
            no_open = True
        elif tok == "--no-restart":
            no_restart = True
        elif tok == "--label" and i + 1 < len(rest):
            label = rest[i + 1]
            i += 1
        else:
            passthrough.append(tok)
        i += 1

    # The project runtime plugin is shared by every Antigravity process in this project.
    if agent == "antigravity":
        sessions = _project_sessions(meta, agent)
        if sessions:
            print(f"Antigravity (agy) is already running in this project ({meta['title']}).")
            if IS_WINDOWS:
                print(f"  Active console: {', '.join(sessions)}")
            else:
                print(f"  Active tmux: {', '.join(sessions)}\n  Attach with: coagent attach agy")
            return

    newly_started = _start_server(meta)
    url = f"http://127.0.0.1:{meta['port']}"
    print(f"CoAgentSpace [{meta['title']}] -> {url}")
    print(f"  cwd:  {meta['project_dir']}")
    print(f"  data: {meta['data_dir']}")

    if not no_open and not restart_state and newly_started:
        _open_browser(url)

    state_path = state_path or Path(meta["root"]) / f"instance-{uuid.uuid4().hex}.json"
    detached = detach or not sys.stdin.isatty()
    state = dict(restart_state or {})
    state.update({
        "base": agent,
        "args": passthrough,
        "detach": detached,
        "label": label,
        "no_restart": no_restart,
    })
    if IS_WINDOWS:
        state.pop("pid", None)
        state_path.with_suffix(".stop").unlink(missing_ok=True)
    _write_instance_state(state_path, state)
    cmd = _wrapper_command(meta, agent, state_path, passthrough, label, no_restart, restart_state)

    if IS_WINDOWS:
        proc = subprocess.Popen(cmd, cwd=str(COAGENTSPACE_ROOT), creationflags=subprocess.CREATE_NEW_CONSOLE)
        time.sleep(1.5)
        if proc.poll() is not None:
            raise RuntimeError(f"{agent} wrapper exited early (code {proc.returncode}).")
        # A Windows venv can launch the real interpreter as a child of its redirector.
        current = json.loads(state_path.read_text("utf-8"))
        pid = current.get("pid", proc.pid)
        pid_file = state_path.parent / f"wrapper-{agent}-{pid}.pid"
        pid_file.write_text(f"{pid}\n", encoding="utf-8")
        print(f"  Started {agent} in a native console (wrapper PID {pid}).")
        if not detached:
            try:
                code = proc.wait()
            except KeyboardInterrupt:
                state_path.with_suffix(".stop").touch()
                proc.wait()
                raise SystemExit(130)
            finally:
                pid_file.unlink(missing_ok=True)
            if code:
                raise SystemExit(code)
    elif detached:
        proj_root = Path(meta["root"])
        log_file = proj_root / f"wrapper-{agent}.log"
        with open(log_file, "ab") as lf:
            proc = subprocess.Popen(
                cmd,
                cwd=str(COAGENTSPACE_ROOT),
                stdin=subprocess.DEVNULL,
                stdout=lf,
                stderr=subprocess.STDOUT,
                start_new_session=True,
            )
        pid_file = proj_root / f"wrapper-{agent}-{proc.pid}.pid"
        pid_file.write_text(f"{proc.pid}\n", encoding="utf-8")
        time.sleep(1.5)
        if proc.poll() is not None:
            pid_file.unlink(missing_ok=True)
            raise RuntimeError(f"{agent} wrapper exited early. Check {log_file}")
        sessions = _list_tmux_sessions(_project_tmux_prefix(meta))
        print(f"  Started {agent} in background (wrapper PID {proc.pid}).")
        if sessions:
            print(f"  Attach anytime: coagent attach {agent}  (tmux: {', '.join(sessions)})")
        print(f"  Logs: {log_file}")
    else:
        os.execv(cmd[0], cmd)


def _cmd_stop_agent(meta: dict, agent: str) -> None:
    _stop_single_agent(meta, agent)


def _cmd_restart_agent(meta: dict, agent: str, new_args: list[str]) -> None:
    found = _find_instance_state(meta, agent)
    if found:
        state_path, state = found
    else:
        state = _legacy_instance_state(meta, agent)
        if not state:
            raise RuntimeError(f"No running or saved instance matches '{agent}'.")
        state_path = Path(meta["root"]) / f"instance-{uuid.uuid4().hex}.json"
        _write_instance_state(state_path, state)
        # Older sessions have no saved provider arguments. Preserve their slot and
        # terminal name while using the launcher's current defaults.
    split = new_args.index("--") if "--" in new_args else len(new_args)
    options = new_args[:split]
    fresh = "--new" in options
    args = [arg for arg in options if arg != "--new"] + new_args[split:]
    args = args or _stored_agent_args(state)
    if fresh and has_manual_session(state["base"], args):
        raise RuntimeError("--new requires provider options without a session selector.")
    _start_server(meta)
    _stop_single_agent(meta, agent, state, state_path)
    state = _refresh_cli_session(state_path, state, fresh=fresh)
    _cmd_agent(meta, state["base"], args, state_path=state_path,
               restart_state=state, defaults=state)


def _refresh_cli_session(path: Path, state: dict, *, fresh: bool = False) -> dict:
    # Discovery can finish between taking the restart snapshot and stopping the wrapper.
    state = state.copy()
    if fresh:
        state.pop("cli_session_id", None)
        return state
    try:
        current = json.loads(path.read_text("utf-8"))
    except (OSError, ValueError):
        return state
    if isinstance(current, dict):
        state["cli_session_id"] = current.get("cli_session_id")
    return state


def _cmd_restart_all(meta: dict) -> None:
    # Only instances with a live wrapper or tmux session; stale instance-*.json records are skipped.
    sessions = set() if IS_WINDOWS else _list_tmux_sessions()
    registered_names = (
        {inst.get("identity_id"): name for name, inst in _registry_instances(meta).items()}
        if IS_WINDOWS else {}
    )
    # Stale records of one agent share its tmux session name: keep one per name, a live pid wins.
    by_instance: dict[str, tuple[int, Path, dict]] = {}
    for path, state in _instance_states(meta):
        pid_live = bool(state.get("pid") and _pid_alive(state["pid"])
                        and _pid_matches_wrapper(state["pid"], state.get("base", ""), meta))
        rank = 2 if pid_live else 1 if state.get("tmux_session") in sessions else 0
        name = registered_names.get(state.get("identity_id"), state.get("name") or state["base"])
        key = f"{state['base']}-{state.get('slot')}" if IS_WINDOWS else name
        if rank and rank > by_instance.get(key, (0,))[0]:
            by_instance[key] = (rank, path, {**state, "name": name} if IS_WINDOWS else state)
    live = [(path, state) for _, path, state in by_instance.values()]
    # Stop agents against the old server first: right after a server restart their
    # tokens are stale, so a shutdown deregister fails and the slot stays taken (409).
    for _, state in live:
        _stop_single_agent(meta, state.get("name") or state["base"], state)
    _cmd_restart_server(meta)
    for path, state in live:
        print(f"Restarting {state.get('name') or state['base']}...")
        # Force detach: a foreground launch would execv and end the loop.
        try:
            state = _refresh_cli_session(path, state)
            _cmd_agent(meta, state["base"], _stored_agent_args(state), state_path=path,
                       restart_state=state, defaults={**state, "detach": True})
        except RuntimeError as exc:  # one failed agent must not leave the rest stopped
            print(f"  {exc}", file=sys.stderr)
    if not live:
        print("No running agents to restart.")


def _cmd_restart_server(meta: dict) -> None:
    _stop_server(meta)
    _start_server(meta)
    print(f"Restarted CoAgentSpace server for {meta['title']} (port {meta['port']}).")


def _print_help() -> None:
    attach = "Switch to the agent's native console" if IS_WINDOWS else "Attach to project's tmux agent session"
    print(
        f"""coagent — Multi-project isolated launcher for CoAgentSpace

Usage:
  coagent [-C <dir>] <agent> [-d|--detach] [--no-open] [--label NAME] [cli args...]
  coagent [-C <dir>] up | open            Start server for project and open Web UI
  coagent [-C <dir>] status | ls          Show current & all active project rooms
  coagent [-C <dir>] attach [agent]       {attach}
  coagent [-C <dir>] stop [agent|--all]   Stop one agent, project, or all projects
  coagent [-C <dir>] restart <agent> [--new]
                                        Restart an agent; --new starts a fresh CLI session
  coagent [-C <dir>] restart server       Restart only the project server
  coagent [-C <dir>] restart all          Restart the server and every running agent
  coagent [-C <dir>] info                 Print project paths, ports, and URL
  coagent [-C <dir>] logs                 Show tail of current project's server.log

Aliases:
  agy -> antigravity  (one instance per project; projects run independently)

Examples:
  cd ~/Code/helloWorld/PubGraffle
  coagent codex                           # Start isolated room + Codex in PubGraffle
  coagent claude -d --model opus          # Add Claude (opus) in background
  coagent codex -d -m gpt-5.4             # Add Codex with specific model
  coagent agy -d                          # Start Antigravity in the project directory
  coagent restart codex                   # Restart Codex with its saved options
  coagent restart codex -m gpt-5.4        # Restart Codex with new CLI arguments
  coagent stop codex                      # Stop only Codex
  coagent restart server                  # Reload the server without stopping agents
  coagent status                          # View all running rooms & URLs
  coagent stop                            # Shut down current project's room & agents
"""
    )
    if IS_WINDOWS:
        print("On Windows, switch to the agent's console directly. Use -d to return without waiting for it to exit.")


def main() -> None:
    argv = sys.argv[1:]
    project_dir = Path.cwd()

    while len(argv) >= 2 and argv[0] in ("-C", "--dir"):
        project_dir = Path(argv[1]).expanduser().resolve()
        argv = argv[2:]

    if not argv or argv[0] in ("help", "-h", "--help"):
        _print_help()
        return

    cmd = argv[0]
    rest = argv[1:]
    meta = _load_or_init_meta(project_dir)

    if cmd in ("up", "open"):
        _start_server(meta)
        url = f"http://127.0.0.1:{meta['port']}"
        print(f"CoAgentSpace [{meta['title']}] -> {url}")
        if "--no-open" not in rest:
            _open_browser(url)
    elif cmd in ("status", "ls"):
        _cmd_status(meta)
    elif cmd == "info":
        print(json.dumps(meta, indent=2))
    elif cmd == "logs":
        log_file = Path(meta["root"]) / "server.log"
        if not log_file.exists():
            print(f"No server.log yet at {log_file}")
        else:
            lines = log_file.read_text(encoding="utf-8", errors="replace").splitlines()
            print("\n".join(lines[-40:]))
    elif cmd == "attach":
        _cmd_attach(meta, rest[0] if rest else None)
    elif cmd == "stop":
        if "--all" in rest:
            failures = False
            if PROJECTS_ROOT.exists():
                for meta_file in sorted(PROJECTS_ROOT.glob("*/meta.json")):
                    try:
                        m = json.loads(meta_file.read_text(encoding="utf-8"))
                        print(f"Stopping {m['title']} ({m['project_dir']})...")
                        _stop_project(m)
                    except Exception as exc:
                        if IS_WINDOWS:
                            print(f"Could not stop project {meta_file.parent.name}: {exc}", file=sys.stderr)
                            failures = True
            if failures:
                sys.exit(1)
            print("All CoAgentSpace project instances stopped.")
        elif rest:
            _cmd_stop_agent(meta, rest[0])
        else:
            print(f"Stopping {meta['title']} ({meta['project_dir']})...")
            _stop_project(meta)
    elif cmd == "restart":
        if not rest:
            _print_help()
        elif rest[0] == "server":
            _cmd_restart_server(meta)
        elif rest[0] == "all":
            _cmd_restart_all(meta)
        else:
            _cmd_restart_agent(meta, rest[0], rest[1:])
    else:
        _cmd_agent(meta, cmd, rest)


if __name__ == "__main__":
    main()
