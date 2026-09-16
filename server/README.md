# Server

```bash
bun install --frozen-lockfile
bun run build
bun run index.ts
```

`WIZARD_SERVER_PORT` defaults to `3002`, `WIZARD_SERVER_HOST` to `0.0.0.0`, and `RECORDINGS_PATH` to `./recordings`. Set the strong per-rig `WIZARD_SHARED_SECRET` and bind to loopback behind TLS. All control upgrades, credential/archive/status/session APIs and legacy hooks now require it; only `/health` is anonymous. Missing secret fails closed. This is one trusted rig, not an accounts system.

## LiveKit credentials (local migration, not deployed)

Set **all** of `LIVEKIT_URL` (client-reachable WSS URL), `LIVEKIT_API_KEY`,
`LIVEKIT_API_SECRET`, and `WIZARD_SHARED_SECRET` (a strong per-rig key). Keep secrets outside
source control. This does not launch LiveKit/Egress; see the opt-in configuration below. The dashboard now uses LiveKit. Do not run the old `setup.sh` installer.

- `GET /api/publish-credentials?stream=live/stream`: room-scoped `phone` token, camera + microphone,
  subscription allowed for wizard voice.
- `GET /api/viewer-credentials?stream=live/stream`: unique wizard token, subscription + microphone
  publication only (for push-to-talk). No data publication.
- Both require `Authorization: Bearer <rig-key>`, return `Cache-Control: no-store`, and mint
  15-minute HS256 join tokens through the official **livekit-server-sdk 2.19.0**. LiveKit handles connected-session token refresh. Missing
  configuration returns 503; no anonymous token fallback or secret in an HTTP query string.
- The same key protects device/wizard WebSocket upgrades when configured. Phone/Bun clients use
  the Authorization header; browser WebSockets may use `?key=...` because the browser API cannot
  set headers. Use WSS and redact that query in proxy/access logs. Media playback never uses query
  credentials; the read-only library cookie described below cannot authorize control.
- Without a shared key, control upgrades and private HTTP routes fail closed, including loopback.
- Everyone possessing the rig key is trusted to control and publish for this rig. This is not
  role separation or multi-tenant authorization. Do not reuse the API secret as the rig key.

An SDK reconnect carrying the original `streamStartTime` retains its session, even while reporting
`starting`; a new start without an anchor creates a new session as before. Egress is opt-in and
requires the separate official service. Backend code alone does not record media.

## Local checks — no phone required

```bash
bun test
bun run typecheck
bun run build
bash -n scripts/process-segment.sh
```

Tests use temporary synthetic recordings, fake Egress services/official SDK RPC requests, and a loopback backend on an ephemeral port. They do not connect to a camera or deployed backend. `zip`, `ffmpeg` and `ffprobe` must be on PATH; segment metadata uses Bun, not Python. Install dependencies explicitly; do not run the old `setup.sh`.

## Recording and session behavior

- Log initialization and appends are serialized per session. Each new log is created exclusively, with one header; an existing log is never truncated. Errors are reported rather than silently treated as successful hook writes.
- Explicit device session `idle` or a new publishing attempt finalizes the logical log session. Publishing `error`, control disconnect and SDK reconnect do **not** stop the SD master or finalize preview ownership. A reconnect reporting the same stream start time continues that session. Multiple publishing/log sessions can reference one SD master.
- Segment creation records its exact media path/file ownership in JSONL. Completion uses that association, including after a backend restart, instead of falling back to the current session. Caches are bounded; existing logs are the fallback for segment ownership.
- Delayed creation can use the configured `%s_%f` filename timestamp to select a retained session. Missing/ambiguous ownership returns **409**, not guessed attribution. A lost creation hook may leave a recording unassociated; the original media file is retained.
- Stream hooks carry `sourceId` so a late `not_ready` belongs to the original publisher. Deploy the updated `mediamtx.yml` hook payload alongside the backend. Legacy hooks without this identity are rejected.
- Repeated segment hooks remain in the audit log, but playback/export deduplicates their media entries. Session lookups use exact IDs.
- Raw and processed recording policy is unchanged. No original recordings are deleted by these fixes.

## Dashboard and input handling

