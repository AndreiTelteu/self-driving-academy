# Autopilot and Autonomy — Target Design

This document is the source of truth for the desired autonomous-driving stack
of the current SHUTO / EDENFALL Three.js base. It translates the original
autonomy design into current base concepts; it does not describe a second
engine. Architecture constraints are defined in
[ARCHITECTURE.md](ARCHITECTURE.md). Traffic actors, live-traffic execution and
the rules adapter are defined in [TRAFFIC.md](TRAFFIC.md).

## Status Legend

Every capability carries one of these exact markers:

- `Status: Implemented in base` — verified in the current source tree.
- `Status: Partial` — useful base machinery exists, but the target contract is
  incomplete or deliberately narrower than the final state.
- `Status: Planned` — target behavior. It is not implemented in the base.
  Paths written as `proposed: ...` are design targets, not existing files.

Normative words (`MUST`, `MUST NOT`, `SHOULD`) describe the target design. A
planned behavior MUST NOT be described to a player or in a test as shipped
until it exists and passes the acceptance checks in this document.

## 1. Base Facts and Design Rules

Status: Implemented in base

- The app is assembled only by `src/main.js`. Modules export factories; they do
  not construct themselves or install implicit globals on import.
- Cross-domain mutable state lives only in `src/core/runtime.js`. No autonomy
  module may add `window.*` globals. The only debug bridge is the documented
  `window.sim` exposed under `?test` by `src/main.js`.
- Three.js is imported only through `src/core/three.js`. Autonomy decisions,
  planning, policy and scheduling modules are pure CPU ES modules with no DOM,
  renderer, audio, wall-clock, timer or network dependency.
- Units are SI: metres and seconds. Base vehicle axes: forward `−Z`, right
  `+X`, up `+Y`; yaw and steering are positive to the driver's right. The map
  convention used by proposed autonomy data is `+X` for heading zero and
  positive heading toward `+Z`; every boundary MUST convert explicitly and
  MUST NOT silently reuse base vehicle yaw.
- Physics runs at a fixed 120 Hz (`fixed = 1/120`). Two player cars exist:
  Akari R (index 0) and Kai GT (index 1). The world is a 120 m street grid
  bounded at ±600 m with a collision wall at ±635 m. Junctions are at multiples
  of 120 m.
- Base traffic is the instanced lane circuit in `src/world/traffic.js`
  (implemented; see [TRAFFIC.md](TRAFFIC.md)). Base `src/sim/autopilot.js`
  exposes the single pure function `pursue(model, race, car, wet)`.
- Base has no semantic lane graph, authored speed limits, road categories,
  stop lines, signal controller, priority sidecar, service zones or route
  planner. Those are target data/contracts under `proposed:` paths.

Status: Planned

- Proposed module layout (all paths are design targets and may be split by
  convention without changing contracts):
  - `proposed: src/sim/autonomy/road-context.js`
  - `proposed: src/sim/autonomy/lane-graph.js`
  - `proposed: src/sim/autonomy/spatial-index.js`
  - `proposed: src/sim/autonomy/route-planner.js`
  - `proposed: src/sim/autonomy/behavior-fsm.js`
  - `proposed: src/sim/autonomy/blocked-recovery.js`
  - `proposed: src/sim/autonomy/cruise-targets.js`
  - `proposed: src/sim/autonomy/following.js`
  - `src/sim/autonomy/longitudinal.js` (implemented, PBI 303)
  - `src/sim/autonomy/lateral.js` (implemented, PBI 304)
  - `src/sim/autonomy/lane-change.js` (implemented, PBI 304)
  - `proposed: src/sim/autonomy/signal-policy.js`
  - `proposed: src/sim/autonomy/stop-rules.js`
  - `proposed: src/sim/autonomy/stop-policy.js`
  - `proposed: src/sim/autonomy/yield-policy.js`
  - `proposed: src/sim/autonomy/priority-sidecar.js`
  - `proposed: src/sim/autonomy/control-authority.js` (pure contract
    implemented as `src/sim/modes.js` in PBI 290)
  - `src/sim/autonomy/decision-explanation.js` (implemented, PBI 307)
  - `proposed: src/sim/autonomy/scheduler.js`
  - `src/sim/autonomy/live-rules.js` (implemented pure rules adapter, PBI 311; see TRAFFIC.md §3; `src/main.js` composition planned)
  - `src/sim/autonomy/scenarios.js` (implemented, PBI 307: browser-free acceptance suite)
  - `src/sim/autonomy/taxi-autopilot.js` (implemented pure module, PBI 320; composed live by `src/sim/taxi-service.js` PBI 321: assigned-route taxi follower with anchor stop/dwell, shared policy/controller rules, blocked reroute/recovery reporting without teleport)
  - `src/sim/autonomy/v2-contexts.js` + `src/sim/autonomy/v2-policy-keys.js` (implemented pure module, PBI 356: extended V2 road-context index and shared profile policy for pedestrians, hazards, crosswalks, advanced routing and service stops; 32 of 56 R keys consumed with fail-closed safety caps, remaining 24 reserved; not wired into the live frame loop, only exposed read-only through `?test` diagnostics)
- Pure modules never own physics bodies, meshes, materials, cameras, timers
  or document state. `src/main.js` constructs and wires them; any cross-domain
  handle added to `src/core/runtime.js` MUST be justified by at least two
  consuming domains and kept small.

## 2. Autonomy Stack and Scope

Status: Planned

The target stack has six separated layers. A layer consumes typed facts from the
layers above it and MUST NOT reach back into raw inputs or re-derive policy:

1. **Road context** — authoritative, tick-tagged snapshot of actors, lanes,
   routes, signals, zones, obstacles and completeness flags.
2. **Route planning** — deterministic route through the directed lane graph for
   an actor's access class (`TAXI` or `CIVIL`).
3. **Behavior selection** — deterministic FSM choosing `FOLLOW`,
   `STOP`, `YIELD`, `SERVICE`, `CHANGE_LANE` or `BLOCKED`, with reason codes.
4. **Local planning** — cruise target, leader gap, lane-change validation and
   recovery/escalation decisions.
5. **Vehicle control** — longitudinal and lateral controllers producing
   normalized vehicle inputs from validated references only.
6. **Reporting** — immutable decision explanation plus engine/analytics stats.

Base behavior that exists today:

- `pursue()` is a pure closed-loop demo driver used only while
  `autopilot && race.mode === 'racing'` in `src/main.js`. It returns
  `{ gas, turn, brake }` clipped to 0..1, selects the route from `race.index`,
  and computes speed from route curvature:
  `grip = (model ? 1.322 : 1.39) * 9.81 * (1 - 0.222*wet)`;
  `targetV = sqrt(grip * (16.25*0.79 + 2*0.95*max(0, arc.start-s-2.8) + max(0, s-arc.end+5)*0.7))`;
  lookahead `6 + v*0.30`; steering lock
  `(model ? 0.625 : 0.586)/(1 + 0.0053*v*v) + 0.013`; wheelbase
  `model ? 2.64 : 2.72`;
  `turn = clip(2*L*sin(error)/(look*steerLock)*1.19, -1, 1)`,
  `gas = clip((targetV-v)*1.6, 0, 1)`,
  `brake = clip((v-targetV)*2.9, 0, 1)`.
- Pressing a driving input while demo autopilot is active disables it and emits
  `MANUAL CONTROL`. `KeyY` starts race demo mode; `KeyX` returns to free drive.
- This demo MUST NOT be presented as the target autonomy stack. It has no
  semantic context, policies, route choice, lane change, yielding, stop rules
  or explanation.

Status: Partial

- Base already has the fixed-step loop, player vehicle model, race routes,
  three AI rivals, HUD, minimap/atlas, photo mode and `?test` handles that the
  target stack will integrate with.
- The pure autonomous taxi route follower/controller is implemented in
  `src/sim/autonomy/taxi-autopilot.js` (PBI 320, tests
  `tests/taxi-autopilot.test.mjs`, browser probe
  `tools/probe-taxi-autopilot.mjs`): it composes the real lane graph/route
  planner, road context, behavior FSM, cruise/following/longitudinal/lateral
  controllers, live-rules signals/STOP/priority/yield, pickup/dropoff gates and
  blocked recovery on the fixed 120 Hz tick, including real anchor approach at
  2.4 m/s² (0.01 m tolerance), dwell, dropoff route resume, blocked reroute/
  recovery reporting without teleport and ambient resume. PBI 321 composes it
  live in `src/sim/taxi-service.js` for AUTO rides on the authoritative fleet
  actor pose (rendered through the fleet actor adapter; no separate autopilot
  mesh); `src/sim/autopilot.js` (`pursue`) remains the separate race/demo helper.
- Target rule: an autonomy decision MUST be reproducible from declared inputs
  and tick numbers. Rendering must interpolate state, never drive decisions.

## 3. Control Authority and Driving Modes

Status: Partial

Implemented in `src/sim/modes.js` (PBI 290, tests `tests/modes.test.mjs`):
the closed six-transition table, pure `createControlAuthority` stepped on
exact consecutive 120 Hz ticks, one `PLAYER` seat, same-tick segment
open/close records (`segmentId`, `learningEpoch`, `tick`, `learningEligible`
frozen at open), selection/camera separation, explicit vehicle-change release
(`VEHICLE_SWITCH`), host pause/focus/dialog/IME/blocked gates, input-filter
handoff checks, optional event-bus `CONTROL_MODE_CHANGED` envelopes,
remappable abstract actions and closed fault/reset contracts. `src/main.js`
composes the controller with the hero vehicles and advances it on the fixed
tick without new keys or global listeners. PBI 310 registers the live 24 + 40
fleet actors into this single authority (`src/sim/fleet-actors.js`), exposes
camera-only selection and explicit takeover/release/reconcile over one PLAYER
seat, and freezes/reconciles actor state at the accepted tick. PBI 321 wires
the host driving mode actions (`E`/`U`/`Z` settings defaults) to live fleet-taxi
takeover/manual driving/return, `src/sim/taxi-service.js` to MANUAL/LEARNING
segment telemetry intake, and recovery/reset; HUD mode labels, full fleet/rides
panels and full profile consumers remain planned (PBI 291/346/347).

Define authority mode per vehicle as exactly one of `AUTO`, `MANUAL`,
`LEARNING`. At most one `PLAYER` control seat exists across the fleet; vehicle
selection/camera is separate from seat ownership.

### 3.1 Mode transitions

