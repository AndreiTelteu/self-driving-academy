# Learning

This document is the source of truth for the planned **style-learning system**:
the three driving modes, eligible evidence, per-key estimators, confidence and
blending, candidate validation, the serial worker/queue, the live learning
loop, explanations/notifications, edge cases and integration points. The pure
parameter registry, evidence ledger, sufficiency thresholds and confidence
layer exist in `src/sim/parameters.js` and `src/sim/evidence.js`, PBI 295
adds the pure V1 per-key estimators and catalog candidate-validation helpers in
`src/sim/estimators.js`, PBI 296 adds the pure blend, atomic profile-delta
gate, immutable profile store, common-tick activation/continuity and
learning-epoch barrier in `src/sim/profiles.js`, and PBI 297 adds the pure
serial job queue/worker, epoch-ledger recomposition, materialized
closed-segment live adapter, activation publication coordination, persistent
explanations and bounded notification feed in `src/sim/learning.js`; PBI 346
adds the learning/profile panel, transient notification view, pure projections
and host service/router/barrier adapters in `src/ui/learning-panel.js`
composed by `src/main.js` over a real profile store, activation router, barrier,
live loop and manual-tuning controller for the UI read/write flow. PBI 321
wires live fleet-taxi MANUAL/LEARNING segment lifecycle and 20 Hz telemetry
sampling through `src/sim/taxi-service.js`; full learning-pipeline consumption,
live profile application/persistence and HUD mode indicator remain planned.

Related documents: [Architecture](ARCHITECTURE.md) for the composition root and
120 Hz loop, [Data formats](DATA_FORMATS.md) for pack/manifest conventions,
[Parameters](PARAMETERS.md) for the 80-key catalog, [Profiles](PROFILES.md) for
immutable versions and activation, and [Telemetry](TELEMETRY.md) for segment
capture, opportunities, eligibility, artifacts and metrics.

## Status and base facts

`Status: Partial` — PBI 291 adds the pure telemetry foundation in
`src/sim/telemetry.js` and `src/sim/segments.js` (20 Hz fixed-tick sample
recorder, frozen segment headers/lifecycle/dedup, artifact filter with usable
prefixes and vehicle-class normalization), and PBI 292 adds the pure bounded
opportunity registry, cumulative denominators, monotone eligibility/reaction
windows, observability classification and read model in
`src/sim/opportunities.js`, PBI 293 adds the V1 parameter catalog/registry in
`src/sim/parameters.js`, and PBI 294 adds the pure bounded evidence ledger,
sufficiency thresholds, effective episode count and confidence/contradiction
layer in `src/sim/evidence.js`. PBI 295 adds the pure deterministic V1 estimators for all
24 M keys in `src/sim/estimators.js` (`tests/estimators.test.mjs`): six
estimator families, robust documented formulas, closed
`CANDIDATE`/`UNIDENTIFIED`/`INSUFFICIENT_EVIDENCE`/`UNOBSERVED`/`REFUSED`
statuses, PBI 294 evidence/confidence integration, unpublished candidates and
catalog candidate-validation helpers (`validateEstimatorCandidate`,
`validateEstimatorCandidates`, atomic `estimateAll`). PBI 296 adds the pure
blend/composition (`blendProfileUpdate`, `composeLearningDelta`), atomic
profile-delta gate (`validateProfileDelta`), immutable profile store/activation
and learning-epoch barrier in `src/sim/profiles.js` (`tests/profiles.test.mjs`).
PBI 297 adds the pure serial job queue/worker and live loop adapter in
`src/sim/learning.js` (`tests/learning.test.mjs`): bounded queue admission
(default 8 pending, 16 MiB, 256 proposals per epoch, 4096 episodes / 1 MiB per
request), coalesced microtask/explicit stepping, optional shared governor
handoff, closed pipeline statuses and job states, same-generation epoch-ledger
serial recomposition, stale epoch/profile/base refusal with explanations,
pause/resume and session-reset cleanup, deterministic cost/tick-timing
counters, persistent explanation snapshots and a bounded transient notification
feed whose RESULT label is `candidate validat, nu publicat` and whose PUBLISHED
state requires a real APPLIED activation payload. PBI 346 mounts the real
persistent explanation panel and bounded transient notification view in
`src/ui/learning-panel.js` (`tests/learning-ui.test.mjs`,
`tools/probe-learning-ui.mjs`): RESULT stays `candidate validat, nu publicat`
with `data-published="false"` until a real APPLIED activation payload produces
PUBLISHED; explanations show consumed keys, values, deltas, episodes, contexts
and source segments; the panel uses the shared `panels.js` host (open-only 10 Hz
refresh, focus trap/Escape, zero global listeners) and the notification view
keeps at most three `role="status"` rows with throttled writes; foreign or
old-epoch/segment events are shown as STALE without replacing current results.
`src/main.js` composes the in-memory store, activation router, barrier host
(with applied-learning base adoption), live loop and manual-tuning controller
for the UI flow over the two hero vehicles; PBI 321 adds live fleet-taxi
MANUAL/LEARNING segment lifecycle and 20 Hz telemetry-writer intake through
`src/sim/taxi-service.js`; full pipeline consumption, fleet-actor profile wiring
and persistence remain planned. The live loop consumes materialized segment
reads and exposes a host `onActivationApplied` hook rather than mutating the
PBI 296 barrier.
PBI 298 adds the pure `MANUAL_TUNING` slider foundation in
`src/sim/manual-tuning.js` (`tests/manual-tuning.test.mjs`): drafts bound to
`baseVersionId`, no-evidence deltas/versions, cancel/zero-difference/stale-base
refusals and epoch invalidation through the shared barrier without XP, missions
or evidence writes. PBI 346 adds the real slider UI and confirmation flow in
`src/ui/learning-panel.js` (cancel/no-difference/stale refusals and zero
evidence/XP counters surfaced in `tests/learning-ui.test.mjs` and the browser
probe); PBI 321 wires live fleet-taxi MANUAL/LEARNING telemetry segments and
20 Hz samples, while full pipeline consumers, profile application and
persistence remain planned. The
only other mode-like activity in the base is the sprint race state
(`free → countdown → racing → finish → free`) and the `?test` demo autopilot;
neither is a learning mode.

`Status: Implemented in base` — the base already provides the fixed **120 Hz**
authoritative step, the deterministic two-axle driver model with two playable
cars (Akari R `index 0`, Kai GT `index 1`), a 120 m street grid with
junctions at multiples of 120, ±600 m bounds / ±635 m wall, fleet traffic, and
a single composition root `src/main.js`. Cross-domain mutable state lives only
in `src/core/runtime.js`. The base persists only sprint best times
(`shuto.sprint.v1.<index>` in `localStorage`); it does not persist profiles or
learning data.

## Proposed module map

All proposed paths are new; existing files are marked.

