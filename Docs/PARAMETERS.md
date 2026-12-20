# Parameters

This document is the source of truth for the driving-style parameter catalog of
the SHUTO / EDENFALL base. It separates **implemented base physics** from the
**planned, learnable driving-style catalog**.

Related documents: [Architecture](ARCHITECTURE.md) for the module graph and
120 Hz loop, [Data formats](DATA_FORMATS.md) for pack and manifest conventions,
[Profiles](PROFILES.md) for immutable versions and rollout, [Telemetry](TELEMETRY.md)
for evidence capture, and [Learning](LEARNING.md) for estimation and validation.

## Status legend

- `Status: Implemented in base` — exists and runs in the current repository.
- `Status: Planned` — target contract; no current-base implementation exists.
- `Status: Partial` — some base behavior exists, but the full target contract does not.

## Implemented in base: vehicle physics constants

`Status: Implemented in base`

The current base has the **V1 driving-style parameter registry** in
`src/sim/parameters.js`, the PBI 294 evidence/confidence ledger in
`src/sim/evidence.js`, the PBI 295 pure V1 per-key estimators plus catalog
candidate-validation helpers in `src/sim/estimators.js`, the PBI 296 pure profiles/learning-composition foundation in
`src/sim/profiles.js` (immutable profile store, blend, atomic profile-delta
validation, activation controller, continuity and learning-epoch barrier), PBI
297 pure serial queue/worker and materialized closed-segment live adapter in
`src/sim/learning.js` (activation publication coordination, explanations and
bounded notifications; live wiring remains planned), and
the PBI 303–306 pure policy consumers for all 24 M keys in
`src/sim/autonomy/` (`cruise-targets.js`, `following.js`, `longitudinal.js`,
`lateral.js`, `lane-change.js`, `signals.js`, `signal-policy.js`,
`stop-rules.js`, `stop-policy.js`, `priority-sidecar.js`, `yield-policy.js`)
and the PBI 307 explanation influence gate (`decision-explanation.js`), but
**no live wiring in `src/main.js`, no UI/persistence integration and no live
policy consumer wiring** of the catalog. The vehicle values used by
the fixed-step dynamic bicycle model remain hard-coded constants in
`src/sim/driver.js` for the two playable cars:

- `index 0` — **Akari R**
- `index 1` — **Kai GT**

The simulation advances at a fixed **120 Hz** (`dt = 1 / 120 s`) from
`src/main.js`. `createDriver(index)` returns `{ state, reset, step }`; `step(dt,
inputs, wet, traffic)` is deterministic for a fixed step and reads only its
arguments. Nothing in `driver.js` reads the planned catalog below.

| Base constant (`driver.js`) | Unit | Akari R (`index 0`) | Kai GT (`index 1`) | Meaning in the base model |
| --- | --- | ---: | ---: | --- |
| `mass` | kg | 1455 | 1525 | Vehicle mass |
| `wheelbase` | m | 2.72 | 2.64 | Front-to-rear axle distance |
| `front` | fraction | 0.445 | 0.532 | Static front-axle load fraction |
| `height` | m | 0.462 | 0.51 | Sprung/load-transfer height parameter |
| `inertia` | model constant | 1.58 | 1.69 | Yaw response denominator in the bicycle model |
| `radius` | m | 0.346 | 0.335 | Wheel radius |
| `final` | ratio | 3.73 | 3.83 | Final drive ratio |
| `gears` | ratios | 3.16, 3.24, 2.22, 1.63, 1.29, 1.04, 0.87, 0.74 | 3.3, 3.13, 2.11, 1.55, 1.21, 0.97, 0.806 | Gearbox ratios |
| `idle` | rpm | 990 | 895 | Idle engine speed |
| `shift` | rpm | 8100 | 7370 | Upshift reference speed |
| `red` | rpm | 8400 | 7700 | Redline / maximum engine speed |
| `torque` | N·m | 695 | 544 | Peak torque scale |
| `efficiency` | fraction | 0.896 | 0.874 | Drivetrain efficiency |
| `cda` | m² | 0.656 | 0.711 | Aerodynamic drag area |
| `traction` | fraction | 0.735 | 0.636 | Driven-axle traction factor |
| `grip` | coefficient | 1.39 | 1.322 | Tyre grip multiplier (`grip × 9.81 m/s²`) |
| `damping` | multiplier | 1 | 0.92 | Sprung-mass damping multiplier |
| `steer` | rad | 0.586 | 0.625 | Maximum steering angle |
| `shiftTime` | s | 0.096 | 0.151 | Gear-change torque interruption |

Other implemented dynamics in `src/sim/driver.js` include wet grip scaling
(`1 - 0.222 × wet`), speed-dependent grip/steering limits, engine braking and
reverse hold, a three-disc hull colliding with the **±635 m** wall and **120 m**
block corners, traffic contacts, and a damped heave/pitch/roll suspension. These
are **base simulation constants**, not entries in the planned catalog.

## Implemented V1 parameter registry

`Status: Implemented in base` — registry, schema and validation only.

