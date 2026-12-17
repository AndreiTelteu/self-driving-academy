# Telemetry

This document is the source of truth for the planned **telemetry, opportunity
and metrics** layer of SHUTO / EDENFALL. It describes what must be recorded,
how evidence is identified and filtered, how segments are stored, how live
telemetry reaches learning, and how service, behavior and comfort metrics are
computed.

Related documents: [Architecture](ARCHITECTURE.md) for the 120 Hz fixed loop and
composition root, [Data formats](DATA_FORMATS.md) for pack/manifest
conventions, [Parameters](PARAMETERS.md) for the catalog, [Profiles](PROFILES.md)
for profile versions and rollout, and [Learning](LEARNING.md) for how evidence
becomes candidate updates.

## Status

`Status: Partial` — PBI 291 implements the pure telemetry foundation in
`src/sim/telemetry.js` and `src/sim/segments.js` (`tests/telemetry.test.mjs`):
a bounded 20 Hz fixed-tick sample recorder, frozen segment headers/lifecycle
(`OPEN`/`CLOSED`/`INCOMPLETE`) with close reasons and segment-ID
deduplication, an artifact filter with explicit usable prefixes/completeness,
vehicle-class normalization with `CAPABILITY_LIMITED` lower bounds and bounded
snapshot/restore contracts. PBI 292 adds the pure bounded opportunity registry,
cumulative denominators, monotone eligibility/reaction windows, observability
classification and pure read model in `src/sim/opportunities.js`
(`tests/opportunities.test.mjs`). PBI 299 adds the pure metrics service in
`src/sim/metrics.js` (`tests/metrics.test.mjs`): independent service, behavior
and comfort accumulators with bounded fixed-tick windows, closed unavailable
reasons (`NO_DATA`, `NO_EXPOSURE`, `NOT_CERTIFIED`, ...), shared
`deriveComfortIntervals` derivation from catalog thresholds, structural
`historyScans: 0` snapshots and pure KPI/mission adapters. PBI 339 adds the
pure segment compaction and storage service in `src/core/segment-storage.js`
(`tests/segment-storage.test.mjs`): incremental 20 Hz compactor (every 6 ticks
at 120 Hz), 4 KiB chunks / 64 chunks / 4 MiB, exact-tick discrete/opportunity
events, manifest/event-chunk/seal rows with FNV-1a 64 digest verification,
bounded FIFO write queue with explicit overflow/retry/abandon and protected
profile aggregate-evidence rows. PBI 297 adds the pure serial learning
worker/queue and materialized closed-segment live adapter in
`src/sim/learning.js` (`tests/learning.test.mjs`), which consumes closed
eligible LEARNING segments through the shared evidence ledger. The base still
has **no live telemetry writer or metric-consumer wiring in `src/main.js`, no
live segment storage wiring and no live service/comfort producer**. Sprint best times in `src/sim/race.js`
(`localStorage` key `shuto.sprint.v1.<index>` for four routes) are the only
persistent data in the base and are not driving telemetry.

`Status: Implemented in base` — the authoritative timing source is the fixed
**120 Hz** simulation step (`fixed = 1 / 120 s`) in `src/main.js`; player
physics is `createDriver(index)` in `src/sim/driver.js`; `src/core/runtime.js`
is the only sanctioned cross-domain mutable state; `src/main.js` is the only
composition root. The base has two playable cars — Akari R (`index 0`) and Kai
GT (`index 1`) — plus fleet traffic in `src/world/fleet.js` and
`src/world/traffic.js`.

## Proposed module map

`src/sim/telemetry.js`, `src/sim/segments.js` (PBI 291), `src/sim/opportunities.js`
(PBI 292), `src/sim/metrics.js` (PBI 299), `src/sim/evidence.js` (PBI 294),
`src/sim/estimators.js` (PBI 295), `src/sim/profiles.js` (PBI 296),
`src/sim/learning.js` (PBI 297) and `src/core/segment-storage.js` (PBI 339)
exist; the remaining paths are proposed.

| Module | Responsibility |
| --- | --- |
| `src/sim/telemetry.js` (implemented foundation, PBI 291) | Tick sample recorder, artifact filter and vehicle normalization; segment compaction lives in `src/core/segment-storage.js` (PBI 339) and live telemetry composition remains planned |
| `src/core/segment-storage.js` (implemented, PBI 339) | Segment manifest/event-chunk/seal storage with FNV-1a 64 digest verification, incremental 6-tick compaction (4 KiB chunks, 64 chunks / 4 MiB), bounded FIFO write queue with explicit overflow/retry/abandon and protected profile aggregate-evidence rows; not yet wired live |
| `src/sim/segments.js` (implemented, PBI 291) | Frozen segment headers, `OPEN`/`CLOSED`/`INCOMPLETE` lifecycle, closed close reasons, identity-change classification and bounded segment-ID deduplication |
| `src/sim/opportunities.js` (implemented foundation, PBI 292) | Closed five-kind opportunity registry with deterministic stable IDs, one outcome per episode, truncation exclusion and cumulative denominators; monotone eligibility labels, closed observability/camera-cone checks, reaction windows with closed refusal reasons and pure bounded read model; live producer/consumer wiring remains planned |
| `src/sim/metrics.js` (implemented foundation, PBI 299) | Service, behavior and comfort metric accumulators with bounded window/tick aggregates, shared comfort derivation and additive KPI/mission adapters; live producer and consumer wiring remains planned |
| `src/sim/learning.js` (implemented foundation, PBI 297) | Pure bounded serial job queue/worker and live adapter consuming materialized closed segments through the learning pipeline, activation coordination, explanations and bounded notifications; live `src/main.js`/telemetry-writer wiring remains planned; telemetry itself never creates jobs or profiles |
| `src/sim/profiles.js` (implemented foundation, PBI 296) | Pure immutable profiles/history, common-tick activation controller/continuity and learning-epoch barrier consuming profile/epoch identity; live telemetry/segment wiring remains planned |

The modules are factories created by `src/main.js`. They own no renderer, DOM,
audio, wall clock, scheduler or implicit globals. Cross-domain mutable state
must stay in `src/core/runtime.js`; modules should otherwise return values from
factories and receive explicit arguments.

## Core principles

1. **Fixed-tick authority.** Every simulation fact is stamped with the
   authoritative fixed tick. There is no wall clock and no `Math.random` in
   identity or scheduling. Seconds convert as `ticks / 120`; tick counts
   convert as `ceil(seconds × 120)`.
2. **World truth, not presentation.** Camera selection and occlusion are never
   simulation filters. The camera is used only as an observability gate for
   player reaction windows; unseen taxis and civilians are still recorded and
   counted in fleet metrics.
3. **One physical occurrence, one identity.** Repeated frames/observations of
   the same approach or maneuver share an opportunity record. Deduplication is
   by `opportunityId + occurrence`, never by frame count, tick or event id.