| Module | Responsibility |
| --- | --- |
| `src/sim/estimators.js` (implemented foundation, PBI 295) | V1 per-key estimators for all 24 M keys, robust documented formulas, PBI 294 evidence/confidence use, closed refusal statuses/reasons, unpublished frozen candidates and catalog candidate-validation helpers (no blend, profile, queue or live wiring) |
| `src/sim/learning.js` (implemented foundation, PBI 297) | Pure bounded serial job queue/worker, epoch-ledger recomposition, materialized closed-segment live loop adapter, activation publication coordination, persistent explanations and bounded notification feed; UI flow composed in `src/main.js` (PBI 346) and live fleet-taxi MANUAL/LEARNING telemetry capture exists (PBI 321), while full telemetry/pipeline consumption and persistence wiring remain planned (the evidence ledger/confidence layer lives in `src/sim/evidence.js`, PBI 294; per-key estimators live in `src/sim/estimators.js`, PBI 295; pure blend/composition and profile-delta validation live in `src/sim/profiles.js`, PBI 296) |
| `src/sim/telemetry.js` (implemented foundation, PBI 291) | Pure 20 Hz tick sample recorder, artifact filter, class normalization and bounded snapshot/restore; PBI 321 hooks MANUAL/LEARNING fleet-taxi segment open/close and 20 Hz sampling in `src/sim/taxi-service.js`, while full closed-segment world composition/consumers remain planned |
| `src/sim/segments.js` (implemented, PBI 291) | Frozen segment headers, `OPEN`/`CLOSED`/`INCOMPLETE` lifecycle, close reasons and segment-ID deduplication |
| `src/sim/opportunities.js` (implemented foundation, PBI 292) | Pure bounded five-kind opportunity registry with stable IDs, one outcome per episode, truncation exclusion and cumulative denominators; monotone eligibility/reaction windows with closed refusal reasons, conservative observability checks and frozen read model; live producer/learning wiring remains planned |
| `src/sim/evidence.js` (implemented foundation, PBI 294) | Bounded deterministic per-key evidence ledger from opportunities/windows/prefixes/episodes, sufficiency thresholds for estimators, effective observation count with frame/correlation folding, confidence states, quality, uncertainty and explicit contradictions; never publishes or creates jobs/profiles/versions; live wiring and full estimator/pipeline integration remain planned |
| `src/sim/profiles.js` (implemented foundation, PBI 296) | Pure deterministic blend/composition, atomic profile-delta validation, immutable profile store/history, common-tick activation controller, continuity guard/memo and learning-epoch barrier (injected ports; live wiring remains planned) |
| `src/sim/manual-tuning.js` (implemented foundation, PBI 298) | Pure immutable `MANUAL_TUNING` slider drafts bound to `baseVersionId`, atomic no-evidence delta/version creation, cancel/zero-difference/stale-base refusals and two-call epoch invalidation through the shared barrier (no XP/missions/evidence; UI wiring remains planned) |
| `src/ui/learning-panel.js` (implemented, PBI 346) | Accessible learning/profile dialog (explanations, profile history/key rows, restore/new/style reset, confirmed `MANUAL_TUNING` sliders), transient notification view, pure explanation/notification/profile/manual read-model projections, activation router and barrier adoption host over the shared `panels.js` host; zero global listeners and open-only refresh |
| `src/main.js` (existing) | Only composition root: constructs modules, wires fixed tick, mode input and UI; exposes debug handles through the documented `sim` API |
| `src/core/runtime.js` (existing) | Only sanctioned cross-domain mutable state (`sim`, `city`, `skywellSources`) |

Factories must never build themselves on import. Learning modules must not add
implicit globals, a second renderer, a second simulation, a second estimator
store or a second profile ledger.

## Modes: AUTO, MANUAL and LEARNING

`Status: Partial` — pure control authority and the six mode transitions are
implemented in `src/sim/modes.js` (PBI 290, tests `tests/modes.test.mjs`),
including the single `PLAYER` seat, same-tick segment records, `learningEligible`
frozen at segment open and host input gates; `src/main.js` steps the controller
on the fixed tick and (PBI 321) wires live fleet-taxi MANUAL/LEARNING takeover
and segment telemetry capture through `src/sim/taxi-service.js` (20 Hz samples
with real pose/input/ride phase). The closed-segment learning pipeline consumer,
worker queue, profile application and visible HUD indicator remain planned.

The three modes describe who supplies the driving command and whether the
segment may produce learning evidence:

| Mode | Control source | Segment / learning effect |
| --- | --- | --- |
| `AUTO` | Autonomy policy for the actor | No intervention segment; no learning job |
| `MANUAL` | Player/driver input takes priority | Records telemetry and history; **never learns** |
| `LEARNING` | Player/driver input supplies demonstrations for style learning | Opens a learning-eligible segment when eligible; closed eligible segments may enter the learning pipeline automatically |

### Transitions and input actions

Planned input actions (handled in `src/main.js` input mapping, with remapped
input respected through the same accepted path):

| Action | Allowed transitions |
| --- | --- |
| `TAKE_MANUAL` | `AUTO → MANUAL` |
| `REQUEST_LEARNING` | `AUTO → LEARNING`, `MANUAL → LEARNING` |
| `RETURN_TO_AUTO` | `MANUAL → AUTO`, `LEARNING → AUTO` |
| `LEAVE_LEARNING` | `LEARNING → MANUAL` |

Concrete key bindings are an open decision and must not collide with current
`src/main.js` commands: the base already binds `M` to mute and `L` to sky.
See the proposed fleet/taxi key map (`E` take over in `MANUAL`, `U` request
`LEARNING`, `Z` return to `AUTO`) in [FLEET.md](FLEET.md). `src/sim/modes.js`
validates remappable abstract action bindings (`TAKE_MANUAL`, `REQUEST_LEARNING`,
`RETURN_TO_AUTO`, `LEAVE_LEARNING`) against the reserved base keys (`M`, `L`,
`G`, driving/menu keys) and exposes `PROPOSED_MODE_BINDINGS` with `E`/`U`/`Z`
free and `LEAVE_LEARNING` still unbound; persisted remaps, the Settings dialog
and live host dispatch into `submitIntent` are implemented in PBI 345
(`src/core/settings.js`, `src/ui/settings-panel.js`, `src/main.js`).

Rules:

- A mode change closes the old segment and opens the new segment on the **same
  accepted fixed tick**. There is no gap tick and no duplicate segment id.
- Only a closed, `LEARNING`, `learningEligible: true` segment belonging to the
  current profile/player/generation can feed learning. MANUAL records telemetry
  and history but never creates evidence or a job. AUTO is not a no-op learning
  segment: it has no intervention segment and is skipped before queue admission.
- Ineligible LEARNING segments are recorded/skipped as `SKIPPED_INELIGIBLE`;
  open or incomplete segments are `SKIPPED_INCOMPLETE`.
- Selecting another vehicle or changing camera does not claim control
  authority; selection/camera remain separate from the seat/control state.
- In MANUAL and LEARNING the player's command has priority. A profile activation
  records the active version on the vehicle but does not overwrite the held
  command, seat, control mode or input.
- Pause and focus loss are suspension artifacts, not reactions or ticks: a
  pause/focus span never contributes reaction time, dwell ticks or evidence.
- Switching vehicle, profile, epoch, session, world or assist preferences closes
  the current segment at the accepted tick and opens a new one; jobs from a
  foreign/old generation cannot publish.

MANUAL remains a first-class telemetry/history mode and a way to take over the
car; it is deliberately not a learning mode. LEARNING analysis and publication
are automatic after an eligible segment closes, with no per-segment confirmation
prompt. A player who wants a new base can explicitly create a new profile or
reset style through the profile barrier ([Profiles](PROFILES.md)).

## Evidence model and eligibility

`Status: Partial`

PBI 294 implements the pure per-key evidence ledger and qualification in
`src/sim/evidence.js` (`tests/evidence.test.mjs`): frozen sufficiency
thresholds via `EVIDENCE_THRESHOLDS` / `getSufficiencyThresholds` /
`listSufficiencyThresholds`, entry qualification against resolved
learning-eligible opportunities and matching free-traffic windows with usable
prefixes and key requirements, dedup by `(opportunityId, occurrence)`, closed
`NO_EVIDENCE`/`INSUFFICIENT`/`READY`/`EXCLUDED` read-model states, bounded
`maxEpisodes` memory accounting and explicit refusal codes. Live telemetry
producers and estimator integration remain planned.

Learning evidence is accumulated per eligible parameter key. Every evidence
entry requires:

1. A resolved, learning-eligible opportunity from the telemetry registry and a
   matching eligibility window (`ELIGIBLE`, `FREE_TRAFFIC` where the key
   requires it);
2. A usable artifact-filter prefix (`PREFIX_ELIGIBLE`); fully suppressed or
   non-eligible windows contribute nothing;
3. Matching identity across opportunity, window, segment, vehicle,
   incarnation, session and world epoch;
4. For acceleration/deceleration/lateral channels, an intentional normalized
   feature (not a `CAPABILITY_LIMITED` lower bound);
5. For reaction-time keys, an observable stimulus with a measured integer
   `reactionTicks`; no frame-count or wall-clock proxy.

There is no path to turn an external label (LEADER, BLOCKED_GREEN,
MECHANICAL_LIMIT, IMPACT) or an excluded label (PAUSE, FOCUS_LOST,
MANUAL_SEGMENT, AUTO_SEGMENT, NOT_OBSERVABLE) into free-traffic evidence.

Deduplication uses `opportunityId + occurrence`: repeated observations of the
same physical occurrence update the same evidence episode; a new occurrence is a
new episode. `observationCount`, frame count and cadence never enter identity.
For truncated segments, only the pre-artifact prefix contributes; lost or
incomplete observations remain incomplete rather than becoming zero.

