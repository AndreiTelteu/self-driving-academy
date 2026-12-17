# PRODUCT.md — Product vision and scope

Status: source of truth for the target product. This document describes the
desired final state, not a claim that every target capability exists today.
`Implemented`, `Partial` and `Planned` refer to the current Three.js base
game. Architecture, assets and data formats are owned by
[ARCHITECTURE.md](ARCHITECTURE.md), [ASSETS.md](ASSETS.md) and
[DATA_FORMATS.md](DATA_FORMATS.md); delivery order is in
[ROADMAP.md](ROADMAP.md), mission rules in [MISSIONS.md](MISSIONS.md), and
durable storage in [PERSISTENCE.md](PERSISTENCE.md).

## 1. Vision

**Self Driving Academy** is a single-player, browser-based 3D driving and taxi
service game about teaching a city how to drive.

The player observes a compact procedural city, takes control of any existing
car or taxi, and drives either for its own sake (`MANUAL`) or as a
demonstration for the fleet (`LEARNING`). Eligible driving demonstrations are
measured from real simulation facts, turned into versioned driving parameters,
and published as one shared city driving profile. Every taxi and civilian
vehicle applies that profile through the same behaviour policy. The city
therefore reproduces the player's habits — including risky following, late
braking, red-light crossings and other mistakes — rather than filtering them
into a flattering score.

Taxi rides turn the shared style into observable service outcomes: delivery,
revenue, simulated customer ratings, incidents and, when enabled, company
profit. Campaign missions, three daily missions, optional random challenges
and loss-free XP give the player reasons to return. `ACADEMY` and `CHAOS`
(session kinds) keep progression insulated from sandbox destruction.

The current repository is the **Three.js base game**: a procedural SHUTO /
EDENFALL street-racing scene with driving physics, sprint races, demo
autopilot, instanced ambient traffic, photo mode, atlas and HUD. Most systems
in this document are planned on top of that base. The base is not the finished
Self Driving Academy loop.

## 2. Core pillars

1. **Real demonstrations, not menus.** `LEARNING` is the only source of
   learned style. Parameters change only when closed, eligible driving
   segments contain enough real evidence. Sliders are an explicit
   `MANUAL_TUNING` path, never fabricated learning evidence.
2. **One city style, visibly copied.** Taxis and civilians share the same
   behaviour policy and the same active profile version. Style is refused when
   it harms service; it is never silently sanitized. Imitation and service
   consequences are reported separately.
3. **Simulation facts over presentation.** Objectives, alerts, rewards,
   reviews, incidents, destruction credit and save integrity come from
   authoritative simulation events and ticks, not from HUD text, rendered
   frames or camera visibility.
4. **Player agency without gated basics.** Any existing car can be driven and
   any taxi can be selected from the start. Progression unlocks optional
   challenges, tools and vehicle classes, not access to existing taxis.
5. **Progress never punishes by subtraction.** XP and player level never
   decrease. Bad service, low ratings, incidents, failed missions, missed days
   and world resets are gameplay consequences, not XP penalties. Loading a
   savefile or starting a new game replaces progress only after a clear
   summary and explicit confirmation.
6. **Local-first, deterministic, inspectable.** The simulation runs at a fixed
   120 Hz, uses seeded randomness, and reproduces the same result from the
   same facts. Saves are local, versioned, checksummed and exportable.
7. **Two experiences, one engine.** `ACADEMY` and `CHAOS` are session kinds,
   orthogonal to `AUTO`, `MANUAL` and `LEARNING`. Both expose the same driving
   and world capabilities; academy progression never receives Chaos events and
   Chaos records never become academy XP.

## 3. Confirmed product decisions

