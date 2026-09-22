# Deploying WozWay on a droplet

Everything — console, control channel and media — on one public Ubuntu host, reachable over plain
HTTPS/WSS. **The phone needs no VPN, no Tailscale and no software besides the WozWay app.**

This guide was executed end to end on 2026-09-18 against a fresh `s-2vcpu-4gb` DigitalOcean droplet
in `nyc3`, with subsequent changes recorded below. Where the first attempt failed, the failure
and the fix are recorded rather than smoothed over. The result was a browser joining the SFU over
the public internet with ICE `connected`, 22 ms RTT, on a UDP host candidate.

## The original droplet is gone — 2026-11-28

DigitalOcean terminated the account for an unpaid balance and **permanently deleted the droplet**
`wozway-rig` (`174.138.77.90`). Earlier warning: a DigitalOcean `power_off` at 2026-10-14 10:21
UTC, which was misread at the time as not billing-related and simply powered back on.
The Cloudflare R2 archive (separate account) survived: 27 laptop-imported originals and the
mirrored live previews. Every session log, label and journal on the droplet was lost.

A rebuilt host follows this guide, then **restores from R2 before starting the backend** — see
[Restoring onto a new server](r2-recordings.md#restoring-onto-a-new-server). New hosts back up their
own records automatically. Secrets are not in R2: generate new ones (section 4), set a new Worker
`ARCHIVE_TOKEN`, point the phone at the new origin and update the Worker's `UPLOAD_ORIGIN`.
Put billing on a payment method that will not lapse; the archive is now the only copy of most data.

### Rebuild checklist (decided 2026-11-28; superseded the same day by [rig-server.md](rig-server.md): servers are now created on demand on Linode through the Cloudflare front at wozway.farlab.me)

- **Hostname, not IP.** US host: `wozway.farlab.me`; a Japan host: `wozway-jp.farlab.me` (Tokyo region;
  DigitalOcean has none — Vultr/Akamai/Lightsail do). `farlab.me` uses Namecheap BasicDNS; its apex
  and `www` point at an existing AWS site and its MX/SPF do email forwarding. **Add only an A record for
  the new host; do not change nameservers or other records.** Caddy obtains the certificate for that
  name (use it instead of the sslip.io host in sections 0 and 8). **The domain expires 2027-01-21:
  enable auto-renew** — a lapsed domain takes the rig offline exactly like a lapsed server.
- Already done: Worker accepts both hostnames as upload origins; new archive token set; both secrets
  in the operator Mac's Keychain (see `r2-recordings.md`). Store the new host's LiveKit key/secret and
  Redis password there too when generating them in section 4.
- Keep the existing rig key (the phone and Worker already use it); only the phone's server URL changes.
- Before starting the backend: `bun tools/r2-restore.ts --dry-run`, then for real.
- Install phone v71 (direct-to-R2 phone logs and SD sync, TTS engine recovery) with the guarded
  updater, then point it at `wss://<host>`.
- Add an uptime check on `https://<host>/health` and provider billing alerts.

## Current deployment amendment — 2026-09-20

The phone now runs same-signer **v62**, installed with `adb install -r`; settings and the recording
journal were preserved byte-for-byte. The operator had physically stopped/disconnected the camera
and formatted its test card before installation. This does not reconcile old uncertain metadata.

The audited backend/console corrections from `795f59ff` are now deployed. Deployment also removed
stale JSZip/orphan entries from `server/bun.lock` (no dependency upgrades) so frozen installation
succeeds, and installed Ubuntu's FFmpeg/ffprobe for the existing compatibility-copy feature.
The source was staged and built with the production origin before a brief idle backend stop/swap/start.
The previous server tree and private environment are retained under
`/srv/wozway-preview/deployments/deploy-20260920T184240Z-795f59ff/rollback/`.
No recordings, secrets, phone preferences or journals were cleared. No container or Caddy restart
was needed; no camera Start/Stop, formatting or reboot was performed by the deployment.

A subsequent operator-authorized research-key rotation retained the phone's minimum 16-character
validation and left the independent LiveKit/Redis secrets unchanged. The phone service was stopped
gracefully; only the credential field in its stopped preferences was replaced, and the identical
same-signer v62 APK was reinstalled to reload Android's cached preferences. Recording metadata was
retained rather than rewriting the uncertain test record to bypass full-configuration guards.
Actual keys stay in private configuration, not this guide. For a code rollback, use the retained
`rollback/backend.env.rollback-ready`, which preserves the current key and `/out` mapping; the
original environment backup predates these changes and must not be restored blindly.

**Two distinct output fixes were required.** The September 19 directory permission repair below
proved writeability, but the subsequent Egress job still failed with
`Local upload failed: mkdir /srv/wozway-preview: permission denied`: the backend supplied its host
path to the container. The running backend now has **`EGRESS_OUTPUT_PATH=/out`**, alongside
`PREVIEW_RECORDINGS_PATH=/srv/wozway-preview/previews`. This is a base directory, **not `/out/files`**;
the recorder appends `files/preview-<uuid>.mp4`. A fresh actual-container-user write followed by
reading the same file through the host mount succeeded, and the temporary probe was removed.

Verification: 174 local Bun tests / 14,169 expectations, typecheck/build, and 171 host tests /
14,130 expectations (the three repository-wide deployment tests run locally). Public health/console
returned 200; private routes refused unauthenticated requests; authenticated library, credentials and
fault history worked. Fresh phone diagnostics reported v62 with camera owner IDLE and session/media
idle. Chromium normal and `?monitor=1` viewer joins passed at 1440/1280 desktop widths without runtime
exceptions or horizontal overflow. Egress had no active jobs at cutover. These are deployment checks,
**not a successful live recording or physical-audio acceptance test**; the camera remained disconnected.

The host is now **4 vCPU / 8 GiB**. Egress v1.14.1 is enabled with 4 CPUs, 4 GiB memory
and 512 MiB shared memory. `LIVEKIT_EGRESS_ENABLED=1`; the LiveKit webhook targets
`http://127.0.0.1:3003/hooks/livekit` with the configured API key. The earlier off-profile
commands below are historical bootstrap steps, not the current full environment.

Egress runs as **UID1001/GID0**, not root. Its config copy is
`/var/lib/wozway/egress.yaml` (0644) and previews are mounted at `/out`.
The parent preview directory is traversable (0755); only `previews/files` is owned by
1001:0 (2750). Bun currently runs as root and can read these files; a future non-root backend
must have a deliberately shared read group/ACL. Keep its journal private and backend-owned.

The audited root-owned 0755 output directory was repaired and this non-camera probe passed:

```sh
# First verify the actual image's identity; never guess/chown all recordings recursively.
podman exec wozway-egress id
chown 1001:0 /srv/wozway-preview/previews/files
chmod 2750 /srv/wozway-preview/previews/files
podman exec wozway-egress sh -c 'p=$(mktemp /out/files/.write-probe.XXXXXX) && printf ok > "$p" && test -s "$p" && rm "$p"'
```

**Subsequent recording check, September 20:** the operator's 16 min 37 s session produced a
complete 491 MiB H.264/AAC MP4, verified by ffprobe, frame samples, overlapping decode checks,
non-silent audio measurements, authenticated range retrieval and correct preview/SD/session binding.
Phone metadata reports the 8K master finalized; original SD bytes have not been archived/probed.
Browser/audible playback and physical audio acceptance remain open. A duplicate near-empty log
appeared after End; no second recording was observed. See the
[recording evidence and limits](../migration/recording-check-2026-09-20.md). An enabled service or
a write probe alone would not have established this result.

## What runs where

| Component | Where | Exposure |
|---|---|---|
| Caddy | host | public TCP 80/443, Let's Encrypt |
| Bun backend + built console | host, systemd | loopback `127.0.0.1:3003`, proxied |
| LiveKit SFU | container, host network | signalling via Caddy at `/rtc`; media TCP 7881, UDP 50000–50100 |
| Redis | container, host network | loopback `127.0.0.1:16379`, password |
| LiveKit Egress | container, host network | enabled; output `/out/files`, recording acceptance pending |
| TURN | *not deployed* | direct UDP suffices on cellular; see §Deferred |

**One hostname.** Control (`/`), the console, the API and LiveKit signalling (`/rtc`) all share it.
The phone's origin and `LIVEKIT_URL` are the same `wss://` host. The earlier design with separate
`rig.`, `media.` and `turn.` names is unnecessary; a single name and path routing is simpler and
was what actually worked.

## 0. No domain needed: sslip.io

A droplet ships with a public IP and no hostname, and Let's Encrypt will not issue for a bare IP.
The console needs HTTPS for the microphone and for WebRTC. **sslip.io** resolves
`<a>.<b>.<c>.<d>.sslip.io` to that IP with no registration, and Let's Encrypt issues for it.

```text
174.138.77.90        ->  https://174.138.77.90.sslip.io
```

That is the host used throughout. To use a real domain later, point an A record at the droplet and
change the hostname in three places: Caddyfile, `backend.env`, and `server/.env.production`.

## 1. Create the host with doctl

```bash
doctl auth init                      # paste a read+write token; never into a transcript
doctl account get
doctl compute ssh-key list           # confirm the fingerprint matches ~/.ssh/id_ed25519.pub

doctl compute droplet create wozway-rig \
  --region nyc3 --image ubuntu-24-04-x64 --size s-2vcpu-4gb \
  --ssh-keys <KEY_ID> --tag-name wozway --wait \
  --format ID,Name,Status,PublicIPv4
```

`s-2vcpu-4gb` (~$24/mo) runs one camera, the SFU and the backend without Egress. Resize later with
`doctl compute droplet-action resize` if you add preview recording.

**Firewall as a cloud rule, attached by tag**, so it applies to any droplet tagged `wozway`:

```bash
doctl compute firewall create --name wozway-rig --tag-names wozway \
  --inbound-rules "protocol:tcp,ports:22,address:0.0.0.0/0,address:::/0 \
protocol:tcp,ports:80,address:0.0.0.0/0,address:::/0 \
protocol:tcp,ports:443,address:0.0.0.0/0,address:::/0 \
protocol:tcp,ports:7881,address:0.0.0.0/0,address:::/0 \
protocol:udp,ports:50000-50100,address:0.0.0.0/0,address:::/0 \
protocol:udp,ports:3478,address:0.0.0.0/0,address:::/0 \
protocol:tcp,ports:5349,address:0.0.0.0/0,address:::/0" \
  --outbound-rules "protocol:tcp,ports:all,address:0.0.0.0/0,address:::/0 \
protocol:udp,ports:all,address:0.0.0.0/0,address:::/0 \
protocol:icmp,address:0.0.0.0/0,address:::/0"
```

Keep 7880 (LiveKit RPC), 3003 (Bun) and 16379 (Redis) closed; they bind loopback only. `ufw` is
left inactive: the cloud firewall is the single place rules live.

## 2. Install the runtimes

```bash
ssh root@<IP>
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq podman podman-compose git ca-certificates curl unzip ffmpeg \
  debian-keyring debian-archive-keyring apt-transport-https
curl -1sLf https://dl.cloudsmith.io/public/caddy/stable/gpg.key \
  | gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
curl -1sLf https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt \
  > /etc/apt/sources.list.d/caddy-stable.list
apt-get update -qq && apt-get install -y -qq caddy
curl -fsSL https://bun.sh/install | bash
install -m 0755 /root/.bun/bin/bun /usr/local/bin/bun
```

Reference versions that ran: bun 1.4.2, Caddy v2.11.4, podman 4.9.3.

## 3. Users, directories, code

```bash
useradd --system --home /srv/wozway-preview --shell /usr/sbin/nologin wozway-preview
mkdir -p /srv/wozway-preview /srv/wozway-masters /etc/wozway-preview /var/lib/wozway/redis
chmod 750 /etc/wozway-preview
```

The code was **rsynced from the working tree**, not cloned, because the deployed revision was ahead
of the remote and nothing gets pushed without review. From the repository root on your machine:

```bash
rsync -az --delete \
  --exclude .jj --exclude .git --exclude node_modules --exclude dist --exclude .DS_Store \
  --exclude android_app --exclude experiments \
  --exclude recordings --exclude previews --exclude releases --exclude deployments \
  --exclude .env.local --exclude .env.production --exclude '*.apk' \
  --exclude wizbots/.venv --exclude __pycache__ \
  ./ root@<IP>:/srv/wozway-preview/
```

2.4 MB lands. No APKs, no recordings, no env files: check with `du -sh` before trusting it.

## 4. Secrets — generated on the host, never printed

```bash
cd /etc/wozway-preview && umask 077
openssl rand -hex 24 > rig-key          # WIZARD_SHARED_SECRET: typed into phone and console
openssl rand -hex 32 > livekit-secret   # LIVEKIT_API_SECRET
openssl rand -hex 24 > redis-password
```

Read them back with `cat` only on the host. The rig key is 48 hex characters, which satisfies the
16–512 validator. Never reuse the LiveKit secret as the rig key.

## 5. Render the private configuration

`HOST` is the sslip.io name. Everything is rendered from the three secret files.

```bash
HOST=<IP>.sslip.io
RIG=$(cat rig-key); LK=$(cat livekit-secret); RP=$(cat redis-password)

cat > livekit.yaml <<EOF
port: 7880
bind_addresses: [127.0.0.1]
log_level: info
rtc:
  tcp_port: 7881
  port_range_start: 50000
  port_range_end: 50100
  use_external_ip: true
redis:
  address: 127.0.0.1:16379
  password: $RP
keys:
  wozway: $LK
room:
  empty_timeout: 300
  enabled_codecs:
    - mime: video/h264
      fmtp_line: level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42001f
    - mime: audio/opus
EOF

cat > backend.env <<EOF
WIZARD_SERVER_HOST=127.0.0.1
WIZARD_SERVER_PORT=3003
WIZARD_SHARED_SECRET=$RIG
WIZARD_PUBLIC_ORIGIN=https://$HOST
LIVEKIT_URL=wss://$HOST
LIVEKIT_API_URL=http://127.0.0.1:7880
LIVEKIT_API_KEY=wozway
LIVEKIT_API_SECRET=$LK
LIVEKIT_EGRESS_ENABLED=0
RECORDINGS_PATH=/srv/wozway-preview/recordings
MASTER_RECORDINGS_PATH=/srv/wozway-masters
PREVIEW_RECORDINGS_PATH=/srv/wozway-preview/previews
EGRESS_OUTPUT_PATH=/out
DEVICE_RELEASES_PATH=/srv/wozway-preview/releases
EOF
```

Two things in that LiveKit config are deliberate:

- **No `webhook:` block.** The backend's `/hooks/livekit` exists only to reconcile Egress preview
  jobs and answers `503 Egress not configured` when Egress is off. With the block present, LiveKit
  retried every event five times and logged `failed to send webhook` forever. Not a fault, but noise
  that hides real ones. Add the block back only when you deploy Egress.
- **No `turn:` block.** TURN needs a TLS certificate mounted into the container; direct UDP through
  the open port range worked on cellular without it. See §Deferred.

## 6. Start Redis and LiveKit

The templates in `server/deploy/livekit/` bind-mount root-only config files into the containers.
**That failed here**: the images' entrypoints drop privileges and could not read `chmod 600` files
(`Fatal error, can't open config file '/etc/redis.conf': Permission denied`), and `--user 0:0` did not
help. Pass configuration by argument and environment instead, which is what these commands do:

```bash
RP=$(cat /etc/wozway-preview/redis-password)
podman run -d --name wozway-redis --network host --restart always \
  docker.io/library/redis:7.4.6-alpine \
  redis-server --port 16379 --bind 127.0.0.1 --requirepass "$RP" --appendonly no --save ""

podman run -d --name wozway-livekit --network host --restart always \
  -e LIVEKIT_CONFIG="$(cat /etc/wozway-preview/livekit.yaml)" \
  docker.io/livekit/livekit-server:v1.13.7

sleep 6
podman ps --format '{{.Names}} {{.Status}}'
curl -s -o /dev/null -w 'livekit http: %{http_code}\n' http://127.0.0.1:7880/     # 200
podman logs wozway-livekit 2>&1 | grep 'found external IP'                         # your public IP
```

Redis runs without persistence (`--save ""`): LiveKit uses it for node state only, and nothing worth
keeping lives there. Do not be alarmed that `ss -lun` shows no UDP sockets in 50000–50100 at rest;
LiveKit binds them per connection.

## 7. Build and run the backend

The console is built **on the host** so its baked-in control URL is this host's:

```bash
cd /srv/wozway-preview/server
printf 'VITE_SENSOR_SERVER_URL=wss://%s\n' "$HOST" > .env.production
bun install --frozen-lockfile
bun run build
grep -o 'wss://[a-z0-9.]*sslip.io' dist/assets/*.js | head -1     # must print your host

mkdir -p /srv/wozway-preview/{recordings,previews/files,releases}
cat > /etc/systemd/system/wozway-preview-backend.service <<'EOF'
[Unit]
Description=Wozway rig backend
After=network-online.target
Wants=network-online.target

[Service]
WorkingDirectory=/srv/wozway-preview/server
EnvironmentFile=/etc/wozway-preview/backend.env
ExecStart=/usr/local/bin/bun index.ts
Restart=always
RestartSec=3
NoNewPrivileges=true
ProtectSystem=strict
ReadWritePaths=/srv/wozway-preview /srv/wozway-masters
PrivateTmp=true

[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload && systemctl enable --now wozway-preview-backend
systemctl is-active wozway-preview-backend                                          # active
curl -s -o /dev/null -w 'backend: %{http_code}\n' http://127.0.0.1:3003/health      # 200
```

## 8. Caddy: one host, ordered routing

```bash
cat > /etc/caddy/Caddyfile <<EOF
$HOST {
	# route: evaluate in this order, not by matcher specificity. LiveKit first, or the generic
	# WebSocket matcher below captures its signalling socket and hands it to the wrong server.
	route {
		@livekit path /rtc /rtc/* /twirp/*
		reverse_proxy @livekit 127.0.0.1:7880

		@ws {
			header Connection *Upgrade*
			header Upgrade websocket
		}
		reverse_proxy @ws 127.0.0.1:3003

		@backend path /api/* /health /status /hooks/livekit
		reverse_proxy @backend 127.0.0.1:3003

		@private path /recordings /recordings/* /hooks/* /live/* /*/whep /*/whip
		respond @private "Not Found" 404

		root * /srv/wozway-preview/server/dist
		try_files {path} /index.html
		file_server
	}
	# No access logging: the browser WS upgrade carries the rig key in its query.
}
EOF
caddy validate --config /etc/caddy/Caddyfile
systemctl restart caddy
sleep 8
curl -s -o /dev/null -w 'https: %{http_code}\n' https://$HOST/health                # 200
echo | openssl s_client -connect $HOST:443 -servername $HOST 2>/dev/null \
  | openssl x509 -noout -issuer -dates                                              # Let's Encrypt
```

**The `route` block is the fix that mattered.** The first Caddyfile used plain `handle` blocks and
Caddy sorted them by matcher specificity: the header-based WebSocket matcher won over the `/rtc`
path matcher, so LiveKit's signalling socket at `/rtc/v1` was proxied to the Bun backend and
closed at once. Control worked, the console loaded, and the viewer silently failed. `route` makes
the order explicit.

## 9. Point the phone at it — no VPN

In the WozWay app, stop the service and open **Rig setup**:

- **Server**: `wss://<IP>.sslip.io`
- **Rig key**: the contents of `/etc/wozway-preview/rig-key`
- **Camera serial**: the full X5 serial
- **Stream path**: `live/stream`

Start the service. Open `https://<IP>.sslip.io`, enter the same rig key under **Setup → Control**,
and the header should report the phone connected. If a fixed ADB port was pinned during bench
testing (`adb tcpip 5555`), revert it with `adb usb`; nothing in production depends on ADB.

Nothing in the app or backend requires a mesh VPN, a private IP range or a specific hostname.
`server/deploy.test.ts` asserts that no such literals ship.

## 10. Verify the media path, not the port

A wedged SFU answers HTTP 200 while accepting no media; this was observed three times on a bench
binary. The check that means something is a browser actually joining:

```bash
curl -fsS https://$HOST/health
curl -s -o /dev/null -w '%{http_code}\n' "https://$HOST/api/viewer-credentials?stream=live/stream"   # 401
curl -s -o /dev/null -w '%{http_code}\n' -H "Authorization: Bearer $(cat /etc/wozway-preview/rig-key)" \
  "https://$HOST/api/viewer-credentials?stream=live/stream"                                          # 200
```

Then in a browser: open the console, enter the rig key, and it joins the room on its own — **do not
also press Join view**, which would leave it again. Confirm `Viewer connected`. From DevTools, an
`RTCPeerConnection` should reach `iceConnectionState: connected` with a `udp`/`host` remote
candidate; on the reference run this took under 5 s with 22 ms RTT.

Then on the real devices: connect the camera, **Start session**, confirm SD recording, watch frames
arrive, hold **Talk**, send a TTS phrase, **End session**. Repeat on cellular. See the
[acceptance checkpoint](../migration/acceptance.md) for what has and has not been qualified.

## 11. Operate it

- **Upgrades**: end the session first; rsync as in §3; `bun install --frozen-lockfile && bun test
  && bun run build`; `systemctl restart wozway-preview-backend`. Containers are version-pinned and
  restarted separately.
- **Logs**: `journalctl -u wozway-preview-backend`, `podman logs wozway-livekit`. Console-side faults
  (reception and script errors) are at `GET /api/viewer-faults` with the rig key. The deployed
  remediation persists these as a bounded atomic ring; it does not recover the old memory-only history.
- **Restarts**: all three units are `restart always`/`Restart=always`, so a reboot brings the stack
  back. Caddy renews the certificate itself.
- **Do not** paste rig keys, Authorization headers or control WebSocket query strings into issues.
- **Delete**: `doctl compute droplet delete wozway-rig` and `doctl compute firewall delete <id>`.
  **Do not delete this host before exporting its private session logs, preview journal and archive metadata.**

## Deferred — not in this profile

- **Recording acceptance.** Egress is enabled; see the current amendment above. Successful recording/playback remains unverified. At the current live bitrate budget roughly 4 GB/hour, not 1 GB/hour.
- **TURN.** Needs a certificate for `turn.<domain>` mounted at `/etc/turn-certs`; sslip.io works
  for that too, but it was not needed for cellular and adds a moving part. Add it if a viewer on a
  restrictive network (corporate Wi-Fi, some hotel captive portals) cannot connect.
- **Master sync to the droplet.** 8K masters are ~56 GB/hour; this disk is 80 GB. Sync to a local
  archive with adequate capacity. The network rule is unmetered Wi-Fi; it does not require a local destination. Never promise retention without a capacity policy.
- **A real domain.** Cosmetic. Three edits, listed in §0.

## Camera-level update — 2026-09-21

The phone now runs **v63**, installed over the existing paired Tailscale ADB connection with
`adb install -r` after a graceful, idle service stop. Same signer verified; stopped preferences
and master journals remained byte-identical across installation and control-only restart.
The old uncertain master remains unchanged. No camera was connected or recording during cutover.

The matching backend/console and previously local preview-calibration/projection work are deployed.
New source-bound camera-level reports support automatic opposite starting views, independent pane
dragging and Reset views; confirmation is no longer required. The original optics qualification
limits remain. See [implementation and pending physical bench acceptance](../migration/auto-level-2026-09-21.md).

Rollback (server tree plus unchanged current environment):
`/srv/wozway-preview/deployments/auto-level-20260921T021929Z/rollback/`.
Frozen host install, typecheck, 199 host tests and production build passed before idle swap.
No container/Caddy restart, secret rotation, network change, SD command or capture start was made.
Phone v63/control reconnect and production normal/monitor console checks passed. The operator's
new live rotation recording is still required to qualify the complete physical path.

## Connection reliability update — 2026-09-21 (v64)

Current phone: **v64**, same signer, paired-ADB update through
`android_app/tools/update-phone.mjs`. The complete pre-maintenance preferences and master journal
match after installation and a real stop/reconnect check. This supersedes the v63 procedure that
preserved its stopped baseline but forgot to restore previously enabled connection intent.

Backend/console rollback:
`/srv/wozway-preview/deployments/reconnect-20260921T031655Z/rollback/`.
Host stage: 202 tests/typecheck/build passed; local 205 plus five installer-policy tests and
207 JVM/lint/APK checks. Verified actual camera identity/fresh IDLE, explicit Stop remains paused,
matching native/media release receipt, and the deployed Connect button restores Ready / SD idle.
No capture start, SD deletion, phone-network change, key rotation or container/Caddy restart.

Use [the full reliability report](../migration/connection-reliability-2026-09-21.md) for safeguards,
the SDK retry's evidence limits and the still-pending operator IMU recording test.

## Quick remote and shared-link console — 2026-09-21

The mobile quick remote, simplified camera controls and `?key=...` auto-connect links are now
**deployed** at the public origin. This was a static-frontend-only release: production-origin Vite
build, checksum-verified asset upload, then an atomic `dist/index.html` replacement. Old hashed
assets remain available for already-open tabs. Backend PID/start time stayed unchanged; no Caddy,
container or phone restart, camera command, session change or secret rotation occurred.

Release/source snapshot and rollback:
`/srv/wozway-preview/deployments/console-remote-20260921T045046Z/`.
`staged/` contains the new frontend source, package/lock snapshot and built assets;
`rollback/dist/index.html` restores the prior entry (its assets are retained). The live backend
source tree was deliberately not replaced; any later host build must include the updated frontend.

Validation: 222 local tests, typecheck and production build passed. All nine publicly served build
files matched local SHA-256 checksums. Real Chromium query-key links authenticated without manual
entry in both the default 390px remote and the 1440px full console; both reported Phone connected,
the full viewer joined, and no runtime exceptions, horizontal overflow or device commands occurred.
This verifies deployment/authentication, not a new physical recording or audio test.

Final phone follow-up is **v65**: the native adapter now waits for actual live USB handles to close
before releasing its SDK lease or permitting the startup retry. A v64→v65 update passed the new
service-instance receipt gate; a real v65 Disconnect/reconnect passed the native handle barrier
and returned fresh unowned IDLE health. Current JVM count: 211. Backend/console are unchanged
from the v64 deployment above. The IMU recording test is still the operator's next step.

## Operator quickstart — 2026-09-21

Shareable documentation is served statically at `/guide/quickstart.pdf`, `/guide/quickstart.md`
and `/guide/quickstart-source.zip`. The PDF embeds its illustrations/fonts; the ZIP includes the
Markdown and relative PNG assets. No rig key or live camera/location data is included.
Source files are under local `docs/quickstart*`; the published snapshot/checksums are retained in
`/srv/wozway-preview/deployments/quickstart-20260921T052313Z/staged/guide/`.
All public files matched source checksums. Backend/phone/camera state was untouched.
Preserve `dist/guide` across frontend replacements, or copy these documentation assets back after
a clean Vite build (which empties `dist`).

## Both-view auto-level navigation fix — 2026-09-23

The browser fix is **deployed**. Dragging/arrows and Swap no longer pause automatic camera level;
explicit manual mount edits still hold until Reset views. A late valid estimate preserves the
chosen per-pane look offsets. The camera's initial quiet-window requirement and source/freshness
checks are unchanged; this is not a fix for missing IMU data or camera capture/temperature faults.

This was a static-only release: four new hashed JavaScript assets, then atomic `dist/index.html`
replacement. Existing assets, `upload.html` and `dist/guide` were retained. Backend PID/start time,
master manifests, Egress journal and offline-preview catalog were unchanged. No backend, Caddy,
container or phone restart/update, camera command, session change or forced viewer reload occurred.
One existing viewer could continue using its old assets; reload the page to adopt the fix. There
were no phone media tracks or active Egress jobs. Stale phone state was **not** treated as verified
camera idle or SD finalization.

Release/source snapshot and rollback:
`/srv/wozway-preview/deployments/both-auto-level-20260923T034758Z/`.
`rollback/dist/index.html` restores the old entry atomically; its hashed assets remain available.
The authoritative frontend source/package/lock snapshot is under `staged/`. The live backend/source
tree was not replaced: a later host build must use this snapshot (including the previously deployed
offline-library UI), not blindly rebuild the older `server/frontend` directory.

Validation: rebuilding the previous frontend reproduced all 15 deployed files byte-for-byte before
applying only the renderer change. 293 local tests, typecheck and production-origin build passed;
26 renderer tests also passed on the host. All 15 new-build public files matched SHA-256 checksums;
health and authenticated library checks passed, both offline previews remained, and anonymous
private API requests returned 401. Public Chromium console/remote checks passed at 1440/390px;
the actual served minified renderer passed synthetic-video late-level, navigation, manual-override
and Reset checks. No real camera, recording or audible-acceptance claim is implied.

## Map attribution declutter — 2026-09-23

The OpenFreeMap / OpenMapTiles / OpenStreetMap credits remain available in MapLibre's attribution
control; they are **not removed**. The map now collapses the text after provider credits load,
showing a compact 24px attribution button by default. Clicking it reveals the full credit. This keeps
the map/data attribution available while removing its expanded text from the test console's default
view. Existing hashed assets were retained; only new console chunks and `dist/index.html` were
installed atomically. No service or phone was restarted.

Validation: 294 local tests, typecheck and build passed; the focused console suite also passed on
the host. Desktop 1440 and narrow 390 Chromium checks confirmed a 24×24 collapsed control, exact
OpenFreeMap/OpenMapTiles/OpenStreetMap credit on expansion, no horizontal overflow and no runtime
errors. Attribution labels, links and provider configuration were unchanged.
