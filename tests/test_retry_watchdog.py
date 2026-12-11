import tests  # noqa: F401
import asyncio
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import AsyncMock, MagicMock, patch

import httpx

import app
import mcp_bridge


class RetryWatchdogTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        workspace = tempfile.TemporaryDirectory()
        self.addCleanup(workspace.cleanup)
        self.data = Path(workspace.name)
        self.clock = 100
        self.retry_config = {"enabled": True, "max_retries": 2, "backoff_seconds": [15, 30]}
        with patch.object(app, "app", app.FastAPI()), patch("threading.Thread.start"):
            test_app = app.app
            # Routes were registered on the original app at import time.
            test_app.router.routes.extend(self._routes)
            app.configure(
                {"server": {"data_dir": str(self.data)}, "agents": {"codex": {}, "claude": {}},
                 "routing": {"max_agent_hops": 3}, "retry": self.retry_config},
                session_token="test",
            )
        self.client = httpx.AsyncClient(
            transport=httpx.ASGITransport(app=test_app, client=("127.0.0.1", 1234)),
            base_url="http://test",
            headers={"x-session-token": "test"},
        )
        self.addAsyncCleanup(self.client.aclose)
        # Drain the store callback's real event-loop routing before inspecting the queue.
        app.set_event_loop(asyncio.get_running_loop())
        self.addCleanup(app.set_event_loop, None)
        bridge = patch.multiple(
            mcp_bridge, store=app.store, jobs=app.jobs, agents=app.agents, router=app.router,
            _presence={}, _activity={}, _activity_ts={}, _needs_input_ts={}, _cursors={},
            _last_read_channel={}, _last_read_job_id={}, _CURSORS_FILE=None,
        )
        bridge.start()
        self.addCleanup(bridge.stop)
        result = await self.client.post("/api/register", json={"base": "codex"})
        self.assertEqual(result.status_code, 200)
        self.auth = {"Authorization": f"Bearer {result.json()['token']}"}

    _routes = tuple(app.app.router.routes)

    def queue(self):
        path = self.data / "codex_queue.jsonl"
        return [json.loads(line) for line in path.read_text().splitlines()] if path.exists() else []

    async def mention(self, sender="claude", channel="general"):
        msg = app.store.add(sender, "@codex do the task", channel=channel)
        await asyncio.sleep(0)
        return msg

    async def heartbeat(self, **body):
        result = await self.client.post("/api/heartbeat/codex", json=body, headers=self.auth)
        self.assertEqual(result.status_code, 200)

    async def error(self, entry):
        await self.heartbeat(active=False, retry_id=entry["retry_id"], error_hint="429")

    def advance(self, seconds):
        self.clock += seconds
        app.retry_watchdog.poll(app.agents, now=self.clock)

    async def test_retry_waits_until_the_agent_no_longer_needs_input(self):
        with patch("retry_watchdog.monotonic", side_effect=lambda: self.clock):
            await self.mention()
            entry = self.queue()[-1]
            await self.error(entry)
            await self.heartbeat(active=False, needs_input=True)
            self.advance(15)
            self.assertEqual(len(self.queue()), 1)

            await self.heartbeat(active=False, needs_input=False)
            self.advance(0)
            self.assertEqual(len(self.queue()), 2)

    async def test_websocket_continue_replays_blocked_mentions_in_its_channel(self):
        app.router.max_hops = 1
        await self.mention(channel="design")
        blocked = await self.mention(channel="design")
        remaining = await self.mention(channel="design")
        await self.mention()
        await self.mention()
        self.assertTrue(app.router.is_paused("design"))
        self.assertTrue(app.router.is_paused("general"))
        self.assertEqual(len(self.queue()), 2)

        socket = MagicMock(query_params={"token": app.session_token})
        socket.accept = AsyncMock()
        socket.send_text = AsyncMock()

        async def resume_as(sender):
            command = json.dumps({"type": "message", "sender": sender,
                                  "text": "/continue", "channel": "design"})
            socket.receive_text = AsyncMock(side_effect=[command, app.WebSocketDisconnect()])
            await app.websocket_endpoint(socket)

        await resume_as("claude")
        self.assertEqual(len(self.queue()), 2)
        self.assertTrue(app.router.is_paused("design"))
        await resume_as("user")
        entry = self.queue()[-1]
        self.assertEqual(entry["channel"], "design")
        self.assertIn(f"#{blocked['id']}", entry["prompt"])
        self.assertIn(f"since_id={blocked['id'] - 1}", entry["prompt"])
        self.assertIn(f"#{remaining['id']}", entry["prompt"])
        self.assertEqual(len(self.queue()), 4)
        self.assertFalse(app.router.is_paused("design"))
        self.assertTrue(app.router.is_paused("general"))
        self.assertEqual(app.router._get_ch("design")["hop_count"], 0)

    async def test_mcp_continue_replays_without_copying_original_message(self):
        app.router.max_hops = 1
        await self.mention()
        blocked = await self.mention()
        mcp_bridge.chat_read(sender="codex", channel="general")
        self.assertIn("Sent", mcp_bridge.chat_send("user", "/continue", channel="general"))
        await asyncio.sleep(0)
        self.assertEqual(len(self.queue()), 2)
        self.assertIn(f"since_id={blocked['id'] - 1}", self.queue()[-1]["prompt"])
        notices = [msg['text'] for msg in app.store.get_since(-1) if msg['sender'] == 'system']
        self.assertIn(f"re-delivered #{blocked['id']} → @codex", notices[-1])
        self.assertEqual(sum(msg['sender'] == 'claude' for msg in app.store.get_since(-1)), 2)

    async def test_human_message_replays_blocked_handoff(self):
        app.router.max_hops = 1
        await self.mention()
        blocked = await self.mention()
        self.assertTrue(app.router.is_paused("general"))
        app.store.add("user", "thanks", channel="general")
        await asyncio.sleep(0)
        self.assertEqual(len(self.queue()), 2)
        self.assertIn(f"#{blocked['id']}", self.queue()[-1]["prompt"])
        self.assertFalse(app.router.is_paused("general"))

    async def test_trigger_queue_preserves_human_source_through_retry(self):
        with patch("retry_watchdog.monotonic", side_effect=lambda: self.clock):
            source = await self.mention(sender="Researcher: Alice")
            first = self.queue()[-1]
            self.assertEqual(first["msg_id"], source["id"])
            self.assertEqual(first["sender"], "Researcher: Alice")
            self.assertEqual(first["source_text"], "@codex do the task")
            self.assertIs(first["human"], True)

            await self.error(first)
            self.advance(15)
            retry = self.queue()[-1]
            self.assertEqual(retry["msg_id"], first["msg_id"])
            self.assertEqual(retry["sender"], first["sender"])
            self.assertEqual(retry["source_text"], first["source_text"])
            self.assertIs(retry["human"], True)
            self.assertIs(retry["is_retry"], True)

    async def test_agent_messages_and_synthetic_triggers_have_no_human_source(self):
        await self.mention(sender="claude")
        agent_entry = self.queue()[-1]
        self.assertIs(agent_entry["human"], False)
        self.assertNotIn("source_text", agent_entry)

        app.agents.trigger_sync(
            "codex", message="Your suggestion was accepted: Nice idea",
            prompt="Continue the job suggestion.", msg_id=77,
        )
        synthetic = self.queue()[-1]
        self.assertEqual(synthetic["msg_id"], 77)
        self.assertIs(synthetic["human"], False)
        self.assertNotIn("source_text", synthetic)

    async def test_mcp_job_message_keeps_exact_human_source(self):
        job = app.jobs.create("Source copy", "job", "general", "user")
        result = mcp_bridge.chat_send(
            "Researcher: Alice", "@codex please check the colon: exactly as written.",
            job_id=job["id"],
        )
        self.assertIn("Sent to job", result)
        entry = self.queue()[-1]
        self.assertEqual(entry["sender"], "Researcher: Alice")
        self.assertEqual(entry["source_text"], "@codex please check the colon: exactly as written.")
        self.assertIs(entry["human"], True)
        self.assertEqual(entry["msg_id"], job["messages"][-1]["id"])

    async def test_unavailable_agent_is_reported_without_claiming_a_queue_write(self):
        with patch.object(app.agents, "is_available", return_value=False), \
             patch.object(mcp_bridge, "is_online", return_value=False):
            await self.mention(sender="user")
        self.assertEqual(self.queue(), [])
        notices = [msg["text"] for msg in app.store.get_since(-1) if msg["sender"] == "system"]
        self.assertIn("codex is offline. Mention not delivered.", notices)

    async def test_channel_replays_advanced_cursor_without_adding_hops_and_stops(self):
        with patch("retry_watchdog.monotonic", side_effect=lambda: self.clock):
            first = await self.mention()
            self.assertEqual(first["id"], 0)
            app.store.add("claude", "context")
            mcp_bridge.chat_read(sender="codex", channel="general")
            self.assertEqual(len(self.queue()), 1)
            await self.heartbeat(active=False)
            self.advance(50)
            self.assertEqual(len(self.queue()), 1)
            current = self.queue()[0]
            await self.error(current)
            await self.error(current)
            self.advance(14)
            self.assertEqual(len(self.queue()), 1)
            self.advance(1)
            retry = self.queue()[-1]
            self.assertEqual(len(self.queue()), 2)
            self.assertNotEqual(current["retry_id"], retry["retry_id"])
            self.assertIn("message #0", retry["prompt"])
            self.assertIn("since_id=-1", retry["prompt"])
            reread = json.loads(mcp_bridge.chat_read(sender="codex", channel="general", since_id=-1))
            self.assertEqual(reread[0]["id"], first["id"])
            await self.error(current)
            self.advance(31)
            self.assertEqual(len(self.queue()), 2)
            await self.error(retry)
            self.advance(30)
            self.assertEqual(len(self.queue()), 3)
            await self.error(self.queue()[-1])
            self.advance(120)
            self.assertEqual(len(self.queue()), 3)
            self.assertEqual(app.router._get_ch("general")["hop_count"], 1)
            notices = [m["text"] for m in app.store.get_since(-1) if m["sender"] == "system"]
            self.assertEqual(sum("exhausted" in n for n in notices), 1)

    async def test_reply_new_trigger_human_activity_offline_and_guard_cancel(self):
        with patch("retry_watchdog.monotonic", side_effect=lambda: self.clock):
            for reason in ("reply", "new_trigger", "human", "active", "offline", "guard"):
                with self.subTest(reason=reason):
                    await self.mention(sender="user")
                    entry = self.queue()[-1]
                    await self.error(entry)
                    if reason == "reply":
                        reply = await self.client.post(
                            "/api/send", json={"text": "Done"}, headers=self.auth,
                        )
                        self.assertEqual(reply.status_code, 200)
                    elif reason == "new_trigger":
                        await self.mention()
                    elif reason == "human":
                        app.store.add("user", "Updated instructions")
                    elif reason == "active":
                        await self.heartbeat(active=True)
                        await self.error(entry)
                    elif reason == "offline":
                        mcp_bridge._presence.clear()
                        self.advance(1)
                        await self.heartbeat(active=False)
                    else:
                        app.router._get_ch("general")["paused"] = True
                    count = len(self.queue())
                    self.advance(20)
                    self.assertEqual(len(self.queue()), count)

    async def test_job_http_and_mcp_mention_use_the_job_thread(self):
        with patch("retry_watchdog.monotonic", side_effect=lambda: self.clock):
            job = app.jobs.create("Work", "job", "general", "user")
            job_id = job["id"]
            url = f"/api/jobs/{job_id}/messages"
            response = await self.client.post(url, json={"sender": "user", "text": "@codex work"})
            self.assertEqual(response.status_code, 200)
            await self.error(self.queue()[-1])
            self.advance(15)
            retry = self.queue()[-1]
            self.assertEqual(retry["job_id"], job_id)
            self.assertIn(f"chat_read(job_id={job_id})", retry["prompt"])
            self.assertIn("since_id=-1", retry["prompt"])
            self.assertIn("Sent to job", mcp_bridge.chat_send("claude", "@codex follow-up", job_id=job_id))
            await self.error(self.queue()[-1])
            self.assertIn("Sent to job", mcp_bridge.chat_send("codex", "Done", job_id=job_id))
            count = len(self.queue())
            self.advance(15)
            self.assertEqual(len(self.queue()), count)
            self.assertTrue(any(m["sender"] == "system" for m in app.jobs.get_messages(job_id)))
            self.assertFalse(any("[auto-retry]" in m["text"] for m in app.store.get_since(-1)))

    async def test_explicit_zero_cursor_is_after_message_zero(self):
        app.store.add("user", "first")
        second = app.store.add("user", "second")
        mcp_bridge.chat_read(sender="codex", channel="general")
        result = mcp_bridge.chat_read(sender="codex", channel="general", since_id=0)
        self.assertEqual(json.loads(result)[0]["id"], second["id"])

    async def test_retries_for_two_scopes_keep_separate_identity(self):
        with patch("retry_watchdog.monotonic", side_effect=lambda: self.clock):
            await self.mention(channel="general")
            await self.mention(channel="design")
            entries = self.queue()
            general = next(entry for entry in entries if entry["channel"] == "general")
            design = next(entry for entry in entries if entry["channel"] == "design")
            await self.error(general)
            await self.error(design)

            general_key = ("codex", "general", None)
            design_key = ("codex", "design", None)
            self.assertIn(general_key, app.retry_watchdog.pending)
            self.assertIn(design_key, app.retry_watchdog.pending)

            await self.heartbeat(active=True, retry_id=design["retry_id"])
            self.assertIn(general_key, app.retry_watchdog.pending)
            self.assertNotIn(design_key, app.retry_watchdog.pending)

            queued_before = len(self.queue())
            self.advance(20)
            self.assertEqual(len(self.queue()), queued_before)
            self.assertIn(general_key, app.retry_watchdog.pending)
