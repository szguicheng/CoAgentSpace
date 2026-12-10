import json
import os
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from config_loader import load_config
from registry import RuntimeRegistry
from wrapper import ROOT, _apply_mcp_inject, _build_provider_launch


RUNTIME_PATH = Path(".agents/plugins/coagentspace-runtime")
LEGACY_RUNTIME_PATH = Path(".agents/plugins/agentchattr-runtime")


class AntigravityWorkspaceTests(unittest.TestCase):
    def test_room_rejects_second_registration_before_tmux_exists(self):
        with tempfile.TemporaryDirectory() as temp:
            project_a = RuntimeRegistry(str(Path(temp) / "a"))
            project_b = RuntimeRegistry(str(Path(temp) / "b"))
            for room in (project_a, project_b):
                room.seed({"antigravity": {}})

            self.assertIsNotNone(project_a.register("antigravity"))
            self.assertTrue(project_a.register("antigravity") is None)
            self.assertIsNotNone(project_b.register("antigravity"))

    def test_launch_and_token_refresh_use_worktree_plugin(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            repo = root / "repo"
            project = root / "worktree"
            subprocess.run(["git", "init", "-q", str(repo)], check=True)
            subprocess.run(
                ["git", "-C", str(repo), "-c", "user.name=Test", "-c",
                 "user.email=test@example.com", "commit", "--allow-empty", "-qm", "initial"],
                check=True,
            )
            subprocess.run(["git", "-C", str(repo), "worktree", "add", "-qb",
                            "test-worktree", str(project)], check=True)
            (project / ".gitignore").write_text("keep-me\n", encoding="utf-8")
            legacy = root / ".gemini/config/mcp_config.json"
            legacy.parent.mkdir(parents=True)
            original = {"mcpServers": {
                "agentchattr": {"url": "http://127.0.0.1:8200/mcp"},
                "coagentspace": {"httpUrl": "http://127.0.0.1:8320/mcp"},
                "other": {"command": "other"},
            }, "keep": True}
            legacy.write_text(json.dumps(original), encoding="utf-8")
            agent_cfg = load_config(ROOT)["agents"]["antigravity"]
            mcp_cfg = {"http_port": 8320}

            with patch.dict(os.environ, {"HOME": str(root), "USERPROFILE": str(root)}):
                _, _, _, config_path = _build_provider_launch(
                    "antigravity", agent_cfg, "antigravity", root / "data", None, [], {},
                    token="first", mcp_cfg=mcp_cfg, project_dir=project,
                )
                self.assertEqual(config_path, project / RUNTIME_PATH / "mcp_config.json")
                self.assertEqual(self.read_json(config_path)["mcpServers"]["coagentspace"]["headers"],
                                 {"Authorization": "Bearer first"})
                _apply_mcp_inject(
                    agent_cfg, "antigravity", root / "data", None,
                    token="second", mcp_cfg=mcp_cfg, project_dir=project,
                )

            self.assertEqual(self.read_json(config_path.parent / "plugin.json"),
                             {"name": "coagentspace-runtime"})
            entry = self.read_json(config_path)["mcpServers"]["coagentspace"]
            self.assertEqual((entry["type"], entry["url"], entry["headers"]),
                             ("http", "http://127.0.0.1:8320/mcp", {"Authorization": "Bearer second"}))
            self.assertEqual(self.read_json(legacy),
                             {"mcpServers": {"other": {"command": "other"}}, "keep": True})
            self.assertEqual((project / ".gitignore").read_text("utf-8"), "keep-me\n")
            exclude = (repo / ".git/info/exclude").read_text("utf-8")
            self.assertEqual(exclude.splitlines().count(f"{RUNTIME_PATH.as_posix()}/"), 1)
            subprocess.run(["git", "-C", str(project), "check-ignore", "-q", str(config_path)],
                           check=True)

    def test_cleanup_prunes_only_the_runtime_plugin_and_empty_parents(self):
        from agy_workspace import cleanup_workspace_plugin

        with tempfile.TemporaryDirectory() as temp:
            project = Path(temp)
            plugin = project / RUNTIME_PATH
            plugin.mkdir(parents=True)
            (plugin / "plugin.json").write_text("{}", encoding="utf-8")
            other = project / ".agents/plugins/other"
            other.mkdir()
            cleanup_workspace_plugin(project)
            self.assertFalse(plugin.exists())
            self.assertTrue(other.is_dir())
            other.rmdir()
            plugin.mkdir()
            cleanup_workspace_plugin(project)
            self.assertFalse((project / ".agents").exists())

    def test_cleanup_removes_legacy_and_current_plugins_but_preserves_other_plugins(self):
        from agy_workspace import cleanup_workspace_plugin

        with tempfile.TemporaryDirectory() as temp:
            project = Path(temp)
            for path in (RUNTIME_PATH, LEGACY_RUNTIME_PATH):
                plugin = project / path
                plugin.mkdir(parents=True)
                (plugin / "plugin.json").write_text("{}", encoding="utf-8")
            other = project / ".agents/plugins/other"
            other.mkdir()

            cleanup_workspace_plugin(project)

            self.assertFalse((project / RUNTIME_PATH).exists())
            self.assertFalse((project / LEGACY_RUNTIME_PATH).exists())
            self.assertTrue(other.is_dir())

    def test_prepare_removes_stale_legacy_plugin(self):
        from agy_workspace import prepare_workspace_plugin

        with tempfile.TemporaryDirectory() as temp:
            project = Path(temp)
            legacy = project / LEGACY_RUNTIME_PATH
            legacy.mkdir(parents=True)
            (legacy / "plugin.json").write_text("{}", encoding="utf-8")

            prepare_workspace_plugin(project)

            self.assertFalse(legacy.exists())
            self.assertTrue((project / RUNTIME_PATH / "plugin.json").exists())
            self.assertEqual(self.read_json(project / RUNTIME_PATH / "plugin.json"),
                             {"name": "coagentspace-runtime"})

    def test_legacy_global_cleanup_removes_only_matching_old_and_new_names(self):
        from agy_workspace import cleanup_legacy_mcp_config

        with tempfile.TemporaryDirectory() as temp:
            home = Path(temp)
            config = home / ".gemini/config/mcp_config.json"
            config.parent.mkdir(parents=True)
            config.write_text(json.dumps({"mcpServers": {
                "agentchattr": {"url": "http://127.0.0.1:8200/mcp"},
                "coagentspace": {"httpUrl": "http://127.0.0.1:8320/mcp"},
                "other": {"command": "other"},
            }}), encoding="utf-8")

            with patch.object(Path, "home", return_value=home):
                cleanup_legacy_mcp_config(8320)

            self.assertEqual(self.read_json(config), {"mcpServers": {
                "agentchattr": {"url": "http://127.0.0.1:8200/mcp"},
                "other": {"command": "other"},
            }})

    def test_failed_first_config_write_removes_partial_plugin(self):
        with tempfile.TemporaryDirectory() as temp:
            project = Path(temp)
            agent_cfg = load_config(ROOT)["agents"]["antigravity"]
            with patch("wrapper._write_json_mcp_settings", side_effect=OSError("disk full")):
                with self.assertRaisesRegex(OSError, "disk full"):
                    _apply_mcp_inject(
                        agent_cfg, "antigravity", project / "data", None,
                        token="first", project_dir=project,
                    )
            self.assertFalse((project / RUNTIME_PATH).exists())

    @staticmethod
    def read_json(path):
        return json.loads(path.read_text("utf-8"))
