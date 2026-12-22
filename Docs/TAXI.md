# TAXI — Target Taxi Delivery System

Status of this document: **target specification**. Sections and rows are labelled
with one of:

- `Status: Implemented in base` — exists in the current SHUTO / EDENFALL base
  and may be relied on.
- `Status: Partial` — a related base capability exists, but the target behavior
  is not implemented.
- `Status: Planned` — not implemented in the current base. Proposed module
  paths are marked `proposed:` and do not exist yet.

This document replaces the legacy taxi/fleet/lifecycle/ETA/passenger/takeover
design notes. It is the source of truth for what the taxi system should become,
grounded in the current base described in [ARCHITECTURE.md](ARCHITECTURE.md).
Fleet identities and health are in [FLEET.md](FLEET.md); money, reviews and KPI
in [ECONOMY.md](ECONOMY.md).

---

## 1. What the base already has

`Status: Implemented in base`

- Three.js r160 UMD (`vendor/three.min.js`) through the `src/core/three.js`
  boundary; vanilla ES modules, no bundler, no runtime dependencies.
- One composition root, `src/main.js`, and one cross-domain mutable registry,
  `src/core/runtime.js` (`sim`, `city`, `skywellSources`).
- Fixed **120 Hz** simulation step (`fixed = 1 / 120`). Rendering interpolates
  `previous → state` with `dtBank`.
- World: procedural Shuto street grid with 120 m blocks, junctions at multiples
  of 120, drivable area roughly ±600 m (wall limit ±635 m). Forward is −Z, right
  is +X, yaw/steering positive to the driver's right. Metres and SI units.
- Two player cars, **Akari R** (`createDriver(0)`) and **Kai GT**
  (`createDriver(1)`), from the `garage` pack, with a pure 120 Hz bicycle-model
  driver (`src/sim/driver.js`).
- Instanced lane traffic (`src/world/traffic.js`): 22 closed-circuit lanes with
  15 instanced batches (5 fleet designs × 3 LODs, capacity 112 per batch), plus
  three race rival meshes in `life.rivals` driven by `race.ai`.
- Four sprint routes (`src/sim/race.js`: Neon Sprint, Tower Run, Outer Loop,
  Shio Circuit), free drive, race/showrun demo, photo studio (`src/ui/photo.js`),
  canvas HUD (`src/ui/hud.js`), north-up atlas with fast travel
  (`src/ui/atlas.js`), procedural audio and weather.
- Showrun autopilot `pursue(model, race, car, wet)` in `src/sim/autopilot.js`,
  a pure function of its arguments returning `{ gas, turn, brake }`. It follows
  a race route; it is not a taxi controller and does not learn.
- `localStorage` is used only for sprint best times, key
  `shuto.sprint.v1.<routeIndex>`.

`Status: Planned` — not present in the base:

- ride requests/schedule, the bounded demand queue, taxi dispatch with claims,
  the ride lifecycle FSM, physical pickup/dropoff gates, ETA/certified route
  progress and autonomous taxi route follower/anchor stop-dwell controller are
  implemented as pure data in `src/sim/ride-demand.js` (PBI 314),
  `src/sim/dispatcher.js` (PBI 315), `src/sim/ride-fsm.js` (PBI 316),
  `src/sim/pickup-dropoff.js` (PBI 317), `src/sim/eta-progress.js` (PBI 318) and
  `src/sim/autonomy/taxi-autopilot.js` (PBI 320);
- PBI 321 composes those contracts live in `src/sim/taxi-service.js`
  (`createLiveTaxiService`) inside the single fixed 120 Hz loop in
  `src/main.js`: real demand, 10 Hz dispatch, ride FSM, physical
  pickup/dropoff gates, ETA/progress, live fleet actors/health, autonomous
  taxi autopilot execution, passenger/marker/HUD read models, tariff/ledger
  terminal settlement, MANUAL/LEARNING telemetry segments, selected-taxi host
  takeover/manual driving/return to AUTO, recovery with passenger and scenario
  reset. Full live economy/KPI/review wiring and class catalog mechanics remain
  planned (PBI 325–327), while the fleet/ride UI layer is implemented in PBI
  347 (see below);
- service-zone generation and lane/route anchors are implemented as pure data
  in `src/sim/service-zones.js` (PBI 313); passenger phases/occupancy/markers
  are implemented in `src/sim/passengers.js` and the pooled Three.js layer
  `src/world/taxi-markers.js` (PBI 319, §9.3) and are fed by the live ride
  lifecycle composed in `src/main.js`;
- live fleet actors and taxi integration of the pure fleet registry (PBI 308)
  and fleet health (PBI 309) modules in `src/sim/fleet-registry.js` and
  `src/sim/fleet-health.js` are live since PBI 321 through the service fleet
  port and fleet-health coordinator;
- tariff/settlement are implemented as pure foundations in
  `src/sim/economy-tariff.js` and `src/sim/economy-ledger.js` (PBI 323,
  `tests/tariffs.test.mjs`; see [ECONOMY.md](ECONOMY.md) §4.4); simulated
  reviews, KPI buckets and company finance/evolution/panels remain planned.
- PBI 347 adds the implemented UI layer: `src/ui/fleet-panel.js` (single
  accessible Fleet/Rides dialog over authoritative actor/taxi/passenger read
  models with filters, stable sorting, camera-only selection and host-port
  takeover/return refusals), `src/ui/taxi-hud.js` (read-only mode/control,
  active ride, ETA interval or explicit unavailable reason, passenger and
  taxi-service projection plus stable fleet/passenger marker layer), the HUD
  strip/minimap markers in `src/ui/hud.js`, and atlas markers + active-ride
  fast-travel lock in `src/ui/atlas.js` (`tests/fleet-ui.test.mjs`,
  `tools/probe-fleet-ui.mjs`).

---

## 2. Architecture and proposed modules

`Status: Planned`

Follow [MODULE_CONVENTIONS.md](MODULE_CONVENTIONS.md) and the architecture
rules in [ARCHITECTURE.md](ARCHITECTURE.md):

- Pure domain modules export `createX(...)` factories, never singletons or
  top-level side effects.
- `src/main.js` constructs and orders everything and owns input, camera, frame
  loop and the `sim` API.
- Cross-domain mutable state belongs only in `src/core/runtime.js`. Add fields
  only when two domains need them (proposed, minimal: `runtime.taxi` read model
  for HUD/atlas/audio, `runtime.fleet` actor read model).
- Three.js is imported only from `src/core/three.js`. Pure sim modules must not
  import Three.js, DOM or wall-clock APIs.
- All ride/ETA/dispatch/health logic advances on the **authoritative fixed
  120 Hz tick** supplied by the caller, not on `Date`, `performance.now`,
  timers, animation frames or `Math.random`. Determinism comes from explicit
  seeds and stable IDs.

Proposed files (except `src/sim/fleet-registry.js`, implemented in PBI 308,
`src/sim/service-zones.js`, implemented in PBI 313,
`src/sim/ride-demand.js`, implemented in PBI 314,
`src/sim/dispatcher.js`, implemented in PBI 315,
`src/sim/ride-fsm.js`, implemented in PBI 316,
`src/sim/pickup-dropoff.js`, implemented in PBI 317,
`src/sim/eta-progress.js`, implemented in PBI 318,
`src/sim/passengers.js`, implemented in PBI 319,
`src/sim/autonomy/taxi-autopilot.js`, implemented in PBI 320, and
`src/world/taxi-markers.js`, implemented in PBI 319):

| Proposed path | Responsibility |
| --- | --- |
| `src/sim/ride-demand.js` (implemented, PBI 314) | deterministic ride request plan, validation, bounded FIFO queue |
| `src/sim/dispatcher.js` (implemented, PBI 315) | taxi availability, candidate scoring, claims and releases |
| `src/sim/ride-fsm.js` (implemented, PBI 316) | ride records, closed state machine, terminal reasons, verified snapshot/restore |
| `src/sim/pickup-dropoff.js` (implemented, PBI 317) | physical pickup/dropoff gates: XZ zone/speed/dwell proof, closed reasons, one-shot events and claim release through the lifecycle |
| `src/sim/eta-progress.js` (implemented, PBI 318) | interval ETA from the real planned stage route, closed service states/reasons, freshness checks, forward-only certified map progress with tolerance/window/direction guards, bounded read models |
| `src/sim/passengers.js` (implemented, PBI 319) | pure passenger phase/occupancy/visibility read model, stable P/S/D marker descriptors/omissions, duplicate-passenger guard and pooled marker controller |
| `src/sim/autonomy/taxi-autopilot.js` (implemented pure module, PBI 320) | route-following AI taxi driver with anchor stop/dwell, live-rules signals/STOP/priority/yield, blocked reroute/recovery and ambient resume; composed live by `src/sim/taxi-service.js` (PBI 321) |
| `src/sim/taxi-service.js` (implemented, PBI 321) | live ride composition over dispatch, lifecycle, gates, ETA/progress, autopilot, health, passenger markers, economy settlement, takeover/recovery/reset and MANUAL/LEARNING telemetry |
| `src/sim/fleet-registry.js` (implemented, PBI 308) | stable taxi/civilian identities, classes and per-vehicle state |
| `src/sim/fleet-health.js` (implemented, PBI 309) | availability facts and scenario reset |
| `src/sim/service-zones.js` (implemented, PBI 313) | deterministic grid service zones, lane anchors, reachable routes and closed no-access reports |
| `src/world/taxi-markers.js` (implemented, PBI 319) | pooled world-space marker sprites `P`/`S`/`D` and passenger indicator (built once, render-only) |
| `src/ui/taxi-hud.js` (implemented, PBI 347) | read-only HUD ride/mode/ETA/passenger/service projection and fleet/passenger marker layer |
| `src/ui/fleet-panel.js` (implemented, PBI 347) | fleet/rides panel (read-only, 10 Hz, accessible; host-port selection/takeover/release) |
| `proposed: src/core/save.js` | versioned persistence beyond sprint bests (see ECONOMY.md) |

Integration order in `src/main.js`:
`world construction → traffic → race → driver → fleetActors → taxi service
(composing pure contracts) → HUD/atlas/panels`. The fixed 120 Hz step in
`src/main.js` is: `scheduler.advance` → `modes.step` → `fleetActors.step` →
host manual taxi physics when the PLAYER seat is a fleet taxi → `taxiService.step`
(manual reconciliation, health facts, demand admission, 12-tick dispatch, ride
begin/observation/autopilot or gate dwell, ETA, terminal settlement, passenger
sync, 20 Hz MANUAL/LEARNING telemetry) → actor view sync → hero `driver.step`
when not driving a fleet taxi → `race.update` → learning loop. PBI 347 mounts
the fleet/rides panel and read-only HUD/marker service on the same composition
(trigger bar, host hotkey `N`, HUD/map reads only; no second loop). The live
`src/main.js` service passes an explicit 8-window × 1-request × 600-tick
calibration demand plan (first spawn tick 120) to keep the live frame budget;
the `ride-demand` default plan remains 8 × 8 = 64 requests.

### 2.1 Tick-rate adaptation (120 Hz)

The legacy design used 60 Hz ticks for dispatch, dwell, comfort and HUD cadence.
The target base runs at 120 Hz, so all tick-based constants are defined in
seconds and converted with **120 ticks = 1 s**:

| Quantity | Legacy (60 Hz) | Target (120 Hz) |
| --- | ---: | ---: |
| Dwell for pickup/dropoff | 180 ticks = 3.0 s | **360 ticks** = 3.0 s |
| Dispatch/decision cadence | 6 ticks = 10 Hz | **12 ticks** = 10 Hz |
| Comfort/telemetry sample | 10 Hz | every **12 ticks** = 10 Hz |
| First request spawn | tick 60 = 1.0 s | **tick 120** = 1.0 s |
| Live window span | 60 ticks = 1.0 s | **120 ticks** = 1.0 s |
| Economic day (ECONOMY.md) | 1,200 s | 1,200 s = **144,000 ticks** |

The authoritative tick is integer, non-negative and non-decreasing; every event
with a smaller tick is rejected as `STALE_TICK`.

---

## 3. World geometry: service zones and routes

