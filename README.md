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

## Read-only live GitHub baseline

The live GitHub client can scan a public repository and create the same baseline in a temporary SQLite database without posting anything:

```sh
npm run live:github -- OWNER/REPOSITORY
```

It reads repository metadata and releases, follows validated same-host pagination, rejects redirects, preserves large IDs as exact decimal strings, and uses ETag conditional requests. Set `GITHUB_TOKEN` in `.env` or the environment for authenticated read-only access. Do not print or commit the token. Unauthenticated GitHub API use is limited to 60 requests per hour, so the intended 12 enrolled repositories need `GITHUB_TOKEN` for practical polling. This command only proves the GitHub source path; live CurseForge and Discord integrations remain unimplemented or unverified.

## Offline Core-shaped CurseForge baseline

The TypeScript service in `src/curseforge.ts` supports mock project configuration, baseline, pause and skip/catch-up resume. Its project and file IDs are stored separately from GitHub records; matching numeric IDs cannot collide. `scanActive` reports unseen eligible IDs only while the project is enabled; it does not mark them seen or send announcements.

`fixtures/curseforge-example.json` illustrates the local fixture bundle. It is not one HTTP response: `mod` is a Get Mod envelope (`data` with numeric `id`/`gameId` and `links.websiteUrl`), `filePages` contains Get Mod Files envelopes (`data` plus `pagination.index`, `pageSize`, `resultCount` and `totalCount`), and `changelogs` maps a decimal file ID to that file's separate `{ "data": "html" }` changelog envelope. File entries use numeric IDs, `modId`/`gameId`, boolean `isAvailable`, `displayName`, `fileName`, numeric `releaseType` (1 release, 2 beta, 3 alpha), documented numeric `fileStatus`, ISO `fileDate`, `downloadUrl` and a `gameVersions` string array. Filters select release types and exact strings contained in `gameVersions` for loader or game-version filtering.

The adapter validates complete contiguous pagination, consistent counts, mod/file identity, duplicate conflicts, canonical links and every supplied changelog envelope. A changelog is required only when an eligible unseen file is rendered; malformed or missing changelogs fail atomically. Numeric statuses are validated but not interpreted as public visibility, and `isAvailable` is not a live-provider visibility guarantee. Website file links are derived from `links.websiteUrl`; rendered download/source links are inert text and are never requested. The offline adapter itself performs no HTTP, credential use, polling or automatic matching.

## Read-only live CurseForge baseline

The live CurseForge client reads Core API mod, file-page and optional changelog envelopes into the same validated bundle. It requires `CURSEFORGE_API_KEY` in `.env` or the environment, sends it only as `x-api-key`, and never prints it:

```sh
npm run live:curseforge -- PROJECT_ID...
```

The command baselines each project into a temporary database, prints file counts, and sends no announcements. The client rejects redirects, uses bounded timeouts and pagination, classifies authentication, missing-source, rate-limit and transient failures, and corrects the observed out-of-range-page `totalCount: 0` behavior before validation. Changelog fetching is deliberately caller-controlled through `needChangelog(fileId)`: a worker composition should close over the state database and return true only for file IDs absent from `cf_seen_files`; the baseline command fetches none because baselining renders nothing.

When new eligible files of one project have the same release type and identical changelog HTML and their file dates are pairwise within 15 minutes, they produce one grouped post listing every file name and source link. The lowest file ID identifies the durable job and all member IDs are marked seen in the same transaction. Files outside those criteria remain separate posts. Associations are still recorded per file; grouped posts participate in paired-message editing only when every member file has the same association, otherwise they remain separate rather than guessing. Live Discord delivery, visibility transitions and CurseForge rate-limit behavior remain unverified.

## Explicit live Discord test sink

