# Deploying WozWay on a droplet

A complete walkthrough for putting the console, control channel and media stack on one public
Ubuntu host. Everything is reachable over plain HTTPS/WSS: **the phone needs no VPN, no Tailscale
and no other software besides the WozWay app.**

This guide has not been executed end to end. Commands are written against the pinned templates in
[`server/deploy/livekit/`](../../server/deploy/livekit/README.md); review that file for resource
limits, retention, rollback and the acceptance gates that remain open. Run the steps yourself,
check every output, and keep secrets out of shell history and the repository.

## What runs where

| Component | Where | Exposure |
|---|---|---|
| Caddy | host | public TCP 80/443 |
| Bun backend + built console | host, systemd | loopback `127.0.0.1:3003`, proxied |
| LiveKit SFU | container, host network | signaling via Caddy; media TCP 7881, UDP 50000–50100 |
| LiveKit Egress | container | loopback RPC only, writes preview MP4s |
| Redis | container | loopback `127.0.0.1:16379`, password |
| TURN (in LiveKit) | container | UDP 3478, TLS TCP 5349 |

The phone speaks WSS to `rig.<domain>` for control and WSS to `media.<domain>` for LiveKit. The
browser console is the same origin as the control server, so no CORS or extra hostnames are needed.

## 1. Size the host and storage

- 2 vCPU / 4 GB is a reasonable start for one rig, one preview job and a few viewers. The templates
  cap Egress at 2 CPU / 3 GiB; leave OS headroom and measure before trusting a 2 GB host.
- Preview MP4s run roughly **1 GB per hour** at the shipped 1280×640 / 2.5 Mbps profile.
- SD masters are **~56 GB per hour at 8K30** and stay on the camera card until you sync them. Only
  point master sync at the droplet if the disk and your bandwidth can take it; otherwise sync to a
  local machine and keep the droplet for control, live view and previews.
- Give previews and masters separate directories so a full preview volume cannot threaten masters.

## 2. DNS and firewall

Create A (and AAAA if used) records to the droplet's public IP:

```text
rig.example.com     -> 203.0.113.10
media.example.com   -> 203.0.113.10
turn.example.com    -> 203.0.113.10
```

```bash
sudo ufw allow 22/tcp
sudo ufw allow 80,443/tcp          # Caddy + ACME
sudo ufw allow 7881/tcp            # LiveKit ICE/TCP
sudo ufw allow 50000:50100/udp     # LiveKit RTP
sudo ufw allow 3478/udp            # TURN
sudo ufw allow 5349/tcp            # TURN TLS
sudo ufw enable && sudo ufw status verbose
```

Keep 7880 (LiveKit RPC), 3003 (Bun) and 16379 (Redis) closed; they are loopback only. If the droplet
sits behind a cloud firewall as well, mirror these rules there.

## 3. Install the runtimes

```bash
sudo apt update && sudo apt install -y podman podman-compose git ca-certificates
curl -fsSL https://bun.sh/install | bash          # then move the binary system-wide:
sudo install -m 0755 "$HOME/.bun/bin/bun" /usr/local/bin/bun
bun --version                                      # reference: 1.3.13
```

Install Caddy from the official apt repository (reference: 2.10.2) and confirm `caddy version`.
`docker compose` works in place of `podman-compose`; the templates assume Linux **host networking**.

## 4. Create users, directories and secrets

The templates expect the checkout itself at `/srv/wozway-preview`, with data directories beside
`server/`:

```bash
sudo useradd --system --home /srv/wozway-preview --shell /usr/sbin/nologin wozway-preview
sudo mkdir -p /srv/wozway-preview /srv/wozway-masters /etc/wozway-preview /var/lib/wozway/{redis,turn-certs}
sudo chown wozway-preview:wozway-preview /srv/wozway-preview /srv/wozway-masters
sudo -u wozway-preview git clone <your-repo> /srv/wozway-preview
sudo -u wozway-preview mkdir -p /srv/wozway-preview/{recordings,previews/files,releases}
sudo chmod 750 /etc/wozway-preview
```