| Area | Target decision | Status in current base |
| --- | --- | --- |
| Platform | PC/laptop browser, keyboard and mouse, single-player, no install or bundler. | Implemented |
| Presentation | 3D city; rear/chase and first-person driver-seat cameras. Walking is not required for the target V1 loop. | Implemented (`AUTO`/chase/bonnet/cockpit camera options); first-person driver camera present; walking out of scope |
| Vehicles | Two vehicle classes; player may drive any existing car and select any taxi immediately. | Partial: two player cars (`Akari R`, `Kai GT`) are implemented; taxi class/selection model is planned |
| Fleet | About 20–30 taxis (calibration proposal: 24) plus 20–40 civilians (calibration proposal: 40), sharing one 70-vehicle registry capacity. | Planned; current ambient traffic is presentation traffic, not the taxi/civilian fleet |
| Control | `AUTO`, `MANUAL` (no learning), `LEARNING` (learning enabled); at most one player-driven vehicle at a time. | Partial: manual driving and demo/race `AUTO` exist; control-mode ownership and `LEARNING` are planned |
| Learning | Only from `LEARNING`, including demonstrations in civilian cars; complete rides and short multi-street interventions are eligible. | Planned |
| Propagation | Automatically after eligible closed `LEARNING` segments to all taxis and civilians, including off-screen and future vehicles. | Planned |
| Mistakes | The fleet copies aggressive driving, rule violations and other demonstrated mistakes. | Planned |
| Civilians | Presented as human-like drivers using the same shared city style, not hidden fixed personalities; per-vehicle/opportunity seeded probabilistic sampling. | Planned |
| Economy | Taxi rides generate revenue and 0–5 simulated ratings; civilians never generate taxi revenue or reviews. | Planned |
| Company | Profit, cash, costs, company level, taxi acquisitions and upgrades are part of the target loop on top of revenue/KPI; see §6. | Planned (confirmed target; no company ledger in the base yet) |
| Progression | Campaign, exactly three new daily missions per real calendar day, loss-free XP from eligible missions/challenges/active academy time, optional random challenges. | Planned |
| Sessions | `ACADEMY` and free play / `CHAOS`, with isolated progression, records and checkpoints. | Planned |
| Persistence | Local autosave, complete checksummed savefile export/import and separate driving-profile export/import. | Partial: only sprint best laps are persisted in `localStorage`; durable systems are planned |

## 4. Target player loop

1. **Observe and select.** The HUD shows the active mode, speed and compact
   fleet/ride status. The player opens the fleet/ride list, selects any taxi
   (or takes any existing car) and sees its current ride and applied profile.
2. **Choose control authority.** The selected vehicle can continue in `AUTO`,
   be taken in `MANUAL`, or be driven in `LEARNING`. Only one vehicle is
   player-driven. Switching mode inside an active ride preserves the same
   ride, passengers, pickup and dropoff zones and route intent.
3. **Demonstrate or tune style.** A closed eligible `LEARNING` segment enters
   the serial learning pipeline. Only parameters supported by observations
   change; no new evidence produces no version. Manual sliders create a
   version with `MANUAL_TUNING` provenance and no fabricated evidence.
4. **Publish and propagate.** A justified new profile version is activated at
   a single common authoritative tick for all taxis and civilians. The next
   relevant decision uses the new values; already-decided opportunities and
   in-progress lane changes finish under controller continuity rules.
5. **Deliver service.** Rides progress through pickup, travel and dropoff;
   completed, failed and cancelled rides produce explicit commercial and
   review outcomes. The KPI panel exposes revenue, ratings, rides and reviews
   over simulated days/months.
6. **Grow and return.** Campaign missions teach the loop; daily missions and
   optional random challenges offer short objectives; active academy time and
   first completions grant XP and unlocks; company progression reinvests
   profit into the same fleet.
7. **Play freely.** `CHAOS` offers free driving, play zones and destructible
   street decor with separate local records, recoverable incidents and no
   academy XP or campaign side effects.

## 5. Target learning and style model

- **Authoritative evidence.** The base simulation supplies fixed-step state
  at 120 Hz. Telemetry is analysed at 20 Hz (every 6 ticks) while preserving
  event ticks at full resolution. Events, opportunities and segment identity
  are recorded as simulation facts. Raw telemetry is retained for a bounded
  recent window; aggregate evidence is stored separately.
- **Segments.** A segment carries player, vehicle, control mode, start/end
  ticks, profile identity, learning epoch, eligibility, observations and
  close reason. `MANUAL` and ineligible `LEARNING` segments never publish
  learned parameters.
- **Profiles.** A `DrivingProfile` contains `profileId`, `versionId`,
  `parentVersionId`, schema/engine versions, parameter values, evidence per
  parameter, source segment/intervention IDs, creation tick/time and checksum.
  Versions are immutable and retained up to a fixed history limit.
- **Eligible changes only.** Supported parameters come from a versioned
  registry: the initial target exposes 24 core learnable parameters; the V2
  registry expands to 80 keys (24 core plus 56 reserved keys whose values may
  remain `null` until implemented). Derived indicators such as aggressiveness
  are versioned calculations, not stored driver traits.
- **Generations and activation.** `learningEpoch` is a monotone generation
  distinct from profile version identity. Restore, validated import, new
  profile or style reset closes the current segment, invalidates unpublished
  work from the old epoch and increments the epoch before a new target is
  activated at the next tick boundary. Late results from an old epoch are
  ignored and explained, never applied.
- **Shared policy.** Taxis and civilians use the same compiled policy and
  applied profile version. The policy turns targets into acceleration, brake
  and steering commands using lane geometry, signals, STOP rules, priority,
  leaders, zones and obstacles. Learned probabilities/parameters can produce
  violations where the learned style allows them; physical and safety limits
  keep the simulation valid but do not rewrite style.
