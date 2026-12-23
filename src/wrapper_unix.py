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
    re.compile(r"^\s*[?ℹ⚠]?\s*Do you (?:want to|trust)\b", re.IGNORECASE),
    re.compile(r"^\s*(?:Allow|Approve)\b.*\?\s*$", re.IGNORECASE),
    re.compile(r"^\s*(?:[›❯>]\s*)?(?:Allow|Approve)(?:\s+(?:once|always))?\s*$", re.IGNORECASE),
    re.compile(
        r"^\s*(?:Press\s+)?Enter(?:\s+to)?\s+(?:confirm|continue|accept|proceed|submit|select|skip)\b",
        re.IGNORECASE,
    ),
    re.compile(
        r"^\s*(?:[⚠ℹ?]\s*)?(?:Review hooks|Update available|"
        r"Trust (?:this (?:folder|directory|project|workspace)|hooks|all and continue))\b",
        re.IGNORECASE,
    ),
]
_INPUT_OPTION_LINE = re.compile(
    r"^\s*(?:[›❯>]\s*)?(?:\d+\.\s+|"
    r"(?:Allow|Approve|Reject|Deny|Yes|No)(?:\s+(?:once|always))?\s*$|"
    r"(?:Trust all and continue|Trust and continue|Skip hooks|Disable hooks)\b)",
    re.IGNORECASE,
)
_INPUT_FOOTER_LINE = re.compile(
    r"^\s*(?:Esc(?:ape)?(?:\s+to)?\s+(?:cancel|exit|quit|abort|skip|dismiss)\b|"
    r"(?:Press\s+)?Enter(?:\s+to)?\s+(?:confirm|continue|accept|proceed|submit|select|skip)\b|"
    r"Use (?:the )?(?:up|down|arrow|↑|↓)|[↑↓].*(?:navigate|move|select)|Tab(?:\s+to)?\b)",
    re.IGNORECASE,
)
_BOX_BORDER_ONLY_RE = re.compile(r"^[\s╭╮╰╯─━═┄┅┈┉│┃┌┐└┘├┤┬┴┼\-_]+$")
_ANSI_ESCAPE_RE = re.compile(r"\x1b\[[0-9;?]*[ -/]*[@-~]")
_AGY_BG_TASK_RE = re.compile(
    r"^\s*[●•◉○◐◓◑◒]\s*\[\d{2}:\d{2}(?::\d{2})?\]\s+(.+?)\s+running\s*$",
    re.IGNORECASE,
)
_CLAUDE_SHELL_RE = re.compile(
    r"(?:^|[·|•●]\s*)([1-9]\d*\s+shells?"
    r"(?:\s+still\s+running\b|(?=\s*·\s*↓\s*to\s+manage\b)))",
    re.IGNORECASE | re.MULTILINE,
)
_CLAUDE_OR_CODEX_BG_RE = re.compile(
    r"(?:^|[·|•●]\s*)"
    r"(\d+\s+(?:background\s+(?:tasks?|shells?|terminals?|commands?|processes?)|"
    r"local\s+agents?)(?:\s+running)?|"
    r"(?:background\s+(?:task|shell|terminal|command|process)\s+running)|"
    r"running\s+in\s+(?:the\s+)?background)",
    re.IGNORECASE,
)
_BG_TASK_MAX_CHARS = 120


