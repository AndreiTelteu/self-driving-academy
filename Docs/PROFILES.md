# Profiles

This document defines the planned **immutable driving-profile model**, its
version history, atomic fleet rollout, maneuver continuity, restore/import/new
profile paths, and UI expectations. None of these systems exists in the current
base.

Related documents: [Architecture](ARCHITECTURE.md) for the composition root
and frame loop, [Data formats](DATA_FORMATS.md) for pack/manifest conventions,
[Parameters](PARAMETERS.md) for the catalog, [Telemetry](TELEMETRY.md) for
evidence capture, and [Learning](LEARNING.md) for how a learned delta reaches a
profile version.

## Status

`Status: Partial` — PBI 296 implements the pure profile domain foundation in
`src/sim/profiles.js` (`tests/profiles.test.mjs`): immutable checksum-verified
versions and chained bounded history, the profile store, blend and atomic
profile-delta validation, the pure common-tick activation controller over an
injected registry port, the continuity guard/decision memo, and the two-call
learning-epoch barrier with restore/import/new-profile/reset paths. PBI 298
adds the pure manual-tuning foundation in `src/sim/manual-tuning.js`
(`tests/manual-tuning.test.mjs`): immutable slider drafts bound to one exact
`baseVersionId`/checksum, atomic `MANUAL_TUNING` delta validation and version
creation through the shared store with no evidence/observations, explicit
cancel/zero-difference/stale-base refusals, and epoch invalidation through the
existing two-call barrier; it grants no XP, completes no mission and writes no
learning evidence. PBI 297 adds the pure serial worker/queue/live learning loop
in `src/sim/learning.js` (`tests/learning.test.mjs`) that consumes the store and
activation controller for learned versions while refusing stale epoch/profile/
base results and emitting PUBLISHED notifications only from real APPLIED
activation payloads. PBI 346 adds the learning/profile UI and host adapters in
`src/ui/learning-panel.js` (`tests/learning-ui.test.mjs`,
`tools/probe-learning-ui.mjs`): the accessible profile summary/history/key rows
and explanations dialog on the shared `panels.js` host, restore/new-profile/
style-reset controls with explicit confirmation and real refusal codes,
confirmed `MANUAL_TUNING` sliders with no evidence/XP, pure read-model
projections, an activation router that re-pins newly created profiles, and a
barrier host that adopts applied learning activations without rotating the
epoch. `src/main.js` composes an in-memory profile store, activation router,
barrier host, live learning loop and manual-tuning controller over the two hero
vehicles in the fixed 120 Hz loop (F2 command/pause row) for the UI flow;
profile ids used with live learning notifications are colon-free because
generation keys are colon-delimited. **Implemented persistence foundation (PBI
338):** `src/core/profile-store.js` persists immutable profile versions and
their activations with checksums, monotonic sequence/learning epoch, atomic
version+activation transactions and fail-closed restore over the repository
stores `profiles` and `profileActivations`; it is a factory over the repository
port, not yet wired live. **Implemented profile transfer (PBI 343):**
`src/core/profile-transfer.js` (`tests/profile-transfer.test.mjs`) implements
the pure §8.1-8.3 export/import contract over the profile store, aggregate
evidence, checkpoint canonicalization and learning-epoch barrier contracts:
`self-driving-academy-profile-export` schema v1 documents with full immutable
version provenance/units/checksums, recomputed aggregate counts/indicators/
per-key evidence, reserved-key validation, strict 1 MiB/depth-24 parser and
closed refusal vocabulary; default export excludes raw telemetry (explicit pure
builder opt-in capped at 512 events; repository path never exposes it); import
writes all versions atomically through the profile-store transaction without
activating and touches no progress/settings/economy rows; explicit activation is
a separate barrier-backed step persisting active version + resulting
`learningEpoch` only after barrier commit (`TICK_NOT_REACHED` returns
`PENDING`, `ALREADY_ACTIVE` opens no second barrier, barrier refusal writes
nothing, old-epoch late results are refused). V1->V2 migration/rollback helpers
preserve V1 values/units/provenance and restore exact V1. **Implemented V2
catalog migration (PBI 355):** `src/sim/parameters-v2.js` publishes the full
schema-2/catalog-2 80-key catalog (24 unchanged V1 M definitions + 56
documented R definitions, all R `RESERVED`/unimplemented/not estimable with
`evidence: null`), and `src/core/profile-transfer.js` extends the pure
migration boundary with `migrateProfileDocumentV1ToV2Catalog`,
`commitProfileDocumentV1ToV2Migration`/`migrateProfileDocumentV1ToV2Atomic`
(one atomic `meta` row over the injected repository transaction; failure
leaves V1 rows/source untouched with `MIGRATION_FAILED` and retry works) and
`rollbackProfileV2ToV1` for both catalog-2 documents and the retained PBI 343
catalog-1 helper (`CATALOG_DEFAULTS` default marks defaults
`DEFAULT`/`CATALOG_DEFAULT` without fabricated evidence; `RESERVED_UNSET`
leaves R keys null/`RESERVED_UNSET`; post-migration edits are refused with
`MIGRATION_NOT_REPRESENTABLE`). V2 is still not a runtime reader/writer; PBI 344 wires the real transfer service into `src/main.js` and the accessible persistence UI (`src/ui/persistence-panel.js`, `tests/persistence-ui.test.mjs`, `tools/probe-persistence-ui.mjs`) over real durable profile rows plus a real barrier host over the live fleet activation/segment/physical/jobs ports; limits: the live in-memory learning-panel barrier stays separate until reload, foreign profile ids require a host-pinned barrier, and raw telemetry is never exposed by the repository/UI export path.
PBI 310 (`src/sim/fleet-actors.js`) binds the live 24-taxi + 40-civilian
population in `src/main.js` to the real common-tick activation controller: every
actor (including off-camera and future vehicles) receives the same applied
profile version at the same tick, while already-decided opportunities keep their
prior decision/profile version until the next decision tick. The existing F2
learning/profile panel composition in `src/main.js` still writes the separate
hero harness; fleet activation is exposed through the live fleet handle
(`publishProfileActivation`/`applyActivation`) and uses the same immutable
profile store versions as its style resolver. Live persistence composition,
export/import UI/flows and full learning-panel integration over fleet actors
remain planned; the base still persists only sprint best times in `localStorage`
under `shuto.sprint.v1.<routeIndex>` for the four sprint routes in
`src/sim/race.js`, unrelated to driving profiles.