Wizard connections receive a `state_snapshot` containing control connectivity, the latest validated device state and its receipt time, the logical session/sync point, and the latest sensor update. Device replacement invalidates cached state until the new connection reports it. Disconnect/reconnect must not present the previous frame/state as a confirmed live camera; the dashboard shows unknown state while unsynchronized.

Existing event messages remain supported. Android's `shutdown`, `waking_up` and `shutting_down` states are accepted. Commands, state/sensor payloads, hook events/paths and stream IDs are validated; malformed messages receive errors rather than being forwarded. Commands have bounded text and messages have a 64-KiB limit. This validation is not authorization.

## Generated files

Session bundles stage into a unique temporary workspace, verify recording paths (including symlink resolution), check ZIP exit status and drain stderr. The generated workspace/ZIP is removed after delivery, cancellation, request abort or failure. Originals are only read. A process/host crash can still leave an orphaned temporary workspace; no broad deletion sweep is run against recordings.

`process-segment.sh` writes into a unique temporary directory beside the source, then renames each completed derivative into place. Failed remux/probe steps leave previous outputs intact. Short clips fall back to a first-frame thumbnail, and metadata reports whether a thumbnail was actually produced. Original segments are never overwritten. Each output is atomic; the set of MP4/thumbnail/metadata files is not a multi-file transaction.

The SDK/media-backend migration remains separate: see [migration scope and status](../docs/migration/README.md).

## SD master archive and session controls

Dashboard Start/End retain wire actions `start_stream`/`stop_stream` but control an Android-owned
SD + media session. SD must be confirmed before publishing and continues through media failure.
Dashboard SD status is read-only; set quality and tap **Sync recordings** in Android. Separate
`start_recording`, `stop_recording` and `ingest_masters` commands are rejected. Shared dispatcher
actions `set_recording_profile` (next session), `sync_recordings` and `cancel_ingest` remain available,
without dashboard buttons or automatic sync. Phone management adds validated `reboot_phone`,
`collect_diagnostics`, `set_volume {percent:0..100}`, and `update_app {releaseId}`; Android owns its
fresh-idle/device-owner safety guards. Backend only relays allowlisted diagnostics/results.

Master routes under `/api/masters/<recording-uuid>` initialize immutable finalized manifests,
accept 4-MiB resumable chunks and verify whole-file SHA-256 before completion. POST the manifest,
PUT `/files/<sha256-path-id>` with `X-Upload-Offset`/`X-Chunk-Sha256`, then POST `/files/<id>/complete`
with `{sha256}`; GET returns progress. Requires Bearer `WIZARD_SHARED_SECRET`, never a query key.
Root: `MASTER_RECORDINGS_PATH` or `<recordingsPath>/masters`. Paths, sizes, concurrency and bodies
are bounded; symlinks/hardlinks and overwriting completed files are rejected. Atomic metadata and
fsync preserve acknowledged offsets. No SD originals are deleted.

Small manifests/status can travel over control independently of Wi-Fi-only master bytes. Stream
lifecycle entries include `master_recording_id` when known. Backend media/log sessions are not SD
stop authority; multiple publishing attempts can share one continuous master. The authenticated
library now exposes preview playback, exact linked logs/metadata, and original master downloads
without altering `masters.ts` upload/verification ownership. The initial real copy gate
now passed: Android copied five SD masters (2.59 GB), including interruption/resume, matching whole-file
checksums and originals retained. One full two-lens master decode also passed; this is not endurance
or full-card transfer acceptance.

## Preview capture: official Egress, independent of SD

Set `LIVEKIT_EGRESS_ENABLED=1`, `LIVEKIT_API_URL` (optional internal HTTP RPC base),
`PREVIEW_RECORDINGS_PATH` (defaults `<recordings>/previews`), and `EGRESS_OUTPUT_PATH` (same directory
as seen **inside Egress**, e.g. `/out`). Both services must see the same storage. Configure LiveKit's
signed webhook destination `POST /hooks/livekit`; `WebhookReceiver` verifies the original body/JWT
SHA-256 using the official SDK before handling anything. The endpoint is not rig-Bearer or cookie
authenticated: only the LiveKit API-key-signed webhook is accepted.