`Status: Implemented in base` (pure data in `src/sim/service-zones.js` over the
`src/sim/autonomy/*` map/graph/planner; composed live on every tick by
`src/sim/taxi-service.js`, PBI 321)

### 3.1 Service zones

A service zone is a real XZ polygon on the drivable street network, never a
radius around a marker:

- `zoneId`: stable semantic identity derived from location/kind, not an array
  index.
- `kind`: `PICKUP`, `DROPOFF`, or `BOTH`.
- `access`: must include `TAXI`.
- `geometry`: XZ polygon, boundary **included** in point-in-polygon, at most
  256 vertices; finite coordinates in metres.
- `anchor`: a real point inside the polygon on a navigable lane, used for the
  marker, AI stop target and stop-distance calculation.

Initial zone generation is implemented in `src/sim/service-zones.js` (PBI 313):
`createServiceZones(options?)` deterministically generates rectangles in XZ
aligned to a street axis on the kerb-side lane centreline (new-base lane offset
7.5 m from the street axis, matching `src/world/traffic.js` straight-lane
geometry), typically 14 m along the street × 3.2 m across, inside the world
bounds (map grid defaults to ±600 m) and excluding BUILDING/WATER/FORBIDDEN
exclusion regions. Zone count/positions remain proposed calibration, authored
as data or generated from a uint32 seed; the module defaults are 24 target
zones, 14 m × 3.2 m rectangles, zone IDs `zone:<laneId>:mid:<kind>` selected
from grid-lane midpoint candidates, and `PICKUP`/`DROPOFF`/`BOTH` kinds cycled
over the sorted selected candidates (single zone = `BOTH`). Generated zones use
lane segments already inset from junctions, so blocked corners are excluded by
construction; caller exclusions (rectangles or polygons) additionally reject
any overlapping candidate or authored zone. Active zones are verified to be
inside the world, on a TAXI-accessible lane anchor, and pairwise connected by
real planner routes; failed candidates/authored zones are reported in
`closedZones()` with closed reason codes and are excluded from the active map,
anchors, routes, pickup/dropoff lists and circulation. A missing zone or anchor
never produces an invented point: the consumer omits the marker with
`ZONE_MISSING`/`ANCHOR_MISSING`.

Pickup eligibility requires `TAXI` access and not being exclusively `DROPOFF`.
Dropoff eligibility requires `TAXI` access and not being exclusively `PICKUP`.
`zoneAllowsPickup(zone)` / `zoneAllowsDropoff(zone)` and the filtered
`pickupZones()` / `dropoffZones()` lists implement this table;
`pointInServiceZone(zone, x, z)` is the boundary-inclusive XZ test.

### 3.2 Lane graph and routes

`Status: Implemented in base` (PBI 300 pure modules) — the deterministic grid
lane graph and A* planner live in `src/sim/autonomy/semantic-map.js`,
`src/sim/autonomy/lane-graph.js` and `src/sim/autonomy/route-planner.js`:

- directed lane segments over the 120 m grid, including junction connections;
- real access kinds `TAXI` and `CIVIL`;
- per-segment geometry, length in metres and speed limit in m/s;
- version tags `graphVersion` and `costVersion`; blocks/congestion signatures are
  explicit caller inputs, never guessed;
- route search returns `READY`, `BLOCKED`, `UNREACHABLE` or
  `BUDGET_EXHAUSTED`, with a lane sequence and `costSeconds` (including turn,
  continuation and caller-supplied traffic penalties).

A route has at most 256 lanes. Route costs are the single currency of dispatch
and ETA; snapshots of earlier route cost are never reused at assignment time.

`src/sim/service-zones.js` builds on those contracts: it embeds its active
zones in the validated semantic map (`map`, `graph`), exposes immutable lane
anchor records (`anchors()`, `anchor(zoneId)`) and precomputed `READY` routes
for every ordered pair of active zones (`routes()`, `routeBetween(from, to)`,
cost version `route-cost-v1`, no blocks/traffic), plus a closed cyclic
circulation route over all active zones (`circulationRoutes()`,
`circulationRoute(zoneId)`). Live dispatch/ETA should use
`createPlanner(options?)` for caller-owned replanning with explicit blocks and
traffic; the exposed route data is pure and never mutated by that planner.

---

## 4. Ride requests and demand schedule

`Status: Implemented in base` — pure data in `src/sim/ride-demand.js` (PBI 314)
over `src/sim/service-zones.js` and the route planner; composed live on every
120 Hz tick by `src/sim/taxi-service.js` (PBI 321).

Transforms a scenario plan and a uint32 seed into a deterministic list of ride
requests, validates them against real zones and the route planner, and feeds a
bounded FIFO queue. It never chooses taxis or creates rides.

### 4.1 Plan contract

```text
RideDemandPlan {
  schemaVersion: 1
  units: 'SI'
  scenarioId: string
  domainId: string            // identifies the zone/graph domain
  seed: uint32
  namespace: string
  windows: RideDemandWindow[]
}
RideDemandWindow {
  windowId: string            // semantic unique key, not array position
  startTick: int              // inclusive, >= 0
  endTick: int                // exclusive, > startTick
  demandLevel: 'LOW' | 'NORMAL' | 'HIGH'
  requestCount: int           // 1..256
  originZoneId: string | null
  destinationZoneId: string | null
}
```

- Windows are sorted canonically by `startTick`, then `windowId`; input array
  order does not matter.
- Spawn tick distribution: with `span = endTick - startTick`,
  `q = floor(span / requestCount)`, `r = span % requestCount`,
  `spawnTick = startTick + min(span - 1, q * ordinal + min(ordinal, r))`.
- Zones: when a window leaves origin/destination `null`, zones are chosen
  deterministically from real service zones using a seed derived from
  `(seed, scenarioId)` and addressed by `(windowId, ordinal)`. Origin is a
  taxi-usable pickup zone (not `DROPOFF`), destination is a taxi-usable dropoff
  zone (not `PICKUP`), and origin ≠ destination whenever an alternative exists.
  A window that forces the same zone yields an explicitly rejected request, not
  a silent correction.
- Request ID is semantic and stable:
  `ride-request:<namespace>:<windowId>:r<ordinal padded 4>`; it does not depend
  on seed, arrival order or a global counter. Maximum 256 code units for IDs,
  64 for `windowId`.

### 4.2 Validation before allocation

Each request is validated on creation; the result is one closed status:

| Status | Cause |
| --- | --- |
| `READY` | real zones, `TAXI` access, correct pickup/dropoff kinds, planner `READY` |
| `UNKNOWN_ORIGIN` | origin zone does not exist |
| `UNKNOWN_DESTINATION` | destination zone does not exist |
| `NOT_PICKUP_ZONE` | origin kind is `DROPOFF` |
| `NOT_DROPOFF_ZONE` | destination kind is `PICKUP` |
| `ACCESS_MISMATCH` | a zone does not allow `TAXI` |
| `SAME_ZONE` | pickup and dropoff are the same zone |
| `NO_ROUTE` | planner returned `BLOCKED`, `UNREACHABLE` or `BUDGET_EXHAUSTED` |

For `READY`, the validation stores the planner's `routeStatus`, `costSeconds`
and `laneCount`. Every other status is listed in `rejections()` with
`reason: 'INVALID_REQUEST'`, never enters `pending()` and can never be
assigned. Validation is a snapshot at creation; the dispatcher must replan at
assignment because blocks and versions may change.

### 4.3 Queue

- FIFO ordered by `(spawnTick, requestId)`.
- Limit **64** pending requests (configurable 1..64).
- Overflow policy **`REJECT_NEWEST`**: a valid request admitted while full is
  not queued, increments overflow stats and gets rejection `QUEUE_OVERFLOW`.
  It is never resurrected by a later dequeue.
- `advance(tick)` accepts only integer, non-negative, monotonic ticks; a
  decreasing tick throws `Stale ride demand tick`.
- API surface: `requests()`, `validation(requestId)`, `rejections()`,
  `pending()`, `advance(tick)`, `dequeue()`, `stats()`,
  `reset({ preserveStats })`, `dispose()`.
- `dispose()` is idempotent and releases any internally owned planner; injected
  dependencies stay caller-owned.
- No rating→demand feedback loop in V1: the schedule is a controlled scenario
  plan, not an inferred consequence of revenue or ratings.

### 4.4 Live schedule defaults

Implemented default plan (PBI 314 calibration): 8 windows × 8 requests = 64
requests, first spawn at simulated 1.0 s (tick 120), one window per simulated
second (span 120 ticks), queue limit 64, dispatch every 12 ticks (10 Hz), 2
assignments per dispatch step, 128 route searches per dispatch step. A live
request moves through closed states `SCHEDULED`, `PENDING`, `ASSIGNED`,
`RELEASED`, `REJECTED_INVALID`, `REJECTED_QUEUE`, `REJECTED_NO_ROUTE`; an
admitted request may never vanish unnoticed (`CONSUMED` is an invariant
violation, expected count zero). The default plan is built by
`createDefaultRideDemandPlan()` or exported frozen as
`DEFAULT_RIDE_DEMAND_PLAN`.

Limits: 256 windows per plan, 1024 requests per plan, 256 requests per window,
64 queued, 256 code units per request ID, 64 per `windowId`.

---

## 5. Dispatch and taxi claims

`Status: Implemented in base` — pure data in `src/sim/dispatcher.js` (PBI 315)
over `src/sim/ride-demand.js`, `src/sim/service-zones.js`, the route planner,
the fleet registry and explicit position/demand ports; composed live on the
12-tick cadence by `src/sim/taxi-service.js` (PBI 321) with
`keepPlayerClaims: true` and the live actor lane positions.

Links the queue to real fleet taxis and the route planner. Candidates are only
registry vehicles with `driverKind: 'TAXI'`, sorted by stable `vehicleId`.
Civilians are never candidates and a civilian ID passed to status/release APIs is
refused.

### 5.1 Availability and claims

| Status | Published by | Meaning |
| --- | --- | --- |
| `AVAILABLE` | caller / composition | may receive a request |
| `ASSIGNED` | dispatcher only | active claim; never set directly |
| `BLOCKED` | caller / fleet health | blocked in traffic or immobilized |
| `DAMAGED` | caller / fleet health | damaged |
| `OFFLINE` | caller / fleet health | withdrawn from service |

- `AVAILABLE` is a fleet health status; `ASSIGNED` is the 060-style claim status
  layered on top. The health report must never show a taxi `ASSIGNED` while
  health is not `AVAILABLE`.
- `BLOCKED`, `DAMAGED`, `OFFLINE` never appear in `availableTaxis()` and cannot
  be assigned. `setTaxiStatus` refuses changing status of a claimed taxi.
- A taxi driven by the player (`playerVehicleId` or `controlMode !== 'AUTO'`) is
  excluded from **new** assignments. With `keepPlayerClaims: true` (target
  default for player takeover, see §10) its existing claim and ride are kept;
  with `keepPlayerClaims: false` its claim is released with `CANCELLED` and
  live cause `PLAYER_TAKEOVER`. The composition keeps a claimed player-driven
  taxi visible to registry validation while still excluding it from selection.
- Claims are held simultaneously by taxi and by request: one request cannot get
  two taxis, one taxi cannot get two requests.
- `positions` port returns a real lane/anchor reference for a taxi; a taxi
  without a real position is not assigned.

### 5.2 Cost, replanning, tie-break

1. Head of queue is taken strictly FIFO; the queue head blocks later requests
   until it becomes assignable or is permanently rejected (no hidden reorder).
2. At assignment, replan **both** legs: taxi→pickup (`pickupCostSeconds`) and
   pickup→dropoff (`tripCostSeconds`). If the trip leg is no longer `READY`, the
   request is permanently rejected (`TRIP_UNREACHABLE`, raw `routeStatus`
   recorded). A stale validation snapshot's cost is never read.
3. `totalCostSeconds = pickupCostSeconds + tripCostSeconds` is stored for the
   ride/lifecycle/ETA. Candidate choice uses only `pickupCostSeconds`.
4. Candidates are scanned in stable `vehicleId` order. Strictly lower cost wins;
   equal cost goes to the lexicographically smaller `vehicleId`. Result is
   independent of Map/insertion/registry ordering.