`Status: Implemented in base` — `src/core/runtime.js` is the only sanctioned
home for cross-domain mutable state (`sim`, `city`, `skywellSources`), and
`src/main.js` is the only composition root. Any future profile system must be
created by `src/main.js` through factories and passed explicitly; it must not
introduce global variables such as `window.GARAGE`, `window.FLEET`,
`window.EDEN_DATA` or `window.createX`.

## Proposed module map

All paths below are proposals except `src/sim/profiles.js` (PBI 296),
`src/sim/manual-tuning.js` (PBI 298), `src/sim/learning.js` (PBI 297) and
`src/ui/learning-panel.js` (PBI 346), which exist as implemented foundations;
the PBI 346 UI flow is composed in `src/main.js`, while live telemetry/fleet
actors and persistence remain planned.

| Proposed module | Contract |
| --- | --- |
| `src/sim/parameters-v2.js` (implemented pure catalog, PBI 355) | Explicit schema-2/catalog-2 extension of the V1 parameter registry: unchanged 24 V1 M definitions + all 56 documented R definitions (category/unit/range/default/description, `RESERVED`/implemented false/estimable false/learnable false/evidence null), lookup/compatibility/value/catalog validation helpers, closed `NOT_IMPLEMENTED`/`RESERVED` estimation boundary and V1/base-physics boundary metadata; pure module, no store/runtime/consumer wiring |
| `src/sim/profiles.js` (implemented foundation, PBI 296) | Immutable profile versions, checksum, history, delta application, blend/candidate gate, common-tick activation controller, continuity guard/memo and restore/import/new-profile barrier (pure over injected ports; live fleet/persistence wiring remains planned) |
| `src/sim/manual-tuning.js` (implemented foundation, PBI 298) | Immutable slider drafts bound to `baseVersionId`, atomic `MANUAL_TUNING` delta validation/version creation without observations/evidence, cancel/zero-difference/stale-base refusals and two-call epoch invalidation through the shared barrier (no XP/missions/evidence; confirmed slider UI implemented in PBI 346 `src/ui/learning-panel.js`) |
| `src/core/profile-store.js` (implemented foundation, PBI 338; wired via PBI 344 UI) | Durable profile version and activation rows over the repository `profiles`/`profileActivations` stores: atomic version+activation transaction, checksum/chain verification on read, gap reporting, monotonic sequence/learning epoch, non-destructive import, explicit replace and fail-closed restore; composed in `src/main.js` for the PBI 344 profile export/import/activation flow over real durable rows (in-memory learning-panel barrier remains separate until reload) |
| `src/core/profile-transfer.js` (implemented pure contract, PBI 343/355) | Profile export document builder/reader (`self-driving-academy-profile-export` v1, SHA-256/SDA-CJSON-1, aggregates + reference-only telemetry, explicit raw <=512 opt-in pure builder), validated atomic import without activation, explicit barrier activation with activation-pointer/epoch persistence, legacy V1->V2 document helper (schema 2/catalog 1) and PBI 355 full V2 catalog migration (`migrateProfileDocumentV1ToV2Catalog`: schema 2/catalog 2, `CATALOG_DEFAULTS` default or `RESERVED_UNSET`, exact V1 `migratedFrom` provenance/checksums), exact `rollbackProfileV2ToV1` with `MIGRATION_NOT_REPRESENTABLE` edit refusal, and atomic `meta`-row `commitProfileDocumentV1ToV2Migration` over an injected transaction port (`MIGRATION_FAILED`, zero partial writes, source untouched, retryable); wired into `src/main.js`/`src/ui/persistence-panel.js` through PBI 344 persistence UI/service over durable profile rows plus a real barrier host over live fleet activation/segment/physical/jobs ports (limits: learning-panel barrier separate until reload, foreign profile id requires host-pinned barrier; V2 runtime remains planned) |
| `src/sim/learning.js` (implemented foundation, PBI 297) | Bounded serial job queue/worker, epoch-ledger recomposition, materialized closed-segment live adapter, activation publication coordination, persistent explanations and bounded notification feed (`candidate validat, nu publicat` RESULT, real-activation-only PUBLISHED); live telemetry/fleet/persistence wiring remains planned, UI feedback implemented in PBI 346 |
| `proposed: src/sim/telemetry.js` | Mode/segment lifecycle and telemetry facts referenced by profile provenance |
| `proposed: src/world/fleet.js` (existing file, planned extension) | Fleet registry profile reference and atomic activation at a common tick |
| `src/sim/fleet-actors.js` (implemented foundation, PBI 310) | Live authoritative taxis/civilians bound to the common-tick activation controller over the real fleet registry; future vehicles read the active/pending profile source, decisions fence the applied version |
| `src/ui/learning-panel.js` (implemented, PBI 346) | Accessible learning/profile dialog on `panels.js`: profile summary/active-pending target, base-to-head immutable version history with barriered restore, active-version key rows (reserved/unobserved/NO_EVIDENCE_RECORD), new-profile/style-reset controls with confirmation and real refusal codes, confirmed `MANUAL_TUNING` sliders, explanation frame/timeline and bounded transient notifications fed by real learning results |
| `src/ui/persistence-panel.js` (implemented, PBI 344) | Accessible Save game to file / Load game from file / Export profile / Import profile dialogs on `panels.js` with savefile progress/cancel/preview/confirm, profile aggregate export preview/import without auto-activation, separate explicit activation confirm and real closed-code alerts; mounted from Pit Lane pause rows in `src/main.js` with closed zero reads and zero global listeners |

