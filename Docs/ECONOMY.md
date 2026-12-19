# ECONOMY — Target Revenue, Reviews, KPIs and Company Evolution

Status of this document: **target specification**. Every section and mixed table
is labelled with one of:

- `Status: Implemented in base` — exists in the current SHUTO / EDENFALL base and
  may be relied on.
- `Status: Partial` — a related base capability exists, but the target behavior
  is not implemented.
- `Status: Planned` — not implemented in the current base. Proposed module paths
  are marked `proposed:` and do not exist yet.

This document replaces the legacy economy, tariff, review, KPI, company finance
and company evolution notes. It defines the desired commercial model on top of
the current base described in [ARCHITECTURE.md](ARCHITECTURE.md). Taxi requests,
dispatch, rides and pickup/dropoff are in [TAXI.md](TAXI.md); fleet identities,
actors and health are in [FLEET.md](FLEET.md).

> **Scope separation.** Revenue is money collected from taxi rides, not profit.
> Profit, cash, company level, vehicle purchases and upgrades are a separate
> company ledger. Neither has a path to player XP or a driving profile.

---

## 1. What the base already has

`Status: Implemented in base`

- One composition root, `src/main.js`, and one cross-domain mutable registry,
  `src/core/runtime.js` (`sim`, `city`, `skywellSources`). Vanilla ES modules,
  Three.js r160 through `src/core/three.js`, no bundler and no build step.
- Fixed **120 Hz** simulation step (`fixed = 1 / 120`) with render
  interpolation (`previous → state`, `dtBank`).
- Procedural world, 120 m street grid, two player cars (Akari R and Kai GT in
  `src/sim/driver.js`), instanced traffic (`src/world/traffic.js`), four sprint
  routes and race timing (`src/sim/race.js`), showrun autopilot
  (`src/sim/autopilot.js`), photo studio (`src/ui/photo.js`), canvas HUD
  (`src/ui/hud.js`), north-up atlas (`src/ui/atlas.js`) and procedural audio.
- `localStorage` is used only for sprint best times, key
  `shuto.sprint.v1.<routeIndex>`. Race results and best times are gameplay
  timing, not currency, revenue or an economic clock.
- The existing HUD and pause panel are rendered by `src/ui/hud.js` from
  `options` in `src/main.js`; the atlas and photo studio are existing modal
  surfaces. They can host future read-only projections, but contain no economy
  widgets or dialogs today.

`Status: Partial` — only generic UI, canvas, persistence and rendering
infrastructure exists. There is **no** economic domain in the base.

`Status: Planned` — none of the following exists in the base:

- tariff schedules, quotes, fare settlement, refunds or a commercial ledger;
- simulated customer reviews, comfort/incident penalties or review reissue;
- KPI day/month buckets, projections, history selectors or feedback models;
- a simulated economic calendar or economic epochs/sessions;
- a company entity, operating costs, monthly fixed costs, profit, cash, fleet
  value, company level, purchases, upgrades or company panel;
- economy save/checkpoint/migration beyond `localStorage` sprint bests;
- taxi requests/rides, passenger traces, fleet actors/health or incident facts
  that feed the economic owners (see [TAXI.md](TAXI.md) and [FLEET.md](FLEET.md)).

All legacy implementation claims and verification numbers describe a previous
codebase and are not evidence for the current base. Target tests must be written
against the planned contracts below.

---

## 2. Architecture, ownership and proposed modules

`Status: Planned`

Follow [ARCHITECTURE.md](ARCHITECTURE.md) and
[MODULE_CONVENTIONS.md](MODULE_CONVENTIONS.md):

- Pure simulation/economy modules export `createX(...)` factories and never
  self-start on import, use singletons, read `Date`/`performance.now`, install
  timers or call `Math.random`. Determinism comes from explicit integer ticks,
  explicit seeds and stable IDs.
- `src/main.js` constructs and orders all modules, owns input, camera, commands,
  pause policy, the frame loop and the `sim` API.
- Cross-domain mutable state belongs only in `src/core/runtime.js`. Add an
  `economy` read model there only if at least two domains (for example HUD and
  panels) need it; otherwise pass snapshots explicitly. Never introduce a
  global `window.*` economy store.
- Three.js is imported only from `src/core/three.js`; pure economy modules must
  not import Three.js, DOM, renderer, store or wall-clock APIs.
- All economic inputs arrive from real owners: terminal ride records from the
  ride lifecycle, real lane routes from the lane graph, real comfort/incident/
  blocked facts from their producers, and explicit ticks from the composition.
  Missing facts remain unavailable or zero per the contract; they are never
  invented.

### 2.1 Proposed module map

| Proposed path | Responsibility |
| --- | --- |
| `src/sim/economy-clock.js` (implemented foundation, PBI 322) | versioned simulated economic clock/calendar, exact 120 Hz day/month rollover events, host suspension gates, history-preserving reporting epochs, separate explicit full reset and verified bounded snapshot/restore; composed minimally in-memory in `src/main.js` for the live economy HUD/KPI/City panels since PBI 348, while live ride-event producers remain planned |
| `src/sim/economy-tariff.js` (implemented foundation, PBI 323; live for taxi rides since PBI 321) | versioned SDA tariff schedules with closed fixed-point rounding, planned-route distance helper, frozen quote at accept, versioned service fee and verified bounded schedule/quote snapshot/restore; composed live for taxi ride quotes by `src/sim/taxi-service.js` |
| `src/sim/economy-ledger.js` (implemented foundation, PBI 323; live for taxi rides since PBI 321) | commercial settlement ledger over frozen quotes and terminal rides: idempotent `ride-settled:<rideId>` collection, explicit signed refunds/adjustments, passenger-cancellation service fee, civilian rejection, `SCENARIO_RESET` skip, bounded FIFO registries, incremental totals (`historyScans: 0`) and verified snapshot/restore; composed live for taxi ride settlement by `src/sim/taxi-service.js` |
| `src/sim/reviews.js` (implemented foundation, PBI 324) | simulated review model, deterministic preference seed, closed reason/error vocabularies, comfort/incident separation, explicit historical reissue, bounded review/idempotency registries, cumulative aggregates with `UNAVAILABLE`/`NO_REVIEWS`, verified snapshot/restore and structural zero XP/profile/demand side effects; composed minimally in-memory in `src/main.js` for the KPI/City read models since PBI 348, while live review producers remain planned |
| `src/sim/kpi.js` (implemented foundation, PBI 325) | incremental day/month KPI buckets, exact weighted aggregation, history selectors, certified exposure, profile activation markers/control-mode intervals, partial-period monthly projection and verified snapshot/restore; composed minimally in-memory in `src/main.js` for the economy HUD/KPI/City panels since PBI 348, while live settlement ingestion remains planned |
| `src/sim/company-finance.js` (implemented foundation, PBI 326; composed in-memory for the Company panel, PBI 349) | separate company ledger: immutable per-ride cost entries with four versioned category lines, signed adjustments including `SERVICE_NOT_DELIVERED`, idempotent monthly fixed costs, revenue-linked profit, clamped cash with reported uncovered loss, separate versioned investments, bounded FIFO registries and verified snapshot/restore; pure module composed minimally in `src/main.js` for Company panel read models and evolution purchases/upgrades; live ride-cost ingestion, fixed-cost scheduling and persistence remain planned |
| `src/sim/company-evolution.js` (implemented foundation, PBI 327; composed over live fleet actors, PBI 349) | versioned reinvested-profit company level, six one-time vehicle offers and five cost-reduction upgrades with explicit 50% basis-point cap, pending next-month `CompanyCostModifierEntry` derived schedules over company finance, closed atomic refusals, real registry + actor/route composition port adapters and verified finance/fleet snapshot/restore; composed over live fleet actors in `src/main.js` for the Company panel purchase/upgrade port; live ride/settlement cost producers and persistence remain planned |
| `proposed: src/sim/fleet-economy.js` | optional composition factory wiring tariff, ledger, reviews, KPI and company over terminal rides |
| `src/ui/economy-hud.js` (implemented, PBI 348) | live role=status economy strip, <=10 Hz, changed lines only, simulated day/month labels, zero listeners, structural `historyScans: 0`; pure `projectEconomyHud`/service over real KPI/ledger/review read models |
| `src/ui/kpi-panel.js` (implemented, PBI 348) | accessible KPI history dialog: six charts/tables, exact weighted `ratingSum / reviewCount` means, NO_DATA vs real zero, NO_REVIEWS, PARTIAL current month + separate projected bar, visual-only downsampling 60/max 90, projection thresholds/reasons, native `KPIs` trigger, host-owned hotkey `K`, focus/Escape through PBI 336 host, read-only |
| `src/ui/company-panel.js` (implemented, PBI 349) | accessible read-only company dashboard dialog over real company finance/evolution read models: revenue/net operating costs/negative-marked profit/cash/fleet value/company level indicators, chronological simulated months (default 12, max 24) with NO_DATA vs real zero vs negative, seven-category cost table and last costed ride category/quantity detail, all versioned offers/upgrades with cost/effect/cap/state and disabled reasons, explicit in-panel confirmation, real evolution-port refusals with closed code/detail, pending next-month modifiers, native `Company` trigger, host modal pause/focus/Escape, closed zero reads and <=10 Hz open refresh; no dedicated hotkey and no local state/ledger writes |
| `src/ui/city-panel.js` (implemented, PBI 348) | accessible City dashboard and single role=status consequence HUD projecting existing ride/health/incident/exposure/ETA read models with UNAVAILABLE closed reasons, exact day-over-day copied buckets/directions, style fidelity, mission plan `NONE` and structural zero XP; hidden before first commercial event |
| `proposed: src/core/save.js` | versioned checkpoint persistence/migration beyond sprint bests (shared with [TAXI.md](TAXI.md)) |

Integration order in `src/main.js`, per authoritative fixed step:

```text
world/actors → ride observation → dispatch (on cadence) → ride lifecycle/terminals
→ commercial settlement (tariff/revenue + review + KPI)
→ company cost/finance/evolution → HUD/panel read models
```

The economy is a **downstream consumer** of terminal ride records. It never
creates a ride, changes a route, retargets a taxi or writes fleet/vehicle state
except through explicit company purchase/upgrade commands that call the fleet
registry and actor composition (see [FLEET.md](FLEET.md)).

### 2.2 Tick-rate adaptation (120 Hz)

The legacy economic notes assumed 60 Hz. The target base runs at 120 Hz, so all
tick cadences are defined in seconds and converted with **120 ticks = 1 s**:

| Quantity | Legacy 60 Hz | Target 120 Hz |
| --- | ---: | ---: |
| Comfort/telemetry sample while a passenger is aboard | 10 Hz = every 6 ticks | **every 12 ticks** |
| HUD/panel refresh while open | 10 Hz = every 6 ticks | **every 12 ticks** |
| Economy step cadence | every authoritative shell step | **every fixed 120 Hz step after rides** |
| Economic day | 1,200 s = 72,000 ticks | 1,200 s = **144,000 ticks** |
| Economic month | 30 days = 36,000 s = 2,160,000 ticks | 30 days = 36,000 s = **4,320,000 ticks** |
| Projection minimum exposure | 300 s = 18,000 ticks | 300 s = **36,000 ticks** |
| Ride dwell/pickup/dropoff (cross-reference) | 180 ticks | **360 ticks** ([TAXI.md](TAXI.md) §2.1) |

The authoritative tick is a non-negative integer supplied by the caller; stale
or decreasing events are rejected. Wall time, animation frames, browser timers
and pause duration never become economic ticks.

---

## 3. Economic clock and accounting periods

`Status: Partial` — implemented pure foundation in `src/sim/economy-clock.js`
(PBI 322, `tests/economy-clock.test.mjs`): versioned clock configuration
(`economy-clock-v1`, fixed 120 Hz, 1,200 s/144,000-tick day and 30-day/
4,320,000-tick month), pure `economyDateAtTick`/day/month period helpers,
closed `DAY_ROLLOVER`/`MONTH_ROLLOVER`/`EPOCH_OPENED` events, host suspension
gates (`PAUSED`, `FOCUS_LOST`, `PAGE_HIDDEN`, `OFFLINE`, `PANEL_PAUSED`),
history-preserving `openEpoch` (`SESSION_RETURN`/`EXPLICIT_RESET`),
`reconfigure` opening a new `CLOCK_CONFIG_CHANGE` reporting series, an explicit
separate low-level `reset` for clean fixtures, and verified bounded
`snapshot`/`restore`. It is composed minimally in-memory in `src/main.js` for
the live economy HUD/KPI/City read models (PBI 348); KPI buckets have a pure
foundation in `src/sim/kpi.js` (PBI 325); live ride-event producers remain
planned.

The economic calendar is **reporting compression only**. It does not change
physics, braking, ride timing, controllers or race timing.

- **Physics clock:** fixed 120 Hz tick, the authority for all simulation.
- **Economic clock:** versioned separately from physics ticks. Proposed rule:
  **1 economic day = 1,200 simulated seconds**, **1 economic month = 30 economic
  days**, with a versioned clock model. A different clock configuration starts a
  new reporting series and never rewrites prior history.
- **UI/cadence clock:** display refresh rates (10 Hz while a panel is open) are
  not simulation time and create no events.
- **Suspension:** pause, lost focus, hidden/offline page and paused panels do not
  advance the authoritative shell step, so the economic clock does not advance
  and no rides, revenue, reviews, exposure or costs are generated during that
  interval.
- **No offline generation:** being offline or reloading never creates rides,
  revenue, reviews, exposure or company costs.
- Events are bucketed by the **tick of the terminal outcome**. A ride ending at
  a day/month boundary belongs wholly to the bucket of its terminal tick;
  refunds/adjustments are recorded at their own tick and reference the original
  transaction/ride.