5. Candidate scan is all-or-nothing against the per-step route-search budget:
   if the budget cannot cover the entire candidate list, the step assigns
   nothing and reports `ROUTE_BUDGET_EXHAUSTED`.
6. Assignment keeps both real routes, `graphVersion` and `costVersion`; identity
   `dispatchAssignmentId(namespace, requestId, taxiId)` is stable.

### 5.3 Dispatcher reasons and release table

| Reason | Effect |
| --- | --- |
| `NO_TAXI` | no available taxi; request stays queued; zero route searches |
| `NO_POSITION` | available taxis have no real position; request stays queued |
| `PICKUP_UNREACHABLE` | no taxi→pickup `READY` route; request stays queued |
| `TRIP_UNREACHABLE` | pickup→dropoff no longer `READY`; request removed and permanently rejected |
| `ROUTE_BUDGET_EXHAUSTED` | step budget insufficient; request stays queued |

Transient blocks are not auto-resurrected or reordered; the queue head is retried
next dispatch step.

| Release reason | Next taxi status |
| --- | --- |
| `COMPLETED`, `CANCELLED`, `FAILED` | `AVAILABLE` |
| `TAXI_BLOCKED` | `BLOCKED` |
| `TAXI_DAMAGED` | `DAMAGED` |
| `TAXI_REMOVED` | `OFFLINE` |

`release(taxiId, reason, tick)` returns the released assignment or `null` when
the taxi is unassigned; it requires tick ≥ assignment tick, preserves a bounded
journal, and allows explicitly releasing a claim whose taxi was removed from the
registry (`TAXI_REMOVED`/`FAILED`). `step` never silently releases a claim
without its vehicle; the composition must close the ride or release explicitly.

`reset({ tick, preserveStats })` requires zero active claims, clears caller
statuses, already-dispatched request set and journals, keeps the tick monotonic,
and resets cumulative counters unless `preserveStats` is true. Clearing the
"already dispatched" set is required so a rewound request queue can be dispatched
again without duplicate live allocations.

### 5.4 Budgets and limits (120 Hz base)

| Limit | Value |
| --- | ---: |
| Dispatch cadence (live) | every 12 ticks = 10 Hz |
| Assignments per dispatch step | 2 live (core default 4, max 16) |
| Taxi candidates per request | 30 |
| Route searches per dispatch step | 128 (max 256) |
| Release journal entries | 128 |
| Rejection journal entries | 128 |
| Requests assigned from one plan | plan capacity 1024 |

### 5.5 Implemented contract (PBI 315)

`createDispatcher({ registry, serviceZones, demand, positions, planner?,
playerVehicleId?, keepPlayerClaims?, assignmentsPerStep?, routeSearchesPerStep?,
namespace?, tick? })` is a pure `createX` factory. `registry` exposes
`list()`, `get()` and `state()`; `serviceZones` is the PBI 313 domain
(`graph.lane()`, `anchors()`, optional `createPlanner()`); `demand` exposes
`peek()` and `dequeue()` (the PBI 314 queue); `positions` is a function or port
(`positionOf`/`position`/`get`) returning `{ laneId }`, `{ anchorId }`,
`{ zoneId }` or a lane ID string for a taxi's real `TAXI` lane. `planner` is
caller-owned when injected, otherwise an internal planner is created through
`serviceZones.createPlanner()` and rebuilt on `reset()`.

`step(tick)` returns frozen `{ tick, reason, assignments, rejections, releases,
attempts, routeSearches, assignmentsCount, budgets }`. Each assignment keeps
`assignmentId = dispatchAssignmentId(namespace, requestId, taxiId)`, the
request snapshot and zones (`originZoneId`/`destinationZoneId` plus
`pickupZoneId`/`dropoffZoneId`), `pickupRoute`, `tripRoute`,
`pickupCostSeconds`, `tripCostSeconds`, `totalCostSeconds`, `graphVersion` and
`costVersion`. Each attempt reports `outcome` (`ASSIGNED`/`REJECTED`/`QUEUED`),
`reason`, costs for assignments and raw `routeStatus` for rejected trip legs;
`reason` at the top level mirrors the final non-assignment attempt (or `null`).
`TRIP_UNREACHABLE` permanently removes the head (`demand.dequeue()`), marks it
dispatched and records a bounded rejection journal entry; transient reasons
(`NO_TAXI`, `NO_POSITION`, `PICKUP_UNREACHABLE`, `ROUTE_BUDGET_EXHAUSTED`) keep
the head queued and spend zero searches when refused before the scan.

API: `tick()`, `availableTaxis()`, `claim(taxiId)`, `claims()`,
`claimForRequest(requestId)`, `status(taxiId)`, `setTaxiStatus(taxiId, status)`,
`setPlayerVehicleId(id)`, `playerVehicleId()`, `step(tick)`,
`release(taxiId, reason, tick)`, `releases()`, `rejections()`, `stats()`,
`snapshot()`, `reset({ tick, preserveStats })`, `dispose()`. The fleet-health
ports (`claim`, `claims`, `status`, `setTaxiStatus`, `release`, `reset`,
`tick`) are satisfied directly. `dispose()` is idempotent, releases only an
owned planner and zeroes owned state; injected ports stay caller-owned.
Exported constants/helpers: `dispatchAssignmentId()`, `DISPATCHER_VERSION`,
`DISPATCHER_SCHEMA_VERSION`, `DISPATCHER_UNITS`, `DISPATCHER_TICK_HZ`,
`DISPATCHER_CADENCE_TICKS`, `DISPATCH_TAXI_STATUSES`, `DISPATCH_STATUS_LIST`,
`DISPATCH_SETTABLE_STATUSES`, `DISPATCH_REASONS`, `DISPATCH_RELEASE_REASONS`,
`DISPATCH_RELEASE_NEXT_STATUS`, `DISPATCH_LIVE_CAUSES`, `DISPATCHER_LIMITS`,
`DISPATCHER_DEFAULTS`, `DISPATCHER_LIVE_DEFAULTS`, `DISPATCHER_ERROR_REASONS`,
`DispatcherError`. Limits: 4 assignments/step default (2 live, max 16), 30
candidates/request, 128 route searches/step default (max 256), 128 release and
128 rejection journal entries, tick monotonic non-decreasing. `TRIP_UNREACHABLE`
uses `ORIGIN_UNKNOWN` without a search when the pickup anchor is missing. A
claim whose taxi was removed from the registry stays visible to `claim()`/
`claims()` until explicit `release(taxiId, TAXI_REMOVED|FAILED, tick)`; `step`
never silently releases it.

---

## 6. Ride lifecycle FSM

`Status: Implemented in base` — pure data in `src/sim/ride-fsm.js` (PBI 316)
over the PBI 315 dispatcher claim/release port; composed live by
`src/sim/taxi-service.js` (PBI 321).

A ride exists only after dispatch claims a taxi for a request. It starts in
`TO_PICKUP` (there is no `AVAILABLE` ride state; `AVAILABLE` belongs to taxi
status).

### 6.1 States and transitions

| From | Allowed to |
| --- | --- |
| `TO_PICKUP` | `PICKUP`, `FAILED`, `CANCELLED` |
| `PICKUP` | `TO_DROPOFF`, `FAILED`, `CANCELLED` |
| `TO_DROPOFF` | `DROPOFF`, `FAILED`, `CANCELLED` |
| `DROPOFF` | `COMPLETED`, `FAILED` |
| `COMPLETED` | — terminal |
| `FAILED` | — terminal |
| `CANCELLED` | — terminal |

After `DROPOFF` a ride cannot be cancelled (passenger has arrived); it can only
complete or fail. Terminal states have no outgoing edges, so a second terminal
result is impossible rather than ignored.

### 6.2 Events

| Event | From | To |
| --- | --- | --- |
| `ASSIGNED` | — (creation) | `TO_PICKUP` |
| `ARRIVED_PICKUP` | `TO_PICKUP` | `PICKUP` |
| `PICKUP_COMPLETE` | `PICKUP` | `TO_DROPOFF` |
| `ARRIVED_DROPOFF` | `TO_DROPOFF` | `DROPOFF` |
| `DROPOFF_COMPLETE` | `DROPOFF` | `COMPLETED` |
| `CANCELLED` | `TO_PICKUP`, `PICKUP`, `TO_DROPOFF` | `CANCELLED` |
| `FAILED` | `TO_PICKUP`, `PICKUP`, `TO_DROPOFF`, `DROPOFF` | `FAILED` |

Terminal reason vocabularies are closed:

- `FAILED`: `TAXI_BLOCKED`, `TAXI_DAMAGED`, `TAXI_REMOVED`,
  `ROUTE_UNAVAILABLE`, `SERVICE_TIMEOUT`, `PLAYER_ABANDONED`,
  `SCENARIO_RESET`, `RECOVERED_WITH_PASSENGER` (added by PBI 321 for the
  documented recovery-with-passenger terminal outcome).
- `CANCELLED`: `PLAYER_CANCELLED`, `PASSENGER_CANCELLED`,
  `DISPATCH_WITHDRAWN`.
- Other events reject any `reason`; a reason from the wrong vocabulary is
  rejected.

### 6.3 Identity, idempotency and monotonic ticks

- Stable IDs: `rideId` derived from `(namespace, requestId)`; `transitionId`
  derived from `(rideId, eventId)`. `eventId` is semantic and stable, supplied by
  the caller (e.g. `pickup-boarded:<requestId>`), never an array index or clock.
- Replaying the same `eventId` with the same event and reason returns the
  original transition with `duplicate: true`, no state change and no release.
  Reusing the same `eventId` for a different event/reason throws
  `Ride event id conflict`. Replaying `begin` with the same `eventId` is
  idempotent; a second `begin` with a different `eventId` for the same request is
  refused.
- New events need tick ≥ last authoritative tick and ≥ the ride's tick. An
  idempotent replay is recognized by `eventId` before freshness checking.
- A ride copies `taxiId`, `assignmentId`, `requestId`, pickup/dropoff zone IDs,
  both routes and both cost values from the assignment. There is **no retarget
  API**: selecting another taxi/vehicle in UI/HUD cannot cancel or move a ride;
  an event carrying `taxiId` is rejected as an unknown field.
- Terminal transitions follow a strict order: validate state/edge/reason/tick/
  history → read exact claim from dispatcher → `dispatcher.release(taxiId,
  COMPLETED|CANCELLED|FAILED, tick)` → require the exact released assignment →
  only then record the transition and `RideRelease`. A missing claim throws
  `Ride taxi claim is missing` and the ride stays in its current state (e.g.
  `DROPOFF`); a terminal state without a real release is impossible.

### 6.4 Snapshot, restore, limits

- `snapshot()` contains only active rides in stable `rideId` order plus
  authoritative tick. `restore(snapshot)` requires an empty lifecycle and
  verifies version, tick, non-terminal states, continuous transition chain
  starting with `ASSIGNED`, exact `updatedTick`/`appliedEventIds`,
  `transitionId` derivation, and the dispatcher still holding the exact claim.
  Terminal rides or missing claims are refused.
- Limits: 64 active rides, 128 retained terminal rides (oldest dropped in stable
  order and counted in `droppedTerminal`), 16 events per ride, 256 code units per
  `requestId` and `eventId`, 512 per `rideId`.
- `reset({ tick, preserveStats })` clears retained rides and event memory, keeps
  tick monotonic and reports `discardedActive` so the composition can prove
  active rides were closed with `SCENARIO_RESET` first; it never releases claims
  by itself.

### 6.5 Implemented contract (PBI 316)

`createRideFsm({ dispatcher, namespace?, tick? })` is a pure `createX` factory
over the dispatcher `claim(taxiId)` and `release(taxiId, reason, tick)` port
(`namespace` default `'shuto'`, initial `tick` default `0`). `begin({ assignment,
eventId, tick })` creates a ride only from a real matching claim and copies
`taxiId`, `assignmentId`, `requestId`, pickup/dropoff/origin/destination zone
IDs, both real routes, both costs, `totalCostSeconds`, `graphVersion`,
`costVersion` and the full assignment snapshot. `applyEvent({ rideId, event,
reason?, eventId, tick })` applies the six non-creation events;
`closeRide(rideId, { event, reason, tick, eventId })` accepts only `FAILED` or
`CANCELLED` for the fleet-health lifecycle port. Each transition returns frozen
`{ rideId, transitionId, eventId, event, fromState, toState, state, reason, tick,
duplicate, terminal, release, taxiId, assignmentId, requestId }`.