def _detect_background_task(captured: str) -> str:
    """Detect a running background task indicator in the terminal footer."""
    cleaned = _ANSI_ESCAPE_RE.sub("", captured)
    lines = [line.strip() for line in cleaned.rstrip().splitlines() if line.strip()]
    if not lines:
        return ""
    footer = lines[-8:]

    agy_tasks: list[str] = []
    for line in footer:
        if line[0] in ">❯›":
            continue
        match = _AGY_BG_TASK_RE.match(line)
        if match:
            task = re.sub(r"\s+", " ", match.group(1)).strip()
            if task:
                agy_tasks.append(task)
    if agy_tasks:
        summary = agy_tasks[0]
        if len(agy_tasks) > 1:
            summary = f"{summary} (+{len(agy_tasks) - 1} more)"
        return summary[:_BG_TASK_MAX_CHARS]

    # Claude keeps the previous turn's shell count above the prompt even after completion.
    start = next((i + 1 for i in range(len(footer) - 1, -1, -1) if footer[i].startswith("❯")), 0)
    match = _CLAUDE_SHELL_RE.search("\n".join(footer[start:]))
    if match:
        return " ".join(match[1].split())

    for line in reversed(footer):
        if line[0] in ">❯›":
            continue
        match = _CLAUDE_OR_CODEX_BG_RE.search(line)
        if match:
            summary = re.sub(r"\s+", " ", match.group(1)).strip()
            if summary:
                return summary[:_BG_TASK_MAX_CHARS]
    return ""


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
    cleaned = _ANSI_ESCAPE_RE.sub("", captured)
    raw_lines = [line.strip().strip("│┃").strip() for line in cleaned.rstrip().splitlines()[-18:]]
    lines = [line for line in raw_lines if line and not _BOX_BORDER_ONLY_RE.match(line)]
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
        _NEEDS_INPUT_PATTERNS[6],
    )
    for index, line in enumerate(lines[:-1]):
        if not any(pattern.search(line) for pattern in prompt_patterns):
            continue
        following = lines[index + 1:]
        first_opt = next(
            (i for i, item in enumerate(following) if _INPUT_OPTION_LINE.search(item)),
            None,
        )
        # Allow a short explanatory subtitle (up to 4 lines) between a modal header
        # (e.g., "Do you trust..." / "Review hooks") and the first selectable option.
        max_preamble = 0 if _NEEDS_INPUT_PATTERNS[0].search(line) else 4
        if first_opt is None or first_opt > max_preamble:
            continue
        tail = following[first_opt:]
        if all(_INPUT_OPTION_LINE.search(item) or _INPUT_FOOTER_LINE.search(item) for item in tail):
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