- **Non-learned conduct.** Stunts, deliberate sidewalk driving, drift and
  destruction are recorded as player behaviour where relevant, but are not
  claimed as learned driving-policy parameters.

The current base has a pure-pursuit demo autopilot (`src/sim/autopilot.js`)
for race/demo driving. It is not the target lane-graph/signal/STOP/taxi
behaviour policy.

## 6. Taxi service, economy and company

### Taxi service — Planned

- A ride has a stable ID, pickup and dropoff zones, creation tick, assigned
  taxi, route, lifecycle history and terminal result. Lifecycle:
  `AVAILABLE → TO_PICKUP → PICKUP → TO_DROPOFF → DROPOFF → COMPLETED`, plus
  explicit `FAILED` and `CANCELLED` with reasons.
- Pickup and dropoff complete only when the assigned taxi enters the real
  zone, slows below the configured limit and dwells for the required
  simulated ticks. Visual arrival alone never completes a stop.
- Dispatch selects an available taxi by real cost to pickup and stable ID
  tie-break. Ride assignments and routes survive the player switching
  selected taxi. Blocked, damaged or offline taxis have explicit health
  states and recoverable outcomes.
- Passengers may be simple markers or figures. Style learning does not depend
  on passenger animation.
- ETA reports a range and progress with explicit unavailable reasons; it
  never displays a fabricated `0 s`.

### Economy, ratings and KPIs — Planned

- **Revenue** is collected fare after refunds, not profit. The fare is fixed
  when the ride is accepted from a versioned formula:
  `baseFare + distanceRate × plannedDistance + timeRate × referenceTripDuration`.
  Planned distance/duration prevent earning more from detours or waiting.
- Terminal rides settle once by ride ID. Completed rides collect the fare;
  failed and passenger-less cancelled rides collect nothing; versioned rules
  decide service fees and explicit refunds. Civilian vehicles never enter taxi
  revenue, rides or reviews.
- One simulated review per evaluable ride, rating 0–5 with closed reason
  codes and model version. The target formula is
  `clamp(round(5 − delayPenalty − comfortPenalty − incidentPenalty − failurePenalty + preferenceAdjustment), 0, 5)`.
  Coefficients, thresholds and preference seeds are calibration proposals and
  versioned. Reviews never silently rewrite history.
- The KPI button opens an accessible popup with monthly simulated revenue,
  average 0–5 rating, daily completed/failed rides, reviews per day, rating
  histogram and daily averages. Totals aggregate `ratingSum / reviewCount`,
  never an average of averages; zero reviews means unavailable, not zero.
- The economic clock is simulated (`proposal: 1 day = 1,200 simulated seconds,
  1 month = 30 simulated days`), pauses with pause/focus loss, and never
  generates offline rides, revenue or reviews. Real daily missions use the
  real local calendar and are labelled separately.
- Monthly projection requires at least 10 terminal rides and 300 simulated
  seconds of exposure (calibration proposal); otherwise the UI says
  insufficient data. No hidden rating-to-demand spiral exists in V1.

### Company and profit — confirmed target, Planned

Revenue and ratings remain owned by the fleet economy. Company finance is a
separate ledger and follows these boundaries:

- Operating costs (`ENERGY`, `MAINTENANCE`, `INCIDENT`, `SERVICE`) attach to
  rides; fixed monthly costs (`INSURANCE`, `SALARIES`, `LICENSES`) attach to
  simulated months. `profit = revenue − netCost`; profit may be negative.
- Cash is `max(0, initialCash + profit − investments)` with uncovered loss
  reported separately. Acquisitions and upgrades spend cash or fail without
  mutating fleet or ledger.
- Company level is driven by reinvested profit, separate from player XP. It
  gates optional offers, never existing vehicle/taxi access. Upgrades reduce
  declared cost categories from the next simulated month and never rewrite
  past entries, physics or driving profiles.
- Acquisitions add real taxis to the same fleet registry, capped at 30 taxis,
  and start their real actors/routes. Vehicle value is acquisition value
  without depreciation (proposal).
- Profit, loss or company failure never changes XP, player level or learned
  style.

All numeric costs, thresholds and cash values are calibration proposals, not
real-world prices.

## 7. Current base: what exists today

