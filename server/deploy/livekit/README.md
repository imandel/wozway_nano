# Opt-in LiveKit preview deployment — NOT applied

Step-by-step droplet instructions live in [docs/deploy/droplet.md](../../../docs/deploy/droplet.md).
This file holds the pins, limits, acceptance gates and rollback policy behind those steps.

These are reviewable templates, **not a replacement for production**. No template enables itself,
provisions a host, changes DNS/firewalls, erases recordings, or updates the phone. Existing SD ownership/ingest stays unchanged.

## Pins and resources

- LiveKit server `v1.13.7`, official Egress `v1.14.1`, Redis `7.4.6-alpine`.
- Backend SDK `livekit-server-sdk` **2.19.0**; Bun **1.3.13** reference; Caddy **2.10.2** reference.
- Egress ARM64 image digest observed by parent: `sha256:3e8eb5b393249840b7e5a2d40d3874948759b25f0558aa4b99a04aba2ccc891d`.
  Do not use that architecture-specific digest for an AMD64 droplet. Resolve and record the matching
  platform digest before deployment; tags in the template are version-pinned, not digest-locked.
- Normal case: one rig, one track-composite preview job, one viewer. **No host upgrade is required
  by these templates.** Test the existing 2 CPU / 2 GiB host with explicit approval before deciding
  whether more resources are needed. The short isolated MP4 gate measured ~0.235 CPU average /
  0.35 peak and ~315 MB for Egress alone; this excludes Bun/SFU/Redis/OS and is not an endurance bound.
  Compose sample ceilings are SFU 2 CPU/1 GiB, Egress 2 CPU/3 GiB, Redis 0.5 CPU/384 MiB; Bun unit
  1 CPU/1 GiB. They are neither reservations nor minimum host sizing. Review/reduce memory ceilings
  and Egress `cpu_cost` admission against the actual host/cgroup, leave OS headroom, and measure
  competing workload/quality under load. Keep dedicated preview and separate master storage.
  Do not purchase/resize a host or change its limits without user approval.
- Egress file limits: 6 hours / 12 GB. Reaching a limit is surfaced as failure, **never SD stop**.
  Backend admission refuses below 1 GiB free, but this does not reserve disk against concurrent
  writers. Use a filesystem quota/dedicated volume and monitoring. No automatic media deletion.
- Bounded backend journal: 512 publication attempts, 64 room bindings, 1024 webhook IDs, 32 queued
  operations. Capacity exhaustion refuses new previews visibly. See archive/retention below.

## Preparation (explicit operator action only)

1. Inventory running services, ports, storage, CPU/memory and backups. Retain the existing deployment
   and rollback configs. This stack uses a separate Compose project and backend unit/port 3003;
   SFU/TURN ports can still conflict with another LiveKit instance. Never stop it automatically.
2. Copy `*.example.*` to a private config directory (outside repository), replace **every**
   `REPLACE_*` value manually, restrict secrets to appropriate service users, and set Compose
   `WOZ_PRIVATE_CONFIG`, `WOZ_REDIS_DATA`, `WOZ_PREVIEW_DATA`, `WOZ_TURN_CERTS` in a private env file.
   YAML templates do **not** interpolate the secret placeholders. Redis and API credentials must
   match across services; rig key is a different strong random value. Do not print rendered configs
   or include Authorization/cookies/control WS queries in logs or diagnostics.
3. Provision a backend user and storage. `PREVIEW_RECORDINGS_PATH` must name exactly the host
   directory mounted as `/out` in Egress; `EGRESS_OUTPUT_PATH=/out`. Egress writes
   `/out/files/preview-<uuid>.mp4`; Bun reads the same `files/` path. Set UID/GID or narrowly scoped
   ACLs so Egress can traverse the volume/write `files/` and Bun can read its files. Keep
   `journal.json` writable only by the single Bun backend. **Do not chmod all recordings 777.**
   Parent directories created by Bun are private by default; prepare shared directories before
   launching. Test an output file under the actual container UID before live capture.
