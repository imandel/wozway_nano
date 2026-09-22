# Vehicle streaming link test

One question only: **will a session in the vehicle hold up on this network?** The tool measures the live view a wizard actually sees. It joins the view and reads WebRTC statistics; it never starts, stops, or reconfigures a recording, and it uploads nothing.

## What "good" means here

The phone publishes video at a **4 Mbps** target (`server/egress.ts`). A path that cannot carry that sustained will degrade resolution, freeze, or drop the view, whatever a speed test claims.

| Check | Concern below |
|---|---|
| Median received video | 2.5 Mbps |
| Worst 5% of seconds | 1.0 Mbps |
| Packet loss | 2% |
| p95 round trip | 300 ms |
| Freezes | 2 per minute |
| Longest gap with no video | 3 s |

These are working thresholds for judging one run, not certified limits.

## Running it

Chromium must already be listening on `:9222` (`bun /Users/ilanmandel/.pi/agent/extensions/browser-chromium/start-chromium.js`). Start the vehicle session on the rig first; the tool refuses to run when Join view is unavailable.

```bash
bun server/tools/link-check.mjs --label hotspot --minutes 8
bun server/tools/link-check.mjs --label phone-cellular --minutes 8
bun server/tools/link-check.mjs --label rig-wifi --minutes 8      # baseline
bun server/tools/link-check.mjs --compare
```

The rig key comes from `WOZWAY_RIG_KEY` or, failing that, over SSH from the rig; it is never printed or written to the run files. Runs land in `~/.local/share/wozway-tests/link/`.

Each run prints per-second bitrate, resolution, frame rate and round trip while it measures, then a summary with the concerns it found.

## Reading the result

**Flat ceiling, low variance, low loss** looks like a policy cap: a plan or tethering limit rather than a busy cell. **Ragged bitrate with loss and rising round trip** looks like congestion or weak signal. The tool says which pattern it sees and states plainly that neither is proof on its own.

Three confounds to respect. **Loss and round trip describe the observer's own leg** (server to the measuring laptop), never the phone's uplink; only throughput and frame delivery are bounded by the phone. Frame rate is read from decode deltas because a backgrounded tab reports zero frames per second while bytes keep arriving, and the tool brings its page to the front for the same reason. The measurement is **subscriber-side**: it includes the laptop's own downlink, so keep the observing laptop off the path under test when you can, and note it in the run when you cannot. And **signal bars, RSRP, or link rate never establish capacity** — only the measured throughput here does.

## Measured 2026-09-21, rig stationary, one 4-minute run each

| path | median | p05 | p95 | stalled |
|---|---|---|---|---|
| rig-wifi | 11.68 Mbps | 2.26 Mbps | 13.40 Mbps | 0.0 s |
| hotspot | 12.08 Mbps | 3.89 Mbps | 13.57 Mbps | 0.0 s |
| phone-cellular | 0.61 Mbps | 0.17 Mbps | 1.11 Mbps | 1.0 s |

Same phone, camera and session within twenty minutes: the hotspot matches Wi-Fi and the phone's own cellular plan carries roughly a twentieth of it, below the level a viewer needs. SD capture continued normally on every path, so this is a live-view result, not a recording result. Whether the phone plan is capped, deprioritized or simply short of uplink here is not established by these runs; a second cellular run at another time and place would tell you whether it is the plan or the cell.

If a session failed once on a path, one clean run does not clear it. Compare paths, then re-run the suspect path at the hour the failure happened.

## Diagnostics without ADB

ADB over Tailscale keeps working off Wi-Fi only if the phone's wireless-debugging listener survives the network change, which is not guaranteed and its port changes. Do not plan around it. The rig's own control channel already carries what the test needs: camera health, capture state, publication state and errors are visible with

```bash
ssh root@174.138.77.90 'cd /srv/wozway-preview/server; set -a; . /etc/wozway-preview/backend.env; set +a; bun tools/rig-status.ts'
```

and the phone keeps its own diagnostic ring for later collection over USB.
