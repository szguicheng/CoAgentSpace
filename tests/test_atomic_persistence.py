import tests  # noqa: F401
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from atomic_file import atomic_text_writer
from registry import RuntimeRegistry


class AtomicPersistenceTests(unittest.TestCase):
    def test_failed_replace_preserves_original_and_cleans_temporary_file(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "state.json"
            path.write_text("old state", encoding="utf-8")
            os.chmod(path, 0o640)

            with patch("atomic_file.os.replace", side_effect=OSError("replace failed")):
                with self.assertRaisesRegex(OSError, "replace failed"):
                    with atomic_text_writer(path) as stream:
                        stream.write("new state")

            self.assertEqual(path.read_text(encoding="utf-8"), "old state")
            self.assertEqual(path.stat().st_mode & 0o777, 0o640)
            self.assertEqual(list(Path(directory).iterdir()), [path])

    def test_registry_save_surfaces_persistence_errors(self):
        with tempfile.TemporaryDirectory() as directory:
            registry = RuntimeRegistry(directory)
            with patch("atomic_file.os.replace", side_effect=OSError("disk unavailable")):
                with self.assertRaisesRegex(OSError, "disk unavailable"):
                    registry._save_instances()