`recordings/` is already ignored by the repository; add `previews/` and `releases/` to your ignore
rules or keep them on a separate mount so recorded media is never committed.

Generate three independent secrets and record them in your password manager:

```bash
openssl rand -hex 32   # WIZARD_SHARED_SECRET (the rig key you type into the phone and console)
openssl rand -hex 32   # LIVEKIT_API_SECRET
openssl rand -hex 32   # Redis password
```

The LiveKit API key can be any short identifier (for example `wozway`). Never reuse the API secret
as the rig key.

## 5. Render the private configuration

```bash
cd /path/to/wozway_nano/server/deploy/livekit
sudo cp livekit.example.yaml   /etc/wozway-preview/livekit.yaml
sudo cp egress.example.yaml    /etc/wozway-preview/egress.yaml
sudo cp redis.example.conf     /etc/wozway-preview/redis.conf
sudo cp backend.example.env    /etc/wozway-preview/backend.env
sudo chmod 600 /etc/wozway-preview/*
sudo -e /etc/wozway-preview/livekit.yaml   # replace every REPLACE_* value and REPLACE_DOMAIN
```

Repeat for `egress.yaml`, `redis.conf` and `backend.env`. The Redis password and LiveKit API
key/secret must match across all three services. In `backend.env` set at least:

```text
WIZARD_SERVER_HOST=127.0.0.1
WIZARD_SERVER_PORT=3003
WIZARD_SHARED_SECRET=<rig key>
WIZARD_PUBLIC_ORIGIN=https://rig.example.com
LIVEKIT_URL=wss://media.example.com          # what phones and browsers dial
LIVEKIT_API_URL=http://127.0.0.1:7880        # backend-only RPC
LIVEKIT_EGRESS_ENABLED=1
```

`WIZARD_PUBLIC_ORIGIN` must be the exact console origin; library playback cookies and compatibility
requests are checked against it.

Write the Compose environment file:

```bash
sudo tee /etc/wozway-preview/stack.env >/dev/null <<'EOF'
WOZ_PRIVATE_CONFIG=/etc/wozway-preview
WOZ_REDIS_DATA=/var/lib/wozway/redis
WOZ_PREVIEW_DATA=/srv/wozway-preview/previews
WOZ_TURN_CERTS=/var/lib/wozway/turn-certs
EOF
sudo chmod 600 /etc/wozway-preview/stack.env
```

Egress writes `/out/files/preview-<uuid>.mp4`, so `PREVIEW_RECORDINGS_PATH` must be exactly the host
directory mounted as `/out`. Confirm the container UID can write `files/` and the backend user can
read it before the first real capture.

## 6. Start the media stack

```bash
cd /path/to/wozway_nano/server/deploy/livekit
sudo podman-compose --env-file /etc/wozway-preview/stack.env -f compose.yaml --profile migration up -d
sudo podman ps
sudo podman logs wozway-preview_livekit_1 | tail -20
```

Resolve and record the image digests for your architecture; the tags are version-pinned but not
digest-locked, and the digest quoted in the template notes is ARM64.

## 7. Build and run the backend

```bash
cd /srv/wozway-preview/server
sudo -u wozway-preview bun install --frozen-lockfile
sudo -u wozway-preview bun run typecheck && sudo -u wozway-preview bun test
sudo -u wozway-preview bun run build      # emits server/dist for Caddy
sudo cp deploy/livekit/wozway-preview-backend.service.example \
        /etc/systemd/system/wozway-preview-backend.service
sudo -e /etc/systemd/system/wozway-preview-backend.service   # check paths and EnvironmentFile
sudo systemctl daemon-reload && sudo systemctl enable --now wozway-preview-backend
curl -fsS http://127.0.0.1:3003/health
```

