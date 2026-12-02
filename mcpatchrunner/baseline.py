"""Fetch and atomically baseline public GitHub releases."""

import argparse
import json
import re
import sqlite3
import sys
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.parse import parse_qs, urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener


class BaselineError(Exception):
    """The scan could not be completed safely."""


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def get_json(url):
    request = Request(url, headers={"Accept": "application/vnd.github+json", "User-Agent": "MCPatchrunner", "X-GitHub-Api-Version": "2022-11-28"})
    try:
        with build_opener(NoRedirect).open(request, timeout=30) as response:
            return json.load(response), response.headers.get("Link")
    except (HTTPError, URLError, TimeoutError, OSError, ValueError) as exc:
        raise BaselineError("GitHub request failed or returned invalid JSON") from exc


def validate_repo(repo):
    if not isinstance(repo, str) or not re.fullmatch(r"[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})/[A-Za-z0-9_.-]+", repo):
        raise BaselineError("Repository must be a public GitHub owner/repository name")
    if repo.split("/")[1] in (".", ".."):
        raise BaselineError("Invalid repository name")
    return repo.lower()


def next_page(link, repo, repo_id, expected_page):
    if link is None:
        return None
    if not isinstance(link, str) or not link.strip():
        raise BaselineError("Invalid pagination header")
    links = []
    for item in link.split(","):
        match = re.fullmatch(r'\s*<([^<>]+)>\s*;\s*rel="([A-Za-z ]+)"\s*', item)
        if not match:
            raise BaselineError("Invalid pagination header")
        if "next" in match.group(2).split():
            links.append(match.group(1))
    if len(links) > 1:
        raise BaselineError("Multiple next pages")
    if not links:
        return None
    url = links[0]
    parsed = urlsplit(url)
    allowed_paths = {f"/repositories/{repo_id}/releases", f"/repos/{repo}/releases"}
    query = parse_qs(parsed.query, keep_blank_values=True, strict_parsing=True)
    if (parsed.scheme != "https" or parsed.netloc != "api.github.com" or parsed.path.lower() not in allowed_paths
            or parsed.fragment or set(query) != {"page", "per_page"}
            or any(len(v) != 1 or not v[0].isdigit() or int(v[0]) < 1 for v in query.values())
            or int(query["page"][0]) != expected_page or int(query["per_page"][0]) != 100):
        raise BaselineError("Unsafe or invalid pagination URL")
    return url


def initialize(db_path):
    with sqlite3.connect(db_path) as db:
        db.execute("PRAGMA foreign_keys = ON")
        db.execute("CREATE TABLE IF NOT EXISTS sources (repository TEXT PRIMARY KEY, github_id INTEGER NOT NULL UNIQUE, include_prereleases INTEGER NOT NULL CHECK(include_prereleases IN (0,1)))")
        db.execute("CREATE TABLE IF NOT EXISTS seen_releases (repository TEXT NOT NULL REFERENCES sources(repository), release_id INTEGER NOT NULL, PRIMARY KEY (repository, release_id))")


def fetch_releases(repo, include_prereleases=False, expected_id=None):
    """Fetch every eligible release only after verifying public repository identity."""
    repo = validate_repo(repo)
    metadata, _ = get_json(f"https://api.github.com/repos/{repo}")
    if (not isinstance(metadata, dict) or metadata.get("private") is not False
            or not isinstance(metadata.get("id"), int) or isinstance(metadata["id"], bool) or metadata["id"] <= 0
            or not isinstance(metadata.get("full_name"), str) or metadata["full_name"].lower() != repo):
        raise BaselineError("Repository is inaccessible, non-public, or has invalid metadata")
    repo_id = metadata["id"]
    if expected_id is not None and repo_id != expected_id:
        raise BaselineError("Repository identity changed")
    url = f"https://api.github.com/repos/{repo}/releases?per_page=100"
    visited, eligible = set(), []
    page = 1
    while url:
        if url in visited:
            raise BaselineError("Cyclic pagination")
        visited.add(url)
        releases, link = get_json(url)
        if not isinstance(releases, list):
            raise BaselineError("Invalid releases response")
        for release in releases:
            if (not isinstance(release, dict) or type(release.get("id")) is not int or release["id"] <= 0
                    or type(release.get("draft")) is not bool or type(release.get("prerelease")) is not bool):
                raise BaselineError("Invalid release record")
            if not release["draft"]:
                if not isinstance(release.get("published_at"), str) or not release["published_at"]:
                    raise BaselineError("Published release is missing a publication date")
                if include_prereleases or not release["prerelease"]:
                    eligible.append(release)
        try:
            url = next_page(link, repo, repo_id, page + 1)
            page += 1
        except ValueError as exc:
            raise BaselineError("Invalid pagination URL") from exc

    return repo_id, eligible


def create_baseline(repo, db_path, include_prereleases=False):
    repo = validate_repo(repo)
    if not isinstance(include_prereleases, bool):
        raise BaselineError("Prerelease setting must be boolean")
    initialize(db_path)
    with sqlite3.connect(db_path) as db:
        row = db.execute("SELECT include_prereleases FROM sources WHERE repository = ?", (repo,)).fetchone()
        if row is not None:
            if bool(row[0]) != include_prereleases:
                raise BaselineError("Repository is already baselined with a different prerelease setting")
            return False, db.execute("SELECT COUNT(*) FROM seen_releases WHERE repository = ?", (repo,)).fetchone()[0]

    repo_id, releases = fetch_releases(repo, include_prereleases)
    seen_ids = {release["id"] for release in releases}

    with sqlite3.connect(db_path) as db:
        db.execute("PRAGMA foreign_keys = ON")
        db.execute("INSERT INTO sources(repository, github_id, include_prereleases) VALUES (?, ?, ?)", (repo, repo_id, int(include_prereleases)))
        db.executemany("INSERT INTO seen_releases(repository, release_id) VALUES (?, ?)", ((repo, rid) for rid in sorted(seen_ids)))
    return True, len(seen_ids)


def main(argv=None):
    parser = argparse.ArgumentParser(description="Baseline public GitHub releases without announcements")
    parser.add_argument("repository", help="GitHub owner/repository")
    parser.add_argument("--db", required=True, help="SQLite database path")
    parser.add_argument("--include-prereleases", action="store_true", help="Include published prereleases in baseline")
    args = parser.parse_args(argv)
    try:
        created, count = create_baseline(args.repository, Path(args.db), args.include_prereleases)
    except (BaselineError, sqlite3.Error, OSError) as exc:
        print(f"Baseline failed: {exc}", file=sys.stderr)
        return 1
    print(f"{'Created' if created else 'Existing'} baseline: {count} release(s); no announcements sent.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
