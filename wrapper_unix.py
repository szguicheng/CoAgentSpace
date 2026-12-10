"""Mac/Linux agent injection — uses tmux send-keys to type into the agent CLI.

Called by wrapper.py on Mac and Linux. Requires tmux to be installed.
  - Mac:   brew install tmux
  - Linux: apt install tmux  (or yum, pacman, etc.)

How it works:
  1. Creates a tmux session running the agent CLI
  2. Queue watcher sends keystrokes via 'tmux send-keys'
  3. Wrapper attaches to the session so you see the full TUI
  4. Ctrl+B, D to detach (agent keeps running in background)
"""

import shlex
import shutil
import subprocess
import sys
import time
import re
from difflib import SequenceMatcher

_NEEDS_INPUT_STABLE_SECONDS = 3
_NEEDS_INPUT_PATTERNS = [
    re.compile(r"^\s*[›❯>]\s*\d+\."),
    re.compile(r"^\s*.*(?:\(y\s*/\s*n\)|\[y\s*/\s*n\])\s*$", re.IGNORECASE),
    re.compile(r"^\s*[?ℹ]?\s*Do you want to\b", re.IGNORECASE),
    re.compile(r"^\s*(?:Allow|Approve)\b.*\?\s*$", re.IGNORECASE),
    re.compile(r"^\s*(?:[›❯>]\s*)?(?:Allow|Approve)(?:\s+(?:once|always))?\s*$", re.IGNORECASE),
    re.compile(r"^\s*Press Enter to\b", re.IGNORECASE),
]
_INPUT_OPTION_LINE = re.compile(
    r"^\s*(?:[›❯>]\s*)?(?:\d+\.\s+|"
    r"(?:Allow|Approve|Reject|Deny|Yes|No)(?:\s+(?:once|always))?\s*$)",
    re.IGNORECASE,
)
_INPUT_FOOTER_LINE = re.compile(
    r"^\s*(?:Esc(?:ape)? to cancel|Press Enter to\b|"
    r"Use (?:the )?(?:up|down|arrow|↑|↓)|[↑↓].*navigate)",
    re.IGNORECASE,
)


def _normalize_pane_line(line: str) -> str:
    line = re.sub(r"\s+", " ", line.casefold()).strip()
    return re.sub(r"^(?:❯|›|>)\s*", "", line)


def _error_hint(line: str) -> str | None:
    if re.search(r"\b429\b", line) and re.search(
        r"too many requests|rate[- ]?limit|request limit|http|status|error", line
    ):
        return "rate limit (HTTP 429)"
    if "too many requests" in line:
        return "rate limit"
    if re.search(r"rate[- ]?limit", line) and re.search(
        r"exceeded|reached|hit|error|retry|429", line
    ):
        return "rate limit"
    if "overloaded" in line and re.search(
        r"service|server|model|error|temporarily|try again", line
    ):
        return "service overloaded"
    if re.search(r"\b(?:502|503|504)\b", line) and re.search(
        r"gateway|unavailable|timeout|error|status|http|upstream", line
    ):
        return "upstream HTTP 5xx"
    if re.search(
        r"stream disconnected|network (?:error|disconnected|failure)|"
        r"connection (?:reset|closed|lost|aborted)|econnreset|socket hang up|fetch failed",
        line,
    ):
        return "network disconnected"
    return None


def _needs_input_prompt(captured: str) -> bool:
    lines = [
        line.strip() for line in captured.rstrip().splitlines()[-15:] if line.strip()
    ]
    if not lines:
        return False

    for pattern in (_NEEDS_INPUT_PATTERNS[0], _NEEDS_INPUT_PATTERNS[1],
                    _NEEDS_INPUT_PATTERNS[4], _NEEDS_INPUT_PATTERNS[5]):
        if pattern.search(lines[-1]):
            return True
    if any(pattern.search(lines[-1]) and lines[-1].endswith("?")
           for pattern in (_NEEDS_INPUT_PATTERNS[2], _NEEDS_INPUT_PATTERNS[3])):
        return True

    prompt_patterns = (
        _NEEDS_INPUT_PATTERNS[0],
        _NEEDS_INPUT_PATTERNS[2],
        _NEEDS_INPUT_PATTERNS[3],
    )
    for index, line in enumerate(lines[:-1]):
        if not any(pattern.search(line) for pattern in prompt_patterns):
            continue
        following = lines[index + 1:]
        if (
            any(_INPUT_OPTION_LINE.search(line) for line in following)
            and all(
                _INPUT_OPTION_LINE.search(line) or _INPUT_FOOTER_LINE.search(line)
                for line in following
            )
        ):
            return True
    return False


