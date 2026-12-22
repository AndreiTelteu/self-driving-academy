# Architecture

## Big picture

The app is a single Three.js scene assembled by one composition root. There is
no framework, no bundler, no TypeScript build and no runtime dependency: `index.html`
loads the vendored Three.js UMD build, then `src/main.js` as an ES module. Every
other file under `src/` is a domain module that exports a factory (except the
`Eden` geometry helper, immutable constants and the crash bootstrap).

```
index.html                     DOM shell: #gl, #gpu, #hud, touch, #pause, #studio, #loading
  ├─ vendor/three.min.js       r160 UMD → globalThis.THREE
  ├─ src/ui/styles.css
  └─ src/main.js (module)
       imports core / render / sim / world / fx / ui
       calls factories in world order
       owns input, camera, frame loop and the sim API
```

`src/core/three.js` is the only place that reads the UMD global. Everything else
imports `{ THREE }` from it, so swapping to an ESM Three build later is a
one-file change.

## Current base vs target design

This file documents the **implemented base** only. The target systems built on
top of it are specified separately as source-of-truth design docs, with every
capability marked `Status: Implemented in base`, `Status: Partial` or
`Status: Planned` and proposed paths prefixed `proposed:`:

- [PRODUCT.md](PRODUCT.md) and [ROADMAP.md](ROADMAP.md) — vision, scope, status,
  phases and acceptance gates.
- [AUTOPILOT.md](AUTOPILOT.md) and [TRAFFIC.md](TRAFFIC.md) — target autonomy
  stack and fleet/civil traffic rules.
- [LEARNING.md](LEARNING.md), [PARAMETERS.md](PARAMETERS.md),
  [PROFILES.md](PROFILES.md) and [TELEMETRY.md](TELEMETRY.md) — learning from
  player driving, parameter catalog, profile propagation and telemetry.
- [TAXI.md](TAXI.md), [FLEET.md](FLEET.md) and [ECONOMY.md](ECONOMY.md) — taxi
  delivery lifecycle, fleet actors/health, revenue/KPIs and company profit.
- [MISSIONS.md](MISSIONS.md) and [PERSISTENCE.md](PERSISTENCE.md) — campaign,
  daily/challenges/XP, free play and durable saves/transfer.

Most of the planned systems in those files do not exist in `src/` yet;
`src/sim/fleet-registry.js` (PBI 308), `src/sim/fleet-health.js` (PBI 309),
`src/sim/traffic-presentation.js` (PBI 312, pure actor->instanced traffic
presentation planner), `src/sim/service-zones.js` (PBI 313), `src/sim/ride-demand.js` (PBI 314),
`src/sim/dispatcher.js` (PBI 315), `src/sim/ride-fsm.js` (PBI 316),
`src/sim/pickup-dropoff.js` (PBI 317), `src/sim/eta-progress.js` (PBI 318),
`src/sim/passengers.js` (PBI 319, passenger read model + pooled marker
controller), `src/world/taxi-markers.js` (PBI 319, pooled Three.js marker
sprites and passenger indicator), `src/sim/autonomy/taxi-autopilot.js`
(PBI 320, pure autonomous taxi route follower and anchor stop/dwell
controller),
`src/sim/learning.js` (PBI 297), `src/sim/missions.js` (PBI 328, pure mission
tracker foundation) and `src/sim/progress.js` (PBI 329, pure PlayerProgress
micro-XP ledger, levels, active-time exclusions, mission reward settlement/
unlocks and verified snapshots), `src/sim/challenges.js` (PBI 334, V1
challenge catalog, pure evaluators, planning/preflight validation and daily
bridge), `src/sim/challenges-v2.js` (PBI 357, 15 V2 extended templates in five
families over real V2 R keys/units/ranges/defaults with closed validation/pure
evaluators/preflight, `challenge-catalog-v2`, composed 12+15=27
`challenge-catalog-composed-v1` preserving V1 byte-for-byte and explicit
56-R-key coverage report with 15 covered/41 not yet covered; composed into the
main director and read-only panel with 27 unique template rows), `src/sim/challenge-director.js` (PBI 335, pure challenge director:
offer/instance lifecycle, read-only offers and free-taxi acceptance with a
real `rideRequestId`, 120 Hz cooldowns/offer window/8-attempt cap, PBI 334
preflight, anti-repetition, records, family/day rewards via PBI 329, calendar
rollback, fast retry, reactions, panel read hooks and verified snapshots),
`src/sim/daily.js` (PBI 333, pure daily calendar/generator, capability
snapshot/fallbacks, progress/expiry/rollback and idempotent rewards),
`src/sim/campaign.js` (PBI 332, pure 8-stage validated mission catalog with
standalone comfort mission, specialised evaluator gate integration, sequential
unlock, idempotent PBI 329 reward/XP settlement, journal and verified
snapshot/restore) and `src/sim/tutorial.js` (PBI 332, pure separate 5-step
ordered tutorial with attempt identity, eligible LEARNING refusal, skip/pause/
retry facts and verified snapshot/restore), and
`src/sim/economy-clock.js` (PBI 322, pure simulated economic clock/calendar,
day/month rollovers, suspension gates, reporting epochs and verified bounded
snapshots), `src/sim/economy-tariff.js` (PBI 323, pure versioned SDA tariff
schedules, closed fixed-point rounding, planned-route distance, frozen quotes,
versioned service fee and verified bounded snapshot/restore) and
`src/sim/economy-ledger.js` (PBI 323, pure idempotent terminal settlement
ledger over frozen quotes, explicit signed refunds/adjustments, bounded FIFO
registries, incremental totals with zero history scans and verified
snapshot/restore), `src/sim/reviews.js` (PBI 324, pure deterministic simulated
0–5 reviews from real delay/comfort/incident/failure facts, seeded preference
variation, closed reason/error vocabularies, explicit historical reissue with
delta-only aggregate updates, bounded FIFO registries, verified snapshot/restore
and structural zero XP/profile/demand side effects), `src/sim/kpi.js` (PBI 325,
pure incremental day/month KPI buckets keyed to economy-clock periods/epochs,
exact `ratingSum / reviewCount` means and six-bucket histograms, `NO_DATA` vs
real-zero/fixed-cost-negative-profit months, idempotent
settlement/adjustment/cost/review ingestion with delta-only historical
reissues, certified vs `NOT_CERTIFIED` exposure, bounded profile
activation/control-interval retention, monthly projection thresholds/reasons,
512-day/24-month FIFO capacity with eviction/deletion/`REFUSE`, verified
snapshot/restore and structural zero history scans), `src/sim/company-finance.js`
(PBI 326, pure separate company ledger over read-only accepted settlement facts:
immutable per-ride cost entries with four versioned category lines, signed
adjustments including `SERVICE_NOT_DELIVERED`, idempotent monthly fixed costs,
real `NO_DATA` vs zero-ride fixed-cost negative-profit months, `profit =
revenue - netCost`, cash floor with separately reported uncovered loss, separate
versioned investments that never reduce operating profit, bounded FIFO
registries, structural zero `historyScans`/`xpWrites`/`economyWrites` and
verified snapshot/restore; composed minimally in-memory in `src/main.js` for
the Company panel, PBI 349), `src/sim/company-evolution.js`
(PBI 327, pure company evolution over the company finance ledger and real fleet
registry/actor port: versioned reinvested-profit company level, six one-time
vehicle offers with `sedan`/`compact` classes, five cost-reduction upgrades with
explicit declared 5,000-10,000 bp vs 50% cap resolution, pending next-month
`CompanyCostModifierEntry` derived schedules, closed atomic refusals, real
registry + actor/route composition adapters and verified finance/fleet
snapshot/restore checking cash/level/slot/route; structural zero XP/profile/
tariff/KPI/revenue-ledger side effects; composed minimally over the live fleet
actors in `src/main.js` for the Company panel, PBI 349) and the pure `.sdasave`
savefile contract in `src/core/savefile.js` (PBI 342: `SDA-CJSON-1` canonical
JSON/strict parser, SHA-256 envelope/checksum, decor/replay/size slots and
published budget table, exact read order/closed rejection codes, four-step
read-only export, zero-write preview and staged atomic import with
in-transaction digest re-reads and post-commit publish; composed over the real
repository/checkpoint adapters in `src/main.js` with `sim.savefile` under
`/?test` and verified by `tests/sdasave.test.mjs` / `tools/probe-savefile.mjs`;
full live physical rehydration and existing UI panel service refresh remain
partial) are the implemented pure contracts listed under sim below. Do not
cite planned module paths as implemented. PBI 348 adds the implemented UI
layer over those read models:
`src/ui/economy-hud.js` (live `role="status"` economy strip: simulated
day/month labels, <=10 Hz changed-line updates, zero listeners, structural
`historyScans: 0`), `src/ui/kpi-panel.js` (accessible KPI history dialog with
six charts/exact tables, exact `ratingSum / reviewCount` means, `NO_DATA` vs
real `0 SDA`, explicit `NO_REVIEWS`, `PARTIAL` current month + separate
projected bar, visual-only 60/max-90 downsampling, projection thresholds and
host-owned `K` hotkey) and `src/ui/city-panel.js` (accessible City dashboard
with `UNAVAILABLE` owner reasons, real planned-distance sums, certified/
`NOT_CERTIFIED` exposure, exact day-over-day copied-bucket consequence
feedback/directions and a hidden-until-event `role="status"` consequence HUD
with structural `historyRebuilds: 0`, `xpLossMessages: 0` and zero-XP read
model). PBI 349 adds `src/ui/company-panel.js` (accessible Company dashboard
over real company finance/evolution read models: six indicators with negative
profit explicitly marked, chronological 12/24 simulated months with
`NO_DATA` vs real zero vs negative profit and exact sums, seven cost categories
with last month/window/share and last costed ride category quantities, every
versioned offer/upgrade with cost/effect/cap/state, real disabled reasons,
explicit in-panel confirmation, real closed-code refusals with unchanged
ledger/fleet, pending next-month modifiers, native `Company` trigger, no
dedicated hotkey, host modal pause/focus/Escape, zero global listeners, closed
zero reads and <=10 Hz open refresh, structural zero XP/profile/tariff/style/
economy writes). `src/main.js` composes these minimally over real in-memory
economy clock/tariff/ledger/review/KPI instances plus real fleet-health/
passenger read models and a minimal real in-memory company finance/evolution
composition over the live fleet actors; live ride-settlement event producers,
live ride-cost ingestion/fixed-cost scheduling and persistence remain planned.
PBI 347 adds the accessible fleet/rides dialog
(`src/ui/fleet-panel.js`), the read-only mode/ride/ETA/passenger/service and
marker projection (`src/ui/taxi-hud.js`) consumed by the canvas HUD
(`src/ui/hud.js`) and atlas (`src/ui/atlas.js`), host key resolution (`N` opens
the fleet panel only when no mode action is bound to `N`; `E`/`U`/`Z` stay
remappable mode actions and `K` stays the KPI dialog), and active-ride atlas
fast-travel locking (`ACTIVE_RIDE_LOCK`); composed in `src/main.js` over the
real fleet/taxi/passenger read models with closed zero reads, zero panel
listeners and <=10 Hz HUD/modal refresh (`tests/fleet-ui.test.mjs`,
`tools/probe-fleet-ui.mjs`). Civilian takeover remains refused by the
taxi-service port with `NOT_TAXI`; fleet persistence and learned-profile
consumption remain planned.
PBI 340 adds the coherent checkpoint/autosave
module `src/core/checkpoints.js` (`buildCheckpointRecord`,
`validateCheckpointRecord`, protected-fact registry, progression-row-first
commit service, newest-valid-generation restore plan and `createTickAutosave`)
composed minimally in `src/main.js` over the shared IndexedDB repository:
preload aligns fresh world/tick/epoch start, the fixed loop triggers due
1,800-tick autosave off-tick, and reload restores validated
settings/progression/economy/mission domains `PAUSED_AUTO` with recovered
`INCOMPLETE/RELOAD` segments, job relaunch/invalidation classification and
zero reward/offline credit; full physical resume of live modes/fleet/taxi
rides and full profile-history restore remain Partial. PBI 341 adds the pure
deterministic retention contract `src/core/retention.js`: versioned proposal
byte-quota table for separate `INTERVENTION_TELEMETRY`/`WORLD_RECORDER`
domains (`QUOTA_MISSING`, never unlimited), validated artifact inventories,
export-before-delete `self-driving-academy-retention-export` v1 documents with
canonical SHA-256 digests, deterministic `OLDEST_FIRST`/`LARGEST_FIRST`/
`WHOLE_DOMAIN` plans with `targetBytes`/`maxEvictions` and stale/modified plan
refusals, protected/pinned rows (`PROTECTED_OVERFLOW` + `NOTHING_TO_EVICT`,
direct `PROTECTED_EVICTION`), partial-clip `PARTIAL`/`RETENTION_EVICTED`
declarations with sorted `missingSequences` in results/inventory/next exports,
and a versioned snapshot read model; it is not wired into `src/main.js`,
repository transactions or UI yet.
PBI 343 adds the pure driving-profile transfer contract
`src/core/profile-transfer.js` (`tests/profile-transfer.test.mjs`):
`self-driving-academy-profile-export` schema v1 export builder/reader with
canonical SHA-256/SDA-CJSON-1 seals (reusing the checkpoint helpers), strict
1 MiB/depth-24 parser, full catalog/reserved/version-checksum/history/
aggregate/telemetry validation and the closed transfer code vocabulary;
aggregate evidence with reference-only telemetry by default and explicit pure
raw-telemetry opt-in capped at 512 events (the repository export path rejects
raw telemetry); atomic validated import through the injected profile-store
`profiles` transaction that never activates and never touches progress/
settings/economy rows; separate explicit activation through the real
learning-epoch barrier that persists the activation pointer and resulting
`learningEpoch` only after barrier commit (segment `PROFILE_CHANGE` close,
old-epoch job cancellation, one common fleet activation, no vehicle teleport,
`TICK_NOT_REACHED` PENDING, `ALREADY_ACTIVE` no second barrier, barrier refusal
writes nothing); and pure V1->V2 export-document migration/rollback helpers
(`MIGRATION_NOT_REPRESENTABLE` on non-representable edits). PBI 355 adds the
pure V2 parameter catalog `src/sim/parameters-v2.js` (`schemaVersion = 2`,
`catalogVersion = 2`, 10 categories x 8 slots / 80 keys: the 24 unchanged V1 M
definitions plus 56 documented R definitions that remain
`RESERVED`/unimplemented/not estimable/not learnable with `evidence: null`, no
consumers and closed `NOT_IMPLEMENTED`/`RESERVED` estimation boundary) and
extends `src/core/profile-transfer.js` with full catalog V1→V2 document
migration (`CATALOG_DEFAULTS` default or `RESERVED_UNSET`, original V1
document/checksums in `migratedFrom`, no fabricated evidence), exact
`rollbackProfileV2ToV1` for catalog-2 and retained catalog-1 documents, and
atomic one-`meta`-row commit over an injected transaction port
(`MIGRATION_FAILED` pre-commit zero writes/source untouched/retryable). V2
runtime readers/writers and policy consumers remain planned; the V2 catalog module is not
wired into `src/main.js` or UI, while PBI 344 wires the profile-transfer contract through the accessible persistence UI. PBI 356 adds the pure extended
V2 context index and shared policy `src/sim/autonomy/v2-contexts.js` plus
closed key/vocabulary module `src/sim/autonomy/v2-policy-keys.js`: explicit
tick-tagged SI facts over the real semantic map/lane graph/service zones for
pedestrians, hazards, crosswalks, real lane alternatives/reroute/U-turn/
reverse recovery, extended signal/yield/STOP safety caps and service stops;
`compileV2ContextProfile`/`makeV2ContextProfile` consume 32 covered R keys
with catalog unit/range validation (24 R keys remain unconsumed/reserved; the
PBI 355 catalog, V2 capability registry and estimation boundary are
unchanged); every decision/refusal is frozen with closed reasons and an
immutable `055-decision-explanation-v1` explanation built through
`decision-explanation.js` (which now accepts only the 32 covered R keys as
V2-validated influences and closed V2 reason/action tokens without changing V1
outputs); V1-profile signal/stop/yield calls delegate byte-identically to the
unchanged V1 modules. `src/main.js` composes the pure index/policy only under
`/?test` as the read-only `sim.v2Contexts` handle over the shared real
service zones; the fixed frame loop and normal driving/V1 behavior are
unchanged, and live actor/frame-loop consumption, R estimators/evidence/
learning, persistence and extended challenges remain planned; verified by
`tests/v2-contexts.test.mjs` and `tools/probe-v2-contexts.mjs`.
PBI 344 wires it into the accessible persistence UI
(`src/ui/persistence-panel.js`) and `src/main.js` over real durable
`createProfilePersistence` rows and a real PBI 296 barrier host using the live
fleet activation/segment/physical/jobs ports; limits: the in-memory learning-
panel barrier remains separate until reload, foreign profile ids require a
host-pinned barrier, and raw telemetry stays pure-builder opt-in only (never
exposed by the repository/UI path).
PBI 344 also adds `src/ui/persistence-panel.js`: accessible Save game to file /
Load game from file / Export profile / Import profile dialogs on `panels.js`
(projections + savefile/profile UI services + `createPersistencePanels`).
`src/main.js` mounts the four native Pit Lane pause-menu rows (no duplicate
trigger-bar buttons or hotkeys), composes the real PBI 342 savefile service and
PBI 343 profile-transfer service, and exposes `sim.persistenceUi` (plus
`sim.profileTransfer` under `/?test`). The UI shows durable autosave truth
(`SAVED` only with confirmed commit and zero unsaved ticks), savefile export
progress (`CAPTURE`/`ASSEMBLE`/`CHECKSUM`/`READY`, fraction, cooperative
Cancel, `claimsBrowserWrite: false` wording), preview summary with exact
`previewId` + separate replacement confirmation, real closed-code failures and
atomic import outcomes, profile aggregate/reference-only export previews and
import without auto-activation, and separate explicit barrier-backed
activation PENDING/COMMITTED/refusal reporting. Dialogs trap focus, close on
Escape through the pause-focus port, restore focus, install zero global
listeners, do zero reads/renders while closed and refresh open views at ≤10 Hz
(`tests/persistence-ui.test.mjs`, `tools/probe-persistence-ui.mjs`). Limits:
existing PBI 342 panel/HUD refresh and full physical world rehydration after
savefile import still require reload; retention cleanup UI remains planned.
PBI 351 adds the pure
ACADEMY/CHAOS session foundation `src/core/sessions.js`: orthogonal
`SessionKind` capability parity, isolation gates, null-absent session slots/
decor binding, independent profile copy/style-copy barrier transfer and a
single-active-world checkpoint-committed switcher with `SAVE_FAILED` rollback,
old-job invalidation and orphan audits composed over the real PBI 340
checkpoint service/repository; live `src/main.js`/UI composition remains
planned.
PBI 342 adds the complete `.sdasave` savefile contract in
`src/core/savefile.js` (`canonicalSavefileJSON`, `parseStrictSavefileJSON`,
`buildSavefile`, `readSavefile`, `previewSavefile`, `exportSavefile`,
`importSavefile`, `captureCoherentCheckpoint`, `deriveSessionRows`,
`buildSessionArchive`, `wrapLegacySessionArchive`): `SDA-CJSON-1` canonical
JSON and strict parser, SHA-256 checksum descriptor over the envelope without
`checksum`, separate `sessions.ACADEMY`/`sessions.CHAOS` archives, checksum-
bound decor slots, optional replays, canonical sizes/published budget table
(cap 12,285,272 bytes), exact read order and closed rejection codes, four-step
read-only export (`claimsBrowserWrite: false`, cancel/fraction), zero-write
preview with deterministic `previewId`/replacement summary, and staged atomic
import requiring writer role + exact preview + explicit confirmation, preparing
fresh domains before one transaction over the documented stores, re-reading
rows and archive digests inside that transaction and publishing only after
commit; launch plan is `PAUSED_AUTO` with recovered `INCOMPLETE/RELOAD`
segments, matching-profile/epoch job relaunch, zero reward reapplication and
zero offline credit. `src/main.js` composes it over the real repository,
checkpoint capture adapters and fresh domain restores, exposing `sim.savefile`
under `/?test`; same-tick aligned imports hot-publish live progression/economy/
settings/hero state, while mismatched-tick or open-segment imports schedule the
real boot restore reload. Existing UI panel/HUD service references and full
live physical rehydration remain Partial until reload; verified by
`tests/sdasave.test.mjs` and `tools/probe-savefile.mjs`.
PBI 352 adds the pure separate session operations in
`src/core/session-operations.js`: validated safe-point recovery
(`NO_SAFE_POINT`, one controlled vehicle, zero ticks to mobility, Academy
`RECOVERED_WITH_PASSENGER` once/zero net revenue, idempotent second `R`,
`XP_WITHDRAWN`/`PROGRESS_MUTATED`), fresh-city keep-style reset (staged world,
durable `SCENARIO_RESET` checkpoint committed before world activation through
the real PBI 340 service/repository, once-only `SCENARIO_RESET` activity
closure, `WORLD_RESET` job invalidation and late-result validation, three
epoch increments, paused/`AUTO` launch, preserved profile/XP/daily/rewards/
missions/prior economy series, replay discontinuity, failed prepare/commit
rollback and idempotent repeat) and barrier-only style restore (`PENDING`/
`TICK_NOT_REACHED`, `COMMITTED`, `ALREADY_ACTIVE` no second barrier, failure
writes nothing, old-generation late results refused, world untouched); verified
by `tests/recovery-reset.test.mjs`, live `src/main.js`/UI wiring remains
planned.
PBI 353 adds the pure deterministic destructible decor runtime
`src/sim/destructible.js`: injected real layout ports derive the
`SKID_PARKING` (largest intersection inset), `RAMP` (longest lane >=60 m,
12 m x 3.2 m x 0.6 m) and `DEMOLITION_ALLEY` (longest sidewalk >=24 m) zones
with 35 objects/six archetypes/every-fourth chain packs/3 intro points/2
routes/edge policies and closed missing-layout refusals; `INTACT -> MOVED ->
BROKEN` terminal-per-generation impulses and `min(impulse, mass x 12 m/s)`
vehicle reaction run identically for `MANUAL`/`LEARNING`/`AUTO` (mode/source
only counted); moved objects are real obstacles in the fixed 96-obstacle
registry (90 structural/building + 6 live physical colliders) returned via
camera-independent `queryObstacles`/`obstacleFrame`, while buildings, roads,
intersections, STOP lines and signal heads are refused as non-destructible;
`DESTRUCTIBLE_BROKEN` publishes once per object+generation on the real
validated event bus with stable identity and real vehicle/chain instigator
(AI never fabricates player credit), bounded by 2.6 m/8-neighbour/depth-3
chains and 24 reactions/incident; caps cover 96 objects, 192 fragments, 256
retained identities, 4,096 replay events, 4 impact voices, 14 total voices
and 8 audio buffers; fragments are cosmetic 120-tick data (3 vs LOW 1, drop
counter) and material playback-rate/`AWAITING_GESTURE`/`SHOCK_RING` feedback
is pure descriptors; checksummed PBI 351 decor snapshots restore into a new
generation, PBI 340 checkpoint `decor` slot and PBI 352 reset adapters are
published, and sealed replay chunks read `DESTRUCTIBLE_BROKEN`/`WORLD_RESET`
in order with zero simulation/physics/policy/award/learning artifacts.
`src/main.js` builds real layout ports from the map/lane graph/street sections
and the shared event bus, registers the `decor` checkpoint adapter, steps
fragments on the fixed 120 Hz loop, and exposes `sim.destructible`,
`sim.decorCheckpointAdapter` and `sim.decorReset` under `/?test`; verified by
`tests/destructible.test.mjs` and `tools/probe-destructible.mjs`. PBI 354 adds
`src/sim/destruction-feedback.js` (pure material feedback/voice/buffer/fragment
planning, duplicate suppression, HUD copy and sealed replay projection),
`src/world/destruction-fx.js` (two pooled hidden-until-event instanced meshes),
`src/ui/destruction-hud.js` (accessible status strip) and procedural material
impact voices in `src/fx/sound.js` on the same AudioContext; `src/main.js`
subscribes the controller to the real event bus, drives the single 120 Hz
step/sync path, resets presentation on decor generation/reset/restore and
exposes `sim.destructionFeedback`/`sim.destructionReplay` under `/?test`
(`tests/destruction-feedback.test.mjs`, `tools/probe-destruction-feedback.mjs`).
Automatic live collision-event producers, decor-body meshes and savefile
replay-slot UI remain pending.
[README.md](README.md) indexes all documents.

