# Field recordings review — 2026-09-21

Read-only review of droplet session JSONL, completed preview MP4 metadata, Android's persisted diagnostic ring, and three app master journals. No recording commands, restart, deletion, backup, or configuration change performed. Times below are backend receive times in UTC; phone timestamps have their own clock offset.

## Long recording: 540494ec-74ce-4537-8054-f0499274f0c9

- Start 12:35:53.819; live 12:35:58.678; camera disconnect 13:30:05.762: about 54m12s from session start.
- Initial free space 58.25 GB; camera estimated 3408 seconds (56m48s).
- At 13:17:45 a camera-health query timed out after 5000 ms. Publication was stopped while health was unverified; recording ownership remained. Fresh RECORDING health returned at 13:17:50; live publication automatically returned at 13:17:54 (~9s lifecycle interruption). No SD restart is shown.
- At 13:30:05, SDK reported `Forced to disconnect from camera, error=-122`; phone persisted a camera-lost event and USB detach. Last health just beforehand: RECORDING, storage PASS, 3.62 GB free, 153 seconds remaining. Thus full storage was not yet reported at the original disconnect. Physical cause (camera power, cable, hub, etc.) is unproven.
- Preview cleanup initially timed out, but the owner progressed to waiting for USB rather than permanently remaining RELEASE_FAILED. USB returned with chatter; automatic attempt at 13:32:01 reached CONNECTED in ~0.3s. Interrupted SD ownership was not adopted.
- End attempts while disconnected could not finalize the master. Its journal is `uncertain`, files=[], error `Capture ownership lost; manual reconciliation required`. This means app finalization was not verified, not proof that the camera file was absent or corrupt. Operator reports subsequently deleting footage.
- Two complete server previews: 2506.560s / 1,288,621,597 bytes and 731.605333s / 376,855,327 bytes. Combined ~53m58s / 1.67 GB; the interruption between them is real.

## Intervening full-card recording: d768ae83-5ae4-4478-b20e-b8e0096fdbbf

- New recording started around 13:32:10; first recording health showed 2.049 GB free and only 60 seconds remaining. The current 2 GB minimum admitted it.
- At 13:33:15 health changed to IDLE / NO_SPACE with ~1.035 GB free and zero recordable seconds. The camera's storage reserve means free bytes alone do not measure recordable capacity.
- Publication stopped and session became error; this journal is also uncertain after capture continuity changed. Following attempts were correctly refused for insufficient ready SD space.
- This is the confirmed full-card stop, distinct from the earlier USB disconnect.

## Recording after deletion: 6dfeef90-8338-4862-88db-415aa80e5ca8

- After USB reconnect at 13:45:22, health reported PASS and 63.83 GB free. Journal beforeFiles=[] is consistent with the operator's deletion.
- Start 13:45:44.704; live 13:45:50.437; explicit End transition 14:06:34.669; idle 14:06:39.449 (4.78s End).
- ~20m50s start-to-End; one complete server preview, 1244.032s / 639,860,892 bytes (~20m44s).
- No recorded camera disconnect or publication restart during the actual recording interval. Phone journal is finalized with one `.insv` file and start/stop camera-time brackets (~1252.8s).
- End-of-recording reported ~43.23 GB free, about 20.6 GB used since the cleared-card start.
- Server file is named `2026-09-21T13-35-28-143Z-532e150a_events.jsonl`: it also contains failed pre-deletion attempts and waiting time. Do not mistake its file creation time for the actual recording start.

## Limits

ADB now works, but retained Android logcat starts around 15:07 UTC, after both recordings. The persisted diagnostic ring survives, but detailed original USB-controller/native/network exceptions cannot be recovered from the current logcat buffer. Camera temperature was never reported. No claim of camera overheating, specific bad hardware, verified full-length SD content for the deleted recording, or completely lossless network/sensor delivery is justified.

## Improvements to discuss, not implemented

1. Remaining-time-based readiness and prominent 10/5/2-minute warnings. Configurable planned duration/reserve; optionally a controlled End before exhaustion while capture authority remains valid. Never automatically delete footage. A 2 GB-only threshold admitted a one-minute recording.
2. Explicit `SD full`, `Camera USB lost`, `Checking SD state`, and `Live preview reconnecting` states, rather than generic ownership/join errors. Clear old errors on proven state changes; explain when End cannot control a disconnected camera.
3. Read-only interrupted-file reconciliation using same-camera identity/catalog evidence and explicit provenance. Distinguish interrupted/unverified, files discovered, finalized, and operator-deleted records. No synthetic stop authority or false finalization.
4. Improve camera-health timeout diagnostics and bounded retry policy without publishing from stale capture evidence. Existing automatic publication recovery worked, but one 5-second query timeout split an otherwise long recording's preview.
5. Persist bounded lifecycle evidence across app/phone restart: USB identity/port/power transitions, connection generations, exact publisher startup stage/network, health-query duration, storage reserve, and cleanup outcomes. Avoid credentials/raw SDK option dumps.
6. Group library items by master ID with actual capture boundaries and preview segments/gaps. Avoid tiny duplicate idle session entries and misleading earlier filenames.

Positive result: v66 recovered control after a genuine USB loss instead of the v65 permanent cleanup wedge, and the subsequent ~21-minute recording ended cleanly. This does not establish seamless SD ownership recovery or ignition-power robustness.
