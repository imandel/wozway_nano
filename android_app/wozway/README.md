# `:wozway` â thin app shell

The only app module. Application ID remains `com.wozway.app`; same-signer
`adb install -r` preserves app data and preferences. The vendor-demo modules are removed.

- `WozwayService`: the one process-wide camera owner (foreground, `connectedDevice|location`, plus
  `microphone` while publishing). Local UI and
  remote commands call it; nothing else creates SDK sessions. Intentional stop stays stopped.
- `MainActivity`: status, manual connect/disconnect/stop, boot auto-start, battery exemption.
  It is also the USB-attach entry point (system-launched with permission; tick "Always open").
- `BootReceiver`: starts the service at boot when enabled; connecting waits for an allowed USB
  attach or explicit Connect. An explicit Disconnect/Stop service suppresses later USB auto-attach
  until the next accepted dashboard/local/debug Connect.
- `Prefs`: preserves the installed preference keys.

Implemented: control WebSocket, sensors, TTS and the initial [`:media` publisher](../media/README.md).
`Streaming` owns credential acquisition, preview and publication as one cancellable attempt;
start/stop/disconnect use that cleanup barrier. Missing microphone permission or microphone FGS
access is a startup error, never an implicit video-only fallback. `device_state` reports stream
status, first delivered camera timestamp and selected mic route.

Guarded phone management and fresh-install setup are implemented below. Management installation/
reboot, audible audio, sustained operation and preview Egress acceptance remain hardware/operator
gates; build/JVM tests are not physical acceptance.

Hardware so far (2026-09-15, Pixel 9a / X5): connect and disconnect through the service work;
first connect needed the USB permission dialog because the package changed. A slow answer to
that dialog produced a truthful `FAILED: Timed out waiting for 45000 ms`, not a stuck state.

## Sessions and Android-driven sync

- **Start session** (`start_stream`) applies the Android-selected SD profile and confirms an owned
  SD recording **before** publication. No SD confirmation means no publication. Callback/freshness
  guards stop publishing if SD recording can no longer be confirmed.
- Media startup failure, network loss, receiver loss and reconnect do **not** end the master.
  Retrying Start reuses the continuously owned recording instead of creating another file.
- **End session** (`stop_stream`) cancels/joins startup, fully releases media, then finalizes only
  the owned master. Failed media cleanup prevents SD stop. Duplicate End never force-stops.
- Disconnect, process death and ambiguous SDK acknowledgements revoke stop authority. External/
  recovered capture is never adopted or stopped. Uncertain capture needs manual camera reconciliation.
- Select **Next session SD quality** in Android: 8K30, 5.7K30 or 5.7K60, subject to camera support.
  Changes are refused unless fresh camera and session state are idle.
- Keep camera USB connected and tap **Sync recordings** in Android. In v67, explicitly requested
  uploads follow Android's normal routing, including VPN, metered Wi-Fi and cellular. Large uploads
  can consume substantial mobile data. Finalized, not-yet-acknowledged masters are copied sequentially.
  Pause/network loss retains archive progress; tap Sync again to resume. Receipts are archive-address-
  specific. No automatic uploads, forced Wi-Fi routing, VPN bypass or SD deletion.
- Card maintenance is explicit and remote: `delete_archived_recordings` removes only masters this
  rig archived and verified (with their LRV proxies), and `format_storage` erases the card but
  requires the exact camera serial as confirmation. Both refuse unless the camera is connected,
  identity-verified and strictly idle with no owned capture, and the media session is released.
  The camera confirms the files are gone before any journal entry is dropped.
- Connecting turns the camera's own Wi-Fi radio off (`closeCameraWiFi`). A Bluetooth wake boots the
  camera into its normal phone-pairing flow, which raises Wi-Fi and then reports a failed connection
  on the camera screen; this rig uses USB, so the radio is only heat and battery. Failure to turn it
  off is logged as best effort and never blocks the connection.
- Dashboard controls include Start/Resume live, End session, idle-only quality, explicit recording sync and guarded card maintenance. There are no independent SD Start/Stop controls.

The atomic private journal is metadata, not stop authority. Native camera-clock samples retain their
unknown SDK units and phone-query bracket. The first publication timestamp links into the master
manifest; this is not frame-exact Egress alignment. Transfer uses bounded 4-MiB chunks and chunk/
whole-file SHA-256, without staging a full master on the phone.