The future implementation may split these into smaller factory modules, but
ownership boundaries must remain: the store does not publish, activation does
not decide deltas, estimators do not write versions, and UI does not invent
versions.

## Profile and delta model

`Status: Partial` — implemented as pure immutable records and checksum helpers
in `src/sim/profiles.js` (PBI 296); persistence/migration exposure and live
consumers remain planned.

Engine code version, parameter-schema/catalog version and profile version are
separate concepts. A style change must not silently change engine behavior; any
engine or schema change is explicit and compatibility is validated.

A profile version is immutable and contains at least:

| Field | Meaning |
| --- | --- |
| `profileId` | Logical profile namespace (for example an academy profile or a distinct mode profile) |
| `versionId` | Unique identifier within the store |
| `parentVersionId` | Explicit parent, or `null` for a base version |
| `schemaVersion` | Declared profile schema version |
| `engineVersion` | Engine contract version that produced/validates this version |
| `catalogVersion` | Declared parameter catalog version when applicable |
| `parameters` | Complete canonical SI values for the profile's keys |
| `evidenceByParameter` | Provenance and evidence summary per key, if any |
| `sourceSegmentIds` | Accumulated source segment identifiers in the chain |
| `sourceInterventionIds` | Accumulated intervention identifiers in the chain |
| `createdAt` / audit metadata | Creation metadata; never used to schedule simulation work |
| `provenance` | Base/derived/imported/manual-tuning origin and reason |
| `checksum` | Deterministic content checksum |

The checksum is a deterministic **FNV-1a 64-bit** hash over the canonical
content (sorted parameters, provenance, depth, metadata), not a cryptographic
signature. It must be stable across reads and change whenever a value, engine,
parent or provenance changes. `verifyProfileVersionChecksum` must be able to
recheck any record.

A profile is **deeply frozen**: parameters, provenance, source lists, delta
changes and nested entries cannot be mutated. Reads return frozen copies, not
internal references. A new change always creates a child version; the parent's
values and checksum never change.

A delta contains:

- `baseVersionId` — the exact parent used (no hidden absolute replacement);
- validator contract/version;
- `segmentId`, `interventionId` and `reason`;
- `changes`: one entry per changed key with `key`, canonical `unit`, `value`
  from the parent and new `value`;
- optional schema/catalog/engine compatibility fields.

Rules:

- A delta cannot introduce a key absent from the parent. A new key is rejected
  (`DELTA_KEY_NOT_IN_BASE`), and values not changed by the delta are copied
  verbatim from the parent.
- A version has one `profileId`; its parent must have the same `profileId`, so
  distinct profile chains cannot mix.
- Every stored key/unit/range must exist in the planned catalog
  ([Parameters](PARAMETERS.md)). Stage R/extension keys cannot receive learned
  deltas until an explicit migration opens them.
- `schemaVersion` and catalog version are declared and validated. A profile
  with a newer/unknown schema or catalog is refused before interpreting any
  value; an older supported version may be migrated only by an explicit
  migration path that preserves values, units, provenance and evidence and does
  not invent evidence for missing keys.

## Profile store

`Status: Partial` — the in-memory store is implemented in
`src/sim/profiles.js` (`createProfileStore`, PBI 296); live wiring and durable
persistence remain planned.

The store (`src/sim/profiles.js`) is an in-memory, bounded-history owner of
versions and interventions for a fixed `engineVersion`. It is created by a
factory and receives a required delta-validation port (the module also exports
the pure atomic `validateProfileDelta` gate).

