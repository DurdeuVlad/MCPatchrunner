# Container deployment (homelab / Coolify)

This describes the dashboard container plus a worker container sharing one SQLite file on a volume. The worker runtime, live provider readers and Discord REST sink are verified against local stub servers; **no live end-to-end Discord poll/post run has been recorded because Discord credentials are not available**. Nothing here was deployed to a real homelab or Coolify instance.

## Build and run

```sh
docker build -t mcpatchrunner .
docker volume create mcpr-data
echo "<admin password, 12+ chars>" | docker run --rm -i -v mcpr-data:/data mcpatchrunner node dist/dashboard-cli.js set-password
docker compose up -d      # starts dashboard and worker; set the worker variables below first
```

- The image runs as the unprivileged `node` user; `compose.yaml` adds a read-only root filesystem, dropped capabilities and `no-new-privileges`. Only `/data` is writable.
- State (`/data/state.db`) holds settings, baselines, seen IDs, delivery history and the admin account, so it survives container restarts and re-creation as long as the volume is kept.
- The container makes no required inbound connection except the dashboard port, which `compose.yaml` publishes on `127.0.0.1` only. The server speaks plain HTTP: for remote access put a TLS reverse proxy or private network (VPN/tailnet) in front, then set `DASHBOARD_SECURE_COOKIES=1`. Inside the container it listens on `0.0.0.0` (`DASHBOARD_ACCEPT_REMOTE=1`); keep the published port private.
- Coolify: use the Dockerfile build, mount a persistent volume at `/data`, set the variables below, and put Coolify's proxy (HTTPS) in front. The compose worker has no published port.
- `compose.yaml` reads an optional `.env` (`required: false`, raw values). Compose explicitly forwards only the non-secret `POLL_INTERVAL_SECONDS` setting; provider and bot secrets are not automatically passed from the shell. In Coolify or another orchestrator, supply them as platform secrets instead. The compose dashboard remains fixture-only by default; if `LIVE_PROVIDERS=1` is deliberately enabled there, that container also needs the provider keys. Never commit or bake secrets into the image.

## Configuration

| Variable | Default in image | Purpose |
| --- | --- | --- |
| `DASHBOARD_DB` | `/data/state.db` | SQLite path (must be on the volume) |
| `DASHBOARD_PORT` | `8080` | Listen port |
| `DASHBOARD_HOST` / `DASHBOARD_ACCEPT_REMOTE` | `0.0.0.0` / `1` | Container-internal bind |
| `DASHBOARD_SECURE_COOKIES` | unset | `1` when served over HTTPS |
| `LIVE_PROVIDERS` | unset | `1` makes dashboard add/resume read live GitHub/CurseForge APIs; unset keeps fixture-only behavior |
| `DISCORD_BOT_TOKEN` | none | Required by `worker serve`; used only as a bot token |
| `DISCORD_TEST_CHANNEL_ID` / `DISCORD_ALERT_CHANNEL_ID` | none | Snowflake allow-list for posts/alerts; at least one is required unless the escape hatch is set |
| `DISCORD_ALLOW_ANY_CHANNEL` | unset | `1` disables the channel allow-list; unsafe outside a private test deployment |
| `DISCORD_APPLICATION_ID` / `DISCORD_GUILD_ID` / `DISCORD_ADMIN_USER_ID` | none | Optional gateway slash-command registration and interaction bridge; the worker enables it only when all three are set. Admin IDs may be comma-separated |
| `DISCORD_WEBHOOK_URL` | none | Channel webhook used instead of `DISCORD_BOT_TOKEN` (set one, not both). Posts and edits go through the webhook with link buttons; the worker refuses any channel other than the webhook's own. Alerts without `DISCORD_ALERT_CHANNEL_ID` go to the log. The URL is a credential: secret store only |
| `DISCORD_WEBHOOK_URLS` | none | More channel webhooks, separated by spaces or new lines, any order. Each message goes to the webhook that serves its source's channel, so every mod can post in its own channel; a channel with no webhook fails that post. Combined with `DISCORD_WEBHOOK_URL`. Secret store only |
| `DISCORD_MESSAGE_FORMAT` | `text` | `embed` lays each stored announcement out as a Discord embed: title, notes, Minecraft/loader/release-type fields, link buttons for GitHub and CurseForge, plus the per-source color, banner and logo set with `admin look`. Alerts stay plain text. `text` posts the stored text unchanged |
| `GITHUB_TOKEN` | unset | Optional read-only GitHub token; public repositories also work within unauthenticated rate limits |
| `CURSEFORGE_API_KEY` | none | Required when a CurseForge source is configured |
| `POLL_INTERVAL_SECONDS` | `300` | Worker poll interval; minimum 60 |
| `OPENAI_API_KEY` | none | Optional hosted-model key when AI mode is configured; roles may instead name another environment variable |
| `AI_BUDGET_USD` / `AI_PRICES_JSON` | none | Positive UTC monthly AI spend cap and per-model input/output prices; without them AI fails closed |
| `AI_ALLOW_UNPRICED` | unset | `1` permits models missing from `AI_PRICES_JSON`; unsafe because exact cost cannot be tracked |
| `LUNA_MODEL` / `TERRA_MODEL` | unset | Optional deployment overrides for the persisted role models |
| `GITHUB_API_BASE` / `CURSEFORGE_API_BASE` / `DISCORD_API_BASE` / `OPENAI_API_BASE` | provider defaults | **Test-only** local-stub overrides; do not set in deployment |