`src/live/discord-rest.ts` implements the live Discord REST `Sink`: it posts and edits channel messages with `allowed_mentions.parse` empty, validates snowflakes and the 1–2,000 character content bound before any request, rejects non-allow-listed channels, maps rate limits to durable `queued` outcomes without hidden sleeping, and treats timeouts, 5xx responses, malformed success bodies and other uncertain outcomes as `ambiguous` rather than resending. Discord `code`/`message` details are truncated and bot tokens are redacted. `loadOrCreateSinkId(dbPath)` persists the sink's stable UUID in the state database, and `sendAdminAlert` sends plain operational alerts with mentions disabled.

The environment helper requires `DISCORD_BOT_TOKEN` and an allow-list built from `DISCORD_TEST_CHANNEL_ID` and/or `DISCORD_ALERT_CHANNEL_ID`; `DISCORD_ALLOW_ANY_CHANNEL=1` is an explicit unsafe override. Unlike the read-only source commands, this command deliberately writes exactly one test message and then edits it in `DISCORD_TEST_CHANNEL_ID` only:

```sh
npm run live:discord
```

It refuses to run when the token or test channel is missing. Discord credentials are not currently available in this development environment, so live Discord behavior remains unverified; current evidence comes from local stub-server tests. Do not print or commit the token.

## Discord Gateway transport

`src/live/discord-gateway.ts` implements the Discord Gateway connection lifecycle: authenticated gateway lookup, IDENTIFY with intents 0, heartbeats and ACK-miss recovery, session resume, invalid-session handling, bounded jittered reconnect backoff, fatal close-code handling, sequence tracking, redacted logs, and clean shutdown. It only transports dispatches through `onDispatch`; slash-command interaction handling and REST replies are the separate L5b slice. No Discord credentials are available here, so the transport is verified only against a fake WebSocket and stubbed REST lookup; live gateway behavior remains unverified.

## Live Discord gateway interactions

`npm run live:gateway` registers the guild-scoped `/patchrunner` command and runs the gateway interaction bridge using `DISCORD_BOT_TOKEN`, `DISCORD_APPLICATION_ID`, `DISCORD_GUILD_ID`, `DISCORD_ADMIN_USER_ID` (comma-separated when needed), `DISCORD_TEST_CHANNEL_ID` and `DASHBOARD_DB`, plus the provider keys used by live source reads. The bridge defers interactions ephemerally, routes them through the same admin-only command service, and edits the original response with mentions disabled. `worker serve` starts the same bridge only when the application, guild and admin-user variables are all set; otherwise the worker behavior is unchanged. Evidence is limited to local REST stubs and command tests because Discord credentials are unavailable. **Manual owner step still required:** run this with real credentials and invoke `/patchrunner status` once in the test server; until that is recorded, live slash-command behavior is unverified.

## Optional OpenAI writing

AI writing remains off by default. When an administrator explicitly enables AI mode and configures both roles, the worker can use `src/live/openai.ts` against OpenAI's Responses API: Luna produces the cached evidence report, Terra proposes bounded copy, and the application still owns identity, compatibility, links, mention suppression and the 2,000-character limit. Any provider, validation or budget failure keeps the existing basic text; each role uses its configured bounded timeout so failures do not wait indefinitely. `OPENAI_API_KEY` (or the different environment variable named in each role) is never stored; `LUNA_MODEL` and `TERRA_MODEL` may override the role models for deployment. Enabling AI sends bounded release evidence and the configured instructions to OpenAI. The current worker uses only metadata and notes already present in the fetched release/file data; it does not fetch comparison ranges, so pull-request/commit supporting evidence is absent and the evidence pack states that comparison data is missing.

A positive `AI_BUDGET_USD` UTC monthly cap is required or AI fails closed. Model prices come from `AI_PRICES_JSON` such as `{"model":{"inputPerMTok":1,"outputPerMTok":2}}`; an unpriced model is refused. `AI_ALLOW_UNPRICED=1` is an explicit unsafe escape hatch because exact cost cannot be tracked for that model. Usage is recorded in the additive `ai_spend` table. Evidence here is limited to a local stub server and end-to-end worker tests with stub GitHub/CurseForge/Discord services: no real OpenAI call, model behavior, latency, or output quality has been verified, and no quality claim is made.

## Mock announcement delivery