- Verified room/participant/track queries drive automatic capture, including startup and a 15-second
  reconciliation interval. Room name **exactly equals stream ID**; publisher identity is **phone**.
  Device metadata alone never proves a publication. One unmuted CAMERA H264 + MICROPHONE Opus track
  are required from that participant; wizard voice is neither substituted nor mixed.
- Official **track-composite**, not room/browser layout. Egress v1.14.1 re-encodes composite video;
  explicit source dimensions preserve packed **2:1** geometry (current phone 1280×640), H264
  Baseline/30fps/4Mbps plus AAC 48kHz/128kbps. Reject incompatible codecs, odd/unknown/non-2:1 or
  >1920-wide geometry rather than writing a stretched 1280×720 default. Camera SD master/audio are
  separate: preview audio is the phone/BT microphone. No custom transcoder/browser worker is used.
- Durable generated-path start intents precede RPCs. Unknown RPC outcomes stay `uncertain`; exact
  official Egress request path+room+track matching adopts them without blind duplicate starts.
  Track replacement finalizes an old preview and starts another, retaining the SD master link.
  Same-track reconnect does not start another job. Backend shutdown does not stop a recording.
- Explicit End/stop records durable suppression and retries uncertain stops; control disconnect
  alone does not. Preview failure never sends a camera stop, mutates a master or claims success.
  Terminal output is available only after Egress completion and a safe, nonempty local file exists;
  webhook external paths/URLs are never trusted as filesystem paths. Partial/failed output is
  retained but not exposed as playable success. Retrying a failed *same track pair* is not automatic;
  an actual new publication is a new attempt.
- Journal bounds: 512 attempts / 64 room bindings / 1024 recent webhook IDs / 32 queued operations,
  fsync+atomic replacement. Exhaustion/corruption is an error, not a deletion/duplicate-start policy.
  One backend writer per journal. Free-space admission requires 1 GiB; Egress service/storage caps
  must also be deployed. See [deployment/recovery](deploy/livekit/README.md).
- `sessionId`, `masterRecordingId`, and measured phone `streamStartTime` are attached when observed;
  active bindings restore exact logical sessions after a backend restart. Egress `startedAt`,
  `endedAt`, `durationNs` remain decimal-string service nanoseconds. Native camera values are
  **sdk-native, units uncalibrated**. No frame-exact SD alignment or clock skew is invented from
  server receipt time. Old historical log `clock_offset` fields were not actual RTT/skew estimates.
- Library exposes failures and `capture.error`; connected wizards receive `preview_capture` events.
  Actual capture requires the separate running service; unit tests do not establish valid media,
  audible audio, deployment or hardware acceptance.

## Authenticated recordings library

Set `WIZARD_PUBLIC_ORIGIN` to the exact browser origin (e.g. `https://rig.example.org`; local Vite
uses its actual origin/port). No permissive CORS. Responses use `Cache-Control: no-store` and
`X-Content-Type-Options: nosniff`.

| Route | Contract |
|---|---|
| `POST /api/library/playback-session` | Bearer rig key **and exact Origin**; returns `{expiresIn:1800}` and HttpOnly SameSite=Strict read cookie scoped `/api/library`, Secure on HTTPS. `/api/library/auth` is an alias. |
| `DELETE /api/library/playback-session` | Same Bearer/origin check, clears browser cookie. Key rotation invalidates all signatures; a copied old cookie otherwise expires after 30 min. |
| `GET /api/library?offset=0&limit=50` | `{items,nextOffset,capture:{configured,error}}`; up to 100/page, newest first. Item `kind`: `preview`, `master`, `session`; opaque ID, status, measured links/time fields. |
| `GET /api/library/:id` | Item plus `files`, `sessions`, `previews`, `metadataUrl`, `alignment`. |
| `GET /api/library/:id/metadata` | Downloadable JSON metadata (no server filesystem roots). |
| `GET/HEAD /api/library/:id/files/:fileId` | Safe native streaming, one byte Range/suffix/open range, 206/416; `?download=1` selects attachment, **not credentials**. |

Library GET/HEAD accepts Bearer or the scoped read cookie. The cookie **never** authorizes archive
uploads, control, credentials, hooks or other HTTP routes. Exchange/mutation rejects foreign Origin
or cross-site fetch; cookie-authenticated reads reject foreign Origin/fetch-site. No query secrets,
raw recording paths, arbitrary remote redirects, full-video blobs or public static recording URLs.

