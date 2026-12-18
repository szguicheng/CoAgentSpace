"""Retry a message-backed trigger after a terminal reports a fresh transient error."""

import logging
import re
from dataclasses import dataclass
from threading import RLock
from time import monotonic
from uuid import uuid4

import mcp_bridge

log = logging.getLogger(__name__)
_ERROR_LABEL = re.compile(r"[a-zA-Z0-9 ._:/()-]{1,80}")
_RECEIPT_LIMIT = 4096


@dataclass
class PendingTrigger:
    agent: str
    identity_id: str
    channel: str
    job_id: int | None
    msg_id: int
    after_id: int
    message: str
    prompt: str
    retry_id: str
    source_sender: str | None = None
    source_text: str | None = None
    human: bool = False
    retries: int = 0
    due: float | None = None


class RetryWatchdog:
    def __init__(self, options, store, jobs, router, registry, on_receipt=None):
        self.enabled = options.get("enabled", True)
        self.max_retries = max(0, options.get("max_retries", 3))
        self.backoff = options.get("backoff_seconds") or [15, 30, 60]
        self.store = store
        self.jobs = jobs
        self.router = router
        self.registry = registry
        self.pending: dict[tuple[str, str, int | None], PendingTrigger] = {}
        self.lock = RLock()
        self._receipts: dict[tuple[str, int | None, int], dict] = {}
        self._on_receipt = on_receipt

    def enqueue(self, write, agent, message, channel, job_id, prompt, msg_id, after_id,
                source_sender=None, source_text=None):
        with self.lock:
            instance = None
            if self.enabled and self.max_retries and msg_id is not None:
                instance = self.registry.get_instance(agent)
            retry_id = uuid4().hex if instance else None
            entry = write(
                agent, message, channel, job_id, prompt, retry_id,
                msg_id=msg_id, source_sender=source_sender, source_text=source_text,
            )
            if msg_id is not None:
                self._record_receipt(agent, job_id, msg_id, "queued")
            key = (agent, channel, job_id)
            self.pending.pop(key, None)
            if retry_id:
                self.pending[key] = PendingTrigger(
                    agent=agent, identity_id=instance["identity_id"], channel=channel,
                    job_id=job_id, msg_id=msg_id,
                    after_id=msg_id if after_id is None else after_id,
                    message=message, prompt=prompt, retry_id=retry_id,
                    source_sender=source_sender, source_text=source_text,
                    human=bool(entry.get("human")),
                )

    def _record_receipt(self, agent, job_id, msg_id, status):
        key = (agent, job_id, msg_id)
        current = self._receipts.get(key)
        if current and current["status"] in (status, "delivered"):
            return
        if current and current["status"] == "failed" and status == "queued":
            return
        self._receipts.pop(key, None)
        receipt = {"agent": agent, "job_id": job_id, "message_id": msg_id, "status": status}
        self._receipts[key] = receipt
        if len(self._receipts) > _RECEIPT_LIMIT:
            self._receipts.pop(next(iter(self._receipts)))
        if status != "queued" and self._on_receipt:
            self._on_receipt(receipt)

    def delivery_failed(self, agent, msg_id, job_id=None):
        if msg_id is not None:
            with self.lock:
                self._record_receipt(agent, job_id, msg_id, "failed")

    def acknowledge_read(self, agent, messages, job_id=None):
        with self.lock:
            for message in messages:
                msg_id = message["id"]
                if (agent, job_id, msg_id) in self._receipts:
                    self._record_receipt(agent, job_id, msg_id, "delivered")

    def receipts(self):
        with self.lock:
            return [receipt for receipt in self._receipts.values() if receipt["status"] != "queued"]

    def cancel(self, agent):
        with self.lock:
            for key in [key for key in self.pending if key[0] == agent]:
                del self.pending[key]

    def _supersedes(self, item, msg):
        if msg["id"] <= item.after_id or msg.get("type") in ("system", "join", "leave"):
            return False
        sender = msg["sender"].lower()
        return sender == item.agent or (
            sender != "system"
            and not self.registry.is_agent_family(sender)
            and not self.registry.is_registered(sender)
        )

    def on_message(self, msg, job_id=None):
        if msg["sender"] == "system" or msg.get("type") in ("system", "join", "leave"):
            return
        with self.lock:
            for key, item in list(self.pending.items()):
                if item.job_id == job_id and (
                    job_id is not None or item.channel == msg.get("channel", "general")
                ) and self._supersedes(item, msg):
                    del self.pending[key]

    def _superseded(self, item):
        if item.job_id is None:
            source = self.store.get_by_id(item.msg_id)
            messages = self.store.get_since(item.after_id, channel=item.channel)
        else:
            job = self.jobs.get(item.job_id)
            if not job or job.get("status") == "archived":
                return True
            messages = self.jobs.get_messages(item.job_id) or []
            source = next((msg for msg in messages if msg["id"] == item.msg_id), None)
        return not source or source.get("deleted") or any(
            self._supersedes(item, msg) for msg in messages
        )

    def on_activity(self, agent, active, retry_id, error_hint):
        with self.lock:
            if mcp_bridge.needs_input(agent):
                return
            agent_items = [
                (key, item) for key, item in self.pending.items()
                if item.agent == agent
            ]
            key = next(
                (key for key, item in agent_items if item.retry_id == retry_id),
                None,
            )
            if key is None and not retry_id and len(agent_items) == 1:
                key = agent_items[0][0]
            if key is None:
                return
            item = self.pending[key]
            if active:
                if item.due is not None:
                    del self.pending[key]
                return
            if retry_id != item.retry_id or item.due is not None:
                return
            if not isinstance(error_hint, str) or not _ERROR_LABEL.fullmatch(error_hint):
                return
            if self.router.is_paused(item.channel) or self._superseded(item):
                del self.pending[key]
                return
            if item.retries >= self.max_retries:
                del self.pending[key]
                self.delivery_failed(agent, item.msg_id, item.job_id)
                self._notice(item, f"{agent} exhausted {self.max_retries} retries ({error_hint}).")
                return
            delay = self.backoff[min(item.retries, len(self.backoff) - 1)]
            item.due = monotonic() + delay
            self._notice(
                item, f"{agent} stopped with {error_hint}. "
                f"Retry {item.retries + 1}/{self.max_retries} in {delay}s.",
            )

    def poll(self, agents, now=None):
        now = monotonic() if now is None else now
        with self.lock:
            for key, item in list(self.pending.items()):
                agent = item.agent
                instance = self.registry.get_instance(agent)
                if not instance or instance["identity_id"] != item.identity_id or not mcp_bridge.is_online(agent):
                    del self.pending[key]
                    continue
                if item.due is None:
                    continue
                if self.router.is_paused(item.channel):
                    del self.pending[key]
                    continue
                if mcp_bridge.is_active(agent) or mcp_bridge.needs_input(agent):
                    continue
                if item.due > now:
                    continue
                if self._superseded(item):
                    del self.pending[key]
                    continue
                retry_id = uuid4().hex
                try:
                    agents.trigger_sync(
                        agent, message=item.message, channel=item.channel, job_id=item.job_id,
                        prompt=self._prompt(item), retry_id=retry_id, msg_id=item.msg_id,
                        source_sender=item.source_sender, source_text=item.source_text,
                        human=item.human,
                    )
                except OSError:
                    log.exception("Could not queue retry for %s", agent)
                    continue
                item.retry_id = retry_id
                item.retries += 1
                item.due = None
                self._notice(item, f"Queued retry {item.retries}/{self.max_retries} for {agent}.")

    @staticmethod
    def _prompt(item):
        since_id = item.msg_id - 1
        if item.job_id is not None:
            read = f"chat_read(job_id={item.job_id})"
            send = f"chat_send(job_id={item.job_id}, message=...)"
        else:
            read = f"chat_read(channel={item.channel!r}, since_id={since_id})"
            send = f"chat_send(channel={item.channel!r}, message=..., reply_to={item.msg_id})"
        prompt = (
            f"Your previous attempt stopped after a transient error. Resume the task from "
            f"message #{item.msg_id} (since_id={since_id}). Use CoAgentSpace MCP {read} to recover the context, "
            f"and continue from any work already completed. When done, reply using {send}."
        )
        return f"{prompt}\nOriginal instructions: {item.prompt}" if item.prompt else prompt

    def _notice(self, item, text):
        text = f"[auto-retry] {text}"
        if item.job_id is None:
            self.store.add("system", text, msg_type="system", channel=item.channel)
        else:
            self.jobs.add_message(item.job_id, "system", text, msg_type="system")