Minimum operations:

- `createBase(input)` — creates a base version (`parentVersionId: null`,
  depth 0, `BASE` provenance).
- `derive(request)` — applies a validated delta to an existing parent and
  creates one immutable child.
- `getVersion(versionId)` — returns a frozen copy or `null`.
- `listVersions(profileId?)` — frozen copies in creation order.
- `getHistory(profileId, versionId?)` — base-to-head chain; without a version
  it starts from the latest version of that profile.
- `getInterventionVersion(profileId, segmentId)` — version produced by a
  segment.
- `stats()`, `clear()` and `dispose()` — bounded lifecycle and counters.

Limits and behavior:

- Default caps: **256 versions total**, **128 versions per profile**, **512
  interventions**. Limits are validated at creation. Exceeding a cap returns a
  closed rejection; the store never grows silently and never evicts parents.
- The store returns exactly two branches: `ACCEPTED` (with the version copy,
  `created` and `deduplicated` flags) or `REJECTED` (with a closed code). No
  partial version exists.
- Closed rejection reasons include disposed store, duplicate version id,
  missing parent, foreign-profile parent, self-parent, engine/version/base
  mismatch, invalid delta (with nested validator reasons), key absent from
  base, intervention conflict, provenance limit, history limit and
  intervention limit.
- Idempotency is keyed by `segmentId` scoped to `profileId`. Re-submitting the
  same segment with the same parent, engine and key/value set returns
  `ACCEPTED` with the existing `versionId` and `deduplicated: true`, even if
  the retry uses a new request timestamp or requested version id. A known
  segment with a different payload is rejected as a conflict.
- The store does **not** publish, activate, mark values `LEARNED`, compute
  estimates or mutate the parameter catalog. Publication is a separate
  activation path.

## Learning-to-profile pipeline

`Status: Partial` — pure blend/composition (`computeLearningWeight`,
`blendProfileUpdate`, `composeLearningDelta`), atomic profile-delta validation
and immutable version creation exist in `src/sim/profiles.js` (PBI 296); PBI
297 adds the pure materialized closed-segment live adapter, bounded serial
worker/queue, epoch-ledger recomposition and activation publication coordination
in `src/sim/learning.js`; wiring the live segment adapter, main loop, fleet,
UI and persistence remains planned.

Only a closed, eligible **LEARNING** segment enters the pipeline. MANUAL and
AUTO segments are skipped before queue admission; MANUAL still records
telemetry and history, but never learns. Details of evidence and estimators are
in [Learning](LEARNING.md).

Target flow:

1. A closed eligible segment is validated for profile, player, generation
   (`learningEpoch`), base version, session and world identity.
2. Evidence is projected per parameter; estimators produce candidate values or
   intervals with quality/confidence.
3. Blending computes at most one bounded candidate update per key.
4. The numeric candidate gate validates finite values, known keys, canonical
   units, inclusive catalog ranges, M-stage eligibility and base/engine/schema
   compatibility. It is atomic: any invalid item rejects the whole delta, with
   no partial delta.
5. The store creates one immutable version whose parent is the current head,
   keyed idempotently by `segmentId`. A valid composition with no value change
   is `NO_CHANGE` and creates no version. A stale/superseded result in the same
   generation may be recomposed in intervention order; a result from another
   generation/base is `STALE_JOB` and cannot overwrite the current head.
6. A changed, accepted version is published for activation at the next common
   fleet tick through the activation controller.

The pipeline has no hidden retry. A failure/rejection preserves the real domain
code and detail and produces no version and no activation. The base version is
updated only by an explicit publication/activation adoption path, not silently.

## Manual tuning versions

`Status: Partial` — PBI 298 implements the pure `MANUAL_TUNING` foundation in
`src/sim/manual-tuning.js` (`tests/manual-tuning.test.mjs`), and PBI 346 adds
the confirmed style-slider UI, staged-difference display and real
`NO_DIFFERENCES`/`CANCEL_WITHOUT_DIFFERENCES`/`STALE_BASE` refusals in
`src/ui/learning-panel.js` (`tests/learning-ui.test.mjs`,
`tools/probe-learning-ui.mjs`); live fleet actors and persistence remain
planned.

Style sliders stage an immutable draft bound to one exact profile version:

- `bindManualTuningDraft({ baseVersion, values? })` validates the base checksum,
  schema/catalog/units and catalog parameters, then freezes a draft carrying
  `baseVersionId`, `baseChecksum`, `baseParameters`, staged `values`, a
  deterministic draft/intervention identity and optional audit metadata. Staged
  updates create new revisions; the base and staged draft are never mutated.
  Drafts accept no evidence/observation/confidence fields.
- `validateManualTuningDraft(draft)` (alias `buildManualTuningDelta`) compares
  only changed values with the bound base, builds a canonical delta with
  `origin: MANUAL_TUNING`, `operation: MANUAL_TUNING`, catalog units and no
  evidence, then runs the shared atomic catalog delta gate
  (`validateProfileDelta`). Unknown/R keys, non-finite/out-of-range values,
  keys absent from the base, unchanged changes and evidence on a manual change
  reject the whole delta with closed profile reasons. Zero differences are
  refused as `NO_DIFFERENCES`; no value is clamped or rounded.