API: `tick()`, `begin()`, `applyEvent()`, `closeRide()`, `getRide()`,
`activeRides()`, `terminalRides()`, `listRides()`, `rideForTaxi()`,
`rideForRequest(requestId, namespace?)`, `history()`, `explain()`, `stats()`,
`snapshot()`, `restore()`, `reset({ tick, preserveStats })`, `dispose()`. The
fleet-health lifecycle port (`tick`, `activeRides`, `closeRide`, `reset`) is
satisfied directly. `snapshot()` returns frozen `{ version:
'316-ride-fsm-v1', schemaVersion: 1, units: 'SI', tick, rides }` with only
active rides sorted by `rideId`; `restore(snapshot)` requires an empty lifecycle
and atomically verifies the canonical version/tick/ride records, history chain,
derived transition IDs, `appliedEventIds`/`updatedTick`, unique identities and
every exact dispatcher claim, returning `{ restored: true, tick, rides }`.
`reset` returns `{ tick, discardedActive, clearedTerminal, clearedEvents,
preserveStats }` and never releases claims; `dispose()` is idempotent and also
never releases claims.

Exported helpers/constants: `rideFsmId(namespace, requestId)` (readable
length-prefixed `ride:<namespaceLength>:<namespace>:<requestId>` or bounded
16-hex deterministic hash, max 512 code units), `rideTransitionId(rideId,
eventId)` (readable length-prefixed form or bounded hash, max 512),
`RIDE_FSM_VERSION`, `RIDE_FSM_SCHEMA_VERSION`, `RIDE_FSM_UNITS`,
`RIDE_FSM_TICK_HZ`, `RIDE_STATES`, `RIDE_STATE_LIST`, `RIDE_ACTIVE_STATES`,
`RIDE_TERMINAL_STATES`, `RIDE_EVENTS`, `RIDE_EVENT_LIST`,
`RIDE_PROGRESS_TRANSITIONS`, `RIDE_TRANSITION_TABLE`, `RIDE_FAILURE_REASONS`,
`RIDE_CANCELLATION_REASONS`, `RIDE_RELEASE_REASONS`, `RIDE_FSM_LIMITS`,
`RIDE_FSM_DEFAULTS`, `RIDE_FSM_ERROR_REASONS`, `RideFsmError`. Event IDs are
global domain identities: replaying an `eventId` with the same ride/event/reason
returns the original transition with `duplicate: true`; any other reuse throws
`Ride event id conflict`. `RideFsmError` carries a closed `reason` code.

---

## 7. Pickup and dropoff gates

`Status: Implemented in base` — pure data in `src/sim/pickup-dropoff.js`
(PBI 317) over the PBI 316 ride FSM and PBI 313 service zones; composed live
for both AUTO (autopilot/dwell hold) and MANUAL/LEARNING (actor pose/speed)
by `src/sim/taxi-service.js` (PBI 321) with one shared gate instance.

One evaluation function serves manual and autonomous control identically; there
is **no mode field** and unknown fields are rejected.

### 7.1 Zone, speed and dwell rules

| Rule | Target value (120 Hz) | Meaning |
| --- | ---: | --- |
| `tickRateHz` | 120 | time is simulated ticks only |
| `speedThresholdMps` | 0.3 | max speed, inclusive (speed magnitude) |
| `dwellTicks` | 360 | 3.0 s measured as tick intervals |
| `displacementToleranceM` | 0.05 | max XZ movement between consecutive observations |

- Zone test is point-in-polygon in XZ over the real assignment zone, boundary
  included; no radius around a marker. Wrong zone kind or missing/incompatible
  id is `WRONG_ZONE` before any dwell proof.
- First stationary observation in the correct zone starts proof at 0. Proof
  continues only for the same taxi, on consecutive ticks, with speed ≤ threshold
  and displacement ≤ tolerance. At 360 completed intervals boarding/completion
  fires; 359 intervals is insufficient.
- Leaving the zone, exceeding speed, moving more than tolerance, a missing tick
  or a stale tick resets proof. Repeating the same observation at the same tick
  returns the previous decision without double-counting.
- Thresholds are provisional service rules, separate from driving-style
  preferences; calibration against `driver.js` physics/playtest is open.

### 7.2 Closed reasons and check order

| Reason | Status | When |
| --- | --- | --- |
| `STALE_TICK` | `REJECTED` | tick below last observed or authoritative ride tick |
| `WRONG_RIDE` | `REJECTED` | unknown/terminal ride or wrong phase |
| `FOREIGN_VEHICLE` | `REJECTED` | `taxiId` differs from ride's claimed taxi |
| `RIDE_NOT_ON_TRIP` | `REJECTED` | dropoff observed before `TO_DROPOFF`/`DROPOFF` |
| `WRONG_ZONE` | `REJECTED` | ride zone missing/incompatible or position in another real zone |
| `NOT_AT_PICKUP` / `NOT_AT_DROPOFF` | `REJECTED` | position outside every service zone |
| `TOO_FAST` | `REJECTED` | inside zone but above speed threshold |
| `NOT_STATIONARY` | `PENDING` | inside zone, under speed, dwell proof incomplete |
| `PENDING`/accepted | — | returns decision; writes events only at the dwell boundary |

Check order: tick freshness → ride existence → claimed taxi → already
boarded/completed → terminal state → trip state → zone → speed → dwell. A
foreign taxi cannot consume another ride's proof; a cancelled/failed ride cannot
receive `PICKUP_COMPLETE`/`DROPOFF_COMPLETE`.

### 7.3 Event wiring

Stable event IDs are derived from `requestId`:
`pickup-arrived:<requestId>`, `pickup-boarded:<requestId>`,
`dropoff-arrived:<requestId>`, `dropoff-complete:<requestId>`.

- Pickup: first valid stationary observation writes `ARRIVED_PICKUP`
  (`TO_PICKUP → PICKUP`, phase `PICKUP`, marker `S` visible during dwell); after
  360 intervals writes `PICKUP_COMPLETE` (`PICKUP → TO_DROPOFF`). The taxi stays
  claimed.
- Dropoff: first valid stationary observation writes `ARRIVED_DROPOFF`
  (`TO_DROPOFF → DROPOFF`, phase `DROPPING_OFF`); after 360 intervals writes
  `DROPOFF_COMPLETE` (`DROPOFF → COMPLETED`) and releases exactly the claim with
  `COMPLETED` through the lifecycle. The module does not release the taxi itself.
  If the claim is missing, the lifecycle refuses and the ride remains `DROPOFF`.
- Completion does not mutate ride costs/zones/routes; metrics stay identical.
- Replayed completion observation returns `duplicate: true` with the same
  transition and no second event/release.
- Limits: 64 active attempts, 128 retained boardings/completions for replay,
  256 polygon vertices, 512 code units per identity. `dispose()` is idempotent
  and never releases the dispatcher's claim.

### 7.4 Implemented contract (PBI 317)

`createPickupDropoffGates({ lifecycle, serviceZones, tick? })` is a pure
`createX` factory over the PBI 316 ride FSM port (`getRide(rideId)`,
`applyEvent({ rideId, event, eventId, tick })`, optional `tick()`) and the
PBI 313 service-zone port (`zone(zoneId)`, `zones()`). `evaluate(observation)`
is the single evaluation function for manual and autonomous control; there is
no mode field. Observation schema:
`{ rideId, taxiId, stage, tick, x, z, speedMps }` with `stage` `PICKUP` or
`DROPOFF`; malformed fields, unknown fields and unknown options throw
`PickupDropoffError` with a closed reason.

Check order is tick freshness (module last observed tick, lifecycle tick, ride
`updatedTick`) → ride existence → claimed taxi → already boarded/completed
(retained completion replay) → terminal state → trip state → zone → speed →
dwell. The target zone is `ride.pickupZoneId` for pickup and
`ride.dropoffZoneId` for dropoff; a missing, malformed or kind/`TAXI`-access
incompatible target is `WRONG_ZONE`, a position in any other real service zone
is `WRONG_ZONE` (with `neighborZoneId`), and a position outside every service
zone is `NOT_AT_PICKUP`/`NOT_AT_DROPOFF`. Point-in-polygon is
boundary-inclusive XZ. Speed is compared by magnitude against the inclusive
`0.3 m/s` threshold; exceeding it is `TOO_FAST` and resets proof. Proof starts
at 0 on the first stationary observation in the correct zone, continues only
for the same taxi on consecutive ticks with inclusive XZ displacement
`<= 0.05 m`, and completes at exactly `360` tick intervals (`359` insufficient).
Leaving the zone, wrong zone, exceeding speed, exceeding displacement, a
missing tick or a stale tick resets proof; a foreign taxi never consumes or
resets another ride's proof. Repeating the exact observation at the same tick
returns the previous decision with `duplicate: true` without double counting;
a conflicting same-tick observation for the same claimed taxi is
`STALE_TICK`. A `reset({ tick, preserveStats })` keeps tick monotonic and clears
proofs/retained completions without releasing claims; `dispose()` is idempotent
and never releases claims.

`evaluate` returns frozen `{ version: '317-pickup-dropoff-v1',
schemaVersion: 1, status, reason, duplicate, rideId, requestId, taxiId, stage,
state, tick, zoneId, zoneMatched, neighborZoneId, dwellTicks,
dwellRequiredTicks, dwellRemainingTicks, dwellDurationS, arrived, completed,
events, transition, release, detail }`. Closed statuses are `PENDING`,
`ACCEPTED`, `REJECTED`; closed reasons are `STALE_TICK`, `WRONG_RIDE`,
`FOREIGN_VEHICLE`, `RIDE_NOT_ON_TRIP`, `WRONG_ZONE`, `NOT_AT_PICKUP`,
`NOT_AT_DROPOFF`, `TOO_FAST`, `NOT_STATIONARY`. The first valid stationary
observation writes `ARRIVED_PICKUP`/`ARRIVED_DROPOFF` at proof start;
completion writes `PICKUP_COMPLETE`/`DROPOFF_COMPLETE` at the 360-interval
boundary with stable event IDs `pickup-arrived:<requestId>`,
`pickup-boarded:<requestId>`, `dropoff-arrived:<requestId>` and
`dropoff-complete:<requestId>`. Dropoff completion releases the exact claim
through the lifecycle (`COMPLETED`); lifecycle refusal errors (for example a
missing claim) propagate without committing local proof/completion state. A
ride cannot complete pickup or dropoff twice: retained completions (FIFO 128)
return the same transition and `release` with `duplicate: true` and emit no
second event or release.

API: `evaluate()`, `getProof(rideId, stage)`, `tick()`, `stats()`,
`reset({ tick, preserveStats })`, `dispose()`. Exported constants/helpers:
`createPickupDropoffGates()`, `pickupDropoffEventId()`,
`PICKUP_DROPOFF_VERSION`, `PICKUP_DROPOFF_SCHEMA_VERSION`,
`PICKUP_DROPOFF_UNITS`, `PICKUP_DROPOFF_TICK_HZ`, `PICKUP_DROPOFF_STAGES`,
`PICKUP_DROPOFF_STAGE_LIST`, `PICKUP_DROPOFF_RULES`,
`PICKUP_DROPOFF_STATUSES`, `PICKUP_DROPOFF_REASONS`,
`PICKUP_DROPOFF_EVENT_KINDS`, `PICKUP_DROPOFF_EVENT_NAMES`,
`PICKUP_DROPOFF_LIMITS`, `PICKUP_DROPOFF_ERROR_REASONS`,
`PickupDropoffError`. Limits: 64 active proofs, 128 retained
boardings/completions, 128 cached observations, 256 polygon vertices, 512 code
units per identity.

---

## 8. ETA and certified progress

`Status: Implemented in base` — pure module `src/sim/eta-progress.js` (PBI 318)
over the PBI 316 ride lifecycle, PBI 300 lane graph/planner and PBI 313
service-zone anchors; evaluated live per active ride by
`src/sim/taxi-service.js` (PBI 321) and exposed through `etaForRide()` and the
service/panel read models.

