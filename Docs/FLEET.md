# FLEET — Target Fleet, Actors and Health Model

Status of this document: **target specification**. Every section and table row is
labelled with one of:

- `Status: Implemented in base` — exists in the current SHUTO / EDENFALL base and
  may be relied on.
- `Status: Partial` — a related base capability exists, but the target behavior is
  not implemented.
- `Status: Planned` — not implemented in the current base. Proposed module paths
  are marked `proposed:` and do not exist yet.

This document replaces the legacy fleet registry, live fleet composition, live
selection, health and scenario-reset notes. It defines what the fleet model should
become on top of the current Three.js base in
[ARCHITECTURE.md](ARCHITECTURE.md). Taxi service rules are in
[TAXI.md](TAXI.md); money, reviews and company evolution are in
[ECONOMY.md](ECONOMY.md).

> **Naming warning.** `src/world/fleet.js` in the base is the **fleet asset pack
> decoder** (`loadFleet()`), not a domain fleet registry. Fleet domain modules
> proposed here use distinct names under `src/sim/`.

---

## 1. What the base already has

`Status: Implemented in base`

- Three.js r160 UMD through `src/core/three.js`; vanilla ES modules, no bundler,
  no dependencies. `src/main.js` is the only composition root and
  `src/core/runtime.js` holds only `{ sim, city, skywellSources }`.
- Fixed **120 Hz** simulation step (`fixed = 1 / 120`), rendering interpolated
  from `previous` to `state` using `dtBank`; 120 m street grid, junctions at
  multiples of 120, drivable world about ±600 m (±635 m wall limit).
- `src/world/fleet.js`: decodes the immutable `fleet` pack into **5 body designs
  × 3 LODs**; `loadFleet()` returns `{ designs, geometry(model, lod) }` with
  shared vertex buffers. The pack is never edited by hand.
- `src/world/traffic.js` + `src/world/actor-traffic.js` +
  `src/sim/traffic-presentation.js` (PBI 312) — live instanced presentation and
  opt-in fallback:
  - 15 `InstancedMesh` batches (5 designs × 3 LODs), capacity **112** each, are
    reused as the rendering pool; the pure planner maps authoritative actor
    snapshots deterministically (taxis use lantern design 0, civilian
    compacts designs 1/3, sedans designs 2/4 — provisional authored mapping)
    into the pool with 31/83 m LOD thresholds, padded view-cone/221 m culling,
    and contact/lens FX (163 m full; 90 m contact-only low presentation);
  - `createLife(scene, options?)` returns `{ traffic, rivals, update, root,
    clearGrid, setFleetActors, syncActorView, stats, adapter }`; in the live
    composition `src/main.js` constructs it with `{ mode: 'actors' }` and calls
    `life.setFleetActors(fleetActors)` so `actor-traffic` renders
    `fleetActors.list()` snapshots without owning simulation state;
  - `life.traffic` is a **derived near-camera compatibility view**: fresh plain
    entries for authoritative actors within 221 m (sorted nearest-first) with
    stable `vehicleId`/`incarnation`/`driverKind`/`classId` plus legacy
    `x,z,yaw,speed,width,length,brake,...` fields; HUD minimap, player contacts,
    race AI and road reflections read this same view;
  - low quality (`params.quality === 3`) reduces presentation only (lower LODs,
    contact-only FX, no flares); actors, counts and derived view stay identical;
  - legacy closed-circuit ambient lane simulation (22 lanes `j = -5..5`,
    `n = 44 − |j| × 3`, circuit `radius 7.5`/`overrun 24`/`length 1248`) is
    retained only as an explicit opt-in fallback (`mode: 'ambient-fallback'` or
    standalone `createLife(scene)` with no actor source). It never runs while
    authoritative actors are attached (`life.stats().fallback.steps === 0`).
    It preserves the old start-grid `hold` (release >189 m) and `clearGrid()`
    latch; the actor adapter does not hide actors with that legacy hold unless
    constructed with `raceHolds: true`;
  - procedural `makeAtlas()` already contains a `みやこ TAXI` livery row (style 2)
    alongside plates/company identifiers; paint is applied via instance colour.
  - ambient fallback cars still have no stable domain IDs, `driverKind`,
    vehicle class, state, route destination or health/ownership.
- Race rivals (`src/sim/race.js`, `life.rivals`): three special AI entries in
  `race.ai` — `Sora RS`, `Tsubame GT`, `Seki-9` — driven by race logic on the
  sprint route; meshes shown only while the race is active, with a 56 m 3D-car
  detail threshold in `main.js`. They are **not** fleet vehicles.
- Two player cars (`src/sim/driver.js`): `createDriver(0)` = **Akari R**,
  `createDriver(1)` = **Kai GT**, pure 120 Hz bicycle-model physics. They are
  selected by `params.vehicle`; neither is a fleet registry entry.
- `src/world/population.js`: instanced procedural residents and service agents
  (crowd, couriers, foxes, long-exposure contacts). They are not vehicles,
  passengers, fleet actors or taxi markers.
- `src/ui/hud.js` draws a circular minimap from `life.traffic`-style nearby
  traffic and race rivals; `src/ui/atlas.js` draws six landmarks, race routes and
  fast travel only when `race.mode === 'free'`.
- PBI 347 UI layer (`Status: Implemented`): `src/ui/fleet-panel.js` mounts the
  single accessible Fleet/Rides dialog on the PBI 336 panel host (authoritative
  actor list, filters, stable `vehicleId` sorting, camera-only selection and
  host-port takeover/return-to-auto with real closed refusal codes);
  `src/ui/taxi-hud.js` projects the authoritative mode/control seat, active
  ride state/stage, pickup/drop-off zones, interval ETA or explicit unavailable
  reason, passenger phase/occupancy, taxi-service status and a marker layer
  with stable `T`/`C` fleet markers and real-anchor `P`/`S`/`D` passenger
  markers; `src/ui/hud.js` paints the HUD strip and minimap markers (10 Hz
  cached projection); `src/ui/atlas.js` draws the same markers, lets marker
  clicks change only the camera target and locks fast travel (`ACTIVE_RIDE`)
  while a real ride is active. Closed panels do zero reads/renders, no panel
  adds `window`/`document` listeners and no UI reads decide gameplay facts.
  Limitations: live takeover/release still runs through the taxi-service port,
  so civilian rows are listed and selectable but takeover is refused with the
  real `NOT_TAXI` code; durable fleet persistence and live learned-profile
  consumption remain planned.

- `src/sim/fleet-registry.js` (`Status: Implemented in base`, PBI 308): pure
  fleet registry contract. `createFleetRegistry` validates and freezes the
  configuration for 24 taxis + 40 civilians by default (20–30 / 20–40, hard cap
  70), stable semantic IDs, seeded deterministic `sedan`/`compact` classes,
  frozen per-vehicle state (`tick`, `controlMode`, `appliedProfileVersion`),
  profile-source binding, counts/report and idempotent `dispose()`. It is not
  yet wired into live actors, traffic rendering, health, dispatch or UI.
- `src/sim/fleet-health.js` (`Status: Implemented in base`, PBI 309): pure fleet
  health coordinator over injected registry/dispatcher/lifecycle/demand/ETA
  ports. It implements the closed `AVAILABLE`/`BLOCKED`/`DAMAGED`/`OFFLINE`
  states, six closed external facts with table release/terminal reasons,
  idempotent `factId` memory (1024) and bounded fact journal (256), per-taxi
  claim/ride release coordination, availability filtering (excludes
  blocked/damaged/offline/claimed/player-driven), the integrity `report()`
  oracle and idempotent scenario reset with stats/profiles policies. PBI 321
  composes it live through `src/sim/taxi-service.js` (explicit health facts,
  live block flags, dispatch/ride release coordination and scenario reset);
  physical damage/collision fact producers remain planned.
- `src/sim/ride-fsm.js` (`Status: Implemented in base`, PBI 316): pure ride
  lifecycle FSM over the dispatcher claim/release port (closed
  `TO_PICKUP -> PICKUP -> TO_DROPOFF -> DROPOFF -> COMPLETED` plus
  `FAILED`/`CANCELLED`, closed terminal reasons, stable ride/transition IDs,
  eventId replay/conflict idempotency, monotonic ticks, exact terminal claim
  release, verified active-only snapshot/restore and bounded limits). It
  satisfies the fleet-health lifecycle port (`tick`, `activeRides`, `closeRide`,
  `reset`) directly and is composed live by `src/sim/taxi-service.js` since
  PBI 321 (with the dispatcher, gates, ETA, health and fleet actors).
