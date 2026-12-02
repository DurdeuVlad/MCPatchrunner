"""Discover new releases and send durable, mention-safe Discord announcements."""

import argparse
from contextlib import closing
from datetime import datetime, timezone
import json
import math
import os
import re
import sqlite3
import sys
import time
from urllib.error import HTTPError, URLError
from urllib.parse import unquote, urlsplit
from urllib.request import Request, build_opener

from .baseline import BaselineError, NoRedirect, fetch_releases, initialize, validate_repo
from .config import ConfigError, ensure_legacy


class DeliveryError(Exception):
    """An actionable delivery error, without credentials or raw response bodies."""


def schema(db):
    db.execute("""CREATE TABLE IF NOT EXISTS destinations (
        repository TEXT PRIMARY KEY REFERENCES sources(repository), channel TEXT NOT NULL)""")
    db.execute("""CREATE TABLE IF NOT EXISTS announcements (
        repository TEXT NOT NULL REFERENCES sources(repository), release_id INTEGER NOT NULL,
        published TEXT NOT NULL, content TEXT NOT NULL, channel TEXT NOT NULL,
        state TEXT NOT NULL CHECK(state IN ('queued','inflight','sent','ambiguous','failed')),
        message_id TEXT, reason TEXT, retry_at REAL NOT NULL DEFAULT 0,
        PRIMARY KEY(repository, release_id))""")


def announcement(repo, release, display_name=None):
    url = release.get("html_url")
    tag = release.get("tag_name")
    notes = release.get("body")
    title = release.get("name") or tag
    stamp = release.get("published_at")
    if not isinstance(url, str) or not isinstance(tag, str) or not tag.strip() or not isinstance(title, str):
        raise BaselineError("Invalid release identity")
    parsed = urlsplit(url)
    prefix = f"/{repo}/releases/tag/"
    if (parsed.scheme != "https" or parsed.netloc != "github.com" or not parsed.path.lower().startswith(prefix)
            or unquote(parsed.path[len(prefix):]) != tag or parsed.query or parsed.fragment):
        raise BaselineError("Invalid GitHub release URL")
    if notes is not None and not isinstance(notes, str):
        raise BaselineError("Invalid release notes")
    try:
        parsed_time = datetime.fromisoformat(stamp.replace("Z", "+00:00"))
        if parsed_time.tzinfo is None:
            raise ValueError()
    except (AttributeError, TypeError, ValueError):
        raise BaselineError("Invalid release publication timestamp") from None
    # Fixed-length identity and notes make room for the original source link.
    heading = f"{display_name or repo} — {title[:150]} ({tag[:150]})\n"
    suffix = f"\nFull release: {url}"
    def units(value):
        try:
            return len(value.encode("utf-16-le")) // 2
        except UnicodeEncodeError:
            raise BaselineError("Release text contains invalid Unicode") from None

    if units(heading) + units(suffix) > 1850:
        raise BaselineError("Release URL is too long")
    text = notes.strip() if notes and notes.strip() else "No release notes were provided."
    available = 2000 - units(heading) - units(suffix)
    if units(text) > available:
        warnings = []
        in_warning_section = False
        for line in text.splitlines():
            match = re.search(r"\b(?:breaking|upgrade|migration|warning|important)\b", line, re.IGNORECASE)
            if re.match(r"^\s*#{1,6}\s+", line):
                in_warning_section = bool(match)
            if match or in_warning_section:
                warnings.append(line.strip())
        text = "Release notes are too long to display here; see the full release for all changes and warnings."
        overflow_notice = "\nSome warning text was omitted; read the full release."
        for warning in warnings:
            room = available - units(text) - units(overflow_notice) - 1
            if room <= 0:
                text += overflow_notice
                break
            if units(warning) > room:
                marker = re.search(r"\b(?:breaking|upgrade|migration|warning|important)\b", warning, re.IGNORECASE)
                if marker and marker.start():
                    warning = warning[marker.start():]
                if units(warning) <= room:
                    text += "\n" + warning + overflow_notice
                else:
                    fragment = warning.encode("utf-16-le")[:2 * max(0, room - 1)].decode("utf-16-le", errors="ignore")
                    text += "\n" + fragment.rstrip() + "…" + overflow_notice
                break
            text += "\n" + warning
    return parsed_time.astimezone(timezone.utc).isoformat(), heading + text + suffix


