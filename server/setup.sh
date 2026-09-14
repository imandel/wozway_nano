#!/usr/bin/env bash
set -euo pipefail

# Wizard server setup.
# Run once on a fresh Ubuntu 24.04 server from the server/ directory.
# Usage: sudo ./setup.sh [domain] [public_ip]

INSTALL_DIR=/opt/wizard
SERVICE_USER=wizard
SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)

# ---------------------------------------------------------------------------
# Must run as root
# ---------------------------------------------------------------------------

if [[ $EUID -ne 0 ]]; then
    echo "error: run as root (sudo ./setup.sh)" >&2
    exit 1
fi

# ---------------------------------------------------------------------------
# Arguments / prompts
# ---------------------------------------------------------------------------

DOMAIN=${1:-}
PUBLIC_IP=${2:-}

if [[ -z "$DOMAIN" ]]; then
    read -rp "Domain: " DOMAIN
fi

if [[ -z "$PUBLIC_IP" ]]; then
    DETECTED=$(curl -sf --max-time 5 https://api.ipify.org || true)
    read -rp "Public IP${DETECTED:+ [$DETECTED]}: " INPUT
    PUBLIC_IP=${INPUT:-$DETECTED}
fi

if [[ -z "$DOMAIN" || -z "$PUBLIC_IP" ]]; then
    echo "error: domain and public IP are required" >&2
    exit 1
fi

echo ""
echo "  domain:   $DOMAIN"
echo "  ip:       $PUBLIC_IP"
echo "  install:  $INSTALL_DIR"
echo ""
read -rp "Continue? [y/N] " CONFIRM
[[ "$CONFIRM" =~ ^[Yy]$ ]] || exit 0

# ---------------------------------------------------------------------------
# System packages
# ---------------------------------------------------------------------------

echo "--- system packages"
apt-get update -qq
apt-get install -y -qq \
    curl \
    unzip \
    zip \
    ffmpeg \
    ufw \
    gettext-base \
    rsync \
    debian-keyring \
    debian-archive-keyring \
    apt-transport-https

# ---------------------------------------------------------------------------
# Caddy
# ---------------------------------------------------------------------------

echo "--- caddy"
if ! command -v caddy &>/dev/null; then
    curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' \
        | gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
    curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' \
        | tee /etc/apt/sources.list.d/caddy-stable.list
    apt-get update -qq
    apt-get install -y -qq caddy
else
    echo "    already installed"
fi

systemctl disable --now caddy 2>/dev/null || true

# ---------------------------------------------------------------------------
# Bun
# ---------------------------------------------------------------------------

echo "--- bun"
if ! command -v bun &>/dev/null; then
    curl -fsSL https://bun.sh/install | bash
    cp "$HOME/.bun/bin/bun" /usr/local/bin/bun
    chmod +x /usr/local/bin/bun
else
    echo "    already installed"
fi

# ---------------------------------------------------------------------------
# MediaMTX
# ---------------------------------------------------------------------------

echo "--- mediamtx"
ARCH=$(uname -m)
case "$ARCH" in
    x86_64)  MTX_ARCH="amd64" ;;
    aarch64) MTX_ARCH="arm64" ;;
    armv7l)  MTX_ARCH="armv7" ;;
    *)
        echo "error: unsupported architecture: $ARCH" >&2
        exit 1
        ;;
esac

MTX_VERSION=$(curl -sf https://api.github.com/repos/bluenviron/mediamtx/releases/latest \
    | grep '"tag_name"' | cut -d'"' -f4)
echo "    version: $MTX_VERSION"
curl -sL "https://github.com/bluenviron/mediamtx/releases/download/${MTX_VERSION}/mediamtx_${MTX_VERSION}_linux_${MTX_ARCH}.tar.gz" \
    | tar -xz -C /usr/local/bin mediamtx
chmod +x /usr/local/bin/mediamtx

# ---------------------------------------------------------------------------
# Install directory and service user
# ---------------------------------------------------------------------------

echo "--- install directory"
if ! id "$SERVICE_USER" &>/dev/null; then
    useradd --system --no-create-home --shell /usr/sbin/nologin "$SERVICE_USER"
