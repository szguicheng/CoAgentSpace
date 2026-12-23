import tests  # noqa: F401
import json
import os
import subprocess
import threading
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

from trigger_queue import HANDOFF_RULE, append_trigger, take_triggers
from wrapper import _format_crash_reason, _latest_queue_entries, _queue_watcher
from wrapper_unix import detect_transient_error, get_activity_checker, inject, run_agent
from wrapper_api import _read_job_messages, _send_job_message


class RetryWrapperTests(unittest.TestCase):
    def test_queue_watcher_waits_for_baseline_capture_before_injection(self):
        class BaselineReady:
            def __init__(self):
                self.event = threading.Event()
                self.waiting = threading.Event()

            def clear(self):
                self.event.clear()
                self.waiting.clear()

            def wait(self, timeout):
                self.waiting.set()
                return self.event.wait(timeout)

            def set(self):
                self.event.set()

        with TemporaryDirectory() as temp_dir:
            queue_file = Path(temp_dir) / "codex_queue.jsonl"
            queue_file.write_text(
                '{"channel":"general","retry_id":"attempt-queue-test",'
                '"prompt":"continue"}\n',
                encoding="utf-8",
            )
            baseline_ready = BaselineReady()
            retry_state = {
                "retry_id": None, "report": (None, None), "prompt": "",
                "baseline_ready": baseline_ready,
            }
            trigger_flag = [False]
            injected = threading.Event()

            def inject(prompt):
                injected.set()
                raise SystemExit()

            with patch("wrapper._fetch_role", return_value=None), patch(
                "wrapper._fetch_active_rules", return_value=None
            ):
                watcher = threading.Thread(
                    target=_queue_watcher,
                    args=(lambda: ("codex", queue_file), inject),
                    kwargs={"trigger_flag": trigger_flag, "retry_state": retry_state},
                    daemon=True,
                )
                watcher.start()
                self.assertTrue(baseline_ready.waiting.wait(timeout=1))
                self.assertTrue(trigger_flag[0])
                self.assertFalse(injected.is_set())
                baseline_ready.set()
                self.assertTrue(injected.wait(timeout=1))
                watcher.join(timeout=1)

        self.assertFalse(watcher.is_alive())

    def test_detects_a_fresh_rate_limit_error(self):
        hint = detect_transient_error(
            "working\nHTTP 429 Too Many Requests\n",
            "working\n",
        )
        self.assertEqual(hint, "rate limit (HTTP 429)")

    def test_detects_codex_429_after_the_old_error_scrolls_off(self):
        hint = detect_transient_error(
            "Stable output\nFinished old attempt\nStarting a new request\n"
            "■ unexpected status 429 Too Many Requests: fresh failure\nReconnecting... 1/5\n",
            "Old request\n■ unexpected status 429 Too Many Requests: stale from startup\n"
            "Stable output\nFinished old attempt\n",
        )
        self.assertEqual(hint, "rate limit (HTTP 429)")

    def test_ignores_preexisting_error_when_the_injected_prompt_changes_its_neighbors(self):
        stale_error = "■ unexpected status 429 Too Many Requests: stale from startup"
        hint = detect_transient_error(
            f"{stale_error}\n❯ Continue with the requested task\n",
            f"{stale_error}\n",
            "Continue with the requested task",
        )
        self.assertIsNone(hint)

    def test_ignores_identical_error_when_tail_shift_is_ambiguous(self):
        error = "■ unexpected status 429 Too Many Requests"
        hint = detect_transient_error(
            f"New request\n{error}\nReconnect\n",
            f"Old request\n{error}\nPrompt\n",
        )
        self.assertIsNone(hint)

    def test_ignores_an_error_already_visible_before_the_trigger(self):
        hint = detect_transient_error(
            "❯ 503 Service Unavailable\n",
            "503 Service Unavailable\n",
        )
        self.assertIsNone(hint)

    def test_ignores_a_redrawn_error_with_a_changing_retry_counter(self):
        hint = detect_transient_error(
            "Request failed\nHTTP 503 Service Unavailable\nReconnecting... 2/5\n",
            "Request failed\nHTTP 503 Service Unavailable\nReconnecting... 1/5\n",
        )
        self.assertIsNone(hint)

    def test_ignores_error_quoted_in_the_injected_prompt(self):
        prompt = "Continue after HTTP 429 Too Many Requests and reply"
        hint = detect_transient_error(f"❯ {prompt}\n", "", prompt)
        self.assertIsNone(hint)

    def test_ignores_idle_text_without_a_transient_error(self):
        self.assertIsNone(detect_transient_error("Ready for input", "Working"))
        self.assertIsNone(detect_transient_error("Discuss the API rate limit policy", ""))
        self.assertIsNone(detect_transient_error("Reconnecting... 1/5", ""))

    def test_needs_input_waits_for_stable_codex_claude_and_agy_prompts(self):
        captures = {
            "codex": "? Do you want to run this command?\n› 1. Yes\n  2. No",
            "claude": "Do you want to continue? (y/n)" + "\n" * 23,
            "agy": "Permission required\nApprove once",
        }
        for agent, capture in captures.items():
            with self.subTest(agent=agent):
                clock = [0.0]
                retry_state = {"needs_input": False}
                checker = get_activity_checker("agent", retry_state=retry_state)
                output = SimpleNamespace(stdout=capture.encode(), returncode=0)
                with patch("wrapper_unix.time.monotonic", side_effect=lambda: clock[0]), patch(
                    "wrapper_unix.subprocess.run", return_value=output
                ):
                    checker()
                    self.assertFalse(retry_state["needs_input"])
                    clock[0] = 2.99
                    checker()
                    self.assertFalse(retry_state["needs_input"])
                    clock[0] = 3.0
                    checker()
                    self.assertTrue(retry_state["needs_input"])

    def test_needs_input_detects_codex_review_hooks_and_trust_folder_modals(self):
        modals = [
            (
                "╭────────────────────────────────────────╮\n"
                "│ Review hooks                           │\n"
                "│ Hooks in ~/.codex/hooks.json changed.  │\n"
                "│ › 1. Trust all and continue            │\n"
                "│   2. Skip hooks for this session       │\n"
                "│ Enter to confirm · Esc to cancel       │\n"
                "╰────────────────────────────────────────╯"
            ),
            (
                "Do you trust the contents of this directory?\n"
                "Working with untrusted contents comes with higher risk.\n"
                "› 1. Yes, continue\n"
                "  2. No, quit\n"
                "Press enter to continue"
            ),
            (
                "Do you trust the files in this folder?\n"
                "/Volumes/Extention/Users/guicheng/Code/demo\n"
                "› 1. Yes, proceed\n"
                "  2. No, exit\n"
                "Enter to confirm · Esc to exit"
            ),
            (
                "Update available · 0.175.0 → 0.177.3\n"
                "Release notes:\n\n"
                "› 1. Update now (runs `npm install -g @openai/codex`)\n"
                "  2. Skip\n"
                "  3. Skip until next version\n\n"
                "enter continue · esc skip"
            ),
        ]
        for capture in modals:
            with self.subTest(capture=capture[:32]):
                clock = [0.0]
                retry_state = {"needs_input": False}
                checker = get_activity_checker("agent", retry_state=retry_state)
                output = SimpleNamespace(stdout=capture.encode(), returncode=0)
                with patch("wrapper_unix.time.monotonic", side_effect=lambda: clock[0]), patch(
                    "wrapper_unix.subprocess.run", return_value=output
                ):
                    checker()
                    clock[0] = 3.0
                    checker()
                self.assertTrue(retry_state["needs_input"])

    def test_needs_input_ignores_stale_and_mid_sentence_prompts(self):
        screens = [
            "The transcript says Allow once, then the tool completed.",
            "Do you want to continue? (y/n)\nReply recorded: y" + "\n" * 23,
            "› 1. Allow\n" + "\n".join(f"ordinary output {i}" for i in range(15)),
        ]
        for capture in screens:
            with self.subTest(capture=capture[:32]):
                clock = [0.0]
                retry_state = {"needs_input": False}
                checker = get_activity_checker("agent", retry_state=retry_state)
                output = SimpleNamespace(stdout=capture.encode(), returncode=0)
                with patch("wrapper_unix.time.monotonic", side_effect=lambda: clock[0]), patch(
                    "wrapper_unix.subprocess.run", return_value=output
                ):
                    checker()
                    clock[0] = 4.0
                    checker()
                self.assertFalse(retry_state["needs_input"])

    def test_needs_input_clears_when_the_screen_changes_or_capture_fails(self):
        prompt = SimpleNamespace(stdout=b"Do you want to continue? (y/n)", returncode=0)
        response = SimpleNamespace(stdout=b"Reply recorded: y", returncode=0)
        capture_error = SimpleNamespace(stdout=b"", returncode=1)
        clock = [0.0]
        retry_state = {"needs_input": False}
        checker = get_activity_checker("agent", retry_state=retry_state)
        with patch("wrapper_unix.time.monotonic", side_effect=lambda: clock[0]), patch(
            "wrapper_unix.subprocess.run",
            side_effect=[prompt, prompt, response, prompt, prompt, capture_error],
        ):
            checker()
            clock[0] = 3.0
            checker()
            self.assertTrue(retry_state["needs_input"])
            clock[0] = 4.0
            checker()
            self.assertFalse(retry_state["needs_input"])
            clock[0] = 5.0
            checker()
            clock[0] = 8.0
            checker()
            self.assertTrue(retry_state["needs_input"])
            checker()
            self.assertFalse(retry_state["needs_input"])

    def test_detects_background_task_for_agy_claude_and_codex_footers(self):
        cases = [
            (
                ">\n"
                "────────────────────────────────────────\n"
                "● [03:52:38] uv run mh run --all --concurrency 6 --port 8766 running\n"
                "[Gemini 4 Neon] | meta-honeypot | auto",
                "uv run mh run --all --concurrency 6 --port 8766",
            ),
            (
                ">\n"
                "● [03:52:38] uv run mh run --all running\n"
                "● [03:54:10] pytest -q running\n"
                "[Gemini 4 Neon] | meta-honeypot",
                "uv run mh run --all (+1 more)",
            ),
            (
                "❯ \n"
                "────────────────────────\n"
                "2 background tasks · ↓ to manage",
                "2 background tasks",
            ),
            (
                "› \n"
                "1 background terminal running",
                "1 background terminal running",
            ),
        ]
        for capture, expected in cases:
            with self.subTest(expected=expected):
                retry_state = {"needs_input": False, "background_task": ""}
                checker = get_activity_checker("agent", retry_state=retry_state)
                output = SimpleNamespace(stdout=capture.encode(), returncode=0)
                with patch("wrapper_unix.subprocess.run", return_value=output):
                    checker()
                self.assertEqual(retry_state["background_task"], expected)

    def test_claude_shell_count_tracks_live_footer_not_previous_turn(self):
        summary = "✻ Cogitated for 20m 9s · done 2:55 AM · 2 shells still running"
        prompt = "\n❯ \n──────\n[Opus 5.5 · medium]\n⏵⏵ bypass permissions on"
        state = {}
        check = get_activity_checker("claude", retry_state=state)
        for screen, expected in [
            (summary, "2 shells still running"),
            (summary + prompt + " · 2 shells · ↓ to manage", "2 shells"),
            (summary + prompt + " · 1 shell · ↓ to manage", "1 shell"),
            (summary + prompt + " · 1 shell ·\n↓ to manage", "1 shell"),
            (summary + prompt, ""),
            ("❯ 2 shells still running", ""),
            ("Ran 2 shell commands · 1 failed", ""),
        ]:
            with self.subTest(screen=screen), patch("wrapper_unix.subprocess.run",
                    return_value=SimpleNamespace(stdout=screen.encode(), returncode=0)):
                check()
                self.assertEqual(state["background_task"], expected)

    def test_background_task_ignores_scrollback_and_clears_when_finished(self):
        stale_scrollback = (
            "● [03:52:38] old task running\n"
            + "\n".join(f"normal line {i}" for i in range(10))
        )
        active_bg = SimpleNamespace(
            stdout=">\n● [03:52:38] uv run pilot running\n[Gemini 4]".encode(),
            returncode=0,
        )
        finished_bg = SimpleNamespace(
            stdout=">\n[Gemini 4] | idle".encode(),
            returncode=0,
        )
        stale_out = SimpleNamespace(stdout=stale_scrollback.encode(), returncode=0)
        retry_state = {"needs_input": False, "background_task": ""}
        checker = get_activity_checker("agent", retry_state=retry_state)
        with patch("wrapper_unix.subprocess.run", side_effect=[stale_out, active_bg, finished_bg]):
            checker()
            self.assertEqual(retry_state["background_task"], "")
            checker()
            self.assertEqual(retry_state["background_task"], "uv run pilot")
            checker()
            self.assertEqual(retry_state["background_task"], "")

    def test_failed_capture_does_not_report_an_error_for_the_attempt(self):
        retry_state = {
            "retry_id": "attempt-1", "report": (None, None),
            "baseline_ready": threading.Event(),
        }
        trigger_flag = [True]
        checker = get_activity_checker("agent", trigger_flag, retry_state=retry_state)
        with patch("wrapper_unix.subprocess.run", side_effect=subprocess.TimeoutExpired("tmux", 2)):
            self.assertFalse(checker())
        self.assertEqual(retry_state["report"], (None, None))
        self.assertFalse(retry_state["capture_ok"])
        self.assertFalse(retry_state["baseline_ready"].is_set())

    def test_stale_startup_error_is_baselined_before_prompt_injection(self):
        stale_error = "■ unexpected status 429 Too Many Requests: stale from startup"
        retry_state = {
            "retry_id": "attempt-8", "prompt": "Continue the requested task",
            "report": (None, None), "baseline_ready": threading.Event(), "pane": "",
        }
        checker = get_activity_checker("agent", [True], retry_state=retry_state)
        before_injection = SimpleNamespace(stdout=f"{stale_error}\n".encode(), returncode=0)
        after_injection = SimpleNamespace(
            stdout=f"{stale_error}\n❯ Continue the requested task\n".encode(),
            returncode=0,
        )
        with patch(
            "wrapper_unix.subprocess.run",
            side_effect=[before_injection, after_injection],
        ):
            self.assertTrue(checker())
            self.assertTrue(retry_state["baseline_ready"].is_set())
            self.assertEqual(retry_state["report"], (None, None))
            self.assertTrue(checker())
        self.assertEqual(retry_state["report"], (None, None))

    def test_capture_started_before_trigger_cannot_acknowledge_its_baseline(self):
        trigger_flag = [False]
        retry_state = {
            "retry_id": "attempt-9", "prompt": "Continue the task",
            "report": (None, None), "baseline_ready": threading.Event(),
        }
        checker = get_activity_checker("agent", trigger_flag, retry_state=retry_state)
        old_capture = SimpleNamespace(stdout=b"old cached pane", returncode=0)

        def trigger_while_capturing(*args, **kwargs):
            trigger_flag[0] = True
            return old_capture

        with patch("wrapper_unix.subprocess.run", side_effect=trigger_while_capturing):
            checker()
        self.assertTrue(trigger_flag[0])
        self.assertFalse(retry_state["baseline_ready"].is_set())

        startup_error = SimpleNamespace(
            stdout=b"\xe2\x96\xa0 unexpected status 429 Too Many Requests: stale from startup",
            returncode=0,
        )
        with patch("wrapper_unix.subprocess.run", return_value=startup_error):
            self.assertTrue(checker())
        self.assertFalse(trigger_flag[0])
        self.assertTrue(retry_state["baseline_ready"].is_set())
        self.assertEqual(retry_state["report"], (None, None))

    def test_pairs_a_new_error_with_the_attempt_captured_before_injection(self):
        retry_state = {
            "retry_id": "attempt-7",
            "prompt": "Continue the interrupted task",
            "report": (None, None),
            "baseline_ready": threading.Event(),
        }
        checker = get_activity_checker("agent", [True], retry_state=retry_state)
        before_injection = SimpleNamespace(stdout=b"Ready for input\n", returncode=0)
        after_injection = SimpleNamespace(
            stdout="Ready for input\n■ unexpected status 429 Too Many Requests\nReconnecting... 1/5\n".encode(),
            returncode=0,
        )
        with patch(
            "wrapper_unix.subprocess.run",
            side_effect=[before_injection, after_injection],
        ):
            self.assertTrue(checker())
            self.assertTrue(retry_state["baseline_ready"].is_set())
            self.assertEqual(retry_state["report"], (None, None))
            self.assertTrue(checker())
        self.assertEqual(retry_state["report"], ("attempt-7", "rate limit (HTTP 429)"))

    def test_nonzero_capture_does_not_report_idle(self):
        retry_state = {"retry_id": "attempt-1", "report": (None, None)}
        checker = get_activity_checker("agent", retry_state=retry_state)
        capture = SimpleNamespace(stdout=b"503 Service Unavailable", returncode=1)
        with patch("wrapper_unix.subprocess.run", return_value=capture):
            self.assertFalse(checker())
        self.assertEqual(retry_state["report"], (None, None))
        self.assertFalse(retry_state["capture_ok"])

    def test_coalesced_queue_keeps_latest_entry_for_each_scope(self):
        latest = _latest_queue_entries([
            '{"channel":"general","prompt":"old general"}',
            '{"channel":"design","prompt":"design"}',
            '{"channel":"general","job_id":12,"prompt":"old job"}',
            '{"channel":"general","prompt":"latest general"}',
            '{"channel":"general","job_id":12,"prompt":"latest job"}',
        ])
        self.assertEqual(latest, [
            {"channel": "design", "prompt": "design"},
            {"channel": "general", "prompt": "latest general"},
            {"channel": "general", "job_id": 12, "prompt": "latest job"},
        ])

    def test_watcher_injects_the_latest_prompt_for_every_scope(self):
        with TemporaryDirectory() as temp_dir:
            queue_file = Path(temp_dir) / "codex_queue.jsonl"
            queue_file.write_text(
                '{"channel":"general","prompt":"old general"}\n'
                '{"channel":"design","prompt":"design task"}\n'
                '{"channel":"general","prompt":"latest general"}\n'
                '{"channel":"general","job_id":12,"prompt":"job task"}\n',
                encoding="utf-8",
            )
            retry_state = {
                "retry_id": None, "report": (None, None), "prompt": "",
                "baseline_ready": threading.Event(),
                "idle_reported": threading.Event(),
            }
            injected = []

            def inject(prompt):
                injected.append(prompt)
                retry_state["idle_reported"].set()
                if len(injected) == 3:
                    raise SystemExit()

            with patch("wrapper._fetch_role", return_value=None), patch(
                "wrapper._fetch_active_rules", return_value=None
            ):
                watcher = threading.Thread(
                    target=_queue_watcher,
                    args=(lambda: ("codex", queue_file), inject),
                    kwargs={"retry_state": retry_state},
                    daemon=True,
                )
                watcher.start()
                watcher.join(timeout=3)

            self.assertFalse(watcher.is_alive())
            self.assertEqual(len(injected), 3)
            self.assertTrue(all(prompt.endswith(HANDOFF_RULE) for prompt in injected))
            self.assertTrue(any("latest general" in prompt for prompt in injected))
            self.assertFalse(any("old general" in prompt for prompt in injected))
            self.assertTrue(any("design task" in prompt for prompt in injected))
            self.assertTrue(any("job task" in prompt for prompt in injected))

    def test_idle_ack_timeout_does_not_report_an_execution_failure(self):
        with TemporaryDirectory() as temp_dir:
            queue_file = Path(temp_dir) / "codex_queue.jsonl"
            retry_state = {
                "retry_id": "attempt-1",
                "report": (None, None),
                "idle_reported": threading.Event(),
                "awaiting_idle": True,
                "awaiting_since": 0,
                "pending_reports": [],
            }
            with patch("wrapper.time.monotonic", return_value=100), patch(
                "wrapper.time.sleep", side_effect=SystemExit
            ):
                with self.assertRaises(SystemExit):
                    _queue_watcher(
                        lambda: ("codex", queue_file),
                        lambda prompt: None,
                        retry_state=retry_state,
                    )

            self.assertTrue(retry_state["idle_reported"].is_set())
            self.assertEqual(retry_state["pending_reports"], [])

    def test_queue_detach_does_not_lose_a_concurrent_append(self):
        with TemporaryDirectory() as temp_dir:
            queue_file = Path(temp_dir) / "codex_queue.jsonl"
            append_trigger(queue_file, {"channel": "general", "text": "first"})
            detached = threading.Event()
            release = threading.Event()
            writer_started = threading.Event()
            writer_done = threading.Event()
            drained = []
            real_replace = os.replace

            def replace_and_pause(source, target):
                real_replace(source, target)
                detached.set()
                self.assertTrue(release.wait(timeout=2))

            def drain():
                with patch("trigger_queue.os.replace", side_effect=replace_and_pause):
                    drained.extend(take_triggers(queue_file))

            def append():
                writer_started.set()
                append_trigger(queue_file, {"channel": "general", "text": "second"})
                writer_done.set()

            drainer = threading.Thread(target=drain)
            drainer.start()
            self.assertTrue(detached.wait(timeout=1))
            writer = threading.Thread(target=append)
            writer.start()
            self.assertTrue(writer_started.wait(timeout=1))
            self.assertFalse(writer_done.wait(timeout=0.05))
            release.set()
            drainer.join(timeout=2)
            writer.join(timeout=2)

            self.assertEqual(
                [json.loads(line)["text"] for line in drained],
                ["first"],
            )
            self.assertEqual(
                [json.loads(line)["text"] for line in take_triggers(queue_file)],
                ["second"],
            )

    def test_tmux_pastes_agent_prompts_and_preserves_commands(self):
        with patch("wrapper_unix.time.sleep"), patch(
            "wrapper_unix.subprocess.run", return_value=SimpleNamespace(returncode=0)
        ) as run:
            for agent, text, expected in [
                ("codex", "请确认 @codex", "\x1b[200~请确认 @codex \x1b[201~"),
                ("codex", "/model", "/model"), ("codex", "", ""),
                ("antigravity", "omit @.", "\x1b[200~omit @. \x1b[201~"),
                ("antigravity", "科研项目 + 方案" * 300, "\x1b[200~" + "科研项目 + 方案" * 300 + " \x1b[201~"),
                ("antigravity", "/model", "/model"), ("antigravity", "", ""),
                ("claude", "请确认 @codex", "请确认 @codex"),
            ]:
                run.reset_mock()
                inject(text, tmux_session="room-codex-2", agent=agent)
                self.assertEqual([call.args[0][-1] for call in run.call_args_list], [expected, "Enter"])

    def test_tmux_injection_checks_both_command_results(self):
        with patch("wrapper_unix.time.sleep"):
            with patch("wrapper_unix.subprocess.run", return_value=SimpleNamespace(returncode=1)) as run:
                with self.assertRaises(OSError):
                    inject("task", tmux_session="agent")
                run.assert_called_once()

            with patch("wrapper_unix.subprocess.run", side_effect=[
                SimpleNamespace(returncode=0),
                SimpleNamespace(returncode=1),
            ]) as run:
                with self.assertRaises(OSError):
                    inject("task", tmux_session="agent")
                self.assertEqual(run.call_count, 2)

    def test_api_wrapper_uses_job_message_routes_with_bearer_auth(self):
        get_response = MagicMock()
        get_response.__enter__.return_value = get_response
        get_response.read.return_value = b'[{"id":1},{"id":2}]'
        post_response = MagicMock()
        post_response.__enter__.return_value = post_response
        post_response.read.return_value = b'{"id":3,"sender":"api-agent"}'

        with patch("wrapper_api.urllib.request.urlopen", side_effect=[get_response, post_response]) as urlopen:
            messages = _read_job_messages(8300, "registered-token", 42, 1)
            sent = _send_job_message(8300, "registered-token", 42, "Job reply")

        self.assertEqual(messages, [{"id": 2}])
        self.assertEqual(sent, {"id": 3, "sender": "api-agent"})
        get_request, post_request = (call.args[0] for call in urlopen.call_args_list)
        self.assertEqual(get_request.full_url, "http://127.0.0.1:8300/api/jobs/42/messages")
        self.assertEqual(post_request.full_url, get_request.full_url)
        self.assertEqual(get_request.get_header("Authorization"), "Bearer registered-token")
        self.assertEqual(post_request.get_header("Authorization"), "Bearer registered-token")
        self.assertEqual(json.loads(post_request.data), {"text": "Job reply"})

    def test_format_crash_reason_extracts_codex_timeout_and_drops_pane_footer(self):
        tail = (
            "Error: account/read failed: account/read failed: workspace routing discovery timed out (code -32603)\n"
            "Pane is dead (status 1, Tue Dec 22 22:58:28 2026)"
        )
        reason = _format_crash_reason("codex", "1", tail)
        self.assertIn("codex exited 1 repeatedly:", reason)
        self.assertIn("workspace routing discovery timed out", reason)
        self.assertNotIn("Pane is dead", reason)
        self.assertLessEqual(len(reason), 220)

    def test_run_agent_invokes_on_fatal_exit_after_repeated_quick_crashes(self):
        fatal_calls = []
        tail = "Error: account/read failed: workspace routing discovery timed out\nPane is dead (status 1)"
        with TemporaryDirectory() as temp_dir, \
             patch("wrapper_unix._check_tmux"), \
             patch("wrapper_unix.sys.stdin.isatty", return_value=False), \
             patch("wrapper_unix.sys.stdout.isatty", return_value=False), \
             patch("wrapper_unix.subprocess.run", return_value=SimpleNamespace(returncode=0)), \
             patch("wrapper_unix._pane_status", return_value=(True, True, "1")), \
             patch("wrapper_unix._capture_pane_tail", return_value=tail), \
             patch("wrapper_unix.time.sleep"):
            run_agent(
                command="/bin/false",
                extra_args=[],
                cwd=temp_dir,
                env={},
                queue_file=Path(temp_dir) / "codex_queue.jsonl",
                agent="codex",
                no_restart=False,
                start_watcher=lambda fn: None,
                on_fatal_exit=lambda status, captured: fatal_calls.append((status, captured)),
            )
        self.assertEqual(fatal_calls, [("1", tail)])


if __name__ == "__main__":
    unittest.main()