4. **Bounded memory and explicit refusal.** Capture uses typed-array columnar
   buffers and finite caps. Pressure policies are explicit (`DROP_OLDEST` or
   `DROP_NEWEST` where allowed). Evidence stores refuse admission or report a
   closed reason rather than silently dropping live records. Cumulative evidence
   counters survive eviction and disposal.
5. **No hot-path JSON.** The fixed-tick path does not serialize JSON per tick.
   Serialization, if any, happens only at explicit transfer/persistence
   boundaries with declared ownership.
6. **Unavailable is not zero.** A metric with no real denominator is
   `UNAVAILABLE` with `value: null` and a reason. A real zero over a real
   denominator is `AVAILABLE` with `value: 0`.
7. **No hidden learning.** MANUAL and AUTO telemetry may feed history and
   metrics, but only closed, eligible LEARNING segments feed learning.

## Tick samples and segment headers

### Recorded fields

For each fixed tick the authoritative observation records at least:

- tick, position (x, z), orientation/yaw;
- velocity, speed, longitudinal and lateral acceleration;
- raw player/controller input and effective filtered command;
- vehicle class and mechanical capabilities (acceleration, braking,
  grip × g, track/wheelbase where needed);
- lane id, road kind, posted speed limit, curvature/radius;
- leader identity, gap and headway facts;
- applicable signal phase/id/movement and stop line;
- conflicts, ride phase and mode-relevant state.

The sample resolves the two base car classes from the `driver.js` specs
(`index 0` Akari R, `index 1` Kai GT) and the fleet designs from the decoded
`fleet` pack. Unknown class/capability facts are `null` or refused, never
guessed.

### Recorder contract

`Status: Partial` — the pure tick sample recorder is implemented in
`src/sim/telemetry.js`, with segment headers/lifecycle/deduplication in
`src/sim/segments.js` (PBI 291, `tests/telemetry.test.mjs`). It is not yet
wired to the live frame loop or opportunity registry.

A planned tick sample recorder stores one tick observation per vehicle in
bounded columnar typed arrays:

- Default capacity: **4096 samples × 114 B per sample**, with retention of at
  most **8 segments / 8 MiB**.
- Overflow policy is explicit: `DROP_OLDEST` or `DROP_NEWEST`. The active
  policy and drop counters are reported.
- `openSegment(input, closeReason?)` opens a segment and freezes its header.
  Opening a new segment closes the previous open segment with the supplied
  reason (default mode change).
- `record(frame)` stores one tick and returns the retained logical row index,
  or `-1` when the overflow policy rejects it.
- `closeSegment(reason)` closes the open segment with a closed reason.
- Segment summaries and per-segment reads are frozen copies/views; disposal
  affects access, not already-aggregated evidence.

Implemented surface (`createTickRecorder(options)`):

- Defaults: `maxSamples = 4096` (allowed `1..65536`, dense bytes must fit
  `maxBytes <= 8 MiB`), `maxSegments = 8` (hard cap 8), `maxSeenSegmentIds =
  1024`, `overflowPolicy = 'DROP_OLDEST'`, `sampleCadenceTicks = 6` (20 Hz at
  120 Hz) and `anchorTick = 0`. Configuration is validated at construction.
- Dense typed-array layout: `114 B` per sample — `tick` (`Uint32`), pose,
  velocity, acceleration, raw/filtered inputs, class ceilings, wheelbase/track,
  posted limit, curve radius, leader gap, headway and stop-line distance
  (`Float32`; nullable facts use `NaN` as null sentinel), packed `Uint16` codes
  (mode, input source, road kind, signal phase, ride phase, class reference,
  leader/stop-line flags) and four `Uint8` identity references (lane, leader,
  signal/movement/stop-line, conflict). Identities are interned in bounded
  tables (255 entries per symbol table, 128 code units; 7 vehicle classes) and
  refused with `IDENTITY_LIMIT`/`CLASS_LIMIT`, never silently dropped.
- `record(frame)` accepts one authoritative fixed tick per call and returns the
  retained logical row index (`0`, `1`, …) or `-1` on refusal/`DROP_NEWEST`.
  `recordChecked(frame)` returns the frozen reason outcome. Vehicle class and
  capability numbers are explicit caller-supplied finite facts (a future class
  catalog resolves them from base/fleet data); unknown or missing capability
  facts are refused, never guessed. Frames must use the
  20 Hz cadence, strictly increasing ticks, the open segment's `mode`,
  `inputSource` and `classId`, finite numeric facts and closed enum values.
  `DROP_OLDEST` overwrites the oldest retained row and advances `baseRow`;
  both policies report `droppedOldest`, `droppedNewest`, `overflowEvents`,
  `lastDrop` and `lastRefusal`.
- `openSegment`/`closeSegment(reason, closeTick?)`/`incompleteSegment(reason?,
  closeTick?)` manage the one open segment; close ticks cannot precede the last
  recorded sample. `readRow`, `readRetainedSamples`, `readSegmentSamples`,
  `readClosedSegment(id, { includeSamples, requireLearningEligible })`,
  `getOpenSegment`, `getSegment`, `listSegments` and `segmentSummaries` return
  frozen copies. `readClosedSegment` refuses open segments
  (`SEGMENT_NOT_CLOSED`), ineligible segments (`SEGMENT_INELIGIBLE`) and
  incomplete segments (`SEGMENT_INCOMPLETE`) explicitly.
- `stats()`/`getStats()` expose counts, policy, counters, segment stats and a
  `memory` breakdown separating typed-array bytes, identity entries/code units,
  retained sample bytes, segment metadata and the byte budget. Per-call work is
  bounded: constant column writes, at most four bounded identity-table lookups
  (max 7 classes / 255 entries per table) and no scan of retained rows; the
  fixed-tick path allocates no JSON and never calls the clock.
- `snapshot()`/`restore(snapshot)` round-trip exact retained samples, logical
  row range, overflow counts, identities and segment ledger state; restore is
  atomic, rejects malformed/tampered snapshots with `INVALID_SNAPSHOT` and
  requires matching recorder configuration. `dispose()` is idempotent; it
  releases typed arrays/access while cumulative counters remain observable.

A segment header is frozen at open and contains:

- `segmentId`, `sessionId`, `worldEpoch`;
- `playerId`, `profileId`, `learningEpoch`, `baseVersionId` (when learning);
- `vehicleId`, `incarnation`, vehicle class and input source;
- `mode` (`AUTO`, `MANUAL`, `LEARNING`), `learningEligible` frozen at open;
- engine/map/catalog version and control-preferences version;
- open tick and close reason.

A change of mode, vehicle/incarnation, profile/epoch, assist preferences or
world/session opens a new segment at the accepted tick; header identity never
changes mid-segment. Segment states are `OPEN`, `CLOSED` and `INCOMPLETE`.
MANUAL and AUTO samples remain available for metrics and history but cannot
become learning demonstrations by construction (`learningEligible: false`).