4. Backend: build reviewed code, `bun install --frozen-lockfile`, `bun run typecheck`, `bun test`,
   `bun run build`. Review the alternative systemd unit before installing it. Keep
   `WIZARD_SERVER_HOST=127.0.0.1`; `LIVEKIT_URL=wss://media.<domain>` is client-reachable, while
   `LIVEKIT_API_URL=http://127.0.0.1:7880` is backend-only RPC. Set the exact dashboard HTTPS origin
   in `WIZARD_PUBLIC_ORIGIN`. Use one backend writer; journal locking is not multi-process.
5. Review private rendered service configs and validate Compose without logging secret values.
   Start only after explicit approval:
   `docker compose --env-file /private/stack.env -f compose.yaml --profile migration up -d`.
   Do not run this command against an existing production project by accident. Host networking
   is Linux-specific; macOS Podman requires explicit VM networking, mounts and advertised IPs.
6. Validate the reviewed Caddy candidate before an explicitly approved reload. Integrate its
   virtual hosts, not an automatic whole-file overwrite. Public `/recordings`, WHIP/WHEP/HLS and
   removed hook paths are denied. Playback goes only through authenticated Bun routes.

## TLS, TURN, firewall

Provide DNS and TCP 80/443 for Caddy certificates on `rig.<domain>` and `media.<domain>`.
LiveKit signaling/RPC 7880, Bun 3003 and Redis 16379 stay loopback-only. Allow media TCP 7881,
UDP 50000–50100, TURN UDP 3478 and **TURN TLS TCP 5349**. TURN needs a separately maintained valid
certificate/full chain for `turn.<domain>` in the private mounted certificate directory; arrange
renewal and approved reloads. The example is **not TURN on 443**: networks that allow only TLS 443
may require a dedicated public IP/443 TURN listener or reviewed TLS multiplexing. Do not claim
universal cellular/firewall support from this template. Verify actual configured public IP/IPv6,
ICE candidates and cellular relay connectivity; do not advertise private/VM IPs to phones.

## Required acceptance before cutover

1. Official signed `POST /hooks/livekit` delivery and backend reconciliation reach the same room
   name as the credential `stream` parameter; phone identity is exactly `phone`.
2. No viewers: publishing starts one Egress automatically from verified CAMERA H264 and MICROPHONE
   Opus publications. Device metadata alone must not start a job. MP4 probes as **1280×640** for
   that publisher (2:1), H264 Baseline + AAC, both lenses visible and phone/BT microphone audible.
   SD master is independently verified; its own camera AAC is a different audio source.
3. Test control disconnect, same-track reconnect, new track SIDs, backend restart during active
   Egress, explicit End/finalization, duplicate webhooks and failed Egress. Verify no duplicate
   starts/no SD stop, truthful failure status and exact log/master links. Unknown start outcomes
   require reconciliation; never blindly resubmit a start request.
4. Browser native range playback through the read cookie, raw/projected/swap views, original/master
   download/checksum, sensor-log/metadata export. Unauthenticated requests, wrong origin, cookie
   mutations, traversal/symlink and old raw static URLs must fail. Verify external HTTP is TLS.
5. Check CPU/RAM/disk growth, file limits, background/locked-phone behavior, both directions of
   audible audio and real cellular/TURN. Local mocked tests are not these acceptance gates.

## Retention, failure recovery and rollback

- Journal writes use exclusive temp files, fsync, rename and directory fsync. A corrupt journal
  fails backend startup rather than risking duplicate captures. Back it up with the preview volume.
- Start RPC timeout can mean the job exists. The durable `uncertain` intent is adopted from the
  official ListEgress request using exact generated output path, room and track IDs. If no match
  remains available, it stays uncertain for operator review; do not delete the intent and retry.
