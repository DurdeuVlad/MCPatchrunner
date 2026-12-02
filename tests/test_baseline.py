import json
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from mcpatchrunner import baseline


def release(id, draft=False, prerelease=False):
    return {"id": id, "draft": draft, "prerelease": prerelease, "published_at": "2026-01-01T00:00:00Z"}


class BaselineTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.db = Path(self.temp.name) / "state.db"
        self.meta = {"id": 123, "full_name": "Owner/Repo", "private": False}

    def run_pages(self, pages, prerelease=False):
        responses = [(self.meta, None)] + pages
        with patch.object(baseline, "get_json", side_effect=responses):
            return baseline.create_baseline("Owner/Repo", self.db, prerelease)

    def rows(self):
        with sqlite3.connect(self.db) as db:
            return db.execute("select release_id from seen_releases order by release_id").fetchall()

    def test_empty_is_complete_and_restart_preserves_marker(self):
        self.assertEqual(self.run_pages([([], None)]), (True, 0))
        with patch.object(baseline, "get_json", side_effect=AssertionError("must not scan again")):
            self.assertEqual(baseline.create_baseline("owner/repo", self.db, False), (False, 0))
        self.assertEqual(self.rows(), [])

    def test_pagination_filters_drafts_and_prereleases(self):
        link = '<https://api.github.com/repositories/123/releases?page=2&per_page=100>; rel="next"'
        self.assertEqual(self.run_pages([([release(1), release(2, draft=True)], link),
                                         ([release(3, prerelease=True), release(4)], None)]), (True, 2))
        self.assertEqual(self.rows(), [(1,), (4,)])

    def test_prereleases_configurable(self):
        self.assertEqual(self.run_pages([([release(3, prerelease=True)], None)], True), (True, 1))
        self.assertEqual(self.rows(), [(3,)])

    def test_failure_after_first_page_leaves_retryable(self):
        link = '<https://api.github.com/repositories/123/releases?page=2&per_page=100>; rel="next"'
        with patch.object(baseline, "get_json", side_effect=[(self.meta, None), ([release(1)], link), baseline.BaselineError("failure")]):
            with self.assertRaises(baseline.BaselineError):
                baseline.create_baseline("Owner/Repo", self.db, False)
        self.assertEqual(self.run_pages([([release(1), release(2)], None)]), (True, 2))

    def test_private_inaccessible_malformed_and_unsafe_links_fail(self):
        scenarios = [
            [(dict(self.meta, private=True), None)],
            [baseline.BaselineError("404")],
            [(self.meta, None), ({"invalid": []}, None)],
            [(self.meta, None), ([{"id": 1}], None)],
            [(self.meta, None), ([], '<https://evil.example/releases?page=2>; rel="next"')],
            [(self.meta, None), ([], '<https://api.github.com/repositories/999/releases?page=2>; rel="next"')],
            [(self.meta, None), ([], 'malformed')],
        ]
        for responses in scenarios:
            with self.subTest(responses=responses), patch.object(baseline, "get_json", side_effect=responses):
                with self.assertRaises(baseline.BaselineError):
                    baseline.create_baseline("Owner/Repo", self.db, False)
        self.assertEqual(self.run_pages([([], None)]), (True, 0))

    def test_skipped_page_or_changed_page_size_fails(self):
        for query in ("page=3&per_page=100", "page=2&per_page=50", "page=2", "page=2&per_page=101"):
            with self.subTest(query=query):
                link = f'<https://api.github.com/repositories/123/releases?{query}>; rel="next"'
                with self.assertRaises(baseline.BaselineError):
                    self.run_pages([([release(1)], link)])
        self.assertEqual(self.run_pages([([release(1)], None)]), (True, 1))

    def test_cyclic_pagination_fails(self):
        link = '<https://api.github.com/repositories/123/releases?page=2&per_page=100>; rel="next"'
        with self.assertRaises(baseline.BaselineError):
            self.run_pages([([], link), ([], link)])

    def test_transaction_rolls_back_on_insert_failure(self):
        baseline.initialize(self.db)
        with sqlite3.connect(self.db) as db:
            db.execute("create trigger fail_insert before insert on seen_releases begin select raise(abort, 'test'); end")
        with self.assertRaises(sqlite3.DatabaseError):
            self.run_pages([([release(1)], None)])
        with sqlite3.connect(self.db) as db:
            self.assertEqual(db.execute("select count(*) from sources").fetchone()[0], 0)
            db.execute("drop trigger fail_insert")
        self.assertEqual(self.run_pages([([release(1)], None)]), (True, 1))

    def test_changed_prerelease_setting_not_silently_applied(self):
        self.run_pages([([], None)])
        with self.assertRaises(baseline.BaselineError):
            baseline.create_baseline("owner/repo", self.db, True)

    def test_cli_returns_nonzero_for_invalid_repository(self):
        result = subprocess.run([sys.executable, "-m", "mcpatchrunner.baseline", "bad/name/extra", "--db", str(self.db)], capture_output=True, text=True)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("Baseline failed:", result.stderr)
        self.assertFalse(self.db.exists())

    def test_invalid_repo(self):
        for repo in ["../repo", "owner/repo/extra", "owner/repo?x=1", "https://github.com/x/y"]:
            with self.subTest(repo=repo), self.assertRaises(baseline.BaselineError):
                baseline.create_baseline(repo, self.db, False)


if __name__ == "__main__":
    unittest.main()