| From | Action | To | Learning segment effect |
|---|---|---|---|
| `AUTO` | `TAKE_MANUAL` | `MANUAL` | Opens `MANUAL`; `learningEligible = false` |
| `AUTO` | `REQUEST_LEARNING` | `LEARNING` | Opens `LEARNING`; host eligibility fact may make it eligible |
| `MANUAL` | `RETURN_TO_AUTO` | `AUTO` | Closes `MANUAL` with reason `RETURN_TO_AUTO` |
| `MANUAL` | `REQUEST_LEARNING` | `LEARNING` | Closes `MANUAL` with `MODE_CHANGE`; opens `LEARNING` |
| `LEARNING` | `RETURN_TO_AUTO` | `AUTO` | Closes `LEARNING` with `RETURN_TO_AUTO` |
| `LEARNING` | `LEAVE_LEARNING` | `MANUAL` | Closes `LEARNING` with `MODE_CHANGE`; opens `MANUAL`, `learningEligible = false` |

Rules:

- A transition is accepted only on an exact physical tick. Old segment closes
  and new segment opens on the same accepted tick.
- `learningEligible` is true only for an open `LEARNING` segment whose host
  eligibility fact is true.
- A mode change MUST NOT rewrite position, heading or speed, and MUST NOT
  create a second seat.
- In the same accepted tick, one authority-change batch replaces the
  `AUTONOMY` seat; old `AUTO` plus new `MANUAL`/`LEARNING` is coherent
  regardless of request order.
- Contradictory simultaneous `PLAYER` claims or duplicate requests reject the
  whole batch. Never apply last-writer-wins.
- Reject before physical advancement if the request has foreign context,
  wrong/stale tick, malformed command, accessor/symbol fields or extra fields.
- On handoff, clear/dispose the old addressed input filter. A late old-player
  packet is ignored and never retargeted. Same-body `MANUAL ↔ LEARNING`
  preserves filter/ramps.
- Faults: if a `KEYBOARD_CLEAR` callback fails after physical acceptance, report
  the accepted tick/seat and require the host to pause/stop; do not claim
  rollback. A `CONTROLLER_ACTUATION` native failure reports the tick as not
  accepted. Reset requires a new session/later world epoch/fresh controller.
- Capacity: at most 110 vehicles/requests, one seat, 256 UTF-16 code units for
  IDs/session, zero retained batches/history.
- Selecting another vehicle while driving closes the old segment with
  `VEHICLE_SWITCH` and releases the seat on the same tick; the new vehicle stays
  `AUTO` until an explicit `TAKE_MANUAL` or `REQUEST_LEARNING` action.
- HUD label contract: `AUTO` shows the AI-driving label, `MANUAL` shows the
  human-driving/learning-off label, `LEARNING` shows the human-driving/city-
  learning label, plus eligibility and subject identity. A button's target token
  stays bound to the refreshed visual seat; a click after selection changed is
  rejected even between decision updates. No optimistic label changes.
- Reject transitions while an editable/dialog element has focus, during IME
  composition, for Meta/modifier-only shortcuts, and clear held/pending input on
  blur, hidden page, pagehide, pause sync, remap or disposal. Mode actions are
  remappable.
- Pausing during `MANUAL`/`LEARNING` clears held input and pending intent with no
  physics step. Resume opens the next tick at `startTick` unchanged.
- Host input mapping in `src/main.js` translates remapped actions into
  `TAKE_MANUAL`, `REQUEST_LEARNING`, `RETURN_TO_AUTO` and `LEAVE_LEARNING`,
  taking effect once on the next accepted tick. Concrete keys are still open:
  the base already binds `M` (mute) and `L` (sky). The proposed non-colliding
  keys `E`/`U`/`Z` are defined in [FLEET.md](FLEET.md) §4.6 and must be checked
  against the full `commands` map before implementation.
- When `AUTO` resumes, the current position/speed are kept: first tick is a
  coast, lane-graph reprojection starts on the following tick.
- Learning pipeline/trainer/worker is outside the base. Tests for the mode
  contract use a target harness shape: all 6 transitions ×
  2 vehicle classes, physics continuity tolerances speed/heading `1e-9`, step
  tolerance `1e-6 m` for `v * dt`, and fail-closed diagnostics
  `PHYSICS_POSITION_STEP`, `PHYSICS_SPEED`, `PHYSICS_HEADING`, `PHYSICS_TICK`,
  `PLAYER_SEAT_IDENTITY`, `PLAYER_SEAT_MODE`, `MULTIPLE_PLAYER_SEATS`,
  `MISSING_CLOSED_SEGMENT`, `WRONG_CLOSED_SEGMENT`. `MANUAL` telemetry samples
  real samples with `learningEligible = false` and no job/version; eligible
  `LEARNING` may emit a real job/version; ineligible `LEARNING` emits none;
  `AUTO` has no driving segment.

## 4. Road Facts and Cruise Targets

### 4.1 Cruise target reference

Status: Partial

- Implemented in PBI 303 as pure CPU module `src/sim/autonomy/cruise-targets.js`
  (`evaluateCruiseTarget`, `readCruiseParameters`): validated road-fact,
  scope, actor, incarnation, lane and source-tick binding, straight urban/
  residential, curve and intersection-approach formulas, 30 m/s coverage
  ceiling, full-lock infeasible-curve diagnostic, validated behavior-state
  zeroing, 6-tick context freshness and fail-closed diagnostics, covered by
  `tests/following.test.mjs`. Shared profile compilation/checksum/version
  validation lives in `src/sim/autonomy/policy-profile.js`. Live road-fact
  producers and frame-loop consumption remain planned.

The cruise target is the speed reference for `FOLLOW` and `CHANGE_LANE`. It is
computed from explicit, versioned road facts; it is not a raw speed cap.

Profile keys consumed (exact names):

- `speed_delta_urban` — added to posted urban limit.
- `speed_delta_residential` — added to posted residential limit.
- `curve_lateral_accel` — lateral acceleration budget used for curves.
- `intersection_approach_speed` — absolute target while approaching an
  intersection.

Formulas and rules:

- Straight target: `postedSpeedLimit + (category === 'urban' ? speed_delta_urban : speed_delta_residential)`.
- Curve target: `sqrt(curve_lateral_accel * curveRadiusM)`.
- Intersection approach target: `intersection_approach_speed`.
- Final cruise reference is the minimum applicable target, capped by coverage
  ceiling `30 m/s`.
- A curve radius below the vehicle's full-lock bicycle radius is mechanically
  infeasible; it yields target `0` with an infeasibility diagnostic rather than
  a misleading positive target.
- Style acceleration range is `0.5..8 m/s²`; the lateral controller's advisory
  corner-speed limit uses `3.5 m/s²`, independent of the style value.
- Required facts are explicit road category (`urban` or `residential`), curve
  radius, and intersection-approach fact, bound to scope, actor, lane and
  `sourceTick`. `null` radius is an explicit assertion that there is no curve;
  a missing radius is unknown.
- Unknown category or missing facts MUST produce target `0`.
- The reference is preserved for `FOLLOW_LEADER` and `CHANGE_LANE`; it becomes
  `0` for `STOP`, `YIELD`, `BLOCKED` or `SERVICE` only when backed by a
  validated behavior state/reason.
- Consumption requires `AUTO` authority, same scope/actor/incarnation, exact
  decision tick, matching profile version and source tick, and context freshness
  of at most 6 ticks inclusive.
- Profile compilation bounds: 80 params, 80 evidence maps, 1024 source IDs per
  source list, 32 evidence contexts; all strings bounded. A profile with
  duplicate, out-of-range, foreign-version or unknown keys fails closed.

### 4.2 Road context

Status: Partial

- Implemented in PBI 301 as pure CPU module `src/sim/autonomy/road-context.js`
  (validated tick-tagged frame canonicalization, cached per-actor lane/leader/
  neighbor/signal/priority/obstacle context, 6-tick decision cache,
  identity/epoch/map/blockage/stale invalidation and closed missing-data
  reasons), covered by `tests/road-context.test.mjs`. Live actor/frame-loop
  wiring remains planned.

Factory contract:
`createRoadContext(map, { priorityPolicy, decisionPeriodTicks, queryRadiusM })`.

A context frame is a canonical snapshot with fields:

- `sessionId`, `worldEpoch`, `tick`;
- `vehicles`: `{ id, incarnation, pos, heading, access, speed, radius }`;
- `intent`, `distances`, `obstacles`, `zones`, `signals`, `completeness`.

Canonicalization and freshness:

- Absent observations MUST NOT be treated as evidence of completeness. Each
  domain is complete only via an explicit complete flag (for example
  `completeness.signals = true`).
- Same input at the same tick MUST canonicalize idempotently. A differing frame
  for an already-built tick, or any older/stale tick, is rejected before
  mutation.
- `getContext(actorId, { force })` returns the canonical snapshot or `null`.
  Default decision cache age is at most 6 ticks inclusive; a future tick is
  stale.
- `invalidate(vehicleId, incarnation)` removes/forbids only the exact live
  identity. Incarnation generations prevent stale references.
- Semantic leader: nearest vehicle in the same directed lane whose center is
  strictly ahead; ties break by lexicographic vehicle ID. Gap is longitudinal
  center distance minus both radii, clamped at `≥ 0`. Vehicles in lateral
  neighbors, opposite direction, pods, or unrelated lanes stay spatial-only and
  MUST NOT be reported as leader.
- The default query sphere is 60 m. It is a query radius, not a sweep or proof
  of free space.
- Signals apply only to the movement's incoming lane, or inside the
  intersection polygon with vertical envelope `±1.5 m` separating overpasses.
  Outside authored coverage the result is `UNKNOWN_ROUTE`. Missing route,
  missing observation and unsignalized must remain distinct; never infer GREEN.
- Priority relations reuse the explicit sidecar and provided distances. Gap
  values are `UNKNOWN` with coverage `LOCAL_ONLY` unless full authoritative
  coverage is present.
- Limits: 110 vehicles, 96 obstacles, 512 zones, 128 vertices per zone, 128
  datums per vehicle and 4096 per frame, 4096 signal snapshots, 110 cached
  contexts, 1024 identities per epoch across all kinds. Canonical fingerprint
  maximum `16 * 1024 * 1024` code units (~32 MiB payload). Lane projection cache
  is at most 110 entries per frame.
- Static heading convention: map heading zero is `+X`, positive toward `+Z`.
  Convert base vehicle yaw (`0` faces `−Z`, right `+X`) at the boundary and
  assert round-trip tests.

### 4.3 Lane graph

Status: Partial

