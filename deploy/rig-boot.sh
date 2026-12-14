#!/usr/bin/env bash
# First-boot setup of a disposable WozWay rig server (Ubuntu 24.04), run as root by cloud-init from
# the user data the Cloudflare front (server/rig-front/worker.js) composes. The release bundle this
# script ships in is already unpacked at /srv/wozway-preview/server. Inputs, in /etc/wozway-preview/boot.env:
#   RIG_HOST, PUBLIC_ORIGIN, RIG_KEY, ARCHIVE_URL, ARCHIVE_TOKEN
# and /etc/caddy/origin.pem + origin.key (Cloudflare origin certificate for RIG_HOST).
#
# LiveKit and Redis secrets are generated here, per server: nothing else needs them. Logs and records
# are restored from R2 before the backend may start; nothing is copied from any earlier server.
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive
# cloud-init runs this without HOME; gpg (Caddy repository key) fails without one.
export HOME=${HOME:-/root}
set -a; . /etc/wozway-preview/boot.env; set +a
step() { printf '\n[%s] %s\n' "$(date -u +%H:%M:%S)" "$*"; }

step "packages"
apt-get update -qq
# Ubuntu's own Caddy (2.6, universe): no third-party repository or signing key to break at first boot.
apt-get install -y -qq podman caddy ca-certificates curl unzip >/dev/null
systemctl stop caddy || true
if ! command -v bun >/dev/null; then curl -fsSL https://bun.sh/install | bash >/dev/null 2>&1; install -m 0755 /root/.bun/bin/bun /usr/local/bin/bun; fi
printf 'PasswordAuthentication no\nKbdInteractiveAuthentication no\nPermitRootLogin prohibit-password\n' > /etc/ssh/sshd_config.d/00-wozway.conf
systemctl reload ssh || true

step "container images (parallel with the rest)"
( for image in docker.io/library/redis:7.4.6-alpine docker.io/livekit/livekit-server:v1.13.7 docker.io/livekit/egress:v1.14.1; do
    podman image exists "$image" || podman pull -q "$image" >/dev/null; done ) &
PULL=$!

step "directories and code"
mkdir -p /srv/wozway-preview/{recordings,previews/files,releases} /srv/wozway-masters /var/lib/wozway
# The first-boot user data runs with umask 077 and unpacks the release with the Mac's owner: Caddy
# (user caddy) must be able to reach and read the console files, or every page is 403.
chmod 755 /srv/wozway-preview /srv/wozway-preview/server
chown -R root:root /srv/wozway-preview/server
chmod -R a+rX /srv/wozway-preview/server/dist
chmod 750 /etc/wozway-preview; chmod 755 /srv/wozway-preview/previews
chown 1001:0 /srv/wozway-preview/previews/files; chmod 2750 /srv/wozway-preview/previews/files   # Egress runs as UID 1001
(cd /srv/wozway-preview/server && (bun install --frozen-lockfile >/dev/null 2>&1 || bun install >/dev/null))

step "configuration"
LK=$(openssl rand -hex 32); RP=$(openssl rand -hex 24)
umask 077
cat > /etc/wozway-preview/livekit.yaml <<EOF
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
webhook:
  api_key: wozway
  urls:
    - http://127.0.0.1:3003/hooks/livekit
room:
  empty_timeout: 300
  # RTP playout-delay extension min=max=0: subscribers decode each frame as soon as it is complete instead of
  # holding it ~70-200 ms in WebRTC's adaptive jitter buffer (inflated by PLI keyframes, 7x a P-frame). Analyzers
  # (Python SDK) want the freshest frame. The browser console declines the extension (frontend
  # playout-delay.js) to keep smooth playback. Any max > 0 becomes a fixed min=max delay (LiveKit raises min to
  # 10 x RTP jitter, capped at max).
  playout_delay:
    enabled: true
    min: 0
    max: 0
  enabled_codecs:
    - mime: video/h264
      fmtp_line: level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42001f
    - mime: audio/opus
EOF
cat > /etc/wozway-preview/backend.env <<EOF
WIZARD_SERVER_HOST=127.0.0.1
WIZARD_SERVER_PORT=3003
WIZARD_SHARED_SECRET=$RIG_KEY
WIZARD_PUBLIC_ORIGIN=$PUBLIC_ORIGIN
LIVEKIT_URL=${PUBLIC_ORIGIN/https:/wss:}
LIVEKIT_API_URL=http://127.0.0.1:7880
LIVEKIT_API_KEY=wozway
LIVEKIT_API_SECRET=$LK
LIVEKIT_EGRESS_ENABLED=1
RECORDINGS_PATH=/srv/wozway-preview/recordings
MASTER_RECORDINGS_PATH=/srv/wozway-masters
PREVIEW_RECORDINGS_PATH=/srv/wozway-preview/previews
EGRESS_OUTPUT_PATH=/out
DEVICE_RELEASES_PATH=/srv/wozway-preview/releases
R2_ARCHIVE_URL=$ARCHIVE_URL
R2_ARCHIVE_TOKEN=$ARCHIVE_TOKEN
R2_ARCHIVE_STATE=/srv/wozway-preview/recordings/r2-state
EOF
# Egress runs as UID 1001 and must read its config: 0644 on this single-purpose host.
umask 022
cat > /var/lib/wozway/egress.yaml <<EOF
api_key: wozway
api_secret: $LK
ws_url: ws://127.0.0.1:7880
redis:
  address: 127.0.0.1:16379
  password: $RP