def detect_transient_error(current: str, baseline: str, prompt: str = "") -> str | None:
    """Return a static hint only for new error-shaped lines in this attempt."""
    current_lines = [
        line for raw_line in current.splitlines()
        if (line := _normalize_pane_line(raw_line))
    ]
    baseline_lines = [
        line for raw_line in baseline.splitlines()
        if (line := _normalize_pane_line(raw_line))
    ]
    prompt = _normalize_pane_line(prompt)
    matcher = SequenceMatcher(None, baseline_lines, current_lines, autojunk=False)
    for tag, _, _, current_start, current_end in matcher.get_opcodes():
        if tag not in {"insert", "replace"}:
            continue
        for line in current_lines[current_start:current_end]:
            hint = _error_hint(line)
            if hint and line not in prompt:
                return hint
    return None


def _session_exists(session_name: str) -> bool:
    """Return True while the tmux session is still alive."""
    result = subprocess.run(
        ["tmux", "has-session", "-t", f"={session_name}"],
        capture_output=True,
    )
    return result.returncode == 0


def _pane_status(session_name: str) -> tuple[bool, bool, str]:
    """Return (session_exists, pane_dead, exit_status) for a tmux session."""
    result = subprocess.run(
        ["tmux", "list-panes", "-t", f"={session_name}:", "-F", "#{pane_dead} #{pane_dead_status}"],
        capture_output=True,
        text=True,
    )
    if result.returncode != 0 or not result.stdout.strip():
        return False, False, ""
    first_line = result.stdout.strip().splitlines()[0]
    parts = first_line.split(None, 1)
    dead = parts[0] == "1"
    status = parts[1].strip() if len(parts) > 1 else ""
    return True, dead, status


def _capture_pane_tail(session_name: str, max_lines: int = 25) -> str:
    """Capture the last non-empty lines of a tmux pane for crash diagnostics."""
    result = subprocess.run(
        ["tmux", "capture-pane", "-t", f"={session_name}:", "-p", "-S", "-80"],
        capture_output=True,
        text=True,
    )
    if result.returncode != 0:
        return ""
    lines = [ln for ln in result.stdout.splitlines() if ln.strip()]
    return "\n".join(lines[-max_lines:])


def capture_pane(session_name: str) -> str:
    return _capture_pane_tail(session_name)


def _check_tmux():
    """Verify tmux is installed, exit with helpful message if not."""
    if shutil.which("tmux"):
        return
    print("\n  Error: tmux is required for auto-trigger on Mac/Linux.")
    if sys.platform == "darwin":
        print("  Install: brew install tmux")
    else:
        print("  Install: apt install tmux  (or yum/pacman equivalent)")
    sys.exit(1)


def inject(text: str, *, tmux_session: str, delay: float = 0.3):
    """Send text + Enter to a tmux session via send-keys."""
    # Use -l to send text literally (avoids misinterpreting as key names),
    # then send Enter as a separate key press
    result = subprocess.run(
        ["tmux", "send-keys", "-t", f"={tmux_session}:", "-l", text],
        capture_output=True,
    )
    if result.returncode:
        raise OSError("tmux send-keys failed")
    # Scale delay with text length so longer prompts get more processing time
    time.sleep(max(delay, len(text) * 0.001))
    result = subprocess.run(
        ["tmux", "send-keys", "-t", f"={tmux_session}:", "Enter"],
        capture_output=True,
    )
    if result.returncode:
        raise OSError("tmux send-keys failed")


