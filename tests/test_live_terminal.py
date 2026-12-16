import tests  # noqa: F401
import asyncio
import tempfile
import unittest
from unittest.mock import AsyncMock, Mock, patch
from subprocess import CompletedProcess

from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

import app
import mcp_bridge
from cli_session import CliSession
from registry import RuntimeRegistry
from wrapper_unix import run_agent


class LiveTerminalTests(unittest.TestCase):
    _routes = tuple(app.app.router.routes)

    def setUp(self):
        workspace = tempfile.TemporaryDirectory()
        self.addCleanup(workspace.cleanup)
        test_app = app.FastAPI()
        test_app.router.routes.extend(self._routes)
        for attr in ("session_token", "config", "registry", "retry_watchdog", "store", "router"):
            patcher = patch.object(app, attr, getattr(app, attr))
            patcher.start()
            self.addCleanup(patcher.stop)
        with patch.object(app, "app", test_app), patch("threading.Thread.start"):
            app.configure(
                {"server": {"data_dir": workspace.name, "session_prefix": "room-ab12"},
                 "agents": {"codex": {}}}, session_token="dashboard",
            )
        bridge = patch.multiple(mcp_bridge, _presence={}, _activity={}, _activity_ts={},
                                _needs_input_ts={}, _background_tasks={}, _error_hints={})
        bridge.start()
        self.addCleanup(bridge.stop)
        self.client = TestClient(test_app, base_url="http://127.0.0.1:8300", client=("127.0.0.1", 1234))
        self.addCleanup(self.client.close)
        self.headers = {"x-session-token": "dashboard"}
        self.origin = {"origin": "http://127.0.0.1:8300"}
        self.reg = self.client.post("/api/register", json={"base": "codex"}).json()

    def heartbeat(self, session, token=None):
        return self.client.post(
            "/api/heartbeat/codex", json={"active": False, "tmux_session": session},
            headers={"Authorization": f"Bearer {token or self.reg['token']}"},
        )

    def test_snapshot_requires_room_token_and_accepts_only_the_bound_room_pane(self):
        url = "/api/agent/codex/screen"
        capture = AsyncMock(return_value="\x1b[32mReady\x1b[0m")
        with patch.object(app, "_capture_terminal", capture):
            self.assertEqual(self.client.get(url).status_code, 403)
            self.assertEqual(self.heartbeat("coagentspace-other-codex").status_code, 200)
            self.assertEqual(self.client.get(url, headers=self.headers).status_code, 404)
            self.heartbeat("coagentspace-room-ab12-codex-2")
            self.assertEqual(self.client.get(url, headers=self.headers).status_code, 404)
            capture.assert_not_awaited()
            self.heartbeat("coagentspace-room-ab12-codex")
            capture.return_value = {
                "data": "\x1b[32mReady\x1b[0m",
                "cols": 132,
                "rows": 40,
            }
            self.assertEqual(self.client.get(url, headers=self.headers).json(), {
                "type": "screen", "data": "\x1b[32mReady\x1b[0m", "cols": 132, "rows": 40,
            })
            capture.assert_awaited_once_with("coagentspace-room-ab12-codex")
            self.assertEqual(self.client.get("/api/agent/coagentspace-other-codex/screen", headers=self.headers).status_code, 404)

    def test_stream_authenticates_and_skips_unchanged_frames(self):
        path = "/ws/agent/codex/screen"
        with self.assertRaises(WebSocketDisconnect) as denied:
            with self.client.websocket_connect(path) as stream:
                stream.receive_json()
        self.assertEqual(denied.exception.code, 4003)
        self.heartbeat("coagentspace-room-ab12-codex")
        capture = AsyncMock(side_effect=[
            {"data": "start", "cols": 80, "rows": 24},
            {"data": "start", "cols": 80, "rows": 24},
            {"data": "working", "cols": 80, "rows": 24},
        ])
        with patch.object(app, "_capture_terminal", capture), patch.object(app, "TERMINAL_REFRESH", 0.01):
            with self.client.websocket_connect(f"{path}?token=dashboard", headers=self.origin) as stream:
                self.assertEqual(stream.receive_json(), {
                    "type": "screen", "data": "start", "cols": 80, "rows": 24,
                })
                self.assertEqual(stream.receive_json(), {
                    "type": "screen", "data": "working", "cols": 80, "rows": 24,
                })
            self.assertEqual(capture.await_count, 3)

    def test_stream_sends_frame_when_tmux_dimensions_change(self):
        self.heartbeat("coagentspace-room-ab12-codex")
        capture = AsyncMock(side_effect=[
            {"data": "same", "cols": 80, "rows": 24},
            {"data": "same", "cols": 80, "rows": 24},
            {"data": "same", "cols": 100, "rows": 24},
            {"data": "same", "cols": 100, "rows": 40},
        ])
        with patch.object(app, "_capture_terminal", capture), patch.object(app, "TERMINAL_REFRESH", 0.01):
            with self.client.websocket_connect(
                "/ws/agent/codex/screen?token=dashboard", headers=self.origin,
            ) as stream:
                self.assertEqual(stream.receive_json(), {
                    "type": "screen", "data": "same", "cols": 80, "rows": 24,
                })
                self.assertEqual(stream.receive_json(), {
                    "type": "screen", "data": "same", "cols": 100, "rows": 24,
                })
                self.assertEqual(stream.receive_json(), {
                    "type": "screen", "data": "same", "cols": 100, "rows": 40,
                })
        self.assertEqual(capture.await_count, 4)

    def test_stream_resizes_tmux_to_the_drawer_and_releases_on_close(self):
        self.heartbeat("coagentspace-room-ab12-codex")
        tmux = AsyncMock()
        with patch.object(app, "_capture_terminal", AsyncMock(return_value={
            "data": "x", "cols": 80, "rows": 24,
        })), patch.object(app, "_tmux", tmux):
            with self.client.websocket_connect("/ws/agent/codex/screen?token=dashboard",
                                               headers=self.origin) as stream:
                stream.receive_json()
                stream.send_json({"type": "resize", "cols": 5000, "rows": 40})
                stream.send_json({"type": "resize", "cols": 132, "rows": 40})
        target = "=coagentspace-room-ab12-codex:"
        self.assertEqual([c.args[0] for c in tmux.await_args_list], [
            ["resize-window", "-t", target, "-x", "132", "-y", "40"],
            ["set-option", "-w", "-u", "-t", target, "window-size"],
        ])

    def test_capture_command_returns_screen_and_pane_dimensions(self):
        self.heartbeat("coagentspace-room-ab12-codex")
        proc = AsyncMock()
        proc.returncode = 0
        proc.communicate.return_value = (
            b"COAGENTSPACE_FRAME 132 40 1 1\n\x1b[32mReady\x1b[0m\n", None,
        )
        target = "=coagentspace-room-ab12-codex:"
        with patch.object(app.asyncio, "create_subprocess_exec", AsyncMock(return_value=proc)) as run_tmux:
            response = self.client.get("/api/agent/codex/screen", headers=self.headers)
        self.assertEqual(response.json(), {
            "type": "screen", "data": "\x1b[32mReady\x1b[0m\n", "cols": 132, "rows": 40, "mouse": True,
        })
        run_tmux.assert_awaited_once_with(
            "tmux", "display-message", "-p", "-t", target,
            "COAGENTSPACE_FRAME #{window_width} #{window_height} #{mouse_any_flag} #{mouse_sgr_flag}", ";",
            "capture-pane", "-t", target, "-p", "-e", "-S", "-120",
            stdout=app.asyncio.subprocess.PIPE, stderr=app.asyncio.subprocess.DEVNULL,
        )

    def test_terminal_stream_allows_only_the_dashboard_origin(self):
        path = "/ws/agent/codex/screen?token=dashboard"
        with self.assertRaises(WebSocketDisconnect) as denied:
            with self.client.websocket_connect(path, headers={"origin": "https://example.com"}) as stream:
                stream.receive_json()
        self.assertEqual(denied.exception.code, 4003)

    def test_terminal_keys_are_validated_limited_and_bound_to_the_open_pane(self):
        self.heartbeat("coagentspace-room-ab12-codex")
        tmux = AsyncMock()
        with patch.object(app, "_capture_terminal", AsyncMock(return_value={
            "data": "Ready", "cols": 80, "rows": 24,
        })), patch.object(app, "_tmux", tmux):
            with self.client.websocket_connect("/ws/agent/codex/screen?token=dashboard",
                                               headers=self.origin) as stream:
                stream.receive_json()
                stream.send_json({"type": "keys", "keys": ["C-z"]})
                stream.send_json({"type": "keys", "keys": [{"text": "x" * 4097}]})
                stream.send_json({"type": "keys", "keys": ["Up", "BTab", "y", {"text": "-ok\nnext\t\n"}, {"text": "你好"}, "Enter"]})
                stream.send_json({"type": "keys", "keys": ["Down"] * 50})
        target = "=coagentspace-room-ab12-codex:"
        self.assertEqual([call.args[0] for call in tmux.await_args_list], [
            ["send-keys", "-t", target, "Up", "BTab"],
            ["send-keys", "-t", target, "-l", "--", "y"],
            ["send-keys", "-t", target, "-l", "--", "-ok next "],
            ["send-keys", "-t", target, "-l", "--", "你好"],
            ["send-keys", "-t", target, "Enter"],
        ])

    def test_wheel_and_modified_keys(self):
        self.heartbeat("coagentspace-room-ab12-codex")
        tmux = AsyncMock()
        frame = {"data": "Ready", "cols": 80, "rows": 24, "mouse": True}
        with patch.object(app, "_capture_terminal", AsyncMock(return_value=frame)), patch.object(app, "_tmux", tmux):
            with self.client.websocket_connect("/ws/agent/codex/screen?token=dashboard",
                                               headers=self.origin) as stream:
                stream.receive_json()
                for x, steps in [(81, 1), (1, 4), ("1", 1), (3, -2)]:
                    stream.send_json({"type": "wheel", "x": x, "y": 5, "steps": steps})
                stream.send_json({"type": "keys", "keys": ["C-a", "M-Left", "S-Right", "F12"]})
        target = "=coagentspace-room-ab12-codex:"
        self.assertEqual([call.args[0] for call in tmux.await_args_list], [
            ["send-keys", "-t", target, "-l", "--", "\x1b[<64;3;5M" * 2],
            ["send-keys", "-t", target, "C-a", "M-Left", "S-Right", "F12"],
        ])

    def test_terminal_input_does_not_follow_a_changed_binding(self):
        self.heartbeat("coagentspace-room-ab12-codex")
        tmux = AsyncMock()
        with patch.object(app, "_capture_terminal", AsyncMock(return_value={
            "data": "Ready", "cols": 80, "rows": 24,
        })), patch.object(app, "_tmux", tmux):
            with self.client.websocket_connect("/ws/agent/codex/screen?token=dashboard",
                                               headers=self.origin) as stream:
                stream.receive_json()
                app.registry.set_terminal(self.reg["identity_id"], "another-session", 123)
                stream.send_json({"type": "keys", "keys": ["Enter"]})
        tmux.assert_not_awaited()

    def test_authenticated_waiting_state_appears_in_status_and_clears(self):
        with patch("mcp_bridge.monotonic", return_value=100):
            response = self.client.post(
                "/api/heartbeat/codex", json={"needs_input": True},
                headers={"Authorization": f"Bearer {self.reg['token']}"},
            )
            self.assertTrue(response.is_success)
            self.assertTrue(self.client.get("/api/status", headers=self.headers).json()["codex"]["needs_input"])
        with patch("mcp_bridge.monotonic", return_value=120):
            self.assertFalse(self.client.get("/api/status", headers=self.headers).json()["codex"]["needs_input"])

    def test_authenticated_background_task_appears_in_status_and_clears(self):
        headers = {"Authorization": f"Bearer {self.reg['token']}"}
        with patch("mcp_bridge.monotonic", return_value=100):
            response = self.client.post(
                "/api/heartbeat/codex",
                json={"active": False, "background_task": "uv run mh run --all"},
                headers=headers,
            )
            self.assertTrue(response.is_success)
            status = self.client.get("/api/status", headers=self.headers).json()["codex"]
            self.assertEqual(status["background_task"], "uv run mh run --all")
            self.client.post(
                "/api/heartbeat/codex",
                json={"active": False, "background_task": ""},
                headers=headers,
            )
            status = self.client.get("/api/status", headers=self.headers).json()["codex"]
            self.assertEqual(status["background_task"], "")
            self.client.post(
                "/api/heartbeat/codex",
                json={"active": False, "background_task": "2 background tasks"},
                headers=headers,
            )
        with patch("mcp_bridge.monotonic", return_value=120):
            status = self.client.get("/api/status", headers=self.headers).json()["codex"]
            self.assertEqual(status["background_task"], "")

    def test_error_hint_appears_in_status_and_clears_on_activity_or_trigger(self):
        headers = {"Authorization": f"Bearer {self.reg['token']}"}
        heartbeat = lambda body: self.client.post("/api/heartbeat/codex", json=body, headers=headers)
        heartbeat({"active": False, "error_hint": "tmux send-keys failed"})
        status = self.client.get("/api/status", headers=self.headers).json()["codex"]
        self.assertTrue(status["error"])
        self.assertEqual(status["error_hint"], "tmux send-keys failed")

        heartbeat({"active": True})
        status = self.client.get("/api/status", headers=self.headers).json()["codex"]
        self.assertFalse(status["error"])
        self.assertEqual(status["error_hint"], "")

        heartbeat({"active": False, "error_hint": "terminal capture unavailable"})
        with patch.object(app.agents, "_on_error_clear", new=Mock()) as on_error_clear:
            asyncio.run(app.agents.trigger("codex", "A new prompt", kind="command"))
        on_error_clear.assert_called_once_with()
        status = self.client.get("/api/status", headers=self.headers).json()["codex"]
        self.assertFalse(status["error"])
        self.assertEqual(status["error_hint"], "")

    def test_slot_one_can_restart_without_moving_the_second_wrapper(self):
        second = self.client.post("/api/register", json={"base": "codex", "label": "Other"}).json()
        stop = self.client.post("/api/deregister/codex-1", headers={"Authorization": f"Bearer {self.reg['token']}"})
        self.assertEqual(stop.status_code, 200)
        self.assertEqual(app.registry.get_instance("codex-2")["identity_id"], second["identity_id"])
        again = self.client.post("/api/register", json={"base": "codex", "slot": 1, "label": "Primary"}).json()
        self.assertEqual((again["name"], again["slot"], again["label"]), ("codex-1", 1, "Primary"))
        self.heartbeat("coagentspace-room-ab12-codex", again["token"])
        self.assertEqual(app.registry.get_instance("codex-1")["tmux_session"], "coagentspace-room-ab12-codex")
        self.assertEqual(app.registry.get_instance("codex-2")["label"], "Other")