- Buckets are marked with `economyClockVersion`, `currency`, `startTick`,
  `endTick`, `completeness` and profile/control markers so a later clock or model
  change cannot silently mix incompatible periods.

---

## 4. Revenue and tariff schedules

`Status: Partial` — implemented foundations in `src/sim/economy-tariff.js`
and `src/sim/economy-ledger.js` (PBI 323, `tests/tariffs.test.mjs`) and
composed live for taxi rides by `src/sim/taxi-service.js` (PBI 321): versioned
tariff schedules, frozen quotes at accept, planned-route distance helper,
idempotent terminal settlement, explicit signed refunds/adjustments, bounded
FIFO registries, incremental totals and verified snapshot/restore. The
remaining target economy composition (economic clock, KPI buckets, reviews,
company) is described below.

### 4.1 Revenue definition

**Revenue** is collected ride income after refunds. It is **not** profit after
operating costs, fuel, maintenance, salaries or investments. A taxi ride in
`AUTO`, `MANUAL` or `LEARNING` produces the same commercial event rules; control
mode changes how the ride is driven, not what the tariff formula is.

### 4.2 Tariff quote and versioning

The tariff is displayed, quoted and **fixed when the ride is accepted**:

```text
fareMinorUnits = baseFare
               + distanceRate × plannedDistance
               + timeRate × referenceTripDuration
```

- Monetary values are **integer minor units** in fictional currency **`SDA`**,
  with a `pricingVersion` and a versioned tariff schedule. Rounding and the
  exact coefficient values are part of the versioned schedule, not ad hoc UI
  arithmetic.
- `plannedDistance` is computed from the real planned route lane IDs in the
  lane graph ([TAXI.md](TAXI.md) §3.2). `referenceTripDuration` is computed from
  the route's reference cost in seconds.
- Because both distance and duration are **planned**, a detour, traffic delay,
  wheelspin or deliberate waiting cannot raise the fare of the same ride. Faster
  execution can only allow more rides in a period; it does not change this
  ride's quote.
- `quote` remains stable for the life of the ride. A new tariff schedule is a
  new version: already-settled entries keep the tariff/version with which they
  were recorded; changing coefficients never rewrites history.
- Exact `baseFare`, `distanceRate`, `timeRate`, service fee and rounding
  constants are **authored provisional calibration data** in the versioned
  default schedule `tariffs-sda-v1` (`src/sim/economy-tariff.js`); the legacy
  example values are acceptance examples, not market-confirmed defaults. Any
  recalibration is a new versioned schedule that never rewrites history.

### 4.3 Settlement rules

Settlement runs once per terminal ride after the ride lifecycle has closed it.
The settle key is **`ride-settled:<rideId>`** in a bounded idempotency memory.

| Terminal ride state | Revenue rule | Refund/adjustment | Review eligibility |
| --- | --- | --- | --- |
| `COMPLETED` | Full quoted fare, collected once | None; settlement records accepted tariff and amount received | One evaluable review |
| `FAILED` | **0**; full tariff refunded | Explicit refund referencing the original settlement and `rideId` | Review only if the passenger was aboard / had an evaluable experience, reason `RIDE_FAILED` |
| `CANCELLED` without passenger | **0**; full refund | Explicit full refund referencing the original settlement and `rideId` | No invented review |
| `CANCELLED` with passenger | Only the **versioned service fee** | Service-fee settlement, not full fare | Review with `RIDE_CANCELLED` |

Rules and edge cases:

- An explicit refund is a separate signed adjustment referencing the original
  transaction and `rideId`; the original tariff is not rewritten. Accepted
  tariff, amount received, refunds, economic tick and cause remain inspectable in
  the ledger.
- Re-delivering the same terminal event is `duplicate: true`; an explicit replay
  of the same settlement key returns `DUPLICATE` and changes nothing. A reload
  or checkpoint restore must not collect twice.
- **Civilians never reach revenue settlement.** A `vehicleKind: 'CIVILIAN'` (or
  equivalent civil actor) is rejected **before any quote/charge**; civilians
  affect congestion and incidents but produce no taxi revenue, rides or reviews.
- Rides closed by a scenario reset with `SCENARIO_RESET` are not terminal
  commercial rides visible to settlement: they produce no invented fare or
  review. Already-settled history stays intact (see §7 and
  [TAXI.md](TAXI.md) §13).
- Replays, isolated experiments and diagnostic simulations must not write the
  live commercial ledger.
- Revenue totals are aggregated from actual settlements, never from UI
  projections or future estimates.

### 4.4 Implemented contract (PBI 323)

`src/sim/economy-tariff.js` and `src/sim/economy-ledger.js` implement the pure
foundation (`tests/tariffs.test.mjs`); later PBIs add the reviews/KPI/company
foundations and the PBI 348/349 UI panels plus minimal live composition, while
full live ride-event cost producers and persistence remain planned.

- **Tariff program.** `createTariffProgram({ schedules?, activePricingVersion?,
  maxSchedules?, maxQuotes?, tick? })` owns bounded versioned schedules
  (default `tariffs-sda-v1`, max 64 / hard 256) and a bounded FIFO quote
  registry (default/hard 4096 / 8192). `createTariffSchedule()` validates the
  closed schedule fields (`pricingVersion`, `currency: 'SDA'`, `roundingMode`,
  `baseFareMinorUnits`, `distanceRateMinorUnitsPerKm`,
  `timeRateMinorUnitsPerMinute`, `serviceFeeMinorUnits`); unknown fields,
  negative/non-integer rates and non-SDA currency are rejected.
  `registerSchedule()` and `setActivePricingVersion()` version and activate
  schedules without rewriting prior quotes.
- **Authored provisional calibration.** `DEFAULT_TARIFF_SCHEDULE` is
  `tariffs-sda-v1`: `SDA` with 100 minor units per major unit, `HALF_UP`,
  base fare **12,000** minor units, distance rate **8,500** minor units/km,
  time rate **5,500** minor units/minute and service fee **16,500** minor units.
  These values are explicit provisional versioned data, not market-confirmed
  rates; tests cover custom schedules and closed rounding modes `HALF_UP`,
  `HALF_EVEN`, `CEIL` and `FLOOR`.
- **Pricing.** `computeTariffFare(schedule, { plannedDistanceM,
  referenceDurationSeconds })` quantizes inputs to integer millimetres and
  milliseconds and uses exact BigInt rational arithmetic, rounding each rate
  term with the schedule mode: `fareMinorUnits = baseFare + distanceCharge +
  timeCharge`. `plannedRouteDistanceM(route, graph)` sums real lane lengths for
  a route's lane IDs and refuses missing, non-`TAXI` or invalid lanes.
- **Frozen quote.** `quote({ rideId, requestId?, taxiId?, vehicleKind |
  driverKind, pricingVersion?, plannedDistanceM, referenceDurationSeconds,
  tick })` returns a frozen `TARIFF_QUOTE` snapshot (`quoteId: ride-quote:<rideId>`,
  schedule coefficients, planned/reference inputs, exact components, fare,
  service fee, version and tick). Re-quoting the same `rideId` with a detour,
  longer wait or new tariff version returns `DUPLICATE` with the original frozen
  quote and changes nothing; a stale tick for a new quote is `STALE_TICK`.
  Civilians (`CIVILIAN`) are rejected before quoting with
  `CIVILIAN_REJECTED` and no quote is stored.
- **Settlement ledger.** `createSettlementLedger({ tariff, maxSettlements?,
  maxAdjustments?, maxIdempotencyKeys?, tick? })` consumes frozen quotes
  through the `{ quoteFor(rideId) }` port and terminal facts `{ rideId, state,
  reason?, tick, passengerAboard, requestId?, taxiId?, vehicleKind? |
  driverKind? }` closed over the ride-FSM vocabularies. The idempotency key is
  `ride-settled:<rideId>`. `COMPLETED` settles the frozen fare once
  (`SETTLED`, `revenueMinorUnits = fare`). `FAILED` and `CANCELLED` without a
  passenger book the tariff gross amount and record an explicit signed `REFUND`
  adjustment (`-fare`, `adjustmentId: ride-refund:<rideId>`, causes
  `RIDE_FAILED_REFUND` / `CANCELLED_WITHOUT_PASSENGER_REFUND`) so net revenue
  is **0**. `CANCELLED` with a passenger collects only the frozen quote's
  versioned service fee. Re-delivery returns `DUPLICATE` (`duplicate: true`,
  conflict flag when facts differ) before freshness checks and changes no
  balance; `SCENARIO_RESET` returns `SKIPPED` with no settlement record (while
  advancing the monotonic terminal tick without history writes); civilians are
  `REJECTED` (`CIVILIAN_REJECTED`); a missing quote is `REJECTED`
  (`QUOTE_MISSING`). Every settlement and adjustment is deeply frozen and
  references the original `settlementId` and `rideId`.
- **Adjustments and increments.** `applyAdjustment({ adjustmentId, rideId,
  amountMinorUnits, cause, tick })` appends a signed explicit adjustment
  (`ADJUSTED`; idempotent replay `DUPLICATE`; conflicting reuse
  `ADJUSTMENT_ID_CONFLICT`; negative adjustments beyond collected revenue are
  `ADJUSTMENT_EXCEEDS_COLLECTED`; missing settlement `SETTLEMENT_NOT_FOUND`).
  `totals()` is incremental (`historyScans: 0`) with gross revenue, automatic
  refunds, signed manual adjustments, canonical net `revenueMinorUnits` and
  terminal ride counts; read models expose `getSettlement`, `settlements`,
  `adjustments`, `adjustmentsFor` and `settlementReadModel`.
- **Bounds and persistence.** Settlements FIFO 4096, adjustments FIFO 4096,
  idempotency keys FIFO 8192 (configurable below the hard cap); evictions keep
  cumulative totals and are counted. Both modules expose deep-frozen
  `snapshot()`/`restore()` verification (restore requires a fresh instance) and
  an explicit low-level `reset({ tick, preserveStats })` for clean fixtures;
  reload/restore never double-collects. Ledger instances are isolated, so a
  diagnostic/replay ledger cannot write another ledger's commercial history.

---

## 5. Simulated reviews

`Status: Partial` — implemented pure foundation in `src/sim/reviews.js`
(PBI 324, `tests/reviews.test.mjs`); live composition and dashboard
consumption remain planned (incremental KPI bucket consumption foundation is
implemented in `src/sim/kpi.js`, PBI 325).

### 5.1 Review record and uniqueness

A review record carries at least:

`reviewId`, `rideId`, `customerId`, `rating` (integer 0–5), `reasonCodes`,
`tick`, `reviewModelVersion`, `exposure`, `controlIntervals`, `profileVersions`
and evidence references to the facts used (route/ride timing, comfort snapshot,
incidents, blocked seconds, preference seed).

- Customers are simulated; the game must not imply they are real people.
- At most **one review per evaluable `rideId` and passenger**. The idempotency
  key is **`ride-review:<rideId>`**.
- A completed ride with a passenger is eligible. A failed ride with a passenger
  and a cancellation after a passenger/evaluable wait may receive a review with
  a reason. A request cancelled before assignment or without relevant
  experience produces no invented rating.
- A second event for the same ride returns the existing review (`EXISTING` /
  `DUPLICATE`) and never rewrites it. A model update does not silently
  recalculate historical reviews.
- The only reissue path is explicit **`reissueReview`** with
  **`acknowledgeModelChange: true`**. It keeps exactly one review for the ride,
  increments `revision`, records the new model version and applies **only the
  delta** to KPI aggregates and histograms. Historical settlements are
  untouched.

### 5.2 Rating formula

```text
rating = clamp(round(5
  − delayPenalty
  − comfortPenalty
  − incidentPenalty
  − failurePenalty
  + preferenceAdjustment), 0, 5)
```

- Individual ratings are rounded to an integer 0–5; period averages may be
  fractional and are always computed as `ratingSum / reviewCount`.
- Coefficients, thresholds, rounding and preference distributions are versioned
  and tested. Preference/adjustment is deterministically seeded from
  `rideId` and `customerId` (via an explicit preference seed) so comparisons
  reuse the same customer variation.
- Delay penalty comes from actual ride duration versus the planned reference
  duration. Comfort uses the real passenger trace (§5.3). Incident/failure
  consequences come from real facts (§5.4).
- The UI shows only reviews actually produced; no rating is manufactured for a
  zero-review period.

### 5.3 Comfort evidence and penalty

- Comfort is defined **only while a passenger is aboard** (`TO_DROPOFF` and
  `DROPOFF`/dropoff phase). The composition samples the authoritative taxi
  speed, heading and control mode at **10 Hz = every 12 ticks** into a bounded
  per-ride buffer. At terminal it derives intervals once with the shared
  derivations (the proposed comfort helper) using any explicit suppression
  windows for the ride, and retains a bounded per-ride snapshot for the review.
- Review uses that exact snapshot; there is no second comfort calculation in
  the review module or UI.
- `comfortPenalty = min(5, accelPenalty + jerkPenalty + lateralPenalty)` and
  `comfortScore = 5 − comfortPenalty`. Proposed initial calibration (versioned,
  not implemented): up to 2 points from the fraction of intervals above the
  acceleration threshold, 2 from jerk and 1 from lateral acceleration, capped
  at the rating base.
- Lateral capability is the real vehicle class value `grip × 9.81 m/s²`, never
  a constant. Teleports and impact impulses are excluded from the style/comfort
  estimate; the real incident remains in `incidentPenalty` (§5.4).
- Suppression windows only exclude samples/intervals from comfort derivation.
  They do not erase a real impact, delay or blocked-route consequence. Counters
  for excluded samples/intervals remain reported for inspection.
- Missing suppression-wheel owner or missing trace data is not invented;
  unavailable facts take their documented zero/unavailable behavior.

### 5.4 Incident, blocked and failure facts

