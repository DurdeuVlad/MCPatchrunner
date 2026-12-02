import io
import json
import sqlite3
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest.mock import patch
from urllib.error import HTTPError, URLError

from mcpatchrunner import announce, baseline


def release(rid, when="2026-01-01T00:00:00Z", notes="changes", tag=None):
    tag = tag or f"v{rid}"
    return {"id": rid, "draft": False, "prerelease": False, "published_at": when,
            "tag_name": tag, "name": tag, "body": notes,
            "html_url": f"https://github.com/owner/repo/releases/tag/{tag}"}


class AnnouncementTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.db = Path(self.tmp.name) / "state.db"
        self.meta = {"id": 123, "full_name": "owner/repo", "private": False}
        with patch.object(baseline, "get_json", side_effect=[(self.meta, None), ([release(1)], None)]):
            baseline.create_baseline("owner/repo", self.db)

    def enqueue(self, releases, metadata=None):
        with patch.object(baseline, "get_json", side_effect=[(metadata or self.meta, None), (releases, None)]):
            return announce.enqueue("owner/repo", self.db, "12345")

    def states(self):
        with sqlite3.connect(self.db) as db:
            return db.execute("select release_id,state,message_id from announcements order by release_id").fetchall()

    def test_multiple_oldest_first_and_no_restart_repost(self):
        items = [release(3, "2026-01-03T00:00:00Z"), release(2, "2026-01-02T00:00:00Z"), release(1)]
        self.assertEqual(self.enqueue(items), 2)
        with patch.object(announce, "send", side_effect=[("sent", "22", None, 0), ("sent", "33", None, 0)]) as send:
            self.assertEqual(announce.deliver("owner/repo", self.db, "token"), "complete")
        self.assertIn("v2", send.call_args_list[0].args[1])
        self.assertIn("v3", send.call_args_list[1].args[1])
        self.assertEqual(self.enqueue(items), 0)
        with patch.object(announce, "send", side_effect=AssertionError("reposted")):
            self.assertEqual(announce.deliver("owner/repo", self.db, "token"), "complete")
        self.assertEqual(self.states(), [(2, "sent", "22"), (3, "sent", "33")])

    def test_scan_failure_or_private_source_preserves_unseen(self):
        self.enqueue([release(2)])
        for meta in [dict(self.meta, private=True), dict(self.meta, id=999)]:
            with self.assertRaises(baseline.BaselineError):
                self.enqueue([release(2), release(3)], meta)
        with patch.object(baseline, "get_json", side_effect=[(self.meta, None), baseline.BaselineError("failure")]):
            with self.assertRaises(baseline.BaselineError):
                announce.enqueue("owner/repo", self.db, "12345")
        self.assertEqual(self.states(), [(2, "queued", None)])

    def test_bad_release_rolls_back_whole_batch(self):
        bad = release(3)
        bad["html_url"] = "https://evil.example/x"
        with self.assertRaises(baseline.BaselineError):
            self.enqueue([release(2), bad])
        self.assertEqual(self.states(), [])
        self.assertEqual(self.enqueue([release(2), release(3)]), 2)

    def test_empty_notes_truncation_and_correct_link(self):
        _, content = announce.announcement("owner/repo", release(2, notes=""))
        self.assertIn("No release notes were provided.", content)
        _, content = announce.announcement("owner/repo", release(2, notes="😀" * 4000))
        self.assertLessEqual(len(content.encode("utf-16-le")) // 2, 2000)
        self.assertTrue(content.endswith("https://github.com/owner/repo/releases/tag/v2"))
        bad = release(2); bad["html_url"] = "https://github.com/owner/repo/releases/tag/v3"
        with self.assertRaises(baseline.BaselineError):
            announce.announcement("owner/repo", bad)

    def test_long_notes_direct_reader_to_full_warnings(self):
        notes = "Ordinary change. " * 300 + "BREAKING: back up before upgrading."
        _, content = announce.announcement("owner/repo", release(2, notes=notes))
        self.assertIn("see the full release for all changes and warnings", content)
        self.assertIn("https://github.com/owner/repo/releases/tag/v2", content)
        self.assertNotIn("Ordinary change.", content)
        self.assertIn("BREAKING: back up before upgrading.", content)

    def test_long_notes_preserve_warning_section_body(self):
        notes = ("Routine details. " * 300 + "\n## Breaking changes\n"
                 "- Delete your old config before restarting.\n"
                 "## Other changes\nRoutine trailing information.")
        _, content = announce.announcement("owner/repo", release(2, notes=notes))
        self.assertIn("## Breaking changes", content)
        self.assertIn("- Delete your old config before restarting.", content)
        self.assertNotIn("Routine trailing information.", content)
        self.assertLessEqual(len(content.encode("utf-16-le")) // 2, 2000)

    def test_oversized_warnings_are_explicitly_marked_omitted(self):
        notes = "BREAKING: " + "danger " * 1000
        _, content = announce.announcement("owner/repo", release(2, notes=notes))
        self.assertIn("BREAKING:", content)
        self.assertIn("Some warning text was omitted", content)
        self.assertLessEqual(len(content.encode("utf-16-le")) // 2, 2000)
        self.assertTrue(content.endswith("https://github.com/owner/repo/releases/tag/v2"))

    def test_invalid_unicode_rejects_batch_without_partial_state(self):
        bad = release(3, notes="invalid \ud800")
        with self.assertRaises(baseline.BaselineError):
            self.enqueue([release(2), bad])
        self.assertEqual(self.states(), [])
        self.assertEqual(self.enqueue([release(2), release(3)]), 2)

    def test_inflight_and_ambiguous_never_retry(self):
        self.enqueue([release(2), release(3)])
        with patch.object(announce, "send", return_value=("ambiguous", None, "unknown", 0)) as sender:
            self.assertIn("held", announce.deliver("owner/repo", self.db, "token"))
            self.assertIn("held", announce.deliver("owner/repo", self.db, "token"))
            self.assertEqual(sender.call_count, 1)
        with sqlite3.connect(self.db) as db:
            db.execute("update announcements set state='inflight' where release_id=2")
        with patch.object(announce, "send", side_effect=AssertionError("blind retry")):
            self.assertIn("inflight", announce.deliver("owner/repo", self.db, "token"))

    def test_retry_after_and_channel_change(self):
        self.enqueue([release(2)])
        with patch.object(announce, "send", return_value=("queued", None, "rate limited", 10**12)) as sender:
            self.assertIn("held", announce.deliver("owner/repo", self.db, "token"))
            self.assertIn("rate limited", announce.deliver("owner/repo", self.db, "token"))
            self.assertEqual(sender.call_count, 1)
        with self.assertRaises(announce.DeliveryError):
            announce.enqueue("owner/repo", self.db, "999")

    def test_operator_confirms_existing_message_after_restart(self):
        self.enqueue([release(2)])
        with patch.object(announce, "send", return_value=("ambiguous", None, "unknown", 0)):
            announce.deliver("owner/repo", self.db, "token")
        announce.resolve(self.db, "owner/repo", 2, message_id="42")
        self.assertEqual(self.states(), [(2, "sent", "42")])
        with patch.object(announce, "send", side_effect=AssertionError("reposted")):
            self.assertEqual(announce.deliver("owner/repo", self.db, "token"), "complete")
        with self.assertRaises(announce.DeliveryError):
            announce.resolve(self.db, "owner/repo", 2, retry=True)

    def test_operator_explicitly_retries_reviewed_uncertain_send(self):
        self.enqueue([release(2)])
        with sqlite3.connect(self.db) as db:
            db.execute("update announcements set state='inflight' where release_id=2")
        with patch.dict("os.environ", {"DISCORD_BOT_TOKEN": "secret"}):
            self.assertEqual(announce.main(["owner/repo", "--db", str(self.db), "--channel", "12345", "--retry-uncertain", "2"]), 1)
            self.assertEqual(announce.main(["owner/repo", "--db", str(self.db), "--channel", "12345", "--retry-uncertain", "2", "--confirm-workers-stopped"]), 1)
        self.assertEqual(self.states(), [(2, "inflight", None)])
        with patch.dict("os.environ", {"DISCORD_BOT_TOKEN": "secret"}), \
             patch.object(baseline, "get_json", side_effect=[(self.meta, None), ([release(2)], None)]), \
             patch.object(announce, "send", return_value=("sent", "55", None, 0)):
            self.assertEqual(announce.main(["owner/repo", "--db", str(self.db), "--channel", "12345", "--retry-uncertain", "2", "--confirm-workers-stopped", "--confirm-not-delivered"]), 0)
        self.assertEqual(self.states(), [(2, "sent", "55")])

    def test_post_confirmation_db_failure_remains_inflight(self):
        self.enqueue([release(2)])
        with sqlite3.connect(self.db) as db:
            db.execute("create trigger fail_sent before update on announcements when NEW.state='sent' begin select raise(abort,'fail'); end")
        with patch.object(announce, "send", return_value=("sent", "99", None, 0)):
            with self.assertRaises(sqlite3.DatabaseError):
                announce.deliver("owner/repo", self.db, "token")
        self.assertEqual(self.states(), [(2, "inflight", None)])

    def test_concurrent_worker_does_not_duplicate_inflight_send(self):
        self.enqueue([release(2)])
        entered, finish = threading.Event(), threading.Event()
        results = []
        def blocking_send(*args):
            entered.set()
            self.assertTrue(finish.wait(5))
            return "sent", "77", None, 0
        with patch.object(announce, "send", side_effect=blocking_send) as sender:
            worker = threading.Thread(target=lambda: results.append(announce.deliver("owner/repo", self.db, "token")))
            worker.start()
            self.assertTrue(entered.wait(5))
            self.assertIn("inflight", announce.deliver("owner/repo", self.db, "token"))
            finish.set()
            worker.join(5)
            self.assertFalse(worker.is_alive())
            self.assertEqual(sender.call_count, 1)
        self.assertEqual(results, ["complete"])

    def test_rate_limit_retries_after_delay(self):
        self.enqueue([release(2)])
        with patch.object(announce, "send", side_effect=[("queued", None, "rate limit", time.time() + 10), ("sent", "88", None, 0)]) as sender:
            self.assertIn("held", announce.deliver("owner/repo", self.db, "token"))
            with patch.object(announce.time, "time", return_value=time.time() + 11):
                self.assertEqual(announce.deliver("owner/repo", self.db, "token"), "complete")
            self.assertEqual(sender.call_count, 2)

    def test_private_source_prevents_queued_send_at_entrypoint(self):
        self.enqueue([release(2)])
        with patch.dict("os.environ", {"DISCORD_BOT_TOKEN": "secret"}), \
             patch.object(baseline, "get_json", return_value=(dict(self.meta, private=True), None)), \
             patch.object(announce, "send") as sender:
            self.assertEqual(announce.main(["owner/repo", "--db", str(self.db), "--channel", "12345"]), 1)
            sender.assert_not_called()
        self.assertEqual(self.states(), [(2, "queued", None)])

    def test_http_request_suppresses_mentions_and_validates_response(self):
        class Response:
            def __enter__(self): return self
            def __exit__(self, *args): pass
            def read(self, *args): return b'{"id":"55","channel_id":"12345"}'
        with patch.object(announce, "build_opener") as opener:
            opener.return_value.open.return_value = Response()
            self.assertEqual(announce.send("12345", "@everyone", "secret")[0], "sent")
            request = opener.return_value.open.call_args.args[0]
            self.assertEqual(json.loads(request.data)["allowed_mentions"], {"parse": []})
            self.assertEqual(request.full_url, "https://discord.com/api/v10/channels/12345/messages")

    def test_http_errors_classified_safely(self):
        for error, expected in [
            (HTTPError("https://discord.com", 429, "", {}, io.BytesIO(b'{"retry_after":2}')), "queued"),
            (HTTPError("https://discord.com", 403, "", {}, io.BytesIO(b'{}')), "failed"),
            (HTTPError("https://discord.com", 500, "", {}, io.BytesIO(b'{}')), "ambiguous"),
            (URLError("timeout"), "ambiguous")]:
            with self.subTest(error=error), patch.object(announce, "build_opener") as opener:
                opener.return_value.open.side_effect = error
                self.assertEqual(announce.send("12345", "x", "token")[0], expected)


if __name__ == "__main__":
    unittest.main()