- Implemented in PBI 300 as pure CPU modules:
  `src/sim/autonomy/semantic-map.js` (validated `autonomy-map-v1` map and
  deterministic 120 m grid generator) and `src/sim/autonomy/lane-graph.js`
  (immutable directed graph, access-filtered adjacency, projection/locate and
  bounded 32 m spatial index), covered by `tests/route-planner.test.mjs`.
  Road context (PBI 301) consumes the graph; live actor/frame-loop integration
  remains planned.

`createLaneGraph` owns the directed lane graph built from a validated map.
Lanes are the union of segment corridors with finite longitudinal ends; a
vertical segment projects Y with null heading/lateral and rejects heading
queries.

Rules:

- Left/right neighbors are filtered by the access class of both lanes and exist
  for lateral metadata only.
- Successors, connections and turn connections are filtered by access
  (`TAXI`/`CIVIL`) at both ends.
- A connection tagged `TURN` MUST carry intersection + `Movement`; a
  `CONTINUATION` has `movement = null`. Never invent reverse edges or omitted
  turns.
- `projectOnLane` / `locateLane` return center, segment, fraction, 3D distance,
  `heightOffset` and `lateralOffset` (positive left of travel direction in
  X/Z). Longitude starts at the directed lane endpoint and accumulates 3D
  lengths.
- Lane queries honor `maxHeightDifferenceM` (default `1.5`, valid `0..100`) and
  optional heading tolerance (default `π/3`, max `π/2`). Selection tie order:
  smallest 3D distance, then heading error, then lexicographic lane ID, then
  segment index.
- Spatial index for candidates uses 32 m cells, at most 256 cells per lane and
  32768 references total. Over-capacity falls back to scanning; candidates are
  NEVER truncated. Stats expose counts and fallbacks.
- `FORWARD` / `REVERSE` are explicit. Base vehicle motion is not presumed
  forward-compatible with map orientation until converted.
- Projection failure or exceeded height/heading tolerance yields no lane. A
  caller MUST NOT clamp an off-graph pose into a lane.

### 4.4 Route planner

Status: Partial

- Implemented in PBI 300 as pure CPU module
  `src/sim/autonomy/route-planner.js` (deterministic A*, closed statuses,
  service-zone resolution, 64-entry versioned LRU cache and cooperative route
  tasks), covered by `tests/route-planner.test.mjs`. Scheduler/actor/fleet
  wiring remains planned.

The planner is deterministic A* over the directed lane graph and validated map.

Cost model `ROUTE_COST_MODEL` version `route-cost-v1`:

- Lane base cost in seconds: `lengthM / clamp(speedLimitMps, minSpeedMps, ...)`
  using the model's positive lower bound; non-positive/invalid limits fail
  validation.
- `TURN` connection adds `turnPenaltyS`; `CONTINUATION` adds
  `continuationPenaltyS`.
- Optional `trafficSeconds` add per-lane traffic delay; blocked lanes are
  explicit inputs. Absent traffic data contributes zero, never guessed delay.
- Heuristic: straight-line distance from the current lane's end to the
  destination lane's start divided by maximum map speed. It is admissible;
  nodes may be reopened when a cheaper cost is found.
- Default maximum expansions: `16384`.

Statuses and outputs:

- `READY`, `BLOCKED`, `UNREACHABLE`, `ORIGIN_UNKNOWN`,
  `DESTINATION_UNKNOWN`, `SERVICE_ACCESS_MISMATCH`, `BUDGET_EXHAUSTED`.
- Only `READY` has a non-null path and finite `costSeconds`; all other statuses
  have `path = null` and `costSeconds = Infinity`.
- Destination may be a lane or a `serviceZone` resolved by
  `resolveDestination`; a zone destination ends on a lane serving that zone for
  the actor's access. Access (`TAXI`/`CIVIL`) filters usable edges.
- Cache: 64 entries keyed by `graphVersion`, `costVersion`, blocked-set
  signature, traffic-weights signature, origin, destination and access. Stable
  negative results are cached except `BUDGET_EXHAUSTED`. Eviction is LRU by
  oldest `lastUsed`, then lexicographic key.
- `setBlocked`, `setVersions`, `setTrafficSeconds`, `invalidate` clear the cache
  and increment invalidation counters as applicable.
- `createRouteTask` provides cooperative `{ step, dispose }`; a task whose
  versions no longer match is rejected rather than silently replanned.
- The planner does not prove physical feasibility, priority, obstacle clearance
  or dispatcher/ETA policy. Those remain separate layers.

### 4.5 Semantic spatial index

Status: Partial

- Implemented in PBI 301 as pure CPU module
  `src/sim/autonomy/spatial-index.js` (mutable 3D sphere/zone-prism index with
  exact intersection tests, grid fallback, identity-aware removal, bounded
  queries and stats), covered by `tests/road-context.test.mjs`. Live actor/
  rules consumption remains planned.

The semantic index is mutable and separate from the lane graph's cell index.

- Entities: vehicles and obstacles as 3D spheres; zones as vertical prisms with
  a simple X/Z polygon (concave allowed) and min/max height.
- `upsert` copies and validates input before atomic replacement. `remove(id,
  incarnation)` removes only the exact identity; a lower incarnation is
  rejected. No tombstones remain after removal. `reset` increments generation;
  `dispose` is idempotent.
- `query({ centerM, radiusM, kinds, exclude })` returns entities whose geometry
  intersects the sphere (not merely whose center is inside), including
  tangency/edges, separates overpasses, and sorts results by lexicographic ID.
- Limits: 110 vehicles, 96 obstacles, 512 zones, 128 vertices per zone (max
  718 entities and 65536 vertices), ID 128 characters, coordinates within
  `±1,000,000 m`, sphere radius `0..1,000,000 m`.
- Grid cells default 16 m, floor indexing including negative coordinates, at
  most 256 references per object and 16384 total. Objects over 256 cells fall
  back to full scan; a query over more than 256 cells is exhaustive. Candidates
  are exact-tested and never truncated. Stats expose counts/fallbacks.

## 5. Behavior FSM and Blocked Recovery

### 5.1 Behavior selection

Status: Partial

- Implemented in PBI 302 as pure CPU module
  `src/sim/autonomy/behavior-fsm.js` (closed states/reasons/transitions,
  frozen canonical-context validation, versioned policy facts bound to profile
  version and source tick, deterministic priority selection, idempotent ticks,
  authority clearing, 110-actor/1024-identity caps and no decision history),
  covered by `tests/behavior-fsm.test.mjs`. Live actor/frame-loop wiring remains
  planned.

Inputs are the canonical context, matched profile facts and explicit policy
outcomes. Behavior states: `FOLLOW`, `STOP`, `YIELD`, `SERVICE`,
`CHANGE_LANE`, `BLOCKED`. Unknown data is never inferred available.

Deterministic priority order:

1. Missing, foreign, stale, discontinuous or incomplete required context →
   `BLOCKED` (`MISSING_POLICY_FACTS` when required policy facts are absent).
2. Missing required policy facts → `BLOCKED`.
3. Explicit blocked route/recovery fact → `BLOCKED`.
4. Explicit stop policy intent (signal or STOP rule) → `STOP`.
5. Explicit conflict-yield fact → `YIELD`.
6. Accepted service (pickup/dropoff) opportunity → `SERVICE`.
7. Validated lane change fact → `CHANGE_LANE`.
8. Otherwise → `FOLLOW`.

The behavior output carries the reason codes used by the explanation layer.
Canonical reason codes include: `FOLLOW_LEADER`, `WAIT_RED`,
`CROSS_RED_BY_PROFILE`, `YIELD_CONFLICT`, `BLOCKED_ROUTE`,
`LANE_CHANGE_VALIDATED`, `STOP_RULE_BY_PROFILE`, `SERVICE_REQUESTED`.
A policy violation is still a policy decision: for example a low
`red_stop_probability` profile may legitimately choose
`CROSS_RED_BY_PROFILE` under the signal policy rather than `STOP`.

Identity and lifetime rules:

- `driverKind` (`TAXI` / `CIVIL`) shares the same city style profile and `AUTO`
  authority contract. Route/maneuver selection, longitudinal and lateral
  control remain distinct layers.
- Maximum context age is 6 ticks inclusive; future ticks are stale.
- Caps: 110 actors/current decisions, 1024 identity/incarnation records per
  epoch, IDs at most 256 UTF-16 code units, profile version at most 128.
- An authority change clears the current decision and prevents `AUTO`
  decisions during `MANUAL`/`LEARNING`. The FSM keeps no decision history; stats
  report owned counts only.

### 5.2 Blocked recovery

Status: Partial

- Implemented in PBI 302 as pure CPU module
  `src/sim/autonomy/blocked-recovery.js` (`evaluateBlockedRecovery`,
  `evaluateAuthorityReentry`, `blockedRerouteCostVersion` and
  `blockedSetSignature`; zero retained state, nine-field caller latch, closed
  causes/actions/reasons, monotone escalation, bounded reroutes/cooldown and
  real-lane road proofs with `teleportsVehicle: false`), covered by
  `tests/behavior-fsm.test.mjs`. The base tick domain is explicitly 120 Hz:
  stagnation 240 ticks (2 s), reroute wait 240 ticks (2 s), release hold 24
  ticks (0.2 s) and reroute cooldown 600 ticks (5 s, inclusive boundary). The
  pure live rules adapter (`src/sim/autonomy/live-rules.js`, PBI 311) advances
  the 120 Hz recovery domain and caches same-tick decisions; live
  planner/scheduler/`src/main.js` wiring remains planned.

Recovery is a pure decision policy fed by `routeBlocked` / `BLOCKED` state. It
never teleports or writes pose.

Inputs: `sessionId`, `worldEpoch`, `actor`, `decisionTick`, the real lane graph
(a missing graph yields `MISSING_LANE_GRAPH` / `UNKNOWN`), observation and
state. Observation includes access, `speedMps`, own `laneId`, `positionM`,
`headingRad`, leader (`id`, `gapM`, `speedMps`), `routeStatus`,
`blockedLaneAheadId`, planner context (origin, destination, access,
`graphVersion`, `costVersion`, blocked set) and host policy
`allowRecoveryEscalation`.

Fail-closed and causes:

- Missing, stale (`> 6` ticks) or future observation →
  `NO_OBSERVATION` / `OBSERVATION_UNAVAILABLE`; no escalation.
- Lack of progress is derived only from longitudinal speed and a real
  `locateLane` projection, never from a guessed lane.