Each file has `{id,name,kind,mime,size,url,downloadUrl,browserPlayable,projection}`. A complete
preview is `kind:'preview'`, `mime:'video/mp4'`, `browserPlayable:true`, `projection:'dual-fisheye'`.
`browserPlayable` means preview eligibility, not a guarantee of the browser build's codec support.
The parent's real MP4 output passed full ffmpeg decoding, but the mandated Chromium build lacks
HTML H264/AAC demux/decode support even though its live WebRTC H264 works. Requested VP8/Opus WebM
**composite** output is unavailable in SDK 2.19.0 / Egress v1.14.1: no `EncodedFileType.WEBM` and
no VP8 composite encoder implementation. No `PREVIEW_FORMAT` knob or mislabeled Egress WebM output is
shipped. An explicitly requested bounded ffmpeg compatibility copy is now available (below), separate
from the unchanged supported Egress MP4. See [original Egress evidence](deploy/livekit/README.md#retention-failure-recovery-and-rollback).
Native SD masters are original downloads, **never browser-playable**, even with an MP4 suffix (the
native two-lens HEVC format is not a browser preview). Metadata/sensor JSONL files remain downloads.
`sessions:[{sessionId,streamStartTime,logUrl}]` links the original backend logs; `previews` groups
publication attempts under one master. Every item has standalone metadata export; no new aggregate
ZIP endpoint is provided. The retained `/api/sessions/:id/bundle` ZIP is Bearer-only and remains the
legacy-segment exporter, not a promise to include new preview/master files. The legacy player now
also has narrowly read-only cookie/Bearer aliases under `/api/library/legacy/sessions` (below).

Library retains access to completed preview journal entries even if Egress is later disabled.
Session discovery uses the existing one-level log layout, scans at most 4096 entries per directory,
and reads a bounded 256-KiB prefix for measured SD/anchor links (`metadataScanLimited` indicates a
larger log). Unobserved links remain unknown; full JSONL downloads are not truncated. Symlink
components, hardlinks and path traversal are rejected for file reads. No media is automatically
removed. See explicit archive rotation at journal capacity in the deployment guide.

## Staged phone app releases

`DEVICE_RELEASES_PATH/<releaseId>/manifest.json` and `app.apk` are staged by an explicit operator,
not uploaded by an API. `releaseId` is `[A-Za-z0-9_-]{1,80}`. Bearer-only
`GET /api/device/releases/<releaseId>` returns exactly
`{releaseId,packageName:'com.wozway.app',versionCode,sha256,sizeBytes}`; APK bytes are at `/apk` under
the same route. Version/size are JSON integers, max APK 256 MiB. Backend verifies safe path/size;
Android verifies hash, signing identity, version and guarded device-owner install. No arbitrary URL,
redirect, shell command or automatic release selection. Preserve app data (`install -r` for manual
operator installs); backend acceptance is not installation success.

## Explicit Chromium compatibility copies (not another live rendition)

Some Chromium builds support live WebRTC H264 but lack HTML MP4/H264/AAC playback. Preserve the
validated Egress MP4 original; create a VP8/Opus WebM copy **only after an explicit authenticated
request**. No new phone upload, automatic second rendition, SD processing, generalized transcoding
API, or Egress codec workaround is introduced.

- `POST /api/library/<preview-id>/compatibility`: **Bearer rig key + exact same Origin**, empty body.
  Read cookies cannot authorize it. Returns `{compatibility:{id,status,phase?,error?,createdAt,
  updatedAt,size?,durationSeconds?,width?,height?}}`; 202 queued/running, 200 already ready. Other
  routes use their existing auth. Unknown paths, codecs, URLs and resource arguments are not accepted.
- `GET /api/library/<id>` adds `compatibility` (`null` before any request). States:
  `queued`, `running`, `ready`, `failed`, `interrupted`; running phase is `validating`, `encoding`,
  or `verifying`. Errors are generic, bounded text without tool logs/private paths. A ready copy is
  an additional `files[]` asset `id:'compatibility'`, `kind:'preview'`, `mime:'video/webm'`,
  `projection:'dual-fisheye'`, using the same authenticated native range/download API. Original
  `id:'video'` stays MP4 and is never overwritten or removed.
- Source must be a **complete, generated-path MP4 preview from the local Egress journal**, with
  matching size, known packed dimensions and exactly one H264 video + one AAC audio stream. Never
  masters, arbitrary local files, URLs or incomplete captures. Symlink/hardlink sources and derived
  directory substitutions are rejected. Local storage ownership remains trusted: no other process
  may mutate finalized previews. Identity/size/mtime are rechecked before derivative publication.
- **One subprocess at a time, two queued jobs**, at most 512 job records and eight concurrent
  admission operations. Duplicate queued/running requests reuse the same job. Ready jobs are
  idempotent. Failed/interrupted jobs retry only on another explicit POST; no startup auto-retry.
- Fixed upper bounds: **2 GiB source, 1 hour source duration, 1 hour total job time, 2 GiB output**.
  ffprobe gets at most 30 seconds per invocation and 1 MiB metadata output. Admission requires the
  full 2-GiB output budget plus 512-MiB free-space reserve. This is a check, not a disk reservation;
  retain storage quotas/monitoring against other writers. These are rejection limits, **not a claim
  that a full one-hour clip completes on any host**, and not six-hour Chromium qualification.
- Established ffmpeg `libvpx` VP8 / `libopus` Opus, source geometry unchanged, 30 fps, YUV420p,
  ~2.5-Mbps video/96-kbps audio, one encoder/decoder/filter thread, 256-MiB maximum individual
  allocation. Thread/allocation bounds are not a hard RSS limit or host CPU reservation; measure
  contention with live capture before approving longer conversions. No host upgrade/deployment is
  automatically performed. `FFMPEG_PATH` / `FFPROBE_PATH` may name trusted operator-installed
  executables; defaults are `ffmpeg` / `ffprobe` on PATH. No HTTP client can choose executables/args.
- Output codec, container, geometry, audio rate and duration (within 0.5 seconds of source) are probed
  before exclusive atomic publication and durable ready state. A renamed MP4 is not a valid WebM.
  Paths are generated under `<preview-root>/compatibility/`; atomic journal is
  `compatibility-journal.json`. Temporary directories are per-attempt and private; cleanup deletes
  only that owned temporary directory. A crash after file publication but before ready commit may
  leave an unexposed completed derivative for operator review; no broad orphan/media deletion runs.
- SIGTERM/SIGINT interrupts this worker only, sends TERM then KILL to its own child if needed and
  joins boundedly. Queued/running jobs become `interrupted` on restart, not successful. Neither SD
  nor LiveKit Egress is stopped by compatibility failure, timeout or shutdown.

Local tests generate a synthetic packed-ratio MP4, create/decode a WebM copy, verify the unchanged
original checksum, and cover auth, range, bounds, errors, queue concurrency, retry/restart/shutdown
and unsafe paths. These do not claim the parent's actual short-clip browser acceptance, long clips,
audible playback or public deployment. The frontend checks browser codec support and offers an
explicit prepare/retry action with bounded status polling; MP4-capable browsers need no copy.

## Retained legacy online playback and offline ZIP

Legacy player JSON/video/bundles are available via **read-only** scoped-cookie or Bearer aliases:

- `GET /api/library/legacy/sessions`: existing list.
- `GET /api/library/legacy/sessions/:id`: existing detail (GPS/TTS/lifecycle unchanged), plus
  `videoTimespans:[{startServerTs,endServerTs,durationSec,timingSource,url}]` and `bundleUrl`.
- `GET/HEAD /api/library/legacy/sessions/:id/files/<opaque-segment-id>`: safe MP4 byte ranges.
- `GET /api/library/legacy/sessions/:id/bundle`: the existing validated ZIP exporter and cleanup.

Follow returned URLs; do not construct disk paths or `/recordings/...` links. Completed log-owned
segments prefer safe faststart derivatives and fall back to originals. Missing filename timestamps
produce null times / `timingSource:'unknown'`, never invented clocks. No cookie-authorized mutations
or public static recording path are introduced. Old `/api/sessions` Bearer APIs remain unchanged.
Offline ZIP import stays local in the retained player. Legacy MP4 codec support still depends on the
browser; the compatibility worker intentionally accepts only Egress journal-owned previews, not
arbitrary legacy segments or SD masters.