## Repository layout

```
index.html                 DOM + boot overlay + HUD/studio/pause elements
vendor/three.min.js        Three.js r160 UMD (MIT)
public/assets/packs/       10 binary Blender packs + manifest.json
src/main.js                composition root, frame loop, input, camera, sim API
src/core/                  three boundary, pack loader, runtime, persistence,
                           versioned settings/remap, coherent checkpoints/autosave,
                           retention quotas/export-gated cleanup, profile
                           export/import/activation transfer, ACADEMY/CHAOS
                           sessions/isolation/profile copy/world switch,
                           `.sdasave` savefile canonical/export/preview/import,
                           separate recovery/world-reset/style-restore
                           operations, Eden geometry, crash
src/render/                surface, HDR optics (+ optional WebGPU), sun study
src/sim/                   driver physics, race director, demo autopilot, modes,
                           destructible decor/play zones (PBI 353), autonomous
                           pure contracts incl. traffic-presentation
src/world/                 city, streets, arcology, tidal, biome, population,
                           fleet, traffic, actor-traffic, taxi-markers, car,
                           wyrm, props, train
src/fx/                    AudioWorklet synthesis, rain/spray/skid effects
src/ui/                    canvas HUD, north-up atlas, photo studio, panel foundation, settings,
                           learning/profile, missions/progress, economy/KPI/City,
                           fleet/rides and save/load/profile-transfer dialogs,
                           taxi HUD/marker projection, styles
tools/                     static server, manifest, code map, verify, smoke
Docs/                      base architecture + target design docs (see Docs/README.md)
artifacts/                 ignored smoke-test output (smoke.png)
```

## Boot sequence

1. `src/core/crash.js` is imported first: installs `error` / `unhandledrejection`
   handlers and paints failures onto the loading overlay (`crash()` is exported).
2. `loadPacks()` fetches `public/assets/packs/manifest.json`, then all ten
   `.bin` packs in parallel, updating the progress bar.
3. WebGL2 and float colour buffer capability check
   (`EXT_color_buffer_float` or `EXT_color_buffer_half_float`); thrown errors
   are shown on the boot overlay.
4. Renderer (`WebGLRenderer` on `#gl`, `antialias: false`, high-performance),
   `createOptics(renderer, #gpu, url.has('gl'))`, scene, fog, three lights
   (hemisphere + key + rim) and the source-radiance clamp shader patch.
5. `createSurface(scene)`: sky dome, reflection target, procedural asphalt/noise
   uniforms. Must run before tidal (tidal updates surface uniforms).
6. World construction in dependency order:
   `city → arcology → tidal → biome → streets → train → props → population → wyrm`.
   `city` writes its atlas, roof gardens and plot lists into `runtime.city`;
   `arcology` and `tidal` append plantable `bioSpots`; `biome` consumes them.
