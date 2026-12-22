"""Cross-process locking and draining for agent trigger queues."""

import json
import os
from contextlib import contextmanager
from pathlib import Path
from uuid import uuid4


HANDOFF_RULE = (
    "Default to plain names. An @mention wakes an agent. Use @name only when you need that "
    "agent to act or answer now, and state the specific task or question. "
    "For citations, credit, thanks, status updates, or replies to the user, write names without the at sign."
)


def mention_prompt(channel: str, job_id: int | None = None) -> str:
    target = f"job_id={job_id}" if job_id is not None else f"channel={channel!r}"
    return (
        f"You were mentioned in CoAgentSpace. Use the coagentspace MCP server to call "
        f"chat_read({target}), act on the request, and reply with chat_send({target}, ...). "
        "If tools are deferred, search for coagentspace chat_read and chat_send."
    )


@contextmanager
def _queue_lock(queue_file: Path):
    lock_file = queue_file.with_name(queue_file.name + ".lock")
    lock_file.parent.mkdir(parents=True, exist_ok=True)
    with open(lock_file, "a+b") as lock:
        if os.name == "nt":
            import msvcrt
            lock.seek(0, os.SEEK_END)
            if lock.tell() == 0:
                lock.write(b"\0")
                lock.flush()
            lock.seek(0)
            msvcrt.locking(lock.fileno(), msvcrt.LK_LOCK, 1)
        else:
            import fcntl
            fcntl.flock(lock.fileno(), fcntl.LOCK_EX)
        try:
            yield
        finally:
            if os.name == "nt":
                lock.seek(0)
                msvcrt.locking(lock.fileno(), msvcrt.LK_UNLCK, 1)
            else:
                fcntl.flock(lock.fileno(), fcntl.LOCK_UN)


def append_trigger(queue_file: Path, entry: dict):
    queue_file.parent.mkdir(parents=True, exist_ok=True)
    with _queue_lock(queue_file):
        with open(queue_file, "a", encoding="utf-8") as queue:
            queue.write(json.dumps(entry) + "\n")


def take_triggers(queue_file: Path) -> list[str]:
    """Detach and read complete queue snapshots while excluding other consumers."""
    with _queue_lock(queue_file):
        snapshots = list(queue_file.parent.glob(queue_file.name + ".draining.*"))
        if queue_file.exists() and queue_file.stat().st_size:
            snapshot = queue_file.with_name(
                f"{queue_file.name}.draining.{os.getpid()}.{uuid4().hex}"
            )
            os.replace(queue_file, snapshot)
            snapshots.append(snapshot)
        snapshots.sort(key=lambda path: (path.stat().st_mtime_ns, path.name))
        lines = []
        for snapshot in snapshots:
            content = snapshot.read_text("utf-8")
            lines.extend(content.splitlines())
            snapshot.unlink()
    return lines
