# Rig server: start when needed, delete after (2026-11-28)

Replaces the always-on droplet (deleted by DigitalOcean for an unpaid balance). The rig server now
exists only while it is used; billing stops when it is deleted. Everything worth keeping lives in R2.

## Using it

Open **https://wozway.farlab.me** (same address for the console and the phone, always).

- **No server running:** the page shows *WozWay rig server* with a region and **Start server**. Enter
  the rig key once. Start takes about **6 minutes** (measured: create 1.5 min, packages 1 min, recording
  software 2.5 min, restore + services 10 s); the page switches to the console by itself.
- **Server running:** the address is the normal console. The status page stays at
  `https://wozway.farlab.me/_rig/` (Start/Stop, region, idle time).
- **Stop server** first asks the server whether everything is in R2 (no session running, live-view
  recordings finished and archived, logs and records backed up — a final backup pass runs now). Any
  reason it cannot stop is listed. Once confirmed, new sessions are refused for 5 minutes and the
  server is deleted.
- **Automatic stop:** every 10 minutes the front asks the server how long it has been idle (no session,
  console command or recordings-library use). After **60 minutes** idle it runs the same safe stop.
  A server that does not answer is never deleted automatically.
- **Stalled start:** a server not answering 12 minutes after creation shows *Startup failed or is
  stuck* with **Stop anyway** (nothing can have been recorded on it).

The phone keeps working while no server exists: it keeps its own session logs (v71) and uploads them
and SD originals straight to R2. It reconnects by itself when a server is started.

Cost (Akamai/Linode `g6-standard-4`, 4 CPU / 8 GB): **$0.072 per hour** while a server exists, nothing
otherwise. Cloudflare (front, DNS, R2 gateway) is on free tiers; R2 storage is billed by Cloudflare.

## How it fits together

| Piece | Where | Notes |
|---|---|---|
| `wozway.farlab.me` | Cloudflare Worker `wozway-front` (`server/rig-front/`) | Status page, start/stop, forwards everything to the running server, cron idle stop |
| Rig server | Linode, created per use from stock Ubuntu 24.04 | First boot downloads the current release and runs `deploy/rig-boot.sh` |
| `rig.farlab.me` / `rig-jp.farlab.me` | Cloudflare DNS, **proxied** | Pointed at each new server by the front; parked at `192.0.2.1` after deletion |
| Release bundle | R2 bucket `wozway-releases` (`server-current.tar.gz`) | Code only; served to new servers by the front with the rig key |
| Archive | R2 bucket `wozway-recordings` via `wozway-recordings` Worker | Recordings, logs, records (see `r2-recordings.md`) |

- **TLS:** zone in *Full (strict)*; servers use a Cloudflare origin certificate for `rig.farlab.me` and
  `rig-jp.farlab.me` (valid to 2041), so no certificate is requested at boot.
- **Firewall** `wozway-rig` (Linode 233448185): HTTPS 443 **only from Cloudflare's ranges** (the server
  cannot be reached around the front), SSH 22 key-only, WebRTC TCP 7881 and UDP 50000–50100 from
  anywhere, ICMP; everything else dropped. Live video goes directly between the phone, the browser and
  the server; only signalling passes through Cloudflare.
- **Per-server secrets:** LiveKit API secret and Redis password are generated on each server at boot.
  The rig key, archive token and origin certificate reach the server in Linode first-boot user data.
- **Boot order:** `wozway-restore.service` restores logs/records from R2 (and re-registers archived
  recordings) before `wozway-preview-backend` may start. Verified on a fresh server: all 37 live-view
  recordings listed again.
- Why Linode, not Vultr: Vultr's API refuses every request from Cloudflare Workers (HTTP 403 even on
  public endpoints), so the front could not create or delete servers. Linode's API works from Workers.
  Linode custom images are limited to 6 GB used space; the 3.2 GB recording image plus the OS does not
  fit with margin, so servers set themselves up at first boot instead.

## Secrets (operator Mac Keychain, account `wozway`, Touch ID)

Every item is stored by `keychain-touchid` (`~/.local/bin`, source `~/.local/share/keychain-touchid/`):
only that helper can read them, and it asks for **Touch ID** first. Any other program gets the macOS
keychain-password prompt. Scripts read all the secrets they need with one prompt
(`keychain-touchid exec --env VAR=SERVICE@wozway … -- command`).

| Keychain item | Used by |
|---|---|
| WozWay rig key | phone, console, Worker `RIG_KEY` (front and archive gateway) |
| WozWay R2 archive token | archive gateway `ARCHIVE_TOKEN`, front `ARCHIVE_TOKEN` (→ server) |
| WozWay Linode API token | front `LINODE_TOKEN` (Linodes + Firewalls read/write only, no expiry) |
| WozWay Cloudflare DNS token | front `CF_DNS_TOKEN` (DNS write on farlab.me only) |
| WozWay origin certificate / origin key | front `ORIGIN_CERT` / `ORIGIN_KEY` (base64 PEM in the Keychain) |
| WozWay LiveKit API secret, WozWay Redis password | only `deploy/provision-rig.sh` (manual hosts) |
| WozWay Vultr API key | unused since the move to Linode; the Vultr account has no resources |

Rebuilding `keychain-touchid` changes its signature: run `keychain-touchid adopt -a wozway '<item>'`
for each item afterwards (one keychain-password prompt each).

## Updating the server software

Servers are disposable, so updating is: `deploy/rig-release.sh` (builds the console for
`https://wozway.farlab.me`, checks no Keychain secret is in the bundle, uploads the release). The
**next** server started runs it; a running server is not changed (stop and start it to update).

Front changes: `cd server/rig-front && wrangler deploy` (secrets are kept). Tests: `bun test
rig-front.test.ts rig-lifecycle.test.ts r2-backup.test.ts`.

## Japan

The front already offers *Japan · Tokyo* (`jp-tyo-3`, host `rig-jp.farlab.me`, same certificate,
firewall and release). Only one server runs at a time; pick the region before **Start server**.
Not yet started for real: run one start/stop there before a trip. Use a Japanese SIM so phone traffic
is not routed back through the US.

## Troubleshooting

- Server IP: Linode Cloud Manager, or `curl -H "Authorization: Bearer …" https://api.linode.com/v4/linode/instances`.
- Boot log: `ssh root@<ip> tail -50 /var/log/wozway-boot.log` (steps are timestamped); `cloud-init status`.
- Services: `systemctl status wozway-restore wozway-preview-backend caddy`; `podman ps`.
- Fixed during bring-up: cloud-init runs without `HOME` (third-party apt keys failed — Caddy now comes
  from Ubuntu's own packages, 2.6.2), and `/etc/caddy` created root-only by user data (now 755).
  Also: user data runs with umask 077, so `/srv/wozway-preview` was root-only and Caddy answered
  **403 on every page** while API and WebSockets (backend runs as root) worked. Boot now fixes the
  permissions and refuses to report ready unless Caddy can read the console.
- `deploy/provision-rig.sh` remains for a manually created host reachable over SSH (Let's Encrypt
  instead of the origin certificate).
