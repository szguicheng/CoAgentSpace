"""Instance-local CLI session selection and Codex rollout discovery."""

import json
import re
import tempfile
import threading
import time
from datetime import datetime
from pathlib import Path
from uuid import uuid4


def find_codex_session(home: Path, cwd: Path, started_at: float) -> str | None:
    matches = set()
    for path in (home / "sessions").rglob("rollout-*.jsonl"):
        try:
            if path.stat().st_mtime < started_at:
                continue
            with path.open(encoding="utf-8") as stream:
                event = json.loads(stream.readline())
            if event.get("type") != "session_meta":
                continue
            meta = event["payload"]
            session_id = meta["id"]
            if (isinstance(session_id, str) and session_id and meta["cwd"] == str(cwd)
                    and not meta.get("forked_from_id")
                    and datetime.fromisoformat(meta["timestamp"]).timestamp() >= started_at):
                matches.add(session_id)
        except (OSError, ValueError, KeyError, TypeError, AttributeError):
            continue
    if len(matches) == 1:
        return matches.pop()
    return None


_AGY_CREATED = re.compile(r"\] Created conversation ([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\b", re.I)


def find_antigravity_session(log: Path, resume_id: str | None = None) -> tuple[str | None, bool]:
    missing = False
    try:
        with log.open(encoding="utf-8", errors="replace") as stream:
            for line in stream:
                if resume_id:
                    if f"] Resuming conversation {resume_id}" in line:
                        return resume_id, False
                    if f"] Conversation {resume_id} not found, ignoring --conversation flag" in line:
                        missing = True
                if match := _AGY_CREATED.search(line):
                    return match[1], missing
    except OSError:
        pass
    return None, missing


def has_manual_session(agent: str, args: list[str]) -> bool:
    if agent == "claude":
        flags = {"--session-id", "--resume", "-r", "--continue", "-c", "--fork-session"}
        return any(arg.split("=", 1)[0] in flags for arg in args)
    if agent == "codex":
        return any(arg in {"resume", "fork", "exec"} for arg in args)
    if agent == "antigravity":
        flags = {"--conversation", "--resume", "-r", "--continue", "-c"}
        return any(arg.split("=", 1)[0] in flags for arg in args)
    return False


class CliSession:
    def __init__(self, agent, session_id, save, *, cwd=None, codex_home=None):
        self.agent = agent
        self.session_id = session_id
        self.save = save
        self.cwd = cwd
        self.codex_home = codex_home
        self.resuming = False
        self._discovery = None
        self._agy_log = None

    def _remember(self, session_id):
        self.save(session_id)
        self.session_id = session_id

    def arguments(self, extra_args):
        self.resuming = bool(self.session_id)
        if self.agent == "antigravity" and not any(arg.split("=", 1)[0] == "--log-file" for arg in extra_args):
            # This log is exclusive to the launched process, even if two TUIs share the cwd.
            with tempfile.NamedTemporaryFile(prefix="coagentspace-agy-", suffix=".log", delete=False) as log:
                self._agy_log = Path(log.name)
            extra_args = ["--log-file", str(self._agy_log), *extra_args]
        if self.resuming:
            if self.agent == "codex":
                return ["resume", self.session_id, *extra_args]
            flag = "--conversation" if self.agent == "antigravity" else "--resume"
            return [flag, self.session_id, *extra_args]
        if self.agent == "claude":
            self._remember(str(uuid4()))
            return ["--session-id", self.session_id, *extra_args]
        return extra_args

    def _discover(self, started_at):
        if self._agy_log:
            session_id, missing = find_antigravity_session(self._agy_log, self.session_id)
            if missing:
                print("  Could not resume antigravity session; the CLI opened a fresh session.", flush=True)
                self._remember(None)
                self.resuming = False
        else:
            session_id = find_codex_session(self.codex_home, self.cwd, started_at)
        if session_id and session_id != self.session_id:
            self._remember(session_id)
        return bool(session_id)

    def started(self, started_at):
        if not self._agy_log and (self.agent != "codex" or self.resuming):
            return
        stop = threading.Event()
        found = threading.Event()

        def discover():
            deadline = time.monotonic() + 60
            while not stop.is_set() and time.monotonic() < deadline:
                if self._discover(started_at):
                    found.set()
                    break
                stop.wait(min(1, max(0, deadline - time.monotonic())))

        worker = threading.Thread(target=discover, daemon=True)
        self._discovery = (stop, worker, started_at, found)
        worker.start()

    def stopped(self):
        if self._discovery:
            stop, worker, started_at, found = self._discovery
            stop.set()
            worker.join()
            self._discovery = None
            if not found.is_set():
                # The CLI can flush its first session record just as the wrapper is stopped.
                self._discover(started_at)
        if self._agy_log:
            self._agy_log.unlink(missing_ok=True)
            self._agy_log = None

    def retry_fresh(self, exit_status, uptime):
        if self.resuming and exit_status and str(exit_status) != "0" and uptime < 10:
            print(f"  Could not resume {self.agent} session; starting a new session.", flush=True)
            self._remember(None)
            self.resuming = False
            return True
        return False