`src/sim/parameters.js` implements the versioned registry with
`schemaVersion = 1`, `catalogVersion = 1`, `units = 'SI'` and the 80-key schema
layout (10 categories × 8 slots: 24 M initial-learning-target keys and 56 R
reserved extension slots). The 24 V1 M keys carry frozen definitions with
canonical unit, inclusive `[min, max]` range, default, role, stage, evidence
semantics (context, channel, minimum episodes, duration floor in seconds and
120 Hz exposure ticks, requirement tokens) and derived support metadata
(`implemented`/`estimable` from the capability registry): all 24 M keys are
`implemented: true` because each has a real pure policy consumer in
`src/sim/autonomy/` (PBI 303–306, including `yield_time_gap` in PBI 306), while
`estimable` stays false until the live evidence/learning pipeline is wired. The
56 R keys are reserved schema slots with no unit, range, default, role or
evidence yet; validation rejects them with `KEY_EXTENSION_STAGE` and they
remain `implemented: false`.

Public surface: `PARAMETER_CATALOG`, `PARAMETER_SCHEMA`, `PARAMETER_CATEGORIES`,
`PARAMETER_SCHEMA_KEYS`, `PARAMETER_DEFINITIONS`, `PARAMETER_ENTRIES`,
`PARAMETER_DEFAULTS`, `SAFETY_CAP_RULES`, lookup helpers (`getParameter`,
`listParameters`, `getParameterSupport`, `getSafetyCaps`, …), validation helpers
(`validateCatalog`, `validateCatalogCompatibility`, `validateParameterValue`,
`validateParameterAssignments`) and the read-only `BASE_PHYSICS_BOUNDARY`
(referencing the Akari R / Kai GT constants from `src/sim/driver.js`, which
remain owned by that module and are never style keys).

Closed validation reasons are `KEY_UNKNOWN`, `KEY_EXTENSION_STAGE`,
`UNIT_MISMATCH`, `VALUE_NOT_FINITE`, `VALUE_OUT_OF_RANGE`, `ENTRY_INVALID`,
`ENTRIES_EMPTY`, `DUPLICATE_KEY`, `SCHEMA_VERSION_UNSUPPORTED`,
`CATALOG_VERSION_UNSUPPORTED` and `UNITS_UNSUPPORTED`; catalog self-validation
uses closed `PARAMETER_CATALOG_ERRORS` codes.

## Implemented V2 parameter catalog (PBI 355)

`Status: Partial` — the complete 80-key V2 catalog metadata/definitions,
validation boundary and explicit V1→V2 profile document migration/rollback
exist as pure modules; the 56 R keys remain reserved, unimplemented and not
learnable in the catalog capability registry, and have no estimator, evidence
ledger, physics/driver coupling, persistence or live policy consumer. PBI 356
adds isolated pure policy consumers for 32 of the 56 R keys inside the
extended-context module (see the PBI 356 subsection below); that does not alter
`src/sim/parameters-v2.js`, the V2 capability registry, catalog statuses or the
R estimation boundary, and the other 24 R keys remain unconsumed.

`src/sim/parameters-v2.js` is an explicit extension of `src/sim/parameters.js`;
the V1 contract and byte-compatible catalog data remain intact
(`schemaVersion = 1`, `catalogVersion = 1`, 24 M definitions, 56 null reserved
slots). The V2 module publishes `schemaVersion = 2`, `catalogVersion = 2`
(`V2_PARAMETER_SCHEMA_VERSION`, `V2_PARAMETER_CATALOG_VERSION`,
`V2_PARAMETER_CATALOG_ID`, `PARAMETERS_V2_VERSION = '355-parameters-v2'`),
the unchanged 10 categories × 8 slots / 80-key layout, the exact frozen V1 M
definitions reused unchanged, and all 56 R keys defined from the documented
proposal tables above (category, canonical unit, inclusive `[min, max]`,
documented default, role/description). Every R definition remains
`status: RESERVED`, `implemented: false`, `estimable: false`,
`learnable: false`, `reserved: true`, `initialLearningTarget: false`,
`evidence: null`, with the frozen planned safety-cap metadata from V1; no R
key is attested as calibrated or confirmed. Documented defaults are catalog
proposal metadata only, never evidence/confidence and never read by physics,
driver or policy.

Public V2 surface: `V2_PARAMETER_CATALOG`, `V2_PARAMETER_SCHEMA`,
`V2_PARAMETER_DEFINITIONS` (80), `V2_RESERVED_PARAMETER_DEFINITIONS` (56),
`V2_PARAMETER_DEFAULTS`, `V2_PARAMETER_DESCRIPTIONS`, `V2_PARAMETER_SUPPORT`,
`V2_PARAMETER_CAPABILITY_REGISTRY` (only the 24 V1 M entries),
`V2_PARAMETER_BOUNDARY`, `V2_ESTIMATION_BOUNDARY`, `V2_MIGRATION_MARKERS`,
`V2_MIGRATION_STRATEGIES`, lookup/validation helpers (`getParameterV2`,
`listParametersV2`, `getParameterV2Support`, `getV2EstimationBoundary`,
`validateParameterValueV2`, `validateParameterAssignmentsV2`,
`validateV2CatalogCompatibility`, `validateCatalogV2`) and closed
`V2_PARAMETER_REASONS`/`V2_PARAMETER_CATALOG_ERRORS`. V2 validation refuses
unknown keys (`UNKNOWN_PARAMETER`), wrong units (`UNIT_MISMATCH`),
non-finite/out-of-range values and wrong version axes; a null `RESERVED_UNSET`
marker is accepted only for an R key with explicit `allowUnset: true`.
`getV2EstimationBoundary` refuses all R keys with closed
`NOT_IMPLEMENTED`/`RESERVED` (`estimable: false`, null value/evidence/
confidence/uncertainty) and delegates only the unchanged 24 V1 M estimators,
which continue to refuse R keys with `KEY_EXTENSION_STAGE`.