Evidence read-model states are closed:

- `NO_EVIDENCE` — no qualifying evidence;
- `INSUFFICIENT` — some evidence but below threshold;
- `READY` — evidence threshold met (only sufficient evidence, not publication
  or `estimable`);
- `EXCLUDED` — no qualifying context; the parameter remains unchanged.

Missing evidence is distinct from an observed zero. A parameter with no
qualifying context stays unchanged and reports `unchanged: true` with a closed
reason such as `NO_QUALIFYING_EVIDENCE`; `READY` alone does not publish or
activate a key.

### Starting evidence thresholds

The 24 M keys have per-key evidence thresholds (starting calibration values,
not guarantees). They are exposed read-only for estimators by
`src/sim/evidence.js` (`EVIDENCE_THRESHOLDS`, `getSufficiencyThresholds(key)`,
`listSufficiencyThresholds()`); exposure floors convert to 120 Hz ticks
(`minimumEpisodeTicks`: 1200 for speed keys, 30 otherwise) and varied-speed
requirements are enforced by the ledger and confidence layer:

| Key | Evidence context | Channel | Min episodes | Extra threshold |
| --- | --- | --- | ---: | --- |
| `speed_delta_urban` | FREE_TRAFFIC urban | speed sample | 1 | 10 s usable free traffic |
| `speed_delta_residential` | FREE_TRAFFIC residential | speed sample | 1 | 10 s usable free traffic |
| `curve_lateral_accel` | FREE_TRAFFIC curve | acceleration | 3 | — |
| `intersection_approach_speed` | FREE_TRAFFIC approach | speed sample | 3 | — |
| `desired_acceleration` | FREE_TRAFFIC | acceleration | 3 | — |
| `comfort_deceleration` | FREE_TRAFFIC | deceleration | 3 | — |
| `acceleration_jerk` | FREE_TRAFFIC | acceleration | 3 | — |
| `brake_reaction_delay` | FREE_TRAFFIC + observable stimulus | deceleration | 3 | measured ticks |
| `following_time_headway` | LEADER following | headway pair | 3 | varied speeds |
| `following_min_gap` | LEADER following | headway pair | 3 | varied speeds |
| `queue_standstill_gap` | LEADER queue | headway pair | 3 | ego and leader < 0.1 m/s |
| `following_speed_gain` | LEADER following | headway pair | 3 | varied speeds; separately observed gain |
| `red_stop_probability` | RED eligible | STOP/opportunity result | 3 | — |
| `green_start_delay` | GREEN unblocked departure | departure delay | 2 | — |
| `red_stop_line_offset` | RED eligible | STOP/opportunity result | 3 | — |
| `late_red_brake_threshold` | RED eligible | deceleration | 3 | — |
| `stop_full_probability` | STOP eligible | STOP result | 3 | FREE_TRAFFIC, STOP line |
| `stop_dwell_time` | STOP eligible | STOP result | 3 | measured dwell ticks |
| `stop_line_offset` | STOP eligible | STOP result | 3 | measured offset |
| `yield_time_gap` | YIELD with observed priority | headway pair | 3 | accepted/refused separation |
| `lane_change_front_gap` | optional completed lane change | lane-change result | 3 | route-required excluded |
| `lane_change_back_gap` | optional completed lane change | lane-change result | 3 | route-required excluded |
| `lane_change_speed_gain` | optional completed lane change | lane-change result | 3 | route-required excluded |
| `lane_change_cooldown` | optional completed lane changes | measured tick gap | 3 | measured ticks, not frames |

The 56 R keys have no active estimator in the initial stage; they remain
reserved/unobserved and candidate validation rejects a learned delta for them
until an explicit extension stage opens them.

## Per-key estimators

`Status: Partial` — PBI 295 implements the pure V1 estimator module in
`src/sim/estimators.js` (`tests/estimators.test.mjs`): all six families and all
24 M keys, robust formulas below, closed statuses (`CANDIDATE`, `UNIDENTIFIED`,
`INSUFFICIENT_EVIDENCE`, `UNOBSERVED`, `REFUSED`) and closed reasons, optional
PBI 294 evidence read-model gating and confidence assessment, catalog candidate
validation and atomic refusal helpers. Blend, profile publication and live
pipeline wiring remain planned.

All estimators are pure, deterministic, candidate-only functions: they never
mutate the evidence ledger, write a profile, publish or set `implemented` /
`estimable`. They return frozen candidates with key, status, value or interval,
unit, evidence summary, reason/reasons, confidence state/level, quality,
uncertainty, contradiction, contexts and diagnostics. Missing samples stay
`UNOBSERVED`/`null`, never zero. Values (and interval endpoints) are clamped
only to the catalog inclusive range after computation (`clampedToBounds` and
`rawValue` reported); risky-but-valid values are not coerced toward a safe
default.

Implemented API and input contract:

- `estimateKey(key, input)` estimates one V1 M key; `estimateAll(inputsByKey)`
  estimates all 24 in catalog order and validates them atomically. Family
  wrappers are `estimateSpeedPacing`, `estimateLongitudinal`,
  `estimateFollowing`, `estimateSignals`, `estimateStopYield` (alias
  `estimateStopAndYield`) and `estimateLaneChange`. `listEstimators()` /
  `getEstimator(key)` expose a frozen registry descriptor per key; unknown and
  R keys return `REFUSED` with `KEY_UNKNOWN` / `KEY_EXTENSION_STAGE`.
- Input is `{ key?, evidence?, facts?, denominators?, referenceClass? }`.
  Facts are caller-qualified per-key observation rows (bounded to 4096) with
  120 Hz exposure ticks (`observedTicks`); malformed fields/types are refused
  with closed codes rather than guessed. `evidence` is a PBI 294 key evidence
  read model (`ledger.getKeyEvidence(key)`); when supplied it is authoritative
  for sufficiency (non-`READY` states refuse with the evidence reason) and for
  confidence via `evaluateEvidenceConfidence`. Facts-only estimation enforces
  the same thresholds (`minEpisodes`, 30-tick or 1200-tick speed exposure floor,
  varied speed bands, at least two observations — a single observation is
  `SINGLE_OBSERVATION`, never a stable candidate). `denominators` optionally
  accepts PBI 292 cumulative denominators (`byKind` registry shape or direct
  kind map) for cross-identity coverage checks. Rejected/incomplete windows,
  artifacts, non-LEARNING segments, excluded labels and capability-limited/
  non-intentional samples are counted in `evidence.excludedByReason` and never
  contribute.
- Deterministic aggregation choices for keys where the bullets below do not
  name an aggregate: median for speed/curve/approach, queue gap, brake reaction
  delay, stop dwell/offset, following speed gain and cooldown; arithmetic mean
  for green departure delay and the RED offset/horizon signal keys (the
  documented calibration limitation); trimmed nearest-rank p50 for acceleration,
  deceleration and jerk; OLS for headway/minimum gap. Reference projection for
  `desired_acceleration`/`comfort_deceleration` uses the provisional frozen
  `SEDAN_REFERENCE_CLASS` (`classMaxAcceleration = 4`, `classMaxBraking = 8`,
  `classMaxLateralAcceleration = 10 m/s²`; starting fixtures until the planned
  vehicle-class catalog exists) or an explicit validated `referenceClass`
  input; these are never profile values.
- Candidate validation helpers: `validateEstimatorCandidate(candidate)` checks
  the catalog key/stage, closed status, canonical unit, finite and in-range
  value/interval endpoints, candidate value-or-interval presence, bounded
  finite `accepted`/`refused` observations, evidence object and closed reasons.
  `validateEstimatorCandidates(list)` is atomic (any failure returns
  `accepted: []` and all errors, duplicate keys `DUPLICATE_KEY`).
  `toConfidenceCandidate(candidate)` projects a candidate to the exact field set
  accepted by PBI 294's `evaluateEvidenceConfidence`/`ledger.evaluateConfidence`.
  Candidates always carry `published: false` and `mutatesProfile: false`.
  `candidate.value`/`interval` are the estimator's unpublished output;
  `confidence`, `confidenceLevel`, `quality`, `uncertainty` and `contradiction`
  come from the PBI 294 assessment when an evidence read model is supplied
  (severe contradiction yields `confidence: 'WEAK'`, `quality: 0` and the
  preserved contradiction interval; blend must gate on that confidence/quality,
  never on raw value alone).