7. `createLife(scene, { mode: 'actors' })` (instanced traffic host/rivals),
   `createRace(scene)`, `createTaxiMarkers(scene)` (fixed pooled marker/indicator
   layer appended after race), `createPassengerState({ serviceZones, sessionId,
   tick: 0 })` synced once before the first paint, `createSound()`,
   `createEffects(scene, camera)`, `createDriver(0)` reset at `(-3, 68, 0)`,
   photo studio and the player car (`useCar()`; HUD and atlas later). The
   authoritative `fleetActors` (24 taxis + 40 civilians) is composed after the
   learning store and attached with `life.setFleetActors(fleetActors)` before
   the first `sync(0)`/paint; ambient fallback lanes are never initialized in
   this mode. `createLiveTaxiService` (PBI 321) is then constructed over the
   shared service zones, registry, fleet port and passenger read model (which
   attaches `setLifecycle(lifecycle)`), with an explicit 8-window x 1-request x
   600-tick live demand calibration; the fixed loop steps `fleetActors`, host
   manual taxi + `taxiService`, then actor view sync and the hero driver.
8. `weather(0)`, `sync(0)`, `createSunStudy(...)`, initial full probe
   `takeProbe(true)`, first paint, loading overlay fade.
9. During the first painted frame the `sim` API is assigned and copied onto
   `runtime.sim`; under `?test` extra debug handles are attached and
   `window.sim` is exposed.

Anything that throws lands on the boot overlay with the message; the smoke test
reads the same overlay state.

## Module graph

`Docs/CODE_MAP.md` is generated from source headers, exports and imports by
`npm run docs:map`. Do not edit it by hand. Domain shape:

- **core** — `three` (THREE boundary), `packs` (fetch + `getPack`, `packIndex`),
  `runtime` (the only cross-domain mutable state), `geometry` (`Eden`: quantised
  binary mesh decoder + shared `finish` shader material), `segment-storage`
  (PBI 339: manifest/event-chunk/seal segment storage with FNV-1a 64 digest
  verification, incremental 6-tick compaction, bounded FIFO write queue and
  protected profile aggregate-evidence rows; not yet wired into the live frame
  loop), `retention` (PBI 341: pure byte-quota/inventory/export-gated cleanup
  contract; not wired live), `crash`.
- **render** — `surface` (road shader, planar mirror, sky dome, puddle normals),
  `optics` (HDR render target + GLSL post stack with optional WebGPU chain),
  `sun` (single texel-snapped shadow frustum).
