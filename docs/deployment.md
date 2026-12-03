# Container deployment (homelab / Coolify)

This describes what exists today: one container running the dashboard API/UI over a SQLite file on a volume. There is **no polling worker, live Discord connection, or provider client yet**, so no bot or provider credentials are consumed. Nothing here was deployed to a real homelab or Coolify instance.

## Build and run

```sh
docker build -t mcpatchrunner .
docker volume create mcpr-data
echo "<admin password, 12+ chars>" | docker run --rm -i -v mcpr-data:/data mcpatchrunner node dist/dashboard-cli.js set-password
docker compose up -d      # or: docker run -d -p 127.0.0.1:8080:8080 -v mcpr-data:/data mcpatchrunner
```

- The image runs as the unprivileged `node` user; `compose.yaml` adds a read-only root filesystem, dropped capabilities and `no-new-privileges`. Only `/data` is writable.
- State (`/data/state.db`) holds settings, baselines, seen IDs, delivery history and the admin account, so it survives container restarts and re-creation as long as the volume is kept.
- The container makes no required inbound connection except the dashboard port, which `compose.yaml` publishes on `127.0.0.1` only. The server speaks plain HTTP: for remote access put a TLS reverse proxy or private network (VPN/tailnet) in front, then set `DASHBOARD_SECURE_COOKIES=1`. Inside the container it listens on `0.0.0.0` (`DASHBOARD_ACCEPT_REMOTE=1`); keep the published port private.
- Coolify: use the Dockerfile build, mount a persistent volume at `/data`, set the variables below, and put Coolify's proxy (HTTPS) in front.

## Configuration

| Variable | Default in image | Purpose |
| --- | --- | --- |
| `DASHBOARD_DB` | `/data/state.db` | SQLite path (must be on the volume) |
| `DASHBOARD_PORT` | `8080` | Listen port |
| `DASHBOARD_HOST` / `DASHBOARD_ACCEPT_REMOTE` | `0.0.0.0` / `1` | Container-internal bind |
| `DASHBOARD_SECURE_COOKIES` | unset | `1` when served over HTTPS |

Bot and provider secrets will be supplied as environment variables or mounted secret files when those integrations exist; they must never be baked into the image or committed.

## Health

`GET /healthz` (unauthenticated, returns only `{"ok":true|false}`) succeeds only if the database file exists, passes an integrity check and accepts a write transaction. It fails with 503 if the file is missing or unreadable and never recreates it. The image `HEALTHCHECK` uses it. Delivery code records its claim in the database before any send, so an unavailable database stops sends rather than allowing unrecorded posts.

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
- Bot and provider secrets (future): change the environment value or secret file and restart the container. Revoke the old credential at the provider.

## Verified locally

On Docker 29.3.1 with a throwaway volume: image build; `healthy` status; `/healthz` 200; unauthenticated API 401; login and source listing; state retained across `docker restart`; backup, refusal to overwrite, state change, stop, restore (with and without `--force`) returning the earlier state; deleting the database file made `/healthz` return 503 and the `HEALTHCHECK` command exit 1 without recreating the file. Not verified: Coolify, a real homelab, TLS proxying, ARM images, or any live Discord/provider integration.
