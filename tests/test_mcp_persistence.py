import tests  # noqa: F401
import json
import tempfile
import threading
import unittest
from contextlib import contextmanager
from pathlib import Path
from unittest.mock import patch

import atomic_file
import mcp_bridge
import registry


class SaveLock:
    def __init__(self, second_waiting):
        self._lock = threading.Lock()
        self._second_waiting = second_waiting

    def __enter__(self):
        if threading.current_thread().name == "second-save":
            self._second_waiting.set()
        self._lock.acquire()
        return self

    def __exit__(self, exc_type, exc_value, traceback):
        self._lock.release()


class McpPersistenceTests(unittest.TestCase):
    def test_rename_saves_serialize_snapshots(self):
        with tempfile.TemporaryDirectory() as directory:
            rename_path = Path(directory) / "renames.json"
            first_writer_entered = threading.Event()
            release_first_writer = threading.Event()
            second_waiting = threading.Event()
            second_finished = threading.Event()
            errors = []
            runtime_registry = registry.RuntimeRegistry(directory)

            @contextmanager
            def delayed_writer(path):
                with atomic_file.atomic_text_writer(path) as stream:
                    if threading.current_thread().name == "first-save":
                        first_writer_entered.set()
                        if not release_first_writer.wait(2):
                            raise TimeoutError("test did not release first writer")
                    yield stream

            def save(done=None):
                try:
                    runtime_registry._save_renames()
                except Exception as exc:
                    errors.append(exc)
                finally:
                    if done:
                        done.set()

            with (
                patch.object(runtime_registry, "_rename_persist_lock", SaveLock(second_waiting)),
                patch.object(registry, "atomic_text_writer", delayed_writer),
            ):
                with runtime_registry._lock:
                    runtime_registry._renames["old"] = "middle"
                first = threading.Thread(target=save, name="first-save")
                second = threading.Thread(
                    target=save, args=(second_finished,), name="second-save"
                )
                first.start()
                try:
                    self.assertTrue(first_writer_entered.wait(2))
                    with runtime_registry._lock:
                        runtime_registry._renames["old"] = "new"
                    second.start()
                    self.assertTrue(second_waiting.wait(2))
                    self.assertFalse(second_finished.wait(0.05))
                finally:
                    release_first_writer.set()
                    first.join(2)
                    if second.ident is not None:
                        second.join(2)

            self.assertFalse(first.is_alive())
            self.assertFalse(second.is_alive())
            self.assertEqual(errors, [])
            self.assertEqual(json.loads(rename_path.read_text(encoding="utf-8")), {"old": "new"})

    def _assert_later_role_save_wins(self):
        with tempfile.TemporaryDirectory() as directory:
            role_path = Path(directory) / "roles.json"
            first_writer_entered = threading.Event()
            release_first_writer = threading.Event()
            second_waiting = threading.Event()
            second_finished = threading.Event()
            errors = []

            @contextmanager
            def delayed_writer(path):
                with atomic_file.atomic_text_writer(path) as stream:
                    if threading.current_thread().name == "first-save":
                        first_writer_entered.set()
                        if not release_first_writer.wait(2):
                            raise TimeoutError("test did not release first writer")
                    yield stream

            def save(done=None):
                try:
                    mcp_bridge._save_roles()
                except Exception as exc:
                    errors.append(exc)
                finally:
                    if done:
                        done.set()

            with (
                patch.object(mcp_bridge, "_ROLES_FILE", role_path),
                patch.object(mcp_bridge, "_roles", {"codex": "before"}),
                patch.object(mcp_bridge, "_role_persist_lock", SaveLock(second_waiting)),
                patch.object(mcp_bridge, "atomic_text_writer", delayed_writer),
            ):
                first = threading.Thread(target=save, name="first-save")
                second = threading.Thread(
                    target=save, args=(second_finished,), name="second-save"
                )
                first.start()
                try:
                    self.assertTrue(first_writer_entered.wait(2))
                    with mcp_bridge._roles_lock:
                        mcp_bridge._roles["codex"] = "after"
                    second.start()
                    self.assertTrue(second_waiting.wait(2))
                    self.assertFalse(second_finished.wait(0.05))
                finally:
                    release_first_writer.set()
                    first.join(2)
                    if second.ident is not None:
                        second.join(2)

            self.assertFalse(first.is_alive())
            self.assertFalse(second.is_alive())
            self.assertEqual(errors, [])
            self.assertEqual(json.loads(role_path.read_text(encoding="utf-8")), {"codex": "after"})

    def test_role_saves_serialize_snapshots(self):
        self._assert_later_role_save_wins()

    def test_cursor_saves_serialize_snapshots(self):
        with tempfile.TemporaryDirectory() as directory:
            cursor_path = Path(directory) / "cursors.json"
            first_writer_entered = threading.Event()
            release_first_writer = threading.Event()
            second_waiting = threading.Event()
            second_finished = threading.Event()
            errors = []

            @contextmanager
            def delayed_writer(path):
                with atomic_file.atomic_text_writer(path) as stream:
                    if threading.current_thread().name == "first-save":
                        first_writer_entered.set()
                        if not release_first_writer.wait(2):
                            raise TimeoutError("test did not release first writer")
                    yield stream

            def save(done=None):
                try:
                    mcp_bridge._save_cursors()
                except Exception as exc:
                    errors.append(exc)
                finally:
                    if done:
                        done.set()

            with (
                patch.object(mcp_bridge, "_CURSORS_FILE", cursor_path),
                patch.object(mcp_bridge, "_cursors", {"codex": {"general": 1}}),
                patch.object(mcp_bridge, "_cursor_persist_lock", SaveLock(second_waiting)),
                patch.object(mcp_bridge, "atomic_text_writer", delayed_writer),
            ):
                first = threading.Thread(target=save, name="first-save")
                second = threading.Thread(
                    target=save, args=(second_finished,), name="second-save"
                )
                first.start()
                try:
                    self.assertTrue(first_writer_entered.wait(2))
                    with mcp_bridge._cursors_lock:
                        mcp_bridge._cursors["codex"]["general"] = 2
                    second.start()
                    self.assertTrue(second_waiting.wait(2))
                    self.assertFalse(second_finished.wait(0.05))
                finally:
                    release_first_writer.set()
                    first.join(2)
                    if second.ident is not None:
                        second.join(2)

            self.assertFalse(first.is_alive())
            self.assertFalse(second.is_alive())
            self.assertEqual(errors, [])
            self.assertEqual(
                json.loads(cursor_path.read_text(encoding="utf-8")),
                {"codex": {"general": 2}},
            )