- **Incidents** come only from explicit owner facts (real collision/impact
  records for the ride, with intensity and timing), supplied as facts for the
  authoritative tick. They remain in `incidentPenalty` and can emit `COLLISION`
  even when comfort filtering excludes surrounding samples.
- **Blocked seconds** come only from an explicit blocked-time owner. If that
  owner is absent, compose only authoritative ticks where the ride's taxi was
  explicitly marked blocked while carrying the passenger; a missing tick never
  becomes a blocked second. Blocked time contributes to `incidentPenalty` and
  can emit the blocked-route reason.
- If an owner for incidents, blocked time or comfort is absent, the
  corresponding optional term is **0** and the missing evidence is not
  fabricated. Collisions/violations/comfort may be reported as unavailable in a
  read model rather than disguised as zero where the contract distinguishes
  "unavailable" from "zero".
- `failurePenalty` reflects explicit failure/cancellation outcomes with
  passenger; it is never inferred from UI state.

### 5.5 Reason vocabulary

The review reason vocabulary is closed. The baseline set is:

- positive/neutral: `ON_TIME`, `SMOOTH_DRIVE`, `EFFICIENT_DELIVERY`;
- delay/driving/incident/failure: `LATE_ARRIVAL`, `HARD_BRAKING`, `COLLISION`,
  `RIDE_FAILED`, `RIDE_CANCELLED`.

A blocked-route penalty uses blocked seconds; legacy material also names
`BLOCKED_ROUTE` as a reason while another section lists a closed set without it.
**Resolved in `review-reasons-v1` (PBI 324):** the complete closed enum is
`ON_TIME`, `SMOOTH_DRIVE`, `EFFICIENT_DELIVERY`, `LATE_ARRIVAL`,
`HARD_BRAKING`, `COLLISION`, `BLOCKED_ROUTE`, `RIDE_FAILED`,
`RIDE_CANCELLED`; `BLOCKED_ROUTE` is included and emitted only when the
versioned blocked-route penalty is greater than zero. No unversioned or unknown
reason code may be emitted.

### 5.6 Rating, demand and control modes

- **No rating→demand feedback in V1.** Ratings and revenue are independent
  outcomes of the same rides and traffic. A future revision may add feedback
  only as an explicit new contract; the target must not hide a demand-death
  spiral.
- `MANUAL` changes the driven ride experience and may indirectly affect other
  rides through traffic; it does not change the common style. `LEARNING` may
  affect future driving through a separate learning contract. `AUTO` produces
  the same commercial events. Driving style is never changed merely to raise a
  score.
- More efficient/smooth driving can improve both KPIs under comparable
  conditions; aggressive driving can raise throughput/revenue while lowering
  ratings; incidents/blocks can hurt both. No monotonic relation to an
  aggressiveness parameter is forced in the acceptance story.
- Comfort/`controlIntervals` and profile-activation markers let charts show
  interventions; a timeline suggests association, not exact attribution.

### 5.7 Implemented contract (PBI 324)

`src/sim/reviews.js` implements the pure deterministic review foundation
(`tests/reviews.test.mjs`; composed minimally in-memory in `src/main.js` for
the KPI/City read models since PBI 348, while live review producers remain
planned):

- **Store and options.** `createReviewStore({ model?, maxReviews?,
  maxIdempotencyKeys?, tick? })` returns `recordReview` (alias `record`),
  `reissueReview`, `getReview` (alias `review`), `listReviews`, `aggregate`,
  `readModel`, `setModel`, `snapshot`, `restore`, `reset`, `stats`, `tick` and
  `dispose`. Bounded FIFO registries default/hard-cap at **4096 reviews** and
  **8192 idempotency keys** (configured independently, with review-store
  deduplication still active if a key evicts first); evictions are counted and
  cumulative aggregates survive them.
  `historyScans: 0` is structural and every read model/stats/snapshot reports
  `sideEffects: { xpWrites: 0, xpDebits: 0, profileWrites: 0, learningJobs: 0,
  demandWrites: 0, ratingToDemandFeedback: false }`: there is no XP penalty,
  profile write or rating-to-demand path.
- **Versioned model `reviews-v1` and provisional calibration.**
  `DEFAULT_REVIEW_MODEL` is versioned via `createReviewModel(overrides)` with
  `HALF_UP` rounding and authored provisional coefficients: delay
  `1 point/minute` capped at 3; comfort uses the shared snapshot penalty capped
  at 5; collisions `1 point/incident` capped at 3; blocked time has a 30 s
  grace then `1 point/minute` capped at 2; combined incident cap 5; failed ride
  penalty 3; cancelled-with-passenger penalty 2; preference uniform in
  `[-0.5, 0.5]`. `computeReviewRating(terms, model)` is pure and clamps the
  rounded result to an integer 0–5. `preferenceSeedFor(rideId, customerId)` is a
  stable FNV-1a 64-bit hex seed over `rideId + NUL + customerId`;
  `preferenceDrawFor(seed)` maps it to a deterministic 32-bit draw and
  `preferenceAdjustmentFor(seed, model)` maps that draw into the model's
  preference range, so the same facts and seed reproduce byte-identical reviews
  across replays and model reissues reuse the same customer variation.
- **Real facts and separation.** `recordReview` accepts closed terminal
  `COMPLETED`/`FAILED`/`CANCELLED` outcomes with their FSM reasons, `passengerAboard`,
  optional `vehicleKind`/`driverKind`, planned vs actual durations, an exact
  `comfort` snapshot (derived once by shared `deriveComfortIntervals` or the
  comfort ride record; the review module never derives comfort a second time,
  validates the snapshot's penalty/score/intervals and retains
  `excludedSamples`, `excludedIntervals` and `suppressionWindowCount` without
  masking incidents), explicit incident facts (`incidentId`, closed
  `COLLISION`/`IMPACT` kind, tick <= terminal tick, optional `impulseNs`/
  `intensity`; capped at 64 and sorted deterministically), explicit
  `blockedSeconds` or `blockedTicks` (1 tick = 1/120 s; omitted is unavailable,
  never invented), optional `exposure`, closed `controlIntervals`
  (`AUTO`/`MANUAL`/`LEARNING`) and read-only `profileVersions`. The record keeps
  separate `delay`, `comfort`, `incident` (with `collisions` and `blocked`
  sub-dimensions), `failure` and `preference` dimensions plus top-level applied
  penalty terms (`delayPenalty`, `comfortPenalty`, `collisionPenalty`,
  `blockedPenalty`, `incidentPenalty`, `failurePenalty`, `preferenceAdjustment`)
  and immutable `evidence`/`reviewModel` provenance. Unavailable dimensions
  have `state: 'UNAVAILABLE'`, closed reason, null source penalty/score and
  applied term 0; a real empty array/zero is `AVAILABLE` zero; no-passenger
  comfort stays `UNAVAILABLE`/`NO_EXPOSURE` with no `SMOOTH_DRIVE` reason.
- **Eligibility, uniqueness and closed vocabularies.** Civilians are rejected
  before fact evaluation with `CIVILIAN_REJECTED` and no stored key/review.
  `SCENARIO_RESET` closures skip (`SCENARIO_RESET`) and passenger-less rides
  skip (`NO_PASSENGER`) without inventing a rating, advancing the monotonic
  tick. Duplicate delivery of an existing ride/key returns `DUPLICATE` with the
  existing review (or null after bounded eviction), conflict flag when terminal
  facts differ, and changes no review/totals/tick. Malformed inputs throw
  `ReviewsError` with closed `REVIEWS_ERROR_REASONS`; emitted reasons use only
  `review-reasons-v1`.
- **Explicit historical reissue.** `setModel` changes only the active model for
  future reviews; stored reviews are untouched. `reissueReview({ rideId, tick,
  acknowledgeModelChange: true, model?, reviewModelVersion? })` is refused with
  `ACKNOWLEDGEMENT_REQUIRED` without acknowledgement, `REVIEW_NOT_FOUND` for an
  unknown/evicted ride, `REVISION_LIMIT` beyond 16 revisions per ride and
  `STALE_TICK` for decreasing ticks. It keeps one review/idempotency key and
  terminal `tick`, increments `revision`, records the new model version and
  full model in `reviewModel`, preserves every prior revision (model, rating,
  reasons, penalties, dimensions, ticks) in frozen `history`, recomputes from
  the immutable evidence and original seed/draw, updates aggregate `ratingSum`
  and histogram by exactly `new - old`, keeps `reviewCount` unchanged and
  returns `previousReview` plus a `delta` (`reviewCountDelta: 0`,
  `ratingSumDelta`, six-bucket `histogramDelta`, `terminalTick`, `reportedTick`)
  for incremental KPI bucket/histogram consumption (PBI 325).
- **Aggregate read model.** Empty stores return `state: 'UNAVAILABLE'`,
  `reason: 'NO_REVIEWS'`, `meanRating: null` and an unavailable
  `meanRatingMetric` (`value: null`, `sampleSize: 0`); with reviews,
  `meanRating = ratingSum / reviewCount` exactly, `ratingHistogram` has six
  0–5 buckets and `reviewCount` is cumulative across FIFO evictions. Initial
  records and reissues return delta objects for incremental consumers.
- **Persistence and fixtures.** `snapshot()` deep-freezes versioned canonical
  state (tick, active model, retained reviews with full history/evidence,
  idempotency keys, cumulative totals and counters, last refusal);
  `restore()` requires a fresh instance, atomically verifies versions, model,
  scoring recomputation, evidence normalization, histories, totals/histogram
  consistency and key integrity, adopts the snapshot active model and leaves
  state untouched on any failure (`SNAPSHOT_INVALID`/`SNAPSHOT_VERSION`).
  `reset({ tick, preserveStats })` is the explicit low-level clean-fixture reset
  (keeps the configured model) and `dispose()` is idempotent.

---

## 6. KPI buckets, history and projections

`Status: Partial` — implemented pure foundation in `src/sim/kpi.js` (PBI 325,
`tests/kpi.test.mjs`); PBI 348 adds read-only live HUD, KPI history and City
dashboard UI modules (`src/ui/economy-hud.js`, `src/ui/kpi-panel.js`,
`src/ui/city-panel.js`, `tests/kpi-ui.test.mjs`, `tools/probe-kpi-city-ui.mjs`)
composed in `src/main.js` over real in-memory economy clock/tariff/ledger/
review/KPI instances and read models, with live ride-event settlement purchase
composition, company ledger consumption and persistence still planned.

### 6.1 Bucket schema and aggregation

`FleetKpiBucket` contains at least:

```text
periodId, startTick, endTick, economyClockVersion, currency,
revenueMinorUnits, completedRides, failedRides, cancelledRides,
reviewCount, ratingSum, ratingHistogram, exposureSeconds,
profileActivationMarkers, completeness
```

- Day and month buckets are updated incrementally in the same settlement/review
  path. A terminal ride enters the bucket for its terminal tick; refunds are
  adjustments referencing the original transaction.
- `meanRating = ratingSum / reviewCount`. At zero reviews the mean is
  **unavailable** (`NO_REVIEWS` in a period that has events), never `0` or a
  perfect score.
- Multi-period totals sum `ratingSum` and `reviewCount` and divide once; never
  average daily/monthly averages. Histograms sum the same six 0–5 buckets.
- A day with rides but no reviews has revenue/ride counts plus an unavailable
  rating. A day/month with no events is missing data (`NO_DATA`, null values),
  distinct from a real zero (`0 SDA`, zero rides). A real bucket with fixed
  costs can legitimately have negative profit; it is not missing data.
- `exposureSeconds` counts actual simulated exposure from authoritative steps
  (or an explicit certified ride exposure); a truncated/unknown exposure is
  marked `NOT_CERTIFIED` rather than fabricated.
- `profileActivationMarkers` and control-mode intervals are retained for
  inspection; profile changes do not rewrite prior buckets.

### 6.2 Realized revenue, projection and completeness

- The monthly KPI shows separately: **realized revenue of the current month**,
  completed prior months, and a **monthly projection**.
- Projection formula:

```text
projectedMonthlyRevenue =
  revenue of the active observation window
  / observed economic duration in that window
  × duration of one economic month
```

- Projection requires at least **10 terminal rides** and **300 simulated
  seconds of exposure** (36,000 ticks at 120 Hz) in the window. Below either
  threshold report `INSUFFICIENT_DATA` with the closed reason (`FEW_RIDES`,
  `SHORT_EXPOSURE`, `NO_MONTH`) and show the minimum. Projection is displayed
  separately and never replaces realized revenue.
- A partial current month is marked `PARTIAL` with a note that it shows only
  the observed interval and must not be compared as a full month. It may have a
  separate projected bar.
- The UI distinguishes an absent month (`NO_DATA`, null, "no data") from a real
  zero (`0 SDA`) and from a real negative company profit.

### 6.3 History capacity and read cost

- Fixed capacity: **4096 settlements FIFO**, **4096 reviews FIFO with 8192
  idempotency keys**, **512 days and 24 months** of KPI history. Refusal reasons
  are closed and reported when capacity is exceeded.
- Reading KPI snapshots/aggregates is incremental. `snapshot` structurally
  reports `historyScans: 0`: reading totals or KPI history does not scan or
  replay the settlement ledger, review store or history.
- Raw exact daily data remains available for tables/tooltips within the
  documented capacity; visual charts downsample only their rendering (§8).

### 6.4 Implemented contract (PBI 325)

`src/sim/kpi.js` implements the pure deterministic KPI foundation in
`tests/kpi.test.mjs` (composed minimally in-memory in `src/main.js` for the
economy HUD/KPI/City panels since PBI 348; live settlement ingestion remains
planned):

