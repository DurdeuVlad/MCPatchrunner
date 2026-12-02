import sqlite3
import tempfile
import threading
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import patch

from mcpatchrunner import announce, baseline, config
from test_announce import release


class ConfigTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.db = Path(self.temp.name) / "state.db"
        self.now = datetime(2026, 12, 2, tzinfo=timezone.utc)
        self.meta = {"id": 123, "full_name": "owner/repo", "private": False}

    def add(self):
        with patch.object(config, "fetch_releases", return_value=(123, [release(1)])):
            return config.add(self.db, "github", "Owner/Repo", "My Project", "12345")

    def items(self):
        with sqlite3.connect(self.db) as db:
            return db.execute("SELECT release_id,state FROM announcements ORDER BY release_id").fetchall()

    def test_add_baselines_and_persists_without_secrets(self):
        result = self.add()
        self.assertEqual(result["display_name"], "My Project")
        self.assertTrue(result["enabled"])
        self.assertEqual(config.get(self.db, "OWNER/REPO"), result)
        self.assertNotIn("token", str(result).lower())
        with sqlite3.connect(self.db) as db:
            self.assertEqual(db.execute("SELECT release_id FROM seen_releases").fetchall(), [(1,)])

    def test_display_name_unicode_validation_precedes_scan_and_storage(self):
        with patch.object(config, "fetch_releases", side_effect=AssertionError("must not scan")):
            with self.assertRaisesRegex(config.ConfigError, "valid Unicode"):
                config.add(self.db, "github", "owner/repo", "bad\ud800", "12345")
        self.assertFalse(self.db.exists())
        with patch.object(config, "fetch_releases", return_value=(123, [release(1)])):
            result = config.add(self.db, "github", "owner/repo", "Étoile 🌟", "12345")
        self.assertEqual(result["display_name"], "Étoile 🌟")
        self.assertEqual(config.get(self.db, "owner/repo")["display_name"], "Étoile 🌟")

    def test_invalid_inputs_and_failed_baseline_never_enable(self):
        for args in [("curseforge", "123", "Name", "12345", False),
                     ("github", "owner/repo", "", "12345", False),
                     ("github", "owner/repo", "Name", "oops", False),
                     ("github", "owner/repo", "Name", "12345", "yes")]:
            with self.subTest(args=args), self.assertRaises((config.ConfigError, baseline.BaselineError)):
                config.add(self.db, *args)
        with patch.object(config, "fetch_releases", side_effect=baseline.BaselineError("failure")):
            with self.assertRaises(baseline.BaselineError):
                config.add(self.db, "github", "owner/repo", "Name", "12345")
        with self.assertRaises(config.ConfigError):
            config.get(self.db, "owner/repo")

    def test_legacy_migration_preserves_baseline_and_queue(self):
        with patch.object(baseline, "get_json", side_effect=[(self.meta, None), ([release(1)], None)]):
            baseline.create_baseline("owner/repo", self.db)
        with patch.object(baseline, "get_json", side_effect=[(self.meta, None), ([release(1), release(2)], None)]):
            self.assertEqual(announce.enqueue("owner/repo", self.db, "12345"), 1)
        self.assertTrue(config.get(self.db, "owner/repo")["enabled"])
        self.assertEqual(self.items(), [(2, "queued")])
        with sqlite3.connect(self.db) as db:
            self.assertEqual(db.execute("SELECT release_id FROM seen_releases ORDER BY release_id").fetchall(), [(1,), (2,)])

    def test_pause_blocks_enqueue_and_queued_delivery(self):
        self.add()
        with patch.object(baseline, "get_json", side_effect=[(self.meta, None), ([release(1), release(2)], None)]):
            announce.enqueue("owner/repo", self.db, "12345")
        config.pause(self.db, "owner/repo")
        with patch.object(baseline, "get_json", side_effect=AssertionError("scan while paused")):
            with self.assertRaises(announce.DeliveryError):
                announce.enqueue("owner/repo", self.db, "12345")
        with patch.object(announce, "send", side_effect=AssertionError("send while paused")):
            self.assertIn("paused", announce.deliver("owner/repo", self.db, "token"))
        self.assertEqual(self.items(), [(2, "queued")])

    def test_pause_rejects_inflight_and_then_blocks_new_claims(self):
        self.add()
        with patch.object(baseline, "get_json", side_effect=[(self.meta, None), ([release(2)], None)]):
            announce.enqueue("owner/repo", self.db, "12345")
        entered, finish = threading.Event(), threading.Event()
        def sender(*args):
            entered.set(); finish.wait(5)
            return "sent", "77", None, 0
        with patch.object(announce, "send", side_effect=sender):
            thread = threading.Thread(target=lambda: announce.deliver("owner/repo", self.db, "secret"))
            thread.start(); self.assertTrue(entered.wait(5))
            with self.assertRaises(config.ConfigError):
                config.pause(self.db, "owner/repo")
            finish.set(); thread.join(5)
        config.pause(self.db, "owner/repo")
        self.assertFalse(config.get(self.db, "owner/repo")["enabled"])

    def test_legacy_config_read_migrates_existing_destination(self):
        with patch.object(baseline, "get_json", side_effect=[(self.meta, None), ([release(1)], None)]):
            baseline.create_baseline("owner/repo", self.db)
        with sqlite3.connect(self.db) as db:
            announce.schema(db)
            db.execute("INSERT INTO destinations VALUES (?,?)", ("owner/repo", "12345"))
        self.assertTrue(config.get(self.db, "owner/repo")["enabled"])
        config.pause(self.db, "owner/repo")
        self.assertFalse(config.get(self.db, "owner/repo")["enabled"])

    def test_pause_during_scan_rejects_all_enqueues(self):
        self.add()
        def scan(*args, **kwargs):
            config.pause(self.db, "owner/repo")
            return 123, [release(2)]
        with patch.object(announce, "fetch_releases", side_effect=scan):
            with self.assertRaisesRegex(announce.DeliveryError, "state changed"):
                announce.enqueue("owner/repo", self.db, "12345")
        self.assertEqual(self.items(), [])
        self.assertFalse(config.get(self.db, "owner/repo")["enabled"])

    def test_skip_resumes_atomically_and_preserves_existing_job(self):
        self.add()
        with patch.object(baseline, "get_json", side_effect=[(self.meta, None), ([release(1), release(2)], None)]):
            announce.enqueue("owner/repo", self.db, "12345")
        config.pause(self.db, "owner/repo")
        with patch.object(config, "fetch_releases", side_effect=baseline.BaselineError("failure")):
            with self.assertRaises(baseline.BaselineError): config.resume(self.db, "owner/repo", now=self.now)
        self.assertFalse(config.get(self.db, "owner/repo")["enabled"])
        with patch.object(config, "fetch_releases", return_value=(123, [release(1), release(2), release(3)])):
            self.assertEqual(config.resume(self.db, "owner/repo", now=self.now), 0)
        self.assertEqual(self.items(), [(2, "queued")])
        with sqlite3.connect(self.db) as db:
            self.assertEqual(db.execute("SELECT release_id FROM seen_releases ORDER BY release_id").fetchall(), [(1,), (2,), (3,)])

    def test_catchup_window_and_confirmation(self):
        self.add(); config.pause(self.db, "owner/repo")
        recent = (self.now - timedelta(days=1)).isoformat()
        old = (self.now - timedelta(days=8)).isoformat()
        items = [release(i, recent) for i in range(2, 8)] + [release(8, old)]
        with patch.object(config, "fetch_releases", return_value=(123, items)):
            with self.assertRaisesRegex(config.ConfigError, "6 queued announcements"):
                config.resume(self.db, "owner/repo", catch_up=True, now=self.now)
            self.assertFalse(config.get(self.db, "owner/repo")["enabled"])
            self.assertEqual(self.items(), [])
            self.assertEqual(config.resume(self.db, "owner/repo", catch_up=True, confirm_burst=True, now=self.now), 6)
        self.assertEqual(self.items(), [(i, "queued") for i in range(2, 8)])
        with sqlite3.connect(self.db) as db:
            self.assertTrue(db.execute("SELECT 1 FROM seen_releases WHERE release_id=8").fetchone())

    def test_catchup_deduplicates_before_counting_and_enqueuing(self):
        self.add(); config.pause(self.db, "owner/repo")
        recent = (self.now - timedelta(days=1)).isoformat()
        items = [release(i, recent) for i in range(2, 7)]
        with patch.object(config, "fetch_releases", return_value=(123, items + [dict(items[0])])):
            self.assertEqual(config.resume(self.db, "owner/repo", catch_up=True, now=self.now), 5)
        self.assertEqual(self.items(), [(i, "queued") for i in range(2, 7)])

    def test_conflicting_duplicate_catchup_fails_without_changes(self):
        self.add(); config.pause(self.db, "owner/repo")
        recent = (self.now - timedelta(days=1)).isoformat()
        first = release(2, recent)
        changed = dict(first, body="different notes")
        with patch.object(config, "fetch_releases", return_value=(123, [first, changed])):
            with self.assertRaisesRegex(config.ConfigError, "Conflicting duplicate"):
                config.resume(self.db, "owner/repo", catch_up=True, now=self.now)
        self.assertFalse(config.get(self.db, "owner/repo")["enabled"])
        self.assertEqual(self.items(), [])
        with sqlite3.connect(self.db) as db:
            self.assertFalse(db.execute("SELECT 1 FROM seen_releases WHERE release_id=2").fetchone())

    def test_skip_does_not_render_missed_release_content(self):
        self.add(); config.pause(self.db, "owner/repo")
        bad = release(3, notes="invalid \ud800")
        bad["html_url"] = "https://bad.example/release"
        with patch.object(config, "fetch_releases", return_value=(123, [bad])):
            self.assertEqual(config.resume(self.db, "owner/repo", now=self.now), 0)
        self.assertTrue(config.get(self.db, "owner/repo")["enabled"])
        self.assertEqual(self.items(), [])

    def test_old_catchup_release_does_not_render_content(self):
        self.add(); config.pause(self.db, "owner/repo")
        old = release(3, (self.now - timedelta(days=8)).isoformat(), notes="invalid \ud800")
        old["html_url"] = "https://bad.example/release"
        recent = release(4, (self.now - timedelta(days=1)).isoformat())
        with patch.object(config, "fetch_releases", return_value=(123, [old, recent])):
            self.assertEqual(config.resume(self.db, "owner/repo", catch_up=True, now=self.now), 1)
        self.assertEqual(self.items(), [(4, "queued")])

    def test_existing_queue_also_requires_burst_confirmation(self):
        self.add()
        with patch.object(baseline, "get_json", side_effect=[(self.meta, None), ([release(i) for i in range(2, 8)], None)]):
            announce.enqueue("owner/repo", self.db, "12345")
        config.pause(self.db, "owner/repo")
        with patch.object(config, "fetch_releases", return_value=(123, [])):
            with self.assertRaisesRegex(config.ConfigError, "6 queued announcements"):
                config.resume(self.db, "owner/repo", now=self.now)
            self.assertFalse(config.get(self.db, "owner/repo")["enabled"])
            self.assertEqual(config.resume(self.db, "owner/repo", confirm_burst=True, now=self.now), 0)
        self.assertEqual(self.items(), [(i, "queued") for i in range(2, 8)])

    def test_skip_database_failure_keeps_source_paused(self):
        self.add(); config.pause(self.db, "owner/repo")
        with sqlite3.connect(self.db) as db:
            db.execute("CREATE TRIGGER reject_seen BEFORE INSERT ON seen_releases BEGIN SELECT RAISE(ABORT, 'fail'); END")
        with patch.object(config, "fetch_releases", return_value=(123, [release(3)])):
            with self.assertRaises(sqlite3.DatabaseError):
                config.resume(self.db, "owner/repo", now=self.now)
        self.assertFalse(config.get(self.db, "owner/repo")["enabled"])
        with sqlite3.connect(self.db) as db:
            self.assertFalse(db.execute("SELECT 1 FROM seen_releases WHERE release_id=3").fetchone())

    def test_resume_rejects_concurrent_state_change_and_rolls_back(self):
        self.add(); config.pause(self.db, "owner/repo")
        def scan(*args, **kwargs):
            with sqlite3.connect(self.db) as db:
                db.execute("UPDATE source_settings SET version=version+1")
            return 123, [release(3)]
        with patch.object(config, "fetch_releases", side_effect=scan):
            with self.assertRaisesRegex(config.ConfigError, "state changed"):
                config.resume(self.db, "owner/repo", now=self.now)
        self.assertFalse(config.get(self.db, "owner/repo")["enabled"])
        with sqlite3.connect(self.db) as db:
            self.assertFalse(db.execute("SELECT 1 FROM seen_releases WHERE release_id=3").fetchone())


if __name__ == "__main__":
    unittest.main()