- Cause priority is deterministic:
  1. `NO_PROGRESS_OFF_GRAPH`
  2. `NO_PROGRESS_BLOCKED_LANE_AHEAD`
  3. `NO_PROGRESS_NO_FEASIBLE_SUCCESSOR` (route unusable)
  4. `NO_PROGRESS_ROUTE_BLOCKED`
  5. `NO_PROGRESS_LEADER_STANDSTILL` after the dynamic threshold
     `stagnationTicksToBlock` (legacy 120 ticks = 2 s; at 120 Hz the equivalent
     is 240 ticks unless the implementation explicitly adopts a tick contract)
  6. `NO_PROGRESS_UNEXPLAINED`
- Structural causes block immediately. Arrival at a terminal lane is legitimate
  arrival, not a block. A red signal or a local gap alone is never a cause.

Escalation table:

| Condition | Action |
|---|---|
| Authoritative progress | `CONTINUE`; release only after `releaseHoldTicks` of continuous progress (legacy 12 ticks; at 120 Hz equivalent 24 ticks) |
| Stagnation within threshold | `WAIT` |
| Leader standstill / unexplained after `waitTicksBeforeReroute` | `REQUEST_REROUTE` |
| Blocked lane ahead / no feasible successor / route blocked | `REQUEST_REROUTE` immediately |
| Off graph with planner context | `REQUEST_REROUTE`; without planner context → `REQUEST_RECOVERY` |
| Terminal escalation or escalation not permitted | `STAY_BLOCKED` with `ESCALATION_NOT_PERMITTED` / `NO_RECOVERY_TARGET` |

- Episode starts at `blockedSinceTick`; state escalation is monotone
  `NONE → WAITING → REROUTE → RECOVERY / STAY_BLOCKED` and never regresses.
- `REQUEST_REROUTE` carries origin, destination, access, versions, blocked set
  extended by the observed blocked lane, and a deterministic cost version
  `blockedRerouteCostVersion(base, blockedSetSignature, attemptIndex)`. It is
  applied to the real planner and scheduler route port.
- Maximum reroute attempts `2`; reroute cooldown legacy 300 ticks (5 s). The
  policy never invents a route or retries silently.
- `REQUEST_RECOVERY` carries road proof
  `{ mapId, laneId, access, start, end, widthM }` taken from a real directed
  path. The host performs physical placement only with an explicit controlled
  `MANUAL`/`LEARNING` seat. If `allowRecoveryEscalation` is false, the result is
  terminal `STAY_BLOCKED` with `ESCALATION_NOT_PERMITTED` or
  `NO_RECOVERY_TARGET`.

Authority re-entry `evaluateAuthorityReentry`:

- `MANUAL`/`LEARNING` → `MANUAL_AUTHORITY`.
- `AUTO`: aligned on lane → `CONTINUE` / `ON_LANE`.
- Inside lane corridor but lateral offset exceeds `reentryLateralToleranceM`
  (1 m) → `DRIVE_TO_LANE` only when `routeStatus === 'READY'`, reporting target
  lane, distance, lateral offset and heading error.
- Outside corridor → `REQUEST_RECOVERY` if permitted, otherwise
  `REENTRY_IMPOSSIBLE` (`RECOVERY_DISALLOWED`, `NO_RECOVERY_TARGET`,
  `ROUTE_NOT_PROVEN`).

Output is a pure decision with literal `teleportsVehicle: false` and no
position/transform fields. The caller holds the latch (nine primitive fields).
Bounds: 110 actors, at most 64 blocked lanes per request, context age ≤ 6 ticks,
IDs ≤ 256 / profile version ≤ 128 UTF-16, speed `0..100 m/s`, displacement-bound
blocked-set signature. Invalid input is rejected atomically before mutation.
Zero actors/episodes/decisions retained by the module.

## 6. Vehicle Control

### 6.1 Following policy

Status: Partial

- Implemented in PBI 303 as pure CPU module `src/sim/autonomy/following.js`
  (`evaluateFollowing`, `readFollowingParameters`): moving-leader headway
  formula separated from minimum gap, stationary queue preference at
  `u <= 0.1 m/s`, current-snapshot leader handling with no hysteresis or
  retained state, cruise-target resume on explicit leader `NONE`, mandatory
  context gaps and fail-closed diagnostics, covered by
  `tests/following.test.mjs`. Live actor/frame-loop wiring remains planned.

Consumed profile keys: `following_min_gap` (m), `following_time_headway` (s),
`queue_standstill_gap` (m), `following_speed_gain` (1/s).

- A leader with speed `u <= 0.1 m/s` is stationary: desired gap `q =
  queue_standstill_gap`.
- Otherwise desired gap `g* = following_min_gap + following_time_headway * v`,
  where `v` is own speed.
- Preferred following speed:
  `max(0, v + k * (u - v) * H + k * (g - g*))`, with `k =
  following_speed_gain` and headway horizon `H = 1 s`; `g` is the context gap
  (longitudinal center distance minus both radii, clamped at ≥ 0).
- Longitudinal target is `min(cruiseTarget, preferredSpeed)`.
- No hysteresis or retained history. If the leader disappears, the unchanged
  cruise target resumes. Invalid/stale binding yields diagnostic target `0` and
  neutral control, never a guess. Context gaps are mandatory; do not synthesize
  a circular envelope gap for this policy.

### 6.2 Longitudinal controller

Status: Partial

- Implemented in PBI 303 as pure CPU module `src/sim/autonomy/longitudinal.js`
  (`createLongitudinalController`, `readLongitudinalParameters`): 120 Hz
  control law with `0.1 m/s` deadband, jerk bounds for positive changes and
  recovery from braking, ceiling-rounded `brake_reaction_delay` in ticks not
  restarted by target refreshes, the adopted 12-tick (10 Hz) target hold
  window `decisionTick .. decisionTick+11` inclusive, caller-supplied vehicle
  technical limits (`forceCap`, `power / |v|`, sedan/compact 8/9 m/s² service
  brake defaults), reverse inhibition and neutral fail-closed diagnostics,
  covered by `tests/following.test.mjs`. Live vehicle plant and `src/main.js`
  wiring remain planned.

Consumed keys (all from the same published profile version):
`desired_acceleration`, `comfort_deceleration`, `acceleration_jerk`,
`brake_reaction_delay`, plus the four cruise keys in §4.1.

Control law and timing:

- Speed error `e = vTarget - v`. Desired acceleration starts at `2 * e`,
  clamped to `[ -comfort_deceleration, desired_acceleration ]`. A deadband of
  `0.1 m/s` around zero error produces neutral desired acceleration.
- Acceleration jerk bounds positive acceleration changes, and recovery from
  braking, by `acceleration_jerk * dt` per tick. Negative comfort braking may
  step immediately only after the reaction delay.
- Braking episode starts at the first observed negative speed error (or reverse
  demand). `brake_reaction_delay` is rounded UP to whole ticks and is NOT
  restarted by a 10 Hz target refresh while the episode continues. During the
  delay, the prior non-negative acceleration is held.
- A target may be held for the decision window `decisionTick .. decisionTick+5`
  under the legacy 6-tick decision cadence. In the current 120 Hz base, a
  proposed 10 Hz decision cadence is every 12 fixed ticks; the implementation
  MUST state which window it uses and test the boundary.
- Positive throttle is limited by `min(forceCap, power / |v|)`. Service brake
  nominal deceleration is `8 m/s²` for the sedan class and `9 m/s²` for the
  compact class.
- Negative longitudinal speed inhibits forward throttle; `AUTO` has no reverse
  maneuver.
- Any invalid/stale context, authority change, suspension or profile loss
  produces neutral control with an explicit diagnostic.
- Consecutive physical ticks are required. The caller owns the body token and
  controller lifecycle. Base physics remains `src/sim/driver.js` at 120 Hz.

### 6.3 Lateral controller

Status: Partial

Implemented in PBI 304 as pure CPU module `src/sim/autonomy/lateral.js`
(`compileLateralRoute`, `evaluateLateralControl`, `createLateralController`),
covered by `tests/lane-change.test.mjs`: immutable route compilation with exact
`TURN` movement geometry, endpoint continuity `1e-6 m`, 20° heading-step and
`0.08` grade validation, 256-vertex cap and curve corner-speed records; 120 Hz
normalized steering toward the `3 + 0.45 * speed` m preview point with
`3.5 m/s²` advisory corner speed, mechanical full-lock feasibility, corridor/
height/heading/reverse/route-end checks, fail-closed stale/future/
discontinuous observations, and a bounded controller (110 actors, 28,160
retained vertices, 1024 identities) enforcing consecutive ticks. Lateral output
never carries throttle, brake or pose writes. Live actor/frame-loop wiring
remains planned.

The lateral controller compiles and validates directed map + graph geometry.
For `TURN` movements it uses the exact validated movement geometry points;
missing connectors are rejected.

Contract:

- Consumes a body observation and an explicit requested speed. Returns
  normalized steering, a feasibility result/reason, and an advisory physical
  corner-speed limit.
- NEVER writes pose, velocity, throttle or brake. It does not integrate state.
- Feasibility reasons include unsupported grade, sharp geometry, mechanically
  impossible curvature, corridor exit, reverse motion, height/heading mismatch,
  requested or actual overspeed, and route end.
- Infeasible input returns steering `0` plus the reason. Stale, future or
  discontinuous observations fail closed.
- Validation/test candidate margins: endpoint continuity `1e-6 m`, heading step
  `20°`, grade limit `0.08`, corner acceleration `3.5 m/s²`, preview length
  `3 + 0.45 * speed` m.
- Caps: 110 actors, 256 vertices per trajectory, 28,160 retained vertices, 1024
  identities. Inputs outside these bounds are rejected, not truncated.

### 6.4 Lane-change policy

Status: Partial

Implemented in PBI 304 as pure CPU module `src/sim/autonomy/lane-change.js`
(`evaluateLaneChange`, `readLaneChangeParameters`), covered by
`tests/lane-change.test.mjs`. Declared 120 Hz convention: cooldown is
`ceil(lane_change_cooldown * 120 - 1e-9)` ticks, inclusive at the boundary and
starting at the last committed change tick (eligible at
`lastChangeTick + cooldownTicks + 1`); cooldowns over 1800 ticks are rejected.
The caller-held latch is `{ targetLaneId, startTick, lastChangeTick }` in
`decision.state`; a released latch keeps `lastChangeTick` with `targetLaneId`
and `startTick` null so cooldown persists. `decision.fact` (also exposed as
`decision.laneChange`) mirrors `BEHAVIOR_FACTS_STATUS.LANE_CHANGE` (`VALIDATED`
only for `CHANGE`, `NONE` for clean refusals/release, `UNKNOWN` for
missing/invalid data); live actor/FSM wiring remains planned.

Consumed keys: `lane_change_front_gap` (m), `lane_change_back_gap` (m),
`lane_change_speed_gain` (m/s), `lane_change_cooldown` (s).

