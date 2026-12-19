# Traffic and Live Road Actors — Target Design

This document is the source of truth for traffic in the current SHUTO /
EDENFALL Three.js base. It describes two things separately and never confuses
them:

1. the **implemented instanced traffic** in `src/world/traffic.js`, and
2. the **desired live-traffic actor system** (taxis, civilians, player and
   racers) with intersections, signals, right-of-way, stop/yield rules and
   integration with the autonomy stack.

Autonomy components, profiles, formulas and policies are defined in
[AUTOPILOT.md](AUTOPILOT.md). Architecture rules are in
[ARCHITECTURE.md](ARCHITECTURE.md).

## Status Legend

- `Status: Implemented in base` — verified in the current source tree.
- `Status: Partial` — useful base machinery exists, but the target contract is
  incomplete or deliberately narrower than the final state.
- `Status: Planned` — target behavior; not implemented in the base. Paths
  written as `proposed: ...` are design targets, not existing files.

Normative words (`MUST`, `MUST NOT`, `SHOULD`) describe the target design. No
planned rule may be reported to the player or tests as live behavior before it
is implemented and passes the checks in §10.

## 1. Implemented Base Traffic

Status: Implemented in base

### 1.1 Module and rendering contract

Status: Implemented in base, extended by PBI 312.

`src/world/traffic.js` exports
`createLife(scene, options?) -> { traffic, rivals, update, root, clearGrid, setFleetActors, syncActorView, stats, adapter }`.

- `src/sim/traffic-presentation.js` (PBI 312, pure) maps authoritative live fleet
  actor snapshots to deterministic identity-derived design/paint assignments,
  the 15 × 112 instanced fleet pool draw plan (5 designs × 3 LOD levels),
  LOD thresholds (31/83 m; low presentation 18/48 m), padded view-cone and
  221 m culling, contact/lens FX ranges (163 m full; 90 m contact-only low) and
  the nearest-first compatibility view. It never simulates or mutates actors.
- `src/world/actor-traffic.js` (PBI 312) is the Three.js adapter: it consumes
  `sim.fleetActors.list()` snapshots, fills the existing 15 `InstancedMesh`
  batches (capacity 112 each) with wheel spin/brake light data and drives
  contact shadows/lens flares without owning simulation state.
- `src/world/traffic.js` retains the shared fleet pack material/atlas, the 15
  × 112 pool, the three race-owned rival meshes and an explicit opt-in legacy
  ambient lane fallback (`mode: 'ambient-fallback'` or standalone
  `createLife(scene)` with no actor source). `src/main.js` constructs
  `createLife(scene, { mode: 'actors' })` in world order and calls
  `life.setFleetActors(fleetActors)` before the first render. In actor mode the
  ambient lanes are never initialized or stepped (`life.stats().fallback.steps
  === 0`), so there is only one traffic simulation.
- Low quality (`params.quality === 3`, Performance) passes `{ lowQuality: true }`
  to `life.update`: only presentation changes (lower LOD thresholds,
  contact-only FX within 90 m, no lens flares). Authoritative actors, fleet
  counts and the derived compatibility view are identical.
- `traffic` is the live array of near-camera compatibility entries derived from
  authoritative actors (within 221 m, sorted by squared distance, fresh plain
  objects carrying authoritative `vehicleId`/`incarnation`/`driverKind`/
  `classId` plus legacy `x, z, yaw, speed, width, length, brake, ...` fields).
  It is the same source for rendering placement, HUD minimap, player contacts
  and race AI `traffic`; it is never a second simulation. Driver/race legacy
  `contact`/`yield` writes stay on compatibility entries and are not yet actor
  facts or health producers.
- Drawing culls beyond 221 m and outside the padded forward view cone, with LOD
  thresholds at 31 m and 83 m. Race rivals are separate single-car batches
  driven by the race domain, excluded from fleet counts and fleet traffic
  entries.
- The module owns contact shadows and lens flares; `clearGrid()` resets the
  legacy race-start hold latch. Ambient fallback keeps the old start-grid hold
  (`ambientWasRacing`); authoritative actor rendering does not hide actors with
  that legacy hold unless the adapter is explicitly constructed with
  `raceHolds: true` (visibility/camera never changes actor state).
- `update(dt, clock, camera, wet, racing, player, presentation)` renders the
  current authoritative snapshots (no simulation); `syncActorView(camera)`
  refreshes only the derived compatibility view at fixed 120 Hz ticks.
  `stats()` reports `{ version, source, adapter, rivals, fallback }` and
  `adapter.stats()` reports pool/draw/LOD/FX counters. Under `?test`,
  `sim.trafficAdapter`, `sim.life.stats()` and `sim.data().trafficSource/
  trafficDrawn/trafficPresentation` are read-only inspection handles.
- `src/main.js` builds `life` once in the world order
  (city → arcology → tidal → biome → streets → train → props → population →
  wyrm → traffic → race), exposes `life.traffic` through the `sim` API, passes
  `life.traffic` to `driver.step` and `race.update`, and uses
  `life.traffic` (or `life.traffic` + `race.ai` during a race) for road
  surface reflections.

### 1.2 Lane circuit and population (ambient fallback, opt-in)

Status: Implemented in base, opt-in fallback only since PBI 312.

The legacy ambient fallback runs on a closed circuit, not on the full 120 m
street grid. Authoritative live traffic uses `src/sim/fleet-actors.js` lanes:

- 11 lane offsets `j = -5..5` at `j * 120` m from the central axis, each in two
  directions (`east = false/true`).
- Geometry constants: `radius = 7.5`, `overrun = 24`,
  `length = 1200 + 2*overrun = 1248`, `half = length + PI*radius`,
  `circuit = 2*half`. Each lane has straight sections joined by semicircular
  U-turn ends.
- Population uses seeded RNG `rng(783916)`. Each lane gets
  `n = 44 - abs(j)*3` cars, with deterministic first offsets and deterministic
  special placements. Cars have model, paint, longitudinal station `s`, speed,
  goal speed, width/length, collision radius, contact/yield timers, brake
  light value, wheel phase and hold flag.
- Spawn fitting: eastbound cars crossing the circuit join region are shifted to
  a clear crossing window and their initial speed is limited to fit braking
  room, using `6.5 m/s²` and the crossing geometry.