logging:
  level: info
disallow_local_storage: false
session_limits:
  file_output_max_duration: 6h
  file_output_max_size: 12000000000
cpu_cost:
  track_composite_cpu_cost: 1
  max_cpu_utilization: 0.8
  max_memory: 2.5
  memory_cost: 0.5
  memory_source: cgroup
EOF
umask 077
# /etc/caddy was created root-only (umask 077) by the first-boot script before Caddy existed.
chmod 755 /etc/caddy
chown root:caddy /etc/caddy/origin.pem /etc/caddy/origin.key
chmod 644 /etc/caddy/origin.pem; chmod 640 /etc/caddy/origin.key
cat > /etc/caddy/Caddyfile <<EOF
$RIG_HOST {
	# Cloudflare origin certificate: only Cloudflare (the front) connects here; no ACME at boot.
	tls /etc/caddy/origin.pem /etc/caddy/origin.key
	# route: evaluate in order. LiveKit first, or the WebSocket matcher captures its signalling socket.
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
chmod 644 /etc/caddy/Caddyfile
caddy validate --config /etc/caddy/Caddyfile >/dev/null

# Restore before the backend: a backend started on an empty disk would back up empty records as the
# newest versions. Exit 2 (conflict/incomplete archive) is reported but does not block.
cat > /etc/systemd/system/wozway-restore.service <<'EOF'
[Unit]
Description=Restore WozWay logs and records from R2 before the backend starts
After=network-online.target
Wants=network-online.target
Before=wozway-preview-backend.service

[Service]
Type=oneshot
RemainAfterExit=yes
WorkingDirectory=/srv/wozway-preview/server
EnvironmentFile=/etc/wozway-preview/backend.env
# Restore state JSONs, recording receipts and diagnostics only (~2 s); historical session logs stay in R2.
ExecStart=/usr/local/bin/bun tools/r2-restore.ts --boot
SuccessExitStatus=2
Restart=on-failure
RestartSec=15

[Install]
WantedBy=multi-user.target
EOF
cat > /etc/systemd/system/wozway-preview-backend.service <<'EOF'
[Unit]
Description=Wozway rig backend
After=network-online.target wozway-restore.service
Wants=network-online.target
Requires=wozway-restore.service

[Service]
WorkingDirectory=/srv/wozway-preview/server
EnvironmentFile=/etc/wozway-preview/backend.env
ExecStart=/usr/local/bin/bun index.ts
Restart=always
RestartSec=3
TimeoutStopSec=30
NoNewPrivileges=true
ProtectSystem=strict
ReadWritePaths=/srv/wozway-preview /srv/wozway-masters
PrivateTmp=true

[Install]
WantedBy=multi-user.target
EOF

step "waiting for container images"
wait $PULL
step "containers"
podman rm -f wozway-redis wozway-livekit wozway-egress >/dev/null 2>&1 || true
podman run -d --name wozway-redis --network host --restart always docker.io/library/redis:7.4.6-alpine \
  redis-server --port 16379 --bind 127.0.0.1 --requirepass "$RP" --appendonly no --save "" >/dev/null
podman run -d --name wozway-livekit --network host --restart always -e LIVEKIT_CONFIG="$(cat /etc/wozway-preview/livekit.yaml)" \
  docker.io/livekit/livekit-server:v1.13.7 >/dev/null
podman run -d --name wozway-egress --network host --restart always --cpus 4 --memory 4g --shm-size 512m \
  -e EGRESS_CONFIG_FILE=/etc/egress.yaml -v /var/lib/wozway/egress.yaml:/etc/egress.yaml:ro \
  -v /srv/wozway-preview/previews:/out docker.io/livekit/egress:v1.14.1 >/dev/null
systemctl enable podman-restart.service >/dev/null 2>&1 || true
unset LK RP

step "services"
systemctl daemon-reload
systemctl enable wozway-restore.service wozway-preview-backend.service >/dev/null 2>&1
systemctl restart caddy
systemctl start wozway-restore.service
systemctl start wozway-preview-backend.service
# Ready means the console page itself is served, not only the backend.
sudo -u caddy test -r /srv/wozway-preview/server/dist/index.html || { step "Caddy cannot read the console files"; exit 1; }
for i in $(seq 1 30); do curl -fsS -o /dev/null http://127.0.0.1:3003/health && { step "ready"; exit 0; }; sleep 2; done
step "backend did not become healthy"; exit 1