Prerequisites, evaluated in this order:

1. Explicit `OPTIONAL_OVERTAKE` intent.
2. Context coverage is `COMPLETE`; `LOCAL_ONLY` is refused.
3. No active cooldown.
4. Front gap to target lane `>= lane_change_front_gap`.
5. Back gap in target lane `>= lane_change_back_gap`.
6. Speed advantage `>= lane_change_speed_gain`, where
   `advantage = targetLaneSpeedMps - min(speedMps, ownLaneLeaderSpeedMps)`.

Cooldown and commitment:

- Legacy cooldown is `ceil(lane_change_cooldown * 60)` ticks at 60 Hz. In the
  120 Hz base the proposed equivalent is `ceil(lane_change_cooldown * 120)`
  ticks; the chosen convention MUST be documented and boundary-tested. Cooldown
  is inclusive at the boundary and starts at the last committed change tick.
- Once validated, a committed latch `{ targetLaneId, startTick, lastChangeTick }`
  is supplied/returned in `decision.state`. While committed, report `CHANGE`
  or `COMMITTED_CONTINUITY` without re-reading the start gates; release
  explicitly when the committed lane is no longer an authored lateral neighbor,
  preserving cooldown.
- Adjacency projection uses the current lane plus at most 2 lateral neighbors
  with side information. The target lane must be exposed and permit the actor's
  access. Missing profile, adjacency, stale/future context → `UNKNOWN`.
- Only the fact `laneChange: VALIDATED` may feed `CHANGE_LANE` /
  `LANE_CHANGE_VALIDATED` into the FSM.
- Bounds: 110 actors, at most 2 lateral neighbors, 6-tick age, gaps `0..10000 m`,
  speeds `0..100 m/s`, cooldown at most 1800 ticks.

## 7. Intersection Policies

### 7.1 Signal controller

Status: Partial

- Implemented in PBI 305 as pure CPU module `src/sim/autonomy/signals.js`
  (`createSignalController`, `durationSecondsToTicks`, `SIGNAL_STATES`,
  `SIGNAL_LIMITS`, `SIGNAL_REASON`): whole-program validation including
  geometric movement conflict pairs on GREEN phases, `ceil(durationS * 120 -
  1e-9)` ticks on the declared 120 Hz base, consecutive-tick `step(tick)` with
  exact `nextChangeTick` phase changes, idempotent repeats, ordered
  `SIGNAL_PHASE_CHANGED` events carrying changed movement states, listener
  failure suspension with remaining-batch retry and no rollback, per-movement
  queries, 120 Hz context publication snapshots and idempotent disposal,
  covered by `tests/signals-stops.test.mjs`. PBI 311 consumes the controller
  once per authoritative tick in `src/sim/autonomy/live-rules.js`; live
  `src/main.js` actor/frame-loop wiring remains planned.

The signal controller is a pure CPU state machine owning only the authored
program and phase state; it holds no vehicle list.

- It validates the whole program before construction, including checking every
  GREEN phase against geometric conflict pairs. Invalid programs are rejected.
- `step(tick)` advances phases only on consecutive authoritative ticks.
  Repeating the current tick emits no events; jumping past or into the past is
  rejected.
- Durations are converted from seconds using the legacy 60 Hz rule
  `ceil(durationS * 60)` ticks with tolerance `1e-9`; a phase change happens
  exactly at `nextChangeTick`. Under a 120 Hz base, the implementation MUST
  either preserve the 60 Hz tick domain explicitly for signal programs or use
  `ceil(durationS * 120)` ticks as a documented base adaptation; it MUST NOT mix
  domains.
- Pause stops advancement. `initialTick` starts the first phase; a single-phase
  program repeated emits no phase-change events.
- `getMovementSignal(intersectionId, movementId)` returns `RED`, `YELLOW` or
  `GREEN` only for the queried movement. Unknown or unsignalized movements
  return `null`, never `GREEN`.
- Each phase change emits exactly one `SIGNAL_PHASE_CHANGED` event carrying all
  movement state changes with `from`/`to` phase IDs in deterministic order.
- If a listener/transport fails, the pending batch is NOT advanced and signal
  queries are suspended. Retrying the same tick publishes only the remaining
  batch with no rollback.
- `dispose` is idempotent.

### 7.2 Signal policy

Status: Partial

- Implemented in PBI 305 as pure CPU module `src/sim/autonomy/signal-policy.js`
  (`createSignalPolicy`, `readSignalPolicyParameters`,
  `deriveSignalOpportunityKey`) plus deterministic sampling helpers in
  `src/sim/autonomy/opportunity-sampling.js` (`deriveOpportunitySeed`,
  `randomUnit`): profile-key reading with fail-closed diagnostics, green
  release and stationary start-delay hold, per-opportunity compliance sampling
  and latching (`red-compliance`, sample index 0), compliant approach/hold
  commands, non-compliant late-red brake horizon vs `CROSS_RED_BY_PROFILE`,
  explicit `NO_AUTHORED_STOP_LINE` limitation, `NO_SIGNAL` and
  `UNKNOWN`/`UNAVAILABLE` fail-closed paths, covered by
  `tests/signals-stops.test.mjs`. PBI 311 consumes this policy through the
  live rules adapter signal channel; live `src/main.js` actor/frame-loop wiring
  remains planned.

Consumed keys:

- `red_stop_probability` — `0..1`, default `1`.
- `green_start_delay` — `0..4 s`, default `0.7`.
- `red_stop_line_offset` — `0..5 m`, default `1`.
- `late_red_brake_threshold` — `0.2..6 s`, default `2`.

Deterministic sampling and decisions:

- Compliance is sampled once per opportunity using
  `randomUnit(deriveOpportunitySeed(vehicleSeed, opportunityKey), 'red-compliance', 0)`.
  The opportunity key is derived from session, epoch, vehicle, incarnation,
  intersection, movement and phase start tick. It never resamples during the
  same opportunity.
- `GREEN`: release with `PROCEED` / `GREEN_RELEASE`, unless effectively
  stationary (`speed <= 0.1 m/s`) and `phaseElapsedS < green_start_delay`, in
  which case hold with `START_DELAY` / `GREEN_START_DELAY`.
- `RED` or `YELLOW`: sample once. If the sample is below
  `red_stop_probability`, stop: `STOP_LINE_APPROACH` while
  `distanceToStopLineM - red_stop_line_offset > 0`, otherwise `STOP_LINE_HOLD`.
  If the sample is at or above `red_stop_probability`, the actor is
  non-compliant by profile: brake only while
  `distanceToStopLineM / max(speedMps, 0.1) >= late_red_brake_threshold`,
  otherwise proceed with `CROSS_RED_BY_PROFILE`.
- An unauthored stop line cannot be stopped for; emit an explicit policy
  limitation rather than inventing a line. No signal → `NO_SIGNAL`.
- Missing profile, stale context `> 6` ticks, or future tick →
  `UNKNOWN` / `UNAVAILABLE`, with no sample and no stop command.
- A red stop intent takes precedence over a STOP-rule fact.
- Bounds: 110 actors, 6-tick age, IDs ≤ 256 / 128 / 8192 UTF-16 for
  identifiers / profile version / opportunity key, distance `±100000 m`, speed
  `±100 m/s`, `phaseElapsedS <= 3600 s`.

### 7.3 Stop rules and stop proof

Status: Partial

- Implemented in PBI 305 as pure CPU module `src/sim/autonomy/stop-rules.js`
  (`createStopRules`, `deriveStopOpportunityId`): authored finite transversal
  line validation with `SIGNAL`/`CROSSWALK` exclusion, nearest-ahead selection
  in the same lane with lexical tie-break, stable opportunity IDs,
  `STOP_APPROACH`/`FULL_STOP`/`STOP_LINE_CROSSED` events, 120 Hz stationary
  dwell proof with cumulative displacement, missing-tick/discontinuity/
  incarnation invalidation and full-stop release latch, finite-line crossing
  geometry, idempotent same-tick repeats, stale/conflict rejection, bounded
  live vehicles/identities with tombstones and epoch reset, covered by
  `tests/signals-stops.test.mjs`. PBI 311 consumes the producer each 120 Hz
  tick in `src/sim/autonomy/live-rules.js` as the single stop-opportunity
  source; live `src/main.js` actor/frame-loop wiring remains planned.

Only authored lines with `kind = STOP` become stop zones; `SIGNAL` and
`CROSSWALK` lines are excluded. A line is finite, transversal to the lane, with
its normal oriented by the directed lane. An approach corridor lies before the
line, bounded by real corridor ends/lane/height geometry.

Selection and proof defaults:

- Nearest STOP line ahead in the same lane; ties break lexicographically by
  line ID. A line in another lane, behind the actor, or outside the corridor is
  not selected.
- Defaults: approach `20 m`, stop zone `3 m` before the line, full-stop speed
  `<= 0.01 m/s`, dwell `1 s`, cumulative displacement during dwell `<= 0.01 m`,
  vertical tolerance `1 m`.
- Stationary observations are timed on the authoritative tick domain (legacy
  `tick / 60`). The first stationary observation starts proof at `0`; 60 real
  intervals at 60 Hz prove 1 s. Under a 120 Hz base use real elapsed seconds
  (120 intervals for 1 s) and never count wall-clock. A configured dwell of `0`
  still requires at least one observed interval. Pauses do not create time.
  Missing ticks, recovery/teleport with `discontinuity = true`, or incarnation
  change invalidate the proof.
- Same-tick identical observations are idempotent and return no new events;
  conflicting repeats and stale ticks are rejected before mutation.
- Events: `STOP_APPROACH` opens an opportunity with a stable ID from session,
  epoch, vehicle, incarnation, line and entry tick; `FULL_STOP` fires once with
  measured duration; `STOP_LINE_CROSSED` fires once when the front datum
  actually crosses from before to after across the tick segment. Exact contact
  is not crossing; reversing away, going around the ends or crossing on another
  floor is not crossing. Stop and crossing are distinct `eventId`s sharing the
  `opportunityId`.
- Consecutive STOP lines: crossing the first occurs before approaching the next;
  dwell does not transfer between opportunities.
- Capacity: 128 vehicles live, 4096 `(vehicleId, incarnation)` identities per
  epoch, at most one retained opportunity per vehicle. `forgetVehicle` preserves
  a tombstone. `advanceWorldEpoch(next)` requires strictly increasing epoch and
  resets live state. `dispose` is idempotent.

### 7.4 Stop policy

Status: Partial