### 1.3 Car-following and signals (ambient fallback, opt-in)

Status: Implemented in base ambient fallback only; authoritative actors use the
shared autonomy policy stack in `src/sim/fleet-actors.js`.

At each fallback `update` step, for each car with lead car:

- Lead spacing is center station distance minus half-lengths and `1.96` m.
- Base target is `goal * (1 - 0.091 * wet)`. Near the U-turn end
  (`s > length - 12`) target is capped at `5.8 m/s`.
- Leader constraint:
  `target = min(target, sqrt(max(0, lead.speed² + 6.7*spacing)), max(0, spacing*1.24))`.
- Player projection: a player car within `|dx| < 42` and `|dz| < 42` is projected
  onto the traffic car's axes using its oriented body and velocity. If it lies
  ahead within the lateral clearance
  `c.width*0.5 + 0.99*|cos(yawΔ)| + 2.2*|sin(yawΔ)| + 0.13`, the gap
  `max(0, ahead - c.length*0.5 - 2.27*|cos| - |sin| - 2.1)` limits target to
  `min(sqrt(pace² + 7.8*gap), pace + 1.3*gap)`.
- Traffic signal per lane/direction:
  `phase = (time + (east ? 12 : 0)) % 24`.
  Stop line ahead:
  `stopLine = 120 - 18.2 - (s + 120 - overrun) % 120`.
  Red rule: `phase >= 10 || (phase > 8.32 && stopLine / max(currentSpeed, 0.5) > (10 - phase))`.
  A stop applies when `red && s < length && stopLine >= -0.001` and the car is
  slow (`speed < 0.9`) or can stop (`stopLine + 0.51 > speed² / 13.8`), with
  target `min(sqrt(7 * max(0, stopLine)), max(0, stopLine * 2.5))`.
- `contact` and `yield` timers force target `0`; braking rate is `6.45 m/s²`
  (`17 m/s²` while in contact) and acceleration is `3.06 m/s²`. Each step
  advances by `dist = max(0, min(spacing + 0.08, stop ? stopLine : 100, dt*speed))`
  and clamps speed when the step would exceed available distance.
- Brake lights ramp up at `+9/s` when `speed < 0.42` or target is below current
  speed by more than `0.42`, and ramp down at `-6/s`.

### 1.4 Player, race and HUD coupling

- `life.traffic` is derived from authoritative fleet actors in the live
  composition. `life.syncActorView(camera)` refreshes it inside the fixed 120 Hz
  loop before `driver.step`/`race.update`; `life.update` refreshes it again for
  the render frame. There is no parallel lane simulator for those actors.
- Player contacts with traffic are resolved in `src/sim/driver.js`:
  traffic list entries with `active !== false` are tested inside a `±32 m`
  axis box, and collision response sets the compatibility entry's
  `contact = 1.8`. Because entries are fresh derived objects, legacy contact and
  yield timers do not write back into actor simulation yet (explicit physical
  fact producers remain follow-up work).
- During a race, `race.update` receives the same derived `life.traffic`; race
  rivals predict closing paths and may set legacy `yield`/`contact` fields on
  compatibility entries. Race rivals themselves are owned by `src/sim/race.js`,
  are not in `life.traffic`, and are not counted in fleet counts.
- The HUD minimap draws `ui.vehicles` (the same array as `life.traffic`) as
  small dots within `|dx| < 173` and `|dz| < 173`; race rivals are drawn
  separately. Since PBI 347 the live minimap and atlas also draw the read-only
  marker projection from `src/ui/taxi-hud.js` (`sim.taxiHud`): fleet `T`/`C`
  markers come only from authoritative actor snapshots and `P`/`S`/`D`
  passenger markers only from the real passenger frame zone anchors (the
  cached HUD projection refreshes at most at 10 Hz; `ui.vehicles` dots remain
  only as fallback when that projection is unavailable). Atlas marker clicks
  select only the camera target (`fleetActors.selectVehicle`) and active rides
  lock atlas fast travel with `ACTIVE_RIDE_LOCK`; no actor, ride or traffic
  state is written by the HUD/map.
- `?test` exposes `window.sim` with `sim.data().traffic`, `sim.data().trafficSource`,
  `sim.data().trafficDrawn`, `sim.data().trafficPresentation`,
  `sim.ui.vehicles`, `sim.life.stats()`, `sim.trafficAdapter.stats()` and other
  read-only debug data. This is the only sanctioned global bridge.

### 1.5 What the base does NOT do

Status: Partial

- The opt-in ambient fallback cars are still background lane agents, not
  canonical traffic actors: they have no incarnation identity, lane-graph
  projection, route planner, behavior FSM, priority rules, stop-line proof,
  explanation, or per-actor decision cadence. They are never shown concurrently
  with authoritative actors.
- The fallback signal logic is a single hard-coded 24 s circuit phase formula,
  not a map-authored signal program; it is not published through a road-context
  snapshot and cannot be inspected per movement. Live rules adapter composition
  in `src/main.js` remains planned (PBI 321).
- The 120 m street grid intersections are physical collision/geometry features,
  not semantic oriented intersections with movements and right-of-way rules.
- Race rivals use race-director-specific lane choice/cornering/junction
  avoidance in `src/sim/race.js`; they are not autonomy actors and do not share
  the fleet adapter or fleet counts.
- PBI 321 composes the live taxi service (demand, dispatch, ride FSM,
  pickup/dropoff, ETA, passengers/markers and selected-taxi takeover) in
  `src/sim/taxi-service.js` and PBI 347 adds the accessible fleet/rides panel,
  mode/ride/ETA HUD and atlas/minimap markers; full live-rules composition for
  every actor, company/economy live wiring and authored class/design calibration
  remain follow-up work.
- PBI 312 migrates the instanced pool to a render/physical presentation layer
  consuming canonical actor snapshots: actor identity/pose/route stays in
  `fleet-actors`, rendering never owns simulation state, and no second
  simulation of the same vehicle runs. Legacy `contact`/`yield` compatibility
  fields, full live-rules composition and authored class/design calibration
  remain follow-up work.