class RegistryTerminalTests(unittest.TestCase):
    def test_wrapper_retries_failed_resume_while_foreground_client_is_attached(self):
        saved = []
        session = CliSession("claude", "missing-id", saved.append)
        with (
            patch("wrapper_unix._check_tmux"), patch("builtins.print"),
            patch("wrapper_unix.sys.stdin.isatty", return_value=True),
            patch("wrapper_unix.sys.stdout.isatty", return_value=True),
            patch("wrapper_unix._pane_status", side_effect=[(True, True, "1"), (False, False, "")]),
            patch("wrapper_unix.subprocess.run", return_value=CompletedProcess([], 0, stdout="")) as tmux,
            patch("wrapper_unix.subprocess.Popen") as attach,
        ):
            run_agent("claude", [], ".", {}, None, "claude", True, lambda _: None, cli_session=session)

        launches = [call.args[0][-1] for call in tmux.call_args_list if call.args[0][1] == "new-session"]
        self.assertEqual(launches, ["claude --resume missing-id", f"claude --session-id {saved[1]}"])
        self.assertEqual(attach.call_count, 2)
        self.assertIsNone(saved[0])

    def test_wrapper_cleanup_never_prefix_matches_another_session(self):
        with patch("wrapper_unix._check_tmux"), patch("builtins.print"), patch(
            "wrapper_unix.subprocess.run", return_value=CompletedProcess([], 1),
        ) as tmux:
            run_agent("codex", [], ".", {}, None, "codex", True, lambda _: None)
        self.assertEqual(tmux.call_args_list[0].args[0],
                         ["tmux", "kill-session", "-t", "=coagentspace-codex"])

    def test_terminal_binding_survives_renames_and_server_restart(self):
        with tempfile.TemporaryDirectory() as root:
            registry = RuntimeRegistry(root)
            registry.seed({"codex": {}})
            initial = registry.register("codex")
            registry.set_terminal(initial["identity_id"], "coagentspace-room-codex", 123)
            registry.register("codex")
            rebound = RuntimeRegistry(root).resolve_token(initial["token"])
            self.assertEqual(rebound["tmux_session"], "coagentspace-room-codex")
            self.assertEqual(rebound["wrapper_pid"], 123)