After creating the example baseline above, discover newer fixture releases and write simulated Discord messages to a local SQLite outbox:

```sh
npm run announce:mock -- example/project --db path/to/state.db --fixture fixtures/github-new-example.json --channel 123 --outbox path/to/outbox.db
```

No provider is contacted. `--result failed`, `rate`, `unknown`, or `crash` simulates rejection, a one-minute rate limit, a sent-but-uncertain result, or an interruption. The outbox holds simulated messages and disabled allowed mentions; jobs and delivery states remain in the state database. Definitive failures can be retried with `--retry-failed`. For an uncertain/inflight job, stop other workers and inspect the outbox before using `--resolve RELEASE_ID --delivered MESSAGE_ID --workers-stopped`, or after confirming no delivery, `--resolve RELEASE_ID --retry-uncertain --workers-stopped --confirm-not-delivered`. These confirmations are operator assertions; a mistake can duplicate a message. Repeated scans use the same local fixture and preserve the original baseline.

Long release notes retain recognized warning lines and sections when feasible; recognition is heuristic and an omission is reported with the original link. This is a mocked delivery slice, not a working Discord integration.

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

## Offline React preview

Run `npm ci`, `npm run typecheck`, `npm test`, `npm run build:web`, then `npm run serve:web` and open http://127.0.0.1:8000. This overview uses in-memory sample data only; the filter offers attention, empty and error examples. Refresh resets the view. There is no authentication, persistence or provider connection in this slice. The preview uses Material UI status chips and a retry button; complete workflows follow separately.

## Mocked source configuration service

The TypeScript `src/config.ts` service stores a mock GitHub source's display name, destination, enabled state and prerelease filter in the same SQLite database as existing baselines and delivery jobs. `add` validates a local fixture and commits its complete baseline before enabling the source; `get` migrates existing source/destination records without changing release history. No credential is stored or returned.

`pause` prevents new scans and delivery claims and refuses to pause while a mock send is in flight. `resume` defaults to marking newly observed releases seen without posting; explicit `catchUp` queues releases from the last seven days. More than five pending and new announcements require explicit `confirmBurst`. Failed scans and transactions leave the source paused. Existing pending and uncertain jobs are retained. The service has no user-facing configuration interface yet, and currently supports mocked GitHub sources only; mocked CurseForge remains future work.

## Mock CurseForge delivery

Core-shaped fixture fields are local mock data, not proof of real provider behavior. The local outbox is a SQLite file; links are stored as text and are never requested. Example workflow (use a fixture with unseen files and their separate changelog envelopes):

```sh
npm run build
npm run curseforge:mock -- baseline 42 --db state.db --fixture fixtures/curseforge-example.json --channel 123
npm run curseforge:mock -- announce 42 --db state.db --fixture fixtures/curseforge-new-example.json --channel 123 --outbox outbox.db
```

Uncertain or interrupted sends remain held for review; the service's scoped resolution requires the operator to stop other workers. Explicit catch-up is limited to seven days and requires confirmation for a burst over five. Message mentions are disabled. Long notes preserve recognized warnings when possible and indicate omissions; warning detection is heuristic.

## Mock cross-platform associations

The TypeScript `src/associations.ts` service explicitly pairs configured GitHub and offline CurseForge sources only when their destinations match. `pair` records the source pair; `associate` validates complete local fixtures and records an owner-supplied release ID, one exact canonical GitHub release link extracted from the file's separate HTML changelog, or one previously persisted unique captured link when `associate` is explicitly called with captured evidence. Multiple files can refer to one release; each file can have only one association. Ambiguous or conflicting evidence is rejected. IDs and evidence persist across restart.