Implemented segment contract (`src/sim/segments.js`): `createSegmentHeader`,
`deriveSegmentId`, `segmentChangeReason`, `isLearningEligibleSegment`,
`isClosedLearningSegment` and `createSegmentLedger({ maxRetained, maxSeen })`.
Headers freeze `segmentId`, `sessionId`, `worldEpoch`, `playerId`, `profileId`,
`learningEpoch`, `baseVersionId` (required for `LEARNING`), `vehicleId`,
`incarnation`, `classId`, `inputSource`, `mode`, normalized `learningEligible`
plus `eligibilityReason` (`ELIGIBLE`, `MODE_NOT_LEARNING`, `HOST_NOT_ELIGIBLE`),
`engineVersion`, `mapVersion`, `catalogVersion`, `controlPreferencesVersion`
and `openTick`. Closed reasons extend the mode-contract vocabulary with
`SESSION_CHANGE`, `WORLD_CHANGE`, `LEARNING_EPOCH_CHANGE`, `ASSIST_CHANGE`,
`VERSION_CHANGE` and `DISPOSED`; closing with `INCOMPLETE` yields state
`INCOMPLETE`. Duplicate segment IDs are never reused: they are refused with
`DUPLICATE_SEGMENT_ID` and counted (`duplicateSegments`), while ineligible
segments stay readable for history/metrics and are counted/reported explicitly.
Retention keeps at most 8 retained segment records with eviction counters;
bounded seen-ID memory prevents reuse. Both modules share the recorder's
snapshot/restore and disposal contracts.

## Opportunity model and denominators

### Kinds, outcomes and lifecycle

`Status: Partial`

PBI 292 implements the pure registry in `src/sim/opportunities.js`
(`tests/opportunities.test.mjs`): `createOpportunityRegistry(options)` with the
five closed kinds/outcomes/states/truncation reasons, deterministic
`deriveOpportunityId`, repeated-observation dedup, one outcome per episode with
`contradictionTotal`, `observe`/`resolve`/`truncate`/`truncateOpen`/
`truncateSegment`/`supersedeSignal`/`rollSegment`, cumulative
`getDenominators()`, live-first bounded admission (`rejectedTotal`/
`retiredTotal`), an 8-segment rollover cap and disposal truncation. Live
producer wiring remains planned.

Five opportunity kinds exist, each with a closed certain outcome vocabulary:

| Kind | Certain success | Certain failure |
| --- | --- | --- |
| `STOP` | `STOPPED` | `CROSSED_WITHOUT_STOP` |
| `RED` | `HELD` | `CROSSED` |
| `GREEN` | `RELEASED` | `MISSED` |
| `YIELD` | `YIELDED` | `PROCEEDED` |
| `LANE_CHANGE` | `COMPLETED` | `ABORTED` |

`YELLOW` is not an opportunity kind: a phase change closes/supersedes the
previous signal occurrence without opening a yellow record, and the next
red/green occurrence opens as a new record.

States:

- `ENTERED` — observed and still open;
- `RESOLVED` — terminal with exactly one certain outcome (`SUCCESS` or
  `FAILURE`);
- `TRUNCATED` — terminal without outcome, with a closed truncation reason:

| Reason | Cause |
| --- | --- |
| `SUPERSEDED` | A new occurrence of the same stimulus began while this one was open (signal phase changed mid-approach, or a re-approach began) |
| `SEGMENT_CLOSED` | The owning segment closed before a certain outcome |
| `OBSERVATION_LOST` | The caller reported an observation discontinuity |
| `SUSPENDED` | A pause/focus suspension was reported |
| `DISPOSED` | The registry was disposed while the opportunity was open |

Rules:

- At most one outcome can ever attach to an opportunity. A second opposing
  conclusion increments `contradictionTotal` and never overwrites the first.
- A truncated record has no outcome and is never silently promoted to success
  or failure.
- If the deciding policy already resolved the opportunity before a phase
  change, it stays resolved; the new phase occurrence is a separate record.
- No compliance decision is made by the registry. It consumes the certain
  outcome already produced by the authoritative policy/rule owner.

### Stable identity and framerate independence

Identity derives from a deterministic stable-id contract with:

`kind`, `sessionId`, `worldEpoch`, `vehicleId`, `incarnation`,
stimulus identity, and a per-registry monotonic `occurrence` ordinal.

Stimulus identity is:

- STOP: `stopLineId`;
- RED/GREEN: `signalId`, `intersectionId`, `movementId`, authoritative
  `phaseStartedTick`;
- YIELD/LANE_CHANGE: related ids (bounded to four).

The observation tick, frame number, `observationCount`, cadence and last-seen
tick never enter the identity. Producer-internal ids may distinguish
occurrences but are not embedded verbatim in the stable id. A phase that cycles
back is a new occurrence; leaving and re-entering a lane/approach is a new
occurrence; ids are never reused and the occurrence ordinal never resets within
a registry instance.

Framerate independence requires consumers to **drain producer streams** (signal
transitions, stop-rule events, lane maneuvers), not sample them. The world steps
at 120 Hz; an observer may be invoked every tick or at a lower analysis cadence
as long as it drains the stream and uses each event's own tick. The legacy
design compared 60 Hz and 10 Hz observation cadences without changing counts;
at 120 Hz the same rule holds for any cadence.

### Denominators and bounds

The registry exposes cumulative denominators:

- `total = certain + incomplete + entered`;
- `certain = success + failure`;
- `incomplete` (truncated) is separate and has no outcome;
- `learningEligibleCertain` counts certain outcomes whose owning segment was
  learning-eligible (frozen at segment opening, so MANUAL/AUTO stay out).

Denominator breakdowns are available by kind and truncation reason. Counters
are cumulative aggregates, not scans of the retained store; retiring or
disposing records does not change aggregate evidence.

Default bounds:

- `maxOpportunities` default **4096** (allowed 32–7168);
- dense record **192 B** plus bounded identity storage (**2048 code units** per
  identity, refused if exceeded); derived record ceiling **4288 B**;
- default ceiling ≈ **16.75 MiB**; maximum configured ceiling ≈ **29.3 MiB**
  under the 32 MiB recorder budget;
- up to 8 segments recorded per opportunity (rollover continues the same
  opportunity and counts overflow beyond the cap);
- up to 4 related ids for YIELD/LANE_CHANGE.

Admission is explicit: while all retained records are still `ENTERED`, a new
occurrence is refused (`rejectedTotal`) rather than growing the store or
silently dropping live evidence. Terminal records may be retired oldest-first;
live records are never evicted. `getStats()` reports retained, open, resolved,
truncated, identity units, estimated bytes and cumulative counters.

## Eligibility windows and reaction-time observability

`Status: Partial`

