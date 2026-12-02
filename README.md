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

## Source configuration service

The internal `mcpatchrunner.config` service supports GitHub sources via `add(db_path, "github", owner_repo, display_name, channel, include_prereleases=False)`, `get(db_path, owner_repo)`, `pause(db_path, owner_repo)` and `resume(db_path, owner_repo, catch_up=False, confirm_burst=False)`. Configuration reads contain no bot token. Adding a source records a complete baseline before enabling it. An existing baseline and channel are migrated when first read or used, preserving seen releases and delivery history. This is an internal service; management commands and interfaces are future work.

Pause prevents new scans and delivery claims. A pause is rejected while a message is in flight because an issued Discord request cannot be recalled. Resume skips missed releases by default after a successful complete public scan. Explicit catch-up queues unseen releases from the preceding seven days; older releases become seen without announcements. Resume requires explicit `confirm_burst=True` when more than five queued announcements would become eligible, including jobs queued before the pause. Existing queued and uncertain jobs are preserved. Failed scans leave the source paused.

CurseForge source validation and baseline are not yet implemented and the service rejects that provider explicitly; this issue remains incomplete until its dependent provider work is done.