ETA turns the stored assignment routes and ride state into an estimate with a
declared interval and a forward-only certified progress value. ETA is not a
guarantee; missing/stale/blocked routes produce a closed reason, never a
fabricated `0 s`.

### 8.1 Planned time and service states

- A route is a sequence of directed lane segments. Each lane's free-flow time is
  `lengthM / max(speedLimitMps, 1)`.
- The planner's `costSeconds` (including turn/continuation/traffic penalties) is
  distributed proportionally across the stage lanes:
  `scale = costSeconds / Σ freeFlowTime`, `plannedLaneTime = freeFlowTime × scale`.
- Real gaps between consecutive lane polylines (junctions) add distance but no
  planned time, so a position inside a junction stays on route.
- Remaining planned time:

```text
plannedRemainingSeconds =
  (1 − currentLaneFraction) × plannedLaneTime(current)
  + Σ plannedLaneTime(remaining lanes)
```

- Service states and factors:

| Service state | Nominal factor | Min factor | Max factor | Effect |
| --- | ---: | ---: | ---: | --- |
| `FREE_FLOW` | 1 | 0.9 | 1.1 | nominal ETA, ±10% speed interval |
| `CONGESTED` | 0.5 | 0.35 | 0.65 | doubled nominal ETA, wider interval |
| `BLOCKED` | — | — | — | unavailable, reason `SERVICE_BLOCKED` |

```text
etaNominal = plannedRemainingSeconds / nominalFactor
etaMin     = plannedRemainingSeconds / maxFactor
etaMax     = plannedRemainingSeconds / minFactor
```

- `plannedSpeedMps = laneDistance / costSeconds`;
  `speedBasisMps = plannedSpeedMps × nominalFactor`. Instantaneous observed
  speed is validated and reported but never replaces the planned basis: a stopped
  taxi does not produce infinity or turn ETA into a promise.
- A real `costSeconds = 0` route (origin already equals destination lane) is
  valid and yields `0`; a missing route is different and never yields `0`.
- Proposed service-state mapping in the new base: `FREE_FLOW` by default;
  `CONGESTED` when an explicit caller signal says the ride's current region is
  congested (e.g. blocked junction/traffic density threshold); `BLOCKED` only
  by explicit caller state (e.g. health/manual override). Factors are declared
  calibration, not a traffic prediction.

### 8.2 Progress and reprojection

- `traveledDistanceM` is certified distance; `remainingDistanceM = total −
  traveled`; `progressFraction = traveled / total`. Snapshot also reports
  segment index, lane id, segment kind (`LANE` or `CONNECTION`) and segment
  progress.
- Forward-only rule:
  1. Locate the real lane of the position. If that lane appears at the current
     route index or later, project directly (`reprojected: false`).
  2. Otherwise reproject only onto route segments in the forward window
     `[currentIndex, currentIndex + 8]` (max 64 lanes), within lateral tolerance
     **4 m**, and only when the candidate segment is not oriented opposite to
     the real lane direction. A parallel neighbouring lane or junction gap is
     accepted with `reprojected: true` and `offRouteDistanceM`.
  3. A real lane with no candidate yields `OFF_ROUTE`; a position with no real
     lane and no route segment yields `POSITION_INVALID`.
  4. Progress is capped: `traveled = max(previousTraveled, newTraveled)`. A
     delayed/rearward observation cannot reduce progress and never jumps to an
     earlier or ambiguous later occurrence.
- A position behind certified progress is refused (`OFF_ROUTE`) and keeps
  progress; ETA is unavailable for that tick. `PICKUP`/`DROPOFF` arrival is
  reported as `ARRIVED` with progress `1`, remaining distance `0`, ETA `0`
  without inventing a route.

### 8.3 Closed ETA reasons and freshness

| Reason | When |
| --- | --- |
| `ROUTE_MISSING` | stage has no route, a lane is missing or not a real `TAXI` lane |
| `ROUTE_STALE` | planner inputs changed after creation; stored route no longer matches current plan or lane sequence is disconnected |
| `ROUTE_INVALID` | negative/non-finite cost, geometry without planned time |
| `POSITION_INVALID` | position on no real lane and not near a forward route segment |
| `OFF_ROUTE` | position on a real lane not on current/forward route |
| `SERVICE_BLOCKED` | caller declared service blocked |
| `STALE_TICK` | tick lower than last observed or lifecycle tick |
| `WRONG_RIDE` | ride does not exist |
| `FOREIGN_VEHICLE` | observed taxi is not the ride's claimed taxi |
| `RIDE_TERMINAL` | ride is terminal |

For `ROUTE_MISSING`/`ROUTE_STALE`/`ROUTE_INVALID`, route fields are `null`
including remaining distance (never `0 s`). For `OFF_ROUTE`/`POSITION_INVALID`/
`SERVICE_BLOCKED`, total and last certified progress remain readable, but
`etaSeconds` is `null` and progress does not advance.

Freshness: ETA captures planner input signatures at creation (`graphVersion`,
`costVersion`, `blockedSignature`, `trafficSignature`); any later change yields
`ROUTE_STALE`. On stage load the planner is queried again for the exact stage
(pickup route from its first lane to pickup zone; trip route from pickup zone to
dropoff zone); not `READY`, different lane sequence or different cost ⇒
`ROUTE_STALE`. The lifecycle never retargets an active ride; a real reroute is a
new assignment with a new route and progress starting at zero.

Limits: 64 active estimates, 256 lanes per route, 512 code units per identity,
reprojection window 8 lanes (max 64), lateral tolerance 4 m. Terminal rides
release route/progress immediately; a bounded last estimate remains for the
panel. `reset({ preserveStats })` clears routes/progress/estimates/tick, rebases
planner signatures and restores initial service state.

### 8.4 Implemented contract (PBI 318)

`createEtaProgress({ lifecycle, graph, planner, serviceZones?, tick?,
serviceState?, reprojectionWindowLanes? })` is a pure `createX` factory:

- `lifecycle` (PBI 316 FSM port): `getRide(rideId)` and optional `tick()`.
- `graph` (PBI 300 lane graph): `lane()`, `locateLane()`, `projectOnLane()`,
  `connection()` (and `lanes()` for exact nearest-lane projection).
- `planner` (PBI 300 route planner): `findRoute()` and `signatures()` (or the
  `graphVersion`/`costVersion`/`blockedSignature`/`trafficSignature` getters).
- `serviceZones?` (PBI 313 port): `anchor(zoneId)`; used to re-plan the trip
  stage from the real pickup zone anchor. When omitted, the stored trip route's
  `originLaneId` (or first lane) is used.
- Options: initial `tick` (default 0, raised to the lifecycle tick),
  `serviceState` (default `FREE_FLOW`), `reprojectionWindowLanes` (default 8,
  valid 1..64). Unknown options/fields throw `EtaProgressError` with closed
  reason codes.

`evaluate({ rideId, taxiId, tick, x, z, y?, heading?, headingRad?, speedMps?,
serviceState? })` returns a frozen snapshot. `y` defaults to 0; `heading` and
`headingRad` are mutually exclusive; `speedMps` is validated and reported as
`observedSpeedMps` but never used to replace the planned basis. Observation
`serviceState` overrides the module service state for that call. Stage is
derived from the ride state: `TO_PICKUP`/`PICKUP` use `pickupRoute`,
`TO_DROPOFF`/`DROPOFF` use `tripRoute`.

Check order: observation validation (throws) → tick freshness
(`STALE_TICK` when below module last tick, lifecycle tick or `ride.updatedTick`)
→ ride existence (`WRONG_RIDE`) → claimed taxi (`FOREIGN_VEHICLE`) → terminal
(`RIDE_TERMINAL`, releases active estimate) → arrived state (`PICKUP`/`DROPOFF`
returns `ARRIVED`) → route structure/cost (`ROUTE_MISSING`, `ROUTE_INVALID`) →
active estimate planner-signature freshness (`ROUTE_STALE`) or stage load
(connectivity `ROUTE_STALE`, exact-stage planner query `ROUTE_STALE`, stored
route signature mismatch `ROUTE_STALE`) → blocked service (`SERVICE_BLOCKED`)
→ position projection (`OFF_ROUTE` / `POSITION_INVALID`) → `AVAILABLE`.
Non-stale results advance the module tick; stale ticks do not. Foreign/wrong
observations do not mutate another ride's active estimate or progress.
`ARRIVED` reports `etaSeconds`/`etaMin`/`etaMax` 0, `progressFraction` 1,
`remainingDistanceM` 0 and null route/segment fields without inventing a route.
`ROUTE_MISSING`/`ROUTE_STALE`/`ROUTE_INVALID` report null route fields including
`remainingDistanceM`, `laneDistanceM`, `routeCostSeconds` and progress.
`OFF_ROUTE`/`POSITION_INVALID`/`SERVICE_BLOCKED` keep `totalDistanceM`,
`laneDistanceM`, `junctionDistanceM`, `routeCostSeconds`, last certified
`traveledDistanceM`/`remainingDistanceM`/`progressFraction` and segment fields
readable, with null ETA/planned times and no progress advance.

Snapshot fields: `version`, `schemaVersion`, `status` (`AVAILABLE`, `ARRIVED`,
`UNAVAILABLE`), `reason`, `rideId`, `requestId`, `taxiId`, `state`, `stage`
(`PICKUP`/`DROPOFF`), `tick`, `serviceState`, `etaSeconds` (nominal),
`etaMin`, `etaMax`, `plannedRemainingSeconds`, `plannedSpeedMps`
(`laneDistanceM / routeCostSeconds`, null when cost 0), `speedBasisMps`,
`observedSpeedMps`, `routeCostSeconds`, `laneDistanceM`, `junctionDistanceM`,
`totalDistanceM`, `traveledDistanceM`, `remainingDistanceM`,
`progressFraction`, `segmentIndex`, `laneId` (null for `CONNECTION`),
`segmentKind` (`LANE`/`CONNECTION`), `segmentProgress` (fraction 0..1),
`reprojected`, `offRouteDistanceM`, `detail`. Planned lane times use
`freeFlowTime = lengthM / max(speedLimitMps, 1)` scaled by
`costSeconds / Σ freeFlowTime`; connection gaps add 3D distance but zero
planned time. `segmentIndex` is `2 * laneIndex` for `LANE` and
`2 * laneIndex + 1` for the connection after that lane. Projection uses true
point-to-polyline distance; direct projection requires the real lane at the
current or a later route index (`reprojected: false`); a lane repeated earlier
and later is ambiguous and refused `OFF_ROUTE`; reprojection scans forward
window lane and connection segments within `4 m` and rejects candidates more
than 90° opposite to the located lane direction (or observation heading when no
real lane exists). A real lane with no candidate is `OFF_ROUTE`; no real lane
and no candidate near an earlier route segment is `POSITION_INVALID`; near an
earlier segment or behind certified progress is `OFF_ROUTE`. Forward progress
is `max(previous, new)`.

API: `evaluate()`, `getEstimate(rideId)` (active read model),
`lastEstimate(rideId)`/`lastEstimates()` (bounded 128 snapshots for panels,
including terminal/arrived results after active release), `referenceDuration(
rideId)` (`{ rideId, requestId, taxiId, state, stage, pickupCostSeconds,
tripCostSeconds, totalCostSeconds, stageCostSeconds }` read model for tariffs,
null when ride/costs unavailable), `setServiceState(state)`, `serviceState()`,
`signatures()` (current planner signatures), `baselineSignatures()` (rebased on
factory creation/reset), `tick()`, `stats()`, `reset({ tick?, preserveStats? })`
(clears active/last estimates, sets tick to `tick ?? 0`, restores initial
service state, rebases planner signatures; preserves counters only when
`preserveStats: true`), `dispose()` (idempotent; never mutates the lifecycle or
planner). Exported constants: `ETA_PROGRESS_VERSION`,
`ETA_PROGRESS_SCHEMA_VERSION`, `ETA_PROGRESS_UNITS`, `ETA_PROGRESS_TICK_HZ`,
`ETA_PROGRESS_STATUSES`, `ETA_SERVICE_STATES`, `ETA_SERVICE_FACTORS`,
`ETA_PROGRESS_REASONS`, `ETA_PROGRESS_RULES`, `ETA_PROGRESS_LIMITS`,
`ETA_PROGRESS_ERROR_REASONS`, `EtaProgressError`. Limits: 64 active estimates,
128 retained last estimates, 256 lanes per route, 512 code units per identity,
8-lane configurable reprojection window (max 64), 4 m tolerance. The module is
pure CPU: no wall clock, DOM, Three.js, timers or unseeded randomness.