def get_activity_checker(session_name, trigger_flag=None, retry_state=None):
    """Return a callable that detects tmux pane output by hashing content."""
    last_hash = [None]
    baseline = [""]
    prompt = [""]
    attempt_id = [None]
    needs_input_since = [None]

    def check():
        trigger_pending = trigger_flag is not None and trigger_flag[0]
        trigger_attempt_id = (
            retry_state.get("retry_id") if trigger_pending and retry_state else None
        )
        try:
            result = subprocess.run(
                ["tmux", "capture-pane", "-t", f"={session_name}:", "-p", "-S", "-80"],
                capture_output=True, timeout=2,
            )
            if result.returncode != 0:
                if retry_state is not None:
                    retry_state["capture_ok"] = False
                    retry_state["needs_input"] = False
                    if attempt_id[0] and attempt_id[0] == retry_state.get("retry_id"):
                        retry_state["report"] = (attempt_id[0], "terminal capture unavailable")
                needs_input_since[0] = None
                return False
            captured = result.stdout
            if isinstance(captured, bytes):
                captured = captured.decode("utf-8", errors="replace")
            if retry_state is not None:
                retry_state["capture_ok"] = True

            h = hash(captured)
            changed = last_hash[0] is not None and h != last_hash[0]
            last_hash[0] = h
            now = time.monotonic()
            needs_input_candidate = _needs_input_prompt(captured)
            if changed or not needs_input_candidate:
                needs_input_since[0] = now if changed and needs_input_candidate else None
                needs_input = False
            else:
                if needs_input_since[0] is None:
                    needs_input_since[0] = now
                needs_input = now - needs_input_since[0] >= _NEEDS_INPUT_STABLE_SECONDS
            if retry_state is not None:
                retry_state["needs_input"] = needs_input

            if (
                trigger_pending
                and trigger_flag[0]
                and (retry_state is None or trigger_attempt_id == retry_state.get("retry_id"))
            ):
                trigger_flag[0] = False
                baseline[0] = captured
                prompt[0] = retry_state.get("prompt", "") if retry_state else ""
                attempt_id[0] = trigger_attempt_id
                if retry_state is not None:
                    retry_state["report"] = (None, None)
                    baseline_ready = retry_state.get("baseline_ready")
                    if attempt_id[0] and baseline_ready is not None:
                        baseline_ready.set()
                return True

            if retry_state is not None and attempt_id[0] != retry_state.get("retry_id"):
                attempt_id[0] = None
            if attempt_id[0] and retry_state is not None:
                hint = detect_transient_error(captured, baseline[0], prompt[0])
                if hint:
                    retry_state["report"] = (attempt_id[0], hint)
            return changed
        except Exception:
            if retry_state is not None:
                retry_state["capture_ok"] = False
                retry_state["needs_input"] = False
                if attempt_id[0] and attempt_id[0] == retry_state.get("retry_id"):
                    retry_state["report"] = (attempt_id[0], "terminal capture unavailable")
            needs_input_since[0] = None
            return False

    return check