- `src/sim/pickup-dropoff.js` (`Status: Implemented in base`, PBI 317): pure
  physical pickup/dropoff gates over the ride FSM and service zones
  (boundary-inclusive XZ zone membership, neighbor/wrong-kind refusal,
  inclusive 0.3 m/s speed threshold, 360-interval 120 Hz stationary dwell proof
  with displacement tolerance and reset on leave/speed/movement/gap/stale tick,
  closed reasons/check order, one-shot events with stable IDs, exact claim
  release at dropoff, retained duplicate replay and bounded reset/dispose).
  PBI 321 composes it live for AUTO and MANUAL/LEARNING rides through one
  shared gate instance in `src/sim/taxi-service.js`.
- `src/sim/autonomy/taxi-autopilot.js` (`Status: Implemented in base` pure
  module, PBI 320): pure autonomous taxi route follower/controller for assigned
  rides (real planner/lane/TURN route following, 2.4 m/s² anchor approach with
  0.01 m stop tolerance and real 360-tick gate dwell, dropoff route resume,
  shared live-rules signals/STOP/priority/yield, blocked-route planner reroute/
  recovery reporting without teleport and ambient resume on terminal), verified
  by deterministic tests and `tools/probe-taxi-autopilot.mjs`. PBI 321 composes
  it live in `src/sim/taxi-service.js` for AUTO rides on the authoritative fleet
  actor pose; the race/demo `src/sim/autopilot.js` stays separate.
- `src/sim/modes.js` (`Status: Partial`, PBI 290): pure control authority
  and mode controller (six `AUTO`/`MANUAL`/`LEARNING` transitions, one `PLAYER`
  seat, selection/camera separation, vehicle-change release, same-tick segment
  records, remappable abstract actions and host input gates). `src/main.js`
  composes the controller on the fixed tick; PBI 321 wires fleet-taxi takeover/
  manual physics/return through the shared mode actions, and PBI 347 exposes
  the visible mode/control HUD (`src/ui/taxi-hud.js` + `src/ui/hud.js`) and the
  fleet/rides panel (`src/ui/fleet-panel.js`); full generalized class mechanics
  remain planned.
- `src/sim/fleet-actors.js` (`Status: Partial`, PBI 310): authoritative live
  fleet actors over the real registry, fleet health, mode/PLAYER-seat
  controller, common-tick profile activation controller, procedural 120 m lane
  graph/route planner and the shared autonomy policy stack (behavior FSM,
  cruise targets, following, longitudinal, lateral). `src/main.js` composes 24
  taxis + 40 civilians on the fixed 120 Hz tick and exposes the fleet handle
  under `?test`. PBI 311 implements the pure live rules adapter
  (`src/sim/autonomy/live-rules.js`) consumed through the optional `rules`
  port. PBI 312 implements the actor traffic rendering adapter
  (`src/sim/traffic-presentation.js` + `src/world/actor-traffic.js`) and wires
  it in `src/main.js` over the existing 15 × 112 instanced pool; `life.traffic`
  is now a derived compatibility view of the authoritative actors, and the
  legacy ambient lane circuit is opt-in fallback only. PBI 321 adds additive
  service-pose APIs (`applyServicePose`/`releaseServicePose`) and an
  `externalDriver` guard so live taxi autopilot/manual poses are not
  overwritten, and composes selected-taxi host takeover/return; PBI 347 adds
  the fleet/rides panel, HUD/map marker projection and fixed selected-row
  camera target list (`src/ui/fleet-panel.js`, `src/ui/taxi-hud.js`,
  `src/ui/atlas.js`, `tests/fleet-ui.test.mjs`, `tools/probe-fleet-ui.mjs`).
  Full live rules composition for all actors and live learned-profile
  consumption remain planned.

`Status: Operational in base; live learned-profile consumption remains planned` — the following target pieces remain planned:

- physical/world health fact producers (collision/damage/immobilization) and
  their wiring to live fleet actors (PBI 321 composes explicit health facts,
  live block flags, dispatch/ride release coordination and scenario reset
  through `src/sim/taxi-service.js`);
- `src/main.js` composition of the live traffic rules adapter
  (`src/sim/autonomy/live-rules.js`, PBI 311 pure module implemented: signals,
  STOP, priority/yield/queue, lane change via real planner, blocked recovery,
  player violations and bounded deadlock/cost reporting); live actors consume
  explicit `rules` port facts and default to NONE when no rules port is
  injected, and fleet tests exercise the adapter through that port; PBI 321
  composes taxi-autopilot rules and an explicit default priority sidecar per
  active taxi, while all-actor live rules composition remains planned;
- fleet persistence, save/restore, class-catalog mechanics and full fleet
  economy/purchase integration (live ride tariff/ledger settlement exists from
  PBI 321; PBI 347 implements the fleet/rides panel, mode/ride HUD and
  minimap/atlas markers with active-ride fast-travel locking).

No legacy implementation claim in the old notes applies to the base.
`npm run verify` enforces the new base architecture, so planned modules must
follow it.

---

## 2. Target architecture and ownership

`Status: Planned`

### 2.1 Rules

- Pure simulation modules export `createX(...)` factories, never singletons and
  never self-start on import. They receive explicit arguments and the
  authoritative integer tick from the caller.
- Pure modules must not import Three.js, DOM, `Date`, `performance.now`,
  timers, `requestAnimationFrame` or `Math.random`. Three.js is imported only
  from `src/core/three.js`, and only by world/render/UI adapters.
- `src/main.js` constructs every module in order, owns the fixed-step loop,
  input, camera, commands and the `sim` API. Cross-domain mutable state goes
  only into `src/core/runtime.js`, and a field is added there only when at least
  two domains need it (candidate: a compact read-only actor frame; passed
  explicitly where possible).
- The **authoritative tick** is the fixed 120 Hz simulation step. All tick
  constants in the old 60 Hz notes are converted to seconds: 1 s = **120 ticks**;
  a deemed "next tick" is `currentTick + 1`; stale/decreasing ticks are rejected.
- IDs are deterministic, semantic and stable across camera, selection,
  rendering, reload and population growth. Deletion never renumbers surviving
  identities.
- No per-frame mesh or material creation. Renderers are adapters over the
  existing instanced pools and shared `fleet` pack geometry.

### 2.2 Proposed modules

| Proposed path | Responsibility |
| --- | --- |
| `proposed: src/sim/vehicle-classes.js` | authored mechanical class catalog (`sedan`, `compact`): mass, dimensions, grip, acceleration/braking/top-speed envelopes and compatibility matrix |
| `src/sim/fleet-registry.js` | pure registry (implemented, PBI 308): configuration validation, stable IDs, seeded deterministic class assignment, per-vehicle state, profile reference, report |
| `src/sim/fleet-health.js` | pure health coordinator (implemented, PBI 309): closed facts/state, idempotent fact journal, claim/ride release coordination, scenario reset over injected ports |
| `src/sim/fleet-actors.js` (implemented, PBI 310) | authoritative live actors: pose, lane/route, control authority, spawn/remove, selection read model, takeover/release pose reconciliation |
| `src/world/actor-traffic.js` (implemented, PBI 312) + pure `src/sim/traffic-presentation.js` | render adapter mapping live actors to the existing 15 instanced batches, LODs, view-cone culling and contact/lens FX; does not own simulation state |
| `src/ui/fleet-panel.js` (implemented, PBI 347) | accessible read-only fleet/rides panel and filter contract; host owns selection/takeover/release commands |
| `src/world/taxi-markers.js` (implemented, PBI 319) + `src/ui/taxi-hud.js` (implemented, PBI 347) | world markers and passenger indicator (see [TAXI.md](TAXI.md)); read-only mode/ride/ETA HUD projection and map marker layer |
| `proposed: src/sim/lane-graph.js` | directed grid lane graph and route search needed by actor routes and taxi dispatch (see [TAXI.md](TAXI.md) §3.2) |