Explicit migration/rollback lives in `src/core/profile-transfer.js` (the PBI
343 legacy helper is retained for backward compatibility):
`migrateProfileDocumentV1ToV2Catalog` (or
`migrateProfileDocumentV1ToV2(document, { catalogVersion: 2 })`) produces a
`schemaVersion = 2` / `catalogVersion = 2` document, preserving every V1
value, unit, provenance, delta change, source list, version identity, depth
and history, and keeps the complete V1 document, original checksum and
version checksums in `migratedFrom`. Default strategy `CATALOG_DEFAULTS` marks
missing keys `origin: DEFAULT`, `reason: CATALOG_DEFAULT`, `defaulted: true`,
`evidence: null` without fabricated confidence/uncertainty/samples/episodes;
`RESERVED_UNSET` leaves R keys `null` with `RESERVED_UNSET` (optionally
opening only verified catalog-default keys). `rollbackProfileV2ToV1` restores
the exact original V1 document/checksum and refuses post-migration edits with
`MIGRATION_NOT_REPRESENTABLE`; `commitProfileDocumentV1ToV2Migration` /
`migrateProfileDocumentV1ToV2Atomic` stores one checksummed migration row in
the injected transaction port's `meta` store, failing closed with
`MIGRATION_FAILED`/zero writes/source untouched/retryable. These pure modules
are not wired into `src/main.js`, UI, live policy or a V2 runtime profile
store; details are in [Persistence](PERSISTENCE.md) §8.3 and
[Profiles](PROFILES.md).

## Planned driving-style catalog

`Status: Partial` — V1 registry/schema/validation implemented in
`src/sim/parameters.js`, PBI 294 adds the evidence ledger, sufficiency
thresholds and confidence layer in `src/sim/evidence.js`, PBI 295 adds pure
deterministic V1 per-key estimators (all 24 M keys) plus catalog
candidate-validation helpers in `src/sim/estimators.js`, PBI 296 adds pure
blend/profile store/atomic delta validation/activation/barrier primitives in
`src/sim/profiles.js`, and PBI 355 adds the complete 80-key V2 catalog plus
explicit V1→V2 migration/rollback/atomic commit helpers in
`src/sim/parameters-v2.js` and `src/core/profile-transfer.js`; PBI 303–306 add
pure policy consumers for all 24 M keys (cruise/following/longitudinal,
lateral/lane-change, signals/STOP, priority/yield) in `src/sim/autonomy/` and
PBI 307 adds the explanation influence gate. The 56 R keys are now fully
defined with documented proposal metadata, R estimator/evidence/learning
pipeline, live runtime persistence and UI remain planned. PBI 356 adds pure
extended-context policy consumers for 32 of the 56 R keys in
`src/sim/autonomy/v2-contexts.js` + `v2-policy-keys.js` (pedestrians/hazards,
advanced routing, extended signal/yield/STOP and service stops) with
fail-closed safety caps; those 32 keys still remain `RESERVED`/unimplemented/
not estimable/not learnable in the V2 catalog and capability registry, the
remaining 24 R keys remain unconsumed, and no R key is wired into the live
frame loop, estimator, evidence ledger or profile learning path.

### V2 extended-context R-key consumers (PBI 356)

`Status: Partial` — pure module `src/sim/autonomy/v2-contexts.js` (with closed
key/vocabulary registry `src/sim/autonomy/v2-policy-keys.js`) consumes exactly
32 of the 56 R keys with real pure policy tests (`tests/v2-contexts.test.mjs`,
`tools/probe-v2-contexts.mjs`):

- pedestrians/hazards (8): `pedestrian_yield_probability`,
  `pedestrian_clearance`, `emergency_brake_intensity`,
  `evasive_steer_willingness`, `crosswalk_approach_speed`,
  `horn_use_probability`, `hazard_reaction_delay`, `obstacle_clearance`;
- advanced routing (8): `route_time_weight`, `route_distance_weight`,
  `route_turn_penalty`, `route_signal_penalty`, `route_congestion_penalty`,
  `reroute_patience`, `u_turn_willingness`, `reverse_recovery_duration`;
- extended signal/yield/STOP (8): `red_run_gap_acceptance`,
  `yellow_stop_probability`, `yellow_commit_time`,
  `green_launch_acceleration`, `priority_assertiveness`,
  `allway_stop_patience`, `rolling_stop_speed`,
  `blocked_intersection_entry_probability`;
- service stops/occupied comfort (8): `pickup_approach_speed`,
  `pickup_curb_distance`, `pickup_stop_precision`, `pickup_dwell_time`,
  `dropoff_approach_speed`, `dropoff_curb_distance`,
  `occupied_acceleration_scale`, `occupied_lateral_accel_scale`.