---

## 9. Passenger representation and world markers

`Status: Implemented (PBI 319/321)` — pure read model in
`src/sim/passengers.js` and pooled Three.js layer in `src/world/taxi-markers.js`,
composed in `src/main.js`; since PBI 321 the passenger read model is attached to
the live ride lifecycle and synced every 120 Hz tick by
`src/sim/taxi-service.js` from real AUTO/MANUAL/LEARNING rides, with the HUD
strip and world markers reflecting the active ride. The projection stays
side-effect free and the marker layer remains render-only.

The passenger is a read-model-driven representation, not a physical pedestrian
system in V1. A simple character or indicator is allowed; style learning must
never depend on passenger animation or meshes.

### 9.1 Phase, occupancy, visibility, markers

| Real ride state | Passenger phase | `occupancy` | `passengerVisible` | Markers |
| --- | --- | ---: | --- | --- |
| `TO_PICKUP` | `WAITING_PICKUP` | 0 | `false` | `PICKUP` (`P`) |
| `PICKUP` | `BOARDING` | 0 | `true` | `PICKUP` (`P`), `PASSENGER` (`S`) |
| `TO_DROPOFF` | `ONBOARD` | 1 | `true` | `DROPOFF` (`D`) |
| `DROPOFF` | `DROPPING_OFF` | 1 | `true` | `DROPOFF` (`D`) |
| `COMPLETED`/`FAILED`/`CANCELLED` | `NONE` | 0 | `false` | none |
| no active ride | `NONE` | 0 | `false` | none |

- `passengerVisible` means the V1 representation exists: at the real pickup
  anchor during `BOARDING`, and seated in the claimed taxi during `ONBOARD`/
  `DROPPING_OFF`. No separate marker is invented inside the car.
- Marker positions come from the real zone anchor (`pickupZoneId` /
  `dropoffZoneId` → zone anchor). Marker ID is stable `(rideId, role)`, not an
  array index or mesh index. Roles that leave the phase are removed; the role
  persisting across a phase change keeps its identity.
- Missing zone/anchor yields omission `ZONE_MISSING`/`ANCHOR_MISSING` with the
  real zone id; the marker is omitted, accessibility text names the reason, and
  no zero/interpolated/fabricated position is used.
- A ride belonging to another taxi is foreign: no passenger, no markers.
- Projection is side-effect free: no lifecycle mutation, no dispatcher read, no
  release, no telemetry/opportunity/event creation. `DROPPING_OFF ≠ COMPLETED`.
- Reset: a `NONE` frame has `reset: true` and produces at most one `clear()`;
  a subsequent empty `NONE` writes nothing. Terminal rides keep their final
  text; a lifecycle reset yields a frame without `rideId`.

### 9.2 New-base rendering

- Markers are world-space sprites/billboards or reused `props` pack meshes
  (`Sector`/`Goal` exist in the base props pack) built once by
  `createTaxiMarkers(scene, ...)` and updated per frame; no per-frame mesh or
  material creation.
- A marker behind the camera is hidden, never moved to an invented screen/world
  coordinate. Markers respect HUD hide/photo studio/cinema visibility rules.
- Optional passenger indicator: simple mesh or reused low-LOD character geometry
  anchored at the ride's seat/anchor; it does not create collision bodies,
  pedestrians, AI, or audio sources in V1.
- Limits: 2 markers per frame, 2 omissions, 5 accepted commands per frame, 512
  code units per identity, 64 per short label, 1024 per accessible text, 0
  V1 pedestrian actors.

### 9.3 Implemented contract (PBI 319)

`createPassengerState({ lifecycle?, serviceZones, tick?, sessionId?, taxiId? })`
in `src/sim/passengers.js` is a pure `createX` factory over the PBI 316
lifecycle read port (`activeRides()`, optional `getRide()`/`terminalRides()`/
`stats()`) and PBI 313 service-zone port (`zone()`, `anchor()`).
`sync(tick | { tick?, sessionId?, taxiId?, rideId? }, options?)` returns a
frozen frame with `phase` (`WAITING_PICKUP`/`BOARDING`/`ONBOARD`/`DROPPING_OFF`/
`NONE`), `occupancy`, `passengerVisible`, `phaseText`, `markerSummary` (`P`/
`P+S`/`D`/empty), `markers`, `omissions`, `indicator`, `reset`/`resetReason`,
terminal `finalText`/`terminalState` and `accessibleText`. Marker IDs are
`passengerMarkerId(rideId, role)` (`passenger-marker:<role>:<rideId>` or a
bounded deterministic hash); marker positions come only from real zone
anchors. Missing zones/anchors produce frozen `ZONE_MISSING`/`ANCHOR_MISSING`
omissions with the real zone id and no position field. `projectPassengerRide()`
projects a single ride record without side effects; `taxiId` focus turns
other-taxi rides foreign (`phase: NONE`, no passenger/markers). Duplicate active
rides for the same taxi/request/assignment are ignored deterministically
(lowest `rideId` wins, counted in `duplicatesIgnored`). The first `NONE` frame
after activity, an explicit `reset({ tick, reason? })`, a session change
(`setSessionId`/`sync({ sessionId })`) or a lifecycle reset counter change emits
`reset: true` once; terminal rides retain `finalText` and `rideId` until a
lifecycle reset yields a frame without `rideId`, and subsequent empty `NONE`
frames write nothing. API: `sync()`, `reset()`, `frame()`, `setLifecycle()`,
`setServiceZones()`, `setSessionId()`, `setTaxiId()`, `projectRide()`, `tick()`,
`stats()`, `dispose()`.

`createTaxiMarkers(scene, options?)` in `src/world/taxi-markers.js` builds the
fixed pool once (two procedurally textured sprite slots for `P`/`S`/`D` and one
low-LOD passenger indicator, no asset pack additions) and exposes `group`,
`update(frame, camera, { visible?, subject? })`, `clear()`, `stats()`,
`snapshot()` and `dispose()`. Updates mutate only pooled transforms/visibility
and never create Three.js resources; the pure controller
`createPassengerMarkerPool(backend, options?)` in `src/sim/passengers.js`
reuses marker slots by stable ID, enforces the 5-command frame budget, hides
behind-camera markers at their real anchor and hides the taxi indicator when no
real taxi subject pose is supplied. `src/main.js` syncs `sim.passengers` on the
fixed 120 Hz tick, updates `sim.passengerMarkers` render-only in `sync(dt)` with
HUD/photo/cinema visibility, resets on the Home scenario reset, and exposes
`sim.passengers`/`sim.passengerMarkers` plus `sim.data().passenger*` fields;
the base HUD paints the active passenger phase/occupancy strip from the read
model. Since PBI 321 `src/sim/taxi-service.js` drives this projection from the
live AUTO/MANUAL/LEARNING ride lifecycle and syncs it every 120 Hz tick; the
shared read model follows the canonical active ride (with optional explicit
`setTaxiId()` focus) and shows `NONE` when no ride is active or after reset.

---

## 10. Player takeover, manual trip, live composition and autopilot

`Status: Implemented (PBI 347)` — PBI 321 implements the live composition,
selected-taxi takeover/manual driving/return, recovery and scenario reset in
`src/sim/taxi-service.js` and `src/main.js`; PBI 347 adds the fleet/rides
panel (`src/ui/fleet-panel.js`), read-only mode/ride/ETA HUD
(`src/ui/taxi-hud.js` + `src/ui/hud.js`) and minimap/atlas markers with
active-ride fast-travel lock (`src/ui/atlas.js`). Remaining limitations:
civilian-row takeover is refused by the taxi-service port with `NOT_TAXI`
(selectable as camera target only), the panel uses the host modal pause, and
learned-profile consumption/persistence remain planned. (Base `pursue`
autopilot stays race-demo-only; takeover uses the base 120 Hz driver physics
as a provisional class mapping.) Since PBI 362 the HUD owns ride/guidance only
for the taxi matching `playerVehicleId` (other rides stay in the `FLEET RIDES`
chip), the passenger read model focuses the taken taxi, `takeProbe`/`rearView`
preserve the hero car's hidden state while driving a taxi, the driven taxi's
own actor is excluded from collision opponents, and accepting a Fleet takeover
resumes live play even when the panel was opened from PIT LANE.

### 10.1 Live rides composition

- Composes demand queue, dispatcher and live fleet actors (`FLEET.md`).
- Reads the authoritative frame after the world step: tick, each vehicle's
  `{ vehicleId, driverKind, laneId/anchor, blocked, controlMode }` and the single
  `playerVehicleId` (or null).
- Decision cadence: every 12 ticks (10 Hz); maximum 2 assignments and 128 route
  searches per dispatch step. When all taxis are claimed, the step reports
  `NO_TAXI` with zero searches.
- Health facts from fleet health are merged with live block flags with precedence
  `OFFLINE > DAMAGED > BLOCKED > AVAILABLE`; a claimed taxi that becomes
  unavailable is released before dispatch with the closed reason below.
- `keepPlayerClaims: true` is the target composition mode: a player-driven taxi
  keeps its claim and ride, is excluded from new assignments, and can be driven
  to pickup/dropoff by the player. Legacy `false` releases with `CANCELLED`/
  `PLAYER_TAKEOVER`.

| Live cause | Ride state | Ride reason | Dispatcher release |
| --- | --- | --- | --- |
| `BLOCKED` | `FAILED` | `TAXI_BLOCKED` | `FAILED` |
| `DAMAGED` | `FAILED` | `TAXI_DAMAGED` | `FAILED` |
| `OFFLINE` | `FAILED` | `TAXI_REMOVED` | `FAILED` |
| `SCENARIO_RESET` | `FAILED` | `SCENARIO_RESET` | `FAILED` |
| `PLAYER_TAKEOVER` (only when claims are not kept) | `CANCELLED` or `FAILED` at `DROPOFF` | `PLAYER_CANCELLED` / `PLAYER_ABANDONED` | `CANCELLED` / `FAILED` |
| `COMPLETED` | `COMPLETED` | — | `COMPLETED` |

Order on unavailable taxi: close the active ride first at the same tick (so a
release has one real `RideRelease`), then release the claim. Each terminal ride
has exactly one release and one receipt; closed FSM edges make a second closure
impossible.

### 10.2 AI route execution and base autopilot

- `Status: Implemented in base` — `src/sim/autopilot.js` `pursue(model, race,
  car, wet)` is pure pursuit on the active sprint route with curvature-based
  speed target, reading only its arguments. It is used for race demo/showrun; it
  does not follow taxi routes, stop at anchors or learn.
- `Status: Implemented in base` (pure module, PBI 320) — `src/sim/autonomy/taxi-autopilot.js`
  (`createTaxiAutopilot`, tests `tests/taxi-autopilot.test.mjs`, browser probe
  `tools/probe-taxi-autopilot.mjs`) follows an assigned lane route with the
  shared lateral controller and a longitudinal target that decelerates to the
  zone anchor at **2.4 m/s²** with stop tolerance **0.01 m**, stops at the
  anchor and stays stationary while pickup/dropoff dwell requires it (real PBI
  317 gates write the lifecycle events; completion requires the 360-tick dwell).
  No skipped position/teleport at the anchor; route transitions traverse real
  lane/continuation/TURN geometry at the fixed 120 Hz tick. On boarding it
  commands the dropoff route from the current lane through the real planner;
  at terminal it clears the service route and resumes a real ambient route when
  `ambientDestination` is configured. Signals/STOP/priority/yield are evaluated
  through the shared live-rules adapter and behavior FSM; explicit blocked-route
  facts trigger the real blocked-recovery policy and planner reroute/recovery
  reporting (`teleportsVehicle: false`). Since PBI 321 `src/sim/taxi-service.js`
  composes this autopilot live for AUTO rides on the authoritative actor pose
  (rendered through the same fleet actors; no separate mesh or second body) and
  `src/main.js` feeds live block/health facts and the explicit default priority
  sidecar.
