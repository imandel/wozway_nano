# Server

```bash
bun install --frozen-lockfile
bun run build
bun run index.ts
```

`WIZARD_SERVER_PORT` defaults to `3002`, `WIZARD_SERVER_HOST` to `0.0.0.0`, and `RECORDINGS_PATH` to `./recordings`. Bind to loopback or use a private/authenticated deployment boundary; these changes do not introduce an authentication system.

## Local checks — no phone required

```bash
bun test
bun run typecheck
bun run build
bash -n scripts/process-segment.sh
```

Tests use temporary synthetic recordings and a loopback backend on an ephemeral port. They do not connect to a camera or the deployed backend. `zip`, `ffmpeg` and `ffprobe` must be on PATH; segment metadata uses Bun, not Python. `setup.sh` installs the system tools.

## Recording and session behavior

- Log initialization and appends are serialized per session. Each new log is created exclusively, with one header; an existing log is never truncated. Errors are reported rather than silently treated as successful hook writes.
- Device `idle`/`error` or a new streaming attempt finalizes the logical session. A control WebSocket disconnect alone does **not** end it or erase its video sync point. A reconnect reporting the same stream start time continues that session.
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
