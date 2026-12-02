import re
import sqlite3
import tempfile
import threading
import unittest
from pathlib import Path
from unittest.mock import patch

from mcpatchrunner import dashboard


class DashboardTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.temp = tempfile.TemporaryDirectory()
        cls.db = Path(cls.temp.name) / "admin.db"
        dashboard.provision(cls.db, "correct horse battery staple")

    @classmethod
    def tearDownClass(cls):
        cls.temp.cleanup()

    def setUp(self):
        with sqlite3.connect(self.db) as db:
            db.execute("DELETE FROM sessions")
            db.execute("DELETE FROM login_attempts")
        self.app = dashboard.create_app(self.db)
        self.client = self.app.test_client()

    def csrf(self, response):
        return re.search(rb'name="csrf" value="([^"]+)', response.data).group(1).decode()

    def login(self, password="correct horse battery staple"):
        csrf = self.csrf(self.client.get("/login"))
        return self.client.post("/login", data={"csrf": csrf, "password": password})

    def test_requires_setup_and_rejects_default_or_reprovision(self):
        with tempfile.TemporaryDirectory() as temp:
            empty = Path(temp) / "new.db"
            with self.assertRaises(RuntimeError): dashboard.create_app(empty)
            with self.assertRaises(ValueError): dashboard.provision(empty, "short")
        with self.assertRaises(ValueError): dashboard.provision(self.db, "some other strong password")

    def test_password_is_salted_and_never_stored_plaintext(self):
        with sqlite3.connect(self.db) as db:
            salt, digest = db.execute("SELECT salt,digest FROM admin").fetchone()
        self.assertEqual(len(salt), 16)
        self.assertNotIn(b"correct horse", digest)
        self.assertEqual(dashboard.derive("correct horse battery staple", salt), digest)
        self.assertNotEqual(dashboard.derive("correct horse battery staple", b"x" * 16), digest)

    def test_unauthenticated_denied_and_login_csrf_required(self):
        self.assertEqual(self.client.get("/").status_code, 401)
        self.assertEqual(self.client.post("/logout").status_code, 401)
        self.assertEqual(self.client.post("/login", data={"password": "anything"}).status_code, 403)
        token = self.csrf(self.client.get("/login"))
        self.assertEqual(self.client.post("/login", data={"csrf": token + "bad", "password": "anything"}).status_code, 403)

    def test_wrong_password_login_cookie_rotation_logout_and_replay(self):
        self.assertEqual(self.login("wrong password").status_code, 401)
        token = self.csrf(self.client.get("/login"))
        old = self.client.get_cookie(dashboard.COOKIE).value
        response = self.client.post("/login", data={"csrf": token, "password": "correct horse battery staple"})
        self.assertEqual(response.status_code, 200)
        new = self.client.get_cookie(dashboard.COOKIE).value
        self.assertNotEqual(old, new)
        self.assertIn("HttpOnly", response.headers["Set-Cookie"])
        self.assertIn("SameSite=Lax", response.headers["Set-Cookie"])
        stale = self.app.test_client()
        stale.set_cookie(dashboard.COOKIE, old)
        self.assertEqual(stale.get("/").status_code, 401)
        self.assertEqual(self.client.get("/").status_code, 200)
        token = self.csrf(self.client.get("/"))
        self.assertEqual(self.client.post("/logout", data={}).status_code, 403)
        self.assertEqual(self.client.post("/logout", data={"csrf": token}).status_code, 302)
        stale.set_cookie(dashboard.COOKIE, new)
        self.assertEqual(stale.get("/").status_code, 401)

    def test_secure_cookie_and_host_rejection(self):
        app = dashboard.create_app(self.db, secure_cookie=True)
        client = app.test_client()
        response = client.get("/login", base_url="https://localhost")
        self.assertIn("Secure", response.headers["Set-Cookie"])
        self.assertNotEqual(client.get("/login", base_url="https://attacker.example").status_code, 200)

    def test_session_expiration(self):
        self.assertEqual(self.login().status_code, 200)
        with sqlite3.connect(self.db) as db: db.execute("UPDATE sessions SET expires=0")
        self.assertEqual(self.client.get("/").status_code, 401)

    def test_throttling_survives_app_restart_and_is_global(self):
        for _ in range(dashboard.ATTEMPTS):
            self.assertEqual(self.login("wrong password").status_code, 401)
        new = dashboard.create_app(self.db).test_client()
        csrf = self.csrf(new.get("/login"))
        self.assertEqual(new.post("/login", data={"csrf": csrf, "password": "correct horse battery staple"}).status_code, 429)

    def test_csrf_rotation_rejects_stale_forms(self):
        self.assertEqual(self.login().status_code, 200)
        old = self.csrf(self.client.get("/"))
        new = self.csrf(self.client.get("/"))
        self.assertEqual(self.client.post("/logout", data={"csrf": old}).status_code, 403)
        self.assertEqual(self.client.post("/logout", data={"csrf": new}).status_code, 302)

    def test_pre_auth_session_cannot_be_reused_after_login(self):
        token = self.csrf(self.client.get("/login"))
        old = self.client.get_cookie(dashboard.COOKIE).value
        self.assertEqual(self.client.post("/login", data={"csrf": token, "password": "correct horse battery staple"}).status_code, 200)
        replay = self.app.test_client()
        replay.set_cookie(dashboard.COOKIE, old)
        self.assertEqual(replay.post("/login", data={"csrf": token, "password": "correct horse battery staple"}).status_code, 403)

    def test_parallel_password_checks_are_bounded(self):
        token = self.csrf(self.client.get("/login"))
        entered, finish = threading.Event(), threading.Event()
        original = dashboard.derive
        def delayed(*args):
            entered.set()
            finish.wait(5)
            return original(*args)
        second = self.app.test_client()
        other = self.csrf(second.get("/login"))
        with patch.object(dashboard, "derive", side_effect=delayed):
            worker = threading.Thread(target=lambda: self.client.post("/login", data={"csrf": token, "password": "wrong"}))
            worker.start()
            self.assertTrue(entered.wait(5))
            try:
                self.assertEqual(second.post("/login", data={"csrf": other, "password": "wrong"}).status_code, 429)
            finally:
                finish.set()
                worker.join(10)
        self.assertFalse(worker.is_alive())

    def test_preauth_sessions_are_bounded_and_refresh_reuses_capacity(self):
        with patch.object(dashboard, "MAX_LOGIN_SESSIONS", 3):
            for _ in range(10):
                self.assertEqual(self.client.get("/login").status_code, 200)
            second = self.app.test_client()
            third = self.app.test_client()
            self.assertEqual(second.get("/login").status_code, 200)
            self.assertEqual(third.get("/login").status_code, 200)
            self.assertEqual(self.app.test_client().get("/login").status_code, 429)
            # Refreshing one browser does not consume another browser's slot.
            self.assertEqual(self.client.get("/login").status_code, 200)
            with sqlite3.connect(self.db) as db:
                self.assertEqual(db.execute("SELECT COUNT(*) FROM sessions WHERE authenticated=0").fetchone()[0], 3)
                db.execute("UPDATE sessions SET expires=0 WHERE authenticated=0")
            self.assertEqual(self.app.test_client().get("/login").status_code, 200)

    def test_production_server_defaults_to_loopback_and_bounds_body(self):
        with patch.object(dashboard, "serve") as server:
            dashboard.main(["--db", str(self.db)])
        self.assertEqual(server.call_args.kwargs["host"], "127.0.0.1")
        self.assertEqual(server.call_args.kwargs["max_request_body_size"], 4096)
        with patch.object(dashboard, "serve") as server:
            with self.assertRaises(SystemExit):
                dashboard.main(["--db", str(self.db), "--bind", "0.0.0.0"])
            server.assert_not_called()

    def test_oversize_post_rejected_and_password_not_logged(self):
        token = self.csrf(self.client.get("/login"))
        with self.assertLogs("werkzeug", level="WARNING") as logs:
            import logging
            logging.getLogger("werkzeug").warning("test marker")
            self.assertEqual(self.client.post("/login", data={"csrf": token, "password": "x" * 5000}).status_code, 413)
        self.assertNotIn("x" * 100, str(logs.output))


if __name__ == "__main__": unittest.main()