def enqueue(repo, db_path, channel):
    repo = validate_repo(repo)
    if not isinstance(channel, str) or not re.fullmatch(r"[0-9]{1,20}", channel) or int(channel) == 0:
        raise DeliveryError("Channel ID must be a positive numeric Discord channel ID")
    initialize(db_path)
    with closing(sqlite3.connect(db_path)) as db, db:
        schema(db)
        source = db.execute("SELECT github_id, include_prereleases FROM sources WHERE repository=?", (repo,)).fetchone()
        if source is None:
            raise DeliveryError("Repository must be baselined first")
        db.execute("BEGIN IMMEDIATE")
        try:
            ensure_legacy(db, repo, channel)
        except ConfigError as exc:
            raise DeliveryError(str(exc)) from exc
        state = db.execute("SELECT enabled,version,display_name FROM source_settings WHERE repository=?", (repo,)).fetchone()
        if not state[0]:
            raise DeliveryError("Source is paused")
    _, releases = fetch_releases(repo, bool(source[1]), expected_id=source[0])
    with closing(sqlite3.connect(db_path)) as db, db:
        db.execute("PRAGMA foreign_keys=ON")
        db.execute("BEGIN IMMEDIATE")
        try:
            ensure_legacy(db, repo, channel)
        except ConfigError as exc:
            raise DeliveryError(str(exc)) from exc
        current = db.execute("SELECT enabled,version,display_name FROM source_settings WHERE repository=?", (repo,)).fetchone()
        if current != state or not current[0]:
            raise DeliveryError("Source state changed during the scan; retry")
        count = 0
        for item in releases:
            rid = item["id"]
            if db.execute("SELECT 1 FROM seen_releases WHERE repository=? AND release_id=?", (repo, rid)).fetchone():
                continue
            published, content = announcement(repo, item, state[2])
            db.execute("INSERT INTO seen_releases VALUES (?, ?)", (repo, rid))
            db.execute("INSERT INTO announcements(repository, release_id, published, content, channel, state) VALUES (?, ?, ?, ?, ?, 'queued')", (repo, rid, published, content, channel))
            count += 1
    return count


def send(channel, content, token):
    payload = json.dumps({"content": content, "allowed_mentions": {"parse": []}}).encode("utf-8")
    request = Request(f"https://discord.com/api/v10/channels/{channel}/messages", data=payload,
                      headers={"Authorization": f"Bot {token}", "Content-Type": "application/json", "User-Agent": "MCPatchrunner"}, method="POST")
    try:
        with build_opener(NoRedirect).open(request, timeout=30) as response:
            data = json.load(response)
        message_id = data.get("id") if isinstance(data, dict) else None
        if not isinstance(message_id, str) or not re.fullmatch(r"[0-9]{1,20}", message_id) or data.get("channel_id") != channel:
            return "ambiguous", None, "Discord response did not confirm a message", 0
        return "sent", message_id, None, 0
    except HTTPError as exc:
        if exc.code == 429:
            try:
                delay = float(json.load(exc)["retry_after"])
                if not math.isfinite(delay) or delay <= 0:
                    raise ValueError()
            except (ValueError, KeyError, TypeError, OSError):
                return "failed", None, "Discord rate limit response lacked a valid retry delay", 0
            return "queued", None, "Discord rate limited the request", time.time() + delay
        if 400 <= exc.code < 500:
            return "failed", None, f"Discord rejected the request (HTTP {exc.code}); check configuration", 0
        return "ambiguous", None, f"Discord response was uncertain (HTTP {exc.code})", 0
    except (URLError, TimeoutError, OSError, ValueError):
        return "ambiguous", None, "Discord send outcome is unknown", 0


def deliver(repo, db_path, token):
    """Send in order; hold unresolved claims, never retry uncertain outcomes."""
    if not token or not isinstance(token, str) or any(c in token for c in "\r\n"):
        raise DeliveryError("Set DISCORD_BOT_TOKEN in the environment")
    while True:
        with closing(sqlite3.connect(db_path)) as db, db:
            db.execute("BEGIN IMMEDIATE")
            enabled = db.execute("SELECT enabled FROM source_settings WHERE repository=?", (repo,)).fetchone()
            if enabled is None or not enabled[0]:
                return "held: source paused or unconfigured"
            row = db.execute("SELECT release_id, channel, content, state, retry_at FROM announcements WHERE repository=? AND state != 'sent' ORDER BY published, release_id LIMIT 1", (repo,)).fetchone()
            if not row:
                return "complete"
            rid, channel, content, state, retry_at = row
            if state != "queued":
                return f"held: {state}; inspect release {rid} before retry"
            if retry_at > time.time():
                return "held: rate limited; retry later"
            db.execute("UPDATE announcements SET state='inflight', reason=NULL WHERE repository=? AND release_id=?", (repo, rid))
        state, message_id, reason, retry_at = send(channel, content, token)
        with closing(sqlite3.connect(db_path)) as db, db:
            db.execute("UPDATE announcements SET state=?, message_id=?, reason=?, retry_at=? WHERE repository=? AND release_id=? AND state='inflight'", (state, message_id, reason, retry_at, repo, rid))
        if state != "sent":
            return f"held: {reason}"