- `createManualTuningController({ store, barrier })` creates one immutable
  version through the shared store (`MANUAL_TUNING` provenance, source category
  `MANUAL_TUNING`, `delta.changes[].evidence === null`, no observations). The
  draft is validated against the current base (`barrier.getState().baseVersionId`
  or an injected `getCurrentBaseVersionId`); if that base changed in the
  meantime the apply is refused as `STALE_BASE` with no version. A matching
  already-committed intervention is an idempotent `ALREADY_APPLIED` replay.
- Applying starts the existing barrier `RESTORE` path for the new version:
  `applyDraft(draft, { tick })` returns `PENDING` for `resolveAtTick = tick + 1`
  and `resolvePending(tick)` commits the epoch rotation once (`PROFILE_CHANGE`
  segment close, target publication for the next common tick, old-generation
  job cancellation, `learningEpoch + 1`, new segment opened at the same tick,
  physical state and version checksum/mutation checks). This is the same
  two-call learning-epoch contract as restore/import.
- Cancel discards a draft with differences (`CANCELLED`, no version) and refuses
  cancellation without differences (`CANCEL_WITHOUT_DIFFERENCES`); a pending or
  already-applied draft cannot be cancelled or edited. Cancel and zero-delta
  apply touch no store, segment, activation, job or epoch state.
- The module accepts no progression/mission/evidence/job port; every result
  reports zero `xpGranted`, `xpDelta`, `missionsCompleted`, `learningJobsCreated`,
  `evidenceWrites`, `observationEntries` and `progressionCalls`.

## Atomic activation and rollout to the fleet

`Status: Partial` — the pure controller (`createActivationController`, PBI 296)
implements the pending command, common-tick atomic plan/rollback and profile
source over an injected fleet registry port; PBI 310 composes it over the real
fleet registry for the live 24 + 40 actors in `src/sim/fleet-actors.js` and
`src/main.js` (common tick verified for off-camera and future actors; full
learning UI/barrier integration over the fleet remains partial).

Activation is a single fleet-wide transaction, not a per-vehicle decision.

### Shared target

All taxis and civil vehicles use the **same style profile version**; routes,
vehicle classes and mechanical capabilities differ, but there are no hidden
extra personalities. Probabilistic policy sampling is seeded per vehicle and
opportunity, so all vehicles share the tendency without taking the same action
simultaneously.

### Common tick

- Publishing an immutable version creates exactly one `PENDING` activation
  command for a future tick.
- `activateAtTick` must be strictly greater than both the current accepted tick
  and `publishedAtTick`. Wall-clock time never schedules activation.
- `applyAt(tick)` writes nothing before `activateAtTick` (`PENDING`). It applies
  only when `tick >= activateAtTick`. The applied tick is `activateAtTick`,
  raised to the greatest tick already present in the fleet if the loop delivers
  the activation late; every vehicle receives that same tick.
- After application the command becomes `APPLIED` and is never re-applied.
  Subsequent calls are idle with no writes.

### Atomic plan and rollback

Before the first write, the entire plan is validated: every existing vehicle
exists, every state is readable and the common tick is a safe integer. Then
each vehicle receives `{ tick, appliedProfileVersion }` through one registry
update.

If a write throws, the controller restores each already-written vehicle to its
previous version and control mode, closes the command as rejected and reports
`rolledBack`, restored count and whether rollback was exact. The fleet must
never remain split across two versions. The registry may refuse to move the
tick backwards; rollback therefore restores version and control mode, and the
report states whether the tick itself was restored.

Only `appliedProfileVersion` and `tick` (and the planned audit command state)
are modified. `controlMode`, routes, rides, assignments, positions, speeds and
physics are not touched. `MANUAL`, `LEARNING`, selected, hidden and player-driven
vehicles are all included in the same plan; selection and camera visibility are
presentation state and never filter the fleet registry.

### Vehicles created later

The activation controller publishes a city profile source. A fleet registry
created with that source reads the current target on each vehicle creation:
the pending version while the command is `PENDING`, then the applied version.
A vehicle created after activation receives the active version without a second
activation. A rejected publication or rollback returns the source to the last
applied target.

### Idempotency, history and refusals

- The same `idempotencyKey` with the same target returns the existing command
  (`duplicate: true`) without a second command. Reusing a key for a different
  target is stale.
- A second distinct activation while one is pending is refused
  (`ACTIVATION_PENDING`) until the first applies or is rejected.
- Activation history keeps at most 16 commands (bounded), never evicts a
  pending command and counts dropped older commands.
- Closed refusal reasons include invalid version identity, profile mismatch,
  engine mismatch, stale version, non-advancing tick, already-pending command
  and disposed controller. Structural input errors throw the contract's
  validation error rather than inventing a domain code.

## Maneuver continuity at activation

`Status: Partial` — snapshot normalization/comparison, bounded opportunity
decision memo (`createOpportunityDecisionMemo`) and combined continuity guard
(`applyActivationWithContinuity`) are implemented in `src/sim/profiles.js`
(PBI 296); live actor snapshot capture remains planned.