When a validated association exists before the paired announcement is delivered, the mock delivery path consolidates conservatively: instead of a duplicate separate post, the sink edits the one already-sent paired message so it carries both providers' rendered content in deterministic order (GitHub then CurseForge), preserving both source links and bounded to 2000 characters. The edit is used only when exactly one sent paired message exists, its recorded binding matches the delivering outbox and channel, the sink supports editing, and no other job has already claimed that message for a merge; the claim is recorded atomically with the delivery claim so concurrent workers cannot overwrite each other, and it is released only when the edit definitively fails. Missing, late or ambiguous associations, a missing edit capability, an over-length merge, a mismatched destination, or a definitively failed edit all fall back to a separate post; uncertain edit outcomes remain reviewable through the existing resolution workflow. Associations are never inferred from version strings or timestamps, posts already delivered are never rewritten retroactively, and fixture fields do not describe the real CurseForge API; no links are requested.

The live worker adds one conservative automation for explicitly paired sources: after CurseForge enqueue and before delivery, already captured unique canonical GitHub release-link evidence is validated against the paired repository data already fetched in that cycle and recorded as an association. Missing, ambiguous, conflicting or non-paired links still produce separate posts, and association failures are logged without blocking delivery. Pairs are configured through `admin import` when one verified enrollment entry contains both sources; there is no separate pair/unpair CLI because removal semantics are not yet safe. This automation is verified only against local stub GitHub, CurseForge and Discord REST servers; live end-to-end paired edits remain unverified.

### Mock outbox identity

Each local mock outbox receives a persistent UUID, which is stored with a claimed job before simulated delivery. Moving or renaming the outbox file keeps that identity. Use the same outbox when resolving a bound uncertain job; a different outbox is rejected even if its message IDs match. Inspect a binding with `inspectBinding` from `dist/announce.js`: pass the state database path, provider (`github` or `curseforge`), source identifier, and release/file ID. A `null` result is unbound, not proof of any destination. Existing sent or uncertain records are never silently bound.

Mock sinks can also edit an existing message in place by exact message ID and channel; failed edits do not mutate the local outbox, while uncertain edits require the existing delivery review workflow. Copying an outbox also copies its UUID. Do not use divergent copies concurrently; they cannot be distinguished and must be reconciled before further use. These are local mock records, not real Discord receipts.

Offline CurseForge file announcements retain bounded raw-link evidence extracted from their changelog HTML alongside newly queued jobs. The evidence inspector reports `none`, `unique`, `ambiguous`, or `invalid`; missing legacy evidence is unknown. Links are inert and never fetched. Captured links do not automatically associate releases in the offline mock services. They may be consumed through the explicit conservative association operation or the live-worker rule above after validation; malformed, missing, ambiguous, or non-matching evidence is rejected. Percent-encoding is compared conservatively rather than treated as a full URL-equivalence algorithm.

## Unified source configuration

`src/sources.ts` is the single validated entry point for mock source configuration: `addSource`, `getSource`, `listSources`, `pauseSource`, `resumeSource` and `exportSources`. Specs are provider-discriminated (`github` with `filters.includePrereleases`, `curseforge` with `filters.types/loader/gameVersion`), reject unknown fields and invalid channels or filters before scanning, and baseline atomically before a source is enabled. Resume defaults to skip; catch-up is explicit and bursts need confirmation. Reads and exports contain no credentials, checkpoints or messages. This is a library service only: no CLI, Discord or dashboard surface yet.

## Mock admin CLI

`npm run build && npm run admin:mock -- --help` lists `list`, `export`, `status`, `add`, `pause`, `resume`, `check` and `retry-failed` over the same SQLite state as the other mock services (`--db PATH`). Output is JSON or one-line messages; exit codes are 0 success, 1 failure, 2 usage error. Resume skips missed releases by default; `--catch-up` is explicit and more than five queued announcements need `--confirm-burst`. `retry-failed` requeues only definitively failed jobs and reports ambiguous sends for manual review instead of retrying them. There is no remove command, so no destructive flag exists yet. Fixtures are offline; no provider is contacted and no secrets are read or printed. A container smoke test is not yet performed.

## Mock Discord admin commands

