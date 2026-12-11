import tests  # noqa: F401
import io
import json
import tempfile
import unittest
from pathlib import Path
import zipfile

from archive import build_export, import_archive
from jobs import JobStore
from rules import RuleStore
from store import MessageStore
from summaries import SummaryStore


def project_stores(path):
    return (
        MessageStore(str(path / "messages.jsonl")),
        JobStore(str(path / "jobs.json")),
        RuleStore(str(path / "rules.json")),
        SummaryStore(str(path / "summaries.json")),
    )


def replace_archive_member(data, name, content):
    source = zipfile.ZipFile(io.BytesIO(data))
    output = io.BytesIO()
    with zipfile.ZipFile(output, "w", zipfile.ZIP_DEFLATED) as target:
        for member in source.namelist():
            target.writestr(member, content if member == name else source.read(member))
    return output.getvalue()


class ArchiveTests(unittest.TestCase):
    def test_round_trip_and_repeat_import(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            source = project_stores(root / "source")
            store, jobs, rules, summaries = source
            parent = store.add("user", "Original\u2028message", channel="review")
            store.add("codex", "Reply", reply_to=parent["id"], channel="review")
            jobs.create("Review", "job", "review", "user", status="closed")
            rules.propose("Keep replies concise", "user")
            summaries.write("review", "Review summary", "user")

            data = build_export(*source)
            target = project_stores(root / "target")
            target[0].add("user", "Existing message")
            channels = ["general"]
            report = import_archive(data, *target, channels)
            self.assertTrue(report["ok"])
            self.assertEqual(channels, ["general", "review"])
            original, reply = target[0].get_recent(channel="review")
            self.assertEqual(reply["reply_to"], original["id"])
            self.assertEqual(target[1].list_all()[0]["status"], "closed")
            self.assertEqual(target[2].list_all()[0]["text"], "Keep replies concise")
            self.assertEqual(target[3].get("review")["text"], "Review summary")
            repeat = import_archive(data, *target, channels)
            self.assertEqual(repeat["sections"]["messages"]["duplicates"], 2)
            self.assertEqual(repeat["sections"]["jobs"]["duplicates"], 1)
            self.assertEqual(repeat["sections"]["rules"]["duplicates"], 1)

    def test_malformed_members_are_rejected_before_any_store_changes(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            source = project_stores(root / "source")
            source[0].add("user", "Archive message")
            source[0].add("user", "Another archive message")
            source[1].create("Archive job", "job", "general", "user")
            source[2].propose("Archive rule", "user")
            source[3].write("general", "Archive summary", "user")
            valid_archive = build_export(*source)

            valid_line = json.dumps({
                "uid": "would-be-imported",
                "sender": "user",
                "text": "Would be imported before a later invalid row",
                "channel": "created-before-error",
            })
            cases = [
                ("manifest.json", b"[]"),
                ("jobs.json", b"{}"),
                ("rules.json", b"{}"),
                ("summaries.json", b"{}"),
                ("messages.jsonl", (valid_line + '\n{"sender":"user","text":17}\n').encode()),
                ("messages.jsonl", b"{\xff}\n"),
                ("jobs.json", json.dumps([{
                    "title": "Would be imported",
                    "messages": [{"sender": "agent", "text": 17}],
                }]).encode()),
            ]

            for index, (member, content) in enumerate(cases):
                with self.subTest(member=member, index=index), tempfile.TemporaryDirectory() as target_dir:
                    target = project_stores(Path(target_dir))
                    target[0].add("user", "Keep existing message")
                    target[1].create("Keep existing job", "job", "general", "user")
                    target[2].propose("Keep existing rule", "user")
                    target[3].write("general", "Keep existing summary", "user")
                    channels = ["general"]
                    before = (
                        target[0].get_recent(count=999_999_999),
                        target[1].list_all(),
                        target[2].list_all(),
                        target[3].get_all(),
                        list(channels),
                    )

                    report = import_archive(
                        replace_archive_member(valid_archive, member, content),
                        *target,
                        channels,
                    )

                    self.assertFalse(report["ok"])
                    self.assertEqual(target[0].get_recent(count=999_999_999), before[0])
                    self.assertEqual(target[1].list_all(), before[1])
                    self.assertEqual(target[2].list_all(), before[2])
                    self.assertEqual(target[3].get_all(), before[3])
                    self.assertEqual(channels, before[4])