Tracked implementations and diagnostics: `speed_delta_*` rejects leader-bound/
blocked facts (`LEADER_BOUND_EXCLUDED`) and road-kind mismatches; curve
reconstruction accepts only intentional, non-capability-limited normalized
`lateralFraction` times the observation's class lateral ceiling with a known
positive radius; intersection approach requires explicit `stopRequired: false`;
longitudinal windows require complete free-traffic intentional features and
exclude mechanical saturation for jerk; headway OLS deduplicates by
opportunity/occurrence/leader id and reports `leaderChangeSplits`,
`residualRmsM`, slope and intercept together, refusing negative coefficients;
red probability reports `truncatedRedFacts`/`incompleteRedFacts` separately and
refuses zero certain denominator; STOP probability reports
`nonComplianceCauses`, `rollingStopCount` and `complianceDenominator` separately
and refuses missing coverage (`MISSING_STOP_COVERAGE`); YIELD and optional
LANE_CHANGE bounds report `OBSERVED_LOWER_BOUND` or `BOUNDED_INTERVAL` with
inverted intervals `UNIDENTIFIED`/`INVERTED_ESTIMATOR_INTERVAL`; lane-change
`routeRequired: true` facts increment `routeRequiredExcluded` before
measurement; lane cooldown uses only explicit `cooldownTicks / 120` (missing
tick gaps are refused with `MISSING_TICK_GAP`, never inferred from frames).

### Speed and pacing (4 keys)

- `speed_delta_urban`, `speed_delta_residential`: median of observed speed minus
  posted limit over matching `FREE_TRAFFIC`/eligible windows, separated by
  authored `URBAN`/`RESIDENTIAL` road kind. Requires at least 10 s usable
  traffic-free exposure; leader-bound or blocked samples cannot contribute.
  Deterministic median limits single-sample outliers; no additional outlier
  rejection is applied to speed.
- `curve_lateral_accel`: use the intentional normalized lateral demand from the
  vehicle normalizer multiplied by that observation's class maximum lateral
  acceleration, only when the normalized feature is intentional, the curve
  radius is known and positive, and the window is a usable eligible prefix.
  Raw lateral acceleration alone is not used; `CAPABILITY_LIMITED` cannot supply
  a curve preference. Reconstructs preferred lateral acceleration from
  class-normalized demand.
- `intersection_approach_speed`: median observed speed on explicitly marked
  approaches where no stop is required, from usable eligible prefixes.
- Check projection: a future cruise controller must map
  `min(postedLimit + speedDelta, 30 m/s)`; a leader-bound sample must produce
  no candidate.

### Acceleration and braking (4 keys)

- `desired_acceleration`: p50 of normalized acceleration fractions multiplied
  by the sedan reference ceiling, using nearest-rank p50 after trimming the
  outer 10% at each tail. The normalizer stores p90 fractions of realized SI
  demand over each class's own ceiling; both p50 normalized and raw SI
  per-class values remain inspectable. Only complete, artifact-free
  `FREE_TRAFFIC`/eligible/LEARNING windows with intentional features count.
  Collision/teleport/pause/artifact windows and `CAPABILITY_LIMITED` lower
  bounds are counted and excluded.
- `comfort_deceleration`: same robust p50-of-normalized-fractions procedure on
  the deceleration channel, bounded by the catalog range.
- `acceleration_jerk`: nearest-rank p50 after 10% tail trimming of caller-
  supplied tick-to-tick SI jerk samples (using 120 Hz delta time). A mechanical
  saturation cannot increase preferred jerk.
- `brake_reaction_delay`: measured `reactionTicks / 120` from an accepted
  preference evidence record joined to the same window and an observable
  stimulus. Missing/unobservable stimulus produces no numeric sample; never a
  frame count or wall-clock proxy.

### Following and distances (4 keys)

- `following_time_headway` and `following_min_gap`: fit
  `gapM = following_min_gap + following_time_headway × speedMps` by ordinary
  least squares on moving `LEADER` episodes. Report residual RMS in metres.
  Publish slope and intercept together only when observed speeds are distinct
  and both fitted coefficients are physically nonnegative. At a single speed,
  both remain `UNIDENTIFIED` (`WEAK_IDENTIFICATION_SPEED_VARIATION_REQUIRED`);
  never fabricate a pair. Deduplicate facts by opportunity id, occurrence and
  leader id; a leader change creates a distinct episode and increments
  `leaderChangeSplits`.
- `queue_standstill_gap`: queue facts use `QUEUE_STANDSTILL` separately, only
  when ego and leader are below `0.1 m/s` (the following standstill threshold).
- `following_speed_gain`: requires a separately observed speed-gain fact; it is
  never derived from the gap/headway coefficients.

### Traffic signals (4 keys)

- `red_stop_probability`: use cumulative eligible certain `RED` opportunities
  as denominator; `TRUNCATED` remains `incomplete` and is reported separately
  without success/failure. Zero certain denominator -> refused
  (`ZERO_CERTAIN_RED_DENOMINATOR`, value `null`), never 100%.
- `green_start_delay`: `responseTick - onsetTick` divided by **120** (measured
  from GREEN onset to departure), only for unblocked departures. Leader-blocked
  departures are counted in `blockedGreenDepartures` and excluded from the mean.
- `red_stop_line_offset` and `late_red_brake_threshold`: aggregate eligible RED
  facts per opportunity (not frames or travelled distance); offset is signed
  positive before the line, threshold is in seconds.
- The estimator verifies cross-identities but does not reconstruct missing
  events; the caller supplies cumulative denominators and authoritative timings.
  The legacy arithmetic mean is not robust to outliers; this is an explicit
  calibration limitation to revisit with scenario validation.

### STOP and yield (4 keys)

- `stop_full_probability`: only certain `STOP` opportunities that are
  learning-eligible and have a `FREE_TRAFFIC` usable prefix contribute.
  `stopCause: STOP_LINE` distinguishes a line decision; `LEADER`, `QUEUE` and
  `BLOCKED` remain in coverage denominators but are excluded from compliance.
  A rolling stop enters as a separate result, never as a complete stop. Verify
  coverage against all certain STOP facts; missing facts refuse the estimate
  rather than being assumed failures. Zero eligible denominator ->
  `ZERO_ELIGIBLE_STOP_DENOMINATOR`.
- `stop_dwell_time`: convert only measured `dwellTicks / 120`; no frame counts.
- `stop_line_offset`: use measured `stopLineOffsetM` facts.
- `yield_time_gap`: use signed priority-relation separation from yield facts.
  An accepted gap (`PROCEEDED`) means the vehicle proceeded; `YIELDED` means the
  space was refused. Only acceptances give a lower bound equal to the smallest
  accepted separation. With both acceptances and refusals report the interval
  `[max(refused), min(accepted)]`; an inverted interval is refused because
  observations do not define a coherent monotone threshold. Deduplicate by
  opportunity id + occurrence.

### Lane change and overtaking (4 keys)

- `lane_change_front_gap`, `lane_change_back_gap`,
  `lane_change_speed_gain`: facts with `routeRequired: true` are counted
  separately and excluded **before** any preference measurement. Only resolved,
  eligible LEARNING lane-change opportunities with a usable prefix contribute.
  Completed changes alone give an observed lower bound: the tightest
  gap/advantage succeeded, without claiming an exact threshold. With rejected/
  aborted opportunities, report `[max(rejected), min(completed)]` with
  `value: null`; an inverted interval marks the threshold `UNIDENTIFIED`.
  Front gap, back gap and speed advantage are measured from their own probes,
  not conflated.
- `lane_change_cooldown`: only measured tick intervals between completed
  optional lane changes, converted via `ticks / 120`; never inferred from frame
  counts or number of observations. Deduplication is by opportunity id +
  occurrence. Classification of route-required/forced maneuvers and outcomes is
  the caller's authoritative responsibility.

## Confidence, effective sample count and contradictions

`Status: Partial`