def run_agent(
    command,
    extra_args,
    cwd,
    env,
    queue_file,
    agent,
    no_restart,
    start_watcher,
    strip_env=None,
    pid_holder=None,
    session_name=None,
    inject_env=None,
    inject_delay: float = 0.3,
):
    """Run agent inside a tmux session, inject via tmux send-keys."""
    _check_tmux()

    session_name = session_name or f"agentchattr-{agent}"
    agent_cmd = " ".join(
        [shlex.quote(command)] + [shlex.quote(a) for a in extra_args]
    )

    # Build env(1) prefix for the command INSIDE the tmux session.
    # subprocess.run(env=...) only affects the tmux client binary — the
    # session shell inherits from the tmux server instead.  Use env(1)
    # to set (-u to unset, VAR=val to inject) vars in the actual session.
    env_parts = []
    if strip_env:
        env_parts.extend(f"-u {shlex.quote(v)}" for v in strip_env)
    if inject_env:
        env_parts.extend(
            f"{shlex.quote(k)}={shlex.quote(v)}"
            for k, v in inject_env.items()
        )
    if env_parts:
        agent_cmd = f"env {' '.join(env_parts)} {agent_cmd}"

    # Resolve cwd to absolute path (tmux -c needs it)
    from pathlib import Path
    abs_cwd = str(Path(cwd).resolve())

    # Wire up injection with the tmux session name
    inject_fn = lambda text: inject(text, tmux_session=session_name, delay=inject_delay)
    start_watcher(inject_fn)

    print(f"  Using tmux session: {session_name}", flush=True)
    print(f"  Detach: Ctrl+B, D  (agent keeps running)", flush=True)
    print(f"  Reattach: tmux attach -t ={session_name}\n", flush=True)

    is_tty = sys.stdin.isatty() and sys.stdout.isatty()
    quick_crashes = 0
    MAX_QUICK_CRASHES = 3

    while True:
        try:
            # Clean up stale session from a previous crash
            subprocess.run(
                ["tmux", "kill-session", "-t", f"={session_name}"],
                capture_output=True,
            )

            started_at = time.time()
            # Create tmux session running the agent CLI
            result = subprocess.run(
                ["tmux", "new-session", "-d", "-s", session_name,
                 "-c", abs_cwd, agent_cmd],
                env=env,
            )
            if result.returncode != 0:
                print(f"  Error: failed to create tmux session (exit {result.returncode})", flush=True)
                break

            # Keep dead pane briefly so we can inspect exit status and capture
            # crash output into the wrapper log before tearing down the session.
            subprocess.run(
                ["tmux", "set-option", "-t", f"={session_name}:", "remain-on-exit", "on"],
                capture_output=True,
            )

            if is_tty:
                # Attach — blocks until agent exits or user detaches (Ctrl+B, D)
                subprocess.run(["tmux", "attach-session", "-t", f"={session_name}"])
                exists, dead, exit_status = _pane_status(session_name)
                if exists and not dead:
                    # Session still alive — user detached, agent running in background.
                    # Keep the wrapper alive so the local proxy and heartbeats survive.
                    print(f"\n  Detached. {agent.capitalize()} still running in tmux.", flush=True)
                    print(f"  Reattach: tmux attach -t ={session_name}", flush=True)
                    while True:
                        exists, dead, exit_status = _pane_status(session_name)
                        if not exists or dead:
                            break
                        time.sleep(1)
                    if not exists:
                        break
                    # Agent exited while detached: log diagnostics and clean up
                    if exit_status and exit_status != "0":
                        tail = _capture_pane_tail(session_name)
                        print(f"\n  {agent.capitalize()} exited while detached (status {exit_status}).", flush=True)
                        if tail:
                            print("  --- Last pane output ---", flush=True)
                            for ln in tail.splitlines():
                                print(f"  | {ln}", flush=True)
                            print("  ------------------------", flush=True)
                    subprocess.run(["tmux", "kill-session", "-t", f"={session_name}"], capture_output=True)
                    break
            else:
                # Background / detached (-d) mode: never call tmux attach-session
                # (which fails with "open terminal failed: not a terminal").
                print(f"  Running {agent.capitalize()} in background tmux session.", flush=True)
                while True:
                    exists, dead, exit_status = _pane_status(session_name)
                    if not exists or dead:
                        break
                    time.sleep(1)
                if not exists:
                    # Explicitly killed via `tmux kill-session` / `chattr stop`
                    break

            # Pane died (either foreground exited or background exited)
            if exit_status and exit_status != "0":
                tail = _capture_pane_tail(session_name)
                print(f"\n  {agent.capitalize()} exited with status {exit_status}.", flush=True)
                if tail:
                    print("  --- Last pane output ---", flush=True)
                    for ln in tail.splitlines():
                        print(f"  | {ln}", flush=True)
                    print("  ------------------------", flush=True)
            subprocess.run(["tmux", "kill-session", "-t", f"={session_name}"], capture_output=True)

            # Session gone — agent exited
            if no_restart or exit_status == "0":
                break

            uptime = time.time() - started_at
            if uptime < 30:
                quick_crashes += 1
                if quick_crashes >= MAX_QUICK_CRASHES:
                    print(
                        f"  {agent.capitalize()} crashed {quick_crashes} times in a row (<30s each); "
                        f"stopping auto-restart. Check output above.",
                        flush=True,
                    )
                    break
            else:
                quick_crashes = 0

            print(f"\n  {agent.capitalize()} exited.", flush=True)
            print(f"  Restarting in 3s... (Ctrl+C to quit)", flush=True)
            time.sleep(3)
        except KeyboardInterrupt:
            # Kill the tmux session on Ctrl+C / SIGTERM / SIGHUP
            subprocess.run(
                ["tmux", "kill-session", "-t", f"={session_name}"],
                capture_output=True,
            )
            break