def inject(text: str, *, tmux_session: str, delay: float = 0.3, agent: str = ""):
    """Send text + Enter to a tmux session via send-keys."""
    if agent in ("codex", "antigravity") and text and not text.startswith("/"):
        # A trailing space closes @file completion before Enter in both CLIs.
        text = f"\x1b[200~{text} \x1b[201~"
    result = subprocess.run(
        ["tmux", "send-keys", "-t", f"={tmux_session}:", "-l", "--", text],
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
                    retry_state["background_task"] = ""
                    if attempt_id[0] and attempt_id[0] == retry_state.get("retry_id"):
                        retry_state["report"] = (attempt_id[0], "terminal capture unavailable")
                needs_input_since[0] = None
                return False
            captured = result.stdout
            if isinstance(captured, bytes):
                captured = captured.decode("utf-8", errors="replace")
            if retry_state is not None:
                retry_state["capture_ok"] = True
                retry_state["background_task"] = _detect_background_task(captured)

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
                retry_state["background_task"] = ""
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
    cli_session=None,
    on_fatal_exit=None,
):
    """Run agent inside a tmux session, inject via tmux send-keys."""
    _check_tmux()

    session_name = session_name or f"coagentspace-{agent}"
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
    env_prefix = f"env {' '.join(env_parts)} " if env_parts else ""

    # Resolve cwd to absolute path (tmux -c needs it)
    from pathlib import Path
    abs_cwd = str(Path(cwd).resolve())

    # Wire up injection with the tmux session name
    inject_fn = lambda text: inject(text, tmux_session=session_name, delay=inject_delay, agent=agent)
    start_watcher(inject_fn)

    print(f"  Using tmux session: {session_name}", flush=True)
    print(f"  Detach: Ctrl+B, D  (agent keeps running)", flush=True)
    print(f"  Reattach: tmux attach -t ={session_name}\n", flush=True)

    is_tty = sys.stdin.isatty() and sys.stdout.isatty()
    quick_crashes = 0
    MAX_QUICK_CRASHES = 3

    while True:
        attach_client = None
        try:
            # Clean up stale session from a previous crash
            subprocess.run(
                ["tmux", "kill-session", "-t", f"={session_name}"],
                capture_output=True,
            )

            launch_args = cli_session.arguments(extra_args) if cli_session else extra_args
            agent_cmd = env_prefix + shlex.join([command, *launch_args])
            started_at = time.time()
            launch_command = ["tmux", "new-session", "-d", "-s", session_name, "-c", abs_cwd]
            if cli_session and cli_session.resuming:
                # Keep the pane even if resume exits before tmux returns to the wrapper.
                launch_command.extend([
                    ";", "set-option", "-t", f"={session_name}:", "remain-on-exit", "on",
                    ";", "respawn-pane", "-k", "-t", f"={session_name}:", agent_cmd,
                ])
            else:
                launch_command.append(agent_cmd)
            # Create tmux session running the agent CLI
            result = subprocess.run(launch_command, env=env)
            if result.returncode != 0:
                print(f"  Error: failed to create tmux session (exit {result.returncode})", flush=True)
                break

            # Keep dead pane briefly so we can inspect exit status and capture
            # crash output into the wrapper log before tearing down the session.
            subprocess.run(
                ["tmux", "set-option", "-t", f"={session_name}:", "remain-on-exit", "on"],
                capture_output=True,
            )
            if cli_session:
                cli_session.started(started_at)

            detached_after_attach = False
            if is_tty:
                # Watch the pane while attached so a failed resume can close it and retry.
                attach_client = subprocess.Popen(["tmux", "attach-session", "-t", f"={session_name}"])
            else:
                # Background / detached (-d) mode: never call tmux attach-session
                # (which fails with "open terminal failed: not a terminal").
                print(f"  Running {agent.capitalize()} in background tmux session.", flush=True)
            while True:
                exists, dead, exit_status = _pane_status(session_name)
                if not exists or dead:
                    break
                if attach_client and not detached_after_attach and attach_client.poll() is not None:
                    detached_after_attach = True
                    print(f"\n  Detached. {agent.capitalize()} still running in tmux.", flush=True)
                    print(f"  Reattach: tmux attach -t ={session_name}", flush=True)
                time.sleep(1)
            if not exists:
                # Explicitly killed via `tmux kill-session` / `coagent stop`.
                break
            if cli_session:
                cli_session.stopped()

            # Pane died (either foreground exited or background exited)
            tail = ""
            if exit_status and exit_status != "0":
                tail = _capture_pane_tail(session_name)
                print(f"\n  {agent.capitalize()} exited with status {exit_status}.", flush=True)
                if tail:
                    print("  --- Last pane output ---", flush=True)
                    for ln in tail.splitlines():
                        print(f"  | {ln}", flush=True)
                    print("  ------------------------", flush=True)
            subprocess.run(["tmux", "kill-session", "-t", f"={session_name}"], capture_output=True)
            if attach_client:
                attach_client.wait()

            uptime = time.time() - started_at
            if cli_session and cli_session.retry_fresh(exit_status, uptime):
                continue
            if no_restart or detached_after_attach or exit_status == "0":
                break

            if uptime < 30:
                quick_crashes += 1
                if quick_crashes >= MAX_QUICK_CRASHES:
                    print(
                        f"  {agent.capitalize()} crashed {quick_crashes} times in a row (<30s each); "
                        f"stopping auto-restart. Check output above.",
                        flush=True,
                    )
                    if on_fatal_exit:
                        on_fatal_exit(exit_status, tail)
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
        finally:
            if cli_session:
                cli_session.stopped()
            if attach_client and attach_client.poll() is None:
                attach_client.terminate()
                attach_client.wait()