- Lost/replaced tracks can yield separate preview files under the same SD master. Control WS loss
  and backend termination do not stop Egress. Explicit stream stop records a durable suppression
  and retries unconfirmed stops during reconciliation. Track replacement finalizes the obsolete
  preview only, never the master. Failures and limits never fabricate complete output.
- No automated journal rotation or original cleanup is shipped. Before 512 attempts, explicitly
  stop the stream, verify all Egress jobs terminal, back up the complete preview directory/journal,
  then provision a new `PREVIEW_RECORDINGS_PATH`/matching mount and restart the backend. Retain the
  archive for offline access; the library indexes only the configured current roots. This deliberate
  bounded policy is not a retention scheduler and does not delete any SD/server originals.
- Stop the opt-in stack only after recording finalization (an Egress crash can leave partial MP4).
  Restore the retained approved proxy/backend configuration if needed. Do not point a second Bun
  writer at the same preview journal. Do not use `compose down -v`, prune volumes or clear Redis as
  rollback. Preserve masters and preview artifacts for inspection.

**Availability (2026-09-16):** local code/SDK request shape/durable lifecycle/auth/range tests pass.
The parent also reports a real isolated **19-second SD-backed phone session**: dashboard received
145 fresh 1280×640 frames plus an audio track; Egress v1.14.1 track-composite completed a ~5.7-MB MP4,
and explicit End finalized the owned SD master. Parent's ffprobe reports H264 Constrained Baseline
1280×640 + AAC 48kHz, 346 frames / 11.77 seconds; full ffmpeg decode exited 0. **The mandated
Chromium build cannot play that HTML MP4** (`canPlayType` empty / unsupported streams), despite live
WebRTC H264 working. A later explicit compatibility-copy gate converted this actual preview to
VP8/Opus WebM: full decoding and real browser playback/seek/GPU projection with associated telemetry
passed, and the original MP4 checksum remained unchanged. Audible checks, endurance,
restart/reconnect fault gates and deployment acceptance remain open. These Linux templates are not deployed.
See the [current acceptance checkpoint](../../../docs/migration/acceptance.md).

A requested VP8/Opus WebM composite alternative is **blocked by the pinned official stack**:
SDK 2.19.0 has no `EncodedFileType.WEBM` (only default/MP4/OGG/MP3), and Egress v1.14.1's composite
encoding configuration does not handle VP8; its encoder builder has no VP8 encoder path. The
protocol's `VideoCodec.VP8` enum and service's WebM/direct-track utilities do not establish composite
encoding support. Neither a fabricated numeric file type nor a `.webm` filename would fix this.
No `PREVIEW_FORMAT` configuration is shipped; existing MP4 capture remains intact. MP4-capable
browsers need no conversion. The library now offers an **explicit on-demand** ffmpeg VP8/Opus
compatibility copy for the demonstrated unsupported browser, with bounded queue/resources and
validated atomic output; see [limits and API](../../README.md). It never changes or deletes the
original, adds no phone upload, and introduces no custom codec or Egress service fork.

Source evidence: [SDK protocol enum](https://github.com/livekit/protocol/blob/main/protobufs/livekit_egress.proto),
[Egress v1.14.1 encoding options](https://github.com/livekit/egress/blob/v1.14.1/pkg/config/encoding.go),
[encoder builder](https://github.com/livekit/egress/blob/v1.14.1/pkg/pipeline/builder/video.go),
[file types](https://github.com/livekit/egress/blob/v1.14.1/pkg/config/output_file.go).

Local macOS Podman notes from that gate (not a public-host configuration): Egress UID 1001/GID 0
needed keep-id mapping; the Mac SFU needed `rtc.advertise_internal_ip=true` alongside its Tailnet
node IP to reach the local receiver/VM. Do not copy private addresses or that ICE workaround blindly
to a public host. Observed short-run Egress usage was about 0.235 CPU average / 0.35 peak and 315 MB;
this is a sample, not a resource guarantee. Full private artifacts and further checks belong to the
parent's acceptance record.
