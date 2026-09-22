# Private R2 recording archive

## Deployment (2026-09-21)

- Bucket: `wozway-recordings`, private; r2.dev disabled. Prefix: `wozway/`.
- Gateway: `https://wozway-recordings.fmzgm.workers.dev`, configured by `server/r2-worker/wrangler.jsonc`.
- The requested existing `parking-online-study-media` bucket is NOT used: its Pages `/media/*` handler serves arbitrary bucket keys without rig authorization, even though its r2.dev URL is disabled. A folder would not provide privacy. The study application and buckets are untouched.
- Gateway secrets: `ARCHIVE_TOKEN` (server writes/reads), `RIG_KEY` (read-only). Never embed the archive token or Wrangler OAuth in the frontend/phone. Rig-key rotation must update both backend and Worker secret.
- Droplet environment: `R2_ARCHIVE_URL`, `R2_ARCHIVE_TOKEN`, `R2_ARCHIVE_STATE`. The last points to `/srv/wozway-preview/recordings/r2-state`; small resumable receipts remain on disk.
- Library GET/HEAD still requires the existing rig Bearer or scoped HttpOnly read cookie. Backend streams R2 responses, including byte ranges; no public bucket URLs or credential-bearing redirects. This still uses droplet outbound bandwidth during playback/download.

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
