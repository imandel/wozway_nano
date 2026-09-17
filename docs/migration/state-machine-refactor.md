# Serialized rig owner: refactor plan

Not started. This plans a change to how existing state is *sequenced*; it deliberately does not
change what the rig is allowed to do.

## Why

Four state machines already exist and are individually sound:

| Machine | Where | States |
|---|---|---|
| Connection | `CameraConnectionOwner` | idle, waking, connecting, connected, shutting down, shutdown, stopping, failed, release failed |
| Session | `SessionWorkflow` | idle, starting, active, ending, error |
| Capture | `MasterRecordingController` | preparing, recording, stopping, finalized, uncertain (+ lease, intent) |
| Publication | `Publisher` | idle, connecting, publishing, reconnecting, stopping, failed |

Every hardware defect found on 2026-09-17 was an *interaction* between two of them, not a missing
state:

- An End raced a republish retry, so a publication outlived the master it was checked against.
- An End cancelled an in-flight SD start, leaving the camera recording with no owner.
- A microphone-stop callback promoted a leaf event to a fatal publication failure.
- A process death desynchronised the camera from the journal.

Each was fixed individually: a lock around retry decisions, an uninterruptible start window plus
bounded self-reclaim, fail-fast plus higher-level republication. The pattern is the problem. Three
objects mutate one physical rig under their own locks, so correctness depends on every call site
taking the right lock in the right order.

The durable model itself is right and is **not** up for revision: record intent before mutating,
prove continuity before claiming ownership, never adopt or stop capture that cannot be proven owned.

## Goal

One owner sequences every mutation of the rig. Concurrency bugs become structurally impossible
rather than individually patched, and the guards become invariants checked at transitions.

Explicit non-goals: no new capabilities, no change to SD-before-live ordering, no change to what may
be adopted or stopped, no change to the wire vocabulary, no UI redesign.

## Target shape

A single actor owning camera, capture and publication:

- **One inbox.** Typed commands (`Connect`, `StartSession`, `EndSession`, `Sync`, `DeleteArchived`,
  `Format`, `Shutdown`, `Disconnect`) are queued and handled one at a time. No public method mutates
  rig state directly, so no call site can take locks in the wrong order.
- **One transition table.** `(state, command) -> (next state, effects)`, pure and exhaustively
  tested without a device. Refusals are values (`Refused(reason)`), not exceptions from three depths.
- **Effects at the edge.** SDK, media and journal calls run in an effect executor that reports
  completion back into the inbox. Long operations (SD start, format, sync) are states with their own
  entry and exit, not blocking sections inside a lock.
- **Discontinuities are inputs.** Camera lost, process restarted, capture unowned, publication lost,
  network changed: each is a named event the table handles, rather than a gap inferred afterwards.
- **One observable snapshot.** The current state, the pending command, held boundaries and the last
  discontinuity are published together, so diagnostics and the console cannot disagree.

## Migration

Each step keeps the app shippable and ends with a green suite. No step changes behaviour and
refactors at the same time.

1. **Name the states.** Extract the implicit rig state into one sealed type derived from today's four
   machines. Publish it alongside the existing state flows; nothing reads it yet. Tests assert the
   derived state matches the existing phases for every combination currently reachable.
2. **Write the table.** Implement `(state, command) -> (next, effects)` as a pure function with the
   existing refusal messages as its outputs. Test it exhaustively offline, including every refusal we
   rely on: SD not confirmed, capture not idle, cleanup unresolved, foreign serial, journal
   unresolved, boundary held.
3. **Route commands through the inbox.** `WozwayService.handle` enqueues instead of calling into
   three objects. The effect executor still calls today's `CameraOperations`, `Streaming` and
   `MasterRecordingController`. Behaviour is unchanged; ordering is now single-threaded.
4. **Delete the locks.** Remove `synchronized` blocks made redundant by the inbox, one object per
   commit, with the hardware-derived regression tests (End racing republish, End during start,
   interrupted start reclaim) as the gate.
5. **Model discontinuities.** Feed camera loss, publication loss, unowned capture and unclean restart
   into the inbox as events. The ad-hoc watchers added for diagnostics become their producers.
6. **Report one snapshot.** Diagnostics, the console and the notification read the actor's state
   instead of assembling three sources.

## Also worth folding in: one declared wire contract

The control relay rebuilds each message field by field. That silently dropped a `format_storage`
confirmation (the command was accepted and did nothing) and then the new diagnostics fields, both on
2026-09-17. Declare the wire contract once — validation and projection from a single description per
message type — so adding a field cannot be half-applied. Same rule as the transition table: state
the shape once, derive the behaviour.

## Risks

- **Churn against working code.** The rig has passed cellular, handover, sync, delete, format and
  power-cycle gates. Mitigation: no step changes behaviour, and every step is revertible alone.
- **Hidden ordering assumptions.** Today's correctness partly rests on call order inside locks.
  Mitigation: step 2's table is written from the existing code and tests, not from intent.
- **Long operations blocking the inbox.** Sync can run for hours. Mitigation: long work is a state
  with its own cancellation, never a blocking handler.
- **Test debt masquerading as safety.** 57 workflow and camera tests exist, but the four defects that
  motivated this were found on hardware. Mitigation: every hardware defect gets an offline
  regression test first (already done for three of the four).

## Done when

- One actor owns every rig mutation; no public method mutates state outside it.
- The transition table is exhaustive and tested offline, including refusals.
- The three hardware races have offline regression tests that fail against the old ordering.
- Diagnostics and console read a single snapshot.
- A full hardware pass repeats: SD-before-live, explicit End, handover, sync, archived delete,
  format, guarded shutdown and wake.

## Sequencing against the remaining work

Do this **before deployment**: after cutover the USB cable stops being a recovery path, and three
separate recoveries needed it on 2026-09-17. Do it **after** the remaining hardware gates
(endurance, long session), so the refactor is measured against a rig whose behaviour is known.
