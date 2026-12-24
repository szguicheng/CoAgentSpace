import tests  # noqa: F401
import json
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest.mock import patch

from fastapi import FastAPI
from fastapi.testclient import TestClient

import app
import mcp_bridge
import wrapper


class ModelSwitchTests(unittest.TestCase):
    _routes = tuple(app.app.router.routes)
    MODEL = "gpt-6-luna"
    EFFORT = "max"
    DEFAULT_MODEL = "gpt-5.6-terra"
    DEFAULT_EFFORT = "high"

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
                {"server": {"data_dir": workspace.name},
                 "agents": {
                     "codex": {
                         "models": [self.DEFAULT_MODEL, self.MODEL],
                         "efforts": ["low", "medium", "high", "xhigh", "max"],
                         "default_model": self.DEFAULT_MODEL,
                         "default_effort": self.DEFAULT_EFFORT,
                     },
                     "claude": {
                         "models": ["opus", "sonnet"],
                         "efforts": ["low", "medium", "high", "xhigh"],
                         "default_model": "opus",
                     },
                 }},
                session_token="dashboard",
            )
        bridge = patch.multiple(mcp_bridge, _presence={}, _activity={}, _activity_ts={})
        bridge.start()
        self.addCleanup(bridge.stop)
        self.client = TestClient(test_app, base_url="http://127.0.0.1:8300",
                                 client=("127.0.0.1", 1234))
        self.addCleanup(self.client.close)
        self.headers = {"x-session-token": "dashboard"}
        self.registration = self.client.post("/api/register", json={"base": "codex"}).json()

    def _queue(self, agent="codex"):
        path = self.data / f"{agent}_queue.jsonl"
        return [json.loads(line) for line in path.read_text("utf-8").splitlines()] if path.exists() else []

    def test_capabilities_use_the_selected_instance_and_never_expose_mcp_config(self):
        second = self.client.post("/api/register", json={"base": "codex"}).json()["name"]
        endpoint = f"/api/agent/{second}/capabilities"
        self.assertEqual(self.client.get(endpoint).status_code, 403)
        self.assertEqual(self.client.get("/api/agent/unknown/capabilities", headers=self.headers).status_code, 404)
        (self.data / "config.toml").write_text('[mcp_servers.docs]\ncommand="private"\n[mcp_servers.off]\nenabled=false')
        skill = self.data / ".agents/skills/test/SKILL.md"
        skill.parent.mkdir(parents=True)
        skill.write_text("---\nname: review\ndescription: Inspect changes\n---\nprivate instructions")
        with patch.dict("os.environ", CODEX_HOME=str(self.data), COAGENTSPACE_CWD=str(self.data)), \
                patch.object(Path, "home", return_value=self.data / "home"):
            response = self.client.get(endpoint, headers=self.headers)
        self.assertEqual(response.json(), [
            {"kind": "Skill", "name": "review", "desc": "Inspect changes"},
            {"kind": "MCP", "name": "coagentspace"}, {"kind": "MCP", "name": "docs"},
        ])
        self.assertEqual(self._queue(second), [])

    def test_antigravity_catalog_and_switch_use_the_cli_model_slug(self):
        app.registry.seed({"antigravity": {"command": "agy-model-test"}})
        app.registry.register("antigravity")
        output = ("gemini-4-carbon-high\tGemini 4 Carbon (High)\n"
                  "gemini-pro-orchestrator\tOrchestrator (Carbon)\n"
                  "unsafe slug\tInvalid Choice\n")
        with patch("registry.subprocess.check_output", return_value=output) as catalog:
            state = app.registry.get_agent_config()["antigravity"]
            self.assertEqual(state["models"], ["gemini-4-carbon-high", "gemini-pro-orchestrator"])
            self.assertEqual(state["model_options"]["gemini-4-carbon-high"], {
                "display_name": "Gemini 4 Carbon (High)", "efforts": [], "embedded_effort": "high",
            })
            endpoint = "/api/agent/antigravity/model"
            response = self.client.post(endpoint, json={"model": "gemini-4-carbon-high"}, headers=self.headers)
            self.assertEqual(response.status_code, 200)
            self.assertEqual(response.json()["current_effort"], "high")
            response = self.client.post(endpoint, json={"effort": "low"}, headers=self.headers)
            self.assertEqual(response.status_code, 400)
            response = self.client.post(endpoint, json={"model": "gemini-pro-orchestrator"}, headers=self.headers)
            self.assertEqual(response.status_code, 200)
            self.assertIsNone(response.json()["current_effort"])
            self.assertEqual([entry["text"] for entry in self._queue("antigravity")], [
                "/model gemini-4-carbon-high", "/model gemini-pro-orchestrator",
            ])
            catalog.assert_called_once()

    def test_model_endpoint_whitelists_and_queues_a_command(self):
        endpoint = "/api/agent/codex/model"
        self.assertEqual(self.client.post(endpoint, json={"model": self.MODEL}).status_code, 403)
        for update in ({}, {"model": None}, {"effort": None},
                       {"model": "unlisted"}, {"effort": "unlisted"}):
            denied = self.client.post(endpoint, json=update, headers=self.headers)
            self.assertEqual(denied.status_code, 400)
        self.assertEqual(self._queue(), [])

        response = self.client.post(endpoint, json={"model": self.MODEL}, headers=self.headers)
        self.assertEqual(response.status_code, 200)
        self.assertEqual(self._queue()[-1]["kind"], "command")
        self.assertEqual(self._queue()[-1]["text"], f"/model {self.MODEL} --reasoning={self.DEFAULT_EFFORT}")
        self.assertEqual(app.registry.get_agent_config()["codex"]["current_model"], self.MODEL)
        self.assertEqual(app.registry.get_agent_config()["codex"]["current_effort"], self.DEFAULT_EFFORT)

        claude = self.client.post("/api/register", json={"base": "claude"}).json()
        response = self.client.post(
            f"/api/agent/{claude['name']}/model",
            json={"model": "sonnet", "effort": "high"}, headers=self.headers,
        )
        self.assertEqual(response.status_code, 200)
        self.assertEqual([entry["text"] for entry in self._queue("claude")], ["/model sonnet", "/effort high"])

    def test_codex_effort_only_command_uses_current_or_default_model(self):
        endpoint = "/api/agent/codex/model"
        response = self.client.post(endpoint, json={"effort": "medium"}, headers=self.headers)
        self.assertEqual(response.status_code, 200)
        self.assertEqual(
            self._queue()[-1]["text"],
            f"/model {self.DEFAULT_MODEL} --reasoning=medium",
        )

        self.client.post(endpoint, json={"model": self.MODEL}, headers=self.headers)
        response = self.client.post(endpoint, json={"effort": self.EFFORT}, headers=self.headers)
        self.assertEqual(response.status_code, 200)
        self.assertEqual(self._queue()[-1]["text"], f"/model {self.MODEL} --reasoning={self.EFFORT}")
        self.assertEqual(app.registry.get_agent_config()["codex"]["current_effort"], self.EFFORT)

    def _use_codex_catalog(self):
        app.registry.seed({"codex": {}})
        cache = self.data / "models_cache.json"
        cache.write_text(json.dumps({"models": [
            {"slug": "luna", "display_name": "GPT Luna", "visibility": "list", "priority": 2,
             "supported_reasoning_levels": [{"effort": "high"}]},
            {"slug": "hidden", "visibility": "hide", "priority": 0,
             "supported_reasoning_levels": [{"effort": "high"}]},
            {"slug": "sol", "display_name": "GPT Sol", "visibility": "list", "priority": 1,
             "supported_reasoning_levels": [{"effort": "high"}, {"effort": "ultra"}]},
        ]}), encoding="utf-8")
        self.enterContext(patch.dict("os.environ", {"CODEX_HOME": str(self.data)}))
        return cache

    def test_codex_catalog_filters_orders_and_refreshes_options(self):
        cache = self._use_codex_catalog()
        catalog = cache.read_bytes()
        state = app.registry.get_agent_config()["codex"]
        self.assertEqual(state["models"], ["sol", "luna"])
        self.assertEqual(state["model_options"], {
            "sol": {"display_name": "GPT Sol", "efforts": ["high", "ultra"]},
            "luna": {"display_name": "GPT Luna", "efforts": ["high"]},
        })
        cache.write_text("{", encoding="utf-8")
        self.assertNotIn("models", app.registry.get_agent_config()["codex"])
        cache.unlink()
        self.assertNotIn("models", app.registry.get_agent_config()["codex"])
        cache.write_bytes(catalog)
        app.registry.seed({"codex": {"models": ["pinned"], "efforts": ["low"]}})
        self.assertEqual(app.registry.get_agent_config()["codex"]["models"], ["pinned"])

    def test_codex_catalog_validates_effort_for_selected_model(self):
        self._use_codex_catalog()
        endpoint = "/api/agent/codex/model"
        allowed = self.client.post(endpoint, json={"model": "sol", "effort": "ultra"},
                                   headers=self.headers)
        self.assertEqual(allowed.status_code, 200)
        for update in ({"model": "luna", "effort": "ultra"}, {"model": "luna"}):
            denied = self.client.post(endpoint, json=update, headers=self.headers)
            self.assertEqual(denied.status_code, 400)
        self.assertEqual([entry["text"] for entry in self._queue()], ["/model sol --reasoning=ultra"])

    def test_wrapper_injects_command_raw_and_accepts_model_confirmation(self):
        entries = wrapper._latest_queue_entries([
            {"channel": "general", "text": "mention"},
            {"channel": "general", "kind": "command", "text": "/model opus"},
        ])
        self.assertEqual([entry["text"] for entry in entries], ["mention", "/model opus"])

        injected = []
        idle_reported = threading.Event()
        retry_state = {
            "awaiting_idle": True,
            "awaiting_since": time.monotonic(),
            "retry_id": "in-flight",
            "report": (None, None),
            "idle_reported": idle_reported,
        }

        def stop_after_command_wait(seconds):
            if seconds != 1.5:
                raise KeyboardInterrupt

        with patch.object(wrapper, "take_triggers", side_effect=[
            [json.dumps({"kind": "command", "channel": "general", "text": "/model opus"})], []
        ]), patch.object(wrapper.time, "sleep", side_effect=stop_after_command_wait):
            with self.assertRaises(KeyboardInterrupt):
                wrapper._queue_watcher(
                    lambda: ("codex", self.data / "codex_queue.jsonl"),
                    injected.append,
                    capture_fn=lambda: "Switch model? 1. Yes, switch",
                    retry_state=retry_state,
                )
        self.assertEqual(injected, ["/model opus", ""])


if __name__ == "__main__":
    unittest.main()