- **Store and calendar.** `createKpiStore({ clockConfig?, epochStartTick?,
  epochIndex?, tick?, maxDays?, maxMonths?, maxIdempotencyKeys?,
  maxMarkersPerBucket?, maxControlIntervalsPerBucket?, overflowPolicy? })`
  returns `applySettlement`/`ingestSettlementResult`,
  `applyAdjustment`/`ingestAdjustmentResult`, `applyCost`, `applyReview`/
  `ingestReviewResult`, `applyProfileActivation` (alias
  `recordProfileActivation`), `applyControlInterval`, `recordExposure`,
  `recordExposureStep`, `setTick`/`advanceTo`, `reconfigure`, `getDay`/`readDay`,
  `getMonth`/`readMonth`, `getBucket`, `dayHistory`, `monthHistory`, `totals`,
  `windowTotals`, `projection`, `readModel`, `deleteBucket`, `snapshot`,
  `restore`, `reset`, `stats`, `tick` and `dispose`. Periods come from the
  economy-clock day/month helpers (half-open `[startTick, endTick)`, fixed
  120 Hz) and every bucket carries `periodId` (config id + epoch + period
  index), `economyClockVersion`, `configId`, epoch/period indexes, currency
  `SDA`, `completeness` (`PARTIAL`/`COMPLETE`, `observedTicks`/`observedDays`)
  and the documented KPI fields. `reconfigure` opens a new reporting series
  without rewriting prior buckets; retained old buckets remain inspectable via
  `getBucket`/`snapshot`.
- **Incremental event ingestion.** Terminal settlements are keyed
  `ride-settled:<rideId>` and update revenue, completed/failed/cancelled rides
  and service route dimensions (`plannedDistanceM`/`referenceDurationSeconds`
  from `acceptedTariff`) at the terminal tick. Automatic ledger refunds are
  already embedded in settlement revenue and are skipped as
  `AUTOMATIC_REFUND_EMBEDDED`; explicit signed adjustments are keyed
  `adjustment:<id>` and applied at their own tick referencing the original
  ride. `applyCost` records signed/FIXED/VARIABLE/ADJUSTMENT costs keyed
  `cost:<id>` with derived `profitMinorUnits = revenue − cost`; a month with
  only fixed costs is a real `AVAILABLE` bucket with zero rides and negative
  profit, not `NO_DATA`. Settlements, adjustments, costs, reviews, exposures
  and profile activations are validated, monotonically ticked, deep-frozen and
  idempotent (`DUPLICATE` with conflict flag on differing redelivery; conflicting
  adjustment/cost/exposure/marker ids fail with closed `KpiError` reasons).
- **Reviews, exact averages and evidence.** `applyReview`/`ingestReviewResult`
  consume review records/results keyed `ride-review:<rideId>`; initial reviews
  add one count/rating, duplicate or stale revisions change nothing, and
  acknowledged reissues apply only `ratingSum`/histogram deltas to the original
  terminal bucket while keeping `reviewCount` unchanged. Mean rating is always
  `ratingSum / reviewCount` from exact integer sums (never an average of
  averages); histogram sums are exact six 0–5 buckets. A bucket with events and
  zero reviews reports `reviewCount: 0`, `ratingSum: 0`, zero histogram and
  `UNAVAILABLE`/`NO_REVIEWS` with `meanRating: null`; an absent period is
  `NO_DATA` with null values and `NO_DATA` reasons. Review facts populate
  service collision/blocked evidence counters without fabricating unavailable
  evidence (`NO_INCIDENT_EVIDENCE` when no review supplied it). Profile
  versions and control-mode intervals are retained in bounded per-bucket FIFO
  marker/interval lists (`profileActivationMarkers`, `controlIntervals`);
  explicit `applyProfileActivation`/`applyControlInterval` are idempotent and
  never rewrite prior bucket values.
- **Exposure.** `recordExposure({ exposureId?, rideId?, fromTick, toTick,
  certified?, source? })` records non-overlapping interval exposure split
  exactly across day/month boundaries (certified authoritative steps or
  `CERTIFIED_RIDE` with required `rideId`); `recordExposureStep(tick)` is the
  per-tick helper. Certified ticks yield `exposureSeconds = ticks / 120` and
  `CERTIFIED`; uncertified/truncated intervals are counted separately, never
  added to certified seconds, and mark the bucket `NOT_CERTIFIED`. Duplicate
  last-step or explicit-id replay is `DUPLICATE`; overlaps fail
  `EXPOSURE_OVERLAP`; oversized spans fail `EXPOSURE_INTERVAL_TOO_LARGE`.
- **Projection.** `projection({ tick? })` computes the current month's
  realized revenue and a separate projection
  `realizedRevenue * monthTicks / observedTicks` (exact BigInt `HALF_UP`
  integer minor units, `replacesRealizedRevenue: false`) using the observed
  interval from month start to the query tick. It returns `AVAILABLE` only
  with at least 10 terminal rides and 36,000 certified exposure ticks (300 s);
  otherwise `INSUFFICIENT_DATA` with closed `reason`/`reasons` (`NO_MONTH` when
  no bucket/observed window, `FEW_RIDES`, `SHORT_EXPOSURE`), `missing` minimum
  details, thresholds and `PARTIAL`/`partialNoteCode` for a partial current
  month (`comparableAsFullMonth: false`). Realized revenue fields always remain
  the bucket value.
- **History, capacity and reads.** `monthHistory({ window = 12, endTick? })`
  (max 24) and `dayHistory({ window = 30, endTick? })` (max 512) show only
  elapsed periods since the epoch, filling absent slots with `NO_DATA`.
  `aggregateBuckets` and `windowTotals` sum exact sums and divide once; totals
  are `NO_DATA` when no retained bucket has data. Cumulative `totals()` is
  maintained incrementally without reading buckets. FIFO limits default 512
  days / 24 months (configurable below hard caps) and 8192 idempotency keys;
  `overflowPolicy: 'EVICT'` evicts oldest with counters/last-eviction and keeps
  cumulative totals, while `'REFUSE'` rejects atomically with
  `DAY_HISTORY_LIMIT`/`MONTH_HISTORY_LIMIT`. `deleteBucket(periodId, { reason? })`
  removes a bucket (`MANUAL`/`RETENTION`) while preserving cumulative totals and
  refusing late writes with `PERIOD_DELETED`/`PERIOD_EVICTED`. All read models,
  totals, histories, projection, stats and snapshots structurally report
  `historyScans: 0` (`ledgerScans: 0`, `reviewScans: 0`) and structural zero
  XP/profile side effects.
- **Persistence.** `snapshot()` returns deep-frozen canonical state
  (calendar/limits/tick, retained buckets, cumulative totals, counters,
  idempotency records, exposure watermark, evicted watermarks and deleted ids);
  `restore()` requires a fresh instance, validates versions, limits, calendar,
  period identities, histogram/cost/exposure/rating invariants, idempotency keys
  and retained-vs-cumulative bounds atomically (`SNAPSHOT_INVALID`/
  `SNAPSHOT_VERSION`/`RESTORE_NOT_EMPTY`), and leaves state untouched on
  failure. `reset({ tick?, preserveStats? })` is the explicit low-level clean
  fixture reset; `dispose()` is idempotent. Company ledger (PBI 326),
  company evolution (PBI 327) and the read-only Company panel (PBI 349) are
  implemented foundations/UI; checkpoint/file persistence and live ride-cost
  ingestion remain planned.

---

## 7. Economic epochs, sessions, resets and persistence

`Status: Planned`

### 7.1 Epochs and session boundaries

- Each session has its own commercial ledger, reviews and KPI buckets. A brand
  new session starts with empty commercial history; rides from another session
  cannot leak into it because the economy is created/selected only after the
  ride lifecycle for the requested session is empty.
- Returning to an existing session preserves its history and opens a **new
  reporting epoch**. An explicit economic reset likewise opens a new epoch and
  **does not clear** the previous ledger, reviews or buckets. The epoch record
  tracks at least `{ index, startTick, resets }`.
- Before a session switch/reset, terminal rides already visible are settled
  (`flush`). Then the ride lifecycle closes active rides; active rides closed
  with `SCENARIO_RESET` are not settled and produce no invented fare or review.
  Already-settled history stays unchanged, and new-epoch rides are appended over
  it.
- The low-level economy `reset` used for a clean test/fixture clears its three
  owned structures together; production session reset must use the epoch
  boundary above rather than erasing history.
- **Style/profile reset does not erase commercial history.** Importing or
  resetting a driving profile has no effect on revenue, reviews, buckets,
  company ledger or XP. Importing a session may replace company data only
  through the versioned save/checkpoint contract with preview and confirmation.
- **Implemented clock boundary (PBI 322).** `src/sim/economy-clock.js` keeps
  every epoch record (`{ index, startTick, resets, reason, economyClockVersion,
  configId, config }`, where `resets` counts cumulative `EXPLICIT_RESET`
  boundaries) and opens a new reporting calendar series at the current tick for
  `SESSION_RETURN` or `EXPLICIT_RESET` without clearing prior epoch/event
  history; the low-level full `reset()` is explicit and separate for clean test
  fixtures. Ledger, review and KPI bucket reset behavior over this boundary
  remains partially implemented: `src/sim/kpi.js` (PBI 325) provides a pure
  `reconfigure` reporting-series boundary plus verified `snapshot`/`restore`
  and a separate low-level clean `reset`, but live composition of session/epoch
  boundaries into the ledger, reviews and KPI store remains planned. The PBI 323 tariff program and settlement ledger implement
  bounded `snapshot()`/`restore()` and their own low-level full `reset()` for
  clean fixtures (a skipped `SCENARIO_RESET` terminal is never settled);
  composition of epochs over them remains planned.

### 7.2 Persistence and migration

- The commercial ledger, reviews, KPI buckets, tariff/economy-clock versions,
  company ledger, evolution journal and configurations are saved together with
  the session checkpoint and an explicit schema/migration path.
- Reloading/restoring must not double-settle a ride, duplicate a review, repeat
  a fixed monthly cost or double-apply an investment/upgrade.
- Exporting a session may include economy data; exporting a driving profile does
  **not** include revenue, commercial progress or company data.
- Snapshot/restore contracts are versioned. For company evolution, restore
  requires the company finance ledger to already be restored to the same
  operational state; restore either replays the evolution journal over the real
  registry or adopts restored investments/vehicles while verifying cash, level
  and slot. It does not invent a second save file. **Implemented pure
  foundation (PBI 327):** `src/sim/company-evolution.js` adopts restored
  company investments/vehicles and verifies finance tick/cash/investments/
  active schedule, company level, fleet slots/classes and restored actor lane
  routes; tampered or inconsistent snapshots are rejected atomically. Durable
  save-row wiring remains planned.
- Base has no save system beyond sprint bests: the proposed path is
  `proposed: src/core/save.js`; file persistence, reload and atomic session
  import are `Status: Planned`.

---

## 8. Company finance and operating costs

`Status: Partial` — implemented pure foundations in `src/sim/company-finance.js`
(PBI 326, `tests/company-finance.test.mjs`) and `src/sim/company-evolution.js`
(PBI 327, `tests/company-evolution.test.mjs`; §9.5); PBI 349 composes a minimal
live in-memory ledger/evolution over the live fleet actors in `src/main.js` and
adds the accessible Company panel (§10.4). Live ride-cost ingestion, fixed-cost
scheduling and durable persistence wiring remain planned.

### 8.1 Separation and definitions

The company has a **separate ledger** (`src/sim/company-finance.js`, schema
version 1). It does not import or write the revenue settlement ledger, review
store, KPI store or any XP/profile store. Revenue is copied read-only from an
accepted revenue settlement fact supplied by the caller; the company ledger
never calls a write method on the commercial ledger.

Read cost/ownership counters include `historyScans: 0`, `xpWrites: 0`,
`economyWrites: 0`, and `investmentWrites` counting only company investments in
the company ledger (zero when there are no investments). Negative profit has no
path to XP.

| Concept | Definition | Source |
| --- | --- | --- |
| Revenue | Ride income after refunds | Commercial settlement ledger (copied read-only) |
| Operating cost | Expense attributed to a ride or a simulated month | Company ledger |
| Profit | `revenue − operating costs` | Company ledger |
| Cash | Company available cash, never negative | Company ledger |
| Fleet value | Sum of remaining acquisition values of owned vehicles | Company evolution / fleet |
| Company level | Cumulative reinvested profit thresholds | Company evolution, separate from XP |

### 8.2 Per-ride cost entries and adjustments

- A terminal ride produces **exactly one immutable per-ride cost entry**, keyed
  by `rideId` for idempotency. A second delivery is `DUPLICATE` and changes
  nothing. The entry carries the ride's revenue settlement reference and
  versioned cost lines.
- Per-ride categories are **`ENERGY`**, **`MAINTENANCE`**, **`INCIDENT`** and
  **`SERVICE`**. Each category has its own `costModelVersion`; each stored line
  keeps the version used to produce it, so a model change never rewrites old
  entries.
- Monthly fixed categories are **`INSURANCE`**, **`SALARIES`** and
  **`LICENSES`**. They are applied **once per simulated month**, independent of
  whether any ride occurred. A month with zero rides is a real bucket with
  `terminalRides: 0`, fixed costs and negative profit—not `NO_DATA`.
- A cancellation without passenger keeps the gross cost entry and adds an
  explicit signed adjustment **`SERVICE_NOT_DELIVERED`**; it does not rewrite
  the gross service line. An explicit refund is a separate signed adjustment
  referencing the original entry. Signed adjustments make the resulting cost
  inspectable without history rewrites.
- `netCost = grossCost + adjustments`.
  `profit = revenue − netCost`.
- `cashBeforeInvestmentMinorUnits = max(0, initialCash + profit)`.
  `cash = max(0, initialCash + profit − investments)`.
  Uncovered loss (when `initialCash + profit` is negative) is reported
  separately; cash is clamped at zero. Bankruptcy and fleet consequences of
  sustained loss remain a follow-up, not part of V1.
- Investments are cash outflows in separate entries with an investment model
  version; they are **not** an operating cost category and do not reduce
  operating profit.