**Hardware verification (2026-09-16, Pixel 9a / X5):** corrected APK installed with `adb install -r`;
existing finalized journal retained through update and reboot. Android quality selection exercised
and restored to 8K30. SD was confirmed before publication; the viewer received both fisheyes at
1280Ã640/~30 fps in the initial sample. Explicit End released media before owned SD finalization.
A forced local SFU outage produced live â reconnecting â live while retaining the **same** SD
recording. A separate publication startup failure also retained SD until explicit End.

Android sync correctly refused an active VPN. After explicitly pausing Tailscale, the local Sync
button copied **five masters / 2,590,774,983 bytes**. Pause at 281,018,368 committed bytes and resume
of a 1,489,293,661-byte file passed. All five whole-file SHA-256 values were independently checked
on the archive; all originals remained in the camera inventory. Pending sync reached zero. Both
3840Ã3840 HEVC lens tracks and stereo 48-kHz AAC were present; a complete two-lens decode of one
21-second master passed. The prior HTTP framing failure was resolved by closing every source socket,
not reusing surplus response bytes. Protocol errors are sanitized.

Received phone-audio energy is now nonzero, but **audible bidirectional audio**, sustained cellular/
background/thermal operation and Egress acceptance remain separate gates. SDK power/status data
are not measured power consumption; SDK 2.1.5 exposes charging status, not a charging on/off setter.

Tailscale boot recovery was configured with Android Always-on VPN, lockdown **off**, and battery
optimization exemption. A real reboot returned Tailscale and paired ADB without opening Tailscale.
Earlier sync versions rejected VPN and required direct unmetered Wi-Fi. That policy was exercised
with Tailscale restored afterwards. **v67 supersedes it:** the user authorized normal Android routing
for sync, including Tailscale and cellular; no network-specific socket factory or forced DNS is used
for archive uploads. Tailscale need not be disabled. The USB camera's local HTTP source remains a
separate no-proxy, non-reused connection.

## Command API

Every operation is a `Command` (`connect_camera`, `disconnect_camera`, `start_stream`, `stop_stream`,
`shutdown_camera`, `speak`, `stop_service`, `set_recording_profile`, `sync_recordings`,
`cancel_ingest`, plus read-only health/catalog/clock commands) handled by `WozwayService.handle`. Sources:

- Dashboard: control WebSocket `command` messages via the Bun server (existing protocol).
- Local UI: `MainActivity` buttons.
- USB attach: `connect_camera` from the system launch.
- Debug builds only, for ADB and tests:
  `adb shell am broadcast -n com.wozway.app/.DebugCommandReceiver -a com.wozway.app.DEBUG_COMMAND --es action connect_camera`
  and configuration `--es server_url ws://host:3002 --es stream_path live/stream
  --es shared_secret <rig-key>` (do not save real keys in shell history or commit them).

Publishing requires the matching Bun `WIZARD_SHARED_SECRET` and `LIVEKIT_*` configuration; see
[server configuration](../../server/README.md). The phone sends the shared key as a Bearer header
on credential requests and control upgrades. Setup saves only after the service is fully stopped
and cleanup has joined; then explicitly Start service. There is no stop/change/restart race.
Release builds require HTTPS/WSS; local cleartext testing is enabled only in debug builds.

Verified 2026-09-15 with a local Bun server: dashboard `disconnect_camera` / `connect_camera` / `speak`
reached the dispatcher and `device_state` transitions came back. Server fix in the same change: the
server now sends `ping` itself (a quiet device was dropped after 15 s), and SIGTERM shutdown is bounded.

## Remote camera wake

`connect_camera` now wakes the configured **X5** over Bluetooth if its SDK USB interface is absent,
waits for enumeration and connects over USB. Configure the full serial once using the debug
configuration entry (`--es camera_serial <full-serial>`); the rig's previously verified serial has
been saved. This is not a scan-and-connect-to-any-camera feature. Bluetooth must be on and the
Nearby devices grant must include advertising. USB-only connections do not require BLE.