- **sim** — `driver` (pure 120 Hz two-axle vehicle model), `race` (4 route
  datasets, gates, laps/times, rival AI, ranking, checkpoint markers),
  `autopilot` (pure-pursuit demo inputs), `parameters` (versioned V1
  parameter registry, 80-key schema, validation and read-only base physics
  boundary), `parameters-v2` (PBI 355: pure schema-2/catalog-2 V2 80-key
  catalog metadata with 24 unchanged V1 M definitions + 56 documented R
  definitions kept `RESERVED`/unimplemented/not estimable/`evidence: null`,
  defaults/descriptions/support/boundary maps, compatibility/value/assignment/
  self-validation helpers and closed `NOT_IMPLEMENTED`/`RESERVED` estimation
  boundary; no store, estimator or runtime wiring), `events` (validated versioned event bus with closed typed payloads,
  strict JSON duplicate detection, bounded logs/registries/queues, and the
  deterministic fixed-120-Hz scheduler with six entity phases, identity-fenced
  urgent invalidations and a 6-tick decision cache), `modes` (pure control
  authority: six `AUTO`/`MANUAL`/`LEARNING` transitions, single `PLAYER` seat,
  same-tick segment records, remappable abstract actions, host input gates,
  optional `CONTROL_MODE_CHANGED` bus events; composed in
  `src/main.js`, whose host keys resolve remapped mode actions through
  persisted settings and (PBI 321) drive live fleet-taxi takeover/return),
  `segments` (PBI 291: frozen segment headers, `OPEN`/`CLOSED`/
  `INCOMPLETE` lifecycle, closed close reasons, identity-change classification
  and bounded segment-ID deduplication), `telemetry` (PBI 291: bounded 20 Hz
  columnar tick sample recorder with explicit overflow policies and
  snapshot/restore, artifact filter with explicit usable prefixes/degrees and
  vehicle-class normalization with `CAPABILITY_LIMITED` lower bounds; PBI 321
  hooks live fleet-taxi MANUAL/LEARNING segment open/close and 20 Hz sampling
  through `src/sim/taxi-service.js`), `opportunities` (PBI 292: pure bounded
  five-kind opportunity registry with deterministic stable IDs, one outcome per
  episode, truncation exclusion and cumulative denominators, plus monotone
  eligibility/reaction windows, closed observability/camera-cone checks,
  closed refusal reasons and frozen unavailable-vs-zero read model; not yet
  wired to the live frame loop), `metrics` (PBI 299: independent service,
  behavior and passenger-comfort metric accumulators with bounded fixed-tick
  windows, closed unavailable reasons, shared comfort derivation from catalog
  thresholds and pure KPI/mission adapters; not yet wired to live producers),
  `evidence` (PBI 294: pure bounded per-key
  evidence ledger from resolved learning-eligible opportunities and
  free-traffic windows, sufficiency thresholds, effective episode count with
  frame/correlation folding, confidence states/quality/uncertainty and
  explicit moderate/severe contradictions; no job/profile/version creation
  and not yet wired to the live frame loop), `estimators` (PBI 295: pure
  deterministic V1 estimator families and registry for all 24 M keys —
  speed/pacing, longitudinal, following/headway OLS, signals, STOP/yield and
  lane change — consuming optional PBI 294 evidence/confidence read models,
  closed candidate/refusal statuses and reasons, robust documented formulas,
  unpublished frozen candidates, catalog candidate-validation helpers and
  atomic `estimateAll`; no blend, profile/publication, queue or live frame-loop
  wiring), `profiles` (PBI 296: pure immutable checksum-verified profile store
  and bounded history, blend/composition, atomic profile-delta validation,
  common-tick activation controller over a registry port, continuity guard and
  bounded opportunity decision memo, and two-call learning-epoch barrier for
  restore/import/new-profile/reset without progression calls; no live
  main/runtime/fleet actor, UI or persistence wiring yet), `manual-tuning`
  (PBI 298: pure immutable `MANUAL_TUNING` slider drafts bound to
  `baseVersionId`, atomic no-evidence delta validation/version creation through
  the store, explicit cancel/zero-difference/stale-base refusals and two-call
  epoch invalidation through the shared barrier; zero XP/mission/evidence
  writes and no UI/live wiring yet), `learning` (PBI 297: pure bounded serial
  job queue/worker, coalesced microtask/explicit stepping, optional shared
  governor handoff, epoch-ledger serial recomposition, closed pipeline/job
  states, stale epoch/profile/base refusal with explanations, pause/resume and
  session-reset cleanup, deterministic cost/tick timing counters, persistent
  explanations and bounded transient notifications whose RESULT label is
  `candidate validat, nu publicat` and whose PUBLISHED state requires a real
  APPLIED activation payload; live closed-segment adapter over materialized
  reads; not yet wired into `src/main.js`, live telemetry writers, fleet actors
  or UI), `fleet-registry` (pure 24/40
  taxi/civilian registry: validated configuration, stable IDs, seeded
  `sedan`/`compact` classes, frozen per-vehicle state and profile reference,
  counts/report/dispose; not wired into live traffic yet), `fleet-health` (pure
  closed availability/fact/reset coordinator over injected
  registry/dispatcher/lifecycle/demand/ETA ports: bounded idempotent fact
  journal, claim/ride release, availability filtering, integrity report and
  idempotent scenario reset; not wired into live dispatch/actors yet),
  `missions` (PBI 328: pure mission tracker foundation with versioned closed
  definitions, ACTIVE/COMPLETED/FAILED instances, eight objective types from
  validated events/ticks, authoritative tick windows, incident budget,
  replay/attempt identities, bounded event/reward registries and verified
  snapshot/restore), `progress` (PBI 329: pure `PlayerProgress` idempotent
  exact micro-XP ledger with fractional active-time carry and no debit path,
  versioned levels, pause/focus/background/AFK/offline/Chaos/replay
  exclusions, `mission-rewards-v1` settlement with additive unlocks/base
  capabilities and verified bounded snapshot/restore; not wired into the frame
  loop yet), `challenges` (PBI 334: pure V1 challenge catalog of 12 templates
  in 6 families, closed objective/observation/capability vocabularies,
  fail-closed template/catalog/plan/observation validation, deterministic
  seeded attempt planning, pure evaluators with closed reasons and
  order-independent fingerprints, named preflight feasibility refusals and the
  `challenge-daily-bridge-v1` constant; the director/offers/records/reactions
  live in the separate PBI 335 module below and live wiring remains planned),
  `challenges-v2` (PBI 357: pure V2 extended challenge module with 15
  validated templates in five families — pedestrians, routing, signals,
  hazards, service (three each) — built from 15 real PBI 356 covered V2 R
  keys with real catalog unit/default/range criteria, closed five-kind V2
  observation validation, pure deterministic evaluators with threshold/unit
  comparisons, fraction evaluators, deadline/incident/zone handling and
  closed explanations, fail-closed `PARAMETER_KEY:` prerequisites/preflight,
  `V2_CHALLENGE_CATALOG` (`challenge-catalog-v2`) and
  `COMPOSED_CHALLENGE_CATALOG` (`challenge-catalog-composed-v1`, 12 V1 + 15
  V2 = 27 templates preserving V1 identities byte-for-byte), explicit
  `V2_CHALLENGE_KEY_COVERAGE` reporting all 56 R keys as 15
  `CHALLENGE_COVERED` and 41 `NOT_YET_COVERED`/`NO_V2_CHALLENGE_TEMPLATE`,
  and `sim.v2Challenges` read-only handle under `/?test`; registered as a V2
  catalog adapter by `challenges.js` without changing its five V1-only
  imports; composed in `src/main.js` director/checkpoint/savefile/panel
  projection, while live world observation feeders, R estimators/evidence/
  learning and 3D/HUD feedback remain planned),
  `challenge-director` (PBI 335: pure challenge
  director in `src/sim/challenge-director.js` with closed
  OFFERED/ACCEPTED/ACTIVE/COMPLETED/FAILED/CANCELLED/DECLINED/EXPIRED
  lifecycle, 120 Hz preflight/offer-window/cooldown/8-attempt scheduling,
  anti-repetition and bounded history, read-only offers with read-only flags,
  free-taxi acceptance using a real `rideRequestId` and pickup/dropoff
  binding, explicit daily-calendar rollback handling, personal records with
  lexicographic rank vectors, idempotent `challenge-reward(family,dailyDate)`
  settlement through PBI 329 without negative XP, fast retry, closed
  reactions, `challenge-panel-v1` read hooks and verified digest-protected
  snapshot/restore; composed read-only in `src/main.js`/`src/ui/missions-panel.js`
  for the UI flow with the composed V1+V2 catalog (PBI 357 panel lists 27
  unique template rows; live event wiring remains planned)),
  `daily` (PBI 333: pure daily calendar with
  explicit IANA timezone/DST 23/24/25-hour day descriptors, deterministic
  three-mission `(playerId, dailyDate, versions)` generator with a
  MANUAL-without-learning guarantee and realizable fallbacks, capability
  snapshot/drift, progress/mode/window/incident evaluation, day-boundary
  expiry, rollback/forward-jump rules, idempotent `dailyRewardId` rewards and
  verified bounded snapshot/restore; composed read-only in
  `src/main.js`/`src/ui/missions-panel.js` for the UI flow (live event wiring
  remains planned)), and
  `autonomy/` pure foundations not yet wired to the frame loop: `semantic-map` (`autonomy-map-v1`
  validation and 120 m grid builder), `lane-graph` (immutable directed graph,
  projection and bounded spatial index), `route-planner` (deterministic A*
  with versioned cache and cooperative tasks), `spatial-index` (mutable 3D
  sphere/zone-prism semantic index with exact intersection and bounded
  fallbacks), `road-context` (validated tick-tagged road context with
  cache, closed missing-data reasons and invalidation), `behavior-fsm` (closed
  FOLLOW/STOP/YIELD/SERVICE/CHANGE_LANE/BLOCKED selection over canonical
  context and versioned policy facts, bounded current decisions and authority
  clearing), `blocked-recovery` (pure lack-of-progress detection, monotone
  reroute/recovery escalation with caller latch, road-proof recovery and
  authority re-entry without teleporting), `policy-profile` (PBI 303: shared
  catalog/version/checksum-validated profile compilation for policy
  consumers), `cruise-targets` (PBI 303: pure cruise reference with urban/
  residential deltas, curve/intersection minima, 30 m/s ceiling, infeasible-
  curve diagnostic and behavior gating), `following` (PBI 303: pure headway/
  minimum-gap and queue-standstill following target with current-snapshot
  leader handling), `longitudinal` (PBI 303: pure 120 Hz longitudinal
  controller with deadband, jerk, brake reaction delay, 12-tick target hold,
  technical limits and neutral diagnostics), `lateral` (PBI 304: route
  compilation into headings/curves with exact `TURN` movement geometry,
  endpoint/heading/grade/vertex validation, pure 120 Hz lateral steering with
  `3 + 0.45 * speed` preview, `3.5 m/s²` corner-speed advisory and bounded
  per-actor trajectory/continuity controller; never writes pose or braking),
  `lane-change` (PBI 304: pure optional lane-change gates for intent, complete
  coverage, inclusive 120 Hz cooldown, front/back gaps and speed advantage,
  committed `{ targetLaneId, startTick, lastChangeTick }` continuity latch
  without gate revalidation, explicit release preserving cooldown and
  `VALIDATED`/`NONE`/`UNKNOWN` FSM fact projection), `signals` (PBI 305: pure
  deterministic signal controller with validated phase/conflict programs,
  120 Hz phase timing, listener fault suspension/retry, per-movement queries
  and road-context signal publication), `signal-policy` (PBI 305: pure signal
  policy reading learned keys with green start delay, per-opportunity
  compliance latch, stop approach/hold offset, late-red brake horizon,
  profile red-running and explicit unauthored-line limitation), `stop-rules`
  (PBI 305: validated authored STOP lines with SIGNAL/CROSSWALK exclusion,
  nearest-line approach, 120 Hz stationary dwell/full-stop proof and
  finite-line crossing events), `stop-policy` (PBI 305: per-opportunity
  FULL/ROLLING latch, dwell boundary release, leader-stop isolation and
  behavior-fact composition), `opportunity-sampling` (PBI 305: deterministic
  opportunity seed and unit sampling helpers), `priority-sidecar` (PBI 306:
  real-map movement-conflict derivation, strict schema-1 SI sidecar validation,
  authored signalized/EQUAL vs unsignalized approach-order and
  straight-before-turn rules, order-independent conflict/priority queries,
  strict observation evaluation with occupancy intervals, gap masking, 0.25 s
  `YIELD_OBSERVED` dwell and interpolated `CROSSED_WITH_PRIORITY_EXPOSURE`
  evidence plus bounded per-identity history) and `yield-policy` (PBI 306:
  `yield_time_gap` profile-key reading, strict versioned packet accept/refuse
  with inclusive gap threshold and fail-closed coverage/horizon/EQUAL/
  indefinite paths, FSM yield facts, all-way queue arrival order/8 s breaker
  and 45 s blocked-network/deadlock/stagnation recovery reporting),
  `decision-explanation` (PBI 307: immutable `055-decision-explanation-v1`
  builder from detached scalars, capability-registry influence gate accepting
  only implemented consumed keys, bounded 110-actor current cache with explicit
  `NO_DECISION` views, epoch reset/dispose and deterministic work-unit cost plus
  bounded 600-sample ring; PBI 356 extends closed reason/action tokens and
  accepts only the 32 covered V2 context R keys with V2 catalog validation
  while unconsumed R keys stay rejected; no live actor/HUD wiring yet), and
  `scenarios` (PBI
  307: browser-free deterministic `056-auto-scenarios-v1` suite with positive
  and negative fixtures for every policy, mutation probes and cost/memory
  bounds; live rules/fleet scenarios remain planned), plus
  `live-rules` (PBI 311: pure live traffic rules adapter composing one signal
  controller, stop-rules producer, validated priority sidecar, yield/all-way
  queue, lane-change planner route updates, blocked recovery, player violation
  events, deadlock/stagnation release accounting and bounded 600-sample
  deterministic cost reporting; consumed through the fleet `rules` port in
  tests, `src/main.js` composition remains planned), `service-zones` (PBI 313:
  deterministic grid-aligned taxi service zones with exclusions, lane anchors,
  pairwise/circulation routes, caller-owned `createPlanner()` and explicit
  closed no-access reports as frozen pure data; shared live service zones used
  by `src/sim/taxi-service.js`), `v2-policy-keys` (PBI 356: closed 32 covered
  R-key registry, 24 unconsumed R keys, V2 reason/action/refusal vocabulary
  and per-state explanation reason mapping; pure data only), `v2-contexts`
  (PBI 356: pure deterministic extended V2 road-context index over real map/
  lane graph/service zones with closed validation for pedestrians, hazards,
  crosswalks, real K-shortest lane alternatives and service stops; shared
  fail-closed profile compiler/policy for TAXI/CIVILIAN/PLAYER/GENERIC actors
  consuming 32 covered R keys with documented safety ceilings/floors, bounded
  frozen decision read models and immutable explanations; exact V1-profile
  signal/stop/yield delegation; composed only under `?test` as `sim.v2Contexts`
  for the browser probe), `ride-demand` (PBI 314: deterministic ride
  request schedule and default 8 x 8 plan, semantic request IDs, pre-allocation
  validation over service zones and the route planner, bounded 64-entry FIFO
  queue with `REJECT_NEWEST` overflow, closed rejection reasons,
  stats/snapshot/reset; never selects taxis or creates rides; composed live by
  `src/sim/taxi-service.js` with an explicit 8 x 1 x 600-tick calibration plan),
  and `dispatcher` (PBI 315: real planner cost to pickup with both assignment legs
  replanned, availability/player-driven/civilian filtering through the fleet
  registry and fleet-health ports, stable `vehicleId` tie-break, FIFO head
  blocking and permanent `TRIP_UNREACHABLE` rejection, idempotent claims and
  releases with the closed release-reason/next-status table, bounded
  release/rejection journals, per-step assignment/route-search budgets, player
  claim policy and reset/dispose; composed live by `src/sim/taxi-service.js` on
  the 12-tick cadence with `keepPlayerClaims: true`), and
  `ride-fsm` (PBI 316: pure closed ride lifecycle over the dispatcher
  claim/release port: TO_PICKUP -> PICKUP -> TO_DROPOFF -> DROPOFF -> COMPLETED
  plus FAILED/CANCELLED with closed reasons, stable ride/transition IDs, eventId
  replay/conflict idempotency, monotonic ticks, exact terminal claim release,
  verified active-only snapshot/restore, bounded limits, reset/dispose and
  fleet-health lifecycle port compatibility; composed live by
  `src/sim/taxi-service.js`), and
  `economy-clock` (PBI 322: pure deterministic simulated economic clock and
  reporting calendar at fixed 120 Hz - 1,200 s / 144,000-tick day and 30-day /
  4,320,000-tick month, closed day/month rollover events, host pause/focus/
  visibility/offline/panel suspension gates with zero offline or reload credit,
  history-preserving reporting epochs with separate explicit full reset,
  clock-configuration change reporting series and verified bounded
  snapshot/restore; not yet wired live), `economy-tariff` (PBI 323: pure
  versioned SDA tariff schedules with exact BigInt per-term closed rounding,
  real-lane planned-route distance helper, frozen quote snapshot at accept that
  survives detours/waiting/new tariff versions, civilian rejection before
  quoting, versioned service fee and verified bounded snapshot/restore;
  composed live for taxi rides by `src/sim/taxi-service.js`), `economy-ledger`
  (PBI 323: pure commercial settlement ledger over
  frozen quotes and terminal ride facts with idempotency key
  `ride-settled:<rideId>`, COMPLETED fare collected once, FAILED/passenger-less
  CANCELLED zero net revenue plus explicit signed full-refund adjustments,
  passenger CANCELLED versioned service fee, civilian rejection,
  `SCENARIO_RESET` skip, duplicate no-write, signed `applyAdjustment`, bounded
  FIFO settlements/adjustments/idempotency registries, incremental totals with
  `historyScans: 0` and verified snapshot/restore; composed live for taxi ride
  settlement by `src/sim/taxi-service.js`),
  `reviews` (PBI 324: pure deterministic simulated 0–5 customer review store
  with versioned `reviews-v1` coefficients and `HALF_UP` integer rating,
  deterministic FNV-1a preference seed from `(rideId, customerId)`, exact
  shared comfort snapshot consumption with exclusion counters and no
  re-derivation, explicit collision/incident and blocked-second facts kept
  separate from comfort/delay/failure dimensions, closed `review-reasons-v1`
  enum including resolved `BLOCKED_ROUTE`, one review per evaluable ride
  keyed `ride-review:<rideId>`, civilian/scenario-reset/no-passenger refusals,
  duplicate no-write, explicit acknowledged `reissueReview` preserving
  `history` and returning delta-only ratingSum/histogram updates, cumulative
  `ratingSum / reviewCount` aggregate with `UNAVAILABLE`/`NO_REVIEWS`, bounded
  4096-review/8192-key FIFO registries, verified snapshot/restore, low-level
  reset and structural zero XP/profile/demand side effects; not yet wired
  live), `kpi` (PBI 325: pure incremental day/month KPI buckets keyed to
  economy-clock day/month periods and reporting series with exact revenue,
  terminal ride counts, review count/`ratingSum`/histogram and
  `ratingSum / reviewCount` means, service route/evidence dimensions,
  `NO_DATA` vs real-zero/fixed-cost-negative-profit months, idempotent
  `ride-settled:<rideId>`/`adjustment:<id>`/`cost:<id>`/`ride-review:<rideId>`
  ingestion with delta-only historical reissues, certified vs `NOT_CERTIFIED`
  exposure intervals, bounded profile activation markers/control-mode
  intervals, monthly projection with 10-ride/300-s thresholds and
  `INSUFFICIENT_DATA` reasons, `PARTIAL` current-month markers, 512-day/24-month
  FIFO capacity with eviction/deletion/`REFUSE` policies, cumulative totals
  with structural `historyScans: 0`, verified canonical snapshot/restore and
  deterministic low-level reset; not yet wired live), `company-finance` (PBI 326:
  pure separate company ledger over read-only accepted settlement facts with
  immutable per-ride `ENERGY`/`MAINTENANCE`/`INCIDENT`/`SERVICE` cost entries
  keyed idempotently by `rideId`, versioned cost schedules and per-line
  `costModelVersion` retention, signed explicit adjustments and automatic
  `SERVICE_NOT_DELIVERED` cancellation reversals linked to the original entry,
  idempotent monthly `INSURANCE`/`SALARIES`/`LICENSES` fixed costs, real
  `AVAILABLE` zero-ride months with negative profit vs missing `NO_DATA`
  months, incremental totals (`netCost = grossCost + adjustments`, `profit =
  revenue - netCost`), cash floor with separate `uncoveredLossMinorUnits`,
  separate versioned company investments that never reduce operating profit and
  count only in `investmentWrites`, structural zero `historyScans`/`xpWrites`/
  `economyWrites` and XP/profile/level side effects, bounded FIFO
  month/entry/adjustment/investment/idempotency capacity and verified
  tamper-rejecting snapshot/restore; composed minimally in-memory in
  `src/main.js` for the Company panel (PBI 349), with live ride-cost ingestion,
  fixed-cost scheduling and persistence still planned), `company-evolution`
  (PBI 327: pure company evolution over the company finance ledger and a real
  fleet registry + actor spawn/route port; versioned `company-levels-v1`
  thresholds (0/5k/15k/35k/70k/120k SDA) over monotonic
  `min(investmentMinorUnits, profitHighWaterMinorUnits)`, six one-time
  `company-vehicle-offers-v1` offers and five `company-cost-upgrades-v1`
  upgrades, declared 5,000-10,000 bp resolved to a 50% (5,000 bp) actual cap,
  pending next-month `CompanyCostModifierEntry` records and deterministic
  derived cost schedules that affect new cost lines only without rewriting
  history, closed atomic refund/refusal vocabulary with finance/fleet rollback,
  `createFleetRegistryEvolutionPort`/`createFleetActorsEvolutionPort`/
  `createCompanyEvolutionComposition` composition adapters, bounded
  investment/modifier journals, verified snapshot/restore of finance
  cash/level/slot/actor route and structural zero XP/profile/tariff/KPI/
  revenue-ledger side effects; composed minimally over the live fleet actors in
  `src/main.js` for the Company panel purchase/upgrade port (PBI 349), with
  live ride/settlement cost producers and persistence still planned), and
  `pickup-dropoff` (PBI 317: pure physical pickup/dropoff gates over the ride
  FSM and service zones with boundary-inclusive XZ zone membership, neighbor
  zone/kind refusal, inclusive 0.3 m/s speed threshold, 360-interval 120 Hz
  stationary dwell proof with displacement tolerance and reset on leave/speed/
  movement/gap/stale tick, closed reason/check order, one-shot
  ARRIVED/PICKUP_COMPLETE/ARRIVED_DROPOFF/DROPOFF_COMPLETE events with stable
  IDs, exact claim release at dropoff, retained duplicate replay, reset/dispose
  and bounded limits; composed live by `src/sim/taxi-service.js`),
  `eta-progress` (PBI 318: pure
  ETA interval and forward-only certified route progress over the ride FSM, lane
  graph/planner and service-zone anchors: planned lane-time distribution from
  stored `costSeconds`, junction gaps as distance without planned time, closed
  `FREE_FLOW`/`CONGESTED`/`BLOCKED` service factors, interval ETA independent of
  instantaneous speed, 4 m reprojection window/direction guards, monotonic
  progress with earlier/ambiguous-segment refusal, closed reasons, planner
  signature/stage-load freshness, `ARRIVED`/terminal handling, bounded
  active/last estimates and `referenceDuration` read model; composed live by
  `src/sim/taxi-service.js`),
  `passengers` (PBI 319: pure passenger phase/occupancy/visibility read model
  from the ride FSM/service-zone ports with stable P/S/D marker descriptors,
  missing-zone/anchor omissions, foreign-taxi refusal, duplicate-passenger
  guard, terminal final text/single reset frame and a pooled marker controller
  with a 5-command frame budget; consumed by `world/taxi-markers.js` and
  `src/main.js` and driven live by `src/sim/taxi-service.js`), and
  `taxi-autopilot` (PBI 320: pure autonomous taxi route follower
  over the real planner/lane geometry with 2.4 m/s? anchor approach, 0.01 m
  stop tolerance, real gate dwell, dropoff route resume, live-rules signals/
  STOP/priority/yield, blocked planner reroute/recovery reporting without
  teleport, ambient resume on terminal, deterministic 120 Hz stepping and a
  bounded frozen read model; composed live by `src/sim/taxi-service.js` for
  AUTO rides on the authoritative fleet actor pose, and `src/sim/autopilot.js`
  stays the separate race/demo helper), and `taxi-service` (PBI 321: live
  service composition `createLiveTaxiService` over explicit fleet port,
  registry, service zones, demand/dispatcher/FSM/gates/ETA/health/autopilot/
  passengers/tariff/ledger/telemetry: 120 Hz step, 12-tick dispatch, physical
  gates for AUTO/MANUAL/LEARNING, terminal settlement, mode segment telemetry,
  selected-taxi takeover/return continuity, recovery with passenger
  `RECOVERED_WITH_PASSENGER` once with zero revenue, idempotent scenario reset
  with `SCENARIO_RESET` and no invented revenue; exposed on `sim.taxiService`),
  and `destructible` (PBI 353: pure deterministic layout-derived
  skid-parking/ramp/demolition-alley zones with 35 objects/six archetypes/
  every-fourth chain packs/edge policies, `INTACT -> MOVED -> BROKEN`
  terminal-per-generation impulse state machine with provisional mass×vMove/
  mass×vBreak thresholds and `min(impulse, mass×12)/vehicleMass` reaction,
  mode/source-independent impact path, moved obstacles in the fixed
  96-obstacle registry (90 structural + 6 live colliders) with
  camera-independent `queryObstacles`/`obstacleFrame`, structural
  building/road/intersection/STOP-line/signal-head refusals, real-bus
  idempotent `DESTRUCTIBLE_BROKEN` with real vehicle/chain instigator and no
  fabricated AI player credit, 2.6 m/8-neighbour/depth-3/24-reaction chains,
  caps 96 objects/192 fragments/256 identities/4,096 replay events/4 impact
  voices/14 total voices/8 buffers, cosmetic 120-tick fragments (3 vs LOW 1,
  drop counter), pure material playback-rate/`AWAITING_GESTURE`/`SHOCK_RING`/
  visual-effect feedback descriptors, checksummed PBI 351 decor snapshot/
  restore new generation, PBI 340 checkpoint `decor` slot and PBI 352 reset
  adapters, sealed replay read path with zero artifacts; composed explicitly
  in `src/main.js` and exposed as `sim.destructible`/`sim.decorCheckpointAdapter`/
  `sim.decorReset`; PBI 354 adds `destruction-feedback` (pure controller and
  sealed replay projector with material rates/intensity, AWAITING_GESTURE/
  SHOCK_RING, 4/14/8 voice/buffer caps, 192/120-tick cosmetic fragments,
  duplicate suppression, gesture-independent HUD copy and zero-artifact
  read-only replay; exposed as `sim.destructionFeedback`/`sim.destructionReplay`),
  while automatic live collision triggers and decor-body meshes remain planned).
