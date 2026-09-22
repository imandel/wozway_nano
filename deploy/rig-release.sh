#!/usr/bin/env bash
# Package the rig server for disposable servers and upload it as the current release.
#   deploy/rig-release.sh [public-origin]        (default https://wozway.farlab.me)
# New servers download `server-current.tar.gz` from the private `wozway-releases` R2 bucket through the
# Cloudflare front at first boot and run deploy/rig-boot.sh from it. Running servers are not changed:
# the next server started gets this release. Contains code only — no secrets, recordings or env files.
set -euo pipefail
ORIGIN=${1:-https://wozway.farlab.me}
cd "$(dirname "$0")/.."
STAMP=$(date -u +%Y%m%dT%H%M%SZ)
WORK=$(mktemp -d); trap 'rm -rf "$WORK"' EXIT

# Explicit: a developer server/.env.local would otherwise bake a local control URL into the console.
(cd server && bun install --frozen-lockfile >/dev/null && VITE_SENSOR_SERVER_URL="${ORIGIN/https:/wss:}" bun run build >/dev/null)
grep -q "${ORIGIN/https:/wss:}" server/dist/assets/*.js || { echo "Built console does not contain ${ORIGIN/https:/wss:}" >&2; exit 1; }

mkdir -p "$WORK/server"
rsync -a --exclude node_modules --exclude '.env*' --exclude '*.test.ts' --exclude '*.test.js' --exclude frontend-tests \
  --exclude recordings --exclude previews --exclude releases --exclude .wrangler server/ "$WORK/server/"
mkdir -p "$WORK/server/dist/guide" "$WORK/server/deploy"
cp -R docs/quickstart.md docs/quickstart.pdf docs/quickstart-source.zip docs/quickstart-assets "$WORK/server/dist/guide/"
cp deploy/rig-boot.sh "$WORK/server/deploy/rig-boot.sh"
# The real secret values must not appear anywhere in the bundle. They come from the Keychain through
# keychain-touchid (one Touch ID prompt) and exist only inside this check's subprocess.
keychain-touchid exec --reason "check the release bundle contains no WozWay secret" \
  --env S1="WozWay rig key@wozway?" --env S2="WozWay R2 archive token@wozway?" --env S3="WozWay Cloudflare DNS token@wozway?" \
  --env S4="WozWay Linode API token@wozway?" --env S5="WozWay origin key@wozway?" \
  -- bash -c 'for v in S1 S2 S3 S4 S5; do [ -n "${!v:-}" ] || continue
       if grep -rIlF --exclude-dir=node_modules -- "${!v}" "$1" >/dev/null; then echo "Refusing: a Keychain secret ($v) appears in the bundle" >&2; exit 1; fi; done' _ "$WORK/server"
printf '{"release":"%s","origin":"%s"}\n' "$STAMP" "$ORIGIN" > "$WORK/server/release.json"
tar -C "$WORK/server" -czf "$WORK/server-$STAMP.tar.gz" .
SHA=$(shasum -a 256 "$WORK/server-$STAMP.tar.gz" | cut -d' ' -f1)
SIZE=$(wc -c < "$WORK/server-$STAMP.tar.gz" | tr -d ' ')

cd server/rig-front
export CLOUDFLARE_ACCOUNT_ID=$(grep -o '"account_id": *"[0-9a-f]*"' wrangler.jsonc | grep -o '[0-9a-f]\{32\}')
for name in "server-$STAMP.tar.gz" server-current.tar.gz; do
  bunx wrangler@latest r2 object put "wozway-releases/$name" --file "$WORK/server-$STAMP.tar.gz" --content-type application/gzip --remote >/dev/null 2>&1 \
    || { echo "Upload of $name failed" >&2; exit 1; }
done
echo "release $STAMP  $SIZE bytes  sha256 $SHA  → wozway-releases/server-current.tar.gz"