Activation changes the style target; it must not teleport, reset speed,
rewrite heading, cancel a lane change, resample an already-evaluated signal
opportunity or override a player command.

The continuity guard reads a maneuver snapshot before and after the common
activation tick. A snapshot contains:

- `vehicleId`, `tick`, position, speed, heading, `controlMode`,
  `appliedProfileVersion`;
- the active lane-change latch: phase, target lane, started tick, progress and
  last-change/cooldown tick;
- the already-evaluated signal opportunity: opportunity id, occurrence,
  decision, sampled tick and profile version;
- manual authority: seat, mode and held command.

Missing parts are explicitly `null`. At activation, only
`appliedProfileVersion` and `tick` may differ. All other fields are compared
with **exact equality (`Object.is`)**, tolerance `0`. Reported violations are
closed: position changed, speed changed, heading changed, control mode changed,
lane change cancelled, manual command overridden, opportunity resampled, or
version not applied.

The opportunity decision memo is bounded (default **256**, maximum **4096**
entries, FIFO eviction). Its key is `vehicleId + opportunityId + occurrence` —
not the tick or profile version. It samples exactly once per key and returns
the stored decision on later calls, retaining the sampled version and tick.
A new opportunity is a miss and uses the newly active version. A cache hit
never calls the sampler again.

Manual authority has priority: activation never takes over a seat and never
writes the held command. `MANUAL`/`LEARNING` still receive the profile
reference, but control mode, seat and input remain unchanged.

The combined publish-and-continuity operation returns `APPLIED` only when the
activation applied and the violation list is empty. `BLOCKED` does not repair
or undo anything: the activation writes already happened and the real
activation report is preserved. This guard verifies continuity; it does not
replace lane-change or signal policy rules.

## Restore, import, new profile and style reset

`Status: Partial` — pure path helpers (`restoreProfileVersion`,
`resetStyleTarget`, `importValidatedProfile`, `createNewProfileBase`) and the
two-call learning-epoch barrier (`createProfileBarrier`) are implemented in
`src/sim/profiles.js` (PBI 296) over injected segment/physical/jobs ports; live
composition, UI and persistence remain planned. **PBI 352** adds the separate
style-restore operation in `src/core/session-operations.js`
(`createStyleRestoreOperation`, `tests/recovery-reset.test.mjs`) composing the
real PBI 296 barrier through a `{ restore, getState }` port: a first call
returns `PENDING`/`TICK_NOT_REACHED` with `resolveAtTick = tick + 1` and zero
writes; commit rotates `learningEpoch` by one with one `PROFILE_CHANGE`
segment close/open, old-generation job cancellation and one published common
activation; `ALREADY_ACTIVE` (and `SAME_TARGET`) open no second barrier and
write nothing; barrier refusal/throw returns closed `BARRIER_REJECTED`/
`BARRIER_FAILED` with `writesNothing: true`; old-generation late results are
refused via the barrier's real `checkGeneration` (`STALE_GENERATION`/
`LATE_RESULT`); world positions/decor/economy/progress/XP/daily/rewards remain
untouched and `storeEffect` is `NONE`. Pure composition only; live host/UI
wiring remains planned.

These explicit target changes use a **learning-epoch barrier** resolved at a
tick boundary. `learningEpoch` is a monotonically increasing generation of the
learning target, distinct from `versionId`.

### Two-call commit barrier

The barrier resolves only at a tick boundary:

- A first call at tick `t` records a `PENDING` barrier for `resolveAtTick = t
  + 1` and returns `PENDING`.
- A second call at `t + 1` (when the tick limit is reached) resolves the
  transaction and returns `COMMITTED` with the activation.
- A repeated call after commit returns `ALREADY_ACTIVE` without a second
  barrier.
- A duplicate request for the same target while pending/committed returns the
  existing barrier as duplicate without effects. A second different target
  while one is pending is refused (`CHANGE_PENDING`). A target equal to the
  current base is `SAME_TARGET`.

At commit, in order:

1. Read the authoritative physical state of the current segment and close the
   current segment with reason `PROFILE_CHANGE`; the receipt must confirm the
   segment, reason and tick.
2. Re-read physical state and compare with the pre-close snapshot; a change is
   a physical-state violation.
3. Settle or invalidate any pending old-generation activation: a pending
   activation for a different target is applied at the current tick if
   possible and counted as invalidated; if it remains pending because it was
   scheduled later, refuse and roll back rather than publish over it. A pending
   activation for the exact requested target may be reused.
4. Publish the target profile through the activation controller for the next
   tick.
5. Cancel unpublished learning jobs from the old generation.
6. Increment `learningEpoch` by exactly one, mark the old generation
   `CANCELLED_BY_PROFILE_CHANGE`, open the next segment at the same tick with
   the new epoch/base, and commit the barrier.
7. Keep physical state byte-identical across the rotation. Old evidence remains
   in history but can no longer produce a version; late old-generation results
   are `LATE_RESULT`/`STALE_GENERATION` with no version.