Bot, provider and AI secrets are supplied as environment variables or mounted secret files; they must never be baked into the image or committed.

## Health

`GET /healthz` (unauthenticated, returns only `{"ok":true|false}`) succeeds only if the database file exists, passes an integrity check and accepts a write transaction. Once a worker heartbeat row exists, it must also be fresh (no older than three poll intervals); deployments without any heartbeat row keep the dashboard-only result. The dashboard image `HEALTHCHECK` uses it, while the worker service uses `node dist/worker-cli.js health`, which requires a fresh heartbeat. Delivery code records its claim in the database before any send, so an unavailable database stops sends rather than allowing unrecorded posts.

## Backup and restore

Backups use SQLite `VACUUM INTO`, which is consistent while the service runs, are verified, and never overwrite an existing file:

```sh
docker exec <container> node dist/backup-cli.js backup /data/backups/state-$(date +%F).db
```

Copy backups off the volume (for example with `docker cp`) on a schedule. To restore, stop the service, then:

```sh
docker run --rm -v mcpr-data:/data mcpatchrunner node dist/backup-cli.js restore /data/backups/state-YYYY-MM-DD.db --force
docker start <container>
```

`--force` is required when a database exists; the replaced file is kept as `state.db.pre-restore`. A corrupt backup is refused before anything is changed.

## Credential rotation

- Admin password: `echo "<new password>" | docker exec -i <container> node dist/dashboard-cli.js set-password --replace`. This ends every existing session.
- Bot and provider secrets: change the environment value or secret file and restart the affected container. Revoke the old credential at the provider.

## Verified locally

On Docker 29.3.1 with a throwaway volume: image build; `healthy` status; `/healthz` 200; unauthenticated API 401; login and source listing; state retained across `docker restart`; backup, refusal to overwrite, state change, stop, restore (with and without `--force`) returning the earlier state; deleting the database file made `/healthz` return 503 and the `HEALTHCHECK` command exit 1 without recreating the file. Not verified: the new compose worker service in Docker, Coolify, a real homelab, TLS proxying, ARM images, or live end-to-end Discord/provider operation. The worker runtime was verified only against local HTTP stub servers; `docker compose config` parses locally but no container was rebuilt or started for this slice.

## GitHub Actions deployment (no server)

`.github/workflows/announce.yml` runs one worker pass every 15 minutes on GitHub-hosted runners for the Durdy Workshop instance, reading the CurseForge projects in `deploy/durdy-workshop/sources.json` and posting through a Discord channel webhook. It needs `CURSEFORGE_API_KEY` and at least one webhook secret; until then every run is a no-op notice.

- `DISCORD_WEBHOOK_URL`: the webhook of the announcement channel. Mods whose own channel has no webhook post here in full.
- `DISCORD_WEBHOOK_URLS` (optional): the mod channels' webhooks, one per line. Each source in `sources.json` names its `channel`; its posts go to the webhook serving that channel. Add a webhook later and the next run moves the mod to its channel.
- `DISCORD_WEBHOOK_URL_CFR` (optional): the `#cfr-addons` webhook in a secret of its own. GitHub can only replace a secret, so adding one URL to `DISCORD_WEBHOOK_URLS` means pasting all of them again. The workflow joins both secrets, and a mod added later can follow the same pattern.
- `digest` in `sources.json`: once a day after `hourUtc`, one short message in `channel` lists the day's posts from the mod channels, one line per mod with a jump link, and pings only `mentionRole` (a role ID; never `@everyone` or `@here`). Posts that went to the digest channel in full are not listed again.

This follows the pattern of busy mod Discords: full notes where a mod's players already are, one summary in the main channel, and an opt-in role ping instead of `@everyone`.

- A source listed in `sources.json` is added and baselined on the first pass that sees it, so its existing files are never posted. Add a mod by adding a line.
- State lives in the Actions cache (`announce-state-*`). A lost cache means the next pass re-baselines: no history flood, but files released during the gap are skipped and earlier posts can no longer be edited.
- A failed source or cycle fails the run, so GitHub's failed-workflow email is the alert.
- GitHub may start scheduled runs late under load; expect announcements 15 to 30 minutes after a file becomes public.
- Each scheduled run re-enables the workflow, because GitHub disables schedules in public repositories after 60 days without activity.
- No live run has been recorded yet. The pass is verified against local CurseForge and Discord stubs only (`tests-ts/actions-announce.test.mjs`).
