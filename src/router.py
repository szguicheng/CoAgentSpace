"""Message routing based on @mentions with per-channel loop guard."""

import re
from threading import Lock

_FENCE_RE = re.compile(r"^[ \t]*(`{3,}|~{3,})(.*)$")
_INLINE_CODE_RE = re.compile(
    r"(?<![\\`])(`+)(?!`)(?:(?!\n[ \t]*\n).)+?(?<!`)\1(?!`)", re.DOTALL,
)


def _mention_text(text: str) -> str:
    lines = []
    fence = ""
    for line in text.splitlines():
        if fence:
            marker = line.strip()
            if len(marker) >= len(fence) and not marker.rstrip(fence[0]):
                fence = ""
        elif not line.lstrip().startswith(">"):
            match = _FENCE_RE.match(line)
            if not match or (match[1][0] == "`" and "`" in match[2]):
                lines.append(line)
                continue
            fence = match[1]
        lines.append("")
    return _INLINE_CODE_RE.sub(" ", "\n".join(lines))


class Router:
    def __init__(self, agent_names: list[str], default_mention: str = "both",
                 max_hops: int = 4, online_checker=None):
        self.agent_names = set(n.lower() for n in agent_names)
        self.default_mention = default_mention
        self.max_hops = max_hops
        self._online_checker = online_checker  # callable() -> set of online agent names
        self._lock = Lock()
        self._channels: dict[str, dict] = {}
        self._build_pattern()

    def _get_ch(self, channel: str) -> dict:
        if channel not in self._channels:
            self._channels[channel] = {
                "hop_count": 0,
                "paused": False,
                "guard_emitted": False,
                "blocked_ids": [],
            }
        return self._channels[channel]

    def _build_pattern(self):
        # Sort longest-first so "gemini-2" is tried before "gemini"
        names = [re.escape(n) for n in sorted(self.agent_names, key=len, reverse=True)]
        alternatives = "|".join(names + ["both", "all"])
        self._mention_re = re.compile(
            # ASCII-only lookbehind keeps "交给@codex" working.
            rf"(?<![A-Za-z0-9_@./\\-])@({alternatives})(?![\w-]|\.[A-Za-z0-9])", re.IGNORECASE
        )

    def parse_mentions(self, text: str) -> list[str]:
        mentions = set()
        text = _mention_text(text)
        for match in self._mention_re.finditer(text):
            name = match.group(1).lower()
            if name in ("both", "all"):
                # Only tag online agents when using @all
                if self._online_checker:
                    online = self._online_checker()
                    mentions.update(n for n in self.agent_names if n in online)
                else:
                    mentions.update(self.agent_names)
            else:
                mentions.add(name)
        return list(mentions)

    def is_agent(self, sender: str) -> bool:
        return sender.lower() in self.agent_names

    def get_targets(self, sender: str, text: str, channel: str = "general", *,
                    msg_id: int | None = None, replay: bool = False) -> list[str]:
        """Determine which agents should receive this message."""
        mentions = self.parse_mentions(text)
        if not replay and not self.is_agent(sender):
            with self._lock:
                state = self._get_ch(channel)
                if not state["paused"]:
                    state["hop_count"] = 0
            if mentions:
                return mentions
            if self.default_mention in ("both", "all"):
                return list(self.agent_names)
            return [] if self.default_mention == "none" else [self.default_mention]

        targets = [target for target in mentions if target != sender.lower()]
        if not targets or replay:
            return targets
        with self._lock:
            ch = self._get_ch(channel)
            if not ch["paused"]:
                ch["hop_count"] += 1
                if ch["hop_count"] <= self.max_hops:
                    return targets
                ch["paused"] = True
            if msg_id is not None:
                ch["blocked_ids"].append(msg_id)
        return []

    def continue_routing(self, channel: str = "general") -> list[int]:
        """Reset this channel's hop counter and return its blocked messages."""
        with self._lock:
            ch = self._get_ch(channel)
            blocked_ids = ch["blocked_ids"]
            ch.update(hop_count=0, paused=False, guard_emitted=False, blocked_ids=[])
        return blocked_ids

    def is_paused(self, channel: str = "general") -> bool:
        return self._get_ch(channel)["paused"]

    def is_guard_emitted(self, channel: str = "general") -> bool:
        return self._get_ch(channel)["guard_emitted"]

    def set_guard_emitted(self, channel: str = "general"):
        self._get_ch(channel)["guard_emitted"] = True

    def update_agents(self, names: list[str]):
        """Replace the agent name set and rebuild the mention regex."""
        self.agent_names = set(n.lower() for n in names)
        self._build_pattern()