fi

mkdir -p "$INSTALL_DIR/recordings"

rsync -a \
    --exclude='.git' \
    --exclude='node_modules' \
    --exclude='dist' \
    --exclude='.env.production' \
    "$SCRIPT_DIR/" "$INSTALL_DIR/"

# ---------------------------------------------------------------------------
# Environment file
# ---------------------------------------------------------------------------

echo "--- environment"
ENV_FILE="$INSTALL_DIR/.env.production"

cp "$INSTALL_DIR/.env.example" "$ENV_FILE"
sed -i "s|^DOMAIN=.*|DOMAIN=${DOMAIN}|" "$ENV_FILE"
sed -i "s|^PUBLIC_IP=.*|PUBLIC_IP=${PUBLIC_IP}|" "$ENV_FILE"
sed -i "s|\${DOMAIN}|${DOMAIN}|g" "$ENV_FILE"

chown root:"$SERVICE_USER" "$ENV_FILE"
chmod 640 "$ENV_FILE"

# Load for use in subsequent steps
set -a; source "$ENV_FILE"; set +a

# Substitute env vars in mediamtx.yml (mediamtx does not do this itself)
envsubst '${PUBLIC_IP} ${WIZARD_SERVER_PORT} ${MEDIAMTX_RTMP_PORT} ${MEDIAMTX_RTSP_PORT}' \
    < "$INSTALL_DIR/mediamtx.yml" \
    > "$INSTALL_DIR/mediamtx.yml.tmp"
mv "$INSTALL_DIR/mediamtx.yml.tmp" "$INSTALL_DIR/mediamtx.yml"

# ---------------------------------------------------------------------------
# wizard-caddy service
# ---------------------------------------------------------------------------

echo "--- wizard-caddy"
# Runs as its own service - does not touch the existing caddy service.
# Stop your existing caddy before starting this.
cp "$INSTALL_DIR/wizard-caddy.service" /etc/systemd/system/wizard-caddy.service

# ---------------------------------------------------------------------------
# Frontend build
# ---------------------------------------------------------------------------

echo "--- frontend build"
cd "$INSTALL_DIR"
bun install --frozen-lockfile
bun run build

# ---------------------------------------------------------------------------
# Systemd services
# ---------------------------------------------------------------------------

echo "--- systemd services"
cp "$INSTALL_DIR/mediamtx.service" /etc/systemd/system/mediamtx.service
cp "$INSTALL_DIR/wizard-backend.service" /etc/systemd/system/wizard-backend.service

chown -R "$SERVICE_USER:$SERVICE_USER" "$INSTALL_DIR"
# env file readable by service user but not world
chown root:"$SERVICE_USER" "$ENV_FILE"
chmod 640 "$ENV_FILE"

systemctl daemon-reload
systemctl enable mediamtx wizard-backend wizard-caddy
systemctl restart mediamtx wizard-backend wizard-caddy

# ---------------------------------------------------------------------------
# Firewall
# ---------------------------------------------------------------------------

echo "--- firewall"
ufw allow 22/tcp   comment 'SSH'
ufw allow 80/tcp   comment 'HTTP'
ufw allow 443/tcp  comment 'HTTPS'
ufw allow 3001/tcp comment 'RTMP'
ufw allow 8554/tcp comment 'RTSP'
ufw allow 8554/udp comment 'RTSP UDP'
ufw allow 8889/tcp comment 'WebRTC signaling'
ufw allow 4989/udp comment 'WebRTC media'
ufw allow 8890/udp comment 'SRT'
ufw --force enable

# ---------------------------------------------------------------------------
# Done
# ---------------------------------------------------------------------------

echo ""
echo "Done."
echo ""
echo "  https://${DOMAIN}"
echo ""
echo "  status:  systemctl status mediamtx wizard-backend wizard-caddy"
echo "  logs:    journalctl -u wizard-backend -f"
echo ""
echo "Ensure ${DOMAIN} points to ${PUBLIC_IP} before Caddy can issue a certificate."