PBI 292 implements the pure window registry in `src/sim/opportunities.js`
(`tests/opportunities.test.mjs`): `createEligibilityWindows(options)` with the
closed label/class/cause precedence and latched monotone reclassification,
fail-closed `classifyObservability` controlled-fixture or camera
vertical-half-FOV cone checks (missing occlusion/camera facts are never
fabricated), `observe`/`respond`, closed `REACTION_REFUSAL_REASONS` refusal
counters and cumulative `getDenominators()`; `buildOpportunityReadModel`
combines frozen bounded registry/window models with unavailable-vs-zero
availability metrics. Live camera and telemetry producer wiring remains
planned.

Each opportunity receives exactly one label and class. The vocabulary is total:

| Label | Class | Cause / source |
| --- | --- | --- |
| `FREE_TRAFFIC` | `ELIGIBLE` | No constraint |
| `LEADER` | `EXTERNAL_CONSTRAINT` | `QUEUE_STANDSTILL` or `LEADER_HEADWAY` from following/leader truth |
| `BLOCKED_GREEN` | `EXTERNAL_CONSTRAINT` | `GREEN_EXIT_BLOCKED` from leader/occupancy truth |
| `MECHANICAL_LIMIT` | `EXTERNAL_CONSTRAINT` | Class acceleration/deceleration/lateral capability exceeded |
| `IMPACT` | `EXTERNAL_CONSTRAINT` | Collision, damage limit or recovery in window |
| `PAUSE` | `EXCLUDED` | Pause suspension decision |
| `FOCUS_LOST` | `EXCLUDED` | Focus-loss suspension decision |
| `MANUAL_SEGMENT` | `EXCLUDED` | Non-learning segment header |
| `AUTO_SEGMENT` | `EXCLUDED` | Non-learning segment header |
| `NOT_OBSERVABLE` | `EXCLUDED` | Stimulus outside camera/occlusion truth (or no controlled-fixture declaration) |

Only `ELIGIBLE` means free driver behavior that an estimator may use.
`EXTERNAL_CONSTRAINT` means the world bounded the driver, so it is not evidence
of personal preference. `EXCLUDED` means the observation is invalid for another
reason (suspension, non-learning segment, hidden stimulus).

Classification precedence is monotone and latched; the most restrictive cause
wins:

`FOCUS_LOST > PAUSE > MANUAL_SEGMENT > AUTO_SEGMENT > IMPACT > NOT_OBSERVABLE >
MECHANICAL_LIMIT > BLOCKED_GREEN > LEADER > FREE_TRAFFIC`.

Once a window is constrained, excluded or not observable, it can never drift
back into the learning denominator. Re-observing the same opportunity updates
only cadence-visible fields; a more restrictive cause tightens the label and
counts a reclassification.

### Reaction-time windows

A reaction-time window opens only when the stimulus is `OBSERVABLE` and the
window is `ELIGIBLE`:

- `OBSERVABLE` requires either a controlled-fixture declaration or the real
  camera/driver-view cone check plus the caller's authoritative occlusion flag
  being false. The planned camera test uses the vertical half-angle of the
  camera FOV and is conservative; the telemetry layer never fabricates
  occlusion truth.
- A response records `durationTicks = responseTick - openedTick` and
  `durationSeconds = durationTicks / 120`.
- A hidden/occluded stimulus produces `NOT_OBSERVABLE`, refuses response
  sampling and contributes no reaction time.
- A pause/focus-loss or non-learning window has no reaction window; a response
  attempt is refused as `SEGMENT_EXCLUDED` with no reaction sample. A
  suspension can therefore never look like a slow reaction.
- A constrained (`EXTERNAL_CONSTRAINT`) window also refuses preference
  reaction evidence.

Default bounds: 4096 retained windows (32–7168), 128 B dense record plus 1024
identity code units, derived record ceiling 2176 B, default ceiling ≈ **8.5
MiB**, maximum ≈ 14.9 MiB. Cumulative label counters survive retirement.
`getDenominators()` reports total, eligible, external constraint, excluded,
per-label breakdown, reaction windows opened, reaction samples, refused
responses and preference evidence counters.

## Artifact filter and partial segments

`Status: Partial` — the pure artifact filter and window classifier are
implemented in `src/sim/telemetry.js` (`createArtifactFilter`,
`validateArtifact`, `classifyArtifactWindow`, PBI 291); integration with the
opportunity registry/eligibility layer and compaction remains planned.

A single artifact-filter owner attaches to each telemetry/opportunity window
the discontinuity facts supplied by authoritative owners:

| Artifact kind | Authoritative source examples |
| --- | --- |
| `COLLISION` | Collision incident id, tick, impulse and other entity |
| `TELEPORT` | Recovery/placement evidence: operation id, point, map, lane, mode and validated tick |
| `PAUSE` | Pause/focus suspension spans (including focus-loss pause) |
| `INCOMPLETE_SAMPLE` | Missing/incomplete or lost capture interval |

Rules:

- The window is split at the **first artifact**. Samples before the boundary
  form a usable **pre-artifact prefix** with its own prefix denominator.
- Post-boundary samples, impact impulse and recovery/teleport span are never
  preference evidence. A collision impulse is a consequence, never an intended
  braking or steering command.
- Every recovered, filtered or truncated window exposes an explicit degree:
  `COMPLETE`, `PARTIAL` or `TRUNCATED`, with a closed reason. A lost checkpoint
  or missing observation makes a segment `TRUNCATED` or `PARTIAL`, never silently
  `COMPLETE` and never silently absent.
- A fully suppressed window contributes no evidence; a truncated window with a
  usable prefix contributes only for that prefix. Fail-closed behavior is
  required for an incomplete source when finalizing compaction.
- The artifact filter consumes facts from the tick recorder, opportunity
  registry and eligibility layer; it does not duplicate their identity or
  compliance decisions.
- Pause and focus-loss spans produce usable prefixes only when data exists
  before the span; no reaction time or learning evidence is emitted for the
  suppressed span.

Implemented window classifier: artifacts are validated (`kind`, `artifactId`,
authoritative `tick`, optional inclusive `endTick`, plus bounded source facts
such as `incidentId`, `impulseNs`, `otherEntityId`, `operationId`, `mapId`,
`laneId`, `validatedTick`, `pointX`/`pointZ`, `source`, `reason`, `mode`),
deduplicated by `artifactId` (`DUPLICATE_ARTIFACT_ID`) and capped
(`maxArtifacts` default 1024, 16–4096; overflow refuses with `ARTIFACT_LIMIT`
and counts `limitRejections`). `evaluate` takes a tick window
(`startTick`/`endTick`, optional `eligible`, `segmentId`) and tick-stamped
`samples`; `incompleteSource: true` or `expectedSampleCount` shortfall fails
closed. The first overlapping artifact (lowest tick, then lexical ID) splits
the window; samples at or after the boundary are suppressed, and prefix
denominators use only actual sample ticks (`durationTicks`/`durationSeconds`,
never invented values). Degrees and closed reasons are `COMPLETE`/`NO_ARTIFACT`,
`PARTIAL`/`ARTIFACT_PREFIX_USABLE`, `TRUNCATED`/`SUPPRESSED_AT_START` or
`NO_USABLE_PREFIX`, `TRUNCATED`/`EMPTY_WINDOW`,
`PARTIAL`/`INCOMPLETE_SOURCE` and `PARTIAL`/`MISSING_SAMPLES`. Only an
`eligible` window whose prefix is `COMPLETE` or an artifact-prefix `PARTIAL`
sets `prefix.evidenceUsable: true`; all incomplete-source/missing-sample
windows and ineligible windows expose `false`. The filter has its own bounded
snapshot/restore and disposal contract with cumulative counters.