PBI 294 implements the pure confidence layer in `src/sim/evidence.js`
(`tests/evidence.test.mjs`): `computeEffectiveEpisodes`,
`evaluateEvidenceConfidence` and `ledger.evaluateConfidence(key, candidate)`
with frame/correlation folding, exposure floors, `UNOBSERVED`/`WEAK`/`ZERO`/
`OBSERVED` states, quality-derived confidence levels and uncertainty,
episode-detail coverage checks (`MISSING_EPISODE_EXPOSURE`,
`EPISODE_DETAIL_MISMATCH`), and moderate/severe contradiction handling
(`DISPERSED_EPISODE_VALUES`, `CONTRADICTORY_EPISODE_VALUES`,
`ACCEPTED_AND_REFUSED_OVERLAP`, `INVERTED_ESTIMATOR_INTERVAL`). PBI 295's
estimators consume this layer through an optional evidence read model and
`toConfidenceCandidate` projection; blend and full pipeline integration remain
planned.

The confidence layer turns a candidate plus evidence read model into explicit
quality, threshold, contradiction and uncertainty indicators. It never
publishes or changes a value.

### Effective count

`effectiveEpisodeCount` is not `sampleCount`, `observationCount`, frame count
or cadence:

1. Fold every frame of the same `(opportunityId, occurrence)` into one episode,
   keeping the maximum observed exposure.
2. Fold correlated episodes (declared by `correlatedWith`, e.g. one leader
   followed across many windows) onto the most exposed member. Without a
   correlation declaration, the episode's own identity is its correlation key.
3. Each representative contributes
   `min(1, observedTicks / minimumEpisodeTicks)`.
4. Sum the weights, round to three decimals for reporting;
   `exposureSeconds` is the sum of representative ticks divided by 120.

Thus repeated frames of one stop remain one effective episode, correlated
appearances remain one, and short intervals contribute fractionally. Exposure
floors: `minimumDurationS × 120` when the key requires it (for speed, 10 s =
**1200 ticks** at 120 Hz; the legacy 60 Hz text said 600) and a 30-tick
(**0.5 s** at 120 Hz) finite exposure floor for other keys. An episode shorter
than the exposure floor counts fractionally and produces
`SHORT_INTERVAL_BELOW_MINIMUM_EXPOSURE` if the threshold is unmet. The episode
detail must exactly cover `distinctEpisodes`; missing or mismatched detail stays
`WEAK` (`MISSING_EPISODE_EXPOSURE`, `EPISODE_DETAIL_MISMATCH`).

### Confidence states

| State | Meaning | Value |
| --- | --- | --- |
| `UNOBSERVED` | No eligible episode or no read-model evidence | `null` |
| `WEAK` | Evidence exists but below threshold, short/correlated exposure, insufficient speed variation, severe contradiction or candidate without value | `null` |
| `ZERO` | Sufficient evidence and candidate is exactly `0` | `0` |
| `OBSERVED` | Sufficient evidence and non-zero value or delimited interval | value, or `null` for interval-only |

`ZERO` is not `UNOBSERVED`: an observed zero delta, zero stop misses or zero gap
is a real value when evidence thresholds are met. `WEAK` keeps the fact that
evidence exists. Confirmed `UNOBSERVED` and `WEAK` never produce a new value.

### Contradiction and quality

- Inside a behavior group, compare the observed interval (or dispersion) with
  the catalog parameter domain. More than **15%** of the domain is `MODERATE`;
  more than **50%** is `SEVERE`.
- For accepted/refused threshold keys, the interval is
  `[max(refused), min(accepted)]`. Overlap (`max(refused) > min(accepted)`) is
  `SEVERE` contradiction.
- An estimator inverted interval is `SEVERE`.
- `MODERATE` keeps `OBSERVED` but reports the interval, `uncertainty: HIGH` and
  a quality penalty factor `0.6`. `SEVERE` forces `WEAK`, `value: null` and
  preserves the observed interval; it is not averaged away.
- `interval` is reported whenever at least two numeric values or an
  accepted/refused boundary exist. Contradiction indicators carry
  `detected`, `severity`, `interval` and a stable reason
  (`ACCEPTED_AND_REFUSED_OVERLAP`, `CONTRADICTORY_EPISODE_VALUES`,
  `DISPERSED_EPISODE_VALUES`, `INVERTED_ESTIMATOR_INTERVAL`).
- Quality is `min(1, effective / required) × penalty`; confidence derives from
  quality (`HIGH ≥ 0.85`, `MODERATE ≥ 0.6`, `LOW > 0`, else `NONE`).
  Uncertainty is `NONE` for `UNOBSERVED`, `HIGH` for `WEAK` or moderate
  contradiction, `LOW` at least twice the threshold and `MODERATE` otherwise.
- The confidence layer validates input; non-finite values, negative occurrence
  or negative exposure are rejected, not guessed. Thresholds are starting
  calibration values, not statistical significance tests.

## Blend, candidate validation and profile update

`Status: Partial` — PBI 296 implements the pure blend formula, provenance
history and effective/recency/contradiction weighting in `src/sim/profiles.js`
(`computeRecencyDecay`, `computeExposureRecency`, `computeLearningWeight`,
`blendProfileUpdate`, `composeLearningDelta`, `tests/profiles.test.mjs`); the
live pipeline and serial worker remain planned.

### Blend formula

For one key, the bounded update over the current value is:

```text
newValue = oldValue + learningWeight × (estimate − oldValue)
```

`learningWeight` is the product of:

1. **Evidence quality** — `quality` from the confidence layer (0 for
   `UNOBSERVED`/`WEAK`);
2. **Effective-count saturation** — `E / (E + 4)`, where `E` is
   `effectiveEpisodeCount` (one effective episode gives 0.2; three gives 0.43;
   twelve gives 0.75);
3. **Recency** — exposure-weighted mean of the episode representatives'
   recency, `decay(age) = max(0.05, 0.5 ^ (age / 86400 s))`; half-life is 24 h
   (simulated time, derived from tick/exposure state — not a wall-clock
   dependency) and the 5% floor keeps very old evidence without erasing it;
4. **Contradiction** — `NONE = 1`, `MODERATE = 0.5`, `SEVERE = 0`.

Per-update bounds:

| Limit | Value | Effect |
| --- | ---: | --- |
| `maxUpdateWeight` | 0.6 | A single segment cannot replace the profile in one step |
| `novelEvidenceWeightCap` | 0.15 | Less than two effective episodes cannot establish a habit |
| `saturationEpisodes` | 4 | Growth rate of weight with effective count |
| `recencyHalfLifeSeconds` | 86 400 | Recency half-life |
| `recencyFloor` | 0.05 | Minimum contribution of old evidence |
| `moderateContradictionFactor` | 0.5 | Halves step under moderate contradiction |

Value is rounded to four decimals, then clamped only to the catalog inclusive
`[min, max]` range (`clampedToBounds` reported). There is **no contraction
toward the base/default/safe band**: consistent risky evidence moves toward a
risky estimate; the step limit limits noise, not style.

Resolution states:

- `APPLIED` — sufficient point estimate; new value computed;
- `APPLIED_WITH_INTERVAL` — moderate contradiction; step halved, interval kept;
- `HELD_INTERVAL_ONLY` — observed interval without point value; value unchanged;
- `HELD_CONTRADICTION` — severe contradiction; weight 0, interval kept;
- `HELD_WEAK` — evidence below threshold/short/correlated/unavailable;
- `HELD_UNOBSERVED` — no eligible episode/no evidence.

Each update preserves full provenance: sequence, old value, estimate, new
value, learning weight, quality, saturation, effective/distinct episode counts,
recency, evidence state, contradiction severity/interval, resolution, changed,
clamped flag, episode identities (`opportunityId#occurrence`) and min/max ages.
History concatenates caller-supplied previous updates so the explanation panel
can show each step.

### Candidate validation

Every candidate delta must pass a separate numeric gate before it can become a
profile version. Validation is **atomic**: if any value or compatibility check
fails, the delta is `REJECTED` with `delta: null`, zero accepted keys and all
closed reasons; there is no partial delta or hidden clamp.

Checks per value:

1. Known key in the 80-key catalog, else `KEY_UNKNOWN`;
2. Key is one of the 24 M `initial_learning_target` keys; an R/extension key is
   explicitly rejected (`KEY_EXTENSION_STAGE`), never ignored;