- **Destructible obstacle contract (PBI 353, Partial).** The pure deterministic
  `src/sim/destructible.js` runtime manages moved/blocking decor as real
  physical obstacles in a fixed 96-obstacle registry (<= 90 structural/building
  slots plus <= 6 live physical colliders; overflow fails closed with
  `STRUCTURAL_OBSTACLE_LIMIT` / `LIVE_COLLIDER_LIMIT` / `OBSTACLE_REGISTRY_FULL`).
  It publishes road-context-compatible frozen obstacle records
  `{ id, incarnation, pos: [x,y,z], radius }` through `obstacleFrame()` and
  the `queryObstacles({ centerM, radiusM, exclude? })` local query envelope
  (`status`/`reason`/`coverage`/`kinds`/`entities`/`completeness`), identical
  in shape to `road-context.js`. `INTACT` decor is not an obstacle; `MOVED`
  objects enter the registry as blocking physical colliders and remain there
  regardless of camera/render pose or quality; `BROKEN` (terminal per
  generation) removes the collider. Structural buildings, roads,
  intersections, STOP lines and signal heads are permanently protected and
  refused on impact/break/registration (`STRUCTURAL_NOT_DESTRUCTIBLE`).
  Decor snapshots/restore open a new generation and rebuild `MOVED` colliders
  (rejecting > 6 `MOVED` snapshots as inconsistent), while world/session reset
  clears live colliders within caps. `src/main.js` composes the real
  layout-derived runtime and exposes `sim.destructible.queryObstacles` /
  `sim.destructible.obstacleFrame` under `/?test`; feeding this obstacle frame
  into the live `fleet-actors`/road-context frame for every autonomous actor
  and automatic collision-trigger production remain planned (PBI 321/354).

## 2. Desired Actor Model

Status: Partial — PBI 310 implements the canonical live fleet actor record and
single-ownership model for taxis/civilians in `src/sim/fleet-actors.js`
(composed in `src/main.js` on the fixed tick). PBI 311 implements the pure live
rules adapter `src/sim/autonomy/live-rules.js` consumed through the fleet
`rules` port in tests; `src/main.js` live rules composition remains planned
(PBI 321). PBI 312 migrates rendering to the actor adapter
(`src/sim/traffic-presentation.js` + `src/world/actor-traffic.js`): the
existing 15 × 112 instanced pool, LODs, culling and FX consume authoritative
actor snapshots; `life.traffic` is a derived near-camera compatibility view,
and the legacy closed-circuit ambient traffic is only an explicit opt-in
fallback that never runs alongside authoritative actors. PBI 347's fleet/rides
panel and HUD/atlas markers are read-only projections over the same actor and
passenger read models and own no traffic simulation state.

### 2.1 Actor categories and single ownership

The target road population consists of canonical actors:

| Actor kind | Owner | Access | Notes |
|---|---|---|---|
| Player | base `driver.js` + authority seat | follows lane/route context | At most one `PLAYER` seat; `AUTO` uses autonomy stack |
| Taxi | taxi/fleet domain + civil traffic adapter | `TAXI` | Same city style/authority contract as civil; service zones |
| Civil | civil traffic adapter | `CIVIL` | Background/live traffic with full rules |
| Racer | race domain | race route | May later consume context/priority facts, but remains race-owned |
| External observation | another domain (taxi, player, civilian) | declared | Enters autonomy context as read-only observation; never duplicated as owned actor |

Every live vehicle has exactly one owner. An actor MUST NOT appear both as an
owned vehicle and as an external observation in the same context frame.
External entries share the canonical observation shape
`{ id, driverKind, pos, heading, speed, radius }` so a taxi ahead is a semantic
leader and a yield candidate; ownership stays with the calling domain.
PBI 356 adds a pure shared V2 extended-context policy
(`src/sim/autonomy/v2-contexts.js`) for pedestrians, hazards, advanced routing,
extended signal/yield/STOP and service stops over the real map/service zones:
`TAXI`, `CIVILIAN`, `PLAYER` and `GENERIC` descriptors receive the same profile
rules with no hidden per-actor overrides (only explicit actor pose/technical
facts and opportunity seeds differ). The module is pure and not wired into the
live frame loop; `src/main.js` exposes it only as the `?test` read-only
`sim.v2Contexts` handle for browser probes.

### 2.2 Identity and record

- Identity is `(vehicleId, incarnation)`. `vehicleId` is stable and lexical;
  `incarnation` is monotonically generation-scoped per world epoch. Removing or
  replacing a vehicle MUST NOT reuse an old incarnation; stale references fail
  closed.
- `driverKind`: `'TAXI' | 'CIVIL'` (player/racer have explicit category).
- Access class: `'TAXI' | 'CIVIL'`; route edges, lateral neighbors and service
  zones are access-filtered at both ends.
- Authority: `'AUTO' | 'MANUAL' | 'LEARNING'`; only `AUTO` actors receive
  autonomy decisions. Authority change freezes exact route progress and clears
  the current decision.
- Dynamics: position in metres, map heading (`+X` zero, positive to `+Z`), speed
  m/s, radius, mechanical class (sedan/compact) and lane projection from the
  real lane graph.
- Plan state: route path, destination, cost/cost version/graph version,
  applied profile version, committed lane-change latch and cooldown.
- Profile: exactly one published city style profile per actor snapshot; no
  fixed per-player, per-class or hidden personality. `resume` rereads the active
  city style version; `refreshStyle` is the only explicit propagation path.

### 2.3 Lifecycle boundaries

- Spawn creates an identity and a route origin through the planner; it never
  places an actor off-path to satisfy a spawn request.
- Entering `MANUAL`/`LEARNING` suspends planner/autonomy execution without
  duplicating the route or creating a second actor/seat.
- `reconcile` projects a driven pose onto the real lane graph at an accepted
  tick. If the actor stays on its route, progress is projected without backward
  motion. If it leaves the route, the planner computes a continuation to the
  same destination. Off-graph poses require the explicit recovery path; an exit
  out of graph returns the actor to its last reconciled on-graph pose and reports
  `EXIT_ACCEPTED` with a reason. This may reposition the car onto the lane and
  is not a teleport-free handoff.
- `forgetVehicle` removes live state but retains the incarnation tombstone;
  world epoch advance must be strictly increasing and resets histories.
- Base instanced render cars can become a presentation layer for canonical
  actor snapshots, preserving the fixed 15×112 pool and LOD rules. Rendering
  never owns simulation state.

