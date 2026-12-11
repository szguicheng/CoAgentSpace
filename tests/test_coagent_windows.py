import tests  # noqa: F401
import contextlib
import io
import json
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import coagent


class CoAgentWindowsTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        root = Path(self.temp.name)
        self.meta = {
            "root": str(root),
            "data_dir": str(root / "data"),
            "upload_dir": str(root / "uploads"),
            "session_prefix": "demo",
            "port": 18321,
            "mcp_http_port": 18821,
            "mcp_sse_port": 19321,
            "project_dir": str(root),
            "project_id": "demo-1234",
            "title": "demo",
        }
        Path(self.meta["data_dir"]).mkdir()
        Path(self.meta["upload_dir"]).mkdir()

    def write_state(self, **fields):
        path = Path(self.meta["root"]) / "instance-current.json"
        path.write_text(json.dumps(fields), encoding="utf-8")
        return path

    def test_venv_uses_windows_scripts_python(self):
        with mock.patch.object(coagent, "IS_WINDOWS", True, create=True):
            self.assertEqual(
                Path(coagent._venv_python()),
                coagent.COAGENTSPACE_ROOT / ".venv" / "Scripts" / "python.exe",
            )

    def test_detached_launch_uses_new_console_and_records_process_pid(self):
        process = type("Process", (), {"pid": 4321, "poll": lambda self: None})()
        with (
            mock.patch.object(coagent, "IS_WINDOWS", True, create=True),
            mock.patch.object(coagent.subprocess, "CREATE_NEW_CONSOLE", 16, create=True),
            mock.patch.object(coagent, "_start_server", return_value=False),
            mock.patch.object(coagent.subprocess, "Popen", return_value=process) as popen,
            mock.patch.object(coagent.time, "sleep"),
            mock.patch.object(coagent, "_list_tmux_sessions") as list_sessions,
        ):
            coagent._cmd_agent(
                self.meta, "codex", ["-d", "--no-open", "--label", "Test", "--", "--model", "o4-mini"],
            )

        command = popen.call_args.args[0]
        self.assertEqual(Path(command[0]), coagent.COAGENTSPACE_ROOT / ".venv" / "Scripts" / "python.exe")
        self.assertEqual(popen.call_args.kwargs["creationflags"], 16)
        self.assertEqual(command[-2:], ["--model", "o4-mini"])
        self.assertEqual(
            Path(self.meta["root"], "wrapper-codex-4321.pid").read_text(encoding="utf-8").strip(),
            "4321",
        )
        list_sessions.assert_not_called()

    def test_status_lists_live_wrapper_state_without_tmux(self):
        self.write_state(base="codex", slot=1, name="codex", pid=4321)
        stale_path = Path(self.meta["root"]) / "instance-stale.json"
        stale_path.write_text(json.dumps({"base": "claude", "name": "claude", "pid": 9876}))
        projects_root = Path(self.temp.name) / "projects"
        project_root = projects_root / "demo"
        project_root.mkdir(parents=True)
        (project_root / "meta.json").write_text(json.dumps(self.meta), encoding="utf-8")

        output = io.StringIO()
        with (
            mock.patch.object(coagent, "IS_WINDOWS", True, create=True),
            mock.patch.object(coagent, "PROJECTS_ROOT", projects_root),
            mock.patch.object(coagent, "_server_running", return_value=True),
            mock.patch.object(coagent, "_pid_matches_wrapper", side_effect=lambda pid, *_: pid == 4321),
            mock.patch.object(coagent, "_list_tmux_sessions", side_effect=AssertionError("tmux used")),
            contextlib.redirect_stdout(output),
        ):
            coagent._cmd_status(self.meta)

        self.assertIn("codex", output.getvalue())
        self.assertIn("4321", output.getvalue())
        self.assertNotIn("9876", output.getvalue())

    def test_stop_requests_wrapper_exit_through_windows_helper(self):
        state = {"base": "codex", "slot": 1, "name": "codex", "pid": 4321}
        state_path = self.write_state(**state)
        stop_path = state_path.with_suffix(".stop")
        pid_file = Path(self.meta["root"]) / "wrapper-codex-4321.pid"
        pid_file.write_text("4321\n", encoding="utf-8")

        with (
            mock.patch.object(coagent, "IS_WINDOWS", True, create=True),
            mock.patch.object(coagent, "_find_instance_state", return_value=(state_path, state)),
            mock.patch.object(coagent, "_pid_matches_wrapper", return_value=True),
            mock.patch.object(coagent, "_pid_alive", side_effect=lambda pid: pid == 4321 and not stop_path.exists()),
            mock.patch.object(coagent, "_server_running", return_value=False),
            mock.patch.object(coagent, "_list_tmux_sessions", side_effect=AssertionError("tmux used")),
        ):
            coagent._stop_single_agent(self.meta, "codex")

        self.assertTrue(stop_path.exists())
        self.assertFalse(pid_file.exists())

    def test_restart_reuses_saved_arguments_and_native_windows_launch(self):
        state = {
            "base": "codex", "slot": 1, "name": "codex", "pid": 4321,
            "args": ["--model", "o4-mini"], "cli_session_id": "old-session",
        }
        state_path = self.write_state(**state)
        stop_path = state_path.with_suffix(".stop")
        process = type("Process", (), {"pid": 4322, "poll": lambda self: None, "wait": lambda self: 0})()
        stop_seen = []

        def wrapper_alive(pid):
            if stop_path.exists():
                stop_seen.append(pid)
                return False
            return pid == 4321

        def start_wrapper(*args, **kwargs):
            self.assertFalse(stop_path.exists())
            return process

        with (
            mock.patch.object(coagent, "IS_WINDOWS", True, create=True),
            mock.patch.object(coagent.subprocess, "CREATE_NEW_CONSOLE", 16, create=True),
            mock.patch.object(coagent, "_find_instance_state", return_value=(state_path, state)),
            mock.patch.object(coagent, "_start_server", return_value=False),
            mock.patch.object(coagent, "_pid_matches_wrapper", return_value=True),
            mock.patch.object(coagent, "_pid_alive", side_effect=wrapper_alive),
            mock.patch.object(coagent, "_server_running", return_value=False),
            mock.patch.object(coagent, "_list_tmux_sessions", side_effect=AssertionError("tmux used")),
            mock.patch.object(coagent, "has_manual_session", return_value=False),
            mock.patch.object(coagent.subprocess, "Popen", side_effect=start_wrapper) as popen,
            mock.patch.object(coagent.time, "sleep"),
        ):
            coagent._cmd_restart_agent(self.meta, "codex", [])

        self.assertIn(4321, stop_seen)
        self.assertEqual(popen.call_args.kwargs["creationflags"], 16)
        self.assertIn("--model", popen.call_args.args[0])
        self.assertNotIn("old-session", popen.call_args.args[0])

    def test_server_starts_hidden_and_records_pid(self):
        python = Path(self.temp.name) / "python.exe"
        python.touch()
        process = type("Process", (), {"pid": 9876, "poll": lambda self: None})()

        with (
            mock.patch.object(coagent, "IS_WINDOWS", True),
            mock.patch.object(coagent.subprocess, "CREATE_NO_WINDOW", 0x08000000, create=True),
            mock.patch.object(coagent, "_venv_python", return_value=python),
            mock.patch.object(coagent, "_server_running", return_value=False),
            mock.patch.object(coagent, "_ensure_free_ports", side_effect=lambda meta: meta),
            mock.patch.object(coagent, "_save_meta"),
            mock.patch.object(coagent, "_is_port_open", return_value=True),
            mock.patch.object(coagent.subprocess, "Popen", return_value=process) as popen,
        ):
            self.assertTrue(coagent._start_server(self.meta))

        self.assertEqual(popen.call_args.kwargs["creationflags"], 0x08000000)
        self.assertEqual(
            Path(self.meta["root"], "server.pid").read_text(encoding="utf-8").strip(), "9876",
        )

    def test_restart_all_keeps_two_live_slots_with_the_same_saved_name(self):
        first = self.write_state(base="codex", slot=1, name="codex-2", pid=4321, identity_id="first")
        second = Path(self.meta["root"]) / "instance-second.json"
        second.write_text(json.dumps({
            "base": "codex", "slot": 2, "name": "codex-2", "pid": 4322, "identity_id": "second",
        }), encoding="utf-8")
        registry = Path(self.meta["data_dir"]) / "registry.json"
        registry.write_text(json.dumps({
            "instances": {"research": {"identity_id": "first"}, "codex-2": {"identity_id": "second"}},
        }), encoding="utf-8")

        with (
            mock.patch.object(coagent, "IS_WINDOWS", True),
            mock.patch.object(coagent, "_pid_alive", return_value=True),
            mock.patch.object(coagent, "_pid_matches_wrapper", return_value=True),
            mock.patch.object(coagent, "_stop_single_agent") as stop_agent,
            mock.patch.object(coagent, "_cmd_restart_server"),
            mock.patch.object(coagent, "_cmd_agent") as start_agent,
            mock.patch.object(coagent, "_list_tmux_sessions", side_effect=AssertionError("tmux used")),
        ):
            coagent._cmd_restart_all(self.meta)

        self.assertEqual({call.args[1] for call in stop_agent.call_args_list}, {"research", "codex-2"})
        self.assertEqual({call.kwargs["state_path"] for call in start_agent.call_args_list}, {first, second})

    def test_server_stop_checks_process_identity_before_terminating(self):
        pid_file = Path(self.meta["root"]) / "server.pid"
        pid_file.write_text("9876\n", encoding="utf-8")

        with (
            mock.patch.object(coagent, "IS_WINDOWS", True),
            mock.patch.object(coagent, "_windows_process_matches", return_value=False) as matches,
            mock.patch.object(coagent, "_stop_windows_process") as stop_process,
        ):
            coagent._stop_server(self.meta)

        matches.assert_called_once_with(9876, [
            str(coagent.SRC_DIR / "run.py"), "--data-dir", self.meta["data_dir"],
        ])
        stop_process.assert_not_called()
        self.assertFalse(pid_file.exists())


if __name__ == "__main__":
    unittest.main()