`src/sim/fleet-registry.js` (PBI 308), `src/sim/fleet-health.js` (PBI 309),
`src/sim/fleet-actors.js` (PBI 310), `src/sim/traffic-presentation.js` and
`src/world/actor-traffic.js` (PBI 312), `src/sim/taxi-service.js` (PBI 321),
`src/ui/fleet-panel.js` and `src/ui/taxi-hud.js` (PBI 347) are implemented;
the other proposed rows in this table remain planned. `src/world/traffic.js` is `Status: Implemented in
base`, hosts the shared instanced pool/rivals and now renders authoritative
actors through the adapter; its closed-circuit ambient lane simulation is
retained only as opt-in fallback. `src/world/fleet.js` remains the immutable
asset decoder throughout. Company purchase composition over this same registry
and actor system is implemented as a pure adapter in `src/sim/company-evolution.js`
(PBI 327: `createFleetRegistryEvolutionPort`, `createFleetActorsEvolutionPort`
and `createCompanyEvolutionComposition`); live `src/main.js` purchase wiring
remains planned.

### 2.3 Ownership table

| Owner | Owns | Must not |
| --- | --- | --- |
| `fleet-registry` | vehicle entries (ID, driverKind, class), per-vehicle state (`tick`, `controlMode`, `appliedProfileVersion`), counts/report | create meshes/bodies/routes, select/takeover, mutate health, publish profiles |
| `fleet-actors` | live actor pose/velocity, lane/route, authority mode, spawn/remove, selection target mirror, pose reconcile | own second physics bodies or render meshes, invent rides/claims, infer health from speed |
| `fleet-health` | health state per taxi, fact IDs/journal, coordination of claim/ride release, reset orchestration | create taxis/rides/routes, detect collisions or immobilization, persist a savefile, release claims on `dispose()` |
| `world` / `actor-traffic` | instanced draw batches, atlas, culling, contact/lens effects | change actor ID/state/authority, keep an actor alive only when visible |
| `src/main.js` / composition | construction order, input and proposed keys, player seat binding, race-mode gating, pause policy, command dispatch | let a panel command mutate actor state directly |
| `race` (`src/sim/race.js`) | sprint routes, race rivals, countdown/race/finish modes, race holds | register rivals as fleet taxis/civilians or dispatch them |
| taxi service / economy | ride requests, claims, ride FSM, pickup/dropoff, health facts source, fares/reviews/KPIs/company | read renderer/camera as simulation truth |

---

## 3. Fleet registry

`Status: Implemented in base` — `src/sim/fleet-registry.js` (PBI 308).

The registry is the single source of identity, class and per-vehicle simulation
state for taxis and civilians. It owns no physics, meshes, routes, listeners,
timers or UI state. World composition creates actors from registry entries. The
mechanical class catalog (`proposed: src/sim/vehicle-classes.js`) remains
planned; the registry defines only the documented class ids and the explicit
compatibility table, not class masses or calibration values.

### 3.1 Configuration and limits

Configuration is validated and frozen by `parseFleetConfiguration(value)`;
`createFleetRegistry` accepts unknown data and validates it, so JavaScript
callers cannot bypass validation.

| Field | Rule |
| --- | --- |
| `schemaVersion` / `units` | exactly `1` and `'SI'` |
| `sessionId`, `scenarioId`, `namespace` | non-empty strings; `namespace` participates in identity |
| `worldEpoch` | non-negative safe integer |
| `seed` | uint32 integer |
| `taxiCount` | integer in `[20, 30]`; default **24** |
| `civilianCount` | integer in `[20, 40]`; live default **32**, registry default count constant **40** |
| total population | hard cap **70** vehicles |
| `profile` | `{ profileId, versionId }`, both non-empty; common city profile |
| `classPlan` | optional explicit class per vehicle; lengths must equal requested counts |

- `addVehicle(driverKind, classId, { tick })` obeys the same per-kind caps:
  the 31st taxi is refused with `Fleet taxi capacity`, the 41st civilian with
  `Fleet civilian capacity`, and any add over 70 with the total-capacity refusal.
- Maximum taxi capacity required by company evolution is **30**; a purchase
  adds the 25th…30th taxi to this same registry (see [ECONOMY.md](ECONOMY.md)).
- `removeVehicle(vehicleId)` frees one entry and returns a boolean. A taxi with
  an active dispatch claim or ride must be closed/released explicitly before
  removal; a missing-claim error in the normal step is never silently ignored.
- `counts()` returns `{ vehicles, taxis, civilians }`.

### 3.2 Identity and deterministic classes

Identity uses the semantic namespace convention:

```text
vehicleId = createStableId('vehicle', namespace, [driverKind, slot])
slot      = 4-digit zero-padded semantic fleet position: 0001, 0002, ...
```

- `slot` is the semantic position in its kind's fleet, not an array index and
  not a renderer/selection slot. Reordering lists or cameras never changes it.
- `driverKind` is explicitly `'TAXI'` or `'CIVILIAN'`.
- IDs are unique, max **256 code units**, and exported through
  `fleetVehicleId(...)` so integrations and tests use one definition.
- `list()` is sorted by `vehicleId`; `report()` uses a fixed
  `driverKind × class` matrix, so ordering never depends on `Map` insertion,
  creation order, selection or camera.

Class catalog:

- The target has a versioned mechanical class catalog with classes **`sedan`**
  and **`compact`** (`proposed: src/sim/vehicle-classes.js`). Base does not have
  it: `driver.js` defines only Akari R and Kai GT. Exact class parameters must
  be authored/calibrated into the catalog rather than hard-coded in the registry.
- `FLEET_CLASS_COMPATIBILITY` is an explicit table for
  `TAXI`/`CIVILIAN` × `sedan`/`compact`. An unknown class, unknown driver kind or
  incompatible pair is rejected with a closed error.
- Random-derived assignment is per vehicle:

```text
scenarioSeed = deriveScenarioSeed(seed, scenarioId)
vehicleSeed  = deriveVehicleSeed(scenarioSeed, vehicleId)
classId      = classIds[randomUint32(vehicleSeed, 'fleet-class', 0) % classIds.length]
```

- Same configuration and seed produce the same classes. Adding a 25th…30th taxi
  or extra civilians does not reclassify existing vehicles; class assignment
  depends only on the vehicle's own ID and the seeded scenario, not population
  size.
- `classPlan` replaces derived assignment explicitly, with no hidden fallback
  source.

### 3.3 Registry API

```js
const registry = createFleetRegistry(configuration, { profileSource });
registry.context();   // { schemaVersion: 1, units: 'SI', sessionId, worldEpoch }
registry.list();      // FleetVehicle[] sorted by vehicleId
registry.get(vehicleId);
registry.state(vehicleId);
registry.addVehicle('TAXI', 'compact', { tick: 12 });
registry.updateState(vehicleId, { tick: 13, controlMode: 'LEARNING' });
registry.removeVehicle(vehicleId); // boolean
registry.counts();    // { vehicles, taxis, civilians }
registry.report();    // FleetPopulationReport
registry.dispose();
```

`updateState` validates fields, rejects an older tick for that vehicle, and
touches only the addressed entry. There is no global tick that rewrites the whole
fleet.

### 3.4 Per-vehicle state

`FleetVehicleState` contains only simulation fields:

| Field | Meaning |
| --- | --- |
| `tick` | tick of the last update for this vehicle; monotonic per vehicle |
| `controlMode` | `'AUTO' | 'MANUAL' | 'LEARNING'` |
| `appliedProfileVersion` | version of the common city profile applied to this vehicle |

- Each vehicle's state is its own frozen object; callers cannot mutate it.
- Camera, selection, visibility, mesh/LOD, colour, panel row and map marker are
  **not** part of registry state and must never change state or ordering.
- The registry does not enforce the "at most one `MANUAL`/`LEARNING` vehicle"
  rule; the authority/controller composition does (see §5.3). The registry only
  records the mode and the committed tick.
- An unknown field, non-finite/non-integer tick, stale tick or illegal mode is
  rejected without changing the entry.

### 3.5 Common city profile binding

`Status: Partial` — read/binding implemented in `src/sim/fleet-registry.js`
(PBI 308); pure common-tick activation controller/continuity/profile-source
primitives exist in `src/sim/profiles.js` (PBI 296) over an injected registry
port, while live profile activation on fleet actors and reset propagation
remain planned (PBI 321 composes live fleet actors/health/service poses, but
not learned profile activation from closed segments).