## 3. Live Traffic Rules Adapter

Status: Partial — PBI 311 implements the pure CPU adapter
`src/sim/autonomy/live-rules.js` (`createLiveRules` / `createLiveRulesAdapter`,
`deriveLaneChangeRouteUpdate`, `liveRulesCostBudget`) with deterministic
coverage in `tests/traffic-rules.test.mjs`: one signal controller, one stop
producer, priority/yield/queue, lane-change route updates, blocked recovery,
player violations, deadlock/stagnation reporting and bounded cost. The adapter
is consumed through the fleet-actors `rules` port and is ready for live
composition; `src/main.js` frame-loop wiring remains planned (PBI 312/321).

The live rules adapter connects the autonomy contracts to live actors. There
is exactly one signal controller per map/intersection system and one
authoritative rules pass per tick.

### 3.1 Signals and published context

- `step(tick)` advances the signal controller once per authoritative tick.
  Each actor reads only its own movement via
  `getMovementSignal(intersectionId, movementId)`; no actor reads another
  movement's lamp or infers GREEN.
- Signals are published in the context frame with
  `completeness.signals = true` only when the full signal snapshot for the tick
  is present.
- The signal policy receives the authoritative own-movement observation, the
  authored stop line, and an opportunity key derived from `phaseStartedTick`.
- The common default city style profile uses `red_stop_probability = 1` (always
  stop on red). A lower profile value may deliberately emit
  `CROSS_RED_BY_PROFILE`; that is a recorded policy outcome, not a bug.
- Long authored cycles (33–59 phases per intersection) can create multi-minute
  queues. The adapter MUST NOT invent green extensions, shorten phases or force
  a release while the signal is red.
- Pure signal controller and road-context publication foundation implemented in
  PBI 305 (`src/sim/autonomy/signals.js`, `tests/signals-stops.test.mjs`). PBI
  311 composes it once per authoritative tick in
  `src/sim/autonomy/live-rules.js`, publishes `contextFrame()`/
  `getSignalPublication()` with `completeness.signals`, and exposes
  `getMovementSignal(intersectionId, movementId)` for own-movement reads;
  `src/main.js` live composition remains planned.

### 3.2 Stop rules producer

- The stop-rules producer is the single source of stop opportunity state. It
  exposes `getOpportunity(vehicleId)` returning the window
  `{ startedTick, stationaryDurationS, distanceToStopLineM, full, crossed }`.
  The stop policy MUST consume this and MUST NOT run a second dwell proof.
- `FULL_STOP` is emitted only after the dwell proof; `ROLL_THROUGH` is emitted
  for a profile that chooses not to wait; `STOP_LINE_CROSSED` is emitted once
  on the real crossing segment.
- A release latch per opportunity prevents micro-movement jitter from
  restarting full-stop proof or re-emitting events.
- Pure stop-rules producer implemented in PBI 305
  (`src/sim/autonomy/stop-rules.js`, `tests/signals-stops.test.mjs`). PBI 311
  observes live actors and the player through that producer each 120 Hz tick
  (`getStopOpportunity(vehicleId)`), passes the resulting window to the stop
  policy without any second dwell proof, and publishes `FULL_STOP`/
  `STOP_LINE_CROSSED` events once per opportunity.

### 3.3 Priority sidecar from the real map

Priority rules MUST be authored/built explicitly from the real map:

- Every geometrically incompatible movement pair has exactly one rule; never
  infer priority from street names, render order, lane array order, texture
  orientation or a universal right-hand rule.
- Signalized intersections use explicit `EQUAL` rules for conflicting pairs
  because the signal controller decides right-of-way.
- Non-signalized STOP intersections use the authored approach order: `+X`/`-X`
  axis before the crossing axis, then straight-before-turn where authored, then
  lexical movement ID. The order MUST be stored in the sidecar, not recomputed
  from scene-graph order.
- Any missing/duplicate/contradictory rule fails validation of the map/sidecar
  before live traffic starts.
- Pure map-derived conflict derivation, strict sidecar validation, explicit
  order queries and observation evaluation implemented in PBI 306
  (`src/sim/autonomy/priority-sidecar.js`, `tests/priority-yield.test.mjs`).
  PBI 311 requires a validated `priorityPolicy` whenever the map has geometric
  conflicts, rejects EQUAL rules without a signal program, and derives real
  conflict distances/clearances from map movement geometry; signalized
  intersections leave right-of-way to the signal controller.

### 3.4 Yield and queue behavior

- Yield evaluation receives complete local observations/datums for all
  same-conflict actors, an explicit stationary-subject launch prediction and
  constant-speed approaching predictions. A local-only query cannot authorize
  `ACCEPT`; incomplete coverage yields `UNKNOWN`.
- An all-way queue preserves real arrival order (`startedTick`). A vehicle
  behind the subject cannot starve the first arrival.
- An explicit `8 s` queue breaker may release a waiting actor only when no
  conflicting actor near entry is moving. It must not override a signal hold and
  must not invent conflicts.
- Pure yield accept/refuse policy, all-way queue arrival-order and 8 s breaker
  evaluation and deadlock/stagnation recovery reporting implemented in PBI 306
  (`src/sim/autonomy/yield-policy.js`, `tests/priority-yield.test.mjs`). PBI
  311 builds same-tick complete-registry yield packets from live frames
  (constant-speed approaching predictions plus an explicit 5 m/s
  stationary-subject launch prediction), fails closed to `LOCAL_QUERY`/
  `UNKNOWN` without a complete frame, applies the 8 s queue breaker and
  deadlock designation, and keeps signal holds protected.

### 3.5 Lane change and blocked recovery

- A validated lane change is executed through the real route planner: the
  target lane becomes the new origin while the destination is preserved;
  longitudinal progress is projected without moving backward. The latch and
  cooldown are caller-held, and re-validation must pass all lane-change gates.
- Blocked recovery is consulted only for an actor stopped without a leader and
  without an intersection approach; ordinary red/priority waiting is not a
  blocked episode.
- A `REQUEST_REROUTE` decision is forwarded in the `BLOCKED` command and
  executed by civil traffic through the real planner from the current lane.
  The rules adapter never performs a second physical placement.