- **world** — `city` (retail fabric, 4096² procedural atlas, plots), `streets`
  (kerbs, sidewalks, signals, vending, viaduct, 2048² street atlas), `arcology`
  (Senbon/Suiren towers, arcades, skybridges), `tidal` (cliffs, canal, cascades,
  waterfalls), `biome` (plants, birds, butterflies), `population` (residents and
  service agents), `fleet` (immutable pack decoder), `traffic` (shared 15x112
  instanced pool, material/optics, race rivals, opt-in ambient fallback),
  `actor-traffic` (PBI 312 authoritative actor rendering adapter),
  `taxi-markers` (PBI 319 pooled world-space P/S/D billboard sprites and
  passenger indicator driven by the passenger read model; render-only, fixed
  pool, visibility/behind-camera hiding, no per-frame resources),
  `destruction-fx` (PBI 354: two preallocated hidden-until-event instanced
  pools for bounded cosmetic fragments and shock rings driven by the pure
  feedback controller; no per-frame mesh allocation, no physics/collision, no
  external assets), `car` (player/rival car + cockpit), `wyrm` (rain serpent), `props` (street
  furniture), `train` (Aoba Line).
- **sim** (PBI 312) — `traffic-presentation` (pure actor->instanced pool
  planner: deterministic design/paint, LOD/culling/FX plan, derived
  compatibility view, presentation-only low mode, legacy hold helper; consumed
  in the live loop by `world/actor-traffic` and `world/traffic`).
- **fx** — `sound` (AudioWorklet DSP: engine, tyres, road, rain, waterfalls,
  train, wyrm; PBI 354 extends the same single AudioContext with procedural
  per-material impact buffers and bounded 4-voice playback via `playImpact`/
  `stats`, firing `options.onUnlock` once on the first real gesture), `effects`
  (rain, spray, skid trails).
- **ui** — `hud` (instruments, minimap, menu/results), `atlas` (north-up map +
  fast travel), `photo` (still camera studio), `panels` (shared accessible
  read-only dialog foundation), `settings-panel` (persisted settings/remap
  dialog on `panels.js`, intents only, zero global listeners), `learning-panel`
  (PBI 346: accessible learning/profile dialog on `panels.js` with real
  explanation/profile-history/key-row read models, restore/new/style-reset
  confirmation and real refusal codes, confirmed `MANUAL_TUNING` sliders,
  transient `role="status"` notification view, pure projections, activation
  router and barrier-adoption host; open-only 10 Hz refresh, zero global
  listeners; composed in `src/main.js` over the in-memory store/loop/manual
  controller for the UI flow; live fleet-taxi MANUAL/LEARNING telemetry capture and fleet-actor service poses exist since PBI 321, while full telemetry/fleet-profile consumption and persistence remain planned), `persistence-panel` (PBI 344: accessible Save game to file / Load game from file / Export profile / Import profile dialogs on `panels.js` with pure projections, savefile/profile UI services, durable save truth, four-step export progress/cancel with `claimsBrowserWrite: false`, exact-preview replacement confirmation, real closed-code alerts, profile import without auto-activation, explicit barrier activation and closed zero reads/zero global listeners; mounted from native Pit Lane pause rows in `src/main.js`; probe `tools/probe-persistence-ui.mjs`), `missions-panel` (PBI 350: accessible missions/tutorial/
  daily/progress/challenges dialog), `economy-hud` (PBI 348: live simulated
  day/month `role="status"` strip with <=10 Hz changed-line writes, zero
  listeners, structural zero history/ledger scans), `kpi-panel` (PBI 348:
  accessible KPI history dialog from `kpi.readModel`, exact weighted means,
  NO_DATA/NO_REVIEWS/PARTIAL, separate projected bar, visual-only 60/max 90
  downsampling, captioned tables/th scopes/tooltips and closed zero-read
  states), `city-panel` (PBI 348: accessible City dashboard with UNAVAILABLE
  owner reasons, certified/NOT_CERTIFIED exposure, planned-route distance,
  exact copied day-over-day consequence feedback/directions, style fidelity,
  mission plan NONE/xpGranted 0 and hidden-until-event consequence HUD with
  structural zero historyRebuilds/xpLossMessages), `destruction-hud` (PBI 354:
  hidden-until-event accessible `role="status"` destruction feedback strip with
  gesture-independent material/visual-effect text, non-colour data attributes,
  zero listeners and no XP-loss wording) and `company-panel` (PBI 349:
  accessible read-only company finance/evolution dashboard with six indicators
  including explicitly marked negative profit, chronological 12/24 simulated
  months with NO_DATA vs real zero vs negative and exact sums, seven cost
  categories with last month/window/share and last costed ride detail, all
  versioned offers/upgrades with cost/effect/cap/state and real disabled
  reasons, explicit in-panel confirmation, real closed-code refusals with
  unchanged ledger/fleet, pending next-month modifiers, native `Company`
  trigger with no dedicated hotkey, host modal pause/focus/Escape, zero global
  listeners, closed zero reads and <=10 Hz open refresh).
