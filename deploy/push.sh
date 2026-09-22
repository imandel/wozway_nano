#!/usr/bin/env bash
# Reproducible deploy: build here, mirror an explicit file set, verify what landed.
# Never touches recordings, previews, journals, the environment file or the camera.
set -euo pipefail

HOST="${WOZWAY_HOST:-root@174.138.77.90}"
ORIGIN="${WOZWAY_PUBLIC_ORIGIN:-https://174.138.77.90.sslip.io}"
REMOTE="/srv/wozway-preview/server"
DRY=""
[ "${1:-}" = "--dry-run" ] && DRY="--dry-run"
cd "$(dirname "$0")/.."

say() { printf '\n\033[1m%s\033[0m\n' "$*"; }

say "Checking the rig is idle"
STATE=$(ssh "$HOST" 'cd '"$REMOTE"'; set -a; . /etc/wozway-preview/backend.env; set +a; bun tools/rig-status.ts 2>/dev/null | head -1')
echo "$STATE" | head -c 200; echo
if echo "$STATE" | grep -q '"capture":"RECORDING"'; then
    echo "Refusing to deploy while the camera is recording. End the session first." >&2
    exit 1
fi

say "Building the console for $ORIGIN"
(cd server && VITE_SENSOR_SERVER_URL="${ORIGIN/https:/wss:}" bun run build >/dev/null)

say "Mirroring source"
# Explicit include list: everything the backend imports, plus operator tools and the built console.
rsync -a --itemize-changes $DRY \
    --include='*/' \
    --include='*.ts' --include='*.js' --include='*.jsonc' --include='*.json' --include='*.lock' \
    --exclude='node_modules/***' --exclude='dist/***' --exclude='frontend/***' --exclude='.env*' \
    --exclude='*.test.ts' --exclude='*.test.js' \
    server/ "$HOST:$REMOTE/"
rsync -a --delete --itemize-changes $DRY server/dist/ "$HOST:$REMOTE/dist/" --exclude='guide/***'

say "Mirroring docs and bots"
rsync -a --itemize-changes $DRY docs/ "$HOST:/srv/wozway-preview/docs/"
rsync -a --itemize-changes $DRY wizbots/ "$HOST:/srv/wozway-preview/wizbots/" --exclude='__pycache__/***'

[ -n "$DRY" ] && { say "Dry run complete; nothing changed."; exit 0; }

say "Installing dependencies and restarting the backend"
ssh "$HOST" "cd $REMOTE && bun install --frozen-lockfile >/dev/null 2>&1 || bun install >/dev/null; systemctl restart wozway-preview-backend; sleep 4; systemctl is-active wozway-preview-backend"

say "Verifying deployed files match this checkout"
LOCAL=$(cd server && find . -name '*.ts' -not -path './node_modules/*' -not -path './dist/*' -not -path './frontend/*' -not -name '*.test.ts' | sort | xargs shasum -a 256 | shasum -a 256 | cut -d' ' -f1)
REMOTE_SUM=$(ssh "$HOST" "cd $REMOTE && find . -name '*.ts' -not -path './node_modules/*' -not -path './dist/*' -not -path './frontend/*' -not -name '*.test.ts' | sort | xargs sha256sum | sed 's/  /  /' | awk '{print \$1\"  \"\$2}' | sha256sum | cut -d' ' -f1")
if [ "$LOCAL" = "$REMOTE_SUM" ]; then echo "source matches"; else echo "SOURCE DIFFERS — inspect before trusting this deploy" >&2; fi

say "Health"
curl -fsS -o /dev/null -w 'console %{http_code}\n' "$ORIGIN/"
ssh "$HOST" 'systemctl is-active wozway-preview-backend caddy; podman ps --format "{{.Names}} {{.Status}}"'