- `driver.js` specs exist for Akari R (`index 0`) and Kai GT (`index 1`) only;
  fleet class physics specs are part of the planned transition (`FLEET.md`).
  AI taxis may use the same kinematic lane controller as fleet actors; a
  player-driven taxi uses the 120 Hz driver model for its class and reconciles
  its pose back to the lane graph (below).
- A stuck/blocked actor is a fact from an explicit producer (immobilization
  timer, collision/wall contact, health fact), never silently inferred from
  speed alone.

### 10.3 Takeover and return continuity

- Controls: persisted remappable mode actions (PBI 345 Settings defaults `E`
  take over selected fleet taxi in `MANUAL`, `U` request `LEARNING`, `Z` return
  to `AUTO`; `LEAVE_LEARNING` starts unbound) are host-wired in `src/main.js`
  since PBI 321 for selected/current fleet taxis in free drive without modal
  panels/studio/cinema. PBI 347 host-wires `N` to open the fleet/rides panel,
  with explicit precedence: a mode action remapped onto `N` wins
  (`resolveFleetHostKey`), otherwise `N` opens the panel; the native
  `Fleet/Rides` trigger button and the pause-menu `FLEET / RIDES` row remain
  available. `K` remains the host-owned KPI dialog since PBI 348 and is never
  claimed by the fleet panel; `F2` learning, `F4` missions, `O` settings, `B`
  reset and existing `commands` stay unchanged. Current `M` is mute and `L`/`G`
  are already bound.
- On takeover of an AI actor: read authoritative pose/velocity; freeze actor with
  authority `MANUAL` (or `LEARNING`) at the same tick **without writing pose**;
  move player authority to the same position with matched state — no teleport,
  no second authority. While driven, reconcile the driven pose into the actor
  each tick before the world step so lane occupancy and leaders stay real.
- On return to `AUTO`: project the driven pose onto the lane graph. If still on
  the planned route, keep the route; if off-route, replan to the **same
  destination** and record the replan; only then resume `AUTO`. A pose that
  cannot be projected is refused explicitly, never force-moved. Rides and
  destinations belong to the ride modules; selection/panel never invents a
  `rideId`.
- **One ride across a mode change:** `AUTO → MANUAL → LEARNING → AUTO` keeps
  the same `rideId`/`requestId`/`assignmentId`/claim, zones, routes, costs and
  `startedTick`; pickup/dropoff proofs and dwell ticks are unchanged; returning
  to `AUTO` resumes the same ride state and writes `DROPOFF_COMPLETE` once.
  A mode change never calls `begin`. If the player stays MANUAL/LEARNING after
  delivery, a new segment opens at the completion boundary without changing
  mode.
- **Manual vs learning segments:** Pure control authority, the one `PLAYER`
  seat, six mode transitions and same-tick segment open/close headers are
  implemented in `src/sim/modes.js` (PBI 290); PBI 321 wires live taxi takeover/
  return in `src/main.js` and feeds MANUAL/LEARNING mode segment open/close plus
  20 Hz telemetry samples through `src/sim/taxi-service.js`. PBI 347 adds the
  authoritative HUD mode/ride/ETA strip from the read-only `src/ui/taxi-hud.js`
  projection; full learning-pipeline consumers and persistence remain planned. MANUAL is service telemetry with
  `learningEligible: false`; it never enters learning intake and never publishes
  parameters. LEARNING is eligible only from an explicit host eligibility fact;
  a closed eligible segment publishes only the parameter keys the host actually
  observed in that segment (intersection with the 24 initial learning targets);
  unobserved parameters are reported as unobserved and profile values/proofs are
  never written by the trip itself. New base has no driving-profile/learning
  system yet; this is target behavior once one exists.
- Segment close reasons: `RETURN_TO_AUTO`, `MODE_CHANGE`, `RIDE_COMPLETED`,
  `VEHICLE_SWITCH`, `SHUTDOWN`. Segment samples bounded (32 per segment
  proposed); telemetry never learns from MANUAL.
- Deterministic accepted ticks: a step accepts exactly `currentTick + 1`; a mode
  intent applies at `tick + 1`; any other tick is `TICK_NOT_NEXT`/`TICK_NOT_CURRENT`;
  pause is not time (a suspended controller rejects intents/steps; paused wall
  time never becomes ticks).
- **Handover continuity bounds** (measured, never repaired/clamped/teleported):

| Channel | Bound (dt = 1/120 s) |
| --- | --- |
| position | `max(speedBefore, speedAfter) × dt + 1e-3 m` |
| heading | `max(yawRateBefore, yawRateAfter) × dt + 1e-3 rad` |
| velocity | `12 m/s² × dt + 1e-3 m/s` (exempt only for declared real collision; magnitude still reported) |
| yaw rate | `12 rad/s² × dt + 1e-3 rad/s` (same collision exemption) |
| drivetrain direction | exact equality |
| damage | exact equality |

  Command step between last manual command and first autonomy target is compared
  channel-wise (`gas/throttle`, `brake`, `steer`, `handbrake`) against
  `maximumCommandStepPerTick = 0.5` per accepted tick (legacy constant; verify
  calibration at 120 Hz). Excess is reported (`EXCEEDS_BOUND`) and not clamped;
  the driver/controller remains the command arbiter. A physical mismatch is
  reported as `STATE_CONTINUITY_VIOLATION` with `statePreserved: false` and
  enumerated violations; the caller treats it as a contract failure. Return to
  `AUTO` while off the graph raises an explicit blocked recovery decision, never
  a silent teleport.

### 10.4 Learning integration

`Status: Partial`

- PBI 321 records live MANUAL/LEARNING fleet-taxi segments and 20 Hz telemetry
  samples (mode transition open/close, vehicle class, pose, input, ride phase)
  through `src/sim/taxi-service.js`; the learning-eligible flag is frozen from
  the host fact at segment open and MANUAL stays ineligible. There is still no
  live learned-profile consumer, estimator job or profile application wired
  into taxis and no durable segment/profile persistence; pure immutable profile
  store/activation/barrier primitives exist in `src/sim/profiles.js` (PBI 296)
  but are not composed into taxis. Showrun autopilot is fixed pure pursuit;
  drift scoring and race times are not learning evidence.
- Target: learning consumes only closed, eligible LEARNING segments from real
  observed telemetry by the host; MANUAL segments and replay/isolated experiments
  never train or write profile versions. A profile activation affects new
  vehicles/civilians via the fleet registry `appliedProfileVersion`; existing
  vehicles keep their reference until explicit update/atomic activation.
- Profile reset/import does not erase commercial history; style changes never
  rewrite economics (see [ECONOMY.md](ECONOMY.md)).

### 10.5 Implemented live composition contract (PBI 321)

`src/sim/taxi-service.js` exports `createLiveTaxiService(options)`,
`deriveDefaultPriorityPolicy(map)`, `classifyHostModeAction(action)`,
`TAXI_SERVICE_VERSION`,
`TAXI_SERVICE_SCHEMA_VERSION`, `TAXI_SERVICE_UNITS`, `TAXI_SERVICE_TICK_HZ`,
`TAXI_SERVICE_DEFAULTS`, `TAXI_SERVICE_REASONS` and `TaxiServiceError`. The
factory is pure CPU (no DOM/renderer/wall clock/random) over an explicit fleet
port (live `fleetActors` in `src/main.js` or a deterministic test port), the
fleet registry and the PBI 313 service-zone domain; it never owns a second
simulation loop, actor store, passenger read model or economy ledger.

- `step(tick, { modeStep, playerPose, playerInputs })` advances exactly one
  authoritative tick: manual pose reconciliation, live health/block facts,
  demand admission, 12-tick dispatch, ride begin, AUTO autopilot execution or
  MANUAL/LEARNING gate observation on the authoritative actor pose (same gate
  instance and 0.3 m/s / 360-tick dwell rules in all modes, with pickup/dropoff
  dwell continuity across mode changes), ETA/progress evaluation, terminal
  settlement, passenger read-model sync and 20 Hz MANUAL/LEARNING telemetry.
- `driveManual(vehicleId, pose)` supplies the host-driven pose for the next
  step; `takeover(vehicleId, { mode, tick })` and `returnToAuto(vehicleId,
  { tick })` change mode through the fleet port while preserving the same
  `rideId`/`requestId`/`assignmentId`/claim, zones, routes/costs, passenger and
  `startedTick`. In `src/main.js` a host takeover binds a provisional
  `createDriver(classId === 'compact' ? 1 : 0)` seeded at the actor's exact pose
  with the first tick skipped to avoid a jump, reconciles the driven pose into
  the fleet actor each tick, and moves player authority back to the hero car on
  return; there is still one `PLAYER` seat.
- `recoverVehicle(vehicleId, { tick, pose?, safePoint? })` validates a safe lane
  placement (within 12 m) and, when a ride is passenger-carrying, closes it
  exactly once as `FAILED` / `RECOVERED_WITH_PASSENGER` with zero net revenue;
  a passenger-less ride remains active when a feasible route exists; repeating
  recovery at the same state closes nothing more. Host `recover()` and Home
  reset use the completed tick (`simTick - 1`) for freshness.
- `resetScenario({ tick, stats, profiles })` composes the fleet-health reset
  with live lifecycle/dispatcher/demand/gates/ETA/passenger/autopilot cleanup:
  active rides close with `SCENARIO_RESET`, claims release, service poses/
  actions/autopilots are cleared, reset rides are not settled (no invented
  revenue) and already-settled revenue is preserved; a second reset at the same
  tick closes nothing and keeps structural state, and the Home key calls it.
- Tariff quotes are frozen at assignment from the real planned route distance/
  cost and the ledger settles terminal rides once (COMPLETED collection; FAILED
  full refund yielding zero net revenue; `SCENARIO_RESET` skipped), with
  totals exposed through `stats()`.
- Read models and debug handles: `readModel()`, `activeRides()`,
  `rideForTaxi(taxiId)`, `claimForTaxi(taxiId)`, `etaForRide(rideId)`,
  `events()`, `stats()`, `dispose()`; `src/main.js` also exposes
  `sim.requestModeAction(action)`, `sim.taxiService`, `sim.taxiDrive` and
  `sim.data().taxiRidesActive`/`taxiMode`/`taxiRevenueMinorUnits` alongside the
  existing passenger/marker fields.
- Live calibration and honest limitations: the host uses a deterministic
  8-window x 1-request x 600-tick demand plan (first spawn tick 120) to keep the
  frame budget; `ride-demand`'s default remains 8 x 8. The live priority policy
  is an explicit derived UNSIGNALIZED sidecar (X-before-Z/straight-before-turn
  conflicts) for grid intersections. Vehicle-class physics for host takeover is
  the provisional hero `createDriver` mapping (no class catalog yet); taxis
  already past a same-lane pickup anchor are filtered out by the service
  position selection (`ANCHOR_BEHIND` limitation of the single-lane autopilot
  route rather than a loop reroute); the shared passenger read model follows
  the canonical active ride or explicit focus taxi. PBI 347 composes the
  fleet/rides panel, read-only mode/ride/ETA HUD strip and minimap/atlas
  markers over these same read models (`src/ui/fleet-panel.js`,
  `src/ui/taxi-hud.js`, `src/ui/hud.js`, `src/ui/atlas.js`); civilian takeover
  returns the real `NOT_TAXI` refusal, while durable persistence, reviews/KPI/
  company composition and a full learning-pipeline consumer remain planned.

---

## 11. HUD, minimap, atlas and panels

`Status: Implemented (PBI 347)` — base HUD/minimap/atlas and PBI 319 passenger
world markers exist; PBI 347 adds `src/ui/taxi-hud.js` (`createTaxiHudService`,
`projectTaxiHud`, `normalizeEtaForHud`, `projectFleetMarkerLayer`),
`src/ui/fleet-panel.js` and their HUD/minimap/atlas consumption in
`src/main.js` (`api.taxiHud`, `api.fleetUi`, `api.fleetPanel`).

