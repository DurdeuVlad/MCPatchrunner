"""Persistent source configuration and pause/resume lifecycle."""

from contextlib import closing
from datetime import datetime, timedelta, timezone
import re
import sqlite3

from .baseline import BaselineError, fetch_releases, initialize, validate_repo


class ConfigError(Exception):
    """Invalid configuration or unsafe lifecycle operation."""


def schema(db):
    db.execute("""CREATE TABLE IF NOT EXISTS source_settings (
        repository TEXT PRIMARY KEY REFERENCES sources(repository),
        display_name TEXT NOT NULL, enabled INTEGER NOT NULL CHECK(enabled IN (0,1)),
        version INTEGER NOT NULL DEFAULT 0)""")


def validate_channel(channel):
    if not isinstance(channel, str) or not re.fullmatch(r"[0-9]{1,20}", channel) or int(channel) == 0:
        raise ConfigError("Channel ID must be a positive numeric Discord channel ID")
    return channel


def validate_name(name):
    if not isinstance(name, str) or not name.strip() or len(name) > 100 or any(ord(c) < 32 for c in name):
        raise ConfigError("Display name must be 1–100 printable characters")
    try:
        name.encode("utf-8")
    except UnicodeEncodeError:
        raise ConfigError("Display name must contain valid Unicode") from None
    return name.strip()


def add(db_path, source_type, source, display_name, channel, include_prereleases=False):
    """Add a public source only after a complete baseline scan succeeds."""
    if source_type != "github":
        if source_type == "curseforge":
            raise ConfigError("CurseForge source validation is unavailable until issue #3 is implemented")
        raise ConfigError("Unsupported source type")
    repo = validate_repo(source)
    name, channel = validate_name(display_name), validate_channel(channel)
    if type(include_prereleases) is not bool:
        raise ConfigError("Prerelease filter must be boolean")
    initialize(db_path)
    from .announce import schema as delivery_schema
    with closing(sqlite3.connect(db_path)) as db, db:
        delivery_schema(db)
        schema(db)
        if db.execute("SELECT 1 FROM sources WHERE repository=?", (repo,)).fetchone():
            raise ConfigError("Source already exists")
    repo_id, releases = fetch_releases(repo, include_prereleases)
    with closing(sqlite3.connect(db_path)) as db, db:
        db.execute("PRAGMA foreign_keys=ON")
        db.execute("BEGIN IMMEDIATE")
        if db.execute("SELECT 1 FROM sources WHERE repository=? OR github_id=?", (repo, repo_id)).fetchone():
            raise ConfigError("Source already exists")
        db.execute("INSERT INTO sources VALUES (?,?,?)", (repo, repo_id, int(include_prereleases)))
        db.executemany("INSERT OR IGNORE INTO seen_releases VALUES (?,?)", ((repo, r["id"]) for r in releases))
        db.execute("INSERT INTO destinations VALUES (?,?)", (repo, channel))
        db.execute("INSERT INTO source_settings(repository,display_name,enabled) VALUES (?,?,1)", (repo, name))
    return get(db_path, repo)


def ensure_legacy(db, repo, channel):
    """Migrate an existing baseline and its channel without changing its history."""
    channel = validate_channel(channel)
    schema(db)
    existing = db.execute("SELECT channel FROM destinations WHERE repository=?", (repo,)).fetchone()
    if existing and existing[0] != channel:
        raise ConfigError("Repository is already configured for another channel")
    db.execute("INSERT OR IGNORE INTO destinations VALUES (?,?)", (repo, channel))
    db.execute("INSERT OR IGNORE INTO source_settings(repository,display_name,enabled) VALUES (?,?,1)", (repo, repo))


def get(db_path, source):
    repo = validate_repo(source)
    initialize(db_path)
    from .announce import schema as delivery_schema
    with closing(sqlite3.connect(db_path)) as db, db:
        delivery_schema(db)
        schema(db)
        channel = db.execute("SELECT channel FROM destinations WHERE repository=?", (repo,)).fetchone()
        if channel is not None:
            ensure_legacy(db, repo, channel[0])
        row = db.execute("""SELECT s.github_id,s.include_prereleases,d.channel,c.display_name,c.enabled
            FROM sources s LEFT JOIN destinations d USING(repository)
            LEFT JOIN source_settings c USING(repository) WHERE s.repository=?""", (repo,)).fetchone()
    if row is None:
        raise ConfigError("Source does not exist")
    return {"source_type": "github", "source": repo, "github_id": row[0],
            "include_prereleases": bool(row[1]), "channel": row[2],
            "display_name": row[3] if row[3] is not None else repo,
            "enabled": bool(row[4]) if row[4] is not None else False}


