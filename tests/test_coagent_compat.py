import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import coagent
import config_loader


class CoAgentCompatibilityTests(unittest.TestCase):
    def test_environment_precedence(self):
        with patch.dict(os.environ, {"AGENTCHATTR_PORT": "18100"}, clear=True):
            self.assertEqual(config_loader.load_config()["server"]["port"], 18100)
            os.environ["COAGENTSPACE_PORT"] = "18200"
            self.assertEqual(config_loader.load_config()["server"]["port"], 18200)
            config_loader.apply_cli_overrides(["coagent", "--port", "18300"])
            self.assertEqual(config_loader.load_config()["server"]["port"], 18300)

    def test_legacy_entry_point_forwards_to_coagent(self):
        root = Path(__file__).resolve().parents[1]
        expected = subprocess.check_output([sys.executable, str(root / "coagent.py"), "--help"])
        with tempfile.TemporaryDirectory() as tmp:
            legacy = Path(tmp) / "chattr"
            legacy.symlink_to(root / "chattr.py")
            actual = subprocess.check_output([sys.executable, str(legacy), "--help"])
        self.assertEqual(actual, expected)
        self.assertIn(b"coagent [-C", actual)

    def test_restart_migrates_saved_tmux_name(self):
        meta = {
            "port": 18300, "mcp_http_port": 18800, "mcp_sse_port": 19300,
            "project_dir": "/project", "data_dir": "/data", "upload_dir": "/uploads",
            "session_prefix": "project",
        }
        old_name = "agentchattr-project-codex-review"
        state = {"name": "codex-review", "slot": 1, "tmux_session": old_name}
        with patch.object(coagent, "_list_tmux_sessions", return_value=[old_name]):
            with patch.object(coagent.os, "execvp") as attach:
                coagent._cmd_attach(meta, "codex")
        attach.assert_called_once_with("tmux", ["tmux", "attach-session", "-t", "=" + old_name])
        cmd = coagent._wrapper_command(meta, "codex", Path("/state.json"), [], restart_state=state)
        self.assertEqual(cmd[cmd.index("--tmux-session-name") + 1], "coagentspace-project-codex-review")
