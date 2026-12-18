import tests  # noqa: F401
import unittest

from wrapper import _latest_queue_entries, _trigger_excerpt_for_injection
from trigger_queue import mention_prompt


def human(message_id, text, **fields):
    return {
        "channel": "general", "msg_id": message_id, "human": True, "sender": "用户",
        "source_text": text, **fields,
    }


class TriggerPromptWrapperTests(unittest.TestCase):
    def test_mentions_identify_the_mcp_server_and_reply_scope(self):
        for job, target in ((None, "channel='general'"), (42, "job_id=42")):
            prompt = mention_prompt("general", job)
            self.assertIn("coagentspace MCP", prompt)
            self.assertIn(f"chat_read({target})", prompt)
            self.assertIn(f"chat_send({target},", prompt)
            self.assertNotIn("WORKSPACE:", prompt)

    def test_collection_uses_human_text_in_order_without_controls(self):
        records = [
            human(0, "首条\x1b: 内容\n继续"),
            {"channel": "general", "msg_id": 1, "human": False, "sender": "codex",
             "source_text": "omit this"},
            human(1, "omit requeued source", is_retry=True),
            human(2, "第二条"),
        ]
        self.assertEqual(_latest_queue_entries(records), [records[-1]])
        trigger = _latest_queue_entries(records, collect_source=True)[0]
        self.assertEqual(
            _trigger_excerpt_for_injection(trigger, True, {}),
            "USER MESSAGE #0 用户: 首条: 内容\n继续\nUSER MESSAGE #2 用户: 第二条",
        )
        self.assertEqual(_trigger_excerpt_for_injection(trigger, False, {}), "")

    def test_collection_has_a_shared_unicode_limit_and_survives_deferral(self):
        first = _latest_queue_entries([human(1, "甲" * 1500)], collect_source=True)
        trigger = _latest_queue_entries(first + [human(2, "乙" * 1500)], collect_source=True)[0]
        text = _trigger_excerpt_for_injection(trigger, True, {})
        self.assertEqual(len(text), 2000)
        self.assertTrue(text.endswith("…"))
        self.assertEqual(text.count("USER MESSAGE #1"), 1)
        self.assertEqual(text.count("USER MESSAGE #2"), 1)

    def test_retry_uses_original_excerpt_and_opt_out_omits_it(self):
        retries = {}
        first = _latest_queue_entries([human(1, "原话", retry_id="first")], collect_source=True)[0]
        expected = _trigger_excerpt_for_injection(first, True, retries)
        retry = _latest_queue_entries([human(1, "后来内容", retry_id="retry", is_retry=True)], collect_source=True)[0]
        self.assertEqual(_trigger_excerpt_for_injection(retry, True, retries), expected)
        self.assertEqual(_trigger_excerpt_for_injection(retry, False, retries), "")
        opted_out = {}
        self.assertEqual(_trigger_excerpt_for_injection(first, False, opted_out), "")
        self.assertEqual(_trigger_excerpt_for_injection(retry, True, opted_out), "")
        self.assertEqual(_trigger_excerpt_for_injection(retry, True, {}), "")
