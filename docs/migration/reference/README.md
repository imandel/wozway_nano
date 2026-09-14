# Android integration references

Only the two useful media adapters and their shared helpers remain from the prototypes. **These are reference source, not an application module, a standalone build or production-ready components.** The camera services, diagnostic publishers, custom SDP bridge, transports, network gateways and browser instrumentation are archived, not dependencies of this directory.

| File | What to reuse |
|---|---|
| [RtcCameraSource.kt](RtcCameraSource.kt) | Packed camera H.264 → hardware MediaCodec decoder → SurfaceTexture, with live-cadence priming, fresh-IDR gating and camera-clock timestamps. |
| [PinnedBaselineEncoderFactory.kt](PinnedBaselineEncoderFactory.kt) | The tested fix for Pixel hardware H.264 profile/level disagreement with SDP. Uses the existing WebRTC encoder, not a custom codec. |
| [AnnexB.kt](AnnexB.kt) | The original Annex-B helpers and logging type used by the camera adapter, extracted without the old RootEncoder dependency. |

The adapters are copied unchanged from the tested sources. Package names are intentionally left as historical references (`com.wozway.rawprobe` and `org.webrtc`); do not create another probe app just to use them.

## Integration boundaries

- `RtcCameraSource` assumes the tested **1664×832 recording proxy** and Android API 29+. Feed the SDK's encoded `VIDEO` callbacks and their camera timestamps into `offer`; supply `requestStreamIframe()` through the owning camera controller.
- In the tested publisher, WebRTC's `SurfaceTextureHelper` fed its `VideoSource`; `adaptOutputFormat(1280, 640, 30)` yielded 1248×624. The decoder dimensions are not the encoder output dimensions. Preserve both fisheyes when adapting.
- `PinnedBaselineEncoderFactory` accesses package-internal APIs in **`io.github.webrtc-sdk:android:144.7559.15`**. It selects a hardware AVC encoder and requests Baseline, level 3.1, no B-frames; SDP advertises `42001f`. A different streaming SDK may bundle a different WebRTC version. Use its supported encoder configuration where possible; do not add a second conflicting WebRTC AAR or ship a fork by default.
- Recheck emitted SPS when integrating. The tested publisher required profile byte 66, constraint byte 0 and level ≤31 before forwarding encoded pictures. Selecting the factory alone does not validate the bitstream.

## Do not carry diagnostic shortcuts into production

- The decoder currently logs failures instead of propagating them to an owner. Wire failures into cancellation/cleanup and truthful state reporting.
- Its bounded thread join is not proof of complete teardown. Make decoder/texture ownership and shutdown completion explicit in the shared controller.
- Review timestamp reset/discontinuity and queue/reference recovery across reconnects. Existing successful short trials are not exhaustive lifecycle coverage.
- Replace per-frame diagnostic logging with bounded normal observability. Codec selection, dimensions and capability assumptions require validation on the intended device.
- The decoder is not a camera owner, SD-recording controller or publisher. Keep those responsibilities in the supported SDK integration; do not recreate the retired lab services around these files.

See the [migration plan](../README.md) and [evidence](../findings.md) before integration. No new media acceptance is claimed by this cleanup.