def pause(db_path, source):
    repo = validate_repo(source)
    initialize(db_path)
    from .announce import schema as delivery_schema
    with closing(sqlite3.connect(db_path)) as db, db:
        delivery_schema(db)
        schema(db)
        db.execute("BEGIN IMMEDIATE")
        channel = db.execute("SELECT channel FROM destinations WHERE repository=?", (repo,)).fetchone()
        if channel is not None:
            ensure_legacy(db, repo, channel[0])
        if db.execute("SELECT 1 FROM announcements WHERE repository=? AND state='inflight'", (repo,)).fetchone():
            raise ConfigError("Cannot pause while a send is in flight; wait or resolve it first")
        result = db.execute("UPDATE source_settings SET enabled=0,version=version+1 WHERE repository=? AND enabled=1", (repo,))
        if result.rowcount != 1:
            raise ConfigError("Source is missing, unconfigured, or already paused")


def resume(db_path, source, catch_up=False, confirm_burst=False, now=None):
    """Skip missed releases by default; catch-up is explicit and bounded."""
    if type(catch_up) is not bool or type(confirm_burst) is not bool:
        raise ConfigError("Resume options must be boolean")
    repo = validate_repo(source)
    from .announce import announcement
    with closing(sqlite3.connect(db_path)) as db:
        row = db.execute("""SELECT s.github_id,s.include_prereleases,c.enabled,c.version,d.channel,c.display_name
            FROM sources s JOIN source_settings c USING(repository)
            JOIN destinations d USING(repository) WHERE s.repository=?""", (repo,)).fetchone()
    if row is None or row[2]:
        raise ConfigError("Source must be configured and paused")
    repo_id, prereleases, _, version, channel, display_name = row
    _, releases = fetch_releases(repo, bool(prereleases), expected_id=repo_id)
    now = now or datetime.now(timezone.utc)
    if now.tzinfo is None:
        raise ConfigError("Current time must include a timezone")
    threshold = now.astimezone(timezone.utc) - timedelta(days=7)
    with closing(sqlite3.connect(db_path)) as db, db:
        db.execute("PRAGMA foreign_keys=ON")
        db.execute("BEGIN IMMEDIATE")
        state = db.execute("SELECT enabled,version FROM source_settings WHERE repository=?", (repo,)).fetchone()
        if state != (0, version):
            raise ConfigError("Source state changed during the scan; retry")
        unseen = []
        scanned = {}
        for item in releases:
            rid = item["id"]
            if rid in scanned:
                if catch_up and scanned[rid] != item:
                    raise ConfigError("Conflicting duplicate release data; retry the scan")
                continue
            scanned[rid] = item
            if db.execute("SELECT 1 FROM seen_releases WHERE repository=? AND release_id=?", (repo, rid)).fetchone():
                continue
            published, content = None, None
            if catch_up:
                try:
                    timestamp = datetime.fromisoformat(item["published_at"].replace("Z", "+00:00"))
                    if timestamp.tzinfo is None:
                        raise ValueError()
                except (KeyError, AttributeError, TypeError, ValueError):
                    raise ConfigError("Invalid release publication timestamp") from None
                if timestamp > now:
                    raise ConfigError("Release publication time is in the future; retry later")
                if timestamp >= threshold:
                    published, content = announcement(repo, item, display_name)
            unseen.append((item["id"], published, content))
        candidates = [r for r in unseen if r[1] is not None]
        queued = db.execute("SELECT COUNT(*) FROM announcements WHERE repository=? AND state='queued'", (repo,)).fetchone()[0]
        total = queued + len(candidates)
        if total > 5 and not confirm_burst:
            raise ConfigError(f"Resume would release {total} queued announcements; explicit burst confirmation required")
        for rid, published, content in unseen:
            db.execute("INSERT OR IGNORE INTO seen_releases VALUES (?,?)", (repo, rid))
            if published is not None:
                db.execute("INSERT INTO announcements(repository,release_id,published,content,channel,state) VALUES (?,?,?,?,?,'queued')", (repo, rid, published, content, channel))
        db.execute("UPDATE source_settings SET enabled=1,version=version+1 WHERE repository=?", (repo,))
    return len(candidates)