| Capability | Status | Real module(s) / note |
| --- | --- | --- |
| Composition root, fixed 120 Hz loop, input, camera, debug bridge | Implemented | `src/main.js`, `src/core/runtime.js`; `window.sim` only under `?test` |
| Procedural city, render, wet surface, HDR optics, sun/weather | Implemented | `src/render/surface.js`, `optics.js`, `sun.js`; `src/world/city.js`, `streets.js`, `arcology.js`, `tidal.js`, `biome.js`, `train.js`, `props.js`, `population.js`, `wyrm.js` |
| Two player cars and fixed-step vehicle physics | Implemented | `src/sim/driver.js` (`createDriver(0)` Akari R, `createDriver(1)` Kai GT), `src/world/car.js`; inputs gas/brake/turn/handbrake; state keys consumed by HUD/camera/race |
| World bounds and layout | Implemented | 120 m grid, ±600 m playable grid, ±635 m wall; junctions at multiples of 120 |
| Sprint races and demo autopilot | Implemented (separate arcade mode) | `src/sim/race.js`: 4 routes, 3 rivals, countdown/race/finish, drift combo, junction recovery; `src/sim/autopilot.js`: pure-pursuit demo/race driver |
| Ambient instanced traffic | Implemented (ambient, not fleet) | `src/world/traffic.js`: 15 instanced batches × 112 cars; lights and lane motion |
| HUD, north-up atlas, photo studio, cameras | Implemented | `src/ui/hud.js`, `atlas.js`, `photo.js`, camera modes in `src/main.js` |
| Audio and visual effects | Implemented (procedural) | `src/fx/sound.js`, `effects.js`; no audio/image assets |
| Packed assets | Implemented | 10 packs, 192 meshes, ≈524k vertices, 13.9 MB; see [ASSETS.md](ASSETS.md) |
| Sprint best-lap persistence | Implemented (only persistence today) | `localStorage` key `shuto.sprint.v1.<routeIndex>` in `src/sim/race.js` |
| Behaviour policy, fleet registry, taxi dispatch/rides | Planned | Proposed domain modules under `src/sim/`; ambient traffic is not a taxi fleet |
| Telemetry, opportunities, segments, learning, profiles | Planned | No learned-profile or learning pipeline in the base |
| Revenue, reviews, KPI dashboard, company | Planned | No economic ledger in the base |
| Campaign, tutorial, daily, XP, random challenges, panels | Planned | No mission/XP system in the base |
| Durable saves, checkpoints, savefile, profile export/import | Planned | No IndexedDB, savefile or profile transfer in the base |
| Chaos session, destructible decor, style sliders | Planned | No destructible decor or session-kind isolation in the base |

## 8. Target scope boundaries

| Release target | Scope |
| --- | --- |
| **V1 — complete target game** (Planned) | The full loop above: 20–30 taxis plus 20–40 civilians, two classes, lane/signal/STOP/priority driving, 24 core learnable parameters, shared profile propagation, taxi lifecycle/economy/ratings/KPIs, company profit/ledger/levels/acquisitions/upgrades, 8-stage campaign + tutorial, 3 daily missions, loss-free XP, 12 random challenge templates, `ACADEMY`/`CHAOS`, destructible decor, style sliders, first-person camera, local autosave + `.sdasave` + profile export/import. |
| **V2 — extended behaviour and challenges** (Planned) | Full 80-key parameter catalog (24 core + 56 V2 keys) with explicit V1→V2 profile migration, additional behaviour contexts (pedestrians, hazards, routing, signals, service) and 15 extended challenge templates in addition to the 12 V1 templates. Base vehicle/taxi access is never reduced. |
| **V3 — walking** (Deferred, not part of the V1/V2 roadmap) | Character and walking / enter-exit the vehicle, integrated without removing instant taxi selection. Requires an explicit scope extension. |

## 9. Non-goals and explicit exclusions

- Multiplayer, shared worlds or server-verified competitive leaderboards.
- Dynamic weather simulation beyond the base presets; complex vehicle or
  building interiors.
- Camera, LiDAR or sensor perception models; neural-network training; LLM or
  generative-AI calls.
- Social uploading, external video publishing or viral-sharing features.
  Filming premises are internal replay only.
- Cosmetic economies, paid items, pay-to-win bonuses, mandatory streaks or
  XP-loss penalties.
- Walking, pedestrians or V2 behaviour as hidden prerequisites for V1
  missions, challenges or mission completion.
- Claims of guaranteed retention, calibrated balance or hardware performance
  without measured evidence. Every unmeasured numeric target is labelled as a
  calibration proposal.

## 10. Related documents

- [ROADMAP.md](ROADMAP.md) — baseline module map, delivery phases,
  dependencies and acceptance gates.
- [MISSIONS.md](MISSIONS.md) — campaign, tutorial, mission schema,
  specialised evaluators, rewards, XP, daily missions, random challenges,
  free play, destruction and UI.
- [PERSISTENCE.md](PERSISTENCE.md) — local database, autosave, checkpoints,
  quota/retention, savefile and profile transfer.
- [ARCHITECTURE.md](ARCHITECTURE.md), [DATA_FORMATS.md](DATA_FORMATS.md),
  [ASSETS.md](ASSETS.md), [MODULE_CONVENTIONS.md](MODULE_CONVENTIONS.md).
