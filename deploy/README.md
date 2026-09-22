# Rig host layout

What runs on the droplet, recorded so the host can be rebuilt without archaeology. Secrets live
only in `/etc/wozway-preview/backend.env` and the container config; nothing here contains a key.

| Piece | Where | Notes |
|---|---|---|
| Backend (Bun) | `wozway-preview-backend.service` | Serves `/api/*`, control WebSocket, static console |
| Reverse proxy | Caddy, `caddy.Caddyfile` | Terminates HTTPS on the sslip.io name; route order matters |
| SFU | `wozway-livekit` container | LiveKit v1.13.7, host network, port 7880 |
| Recording | `wozway-egress` container | LiveKit egress v1.14.1, transcodes previews |
| Signalling state | `wozway-redis` container | Redis 7.4.6 |

Containers are plain `podman run --restart always` units. They survive reboots through
`podman-restart.service`, which is enabled; there are no per-container systemd units.

## Storage

| Path | Contents |
|---|---|
| `/srv/wozway-preview/server` | Deployed source and built `dist/` |
| `/srv/wozway-preview/previews` | Preview cache, released after a verified R2 receipt |
| `/srv/wozway-preview/recordings` | Session event logs, diagnostics, R2 upload receipts |
| `/srv/wozway-masters` | Master staging during phone ingest only |
| `/etc/wozway-preview/backend.env` | Secrets and paths; never in the repo |

Recording storage is Cloudflare R2 (`docs/deploy/r2-recordings.md`). Local copies are a cache.

## Deploying

`./deploy/push.sh` from a clean checkout. It builds the console with the production origin,
mirrors the exact source set, restarts the backend only when server code changed, and then
verifies that every deployed file matches the checkout. It refuses to run while the rig is
recording, and it never touches recordings, previews, journals or the environment file.

```
./deploy/push.sh --dry-run     # show what would change
./deploy/push.sh               # build, sync, restart, verify
```

Rebuilding the host itself is still `docs/deploy/droplet.md`; this directory holds the unit and
proxy configuration that guide installs, so a rebuild starts from files rather than from prose.