## Vehicle-class normalization

`Status: Partial` — pure normalization is implemented in
`src/sim/telemetry.js` (`normalizeTelemetryWindow`, `projectNormalizedDemand`,
PBI 291); estimator consumption and profile updates remain planned.

The normalizer separates driver intent from mechanical capability. For each
eligible window with a usable prefix, realized acceleration, braking and
lateral requests are divided by the **own** class ceiling from the vehicle
capability record:

- `accelerationFraction = requestedAcceleration / classMaxAcceleration`;
- `decelerationFraction = |requestedDeceleration| / classMaxBraking`;
- `lateralFraction = |lateralAcceleration| / classMaxLateralAcceleration`.

The output feature contains p90 per channel, a single derived `aggressiveness`
scalar, raw SI diagnostic values and class-independent intent fractions. Only
an `ELIGIBLE`, artifact-free usable prefix produces features. Ineligible,
fully suppressed or truncated windows are refused with a closed reason and no
features.

A request that saturates at a class ceiling for sustained ticks is marked
`CAPABILITY_LIMITED` with the limiting channel; it is a **lower bound** on
intent, never a preference value and never silently read as a cautious style.
This is distinct from the `MECHANICAL_LIMIT` eligibility label, which classifies
the declared request as externally constrained before normalization. Equal
normalized demand across classes must yield the same candidate SI value when
multiplied by the same reference class; copying a class mechanical ceiling
into a profile is forbidden.

Implemented contract: `normalizeTelemetryWindow(input)` accepts
`eligibility` (closed labels from the eligibility table; only `FREE_TRAFFIC`/
`ELIGIBLE` produces features), `classCapabilities` (`classId`,
`classMaxAcceleration`, `classMaxBraking`, `classMaxLateralAcceleration` plus
optional finite wheelbase/track), either a `filteredWindow` from the artifact
filter (only its `prefix.samples` are consumed) or explicit
`completeness`/`prefixUsable`/`samples`, and optional `options`
(`sustainedSaturationTicks` default 12, `saturationEpsilon` default `1e-6`,
`sampleCadenceTicks` default 6). Normalization samples carry `tick` and
nullable `requestedAcceleration`, `requestedDeceleration`,
`lateralAcceleration` (flat or nested under `request`); a null channel is
reported as `null` with `available: false`, never zero. Per channel the output
contains nearest-rank p90 fraction and raw SI magnitude, sample count and
saturation diagnostics; `feature.p90`/`feature.intentFractions`/`feature.rawSi`
carry `accelerationFraction`, `decelerationFraction`, `lateralFraction` and
matching SI diagnostics, `aggressiveness` is the maximum available p90
fraction, and `feature.status` is `NORMALIZED` or `CAPABILITY_LIMITED`.
Sustained saturation means a contiguous saturation run spanning at least
`sustainedSaturationTicks` (default 12 ticks: two consecutive 20 Hz samples at
6-tick spacing or denser); it marks the limiting channel(s), sets
`preferenceUsable: false` and `evidenceUse: 'LOWER_BOUND_ONLY'` while keeping
the lower-bound feature. Ineligible, truncated, uncertified partial/truncated
filtered windows, empty samples, non-finite requests, tick-order errors,
unknown/zero capabilities and all-unavailable channels are refused with closed
`NORMALIZATION_REASONS` and `feature: null`.
`projectNormalizedDemand(result, referenceClass)` multiplies the
class-independent intent fractions by the declared reference class ceilings to
yield equal candidate SI values for equal normalized demand across classes;
the reference class must itself be a validated capability record and is never
written into a profile.

## Segment compaction and storage

`Status: Partial`

PBI 339 implements the pure compactor and storage service in
`src/core/segment-storage.js` (`tests/segment-storage.test.mjs`):
`createSegmentCompactor({ segmentId, recorder | source, opportunityRegistry?,
events?, completeness?, continuity?, skipEventIds? })` exposes bounded
`compactAvailable(maxItems)`, fail-closed `beginFinalize()`, incremental
`finalizeStep(maxItems)` and frozen stats. Retained samples use the 20 Hz
analysis cadence (every 6th tick at 120 Hz) with original ticks; unique
opportunity/registry and discrete events keep their exact source ticks and are
merged deterministically. The finalization output (`COMPLETE`/`PARTIAL`/
`TRUNCATED` plus closed reason) contains frozen owned chunks declaring cadence,
alignment, continuity links and completeness, and feeds the three-step storage
write (`writeSegmentManifest`, `writeSegmentChunk`, `sealStoredSegment`, or
`writeStoredSegment`/`createSegmentStorage`/`createSegmentWriteQueue`) with
digest-verified reads (`readStoredSegment`, `verifyStoredSegment`). Live
frame-loop wiring remains planned. The target contract follows:

A segment compactor consumes an open recorder segment incrementally and
finalizes after the segment closes:

- It reads at most the requested number of recorder rows per step, retains
  rows at the **analysis cadence** and keeps original tick stamps. The legacy
  default was 20 Hz analysis cadence (every 3rd tick at 60 Hz); at **120 Hz**
  the equivalent 20 Hz cadence is every **6th tick**.
- Opportunity records from the registry remain unique and carry their own
  source ticks. Discrete events (STOP, reaction, signal phase change, lane
  change) are stored once at their exact tick even when continuous samples are
  decimated.
- Output chunks have a default size of **4 KiB**, at most **64 chunks / 4 MiB**
  retained for the segment. Chunks declare their cadence, alignment, continuity
  links and completeness.
- Compaction is bounded and incremental: `compactAvailable(maxItems?)` reads a
  bounded batch; `beginFinalize()` only accepts a fully read, closed, complete
  source; `finalizeStep(maxItems?)` transfers owned copies without detaching or
  corrupting live recorder data. Incomplete sources fail closed.
- Finalization output states `COMPLETE`/`PARTIAL`/`TRUNCATED` and reasons; it
  preserves event ticks exactly and never invents missing ticks or interpolated
  samples.
- Rollovers declare continuity so a long intervention cannot duplicate or lose
  opportunities. Retention policy for optional replay must never evict learning
  evidence before the learning pipeline has consumed it.

The planned per-tick and per-occurrence caps are summarized in the bounds
table below; all typed-array byte accounting is reported separately from
identity/opportunity/window/artifact counts.

## Live telemetry

`Status: Planned`

