# Private R2 recording archive

## Deployment (2026-09-21)

- Bucket: `wozway-recordings`, private; r2.dev disabled. Prefix: `wozway/`.
- Gateway: `https://wozway-recordings.fmzgm.workers.dev`, configured by `server/r2-worker/wrangler.jsonc`.
- The requested existing `parking-online-study-media` bucket is NOT used: its Pages `/media/*` handler serves arbitrary bucket keys without rig authorization, even though its r2.dev URL is disabled. A folder would not provide privacy. The study application and buckets are untouched.
- Gateway secrets: `ARCHIVE_TOKEN` (server writes/reads), `RIG_KEY` (read-only). Never embed the archive token or Wrangler OAuth in the frontend/phone. Rig-key rotation must update both backend and Worker secret.
- Droplet environment: `R2_ARCHIVE_URL`, `R2_ARCHIVE_TOKEN`, `R2_ARCHIVE_STATE`. The last points to `/srv/wozway-preview/recordings/r2-state`; small resumable receipts remain on disk.
- Library GET/HEAD still requires the existing rig Bearer or scoped HttpOnly read cookie. Backend streams R2 responses, including byte ranges; no public bucket URLs or credential-bearing redirects. This still uses droplet outbound bandwidth during playback/download.

## Data-safety changes — 2026-11-28

### Deletion protection (live)

21 R2 **bucket lock rules, indefinite retention**: `wozway/previews/`, `wozway/logs/`, `wozway/state/`,
`wozway/masters/imports/`, `wozway/masters/import-receipts/`, and `wozway/masters/0` … `wozway/masters/f`
(server-staged originals: UUID directories). Objects there cannot be deleted or overwritten by anyone
— dashboard, Wrangler, or a leaked token — while the rule exists. `wozway/masters/import-state/` stays
unlocked: in-progress laptop/phone uploads rewrite their state there.

Verified: deleting the synthetic `UPLOAD_TEST_20260921.insv` import was refused; the object kept its
size and SHA-256. **Wrangler still printed "Delete complete"** — always verify a deletion by reading
the object afterwards. The pre-existing lifecycle rule (abort incomplete multipart uploads after
7 days) is unaffected. Locks do not protect against the Cloudflare account itself lapsing: keep billing
current.

**Deleting data on purpose** (e.g. a participant withdraws consent): `wrangler r2 bucket lock list
wozway-recordings`, remove the one rule covering that prefix (`wrangler r2 bucket lock remove
wozway-recordings --id <name>`), delete the specific objects, **verify they are gone**, then add the
rule back exactly as listed above (`wrangler r2 bucket lock add wozway-recordings <name> <prefix>
--retention-indefinite`). Remove only that one prefix's rule and re-add it immediately afterwards.

### Gateway (deployed)

Worker version `d4714709-b7f6-4d85-ad26-7d490e1bed46` (previous `0657cbe4-a64d-4972-9aeb-8ec46698418e`,
rollback: `wrangler rollback 0657cbe4-a64d-4972-9aeb-8ec46698418e`). Changes:

- `GET /v1/list?prefix=` for restore: archive token only (rig key 403), only under the four prefixes.
- `UPLOAD_ORIGIN` is a comma-separated list: `https://wozway.farlab.me,https://wozway-jp.farlab.me`.
  The old `174.138.77.90.sslip.io` origin is no longer accepted.
- Imports from a client with **no Origin header** (the rig phone) are accepted; the rig key or the
  per-upload capability is still required. `.jsonl` is accepted (phone logs); an optional declared
  `uploader: "phone"` is recorded in the receipt (`provenance: rig-phone`).
- New `ARCHIVE_TOKEN` (the old one died with the droplet). Live checks: list 200 with the token, 403
  with the rig key, 401 without; rig-key writes 401; phone-style and new-origin import listing 200;
  old origin 403; rig-key preview read 200.