- Configuration binds the fleet to `profileId` of the common city profile.
- The version applied at vehicle creation is read from the injected
  `profileSource.activeProfile()`; without the port, configuration
  `profile.versionId` is used.
- A newly added vehicle receives the **active** version at that moment.
  Existing vehicles keep their referenced version until an explicit update or an
  atomic activation action (target composition event; base has no profile
  system/learning).
- The source must keep the same `profileId`; a foreign identity is refused with
  `City profile source identity mismatch`.
- The registry never publishes, activates, migrates or invents profile versions.
- `profiles: 'RESET'` during scenario reset returns every vehicle's
  `appliedProfileVersion` to the configured common version; `'PRESERVE'` keeps
  the reference. `controlMode` is never a profile and is untouched (§7).

### 3.6 Report and disposal

`report()` returns:
`version, seed, total, taxis, civilians, byDriverKind, byClass, matrix` where
`matrix` always has four rows (`TAXI`/`CIVILIAN` × `sedan`/`compact`), including
zero values. Shape is stable for UI, telemetry and deterministic tests.

`dispose()` is idempotent: it clears all entries and returns counters/report to
zero. After disposal, mutations are rejected and reads return empty/zero values.
The registry owns only entries and states; the caller/adapters own world bodies
and meshes. Registry limits are summarised in §8.

---

## 4. Live actors and composition

`Status: Partial` — `src/sim/fleet-actors.js` (PBI 310) implements the
authoritative live actor contract and `src/main.js` composes the 24-taxi +
40-civilian live population on the fixed tick; PBI 312 renders those actors
through the existing 15 × 112 instanced pool using
`src/sim/traffic-presentation.js` + `src/world/actor-traffic.js` and derives
`life.traffic` from the same snapshots. Full rules/UI wiring remains planned.
The pure module is covered by `tests/fleet-actors.test.mjs`; the browser probes
`tools/probe-fleet-actors.mjs` and `tools/probe-traffic-adapter.mjs` verify the
live composition and single-source rendering.

### 4.1 Actor model

`Status: Partial` — implemented in `src/sim/fleet-actors.js` (PBI 310):
`createFleetActors` keeps one authoritative record per registry vehicle with
`vehicleId`, `driverKind`, `classId`, `incarnation`, pose/yaw/speed, lane and
route reference, `controlMode`, `appliedProfileVersion`, explicit `blocked`
fact, explicit service/ride binding (opaque port for the future ride FSM) and
health from `fleet-health`; `list()`/`snapshot()` are frozen read models.

Every registry vehicle that participates in the live world has an authoritative
actor. An actor is the simulation record — not a mesh and not a render slot —
with at least:

- stable `vehicleId`, `driverKind`, `classId`;
- authoritative pose/velocity and route/lane reference (lane ID and anchor);
- `controlMode` and `appliedProfileVersion` synchronized with registry state at
  authoritative ticks;
- explicit `blocked` fact from its producer, never inferred from speed;
- route destination/service state supplied by the taxi composition when the
  actor is a taxi (the actor does not own a second ride model).

An actor keeps its ID, class, route and authority state while off-camera or
unrendered. Selection/camera only chooses what to look at; it never suspends,
teleports, hides from simulation or writes actor/registry state.

### 4.2 Live composition frame

`Status: Partial` — `fleetActors.frame()` publishes the compact frame below from
authoritative actor state, with `health` read from the fleet health coordinator
and `blocked` from the explicit producer fact.

The composition publishes one compact frame after the world step:

```js
{
  tick, // authoritative integer tick just completed
  vehicles: [{
    vehicleId, driverKind, classId, laneId,
    blocked,        // explicit fact from actor producer
    controlMode,    // AUTO | MANUAL | LEARNING
    health,         // health state from fleet-health, merged by composition
  }],
  playerVehicleId,  // the single PLAYER-seat fleet actor, or null
}
```

- `laneId` is the real actor position source for dispatch; the renderer pose is
  not read.
- `blocked` comes from an explicit producer (immobilization/traffic fact, race
  hold if represented as health fact, etc.), not from observed speed.
- `playerVehicleId` and any `controlMode !== 'AUTO'` exclude a taxi from **new**
  assignments; exact claim-keeping rules are in [TAXI.md](TAXI.md) §10.1.
- Health state is merged with the live frame with precedence
  `OFFLINE > DAMAGED > BLOCKED > AVAILABLE`; a claimed taxi that becomes
  unavailable is handled before dispatch.

### 4.3 Actor behavior requirements (target)

`Status: Partial` — PBI 310 composes the procedural 120 m lane graph, A* route
planner, behavior FSM, cruise targets, following policy, longitudinal
controller and lateral controller for every live actor at 120 Hz (decisions at
the 10 Hz 12-tick cadence, physical lane-center plant with leader-gap capping,
lateral steering/feasibility diagnostics). Live signals/STOP/priority/yield
facts arrive through the optional `rules` port; the default has no authored
signals/STOP lines and emits NONE facts. PBI 311 implements the pure live rules
adapter (`src/sim/autonomy/live-rules.js`) and tests it through the `rules`
port; PBI 312 renders the live actors through the existing instanced pool/LOD/
FX adapter and feeds the derived near-camera compatibility view to HUD,
player contacts, race AI and reflections. PBI 321 adds live taxi service/
autopilot rules and host takeover/return; full `src/main.js` rules composition
for all actors, class-catalog mechanics and learned-profile consumption remain
planned (PBI 347 adds the fleet/rides panel, mode/ride HUD and map markers); the
provisional class technical limits and the taxi/compact/sedan -> design 0/1,3/2,4
rendering map are not authored calibration, and the <8 ms p95 budget has not
been measured.

- **Taxis** plan on `TAXI`-accessible lanes; **civilians** plan on
  `CIVIL`-accessible lanes. Both use the same route chain: future grid lane
  graph and planner ([TAXI.md](TAXI.md) §3.2) → road context → policy →
  longitudinal/lateral control. Neither category gets a second hidden router.
- **Civilians** use the complete shared context and all target policies:
  signals/traffic lights, `STOP`, priority rules, yield, lane keeping/changing
  and recovery. Taxis and civilians consume the same common city profile and
  the same control mode model where applicable.
- A taxi ahead of another actor is a **semantic leader** with a minimum physical
  gap; actor ordering/following must use real positions/gaps, not camera order.
- All actors retain stable identity, class, route and state (including health)
  when not visible; camera culling affects rendering only.
- New actors receive the profile version active at that tick and their own
  deterministic ID/slot. `addVehicle` plus actor spawn for a purchased taxi is
  one atomic composition operation as far as observable failure is concerned
  (see [ECONOMY.md](ECONOMY.md)). **Implemented pure composition (PBI 327):**
  `createFleetRegistryEvolutionPort({ registry, actorPort })` adds the taxi to
  the same real registry (preserving the returned slot and respecting the
  30-taxi/70-vehicle caps), calls `actorPort.spawnActorForVehicle` for the real
  actor/lane route and rolls the registry entry/actor back on failure;
  `createFleetActorsEvolutionPort(fleetActors)` uses the live fleet actors'
  atomic `spawnActor`/`removeActor` composition. Accepted purchases create a
  real actor whose `laneId` and `route.path` start on a real lane; refusals leave
  registry, actors, cash and ledger unchanged with no orphan actor. Live
  `src/main.js` command/company-panel wiring remains planned.
- Spawn positions must be real lane points that do not overlap the player or
  another actor; purchasing a taxi must place a real actor, never a duplicate
  traffic car or a parked display slot.
- Actor simulation runs on every fixed 120 Hz step; no wall-clock timers or
  variable-step policy decisions. Decision sub-cadences (e.g. 10 Hz policy =
  every 12 ticks) are explicit caller counters owned by the relevant module.

Performance target from the legacy notes: 24–40 civilians under a **provisional
< 8 ms p95** subsystem budget. This is a calibration target, not a measured
result in the current base; it must be re-measured at 120 Hz in the target
build and is not an FPS/GPU certificate.

### 4.4 Live population sizes

`Status: Partial` — PBI 310 composes the `24 + 40` registry default in
`src/main.js`; all counts remain configurable within the registry limits.