The remaining 24 R keys (`V2_CONTEXT_UNCONSUMED_R_KEYS`: categories 1–3 and
6–7 plus any unlisted R keys) stay reserved/unconsumed and are refused by
`compileV2ContextProfile` with `UNSUPPORTED_KEY`. `compileV2ContextProfile`
accepts V1 M keys and these covered R keys from explicit `parameters` or
non-null `reservedKeys` entries, validates each value/unit/range against the
real V1/V2 catalog definitions, verifies optional checksums, and fails closed
on unknown keys, wrong units, non-finite/out-of-range values, duplicates and
missing required keys. `makeV2ContextProfile` is a deterministic test/probe
helper that writes explicit catalog proposal defaults into a frozen profile;
those defaults are never evidence/confidence and no R definition or capability
entry changes: every R key remains `RESERVED`, `implemented: false`,
`estimable: false`, `learnable: false`, `evidence: null`, and
`V2_PARAMETER_CAPABILITY_REGISTRY` still contains only the 24 V1 M keys.
`decision-explanation.js` accepts only the 32 covered R keys (V2-validated) as
influences for V2 context explanations; all other R keys remain rejected with
`UNIMPLEMENTED_KEY`. These are pure policy consumers only — no R estimator,
evidence ledger, learning job, profile persistence/UI, driver physics or live
fleet/frame-loop wiring exists.