- Implemented in PBI 305 as pure CPU module `src/sim/autonomy/stop-policy.js`
  (`createStopPolicy`, `readStopPolicyParameters`, `stopBehaviorFacts`):
  per-opportunity `full-stop` sampling and role latch (`FULL`/`ROLLING`),
  approach/hold/dwell-progress/inclusive dwell-satisfied release, roll-through
  reason, crossed reporting, leader/queue stop isolation from STOP intent,
  compressed `stopRule: STOP_RULE_BY_PROFILE` behavior facts preserving the
  red-signal fact and profile-version fencing, fail-closed bounds and
  diagnostics, covered by `tests/signals-stops.test.mjs`. PBI 311 consumes the
  policy and `stopBehaviorFacts` through the live rules adapter stop channel;
  live `src/main.js` actor/frame-loop wiring remains planned.

Consumed keys:

- `stop_full_probability` — `0..1`, default `1`.
- `stop_dwell_time` — `0..4 s`, default `1`.
- `stop_line_offset` — `0..5 m`, default `1`.

Observation fields: version/units, `tick`, `opportunityId`, `stopLineId`,
`distanceToStopLineM` (positive when the front datum is before the line),
`speedMps`, `stationaryDurationS` (`null` until proven), `crossed`, and
`version`/`profile` metadata.

- Sample once per opportunity:
  `randomUnit(deriveOpportunitySeed(vehicleSeed, opportunityId), 'full-stop', 0)`.
- Sample below `stop_full_probability`: `FULL` profile role — request stop
  with `STOP_APPROACH` while `distanceToStopLineM - stop_line_offset > 0`;
  `STOP_HOLD` at the stop point without proof; `DWELL_IN_PROGRESS` while
  `stationaryDurationS < stop_dwell_time`; release only at `DWELL_SATISFIED`
  with inclusive comparison `stationaryDurationS >= stop_dwell_time`.
- Sample at or above `stop_full_probability`: `ROLLING` role — declare
  `ROLL_THROUGH` / `ROLLING_STOP_BY_PROFILE`; never wait for full-stop proof.
- Once `crossed`, report `STOP_LINE_CROSSED`.
- `leaderStop: LEADER_OR_QUEUE` is an independent input. Without a STOP
  opportunity, report `NO_STOP` / `LEADER_STOP_NOT_STOP_INTENT` with
  `leaderInduced: true` and request no stop, so the FSM stays `FOLLOW` /
  `FOLLOW_LEADER`. A real STOP observation with a leader hold still reports the
  driver's own stop intention.
- `stopBehaviorFacts` raises the `stop: STOP_RULE_BY_PROFILE` fact, preserves
  any red-signal fact, and clears only its own fact on release; facts are fenced
  by profile version.
- Bounds: 110 actors, 6-tick age, IDs ≤ 256 / profile ≤ 128 UTF-16, distance
  `±1000 m`, speed `0..100 m/s`, duration `0..60 s`.

### 7.5 Yield policy

Status: Partial

- Implemented in PBI 306 as pure CPU module `src/sim/autonomy/yield-policy.js`
  (`evaluateYieldPolicy`, `readYieldPolicyParameters`, `yieldBehaviorFacts`,
  `evaluateAllWayQueue`, `evaluateYieldStagnation`): strict versioned schema-1
  SI packet with explicit candidate/priority occupation intervals from gap and
  speed facts, profile-key reading with fail-closed diagnostics, inclusive
  `g >= yield_time_gap` accept/refuse and negative/zero overlap separation,
  complete same-tick traffic-registry coverage and horizon checks (local query
  and empty local query are `UNKNOWN`), `CLEARED` exclusion, indefinite/
  `EQUAL`/missing-data fail-closed paths, profile-version-fenced FSM yield
  facts, all-way queue arrival order with the explicit 8 s breaker protected
  from signal holds, and 45 s blocked-network/deadlock/stagnation recovery
  reporting, covered by `tests/priority-yield.test.mjs`. PBI 311 composes the
  live rules adapter yield/queue/stagnation channels, applies releases and
  accounts `blocked.stalledRecoveries`, `queueBreakers`, `deadlockCycles` and
  `deadlockStalls`; live `src/main.js` frame-loop wiring remains planned.
- The packet interval facts can be derived from real signed distance,
  clearance and speed through `predictOccupationInterval` in
  `src/sim/autonomy/priority-sidecar.js`.

Consumed key: `yield_time_gap` — validated seconds `0.2..8`, default `3`.
`TAXI`/`CIVIL` kind does not alter the threshold.

- Inputs are explicit occupation intervals `[cEnter, cExit]` for the candidate
  and priority traffic intervals `[oEnter, oExit]`, all SI seconds from the
  same observation tick.
- Signed separation `g = max(oEnter - cExit, cEnter - oExit)`. Negative values
  overlap; zero touches.
- Accept only when every relevant gap satisfies `g >= yield_time_gap`
  (inclusive). Any smaller gap refuses. Missing coverage, route, datum or
  candidate; stale/future/discontinuous observation; `EQUAL` priority; or
  indefinite intervals produce `UNKNOWN`, NOT `ACCEPT`.
- `CLEARED` actors are excluded. A stationary actor before entry does not prove
  future departure timing without an owner prediction. The subject launch is an
  explicit owner prediction (for example constant-speed or a 5 m/s launch
  fixture).
- Coverage must be a same-tick complete authoritative traffic registry,
  independent of local query radius; its horizon must cover each candidate exit
  plus the threshold. Active actors must have known intent and distances.
  Unobservable or unknown actors make coverage unavailable. A complete empty
  registry can prove absence inside its declared horizon; an empty local query
  cannot.
- Bounds: 110 actors per packet, 128 candidate conflict intervals per subject,
  4096 pair comparisons, identity ≤ 256 UTF-16, profile version ≤ 128, times
  `0..60 s`.
- `evaluateYieldPolicy` consumes a strict versioned SI packet. `REFUSE` feeds
  the existing conflict-yield fact (`YIELD_CONFLICT`); `UNKNOWN` maps to missing
  policy facts and therefore `BLOCKED`.

### 7.6 Priority sidecar

Status: Partial

- Implemented in PBI 306 as pure CPU module `src/sim/autonomy/priority-sidecar.js`
  (`derivePriorityConflicts`, `derivePrioritySidecar`, `validatePrioritySidecar`,
  `createPrioritySidecar`, `derivePriorityRelationId`,
  `predictOccupationInterval`): real-map movement-geometry conflict derivation
  (XZ intersections/overlaps with vertical separation, shared same-lane
  immediate endpoints excluded), strict schema-1 SI sidecar validation rejecting
  omissions/duplicates/contradictions/foreign IDs/non-conflicting pairs,
  authored `SIGNALIZED` EQUAL vs `UNSIGNALIZED` approach-order/
  straight-before-turn/lexical derivation without array-order or right-hand-rule
  inference, canonical order-independent `resolvePriority`/`movementRelations`
  queries, and `observe()` strict schema-1 SI evaluation with canonical actors
  and conflict relation datums `{ relationId, distanceM, clearanceM }` (signed
  distance to conflict entry), occupancy interval classification, signed gaps,
  local-prediction-only `AVAILABLE`/`UNKNOWN` masking, one `YIELD_OBSERVED`
  dwell per 0.25 s hold (30 real 120 Hz intervals) and interpolated
  `CROSSED_WITH_PRIORITY_EXPOSURE` evidence with teleport/coverage/clearance/
  missing-tick/new-actor rejection, bounded per-identity/epoch history,
  tombstones and idempotent same-tick repeats, covered by
  `tests/priority-yield.test.mjs`. PBI 311 consumes explicit priority relations
  for live yield evaluation; live `src/main.js` actor/frame-loop wiring remains
  planned.

Priority is authored data, never inferred from street names, array order or a
universal right-hand rule.

- Strict schema version 1, SI units: `mapId`, `versionId`, and rules
  `{ intersectionId, movementIds: [a, b], priorityMovementId }`. The winner is
  exactly one movement ID, or `null` for `EQUAL`.
- There MUST be exactly one rule per geometrically incompatible conflict pair.
  Reject omissions, duplicates, contradictions, foreign IDs and valid-but-not-
  conflicting pairs. `EQUAL` leaves no resolved priority obligation; it must not
  be treated as a yield to an arbitrary side.

Observation and evaluation:

- `observe()` is strict plain schema 1 / SI with `sessionId`, `worldEpoch`,
  `tick`, subject, traffic, `trafficComplete`, `discontinuity`.
- Each actor has `vehicleId`, `incarnation`, `speedMps`, `active`, `observable`;
  `intersectionId`/`movementId` are either both known or both null. For each
  relation: `relationId`, signed distance to conflict entry (positive before,
  `0` at entry/occupancy, negative after) and `clearanceM` covering vehicle
  length to full exit plus envelope.
- Zero observation of a non-active actor is `STATIONARY` with null times, not
  eligible approaching traffic. Occupancy entry is `0`; unknown exit time is
  null (unknown release). `CLEARED` has both times null and no old exposure.
- Defaults: `minGapS = 2`, `horizonS = 10`. `AVAILABLE` means local prediction
  only, never driving permission. Incomplete coverage, unobservable actor,
  unknown route/distance or discontinuity produces `UNKNOWN`, masking all gaps;
  known pairs are still evaluated before applying the mask, independent of
  actor order.
- Dwell (legacy tick/60 Hz domain, real seconds under 120 Hz): continuous stop
  before entry (`distance > 0`, within 3 m default, speed `<= 0.01 m/s`) while
  exposed to a blocking conflict emits one `YIELD_OBSERVED` after `0.25 s`
  (first observation at `0`, 15 real intervals at 60 Hz). Cumulative drift of
  at most `0.01 m` per pair per tick resets the hold; one hold per vehicle; a
  change in the blocking conflict set resets dwell.
- `CROSSED_WITH_PRIORITY_EXPOSURE`: needs 2 consecutive ticks with the same
  incarnation/route, subject displacement compatible with max speed × tick
  duration plus `0.05 m` tolerance, and an overlapping priority occupancy
  interval within the configured gap. Clearance/route change → `UNKNOWN`.
  Interpolation may find entry even if already `CLEARED`, but never through a
  teleport, missing tick, unknown coverage or new actor.
- Evidence is physical context, not a legal verdict. Same-tick identical
  observation is idempotent; conflicting repeat or stale tick is rejected before
  history mutation. History is per vehicle/incarnation/epoch with no hold
  inheritance. `forgetVehicle` preserves the incarnation tombstone;
  `advanceWorldEpoch(next)` requires strictly increasing epoch and resets
  histories/tombstones; `dispose` is idempotent.