| Scenario | Taxis | Civilians | Notes |
| --- | ---: | ---: | --- |
| Registry default | 24 | 40 | `DEFAULT_FLEET_COUNTS`; total 64 |
| Live test/authoring default | 24 | 32 | total 56; configurable within limits |
| Allowed configuration | 20–30 | 20–40 | total ≤ 70 |
| After company purchases | up to 30 | unchanged | purchases add taxis to same registry/actors |

The old live notes also had two separately rendered parked cars called
`taxi-01` and `civil-01` with presentation-only slots 9998/9999. In the target
model **presentation slots are not fleet identities**: if scenery cars are kept,
they are mesh-only and never appear as taxis/civilians in the registry, dispatch,
health or fleet list. Likewise, the base's two hero player cars are not registry
vehicles unless the player has explicitly taken over a fleet actor.

### 4.5 Authority, selection, takeover and release

`Status: Partial`; detail and acceptance rules in [TAXI.md](TAXI.md) §10.
Pure control authority, the single `PLAYER` seat, mode transitions and
selection/camera separation are implemented in `src/sim/modes.js` (PBI 290).
PBI 310 wires live fleet actors to that authority: `selectVehicle` changes only
the camera target mirror, `takeover` schedules a real MANUAL/LEARNING
transition on the next tick with one PLAYER seat (releasing any previous seat
in the same batch), `reconcile` adopts driven poses, and `returnToAuto` keeps or
replans the route to the same destination at the projected lane without
teleporting, refusing unprojectable poses explicitly. Service/ride bindings are
preserved opaquely across mode changes. PBI 321 wires host driving mode actions
(`E`/`U`/`Z` settings defaults) through `src/sim/taxi-service.js` and
`src/main.js` to live fleet-taxi takeover/manual physics/return (with one
`PLAYER` seat), and PBI 347 composes the fleet/rides panel, mode/ride HUD and
map markers; generalized class-catalog driver mechanics remain planned (the
live host uses a provisional compact->Kai/else->Akari hero driver mapping
seeded at the exact actor pose). The live taxi-service port refuses civilian
takeover/release with `NOT_TAXI`, so civilian rows are selectable (camera
target only) and display that real refusal.

- **Selection is camera-only.** Clicking a row, a map marker or pressing
  Enter/Space on a native row sets `selectedVehicleId`; it changes only the camera
  target. The vehicle stays in `AUTO`; authority does not move and no actor,
  registry or ride is written.
- **Explicit takeover.** A separate command (proposed key `E`, see §8) requests
  `MANUAL` on the selected vehicle; a learning intent (proposed key `U`) requests
  `LEARNING` only when a learning owner reports eligibility. The composition:
  1. reads the actor's authoritative pose/velocity at the current tick;
  2. freezes the actor at authority `MANUAL`/`LEARNING` at that tick without
     writing its pose;
  3. re-seats the single `PLAYER` authority onto that same pose — no teleport,
     no duplicate authority/body;
  4. if another fleet actor held the player seat, releases it to `AUTO` in the
     same tick (after normal reprojection/replan) so at most one `PLAYER` seat
     exists;
  5. preserves any ride claim/ride when `keepPlayerClaims: true` (target
     default); the player may drive the claimed taxi to pickup/dropoff and all
     pickup/dropoff rules are identical to `AUTO`.
- While the player drives an actor, the composition sends the driven pose back
  to the actor each tick (`reconcile`) **before** the world step so lane
  occupancy and other actors' leaders stay real; the actor is not snapped back
  to the frozen pose.
- **Return to `AUTO`** (proposed key `Z`): reconcile and project the driven pose
  onto the real lane graph. If the projected lane is still on the planned route,
  keep the route; if the car left the route, replan to the **same destination**
  and record the replan. A pose that cannot be projected is refused explicitly
  (with a recovery/blocked outcome), never force-teleported. Only then does the
  actor resume `AUTO`.
- **Single `PLAYER` seat.** There is at most one player-controlled vehicle in the
  world. With no fleet takeover, the base hero car (Akari R or Kai GT, selected
  by `params.vehicle`) is the player's vehicle and is outside the registry
  (`playerVehicleId = null` in the fleet frame). On takeover, the hero car is
  frozen/suspended at its preserved state; the fleet actor becomes the `PLAYER`
  seat and is listed/marked in the fleet panel. On release, the actor resumes
  `AUTO`, the fleet frame reports `playerVehicleId = null`, and the player
  authority returns to the preserved hero car state at the tick boundary. The
  two vehicles never carry player authority at the same tick. (Exact host UX for
  switching back remains an open integration decision; see §10.)
- Fleet takeover applies in the target's free-drive mode and is refused while a
  modal/photo/race state forbids control changes; refusal is explicit and leaves
  state unchanged. The base `race.mode` values are `free`, `countdown`,
  `racing`, `finish`, and photo studio is `studio.active`.
- **Player hero physics vs fleet classes.** Base `createDriver(0|1)` supports
  only the two hero cars. PBI 321 host takeover currently uses a provisional
  hero-driver mapping (`compact` -> index 1, other classes -> index 0) seeded
  from the actor's exact state in the single player authority (no second body,
  no pose jump; the first tick skips driver integration to preserve pose).
  Target actor-class mechanics from a class catalog remain planned.

### 4.6 Proposed keys and current bindings

`Status: Implemented (PBI 347)` — mode actions are bound via PBI 345 Settings;
the remaining keys are resolved by the host. `E`/`U`/`Z` are persisted and
remappable mode actions through `src/core/settings.js` and
`src/ui/settings-panel.js` and wired since PBI 321 to live fleet-taxi
takeover/manual/return in `src/main.js`: `E` takes manual control, `U` requests
learning and `Z` returns to auto; `LEAVE_LEARNING` starts unbound. PBI 347
host-wires `N` to the fleet/rides panel (`FLEET_PANEL_HOTKEY = 'KeyN'`) with
explicit precedence: a mode action remapped to `N` wins (preserving existing
settings remap tests and behavior), otherwise `N` opens the panel; the native
`Fleet/Rides` trigger and pause-menu row remain available. `K` is reserved for
the host-owned KPI/company panel since PBI 348 (`KPI_PANEL_HOTKEY = 'K'`) and
is not reused by the fleet panel. `F2` learning, `F4` missions, `O` settings,
`B` reset and the existing `commands` map remain untouched. `resolveFleetHostKey`
in `src/ui/fleet-panel.js` documents and tests the closed precedence
(`commands` > remapped mode action at `N` > fleet panel at `N` > none).

The host owns these bindings and all key listeners; panels never add
`window`/`document` listeners. Fleet panel key gating mirrors the KPI dialog:
ignored on repeat, IME composition, editable targets, hidden document, open
modals, studio, atlas, cinema or paused state. Accepted takeover/release closes
the panel so the command applies at the next tick; synchronous refusals keep the
panel open and display the real closed domain code.

---

## 5. Fleet health

`Status: Implemented in base` — `src/sim/fleet-health.js` (PBI 309, pure
contract over injected ports; live fact producers and composition wiring remain
planned).

`createFleetHealth({ dispatcher, lifecycle, demand, eta, registry })` links real
taxi identities to dispatch claims, rides, demand and ETA. It does not invent
damage, infer blocks from speed, repair bodies or create a parallel taxi
identity. Facts are explicit external inputs from the physical/world/composition
owner and are applied exactly. Implemented ports: registry `get/list/state/
updateState` (+ `configuration.profile.versionId`), dispatcher `claim/claims/
status/setTaxiStatus/release/reset`, lifecycle `tick/activeRides/closeRide/
reset`, and demand/ETA `reset`.

### 5.1 States and closed facts

| Health state | Meaning |
| --- | --- |
| `AVAILABLE` | may receive a request; an active claim appears separately as `ASSIGNED` in dispatch |
| `BLOCKED` | blocked in traffic or immobilized |
| `DAMAGED` | damaged |
| `OFFLINE` | withdrawn from service |

The fact vocabulary is closed. Each fact has exactly one consequence; facts are
external truth, last valid fact wins, and they do not form a hidden mini-FSM:

| Fact | Health state | Claim release without ride | Ride terminal reason with active ride |
| --- | --- | --- | --- |
| `TRAFFIC_BLOCK` | `BLOCKED` | `TAXI_BLOCKED` | `TAXI_BLOCKED` |
| `IMMOBILIZATION` | `BLOCKED` | `TAXI_BLOCKED` | `TAXI_BLOCKED` |
| `COLLISION_DAMAGE` | `DAMAGED` | `TAXI_DAMAGED` | `TAXI_DAMAGED` |
| `RECOVERY` | `AVAILABLE` | — | — |
| `SERVICE_WITHDRAWN` | `OFFLINE` | `TAXI_REMOVED` | `TAXI_REMOVED` |
| `SERVICE_RETURNED` | `AVAILABLE` | — | — |

- `IMMOBILIZATION` maps to `BLOCKED`, **not** `DAMAGED`, because dispatch already
  treats an immobilized vehicle as blocked. `COLLISION_DAMAGE` maps to
  `DAMAGED`.
- `RECOVERY`/`SERVICE_RETURNED` only restore availability; they never invent a
  claim, resurrect a ride or retarget a ride.
- A taxi with no recorded fact is `AVAILABLE`.
- Each application needs a semantic `factId` unique for the caller. Replaying
  the exact same `(taxiId, fact)` with the same `factId` returns the original
  entry with `duplicate: true`, performs no release and changes nothing.
  Reusing a `factId` for another taxi or fact throws
  `Fleet health fact id conflict`. Tick is monotonic; there is no wall clock.
- A `factId` evicted from the bounded idempotency memory is counted in
  `stats().droppedFactIds`; replaying it afterwards is no longer recognised as a
  duplicate.

### 5.2 Integration order

Health applies a fact over the real contracts in a verifiable order that cannot
hide an occupation:

1. Validate the real taxi (taxi in registry, not civilian), fact, `factId` and
   tick (non-decreasing).
2. If the taxi has a dispatch claim and an active ride, close the ride as
   `FAILED` with the table's terminal reason. The lifecycle releases exactly
   that claim through `dispatcher.release(taxiId, 'FAILED', tick)` (one real
   `RideRelease`).
3. If the taxi has a claim but no active ride, release the claim directly with
   `TAXI_BLOCKED` / `TAXI_DAMAGED` / `TAXI_REMOVED`.
4. If the taxi has no claim, publish the health state directly.
5. Only then record the health entry, fact and bounded journal.

Invariants:

- `BLOCKED`, `DAMAGED`, `OFFLINE` never appear in `availableTaxis()` and cannot
  be assigned.
- A claimed taxi (`ASSIGNED`) must be healthy `AVAILABLE`; a taxi with an active
  claim cannot be marked `AVAILABLE` over that claim through status APIs.
- `report().consistent` is the integrity oracle: every dispatch status matches
  the published health state, and every `ASSIGNED` taxi is healthy `AVAILABLE`.
- `availableTaxis()` excludes blocked/damaged/offline taxis and player-driven
  taxis as defined by the composition (`playerVehicleId` or
  `controlMode !== 'AUTO'`); see [TAXI.md](TAXI.md) §5.
- A taxi removed from the registry cannot keep an allocated ride: the caller
  must close/release explicitly before removal or report a composition error;
  the normal dispatch step fails loudly on a claim without a vehicle rather than
  silently dropping it. Explicit release allows a claim whose taxi was removed
  with `TAXI_REMOVED`/`FAILED`.
- Health never detects collisions/blocks/immobilization itself; the physical,
  traffic or world owners must publish explicit facts. Base has no collision
  event producer wired to health, so target integration must add explicit
  producers (e.g. contact/impact from driver/traffic state, explicit blocked
  timer) rather than inferring from speed or animation.

### 5.3 Ownership and disposal

Health owns only health marks per taxi, `factId` memory, bounded fact journal
and counters. Dispatcher, lifecycle, demand, ETA and registry are injected and
stay caller-owned. `dispose()` is idempotent, zeros owned structures/counters
and **does not release dispatch claims** (that would be a business release
without a reason). The scenario fixture composes the real contracts and disposes
them in reverse order once.

---

## 6. Relationship to base traffic, race rivals and migration path

### 6.1 Target relationship

| Base object | Current status | Target role |
| --- | --- | --- |
| `src/world/fleet.js` (`loadFleet`) | `Implemented in base` | unchanged immutable asset decoder; shared geometries for actor renderer |
| `src/world/traffic.js` lane cars (`lane.cars`) | `Implemented in base`, opt-in fallback only since PBI 312 | legacy closed-circuit simulation; never initialized/stepped while authoritative actors are attached (`fallback.steps === 0`) |
| `life.traffic` array | `Implemented` (PBI 312): derived near-camera compatibility view of authoritative actors ≤221 m, nearest-sorted; fed to `driver.step`, race AI, minimap and reflections | fresh plain compatibility entries from actor snapshots; never a registry or second simulation; legacy `contact`/`yield` fields do not write actor state yet |
| 15 instanced batches × 112, 5 designs × 3 LODs | `Implemented` (PBI 312 actor adapter): retained render pool for authoritative actors; LOD 31/83 m (low 18/48 m), padded cone culling, FX 163/90 m; culling affects drawing only; no per-frame meshes | pool/frame budget reused; low quality presentation-only; deterministic appearance mapping provisional (taxi design 0, compact 1/3, sedan 2/4) |
| `makeAtlas()` taxi livery row | `Implemented in base` | reused for taxi actors (lantern design 0); livery/design mapping to class is provisional authored calibration, not an asset edit |
| `race.ai` + `life.rivals` 3 rivals (`Sora RS`, `Tsubame GT`, `Seki-9`) | `Implemented in base` | stays race-owned in three separate one-car batches; excluded from registry, dispatch, rides, health, economy, fleet counts and fleet traffic entries; legacy ambient race start `hold`/`clearGrid` remains opt-in fallback only |
| `driver.js` Akari R / Kai GT | `Implemented in base` | player's garage/hero cars for free/race/photo; outside fleet registry; a fleet takeover temporarily rebinds the single player authority to a fleet actor (§4.5) |
| `population.js` crowd | `Implemented in base` | ambient instanced residents/service agents; not vehicles, passengers or fleet actors; no ride interaction |
| `src/core/runtime.js` | `Implemented in base`: `sim`, `city`, `skywellSources` | unchanged in base; target adds only a field genuinely needed by ≥2 domains (e.g. compact actor/economy read model), never global `window.*` |

### 6.2 Migration phases

`Status: Planned` — additive phases; each phase keeps `npm run verify` clean and
the first-frame boot rule intact.

1. **Pure contracts.** `fleet-registry` (PBI 308) and `fleet-health` (PBI 309)
   are implemented in base as pure factories with deterministic CPU tests;
   `vehicle-classes` remains planned. No traffic change; existing `createLife`
   and race behavior remain untouched. Asset decoder stays as is.
2. **Registry-backed actors in shadow/compatibility mode.** Create actors from
   the registry on the real grid lanes using the proposed lane graph; spawn
   positions/velocities should follow the existing lane parameterization for
   visual continuity. Until actor simulation is authoritative, compare against
   the current traffic state and keep the old closed-circuit cars only as a
   temporary fallback. Do not show duplicate cars as both fleet and ambient
   traffic.
3. **Authoritative actors and render adapter (implemented, PBI 312).**
   Actors are the source of truth for all taxis/civilians; `actor-traffic`
   (with pure `traffic-presentation`) draws them through the existing 15 × 112
   instanced batches and atlas with LOD/culling/FX preserved; `life.traffic` is
   rebuilt as a derived near-camera opponent/minimap/reflection view; the same
   actor view feeds `driver.step` opponents and race AI. Off-camera actors
   continue to simulate; selection/camera never mutates them. Low quality
   changes LOD/FX presentation only. Race rivals stay separate and excluded
   from fleet counts. PBI 321 composes taxi-autopilot live rules/context
   (signals, STOP, priority, yield, lane, recovery) via
   `src/sim/taxi-service.js`; full all-actor live rules/context composition
   remains planned.
