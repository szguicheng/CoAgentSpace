"""Read local CLI quota snapshots. Only remaining percentages leave the desktop bridge."""

import json
import os
import re
import sqlite3
import subprocess
import time
from contextlib import closing
from pathlib import Path

from config_loader import agent_tmux_names


def _footer(base, text):
    lines = text.rstrip().splitlines()[-5:]
    if base == "codex":
        status = " ".join(lines)
        pattern = r"\b(5h|weekly)\s+(\d{1,3})%\s+left\b"
    else:
        marker = "订阅余量" if base == "claude" else "额度"
        status = next((line.split(marker, 1)[1] for line in reversed(lines)
                       if marker in line and ("📁" in line or (base == "antigravity" and line.startswith("[")))), "")
        pattern = r"(Session|周)\s+(\d{1,3})%" if base == "claude" else r"\b(5h|weekly)\s+(\d{1,3})%"
    return {("5h" if key.lower() in ("5h", "session") else "weekly"): int(value)
            for key, value in re.findall(pattern, status, re.I) if int(value) <= 100}


def _agy_snapshot(text, visible):
    # The CLI status line can truncate the weekly window in narrow panes.
    path = Path(os.getenv("AGY_QUOTA_CACHE_FILE") or Path.home() / ".gemini/antigravity-cli/alfred-quota.json")
    model = next((line.split("]", 1)[0] for line in reversed(text.rstrip().splitlines()[-5:])
                  if line.startswith("[") and ("📁" in line or "额度" in line)), "")
    if not model:
        return {}
    prefix = "3p-" if re.search(r"claude|opus|sonnet|haiku", model, re.I) else "gemini-"
    now = time.time()
    try:
        data = json.loads(path.read_text())
        observed = data["observed_at"]
        age = now - observed
        if not 0 <= age < 5 * 3600:
            return {}
        buckets = {b["name"]: b for b in data["buckets"]}
        result = {}
        for key in ("5h", "weekly"):
            bucket = buckets.get(prefix + key) or buckets.get(key)
            if not bucket:
                continue
            # A zero countdown is stored as reset_at == observed_at, not a known expiry.
            reset = bucket.get("reset_at")
            if reset is not None and reset != observed and reset <= now:
                continue
            value = bucket.get("remaining_percent")
            if type(value) in (int, float) and 0 <= value <= 100:
                result[key] = round(value)
        # Only reuse an older snapshot while the pane still confirms its 5h reading.
        if age >= 300 and ("5h" not in visible or visible["5h"] != result.get("5h")):
            return {}
        return result
    except (OSError, ValueError, KeyError, TypeError, AttributeError):
        return {}


def _codex_snapshot(project):
    # Codex may omit one or both windows from its configurable terminal status line.
    home = Path(os.getenv("CODEX_HOME") or Path.home() / ".codex").resolve()
    db = home / "state_5.sqlite"
    try:
        with closing(sqlite3.connect(db.as_uri() + "?mode=ro", uri=True, timeout=.1)) as conn:
            row = conn.execute(
                "SELECT rollout_path FROM threads WHERE cwd=? AND source='cli' AND archived=0 "
                "ORDER BY updated_at DESC LIMIT 1", (project,),
            ).fetchone()
        if not row:
            return {}
        path = Path(row[0]).resolve()
        if not path.is_relative_to(home / "sessions") or path.suffix != ".jsonl":
            return {}
        with path.open("rb") as stream:
            stream.seek(max(0, path.stat().st_size - 512 * 1024))
            lines = stream.readlines()
        for line in reversed(lines):
            if b'"token_count"' not in line or b'"rate_limits"' not in line:
                continue
            try:
                event = json.loads(line)
            except ValueError:
                continue
            payload = event.get("payload", {})
            limits = payload.get("rate_limits") or {}
            if (event.get("type") != "event_msg" or payload.get("type") != "token_count"
                    or not limits or limits.get("limit_id") not in (None, "codex")):
                continue
            result = {}
            for window in (limits.get("primary"), limits.get("secondary")):
                if not window or (window.get("resets_at") or 0) <= time.time():
                    continue
                key = {300: "5h", 10080: "weekly"}.get(window.get("window_minutes"))
                used = window.get("used_percent")
                if key and type(used) in (int, float) and 0 <= used <= 100:
                    result[key] = round(100 - used)
            return result
    except (sqlite3.Error, OSError, TypeError, AttributeError, ValueError):
        pass
    return {}


def remaining(agent, prefix, project):
    base = agent["base"]
    session = agent.get("tmux_session")
    if base not in ("codex", "antigravity", "claude") or session not in agent_tmux_names(prefix, agent):
        return {}
    try:
        screen = subprocess.check_output(
            ["tmux", "capture-pane", "-pJ", "-t", f"={session}:"],
            stderr=subprocess.DEVNULL, timeout=1, text=True, errors="replace",
        )
    except (OSError, subprocess.SubprocessError):
        return {}
    quota = _footer(base, screen)
    if base == "antigravity" and len(quota) < 2:
        snapshot = _agy_snapshot(screen, quota)
        # The cache is shared by workspaces. Never mix conflicting readings.
        if all(snapshot.get(key, value) == value for key, value in quota.items()):
            return snapshot | quota
    if base == "codex" and len(quota) < 2:
        return _codex_snapshot(project) | quota
    return quota
