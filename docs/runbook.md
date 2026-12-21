# Operator runbook (0.1.0 candidate)

Read this with [deployment.md](deployment.md). It is written for another maintainer, and it is explicit about what does **not** exist yet. Preparing these materials does not publish a release or deploy anything; both need separate explicit authorization from the owner.

## What works today (all verified offline with mock providers and sinks)

Source configuration for GitHub repositories and CurseForge projects with baselining, pause and skip-or-catch-up resume; announcement queueing, delivery, durable edits and paired-announcement consolidation against a mock sink; a polling worker cycle with a single-worker lease, retry/backoff and grouped alerts; admin CLI, an admin-only Discord command router, a passworded dashboard (API and React UI) with announcement inspection and safe retry; AI evidence collection, Luna report caching, Terra copy validation, an OpenAI Responses provider and UTC monthly spend cap behind stubbed provider tests; AI settings; container image, health check, backup and restore. The live worker entrypoint now composes the GitHub/CurseForge readers and Discord REST sink, writes a heartbeat, posts operational alerts and shuts down cleanly. A gateway transport and interaction bridge also exist: they register the guild-scoped `/patchrunner` command, defer and route interactions, and can run either through `live:gateway` or inside the worker when the gateway environment is complete. The live worker also records associations for explicitly paired sources only from unique captured GitHub release-link evidence before delivery, allowing the existing paired-edit path to consolidate a later CurseForge announcement into the sent GitHub message. Those integrations are verified against local stub servers and fake gateway transports, not against Discord end to end.

## What does not exist yet (do not assume it works)

- Real GitHub/CurseForge reader implementations and a Discord REST sink exist, and the worker can compose them. Read-only GitHub/CurseForge smoke scans were previously run, but **no live end-to-end worker poll/post run or Discord gateway session has been recorded** because Discord credentials are unavailable.
- Real CurseForge visibility lifecycle behavior, real model access/output quality and an end-to-end proof on a test server remain unverified (issues #6, #17, #22).
- The worker can wire AI writing and derive Terra's `overBudget` fallback from a UTC monthly spend cap, but real OpenAI access, output quality, latency and cost behavior are unverified because no OpenAI key is available.
- Edits of real Discord messages, inaccessible-channel behavior and rate limits are untested against Discord.

## Setup checklist for live operation

1. **Discord bot**: create an application and bot in a test server first. Expected minimal channel permissions are View Channel and Send Messages in the destination channel (the bot edits only its own messages); keep mentions disabled (the code sends `allowed_mentions: {parse: []}`). Run `npm run live:gateway` or configure the worker gateway variables so the guild-scoped administrator-only `/patchrunner` command is registered. Then invoke `/patchrunner status` once in the test server and record the result before considering the gateway live-verified. Treat these permissions and the manual command result as expectations to confirm, not tested facts.
2. **CurseForge**: a Core API key is required, generated in the [CurseForge for Studios console](https://console.curseforge.com/#/api-keys) (see [research](research/curseforge.md) for what is unconfirmed about eligibility); an author upload token is not a Core key. Supply it only as a deployment secret.
3. **GitHub**: public repositories can be read without a token but are rate limited; a read-only token, if used, is a deployment secret.
4. **Secrets**: environment variables or mounted secret files only; never in the image, the repository, instructions text or logs. AI roles store only the *name* of the variable that holds a key.
5. **Optional AI**: default is basic text. Turning AI on sends the selected release evidence and your instructions to the hosted provider (shown in the dashboard/CLI disclosure). Set a positive `AI_BUDGET_USD` and accurate `AI_PRICES_JSON`; without them the worker refuses AI calls. Review cost with the provider because local cost math is stub-verified only.
6. **Embed posts (optional)**: set `DISCORD_MESSAGE_FORMAT=embed` on the worker, then give each source a look, for example `admin look --db /data/state.db --provider curseforge --id 1689020 --color #3BA55C --image https://raw.githubusercontent.com/DurdeuVlad/GatehouseMC/main/docs/media/banner.png`. Discord downloads the image itself, so the URL must be public https. Embeds are verified against a local Discord stub only; confirm one real post in the test channel before switching the production channel.
7. **Pairing**: a GitHub/CurseForge pair is currently created only by `admin import` when one verified enrollment entry contains both sources. There is no standalone pair/unpair command; do not hand-edit the association tables.

## Run, restart, back up, restore

Follow [deployment.md](deployment.md): build the image, create the admin with `set-password`, run with a persistent `/data` volume, check `/healthz`, back up with `backup-cli backup`, restore with `--force` while stopped. Each of these steps was exercised on a local Docker engine with a throwaway volume.

## Upgrades

1. Back up (`backup-cli backup /data/backups/pre-upgrade.db`) and copy the file off the volume.
2. Build or pull the new image and recreate the container with the same volume. Schema changes are additive (`CREATE TABLE IF NOT EXISTS`); there is no down-migration, so rollback means restoring the pre-upgrade backup with the previous image.
3. Check `/healthz`, `/patchrunner diagnostics` (or `admin status`) and the dashboard overview.

## Diagnostics

`GET /healthz` (database reachable and consistent, plus worker-heartbeat freshness once a heartbeat exists), `node dist/worker-cli.js health` inside the worker container, dashboard overview (sources, alerts, recent announcements), `admin status` / `ai-show`, and `/patchrunner diagnostics`. Alerts are redacted and grouped; ambiguous sends are never retried automatically and need operator review in Discord first.

## Known limits

Dashboard speaks HTTP only (put TLS in front); single admin; no audit log; filters of an existing source cannot be edited; the verified-project list is empty until the owner confirms ownership and licenses; thresholds and backoff defaults are untuned.