def resolve(db_path, repo, release_id, message_id=None, retry=False):
    """Resolve one reviewed uncertain send after the operator stops all workers."""
    if not isinstance(release_id, int) or release_id <= 0:
        raise DeliveryError("Release ID must be positive")
    if retry:
        state, reason = "queued", "Operator confirmed no message was delivered"
    else:
        if not isinstance(message_id, str) or not re.fullmatch(r"[0-9]{1,20}", message_id) or int(message_id) == 0:
            raise DeliveryError("A positive Discord message ID is required")
        state, reason = "sent", "Operator confirmed the existing Discord message"
    with closing(sqlite3.connect(db_path)) as db, db:
        db.execute("BEGIN IMMEDIATE")
        result = db.execute("UPDATE announcements SET state=?, message_id=?, reason=?, retry_at=0 WHERE repository=? AND release_id=? AND state IN ('inflight', 'ambiguous')", (state, message_id, reason, repo, release_id))
        if result.rowcount != 1:
            raise DeliveryError("Release does not have an uncertain delivery to resolve")


def main(argv=None):
    parser = argparse.ArgumentParser(description="Check and announce new GitHub releases")
    parser.add_argument("repository", help="GitHub owner/repository, already baselined")
    parser.add_argument("--db", required=True, help="SQLite database path")
    parser.add_argument("--channel", required=True, help="Discord channel ID")
    parser.add_argument("--retry-failed", action="store_true", help="Retry definitively rejected sends after fixing the cause")
    resolution = parser.add_mutually_exclusive_group()
    resolution.add_argument("--mark-delivered", type=int, metavar="RELEASE_ID", help="Record the existing message for an uncertain send")
    resolution.add_argument("--retry-uncertain", type=int, metavar="RELEASE_ID", help="Retry one reviewed uncertain send")
    parser.add_argument("--message-id", help="Existing Discord message ID for --mark-delivered")
    parser.add_argument("--confirm-workers-stopped", action="store_true", help="Confirm all other workers are stopped before resolving")
    parser.add_argument("--confirm-not-delivered", action="store_true", help="Confirm the channel was checked and no message was delivered")
    args = parser.parse_args(argv)
    try:
        repo = validate_repo(args.repository)
        resolving = args.mark_delivered is not None or args.retry_uncertain is not None
        if resolving and not args.confirm_workers_stopped:
            raise DeliveryError("Stop all other workers and pass --confirm-workers-stopped before resolving")
        if args.retry_uncertain is not None and (not args.confirm_not_delivered or args.message_id):
            raise DeliveryError("Review the channel and pass --confirm-not-delivered to retry an uncertain send")
        if args.mark_delivered is not None and args.confirm_not_delivered:
            raise DeliveryError("Do not use --confirm-not-delivered when marking a message delivered")
        if not resolving and (args.message_id or args.confirm_workers_stopped or args.confirm_not_delivered):
            raise DeliveryError("Resolution options require --mark-delivered or --retry-uncertain")
        token = os.environ.get("DISCORD_BOT_TOKEN")
        if not token or any(c in token for c in "\r\n"):
            raise DeliveryError("Set DISCORD_BOT_TOKEN in the environment")
        added = enqueue(repo, args.db, args.channel)
        if args.mark_delivered is not None:
            resolve(args.db, repo, args.mark_delivered, message_id=args.message_id)
        elif args.retry_uncertain is not None:
            resolve(args.db, repo, args.retry_uncertain, retry=True)
        if args.retry_failed:
            with closing(sqlite3.connect(args.db)) as db, db:
                db.execute("UPDATE announcements SET state='queued', reason=NULL, retry_at=0 WHERE repository=? AND state='failed'", (repo,))
        result = deliver(repo, args.db, token)
        print(f"Queued {added} release(s); {result}.")
        return 0 if result == "complete" else 1
    except (BaselineError, ConfigError, DeliveryError, sqlite3.Error, OSError) as exc:
        print(f"Announcement check failed: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