- Default caps: 128 live vehicles, 4096 identities per epoch, 128 traffic
  actors per observation, 4096 datums total per observation (≤ 128 per actor),
  canonical fingerprint ≤ 65536 code units; configurable maximum 512 actors and
  131072 fingerprint. No LRU reopening of incarnations.

### 7.7 V2 extended behaviour contexts

Status: Partial

Implemented in PBI 356 as pure CPU modules `src/sim/autonomy/v2-contexts.js`
and `src/sim/autonomy/v2-policy-keys.js` (tests `tests/v2-contexts.test.mjs`,
browser probe `tools/probe-v2-contexts.mjs`). The modules add extended
authoritative contexts and a shared V2 profile policy without changing base
driver physics, `src/main.js` normal driving/V1 behavior or any V1 module:

- **Extended context index** — `createV2ContextIndex({ map | serviceZones,
  sessionId?, worldEpoch? })` builds over the real semantic map, lane graph and
  service zones. `publish(frame)` accepts explicit tick-tagged SI frames with
  `sessionId`, `worldEpoch`, `tick`, `units: 'SI'`, optional `actors`,
  `pedestrians`, `hazards`, `crosswalks`, `routes`, `serviceStops` and explicit
  `completeness` flags. Every fact requires a matching tick; missing/stale/
  future ticks, wrong units, non-finite/out-of-range values, foreign actors,
  unknown zones/lanes/intersections, unsupported kinds/facts, duplicate IDs,
  identity/epoch conflicts and capacity overflows are rejected before mutation
  with closed `V2ContextError.code` values. Same-tick identical frames are
  idempotent; differing same-tick frames fail `TICK_CONFLICT`. No camera,
  renderer, visibility, wall-clock, timer, randomness or store fact
  participates. Bounds: 110 actors, 128 pedestrians, 96 hazards, 128
  crosswalk zones, 64 routes, 64 service-stop facts, 256 route path lanes,
  4 alternatives, 4096 expansions per search, 64 blocked lanes and bounded
  fingerprint. `getContext(actorId)` returns an immutable actor context
  (lane projection, facts, crosswalk distances, routing contexts bound to the
  actor, service-stop contexts over all real zones with bound facts, explicit
  completeness and reasons); `queryPedestrians`, `queryHazards`,
  `getRoutingContext`, `getServiceStopContexts` and `listServiceZones` are
  deterministic read helpers; `advanceWorldEpoch`, `setTick`, `dispose` and
  `stats()` are bounded and deterministic.
- **Real routing alternatives** — route requests bind an in-frame actor to real
  `originLaneId` and `destination` (`laneId` string/object or real service
  `zoneId`), optional blocked lanes, traffic seconds, signalized intersection
  IDs, U-turn and reverse-recovery candidate lanes. Deterministic K-shortest
  path search over the directed access-filtered lane graph (Yen-style spur
  search with loopless simple paths) produces up to 4 real lane alternatives
  with `distanceM`, `travelTimeSeconds`, `turnCount`, `signalCount` and
  `congestionDelaySeconds`.
- **Shared V2 profile policy** — `compileV2ContextProfile(profile, options)`
  validates profile version/profile identity, schema/catalog versions 1 or 2,
  SI units, optional checksum (via the existing profile checksum verifier),
  duplicate/unknown/unconsumed keys, finite in-range values against the real
  V1 M or PBI 355 V2 R catalog definitions and required keys. The 32 covered R
  keys are exactly the pedestrians/hazards (`pedestrian_yield_probability`,
  `pedestrian_clearance`, `emergency_brake_intensity`,
  `evasive_steer_willingness`, `crosswalk_approach_speed`,
  `horn_use_probability`, `hazard_reaction_delay`, `obstacle_clearance`),
  routing (`route_time_weight`, `route_distance_weight`, `route_turn_penalty`,
  `route_signal_penalty`, `route_congestion_penalty`, `reroute_patience`,
  `u_turn_willingness`, `reverse_recovery_duration`), extended signal/yield/
  STOP (`red_run_gap_acceptance`, `yellow_stop_probability`,
  `yellow_commit_time`, `green_launch_acceleration`,
  `priority_assertiveness`, `allway_stop_patience`, `rolling_stop_speed`,
  `blocked_intersection_entry_probability`) and service-stop
  (`pickup_approach_speed`, `pickup_curb_distance`, `pickup_stop_precision`,
  `pickup_dwell_time`, `dropoff_approach_speed`, `dropoff_curb_distance`,
  `occupied_acceleration_scale`, `occupied_lateral_accel_scale`) keys. The
  remaining 24 R keys are refused with `UNSUPPORTED_KEY`. Every R definition in
  `src/sim/parameters-v2.js` remains `RESERVED`/`implemented: false`/`estimable:
  false`/`learnable: false`/`evidence: null`, and the V2 capability registry is
  unchanged (24 V1 M keys only); no R estimator, evidence path or learning
  support is implied. `makeV2ContextProfile({ overrides })` is a test/probe
  helper that materializes explicit catalog defaults with a sealable checksum.
- **Shared policy semantics** — `createV2ContextPolicy({ sessionId?,
  worldEpoch?, maxStoredDecisions? })` evaluates
  `evaluatePedestrians`, `evaluateHazard`, `evaluateRouting`,
  `evaluateSignal`, `evaluateStop`, `evaluateYieldExtended`,
  `evaluateYieldPacket`, `evaluateAllWay`, `evaluateIntersectionEntry`,
  `evaluateServiceStop` and `evaluateSignalYieldStop(channel)`. `TAXI`,
  `CIVILIAN`, `PLAYER` and `GENERIC` actor descriptors receive identical rules
  and profile semantics (no hidden per-actor personalities/overrides); only
  `AUTO` authority is evaluated. Probabilistic keys are sampled deterministically
  per identified opportunity using the shared opportunity-sampling helpers.
  Optional maneuvers (evasive steer, horn, U-turn, reverse recovery,
  blocked-intersection entry) require explicit `ALLOWED` world permissions;
  unknown permission refuses closed (`WORLD_PERMISSION_UNKNOWN`), and unknown
  or missing projections/safety facts refuse closed.
- **Documented safety ceilings/floors** — pedestrian clearance floor
  `track + 0.5 m` (inside margin commands `0 m/s` emergency brake regardless of
  yield probability/evasive/horn permission); obstacle clearance/reaction
  delay (`ceil(hazard_reaction_delay * 120 - 1e-9)` ticks, inclusive boundary,
  pending before the delay); red-run gap acceptance `max(key, 3 s)` with
  unknown gap refusing crossing (`SIGNAL_RED_RUN_GAP_UNKNOWN`/`INSUFFICIENT`);
  priority assertiveness active only when `yield_time_gap >= 3 s` (otherwise
  inert); rolling stop speed capped at `2.5 m/s`; blocked intersection entry
  effective probability capped at `0.5` with absolute occupied-exit veto;
  reverse recovery minimum `2.5 s` = 300 ticks; pickup stop precision floor
  `0.05 m` with stop window inside the real zone bay; approach speed capped by
  stopping distance to the anchor; service departure requires confirmed stop,
  confirmed ride state, dwell (pickup uses `pickup_dwell_time`; no catalog
  dropoff dwell key exists) and speed `<= 0.3 m/s`; occupied acceleration/
  lateral scales capped by `desired_acceleration`/`comfort_deceleration`/
  `curve_lateral_accel` and explicit `actor.technical` class adhesion facts.
  `resolveV2SafetyCap(key, rawValue, facts)` (alias `evaluateV2SafetyCap`)
  exposes the same fail-closed floor/cap arithmetic.
- **Explanations and V1 compatibility** — every V2 decision/refusal returns a
  frozen `356-v2-context-decision-v1` record with closed reasons/refusals, a
  bounded applied-parameter list and an immutable `055-decision-explanation-v1`
  explanation built through `src/sim/autonomy/decision-explanation.js`.
  `decision-explanation.js` extends only its closed V2 reason/action
  vocabulary and influence gate: the 32 covered R keys are accepted with V2
  catalog validation, while unconsumed R keys (for example
  `speed_delta_arterial`) remain rejected with `UNIMPLEMENTED_KEY`; V1 outputs
  are byte-identical. With a V1 profile carrying no covered R key,
  `evaluateSignal`/`evaluateStop` delegate to the unchanged V1 signal/stop
  policies and return their exact results; `evaluateYieldPacket` delegates to
  the unchanged V1 yield policy. Policy read models are bounded (110 actors /
  550 actor+kind entries) and expose `read`/`view`/`reset`/`dispose`/`stats`
  with zero XP, profile, ledger or store writes.
- **Composition and limitations** — `src/main.js` constructs the pure index and
  policy only under `?test` as `sim.v2Contexts` over the shared real
  `serviceZones` for read-only probe diagnostics; the fixed frame loop, normal
  driving, V1 behavior, HUD, panels and keys are unchanged. Live frame-loop
  consumption, R-key estimators/evidence/learning/live profile persistence,
  the 24 unconsumed R keys and extended V2 challenges remain planned.

## 8. Explanation, Scheduling and Reporting

### 8.1 Decision explanation

Status: Partial

Implemented foundation in PBI 307 as pure CPU module
`src/sim/autonomy/decision-explanation.js` (`explainDecision`,
`explainDecisionWithCost`, `createDecisionExplainer`, covered by
`tests/autonomy-scenarios.test.mjs`). Live actor/frame-loop wiring and the HUD
debug view remain planned.

Implementation contract and documented bounds:

- `explainDecision(input)` is pure and returns a deeply frozen immutable object
  with schema version `055-decision-explanation-v1` and literal
  `retainedHistory: 0`. `explainDecisionWithCost(input)` additionally returns a
  frozen deterministic `cost` record (`workUnits`, `fields`, `reasons`,
  `targets`, `influences`, `bytes`). Invalid/unimplemented input throws
  `DecisionExplanationError` with a closed `.code` from
  `DECISION_EXPLANATION_CODES`.
- Limits: 110 actors/cache entries, 1..16 reasons, 1..32 targets, 0..32
  influences, IDs ≤ 256 UTF-16, profile version ≤ 128, target strings ≤ 1024,
  target arrays ≤ 16 scalars. Cost budget is `2048` deterministic work units
  per decision; payload ceiling is 32 KiB; cache memory ceiling is 4 MiB (110 ×
  32 KiB worst case stays within it). Cost is pure operation counting, never a
  wall-clock measurement, and capture work is bounded O(1) without scanning
  history; the explainer keeps a fixed 600-entry sample ring (≤ 10 KiB) and
  reports `lastWorkUnits`, `maxWorkUnits`, `p95WorkUnits`, `cacheBytes`,
  `withinCostBudget` and `withinMemory` in `stats()`.