Atomicity is reported, not hidden. If activation refuses, the barrier rolls
back: the old segment is reopened with the same identity, epoch and base stay
unchanged and the report says whether rollback was exact. If a later step fails
after publication, the report preserves exactly what was activated, cancelled
and restored; there is no silent rollback of a published activation.

### Paths

| Path | Provenance | Barrier reason | Activation origin | Store effect |
| --- | --- | --- | --- | --- |
| Restore old version | `RESTORE` | `RESTORE` | `RESTORE` | None: the existing immutable version is targeted |
| Import validated profile | `IMPORT` | `IMPORT` | `IMPORT` | One new immutable version with an explicit parent |
| New profile from base | `NEW_PROFILE` | `NEW_PROFILE` | `MANUAL_TUNING` | One new base version |
| Reset style | `RESET_STYLE` | `RESTORE` | `RESTORE` | None: the base/system version is targeted |

Rules for each path:

- **Restore**: verify the version exists, belongs to the `profileId`, has the
  same engine and a valid checksum. It is not cloned, derived or edited; the
  store count and checksums remain identical. An already-active target is
  `ALREADY_ACTIVE` and opens no barrier. After commit, recheck checksum and
  parameters; a mutation is reported as a version-mutation violation, never
  hidden.
- **Import**: validate through the real publishable-profile path (schema, SI
  units, catalog keys/ranges, provenance `IMPORTED`/`BASE`), engine and profile,
  then derive a new version through the store with an explicit parent. Import
  cannot introduce keys absent from the parent and cannot import R/extension
  keys. An invalid import is `REJECTED` **before any effect**: no barrier, no
  segment close, no job cancellation, no activation, no store write; queue,
  job and current segment remain exactly as they were. Re-importing the same
  checksum/version is idempotent and returns the existing version; if already
  active it returns `ALREADY_ACTIVE`. The UI preview must validate without
  writing and enable confirmation only for a valid file.
- **New profile from base**: create a new base version from the real catalog
  defaults or validated base parameters, then publish the barrier and activation.
  Other profiles' histories are untouched. A new profile with no existing
  generation cannot use an epoch-change barrier as its first target; its first
  activation is an initial activation, not a restore/epoch change. Changing to
  a different existing `profileId` requires a pinned barrier/activation for that
  profile supplied by the host; without it the request is rejected before any
  write. A target with no existing generation reports `BASE_NOT_FOUND` for an
  epoch-change request.
- **Reset style**: activates the profile's base/system version through a
  `RESTORE` barrier without creating a learned version. It does not call any
  progression port: XP, level, missions and challenges remain identical
  (`progressionCalls` must be `0`), and profile history/checksums remain
  unchanged. It is not a savegame reset.

## Persistence and integrity boundary

`Status: Partial` — PBI 338 implements the durable profile/activation row
service in `src/core/profile-store.js` over the repository port, and PBI 343
implements the pure export/import + explicit activation contract in
`src/core/profile-transfer.js` (both verified by Node tests). PBI 344 wires
them into `src/main.js` and the accessible persistence UI
(`src/ui/persistence-panel.js`), with the real transfer service reading/writing
durable `profiles`/`profileActivations` rows and explicit activation through a
real PBI 296 barrier host over the live fleet activation/segment/physical/jobs
ports; limits: the live learning-panel in-memory barrier stays separate until
reload, foreign profile ids require a host-pinned barrier, and raw telemetry is
not exposed by the repository/UI path. The profile store, history, barrier
journal and activation commands remain in-memory runtime state for the
learning panel; PBI 296 implements the pure in-memory store/barrier primitives
in `src/sim/profiles.js` and PBI 343 transfers rows between durable stores
without creating a second store, clock, loop or renderer. The base still uses
local storage only for sprint best times. Any future live wiring must:

- serialize a versioned document with explicit schema, catalog and engine
  version plus checksum;
- reject newer/unknown schemas/catalogs, unknown keys, unit mismatches, range
  violations, reserved keys in a V1-style document and checksum mismatches
  before applying anything;
- never persist unbounded history or overwrite immutable records;
- keep XP/missions/savegame data outside profile export/import;
- make restore/import atomic across profile data and activation, so a crash
  cannot leave half a profile or a split fleet.

The current base has no such live wiring and no savegame migration for
profiles. Legacy profile migration must not fabricate `LEARNED` values,
confidence or evidence for absent keys; defaults are marked as catalog defaults
and reserved keys remain `RESERVED`/`null` or explicitly unset. The implemented
PBI 343 pure helpers (`migrateProfileDocumentV1ToV2`/`rollbackProfileV2ToV1`)
and PBI 355 full catalog helpers
(`migrateProfileDocumentV1ToV2Catalog`/`commitProfileDocumentV1ToV2Migration`/
`rollbackProfileV2ToV1`) follow this rule for export documents: every V1
value/unit/provenance/delta/history is preserved, missing keys use
`DEFAULT`/`CATALOG_DEFAULT` (`evidence: null`, no confidence/uncertainty) or
remain `null`/`RESERVED_UNSET`, every R definition stays
`RESERVED`/unimplemented/not estimable with no fabricated evidence, stored V1
rows are never rewritten in place, and V2 edits that cannot be represented in
V1 are rejected with `MIGRATION_NOT_REPRESENTABLE`. The pure helpers are not
wired into the runtime; V2 runtime profile reading/writing remains planned and
the durable migrated document is stored atomically as a `meta` row over an
injected transaction port (`MIGRATION_FAILED` leaves source untouched and
retryable).

