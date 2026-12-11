"""Agent trigger — writes to queue files picked up by visible worker terminals."""

import logging
import time
from pathlib import Path
from trigger_queue import append_trigger

log = logging.getLogger(__name__)


class AgentTrigger:
    def __init__(self, registry, data_dir: str = "./data", retry_watchdog=None,
                 on_error_clear=None):
        self._registry = registry
        self._data_dir = Path(data_dir)
        self._retry_watchdog = retry_watchdog
        self._on_error_clear = on_error_clear

    def is_available(self, name: str) -> bool:
        return self._registry.is_registered(name)

    def acknowledge_read(self, name: str, messages: list[dict], job_id: int | None = None):
        if self._retry_watchdog:
            self._retry_watchdog.acknowledge_read(name, messages, job_id)

    def delivery_failed(self, name: str, message_id: int | None, job_id: int | None = None):
        if self._retry_watchdog:
            self._retry_watchdog.delivery_failed(name, message_id, job_id)

    def get_status(self) -> dict:
        from mcp_bridge import (
            is_online, is_active, get_role, needs_input, get_error_hint, get_background_task,
        )
        instances = self._registry.get_all()
        return {
            name: {
                "available": is_online(name),
                "busy": is_active(name),
                "needs_input": needs_input(name),
                "background_task": get_background_task(name),
                "error": bool(error_hint := get_error_hint(name)),
                "error_hint": error_hint,
                "label": info["label"],
                "color": info["color"],
                "role": get_role(name),
            }
            for name, info in instances.items()
        }

    async def trigger(self, agent_name: str, message: str = "", channel: str = "general",
                      job_id: int | None = None, **kwargs):
        self.trigger_sync(agent_name, message, channel, job_id, **kwargs)

    def trigger_sync(self, agent_name: str, message: str = "", channel: str = "general",
                     job_id: int | None = None, *, prompt: str = "",
                     msg_id: int | None = None, after_id: int | None = None,
                     retry_id: str | None = None,
                     source_sender: str | None = None,
                     source_text: str | None = None,
                     human: bool | None = None, kind: str | None = None, **kwargs):
        """Write to the agent's queue file. The worker terminal picks it up."""
        if self._retry_watchdog and retry_id is None and kind != "command":
            self._retry_watchdog.enqueue(
                self._write, agent_name, message, channel, job_id, prompt, msg_id, after_id,
                source_sender, source_text,
            )
        else:
            self._write(agent_name, message, channel, job_id, prompt, retry_id,
                        msg_id=msg_id, source_sender=source_sender,
                        source_text=source_text, human=human,
                        is_retry=retry_id is not None, kind=kind)
        from mcp_bridge import set_error_hint
        if set_error_hint(agent_name, None) and self._on_error_clear:
            self._on_error_clear()

    def _write(self, agent_name, message, channel, job_id, prompt, retry_id,
               *, msg_id=None, source_sender=None, source_text=None, human=None,
               is_retry=False, kind=None):
        queue_file = self._data_dir / f"{agent_name}_queue.jsonl"
        self._data_dir.mkdir(parents=True, exist_ok=True)
        sender = source_sender or (message.split(":", 1)[0].strip() if ":" in message else "?")
        if human is None:
            human = bool(
                msg_id is not None
                and source_sender
                and source_sender.lower() != "system"
                and not self._registry.is_registered(source_sender)
                and not self._registry.is_agent_family(source_sender.lower())
            )
        entry = {
            "sender": sender,
            "text": message,
            "human": bool(human),
            "time": time.strftime("%H:%M:%S"),
            "channel": channel,
        }
        if msg_id is not None:
            entry["msg_id"] = msg_id
        if entry["human"] and isinstance(source_text, str):
            entry["source_text"] = source_text
        if is_retry:
            entry["is_retry"] = True
        if isinstance(prompt, str) and prompt.strip():
            entry["prompt"] = prompt.strip()
        if job_id is not None:
            entry["job_id"] = job_id
        if retry_id is not None:
            entry["retry_id"] = retry_id
        if kind is not None:
            entry["kind"] = kind

        append_trigger(queue_file, entry)

        log.info("Queued @%s %s (ch=%s, job=%s): %s", agent_name,
                 kind or "trigger", channel, job_id, message[:80])
        return entry