4. **Service, authority and commerce integration (largely implemented, PBI
   321).** `src/sim/taxi-service.js` wires live health facts, demand/dispatch/
   lifecycle/ETA/gates/autopilot, selected-taxi takeover/release with one
   `PLAYER` seat, tariff/ledger settlement, recovery and scenario reset
   ([TAXI.md](TAXI.md)); purchase/upgrade commands from [ECONOMY.md](ECONOMY.md)
   and live company UI remain planned, while PBI 347 implements the fleet/rides
   panel, mode/ride HUD, minimap/atlas markers and active-ride fast-travel lock
   (`src/ui/fleet-panel.js`, `src/ui/taxi-hud.js`, `src/ui/atlas.js`).
5. **Retire duplicate traffic simulation (largely implemented, PBI 312).**
   The live composition no longer runs the closed-circuit car simulation; it is
   retained only as an explicit standalone opt-in fallback. Only one simulation
   loop advances actors; `life.traffic` is a derived compatibility view with no
   independent state; race rivals remain race-owned. Explicit race composition
   suspension (replacing the legacy start-grid hold) and cleanup/disposal of
   markers/listeners remain follow-up work; the probe verifies zero fallback
   steps in live actor mode.

---

## 7. Scenario reset

`Status: Partial` — pure reset orchestration exists in
`src/sim/fleet-health.js` `reset(...)` (PBI 309) and live composition since
PBI 321 runs through `src/sim/taxi-service.js` `resetScenario(...)`/Home reset
(demand/dispatcher/lifecycle/gates/ETA/health/passengers/autopilot cleanup, no
invented revenue, idempotent same tick). Menu/UI reset flows beyond Home remain
planned.

`reset({ tick, stats, profiles })` is the only operation that rewinds the fleet
scenario. Policies are explicit and do not leak across domains:

- `stats: 'RESET'` (default) zeroes cumulative counters;
  `'PRESERVE'` keeps them.
- `profiles: 'RESET'` (default) returns each vehicle's
  `appliedProfileVersion` to the configured common version; `'PRESERVE'` keeps
  the applied reference. `controlMode` is not a profile and stays untouched.
- Health is **always** returned to `AVAILABLE`; it is not a cumulative counter.

Order (validated before any mutation):

1. Validate tick against health, lifecycle and every vehicle's own state tick.
2. Close every active ride through the lifecycle with `SCENARIO_RESET`. A ride
   whose claim has already vanished is reported in `discardedRides` with
   `CLAIM_MISSING`, never hidden.
3. Release remaining claims that have no ride with `FAILED`.
4. Reset lifecycle, dispatcher, demand and ETA: clear retained rides and event
   memory, already-dispatched requests, queue, schedule cursor and ETA
   estimates/progress; keep tick monotonic; rebase planner signatures.
5. Reset profile references per policy (§3.5).
6. Clear health markers, fact journal and, per policy, counters.

The result reports exact `closedRides`, `discardedRides`,
`releasedAssignments`, `clearedHealth` and `resetProfiles`. A second reset at
the same tick creates no closed rides, releases, claims or health clears
(`closedRides = releasedAssignments = clearedHealth = 0`) and yields the same
structural state. Tick remains monotonic; reset never invents a new clock.

After reset the next scenario may reuse exactly the same semantic IDs for
requests, assignments and rides, with no stale ETA/route cache and no duplicate
assignments. A taxi removed from the registry cannot keep an allocated ride.
Economics boundary: rides closed by reset with `SCENARIO_RESET` are **not**
settled into revenue/reviews/company costs; already settled history is
untouched (see [ECONOMY.md](ECONOMY.md)). A health reset is not a repair model
and does not teleport or erase physical damage history owned elsewhere.

---

## 8. Selection UI, panels, limits and acceptance

### 8.1 Fleet list, filters and selection

`Status: Implemented (PBI 347)` — `src/ui/fleet-panel.js` (`createFleetUiService`,
`projectFleetPanel`, `createFleetPanel`, `resolveFleetHostKey`), composed in
`src/main.js` on the PBI 336 panel host over the real `fleetActors.list()`,
`taxiService.readModel()`/`claimForTaxi()`/`stats()` and `passengers.frame()`
read models. `src/ui/taxi-hud.js` supplies the shared ETA normalization/marker
projection; `src/ui/hud.js` paints the mode/ride HUD strip and minimap markers;
`src/ui/atlas.js` draws the same real markers and refuses fast travel while a
ride is active (`ACTIVE_RIDE_LOCK`). Deterministic tests live in
`tests/fleet-ui.test.mjs` and the browser probe is `tools/probe-fleet-ui.mjs`.
Limitations: the live takeover/release port is taxi-service-only, so civilian
rows remain selectable (camera target) but takeover is refused with the real
`NOT_TAXI` code; the panel is modal via the host pause policy; durable fleet
persistence and learned-profile consumption remain planned.

- Lists **all** registered taxis and civilians (default 24 + 32 = 56 in the live
  scenario; up to 70 capacity, including purchased taxis), sorted stably by
  `vehicleId`. Stable fields shown: ID, kind, class, control mode
  (`AUTO`/`MANUAL`/`LEARNING`), ride stage (if any), pickup, destination,
  estimated ETA, speed, applied profile, health/block reason, camera-selected
  and `PLAYER`-seat markers.
- The panel is a **read-only projection** updated at ≤10 Hz (every 12 ticks)
  only while open. It never owns a ledger, store, simulation or route.
- Filters — **All**, **Available**, **In ride/assigned**, **Blocked** — are
  applied before sorting. Implemented semantics: `AVAILABLE` keeps actors with
  no active ride/claim, no blocked fact and (for taxis) health `AVAILABLE`
  (civilians have no tracked health state); `IN_RIDE` keeps actors with an
  active ride or dispatcher claim; `BLOCKED` keeps actors with an explicit
  blocked fact or taxi health `BLOCKED`/`DAMAGED`/`OFFLINE`. The row of the
  camera target and the row of the `PLAYER` seat stay visible in every filter,
  marked **kept by filter**, never duplicated (dedupe by `vehicleId` first and
  cap at 110 rows; registry cap 70). Sorting order remains stable.
- Rows expose stable `vehicleId`/slot/incarnation, driver kind/class, control
  mode, ride state/stage/phase, pickup/drop-off zones, ETA interval or explicit
  unavailable reason (`ETA_MISSING`, `ETA_INVALID`, or the closed ETA/service
  reason such as `SERVICE_BLOCKED`; `ARRIVED` renders `At passenger`/`At
  destination`), applied profile version (or `unavailable
  (PROFILE_VERSION_MISSING)`), health/block reason, speed/position and a full
  accessible description. Missing taxi/passenger owners render explicit
  unavailable reasons instead of zero/invented values.
- A row click, map marker click, or Enter/Space on the native button changes
  **only** the camera target (`selectedVehicleId`) through the fleet selection
  port. It does not write any vehicle, move authority, change `controlMode` or
  open/close rides.
- Explicit takeover (`E`), learning intent (`U`) and release (`Z`) are separate
  host commands (plus native row action buttons) with synchronous validation;
  accepted actions close the panel so simulation resumes and the command
  applies at the next tick; a synchronous refusal keeps the panel open and
  shows the real closed domain reason (e.g. `UNKNOWN_VEHICLE`, `UNKNOWN_TAXI`,
  `NOT_TAXI`, `NOT_PLAYER_DRIVEN`, `HOST_BUSY`).
- Markers on atlas/minimap use stable `vehicleId` plus `T` (taxi) / `C`
  (civilian) role and selected/PLAYER-seat/active-ride state; geometry comes
  from real actor position, never from a screen-space guess. Real passenger
  `P`/`S`/`D` markers use only zone-anchor positions from the passenger read
  model; missing anchors are reported as omissions.

### 8.2 Accessibility, pause and cost limits

| Limit | Value |
| --- | ---: |
| Vehicles/rows/markers per frame | 110 (registry cap 70, headroom for extensions) |
| Panel refresh while open | 10 Hz = every 12 ticks at 120 Hz |
| Closed panel reads/renders | none; `refresh()` returns `SKIPPED_CLOSED` |
| Global listeners owned by panel | 0 |
| `PLAYER` seats simultaneously | 1 |

- Native buttons/options (`role="option"`) with `aria-selected`,
  `aria-pressed` and a full accessible description: label, kind, class, status,
  mode, position, camera target, `PLAYER` seat and keep-by-filter rule.
