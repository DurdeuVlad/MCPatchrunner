# MCPatchrunner

An open-source, self-hosted release announcement bot. The product is being rewritten in TypeScript with mocked integrations; the wider product remains a draft specification and has not been deployed.

- [Product direction](docs/product.md)
- [Behavior and operations](docs/behavior.md)
- [Decisions and milestones](docs/decisions.md)
- [Business and scope](docs/Business.md) · [Milestones](docs/Milestones.md)
- [Collaboration](docs/Collaboration.md) · [Open-source status](docs/OSS.md)
- [Research index](docs/research/README.md)

The initial intended production installation is Durdy Workshop on the maintainer's homelab. Licensed under the [MIT License](LICENSE). Contribution policy remains to be finalized.


## TypeScript mocked baseline

Use Node.js 24.11.1 or later in the Node 24 series. Install and test with `npm ci`, `npm run typecheck`, and `npm test`. Node's built-in `node:sqlite` is experimental in this runtime and may change; its warning is expected. No real provider API is contacted by this TypeScript slice.

```sh
npm run build
npm run baseline:mock -- example/project --db path/to/state.db --fixture fixtures/github-example.json
```

Fixtures use decimal strings for repository and release IDs so that values above JavaScript's safe integer range are not rounded. Each page contains releases and a 1-based `next` page, or `null` for the final page. The baseline and seen IDs are committed only after all pages pass validation. Add `--include-prereleases` to include prereleases. The SQLite schema is compatible with the earlier Python baseline; existing announcement jobs and delivery states are preserved. Back up your database before migrating it.

## Legacy Python implementation

The following Python commands are historical and contact real provider APIs. The current mocked-only development direction does **not** use or run them; they remain temporarily as a reference until the TypeScript replacement covers their behavior.

### GitHub release baseline (legacy)

Python 3.10+ and SQLite are used via the standard library, keeping the initial self-hosted slice small and dependency-free. The stack is a reversible implementation choice; see [decisions](docs/decisions.md). Run from the repository root:

```sh
python -m mcpatchrunner.baseline OWNER/REPOSITORY --db path/to/state.db
# Include published prereleases in the initial baseline:
python -m mcpatchrunner.baseline OWNER/REPOSITORY --db path/to/state.db --include-prereleases
```

This read-only public GitHub scan records eligible release IDs and a completed baseline in SQLite without sending announcements. Keep the database across restarts. A completed baseline is never silently replaced or rescanned; a conflicting prerelease setting is rejected. Failed fetches remain retryable. GitHub API access and rate limits apply; this slice uses unauthenticated requests and deliberately rejects redirects. GitHub pagination is not an immutable snapshot, so upstream releases changing during a scan may affect the observed set. Subsequent checks can discover and announce releases as described below.

Run deterministic tests with `python -m unittest discover -s tests -v`.

### Announce newly published GitHub releases (legacy)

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