### 8.3 Default cost calibration (proposed values)

These are calibration proposals, not certified or market-confirmed values.
PBI 326 encodes them as authored provisional versioned calibration in the
default schedule `costs-sda-v1` (`src/sim/company-finance.js`). Changing any
value creates a new `costScheduleVersion` without rewriting history.

| Category | Default | Application |
| --- | ---: | --- |
| `ENERGY` | 60 SDA/km | Each costed ride |
| `MAINTENANCE` | 45 SDA/km | Each costed ride |
| `INCIDENT` | 2,500 SDA/incident | Ride or event with explicit incident facts |
| `SERVICE` | 40 SDA/ride | Terminal ride service |
| `INSURANCE` | 1,200 SDA/month | Fixed per simulated month |
| `SALARIES` | 2,400 SDA/month | Fixed per simulated month |
| `LICENSES` | 400 SDA/month | Fixed per simulated month |
| Initial company cash | 50,000 SDA | Starting company balance |

- Implemented v1 per-ride inputs, defined explicitly by the versioned schedule:
  `ENERGY` and `MAINTENANCE` charge the planned ride distance
  (`plannedDistanceM` quantized to millimetres, rate per km);
  `INCIDENT` charges the caller's explicit non-negative integer `incidentCount`
  (omitted means `0` incident facts, never an invented incident); `SERVICE`
  charges the flat rate once per terminal ride. Each distance/category term is
  computed with exact BigInt rational arithmetic and the schedule's closed
  rounding mode (`HALF_UP` default; `HALF_EVEN`, `CEIL`, `FLOOR` supported). No
  driving-style, vehicle-class or other coefficient is inferred in v1. The cost
  model never alters the revenue tariff.

### 8.4 Implemented contract (PBI 326)

`src/sim/company-finance.js` implements the pure deterministic separate company
ledger in `tests/company-finance.test.mjs` (composed minimally in-memory in
`src/main.js` for the Company panel since PBI 349; live ride-cost ingestion,
fixed-cost scheduling and persistence remain planned). It
imports only pure lexicon helpers (`economy-clock.js`, currency constants from
`economy-tariff.js`, `ride-fsm.js`); it never imports or writes the commercial
settlement ledger, reviews, KPI, progression or profile stores. All events use
explicit integer ticks at fixed 120 Hz; there is no `Date`, `performance.now`,
DOM, renderer, timer, network or `Math.random`.

- **Factory, schedule and definitions.** `createCompanyFinanceLedger(options)`
  (alias `createCompanyFinance`) accepts closed options `costSchedules`,
  `activeCostScheduleVersion`, `initialCashMinorUnits`, `clockConfig`,
  `epochStartTick`, `epochIndex`, `tick`, `maxSchedules`, `maxMonths`,
  `maxEntries`, `maxAdjustments`, `maxInvestments`,
  `maxIdempotencyKeys`. Default schedule `costs-sda-v1` stores provisional
  rates in integer SDA minor units (ENERGY 6,000/km = 60 SDA/km, MAINTENANCE
  4,500/km = 45 SDA/km, INCIDENT 250,000/incident = 2,500 SDA, SERVICE 4,000 =
  40 SDA/ride, INSURANCE 120,000 = 1,200 SDA/month, SALARIES 240,000 = 2,400
  SDA/month, LICENSES 40,000 = 400 SDA/month) and per-category model versions
  (`energy-cost-v1`, `maintenance-cost-v1`, `incident-cost-v1`,
  `service-cost-v1`, `insurance-cost-v1`, `salaries-cost-v1`,
  `licenses-cost-v1`); default initial cash is 5,000,000 minor units (50,000
  SDA). `createCompanyCostSchedule` validates closed fields, non-negative
  integer rates, non-SDA currency rejects, closed rounding modes and versioned
  model identifiers. `registerCostSchedule` adds a new version idempotently
  (`REGISTERED`/`EXISTING`; conflicting version reuse
  `SCHEDULE_VERSION_CONFLICT`, capacity `SCHEDULE_LIMIT`), and
  `setActiveCostSchedule`/`activeCostScheduleVersion`/`schedule`/`schedules`
  activate it for future events only. Existing entries and fixed lines keep
  the `costScheduleVersion` and per-category `costModelVersion` that produced
  them; re-delivery of an old ride after a schedule change remains `DUPLICATE`
  and changes nothing.
- **Immutable per-ride entries and duplicates.** `recordRideCost(fact)` takes
  closed terminal facts copied read-only from an accepted revenue settlement
  (`rideId`, `tick`, `terminalState`/`state`, closed `terminalReason`/`reason`,
  `passengerAboard`, `revenueMinorUnits`, optional `settlementId`,
  `pricingVersion`, required `plannedDistanceM`, optional explicit
  `incidentCount`, currency checks; `ride-settlement:<rideId>` is the default
  reference) and stores exactly one deep-frozen `RIDE_COST_ENTRY` keyed by
  `company-cost:<rideId>` (`entryId: company-cost-entry:<rideId>`). The entry
  carries four stable lines in order `ENERGY`, `MAINTENANCE`, `INCIDENT`,
  `SERVICE` (`lineId: company-cost-line:<rideId>:<CATEGORY>`, category,
  `costModelVersion`, quantity, unit, rate, amount), immutable gross cost and a
  `monthPeriodId`. A second delivery of the same `rideId` returns status
  `DUPLICATE`, reason `DUPLICATE`, `duplicate: true` and a `conflict` flag when
  facts differ, before freshness checks; it changes no totals, month bucket,
  entry, adjustment, revenue or tick (only diagnostic duplicate counters).
  Malformed inputs throw `CompanyFinanceError` with closed
  `COMPANY_FINANCE_ERROR_REASONS`; a new event with a decreasing tick is
  `STALE_TICK`.
- **Cancellation, refunds and signed adjustments.** A passenger-less
  `CANCELLED` terminal ride keeps the full frozen gross entry (all four lines,
  including SERVICE) and atomically appends one explicit signed
  `SERVICE_NOT_DELIVERED` adjustment (`service-not-delivered:<rideId>`) with
  the negative SERVICE line amount, linked to `entryId`, `rideId`, SERVICE
  `lineId` and its model/schedule versions (a zero-rate SERVICE line yields no
  zero-amount adjustment). Cancellation with a passenger and `FAILED` rides keep
  gross costs only. Explicit signed adjustments are appended through
  `applyAdjustment({ adjustmentId, rideId, amountMinorUnits, cause, tick,
  lineId? })` with closed manual causes `EXPLICIT_REFUND` (must be negative),
  `COST_CORRECTION` and `GOODWILL_CREDIT`; `SERVICE_NOT_DELIVERED` is
  ledger-owned. Adjustments reference the original `entryId`/`rideId` (and
  optional original line), never rewrite the entry or its lines, are recorded
  in the month of their own tick, and update `netCost = grossCost +
  adjustments` and `profit = revenue − netCost`. Exact replay returns
  `DUPLICATE` (no business change); conflicting id reuse throws
  `ADJUSTMENT_ID_CONFLICT`; missing/evicted entries return `REJECTED` with
  `ENTRY_NOT_FOUND`; negative adjustments that would make entry net cost
  negative return `REJECTED` `ADJUSTMENT_EXCEEDS_COST`. `entryReadModel` exposes
  the immutable entry, retained linked adjustments, cumulative
  `adjustmentMinorUnits`, `netCostMinorUnits` and `profitMinorUnits`.
- **Monthly fixed costs and real zero-ride buckets.**
  `applyFixedCosts({ tick })` (alias `applyMonthlyFixedCosts`) derives the
  economy-clock month period for `tick` and applies `INSURANCE`, `SALARIES`
  and `LICENSES` lines exactly once per simulated month keyed
  `company-fixed:<periodId>` (`fixedCostEntryId: company-fixed:<periodId>`,
  line IDs `company-fixed-line:<periodId>:<CATEGORY>` with schedule and model
  versions). Re-delivery in the same month returns `DUPLICATE` before freshness
  and changes nothing. A month with fixed costs and zero rides is a real
  `AVAILABLE` month bucket with `terminalRides: 0`, fixed category costs and
  negative profit (`profitIsNegative: true`); a missing/never-applied month
  read returns `NO_DATA` with null financial values and `getMonth` returns
  null. `monthHistory({ window = 12, endTick, max 24 })` lists only elapsed
  periods from the epoch and fills absent slots with `NO_DATA`. Rides and fixed
  costs in the same month aggregate in one bucket; fixed costs never depend on
  rides.
- **Profit, cash and uncovered loss.** Totals and month read models keep
  revenue, per-category gross costs, signed adjustments, `grossCostMinorUnits`,
  `netCostMinorUnits = grossCostMinorUnits + adjustmentMinorUnits`,
  `profitMinorUnits = revenueMinorUnits − netCostMinorUnits`, per-month
  completeness (`PARTIAL`/`COMPLETE`), `terminalRides`, counts, investment
  totals and frozen metadata. Cash formulas are exact:
  `cashBeforeInvestmentMinorUnits = max(0, initialCash + profit)`,
  `cashMinorUnits = max(0, initialCash + profit − investments)` and
  `uncoveredLossMinorUnits = max(0, −(initialCash + profit))`; negative profit
  is never clamped away and uncovered loss is reported separately.
- **Separate investments.** `recordInvestment({ investmentId,
  amountMinorUnits, tick, investmentModelVersion?, kind?, referenceId? })`
  stores an immutable separate `COMPANY_INVESTMENT` cash-outflow entry keyed
  `company-investment:<investmentId>` with closed kinds
  (`GENERAL`/`VEHICLE_PURCHASE`/`COST_UPGRADE`) and a bounded
  `investmentModelVersion` (default `company-investment-v1`). Investments are
  never an operating cost category: they appear separately in totals/months
  (`investmentsMinorUnits`, `investmentCount`), do not change gross/net
  operating cost or operating profit, and reduce cash only. They are refused
  with `REJECTED` `INSUFFICIENT_CASH` when the outflow would make cash
  negative; exact duplicate id delivery is `DUPLICATE`, conflicting reuse
  throws `INVESTMENT_ID_CONFLICT`. Only accepted investments increment
  `investmentWrites`.
- **Ownership counters and negative-profit separation.** Stats, totals,
  read models, month/entry read models and snapshots structurally report
  `historyScans: 0`, `xpWrites: 0`, `economyWrites: 0` and
  `investmentWrites` (counting accepted company investments only; zero before
  any investment), plus a frozen `sideEffects` object with zero
  `xpWrites`/`xpDebits`/`xpCredits`/`profileWrites`/`levelWrites`/
  `learningWrites`/`economyWrites`/`historyScans`. Totals and months are
  maintained incrementally without rescanning entries or history. There is no
  import, write method or data path from negative profit to XP, player level
  or a driving profile.
- **Bounds and capacity.** Limits default/hard: 64/256 schedules, 24/24 months,
  4096/4096 entries, 4096/4096 adjustments, 4096/4096 investments and
  8192/8192 idempotency keys. Registries evict oldest FIFO entries with
  counters and preserve cumulative totals; entry/line history remains
  immutable. Month eviction updates `evictedThroughMonthIndex`; evicted months
  read as `NO_DATA`, cumulative totals survive, and writes targeting evicted
  periods are refused with closed `PERIOD_EVICTED` when reached. Bounded
  idempotency key eviction follows the sibling ledger/KPI bounds.
- **Persistence, reset and disposal.** `snapshot()` returns deep-frozen
  canonical versioned state (schema/units/tickHz, calendar config,
  epoch/limits, initial cash, schedules and active version, retained months
  with fixed lines, entries with recomputable lines, per-entry cumulative net
  adjustments, adjustments, investments, idempotency records, evicted
  watermark, incremental totals, counters, last refusal/eviction and ownership
  counters). `restore()` requires a fresh instance (`RESTORE_NOT_EMPTY`),
  validates versions (`SNAPSHOT_VERSION`), limits/initial cash/calendar,
  schedules, month/calendar metadata, fixed lines against schedule, entry
  lines recomputed from facts and their schedule version, adjustment links,
  investment entries, idempotency records, retained-vs-cumulative totals and
  counters, and rejects any tamper/inconsistency atomically with
  `SNAPSHOT_INVALID`/`SNAPSHOT_VERSION` while leaving the fresh ledger
  untouched; it adopts the snapshot calendar/schedules. `reset({ tick?,
  preserveStats? })` is the explicit low-level clean-fixture reset and
  `dispose()` is idempotent. Company evolution is implemented as a pure
  foundation in §9.5 (PBI 327); PBI 349 composes a minimal live in-memory
  company finance/evolution composition over the live fleet actors in
  `src/main.js` and exposes it through the accessible Company panel (§10.4),
  while live ride-cost ingestion/fixed-cost scheduling and durable save rows
  remain planned.
- Monthly reporting keeps revenue, cost per category, adjustments, profit and
  completeness separately, and reports `historyScans: 0` from incremental
  aggregates.

---

## 9. Company level, purchases and upgrades

`Status: Partial` — implemented pure foundation in `src/sim/company-evolution.js`
(PBI 327, `tests/company-evolution.test.mjs`) over the separate company ledger
in `src/sim/company-finance.js` (PBI 326): company level, six one-time offers,
five cost-reduction upgrades, pending next-month cost modifiers, closed atomic
refusals, real fleet/actor route composition adapters and verified
snapshot/restore. PBI 349 composes a minimal in-memory ledger/evolution over the
live fleet actors in `src/main.js` and adds the accessible Company panel
(§10.4); live ride-cost ingestion and durable save rows remain planned.

Evolution uses the **same company ledger**, extended with an investment journal
and versioned cost modifiers. There is no second ledger, second registry or
XP/profile store.

### 9.1 Company level

```text
reinvestedProfitMinorUnits =
  min(investmentMinorUnits, profitHighWaterMinorUnits)
companyLevel = levelFor(reinvestedProfitMinorUnits)
```