`src/commands.ts` routes `/patchrunner` interactions (documented Discord interaction/response shapes) to the unified source service: `help`, `list`, `status`, `diagnostics`, `add`, `pause`, `resume`. `commandDefinition` is the registration payload (administrator-only, guild-only, no credential options). Every command except `help` is authorized server-side from the interaction's own permission bitfield (ADMINISTRATOR) and optional user allowlist, so a missing or forged-looking field refuses and changes nothing. All replies are ephemeral with mentions disabled; unknown options such as tokens are rejected without being echoed. It is a pure function over a payload: no gateway, HTTP signature verification or real Discord server was exercised, and public test posts are not part of this slice.

`preview` privately renders the most recently published eligible item of a configured source from the supplied offline fixture; it reads only and never writes a checkpoint, job or setting, even on errors. `test` sends one visibly labeled post (`[TEST ANNOUNCEMENT — not a real release]`, mentions disabled, 2000-character bound) through an injected `sendTest` callback, and only to a channel in the operator-supplied `testChannels` allowlist; it bypasses the outbox, so no release is marked delivered. Failed or uncertain test sends are reported privately and never retried. No real Discord channel was exercised.

## Operational health

`src/health.ts` provides error classification (`auth`, `permission`, `destination`, `database`, `rate_limit`, `transient`), bounded retry with capped exponential backoff and jitter (rate-limit guidance such as Retry-After is never undercut), per-source isolation (`runSources`), persisted alert grouping and a database `healthCheck`. Persistent classes alert immediately; transient ones after 3 consecutive failures (configurable); repeats within the one-hour cooldown are grouped into a count; recovery is announced only for alerts that were sent. Alert text is redacted of tokens, bearer values and key-like fields, bounded, and returned with mentions disabled for the caller to deliver to a private admin channel; `/patchrunner diagnostics` shows open alerts and database problems. A database that cannot open stops delivery before any send, which the tests assert. No scheduler, monitoring service or real Discord/provider call is included; thresholds are defaults, not tuned against real failures.

## Dashboard login (mock stack)

`src/dashboard-auth.ts` and `src/dashboard-server.ts` provide a single-admin JSON API using only Node built-ins. There is **no default password**: create the account explicitly with `echo "<12+ char password>" | DASHBOARD_DB=state.db npm run dashboard -- set-password` (read from stdin, never argv; refuses to overwrite). Passwords use salted scrypt; sessions are random tokens stored only as SHA-256 hashes with an 8 hour lifetime; the session cookie is `HttpOnly; SameSite=Strict`, and `Secure` when `DASHBOARD_SECURE_COOKIES=1`. Every request other than login needs a valid session, and every non-GET request also needs the session's `x-csrf-token` header and a JSON body. Five failed logins from one client address, or twenty across all addresses, lock login for 15 minutes (429 with `Retry-After`). Request bodies, passwords and tokens are never logged.

The server **speaks plain HTTP and does not provide TLS**. It binds to `127.0.0.1` by default; other private addresses (RFC 1918, link-local, ULA) are allowed, while `0.0.0.0`, `::` and public addresses are refused unless `DASHBOARD_ACCEPT_REMOTE=1`. For remote access, put it behind an HTTPS reverse proxy or a private access layer (VPN/tailnet), set `DASHBOARD_SECURE_COOKIES=1`, and be aware that client addresses seen behind a proxy are the proxy's, so throttling then relies mainly on the account-wide limit. Only `GET /api/sources`, `POST /api/sources/pause`, `GET /api/session`, `POST /api/logout` and login exist; the React overview does not use this API yet, no audit log exists, and nothing was exercised over real TLS or a browser.

## Dashboard API: overview and source management

Authenticated endpoints (same session and CSRF rules as login): `GET /api/overview` (sources with delivery counts, open health alerts, recent announcements, attention count), `POST /api/sources` (add; baselines first so nothing historic is posted), `POST /api/sources/edit` (display name and an idle, unpaired destination only), `POST /api/sources/resume` (skip by default; `catchUp` and `confirmBurst` explicit) and `POST /api/sources/pause`. All go through `src/sources.ts`, the same service as the CLI and Discord commands. Filter changes are intentionally not editable (they could surface historic items); remove and re-add instead. Adding or resuming needs a provider fixture reader (`readFixture` option); without one the API answers 501 and changes nothing. This slice is API only; the React dashboard that consumes it is a dependent issue.