3. Unit exactly equals the catalog canonical unit, else `UNIT_MISMATCH`;
4. Finite number only (`NaN`, `±Infinity`, numeric strings and other types are
   `VALUE_NOT_FINITE`);
5. Inclusive catalog range `[min, max]`, else `VALUE_OUT_OF_RANGE`; exact
   bounds accepted;
6. Unique keys (`DUPLICATE_KEY`) and non-empty value list (`DELTA_EMPTY`).

PBI 295 implements the estimator-candidate side of this numeric gate in
`src/sim/estimators.js` (`validateEstimatorCandidate`,
`validateEstimatorCandidates`, atomic `estimateAll`): catalog key/stage, closed
status, canonical unit, finite/in-range value and interval endpoints,
value-or-interval presence and bounded finite accepted/refused arrays are
checked atomically (no partial acceptance). PBI 296 implements the separate
profile-delta compatibility gate (`validateProfileDelta`) and blend applied to a
base version (`blendProfileUpdate`, `composeLearningDelta`) atomically in
`src/sim/profiles.js` (`tests/profiles.test.mjs`).

Compatibility checks (before applying anything): non-empty
`profileVersionId`; profile schema/catalog version and SI units; self-parent
rejection; expected base version match; expected engine version match. Values
are kept exactly as submitted (no implicit rounding, clamping or normalization);
metadata such as range/unit comes from the catalog copy in the accepted branch.

Validation is **numeric only**: possible collisions, traffic violations or
aggressive style are not rejection reasons. `behaviour: 'NOT_EVALUATED'` is
explicit; economic/safety consequences are outside this gate. Risk is not
invalidity, but unrealistic/inconsistent controller parameters must still pass
future controller compatibility and scenario validation before publication.

## Serial worker architecture and pipeline

`Status: Planned`

### Worker and queue

The planned estimator queue runs one job at a time off the fixed simulation
path using a bounded worker/cooperative runtime and a shared resource governor.
There is no second governor or parallel queue. The worker task is a single
bounded synchronous slice; it decodes a bounded request (at most **4096
episodes / 1 MiB**), runs the estimator/blend and returns a proposal. Requests
over the limit are rejected, not truncated.

Job identity contains:

`playerId`, `profileId`, `learningEpoch`, `baseVersionId`, `segmentId`,
`sessionId`, `worldEpoch`, `mode`, `eligible`, `order`, `key`, `baseValue`,
plus the evidence read model, episodes and candidate.

Admission rejects before queue/governor:

- `mode: MANUAL` -> `MANUAL_SEGMENT_NOT_LEARNABLE`;
- `mode: AUTO` -> `AUTO_SEGMENT_NOT_LEARNABLE`;
- `eligible: false` -> `SEGMENT_INELIGIBLE`;
- missing/invalid identity or epoch -> `IDENTITY_INVALID` / `EPOCH_INVALID`;
- unknown or R key -> `PARAMETER_UNKNOWN` / `PARAMETER_NOT_LEARNING_TARGET`;
- invalid evidence/episodes/candidate -> corresponding closed reason;
- payload over limit -> `PAYLOAD_TOO_LARGE`;
- queue full/byte limit -> `QUEUE_FULL` / `QUEUE_BYTES` with `BACKPRESSURE`.

Queue behavior:

- Submission is synchronous and returns `QUEUED` with a ticket or
  `REJECTED`/`BACKPRESSURE` with a reason.
- Dispatch is coalesced into a microtask so two interventions submitted in the
  same tick are sorted by intervention/segment `order`, not arrival.
- One job is handed to the governor once; the next starts only after a terminal
  outcome.
- Generation identity is
  `playerId + profileId + learningEpoch + baseVersionId`.
  A job from another generation invalidates older queued and active jobs
  (cancel via governor); a late old-generation result cannot compose anything.
- A late result from the **same** generation is not discarded: its proposal is
  folded into the epoch ledger and the ledger is recomposed serially in
  intervention order. A lower-order job arriving after a higher-order one is
  placed in the correct position, never overwritten in parallel and never lost.
- `order` is unique in a generation (`ORDER_CONFLICT`), `segmentId` cannot be
  reused after composition (`SEGMENT_DUPLICATE`), and `baseValue` for a key must
  be identical across the generation (`BASE_VALUE_MISMATCH`).
- Recompose is a single synchronous operation in the outcome handler; no two
  recompositions run concurrently. Each step applies the blend formula with the
  estimate and weight from the worker (independent of current value). No hidden
  clamp: a result outside the catalog is rejected atomically by candidate
  validation (`COMPOSITION_REJECTED`) and the proposal withdrawn.
- Cancellation and errors are terminal for that job, release its order and keep
  the queue functional; `dispose()` does not dispose a shared governor.
- Default bounds: max pending **8** (matching governor job capacity), max queue
  bytes **16 MiB**, max proposals per epoch **256**. Overflow returns explicit
  backpressure rather than unbounded growth.

Timing measurements should include queue wait, governor queue/service and
end-to-end time including submit through compose. Local Node/browser worker
timings are provisional engineering measurements, not FPS/GPU or gameplay
proof.

### Closed pipeline statuses

A profile pipeline composes one closed segment through the above:

| Status | When | Job | Version | Activation |
| --- | --- | --- | --- | --- |
| `COMPOSED` | Eligible LEARNING, changed composition, delta accepted | yes | exactly one | yes, next common tick |
| `RECOMPOSED` | Superseded same-generation result; last composition covers the chain | yes | exactly one | yes, next common tick |
| `NO_CHANGE` | Composition accepted, no value differs from parent | yes | none | none |
| `INSUFFICIENT_EVIDENCE` | Evidence insufficient/candidate unobserved | yes | none | none |
| `DEDUPLICATED` | `segmentId` already has a version; store returns existing | replay only | existing | none |
| `SKIPPED_MANUAL` | MANUAL or AUTO | none | none | none |
| `SKIPPED_INELIGIBLE` | LEARNING with `learningEligible: false` | none | none | none |
| `SKIPPED_INCOMPLETE` | Open/incomplete segment | none | none | none |
| `STALE_JOB` | Foreign epoch/profile/base or invalidated job | none/yes | none | none |
| `FAILED` | Domain error/rejection in validation, queue, store or activation | yes/none | none | none |

Domain codes from validation, queue, store and activation are preserved in a
`code` field and real `detail`; no third status or partial version exists. A
step-skipped segment creates no job, version or activation command.

## Live learning loop and integration

`Status: Partial` — the pure serial job queue/worker, epoch-ledger
recomposition, materialized closed-segment live adapter, activation publication
coordination, persistent explanations and bounded notifications exist in
`src/sim/learning.js` (PBI 297, `tests/learning.test.mjs`). Wiring from
`src/main.js` at the fixed-tick boundary, live telemetry writers, fleet actors
and UI remain planned; the target loop connects live telemetry to the pipeline
without duplicating any module:

1. Every fixed tick advances world physics, traffic and mode/segment lifecycle.
   Telemetry writer stores samples, opportunities, eligibility windows and
   artifacts ([Telemetry](TELEMETRY.md)).
2. A segment close (mode change, profile barrier, vehicle/session end) yields a
   closed segment. The live adapter accepts it only if it is `CLOSED`,
   `LEARNING`, `learningEligible: true`, belongs to the current player/profile/
   epoch, and has materializable segment reads. MANUAL/AUTO are skipped;
   ineligible LEARNING is skipped; open/incomplete is skipped; foreign epoch/
   profile is `STALE_JOB` before queue admission.
3. Evidence projection builds the per-parameter read model from the real
   recorded facts. One key per segment may be selected deterministically when
   the live adapter supports a single key (for example a real STOP fact has
   priority, then urban speed, then residential speed); if no candidate is
   `READY`, the segment still may produce a job with `UNOBSERVED`/`REFUSED` and
   `INSUFFICIENT_EVIDENCE`, never an invented value. General pipeline support
   can compose multiple accepted keys into one delta atomically.
4. A READY candidate enters the serial queue/worker with base version = current
   head (or explicit base), learning epoch and segment identity. While analysis
   runs, the simulation continues with the currently active profile.
5. Accepted changed composition becomes one immutable profile version with the
   current head as parent and is published to the fleet for the next common
   tick (`tick + 1`), including all taxis and civils. The live root updates the
   city style source and refreshes traffic; new vehicles read the active
   target. Unchanged/duplicate results create no second version or activation.
