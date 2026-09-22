# v65 automatic-level bench recording

User completed the test and reported **“looks great.”** Follow-up was read-only production inspection and private local playback analysis. No new recording, installation, deployment, SD operation or server-side compatibility conversion was initiated.

## Recording and source binding

- Preview `preview-f3d16d97-2efe-4cd7-a479-0425248698e7`: complete, 35,682,035 bytes; MP4 duration **70.442667s**, video 70s / 2,100 frames, 1920×960 H.264 plus AAC audio.
- Strict full FFmpeg decode (`-xerror -err_detect explode`, both tracks) succeeded. Download and server-original SHA-256 match.
- SD master `2423eed3-62bb-48c9-9a9f-a3059665f86a`: **finalized**, 8k30, one native file. Phone brackets span about 77.8s. Native bytes were not synced or inspected; finalization metadata is not archive acceptance.
- Session `2026-09-21T03-39-30-656Z-9b81bea5` ended with `device_idle`; no active server session remains. Seven lifecycle transitions cover start, active/live, ending and idle, with no recorded session errors.
- Preview SID `TR_VCCWfjtK5dFxDA`, publication anchor `1789961976540`. Saved SDK preview provenance exists, exact-track and unchanged. Its nonidentity crop remains **Generic optics**, correctly not promoted to a calibrated stitch.

## Actual camera-level reports

The log contains 73 `camera_up` rows: 60 ready, nine moving, three absent and one startup unsupported report before qualification/source binding completed. **69 rows match the final exact track/anchor**; their maximum inter-report gap is 1,178ms. Phone sensor rows are separate and were not substituted for camera gravity.

Three accepted setup alignments are visible in the real camera data:

1. Initial upright estimate, acquired before publication.
2. A near-quarter-turn setup accepted around **55.63s** on the saved receive-time timeline.
3. Return near the original setup around **59.94s**.

During intervening motion the estimator retained its last accepted setup. This confirms the new phone decoder/filter → source-bound backend log path on this physical test. It is not driving/braking qualification, an absolute calibrated-horizon measurement or frame-exact clock synchronization.

## Saved renderer check

The analysis Chromium build reports no H.264/AAC MP4 container support. The production library correctly disabled original playback and offered its explicit compatible-copy action; **no production conversion was requested**. The original MP4 itself passed strict decoding.

A private 1280×640 VP8/Opus derivative was used with the **actual, unmodified session JSONL and exact original record association** through the current saved-library/timeline renderer:

| Playhead | Reported level | Shared roll |
|---|---|---|
| 2s | Auto | 0° |
| 56s | Auto | 89.8° |
| 57.5s | Held during motion | 89.8° |
| 64s | Auto | 0.1° |

Both panes render upright at the quiet holds; seeking follows the corresponding historical estimate. Playback, seeking and rendering produced no runtime/media errors. The first harness expected “auto” at every selected time; 57.5s correctly reported held motion, and the corrected assertion explicitly verifies both the quiet hold and subsequent held state. Earlier harness attempts also needed to wait for page initialization and use the actual “Play original preview” label; these were harness issues, not product fixes.

This validates saved-level behaviour against the real recorded reports, but is **not native MP4 playback acceptance in this Chromium build**, physical audio acceptance or a full 70-second browser listening test.

Private evidence: `~/.local/share/wozway-tests/bench-level-20260921/` contains original preview/log copies, hashes, probe/decode results, analysis, derivative, executable playback check and screenshots. No media, credentials or raw logs were added to VCS.

## Decision

The basic automatic-alignment bench pipeline is now physically exercised and positively accepted by the operator. No repeat bench recording is needed for that milestone. Driving stability, additional profiles/axes, USB/power fault endurance, optical stitching and physical audio remain separate qualifications.