## Dashboard UI

`npm run build && npm run build:web`, create the admin (see Dashboard login), then `DASHBOARD_DB=state.db npm run dashboard -- serve` serves `web-dist` (allowlisted `/`, `/app.js`, `/app.css`, strict CSP) and the API. The React/Material UI shows a login form to anyone without a session, then sources with delivery counts, health alerts and recent announcements, plus add (baseline first), edit (name and idle destination), pause and resume (skip by default; catch-up needs an explicit burst confirmation). Server validation messages are shown as-is. Component tests drive the real UI under jsdom against the real loopback API; no real browser, TLS, or provider connection was exercised, and the standalone server has no provider fixture reader, so add/resume from a bare `serve` answer 501 until a connection layer exists.

## Dashboard announcements and retry

`GET /api/announcements[?state=]` lists recorded jobs for both providers with source, destination channel, publication time, recorded message ID (a Discord message link cannot be built because the guild ID is not stored), a redacted reason, and `retryable`/`needsReview` flags. `POST /api/announcements/retry` (session + CSRF) requeues exactly one job and only if it is definitively `failed`; ambiguous, sent, queued and in-flight jobs are refused, because an uncertain send may already be posted and must be checked in Discord and resolved through the existing review workflow. The UI requires a second confirmation click. Editing or deleting Discord posts is not offered. Browser interaction was verified under jsdom only.

## Container deployment

See [docs/deployment.md](docs/deployment.md) for the Dockerfile, compose file, health check, backup/restore (`npm run db:backup`) and credential rotation. It records what was verified with Docker locally and what was not.

## Enrolling a verified project list

`admin import --db PATH --list FILE --channel ID --fixtures DIR [--dry-run]` (`src/enroll.ts`) enrolls only entries that state `fork`, carry `verified.ownership: true`, a stated open-source `license` (not unknown/NOASSERTION), 1–10 https `evidence` links, and, for forks, `forkAuthorized: true`. Each enrolled source is baselined first, so nothing historic is posted, and a GitHub/CurseForge pair is linked only when both are listed in one verified entry. `enroll: false` is an opt-out; rejected, failed and opted-out entries are reported individually and a failure never blocks other entries or leaves a half-enrolled entry. `docs/research/enrollment-list.json` records the current inventory as unknowns only: every entry is opted out until the owner verifies ownership and license files. No live enrollment, CurseForge ID lookup or repository recheck was performed; the inventory remains preliminary.

## Bounded evidence for AI writing

`src/evidence.ts` turns offline GitHub-shaped release data into an `EvidencePack`: release facts (identity, URL, date, bounded notes), supporting items (merged pull requests, or first-line commit messages only when there are none; each labelled `candidate-not-proof`; reverts flagged), the previous tag, and an explicit `missing` list, plus a content hash for cache keys. Public repositories only; private or unclassified input is refused. A comparison is used only when its base and head are exactly the previous release on the same line and the tags are linearly ahead; first releases, parallel lines (for example `-fabric` versus `-forge`), duplicate tags, simultaneous releases, prereleases, drafts, diverged or truncated ranges produce no invented range and a stated reason. Notes (6000), item text (200), item count (30) and the whole pack (12000 characters) are bounded; text is stripped of control characters and credential-like values; `toPromptData` emits a fixed preamble followed by one escaped JSON data line so source text cannot extend the instructions. IDs and hashes are stable but never prove that a described change shipped. The data shapes mirror GitHub's compare and pull request responses by assumption only; no real API or model was used.

## Luna evidence reports