The same owner covers wake, USB startup and cleanup. Disconnect/Stop service cancels the sequence
and suppresses late USB auto-connect persistently; explicit Connect re-arms it. The wake change
added no recording or power-off operation; idle-only shutdown is now a separate command below. [SDK details and hardware evidence](../camera/README.md#x5-wake--usb-connection).

Verified 2026-09-16 after `adb install -r`: dashboard wake â USB connection in **13.6 s**, full camera
identity validated, no advertiser remaining, no duplicate USB owner. **56 JVM tests** and
camera/app lint passed. Hardware Stop-during-wake remains untested; cancellation/late callbacks
are covered by JVM tests. Preview/audio acceptance remains separate.

## Remote camera shutdown

Send `{"type":"command","action":"shutdown_camera"}` through the authenticated control WS, use
the local **Shut down camera (idle only)** button, or the debug receiver's same action.

- Requires an existing connection; never wakes the camera simply to shut it down.
- Checks fresh identity/power/storage and capture-idle state, stops and joins media, checks again,
  then sends the SDK shutdown command. Recording, saving, unknown status or failed cleanup refuse
  power-off. No implicit stop-recording and no force flag.
- Reports `shutting_down â shutdown` only after USB disappearance and successful SDK release.
  Pre-command refusals report an error while retaining the connection; uncertain post-command
  outcomes are failures, not success. [Safety details](../camera/README.md#guarded-camera-shutdown).
- The phone service/control WS remains running. Auto-attach is suppressed until accepted explicit
  Connect; `connect_camera` uses the existing BLE wake. Disconnect/Stop service only release the
  connection, not camera power. X5 has no supported dedicated low-power mode in SDK 2.1.5.

Installed with data preserved on 2026-09-16. Dashboard **disconnected-camera refusal** passed.
**79 Android JVM tests**, **30 Bun tests**, TypeScript checking and camera/media/app lint pass.
No physical shutdown/wake cycle yet: the phone was charging on AC, with no camera USB interface.

## Sensors and speech

`Sensors` emits `sensor_update` with IMU (accel/gyro/mag) at 20 Hz â the previous app sent one
message per sensor event, ~150/s â and GPS at 1 Hz when granted. `Speech` emits `speech_event`
(`started`/`done`/`error`). TTS now respects the selected media volume, including mute; it no
longer silently raises it to 80%. Remote `set_volume` changes only Android's media stream, not
alarm/ringer/DND or Bluetooth communication volume.

**TTS engine recovery (v70).** On 2026-10-14 the Play Store updated Google's speech engine in the
middle of a drive. Android stopped the engine mid-phrase; that phrase never finished and every later
phrase failed instantly until the service restarted, because a `TextToSpeech` does not reconnect
itself. `Speech` now replaces the engine when it refuses a phrase and retries that phrase once.
Phrases sent while an engine initializes wait for it (previously they failed instantly); an engine
that has not initialized within 10 s is abandoned. A phrase lost with the old engine, or one that
still cannot be spoken, reports `error` instead of staying silent. A phrase replaced by a newer one
(`QUEUE_FLUSH`) reports nothing, as before. `SpeechTest` covers the recorded failure with a fake
engine; Android's engine binding itself is not exercised by JVM tests.

GPS: Android 14+ only allows the `location` foreground-service type from an eligible state
(visible activity, device owner, â¦). The app therefore requests **background location ("Allow all
the time")**, which lets GPS run regardless of the service type; the location type is still used
when permitted. Without the background grant a true background start reports `GPS: pending`.
Verified: cold background start with the screen off (process killed, started by ADB broadcast)
delivered IMU 20 Hz + GPS 1 Hz + camera connected; TTS events verified over the dashboard path.

## Device owner (optional, one-time)

`DeviceAdmin` is declared so the phone can be provisioned with
`adb shell dpm set-device-owner com.wozway.app/.DeviceAdmin`. No factory reset is needed: remove the
Google account, run the command, add the account back. It unlocks remote reboot, silent updates and
permission grants; `clearDeviceOwnerApp()` reverses it. The rig phone was provisioned this way on 2026-09-15 and runs without any Google account, so Play-distributed apps (Tailscale, WebView, TTS engine) must be updated by sideloading.

**Correction (2026-10-14):** having no account did not stop Play updates. After the phone had been
off for weeks, the Play Store updated ~30 preinstalled Google apps (including the TTS engine) during
a session. The Play Store is now disabled on the rig phone: `adb shell pm disable-user --user 0
com.android.vending` (undo with `adb shell pm enable com.android.vending`). Update Google apps
deliberately, while idle. Android OS updates are separate and were not changed.

## Setup and guarded phone management (2026-09-16 implementation)

Fresh installs open **Rig setup**: WSS server origin, rig key, full expected camera serial
(`[A-Za-z0-9]{7,64}`), and `namespace/name` stream path. Rig key and serial inputs are masked,
excluded from autofill/saved view state, and the dialog blocks screenshots. Blank key preserves
an existing key. Existing legacy preference keys, boot settings, sync receipts and journals are
preserved; nothing uninstalls/resets app data. WSS origins cannot contain userinfo, query,
fragment or a path; debug alone permits WS. APK updates **always** require HTTPS, even in debug.

End a session explicitly, pause sync and **Stop service** before saving setup. Saving is rejected
while a service exists, while asynchronous cleanup is unfinished/failed, or while the journal
contains any non-finalized/uncertain record. No auto-restart, queued config or automatic SD stop.
Debug configuration uses the same boundary (it no longer modifies preferences during capture).

Authenticated control commands use exact top-level fields; extra fields/coercions are rejected:

```json
{"type":"command","action":"collect_diagnostics"}
{"type":"command","action":"set_volume","percent":40}
{"type":"command","action":"reboot_phone"}
{"type":"command","action":"update_app","releaseId":"operator_staged_release_60"}
```

- `set_volume`: device owner required, integer 0â100, media stream only, Android min/max enforced;
  fixed-volume devices refuse. No bypass of safe-volume, DND or audio-focus policies.
- `collect_diagnostics`: sends a bounded `<64 KiB` `type: diagnostics` message on the existing
  authenticated control connection. It contains allowlisted phases, version/device-owner status,
  `micRoute`, configured route and a 128-entry allowlisted operational-event ring. This is **not**
  logcat, an SDK dump, preferences, microphone recordings, serials, keys, URLs or exception text.
  Backend logs metadata only. Route selection is not proof of audibility or physical input routing.
- Reboot/update: device owner, fully released media, workflow `idle`, no camera operation/sync,
  loaded/reconciled journal with only finalized entries and no owned recording. A connected
  camera must pass serialized **fresh identity + IDLE** checks, including after media cleanup.
  Disconnected is not presumed safe: only the most recent explicitly idle successful release/
  guarded camera shutdown **in this service lifetime** can authorize it. Process restart loses
  that proof. Never wake solely for reboot/update; never adopt recovered/unowned capture.
- APK is staged/verified before cleanup; idle proofs repeat after download. Camera/media/ancillary
  cleanup must succeed before platform reboot or PackageInstaller commit. There is no End-session
  or SD-stop call in this path. Management holds an exclusive reservation; concurrent commands
  (including Stop) are refused, not queued. Service destruction cancels the HTTP call and joins
  the file writer before its configuration boundary can reopen. No automatic retry/forced update.
- `management_result` reports `action`, `status` (`accepted/completed/refused/failed`) and a bounded
  generic `code`; no server-provided exception strings. `accepted/install_committed` is not an
  installation-success claim. Own-package replacement now reconciles a bounded durable install
  intent against installed package/version/signer pins and can report `completed/installed_verified`
  without restarting camera/media/service (see follow-up below). Network failure can still delay
  delivery. If installation needs user action it is refused/abandoned, not launched as an unattended prompt.
  Successful commit retains the reservation until its matching installer callback/process exit;
  a fast or stale callback cannot release another command's reservation.

### Operator-staged release contract

Only the configured backend origin is used, with `Authorization: Bearer <rig key>`:

- `GET /api/device/releases/{releaseId}` â exactly `releaseId`, `packageName`, integer
  `versionCode`, integer `sizeBytes`, 64-hex `sha256`.
- `GET /api/device/releases/{releaseId}/apk` â APK bytes. Release IDs are
  `[A-Za-z0-9_-]{1,80}`; there are no caller-selected URLs and **no redirects**.
- Metadata â¤8 KiB; APK 1â256 MiB with exact length and SHA-256. Validate archive package is our
  own `com.wozway.app`, version matches metadata and strictly increases, and the APK's current
  signing-certificate set exactly equals the **installed app's** set. Signer rotation is not
  implicitly trusted. Revalidate before own-package `PackageInstaller` commit.
- Backend provisioning is an explicit operator action (`DEVICE_RELEASES_PATH`); an absent
  staged manifest/APK simply refuses the command. Never download from a supplied external URL.
- No install/uninstall, signature swap, device-owner provisioning or reboot is run by builds.
  Do **not** replace an existing debug-signed install with an unrelated release key. Preserve its
  trusted signer or leave remote updates unavailable; never uninstall to work around this guard.

### Optional private release signing

Normal `:wozway:assembleDebug` and unsigned `assembleRelease` do not require secrets. To build a
signed artifact explicitly invoke `:wozway:assembleSignedRelease`. Missing/incomplete signing
configuration fails closed. Provide `WOZWAY_KEYSTORE`, `WOZWAY_STORE_PASSWORD`, `WOZWAY_KEY_ALIAS`,
`WOZWAY_KEY_PASSWORD` through a private environment, or set `WOZWAY_SIGNING_PROPERTIES` to a file
**outside this working copy** containing `KEYSTORE`, `STORE_PASSWORD`, `KEY_ALIAS`, `KEY_PASSWORD`.
Do not save secret values in shell history or this repository. No credentials are bundled.
The keystore must itself use an **absolute path outside the working copy**, checked both lexically
and after symlink resolution; relative/in-repo keystore paths are refused for signed releases.
`WOZWAY_VERSION_CODE` optionally supplies a release version â¥60 (default **61**); the device still
requires it to be greater than its installed version. This task only builds; no deployment.

### Local validation and remaining gates

The implementation was exercised with JVM tests, debug assembly and app/media Android lint,
including invalid config/metadata/signers/commands, diagnostic redaction/bounds, concurrent
boundary acquisition, fresh rechecks, cleanup failures and cancelled transfer/writer joining.
The missing-signing-input task failed as intended. See `build/management-build.log` and
`build/signing-fail-closed.log` for local output (generated, not committed).

No management reboot, APK installation, physical device, ADB or audible test was performed by
this implementation worker. Needed operator gates: existing-signer preservation, staged invalid/
valid APK refusal/acceptance, package-installer results, reboot with fresh/released proof, setup
through stop/destroy/restart, and audible phone/BT bidirectional/PTT/TTS/focus tests. After a
platform/cleanup refusal that already released ancillary sensors/TTS, explicitly Stop/Start
service to restore them; never restart automatically across an unresolved camera release.

Final local verification for this implementation: **135 JVM tests passed** (camera 82, app 42,
media 11), debug APK and **unsigned** release APK assembled, app/media debug + release lint
completed with **0 errors** (existing/style/platform warnings remain). Sixteen added app/media
checks cover management/config/transfer/route safety. Optional signed release without private
inputs refused as intended; no trusted release key was supplied and no signed-install gate was run.

### OTA replacement reporting follow-up

Before PackageInstaller commit, one atomic â¤4 KiB record in app-private **no-backup** storage saves
nonce, installer session ID, own package, expected version, installed signer SHA-256 pins, creation
time and bounded report bookkeeping. It contains no keys, server URL or capture authority.
Callbacks must match nonce **and** session ID. A callback status alone never qualifies success:
`completed/installed_verified` requires the currently installed own package, exact expected
version and exact current signer set. Pending session â `accepted/install_pending`; absent or
ambiguous outcome â `accepted/install_outcome_unknown`; installation rejection â `failed`.
Intents older than 24 hours (or future-dated) cannot qualify a later installation as completed.

`MY_PACKAGE_REPLACED` and matching installer callbacks reconcile in the new process. With no
running service, a **result-only**, authenticated control WebSocket gets at most seven seconds to
send the report and close. All inbound commands are ignored. It starts **no foreground service,
camera, media, sensor or installer operation**. An already-running service uses its existing
control connection; the next explicit service/control reconnect can also reconcile. Each outcome
has a persisted maximum of three delivery attempts; no old install/reboot/Start command is replayed.
The current backend protocol has no per-message ACK, so a successful socket send/close does not
erase evidence or claim dashboard delivery. Network-unavailable reports remain bounded/best-effort.

**Migration caveat:** an older v60 updater cannot retroactively write this intent. Updating that
binary directly to v61 reports `accepted/install_outcome_unknown_no_intent`, not fabricated
completion. For the parent's positive 60â61 OTA gate, build outputs include a same-version v60
baseline containing this persistence fix and a v61 target:

- `build/outputs/ota/wozway-baseline60-debug.apk`
- `build/outputs/ota/wozway-candidate61-debug.apk`

Both signatures verify and their certificate pins match each other (normal developer debug
signing); installed-device signer verification remains the parent's responsibility. Default
version is 61; `WOZWAY_VERSION_CODE=60` remains supported solely for the parent-controlled baseline
refresh. **This worker did not install either APK or run any physical test.**

Follow-up validation: **50 app JVM tests passed**, including eight new durable-identity, process-
roundtrip, wrong signer/version/package, callback nonce/session, expiration, malformed record and
bounded-report tests. Debug and unsigned-release builds passed; debug/release app lint has zero
errors. Opt-in signing rejected both relative and absolute in-repo keystore paths; normal debug
assembly still passed with intentionally invalid optional signing settings. Evidence:
`build/update-followup-build.log`, `build/update-baseline60-build.log`,
`build/update-signing-path-check.log`, `build/update-debug-signing-independence.log`.
Actual OTA/process-replacement delivery and audible/physical acceptance remain parent-run gates.

## Connection-safe updates (v64)

For an authorized paired-ADB debug update, use `bun android_app/tools/update-phone.mjs <device> <apk>`
from the repository root (set `JAVA_HOME` to a working JDK). It preserves the **pre-maintenance**
connection intent, checks signer/data/cleanup, and does not report camera readiness until identity
and fresh IDLE health are verified. Explicitly disconnected cameras remain disconnected. It never
starts capture. Historical uncertain records require an explicit flag and remain unchanged; the
stricter in-app OTA journal guard is not relaxed.

OTA maintenance no longer overwrites explicit-stop preferences. A matching verified installation
can restore opted-in connection intent once, within 15 minutes, for an already-present camera.
Old/unrelated install records, explicit Stop, missing USB, busy owner/media or unverified identities
cannot resume it. No capture authority is restored. A service-instance cleanup receipt distinguishes
actual joined release from merely seeing the service disappear.

See [v64 evidence and qualification limits](../../docs/migration/connection-reliability-2026-09-21.md).

## v66 bounded USB reconnection candidate (not yet deployed)

With connection intent enabled, one camera present for two stable seconds can trigger a USB-only
control connection. The service makes at most three attempts per fault episode (2/5/15-second
backoffs); USB chatter does not reset that budget. Thirty connected seconds or an accepted manual
Connect re-arms it. Timed recovery holds the wake lock; absent USB and exhausted retries do not.
Intentional Disconnect, Stop service, End, maintenance and unresolved native/media release block
recovery. Identity is still pinned to the configured serial; no BLE wake occurs automatically.

Connection replacement synchronously revokes old capture authority. Fresh health is queried on
the new connection, but it does **not** adopt SD capture or an old journal. Camera loss ends the
publication retry loop with an explicit error; network-only publication recovery still retains its
existing continuous-capture checks. End never reports finalization without valid stop authority.
A genuinely unreleasable SDK requests attention/restart instead of clearing safety flags. The old
v65 stuck process requires explicit operator-authorized process recovery after confirming the
camera is not recording; normal update safety checks must not be bypassed silently.

Unit tests and a successful build are not physical fault qualification. Camera-only unplug/return,
repeated chatter, screen-off recovery, End/Disconnect during retry, wrong serial, and a longer actual-
rig recording remain required. See the [incident record](../../docs/migration/session-drop-2026-09-21.md).

## Phone session log and direct R2 archiving â v71 (2026-11-28, built, not installed)

After DigitalOcean deleted the droplet (and every server-side session log with it), the phone keeps
and archives its own data. Built and tested; not yet on the rig phone. APK:
`~/.local/share/wozway-tests/data-safety-20261128/wozway-v71-data-safety.apk`
(SHA-256 `49e8669e427daf2f9125e926af9f427dde668e6388314cff357f64caf42fd1e6`). Also contains the v70 TTS
engine recovery.

- **`PhoneSessionLogs`**: while an SD recording is owned, every `sensor_update`/`speech_event` the
  phone produces is appended to `files/session-logs/open/phone-log_<recording>_<opened ms>.jsonl`, with
  phone wall time, `elapsedRealtimeNanos` and `sent` (whether the control socket accepted it â not
  server receipt), plus control-connection and session-phase markers. Buffered, flushed every second.
  The part closes (`ready/`) when the recording ends; a service restart closes the old part and starts
  a new one. Writing stops with a marker below 512 MB free storage. Uploaded parts move to `archived/`
  and are deleted 30 days later; unuploaded parts are never deleted.
- **`ArchiveUploader`**: client for the gateway's import protocol (same as `/upload.html`). One read
  for per-part SHA-256, then only parts R2 lacks; renews the hour-long upload capability with the rig
  key; confirms an identical file already uploaded from a laptop instead of re-sending; refuses to send
  bytes that no longer match their checksum. The gateway origin comes from the server's
  `archive_config` message and is stored in prefs.
- **`MasterIngest`** now uploads SD originals straight to R2 (no server staging, no server disk limit).
  The camera-read checksum manifest is saved per file, so an interruption does not re-read the card.
  Synced receipts are per archive origin.
- **Automatic sync** (`AutoSync`, switch on the phone screen, default on): every minute, starts the same
  guarded sync when the session workflow is idle and media released, at least 10 min after the last
  session, the camera connected with fresh IDLE health, nothing owned or mid-transition, the phone
  charging, the network unmetered, and finalized unarchived recordings are still on the card.
  Historical "uncertain" journal entries do not block it (they would have, permanently, on the rig
  phone — caught in a pre-install audit). Recordings whose files are gone from the card are skipped
  and counted, not retried forever. Phone-log uploads wait until no session is running. Failures back off 5 min â 2 h. An automatic sync stops on a
  metered network. **Start session pauses an automatic sync and starts** (it waits up to 20 s for the
  pause); a manual sync still requires Pause sync, as before.
- The phone screen shows phone-log and SD-archive status.

Validation: 265 JVM tests (camera, media, app) including new `ArchiveUploaderTest` (a Kotlin model of
the gateway protocol: multi-part, resume after a dropped link, expired capability, laptop duplicate,
changed source, bad receipt, safety checks, the gateway's import-id formula), `PhoneSessionLogsTest`
(no logging outside a recording, sent/unsent samples, restart parts, stray closing â which caught a real
bug â low storage, upload/prune), and `AutoSyncTest`; media/app lint 0 errors. Server side: 306 tests.
**Not yet exercised on the phone, camera or real Wi-Fi/cellular transitions.**

## Any X5 camera — v72 (2026-12-02, installed)

The phone no longer requires a configured camera serial: **any Insta360 X5 connects over USB.** Identity
moved from the phone to each recording:

- Every journal record keeps the serial of the camera that made it. The capture lease is bound to that
  serial: if a different camera answers during an owned recording (even on the same connection), authority
  is revoked and the record becomes uncertain — the other camera is never stopped or finalized.
- SD sync, "Delete archived recordings" and automatic sync only touch recordings made by the camera that
  is connected (its card holds their files); others count as "not on this camera's card".
- Formatting is confirmed with the **connected** camera's serial and drops only that camera's journal
  records.
- Bluetooth wake targets the last camera that connected over USB (`pref_last_camera_serial`, learned
  automatically); the Rig setup serial is optional and only seeds wake before any camera has connected.
- The guarded updater (`android_app/tools/update-phone.mjs`) compares the camera before and after an
  update instead of a configured serial; `--server-url=wss://host` repoints a phone whose configured
  server is gone (ADB-only preflight, server preference changed while stopped and released).

Installed on the rig Pixel over Wi-Fi ADB with the guarded updater (journal byte-identical, configuration
unchanged). Camera `IAHEA2511WE4TS` then connected, fresh IDLE health, nothing owned. All 41 earlier
recordings are from `IAHEA2501KSJW4`, whose card's whereabouts are unknown. Tests: 270 JVM (new
`AnyCameraTest`, per-camera formatting), lint 0 errors. APK
`~/.local/share/wozway-tests/any-camera-20261202/wozway-v72-any-camera.apk`
(SHA-256 `1141b3d6880cdb19b5e2fbdf43c8ab37b4b6cfe2bb169253af656b5065998aca`).

## Camera on auto — v73–v78 (2026-12-02, installed: v78)

Every session start now puts the connected X5 on **auto exposure and colour** before recording
(`AutoImaging`, applied in `InstaCameraControls.applyProfile`): exposure program AUTO with ISO 0 and
shutter 0/0 (the SDK's auto values), auto white balance (0), EV 0, a low explicit ISO ceiling raised to
the camera's maximum (0 = no ceiling is left alone), Log/Flat colour back to Standard, i-Log off. Only
changes are written, each after re-proving idle. Stabilisation (FlowState), per-lens exposure, HDR and
field of view are reported but not changed. A refusal is reported (`imagingWarning`) and **never blocks
the session**. Commands `read_camera_settings` / `apply_camera_auto` (idle only; console Setup and phone
screen buttons) read or apply the same without a session; results reach the console as `imaging`,
`imagingSummary`, `imagingWarning` in `camera_status`.

SDK facts learned on the real camera (each cost a build): per-mode settings are unreadable until the app
**sets** the lens type and capture mode (fetching is not enough: "Lens type/Capture mode not selected"), so
both are now always set before use; EV is declared Double but returned as Integer; setting only the
program keeps a fixed shutter and reads back as SHUTTER_PRIORITY.

Camera `IAHEA2511WE4TS` was found locked at **manual, ISO 3200, shutter 1/400, white balance 4000K**;
after `apply_camera_auto` it reads AUTO, ISO 0, shutter 0/0, WB 0, Standard colour, no warning. Left as
found: HDR on, FlowState off, per-lens exposure off, FOV MEGA_VIEW. Not yet exercised: the automatic
application at a real session start (the camera had no SD card). Server: commands allowed, imaging fields
validated, and v71's `checksumming`/`uploading` ingest phases accepted (they were being rejected, which
would have hidden camera status from the console during uploads). 275 JVM tests, 324 server tests.
APK `~/.local/share/wozway-tests/camera-auto-20261202/wozway-v78-camera-auto.apk` (SHA-256 `a56a87ea5f1aa96594506a25ed113756598f71531e071c2d14857713a1f05960`).

**v79 (installed):** the rig settings also turn **per-lens exposure on** (`INDIVIDUAL`: road and cabin differ by
several stops; the cost is a brightness seam where the lenses meet in the stitched Sphere view only) and
**HDR video off** (HDR blends exposures and ghosts on motion at 15–35 mph). Both are read back; a setting
written but not taken is reported. Camera `IAHEA2511WE4TS` now reads AUTO, ISO 0, shutter 0/0, WB auto,
Standard colour, per-lens exposure INDIVIDUAL, HDR off. 276 JVM tests. APK
`~/.local/share/wozway-tests/camera-auto-20261202/wozway-v79-rig-camera.apk` (SHA-256 `a38820e2903c2aa6f6b2afa245ed8c502da82e791d227f22cb3d68f312f3aeba`).

## Recovery after an app crash — v80–v82

On 2 Dec 2026 the app died once (SIGSEGV in LiveKit 2.28.2's WebRTC audio path, `WebRtcAudioRecord.nativeDataIsRecorded`,
on the first microphone buffer of a session) in 1 of about 20 session starts. The camera kept recording to SD, but
nothing restarted the app, and a restarted app refused to touch a recording it could not prove it owned.

- **v80:** the console's camera-settings line shows the read-back from session start, not only from the buttons.
- **v81–v82:** the service is sticky, so Android restarts it after a process death (measured: 2 s). Explicit stops
  stay stopped. A journal record that was `recording` when the process died is marked
  `Interrupted: the phone app restarted while recording`. Once the camera reconnects, the app takes it back only
  when the camera proves it is the same recording: the same serial, still recording, a readable quality that matches
  (unreadable counts as unknown), and the camera's own elapsed recording time (`captureTime`, seconds) within
  −20/+2 s of the time since the phone started it. Anything else rules it out (unowned, as before); an unknown
  capture state or a callback during the check is retried. The session then resumes through the normal Start path,
  which reuses the owned recording. Automatic resumes are limited to 3 per 30 min; past that the recording is still
  taken back, so End works.
- **Measured on the rig:** a SIGSEGV mid-session meant the app restarted in 2 s, the camera reconnected in 6 s, the
  recording was taken back in 7 s and the live view was back in 11 s. End finalized the same recording (1 file, no
  gap). Then 15 consecutive sessions ran clean. 280 JVM tests. APK
  `~/.local/share/wozway-tests/crash-resume-20261202/wozway-v82-crash-resume.apk` (SHA-256 `78ce9ea3262bd62bec3bbb747bae8f7ad87726a038979f6dd9c3279a89331a20`).