- Level 1 = **0**, level 2 = **5,000**, level 3 = **15,000**, level 4 =
  **35,000**, level 5 = **70,000**, level 6 = **120,000 SDA reinvested**
  (versioned level table).
- `investmentMinorUnits` and `profitHighWaterMinorUnits` are monotonic, so a
  later loss does not lower company level. Profit alone does not raise the
  level: money must be reinvested through a purchase or upgrade.
- Company level is a pure function of reinvested profit; it never reads or
  writes the player's XP/level or `PlayerProgress`. Negative profit never
  retracts XP, lowers player level or deletes a learned profile.

### 9.2 Vehicle offers and purchases

- There are **six one-time vehicle offers** in a versioned vehicle catalog.
  Each offer has a real mechanical class (`sedan` or `compact` from the fleet
  class catalog in [FLEET.md](FLEET.md)), a cost, and a required company level.
  Exact offer costs/levels/classes are calibration data to author; they are not
  in the base.
- An accepted purchase:
  1. checks offer validity, one-time ownership, company level, cash and fleet
     capacity;
  2. spends the cost as a company investment/cash outflow;
  3. adds the taxi to the **same fleet registry** (slot preserved from the
     registry, never a presentation slot) and respects the **30-taxi** capacity;
  4. creates the real actor and starts it with a real lane route through the
     same composition as any other taxi.
- A purchase and its actor spawn are atomic from the caller's observable
  perspective. Any refusal leaves cash, fleet/registry, actor composition and
  journal unchanged. Buying the same offer twice is `ALREADY_OWNED`.
- Fleet value is the sum of remaining acquisition values of owned vehicles,
  with no depreciation model in V1; the initial fleet's acquisition basis is an
  open decision (§12).

### 9.3 Cost-reduction upgrades

- There are **five upgrades** in a versioned upgrade catalog. Each has a cost,
  required company level and a versioned effect reducing exactly one operating
  cost category.
- Effects are recorded in basis points and are versioned; the legacy boundaries
  state both a declared-effect range of **5,000–10,000 basis points** and a
  **50% (5,000 bp) cap on actual reduction**. The target catalog must resolve
  and test the effective cap before implementation.
- An accepted upgrade spends cash and records a versioned
  **`CompanyCostModifierEntry`** in the company ledger. Its effect begins at the
  **start of the next simulated month** (pending effects are visible before
  then) and applies to new cost lines only using the base schedule plus the
  modifier's basis points. Historical cost entries are never rewritten.
- Upgrades affect **only company operating costs**. They do not create a
  driving-profile version, change physics, alter KPI revenue/review formulas or
  write the profile store. A future upgrade affecting driving parameters would
  require an explicit profile version with provenance, not an invisible
  override.
- A company level gates offers/upgrades but does not lock/remove classes or
  taxis already owned.

### 9.4 Refusals and invariants

The refusal vocabulary is closed:

`INSUFFICIENT_CASH`, `LEVEL_REQUIRED`, `ALREADY_OWNED`, `FLEET_UNAVAILABLE`,
`FLEET_CAPACITY`, `FLEET_REFUSED`, `LEDGER_REJECTED`, `INVALID_OFFER`,
`INVALID_INPUT`.

- Any purchase/upgrade that would make cash negative is refused with
  `INSUFFICIENT_CASH` and changes nothing. Insufficient level is
  `LEVEL_REQUIRED`; duplicate ownership is `ALREADY_OWNED`; missing fleet
  integration/registry or actor capacity maps to the closed fleet/ledger errors.
- A purchase may add up to the 30-taxi limit; the 31st taxi must be refused
  (`FLEET_CAPACITY`) with no partial cash deduction or orphan actor.

### 9.5 Implemented contract (PBI 327)

`src/sim/company-evolution.js` implements the pure deterministic company
evolution foundation (`tests/company-evolution.test.mjs`; composed minimally
over the live fleet actors in `src/main.js` for the Company panel since PBI
349, while live ride/settlement cost producers and persistence remain planned).
It imports only `economy-clock.js`, currency constants from
`economy-tariff.js`, `company-finance.js` and `fleet-registry.js`; it never
imports or writes PlayerProgress/XP, driving-profile, profile-store, commercial
settlement-ledger, review, KPI or tariff-schedule modules. There is no wall
clock, browser global, renderer, timer, network or unseeded randomness. All
offers/upgrades/level data are authored provisional versioned calibration, not
certified market data.

- **Factory and ports.** `createCompanyEvolution({ finance, fleet?, levelTable?,
  offerCatalog?, upgradeCatalog?, clockConfig?, epochStartTick?, epochIndex?,
  tick?, initialFleetAcquisitionBasisMinorUnits?, maxJournalEntries?,
  maxModifierEntries?, baseCostScheduleVersion? })` composes the existing
  company finance ledger port (cash, investments, schedules, profit) and a
  fleet/actor port (`counts/get/spawnTaxi/removeTaxi`, optional `getActor`).
  `createFleetRegistryEvolutionPort({ registry, actorPort })` adds the taxi to
  the same real fleet registry, calls the injected actor `spawnActorForVehicle`
  spawn/route port and rolls the registry entry back on actor failure;
  `createFleetActorsEvolutionPort(fleetActors)` uses the real live fleet actors'
  atomic `spawnActor`/`removeActor` path; `createCompanyEvolutionComposition`
  wires finance plus either live fleet actors or registry + actor port.
- **Company level.** Versioned `company-levels-v1` thresholds are
  `0 / 500,000 / 1,500,000 / 3,500,000 / 7,000,000 / 12,000,000` minor units
  (`0 / 5,000 / 15,000 / 35,000 / 70,000 / 120,000` SDA). Exported pure
  `levelForReinvestedProfitMinorUnits` and `computeCompanyLevel` implement
  `reinvested = min(investmentMinorUnits, profitHighWaterMinorUnits)` and the
  level lookup. Instance `companyLevel()`/`companyLevelDetails()` read the
  monotonic profit high-water and finance investments; profit alone does not
  raise the level, later losses never lower it and negative profit has no path
  to XP, player level or a driving profile.
- **Vehicle offers and purchases.** `company-vehicle-offers-v1` has six
  one-time offers with real `sedan`/`compact` classes:
  `offer-compact-city` (compact, 500,000 minor / 5,000 SDA, level 1),
  `offer-sedan-city` (sedan, 750,000 / 7,500, level 1),
  `offer-compact-club` (compact, 1,500,000 / 15,000, level 2),
  `offer-sedan-club` (sedan, 2,500,000 / 25,000, level 3),
  `offer-compact-pro` (compact, 4,000,000 / 40,000, level 4) and
  `offer-sedan-pro` (sedan, 6,000,000 / 60,000, level 5). `purchaseOffer({
  offerId, tick })` (alias `purchaseVehicleOffer`) checks catalog validity,
  one-time ownership, company level, cash, fleet availability and 30-taxi/
  70-vehicle capacity, records a separate `VEHICLE_PURCHASE` investment in the
  company finance ledger, preserves the registry-returned semantic slot and
  requires the actor port to return a real lane route (`laneId` +
  `routePath` starting with `laneId`). Duplicate ownership is `ALREADY_OWNED`;
  the 31st taxi is `FLEET_CAPACITY`; any refusal leaves cash, finance ledger,
  registry, actors and investment journal unchanged (a post-spawn ledger
  rejection rolls back the actor/registry entry). `fleetValue` is the sum of
  remaining acquisition values without depreciation; the initial fleet basis
  is only used when explicitly configured via
  `initialFleetAcquisitionBasisMinorUnits`, otherwise state is
  `UNAVAILABLE/INITIAL_FLEET_ACQUISITION_BASIS_OPEN` with the owned purchase
  acquisition value reported separately.
- **Cost upgrades and modifiers.** `company-cost-upgrades-v1` has five upgrades,
  each reducing exactly one operating cost category: `upgrade-energy-efficiency`
  (`ENERGY`, 800,000 minor, level 1, declared 5,000 bp),
  `upgrade-maintenance-plan` (`MAINTENANCE`, 1,200,000, level 1, declared
  6,000 bp), `upgrade-incident-prevention` (`INCIDENT`, 1,800,000, level 2,
  declared 7,500 bp), `upgrade-service-automation` (`SERVICE`, 2,000,000,
  level 3, declared 8,000 bp) and `upgrade-insurance-package` (`INSURANCE`,
  2,500,000, level 4, declared 10,000 bp). Declared effects must be integer
  `5,000–10,000` bp; actual effective reduction is explicitly
  `min(declared, 5,000)` (50% cap) and per-category aggregate stacking is also
  capped at 5,000 bp. `purchaseUpgrade({ upgradeId, tick })` spends cash as a
  `COST_UPGRADE` company investment and records an immutable versioned
  `CompanyCostModifierEntry` (`COMPANY_COST_MODIFIER_ENTRY`,
  `modifierEntryId: company-cost-modifier:<upgradeId>`) with category,
  declared/effective basis points, modifier version, base schedule and
  `effectiveFromTick = economyNextMonthStartTick(tick)` (start of next
  simulated month). Pending entries are visible before then via
  `pendingCostModifiers()`, `costModifiers()` and `readModel()`; `active...`
  and status become `ACTIVE` at the effective tick. `advanceTo(tick)`/`sync()`
  registers a deterministic derived cost schedule in company finance
  (`deriveModifiedCostSchedule`: base schedule plus modifier basis points,
  HALF_UP integer rates, 50% aggregate cap, versioned `+mod-<hash>` schedule)
  and activates it for new cost lines only; `recordRideCost`/`applyFixedCosts`
  wrappers synchronize due modifiers before delegating. Historical entries,
  fixed lines and months keep their original schedule/model versions and
  amounts and are never rewritten. Upgrades never create a driving-profile
  version, change physics, alter tariff/KPI/review formulas or write a profile
  store.
- **Closed refusals and atomics.** `COMPANY_EVOLUTION_REFUSAL_REASONS` is the
  closed set `INSUFFICIENT_CASH`, `LEVEL_REQUIRED`, `ALREADY_OWNED`,
  `FLEET_UNAVAILABLE`, `FLEET_CAPACITY`, `FLEET_REFUSED`, `LEDGER_REJECTED`,
  `INVALID_OFFER`, `INVALID_INPUT`; operation refusals return frozen
  `{ ok: false, status: 'REFUSED', reason, unchanged: true, ... }` with
  structural zero side effects. Construction/restore errors carry closed
  `COMPANY_EVOLUTION_ERROR_REASONS` (`INVALID_OPTIONS`/`INVALID_INPUT`/
  `INVALID_LEVEL_TABLE`/`INVALID_CATALOG`/`INVALID_SCHEDULE`/`DISPOSED`/
  `SNAPSHOT_INVALID`/`SNAPSHOT_VERSION`/`RESTORE_NOT_EMPTY`/
  `FINANCE_MISMATCH`/`FLEET_MISMATCH`).
- **Snapshot/restore, reset and counters.** `snapshot()` returns deep-frozen
  canonical versioned state including catalogs/calendar/limits, high-water,
  level, purchase/upgrade/modifier records, investment journal, applied
  schedule, expected finance state (tick/cash/investments/investment writes/
  profit/active schedule/investment ids), fleet value, counters and structural
  zero side effects. `restore()` requires a fresh instance and a company finance
  ledger already restored to the same state; it verifies cash, investment
  writes, active/derived schedules, every owned investment, computed level,
  every purchase vehicle slot/class in the real registry and its restored actor
  lane route, rejecting tampered/inconsistent finance or fleet state atomically
  with the state untouched (`SNAPSHOT_INVALID`/`SNAPSHOT_VERSION`/
  `RESTORE_NOT_EMPTY`/`FINANCE_MISMATCH`/`FLEET_MISMATCH`). `reset({ tick?,
  preserveStats? })` is the explicit low-level clean-fixture reset (caller owns
  finance/fleet reset), `dispose()` is idempotent and `stats()`/`readModel()`/
  `snapshot()` structurally report `historyScans: 0`, `xpWrites: 0`,
  `profileWrites: 0`, `economyWrites: 0`, `revenueLedgerWrites: 0`,
  `profileStoreWrites: 0` and the zero `sideEffects` object. PBI 349 composes a
  minimal in-memory finance/evolution instance over the live fleet actors in
  `src/main.js` and adds the accessible Company panel (§10.4); live ride-cost
  ingestion and durable save rows remain planned.

---

## 10. UI: live HUD, KPI/city dashboard and company panel

`Status: Partial` — base HUD/atlas/pause infrastructure is `Status: Implemented
in base`; §10.1 economy HUD, §10.2 KPI history and §10.3 City dashboard were
implemented in PBI 348 (`src/ui/economy-hud.js`, `src/ui/kpi-panel.js`,
`src/ui/city-panel.js`) and composed in `src/main.js` with native host-mounted
`KPIs`/`City` triggers and host-owned hotkey `K`. PBI 349 implements §10.4
(`src/ui/company-panel.js`, `tests/company-ui.test.mjs`,
`tools/probe-company-panel.mjs`) with a native host-mounted `Company` trigger
(no dedicated hotkey) over a minimal real in-memory company finance/evolution
composition wired to the live fleet actors in `src/main.js`; live
ride/settlement cost producers, fixed-cost scheduling and durable persistence
remain planned.

### 10.1 Live economy HUD

`src/ui/economy-hud.js` — `Status: Implemented` (PBI 348,
`tests/kpi-ui.test.mjs`, `tools/probe-kpi-city-ui.mjs`). Contract:
`projectEconomyHud()`, `createEconomyHudService()` (incremental `kpi.readDay/
readMonth/totals`, ledger totals/stats, review readModel, last observed ride)
and `createEconomyHud()` (DOM strip, throttle 12 ticks, changed-line writes,
zero listeners, inactive/closed zero reads, structural zero history/ledger
scans and XP writes).