`generateReport` in `src/luna.ts` makes one bounded call to an injected `ModelProvider` (no real model is called) with a fixed system preamble, the operator's instructions and the evidence data line, then accepts only strict JSON: `{version: 1, changes: [{text, evidence: [ids]}], warnings, unknowns}` with every change citing `notes` or a supporting id that exists in the pack, bounded counts and lengths, and no links, mentions, tool fields or extra keys. Valid reports are cached in `luna_cache` under a key of repository, release, evidence hash, instructions hash, model and schema version, so retries and link-only edits reuse them and any change to those inputs recomputes. Timeouts (with abort), provider errors, invalid JSON, oversized or invalid reports return a failure value, are never cached and never throw, so posting can fall back to basic text. A schema-valid report with real evidence ids still does not prove a claim is true; factuality against historical cases is unmeasured and no real provider run has been recorded.

## Terra announcement writing

`writeAnnouncement` in `src/terra.ts` asks an injected `ModelProvider` for short copy (`{version, headline, summary, bullets: [{text, evidence}], warnings}`) from the Luna report plus excerpts of only the evidence that report cited. The application, not the model, builds the final message: heading with display name and tag, the approved links, compatibility, and every report warning (re-attached even if the model omits them; bullets are dropped before warnings if space runs out). Output must be strict JSON within length bounds, contain no links, mentions or control characters, and cite only supplied evidence ids. One invalid answer is retried once with our own rejection reason; a second invalid answer, a timeout, a provider error, a disabled setting, an exhausted budget or a report with no supported changes returns the supplied basic text unchanged. No real model has been called, and evidence references do not prove a bullet is supported: a human must compare real output with the source before trusting it.

## AI writing settings

`src/ai-settings.ts` persists the writing mode (default **basic**), the `luna` and `terra` roles (model name, timeout and the NAME of the environment variable that carries the key) and instructions, with per-project overrides of mode and instructions only. Keys are never stored, accepted or returned: a credential-like environment name or instructions text is rejected, and reads only say whether each variable is set. AI mode needs both roles; if a credential variable is missing the resolved mode is basic with a reason naming the variable (the disconnected-provider fallback). Settings are visible and editable through `GET/POST /api/ai-settings` and `POST /api/ai-settings/project` (session and CSRF required) and the `ai-show`, `ai-set` and `ai-override` admin commands, always with a disclosure that hosted AI receives the selected release evidence and these instructions. The dashboard React UI and Discord commands do not expose these settings yet. There is no provider plugin layer beyond the OpenAI adapter; the resolved mode is wired into the live worker as described above.

## Polling worker cycle

`runCycle` in `src/worker.ts` is the integration pass: it takes a single-worker lease (expiring, released after each cycle), polls every enabled source through injected provider clients with bounded transient retry and backoff, queues unseen items (baselines already exist, so nothing historic replays), and delivers through an injected sink. Paused sources are skipped without contacting the provider. Each source is isolated; failures become grouped alerts and recoveries, and Discord `failed` or `ambiguous` outcomes raise destination alerts while the jobs stay held rather than being resent. `src/worker-cli.ts` composes the live GitHub/CurseForge readers, Discord REST sink, lease, alert posting, heartbeat and graceful SIGTERM/SIGINT shutdown in `serve`; `once` runs one cycle and `health` checks heartbeat freshness. `admin add/resume/check/preview --live` and dashboard `LIVE_PROVIDERS=1` use the same live readers; fixtures remain the default. The compose file includes a worker service. End-to-end behavior is verified against local GitHub, CurseForge and Discord HTTP stubs, including restart idempotency, grouping, rate-limit retry, lease exclusion and graceful shutdown; **no live Discord end-to-end run has been recorded**. When AI mode resolves, the worker attempts evidence-report and copy generation after enqueue and before delivery, rewriting only jobs created in that cycle that remain queued; failures leave basic text.

## Release preparation

[docs/runbook.md](docs/runbook.md) is the operator runbook (setup checklist, upgrades, diagnostics, and an explicit list of what does not exist yet), and [docs/release-notes/0.1.0.md](docs/release-notes/0.1.0.md) describes the unpublished 0.1.0 candidate. `npm run release:check` verifies a semver version, matching release notes, an MIT license and a clean tree, and prints the commit; it publishes nothing. Tagging, publishing and production deployment each require the owner's separate authorization.
