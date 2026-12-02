# MCPatchrunner

An open-source, self-hosted Discord release announcement bot. The GitHub baseline and one-shot Discord announcement slices are implemented; the wider product remains a draft specification and has not been deployed.

- [Product direction](docs/product.md)
- [Behavior and operations](docs/behavior.md)
- [Decisions and milestones](docs/decisions.md)
- [Business and scope](docs/Business.md) · [Milestones](docs/Milestones.md)
- [Collaboration](docs/Collaboration.md) · [Open-source status](docs/OSS.md)
- [Research index](docs/research/README.md)

The initial intended production installation is Durdy Workshop on the maintainer's homelab. Licensed under the [MIT License](LICENSE). Contribution policy remains to be finalized.


## GitHub release baseline (first implementation slice)

Python 3.10+ and SQLite are used via the standard library, keeping the initial self-hosted slice small and dependency-free. The stack is a reversible implementation choice; see [decisions](docs/decisions.md). Run from the repository root:

```sh
python -m mcpatchrunner.baseline OWNER/REPOSITORY --db path/to/state.db
# Include published prereleases in the initial baseline:
python -m mcpatchrunner.baseline OWNER/REPOSITORY --db path/to/state.db --include-prereleases
```

This read-only public GitHub scan records eligible release IDs and a completed baseline in SQLite without sending announcements. Keep the database across restarts. A completed baseline is never silently replaced or rescanned; a conflicting prerelease setting is rejected. Failed fetches remain retryable. GitHub API access and rate limits apply; this slice uses unauthenticated requests and deliberately rejects redirects. GitHub pagination is not an immutable snapshot, so upstream releases changing during a scan may affect the observed set. Subsequent checks can discover and announce releases as described below.

Run deterministic tests with `python -m unittest discover -s tests -v`.

## Announce newly published GitHub releases

After creating a baseline, supply a Discord bot token through the `DISCORD_BOT_TOKEN` environment variable and run a check with the same database and an authorized test channel ID:

```sh
python -m mcpatchrunner.announce OWNER/REPOSITORY --db path/to/state.db --channel CHANNEL_ID
```

Each invocation scans the public source and processes new releases oldest first. Schedule invocations externally if periodic checks are required. The channel is bound on the first successful check; changing it is not supported in this slice. No mentions are enabled, and messages retain the original GitHub release link. Long notes use a short fallback that preserves recognized warning lines and sections where space permits. Warning detection is heuristic: unmarked warnings and nested sections can be missed, so consult the linked full release. Token values must not be put in command-line arguments, logs, or the database.

The SQLite database keeps queued and confirmed sends across restarts. A network timeout, uncertain Discord response, or interruption during a send leaves the release held for operator review; it is not automatically resent because it may already have reached Discord. Inspect the database's `announcements` table and the Discord channel before taking any recovery action. A definitive Discord rejection is held as `failed`; after fixing its cause, rerun with `--retry-failed`. A rate limit is retried only after Discord's requested delay. Source visibility or scan errors stop sends, including queued work. These guarantees do not imply exactly-once delivery. A live Discord integration has not been verified without test-channel credentials.

To resolve an uncertain `inflight` or `ambiguous` release, first stop **all** other workers and inspect the destination channel. If the message exists, record its Discord message ID:

```sh
python -m mcpatchrunner.announce OWNER/REPOSITORY --db path/to/state.db --channel CHANNEL_ID --mark-delivered RELEASE_ID --message-id MESSAGE_ID --confirm-workers-stopped
```

If the channel was checked and no message was delivered, deliberately retry the single release:

```sh
python -m mcpatchrunner.announce OWNER/REPOSITORY --db path/to/state.db --channel CHANNEL_ID --retry-uncertain RELEASE_ID --confirm-workers-stopped --confirm-not-delivered
```

The confirmations are operator assertions; the program cannot verify another worker is stopped or that a message is absent. A mistaken assertion can cause a duplicate. Resolution applies only to the specified uncertain release and still requires a successful public-source scan before sending queued work.

## Dashboard login foundation

The dashboard currently provides a single admin login and logout, not source-management screens. Install the optional dashboard dependencies in a virtual environment:

```sh
python -m pip install -r requirements-dashboard.txt
python -m mcpatchrunner.dashboard --db path/to/dashboard.db --init
python -m mcpatchrunner.dashboard --db path/to/dashboard.db
```

Initialization prompts privately for a new password of at least 12 characters; there is no default password or command-line password option. Keep the database private and backed up. Passwords are stored as salted scrypt hashes; revocable session tokens are stored as hashes. The application uses a production Waitress server and binds to `127.0.0.1:8080` by default. It does not provide TLS itself. Login attempts are limited globally (five in five minutes), persist across restarts, and a single password verification is processed at a time; a lockout affects the one administrator. Run only one dashboard process per database.

For remote access, use an HTTPS reverse proxy with an appropriate private access layer; never expose this HTTP server directly to the internet. Configure the proxy to forward the intended Host header and start the application with `--https-cookie --trusted-host YOUR_DASHBOARD_HOST`. This sets the session cookie's Secure flag; it does not enable TLS. The application does not trust forwarded client or scheme headers. Default accepted Host values are `localhost`, `127.0.0.1`, and `[::1]`; an explicit trusted host replaces that list. Remote bind is an explicit choice with `--bind` and should be restricted to the proxy interface. Cookies are HttpOnly and SameSite=Lax, and login and logout forms require CSRF tokens. Use one dashboard process so the password-work limit applies globally. Do not put credentials in command-line arguments, logs, or configuration exports.

Install the optional dependencies before running the full test suite: `python -m unittest discover -s tests -v`. The HTTPS cookie behavior is tested with a simulated HTTPS request; real TLS termination and a remote access proxy are not configured or verified by this slice.