Run exactly one backend process against a preview journal; journal locking is not multi-process.

## 8. Publish it with Caddy

Merge `Caddyfile.example` into `/etc/caddy/Caddyfile` (do not overwrite an existing config), set
`WOZ_DOMAIN`, confirm the static root is `/srv/wozway-preview/server/dist`, then:

```bash
sudo caddy validate --config /etc/caddy/Caddyfile
sudo systemctl reload caddy
curl -fsS https://rig.example.com/health
```

The template proxies WebSocket upgrades and `/api/*` to the backend, serves the built console, and
returns 404 for `/recordings*` and removed hook paths. Access logging stays off because browser
WebSocket upgrades carry the rig key in the query string; if you enable logs, strip query strings
and `Authorization`/`Cookie` first.

**TURN certificate.** LiveKit reads `fullchain.pem` / `privkey.pem` for `turn.<domain>` from
`WOZ_TURN_CERTS`. Add a `turn.example.com` site to Caddy so it obtains that certificate, then copy
the pair into `/var/lib/wozway/turn-certs` and restart the LiveKit container whenever it renews (a
small systemd timer is enough). If you skip TURN, set `turn.enabled: false` and accept that some
restrictive networks will fail to connect.

## 9. Point the phone at it — no VPN

In the WozWay app, stop the service and open **Rig setup**:

- **Server**: `wss://rig.example.com` (a bare host is also accepted and assumes WSS)
- **Rig key**: the `WIZARD_SHARED_SECRET` value
- **Camera serial**: the full X5 serial
- **Stream path**: `live/stream`

Grant microphone, location and Bluetooth permissions, then start the service. Release builds require
a secure origin, so plain `ws://` is rejected outside debug builds. Open `https://rig.example.com`,
enter the same rig key in **Setup**, and the header should report the phone as connected.

Nothing in the app or backend requires a mesh VPN, a private IP range or a specific hostname. The one
VPN-aware behavior is deliberate: master sync refuses to run while a VPN is active, so that a "direct
unmetered Wi-Fi" transfer cannot silently tunnel elsewhere. With no VPN installed, that check simply
passes.

## 10. Verify before trusting it

```bash
curl -fsS https://rig.example.com/health
curl -s -o /dev/null -w '%{http_code}\n' https://rig.example.com/api/viewer-credentials?stream=live/stream   # 401
curl -s -o /dev/null -w '%{http_code}\n' -H "Authorization: Bearer <rig key>" \
     'https://rig.example.com/api/viewer-credentials?stream=live/stream'                                      # 200
```

Then, on the real devices: connect the camera, **Start session**, confirm SD recording is reported,
**Join view** and check that frames are fresh, hold **Talk** and listen on the phone, send a TTS
phrase, **End session**, and confirm the preview and its log appear under **Recordings**. Audible
audio, cellular operation, handover and endurance are still unqualified — see the
[acceptance checkpoint](../migration/acceptance.md).

## 11. Operate it

- **Upgrades**: end the session first, then `git pull`, `bun install --frozen-lockfile`, `bun test`,
  `bun run build`, restart the backend unit. Media containers are separately version-pinned.
- **Stopping**: finalize recordings before stopping the stack; an Egress crash can leave a partial
  MP4. Never use `compose down -v`, prune volumes or clear Redis as a rollback.
- **Backups**: back up the preview journal together with the preview directory, plus
  `/etc/wozway-preview` secrets. Masters are the archival copy — keep them off the droplet too.
- **Capacity**: the preview journal is bounded at 512 publication attempts. Before reaching it, stop
  the stream, verify Egress jobs are terminal, archive the preview directory and journal, and point
  `PREVIEW_RECORDINGS_PATH` at a fresh directory. Nothing is deleted automatically.
- **Logs**: `journalctl -u wozway-preview-backend` and `podman logs`. Do not paste rig keys,
  Authorization headers or control WebSocket query strings into issues.
