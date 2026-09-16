{
  "id": "1a2a3cde",
  "title": "Remote SD card maintenance: archived-only delete, guarded format, camera Wi-Fi off on connect",
  "tags": [],
  "status": "closed",
  "created_at": "2026-09-17T14:14:11.987Z"
}

Wired the SDK APIs the operator pointed at: CameraFile.deleteMediaFiles and CameraSystem.formatSdCard, plus CameraSystem.closeCameraWiFi.

delete_archived_recordings removes only finalized masters with a verified sync receipt for the current archive base, together with their LRV proxies matched by directory, capture timestamp and sequence; unrecognized names match nothing. format_storage erases the card and requires the exact configured camera serial as confirmation. Both refuse without a connected, identity-verified, strictly idle camera (raw NOT_CAPTURE), no owned lease and a released media session; deletion verifies the camera no longer lists the files and format waits for an empty listing before journal entries are dropped. There is no per-path delete action and no force option.

Connecting now calls closeCameraWiFi best effort: a BLE wake boots the camera into its phone-pairing flow, which raises Wi-Fi and shows a failed-connection message on the camera screen. Failure to disable it never blocks the connection.

Fixed a real relay bug found on hardware: the server rebuilt commands field by field and silently dropped confirm, so format_storage was accepted and then did nothing. Added a server test asserting relayed commands carry exactly their own parameters and that a confirmation cannot ride on another action.

Hardware result: card formatted, free space 19,360,776,192 to 63,830,097,920 bytes, journal six entries to zero, camera still connected and idle. Archived-only deletion is unit tested but not yet exercised against real archived media.

Tests: 6 camera storage tests, an owner test for the Wi-Fi shutoff, Android command parse tests, server validation and relay tests. 149 Android JVM tests plus lint, 128 Bun tests, typecheck and build all pass. APK v61 installed twice with adb install -r, preferences and journal preserved.

Docs updated: VIEWER.md card section, android_app/wozway/README.md, docs/migration/acceptance.md. Uncommitted; no push or deployment.