6. After activation applies, the learning barrier's current base is adopted to
   the newly active version without changing epoch or creating a version;
   otherwise a later restore of the old base could be falsely reported as
   already active.
7. XP, missions, money, KPI and savegame state are never modified by learning;
   the profile publication is the only output.

If a profile change request is pending (restore/import/new/reset), the barrier
closes the current segment with `PROFILE_CHANGE`, cancels old-generation jobs,
increments the epoch, opens a new segment at the same tick and publishes the
target ([Profiles](PROFILES.md)). Late/duplicate results from cancelled
generations are `STALE_JOB`/`LATE_RESULT` with no version.

Simulation determinism requires:

- no wall-clock time in scheduler/identity; all timing uses fixed ticks or
  explicitly simulated exposure;
- no hidden randomness; probabilistic policy sampling uses deterministic seeds
  per vehicle + opportunity;
- the worker never mutates live physics state or profile store directly; it
  returns bounded proposals to the serial composition;
- live learning does not block the 120 Hz step: queue/worker capacity and
  backpressure are bounded and observable;
- all cross-domain mutable state stays in `src/core/runtime.js` or is passed by
  return values through factory arguments.

## Explanations and notifications

`Status: Partial` — PBI 297 implements the persistent explanation snapshot
builder and bounded transient notification feed in `src/sim/learning.js`, and
PBI 346 implements the UI projections, accessible explanation/profile panel and
notification view in `src/ui/learning-panel.js` (`tests/learning-ui.test.mjs`,
`tools/probe-learning-ui.mjs`), fed only by real pipeline/publication results.
The display rules below are verified in Node and in the headless browser probe;
PBI 321 adds live fleet-taxi MANUAL/LEARNING segment and 20 Hz telemetry
capture; full telemetry pipeline producers, fleet-actor profile application and
persistence wiring remain planned.

### Persistent explanation

The explanation view is a strict, frozen snapshot over real pipeline results.
It explains each accepted delta by the evidence that supported it and explains
“no change” without inventing a version.

Snapshot fields include: schema version/units (SI), session/world epoch, tick,
segment id, job key, generation key, profile id, learning epoch, mode, order,
status, real version id or `null`, changes ordered by key, closed no-change
reason, missing contexts as bounded text, real error/rejection detail, and a
deterministic summary/signature recalculated by the parser.

Closed statuses:

| Status | Requirements |
| --- | --- |
| `CHANGED` | At least one change, a real `versionId`, no no-change reason, no error detail |
| `NO_CHANGE` | Zero changes, `versionId: null`, reason in `NO_NEW_EVIDENCE`, `WEAK_EVIDENCE`, `BELOW_THRESHOLD`, `UNCHANGED_ESTIMATE`; except `UNCHANGED_ESTIMATE` it requires at least one concrete missing context |
| `INSUFFICIENT_EVIDENCE` | Zero changes, `versionId: null`, closed reason and at least one concrete missing context |
| `REJECTED` / `ERROR` | Zero changes, `versionId: null`, real uppercase reason token (never `PUBLISHED`/`SUCCESS`/`LEARNED`) and optional real detail |

A change requires `evidenceCount > 0` (effective episodes, not frames or
samples), at least one real context and `delta = next - previous`. Confidence
is exactly one of `UNOBSERVED`, `WEAK`, `ZERO`, `OBSERVED`; `WEAK` requires
quality 0 and uncertainty `HIGH`; `ZERO` requires `next === 0`. `UNOBSERVED`
cannot appear on a change. Keys are unique, lexicographically ordered and the
24 M target set rejects R/extension changes. Context comes exclusively from the
job's evidence read model; an empty breakdown is reported as missing context,
not filled from the catalog.

Display projection:

- Stable rows per key with old/new value, delta and unit (for example
  `-0.3 s`), effective episode count, contexts, quality, uncertainty,
  confidence state, source segments and reason.
- Text for no new version is exactly “No new version — evidence does not
  justify a change” (localized as the UI requires) and enumerates concrete
  missing evidence/contexts; error/rejected shows the real reason and detail plus
  “No new version”. It must never say “profile published” unless a real
  applied publication payload exists.
- Multiple results from the same generation aggregate by key in deterministic
  order; the displayed version is the epoch head's composition (highest order).
  One failed job makes the whole frame failed with no partial success. A late
  or foreign job (other segment/job/epoch/session/world/generation) becomes
  `ERROR`/`STALE_JOB`, never replacing the current result.
- The panel updates only changed text, limits writes to 10 Hz (state/version/job
  changes may bypass), writes nothing for identical/malformed/stale frames and
  holds no controls or global keyboard listener. DOM stats include writes,
  updates, skipped, rejected, stale, rows, elements and `keyListeners: 0`.

### Transient notifications

Notifications display exactly received events; they never estimate, publish,
invent evidence or decide whether a profile should apply. Each has a symbol,
text and `data-*` attributes; color only reinforces state.

| State | Meaning | Published? |
| --- | --- | --- |
| `ANALYZING` | Analysis in progress | no |
| `RESULT` | Validated candidate, not published | no |
| `NO_CHANGE` | No justified change | no |
| `INSUFFICIENT_EVIDENCE` | Insufficient evidence + concrete missing items | no |
| `ERROR` | Real analysis error with reason | no |
| `REJECTED` | Candidate rejected with real reason | no |
| `CANCELLED` | Analysis cancelled | no |
| `INVALIDATED` | Analysis invalidated with real reason | no |
| `STALE` | Late result ignored | no |
| `PUBLISHED` | Profile published | yes |

Only a real explicit publication payload from the activation controller (with
`published: true` and a real publication version id) may produce `PUBLISHED`.
`RESULT` is the only way a composed worker result appears, always labeled
“candidate validated, not published”. Error/rejected/cancelled/invalidated are
never success.

Identity and binding: each event carries event id, session/world epoch, segment
id, job key, generation key, profile id, learning epoch, tick, mode, key and
order. A job key has the form `job:<segment>:<order>` and generation key
`gen:<profile>:<epoch>:<base>`. The parser rejects missing/extra fields,
overlong identities, non-finite/negative ticks and duplicated or over-four
missing items. An event whose segment/job/epoch/session/world no longer matches
the current job is reclassified `STALE` (with a derived stale event id), shown
discretely and never replaces the current result.

Missing evidence lists at most four concrete items ordered by key, each with
key, label, `UNOBSERVED`/`WEAK` state and real distinct episode count; a real
zero stays `0 episodes`, not removed or invented.

Anti-spam/accessibility limits:

- At most **3** visible notifications; a fourth replaces the oldest.
- Same `segmentId + jobKey + kind` deduplicated for a configurable 30 s window;
  duplicate event ids add no row and do not rewrite DOM.
- Notifications expire with the injected clock (15 s; `STALE` 4 s); memory is
  bounded (3 rows, 48 dedup keys, 48 event ids).
- Writes capped at 10 Hz; a new kind or segment change may bypass; identical
  state writes nothing.
- Single section with `role="status"` and `aria-live="polite"`, stable rows per
  event id, no global keyboard listener; optional dismiss buttons are removed
  from Tab order (`tabindex="-1"`). Sound is an optional port; visual
  state/text remains if sound is absent or fails.

## Edge cases and failure rules

`Status: Planned`

The learning/telemetry system must handle the following closed cases without
inventing values:

