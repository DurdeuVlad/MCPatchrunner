# Behavior and operating specification

Status: draft. Commands and defaults are proposed interface contracts, not implemented functionality. Deliver a simple configured-source polling and Discord-posting path first; detail below describes the wider direction and does not require one large implementation or PR.

## Sources and lifecycle

GitHub: an explicitly configured public repository; published releases only; drafts and bare tags excluded; prereleases configurable. CurseForge: configured project ID, public files, Release by default with Beta and Alpha optional; filters for loader and Minecraft version. Approval is not synonymous with public distribution; confirm API behavior in real projects. Poll every five minutes by default, respecting rate limits, processing pagination and retaining checkpoints only after successful complete scans.

On source activation, establish a complete baseline before enabling announcements. A transient baseline failure is an error, not an empty history. Polls must discover multiple releases between checks. After outage, catch up oldest first for seven days; hold more than five per source for administrative review. The limits are configurable. Pausing preserves checkpoints; resuming offers skip (default) or announce missed releases, with confirmation before bursts. Never publish a private repository's data.

## Announcement and matching

Create an internal release record with source IDs, project, message/channel IDs, evidence, status and delivery attempts. The first public platform produces a post without waiting for another platform. A subsequently observed, reliably matched file adds a validated link and accurate loader/game version information by editing that bot-authored message; batch file additions for two minutes. If edit is impossible because the message was deleted or bot identity changed, send one brief backup post and edit it for further matched files. Transient errors retry; missing channel permissions hold and alert instead of futile backup sends. Edits do not guarantee a fresh notification.

Matching preference: exact validated GitHub release URL in CurseForge changelog, then explicit project-specific deterministic rules that preserve tag, loader, version and release-line distinctions, then operator mapping. A bare normalized version is insufficient where multiple GitHub tags/releases share a version. If ambiguous, publish separately; never let the AI decide a match. If two messages already exist, do not delete or merge silently. See [matching research](research/release-matching.md).

Default: no automatic rewrite for upstream changelog edits and no automatic recreation of intentionally deleted posts; preserve history, report noteworthy issues. Source metadata and release URLs are verified and inserted by code. Suppress unconfigured Discord mentions; `@everyone` and `@here` disabled by default.

## Writing pipeline

Basic: parse and sanitize source markdown/HTML, retain meaningful headings/lists, safely shorten, preserve essential warnings and link to full details. Empty notes get a factual minimal announcement. AI: collect bounded source evidence; Luna produces cached structured facts, evidence references, uncertainty and warnings; Terra reads the report plus relevant source excerpts and produces concise structured copy. The application adds identity, URLs and role mentions, checks schema and limits, and ensures claims reference evidence. References do not prove semantic support: measure factuality against historical cases. AI never has publishing, shell or secret access; release text is untrusted data. One retry on invalid writer output, then basic fallback. Failure of Luna or Terra also uses basic. Cache key includes release identity, source hash, instructions, model configuration and schema. Link-only edits do not re-run AI.

Optional GitHub comparison must choose a verified release line and previous tag; absent, ambiguous, first-release or cross-branch ranges skip enrichment. Prefer release notes, use PRs and commits as supporting evidence, avoid equating an individual commit with shipped behavior. Code diffs are optional and bounded. Warnings must survive truncation.

## Configuration and management

One canonical persistent configuration, validated through a shared service. Discord slash commands are restricted to administrators and return private responses; proposed commands include setup, source add/list/edit/pause/resume/remove, preview, test, status, diagnostics, announcements and retry. CLI provides discovery, connection checks, status, export, and safe retries with meaningful exit codes. Dashboard provides overview, projects, discovery, announcements, AI evidence, writing, connections and settings. Config export excludes secrets.

Dashboard: private-network binding by default; HTTPS plus a private access layer recommended for remote access; no default password; salted slow password hashes, secure session cookies under HTTPS, login throttling, CSRF defenses, redacted secrets and audit log. Single admin for initial version. Secrets through deployment configuration, never a public Discord message. Optional cloud AI receives only selected release evidence and instructions.

## Reliability and operation

Persistent SQLite and one active worker in a container, with volume and backups. Pending jobs, retries, source checks and message identifiers survive restart. Use stable IDs and Discord nonce deduplication where applicable, but do not claim perfect exactly-once delivery. Ambiguous Discord send outcomes become reviewable rather than retrying forever. Retry temporary failures with backoff; use a private admin channel for persistent API, authentication, destination and queue issues; group repeated alerts. If database unavailable, halt unrecorded sends and fail health checks. Discord outage retains pending jobs. Container runs outbound-only with polling.

Default retention proposal: delivery keys while a source exists, evidence/output 90 days, diagnostic logs 30 days, removed-source delivery history 30 days. Confirm retention needs before implementation.

## Acceptance surfaces

Exercise baseline, eligibility, pagination, outage catch-up, restart, duplicate/ambiguous delivery, channel removal, source privacy change, AI fallback and injection, matching collisions, loader batches, reverse source ordering, edit failure and dashboard authorization. Validate live integrations separately; mocked tests do not establish provider behavior. Thresholds and service-level targets in product.md are objectives, not measured promises.