## UI expectations

`Status: Partial` — PBI 344 adds the separate accessible persistence/transfer
dialogs in `src/ui/persistence-panel.js` (mounted from Pit Lane pause rows in
`src/main.js`): profile export with aggregate evidence and reference-only
telemetry by default, strict profile preview and explicit import confirmation
that never auto-activates or changes progress/settings/economy, and a separate
explicit barrier-backed activation confirmation with PENDING/COMMITTED/refusal
codes (`tests/persistence-ui.test.mjs`, `tools/probe-persistence-ui.mjs`).
PBI 346 implements the core profile/learning view in
`src/ui/learning-panel.js` on the shared `panels.js` host: real immutable
store/activation read models (active/pending target, profile/version/base/
engine/schema/catalog/checksum, `MISSING_VERSION` empty), base-to-head version
history with changes/provenance/sources and barriered restore, 80 catalog key
rows in order (`RESERVED`/`null`, `UNOBSERVED`, `NO_EVIDENCE_RECORD`), confirmed
new-profile/style-reset controls with epoch/progression warnings and real
refusal codes, confirmed `MANUAL_TUNING` sliders, explanation frames and
transient notifications. The dialog is open-only (10 Hz via the host), traps
focus, closes on Escape through the pause-focus port and adds no `window`/
`document` listeners; F2 opens it and a Pit Lane row exposes the same action.
Limitations: the base composition is an in-memory store over two hero vehicles
(no live fleet actors/persistence), the import preview/confirmation UI belongs
to PBI 344, switching to another existing profile requires a host-pinned barrier
(`HOST_PINNED_BARRIER_REQUIRED`), and new profile ids used with live learning
notifications must not contain `:` because generation keys are colon-delimited.

The profile UI is a read view over real immutable versions and real activation
state; it must never display illustrative data as if it were real.

- **Profile panel**: shows the active/pending target, `profileId`, `versionId`,
  base/parent, engine/schema/catalog version and checksum state. A missing real
  version is an empty with `MISSING_VERSION`, not a fabricated profile.
- **Version history**: base-to-head chain in order, with changes old value →
  new value, canonical unit, provenance/reason and source segment/intervention
  references when present. Selecting a historical version offers restore only
  through the barrier; history records are not editable.
- **Key rows**: one stable row per catalog key in catalog order. Show value,
  origin (`BASE`, `LEARNED`, `MANUAL_TUNING`, `IMPORTED` or equivalent),
  support status, evidence source and reason. Reserved keys display
  `RESERVED`/`null`; unobserved keys display `UNOBSERVED`/`null`; absent
  evidence in a version displays `NO_EVIDENCE_RECORD` rather than invented
  evidence.
- **Import**: strict preview of schema/catalog/engine/parent/validation checks
  and a diff; confirmation is enabled only for a valid file and calls the same
  barrier-backed import path. Invalid input leaves UI state unchanged.
- **Restore/new/reset**: clear provenance and warning that the operation
  rotates the learning epoch, closes the current segment and invalidates
  unpublished old-generation jobs. Reset style must explicitly state that XP,
  missions and progression are untouched.
- **Feedback**: explanation and notification views consume actual learning
  pipeline results (see [Learning](LEARNING.md)). A notification may say
  “profile published” only when it receives a real applied activation payload
  for a real version id; validated-but-unpublished candidates remain
  “candidate validated, not published”.
- **Refresh discipline**: UI reads are bounded and avoid rewriting unchanged
  DOM. The base uses canvas/HUD plus DOM pause/photo surfaces; a future profile
  view may use either, but must not add global keyboard listeners that steal
  focus from driving. Mode/takeover keys are remappable and must not collide with
  current `src/main.js` `commands` (`M` mute, `L` sky, `G` vehicle, etc.; see
  [FLEET.md](FLEET.md) §4.6 or [Learning](LEARNING.md)).

## Open questions / ambiguities

- How profile persistence is exposed to the user (in-memory session export,
  browser storage, or file import/export) is not fixed by the base. The
  integrity, immutability and atomic-activation rules above are fixed
  requirements regardless of storage.
- The legacy design uses profile schema V1→V2 migration language. PBI 355 now
  specifies the explicit V1→V2 catalog migration and exact rollback contract in
  [Parameters](PARAMETERS.md) and [Persistence](PERSISTENCE.md) §8.3 (schema 2
  / catalog 2, `CATALOG_DEFAULTS` default or `RESERVED_UNSET`, original V1
  document in `migratedFrom`, `MIGRATION_NOT_REPRESENTABLE` on edits),
  preserving the rule that migration never fabricates learned values or
  evidence; live V2 runtime profile reading/writing remains planned.
- Legacy tick references were written at 60 Hz. Target timings are fixed-tick
  at 120 Hz; all stored tick fields remain raw simulation ticks, and any
  conversion to seconds must divide by 120.