**Secrets live in the operator Mac's login Keychain** (account `wozway`), readable only through
`keychain-touchid` after Touch ID — see [rig-server.md](rig-server.md#secrets-operator-mac-keychain-account-wozway-touch-id).
Read one with `keychain-touchid get -a wozway 'WozWay rig key'`. Never paste them into chats or logs.

### Phone archives directly to R2 (v71, built, not yet installed)

The server sends the phone its gateway origin (`archive_config` on connect); the phone stores it, so it
can archive while the server is down. Both paths use the same checksummed import protocol as
`/upload.html` — no server disk in between, per-part SHA-256 verified at the gateway, resumable from
R2's own state:

- **Phone session log.** During every SD recording the phone writes its own JSONL copy of each
  sensor sample and speech event it sends (with `sent` = whether the control socket accepted it),
  plus connection and session markers. Closed logs upload as
  `phone-log_<recording id>_<opened ms>.jsonl` (`uploader: phone`, recording id declared), on any
  network. Recordings lists them as **phone-log** downloads on the master, its previews and sessions.
- **SD originals.** "Sync recordings" now uploads straight to R2 under `wozway/masters/imports/`, read
  once from the camera to checksum (saved, so an interruption does not repeat it), then only missing
  parts. It also runs **automatically** when the rig is idle (10 min after the last session), the camera is
  connected and IDLE, the phone is charging on an unmetered network, and unarchived finalized
  recordings are still on the card. A file already
  uploaded from a laptop is confirmed, not re-sent. **Start session pauses an automatic sync**
  (progress stays in R2); a manual sync still has to be paused explicitly. Receipts — which gate
  "Delete archived recordings" — are recorded per archive origin only after R2 confirms the file.

The server-staged `/api/masters` path still exists on the server but the phone no longer uses it.

## Automatic backup of server records (2026-11-28)

Written after DigitalOcean deleted the droplet for an unpaid balance. Recordings survived in R2
(laptop imports, mirrored previews), but every **session log** — GPS, IMU, TTS events, timing — and
the session labels, Egress journal and master records existed only on the droplet's disk.

`server/r2-backup.ts` now copies everything the server itself creates, on startup, every 60 s and
at shutdown:

| What | Local file | R2 key |
|---|---|---|
| Session event logs | `recordings/<stream>/<session>_events.jsonl` | `wozway/logs/recordings/<path>/<generation>/<offset>.jsonl` |
| Phone diagnostics rings | `recordings/diagnostics/<ring>.jsonl` | same scheme |
| Session labels, viewer faults, offline-preview catalog | `recordings/*.json` | `wozway/state/recordings/<file>/<UTC time>-<sha>.json` |
| Egress (live-preview) journal | `previews/journal.json` | `wozway/state/previews/journal.json/…` |
| Master records and transfer manifests | `masters/<id>/{recording,manifest}.json` | `wozway/state/masters/<id>/<file>/…` |

- **Logs** are append-only, so they are uploaded as immutable segments of *complete lines*. A lost
  server costs at most one interval. A log that is cleared or replaced (e.g. a collected
  diagnostics ring) starts a new generation; nothing archived is overwritten.
- **Records** get a new immutable version whenever their content changes; unchanged files send nothing.
- The upload is staged and recorded before it is sent, so a gateway outage or crash retries the
  same bytes — no gaps, no duplicates. Receipts: `$R2_ARCHIVE_STATE/backup-receipts.json`.
- **Allowlist only.** Media (already archived separately), partial transfers, receipts and
  configuration are never copied. **Secrets are deliberately not backed up**: the rig key can read
  this bucket. Keep the rig key, LiveKit key/secret, Redis/Egress config and archive token in a
  password manager.
- Status: authenticated `/status` → `backup` (last pass, last success, per-file failures). Failures
  are also logged once per change. With no R2 configuration the backend warns at startup that
  nothing is copied off the server.

**Not covered:** camera originals still reach R2 only through laptop upload (`/upload.html`) or
explicit phone Sync. Footage that was never uploaded exists only on the camera's SD card.

### Restoring onto a new server

The gateway gained `GET /v1/list?prefix=…` for this. It accepts only the archive **writer** token,
only under `wozway/{masters,previews,logs,state}/`; the rig key gets 403.

1. Deploy the Worker (`cd server/r2-worker && wrangler deploy`). If the archive token was lost with
   the old server, set a new one first: `wrangler secret put ARCHIVE_TOKEN`.
2. Set up the host per `droplet.md`, including `R2_ARCHIVE_*` in `backend.env`, but **do not start
   the backend yet**.
3. As the service user, with that environment:
   `set -a; . /etc/wozway-preview/backend.env; set +a; bun tools/r2-restore.ts --dry-run`,
   then the same without `--dry-run`.
4. Start the backend. The next backup pass uploads nothing already archived.

Restore writes the newest version of each record, reassembles each log from contiguous segments
(older generations beside it as `<file>.<generation>`), and re-registers archived previews/masters
so library playback works again. It **never overwrites a local file that differs** (reported as
CONFLICT, exit code 2) and deletes nothing.

Validation: 8 tests in `r2-backup.test.ts` run the real gateway code against an in-memory bucket:
byte-for-byte restore onto a replacement server that then continues the same log, versioning only
on change, newest-version restore without overwriting local differences, outage and lost-staging
recovery without gaps or duplicates, cleared diagnostics generations, the allowlist (a planted
`backend.env` is not uploaded), a final pass at shutdown, preview re-registration, and the
writer-only/prefix-scoped listing with immutable objects. Full suite 302 tests, typecheck and build
pass. A real backend process started with an unreachable gateway stayed healthy, reported the
failure on `/status` and in its log, and shut down cleanly. **Not yet deployed:** the Worker change
and a real server run against R2 remain to be done.

## Sync semantics

The Android uploader sends checksummed 4 MiB chunks to the existing authenticated archive endpoint. In **v67**, user-authorized sync follows Android's normal network routing, including Tailscale/VPN, metered Wi-Fi and cellular. Large transfers can consume mobile data; Wi-Fi remains recommended, not required. No archive-specific network binding, DNS override or VPN bypass is used. **This is staged ingest, not direct phone-to-R2:** one full source file must fit on the droplet. Whole-file SHA-256 is checked locally, then the file is uploaded in 8 MiB R2 multipart chunks (four concurrent parts; contiguous batch receipts persisted atomically). Each part is checksum-verified at the gateway. R2 completion is checked by HEAD size and recorded source checksum; only then is the phone told complete. R2's multipart ETag is NOT interpreted as a whole-file hash. The finalized recording metadata is archived alongside the original.

Failure retains the local original and upload receipt. Lost completion responses can be recovered from matching object metadata. Completed local master staging is unlinked only AFTER durable remote verification and local manifest commit. Camera files are never deleted. Files larger than 10,000 × 8 MiB (~78 GiB) fail closed. Existing R2 multipart uploads expire after seven days if abandoned; very old expired upload receipts currently require operator reset of that upload receipt, not a silent restart or deletion of original footage.

New completed previews are periodically mirrored to R2 with metadata. Their local files remain for existing browser-compatibility conversion. Future work: direct multipart phone upload, a bounded spool, and an explicit local preview-retention policy. Do not claim this version has eliminated droplet staging or all local recording storage.

## Browser imports (laptop → R2)

`/upload.html` on the rig origin uploads originals from a laptop straight into R2, bypassing the phone and the droplet. Same rig key; page origin is pinned by the Worker's `UPLOAD_ORIGIN` var and CORS never allows credentials. The browser computes whole-file and per-part SHA-256 in a `hash-wasm` worker, then uploads four 8 MiB parts in parallel through `/browser/*`. Each part is re-hashed at the gateway against the client manifest before it is stored, part receipts are persisted in R2 so resume needs no laptop state, and completion is confirmed by HEAD size plus recorded checksum before a receipt is written. Session capabilities are HMAC-scoped per file and generation: an upload token cannot list, read other files, or survive a restarted generation, and downloads use a separate five-minute POST grant so no key or token ever appears in a URL.

Imports live under `wozway/masters/imports/` and are labeled `operator-import`. An optional recording UUID records an **operator-declared** association only; it is never evidence that the camera finalized that recording, and it cannot be changed later for the same file. Uploading deletes nothing, does not touch SD, and does not alter phone sync state. Files up to 78 GiB; abandoned R2 multipart uploads still expire after seven days, at which point reselecting the file starts a fresh generation.

Validated live on the deployed Worker and site: rig-key unlock, a 16.8 MB synthetic file (`UPLOAD_TEST_20260921.insv`) hashed, uploaded, verified and listed; desktop 1440 and mobile 390 with no horizontal overflow. 14 new tests cover origin/key/capability separation, checksum and length rejection, durable resume, association immutability, generation expiry and cancellation; full suite 238 tests, typecheck and build pass. The mechanical design detector reports a flat type ramp for `upload.html` because the stylesheet is bundled through the module graph rather than linked; rendered sizes are 36/20/15 px.

### Matching imports to sessions

`server/r2-imports.ts` reads the import index with the **rig key only** (never the archive write token), caches it for a minute, and keeps the last good list when a refresh fails rather than reporting zero uploads. The library attaches an import to a master when the uploaded filename equals the camera path's basename recorded in that master's `recording.json`, and to a preview or session through its `masterRecordingId`. The attached asset is always download-only, served through the existing rig-key/cookie-protected `/api/library/<id>/files/<file>` proxy, and labeled: the checksum was verified on upload, but a filename match is not evidence that these bytes are that session's capture.

An upload declared for a different recording is withheld with a note. Several distinct uploads sharing one filename stay ambiguous and nothing is attached; the operator picks on the upload page. Nothing rewrites the master manifest, journals, or phone-sync state, so a filename match never becomes finalization or deletion authority.

## Review link

`https://174.138.77.90.sslip.io/?view=console&recording=preview-634ee2bb-096e-49a9-b01f-300a57edf7ff`

Existing rig-key URL/session storage works; without a key, enter it in setup. The link opens the existing recording panel, not a new camera recording. Select **Play original preview**. Original is H.264/AAC; browsers lacking those codecs can use the explicit VP8/Opus compatibility copy. The automation Chromium build lacks those proprietary codecs; it verified selection/auth/R2 labeling/layout, not original video decoding.

The 20m44s original preview is verified in R2: 639,860,892 bytes, SHA-256 `b18c4fcba364a22369ed5fed5674354cca0da505a4c3e4488b84479d904367aa`. A browser-compatibility job was explicitly queued for it. Compatibility output remains local under current conversion semantics.

## Original-file transfer

Camera inventory has exactly one `.insv` plus its `.lrv` companion. The latest finalized master is `6dfeef90-8338-4862-88db-415aa80e5ca8`. The first attempt on v66 was refused because VPN was active, with zero original bytes transferred. The user subsequently explicitly authorized relaxing the network restriction. v67 was built/tested and installed after fresh camera idle and the old service's verified release receipt. No backup, SD deletion or journal reset was performed. Tailscale remains enabled. Sync ran at roughly 2.2 MB/s and stopped by itself during an operator network switch at 16:34 UTC: `Transfer HTTP failure (SocketException); partial archive retained`, **3,401,580,544 of 19,371,708,767 bytes**. The staged partial is `/srv/wozway-masters/6dfeef90-8338-4862-88db-415aa80e5ca8/<file-id>.partial`; nothing resumes automatically, and no SD file was touched. Either resume with an explicit Sync, or upload the original from a laptop card reader through `/upload.html`; the stale partial can be removed once an operator chooses the laptop path.

There are 14 pending historical finalized journal entries, most for files deleted from SD. Current bulk sync processes the newest first; after the available master it can stop at a missing older file. That does not invalidate a verified uploaded master. This is a known reconciliation/UX limitation, not permission to mark missing files archived.

## Validation

229 Bun tests and TypeScript checking pass; frontend production build passes. Worker tests cover access separation, scope, checksum rejection, resumable multipart, persisted HEAD verification, ranges, staging retention and authenticated remote library reads. Live R2 exposed two SDK/CDN behaviors now handled: multipart complete may omit custom metadata (read persisted HEAD), and CDN content encoding affects size headers (request identity encoding).

Live production: library detail reports `storage=r2`, anonymous HEAD returns 401, rig-authorized range returns 206 with exact 64-byte body, read-cookie HEAD reports the full object length. Desktop/mobile review deep links open the correct item with no horizontal overflow. Existing `/guide/quickstart.pdf` was preserved. No SD deletion or recording command was issued.

## Offline previews in Recordings

A separate, operator-managed `<RECORDINGS_PATH>/offline-previews.json` catalog can expose already
created camera-proxy MP4s. Shape: `{version:1, previews:[...]}`; each entry is the validated
`OfflinePreview` receipt in `server/offline-previews.ts`. The one-off backfill scripts and media
stay outside this repository. There is no new generation service, write API, or capture-journal entry.

- **Offline preview / Ready** entries offer the packed H.264/AAC MP4 and its uploaded `.insv` original.
  They use the existing authenticated library range/download routes and shared projection renderer.
- An existing master and its sessions link the preview only when the catalog's master ID and source
  camera filename match. Unassociated uploads appear as standalone entries; dates are labeled **Added**,
  not inferred capture times. Upload/filename associations do not confer capture or deletion authority.
- Audio is from the camera proxy, not the LiveKit phone microphone. The source-proxy timeline has no
  assigned Egress/phone alignment. Playback does not borrow live calibration or sensor leveling;
  manual view adjustment remains available. Associated logs can be downloaded without claiming alignment.
- No automatic compatibility conversion is offered. Browsers without H.264/AAC support can download the
  preview or use a browser with MP4 support. The `.insv` stays download-only.
- Catalog reads are bounded to 1 MiB / 512 unique entries, reject unsafe files and mismatched media
  keys, and take effect without a restart. Missing catalog means no offline entries. Publish only
  after source checksums, output decode, and private R2 receipts have been verified. No arbitrary
  filesystem paths, remote URLs, or live timing fields are accepted.

The September 22 backfill produced two previews (15m13s and approximately 30m), both full-decode
verified and archived in R2. A separate 33-second proxy tail lacks its uploaded high-quality segment
and was not included. Originals and existing LiveKit previews are unchanged.

Library support deployed September 22 as a scoped backend/console update. Validation: 276 tests
in an isolated droplet staging directory plus three local deployment checks; typecheck and build
passed. Local full-suite conversion tests were blocked by the laptop's existing <2.5 GiB free-space
reserve, so they ran unchanged on the staging host. The public UI shows both entries and their
original downloads; real browser read-cookie MP4 ranges return 206, anonymous requests return 401.
The automation Chromium cannot decode H.264/AAC: playback/seeking/disposal were exercised using a
private six-second WebM derivative, not claimed as original-MP4 or audible acceptance. A 50-row
list check caught and fixed flex shrinking; entries now scroll without overlapping. Master manifests
and all 23 existing preview identities/statuses/associations/durations were preserved. No capture
journal was manually edited; normal viewer join/leave webhooks may update its bookkeeping.