- `createDecisionExplainer({ sessionId, worldEpoch })` provides `setActors`
  (≤ 110 dense `{ id, incarnation, authority? }` actors), `capture` (strictly
  advancing per-actor decision tick, AUTO authority only, rejects wrong
  scope/incarnation/authority and invalidates cached records on incarnation or
  authority change), `read` (nullable), `view` (explicit present/absent union
  with `reason: 'NO_DECISION'` and `explanation: null` when no decision exists
  yet, after invalidation, or during `MANUAL`/`LEARNING`), `reset` (strictly
  increasing world epoch, clears the cache) and idempotent `dispose`.
- The implemented-key registry gate reads the PBI 293 capability registry: the
  24 V1 M keys are marked `implemented: true` because real pure policy
  consumers exist (PBI 303–306, including `yield_time_gap` in PBI 306) and are
  accepted as consumed influences. Reserved R keys (including
  `speed_delta_arterial`) and unknown keys are rejected before any explanation
  is produced; null influence values are dropped only after that gate. PBI 356
  extends this builder with closed V2 context reason/action tokens and accepts
  only the 32 covered V2 extended-context R keys as influences after V2
  catalog validation; the remaining 24 R keys and unknown keys stay rejected
  and V1 explanation output is unchanged.

Design target:

`explainDecision(input)` is pure and returns a deeply frozen immutable object
with schema version `055-decision-explanation-v1`. Input:
`{ sessionId, worldEpoch, actor, decisionTick, behavior, reasons, action,
targets, influences }`.

- `behavior` is detached scalars:
  `{ state, reason, previousState, transitioned, sourceTick, profileVersionId }`.
- `reasons` is ordered, 1..16 unique entries; the last reason equals
  `behavior.reason`.
- `action` is the chosen policy action (`STOP`, `CHANGE`, `REQUEST_REROUTE`,
  and so on) or `null`. `targets` has 1..32 uniquely named `{ name, value }`
  entries that were actually used by the decision. `influences` has 0..32
  `{ key, value, implemented: true }` entries for consumed profile keys that the
  registry marks implemented; only such keys are allowed. Null influence values
  are dropped.
- The object holds no references to mutable inputs, FSM state or policy
  instances. `retainedHistory` is literal `0`.
- `createDecisionExplainer(scope)` provides a bounded per-actor current store:
  `setActors` (≤ 110 dense actors), `capture` (strictly advancing decision
  tick), `read` (nullable), `view` (explicit present/absent union, with
  `NO_DECISION` when none exists yet or during `MANUAL`/`LEARNING`), `reset`
  (epoch advance), `dispose` (idempotent) and stats.
- The implemented-key registry gate rejects unimplemented extension keys. An
  old gap (`speed_delta_arterial`, `yield_time_gap` not marked implemented)
  MUST be fixed by marking the key implemented only after its real consumer
  exists; never fake an influence.

### 8.2 Simulation scheduling and caches

Status: Planned

The legacy scheduler ran at a 10 Hz decision cadence and 60 Hz control/physics.
In the current base, physics and control remain on the fixed 120 Hz loop; the
proposed decision cadence is every 12 fixed ticks (10 Hz), and every contract
below that speaks in ticks MUST declare its tick domain.

- Periodic decisions are distributed over 6 entity-ID phases. Urgent
  identity-fenced invalidation runs at the next relevant tick and coalesces
  duplicate invalidations.
- Physics/control remain per fixed tick. Camera/selection changes NEVER remove
  actors or change population.
- Route queue: 16 jobs, 1 resident cooperative task, 4 slices per tick, at most
  16 expansions per slice, expiry 120 ticks (120 Hz equivalent 240 ticks if
  adopted). Priority: urgent before normal, then request tick, lexical actor ID,
  ticket.
- A duplicate same-key urgent request promotes priority without resetting age
  or ticket.
- Route cache: 64 entries, each path at most 256 lane IDs of at most 256 UTF-16
  characters (bounded payload arithmetic at most ~8 MiB).
- Decision cache: 6 ticks. Reset/dispose clears caches; a scheduler callback
  fault is terminal and must not leave half-applied batch state.
- Integration point in base: called from the fixed-step loop in `src/main.js`
  before `driver.step` for the player and alongside `race.update`; it must not
  read render interpolated state. `race.ai` remains the race director's rival
  logic unless explicitly migrated later; traffic sees opponents via the live
  traffic rules/actor contracts in [TRAFFIC.md](TRAFFIC.md).

## 9. Scenarios and Negative Tests

Status: Partial

Implemented foundation in PBI 307 as pure CPU module
`src/sim/autonomy/scenarios.js` (`runAutonomyScenarios`, covered by
`tests/autonomy-scenarios.test.mjs`): it runs browser-free over the real
PBI 300–306 controllers/policies and the PBI 307 explanation layer and emits a
deeply frozen `056-auto-scenarios-v1` report with `version`, `oracleRule`,
`scenarios`, `negativeCases`, `mutationProbes` and `summary`. Every check has
`{ name, expected, actual, pass, detail }` plus a `policy` tag. The current
suite covers 22 positive scenarios (including all scenarios listed below), 26
negative/fail-closed cases (including all listed cases plus invalid context,
blocked route, queue, deadlock and signal negatives) and 6 mutation probes;
each policy has at least one positive and one negative case, and
`summary.decisionCost` reports deterministic explanation work units, bounded
600-sample window and cache memory within documented limits. Live
rules-adapter scenarios remain in `tests/traffic-rules.test.mjs` (PBI 311);
live fleet actor scenarios in this report remain planned.

The acceptance suite MUST run browser-free over real controllers/fixtures and
emit report schema `056-auto-scenarios-v1` with fields `version`, `oracleRule`,
`scenarios`, `negativeCases`, `mutationProbes`, `summary`. Every check has
`{ name, expected, actual, pass, detail }`.

Positive scenarios (oracle is an independent reference implemented from the
published formulas/tables, never hard-coded transcripts):

- `cruise-urban-free-road` — posted urban limit plus `speed_delta_urban`, cap
  30 m/s.
- `cruise-residential-curve` — residential delta and
  `sqrt(curve_lateral_accel * radius)`.
- `cruise-intersection-approach` — `intersection_approach_speed`.
- `signal-red-green` — compliant stop and green release including start delay.
- `stop-rule-profiles` — `FULL` requires dwell proof; `ROLLING` reports
  `ROLL_THROUGH` without waiting.
- `route-junction-cautious` and `route-junction-risky` — risky profile with
  `red_stop_probability = 0` yields `CROSS_RED_BY_PROFILE`; route scenarios use
  a deterministic longitudinal plant fixture.
- `follow-leader` — desired gap, preferred speed and cruise min.
- `yield-conflict` — accept only when every gap meets the threshold.
- `lane-change` — all gates, committed continuity and cooldown.
- `blocked-recovery` — cause priority, escalation and release hold.
- `accelerate-native` — uses the real acceleration physics, not the fixture.

Probabilistic samples use the exact deterministic calls
`randomUnit(deriveOpportunitySeed(vehicleSeed, opportunityKey), 'red-compliance' | 'full-stop', 0)`.

Required negative cases (fail closed, no guessed facts):

- `wrong-context-actor` → `FOREIGN_CONTEXT`, cruise target `0`.
- `stale-context` → `STALE_CONTEXT`, target `0`.
- `foreign-behavior-tick` → `FOREIGN_OR_STALE_BEHAVIOR`, target `0`.
- `missing-leader` → `NO_LEADER`, no invented gap or control.
- `signal-unobservable` → `UNAVAILABLE`, no stop command.
- Missing policy facts → FSM `BLOCKED` with `MISSING_POLICY_FACTS`.
- `stop-leader-induced` → `LEADER_STOP_NOT_STOP_INTENT`; FSM stays `FOLLOW`
  with `FOLLOW_LEADER` unless a real own STOP fact exists.
- `lane-local-only` → `INCOMPLETE_LANE_COVERAGE`, no `VALIDATED` fact.
- `yield-local-only` → `UNAVAILABLE`, no yield fact.
- `blocked-missing-graph` → `MISSING_LANE_GRAPH`, no reroute/recovery.
- `profile-version-mismatch` → `PROFILE_VERSION_MISMATCH`, target `0`.

Mutation probes MUST show that plausible wrong implementations (for example
center-distance instead of geometry intersection, implicit GREEN, right-hand
rule inference, replaying a cached route across version changes) are rejected by
the suite.

## 10. Taxi and Mission Actor Integration

Status: Planned

- A taxi is an autonomy actor with `driverKind = 'TAXI'` and the same controls,
  profile/city-style, authority, context and route contracts as
  `driverKind = 'CIVIL'`. It differs by route access (TAXI lanes/service zones)
  and mission service behavior.
- `SERVICE` is selected only by an accepted pickup/dropoff service opportunity
  bound to the same actor/incarnation/route; service stops use explicit stop/
  yield/priority facts and never invent exceptions to traffic rules.
- Mission actors (taxi and service NPCs) share this stack through the same
  live-traffic actor adapter; they do not get a second route engine, physics
  model or authority seat.
- Fleet/taxi takeover and handoff are host-owned calls to the authority
  contract (§3): freeze exact route progress on takeover, reconcile on return,
  resume `AUTO` with the active city style without duplicating actors.
- Dispatcher policy, ETA, fares/revenue and mission scoring are outside this
  document. External vehicle observations (taxis/civilians not owned by the
  autonomy module) enter the same canonical context so they can be semantic
  leaders without being double-owned.
- See [TRAFFIC.md](TRAFFIC.md) for actor ownership, live rules, player
  observation and the civil/taxi fleet adapter.

## 11. Acceptance Checklist

Status: Planned

This is the definition of done for the target; the base checks (`npm run verify`,
`npm run docs:map`, `npm run test:smoke`) are implemented.

1. All pure modules import only declared modules, build no DOM/Three/timer
   dependencies, and are constructed by `src/main.js`.
2. Every contract above has deterministic unit tests, including tick-domain
   boundary tests and negative fail-closed cases.
3. `npm run verify` is clean; `npm run docs:map` is regenerated if module
   headers/imports change; `npm run test:smoke` passes with no console/shader
   errors.
4. `?test` exposes only the documented `window.sim` bridge; new debug views are
   read-only and do not alter decisions or population.
5. A planned feature is not moved from `Planned`/`Partial` until its tests pass
   against the real base integration, not only a fixture.