| Case | Required behavior |
| --- | --- |
| Pause / focus loss | Artifact `PAUSE` with usable prefix if data exists; no reaction/evidence from suppressed span; suspension never becomes slow reaction |
| Teleport / recovery | Artifact `TELEPORT` with recovery evidence; keep only pre-placement prefix; never learn from recovery span |
| Collision / impact | Artifact `COLLISION`; pre-impact prefix usable with own denominator; impact impulse never braking/steering preference; impacts reported separately for comfort |
| Incomplete / lost observation | `TRUNCATED`/`PARTIAL` with closed reason; no fabricated samples or values; lost checkpoint never `COMPLETE` |
| Multiple street occurrences | Count distinct opportunities separately; dedupe on `opportunityId + occurrence`, never frames |
| Short intervention | Only keys for observed context can become `READY` (e.g. speed keys with 10 s eligible exposure); others stay unobserved |
| MANUAL segment | Telemetry/history/metrics only; never job, version, activation or parameter change |
| AUTO segment | No intervention segment; explicitly skipped before job admission |
| LEARNING ineligible segment | Skipped with reason; no job/version |
| Open or incomplete segment | Skipped; no version |
| Same intervention delivered twice | Idempotent `segmentId` returns existing version (`deduplicated`); no second activation |
| Superseded/out-of-order result in same generation | Recompute serial ledger in intervention order; explicit `RECOMPOSED`; one version |
| Foreign epoch/profile/base result | `STALE_JOB`/`STALE_GENERATION`; no version/publication |
| Invalid import | Rejected before any effect: no barrier, segment close, job cancel, activation or store write |
| Late result after profile change | `LATE_RESULT`, `versionId: null`; ignored/explained |
| Crash/rollback around commit | Report real rollback/activation status; never leave split fleet or duplicate versions |
| Contradictory evidence | Moderate keeps interval and halves step; severe forces `WEAK`/no change, preserves interval |
| Observed zero | `ZERO` is a real value when evidence threshold met; applied with normal weight, distinct from unobserved |
| Weak/insufficient evidence | `NO_CHANGE`/`INSUFFICIENT_EVIDENCE`, `versionId: null`, explicit missing contexts; no fake version |
| Unknown/R key | Candidate rejected (`KEY_UNKNOWN` / `KEY_EXTENSION_STAGE`); UI shows reserved/unobserved, not learned |
| Missing safety fact | Policy key fails closed/refuses maneuver; no invented gap, permission or observability |
| NaN/non-finite/out-of-range | Validation rejects atomically; no partial application or clamp |
| Duplicate job order/segment | Closed rejection (`ORDER_CONFLICT`, `SEGMENT_DUPLICATE`); queue remains functional |
| Worker backpressure/error/cancel | Explicit status/reason; queue remains usable; simulation continues |

All explanations and notifications must consume these real outcomes; none may
upgrade a failure into success or fabricate a version id.

## Implementation map and integration points

`Status: Partial`

Suggested implementation order (`src/sim/parameters.js`,
`src/sim/evidence.js`, `src/sim/estimators.js`, `src/sim/profiles.js`,
`src/sim/learning.js`, `src/sim/manual-tuning.js` and
`src/ui/learning-panel.js` now exist with the V1 24-key catalog, 80-key schema,
sufficiency thresholds, evidence ledger, confidence layer, pure V1 per-key
estimators/candidate validation, pure blend/profile store/activation/barrier
primitives, serial worker/live feedback feed, manual-tuning drafts and the
learning/profile UI; PBI 321 adds live fleet-taxi MANUAL/LEARNING segment and
20 Hz telemetry capture, while full pipeline/fleet-profile/persistence wiring
remains planned):

1. **Catalog + base adapters** (`src/sim/parameters.js`, existing): exposes the
   80-key schema from [Parameters](PARAMETERS.md) with 24 V1 M definitions, 56
   reserved R slots, units, ranges, evidence semantics, safety caps and support
   status derived from a capability registry.
2. **Telemetry + segment lifecycle** (`src/sim/telemetry.js`, PBI 291; PBI 321
   live fleet-taxi hook): fixed 120 Hz tick samples, opportunity/eligibility
   windows, artifact filter, normalization, compaction and mode/segment events.
   PBI 321 opens/closes MANUAL/LEARNING fleet-taxi segments from accepted mode
   transitions and records 20 Hz samples via `src/sim/taxi-service.js`; full
   closed-segment pipeline consumption remains planned.
3. **Evidence + estimators** (`src/sim/evidence.js` implemented foundation for
   the evidence ledger, sufficiency thresholds, effective count/confidence and
   contradictions, PBI 294; `src/sim/estimators.js` implemented foundation PBI
   295 for the six estimator families — speed/pacing, longitudinal, following,
   signals, stop/yield, lane — unpublished candidates and catalog candidate
   validation; `src/sim/profiles.js` implemented foundation PBI 296 for pure
   blend/composition and profile-delta validation; `src/sim/learning.js`
   implemented foundation PBI 297 for the bounded serial queue/worker,
   recomposition, live adapter, explanations and notifications, with live main
   wiring still planned).
4. **Worker queue + pipeline** (`src/sim/learning.js` implemented foundation PBI
   297 + a live worker entry module still planned): bounded serial
   queue/governor, same-generation recomposition, closed pipeline statuses,
   materialized closed-segment adapter and cost/determinism checks; live main/UI
   wiring remains planned.
5. **Profile store + activation + barrier** (`src/sim/profiles.js` implemented
   pure foundation PBI 296; live fleet/persistence extension planned):
   immutable versions, common-tick activation, continuity memo,
   restore/import/new/reset with two-call epoch barrier
   ([Profiles](PROFILES.md)); `src/sim/manual-tuning.js` (PBI 298) adds the
   pure `MANUAL_TUNING` slider draft/validation/version foundation bound to
   `baseVersionId` with zero XP/mission/evidence side effects; PBI 346 wires
   the confirmed slider UI and restore/new/style-reset controls in
   `src/ui/learning-panel.js` over host activation-router and barrier-adoption
   adapters (live fleet actors and persistence remain planned).
6. **UI feedback** (`src/ui/learning-panel.js`, implemented PBI 346): persistent
   explanation/profile panel and transient notifications fed only by real
   pipeline/publication results, mounted on the shared `panels.js` host with
   open-only 10 Hz refresh and zero global listeners.
7. **Composition root**: construct all factories in `src/main.js` after the
   base world/vehicles/race pieces, run fixed-tick hooks in the existing
   120 Hz loop, expose debug handles through the documented `sim` API (under
   `?test` as `window.sim` only), and keep cross-domain state in
   `src/core/runtime.js`. PBI 346 composes the in-memory profile store,
   activation router, barrier host, live loop and manual controller for the UI
   flow and F2 panel; PBI 321 adds live fleet-taxi MANUAL/LEARNING segment and
   20 Hz telemetry intake through `taxi-service`; full pipeline/fleet-profile
   wiring remains planned. No
   module may build itself on import or use banned globals.
8. **Verification**: unit/scenario tests for deterministic evidence, nominal and
   edge-case estimators, calibration/inverse recovery with known profiles,
   cross-class normalization, same/different-generation recomposition, store
   idempotency/checksum/limits, atomic activation/rollback/continuity, epoch
   barrier/restore/import/new/reset and UI no-fake-version rules
   (`tests/learning-ui.test.mjs`), plus browser smoke on `/?test` (frames
   advancing, no console/shader errors), `tools/probe-learning-ui.mjs` and
   `npm run verify`. Telemetry/fleet live producers and persistence acceptance
   remain future steps.

## Open questions / ambiguities

- The base has no ride lifecycle, signal controller, traffic rules, fleet
  registry profile source or profile schema yet. The target contracts above
  must be attached to real authoritative producers when those modules are
  built; telemetry/learning must not invent facts they do not own.
- Legacy timing was specified at 60 Hz. All target timing is adapted to the base
  **120 Hz** fixed step (`ticks / 120`, `ceil(seconds × 120)`); the specific
  live-adapter key selection rule (single key per segment vs multi-key
  composition) must be frozen when the live pipeline is implemented. General
  candidate validation already supports atomic multi-key deltas.
- Recency decay uses a 24 h half-life as a calibration starting point. The base
  has no wall clock; target implementation must compute age from simulated
  exposure/ticks (or an explicit simulated-time input), never from wall-clock
  time.
- The legacy design mentions optional/manual style tuning as a separate
  `MANUAL_TUNING` origin. `Status: Partial` — PBI 298 implements the pure
  foundation in `src/sim/manual-tuning.js` (`tests/manual-tuning.test.mjs`):
  drafts bound to `baseVersionId`, atomic catalog validation/version creation
  with `MANUAL_TUNING` provenance and no fabricated observations/evidence,
  cancel/no-difference/stale-base refusals and two-call epoch invalidation
  through the shared barrier without XP/mission/evidence writes. UI sliders and
  live composition remain planned; it stays distinct from learning
  demonstrations.
- Persistence of profile/learning history is unspecified; base persistence is
  sprint best times only. Any future persistence must preserve profile
  immutability, checksums, bounded history and import validation.