### 11.1 Ride HUD (implemented)

- Shows active ride phase and objective (`Pickup` / `Dropoff`), pickup/dropoff
  zone label, ETA with interval (`etaMin–etaMax`), certified progress
  (`progressFraction`), and an explicit unavailable reason when ETA is null.
- `ETA ARRIVED` is shown as `At passenger` / `At destination`; never `0 s` for a
  missing or blocked route.
- Shows authoritative control mode (`AUTO`/`MANUAL`/`LEARNING`), PLAYER seat
  kind/id, passenger state `P`/`P+S`/`D` consistently with markers, occupancy
  phase text and taxi service status (active rides, claims, pending demand,
  health consistency, or explicit unavailable reasons). No active ride renders
  `NO ACTIVE RIDE` and `ETA: no active ride`; the base canvas layout and PBI 319
  passenger strip stay compatible.
- HUD reads use `taxiHud.readForHud()` from `src/ui/hud.js` only while the HUD
  is visible, throttled to one fresh domain read per 12 fixed ticks (10 Hz at
  120 Hz); between reads the frozen projection is reused. Drift/race/finish
  overlays keep precedence in race modes; no second loop or listener is added.
- Implemented base HUD contract stays: `createHud(app, options)` canvas 2D,
  `panel()` builds the pause menu rows (including `FLEET / RIDES` on `N`),
  `hud.key(k)` handles keyboard navigation.

### 11.2 Minimap and atlas (implemented)

- `Status: Implemented in base`: circular minimap in `src/ui/hud.js` draws
  nearby traffic (`ui.vehicles`) and race rivals, route gates; route line,
  player arrow, districts. North-up atlas (`src/ui/atlas.js`) draws districts,
  routes, landmarks, fast travel, with `Tab` toggle; fast travel is only allowed
  in free drive.
- `Status: Implemented (PBI 347)`: minimap and atlas draw the read-only marker
  layer from `src/ui/taxi-hud.js`: authoritative fleet `T` (taxi) / `C`
  (civilian) markers with selected/PLAYER-seat/active-ride highlights and real
  zone-anchor passenger `P`/`S`/`D` markers; missing anchors stay explicit
  omissions and never invented coordinates. The minimap reuses the cached HUD
  projection (falling back to legacy `ui.vehicles` dots only if the projection
  is absent); atlas markers refresh when the map opens and after selection,
  costing zero while closed.
- Atlas marker clicks select only the camera target through
  `sim.selectFleetVehicle` (no authority/ride/mode write). Fast travel while a
  ride is active does not teleport the taxi/passenger/claim: landmark/gate/Home
  travel and map clicks are refused with `ACTIVE_RIDE_LOCK` and the map shows
  `FAST TRAVEL LOCKED`; race locking is preserved. `atlas.stats()` exposes
  marker/lock/refusal counters (`lockReason: 'ACTIVE_RIDE'`).

### 11.3 Fleet/rides panel (implemented)

- `src/ui/fleet-panel.js` mounts one accessible `role="dialog"` on the PBI 336
  host via a native `Fleet/Rides` trigger (`#fleet-trigger`) and host-owned `N`
  hotkey (a mode action remapped onto `N` wins; `K` stays KPIs).
- Read-only projection of authoritative `fleetActors.list()`,
  `taxiService.readModel()`/`claimForTaxi()`/`stats()` and `passengers.frame()`,
  updated at ≤10 Hz only while open through the host refresh gate; closed
  refresh returns `SKIPPED_CLOSED` with zero reads/renders/global listeners and
  no second store, ledger or simulation mutation.
- Lists **all** taxis and civilians with stable `vehicleId`, `driverKind`,
  control mode (`AUTO`/`MANUAL`/`LEARNING`), ride stage, pickup, destination,
  ETA estimate, speed, applied profile, health/block reason. Sorting by
  `vehicleId` is stable.
- Filters: All / Available / In ride / Blocked, applied before sorting. Row of
  the selected camera target and row of the `PLAYER` seat remain visible in
  every filter, marked "kept by filter", never duplicated.
- `PLAYER` seat is unique at any tick (max 1). Clicking a row or Enter/Space on
  its native button calls the selection port only; explicit takeover/release
  buttons send host intents to `taxiService.takeover`/`returnToAuto` with
  `nextTick`, show real result/refusal codes, and close the panel only on
  acceptance so the command applies at the next tick. Civilian rows refuse
  takeover with `NOT_TAXI`.
- Accessibility: native `type="button"` controls with `aria-pressed` filter/row
  state and full accessible labels; dialog focus enters the panel, Tab/Shift+Tab
  trapped, Escape closes and restores focus; no `window`/`document` listeners
  besides the host key binding in `main.js`; panel open pauses simulation per
  host pause policy (`tests/fleet-ui.test.mjs`, `tools/probe-fleet-ui.mjs`).
- Limits: 110 vehicles/rows/markers per frame (registry cap 70, headroom for
  extensions), 10 Hz refresh, 0 global listeners, 1 `PLAYER` seat.

---

## 12. Fleet health interaction (summary)

Full model in [FLEET.md](FLEET.md). Taxi-relevant consequences:

| Fact | Health state | Release without ride | Ride terminal reason with ride |
| --- | --- | --- | --- |
| `TRAFFIC_BLOCK` / `IMMOBILIZATION` | `BLOCKED` | `TAXI_BLOCKED` | `FAILED` / `TAXI_BLOCKED` |
| `COLLISION_DAMAGE` | `DAMAGED` | `TAXI_DAMAGED` | `FAILED` / `TAXI_DAMAGED` |
| `SERVICE_WITHDRAWN` | `OFFLINE` | `TAXI_REMOVED` | `FAILED` / `TAXI_REMOVED` |
| `RECOVERY` / `SERVICE_RETURNED` | `AVAILABLE` | — | never resurrects or retargets |

Health applies facts before dispatch, closes any active ride first, releases any
remaining claim, then records health. Health never infer damage from speed/renderer.

---

## 13. Scenario reset

`Status: Partial` — pure reset orchestration is implemented in
`src/sim/fleet-health.js` (PBI 309) and composed live by
`taxiService.resetScenario(...)` from the Home scenario reset in `src/main.js`
(PBI 321: closes active rides with `SCENARIO_RESET`, releases claims, clears
autopilots/actions/service poses, resets gates/ETA/passengers, invents no
revenue, idempotent at the same tick). **PBI 352** adds the separate pure
session operation layer `src/core/session-operations.js` over injected real
ports (`tests/recovery-reset.test.mjs`): recovery validates a zero-collider
safe point (`NO_SAFE_POINT`), moves one controlled vehicle with zero ticks to
mobility, closes an Academy passenger ride exactly once as terminal
`FAILED`/`RECOVERED_WITH_PASSENGER` with zero net revenue and one
service/review application (second `R` `IDEMPOTENT` closes nothing), keeps a
passenger-less feasible ride active, leaves Chaos ride invalidation to the
challenge, refuses `XP_WITHDRAWN`/`PROGRESS_MUTATED`, and composes fresh-city
reset (staged durable `SCENARIO_RESET` checkpoint before world commit, ride/
segment/challenge closure once with `SCENARIO_RESET`, `WORLD_RESET` job
invalidation, zero invented revenue) and barrier-only style restore. Live
`src/main.js` composition and menu/UI reset/recovery flows beyond the existing
Home/`R` hooks remain planned.

`reset({ tick, stats: 'RESET'|'PRESERVE', profiles: 'RESET'|'PRESERVE' })`
rewinds the scenario coherently, monotonic tick preserved:

1. Validate tick before mutating.
2. Close each active ride with `SCENARIO_RESET` (a ride whose claim already
   vanished is reported in `discardedRides` with `CLAIM_MISSING`, not hidden).
3. Release remaining claims with `FAILED`.
4. Reset lifecycle, dispatcher, demand queue/schedule cursor and ETA progress/
   estimates.
5. Reset profiles per policy (`controlMode` untouched); health always returns
   `AVAILABLE`; history and stats per policy.
6. Economics boundary: rides closed by reset with `SCENARIO_RESET` are not
   settled into revenue/reviews (explicit limitation, no invented fare); already
   settled history is untouched (see ECONOMY.md).

A second reset at the same tick yields zero closed rides/claims/health clears and
the same structural state. Next scenario reuses the same semantic request/
assignment/ride IDs without stale cached ETA or duplicate assignments.

---

## 14. Acceptance behavior

Deterministic CPU tests must run without DOM/Three.js (pure modules supplied a
fixed tick and scene-free inputs, like `createRace(null)`):

1. **Demand:** deterministic plan from seed; window order independent; stable
   IDs; real zones; invalid zones/access/same-zone/no-route rejected; queue
   limit 64 with `REJECT_NEWEST`; stale tick rejected; reset rewinds cursor/queue.
2. **Dispatch:** real route cost at assignment; both legs replanned; blocked/
   damaged/offline/player-driven/civilians never assigned; tie goes to lower
   `vehicleId` regardless of order; budget exhaustion assigns nothing; FIFO head
   blocking; unique claims; every release reason yields the correct next status;
   reset allows redispatch without duplicates.
3. **FSM:** full path `TO_PICKUP → PICKUP → TO_DROPOFF → DROPOFF → COMPLETED`
   with exact claim release; every illegal edge rejected; terminal without claim
   refused; closed reasons; event idempotency and conflict; stale tick; selecting
   another taxi/vehicle never cancels/moves a ride; snapshot/restore active only.
4. **Pickup/dropoff:** boundary-inclusive polygon; wrong zone/outside/too fast
   rejected; dwell completes at exactly 360 intervals at 120 Hz (not 359);
   exit/speed/displacement/gap/stale tick resets proof; same-tick repeat not
   double-counted; replay after completion returns duplicate; manual == auto.
5. **ETA:** planned time distribution reproduces stored `costSeconds`; service
   state factors and interval; forward-only progress; parallel-lane/junction
   reprojection; behind-progress refusal; missing/stale/blocked route never
   reports `0 s`; terminal release clears route; reset clears estimates.
6. **Passenger/markers:** phase table exact; `P`, `P+S`, `D`, then none; stable
   IDs across phase; missing zone/anchor omission; no side effects; reset clears
   once; marker behind camera hidden.
7. **Takeover:** takeover at same pose without teleport; player-driven taxi keeps
   claim/ride (`keepPlayerClaims`); drive to pickup and dropoff manually yields
   one completion/release; return to AUTO reprojects/replans to same destination;
   unprojectable pose refused; one `PLAYER` seat; mode change never calls `begin`;
   MANUAL segment never enters learning intake; closed eligible LEARNING publishes
   only observed keys; handover bounds reported not clamped.
8. **Health/reset:** facts map to correct states/reasons; second reset
   idempotent; tick monotonic; no wall-clock calls; `dispose()` returns all owned
   structures to zero.

---

## 15. Open decisions / ambiguities

- Service-zone generation (count, exact rectangles, exclusions) is proposed
  calibration, not a fixed base asset. PBI 313 implements initial defaults
  (24 zones, 14 m × 3.2 m, 7.5 m kerb lane offset, explicit caller exclusions)
  in `src/sim/service-zones.js`; live gameplay calibration remains open.
- The lane graph/planner exist as pure modules (PBI 300); segment speed limits
  and cost penalties still need calibration before route/dispatch/ETA/tariff
  values are final.
- Waypoint/marker visual art is not finalized (props pack beacons or billboards).
- Mode action defaults `E`/`U`/`Z` are persisted/remappable via PBI 345 Settings
  and consumed by live fleet-taxi takeover/return in `src/main.js` (PBI 321).
  Resolved PBI 347 bindings: `N` is the host-owned fleet/rides panel hotkey only
  while no mode action is currently bound to `N` (a remap to `N` wins, per
  `resolveFleetHostKey`), and `K` remains the host-owned KPI dialog from PBI
  348; `F2`/`F4`/`O`/`B` stay unchanged.
- Turn/speed calibration for AI taxi stopping (2.4 m/s², 0.01 m tolerance) and
  pickup/dropoff thresholds should be validated against `src/sim/driver.js` and
  playtests; they are provisional service rules.