- PBI 311 implements this channel: a validated lane change calls the real
  route planner (`deriveLaneChangeRouteUpdate`) with the target lane as the
  new origin and the preserved destination, projects longitude onto the target
  lane without backward motion and returns literal `teleportsVehicle: false`;
  blocked recovery is consulted every fixed 120 Hz tick only for stopped actors
  without a leader and without an intersection approach, and carries
  `teleportsVehicle: false` plus the planner reroute request.

### 3.6 Player observation and violations

The player is observed only through real facts:

- lane projection on the directed lane graph;
- own-movement signal line/state;
- stop-line geometry and stop-rule events, including `STOP_LINE_CROSSED`.

If the player crosses a red signal, emit one `LiveTrafficViolationEvent` with
`tick`, intersection/movement IDs, signal phase, stop-line ID, speed and
before/after distances. There is no event without a prior observed red signal
and stop line, and no event for crossing on green. Violations are diagnostic
events, not silently rewound physics.

PBI 311 implements this pure observation: the player is projected onto the
directed lane graph from supplied real pose/speed, reads only its own movement
lamp, and emits at most one `RED_SIGNAL_CROSSING` event per signal opportunity
(phase start tick) or one `STOP_SIGN_RUN` event per STOP-line opportunity from
real `STOP_LINE_CROSSED` events. The frozen event carries
`{ version: 1, type: 'LiveTrafficViolationEvent', eventId, tick, sessionId,
worldEpoch, vehicleId, incarnation, violation, reason, intersectionId,
movementId, signalId, signalState, phaseId, phaseStartedTick, stopLineId,
speedMps, distanceBeforeM, distanceAfterM, opportunityKey, opportunityId }`.
No camera, visibility, HUD, renderer or wall-clock fact participates; the
adapter never modifies physics or survives as a hidden global.

### 3.7 Timing, cost and deadlock handling

- Legacy rules cadence: signals/stop observations/violations every 60 Hz tick,
  decisions at 10 Hz per actor. Under the current 120 Hz base, the adapter MUST
  declare one tick domain: either keep a dedicated 60 Hz rules sub-tick (every
  two 120 Hz ticks) for signal/stop legacy contracts or convert all thresholds
  consistently to 120 Hz. Mixing domains is forbidden.
- **PBI 311 adopted tick domain: 120 Hz throughout.** Signals/stop
  observations, blocked recovery advancement and player violations run every
  fixed 120 Hz tick; signal durations use `ceil(durationS * 120 - 1e-9)`; stop
  dwell uses real seconds at 120 Hz; decisions use the 10 Hz cadence (12
  ticks); blocked-network hold is 45 s = 5400 ticks; queue breaker is 8 s =
  960 ticks; blocked recovery stagnation is 240 ticks (2 s). No 60 Hz
  sub-tick is mixed into the rules adapter.
- Cost reporting is separate from behavior: `report().cost` holds a bounded
  sample window of 600 samples. Legacy benchmark targets were p95 rules cost
  `0.89 ms/tick` for 40 actors and `1.28 ms/tick` for 56 actors, with
  `deadlockStalls: 0` across legacy 5/10-minute runs. These are performance
  targets, not correctness substitutes.
- **PBI 311 cost measurement:** because deterministic tests cannot use wall
  clock, `report().cost` counts deterministic per-tick work units in a bounded
  600-sample ring with `lastWorkUnits`, `meanWorkUnits`, `p95WorkUnits`,
  `maxWorkUnits`, `overBudgetSamples` and `withinBudget` against
  `liveRulesCostBudget(actorCount) = 400 + 80 * actors` (3600 for 40 actors,
  4880 for 56 actors). The legacy millisecond targets above remain reference
  benchmarks, not a correctness substitute; `tests/traffic-rules.test.mjs`
  covers 5/10-minute 40/56-actor simulations with `deadlockStalls: 0` and cost
  within the deterministic budget.
- A `STOP`, `YIELD` or `BLOCKED` hold with no leader that lasts stationary for
  `45 s` is treated as a blocked network condition: apply the explicit release
  path and increment `blocked.stalledRecoveries`. A signal hold is not released
  by this breaker.
- Pure 45 s blocked-network, 8 s deadlock-cycle breaker and signal-protection
  detection implemented in PBI 306 (`evaluateYieldStagnation` in
  `src/sim/autonomy/yield-policy.js`, `tests/priority-yield.test.mjs`); PBI 311
  applies the releases on the fixed tick, increments
  `report().blocked.stalledRecoveries` once per episode (plus `queueBreakers`,
  `deadlockCycles`, `deadlockStalls` and bounded release records with tick/actor
  identity), and never releases a signal hold.
- The host owns physical stop/recovery placement and takeover/resume. The
  adapter only returns decisions/facts and never mutates transforms.

## 4. Civil and Taxi Traffic Adapter

Status: Planned

`proposed: src/sim/autonomy/civil-traffic.js` provides the pure CPU fleet
adapter. It has no DOM, browser, physics-engine, wall-clock, timer or render
dependency.

Factory:

```js
createCivilTraffic({
  registry, map, graph, planner,
  style,            // OR styleSource: { activeStyle: () => profile }
  seed, spawnLanes, spawnOffsetsM,
  driverKinds, spawnLanesByKind, spawnOffsetsMByKind,
  contextRefresh,   // 'EVERY_TICK' (default) | 'DECISION_PERIOD'
})
```

API:

- `list()` returns snapshots ordered by `vehicleId`; `get(id)` returns one
  snapshot or null.
- `addVehicle(id, { avoid, clearanceM })` adds an actor. Optional `avoid` is a
  list of `{ x, z, radiusM }` (player, existing cars, decor). The origin is a
  real `CIVIL`/`TAXI` lane found through the planner, keeping the requested
  clearance from avoided geometry. If no lane is free, choose deterministically
  the origin with maximum clearance; never invent an off-path position.
- `step({ tick, dtSeconds, vehicles })` advances one physical step. Rules:
  `dtSeconds <= 1/60 s` (at 120 Hz, a 120 Hz implementation may take
  `dtSeconds <= 1/120` only if it explicitly declares the adapted tick contract),
  at most one call per tick on consecutive ticks, and at most one new lane per
  tick.
