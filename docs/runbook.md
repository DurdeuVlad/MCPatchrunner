# Operator runbook (0.1.0 candidate)

Read this with [deployment.md](deployment.md). It is written for another maintainer, and it is explicit about what does **not** exist yet. Preparing these materials does not publish a release or deploy anything; both need separate explicit authorization from the owner.

## What works today (all verified offline with mock providers and sinks)

Source configuration for GitHub repositories and CurseForge projects with baselining, pause and skip-or-catch-up resume; announcement queueing, delivery, durable edits and paired-announcement consolidation against a mock sink; a polling worker cycle with a single-worker lease, retry/backoff and grouped alerts; admin CLI, an admin-only Discord command router, a passworded dashboard (API and React UI) with announcement inspection and safe retry; AI evidence collection, Luna report caching and Terra copy validation behind injected providers; AI settings; container image, health check, backup and restore.

## What does not exist yet (do not assume it works)

- No real GitHub or CurseForge HTTP client, and no real Discord gateway/REST client. The container serves the dashboard only; **it does not poll or post anything**.
- No live provider has been called. The CurseForge Core API shape, key behavior and public-visibility lifecycle are unverified (issues #3, #6); real model access and output quality are unverified (#17); an end-to-end proof on a test server is missing (#22).
- The worker is not wired to AI writing, and no AI cost budget exists beyond an `overBudget` flag on the writer.
- Edits of real Discord messages, inaccessible-channel behavior and rate limits are untested against Discord.

## Setup checklist for when live integrations are added

1. **Discord bot**: create an application and bot in a test server first. Expected minimal channel permissions are View Channel and Send Messages in the destination channel (the bot edits only its own messages); keep mentions disabled (the code sends `allowed_mentions: {parse: []}`). Register the administrator-only `/patchrunner` command from `commandDefinition`. Treat these permissions as an expectation to confirm, not a tested fact.
2. **CurseForge**: a Core API key is required, generated in the [CurseForge for Studios console](https://console.curseforge.com/#/api-keys) (see [research](research/curseforge.md) for what is unconfirmed about eligibility); an author upload token is not a Core key. Supply it only as a deployment secret.
3. **GitHub**: public repositories can be read without a token but are rate limited; a read-only token, if used, is a deployment secret.
4. **Secrets**: environment variables or mounted secret files only; never in the image, the repository, instructions text or logs. AI roles store only the *name* of the variable that holds a key.
5. **Optional AI**: default is basic text. Turning AI on sends the selected release evidence and your instructions to the hosted provider (shown in the dashboard/CLI disclosure). Review cost with the provider; the worker has no spending cap yet.

## Run, restart, back up, restore

Follow [deployment.md](deployment.md): build the image, create the admin with `set-password`, run with a persistent `/data` volume, check `/healthz`, back up with `backup-cli backup`, restore with `--force` while stopped. Each of these steps was exercised on a local Docker engine with a throwaway volume.

## Upgrades

1. Back up (`backup-cli backup /data/backups/pre-upgrade.db`) and copy the file off the volume.
2. Build or pull the new image and recreate the container with the same volume. Schema changes are additive (`CREATE TABLE IF NOT EXISTS`); there is no down-migration, so rollback means restoring the pre-upgrade backup with the previous image.
3. Check `/healthz`, `/patchrunner diagnostics` (or `admin status`) and the dashboard overview.

## Diagnostics

`GET /healthz` (database reachable and consistent), dashboard overview (sources, alerts, recent announcements), `admin status` / `ai-show`, and `/patchrunner diagnostics`. Alerts are redacted and grouped; ambiguous sends are never retried automatically and need operator review in Discord first.

## Known limits

Dashboard speaks HTTP only (put TLS in front); single admin; no audit log; filters of an existing source cannot be edited; the verified-project list is empty until the owner confirms ownership and licenses; thresholds and backoff defaults are untuned.
