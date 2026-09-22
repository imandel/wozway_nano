# User recording check — 2026-09-20

After the v62 install and backend/Egress path correction, the operator ran a recording; logs show
a normal End transition. The initiating UI was not independently identified. Inspection was read-only:
no Start, End, service restart, camera reconnect or
storage command was sent. The phone was offline from authenticated control at inspection.
The requested temporary mobile view was cancelled and its unfinished changes reverted; none was deployed.

## Verified

- One server preview finalized as **complete**: **515,024,869 bytes** (~491 MiB), **997.141 s**
  (16 min 37 s), from approximately 19:25:52Z to 19:42:30Z.
- MP4: **1920×960 H.264 Constrained Baseline**, 30 fps / 29,891 frames; **AAC-LC, stereo, 48 kHz**.
  This describes the Egress output, not proof of the phone encoder's delivered resolution.
- Beginning, middle and end frame samples show both packed fisheye images with real content.
- Strict FFmpeg decoding covered the whole timeline in overlapping ranges without reported
  corruption. Two whole-file attempts reached their safety timeouts (12:07 and 11:23); a final
  seek to 700 s decoded through EOF successfully. **Do not describe this as a single full-file
  exit-zero decode run.** Original SHA-256 remained unchanged through the initial analysis.
- Freeze detection found no >=2 s freeze in the analyzed overlapping ranges. This is not proof of
  zero dropped/repeated frames or zero cellular impairment.
- Audio was **non-silent**: first analyzed range mean/peak -37.0/-1.4 dB; final range -32.6/-0.8 dB.
  This does not prove intelligibility, correct Bluetooth routing, or wizard-voice recording.
- Authenticated video range retrieval returned **206**, 1,024 bytes, correct MP4 MIME and total size.
- Preview, original full session log and SD master IDs match. Phone metadata reports **8k30,
  finalized, one native file**, with SD start/end bounds covering the preview.
- The main log contains 19,834 sensor rows, 611 camera-status rows and a clean
  active/live → ending/stopping → preview complete → idle/session-end sequence, with no
  lifecycle error transitions in that sequence.

## Remaining limits / finding

- SD file contents have **not** been downloaded/probed; master bytes are **not archived**.
- Browser playback and listening/physical audio acceptance remain separate gates. No claim of
  verified wizard recording, Bluetooth audio or subjective picture/audio quality follows from this check.
- After the real End, the backend produced an extra **~150 ms near-empty session log** linked to
  the same master. It contains idle/status/sensor events, not a second recording. The preview remains
  attached to the original full log. A separate bookkeeping regression needs fixing.
- These results do not qualify long powered endurance, recovery faults, storage pressure or sync.

Private media samples, IDs, metadata, decoder logs and checksum:
`~/.local/share/wozway-tests/recording-check-20260920T194349Z/`. None is committed.