A planned live telemetry composition (extending `src/sim/telemetry.js`) binds
the contracts above to the authoritative fixed tick and mode/segment lifecycle:

- **Intervention segments**: MANUAL and LEARNING open an 085-style tick sample
  segment at the accepted segment start tick and close it with the same segment
  close reason. Each sample includes raw input, filtered command, speed, lane,
  authoritative signal and vehicle class. `learningEligible` is frozen at open.
- **Whole world**: all taxis and civil vehicles write into a bounded columnar
  world ring every fixed tick, regardless of camera, selection or authority.
  A vehicle outside the camera is not filtered out. If a vehicle has no lane id
  in composition, it is assigned to the nearest lane from the road graph and
  that attribution is recorded; unknown attribution is not promoted to a
  preference fact.
- **Opportunities**: opportunities come from the real STOP line, real signal
  movement transitions and real adjacent-lane maneuvers. Leader following is
  the `LEADER` context label in eligibility windows, not a separate opportunity
  kind. Deduplication is `opportunity.id + occurrence`, never frames.
- **Artifacts**: pause, focus loss, teleport/recovery and incomplete sampling
  produce artifact spans; MANUAL remains in metrics but is never a learning
  demonstration.
- **No side effects into learning**: live telemetry creates no jobs, profiles
  or versions. It exposes `readClosedSegment` and `readWorldSamples` to the
  learning composition and reports memory separately for typed-array bytes,
  identities, opportunities, windows and artifacts via `getStats().memory`.
- **No per-tick JSON**: hot-path capture is numeric columnar writes; worker
  transfer or export encodes only bounded messages at explicit boundaries.
- **Deterministic and bounded**: capacity overflow produces explicit drop or
  refusal counters; the simulation never throws or blocks on telemetry
  pressure.

## Metrics

The target metrics are split by ownership. Service, behavior and comfort
metrics keep separate accumulators and vocabularies; no module recomputes
another module's metric from raw history. All idempotency-key memories default
to **8192** FIFO entries and every metric snapshot reports
`historyScans = 0` (snapshots read accumulators only). Ticks may arrive out of
order when the accumulators are sums/counts/histograms; snapshots are
order-independent. Replay outside the retention window may be counted again;
callers must not replay old history.

### Service metrics

`Status: Partial` — the pure service meter is implemented in
`src/sim/metrics.js` (`createServiceMetrics`, `adaptServiceKpi`, PBI 299,
`tests/metrics.test.mjs`): closed `RIDE_TERMINAL`, `VEHICLE_DISTANCE`,
`BLOCKED_INTERVAL`, `COLLISION` and `VIOLATION` facts, caller-supplied fleet
exposure/certification and opportunity denominator, bounded FIFO idempotency
and fixed-tick window snapshots. Live ride/fleet/collision producers remain
planned.

Service metrics use terminal rides and fleet exposure. Exposure denominators
use the entire fleet counts (`vehicles = taxis + civilians`), including hidden,
unselected and off-camera vehicles. `fleetVehicleSeconds = vehicles ×
simulatedSeconds`, where `simulatedSeconds` is supplied by the caller, not an
internal clock. A zero fleet, zero exposure, zero terminal rides, no measured
distance or zero opportunities is `UNAVAILABLE` (`value: null`, closed reason);
a real zero with a real denominator is `AVAILABLE` with `value: 0`.

Closed metric set (17 identities):

| Metric | Unit | Formula / sample |
| --- | --- | --- |
| `completedRides` | count | Terminal `COMPLETED` rides |
| `failedRides` | count | Terminal `FAILED` rides |
| `cancelledRides` | count | Terminal `CANCELLED` rides |
| `terminalRides` | count | `completed + failed + cancelled` |
| `completionRate` | percentage | `completed / terminalRides × 100`; `NO_RIDES` if zero |
| `averagePickupSeconds` | seconds | Mean pickup duration over rides with duration |
| `averageTripSeconds` | seconds | Mean trip duration over rides with duration |
| `totalDistanceM` | metres | Sum of fleet odometer `VEHICLE_DISTANCE`; `NO_FLEET`/`NO_DISTANCE`/`NO_EXPOSURE` |
| `vehicleKilometres` | km | `totalDistanceM / 1000` |
| `rideDistanceM` | metres | Sum of terminal ride distance (separate from odometer) |
| `blockedIntervals` | count | Accepted blocked intervals |
| `blockedSeconds` | seconds | Sum of blocked vehicle-seconds |
| `blockedFraction` | ratio | `blockedSeconds / (vehicles × simulatedSeconds)` |
| `collisions` | count | `COLLISION` events |
| `collisionsPer100VehicleKm` | per 100 km | `collisions / vehicleKilometres × 100`; `NO_DISTANCE` if zero |
| `violations` | count | `VIOLATION` events (raw count, distinct from behavior rate) |
| `violationsPerOpportunity` | ratio | `violations / opportunities`; `NO_OPPORTUNITIES` if zero |

Two distance rules are mandatory: `totalDistanceM`/`vehicleKilometres` are the
fleet odometer and must not also sum ride distances (avoid double counting);
`rideDistanceM` is a separate metric over terminal rides with measured distance.
Closed event kinds are `RIDE_TERMINAL`, `VEHICLE_DISTANCE`,
`BLOCKED_INTERVAL` (reason `TRAFFIC_BLOCK` or `IMMOBILIZATION`), `COLLISION`
and `VIOLATION` (`RED`/`STOP`/`YIELD`). Every event has an `eventId`; invalid
payloads are rejected before deduplication and change no accumulator.

### Behavior and compliance metrics

`Status: Partial` — the pure behavior meter is implemented in
`src/sim/metrics.js` (`createBehaviorMetrics`, `adaptBehaviorKpi`, PBI 299,
`tests/metrics.test.mjs`): closed outcome classification with separate per-kind
`ALL` denominators, duplicate-frame rejection, bounded reaction/speed/headway
histograms, declared sample interval and fixed-tick window snapshots. Live
signal/STOP/leader producer wiring remains planned.

The denominator is an **eligible opportunity** `(opportunityId, occurrence)`,
not a frame. Each distinct admitted occurrence counts once; repeated frames are
`DUPLICATE` and change neither numerator nor denominator. `SPEED_SAMPLE` is
deduplicated by `eventId`.

Closed outcome classification:

| Outcome | Success | Violation |
| --- | :---: | :---: |
| `STOPPED` | yes | no |
| `CROSSED_WITHOUT_STOP` | no | yes |
| `HELD` | yes | no |
| `CROSSED` | no | yes |
| `RELEASED` | yes | no |
| `MISSED` | no | no |
| `YIELDED` | yes | no |
| `PROCEEDED` | no | yes |
| `COMPLETED` | yes | no |
| `ABORTED` | no | no |

An explicit success/violation flag contradicting this table is rejected, and
an unknown outcome is rejected. `STOP` and `RED` have separate eligible
denominators; `YIELD` and `LANE_CHANGE` likewise. The `ALL` row sums the five
kinds with the same formulas. A failure that is not a violation (missed green,
aborted lane change) increases failures but not violations.

