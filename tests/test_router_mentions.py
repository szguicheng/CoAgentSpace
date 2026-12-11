import tests  # noqa: F401
import unittest

from router import Router


class MentionParsingTests(unittest.TestCase):
    def test_only_addressing_mentions_route(self):
        r = Router(["codex", "claude"])
        cases = {
            "交给@codex 实现": ["codex"],
            "带 @ 的 `@codex /continue` 会": [],
            "```\n@codex x\n```\nthen @claude review": ["claude"],
            "> @codex said\n@claude ok": ["claude"],
            "mail a@codex.com": [],
            "Codex did it": [],
            "```text\n``` is shorthand\n@codex is an example\n```\n@claude please check": ["claude"],
            "~~~text\n@codex example\n~~~~\n@claude please check": ["claude"],
            "```text\n@codex in an unfinished fence": [],
            "示例 `start\n@codex /continue`。交给@claude 检查": ["claude"],
            "不完整的 ` 引号\n\n@claude 检查 `示例`": ["claude"],
            r"写成 \@codex 只是展示。交给@claude 检查": ["claude"],
            "mail a+@codex.com": [],
        }
        for text, expected in cases.items():
            with self.subTest(text=text):
                self.assertEqual(sorted(r.parse_mentions(text)), expected)


if __name__ == "__main__":
    unittest.main()
