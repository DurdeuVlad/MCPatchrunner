# MCPatchrunner

An open-source, self-hosted Discord release announcement bot. The initial GitHub release baseline slice is implemented; the wider product remains a draft specification and has not been deployed.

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

This read-only public GitHub scan records eligible release IDs and a completed baseline in SQLite without sending announcements. Keep the database across restarts. A completed baseline is never silently replaced or rescanned; a conflicting prerelease setting is rejected. Failed fetches remain retryable. GitHub API access and rate limits apply; this slice uses unauthenticated requests and deliberately rejects redirects. GitHub pagination is not an immutable snapshot, so upstream releases changing during a scan may affect the observed set. This slice does not yet poll for or announce new releases.

Run deterministic tests with `python -m unittest discover -s tests -v`.
