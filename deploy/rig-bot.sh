#!/usr/bin/env bash
# Run a WizBot directly on the running rig server (next to LiveKit: 0 stage Wi-Fi, 0 hop to LiveKit).
#   deploy/rig-bot.sh decisions live --questions worn --speak
#   deploy/rig-bot.sh overlay_demo
#   RIG_HOST_IP=1.2.3.4 deploy/rig-bot.sh decisions live --questions factory --backend d3 --d3-url http://gpu:8000
#
# Syncs wizbots/ to /root/wizbots on the server, ensures uv + OpenCV system libs exist, reads WIZARD_SHARED_SECRET
# from the server's /etc/wozway-preview/boot.env, and (for Gemini) passes GEMINI_API_KEY via stdin only (never in
# argv or written to disk). Defaults --server to http://127.0.0.1:3003 unless you pass --server yourself.
set -euo pipefail
[ $# -ge 1 ] || { echo "Usage: $0 <bot-name-or-py> [args...]" >&2; exit 2; }
BOT="${1%.py}.py"; shift
cd "$(dirname "$0")/.."
[ -f "wizbots/$BOT" ] || { echo "No such bot: wizbots/$BOT" >&2; exit 2; }

NEED_GEMINI=0
if [ "$BOT" = "decisions.py" ] && ! printf '%s\n' "$@" | grep -q -E '^(d3|clairic)$'; then NEED_GEMINI=1; fi

if [ -z "${RIG_HOST_IP:-}" ]; then
  if [ "$NEED_GEMINI" = 1 ]; then
    echo "Touch ID: Linode token (find rig IP) + Gemini API key" >&2
  else
    echo "Touch ID: Linode token (find rig IP)" >&2
  fi
fi

# One Touch ID prompt for everything this invocation needs (Linode token if IP unknown; Gemini key if needed).
KC_ARGS=()
[ -z "${RIG_HOST_IP:-}" ] && KC_ARGS+=(--env LT="WozWay Linode API token@wozway")
[ "$NEED_GEMINI" = 1 ] && KC_ARGS+=(--env GK="WozWay Gemini API key@wozway")

run_with_secrets() {
  local IP="${RIG_HOST_IP:-}"
  if [ -z "$IP" ]; then
    IP=$(curl -fsS -H "Authorization: Bearer $LT" "https://api.linode.com/v4/linode/instances?page_size=100" | bun -e '
      const j = JSON.parse(await Bun.stdin.text());
      const rig = (j.data ?? []).find(i => (i.tags ?? []).includes("wozway") && i.status === "running");
      if (!rig || !rig.ipv4?.[0]) process.exit(1);
      console.log(rig.ipv4[0] + " " + rig.label + " " + rig.region);
    ') || { echo "No running WozWay rig server found. Start one at https://wozway.farlab.me/_rig/ first." >&2; exit 1; }
    echo "Rig server: $IP" >&2
    IP=${IP%% *}
  fi

  local KH="/tmp/wozway-rig-known-hosts"
  ssh-keygen -R "$IP" -f "$KH" >/dev/null 2>&1 || true
  local SSH=(ssh -o BatchMode=yes -o ConnectTimeout=10 -o StrictHostKeyChecking=accept-new -o UserKnownHostsFile="$KH" "root@$IP")

  # Sync wizbots/ cleanly (no caches or secrets).
  tar -C wizbots --exclude='__pycache__' --exclude='.venv' --exclude='*.pyc' --exclude='*.key' -cf - . \
    | "${SSH[@]}" 'mkdir -p /root/wizbots && tar -C /root/wizbots -xf -'

  # Ensure uv and OpenCV runtime libs are installed (idempotent).
  "${SSH[@]}" 'command -v uv >/dev/null || (curl -LsSf https://astral.sh/uv/install.sh | env UV_INSTALL_DIR=/usr/local/bin sh >/dev/null 2>&1)
    ldconfig -p | grep -q libGL.so.1 || DEBIAN_FRONTEND=noninteractive apt-get install -y -qq libgl1 libglib2.0-0t64 >/dev/null 2>&1 || DEBIAN_FRONTEND=noninteractive apt-get install -y -qq libgl1 libglib2.0-0 >/dev/null 2>&1'

  # Add --server http://127.0.0.1:3003 for live bots if not supplied by caller.
  local ARGS=("$@")
  local HAS_SERVER=0
  for a in "${ARGS[@]}"; do [ "$a" = "--server" ] && HAS_SERVER=1; done
  if [ "$HAS_SERVER" = 0 ] && { { [ "$BOT" != "decisions.py" ] && [ "$BOT" != "hands.py" ]; } || [ "${1:-}" = "live" ]; }; then
    ARGS+=(--server http://127.0.0.1:3003)
  fi

  local QUOTED=""
  for a in "${ARGS[@]}"; do QUOTED+=" $(printf '%q' "$a")"; done

  echo "Starting $BOT on $IP (Ctrl-C to stop)..." >&2
  # Pass GEMINI_API_KEY on line 1 of stdin only (never in argv or on disk), then hold stdin open so
  # Ctrl-C / SSH disconnect sends EOF and cleanly stops the remote bot (no orphan processes).
  { [ "$NEED_GEMINI" = 1 ] && printf '%s\n' "$GK" || printf '\n'; cat; } | "${SSH[@]}" \
    "set -euo pipefail
     IFS= read -r GEMINI_API_KEY || true
     [ -n \"\$GEMINI_API_KEY\" ] && export GEMINI_API_KEY
     set -a; . /etc/wozway-preview/boot.env; set +a
     export WIZARD_SHARED_SECRET=\"\$RIG_KEY\"
     cd /root/wizbots
     /usr/local/bin/uv run --no-project --script $(printf '%q' "$BOT")$QUOTED </dev/null &
     PID=\$!
     (cat >/dev/null 2>&1 || true; kill -INT \$PID 2>/dev/null || true) &
     WATCH=\$!
     trap 'kill -INT \$PID \$WATCH 2>/dev/null || true' EXIT INT TERM
     set +e; wait \$PID; STATUS=\$?; set -e
     kill \$WATCH 2>/dev/null || true
     exit \$STATUS"
}

export -f run_with_secrets
export BOT NEED_GEMINI RIG_HOST_IP
if [ "${#KC_ARGS[@]}" -gt 0 ]; then
  keychain-touchid exec --reason "launch WozWay WizBot on the rig server" "${KC_ARGS[@]}" -- bash -c 'run_with_secrets "$@"' _ "$@"
else
  run_with_secrets "$@"
fi