- One `role="status"` strip, **zero listeners**, reads the compact read model at
  **10 Hz = every 12 ticks**, and writes only lines whose projected text changed.
- Shows simulated day/month, revenue, completed/terminal rides, rating,
  exposure, session total, settle/duplicate/rejected/review counters and the
  last ride, plus a compact SVG icon/short transition. Detailed lines may remain
  in the DOM for the contract/tests without occupying the main screen.
- It has **no charts, historical tables, dialogs or hotkey**; those belong to
  the KPI/company panels. A closed/inactive HUD never scans history
  (`historyScans: 0`, zero ledger scans).
- Labels always say "simulated day/month" (not real calendar) for economic
  periods.

### 10.2 KPI history panel

`src/ui/kpi-panel.js` — `Status: Implemented` (PBI 348,
`tests/kpi-ui.test.mjs`, `tools/probe-kpi-city-ui.mjs`). Contract:
`buildKpiHistoryProjection()`/`projectKpiReadModel()`,
`downsampleVisualDays()`, `createKpiUiService({ kpi, getTick })`,
`createKpiPanel({ host, service, triggerParent })`, host-owned hotkey `K`
(`KeyK`) in `src/main.js` guarded against editable/IME/modals/non-playing
states and legacy trigger hiding. Live KPI read models come directly from the
real `src/sim/kpi.js` store; no second store/clock exists in the UI.

- A native button (for example `KPIs`, mounted by the host) opens a single
  `role="dialog"` with `aria-labelledby`/`aria-describedby`. The dialog reads
  the history projection, not a ledger/store/renderer/clock of its own.
- **Periods:** default window **12 simulated months**, maximum **24**. The
  selector fills slots month by month from the snapshot:
  - absent month → `NO_DATA`, null values, text "no data";
  - existing month with zero revenue → real `0 SDA` with its sample retained;
  - current month → `PARTIAL` with the partial-month note and separate projected
    bar;
  - a fresh world shows only months elapsed since its epoch, never 12 invented
    future/past slots.
- **Charts:** primary KPIs are monthly fleet revenue and average customer rating
  (0–5). Secondary charts show completed rides per day, reviews per day, the
  0–5 rating histogram and daily mean. Each chart has period, unit, observation
  count, keyboard-accessible table and tooltip; values are never only colour.
  Monthly table has a stable row per selected month; daily table rows follow
  visual points; histogram has six rows 0–5; all tables use `<caption>`, `<th
  scope>` and text.
- **Averages:** always `ratingSum / reviewCount` over exact sums for the window
  and every visual group. Grouped days preserve exact sums and covered-day
  count (`exactPoints`); tooltip/table show exact values. A period with rides
  and no reviews has `NO_REVIEWS`, not a perfect score.
- **Downsampling is visual only:** default **60 points**, maximum **90**;
  exact days remain available up to capacity and tables use exact values.
- **Projection:** same thresholds as §6.2 (10 terminal rides, 300 s exposure);
  missing thresholds show `INSUFFICIENT_DATA` with `FEW_RIDES`,
  `SHORT_EXPOSURE` or `NO_MONTH`; projection never substitutes for realized
  revenue.
- **Cost/refresh:** open panel may refresh at most **10 Hz (every 12 ticks)**;
  when closed `update()`/`refresh()` return **`SKIPPED_CLOSED`** with zero
  reads/renders. `historyScans` remains structurally 0.
- **Accessibility:** focus moves to Close on open; Tab/Shift+Tab stay trapped;
  Escape closes through the host surface and restores previous focus; panel
  installs no `window`/`document` listeners. The host owns hotkey `K` (ignore
  in input/textarea/select, during IME composition, while another modal is
  visible, or while the host is not in its playing state). The host hides a
  duplicate legacy panel button when its own `KPIs` button exists. A hidden
  closed dialog retained for focus restoration must not block driving keys
  (`[hidden]` is not a modal).
- **Pause:** decided by the host composition, not by the panel. In
  manual/learning driving or a modal surface, opening suspends simulation with
  the host's `panel` pause cause and closing restores the exact prior mode. If
  the target adds an explicit AUTO observation mode where live panels are
  allowed, the panel may remain live without suspending simulation; base has no
  such observation mode, so the default is host modal pause. The panel has no
  path to the simulation tick and never changes control mode.

### 10.3 City dashboard and consequence feedback

`src/ui/city-panel.js` — `Status: Implemented` (PBI 348,
`tests/kpi-ui.test.mjs`, `tools/probe-kpi-city-ui.mjs`). Contract:
`projectCityDashboard()`, `projectCityConsequenceFeedback()`,
`buildCityConsequenceHudPlan()`, `createCityUiService()`,
`createCityPanel({ host, service, triggerParent })` and
`createConsequenceHud({ document, parent, service, isActive })`. Missing
owners report UNAVAILABLE with closed reasons; no second ledger/store is owned.

- A native `City` dashboard projects existing ride, health, incident and ETA
  read models without recalculating indicators or adding a ledger. When an
  owner is not mounted, its data is `UNAVAILABLE` with a closed reason, not
  zero. Blocked counts are real zero only while no explicit block fact exists.
  Total distance is the sum of real planned route lengths; exposure is the
  certified ride exposure or `NOT_CERTIFIED` when truncated.
- Consequence feedback compares the **current simulated day** with the
  immediately previous simulated day retained in the same snapshot. Each side
  is an exact copy of the day bucket (`revenueMinorUnits`, completed/failed/
  cancelled rides, `reviewCount`, `ratingSum`, histogram 0–5). Mean is
  `ratingSum / reviewCount`, null at zero reviews.
  - `state`: `COMPARABLE`, `NO_BASELINE`, `NO_EVENT`;
  - `currentDayMatchesTick`: whether the reported bucket is the tick's day or
    the last retained day;
  - direction: `UP`, `DOWN`, `FLAT`, `UNKNOWN`;
  - rating availability: `AVAILABLE`, `CURRENT_EMPTY`, `BASELINE_EMPTY`,
    `NO_BASELINE`;
  - service incidents = failed + cancelled rides; "low reviews" = scores 0–2
    from the histogram.
- A first day with data is never presented as a decline; a world with no events
  produces no comparison. The read model structurally reports
  `xp: { debits: 0, credits: 0, negativeCredits: false }`: no commercial
  consequence has a path to an XP ledger. Feedback text never promises XP loss
  (`-XP`, "loss", "penalty", "negative XP" are forbidden in projected
  consequence copy).
- Consequence HUD is a single `role="status"` with zero listeners, reads at
  most **10 Hz (every 12 ticks)**, writes only the plan whose projection
  changed, has structural `historyRebuilds: 0` and `xpLossMessages: 0`. Before
  the first commercial event the read model is null and the HUD stays hidden.
  Mission plan is `NONE` with `xpGranted: 0` until a future mission system
  exists; style fidelity copies the real control mode and the last review's
  comfort term. No consequence writes XP.

### 10.4 Company panel

`src/ui/company-panel.js` — `Status: Implemented` (PBI 349,
`tests/company-ui.test.mjs`, `tools/probe-company-panel.mjs`). Contract:
`formatMinorUnitsSda`, `formatAverageSdaMinorUnits`,
`normalizeCompanyMonthWindow`, `buildCompanyProjection(input)`,
`createCompanyUiService({ finance, evolution, getTick?, defaultMonths? })`,
`createCompanyPanel({ host, service, triggerParent?, parent?, id?,
windowMonths? })`. It is composed in `src/main.js` over a minimal real
in-memory `createCompanyFinanceLedger` + `createCompanyEvolutionComposition`
instance attached to the live fleet actors (`fleetActors`, real shared
registry/actor spawn port); no fake read models or second ledger/store/clock
exist. `?test` exposes `sim.company`, `sim.companyPanel` and `sim.companyUi`.
The host advances the evolution tick on a 10 Hz cadence (12 fixed ticks) and
the panel opens through the host's modal pause port; it has **no dedicated
hotkey** (only the native `Company` trigger button in `#panel-triggers`), so
no existing key binding is touched.

- Native `Company` button mounted by the host; one `role="dialog"` with
  `aria-modal="true"` and `aria-labelledby`/`aria-describedby`, focus moved to
  Close on open, Tab/Shift+Tab trapped by the host, Escape closes through the
  host surface and restores the previous focus/pause mode. Zero
  `window`/`document` listeners are installed.
- **Indicators:** revenue, net operating costs, profit (negative explicitly
  marked `(NEGATIVE)` and never hidden/clamped), cash, fleet value and company
  level are copied verbatim from the real `company-finance` totals and
  `company-evolution` read model (fleet value stays `UNAVAILABLE` with
  `INITIAL_FLEET_ACQUISITION_BASIS_OPEN` while the initial fleet basis is open,
  reporting owned purchase acquisition value separately). The panel never
  reads/writes XP, profile, style, tariffs or the commercial ledger; projection
  and service stats structurally report `historyScans: 0`, `xpWrites: 0`,
  `economyWrites: 0`, `profileWrites: 0`, `tariffWrites: 0` and
  `styleWrites: 0`.
- **Months:** default window **12 simulated months** (maximum **24**), built
  chronologically from the finance month history; only elapsed months are
  listed. A missing month is `NO_DATA` with null values and "no data"; a real
  zero remains `0 SDA`; a real negative profit remains negative and marked
  `(NEGATIVE)`. The chart and keyboard-accessible table iterate the same
  ordered month list. Window totals sum only `AVAILABLE` months; any average is
  exact `sum / available month count` (never an average of averages).
- **Costs:** table of all seven categories (`ENERGY`, `MAINTENANCE`,
  `INCIDENT`, `SERVICE`, `INSURANCE`, `SALARIES`, `LICENSES`) with last
  simulated month, exact window total and share computed from exact window
  category totals; signed adjustments and net operating costs are reported
  separately. The last costed ride block details every category with its line
  quantity/unit/rate/amount and model version where available, marks
  non-ride monthly fixed categories explicitly and reports `NO_DATA` /
  `NO_COSTED_RIDES` when no ride has been costed.
- **Investments:** every offer from the versioned vehicle offer catalog (six)
  and every upgrade from the cost-upgrade catalog (five) shows cost,
  effect/actual 50% cap and state (`AVAILABLE`, `LEVEL_REQUIRED`,
  `INSUFFICIENT_CASH`, `OWNED`, `PENDING`); disabled actions visibly explain
  the real reason and no offer/upgrade is invented. An available action only
  arms an explicit in-panel native Confirm/Cancel group; Cancel sends nothing
  and restores focus, while Confirm sends the real evolution port intent
  (`purchaseOffer`/`purchaseUpgrade`) with the host-supplied tick. Accepted
  purchases add the real taxi/actor/lane route to the shared fleet; accepted
  upgrades show the pending modifier and next simulated month before its
  effective tick and never rewrite historical cost entries/months. Real
  refusals display their closed code and detail (and leave ledger/fleet
  business state unchanged). The panel never owns a fleet, ledger, store or
  clock.
- **Cost/refresh:** open panel refresh is throttled by the host to at most
  **10 Hz (every 12 ticks)**; closed `update()`/`refresh()` return
  `SKIPPED_CLOSED` with zero reads/renders (`service.stats().reads` stays
  unchanged). `historyScans` stays structural 0.
- **Separation:** panel/service writes zero XP/profile/style/tariff/commercial-
  ledger state (`xpWrites: 0`, `economyWrites: 0`); only confirmed evolution
  investment commands write `investmentWrites` in the company ledger.

---

## 11. Acceptance behavior

`Status: Planned` — deterministic CPU tests must run without DOM, Three.js,
renderer, network or wall clock, using explicit ticks and scene-free inputs
(matching the existing `createRace(null)` testing style). Structural UI tests
may use a fake document surface but verify zero global listeners and zero
closed-panel reads.

### 11.1 Tariff and settlement

1. Quote is displayed and fixed at accept using planned route distance and
   reference duration; a detour, traffic delay or deliberate wait does not
   change it. A new tariff version does not alter settled entries; `quote`
   remains stable for the ride.
2. `COMPLETED` collects the full fare exactly once; replay/second delivery is
   `DUPLICATE`/`duplicate: true` and changes revenue, review and KPI not at all.
   A reload/checkpoint restore does not double-collect.
3. `FAILED` and `CANCELLED` without passenger produce zero revenue and an
   explicit full refund referencing the original settlement and ride; a failed
   ride with passenger produces no invented review. `CANCELLED` with passenger
   collects only the versioned service fee and may produce `RIDE_CANCELLED`.
4. `vehicleKind: 'CIVILIAN'` is rejected before quote; civilians contribute zero
   revenue, zero rides and zero reviews.
5. `SCENARIO_RESET` closures are not settled; already-settled history stays
   unchanged; no fare/review is invented.
6. Replays and isolated experiments never write live ledger state. Revenue is
   independent of company costs; tariff changes do not rewrite company history.

### 11.2 Reviews and facts

1. Rating is `clamp(round(5 − delayPenalty − comfortPenalty − incidentPenalty −
   failurePenalty + preferenceAdjustment), 0, 5)` as an integer 0–5; averages are
   fractional `ratingSum / reviewCount`. Preference seed derived from
   `rideId`/`customerId` reproduces the same variation.
2. At most one review per evaluable ride/passenger; duplicate event returns
   existing/duplicate without rewrite; `reissueReview` requires
   `acknowledgeModelChange: true`, preserves one review, increments `revision`
   and applies only its delta to KPI/histogram. Changing model/version alone
   does not silently recalculate old reviews.
3. Comfort uses the real 10 Hz (12-tick) trace only while the passenger is
   aboard, bounded per ride, derived once with the shared derivation and
   explicit suppression windows. Lateral capability comes from real class
   `grip × 9.81`. Impact impulses/teleports are excluded from comfort but a
   real incident remains in `incidentPenalty` and `COLLISION`.