- **core** — `settings` (PBI 345: versioned `ControlPreferences`, documented
- **core** — `three` (THREE boundary), `packs` (fetch + `getPack`, `packIndex`),
  `runtime` (the only cross-domain mutable state), `geometry` (`Eden`: quantised
  binary mesh decoder + shared `finish` shader material), `checkpoints` (PBI 340: canonical SHA-256 checkpoint envelope/snapshot records, real slot digests, protected-fact registry, progression-before-checkpoint commits, newest-valid selection and restore planning, bounded 1,800-tick autosave with `close`/`retryClose`), `settings` (PBI 345: versioned `ControlPreferences`, documented
  defaults, remap validation/resolution via `src/sim/modes.js`, repository
  `settings` store service with explicit `DEFAULTS`/`REPOSITORY`/invalid/
  unavailable sources and applied-not-saved fallback), `persistence` (PBI 337
  local IndexedDB repository foundation), `segment-storage` (PBI 339: segment
  manifest/event-chunk/seal writes, digest-verified reads, bounded FIFO write
  queue, incremental compactor and profile aggregate-evidence rows isolated
  from telemetry deletion/eviction), `profile-store` (PBI 338: durable
  immutable profile version and activation rows over the repository
  `profiles`/`profileActivations` stores with checksum/chain verification, gap
  reporting, atomic version+activation transaction, fail-closed restore and
  non-destructive import versus explicit replace; factory-only, not wired live),
  `retention` (PBI 341: pure deterministic byte-quota domains
  `INTERVENTION_TELEMETRY`/`WORLD_RECORDER` with versioned proposal quota table
  and `QUOTA_MISSING`, closed artifact inventory validation, export-before-delete
  `self-driving-academy-retention-export` v1 SHA-256/canonical JSON documents
  and `EXPORT_REQUIRED`/`EXPORT_MISMATCH`, deterministic `OLDEST_FIRST`/
  `LARGEST_FIRST`/`WHOLE_DOMAIN` plans with `targetBytes`/`maxEvictions`,
  protected/pinned rows and `PROTECTED_OVERFLOW`/`PROTECTED_EVICTION`,
  partial-clip `PARTIAL`/`RETENTION_EVICTED` sorted `missingSequences` in
  results/inventory/next exports, `PLAN_UNKNOWN`/`PLAN_STALE` checks and a
  versioned snapshot read model; not wired into `main.js`, repository,
  schedules or UI), `profile-transfer` (PBI 343: pure deterministic driving-
  profile export/import contract over the profile-store/barrier ports —
  canonical SHA-256/SDA-CJSON-1 `self-driving-academy-profile-export` v1
  documents with aggregate evidence and reference-only telemetry by default,
  strict 1 MiB/depth-24 parser and closed refusal vocabulary, atomic validated
  import without activation or progress/settings/economy access, separate
  explicit learning-epoch-barrier activation that persists active version +
  resulting `learningEpoch` only after barrier commit with no vehicle teleport,
  legacy V1->V2 helper plus PBI 355 full catalog-2 document migration
  (`CATALOG_DEFAULTS`/`RESERVED_UNSET`, exact `migratedFrom` V1 rollback,
  `MIGRATION_NOT_REPRESENTABLE` edits) and atomic one-`meta`-row
  `commitProfileDocumentV1ToV2Migration` over an injected transaction port
  (`MIGRATION_FAILED` zero writes/source untouched/retryable); wired through
  the PBI 344 persistence UI over durable profile rows plus a real barrier host
  over the live fleet activation/segment/physical/jobs ports; limits: live
  learning-panel barrier separate until reload, foreign profile id requires
  host-pinned barrier, raw telemetry pure-builder opt-in only, V2 runtime
  planned),
  `sessions` (PBI 351: pure ACADEMY/CHAOS session foundation
  with identical `AUTO`/`MANUAL`/`LEARNING` capabilities in both kinds,
  isolation gates rejecting Academy XP/daily/campaign/economy writes from
  Chaos/foreign sessions, `null`-absent session slots with duplicate ownership
  refusal and separated XP reports, checksummed decor snapshots bound to
  `sessionId`/`worldEpoch`, independent BASE-profile copy on first Chaos
  entry, explicit Chaos->Academy style copy through the PBI 296 learning
  barrier, real PBI 340 checkpoint validation per session and a
  single-active-world checkpoint-committed switcher with `SAVE_FAILED`
  rollback, job/epoch invalidation and orphan audits; live `main.js`/UI
  composition remain planned).
  `savefile` (PBI 342: `self-driving-academy-save` version 1
  `.sdasave` envelope with `formatVersion`/`integrityVersion`/`schemaVersion`,
  canonicalization `SDA-CJSON-1` and `{ algorithm: 'SHA-256',
  canonicalization: 'SDA-CJSON-1', value }` checksum over the envelope without
  `checksum`; strict duplicate-key/trailing/invalid-literal/depth parser;
  payload `versions` (`engine`/`physics`/`map`/`schema`), separate
  `sessions.ACADEMY`/`sessions.CHAOS` archives (null absent,
  `DUPLICATE_SESSION`, XP reported as sum of balances never merged), checksum-
  bound `decor.ACADEMY`/`CHAOS`, optional base64 replays <=4/<=4 MiB, canonical
  `sizes` and published `SAVEFILE_BUDGET_TABLE` (cap 12,285,272 bytes,
  body/record/depth limits); exact read order and closed §7.3 codes plus §8
  profile codes; four-step read-only `CAPTURE`/`ASSEMBLE`/`CHECKSUM`/`READY`
  export job with fraction/cancel and `claimsBrowserWrite: false`; zero-write
  preview summary/replacement/`previewId`; staged atomic import requiring
  writer + exact `previewId` + confirmation, preparing fresh domains before the
  transaction, replacing `meta`/`profiles`/`profileActivations`/`segments`/
  `scenarios`/`progress`/`settings`/`checkpoints`, re-reading rows and archive
  digests inside the transaction, publishing only after commit and returning
  `xpDelta`/daily count/economic revision (second identical import 0/same);
  `PAUSED_AUTO`/`INCOMPLETE`/`RELOAD`/job-relaunch launch plan with zero reward
  or offline credit; legacy wrap helper; composed minimally in `src/main.js`
  over real checkpoint adapters/repository/fresh restores with `sim.savefile`
  under `/?test`, same-tick hot publish and reload scheduling for mismatched
  tick/open segments; live UI panel service refs and full physical rehydration
  remain partial; verified by `tests/sdasave.test.mjs` and
  `tools/probe-savefile.mjs`).
  `session-operations` (PBI 352: pure separate recovery, fresh-city
  keep-style reset and style-restore operation composition over injected real
  safe-point/world/ride/segment/challenge/job/economy/PBI 340 checkpoint/PBI 296
  barrier ports; `NO_SAFE_POINT`, idempotent second `R`,
  `RECOVERED_WITH_PASSENGER` once/zero net revenue, `XP_WITHDRAWN`/
  `PROGRESS_MUTATED`, durable `SCENARIO_RESET` checkpoint before world commit,
  `WORLD_RESET` job invalidation, epoch increments, paused/`AUTO`, preserved
  profile/XP/daily/rewards/missions, `TICK_NOT_REACHED`/`ALREADY_ACTIVE`
  barrier-only style restore, structural side-effect counters; tested by
  `tests/recovery-reset.test.mjs`, not wired live).

## Coordinate and unit conventions

- Metres, SI units throughout; all procedural geometry is authored in metres.
- Forward is **−Z**, right is **+X**, up is **+Y**.
- Yaw and steering are positive to the driver's right.
- Street blocks repeat on a 120 m grid; junctions sit at multiples of 120 and
  the drivable world is bounded to roughly ±600 m (±635 m wall limit).
- The simulation runs at a fixed **120 Hz** step (`fixed = 1 / 120`); rendering
  interpolates `previous → state` with a `dtBank` remainder.
- Render layers: layer 1 holds fine detail omitted from the cubemap probe (still
  drawn in the planar reflection); layer 2 holds enclosed cabin geometry that
  road/reflection cameras never see (main camera enables both).

## Frame loop

```
input() / studio.tick()         keyboard + gamepad + touch → controls (or studio camera)
advance(dt)                     weather + toast timer + fixed 120 Hz loop:
                                scheduler.advance(tick) → modes.step →
                                fleetActors.step → life.syncActorView(camera) →
                                autopilot → driver.step → race.update
sync(dt)                        interpolate display state; car pose/wheels; camera;
                                city/streets/layers; rival cars; traffic (render-only
                                actor presentation); effects
renderer.info.reset()
takeProbe(false)                cubemap reflection faces (1 per frame, 2 on Ultra)
lighting.aim(camera, ...)       snap/orient shadow frustum; request shadow update
surface.render(...)             wet road + planar mirror render pass
lighting.bind(camera, rain)     bind shadow depth into surface/optics uniforms
rearView()                      rear-view mirror target when in cockpit/studio
effects.show(true)
optics.render(...)              scene render target → GLSL post stack or WebGPU chain
effects.show(false)
studio.after()
hud.draw()                      2D instruments, map, toasts, results
```

Details:

- Time step passed to `advance()` is clamped to 0.065 s; `dtBank` accumulates
  and each fixed tick is 1/120 s. Pausing stops `advance()` and keeps rendering
  only when `dirty` (or on first paint); the frame loop early-outs otherwise.
- In `advance()` `scheduler.advance(simTick)`, `modes.step(simTick)` and
  `fleetActors.step(simTick)` run at the start of every fixed tick before
  `life.syncActorView(camera)` refreshes the derived near-camera traffic
  compatibility view used by `driver.step` and `race.update`; `simTick` is the
  consecutive 120 Hz authoritative tick also exposed as `sim.data().tick`. The
  player `driver.step` is skipped during countdown/finish/cinematic. After
  `race.update()`, `passengers.sync(simTick)` projects the ride FSM/service-zone
  read model (side-effect free); `sync()` then calls `taxiMarkers.update(frame,
  camera, { visible, subject })` render-only from that frozen frame (hidden in
  photo/cinema/HUD-hidden modes, indicator anchored to the real claimed fleet
  actor when onboard). Autopilot (`pursue`) replaces controls while racing with
  `race.demo`/autopilot active. Base control keys and HUD output are unchanged;
  the pure mode controller is exposed as `sim.modes`. The composition also steps
  the in-memory economic clock (`src/sim/economy-clock.js`), synchronizes the
  in-memory KPI store tick (`kpi.advanceTo(simTick)` never backwards) and
  advances the minimal in-memory company evolution/ledger composition at a
  10 Hz host cadence (`companyEvolution.advanceTo(simTick)` every 12 ticks) and
  calls `economyHud.update(simTick)` / `consequenceHud.update(simTick)` (both
  self-throttle to every 12 ticks = 10 Hz, zero reads while inactive/closed);
  the real `src/sim/economy-tariff.js`/`economy-ledger.js`/`reviews.js`/`kpi.js`
  instances are composed read-only for the UI flow and exposed on `sim.economy`
  under `?test`, while the separate company finance ledger and evolution
  composition are attached to the live fleet actors and exposed on `sim.company`
  (PBI 349); live ride-settlement/review/cost event producers remain planned.
- `sync()` then updates the car model, camera modes, city/street shaders, every
  layer (`arcology`, `tidal`, `biome`, `props`, `population`, `train`, `wyrm`),
  rival car meshes (only within 56 m of the player), traffic (render-only
  presentation from the latest authoritative snapshots; `params.quality === 3`
  selects low LOD/FX presentation without changing actors) and effects.
- Adaptive quality (`params.quality === 0`) samples frame times and adjusts the
  render scale between 0.70 and 1.00 based on FPS thresholds (<53 down, >71 up).

## Runtime state

`src/core/runtime.js` is intentionally tiny:

| Field | Writer | Readers |
| --- | --- | --- |
| `sim` | `main.js` | `surface` (quality gate), `?test` debug |
| `city.atlas` | `city.js` | `arcology` |
| `city.gardens` | `city.js`, `arcology.js` | `biome` |
| `city.sites` | `city.js` | `arcology` |
| `city.bioSpots` | `arcology.js`, `tidal.js` | `biome` |
| `skywellSources` | `tidal.js` | `sound.js` |

Everything else is passed explicitly through factory arguments. Implicit game
globals (`window.sim`, `window.ARCAtlas`, `window.bioSpots`, `window.EDEN_DATA`,
`window.GARAGE`, `window.FLEET`, `window.createX`, …) are banned outside the
documented `?test` bridge in `main.js` and fail `npm run verify`.

## Simulation

### Vehicles (`src/sim/driver.js`)

`createDriver(index)` returns `{ state, reset(x, z, yaw), step(dt, inputs, wet, traffic) }`.
`index 0` = Akari R, `index 1` = Kai GT. Pure SI model, no graphics/audio/time
dependencies, deterministic for a fixed 120 Hz `dt`.

- State keys: `x, z, yaw, vx, vz, yawRate, speed, angle, steer, brake, gear, rpm,
  load, slip, drift, impact, shift, heave, pitch, roll, wheels[4], distance,
  wheelspin, passL, passR, passHz`.
- Dynamic bicycle model with dual-clutch gearbox, saturating tyre forces, wet
  grip scaling, engine braking/reverse hold, three-disc hull collision against
  circuit walls/120 m block corners and nearby traffic, plus a damped sprung
  mass generating heave/pitch/roll and impact response.
- `inputs` = `{ gas, brake, turn, handbrake }`; `reset()` re-seeds the state.

### Race (`src/sim/race.js`)

`createRace(scene)` returns the mutable race record (`mode`, `demo`, `index`,
`time`, `rank`, `next`, `ai[]`, `progress`, `best`, `isPB`, `remaining`,
`toGate`, `turn`, `offRoute`, `wrongWay`, `start()`, `stop()`, `respawn()`,
`finish()`, `update()`). `createRace(null)` supports scene-free CPU tests.

- Four sprint routes on the 120 m grid: **Neon Sprint** (Rookie), **Tower Run**
  (Club), **Outer Loop** (Pro), **Shio Circuit** (Endurance).
- Mode flow: `free → countdown → racing → finish → free`. Countdown lasts 3 s,
  gate crossings are resolved in the segment/plane sense (frame-rate
  independent), and 3 AI rivals (lanes, cornering, junction yielding, traffic)
  complete the 4-car field.
- Best times persist per route in `localStorage` under `shuto.sprint.v1.<index>`;
  checkpoint/finish markers are placed in the scene from the `props` pack.
- `src/sim/autopilot.js` (`pursue(model, race, car, wet)`) returns
  `{ gas, turn, brake }` for the showrun demo; it reads only its arguments.

### Traffic and world life (`src/world/traffic.js`, `actor-traffic.js`, `src/sim/traffic-presentation.js`, `fleet.js`)

- `fleet` pack: 5 body designs × 3 LODs, converted into shared indexed
  `BufferGeometry` per body/LOD by `loadFleet()`.
- `src/sim/traffic-presentation.js` (PBI 312, pure) maps authoritative live
  fleet actor snapshots to deterministic identity-derived design/paint
  assignments, the 15 × 112 instanced pool draw plan with 31/83 m LODs (low:
  18/48 m), padded view-cone/221 m culling, contact/lens FX ranges (163 m full;
  90 m contact-only low) and the nearest-first compatibility view; it never
  simulates or mutates actors.
- `src/world/actor-traffic.js` (PBI 312) fills the shared 15 × 112 instanced
  batches from `fleetActors.list()` snapshots with wheel spin/brake light data
  and drives `traffic.js` optics; it owns no simulation state.
- `createLife(scene, options?)` owns the shared fleet material/atlas, the
  instanced pool, the 3 race-owned rival meshes and an explicit opt-in legacy
  ambient lane fallback (`mode: 'ambient-fallback'` or standalone call with no
  actor source). `src/main.js` passes `{ mode: 'actors' }` and attaches the
  live fleet via `life.setFleetActors(fleetActors)`; the ambient closed-circuit
  simulation (lane spacing, red-light stop lines, car-following, player
  avoidance) is never initialized or stepped in actor mode.
- `life.traffic` is the derived near-camera compatibility view of the
  authoritative actors (<=221 m, nearest-first) fed to HUD minimap, player
  contacts, race AI and road reflections; `life.syncActorView(camera)` refreshes
  it at fixed 120 Hz ticks and `life.update(...)` refreshes rendering from the
  same snapshots. Camera/visibility never changes actor state or fleet counts.
- `life.rivals` hosts the 3 race AI car meshes in separate one-car batches,
  driven by `race.ai`, excluded from fleet counts and fleet traffic entries.

## Rendering

### Optics (`src/render/optics.js`)

`await createOptics(renderer, gpuCanvas, forceGL)` renders the scene into a
half-float `WebGLRenderTarget` (depth texture) and presents it through a
fullscreen shader. `forceGL` (URL `?gl`) skips WebGPU.

- The GLSL path runs the scene pass, then a custom post shader: depth-based SSAO,
  selective-focus depth of field (photo studio aperture), sun-frustum
  volumetric shafts, windshield rain/wiper shader when in cockpit, bloom taps,
  soft sharpening, filmic tone mapping, vignette/exposure and color grading.
- If `navigator.gpu` is available (and `?gl` is absent), the GL framebuffer is
  copied into a WebGPU post chain (prefilter + 4-level downsample/bloom + final
  composite with FXAA, filmic tonemap, lens flare, grain); any failure falls
  back to the GL path. `optics.mode` reports `WebGPU` or `WebGL2`.
- `resize(w, h, msaa)` sets the main render target; MSAA is 0 / 2 / 4 samples
  for quality 0/3, 1, 2.
- `optics.sun` is the shared uniform bridge written by `sun.js`.

### Surface and atmosphere (`src/render/surface.js`)

- 1800 × 1800 m procedural road plane with shader-generated markings, puddles,
  wetness, rain ripples, reflections, car headlights/taillights, street lamps
  and tyre spray; sky dome shader with volumetric mist, sun/moon disk, clouds and
  stars. A 512² procedural noise texture drives puddles/clouds.
- Planar mirror: a mirrored camera renders the scene to a half-float target
  (layers 0+1; only layer 0 on Performance quality). Up to 12 nearby traffic
  light sources (within 90 m) feed road lighting.
- `surface.render()` updates weather/time uniforms, mirrors the camera and
  renders the reflection target before the main pass.

### Sun and probes (`src/render/sun.js`, `src/main.js`)

- One directional shadow frustum (±59 m ortho, far 335, PCF soft) follows the
  camera ahead by 24 m, snapped to shadow texels. Shadow map size is 1536²
  (quality 0/1), 2048² (Ultra), 1024² (Performance); `shadowMap.autoUpdate` is
  off and only `aim()` requests updates (every 2 frames on Adaptive, 3 on
  Performance, every frame otherwise). Plants/architecture use custom depth
  materials.
- Two cube render targets (128² environment, 256² street probe) use half-float
  faces. The initial frame renders full probes; afterwards one face per frame
  (two on Ultra) refreshes the street probe used by car paint/glass shaders,
  cycling face order `[0, 1, 4, 5, 0, 1, 4, 5, 2]` (down face omitted; up face
  once per cycle). Quality 0 at scale <0.84 and Performance update every 2 frames.
- `rearView()` renders a 768 × 256 mirror target when the cockpit camera is
  active or in photo studio; rear-view/wing mirror meshes swap to a feed shader
  displaying it.
- Weather (`weather(dt)` in `main.js`) couples `rain`, `wet`, scene fog,
  hemisphere/key/rim light intensities, sun dusk uniform and fog colours to the
  selected sky/weather presets. A source-radiance clamp on
  `THREE.ShaderChunk.opaque_fragment` keeps outlying pixels finite.

## Audio and effects

- `src/fx/sound.js` contains a self-contained DSP synthesizer serialized into an
  AudioWorklet (or direct fallback): stereo engine model for both cars (gears,
  load, rpm, wet/slip, impacts, exhaust pops, turbo flutter), tyre/road noise,
  rain layer, biome layer and spatial sources. `unlock()` resumes audio on the
  first gesture; `update()` consumes the simulation state each frame; `biome()`
  reads `runtime.skywellSources` (waterfalls published by `tidal.js`) plus train
  and wyrm positions. Muted while paused, muted or in photo studio.
- `src/fx/effects.js` owns the hidden `Atmospherics` group: 14,500 instanced
  rain drops, a 520-particle spray pool, and a 600-segment skid ribbon. The
  group starts hidden; `main.js` shows it before `optics.render()` and hides it
  afterwards, so it participates in the scene pass but not the HUD/studio
  overlay.

## UI

- `src/ui/hud.js` paints the 2D HUD on `#hud`: brand, route/event name, time,
  progress bar, position/rank, gate navigation, wrong-way/off-route warnings,
  drift points/combo, weather, speed/RPM/gear instruments, circular minimap,
  results and toasts. `panel()` rebuilds the DOM `#options` pause menu from the
  `options`/rows in `main.js` and `hud.key()` handles keyboard menu navigation.
- `src/ui/atlas.js` appends a fullscreen canvas map (z-index 7) with districts,
  route overlays, landmarks and fast travel; opening it pauses input, clicking a
  landmark calls `main.js` `resetAt(pos)`. `Tab` toggles, `Q`/`R`/`Home`/`Esc`
  work while open.
- `src/ui/photo.js` is a free-fly still camera studio (`I`): WASD/QE movement,
  drag look, scroll zoom, click focus, `B` aperture cycle (OFF, f/8, f/4, f/2),
  `+/-` exposure, `R` reset, `H` hide panel, `U` save PNG, `I`/`Esc` exit.
- `src/ui/panels.js` is the shared accessible panel foundation: native
  `button type="button"` triggers, `role="dialog"` shells (`aria-modal`,
  `aria-labelledby`/`aria-describedby`), focus entry, Tab/Shift+Tab trapping,
  Escape routed through the host pause-focus port with previous focus restored,
  and open-only projection refresh capped at 10 Hz (12 fixed ticks at 120 Hz;
  closed `refresh()`/`update()` return `SKIPPED_CLOSED` with zero reads/renders).
  Panels send actions through host intent ports and expose real result/refusal
  codes; they add no `window`/`document` listeners or globals. `main.js` owns
  the single `createPanelHost(...)` instance (`sim.panels` under `?test`) and
  restores the exact prior pause mode when a modal closes; its visible-canvas
  focus fallback picks `#gpu` in WebGPU presentation mode and `#gl` otherwise.
- `src/ui/settings-panel.js` mounts the `settings` dialog (`O` hotkey / pause
  row) on that host: remappable mode action keys, persisted preferences
  (camera, units, quality, weather, audio) and reset. It sends only intent
  calls to `src/core/settings.js` (repository `settings` store via
  `src/core/persistence.js`, PBI 337); no-op/refused actions neither bump the
  monotonic preference version nor write, and storage/Web Locks failures keep
  the in-memory change while reporting `SETTINGS_APPLIED_NOT_SAVED`.
- `src/ui/learning-panel.js` mounts the `learning` dialog (`F2` hotkey / pause
  row) on the same host and the transient `#learning-notifications` status
  region: real explanation frames/timeline with consumed keys/values/deltas/
  contexts/episodes, base-to-head immutable profile history and 80 key rows,
  confirmed restore/new-profile/style-reset controls with epoch/progression
  warnings and real refusal codes, confirmed `MANUAL_TUNING` sliders with
  `NO_DIFFERENCES`/`CANCEL_WITHOUT_DIFFERENCES`/`STALE_BASE` refusals, and
  notifications where RESULT stays `candidate validat, nu publicat`
  (`data-published="false"`) and PUBLISHED requires a real APPLIED activation
  payload. `src/main.js` composes the in-memory profile store, activation
  router, barrier host (adopting applied learning bases), live learning loop and
  manual-tuning controller in the fixed 120 Hz loop for the UI read/write flow
  over the two hero vehicles; live telemetry/fleet actors and persistence remain
  planned.
- `src/ui/persistence-panel.js` mounts four dialogs (`save-game`, `load-game`,
  `profile-export`, `profile-import`) with no trigger-bar buttons; the Pit Lane
  pause menu exposes four native `type=button` rows (“Save game to file”,
  “Load game from file”, “Export profile”, “Import profile”) that call
  `src/main.js` actions without new hotkeys. The savefile service composes the
  real PBI 342 export/preview/import host adapters; the profile service composes
  the real PBI 343 transfer service over durable `createProfilePersistence`
  rows seeded/mirrored non-destructively from real live profile versions and a
  real PBI 296 barrier host over the live fleet activation/segment/physical/jobs
  ports. The UI shows durable autosave truth (no SAVED before commit/zero
  unsaved ticks), real export steps/fractions/cancel and “file ready for
  download” wording without disk claims, preview summaries bound to the exact
  `previewId` with explicit replacement confirmation and real closed-code
  failures, profile aggregate/reference-only telemetry export, import preview/
  confirm with `activated: false`/`activation: null` and no progress/settings/
  economy writes, and separate explicit activation PENDING/COMMITTED/refusal
  reporting with persisted pointer/epoch and no teleport. Limits: existing
  panel/HUD refresh and full physical world rehydration after savefile import
  remain PBI 342 partial limits until reload; the live learning-panel
  in-memory barrier remains separate from the durability barrier until reload
  and foreign profile ids require a host-pinned barrier.
- **Checkpoint composition (PBI 340):** `src/main.js` shares one IndexedDB
  repository between `src/core/settings.js` and `src/core/checkpoints.js`.
  Settings/repository initialization runs behind a bounded boot gate before
  live composition; `preloadCheckpointMetadata()` validates stored rows and
  seeds the fresh world/tick/learning-epoch start boundary from the newest
  structurally valid generation. Checkpoint adapters capture the real settings,
  profile reference, open-segment recovery list, telemetry metadata, modes,
  fleet/taxi read models, economy clock/tariff/ledger/reviews/KPI, progress,
  daily, challenges, campaign, tutorial, jobs and hero world state. The fixed
  loop calls `createTickAutosave().onTick(simTick)` at every fixed boundary;
  non-due ticks return a constant skip, due multiples (not tick 0) capture
  synchronously and commit progression rows then the checkpoint row off-tick.
  Boot `restoreLatest()` validates all generations with real domain validators
  (economy, progress, campaign, daily, challenges, tutorial, settings, modes,
  segments/telemetry shape, profiles checksum), applies adapters in
  progression/economy/world order, pauses/clears input, reconciles the daily
  calendar without credit, and exposes `sim.checkpoints`/`sim.persistence` under
  `?test`. Live physical resume of fleet/taxi actors and rides remains fresh
  aligned state + read-model capture (Partial); full derived profile-history
  restore and raw telemetry replay are planned.
- `src/ui/missions-panel.js` mounts the single `missions` dialog (`F4` hotkey /
  pause row) on the same host: read-only projections of the real campaign and
  tutorial, three daily missions, XP progress/level/history (newest 12 rows)
  and challenge director panel view, with semantic progress bars, applied
  definition versions, objectives/rewards/windows/deadlines/states, real
  refusal/settlement/reaction lines and native `type="button"` actions
  (campaign start/replay, tutorial start/pause/resume/retry/skip, daily XP
  claim, challenge request/toggle/accept/decline/retry/continue) sent through
  panel intents. `src/main.js` minimally composes the real in-memory
  `PlayerProgress`, campaign, tutorial, daily, challenge director, service and
  panel instances (live world-event/persistence wiring remains planned).
  Closed panels do zero reads/renders, open refresh stays <=10 Hz, focus is
  trapped/restored through the pause port and no global listeners are added.
- `src/ui/economy-hud.js`, `src/ui/kpi-panel.js` and `src/ui/city-panel.js`
  (PBI 348) are mounted on the same host/composition: the live economy strip
  and consequence strip are single `role="status"` elements with zero
  listeners and 12-tick (10 Hz) throttles; native `KPIs`/`City` triggers live
  in `#panel-triggers` and legacy duplicate triggers are hidden; host hotkey
  `KeyK` opens the KPI dialog only while playing and ignores editable targets,
  IME composition, repeat/modifier keys and any visible modal/studio/atlas/
  cinema state. The KPI dialog renders six captioned/keyboard-accessible
  charts/tables over real `kpi.readModel` output; the City dialog projects real
  fleet-health/passenger/KPI read models and reports absent ride-lifecycle/ETA
  owners as `UNAVAILABLE` with closed reasons (no zero/XP/penalty copy); tests
  are `tests/kpi-ui.test.mjs` and `tools/probe-kpi-city-ui.mjs`.
- `src/ui/company-panel.js` (PBI 349) mounts the `company` dialog on the same
  host and composition: a native `Company` trigger in `#panel-triggers` (no
  dedicated hotkey, so F2/F4/KeyK/O and all other bindings stay untouched),
  single `role="dialog"` accessible name/description, focus to Close on open,
  host Tab/Shift+Tab trap, Escape close through the host pause-focus port with
  focus/pause restore, zero global listeners and closed zero reads/renders.
  It projects real company finance + evolution read models only: indicators
  (revenue, net operating costs, explicitly marked negative profit, cash,
  fleet value `UNAVAILABLE`/reason while the initial basis is open, company
  level), chronological 12/24 simulated months shared by chart/table with
  `NO_DATA` vs real `0 SDA` vs negative profit and exact sums, seven cost
  categories with last month/window/share and last costed ride category
  quantities/rates, all versioned offers/upgrades with cost/effect/actual cap/
  state and real disabled reasons, explicit Confirm/Cancel arming, real
  closed-code refusals with unchanged ledger/fleet, and pending next-month
  upgrade modifiers. Only confirmed actions call the evolution port; the panel
  and service own no fleet/ledger/store/clock and report structural
  `historyScans: 0`, `xpWrites: 0`, `economyWrites: 0`, `profileWrites: 0`,
  `tariffWrites: 0` and `styleWrites: 0`. Tests are
  `tests/company-ui.test.mjs` and `tools/probe-company-panel.mjs`.
- `src/ui/fleet-panel.js` and `src/ui/taxi-hud.js` (PBI 347) add the accessible
  Fleet/Rides dialog (`Fleet/Rides` trigger, host key `N` only when not
  remapped to a mode action; `K` remains KPI) and read-only mode/ride/ETA/
  passenger/service + marker projection consumed by `src/ui/hud.js` and
  `src/ui/atlas.js`: authoritative actor list with filters/stable sort,
  camera-only selection, host-port takeover/return-to-auto with real refusal
  codes, minimap/atlas `T`/`C` fleet markers and real-anchor `P`/`S`/`D`
  passenger markers, active-ride `ACTIVE_RIDE_LOCK` fast-travel refusal, closed
  zero reads/renders and zero global panel listeners (`tests/fleet-ui.test.mjs`,
  `tools/probe-fleet-ui.mjs`).
- `src/ui/game-ui.js`, `src/ui/icons.js` and `src/ui/ride-guidance.js` (PBI 360/361)
  add the Pit-Wall Timing Tower overlay layer: a browser-only panel decorator
  (icon rail, live header, real metric tiles, cards) applied through the
  optional `decorate` hook, an authored 24×24 SVG icon set, and a pure
  deterministic pickup/dropoff guidance projection consumed by `hud.js` for an
  on-screen beacon or edge arrow with the real marker distance. Guidance is
  shown only for the ride owned by `playerVehicleId`; other active fleet rides
  stay in a separate `FLEET RIDES` chip and map markers.
- `src/ui/styles.css` styles the boot overlay, touch controls, pause panel,
  photo studio, `.panel-*` classes, the live economy/consequence HUD strips,
  the KPI/City/Company chart/table/card layout and the fleet/rides
  table/filter/badge layout, now unified as the carbon-black Pit-Wall Timing
  Tower system with local Barlow Condensed/Rajdhani fonts (`DESIGN.md`,
  `public/fonts/`).

## Game modes and controls

- `params`: `light` (Afterglow/Blue hour/Nightfall/Sunrise), `quality`
  (Adaptive/High/Ultra/Performance), `cam` (Chase/Low chase/Bonnet/Cockpit/Wide/
  Driver cam), `weather` (Dynamic/Clear/Drizzle/Storm), `vehicle` (Akari R/
  Kai GT), `color` (6 paints), `hud`, `muted`, `paused`, `fps`, `route`, `serpent`.
- Keyboard commands in `main.js`: `KeyI` photo, `Home` home gate, `KeyL` sky,
  `KeyJ` tour, `KeyR`/`Enter` race, `KeyY` demo, `KeyQ` route, `KeyT` weather,
  `KeyC` cam, `KeyG` vehicle, `KeyV` color, `KeyH` hud, `KeyB` recover, `KeyF`
  fullscreen, `KeyM` muted, `F2` learning/profile, `F3` fps, `F4`
  missions/tutorial/daily/progress/challenges, `KeyK` host-owned KPI history
  dialog, `KeyN` host-owned fleet/rides dialog only when no mode action is
  remapped onto `N` (mode remap wins; native `Fleet/Rides` trigger and pause row
  remain), `KeyX` free drive, `KeyO` settings, `Escape`/`KeyP` pause, `Tab`
  atlas. The remapped mode action
  defaults (`KeyE` take manual, `KeyU` request learning, `KeyZ` return to auto,
  `LEAVE_LEARNING` unbound) resolve from persisted settings and submit intents
  to `sim.modes`; `resolveFleetHostKey` encodes the closed host precedence.
  Gamepad buttons/axes and touch buttons feed the same bindings.
- Camera modes `updateCamera(dt)` include orbit drag, look-back with Shift,
  speed-dependent FOV/distance, 120 m junction wall clamping, cockpit/driver-cam
  eye positions and impact/heave/pitch/roll shake. `aerial()` is a 48 s,
  6-shot cinematic tour (street, tower, wyrm, tidal, arcology, overview).
- Drift scoring accumulates `combo` while drifting, banks points after 0.65 s
  grace (min 10 points for a toast), and resets on heavy impact.
- `recover()` snaps to the nearest 120 m junction lane or `race.respawn()`;
  `resetAt()` re-seeds driver/display/previous state.

## Assets

Ten binary packs hold 192 meshes (≈524k vertices, 13.9 MB). Formats are
documented in `Docs/DATA_FORMATS.md`; the authoritative inventory (names,
counts, hashes, bounds, styles) is `public/assets/packs/manifest.json`.
Decoders live next to their domain:

- `core/geometry.js` — generic quantised `mesh` packs (arcology, driver,
  population, props, tidal, train, wyrm) and `Eden.mat/mesh/instances`;
- `world/car.js` — `garage` (Akari R, Kai GT, wheels) plus generated water
  normals, plates, dials and lens scatter;
- `world/fleet.js` — `fleet` (5 designs × 3 LODs);
- `world/biome.js` — `biome` (header + 1024² atlas + compact vegetation verts).

All other textures, atlases, HUD art and audio are procedural (see
`Docs/ASSETS.md`). Never edit `.bin` files by hand; rebuild the manifest with
`npm run assets:manifest`.

## Performance model

- Heavy systems are GPU-instanced: architecture, foliage, population, traffic,
  props, train, wyrm. Avoid per-frame mesh creation.
- Width/DPR caps by quality: Adaptive (`q0`) mobile 1240 px else 2200 px with
  dynamic scale 0.70–1.00; High 2000 px; Ultra 3200 px with MSAA 4; Performance
  1366 px at 0.88 scale, mirror 0.36, 1024² shadows, probe every second frame.
- Planar reflection renders between 0.55 and 0.82 of output width (0.36 on
  Performance); shadow map and cubemap probe are the next most expensive items
  and are throttled by quality.
- Layer 1 excludes fine detail from the cubemap; layer 2 excludes cabin
  interior geometry from road/reflection cameras.

## Tooling and verification

- `tools/serve.mjs` — dependency-free static server (root serving, proper MIME
  types, COOP/COEP/CORP headers, `PORT` env override, port 5173 default).
- `tools/build-pack-manifest.mjs` — regenerates `public/assets/packs/manifest.json`
  (size, SHA-256, header bytes, mesh inventory, styles, designs).
- `tools/build-code-map.mjs` — writes `Docs/CODE_MAP.md`.
- `tools/verify.mjs` — checks manifest hashes/sizes/headers, `node --check` on
  every `src/**/*.js`, relative import/export resolution, forbidden implicit
  globals, and static `getPack`/`Eden.*` asset references.
- `tools/smoke.mjs` — starts the server, launches local Chrome/Chromium (or
  `CHROME_PATH`) headless, waits for first frame (`sim.data().frames`), drives
  race/pause/map/photo interactions, fails on console/page errors, writes
  `artifacts/smoke.png`.
- `tools/probe-panel-foundation.mjs` — headless Chrome accessibility/focus
  probe for `src/ui/panels.js`: mounts a read-only `sim.panels` probe dialog,
  sends real Tab/Shift+Tab/Escape keys, checks focus trap/restoration, pause
  round-trip, closed zero reads/renders and zero global listeners.
- `tools/probe-settings.mjs` — headless Chrome probe for PBI 345: opens Settings
  with `O`, verifies accessibility/focus/zero global listeners, remaps
  `TAKE_MANUAL` to the free `F6` key through the dialog (host hotkey `K` is
  reserved in `modes.js`), checks reserved/duplicate refusal, mode action
  dispatch, preference application and load/save/reload through the IndexedDB
  `settings` store.
- `tools/probe-checkpoints.mjs` - headless Chrome probe for PBI 340 in an
  isolated temporary browser profile/DB: opens a real MANUAL segment and one
  daily XP credit, advances to the exact 1,800-tick boundary, verifies durable
  IndexedDB generation 1 with progression-before-checkpoint ordering, reloads
  and asserts `PAUSED_AUTO`, `INCOMPLETE/RELOAD` open-segment recovery, matching
  saved XP/daily/economy state with zero reward reapplication or offline ticks,
  coherent resumed ticks and no console errors.
- `tools/probe-kpi-city-ui.mjs` — headless Chrome probe for PBI 348: checks
  closed KPI/City zero-read/zero-render, native `KPIs`/`City` triggers, one
  live economy `role="status"` HUD with simulated labels, host `K` gating
  (editable target/modal), focus trap/Escape restore, six captioned KPI charts/
  tables, 12/24 selector, <=10 Hz refresh, real quote→settlement→review updates
  in HUD/KPI/City, UNAVAILABLE owner reasons, first-day `NO_BASELINE`
  consequence copy without forbidden XP words, hidden-until-event consequence
  HUD and zero global listeners/console errors.
- `tools/probe-company-panel.mjs` — headless Chrome probe for PBI 349: opens
  the native `Company` trigger, verifies accessible dialog focus/Tab trap/
  Escape restore, closed zero reads/renders and <=10 Hz open refresh, real
  negative-profit indicators, months/categories/last-ride detail, disabled
  offer reasons, explicit confirm/cancel with a real evolution purchase adding
  a taxi/actor/route to the live fleet, pending next-month upgrade with
  unchanged historical costs, real closed-code refusal with unchanged
  ledger/fleet, 12/24 selector, zero global listeners and zero console errors.
- `tools/probe-fleet-ui.mjs` — headless Chrome probe for PBI 347: verifies
  closed Fleet/Rides zero reads, native `Fleet/Rides` trigger with KPIs/City,
  `KeyN` gating/editable/modal conflicts (`KeyK` still opens KPIs), the
  accessible sorted 64-vehicle list with four filters and kept-by-filter
  selection, camera-only row/marker selection, real `UNKNOWN_VEHICLE`/
  `NOT_TAXI` refusals, active-ride taxi `MANUAL` takeover/return-to-auto with
  preserved ride/claim and single PLAYER seat, HUD mode/ride/ETA/passenger/
  service projection (no fabricated `0 s`), atlas real fleet/passenger markers,
  `ACTIVE_RIDE` fast-travel lock (`ACTIVE_RIDE_LOCK`) and zero console/global
  listener errors.
- `tools/probe-traffic-adapter.mjs` — headless Chrome probe for PBI 312:
  verifies the authoritative 24 + 40 fleet is rendered through the 15 × 112
  instanced batches, the derived view matches live actors, no ambient fallback
  steps run, low quality changes LOD/FX presentation only, race rivals remain
  separate/functional/excluded from fleet counts, and zero console/shader
  errors occur.
- `tools/probe-learning-ui.mjs` — headless Chrome probe for PBI 346: opens the
  learning/profile dialog with `F2`, checks closed zero reads, focus
  trap/Escape/zero global listeners, submits a real closed eligible LEARNING
  segment to verify RESULT (`candidate validat, nu publicat`,
  `data-published="false"`) before real APPLIED activation produces PUBLISHED,
  verifies explanations use consumed keys/values, then drives confirmed
  `MANUAL_TUNING` slider create/cancel/no-diff/stale flows, restore, style
  reset and new-profile barrier transitions with real refusal codes and zero
  progression/evidence/XP counters.
- `tools/probe-missions-ui.mjs` — headless Chrome probe for PBI 350: opens the
  missions dialog with `F4`, checks closed zero reads, focus trap/Escape/zero
  global listeners and semantic progress bars, then drives real campaign,
  tutorial, daily claim (granted + duplicate), progress history and challenge
  offer/accept/duplicate/retry/decline/continuous-driving flows with real
  refusal codes, zero XP change on failure/decline, truthful wording and a
  still-advancing live game.
- `tools/probe-passenger.mjs` — headless Chrome probe for PBI 319: attaches a
  real ride FSM + physical pickup/dropoff gates to the live passenger read
  model, verifies WAITING_PICKUP → BOARDING → ONBOARD → DROPPING_OFF →
  COMPLETED/terminal/lifecycle reset markers and indicator against real zone
  anchors/taxi pose, marker updates cannot complete pickup/dropoff, duplicate
  passenger claims project one taxi only, the 3-object pool is reused with
  <=5 commands/frame, behind-camera/HUD-hide hiding retains real coordinates,
  reset clears orphans once and empty NONE frames write nothing, with zero
  console errors.

- `tools/probe-release-v1.mjs` — headless Chrome V1 release verification (PBI 358, report in [RELEASE_V1.md](RELEASE_V1.md)): audits PBI 288–354 Done/evidence and the manifest footprint, checks `?test` API/`sim.data()` compatibility, drives free-drive/race/learning/fleet/economy/company/missions/persistence/destruction browser flows, checks zero console errors/forbidden XP-loss copy, and records real renderer/boot/free-drive/memory/storage budgets in `artifacts/release-v1.json`.
- `tools/probe-release-v2.mjs` — headless Chrome V2 release verification (PBI 359, report in [RELEASE_V2.md](RELEASE_V2.md)): audits V1/V2 Done/evidence coverage (V1 288–354, V2 355–357, dependency 358, all Done tasks evidenced; evidence files for `In Progress` tasks are validated/reported separately so it runs cleanly through `finish` before/after the physical move of 359), checks the manifest footprint and `?test`/`sim.data()` compatibility (including `sim.v2Contexts`/`sim.v2Challenges`), drives real V2 355 catalog/migration/rollback/atomic-failure checks with a live V1 export + module-built 3-version fixture, V2 356 extended-context/shared-policy/caps/V1-baseline checks plus 120-tick and fresh-module-run determinism, V2 357 composed 27-template catalog/refusals/15-vs-41 coverage and a real F4 offer/accept/complete/reward/record flow, V1 free-drive/race/fleet/economy/company/savefile/checkpoint/destruction compatibility alongside V2, and records real renderer/boot/frames/memory/storage/V2 query-panel timings/caps in `artifacts/release-v2.json`. No product code is changed by the probe.

## `?test` API

Under `?test`, `window.sim` is the same object as `runtime.sim` plus debug
handles: `params, options, race, action, pause, notice, controls, keys, state,
car, studio, cinema, started, autopilot, modes, fleetActors, trafficAdapter,
passengers, passengerMarkers, ui,
panels, settings, settingsPanel, learning, learningPanel, learningUi,
learningNotifications, missions, missionsPanel, missionsUi, fleetUi,
fleetPanel, taxiHud, selectFleetVehicle(), hasActiveRide(), economy,
economyHud, kpiPanel, kpiUi, cityPanel, cityUi, consequenceHud, company,
companyPanel, companyUi, checkpoints, persistence, savefile, profileTransfer,
v2Contexts, v2Challenges, data()` and,
attached on first paint: `studioControls,
layers, train, wyrm, population, tidal, arcology, biome, props, scene,
renderer, camera, resetAt, surface, life, city, streets, optics, driver,
probeRT, envRT, advance, sync, atlas, hud, events, scheduler`.
`sim.data()` returns frames, fps/p99, resolution, optics mode, draw
calls/triangles, clock, authoritative simulation tick, player pose/speed,
weather, race mode/rank, derived traffic count, `trafficSource`,
`trafficDrawn`, `trafficPresentation`, fleet counts/player id and passenger
read-model fields (`passengerPhase`, `passengerOccupancy`, `passengerVisible`,
`passengerRideId`, `passengerReset`, `passengerMarkers`,
`passengerMarkerPool`).
`sim.life.stats()` reports `{ source, adapter, rivals, fallback }` and
`sim.trafficAdapter.stats()` reports pool/draw/LOD/FX counters;
`sim.passengers` exposes `sync/reset/frame/setLifecycle/setSessionId/stats`
and `sim.passengerMarkers` exposes `group/update/clear/stats/snapshot` for
read-only inspection; all are read-only diagnostic handles. `sim.v2Contexts`
(PBI 356, `?test` only) exposes the pure V2 extended-context `index`, `policy`,
`serviceZoneIds`/`serviceZones()`, `makeProfile()`, `publish(frame)`,
`getContext(actorId)`, `getServiceStopContexts(actorId)`, `stats()` and the
closed `policyKeys`/`unconsumedRKeys` lists over the real map/service zones;
it writes no normal-driving, V1, progression or economy state. `sim.v2Challenges`
(PBI 357, `?test` only) exposes the read-only composed 27-template `catalog`,
`v2Catalog` (15 templates), `templates`, `coveredKeys`/`uncoveredKeys`, the
explicit 56-entry `coverage`/`coverageEntries` report, `validateCoverage()`,
`validateTemplate/validateCatalog/validatePlan/planAttempt/preflight/evaluate`
helpers, `coverageFor(key)` and `stats()`; `sim.profileTransfer` exposes the
PBI 343/355 service/store/barrier diagnostics and cache seeding used by probes.

## Extension points

- **New world object**: add a mesh to a pack + manifest, decode via `Eden`
  (or a domain decoder), build an instanced batch, return `{ group, update }`,
  and call the factory from `main.js` in the right order.
- **New gameplay mode**: extend `race.js` or add a module returning
  `start/stop/update/respawn`; wire it in `main.js` and the HUD option/menu map.
- **New camera**: extend `updateCamera()` / `aerial()`; photo mode is separate.
- **New render feature**: `render/optics.js` owns the post stack; `surface.js`
  owns ground/reflection; `sun.js` owns shadows. Keep the pass order above.
- **New key / menu option**: add to `options` or the `commands` map in
  `main.js`; the pause panel is generated from those definitions.
