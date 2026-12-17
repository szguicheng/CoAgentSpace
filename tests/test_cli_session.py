import tests  # noqa: F401
import json
import tempfile
import unittest
from datetime import datetime, timezone
from pathlib import Path
from threading import Event
from time import time
from unittest.mock import patch

from cli_session import CliSession, find_antigravity_session, find_codex_session


class CliSessionTests(unittest.TestCase):
    def test_codex_rollout_must_belong_to_a_fresh_session_in_this_directory(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            cwd = root / 'project'
            day = root / 'sessions' / '2026' / '12' / '10'
            day.mkdir(parents=True)
            start = 1796889600  # 2026-12-10 08:00:00 UTC
            for name, timestamp, directory, fork in (
                ('wrong-cwd', '08:00:01Z', root, None),
                ('forked', '08:00:02Z', cwd, 'parent'),
                ('old', '07:59:59Z', cwd, None),
                ('match', '08:00:03Z', cwd, None),
            ):
                payload = dict(id=name, timestamp=f'2026-12-10T{timestamp}',
                               cwd=str(directory), forked_from_id=fork)
                (day / f'rollout-{name}.jsonl').write_text(
                    json.dumps(dict(type='session_meta', payload=payload)) + '\n')

            self.assertEqual(find_codex_session(root, cwd, start), 'match')

    def test_codex_resume_failure_clears_saved_id_and_uses_original_options(self):
        saved = []
        cli = CliSession('codex', 'session-id', saved.append)
        args = ['-c', 'model="example"']

        self.assertEqual(cli.arguments(args), ['resume', 'session-id', *args])
        self.assertTrue(cli.retry_fresh(1, 1))
        self.assertEqual(saved, [None])
        self.assertEqual(cli.arguments(args), args)
        self.assertFalse(cli.retry_fresh(1, 1))

    def test_codex_captures_a_rollout_that_appears_immediately_before_stop(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            sessions = root / "sessions"
            sessions.mkdir()
            saved = []
            cli = CliSession("codex", None, saved.append, cwd=root, codex_home=root)
            first_scan = Event()

            def discover(*args):
                result = find_codex_session(*args)
                first_scan.set()
                return result

            with patch("cli_session.find_codex_session", side_effect=discover):
                cli.started(time())
                try:
                    self.assertTrue(first_scan.wait(1))
                    payload = {"id": "late-session", "cwd": str(root),
                               "timestamp": datetime.now(timezone.utc).isoformat()}
                    (sessions / "rollout-late.jsonl").write_text(
                        json.dumps({"type": "session_meta", "payload": payload}) + "\n")
                finally:
                    cli.stopped()

            self.assertEqual(saved, ["late-session"])

    def test_claude_permission_mode_is_local_and_overridable(self):
        from config_loader import load_config
        from wrapper import _build_provider_launch

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "config.toml").write_text("[agents.claude]\n")

            def launch(*args):
                cfg = load_config(root)["agents"]["claude"]
                return _build_provider_launch("claude", cfg, "claude", root, None, list(args), {})[0][2:]

            self.assertEqual(launch(), [])
            (root / "config.local.toml").write_text("[launch]\nclaude_bypass_permissions = true\n")
            self.assertEqual(launch(), ["--permission-mode", "bypassPermissions"])
            for args in (["--permission-mode", "plan"], ["--permission-mode=default"], ["--dangerously-skip-permissions"]):
                self.assertEqual(launch(*args), args)

    def test_claude_generates_and_resumes_the_saved_id(self):
        saved = []
        args = ['--effort', 'high']
        start = CliSession('claude', None, saved.append)
        self.assertEqual(start.arguments(args), ['--session-id', saved[0], *args])

        restart = CliSession('claude', saved[0], saved.append)
        self.assertEqual(restart.arguments(args), ['--resume', saved[0], *args])

    def test_antigravity_discovers_its_created_conversation_from_its_own_log(self):
        session_id = "62b15737-17da-4e7c-a4d7-2d88ae029ce6"
        unrelated_id = "7c8e42c7-12ed-4866-8df1-8c96364d1147"
        saved = []
        cli = CliSession("antigravity", None, saved.append)
        args = cli.arguments(["--model", "gemini-4-carbon-high"])
        self.assertEqual(args[0], "--log-file")
        log = Path(args[1])
        try:
            log.write_text(f"I1210 03:32:24.478969 100 client.go:100] Listed conversation {unrelated_id}\n"
                           f"I1210 03:32:24.478970 100 server.go:1373] Created conversation {session_id} "
                           "(backend=BACKEND_TYPE_UNSPECIFIED)\n")
            self.assertEqual(find_antigravity_session(log), (session_id, False))
            cli.started(time())
        finally:
            cli.stopped()

        self.assertFalse(log.exists())
        self.assertEqual(saved, [session_id])

    def test_antigravity_replaces_an_id_when_the_cli_ignores_a_missing_conversation(self):
        missing = "62b15737-17da-4e7c-a4d7-2d88ae029ce6"
        created = "7c8e42c7-12ed-4866-8df1-8c96364d1147"
        saved = []
        cli = CliSession("antigravity", missing, saved.append)
        args = cli.arguments([])
        self.assertEqual(args[:2], ["--conversation", missing])
        log = Path(args[3])
        try:
            log.write_text(f"W1210 03:32:24.478969 100 tui.go:10] Conversation {missing} not found, "
                           "ignoring --conversation flag\n"
                           f"I1210 03:32:24.478970 100 server.go:1373] Created conversation {created}\n")
            cli.started(time())
        finally:
            cli.stopped()

        self.assertEqual(saved, [None, created])
        self.assertFalse(log.exists())
