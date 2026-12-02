"""Password-protected dashboard foundation; no source management endpoints yet."""

import argparse
from contextlib import closing
import getpass
import hashlib
import hmac
import os
import secrets
import sqlite3
import threading
import time

from flask import Flask, abort, redirect, render_template_string, request, url_for
from waitress import serve

COOKIE = "mcp_session"
SESSION_TTL = 3600
LOGIN_TTL = 600
WINDOW = 300
ATTEMPTS = 5
MAX_LOGIN_SESSIONS = 256
PASSWORD_WORK = threading.BoundedSemaphore(1)


def connect(path):
    db = sqlite3.connect(path, timeout=30)
    db.execute("PRAGMA foreign_keys=ON")
    return db


def initialize(path):
    with closing(connect(path)) as db, db:
        db.execute("CREATE TABLE IF NOT EXISTS admin (id INTEGER PRIMARY KEY CHECK(id=1), salt BLOB NOT NULL, digest BLOB NOT NULL)")
        db.execute("CREATE TABLE IF NOT EXISTS sessions (token_hash BLOB PRIMARY KEY, csrf_hash BLOB NOT NULL, authenticated INTEGER NOT NULL, expires REAL NOT NULL)")
        db.execute("CREATE TABLE IF NOT EXISTS login_attempts (id INTEGER PRIMARY KEY, at REAL NOT NULL)")


def derive(password, salt):
    return hashlib.scrypt(password.encode("utf-8"), salt=salt, n=2**17, r=8, p=1, dklen=32, maxmem=256 * 1024 * 1024)


def provision(path, password):
    if not isinstance(password, str) or len(password) < 12 or len(password) > 1024:
        raise ValueError("Password must contain 12–1024 characters")
    try:
        password.encode("utf-8")
    except UnicodeEncodeError:
        raise ValueError("Password must be valid Unicode") from None
    initialize(path)
    salt = secrets.token_bytes(16)
    digest = derive(password, salt)
    with closing(connect(path)) as db, db:
        db.execute("BEGIN IMMEDIATE")
        if db.execute("SELECT 1 FROM admin WHERE id=1").fetchone():
            raise ValueError("Admin password is already configured")
        db.execute("INSERT INTO admin VALUES (1, ?, ?)", (salt, digest))


def hashed(value):
    return hashlib.sha256(value.encode("ascii")).digest()


def issue_session(db, authenticated):
    token, csrf = secrets.token_urlsafe(32), secrets.token_urlsafe(32)
    now = time.time()
    db.execute("DELETE FROM sessions WHERE expires <= ?", (now,))
    if not authenticated and db.execute("SELECT COUNT(*) FROM sessions WHERE authenticated=0").fetchone()[0] >= MAX_LOGIN_SESSIONS:
        abort(429, "Too many active login sessions; try later.")
    db.execute("INSERT INTO sessions VALUES (?, ?, ?, ?)", (hashed(token), hashed(csrf), int(authenticated), now + (SESSION_TTL if authenticated else LOGIN_TTL)))
    return token, csrf


