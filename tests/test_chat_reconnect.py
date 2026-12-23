import tests  # noqa: F401
import asyncio
import json
import tempfile
import unittest
from collections import deque
from pathlib import Path
from unittest.mock import AsyncMock, MagicMock, patch

from fastapi import FastAPI
from fastapi.testclient import TestClient

import app
import mcp_bridge


class ChatReconnectTests(unittest.TestCase):
    _routes = tuple(app.app.router.routes)

    def setUp(self):
        workspace = tempfile.TemporaryDirectory()
        self.addCleanup(workspace.cleanup)
        self.data = Path(workspace.name)
        test_app = FastAPI()
        test_app.router.routes.extend(self._routes)
        for attr in (
            "app", "session_token", "config", "registry", "retry_watchdog", "store",
            "router", "rules", "summaries", "jobs", "schedules", "agents",
            "session_store", "session_engine", "room_settings", "ws_clients",
            "agent_hats", "_event_loop",
        ):
            patcher = patch.object(app, attr, test_app if attr == "app" else getattr(app, attr))
            patcher.start()
            self.addCleanup(patcher.stop)
        with patch("threading.Thread.start"):
            app.configure(
                {"server": {"data_dir": workspace.name, "session_prefix": "room-test"},
                 "agents": {"codex": {}}}, session_token="dashboard",
            )
        bridge = patch.multiple(mcp_bridge, _presence={}, _activity={}, _activity_ts={})
        bridge.start()
        self.addCleanup(bridge.stop)
        self.client = TestClient(test_app, base_url="http://127.0.0.1:8300",
                                 client=("127.0.0.1", 50000))
        self.addCleanup(self.client.close)
        self.headers = {"x-session-token": "dashboard"}

    def test_trigger_text_setting_defaults_off_and_round_trips_through_websocket(self):
        self.assertIs(app.room_settings["prompt_include_trigger_text"], False)
        active = self.client.get("/api/rules/active", headers=self.headers)
        self.assertEqual(active.status_code, 200)
        self.assertIs(active.json()["include_trigger_text"], False)

        with self.client.websocket_connect("/ws?token=dashboard") as stream:
            while stream.receive_json()["type"] != "status":
                pass
            stream.send_json({
                "type": "update_settings",
                "data": {"prompt_include_trigger_text": True},
            })
            update = stream.receive_json()

        self.assertEqual(update["type"], "settings")
        self.assertIs(update["data"]["prompt_include_trigger_text"], True)
        saved = json.loads((self.data / "settings.json").read_text("utf-8"))
        self.assertIs(saved["prompt_include_trigger_text"], True)
        self.assertIs(
            self.client.get("/api/rules/active", headers=self.headers).json()["include_trigger_text"],
            True,
        )

    def test_trigger_text_setting_rejects_non_boolean_values(self):
        app.room_settings["prompt_include_trigger_text"] = False
        with self.client.websocket_connect("/ws?token=dashboard") as stream:
            while stream.receive_json()["type"] != "status":
                pass
            stream.send_json({
                "type": "update_settings",
                "data": {"prompt_include_trigger_text": "true"},
            })
            stream.receive_json()
        self.assertIs(app.room_settings["prompt_include_trigger_text"], False)

    def read_history(self, stream):
        messages = []
        while True:
            event = stream.receive_json()
            if event["type"] == "message":
                messages.append(event["data"])
            if event["type"] == "status":
                return messages

    def test_reconnect_replays_only_new_messages_across_channels(self):
        app.room_settings["channels"] = ["general", "research"]
        app.room_settings["history_limit"] = 1
        first = app.store.add("user", "before reconnect", channel="general", timestamp=1)
        other_channel = app.store.add("user", "another channel", channel="research", timestamp=2)
        latest = app.store.add("user", "latest", channel="general", timestamp=3)

        with self.client.websocket_connect("/ws?token=dashboard") as stream:
            initial = self.read_history(stream)
        self.assertEqual([message["id"] for message in initial], [other_channel["id"], latest["id"]])

        with self.client.websocket_connect(f"/ws?token=dashboard&since_id={first['id']}") as stream:
            replayed = self.read_history(stream)
        self.assertEqual([message["id"] for message in replayed], [other_channel["id"], latest["id"]])

    def test_reconnect_reconciles_offline_edit_and_deletion(self):
        edited = app.store.add("user", "Original")
        deleted = app.store.add("user", "Remove this")
        with self.client.websocket_connect("/ws?token=dashboard") as stream:
            while (event := stream.receive_json())["type"] != "history_end":
                pass
            revision = event["revision"]

        app.store.update_message(edited["id"], {"text": "Edited while disconnected"})
        app.store.delete([deleted["id"]])
        added = app.store.add("user", "New while disconnected")
        with self.client.websocket_connect(
            f"/ws?token=dashboard&since_id={deleted['id']}&revision={revision}"
        ) as stream:
            events = []
            while (event := stream.receive_json())["type"] != "status":
                events.append(event)

        reconcile = next(event for event in events if event["type"] == "reconcile")
        self.assertEqual(reconcile["deleted"], [deleted["id"]])
        self.assertEqual([(row["id"], row["text"]) for row in reconcile["updated"]],
                         [(edited["id"], "Edited while disconnected")])
        self.assertEqual([event["data"]["id"] for event in events if event["type"] == "message"],
                         [added["id"]])
        self.assertGreater(next(event["revision"] for event in events if event["type"] == "history_end"),
                           revision)

    def test_reconnect_rebuilds_bounded_history_after_old_revisions_expire(self):
        app.room_settings["history_limit"] = 1
        app.store._history_changes = deque(maxlen=1)
        earlier = app.store.add("user", "Earlier")
        latest = app.store.add("user", "Latest")
        app.store.update_message(earlier["id"], {"text": "First edit"})
        app.store.update_message(latest["id"], {"text": "Second edit"})

        with self.client.websocket_connect(
            f"/ws?token=dashboard&since_id={latest['id']}&revision=0"
        ) as stream:
            events = []
            while (event := stream.receive_json())["type"] != "status":
                events.append(event)

        reset = events.index({"type": "reconcile", "reset": True})
        messages = [event["data"] for event in events[reset + 1:] if event["type"] == "message"]
        self.assertEqual([row["text"] for row in messages], ["Second edit"])

    def test_live_clear_and_messages_wait_for_the_history_snapshot(self):
        original = app.store.add("user", "Already saved")
        events = []
        socket = MagicMock(query_params={"token": app.session_token})
        socket.accept = AsyncMock()
        socket.receive_text = AsyncMock(side_effect=app.WebSocketDisconnect)

        async def send(raw):
            event = json.loads(raw)
            events.append(event)
            if event["type"] == "message" and event["data"]["id"] == original["id"]:
                app.store.clear(channel="general")
                await app.broadcast_clear(channel="general")
                late = app.store.add("user", "Arrives during history")
                await app.broadcast(late)

        socket.send_text = AsyncMock(side_effect=send)
        asyncio.run(app.websocket_endpoint(socket))
        end = next(index for index, event in enumerate(events) if event["type"] == "history_end")
        self.assertEqual(events[end - 1]["data"]["text"], "Already saved")
        self.assertEqual(events[end + 1], {"type": "clear", "channel": "general"})
        self.assertEqual(events[end + 2]["data"]["text"], "Arrives during history")
        self.assertNotIn(socket, app.ws_replays)

    def test_history_search_filters_before_limiting_results(self):
        match = app.store.add("user", "Straße reference")
        app.store.add("user", "Unrelated message")
        app.store.add("user", "Straße elsewhere", channel="research")
        response = self.client.get("/api/messages", headers=self.headers,
                                   params={"channel": "general", "q": "STRASSE", "limit": 1})
        self.assertEqual(response.status_code, 200)
        self.assertEqual([row["id"] for row in response.json()], [match["id"]])

    def test_recent_history_limit_applies_to_zero_and_negative_cursor(self):
        older = app.store.add("user", "Older")
        latest = app.store.add("user", "Latest")
        recent = self.client.get("/api/messages", headers=self.headers,
                                 params={"limit": 0, "since_id": -1})
        self.assertEqual([row["id"] for row in recent.json()], [latest["id"]])
        increment = self.client.get("/api/messages", headers=self.headers,
                                    params={"limit": 1, "since_id": older["id"]})
        self.assertEqual([row["id"] for row in increment.json()], [latest["id"]])

    def test_registration_checks_origin_before_dispatching(self):
        rejected = self.client.post("/api/register", headers={"Origin": "https://example.com"},
                                    json={"base": "codex"})
        self.assertEqual(rejected.status_code, 403)
        accepted = self.client.post("/api/register", headers={"Origin": "http://127.0.0.1:8300"},
                                    json={"base": "codex"})
        self.assertEqual(accepted.status_code, 200)

    def test_agent_rule_sync_is_scoped_to_authenticated_identity(self):
        agent = app.registry.register("codex")
        auth = {"Authorization": f"Bearer {agent['token']}"}
        self.assertEqual(self.client.post("/api/rules/agent_sync/other-agent", headers=auth,
                                          json={"epoch": 10}).status_code, 403)
        self.assertEqual(self.client.post("/api/rules/agent_sync/codex", headers=auth,
                                          json={"epoch": 10}).status_code, 200)

    def test_history_page_precedes_cursor_in_the_requested_channel(self):
        first = app.store.add("user", "First")
        app.store.add("user", "Different channel", channel="research")
        second = app.store.add("user", "Second")
        boundary = app.store.add("user", "Boundary")
        response = self.client.get("/api/messages", headers=self.headers,
                                   params={"channel": "general", "before_id": boundary["id"], "limit": 2})
        self.assertEqual([row["id"] for row in response.json()], [first["id"], second["id"]])

    def test_receipt_requires_a_read_by_the_registered_target(self):
        registration = app.registry.register("codex")
        source = app.store.add("user", "@codex Test delivery")
        app.agents.trigger_sync("codex", msg_id=source["id"])
        self.client.get("/api/messages", headers=self.headers)
        self.assertEqual(app.retry_watchdog.receipts(), [])

        auth = {"Authorization": f"Bearer {registration['token']}"}
        response = self.client.get("/api/messages", headers=auth)
        self.assertEqual(response.status_code, 200)
        self.assertEqual(app.retry_watchdog.receipts(), [{
            "agent": "codex", "message_id": source["id"], "job_id": None, "status": "delivered",
        }])

    def test_registered_agent_can_read_and_reply_in_a_job(self):
        registration = app.registry.register("codex")
        job = app.jobs.create("Review", "job", "general", "user")
        source = app.jobs.add_message(job["id"], "user", "@codex Please review")
        app.agents.trigger_sync("codex", job_id=job["id"], msg_id=source["id"])
        url = f"/api/jobs/{job['id']}/messages"
        self.assertEqual(self.client.get(url).status_code, 403)
        auth = {"Authorization": f"Bearer {registration['token']}"}
        read = self.client.get(url, headers=auth)
        self.assertEqual([row["id"] for row in read.json()], [source["id"]])
        reply = self.client.post(url, headers=auth, json={"text": "Review complete", "sender": "fixture"})
        self.assertEqual(reply.json()["sender"], "codex")
        self.assertEqual(app.retry_watchdog.receipts(), [{
            "agent": "codex", "message_id": source["id"], "job_id": job["id"], "status": "delivered",
        }])

    def test_role_routes_require_session_token_and_allow_registered_bearer_reads(self):
        with patch.object(mcp_bridge, "get_all_roles", return_value={"codex": "reviewer"}), \
             patch.object(mcp_bridge, "set_role") as set_role, \
             patch.object(app, "broadcast_status"):
            self.assertEqual(self.client.get("/api/roles").status_code, 403)
            self.assertEqual(self.client.get("/api/roles?token=dashboard").status_code, 403)
            self.assertEqual(self.client.post("/api/roles/codex", json={"role": "reviewer"}).status_code, 403)

            registration = app.registry.register("codex")
            response = self.client.get("/api/roles", headers={"Authorization": f"Bearer {registration['token']}"})
            self.assertEqual(response.json(), {"codex": "reviewer"})

            self.assertEqual(self.client.get("/api/roles", headers=self.headers).json(), {"codex": "reviewer"})
            response = self.client.post("/api/roles/codex", headers=self.headers, json={"role": "reviewer"})
            self.assertEqual(response.json(), {"ok": True, "role": "reviewer"})
            set_role.assert_called_once_with("codex", "reviewer")

    def test_registry_change_broadcasts_agents_before_status(self):
        order = []

        def slow_agent_config():
            import time
            time.sleep(0.05)
            return {"codex": {"label": "Codex", "base": "codex", "state": "active"}}

        class RecordingSocket:
            async def send_text(self, raw):
                order.append(json.loads(raw)["type"])

        async def run():
            app._event_loop = asyncio.get_running_loop()
            app.ws_clients.add(RecordingSocket())
            with patch.object(app.registry, "get_agent_config", side_effect=slow_agent_config):
                app._on_registry_change()
                for _ in range(20):
                    if len(order) >= 2:
                        break
                    await asyncio.sleep(0.01)

        asyncio.run(run())
        self.assertEqual(order, ["agents", "status"])

    def test_deregister_reason_posts_system_message(self):
        registration = app.registry.register("codex")
        auth = {"Authorization": f"Bearer {registration['token']}"}
        reason = "codex exited 1 repeatedly: workspace routing discovery timed out"
        response = self.client.post("/api/deregister/codex", headers=auth, json={"reason": reason})
        self.assertEqual(response.status_code, 200)
        messages = app.store.get_recent(10)
        self.assertTrue(any(m["type"] == "system" and m["text"] == reason for m in messages))


if __name__ == "__main__":
    unittest.main()
