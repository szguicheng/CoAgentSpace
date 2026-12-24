import tests  # noqa: F401
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from capabilities import agent_capabilities


class CapabilityTests(unittest.TestCase):
    def test_provider_scopes_and_disabled_entries(self):
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp).resolve()
            project = home / "repo"

            def write(name, content):
                path = home / name
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text(content, encoding="utf-8")

            write("repo/.git", "")
            write(".agents/skills/test/SKILL.md", "---\nname: shared\ndescription: Global\n---")
            write("repo/.agents/skills/test/SKILL.md", "---\nname: shared\ndescription: Project\n---")
            write(".gemini/config/mcp_config.json", '{"mcpServers":{"hidden":{"disabled":true}}}')
            write("repo/.agents/plugins/demo/mcp_config.json", '{"mcpServers":{"calendar":{}}}')
            write(".claude/skills/foo/SKILL.md", "---\nname: foo\ndisable-model-invocation: true\n---")
            write("repo/.claude/skills/bar/SKILL.md", "---\nname: bar\n---")
            write("repo/.mcp.json", '{"mcpServers":{"docs":{}}}')
            write(".codex/config.toml", '[plugins."example@local"]\nenabled=true')
            write(".codex/plugins/cache/local/example/1/skills/foo/SKILL.md", "---\nname: foo\n---")
            with patch.object(Path, "home", return_value=home), patch.dict(
                "os.environ", CODEX_HOME=str(home / ".codex"), CLAUDE_CONFIG_DIR=""
            ):
                def catalog(base):
                    return {item["name"]: item.get("desc") for item in agent_capabilities(base, project / "src")}

                self.assertEqual(catalog("claude"), {"bar": "", "coagentspace": None, "docs": None})
                self.assertEqual(catalog("antigravity"), {"shared": "Project", "coagentspace": None, "calendar": None})
                self.assertEqual(catalog("codex")["example:foo"], "")
                self.assertEqual(catalog("gemini"), {})