Metric set:

| Metric | Unit | Formula / denominator |
| --- | --- | --- |
| `eligibleOpportunities` | count | Distinct admitted occurrences |
| `successes` / `violations` | count | Outcomes in success/violation table |
| `complianceRate` | percentage | `successes / eligibleOpportunities × 100`; `NO_OPPORTUNITIES` at zero |
| `violationRate` | percentage | `violations / eligibleOpportunities × 100`; `NO_OPPORTUNITIES` at zero |
| `completeStops` | count | STOP opportunities resolved `STOPPED` |
| `stopDwellSeconds` | seconds | `Σ dwellTicks / 120` over stops with measured dwell |
| `meanStopDwellSeconds` | seconds | `stopDwellSeconds / dwell sample count`; `NO_STOP_DWELL` if zero |
| `reactionSamples` | count | GREEN opportunities with a reaction |
| `meanReactionSeconds` | seconds | `Σ reactionTicks / 120 / samples`; `NO_REACTION_SAMPLES` if zero |
| `medianReactionSeconds` | seconds | 0.25 s histogram over GREEN reactions |
| `speedSamples` | count | Unique admitted `SPEED_SAMPLE` events |
| `meanSpeedMps` | m/s | Mean over speed samples; `NO_SPEED_SAMPLES` if zero |
| `medianSpeedMps` / `p90SpeedMps` | m/s | 0.5 m/s histogram |
| `limitedSpeedSamples` | count | Speed samples with a real limit |
| `limitedSeconds` | seconds | `limitedSpeedSamples / (1 / sampleSeconds)` |
| `meanLimitMps` | m/s | Mean limit over limited samples; `NO_LIMIT` if zero |
| `overLimitSamples` | count | Samples with `speedMps > limitMps` |
| `overLimitSeconds` | seconds | `overLimitSamples / (1 / sampleSeconds)` |
| `overLimitFraction` | ratio | `overLimitSamples / limitedSpeedSamples`; `NO_LIMIT` if zero |
| `headwaySamples` | count | Headways at eligible ego speed |
| `ineligibleHeadwaySamples` | count | Headways refused because ego is stationary |
| `mean/median/p90HeadwaySeconds` | seconds | Eligible headways; 0.25 s histogram; `NO_ELIGIBLE_SPEED` / `NO_HEADWAY_SAMPLES` |

The declared `sampleSeconds` is the simulated interval represented by one
accepted speed sample. The legacy default was **0.1 s** at a 10 Hz decision
cadence; at 120 Hz that interval is 12 ticks, while a 20 Hz analysis cadence is
6 ticks. The target implementation must declare and use the actual sample
interval consistently rather than mix cadences. Speed/headway distributions use
bounded histograms, not full history; median/p90 report bucket midpoints and
mean is exact. Headway is included only if ego speed is at least the following
standstill threshold `0.1 m/s`.

All unavailable/real-zero distinctions apply: zero eligible opportunities ->
`UNAVAILABLE`/`NO_OPPORTUNITIES`; zero reaction samples -> `NO_REACTION_SAMPLES`;
zero dwell stops -> `NO_STOP_DWELL`; zero speed samples -> `NO_SPEED_SAMPLES`;
no valid limit -> `NO_LIMIT`; stationary-only headway -> `NO_ELIGIBLE_SPEED`;
no headway observed -> `NO_HEADWAY_SAMPLES`. Counters remain available with
`0` before the first fact; rates require a real denominator.

### Comfort metrics

`Status: Partial` — the pure comfort derivation and meter are implemented in
`src/sim/metrics.js` (`deriveComfortIntervals`, `createComfortMetrics`,
`adaptComfortKpi`, PBI 299, `tests/metrics.test.mjs`): passenger presence from
the ride lifecycle, all-mode aggregation, inclusive suppression windows,
catalog-default thresholds, optional real lateral capability, versioned 2/2/1
comfort score, separate `PASSENGER_IMPACT` accumulation and a bounded 512-ride
FIFO read model. Live 10 Hz passenger capture and review/composition wiring
remain planned.

Comfort is defined **only with a passenger aboard**:

- Passenger presence comes from the ride lifecycle: `TO_DROPOFF` and
  `DROPOFF` carry a passenger; `TO_PICKUP`/`PICKUP` do not. A ride without a
  passenger is skipped, not aggregated as zero.
- All taxis in **all modes** (`AUTO`, `MANUAL`, `LEARNING`) aggregate identically;
  off-camera taxis are equal to visible ones. The segment's
  `learningEligible` flag is recorded as a fact and does not filter comfort.
- The artifact filter is the only exclusion source: samples inside a suppressed
  span are excluded; an interval crossing a suppressed span is removed. Thus a
  teleport or impact impulse cannot become command comfort.
- Real impacts do not disappear: `PASSENGER_IMPACT` (incident id, impulse,
  ride) is accumulated separately as `impacts`, `impulseSumNs`,
  `peakImpulseNs` and `affectedRides`, alongside comfort, never mixed into it.

Derived intervals and formulas:

- Longitudinal acceleration is derived from consecutive real speed samples:
  `(v2 - v1) / Δt`; jerk is the difference of consecutive accelerations divided
  by the duration of the following interval; lateral component is the part
  perpendicular to travel direction,
  `|Δv - (Δv · û)û| / Δt`. Lateral is `null` when the velocity vector is not
  available, never a fabricated zero.
- Metrics: intervals, passengerSeconds, jerkSamples, lateralSamples,
  peak/mean `|longitudinal acceleration|`, peak/mean lateral acceleration,
  peak `|jerk|`, `accelerationViolations` (`|a| > comfort_deceleration`),
  `jerkViolations` (`|jerk| > acceleration_jerk`), `lateralViolations`
  (`|lateral| > class capability`).
- Comfort thresholds are the catalog default values
  (`comfort_deceleration = 2 m/s²`, `acceleration_jerk = 2 m/s³`) read from the
  parameter catalog, not invented metric constants and not a published profile
  override. Lateral limit is the real class mechanical capability `grip × g`
  (for example 12.75 m/s² for the base sedan-like class); if not certifiable,
  lateral is not reported as a violation.
- The review/score formula keeps impact separate:
  `comfortPenalty = min(5, accelPenalty + jerkPenalty + lateralPenalty)`,
  `comfortScore = 5 - comfortPenalty`, with versioned coefficients 2/2/1 points
  for acceleration/jerk/lateral fractions. With no passenger interval, the
  comfort term is `null` (`UNAVAILABLE`/`NO_EXPOSURE`), never a perfect score of
  5.