- One `role="dialog"` while open; focus enters the filter/panel, Tab/Shift+Tab
  stay trapped, Escape closes and restores focus; panel itself adds no
  `window`/`document` listeners. Driving keys are not captured by the panel;
  while a native button has focus the host input rules block them as for any
  focused surface and return focus to the canvas on close.
- Pause is owned by the host composition: opening the panel in normal driving
  suspends simulation with the host's panel/pause cause; closing/releasing
  resumes exactly the prior mode. If a future observation (`AUTO`) host mode
  explicitly allows live panels, it may keep observing; base has no such
  observation mode, so the default is modal pause. Accepted takeover/release
  closes the panel and applies at the next tick; the command never writes state
  from the panel directly.
- Fast travel through the atlas is available only in free drive. While any ride
  is active, target atlas fast travel is locked (`FAST TRAVEL LOCKED`, stats
  `lockReason: 'ACTIVE_RIDE'`, refused travel records
  `ACTIVE_RIDE_LOCK`) rather than silently teleporting a taxi, passenger or
  claim; an explicit cancel/abandon would have to follow the ride FSM and is
  not done by the map. Marker clicks remain camera-selection only while
  locked.
- Implemented panel host wiring: the trigger bar has a native `Fleet/Rides`
  button; `N` is the host hotkey only while no mode action is bound to `N`
  (remapped mode actions win); `K` stays KPIs; pause menu lists `FLEET / RIDES`
  (`N`). The panel host owns focus entry/trap/Escape/restore and pauses the
  simulation for the modal; closed panel refresh returns `SKIPPED_CLOSED` with
  zero reads/renders, and open refresh is throttled by the host to 12 fixed
  ticks (10 Hz at 120 Hz).

### 8.3 Reset/health limits (preserved)

| Limit | Value |
| --- | ---: |
| Tracked taxis/health entries | 30 |
| Fact journal entries | 256 |
| Retained `factId`s | 1024 |
| `factId` code units | 200 |
| Taxi ID code units | 256 |
| Fixture taxis / civilians | 20–30 / 20–40 |
| Fixture default windows × requests | 4 × 8 = 32 |
| Registry vehicles (taxi/civilian) | max 70 total; 20–30 taxis, 20–40 civilians |

### 8.4 Acceptance behavior

Deterministic CPU tests must run without DOM, Three.js, renderer or wall clock
(pure modules supplied fixed ticks and scene-free inputs; `createRace(null)`
already establishes this testing style):

1. **Registry:** 20/24/30 taxis, civilian bounds, total cap; unique stable
   semantic IDs; same seed/config reproduces fleet; adding 25th–30th taxi does
   not reclassify earlier vehicles; `classPlan` override; unknown class or
   incompatible kind/class rejected; stable `list()`/`report()` order and
   four-row matrix; per-vehicle state frozen, monotonic, single-entry update,
   no presentation/camera fields; profile source new-vs-existing versions and
   identity mismatch; `removeVehicle`; `dispose()` returns all counters zero and
   rejects mutations.
2. **Health/reset:** all six facts map to one state and correct release/terminal
   reasons; active ride closes first then one claim release; claim without ride
   releases directly with `TAXI_*`; no claim publishes state; `availableTaxis()`
   excludes blocked/damaged/offline/player-driven; duplicate `factId` returns
   `duplicate: true` without release; conflicting `factId` throws; stale tick
   rejected; journal eviction reports `droppedFactIds`; `report().consistent`
   holds; reset order, policy flags, second reset idempotence, monotonic tick,
   missing-claim report and removed-taxi release; `dispose()` does not release
   claims and zeros owned state.
3. **Actors/takeover:** `tests/fleet-actors.test.mjs` (PBI 310) verifies that
   all registered actors keep ID/class/route/state off-camera; selection changes
   only camera target and writes no state; takeover starts at the exact actor
   pose with no teleport and one `PLAYER` seat; each driven tick reconciles pose
   before the world step; release keeps route when on-route, replans to the same
   destination when off-route, and refuses an unprojectable pose without moving
   the car; service/ride bindings keep the same IDs across mode changes;
   `tools/probe-fleet-actors.mjs` verifies the live 24 + 40 browser composition.
   PBI 321 adds `tests/live-rides.test.mjs` (AUTO/MANUAL/LEARNING completion with
   identical gates, takeover identity continuity, passenger recovery and state
   reset) and `tools/probe-live-rides.mjs` (live AUTO ride, host takeover/manual
   physics/return, recovery with zero revenue and Home reset). PBI 347 adds
   `tests/fleet-ui.test.mjs` and `tools/probe-fleet-ui.mjs` (authoritative
   fleet/rides list, filters/sort, camera-only selection, host-port takeover
   and return-to-auto with real refusals, closed zero reads, <=10 Hz refresh,
   mode/ride/ETA HUD truthfulness, map markers and active-ride fast-travel
   lock). Generalized class-catalog mechanics, civilian takeover host physics
   and durable fleet persistence remain planned.
4. **Purchases/actors:** accepted purchase creates a taxi entry in the same
   registry with a real slot/class and a real actor with route; total taxis ≤30;
   refused purchase leaves registry, actor composition and cash unchanged.
5. **Migration/render (PBI 312 verified):** `life.traffic` is a derived
   compatibility view, not an independent simulation; no duplicate mesh/ID for
   the same actor; race rivals remain separate/excluded from fleet counts;
   off-camera actor state stays live; low quality changes LOD/FX presentation
   only; `npm run verify` remains clean, `npm test -- traffic-adapter` +
   `tools/probe-traffic-adapter.mjs` pass, and `/?test` reaches a first frame
   with `sim.data().frames` increasing and no shader errors.
6. **Performance:** the <8 ms p95 civilian budget is a provisional measurement
   target to be reported separately from deterministic correctness tests; if
   not measured, the docs and results must say so rather than claiming it.

---

## 9. Open decisions and ambiguities

- **Class mechanics mapping.** Base `driver.js` only certifies Akari R and Kai
  GT. Target classes `sedan`/`compact` need real corrected parameters, and the
  five `fleet` pack designs need an explicit design-to-class mapping (and
  taxi-livery selection) authored in the catalog config; neither exists in base.
  PBI 312 uses a provisional deterministic rendering map (taxis -> design 0
  with the taxi lantern livery row; civilian compacts -> designs 1/3; sedans ->
  designs 2/4) so all five designs and three LODs remain exercised; this is
  presentation calibration, not mechanical class calibration.
- **Live counts.** Registry default is 24 taxis/40 civilians, live authoring
  fixture is 24/32, limits are 20–30/20–40. The exact live scenario default
  should be chosen in config and kept deterministic.
- **Actor routing dependency.** Full taxi/civilian autonomy depends on the
  planned lane graph/planner and road-context/policy modules. Base has only
  closed-circuit lane traffic and race AI; these dependencies must be built
  before actor migration phase 3.
- **Player takeover vs base hero car.** Old notes had a separate player
  character/walking context and `M`/`L`/`G` keys; the new base always drives
  Akari R/Kai GT, and `M`/`L`/`G` are already bound. Proposed keys `E`/`U`/`Z`
  and the "release returns to preserved hero car" rule need confirmation;
  takeover disabling during race/photo modes is also proposed.
- **Race rivals.** Decision in this document: race rivals stay race-owned and
  excluded from registry/dispatch/economy/health. If future design wants race
  rivals to use fleet actors, that requires a separate explicit mode contract,
  not reusing `race.ai`.
- **Fleet identity vs presentation objects.** The legacy parked `taxi-01` /
  `civil-01` with slots 9998/9999 are explicitly not fleet identities. Base has
  no such owned fleet cars; visual parked cars remain scenery only.
- **Performance budget.** The <8 ms p95 figure came from legacy 60 Hz work; it
  must be re-measured at 120 Hz on the new base, separately from CI correctness.
- **Persistence and reset.** Fleet/actor/health persistence and cross-session
  save are not implemented; proposed save contracts live in
  [ECONOMY.md](ECONOMY.md) and must restore registry/actors/claims coherently.
- **Health fact producers.** The base has no collision/impact/immobilization
  event bus wired to fleet health; explicit producers and their tick semantics
  must be authored so health never guesses from speed or rendering.
- **Fleet value and initial fleet economics.** See [ECONOMY.md](ECONOMY.md):
  initial fleet acquisition basis is not specified.