- `vehicles` optionally carries observations for taxis/civilians not owned by
  this adapter: `{ id, driverKind, pos, heading, speed, radius }`. They enter
  the same context, so a taxi ahead is a semantic leader. An actor MUST NOT
  appear in both owned list and external observations.
- `setAuthority(id, 'MANUAL' | 'LEARNING', tick)` suspends autonomy for that
  actor without duplicating route or actor state; `step` skips non-`AUTO`
  actors. Authority changes must name the last simulated tick.
- `reconcile(id, { positionM, headingRad, speedMps }, tick)` projects a
  driven pose onto the real lane graph. On-route pose projects progress; off
  route invokes the planner continuation to the same destination. An off-graph
  exit returns the actor to the last reconciled on-graph pose and reports
  `EXIT_ACCEPTED` with reason.
- `resume(id, tick)` returns the actor to `AUTO`, preserves its route and
  destination, and rereads/recompiles the currently active city style profile
  while keeping the published route unchanged.
- `refreshStyle()` is the only explicit style propagation; `report()` and
  `getStats()` expose counts/costs/blocked/authority state; `dispose()` is
  idempotent and clears actors, controller, context, planner and stats. Injected
  `registry` remains caller-owned.
- The adapter owns civil states/controller/context/planner when not injected.
  It must not expose physics bodies, meshes, materials, listeners, timers,
  camera or renderer references.

External handoff invariants:

- Takeover calls `setAuthority` and freezes exact route progress; it creates no
  second route, actor or authority seat.
- Reconcile and resume are the only handoff paths preserving `vehicleId`, class
  and destination. Re-projection requires a real lane; an off-graph exit is
  explicitly reported, not hidden.
- `setAuthority`/`resume` accepted only on the last simulated tick and on
  consecutive ticks; stale/future/foreign ticks fail closed.

### 4.1 Mixed taxi/civil fleets

- Default `driverKinds` is civil-only. Passing `driverKinds: ['TAXI', 'CIVILIAN']`
  (or the base-equivalent declared kinds) enables both, with optional
  `spawnLanesByKind` / `spawnOffsetsMByKind`.
- Taxis use the same contract, mechanical classes and per-step loop as
  civilians, with routes filtered by `TAXI` access. Snapshots publish the real
  `driverKind`, route access, mechanical class and authority; never mask a taxi
  as a civilian for rendering or HUD.
- The live fleet uses `contextRefresh: 'DECISION_PERIOD'` (legacy 10 Hz
  decisions, every 12 fixed 120 Hz ticks if the base decision cadence is
  adopted) while the physical controller runs every tick. Physical leader gap
  is recomputed every tick. `EVERY_TICK` is the default for simpler/test
  configurations.

### 4.2 Deterministic spawning and routing

- Civil origins come from the registry filtered by
  `driverKind === 'CIVILIAN'` in stable ID order. Explicit `spawnLanes` are
  optional unique `CIVIL` origins; if routing fails, fall back to deterministic
  search and report the failure rather than force a route.
- Seeds: scene seed `deriveScenarioSeed(config.seed, config.scenarioId)`;
  vehicle seed `deriveVehicleSeed(sceneSeed, vehicleId)`. Origin lane choice is
  deterministic over `CIVIL` lanes with no two vehicles sharing one origin;
  destination choice is deterministic.
- `spawnOffsetsM` are aligned and clamped to the route length.
- `planner.findRoute({ origin, destination, access: 'CIVIL' })` is the ONLY
  route source. Accept only `READY` with a non-null path of at most 256 lanes.
  The adapter must not implement a local router, lateral planner or invented
  reverse. Route plan, `costSeconds`, `costVersion` and `graphVersion` appear in
  the snapshot.
- Reaching the end of a route starts from the declared connection of the last
  lane through the planner. Failure is reported as `blocked`.

### 4.3 Style contract

- Exactly one of `style` (a published profile object) or
  `styleSource: { activeStyle: () => profile }` is supplied.
- The profile MUST have a `profileId` in the fleet config; a foreign profile is
  rejected. All consumed keys must exist in the real profile registry: 4 cruise
  keys, 4 longitudinal keys, 4 following keys, and the signal, stop, yield and
  lane-change policy keys from [AUTOPILOT.md](AUTOPILOT.md).
- Each snapshot retains the applied profile version. `resume` rereads the
  active city style version and recompiles the unchanged route with
  `appliedProfileVersion` updated. There is no hidden fixed style, per-player
  style or per-class personality.

### 4.4 Per-tick physical step

- Each tick builds context from all owned civils/taxis plus external
  observations sorted by ID. Each actor receives a compact projection: current
  lane ID, speed limit, road category, distance to lane end, curve/approach
  facts and same-lane leader.
- Following reduces the cruise target through the following policy. The
  longitudinal controller produces acceleration; the cinematic plant integrates
  it along the directed lane path and preserves a minimum physical gap by
  limiting advance to `leader.gapM - minimumGapM`.
- Snapshots report leader `{ id, type: 'TAXI' | 'CIVILIAN', gapM, speedMps }`.
- A lane change waits at the end of the current lane if the next lane already
  has a vehicle inside its first 6 m. It must not overlap or force a gap.
- The plant advances at most one lane per tick and only on consecutive accepted
  ticks. It keeps no decision history, queue or time loop beyond the current
  actor latch required by the contracts.
- Bounds: at most 40 owned actors per adapter; context frames at most 110
  vehicles (for example 40 civils + up to 30 external taxis in the v1 mix).

### 4.5 Limitations and non-goals

- No physics bodies or render binding inside the module; presentation consumes
  snapshots.
- No late signal, priority, STOP, yield or actuator logic embedded inside the
  civil module. Those are independent contracts consumed through the rules
  chain in §3.
- The adapter is not a dispatcher, race director, ETA/KPI engine or
  revenue/fare system.
- `report()` may include per-step cost and counters; behavior correctness is
  tested on deterministic fixtures, not inferred from frame rate.

## 5. Integration with the Base and Autonomy Stack

Status: Partial

Base integration points exist; the full actor/rules adapter is Planned.

### 5.1 Proposed module layout

Target modules: `live-rules.js` is implemented in PBI 311; the remaining paths
below are design targets, not existing files:

- `src/sim/autonomy/live-rules.js` (implemented pure adapter, PBI 311) — single
  signal controller, stop producer, priority/yield/lane-change/blocked routing,
  player observation and violation events; `src/main.js` composition remains
  planned (PBI 321).
- `src/sim/autonomy/v2-contexts.js` + `v2-policy-keys.js` (implemented pure
  modules, PBI 356) — extended V2 context index and shared policy for
  pedestrians, hazards, crosswalks, real lane alternatives/reroute/U-turn/
  reverse recovery, extended signal/yield/STOP caps and service stops; 32
  covered R keys consumed fail-closed, 24 unconsumed R keys still refused;
  V1 signal/stop/yield baseline delegation byte-identical; not wired into the
  live frame loop (only `?test` `sim.v2Contexts` probe handle in `src/main.js`);
  verified by `tests/v2-contexts.test.mjs` and `tools/probe-v2-contexts.mjs`.
- `proposed: src/sim/autonomy/civil-traffic.js` — civil/taxi fleet adapter,
  deterministic spawn/routing/style and cinematic lane plant.
- `proposed: src/sim/autonomy/traffic-registry.js` — canonical owned/external
  observation registry, identity/tombstones, world epoch reset.
- `src/sim/traffic-presentation.js` + `src/world/actor-traffic.js` (implemented,
  PBI 312) — pure conversion of authoritative actor snapshots into the existing
  15 × 112 instanced pools, LOD/culling/FX plan and derived compatibility view;
  Three.js adapter fills the shared `traffic.js` pool without simulation state.

Cross-domain handles (for example the single rules adapter or actor registry if
needed by `src/main.js`, `src/ui/hud.js` and `src/sim/race.js`) may live only in
`src/core/runtime.js`; prefer passing returned values as arguments. No module
may install `window.*`.

### 5.2 Composition and frame loop

In `src/main.js`, construction order stays as documented in
[ARCHITECTURE.md](ARCHITECTURE.md); traffic/race remain after streets/props/etc.
The target fixed-step order per 120 Hz tick is:

1. Input/authority state for the tick (mode changes validated before physics).
2. Live rules/scheduler tick: signals, stop observations, decisions due this
   tick (every 12 ticks for 10 Hz actors), route queue slices.
3. Player `driver.step(step, controlsOrAutoInputs, wet, allOpponents)`.
4. Civil/taxi `step` (or their declared 60 Hz sub-tick) and `race.update`.
5. State snapshot/canonical context for the next tick.

PBI 312 implements the current adaptation of this loop: `fleetActors.step(simTick)`
runs before player physics/race; `life.syncActorView(camera)` then derives the
near-camera compatibility view from the same authoritative snapshots;
`sync()` remains render-only: interpolate player/camera/layers, update the
instanced traffic pool/particles from canonical snapshots, then reflection,
lighting, optics and HUD. Rendering MUST NOT advance rules or change population.
Camera selection or photo mode never despawns/creates traffic actors.

### 5.3 Migration from current `traffic.js`

- Stage 1 (base, implemented): keep the instanced lane circuit and race rivals;
  build pure autonomy/policy modules and tests without wiring them to gameplay.
- Stage 2 (partially implemented by PBI 310/311/312): authoritative live
  actors exist for the 24 + 40 fleet on the procedural lane graph and drive the
  existing instanced visuals through the actor presentation adapter and derived
  compatibility view; the legacy ambient lane circuit is now opt-in only and
  never runs alongside actors. Live rules adapter composition in `src/main.js`
  and full authored map/rules data remain planned (PBI 321).
- Stage 3 (planned): player `AUTO` seat, taxi service/mission actors and race
  rival context read optional priority/signal facts. Race AI remains
  race-owned even when it consumes shared facts. (PBI 312 already keeps race
  rivals in separate batches/counts and out of fleet traffic entries.)
- At every stage, `npm run verify`, `npm run docs:map` (when modules change),
  and `npm run test:smoke` must pass; the `?test` overlay must boot without
  shader/console errors.

## 6. Debug, Inspection and HUD Expectations

Status: Partial

Base already exposes read-only inspection:

- HUD minimap (`src/ui/hud.js`) draws nearby `ui.vehicles` and race rivals.
- Atlas (`Tab`, `src/ui/atlas.js`) provides the north-up district/travel guide.
- Photo mode (`I`) and `?test` `window.sim` expose state/read-only data
  (`sim.data()`, `sim.ui`, `sim.layers`, `sim.scene`, etc.); PBI 312 adds
  `sim.data().trafficSource/trafficDrawn/trafficPresentation`,
  `sim.trafficAdapter.stats()` and `sim.life.stats()` (pool/draw/LOD/FX,
  rivals, and fallback-active/steps counters).
- No other debug globals are allowed.

Target expectations (Planned):

- A debug view MUST be able to select an actor by `(vehicleId, incarnation)` and
  display: authority, driverKind/access, profile version, route status/path,
  current lane/progress, leader ID/gap, behavior state/reason, signal
  movement/phase, stop opportunity/dwell, yield decision and blocked recovery
  state.
- The decision explanation view reads the immutable
  `055-decision-explanation-v1` object; it MUST NOT recompute behavior in the
  UI. If no decision exists (`NO_DECISION`) or authority is
  `MANUAL`/`LEARNING`, show that explicitly. The pure builder/cache is
  implemented in PBI 307 (`src/sim/autonomy/decision-explanation.js`); the live
  debug view remains planned.
- A rules inspection overlay may show per-tick signal snapshots, active stop
  opportunities, yield holds, queue order and violation events. All views are
  read-only and must not change seeds, population, decisions or route cache.
- Stats surfaces (`report()`, scheduler stats, context cache stats, spatial
  index stats, cost sample window) are inspectable but bounded.
- Violation events and `blocked.stalledRecoveries` MUST be visible in test
  diagnostics with tick and actor identity; no silent resets.

## 7. Verification and Acceptance

Status: Partial — PBI 311 implements and verifies the pure live rules adapter
checks (`npm test -- traffic-rules`, `tests/traffic-rules.test.mjs`); PBI 312
implements and verifies the actor rendering adapter checks
(`npm test -- traffic-adapter`, `tests/traffic-adapter.test.mjs`,
`tools/probe-traffic-adapter.mjs`); live rules composition in `src/main.js`
remains planned (PBI 321).