def create_app(path, *, secure_cookie=False, trusted_hosts=None):
    initialize(path)
    with closing(connect(path)) as db:
        if not db.execute("SELECT 1 FROM admin WHERE id=1").fetchone():
            raise RuntimeError("Dashboard is not configured; initialize the admin password first")
    app = Flask(__name__)
    app.config.update(MAX_CONTENT_LENGTH=4096, TRUSTED_HOSTS=trusted_hosts or ["localhost", "127.0.0.1", "[::1]"])

    def session():
        token = request.cookies.get(COOKIE, "")
        if not token or len(token) > 128 or not token.isascii():
            return None
        with closing(connect(path)) as db:
            row = db.execute("SELECT csrf_hash, authenticated FROM sessions WHERE token_hash=? AND expires>?", (hashed(token), time.time())).fetchone()
        return (token, *row) if row else None

    def cookie(response, token, age):
        response.set_cookie(COOKIE, token, max_age=age, httponly=True, secure=secure_cookie, samesite="Lax", path="/")
        return response

    @app.after_request
    def headers(response):
        response.headers["Cache-Control"] = "no-store"
        response.headers["X-Content-Type-Options"] = "nosniff"
        response.headers["Content-Security-Policy"] = "default-src 'none'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'"
        return response

    @app.before_request
    def guard():
        current = session()
        if request.method not in ("GET", "HEAD", "POST"):
            abort(405)
        if request.endpoint != "login" and (not current or not current[2]):
            abort(401)
        if request.method == "POST":
            csrf = request.form.get("csrf", "")
            if not current or not csrf or len(csrf) > 128 or not csrf.isascii() or not hmac.compare_digest(current[1], hashed(csrf)):
                abort(403)

    @app.route("/login", methods=["GET", "POST"])
    def login():
        if request.method == "GET":
            previous = session()
            with closing(connect(path)) as db, db:
                db.execute("BEGIN IMMEDIATE")
                if previous and not previous[2]:
                    db.execute("DELETE FROM sessions WHERE token_hash=? AND authenticated=0", (hashed(previous[0]),))
                token, csrf = issue_session(db, False)
            response = app.make_response(render_template_string('<!doctype html><title>Login</title><h1>Admin login</h1><form method="post"><input type="hidden" name="csrf" value="{{ csrf }}"><label>Password <input type="password" name="password" autocomplete="current-password" required></label><button>Log in</button></form>', csrf=csrf))
            return cookie(response, token, LOGIN_TTL)
        password = request.form.get("password", "")
        current = session()
        if not current or current[2]:
            abort(403)
        if not PASSWORD_WORK.acquire(blocking=False):
            return "Another login is being checked; try later.", 429
        try:
            return verify_login(current, password)
        finally:
            PASSWORD_WORK.release()

    def verify_login(current, password):
        now = time.time()
        with closing(connect(path)) as db, db:
            db.execute("BEGIN IMMEDIATE")
            db.execute("DELETE FROM login_attempts WHERE at <= ?", (now - WINDOW,))
            if db.execute("SELECT COUNT(*) FROM login_attempts").fetchone()[0] >= ATTEMPTS:
                return "Too many attempts; try later.", 429
            db.execute("INSERT INTO login_attempts(at) VALUES (?)", (now,))
            salt, digest = db.execute("SELECT salt,digest FROM admin WHERE id=1").fetchone()
        try:
            valid = 0 < len(password) <= 1024 and hmac.compare_digest(derive(password, salt), digest)
        except (UnicodeEncodeError, ValueError):
            valid = False
        if not valid:
            return "Invalid credentials.", 401
        with closing(connect(path)) as db, db:
            db.execute("BEGIN IMMEDIATE")
            consumed = db.execute("DELETE FROM sessions WHERE token_hash=? AND csrf_hash=? AND authenticated=0 AND expires>?", (hashed(current[0]), current[1], time.time()))
            if consumed.rowcount != 1:
                abort(403)
            db.execute("DELETE FROM login_attempts")
            token, csrf = issue_session(db, True)
        response = app.make_response(render_template_string('<!doctype html><title>Dashboard</title><h1>Dashboard</h1><form action="{{ url_for(\'logout\') }}" method="post"><input type="hidden" name="csrf" value="{{ csrf }}"><button>Log out</button></form>', csrf=csrf))
        return cookie(response, token, SESSION_TTL)

    @app.get("/")
    def dashboard():
        # Rotate CSRF on each dashboard view; no secret is retained in browser storage.
        csrf = secrets.token_urlsafe(32)
        current = session()
        with closing(connect(path)) as db, db:
            db.execute("UPDATE sessions SET csrf_hash=? WHERE token_hash=?", (hashed(csrf), hashed(current[0])))
        return render_template_string('<!doctype html><title>Dashboard</title><h1>Dashboard</h1><form action="{{ url_for(\'logout\') }}" method="post"><input type="hidden" name="csrf" value="{{ csrf }}"><button>Log out</button></form>', csrf=csrf)

    @app.post("/logout")
    def logout():
        with closing(connect(path)) as db, db:
            db.execute("DELETE FROM sessions WHERE token_hash=?", (hashed(session()[0]),))
        response = redirect(url_for("login"))
        response.delete_cookie(COOKIE, path="/", httponly=True, secure=secure_cookie, samesite="Lax")
        return response

    return app


def main(argv=None):
    parser = argparse.ArgumentParser(description="MCPatchrunner dashboard")
    parser.add_argument("--db", required=True, help="SQLite database path")
    parser.add_argument("--init", action="store_true", help="Set the initial admin password interactively")
    parser.add_argument("--bind", default="127.0.0.1", help="Interface to bind; defaults to loopback")
    parser.add_argument("--port", type=int, default=8080)
    parser.add_argument("--https-cookie", action="store_true", help="Use Secure cookies behind an HTTPS access proxy")
    parser.add_argument("--trusted-host", action="append", help="Explicit accepted HTTP Host, for a configured proxy")
    args = parser.parse_args(argv)
    if args.init:
        first = getpass.getpass("New admin password: ")
        second = getpass.getpass("Repeat password: ")
        if first != second:
            parser.error("Passwords do not match")
        try:
            provision(args.db, first)
        except ValueError as exc:
            parser.error(str(exc))
        print("Admin password configured.")
        return
    if args.bind not in ("127.0.0.1", "::1", "localhost") and not args.https_cookie:
        parser.error("Non-loopback binding requires HTTPS at a trusted access proxy and --https-cookie")
    app = create_app(args.db, secure_cookie=args.https_cookie, trusted_hosts=args.trusted_host)
    serve(app, host=args.bind, port=args.port, ident="MCPatchrunner", max_request_body_size=4096)


if __name__ == "__main__":
    main()