**PBI 357 challenge coverage note.** `src/sim/challenges-v2.js` uses exactly
**15 of the 56 R keys** (all among the 32 PBI 356 covered context keys, three
per V2 challenge family: `pedestrian_clearance`, `crosswalk_approach_speed`,
`pedestrian_yield_probability`, `hazard_reaction_delay`, `obstacle_clearance`,
`emergency_brake_intensity`, `reroute_patience`, `reverse_recovery_duration`,
`route_turn_penalty`, `yellow_stop_probability`, `green_launch_acceleration`,
`allway_stop_patience`, `pickup_approach_speed`, `pickup_dwell_time`,
`occupied_acceleration_scale`) as validated challenge thresholds derived from
their real catalog unit/range/default. The other **41 R keys** (17 of the 32
context-consumer keys plus all 24 unconsumed keys) are reported explicitly by
`V2_CHALLENGE_KEY_COVERAGE` as `covered: false` /
`NOT_YET_COVERED` / `NO_V2_CHALLENGE_TEMPLATE`; none is claimed
challenge-covered or hidden. This is challenge-template coverage only: it does
not change `parameters-v2.js`, the V2 capability registry, R statuses,
estimability, learnability, evidence or safety-cap metadata, and no R key
gains an estimator or learning path (see [MISSIONS.md §8.5](MISSIONS.md#85-v2-extended-challenges--15-templates-composed-27-catalog-and-key-coverage-pbi-357)).

The catalog defines **80 proposed driving-style parameters** in ten categories.
They are policy and learning inputs for the autonomy layer; they are not
options of the base player physics. The 24 M keys now have real pure policy
consumers (PBI 303–306) and are marked `implemented: true` in the capability
registry used by the PBI 307 explanation influence gate; they are not yet
wired into live driving or the live learning pipeline, and no key is
learnable. The 56 R keys remain reserved and `implemented: false` until a real
consumer, estimator, evidence path and validation exist, even though V2
publishes their documented proposal definitions and migration markers.

### Conventions

- Internal units are SI. HUD speed may be displayed in km/h or mph; the display
  choice does not change stored values.
- Acquisition offsets are positive **before** the line.
- Braking values are positive magnitudes.
- Probabilities are sampled **once per identified opportunity**, with
  hysteresis. Resampling every frame or tick is not allowed.
- “Aggressiveness” is a derived, explainable indicator computed from speed,
  distances, acceleration and gap acceptance. It is not an independent hidden
  parameter that overrides those values.
- Learning stages: **M** = initial learning target (24 keys); **R** = reserved
  extension (56 keys). The key may exist in a future profile schema, but the UI
  must report whether it is implemented, fixed or not yet learnable. A key never
  becomes learnable merely because it is present in a profile.
- A preset changes an explicit set of keys and creates an explicit profile
  version; it is not a separate hidden parameter layer.

### 1. Speed and pacing

Stable free-traffic speed, separated by road type; known-radius curves;
intersection approaches. Obstacles and mechanically limited commands are not
preferred speed.

| Key | Initial | Range | Unit | Role | Stage |
| --- | ---: | --- | --- | --- | :---: |
| `speed_delta_urban` | 0 | -8–15 | m/s | Desired difference from the urban speed limit | M |
| `speed_delta_residential` | 0 | -8–12 | m/s | Desired difference on residential streets | M |
| `speed_delta_arterial` | 0 | -10–20 | m/s | Desired difference on arterial roads | R |
| `curve_lateral_accel` | 2.5 | 0.5–8 | m/s² | Preferred lateral acceleration in curves | M |
| `intersection_approach_speed` | 6 | 1–20 | m/s | Approach speed when no stop is imposed | M |
| `cruise_speed_variability` | 0.3 | 0–3 | m/s | Variability of the cruise target | R |
| `overtake_speed_bonus` | 2 | 0–10 | m/s | Additional speed sought during overtaking | R |
| `cruise_accel_deadband` | 0.3 | 0.05–2 | m/s | Tolerance band around the cruise target | R |

### 2. Acceleration and braking

Longitudinal accelerations on suitable road, effective commands and the moment
a braking stimulus appears. Collision shocks and road-surface variation are
labelled separately.

| Key | Initial | Range | Unit | Role | Stage |
| --- | ---: | --- | --- | --- | :---: |
| `desired_acceleration` | 1.5 | 0.2–6 | m/s² | Preferred acceleration while moving | M |
| `comfort_deceleration` | 2 | 0.3–8 | m/s² | Usual deceleration magnitude | M |
| `acceleration_jerk` | 2 | 0.2–15 | m/s³ | Rate of acceleration increase | M |
| `braking_jerk` | 3 | 0.2–20 | m/s³ | Rate of braking increase | R |
| `throttle_release_delay` | 0.2 | 0–3 | s | Delay before lifting acceleration | R |
| `brake_reaction_delay` | 0.5 | 0–3 | s | Reaction delay to an observable stimulus | M |
| `launch_intensity` | 0.6 | 0–1 | ratio | Preference for strong launches | R |
| `coasting_bias` | 0.4 | 0–1 | ratio | Preference for coasting without acceleration | R |

### 3. Following and distances

Leader–follower pairs in a shared lane, with sufficient speed and without a
leader change; stopped queues and controlled leader-speed variation.

| Key | Initial | Range | Unit | Role | Stage |
| --- | ---: | --- | --- | --- | :---: |
| `following_time_headway` | 1.8 | 0.2–5 | s | Target time headway to the leader | M |
| `following_min_gap` | 3 | 0.2–15 | m | Fixed gap added to the time headway | M |
| `queue_standstill_gap` | 2 | 0.2–10 | m | Desired gap in a stopped queue | M |
| `cutin_brake_response` | 0.7 | 0–1 | ratio | Reaction intensity when another vehicle cuts in | R |
| `following_speed_gain` | 0.7 | 0.1–2 | 1/s | Response to speed difference from the leader | M |
| `closing_ttc_threshold` | 3 | 0.3–8 | s | Time-to-contact reaction threshold | R |
| `leader_change_delay` | 0.2 | 0–2 | s | Delay before adopting a new leader | R |
| `following_hysteresis` | 1 | 0–5 | m | Tolerance that prevents command oscillation | R |

### 4. Traffic signals

Opportunities defined by the applicable signal and approach to the line. Green
launch delay is measured only when the vehicle is first in the queue and able
to move.

| Key | Initial | Range | Unit | Role | Stage |
| --- | ---: | --- | --- | --- | :---: |
| `red_stop_probability` | 1 | 0–1 | probability | Probability of stopping at a red opportunity | M |
| `yellow_stop_probability` | 0.8 | 0–1 | probability | Probability of stopping at yellow when stopping is feasible | R |
| `green_start_delay` | 0.7 | 0–4 | s | Delay before moving after green | M |
| `red_stop_line_offset` | 1 | 0–5 | m | Stop distance before the line | M |
| `red_run_gap_acceptance` | 2.5 | 0.1–8 | s | Accepted time gap when policy crosses on red | R |
| `yellow_commit_time` | 2 | 0.2–6 | s | Commitment horizon on yellow | R |
| `green_launch_acceleration` | 1.5 | 0.2–6 | m/s² | Acceleration used for a green launch | R |
| `late_red_brake_threshold` | 2 | 0.2–6 | s | Braking-initiation horizon at red | M |

### 5. STOP and priority

Complete traversals of a STOP zone, duration under a speed threshold, and yield
opportunities with vehicles that have priority. Braking requested by traffic is
not automatically attributed to STOP compliance.

| Key | Initial | Range | Unit | Role | Stage |
| --- | ---: | --- | --- | --- | :---: |
| `stop_full_probability` | 1 | 0–1 | probability | Probability of a complete stop at STOP | M |
| `stop_dwell_time` | 1 | 0–4 | s | Duration of a complete stop | M |
| `stop_line_offset` | 1 | 0–5 | m | Stop distance before the STOP line | M |
| `yield_time_gap` | 3 | 0.2–8 | s | Accepted time gap for yielding priority | M |
| `rolling_stop_speed` | 1 | 0.2–5 | m/s | Crossing speed when a complete stop is omitted | R |
| `priority_assertiveness` | 0.3 | 0–1 | ratio | Preference for claiming a crossing opportunity | R |
| `allway_stop_patience` | 2 | 0–10 | s | Additional wait at an all-way stop | R |
| `blocked_intersection_entry_probability` | 0 | 0–1 | probability | Probability of entering without exit space | R |

### 6. Lane change and overtaking

Complete lane changes with nearby vehicles tracked before initiation. An
accepted gap provides an observed bound; refused gaps require controlled
scenarios to identify a threshold.

| Key | Initial | Range | Unit | Role | Stage |
| --- | ---: | --- | --- | --- | :---: |
| `lane_change_front_gap` | 12 | 0.5–40 | m | Minimum accepted front gap at initiation | M |
| `lane_change_back_gap` | 10 | 0.5–40 | m | Minimum accepted rear gap at initiation | M |
| `lane_change_speed_gain` | 2 | 0–10 | m/s | Speed advantage required for an optional change | M |
| `lane_change_cooldown` | 6 | 0.5–30 | s | Minimum time between optional lane changes | M |
| `lane_change_duration` | 2 | 0.5–5 | s | Preferred maneuver duration | R |
| `signal_lead_time` | 1 | 0–5 | s | Indicator lead time before the maneuver | R |
| `signal_use_probability` | 1 | 0–1 | probability | Probability of using the indicator | R |
| `pass_on_right_probability` | 0 | 0–1 | probability | Preference for overtaking on the right where the map permits it | R |

### 7. Lateral control and turns

Trajectories normalized to lane center and curve geometry, with known vehicle
and adhesion. These parameters require a validated lateral controller.

| Key | Initial | Range | Unit | Role | Stage |
| --- | ---: | --- | --- | --- | :---: |
| `lane_center_offset` | 0 | -1–1 | m | Preferred displacement from lane center | R |
| `steering_response_time` | 0.3 | 0.05–1.5 | s | Response time of commanded steering | R |
| `steering_rate_limit` | 1 | 0.1–4 | rad/s | Preferred steering-rate limit | R |
| `turn_entry_speed` | 5 | 1–18 | m/s | Preferred corner entry speed | R |
| `turn_exit_acceleration` | 1.5 | 0.2–6 | m/s² | Preferred corner exit acceleration | R |
| `corner_cutting_bias` | 0 | 0–1 | ratio | Preference for shortening the corner line | R |
| `lateral_clearance` | 0.8 | 0.1–3 | m | Desired lateral clearance from obstacles | R |
| `lateral_correction_deadband` | 0.1 | 0–0.6 | m | Tolerance for lateral deviation | R |

### 8. Routes and recovery

Repeated choices between comparable alternatives and blocked situations. A
single deviation from a suggested route does not identify a stable preference.

| Key | Initial | Range | Unit | Role | Stage |
| --- | ---: | --- | --- | --- | :---: |
| `route_time_weight` | 0.6 | 0–1 | weight | Preference for short duration | R |
| `route_distance_weight` | 0.3 | 0–1 | weight | Preference for short distance | R |
| `route_turn_penalty` | 2 | 0–20 | s/turn | Perceived cost of a turn | R |
| `route_signal_penalty` | 5 | 0–60 | s/signal | Perceived cost of a traffic signal | R |
| `route_congestion_penalty` | 0.5 | 0–2 | ratio | Sensitivity to congestion | R |
| `reroute_patience` | 20 | 2–120 | s | Wait before rerouting | R |
| `u_turn_willingness` | 0 | 0–1 | probability | Willingness to make a U-turn in modeled contexts | R |
| `reverse_recovery_duration` | 2 | 0–8 | s | Preferred reversing duration during recovery | R |

### 9. Pedestrians and hazards

Opportunities with pedestrians and obstacles, a visible stimulus and a known
conflict zone. Activation requires autonomous pedestrians and representable
hazard scenarios.

| Key | Initial | Range | Unit | Role | Stage |
| --- | ---: | --- | --- | --- | :---: |
| `pedestrian_yield_probability` | 1 | 0–1 | probability | Probability of yielding at a relevant opportunity | R |
| `pedestrian_clearance` | 2 | 0.1–6 | m | Desired clearance from a pedestrian | R |
| `hazard_reaction_delay` | 0.5 | 0–3 | s | Delay to a hazard stimulus | R |
| `obstacle_clearance` | 1 | 0.1–4 | m | Desired clearance from an obstacle | R |
| `emergency_brake_intensity` | 1 | 0–1 | ratio | Fraction of emergency braking capability | R |
| `evasive_steer_willingness` | 0.3 | 0–1 | probability | Willingness to make an evasive steer | R |
| `crosswalk_approach_speed` | 5 | 0.5–15 | m/s | Approach speed to a crosswalk | R |
| `horn_use_probability` | 0.1 | 0–1 | probability | Probability of using the horn at a defined opportunity | R |

### 10. Pickup and passenger comfort

Intentional stops in service zones and segments with a passenger. These
preferences remain distinct from mission-objective thresholds.

| Key | Initial | Range | Unit | Role | Stage |
| --- | ---: | --- | --- | --- | :---: |
| `pickup_approach_speed` | 3 | 0.5–8 | m/s | Approach speed to pickup | R |
| `pickup_curb_distance` | 0.5 | 0.1–2 | m | Preferred distance from the curb at pickup | R |
| `pickup_stop_precision` | 1 | 0.2–5 | m | Stopping-position tolerance | R |
| `pickup_dwell_time` | 3 | 1–10 | s | Preferred dwell at pickup | R |
| `dropoff_approach_speed` | 3 | 0.5–8 | m/s | Approach speed to dropoff | R |
| `dropoff_curb_distance` | 0.5 | 0.1–2 | m | Preferred distance from the curb at dropoff | R |
| `occupied_acceleration_scale` | 0.85 | 0.3–1.5 | ratio | Acceleration modifier with a passenger | R |
| `occupied_lateral_accel_scale` | 0.85 | 0.3–1.5 | ratio | Lateral-acceleration modifier with a passenger | R |

Coverage summary: **80 keys** total — **24 M** (initial learning targets) and
**56 R** (reserved extension keys). The 24 M keys are the only keys that a
planned candidate validator accepts for learned deltas until the extension
stage is explicitly opened. All 24 M keys have real pure policy consumers and
are marked `implemented: true` (explanation influence gate); none is learnable
or wired live yet. PBI 356 adds pure V2 extended-context policy consumers for
**32 of the 56 R keys** (see the PBI 356 subsection above) without changing
their catalog status/capability registry; PBI 357 adds 15 V2 challenge
templates that reference **15 of those 32 R keys** and explicitly reports the
remaining **41 R keys** as not yet covered by challenges (see the PBI 357
coverage note above); **the remaining 24 R keys remain reserved, unconsumed
and unimplemented**, and all 56 R keys remain
`RESERVED`/`implemented: false`/`estimable: false`/`learnable: false` with no
R estimator/evidence path.

## Planned safety ceilings

`Status: Partial` — the legacy policy design attached safety ceilings to
several R keys. The metadata stays frozen planned metadata in
`src/sim/parameters.js`; PBI 356 implements and tests the fail-closed
ceilings/floors in the pure V2 extended-context policy (`resolveV2SafetyCap` /
`createV2ContextPolicy`) for the covered keys: pedestrian clearance floor
`track + 0.5 m` with `0 m/s` inside margin, red-run gap acceptance
`max(key, 3 s)` with unknown gap refusing crossing, priority assertiveness
active only with `yield_time_gap >= 3 s` (floor 3 s), rolling stop policy max
`2.5 m/s`, blocked intersection entry cap `0.5` with absolute occupied-exit
veto, reverse recovery minimum `2.5 s` = 300 ticks, pickup stop precision floor
`0.05 m` with stop window inside the bay, occupied acceleration/lateral scales
capped by `comfort_deceleration`/`curve_lateral_accel`/explicit technical
adhesion, and service approach/departure gates (stopping-distance speed cap,
valid stop, confirmed ride state, dwell, departure speed `<= 0.3 m/s`). The
ceilings for the unconsumed lane-change/lateral/turn keys (`lane_center_offset`,
`corner_cutting_bias`, `steering_rate_limit`, `turn_entry_speed`,
`lateral_clearance`, `lane_change_duration`) remain unimplemented target
constraints because those R keys have no policy consumer yet. These constraints
exist so that a learned style may change rhythm and comfort without overriding
physical or traffic safety limits.

| Category / key | Planned effective constraint |
| --- | --- |
| `lane_center_offset`, `corner_cutting_bias` | Clamped to the lane corridor `lane_width / 2 - track / 2 - 0.2 m` |
| `steering_rate_limit` | Capped at `1.5 rad/s` (`0.025 rad` per tick at 120 Hz) |
| `turn_entry_speed` | Capped by adhesion `min(sqrt(curve_lateral_accel × radius), controller projection)` |
| `lateral_clearance` | Minimum floor `track + 0.2 m`; declared space below the floor refuses the maneuver |
| `priority_assertiveness` | Effective yield gap floor `3 s`; a lower `yield_time_gap` makes the key inert |
| `blocked_intersection_entry_probability` | Effective entry probability capped at `0.5`; occupied exit has absolute veto |
| `rolling_stop_speed` | Policy maximum `2.5 m/s` even though the catalog range extends to 5 m/s |
| `lane_change_duration` | Minimum effective maneuver duration `1 s` (`120 ticks` at 120 Hz) |
| `reverse_recovery_duration` | Minimum effective duration `2.5 s` (`300 ticks` at 120 Hz) |
| `pickup_stop_precision` | Minimum precision floor `0.05 m`; stop window must remain inside the bay |
| `pedestrian_clearance` | Minimum floor `track + 0.5 m`; an obstacle/pedestrian already inside the margin commands `0 m/s` |
| `occupied_acceleration_scale`, `occupied_lateral_accel_scale` | Capped by `comfort_deceleration`, `curve_lateral_accel`, and available class adhesion `grip × g` |
| Passengers / pickup | Approach speed capped by stopping distance to the marked point; departure requires a valid stop, confirmed ride state, dwell and speed below `0.3 m/s` |
| `red_run_gap_acceptance` | Effective gap requirement `max(key, 3 s)`; an unknown gap refuses the crossing |

The target rule is fail-closed: an unavailable projection, unknown world
permission or missing safety fact refuses the key rather than improvising a
value. These ceilings are recorded as frozen planned-policy metadata in
`src/sim/parameters.js` (`SAFETY_CAP_RULES`, `getSafetyCaps(key)`,
`definition.safetyCaps`); they must be implemented and tested in the future
policy layer and do not alter the catalog ranges or initial values.

## Parameter lifecycle and implementation map

`Status: Partial` — `src/sim/parameters.js` exists (V1 catalog, 80-key schema,
validation and safety-cap metadata), `src/sim/parameters-v2.js` exists (PBI 355
complete 80-key V2 catalog, validation/estimation boundary and migration
markers), `src/sim/evidence.js` exists (PBI 294
evidence ledger, threshold exposure and confidence layer),
`src/sim/estimators.js` exists (PBI 295 pure V1 per-key estimators and catalog
candidate-validation helpers) and `src/sim/profiles.js` exists (PBI 296 pure
immutable profile store/history, blend, atomic profile-delta validation,
common-tick activation/continuity and learning-epoch barrier); PBI 303 adds
pure policy consumers in `src/sim/autonomy/policy-profile.js`,
`cruise-targets.js`, `following.js` and `longitudinal.js`; PBI 297 adds the pure
bounded serial worker/queue, epoch-ledger recomposition, materialized
closed-segment live adapter, activation publication coordination, persistent
explanations and bounded notifications in `src/sim/learning.js`; live
main/telemetry/fleet/UI/persistence integration and live policy wiring remain
proposed and do not exist in the base yet:

| Module | Responsibility |
| --- | --- |
| `src/sim/parameters.js` (existing) | Unchanged V1 contract: versioned V1 catalog definitions (24 M) with units, ranges, defaults, roles, evidence semantics and safety caps; 80-key schema with 56 reserved R slots; capability registry marking the 24 M keys implemented (PBI 303–306 consumers) while estimable stays false until live pipeline wiring; lookup/validation helpers and read-only base physics boundary |
| `src/sim/parameters-v2.js` (existing, PBI 355) | Complete schema-2/catalog-2 80-key catalog metadata: 24 unchanged V1 M definitions + 56 documented R definitions (units/ranges/defaults/roles/descriptions, `RESERVED`/unimplemented/not estimable/not learnable/`evidence: null`); defaults/descriptions/support maps; lookup, compatibility, value/assignment/catalog self-validation; closed estimation boundary (`NOT_IMPLEMENTED`/`RESERVED`) and V1/base-physics boundary metadata; pure, no store/runtime wiring; PBI 356 consumes 32 covered R keys only through the separate pure `src/sim/autonomy/v2-contexts.js` policy and leaves this module/capability registry unchanged |
| `src/sim/autonomy/decision-explanation.js` (existing, PBI 307) | Immutable `055-decision-explanation-v1` builder and bounded per-actor cache; influence gate rejects unimplemented reserved R keys and unknown keys via the PBI 293 capability registry, reports deterministic work-unit cost and explicit `NO_DECISION`; PBI 356 extends closed reason/action tokens and accepts only the 32 covered V2 context R keys with V2 validation |
| `src/sim/autonomy/v2-contexts.js` + `v2-policy-keys.js` (existing pure modules, PBI 356) | Extended V2 context index over real semantic map/lane graph/service zones (pedestrians, hazards, crosswalks, real route alternatives, service stops) and shared profile policy for 32 covered R keys with fail-closed caps/refusals, bounded deterministic explanations/read models, exact V1 baseline delegation; 24 R keys unconsumed; no estimator/evidence/learning/live wiring |
| `src/sim/evidence.js` (existing foundation, PBI 294) | Per-key evidence ledger and qualification, effective observation count, confidence/uncertainty/contradictions and read-only sufficiency thresholds for estimators; never publishes or creates profiles/jobs/versions |
| `src/sim/estimators.js` (existing foundation, PBI 295) | Pure deterministic V1 estimator families for all 24 M keys only (unchanged by PBI 355), documented robust formulas, PBI 294 evidence/confidence consumption, closed refusal statuses/reasons (R/unknown keys refused with `KEY_EXTENSION_STAGE`/`KEY_UNKNOWN`, candidate units checked with `UNIT_MISMATCH`), unpublished frozen candidates and atomic catalog candidate validation; blend/profile primitives live in `src/sim/profiles.js` (PBI 296) while live publication remains planned |
| `src/sim/profiles.js` (existing foundation, PBI 296) | Immutable checksum-verified profile versions and bounded history, blend/composition, atomic profile-delta validation against the catalog, common-tick activation controller, continuity guard/memo and learning-epoch barrier; live pipeline/publication wiring remains planned |
| `src/sim/autonomy/policy-profile.js` (existing, PBI 303) | Shared fail-closed profile compilation/reading for policy consumers: bounded catalog keys/values, schema/catalog/unit/version/checksum validation, required-key enforcement and no hardcoded defaults |
| `src/sim/autonomy/cruise-targets.js`, `following.js`, `longitudinal.js` (existing pure consumers, PBI 303) | Pure cruise target reference (4 cruise keys), following/queue target (4 following keys) and 120 Hz longitudinal controller (4 longitudinal + 4 cruise keys) with deterministic fail-closed diagnostics; live wiring remains planned |
| `src/sim/learning.js` (existing foundation, PBI 297) | Pure bounded serial job queue/worker, epoch-ledger recomposition, materialized closed-segment live loop adapter, activation publication coordination, persistent explanations and bounded notification feed; live `src/main.js`/UI/persistence wiring remains planned |
| `src/sim/telemetry.js` (existing foundation, PBI 291) | Capture of the facts from which future estimators derive values (live wiring remains planned) |

Integration rules:

1. The base player physics in `src/sim/driver.js` remains the implemented
   vehicle model and does not read the catalog.
2. A future parameter must have all of: a catalog definition, a real consumer
   in autonomy policy, an estimator/evidence path, and independent validation.
   Until then its UI status is unsupported, fixed or reserved — never “learned”.
3. `implemented` and `estimable` are derived from a real capability registry,
   never by editing a data file. Stage R keys remain rejected by candidate
   validation until an explicit schema/catalog migration opens them.
4. Profile versions store canonical SI values with units and provenance; every
   value is checked against this catalog's inclusive `[min, max]` range.
5. Derived indicators such as aggressiveness are versioned formulas over
   parameters, not additional catalog keys.
6. All timing-sensitive policy code uses simulation ticks at 120 Hz
   (`seconds = ticks / 120`, `ticks = ceil(seconds × 120)`) and never wall-clock
   time or frame counts.

## Open questions / ambiguities

- The legacy catalog's initial values and ranges are calibration conventions,
  not legal limits or driving recommendations; they require prototype and
  scenario validation before any key becomes supported.
- The V1 registry declares `schemaVersion = 1`, `catalogVersion = 1` and
  `units = 'SI'`; `validateCatalogCompatibility` refuses any other version or
  non-SI unit. PBI 355 defines the explicit V2 catalog/migration boundary:
  `schemaVersion = 2`, `catalogVersion = 2`, 80 fully defined keys and
  `migrateProfileDocumentV1ToV2Catalog`/`rollbackProfileV2ToV1` document
  helpers (with the PBI 343 schema-2/catalog-1 helper retained for
  compatibility). PBI 356 adds pure extended-context policy consumers for 32
  R keys, but those keys remain `RESERVED`/unimplemented in the V2 catalog
  capability registry and not estimable/learnable; opening any R key for
  learning still requires a real estimator, evidence path, capability/
  validation change and live policy/persistence wiring, none of which exists
  yet. The remaining 24 R keys have no consumer at all.
- Base physics constants are not mapped one-to-one to catalog keys. A future
  consumer layer must define how normalized requests relate to the two base car
  classes without copying mechanical ceilings into driver-style profiles.