Limits: max interval duration **60 s** (which is **7200 ticks** at 120 Hz; the
legacy 60 Hz table expressed it as 3600 ticks), max acceleration 1000 m/s²,
max jerk 100,000 m/s³, max impulse 10¹² N·s, idempotency keys 8192, read-model
rides 512 FIFO, identity length 1024 code units. Out-of-order/overlapping ride
intervals are rejected (`OUT_OF_ORDER`); duplicate event ids are `DUPLICATE`.
Rides evicted from the read model do not lose fleet aggregates; `droppedRides`
reports eviction.

### KPI adapters

`Status: Partial` — pure `adaptServiceKpi`, `adaptBehaviorKpi`,
`adaptComfortKpi`, `buildKpiAdapters`, `buildMissionMetricsAdapter` and
`buildMetricsReadModel` are implemented in `src/sim/metrics.js` (PBI 299,
`tests/metrics.test.mjs`) with `historyScans: 0` and structural zero XP/profile
side effects; dashboard/UI and economy-bucket consumption remain planned.

Service, behavior and comfort meters are independent; a dashboard/KPI adapter
only projects validated values and never merges accumulators:

- Service adapter owns `completedRides`, `averageRideSeconds` (from
  `averageTripSeconds`), `totalDistanceM`, `collisions`, `blockages` (from
  `blockedIntervals`).
- Behavior adapter owns only `violations` from the `ALL` row with sample size
  equal to the eligible denominator.
- Comfort adapter owns only `comfortScore` with sample size equal to passenger
  intervals; no exposure -> `UNAVAILABLE`/`NO_EXPOSURE`.

Adapters preserve `UNAVAILABLE` as `value: null`; they must never convert it to
`0`. Metric values carry `{ id, unit, state, value, sampleSize, reason }` in
frozen snapshots. A repeated snapshot does not rescan history
(`historyScans = 0`) and `snapshotCalls` counts reads.

## Bounds and accounting summary

| Store / contract | Default cap | Hard / derived ceiling |
| --- | --- | --- |
| Tick sample recorder | 4096 samples × 114 B, 8 retained segments / 8 MiB | Explicit overflow policy; per-segment overflow counted |
| Artifact filter | 1024 artifacts (16–4096), 256 code-unit artifact IDs | Duplicate/limit refusals counted; no silent drop |
| Opportunity registry | 4096 records | 32–7168; ~16.75 MiB default, ~29.3 MiB max; 8 segments/opportunity |
| Eligibility windows | 4096 records | 32–7168; ~8.5 MiB default, ~14.9 MiB max |
| Segment compaction | 20 Hz analysis cadence (every 6 ticks at 120 Hz), 4 KiB chunks | 64 chunks / 4 MiB |
| Service/behavior/comfort idempotency memory | 8192 keys FIFO | `droppedKeys` reported; no full event history |
| Comfort read-model rides | 512 rides FIFO | Fleet aggregates survive eviction |
| Metric history scans | 0 | Structural in snapshots and stats |

All byte estimates include fixed dense slots plus identity limits; runtime
memory stats must separate typed arrays, identities, opportunities, windows and
artifacts. Bounded refusal must be counted and observable, not swallowed.

## Debugging and acceptance criteria

`Status: Planned`

### Debug surface

The base exposes only `window.sim` under `?test` in `src/main.js`; it is the
documented debug bridge and the sole exception to the banned-globals rule.
Planned telemetry debugging extends the composition root's `sim` API (and
`runtime.sim`) rather than adding globals. Useful debug reads include:

- telemetry statistics: record/sample counts, drops/refusals, retained bytes,
  `getStats().memory` breakdown;
- opportunity denominators by kind/truncation, contradictions, eligible counts;
- eligibility label counts and reaction-window refusals;
- artifact counts and completeness degrees;
- metric snapshots with state/value/sampleSize/reason and `historyScans: 0`;
- segment summaries and read-only closed-segment/world-sample accessors;
- current mode/segment header and `learningEligible` status.

### Acceptance checks

The planned implementation must prove:

1. **Fixed-tick determinism** — identical authoritative inputs produce identical
   samples, opportunities, identities, metrics and state; no wall clock,
   `Math.random` or frame count affects results.
2. **Cadence independence** — draining the same producer stream at 120 Hz and at
   a lower observation cadence produces the same opportunity identity,
   denominators and metric counts; only observation/dedup counters differ.
3. **Duplicate rejection** — repeated frames of one `(opportunityId, occurrence)`
   and repeated `SPEED_SAMPLE` event ids do not inflate counts or durations.
4. **Eligibility monotonicity** — a constrained/excluded/not-observable window
   never returns to `ELIGIBLE`; precedence order is enforced.
5. **Reaction safety** — hidden/occluded stimuli and pause/focus spans create no
   reaction sample; response attempts are refused with closed reasons.
6. **Artifact prefix** — a collision/teleport/pause/incomplete artifact keeps
   only the pre-artifact prefix usable, marks completeness explicitly and
   refuses fully suppressed windows.
7. **Normalization** — equal normalized demand across the two base vehicle
   classes yields equal candidate SI values; `CAPABILITY_LIMITED` is a lower
   bound and never a preference; raw SI remains inspectable.
8. **Storage pressure** — caps refuse/retire/drop exactly as documented;
   cumulative denominators survive; finalization of an incomplete source fails
   closed; chunks transfer owned copies without detaching live data.
9. **Whole-fleet visibility** — hidden/off-camera taxis and civilians are
   recorded and counted; camera selection never filters world samples or fleet
   metrics.
10. **Unavailable vs zero** — every metric with no denominator reports
    `UNAVAILABLE`, `value: null`, closed reason; every real zero reports
    `AVAILABLE`, `value: 0` with numeric `sampleSize`.
11. **Mode isolation** — MANUAL and AUTO telemetry appear in history/metrics
    but never become learning demonstrations; comfort counts all modes with a
    passenger; behavior counts only eligible opportunities.
12. **Impact separation** — collision impulse is excluded from command/comfort
    and reported as a separate impact fact.
13. **Bounded hot path** — no per-tick JSON, no history scans, no unbounded
    arrays and no unhandled throw under memory pressure.
14. **120 Hz conversions** — every time formula uses `ticks / 120` (or
    `ceil(seconds × 120)`) and no legacy 60 Hz constant remains in target code.

### Open questions / ambiguities

- Legacy docs used 60 Hz throughout and 20 Hz/10 Hz analysis examples. The target
  fixed tick is 120 Hz; this document adapts cadence examples to 6-tick (20 Hz)
  and 12-tick (10 Hz) spacing, but the final analysis/metric cadence constants
  must be chosen and frozen in one module before implementation.
- Target persistence for telemetry segments and metric snapshots is unspecified.
  Base persistence is only sprint best times (`localStorage`). Any future
  persistence must preserve the same identity, completeness, checksum/version
  and bounded-storage rules; it must not feed MANUAL/AUTO data into learning.
- The base has no ride lifecycle, traffic signal controller or policy layer yet.
  Service/behavior/comfort formulas are fixed target contracts, but their exact
  authoritative producers will be created with those future systems and must
  report facts (not let telemetry invent them).
