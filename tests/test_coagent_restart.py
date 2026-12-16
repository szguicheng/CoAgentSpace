import tests  # noqa: F401
import json
import tempfile
import unittest
from unittest import mock
from pathlib import Path

import coagent


class CoAgentRestartTests(unittest.TestCase):
    def setUp(self):
        self.enterContext(mock.patch.object(coagent, "IS_WINDOWS", False))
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

    def write_state(self, launch_id, **fields):
        path = Path(self.meta["root"]) / f"instance-{launch_id}.json"
        path.write_text(json.dumps(fields))
        return path

    def test_server_start_rejects_a_process_that_already_exited(self):
        process = type("Process", (), {"pid": 4321, "poll": lambda self: 1})()
        with (
            mock.patch.object(coagent, "_server_running", return_value=False),
            mock.patch.object(coagent, "_ensure_free_ports", side_effect=lambda value: value),
            mock.patch.object(coagent, "_save_meta"),
            mock.patch.object(Path, "exists", return_value=True),
            mock.patch.object(coagent.subprocess, "Popen", return_value=process),
        ):
            with self.assertRaises(SystemExit):
                coagent._start_server(self.meta)

    def test_base_name_selects_slot_one_after_registry_renames_it(self):
        slot1_path = self.write_state(
            "slot1", base="codex", slot=1, name="codex-1",
            identity_id="id-one", tmux_session="coagentspace-demo-codex",
        )
        self.write_state(
            "slot2", base="codex", slot=2, name="codex-2",
            identity_id="id-two", tmux_session="coagentspace-demo-codex-2",
        )

        found = coagent._find_instance_state(self.meta, "codex")

        self.assertEqual(found[0], slot1_path)
        self.assertEqual(found[1]["identity_id"], "id-one")

    def test_numbered_name_selects_its_exact_slot(self):
        slot1_path = self.write_state(
            "slot1", base="codex", slot=1, name="codex-1",
            identity_id="id-one", tmux_session="coagentspace-demo-codex",
        )
        slot2_path = self.write_state(
            "slot2", base="codex", slot=2, name="codex-2",
            identity_id="id-two", tmux_session="coagentspace-demo-codex-2",
        )

        found = coagent._find_instance_state(self.meta, "codex-2")

        self.assertEqual(found[0], slot2_path)
        self.assertEqual(found[1]["identity_id"], "id-two")
        self.assertNotEqual(found[0], slot1_path)

    def test_live_registry_identity_wins_over_older_saved_records_for_same_slot(self):
        older_path = self.write_state(
            "older", base="codex", slot=1, name="codex-1",
            identity_id="old-id", tmux_session="coagentspace-demo-codex",
        )
        current_path = self.write_state(
            "current", base="codex", slot=1, name="codex-1",
            identity_id="current-id", tmux_session="coagentspace-demo-codex-1",
        )
        registry = Path(self.meta["data_dir"]) / "registry.json"
        registry.write_text(json.dumps({
            "instances": {
                "codex-1": {
                    "base": "codex", "slot": 1, "identity_id": "current-id",
                    "tmux_session": "coagentspace-demo-codex-1", "wrapper_pid": 1234,
                }
            },
            "reclaimable": {},
        }))

        found = coagent._find_instance_state(self.meta, "codex")

        self.assertEqual(found[0], current_path)
        self.assertNotEqual(found[0], older_path)

    def test_saved_options_are_reused_as_wrapper_launch_arguments(self):
        arguments = coagent._stored_agent_args({
            "detach": True,
            "label": "Research Codex",
            "no_restart": True,
            "args": ["--model", "o4-mini"],
        })

        self.assertEqual(
            arguments,
            ["-d", "--label", "Research Codex", "--no-restart", "--", "--model", "o4-mini"],
        )

    def test_restart_new_drops_cli_session_id_but_keeps_saved_options(self):
        path = self.write_state("current", base="codex", slot=1, name="codex",
                                cli_session_id="old-session", args=["--model", "o4-mini"])
        with (
            mock.patch.object(coagent, "_start_server"),
            mock.patch.object(coagent, "_stop_single_agent"),
            mock.patch.object(coagent, "_cmd_agent") as launch,
        ):
            coagent._cmd_restart_agent(self.meta, "codex", ["--new"])

        self.assertEqual(launch.call_args.args[2], ["--", "--model", "o4-mini"])
        self.assertEqual(launch.call_args.kwargs["state_path"], path)
        self.assertNotIn("cli_session_id", launch.call_args.kwargs["restart_state"])

    def test_pid_must_belong_to_this_agent_and_project(self):
        command = (
            f"/opt/python /coagentspace/wrapper.py codex --data-dir {self.meta['data_dir']} "
            "--port 18321"
        )
        process = type("Process", (), {"returncode": 0, "stdout": command})()
        with mock.patch.object(coagent.subprocess, "run", return_value=process):
            self.assertTrue(coagent._pid_matches_wrapper(4321, "codex", self.meta))
            self.assertFalse(coagent._pid_matches_wrapper(4321, "claude", self.meta))

    def test_restart_does_not_signal_a_sibling_that_reused_the_old_pid(self):
        self.write_state("old", base="codex", name="codex-2", slot=2, pid=4321)
        sibling = self.write_state("other", base="codex", name="codex", slot=1, pid=4321)
        argv = ["wrapper.py", "codex", "--data-dir", self.meta["data_dir"],
                "--launcher-state", str(sibling)]
        with (
            mock.patch.object(coagent, "_process_argv", return_value=argv),
            mock.patch.object(coagent, "_pid_alive", return_value=True),
            mock.patch.object(coagent.os, "kill", side_effect=AssertionError("signalled sibling")),
            mock.patch.object(coagent, "_start_server"),
            mock.patch.object(coagent, "_cmd_agent"),
        ):
            coagent._cmd_restart_agent(self.meta, "codex-2", [])

    def test_legacy_wrapper_arguments_are_recovered_from_its_command_line(self):
        process = type("Process", (), {
            "returncode": 0,
            "stdout": (
                "/opt/python /coagentspace/wrapper.py codex --cwd /project "
                f"--data-dir {self.meta['data_dir']} --label Research --no-restart "
                "-- -m gpt-5.4 --model opus"),
        })()

        with mock.patch.object(coagent.subprocess, "run", return_value=process):
            options = coagent._legacy_launch_options(4321, "codex", self.meta)

        self.assertEqual(options["args"], ["-m", "gpt-5.4", "--model", "opus"])
        self.assertEqual(options["label"], "Research")
        self.assertTrue(options["no_restart"])

    def test_restart_command_preserves_custom_identity_and_exact_terminal(self):
        state_path = Path(self.meta["root"]) / "instance-restart.json"
        command = coagent._wrapper_command(
            self.meta,
            "codex",
            state_path,
            ["--model", "o4-mini"],
            label="Research",
            no_restart=True,
            restart_state={
                "base": "codex",
                "slot": 2,
                "name": "codex-rsi",
                "tmux_session": "coagentspace-demo-codex-rsi",
            },
        )

        self.assertIn("--launcher-state", command)
        self.assertIn(str(state_path), command)
        self.assertIn("--restart-slot", command)
        self.assertIn("2", command)
        self.assertIn("--restart-name", command)
        self.assertIn("codex-rsi", command)
        self.assertIn("--tmux-session-name", command)
        self.assertIn("coagentspace-demo-codex-rsi", command)
        self.assertEqual(command[-3:], ["--", "--model", "o4-mini"])

    def test_legacy_fallback_does_not_assign_a_sibling_pid_without_registry_binding(self):
        registry = Path(self.meta["data_dir"]) / "registry.json"
        registry.write_text(json.dumps({
            "instances": {
                "codex-1": {"base": "codex", "slot": 1, "identity_id": "one"},
                "codex-2": {"base": "codex", "slot": 2, "identity_id": "two"},
            },
            "reclaimable": {},
        }))
        pid_file = Path(self.meta["root"]) / "wrapper-codex-101.pid"
        pid_file.write_text("101\n")

        with (
            mock.patch.object(coagent, "_list_tmux_sessions", return_value=[
                "coagentspace-demo-codex", "coagentspace-demo-codex-2",
            ]),
            mock.patch.object(coagent, "_live_wrapper_pids", return_value=[101]),
            mock.patch.object(coagent, "_pid_matches_wrapper", return_value=True),
            mock.patch.object(coagent, "_pid_alive", return_value=True),
        ):
            state = coagent._legacy_instance_state(self.meta, "codex-2")

        self.assertEqual(state["tmux_session"], "coagentspace-demo-codex-2")
        self.assertIsNone(state["pid"])

    def test_stop_kills_only_the_selected_instance_session(self):
        selected = "coagentspace-demo-codex"
        other = "coagentspace-demo-codex-2"
        sessions = {selected, other}
        killed = []

        def fake_run(command, **_kwargs):
            if command[:3] == ["tmux", "kill-session", "-t"]:
                killed.append(command[3].removeprefix("="))
                sessions.discard(command[3].removeprefix("="))

        state = {
            "base": "codex", "slot": 1, "name": "codex-1",
            "tmux_session": selected, "pid": None, "identity_id": None,
        }
        with (
            mock.patch.object(coagent, "_list_tmux_sessions", side_effect=lambda *_: list(sessions)),
            mock.patch.object(coagent.subprocess, "run", side_effect=fake_run),
            mock.patch.object(coagent.time, "sleep"),
        ):
            coagent._stop_single_agent(self.meta, "codex", state)

        self.assertEqual(killed, [selected])
        self.assertIn(other, sessions)

    def test_restart_all_stops_live_agents_before_server_then_starts_detached(self):
        live = self.write_state("live", base="claude", name="claude", pid=111,
                                tmux_session="coagentspace-demo-claude", cli_session_id="cli-one")
        self.write_state("stale", base="codex", name="codex", pid=222,
                         tmux_session="coagentspace-demo-codex")
        calls = []
        with (
            mock.patch.object(coagent, "_list_tmux_sessions", return_value=["coagentspace-demo-claude"]),
            mock.patch.object(coagent, "_pid_alive", return_value=False),
            mock.patch.object(coagent, "_cmd_restart_server", side_effect=lambda meta: calls.append("server")),
            mock.patch.object(coagent, "_stop_single_agent",
                              side_effect=lambda meta, name, state: calls.append(("stop", name))),
            mock.patch.object(coagent, "_cmd_agent",
                              side_effect=lambda meta, base, args, **kw: calls.append(
                                  ("start", base, kw["state_path"], kw["defaults"]["detach"],
                                   kw["restart_state"]["cli_session_id"]))),
        ):
            coagent._cmd_restart_all(self.meta)

        self.assertEqual(calls, [("stop", "claude"), "server", ("start", "claude", live, True, "cli-one")])

    def test_restart_all_restarts_each_agent_once_despite_stale_duplicates(self):
        self.write_state("stale", base="codex", name="codex", pid=222,
                         tmux_session="coagentspace-demo-codex")
        live = self.write_state("live", base="codex", name="codex", pid=111,
                                tmux_session="coagentspace-demo-codex")
        started = []
        with (
            mock.patch.object(coagent, "_list_tmux_sessions", return_value=["coagentspace-demo-codex"]),
            mock.patch.object(coagent, "_pid_alive", side_effect=lambda pid: pid == 111),
            mock.patch.object(coagent, "_pid_matches_wrapper", return_value=True),
            mock.patch.object(coagent, "_cmd_restart_server"),
            mock.patch.object(coagent, "_stop_single_agent"),
            mock.patch.object(coagent, "_cmd_agent",
                              side_effect=lambda meta, base, args, **kw: started.append(kw["state_path"])),
        ):
            coagent._cmd_restart_all(self.meta)

        self.assertEqual(started, [live])

    def test_exact_custom_alias_selects_its_state(self):
        custom_path = self.write_state(
            "custom", base="codex", slot=2, name="codex-rsi",
            identity_id="id-custom", tmux_session="coagentspace-demo-codex-rsi",
        )
        self.write_state(
            "slot1", base="codex", slot=1, name="codex",
            identity_id="id-one", tmux_session="coagentspace-demo-codex",
        )

        found = coagent._find_instance_state(self.meta, "codex-rsi")

        self.assertEqual(found[0], custom_path)
        self.assertEqual(found[1]["identity_id"], "id-custom")


if __name__ == "__main__":
    unittest.main()