4. A real impact plus suppression windows that exclude comfort samples still
   produces the incident penalty/reason; counted excluded samples/intervals are
   reported. Real blocked seconds produce blocked penalty/blocked-route
   consequence when the owner supplies them; with no owner, count only
   authoritative ticks explicitly marked blocked; a missing tick is not a
   blocked second. Missing optional owner terms stay 0, never invented.
5. Every emitted reason is in the closed, versioned vocabulary; the
   `BLOCKED_ROUTE` decision is resolved in `review-reasons-v1` (`src/sim/reviews.js`,
   PBI 324) by including it in the enum and emitting it only on a positive
   blocked-route penalty.
6. `MANUAL`/`LEARNING`/`AUTO` produce the same commercial event rules; ratings
   do not feed demand in V1.

### 11.3 KPI and history

1. Buckets contain all listed fields; settlement/review updates are incremental
   and `snapshot` reports structural `historyScans: 0`.
2. Day/month boundaries assign terminal rides to the terminal tick's bucket;
   refunds/adjustments reference the original transaction/ride.
3. Mean is `ratingSum / reviewCount`, unavailable at zero reviews; totals sum
   ratingSum/reviewCount and histograms, never average averages. A period with
   rides and no reviews is `NO_REVIEWS`; absent data is `NO_DATA`; real zero
   revenue remains `0 SDA`.
4. Current month is `PARTIAL`; projection uses revenue / observed duration ×
   month duration only with at least 10 terminal rides and 300 s exposure, else
   `INSUFFICIENT_DATA` with `FEW_RIDES`, `SHORT_EXPOSURE` or `NO_MONTH`;
   projection does not replace realized revenue.
5. FIFO limits enforce 4096 settlements, 4096 reviews + 8192 idempotency keys,
   512 days / 24 months with closed refusal reasons. Economic clock advances
   only on authoritative steps; pause/focus loss/offline advance nothing and
   generate nothing. Changing clock configuration starts a new reporting series
   without rewriting history.

### 11.4 Company finance and evolution

The pure deterministic foundations for these CPU-level acceptance criteria are
implemented in `src/sim/company-finance.js` (PBI 326, `tests/company-finance.test.mjs`)
and `src/sim/company-evolution.js` (PBI 327, `tests/company-evolution.test.mjs`);
PBI 349 adds the minimal live in-memory composition in `src/main.js` and the
accessible Company panel (`src/ui/company-panel.js`, `tests/company-ui.test.mjs`,
`tools/probe-company-panel.mjs`). Live ride-cost ingestion/fixed-cost scheduling,
durable persistence and checkpoint/migration remain planned.

1. A `COMPLETED` ride produces one revenue-linked cost entry with all four
   per-ride categories once; duplicate is `DUPLICATE` and changes nothing.
   Cancellation without passenger keeps gross entry plus explicit
   `SERVICE_NOT_DELIVERED` adjustment; refunds are separate signed adjustments
   referencing the original; history entries are immutable.
2. Fixed monthly insurance/salaries/licenses apply once per simulated month; a
   zero-ride month is a real bucket with fixed cost and negative profit, not
   `NO_DATA`. `netCost = grossCost + adjustments`; `profit = revenue − netCost`;
   cash formulas clamp at zero and report uncovered loss separately;
   `historyScans: 0`, `xpWrites: 0`, `economyWrites: 0`; no negative-profit path
   to XP/profile/level.
3. Company level is computed only from
   `min(investmentMinorUnits, profitHighWaterMinorUnits)` thresholds
   (0/5,000/15,000/35,000/70,000/120,000 SDA), rises only through
   reinvestment, and never decreases on loss; it never reads/writes XP.
4. Six one-time offers each have a real class, cost and level; accepted purchase
   deducts cash, adds taxi to same registry with returned slot, creates a real
   actor with a real route and respects 30-taxi capacity; duplicate is
   `ALREADY_OWNED`; any refusal (`INSUFFICIENT_CASH`, `LEVEL_REQUIRED`,
   `FLEET_CAPACITY`, etc.) leaves cash, fleet/journal unchanged and creates no
   orphan actor.
5. Five upgrades reduce one cost category in basis points, start at the next
   simulated month, record `CompanyCostModifierEntry`, leave historical lines
   unchanged and create no driving-profile version. Pending effect appears
   before start; effect applies to new lines only. Basis-point range vs 50% cap
   is resolved and tested.
6. Fleet value equals sum of remaining acquisition values without depreciation;
   initial fleet acquisition basis is explicitly configured or documented as
   open, not guessed by the ledger.
7. Snapshot/restore requires finance restored to the same state and verifies
   cash/level/slot when replaying or adopting investments/vehicles; file reload
   and atomic session import behavior is tested once persistence exists.

### 11.5 UI, cost and persistence

1. Live HUD has one `role="status"`, zero listeners, reads at most every 12
   ticks, writes only changed lines, no charts, no `historyScans`; closed
   panel `update()`/`refresh()` return `SKIPPED_CLOSED` with zero reads/renders.
2. KPI panel: 12-month default/max 24, month with no bucket `NO_DATA`/null vs
   real `0 SDA`, current month `PARTIAL`, exact weighted means, histogram, daily
   `NO_REVIEWS`, projection reasons, visual downsample default 60/max 90 with
   exact table/tooltip, native dialog focus/Escape/restore, no global listeners,
   host hotkey `K` ignored in inputs/IME/other modals/non-playing state.
3. Company panel: six indicators including marked negative profit, 12-month
   default, seven cost categories last month/window/share, last costed ride
   detail, offers/upgrades cost/effect/state with confirmation and refusal code;
   closed zero reads, open ≤10 Hz, no global listeners, no ledger scans, no
   XP/profile/economy writes from the panel.
4. City dashboard/consequence feedback: unavailable owners stay `UNAVAILABLE`,
   real zero blocked only with no facts, total distance real route sum,
   exposure certified or `NOT_CERTIFIED`; day-over-day selector states and
   directions exact; first event day not a decline; no event means no
   comparison; consequence HUD 10 Hz changed-plan writes, structural zero XP and
   forbidden loss copy count 0.
5. Persistence: ledger/reviews/buckets/company checkpoints save with versions
   and explicit migration; reload never duplicates settlement/review/cost/fixed
   monthly cost; profile export excludes revenue/economy; style reset preserves
   commercial history; explicit economic reset opens a new epoch preserving
   prior history; reset closures with `SCENARIO_RESET` are not settled.
6. `npm run verify` stays clean, `/?test` reaches a first frame with
   `sim.data().frames` increasing and no shader errors when the planned code is
   integrated. Performance reporting is structural (reads/renders/writes/
   listeners/history scans); no FPS/GPU claim is made unless measured on
   hardware.

PBI 348 implements and verifies items 1, 2 and 4 above for the live economy
HUD, KPI history panel and City dashboard/consequence HUD (`tests/kpi-ui.test.mjs`,
`tools/probe-kpi-city-ui.mjs`, `npm run verify`, `npm test`, `npm run test:smoke`).
PBI 349 implements and verifies item 3 (Company panel) in
`src/ui/company-panel.js` (`tests/company-ui.test.mjs`,
`tools/probe-company-panel.mjs`, `npm run verify`, `npm test`,
`npm run test:smoke`): six indicators with explicit negative profit, 12/24
simulated-month windows with NO_DATA vs real zero, seven cost categories and
last costed ride detail, all versioned offers/upgrades with cost/effect/cap and
disabled reasons, explicit confirmation, real closed-code refusals with
unchanged ledger/fleet, pending next-month upgrade display, closed zero reads,
<=10 Hz open refresh, zero global listeners and zero XP/profile/tariff/style or
economy writes. `src/main.js` composes the real in-memory economy
clock/tariff/ledger/review/KPI read models and a minimal company
finance/evolution composition over the live fleet actors. Item 5
(checkpoint persistence/migration) and live ride-event settlement/cost
producers feeding the company ledger remain planned.

---

## 12. Open decisions and ambiguities

- **Tariff and service-fee calibration.** Base/legacy notes defined the formula
  and versioning but no market-confirmed `baseFare`, `distanceRate`, `timeRate`,
  rounding or cancellation service fee. PBI 323 authors provisional versioned
  data (`tariffs-sda-v1`) so the domain is testable; real calibration remains
  open and any change must be a new versioned schedule. The legacy 551 SDA fare
  / 165 SDA fee examples are evidence examples, not defaults (the provisional
  service fee is 16,500 minor units = 165 SDA; the fare is formula-derived).
- **Cost formulas and catalogs (resolved by PBI 327 for evolution).** Default
  rates are listed; PBI 326 defines per-ride quantity formulas and PBI 327
  authors explicit versioned provisional catalogs `company-levels-v1`,
  `company-vehicle-offers-v1` (six offers: classes/costs/levels in §9.5) and
  `company-cost-upgrades-v1` (five upgrades: costs/levels/categories/declared
  effects in §9.5). They are authored calibration versioned data, not inferred
  from the default rate table or certified market values; changing them requires
  a new catalog version.
- **Upgrade effect bound (resolved by PBI 327).** Declared effects are validated
  in `5,000–10,000` basis points and represent pre-cap intent; actual effective
  reduction is explicitly capped at **5,000 bp (50%)** per modifier and per
  category aggregate. `resolveEffectiveReductionBasisPoints` and
  `deriveModifiedCostSchedule` encode and test this resolution; a declared
  10,000 bp upgrade still halves the rate, never removes it.
- **`BLOCKED_ROUTE` vocabulary (resolved by PBI 324).** `review-reasons-v1` in
  `src/sim/reviews.js` defines the complete closed enum including
  `BLOCKED_ROUTE` alongside `ON_TIME`, `SMOOTH_DRIVE`, `EFFICIENT_DELIVERY`,
  `LATE_ARRIVAL`, `HARD_BRAKING`, `COLLISION`, `RIDE_FAILED` and
  `RIDE_CANCELLED`; it is emitted only when the versioned blocked-route penalty
  is positive.
- **KPI history capacity naming (resolved by PBI 325).** `src/sim/kpi.js`
  keeps one retained capacity table: 512 day buckets / 24 month buckets FIFO
  (with derived cumulative totals surviving eviction/deletion), while raw
  settlement and review registries remain the separate 4096 settlements / 4096
  reviews / 8192 idempotency-key FIFOs already implemented by PBI 323/324.
- **Economic reset API.** Low-level clean reset clears ledger/reviews/buckets,
  while live session/economic reset opens a new epoch preserving prior history.
  Keep these as separate APIs and document which host command uses which;
  verify scenario reset never settles `SCENARIO_RESET` closures.
- **Sessions/modes on the new base.** Base has free drive, race modes and photo
  studio, not named Academy/Chaos sessions or a `PLAYING` shell state. Map the
  target session/epoch/panel pause semantics onto concrete base composition
  states before implementation.
- **Panel observation/pause.** Legacy KPI panel can stay live in AUTO
  observation while suspending in MANUAL/LEARNING, but the new base has no
  observation mode; FLEET/TAXI default to modal panel host pause. Choose one
  host pause contract and apply it consistently to fleet, KPI, city and company
  panels. **Resolved for PBI 348 KPI/City panels:** they use the PBI 336 host
  modal pause port (restoring the exact prior pause mode on close) because the
  base has no AUTO observation mode; **resolved for PBI 349 Company panel:** it
  uses the same PBI 336 host modal pause port, native `Company` trigger and no
  dedicated hotkey.
- **Hotkeys and labels.** `K` is a legacy host hotkey; base already binds `M`,
  `L`, `G` etc. Proposed `N`/`K`/panel buttons and UI copy language (base
  options are English; legacy labels include Oraș/Companie) need confirmation
  against `src/main.js` commands and HUD conventions. **Resolved for PBI 348:**
  host-owned `K` opens the KPI dialog (ignored in editable targets/IME/other
  modals/non-playing state; `KeyK` is reserved in `src/sim/modes.js`
  `BASE_COMMAND_BINDINGS` so mode remaps cannot collide), native host-mounted
  `KPIs` and `City` buttons live in `#panel-triggers`, and legacy duplicate
  triggers are hidden by the host. **Resolved for PBI 349:** the Company dialog
  adds only a native `Company` button in `#panel-triggers` (no new hotkey, so
  `F2` learning, `F4` missions, `K` KPI, `O` settings and all other bindings
  remain unchanged).
- **Initial fleet acquisition value (handled by PBI 327).** Fleet value is the
  sum of remaining acquisition values without depreciation. PBI 327 accepts an
  explicit `initialFleetAcquisitionBasisMinorUnits` configuration; when omitted
  the read model reports `UNAVAILABLE/INITIAL_FLEET_ACQUISITION_BASIS_OPEN`
  with the owned purchased acquisition value separately instead of guessing the
  initial 24-taxis' basis in the ledger.
- **Driving profile/learning, XP and missions.** Base has no learning profile,
  XP ledger or mission system. Economy must keep zero-XP paths and versioned
  placeholders (`NONE`, `xpGranted: 0`, unavailable facts) until those owners
  exist; never fake their data.
- **Save/reload and migration.** File persistence, explicit schema migration,
  atomic import/preview, and reload with restored registry/actors/claims are
  planned; snapshot/restore alone does not implement a save file.
- **Uncovered loss/bankruptcy.** Cash clamps at zero and uncovered loss is
  reported, but bankruptcy, recovery/loans and consequences for owned vehicles
  are explicitly undecided/follow-up.
- **Demand feedback.** Rating→demand feedback is reserved for a future explicit
  contract; V1 must not include hidden demand reduction.
- **UI/ARIA localization and accessibility audit.** Dialog structure, focus
  trap, Escape and zero global listeners are specified; concrete labels and
  translations must follow the base UI language and still pass the same
  accessibility tests once a DOM surface exists.
