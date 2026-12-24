import contextlib
import io
import json
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock


ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "desktop"))
import bridge  # noqa: E402
from registry import RuntimeRegistry


class DesktopBridgeTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.temp_root = Path(self.tmp.name)
        self.repo = self.temp_root / "bundle"
        self.repo.mkdir()
        self.project = self.temp_root / "project with spaces"
        self.project.mkdir()
        self.projects = self.temp_root / "runtime" / "projects"
        self.config = self.repo / "config.toml"
        self.config.write_text(
            '[agents.codex]\ncommand = "codex"\nlabel = "Codex"\n', encoding="utf-8"
        )
        (self.repo / "config.local.toml").write_text(
            '[agents.local_qwen]\ntype = "api"\nbase_url = "http://127.0.0.1:8189/v1"\n'
            'model = "qwen3-4b"\nlabel = "Local Qwen"\n', encoding="utf-8"
        )
        self.repo_patcher = mock.patch.object(bridge, "ROOT", self.repo)
        self.repo_patcher.start()
        self.addCleanup(self.repo_patcher.stop)
        self.projects_patcher = mock.patch.object(bridge.coagent, "PROJECTS_ROOT", self.projects)
        self.projects_patcher.start()
        self.addCleanup(self.projects_patcher.stop)

    def _save_project(self):
        meta = bridge.coagent._load_or_init_meta(self.project)
        bridge.coagent._save_meta(meta)
        return meta

    def test_list_keeps_offline_project_but_skips_unmatched_reclaimable_entry(self):
        meta = self._save_project()
        registry_path = Path(meta["data_dir"]) / "registry.json"
        registry_path.write_text(json.dumps({
            "instances": {
                "codex-1": {
                    "name": "codex-1", "base": "codex", "slot": 1,
                    "label": "Reviewer", "token": "must-not-escape",
                }
            },
            "reclaimable": {
                "antigravity": {"name": "antigravity", "base": "antigravity", "slot": 1,
                                "identity_id": "missing", "label": "Antigravity"}
            },
        }), encoding="utf-8")

        stdout = io.StringIO()
        with mock.patch.object(bridge.shutil, "which", return_value="/usr/bin/codex"), \
             contextlib.redirect_stdout(stdout):
            code = bridge.main(["list"])

        self.assertEqual(code, 0)
        result = json.loads(stdout.getvalue())
        self.assertEqual(len(result["projects"]), 1)
        project = result["projects"][0]
        self.assertEqual(project["path"], str(self.project.resolve()))
        self.assertFalse(project["running"])
        self.assertEqual(project["agents"], [{
            "name": "codex-1", "base": "codex", "label": "Reviewer", "state": "offline"
        }])
        self.assertNotIn("must-not-escape", stdout.getvalue())
        providers = {row["name"]: row for row in result["providers"]}
        self.assertEqual(providers["local_qwen"]["type"], "api")
        self.assertTrue(providers["local_qwen"]["available"])

    def test_quota_windows_are_remaining_percentages_not_context(self):
        footer = bridge.agent_quota._footer
        self.assertEqual(footer("codex", "Context 81% left · weekly 66% left"), {"weekly": 66})
        self.assertEqual(footer("claude", "[Opus] | 📁 demo | 订阅余量 Session 0% (1h) 周 47%"), {"5h": 0, "weekly": 47})
        self.assertEqual(footer("claude", "[Opus] | 📁 demo\n██ 90% | 900k/1m"), {})
        self.assertEqual(footer("antigravity", "[Neon] | 📁 demo | 额度 5h 8% weekly 33%"), {"5h": 8, "weekly": 33})

    def test_agy_recovers_clipped_weekly_quota_without_overwriting_pane(self):
        cache = self.temp_root / "quota.json"
        agent = {"name": "antigravity", "base": "antigravity", "slot": 1, "tmux_session": "room-antigravity"}
        cache.write_text(json.dumps({"observed_at": 100, "buckets": [
            {"name": "gemini-5h", "remaining_percent": 95, "reset_at": 100},
            {"name": "gemini-weekly", "remaining_percent": 59, "reset_at": 100},
        ]}))
        with mock.patch.dict("os.environ", AGY_QUOTA_CACHE_FILE=str(cache)), \
             mock.patch.object(bridge.agent_quota.time, "time", return_value=165), \
             mock.patch.object(bridge.subprocess, "check_output") as capture:
            def read(line):
                capture.return_value = "[Neon] | 📁 demo | 额度 " + line
                return bridge.agent_quota.remaining(agent, "room-", "demo")

            self.assertEqual(read("5h 95% weekly"), {"5h": 95, "weekly": 59})
            self.assertEqual(read("5h 0% weekly 57%"), {"5h": 0, "weekly": 57})
            self.assertEqual(read("5h 40% weekly"), {"5h": 40})
            with mock.patch.object(bridge.agent_quota.time, "time", return_value=700):
                self.assertEqual(read("5h 95% weekly"), {"5h": 95, "weekly": 59})
                self.assertEqual(read("5h 40% weekly"), {"5h": 40})

    def test_restart_server_requires_ownership_and_only_restarts_the_server(self):
        self._save_project()
        args = ["restart-server", str(self.project)]
        with mock.patch.object(bridge, "_run_coagent") as run:
            with self.assertRaises(bridge.BridgeError):
                bridge._dispatch(args)
            run.assert_not_called()
            with mock.patch.object(bridge, "_owned_server", return_value=True), \
                    mock.patch.object(bridge, "_read_status", return_value={}):
                self.assertTrue(bridge._dispatch(args)["running"])
            run.assert_called_once_with(self.project.resolve(), ["restart", "server"], "restart-server")

    def test_restart_after_crash_keeps_other_agent_restartable(self):
        meta = self._save_project()
        registry = RuntimeRegistry(meta["data_dir"])
        registry.seed({"codex": {}, "claude": {}})
        for name in ("codex", "claude"):
            instance = registry.register(name)
            state = {k: instance[k] for k in ("name", "base", "slot", "identity_id")}
            bridge.coagent._write_instance_state(Path(meta["root"]) / f"instance-{name}.json", state)
        registry.rename("claude", "reviewer")

        registry = RuntimeRegistry(meta["data_dir"])
        registry.seed({"codex": {}, "claude": {}})
        self.assertEqual(len(bridge._agent_rows(meta, {})), 2)
        registry.register("codex", slot=1)
        rows = bridge._agent_rows(meta, {"codex": {"available": True}})
        self.assertEqual([(r["name"], r["state"]) for r in rows],
                         [("reviewer", "offline"), ("codex", "ready")])
        self.assertEqual(bridge._registered_target(meta, "reviewer"), "reviewer")
        self.assertNotIn("reviewer", bridge.coagent._registry_instances(meta))
        registry.register("claude", slot=1, name="reviewer")
        registry.deregister("reviewer")
        self.assertEqual(list(bridge._registry_entries(meta)), ["codex"])

    def test_running_server_status_uses_session_token_only_after_pid_check(self):
        meta = self._save_project()
        class FakeResponse:
            def __init__(self, body):
                self.body = body

            def __enter__(self):
                return self

            def __exit__(self, *args):
                return False

            def read(self, size):
                return self.body

        response_html = FakeResponse(b'<script>window.__SESSION_TOKEN__="local-secret";</script>')
        response_json = FakeResponse(b'{"codex-1":{"available":true,"busy":true,"label":"Codex 1"}}')

        class FakeOpener:
            requests = []

            def open(self, request, timeout):
                self.requests.append((request, timeout))
                return [response_html, response_json][len(self.requests) - 1]

        opener = FakeOpener()
        opener_factory = mock.patch.object(bridge.urllib.request, "build_opener", return_value=opener)
        with opener_factory, \
             mock.patch.object(bridge.coagent, "_read_pid", return_value=71), \
             mock.patch.object(bridge.coagent, "_pid_alive", return_value=True), \
             mock.patch.object(bridge.subprocess, "run", return_value=SimpleNamespace(
                 returncode=0,
                 stdout=f"/usr/bin/python {self.repo / 'src' / 'run.py'} --data-dir {meta['data_dir']} --port {meta['port']}",
             )), \
             mock.patch.object(bridge.coagent, "_is_port_open", return_value=True):
            status = bridge._read_status(meta) if bridge._owned_server(meta) else None

        self.assertEqual(status["codex-1"]["busy"], True)
        self.assertEqual(len(opener.requests), 2)
        self.assertEqual(opener.requests[0][0].full_url, f"http://127.0.0.1:{meta['port']}/")
        self.assertEqual(opener.requests[1][0].get_header("X-session-token"), "local-secret")

    def test_start_passes_a_fixed_argument_vector_and_emits_json_only(self):
        stdout = io.StringIO()
        run = mock.patch.object(bridge.subprocess, "run", return_value=SimpleNamespace(returncode=0))
        with mock.patch.object(bridge.shutil, "which", return_value="/usr/bin/codex"), \
             run as run_mock, contextlib.redirect_stdout(stdout):
            code = bridge.main(["start", str(self.project), "codex"])

        self.assertEqual(code, 0)
        self.assertEqual(json.loads(stdout.getvalue()), {"ok": True})
        command = run_mock.call_args.args[0]
        self.assertEqual(command[-5:], ["-C", str(self.project.resolve()), "codex", "-d", "--no-open"])
        self.assertNotIn("shell", run_mock.call_args.kwargs)

    def test_failures_do_not_echo_child_stderr_or_token(self):
        run = mock.patch.object(
            bridge.subprocess, "run",
            return_value=SimpleNamespace(returncode=1, stderr=b"token=private-secret"),
        )
        with run:
            with self.assertRaises(bridge.BridgeError) as raised:
                bridge._run_coagent(self.project, ["codex", "-d", "--no-open"], "start", "codex")
        self.assertNotIn("private-secret", str(raised.exception))


if __name__ == "__main__":
    unittest.main()