These are target checks; existing base checks remain `npm run verify`,
`npm run docs:map`, `npm run test:smoke`.

### 7.1 Automated checks

- Pure CPU fixtures run browser-free over the real controllers, planner,
  context, stop/signal/yield/lane-change/rules/actor modules. No test may rely
  on wall-clock timing, frame rate, DOM or Three.js.
- Signal/stop/yield/priority contracts carry boundary tests for inclusive
  thresholds, repeated same-tick idempotence, stale/future rejection, epoch
  reset, incarnation/reuse rejection and teleport/discontinuity fail-closed.
- Civil/taxi adapter tests cover: deterministic seed/origin/destination order,
  planner-only routing, route READY/nullability, standalone vs injected
  ownership, external observation leader recognition, taxi/civil mixed snapshot
  fields, context refresh cadence, style refresh/resume versioning, off-route
  reconcile and off-graph `EXIT_ACCEPTED`.
- Live rules tests cover the base fixed-step integration, separate cost
  reporting, 45 s blocked-network release accounting, 8 s queue breaker
  boundaries, no signal-hold release by breaker, lane-change origin/destination
  update, player red-crossing event with prior observation, and no event on
  green. PBI 311 implements these in `tests/traffic-rules.test.mjs` (pure
  fixture/fleet rules-port integration; `src/main.js` wiring remains planned).
- Legacy performance/fixture targets (adapted to the declared tick domain):
  40-actor p95 rules cost ≤ `0.89 ms/tick`, 56-actor stress p95 ≤
  `1.28 ms/tick`, `deadlockStalls = 0` over 5- and 10-minute simulated runs.
  PBI 311 verifies deterministic work-unit budgets in a bounded 600-sample
  window and zero deadlock stalls over 5/10-minute 40/56-actor runs without
  wall-clock timing.
- PBI 312 actor presentation checks (`tests/traffic-adapter.test.mjs`,
  `tools/probe-traffic-adapter.mjs`): deterministic design/paint mapping,
  15-batch/LOD/capacity mapping, padded view-cone/221 m culling, presentation-
  only low quality (identical actors/view, lower LOD/contact-only FX), legacy
  hold helper, real 24+40 actor single-source derived view, instanced batches
  matching the rendered fleet, zero ambient fallback steps in live composition,
  race rivals functional and excluded from fleet counts/traffic entries, and
  zero console/shader errors.
- Base regression: with the authoritative actor source, `src/world/traffic.js`
  boots, keeps off-camera actor simulation live in `fleet-actors` while the
  derived view is camera-culled for rendering/HUD, populates the minimap, keeps
  the explicit ambient fallback opt-in, and passes `npm run verify` and
  `npm run test:smoke`.
- PBI 353 destructible-obstacle checks (`tests/destructible.test.mjs`,
  `tools/probe-destructible.mjs`): moved decor enters the fixed 96-obstacle
  registry (<= 90 structural + <= 6 live colliders) and is returned by
  camera-independent `queryObstacles`/`obstacleFrame` in road-context obstacle
  shape; structural buildings/roads/intersections/STOP lines/signal heads are
  refused; BROKEN removes the collider; decor snapshot restore/rebuild and
  reset caps hold with zero XP/score/ledger writes. Publishing this obstacle
  frame into the live fleet-actors/road-context frame remains planned.

### 7.2 Definition of done for code changes

1. No planned feature is reported as live before its test passes against the
   real base integration. Status markers in `Docs/AUTOPILOT.md` and this file
   are updated truthfully.
2. `npm run verify` is clean; `npm run docs:map` is regenerated if imports,
   exports or module headers changed.
3. `npm run test:smoke` passes headless with no shader/console errors and the
   HUD/minimap/race/photo flows still work.
4. No new global, no second Three.js copy, no renderer/timer/DOM dependency in
   pure modules, and no duplicate simulation of one vehicle.

## 8. Base Adaptation Rules and Open Decisions

Status: Planned

The current base is 120 Hz with a procedural 120 m street grid, not an authored
semantic map. Implementers MUST make these adaptations explicit rather than
silently copying legacy numbers:

- **Tick domain:** legacy contracts assume 60 Hz physics/control, 60 Hz
  signal/stop timing, and 10 Hz decisions. In the base, keep legacy tick counts
  in a declared 60 Hz sub-domain (for example update rules every two 120 Hz
  ticks) OR convert all durations/thresholds consistently to 120 Hz (decisions
  every 12 ticks, 2 s = 240 ticks, 5 s = 600 ticks, `ceil(seconds*120)`).
  Never mix 60 Hz and 120 Hz tick counts in one rule. Whichever is chosen must
  be documented here and covered by boundary tests. **Resolved for the live
  rules adapter by PBI 311:** 120 Hz throughout as declared in §3.7 and
  covered by `tests/traffic-rules.test.mjs` boundary/dwell/breaker tests.
- **Authored map data:** speed limits/road categories, lane graph, service
  zones, stop lines, movement geometry, signal programs and priority sidecar
  must be supplied as validated data for the procedural grid (or an explicit
  map format adopted by the project). Until then, autonomy/actor modules run
  only on test fixtures, not on guessed geometry from `streets.js` textures or
  mesh positions. Base axes (`−Z` forward, `+X` right, right-positive yaw) and
  map axes (`+X` zero heading, positive to `+Z`) require boundary conversion.
- **Scene scope:** base has two player cars (Akari R index 0, Kai GT index 1),
  4 race routes and 3 race rivals. Target autonomy/traffic contracts must not
  assume additional player cars, and race rivals remain race-owned. Taxi
  mission fleets are a planned adapter over the actor model, not a second
  traffic system.
- **Profile keys:** only the core keys listed in [AUTOPILOT.md](AUTOPILOT.md)
  are target scope. Later catalog extension keys (for example
  `speed_delta_arterial`, `braking_jerk`, `throttle_release_delay`) are
  non-core until explicitly promoted with a real consumer and registry entry;
  they MUST NOT be silently accepted or reported as implemented influences.
- **Learning:** base has no trainer/worker/profile-learning pipeline. The
  authority contract preserves `LEARNING` segmentation/eligibility facts so a
  future host can attach learning, but no learning job is implemented or
  implied here.
