import tests  # noqa: F401
import contextlib
import io
import json
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import coagent


class CoagentAntigravityLaunchTests(unittest.TestCase):
    def setUp(self):
        self.enterContext(mock.patch.object(coagent, "IS_WINDOWS", False))
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.meta = {
            "root": str(self.root / "project-b" / "state"),
            "data_dir": str(self.root / "project-b" / "state" / "data"),
            "upload_dir": str(self.root / "project-b" / "state" / "uploads"),
            "session_prefix": "project-b",
            "port": 18322,
            "mcp_http_port": 18822,
            "mcp_sse_port": 19322,
            "project_dir": str(self.root / "project-b"),
            "project_id": "project-b-1234",
            "title": "project-b",
        }
        Path(self.meta["root"]).mkdir(parents=True)
        Path(self.meta["data_dir"]).mkdir()
        Path(self.meta["upload_dir"]).mkdir()

    def launch_detached(self, project_meta, args=None):
        process = type("Process", (), {"pid": 4321, "poll": lambda self: None})()
        with (
            mock.patch.object(coagent, "_start_server", return_value=False),
            mock.patch.object(coagent.subprocess, "Popen", return_value=process) as popen,
            mock.patch.object(coagent.time, "sleep"),
        ):
            coagent._cmd_agent(project_meta, "agy", args or ["-d", "--no-open"])
        return popen

    def test_project_b_can_start_while_project_a_antigravity_is_running(self):
        projects_root = self.root / "projects"
        project_a_root = projects_root / "project-a"
        project_a_root.mkdir(parents=True)
        project_a = {
            "root": str(project_a_root),
            "data_dir": str(project_a_root / "data"),
            "upload_dir": str(project_a_root / "uploads"),
            "session_prefix": "project-a",
            "port": 18321,
            "mcp_http_port": 18821,
            "mcp_sse_port": 19321,
            "project_dir": str(self.root / "project-a"),
            "project_id": "project-a-1234",
            "title": "project-a",
        }
        (project_a_root / "meta.json").write_text(json.dumps(project_a))

        def sessions(prefix=None):
            all_sessions = ["coagentspace-project-a-antigravity"]
            return [s for s in all_sessions if prefix is None or s.startswith(prefix)]

        with (
            mock.patch.object(coagent, "PROJECTS_ROOT", projects_root),
            mock.patch.object(coagent, "_list_tmux_sessions", side_effect=sessions),
            mock.patch.object(coagent, "_stop_single_agent") as stop_agent,
        ):
            popen = self.launch_detached(self.meta, ["-d", "--no-open"])

        popen.assert_called_once()
        stop_agent.assert_not_called()

    def test_same_project_duplicate_antigravity_is_rejected(self):
        session = f"coagentspace-{self.meta['session_prefix']}-antigravity"
        with (
            mock.patch.object(coagent, "_start_server") as start_server,
            mock.patch.object(coagent.subprocess, "Popen") as popen,
            mock.patch.object(coagent, "_list_tmux_sessions", return_value=[session]),
            contextlib.redirect_stdout(io.StringIO()) as output,
        ):
            coagent._cmd_agent(self.meta, "agy", ["-d", "--no-open"])

        self.assertIn("already running in this project", output.getvalue())
        start_server.assert_not_called()
        popen.assert_not_called()

    def test_stopping_antigravity_removes_its_workspace_and_global_entry(self):
        with (
            mock.patch.object(coagent, "_find_instance_state", return_value=None),
            mock.patch.object(coagent, "_legacy_instance_state", return_value={
                "base": "antigravity", "name": "antigravity", "pid": None,
                "tmux_session": None, "legacy_pids": [],
            }),
            mock.patch.object(coagent, "_list_tmux_sessions", return_value=[]),
            mock.patch.object(coagent, "cleanup_workspace_plugin") as cleanup_plugin,
            mock.patch.object(coagent, "cleanup_legacy_mcp_config") as cleanup_global,
        ):
            coagent._cmd_stop_agent(self.meta, "agy")

        cleanup_plugin.assert_called_once_with(Path(self.meta["project_dir"]))
        cleanup_global.assert_called_once_with(self.meta["mcp_http_port"])

    def test_stopping_project_removes_runtime_plugin(self):
        with (
            mock.patch.object(coagent, "_list_tmux_sessions", return_value=[]),
            mock.patch.object(coagent.subprocess, "run"),
            mock.patch.object(coagent, "_stop_server"),
            mock.patch.object(coagent, "cleanup_workspace_plugin") as cleanup_plugin,
            mock.patch.object(coagent, "cleanup_legacy_mcp_config") as cleanup_global,
        ):
            coagent._stop_project(self.meta)

        cleanup_plugin.assert_called_once_with(Path(self.meta["project_dir"]))
        cleanup_global.assert_called_once_with(self.meta["mcp_http_port"])

    def test_stopping_project_cleans_only_its_coagentspace_mcp_port(self):
        config = self.root / ".gemini/config/mcp_config.json"
        config.parent.mkdir(parents=True)
        data = {"mcpServers": {
            "coagentspace": {"url": "http://127.0.0.1:18823/mcp"},
            "other": {"command": "other"},
        }}
        config.write_text(json.dumps(data))
        with (
            mock.patch.object(Path, "home", return_value=self.root),
            mock.patch.object(coagent, "_list_tmux_sessions", return_value=[]),
            mock.patch.object(coagent.subprocess, "run"),
            mock.patch.object(coagent, "_stop_server"),
        ):
            coagent._stop_project(self.meta)
            self.assertEqual(json.loads(config.read_text()), data)

            data["mcpServers"]["coagentspace"]["url"] = (
                f"http://127.0.0.1:{self.meta['mcp_http_port']}/mcp"
            )
            config.write_text(json.dumps(data))
            coagent._stop_project(self.meta)

        self.assertEqual(json.loads(config.read_text()), {"mcpServers": {"other": {"command": "other"}}})

    def test_help_describes_one_antigravity_instance_per_project(self):
        with contextlib.redirect_stdout(io.StringIO()) as output:
            coagent._print_help()

        self.assertIn("one instance per project", output.getvalue())


if __name__ == "__main__":
    unittest.main()
