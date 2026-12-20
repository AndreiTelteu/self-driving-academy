# ROADMAP.md — Delivery roadmap

Status: source of truth for engineering order and acceptance. It describes a
target sequence, not a dated schedule. No calendar estimate, headcount or
guaranteed duration is implied. `Implemented`, `Partial` and `Planned` refer
to the current repository; proposed files are marked
`proposed: src/...` and do not exist yet.

Product scope is in [PRODUCT.md](PRODUCT.md), mission rules in
[MISSIONS.md](MISSIONS.md), persistence in [PERSISTENCE.md](PERSISTENCE.md),
and current module ownership in [ARCHITECTURE.md](ARCHITECTURE.md) and
[CODE_MAP.md](CODE_MAP.md).

## 1. Implemented baseline

The base is a modular Three.js street-racing scene. It runs with no bundler
and no dependencies, loads `vendor/three.min.js` through `src/core/three.js`,
and boots from `src/main.js`.

| Baseline capability | Status | Real modules | Qualification |
| --- | --- | --- | --- |
| Composition root, frame pipeline, input, cameras, `sim` debug bridge | Implemented | `src/main.js`, `src/core/runtime.js` | Fixed 120 Hz simulation; `window.sim` exists only under `?test` |
| WebGL2 renderer, optional WebGPU post, wet surface, sun, weather, quality | Implemented | `src/render/surface.js`, `optics.js`, `sun.js`, `src/main.js` | Quality presets and weather are base presentation options |
| Procedural city and landmarks | Implemented | `src/world/city.js`, `streets.js`, `arcology.js`, `tidal.js`, `biome.js`, `train.js`, `props.js`, `population.js`, `wyrm.js` | 120 m grid, ±600 m playable area, ±635 m wall |
| Packed geometry decode | Implemented | `src/core/geometry.js`, `packs.js`; `src/world/fleet.js` (pack decoder), `car.js` | 10 packs, 192 meshes; immutable binary packs |
| Player vehicle physics and two cars | Implemented | `src/sim/driver.js`, `src/world/car.js` | `createDriver(0)` Akari R, `createDriver(1)` Kai GT; inputs gas/brake/turn/handbrake |
| Sprint races, four routes, three rivals, drift combo | Implemented | `src/sim/race.js` | Separate arcade race mode (`free→countdown→racing→finish→free`); `R`/`B` recovery snaps to nearest junction lane |
| Demo/race autopilot | Implemented (narrow scope) | `src/sim/autopilot.js` | Pure-pursuit `pursue(model, race, car, wet)`; not the target lane/signal/STOP/taxi policy |
| Instanced fleet traffic presentation | Implemented (PBI 312) | `src/world/traffic.js`, `src/world/actor-traffic.js`, `src/sim/traffic-presentation.js` | 15 instanced batches × 112 cars render the authoritative 24+40 fleet actors (LOD 31/83 m, low presentation 18/48 m, padded cone/221 m culling); `life.traffic` derived compatibility view; legacy ambient lane circuit opt-in fallback only; race rivals separate |
| HUD, atlas, photo studio, audio, effects | Implemented | `src/ui/hud.js`, `atlas.js`, `photo.js`; `src/fx/sound.js`, `effects.js` | HUD, fast-travel atlas, 48 s tour `J`, photo mode `I`; procedural audio |
| Sprint best-lap persistence | Implemented (narrow scope) | `src/sim/race.js` | `localStorage` key `shuto.sprint.v1.<routeIndex>` only |
| Verification and tooling | Implemented | `tools/`; `package.json` scripts | `npm run dev`, `verify`, `docs:map`, `test` (Node), `test:smoke` |
| Validated event bus and fixed-tick scheduler | Implemented in base | `src/sim/events.js`, `src/main.js` | Versioned events with strict envelope/payload validation, bounded logs/registries/queues, 120 Hz periodic/urgent scheduling and 6-tick decision cache |
| Pure fleet registry and fleet health/reset contracts | Implemented in base (pure modules, not wired live) | `src/sim/fleet-registry.js`, `src/sim/fleet-health.js` | Deterministic 24+40 registry, closed health facts/states, idempotent fact journal, claim/ride release coordination over ports and idempotent scenario reset with stats/profile policies |
| Coherent checkpoints and tick autosave | Implemented (PBI 340; live physical resume Partial) | `src/core/checkpoints.js`, `src/core/settings.js`, `src/main.js` | Canonical SHA-256 envelope/snapshot generations, protected-fact bounds, progression-before-checkpoint commits, newest-valid restore `PAUSED_AUTO`/`INCOMPLETE/RELOAD`/job invalidation, 1,800-tick non-blocking autosave with one staged + one committing generation; real IndexedDB capture and reload restore verified by `tests/checkpoints.test.mjs` and `tools/probe-checkpoints.mjs`, while full fleet/taxi actor physical rehydration remains planned |
| Retention quotas and export-gated cleanup | Implemented (PBI 341; pure module, not wired live) | `src/core/retention.js` | Versioned proposal byte-quota table for separate `INTERVENTION_TELEMETRY`/`WORLD_RECORDER` domains (`QUOTA_MISSING`, never unlimited), validated artifact inventory (`INVENTORY_INVALID`/`DOMAIN_UNKNOWN`), export-before-delete `self-driving-academy-retention-export` v1 SHA-256 canonical JSON digests (`EXPORT_REQUIRED`/`EXPORT_MISMATCH`), deterministic `OLDEST_FIRST`/`LARGEST_FIRST`/`WHOLE_DOMAIN` plans with `targetBytes`/`maxEvictions` (`PLAN_UNKNOWN`/`PLAN_STALE`), protected/pinned rows with `PROTECTED_OVERFLOW`+`NOTHING_TO_EVICT` and direct `PROTECTED_EVICTION`, partial-clip `PARTIAL`/`RETENTION_EVICTED` sorted `missingSequences` in results/inventory/next exports and a versioned snapshot read model; verified by `tests/retention.test.mjs`, live repository/UI wiring pending |
| V2 80-key parameter catalog and explicit migration/rollback | Implemented foundation (PBI 355; pure modules, not wired live; PBI 356 adds pure extended-context consumers for 32 R keys) | `src/sim/parameters-v2.js`, `src/core/profile-transfer.js`, `src/sim/autonomy/v2-contexts.js` | `schemaVersion = 2`/`catalogVersion = 2` 10×8/80-key catalog reusing unchanged 24 V1 M definitions + all 56 documented R definitions (`RESERVED`, implemented false, estimable false, learnable false, `evidence: null`, documented defaults only), closed compatibility/value/catalog validation and `NOT_IMPLEMENTED`/`RESERVED` estimation boundary; explicit V1→V2 document migration (`CATALOG_DEFAULTS` default marks `DEFAULT`/`CATALOG_DEFAULT` with `evidence: null`; `RESERVED_UNSET` leaves R keys null/`RESERVED_UNSET`), exact `migratedFrom` V1 rollback with `MIGRATION_NOT_REPRESENTABLE` on edits/version checks, and atomic one-`meta`-row commit over an injected transaction port (`MIGRATION_FAILED` pre-commit zero writes/source untouched/retryable); PBI 356 adds pure V2 extended-context index/shared policy (`src/sim/autonomy/v2-contexts.js` + `v2-policy-keys.js`) consuming 32 covered R keys (pedestrians/hazards/routing/signal-yield-STOP/service stops) with fail-closed caps, closed refusals/explanations, byte-identical V1 baseline delegation and only a `?test` `sim.v2Contexts` diagnostic handle, while leaving the V2 catalog/capability registry/estimation boundary unchanged and the other 24 R keys unconsumed; verified by `tests/v2-catalog.test.mjs`, `tests/v2-contexts.test.mjs` and `tools/probe-v2-contexts.mjs`; V2 runtime/estimators/evidence/live policy wiring remain planned; PBI 357 adds the separate V2 extended challenge foundation (`src/sim/challenges-v2.js`: 15 templates, composed 27-template catalog, explicit 15-covered/41-uncovered R-key report, main director/panel composition and `sim.v2Challenges` handle; `tests/v2-challenges.test.mjs`, `tools/probe-v2-challenges.mjs`), with live observation feeders still planned |
| V2 extended challenges and composed catalog | Implemented foundation (PBI 357; pure module + main director/panel composition; live observation feeders/estimators/learning planned) | `src/sim/challenges-v2.js`, `src/sim/challenges.js`, `src/sim/challenge-director.js`, `src/main.js`, `src/ui/missions-panel.js` | 15 validated `challenge-templates-v1` templates in five V2 families (`pedestrians`, `routing`, `signals`, `hazards`, `service`; three each) built from real V2 R keys/units/ranges/defaults in `src/sim/parameters-v2.js` and the 32 PBI 356 covered context keys; closed five-kind V2 observations, pure deterministic evaluators with threshold/unit/fraction comparisons and closed verdicts/explanations, fail-closed `PARAMETER_KEY:` prerequisites/preflight refusals, wrong-unit/unknown-key/V1-or-uncovered-key/pedestrian-walking-V3-capability/caller-score refusals; `V2_CHALLENGE_CATALOG` (`challenge-catalog-v2`) + `COMPOSED_CHALLENGE_CATALOG` (`challenge-catalog-composed-v1`) 12+15=27 templates preserving V1 templates/reward/record identities byte-for-byte; explicit `V2_CHALLENGE_KEY_COVERAGE` reporting 15 `CHALLENGE_COVERED` R keys and all 41 remaining R keys as `NOT_YET_COVERED`/`NO_V2_CHALLENGE_TEMPLATE` (V2 capability registry/status unchanged, all R keys still `RESERVED`/unimplemented/not estimable/not learnable); composed in `src/main.js` director/checkpoint/savefile and read-only panel (27 unique template rows) using the same lifecycle/records/family-day rewards without negative/debit XP; `sim.v2Challenges` read-only `/?test` handle; live world observation feeders, R estimators/evidence/learning and 3D/HUD feedback remain planned; verified by `tests/v2-challenges.test.mjs`, `tools/probe-v2-challenges.mjs` |
| ACADEMY/CHAOS sessions and isolation | Implemented foundation (PBI 351; pure module, not wired live) | `src/core/sessions.js` | Orthogonal `SessionKind` with identical `AUTO`/`MANUAL`/`LEARNING` capabilities in both kinds, isolation gates (`SESSION_KIND_ISOLATED`/`FOREIGN_SESSION`) blocking Academy XP/daily/campaign/economy writes from Chaos/foreign sessions, `null`-absent session slots with `DUPLICATE_SESSION` refusal and separated XP reports, checksummed decor snapshots bound to `sessionId`/`worldEpoch` (`DECOR_SESSION_MISMATCH`/`CHECKSUM_MISMATCH`), independent Chaos profile copy with zero progression transfer, explicit Chaos->Academy style copy via the PBI 296 learning barrier (`PROMOTION_REFUSED`/`PROGRESS_TRANSFER_REFUSED`), real PBI 340 checkpoint validation per session and a single-active-world checkpoint-committed switcher with `SAVE_FAILED` rollback, job/epoch invalidation and orphan audits; verified by `tests/sessions-chaos.test.mjs` (20 transitions, commit failure, profile isolation), live `main.js`/UI and `.sdasave` wiring pending |
| Complete `.sdasave` savefile format | Implemented (PBI 342; live physical rehydration/UI panel refresh Partial; accessible save/load/profile UI added by PBI 344) | `src/core/savefile.js`, `src/main.js`, `src/ui/persistence-panel.js`, `tests/sdasave.test.mjs`, `tests/persistence-ui.test.mjs`, `tools/probe-savefile.mjs`, `tools/probe-persistence-ui.mjs` | Canonical `SDA-CJSON-1`/strict parser, SHA-256 checksum descriptor, separate `sessions.ACADEMY`/`CHAOS` archives (XP sum of balances never merged), checksum-bound decor slots, <=4 base64 replays <=4 MiB decoded, canonical sizes + published budget table (cap 12,285,272 B, record/body limits), exact read order/closed codes, four-step read-only export (`claimsBrowserWrite: false`, cancel/fraction), zero-write preview summary/`previewId`/replacement, staged atomic import (writer + exact preview + confirmation, fresh world prepare, one transaction replacing documented stores, in-transaction re-read digest verification, post-commit publish, `xpDelta 0`/same daily count+economic revision on repeat), `PAUSED_AUTO`/`INCOMPLETE`/`RELOAD`/job-relaunch launch plan with zero reward/offline credit; browser composition over real repository/checkpoint adapters with same-tick hot publish and reload scheduling; PBI 344 adds accessible Save/Load/Export profile/Import profile dialogs over the real savefile/profile-transfer services; existing UI panel service refs and full live physical rehydration remain pending |
| Separate recovery, fresh-city reset and style restore | Implemented foundation (PBI 352; pure module, not wired live) | `src/core/session-operations.js` | Pure separate operation composition over injected real domain/checkpoint/barrier ports: validated zero-collider safe-point recovery (`NO_SAFE_POINT`, one controlled vehicle, zero ticks to mobility, Academy passenger ride terminal `FAILED`/`RECOVERED_WITH_PASSENGER` once with zero net revenue and one service/review application, idempotent second `R`, `XP_WITHDRAWN`/`PROGRESS_MUTATED` guards, passenger-less feasible ride preserved, Challenge decides Chaos ride), fresh-city keep-style reset (prepare/stage, durable `SCENARIO_RESET` checkpoint committed through the real PBI 340 checkpoint service before world activation, once-only `SCENARIO_RESET` segment/ride/challenge closure with zero invented revenue/mission completion/reward grant, `WORLD_RESET` job invalidation and late-result validation, `worldEpoch`/`learningEpoch`/`economyEpoch` increments, paused/`AUTO` launch, preserved profile/XP/daily/rewards/missions/preferences and new explicit-reset economy series keeping prior history, replay discontinuity, failed prepare/commit rollback, idempotent repeat) and barrier-only style restore (real PBI 296 `createProfileBarrier`: `PENDING`/`TICK_NOT_REACHED`, `COMMITTED`, `ALREADY_ACTIVE` no second barrier, failure writes nothing, old-generation `checkGeneration` late results refused, world/decor/progress untouched), with structural side-effect counters; verified by `tests/recovery-reset.test.mjs`, live `main.js`/UI reset dialog and durable profile activation pointer wiring pending |
| Destructible decor, play zones and obstacle events | Implemented foundation (PBI 353 pure runtime + PBI 354 feedback/render/HUD/sealed replay; live automatic collision triggers, decor-body meshes and savefile replay-slot UI pending) | `src/sim/destructible.js`, `src/sim/destruction-feedback.js`, `src/world/destruction-fx.js`, `src/ui/destruction-hud.js`, `src/fx/sound.js`, `src/main.js`, `tests/destructible.test.mjs`, `tests/destruction-feedback.test.mjs`, `tools/probe-destructible.mjs`, `tools/probe-destruction-feedback.mjs` | PBI 353: layout-derived `SKID_PARKING`/`RAMP`/`DEMOLITION_ALLEY` zones with 35 objects/six archetypes/every-fourth chain packs, 3 intro points/2 routes/edge policies and closed missing-layout refusals; `INTACT -> MOVED -> BROKEN` per-generation terminal FSM with accumulated provisional mass×vMove/mass×vBreak impulses, identical mode/source-independent path, `min(impulse, mass×12)/vehicleMass` reaction; moved objects as real obstacles in fixed 96-obstacle registry (90 structural/building + 6 live colliders) exposed via camera-independent `queryObstacles`/`obstacleFrame`, structural building/road/intersection/STOP-line/signal-head refusals; real event-bus `DESTRUCTIBLE_BROKEN` stable identity once per object/generation with real vehicle/chain instigator and no fabricated AI player credit; chain radius 2.6 m/<=8 neighbours/depth<=3/24 reactions per incident; caps 96 objects, 192 fragments, 256 retained identities, 4,096 replay events, 4 impact voices, 14 total voices, 8 audio buffers; cosmetic 120-tick fragments (3 vs LOW 1, drop counter, no gameplay facts); pure material playback-rate/AWAITING_GESTURE/SHOCK_RING visual-effect feedback descriptors; checksummed PBI 351 decor snapshot/restore new generation, PBI 340 `decor` checkpoint slot and PBI 352 world/session reset adapters with same-tick idempotency and zero XP/score/ledger/profile writes; sealed replay read path preserving `DESTRUCTIBLE_BROKEN`/`WORLD_RESET` order with zero artifacts; verified by `tests/destructible.test.mjs` and `tools/probe-destructible.mjs`. PBI 354 adds `src/sim/destruction-feedback.js` (pure material feedback/voice/fragment/HUD plan controller and read-only sealed replay projector: six material rates, intensity/light < 0.85, `AWAITING_GESTURE` + `SHOCK_RING` + visual-effect text before gesture, 4 impact/14 total/8 buffer caps after real gesture, duplicate suppression, 192-slot/120-tick cosmetic fragments LOW 1 vs HIGH 3 only, replay of only `DESTRUCTIBLE_BROKEN`/`WORLD_RESET` in order with `WORLD_RESET` reset, absent-event no reaction, no live mutation and zero simulation/physics/policy/award/learning artifacts), `src/world/destruction-fx.js` (two preallocated hidden-until-event instanced pools, no per-frame mesh allocation), `src/ui/destruction-hud.js` (accessible hidden-until-event `role="status"` strip, zero listeners, no XP-loss/penalty copy) and `src/fx/sound.js` (procedural per-material buffers/4-voice playback on the existing single AudioContext), composed in `src/main.js` with `sim.destructionFeedback`/`sim.destructionReplay` under `/?test` (`tests/destruction-feedback.test.mjs`, `tools/probe-destruction-feedback.mjs`); automatic live collision producers, decor-body meshes and savefile replay-slot UI remain planned |

| V1 release verification | Verified (PBI 358 report; V1 candidate state) | `tools/probe-release-v1.mjs`, [RELEASE_V1.md](RELEASE_V1.md) | Real integrated verification on 2026-12-20: 67/67 V1 PBI (288–354) physically in `PBI/Done` with 67 valid evidence files (all 69 Done tasks 288–356 evidenced, zero gaps); `npm run verify`, `npm test` (1,128/1,128 pass), `npm run test:smoke`, all 19 existing `tools/probe-*.mjs` probes and the new release probe pass; real headless Chrome budgets recorded (WebGPU/WebGL2 via ANGLE AMD Radeon, 1264×569 viewport, 53 avg fps free-drive sample, 482 draw calls / 2,399,519 triangles, 128,632 B `.sdasave` vs 12,285,272 B cap, 105,775 B checkpoint row vs 1 MiB, 10 packs/192 meshes/13,861,885 B manifest). This row adds no product-code claims: the documented Partial limitations (live physical world resume, import UI refresh/reload, handle-driven destruction without automatic collision producers, live economy/company/mission/learning producers, pure-only retention/session modules) remain explicitly listed in the report |
| V2 release verification | Verified (PBI 359 report; V2 candidate state) | `tools/probe-release-v2.mjs`, [RELEASE_V2.md](RELEASE_V2.md) | Real integrated verification on 2026-12-20: board/evidence 67/67 V1 (288–354), 3/3 V2 (355–357) and dependency 358 physically Done with valid evidence; all **71/71** Done tasks (288–358) evidenced, gaps 0; probe audit allows/reports evidence files for `In Progress` tasks separately for clean `finish` execution. `npm run verify` clean (129 modules), stable `npm run docs:map` (129 modules, unchanged blob), `npm test` **1138/1138** pass, `npm run test:smoke` pass, **22/22** browser probes sequentially pass (including new `probe-release-v2` and `probe-release-v1`) with zero console errors (2 known shader warnings). V2 checks: 80-key catalog (24 M + 56 R reserved/unimplemented/not estimable/learnable with `evidence: null`), live V1 export + real 3-version fixture migration preserving values/units/provenance (`CATALOG_DEFAULTS` 56 `DEFAULT`/`CATALOG_DEFAULT` keys or `RESERVED_UNSET`; exact rollback; `MIGRATION_NOT_REPRESENTABLE` edit refusal; atomic beforeCommit zero-write/retry), 32 consumed/24 unconsumed R context keys with fail-closed caps/floors, V1 signal/stop/yield byte-identical baseline and no V2 module dependency, 120 consecutive deterministic fixed-120 Hz context ticks matching an independent fresh module run, 27 composed templates (12 V1 + 15 V2) preserving V1 IDs/reward/record keys with explicit 15-covered/41-uncovered R-key coverage (15 of 32 context keys covered, 17 not), real F4 V2 offer/accept/complete/reward/record flow (+100 XP once, zero debit/loss, 1 record, no duplicates), V1 compatibility (V1 core digest unchanged across pure V2 ops; 64/64 fleet actors selectable, `blockedTaxis = 0`; free-drive/race/economy/company/savefile/checkpoint/destruction flows intact; `.sdasave` 133,897 B vs 12,285,272 B cap; checkpoint row 108,369 B vs 1 MiB). Real headless Chrome V2 timings/caps/memory/storage recorded. No product code changed; remaining Partial/planned boundaries (R estimators/evidence/learning, live V2 runtime policy/profile/learning consumption, live challenge observation feeders, 15/56 R-key challenge coverage, V3 walking deferred, inherited V1 Partial limits) are listed in `RELEASE_V2.md` §7 |

### Baseline invariants that no phase may break

1. `src/main.js` remains the only composition root; modules export factories
   and never construct on import.
2. Cross-domain mutable state lives only in `src/core/runtime.js`; no
   reintroduced `window.*` globals except the documented `?test` bridge.
3. Three.js is imported only through `src/core/three.js`; no second copy and
   no new build step or bundler.
4. World construction order remains renderer/optics → surface → city →
   arcology → tidal → biome → streets → train → props → population → wyrm →
   traffic → race, with proposed systems appended after their dependencies.
5. Physics runs at fixed 120 Hz and renders by interpolation. New tick
   constants are expressed at 120 Hz; real-time values are explicitly seconds
   or milliseconds.
6. Asset packs are immutable; meshes are referenced by manifest name through
   `Eden`/`getPack`. No manual `.bin` edits.
7. Rendering, camera visibility and HUD text never decide gameplay facts.
8. Deterministic logic has no wall clock, DOM, renderer or `Math.random`
   dependency.

## 2. Capability status

| Capability | Status | Current baseline / gap |
| --- | --- | --- |
| Driving physics and cameras | Implemented | Two player cars, race rivals, chase/low chase/bonnet/cockpit/wide/driver camera options |
| Sprint race mode | Implemented | Four routes, best laps; kept as an arcade mode, not used as the target mission/taxi loop |
| Target behaviour policy | Partial | Pure autonomy foundations exist (`src/sim/autonomy/`: semantic map, lane graph, route planner, road context, behavior FSM, blocked recovery, cruise targets, following policy, longitudinal controller, lateral controller and lane-change policy (PBI 304), signal controller/context publication, signal policy, stop rules producer, stop policy and opportunity sampling (PBI 305), explicit map-derived priority sidecar and observation evaluator, yield accept/refuse policy, all-way queue and deadlock/stagnation recovery reporting (PBI 306), immutable `055-decision-explanation-v1` builder/bounded per-actor cache and deterministic `056-auto-scenarios-v1` positive/negative/mutation scenario suite (PBI 307), and pure live traffic rules adapter wiring the signal controller, stop producer, priority/yield, lane change, blocked recovery, player violations and bounded deadlock/cost reporting (PBI 311, `src/sim/autonomy/live-rules.js`)); PBI 321 composes taxi-autopilot live rules/derived default priority per active taxi via `src/sim/taxi-service.js`; PBI 356 adds the pure V2 extended-context index/shared policy (`src/sim/autonomy/v2-contexts.js`, 32 covered R keys, closed refusals/explanations, byte-identical V1 baseline; only `?test` `sim.v2Contexts` handle); full live `src/main.js` rules composition for all fleet actors, civil migration and remaining pickup/dropoff UI remain planned |
| Fleet registry and shared style | Partial | Pure fleet registry in `src/sim/fleet-registry.js` (PBI 308): validated 24+40 defaults, 20–30/20–40 bounds, cap 70, stable semantic IDs, seeded `sedan`/`compact` classes, frozen per-vehicle state and applied profile reference; pure common-tick activation controller, continuity guard/memo and learning-epoch barrier in `src/sim/profiles.js` (PBI 296, injected registry port); PBI 310 live 24+40 actors composed on the fixed tick and PBI 312 actor→15×112 instanced rendering adapter with derived near-camera `life.traffic` compatibility view (ambient lane fallback opt-in only). PBI 321 wires live fleet-taxi service poses/state, selected-taxi host takeover/return and ride/health settlement through `src/sim/taxi-service.js`; PBI 347 adds the accessible fleet/rides panel (`src/ui/fleet-panel.js`), read-only mode/ride/ETA/passenger/service HUD projection (`src/ui/taxi-hud.js` + `src/ui/hud.js`) and fleet/passenger minimap/atlas markers with active-ride fast-travel lock (`src/ui/atlas.js`; `tests/fleet-ui.test.mjs`, `tools/probe-fleet-ui.mjs`); full live rules composition for all actors, learned-profile consumption, civilian takeover host physics and durable fleet persistence remain planned |
| Control authority and driving modes | Partial | Pure `src/sim/modes.js` (PBI 290) with six `AUTO`/`MANUAL`/`LEARNING` transitions, single `PLAYER` seat, same-tick segment open/close records, remappable abstract actions and host input gates; composed in `src/main.js` with persisted settings/remaps (`src/core/settings.js`, PBI 345) resolving remapped host keys (`E`/`U`/`Z` defaults) into mode intents; the learning-epoch barrier exists in `src/sim/profiles.js` and the PBI 346 host composition (`src/ui/learning-panel.js`, in-memory store/loop/barrier for the UI flow). PBI 321 wires live fleet-taxi takeover/manual physics/return, recovery and MANUAL/LEARNING telemetry segment intake through `src/sim/taxi-service.js` and `src/main.js`; PBI 347 adds the authoritative HUD mode/control/ride/ETA strip (`src/ui/taxi-hud.js` + `src/ui/hud.js`, 10 Hz cached reads) and accessible fleet/rides panel (`src/ui/fleet-panel.js`; host `N` hotkey only when no mode action is bound to `N`, `K` stays KPIs). Full live learning-profile consumption and civilian takeover host physics remain planned |
| Telemetry, opportunities, segments | Partial | Pure telemetry foundation in `src/sim/telemetry.js` and `src/sim/segments.js` (PBI 291: bounded 20 Hz tick recorder with explicit drop policies and snapshot/restore, frozen segment headers/lifecycle/`OPEN`/`CLOSED`/`INCOMPLETE`/dedup, artifact filter with usable prefixes/degrees, vehicle-class normalization with `CAPABILITY_LIMITED` lower bounds); pure bounded opportunity registry, cumulative denominators, monotone eligibility/reaction windows, conservative observability checks and frozen unavailable-vs-zero read model in `src/sim/opportunities.js` (PBI 292); pure independent service/behavior/comfort metric meters, bounded fixed-tick windows, shared comfort derivation and additive KPI/mission adapters in `src/sim/metrics.js` (PBI 299); PBI 339 adds the pure segment compactor/storage service in `src/core/segment-storage.js` (incremental 6-tick compaction, 4 KiB chunks, manifest/chunk/seal FNV-1a 64 digest, bounded FIFO write queue and protected profile aggregate-evidence rows); PBI 321 wires live 20 Hz MANUAL/LEARNING taxi segment sampling through `src/sim/taxi-service.js`, while full metric producers/consumers, pipeline compaction/storage wiring and persistence remain planned |
| Learning pipeline and profiles | Partial | Versioned V1 parameter registry/schema in `src/sim/parameters.js` (PBI 293), pure bounded evidence ledger, sufficiency thresholds, effective episode count and confidence/contradiction layer in `src/sim/evidence.js` (PBI 294), pure deterministic V1 per-key estimators for all 24 M keys with catalog candidate-validation helpers in `src/sim/estimators.js` (PBI 295), pure immutable profile store/history, blend/composition, atomic profile-delta validation, common-tick activation controller/continuity, opportunity decision memo and learning-epoch barrier in `src/sim/profiles.js` (PBI 296, `tests/profiles.test.mjs`), pure `MANUAL_TUNING` slider drafts bound to `baseVersionId`, atomic no-evidence version creation, cancel/zero-difference/stale-base refusals and epoch invalidation through the shared barrier in `src/sim/manual-tuning.js` (PBI 298, `tests/manual-tuning.test.mjs`; no XP/missions/evidence), durable profile version/activation persistence over the repository `profiles`/`profileActivations` stores in `src/core/profile-store.js` (PBI 338, `tests/profile-persistence.test.mjs`), pure bounded serial job queue/worker, epoch-ledger recomposition, materialized closed-segment live adapters, activation publication coordination, persistent explanations and bounded notification feed (real-activation-only PUBLISHED, `candidate validat, nu publicat` RESULT) in `src/sim/learning.js` (PBI 297, `tests/learning.test.mjs`), and the accessible learning/profile UI in `src/ui/learning-panel.js` (PBI 346, `tests/learning-ui.test.mjs`, `tools/probe-learning-ui.mjs`: real explanation/profile-history/key-row read models, restore/new/style-reset confirmation with refusal codes, confirmed `MANUAL_TUNING` sliders, truthful transient notifications, open-only 10 Hz refresh and zero global listeners) composed in `src/main.js` over an in-memory store/activation-router/barrier-host/live-loop/manual-controller on the two hero vehicles (`F2` command/pause row); PBI 321 supplies live fleet-taxi MANUAL/LEARNING segment and 20 Hz telemetry-writer intake; PBI 343 adds the pure profile export/import + explicit activation contract in `src/core/profile-transfer.js` (`tests/profile-transfer.test.mjs`, §8.1-8.3, not wired live; V2 runtime catalog planned); live fleet-actor profile wiring, live export/import UI and live persistence composition remain planned |
| Taxi dispatch, rides, ETA, passenger, health | Partial | Pure fleet health in `src/sim/fleet-health.js` (PBI 309): closed states/facts, idempotent journal, claim/ride release coordination and scenario reset over injected ports; pure service zones, lane anchors, pairwise/circulation routes and closed no-access reports in `src/sim/service-zones.js` (PBI 313) over the pure lane graph/planner (PBI 300); pure ride request schedule, pre-allocation validation and bounded FIFO queue in `src/sim/ride-demand.js` (PBI 314); pure taxi dispatcher with real planner pickup/trip costs, availability/player-driven filtering, stable ID tie-break, idempotent claims/releases, closed reasons, bounded journals and per-step budgets in `src/sim/dispatcher.js` (PBI 315, over the fleet-health ports and demand queue); pure ride lifecycle FSM in `src/sim/ride-fsm.js` (PBI 316): closed `TO_PICKUP`/`PICKUP`/`TO_DROPOFF`/`DROPOFF`/`COMPLETED` plus `FAILED`/`CANCELLED` states and closed reasons, stable ride/transition identities, eventId replay/conflict idempotency, monotonic ticks, exact dispatcher claim release, verified active-only snapshot/restore, bounded active/retained/event/ID limits, reset/dispose and fleet-health lifecycle port compatibility; pure physical pickup/dropoff gates in `src/sim/pickup-dropoff.js` (PBI 317): boundary-inclusive XZ zone membership, neighbor/wrong-kind refusal, inclusive 0.3 m/s speed threshold, 360-interval 120 Hz stationary dwell proof with displacement tolerance and reset on leave/speed/movement/gap/stale tick, closed reasons/check order, one-shot events with stable IDs, exact claim release at dropoff, retained duplicate replay, reset/dispose and bounded limits; pure ETA interval and forward-only certified route progress in `src/sim/eta-progress.js` (PBI 318): planned lane-time distribution from stored `costSeconds` with distance-only junction gaps, `FREE_FLOW`/`CONGESTED` service factors and explicit `BLOCKED`, interval ETA independent of instantaneous speed, exact lane-graph projection with 4 m tolerance/forward window/direction guard and ambiguous/earlier-segment refusal, monotonic certified progress, closed `ROUTE_MISSING`/`ROUTE_STALE`/`ROUTE_INVALID`/`POSITION_INVALID`/`OFF_ROUTE`/`SERVICE_BLOCKED`/`STALE_TICK`/`WRONG_RIDE`/`FOREIGN_VEHICLE`/`RIDE_TERMINAL` reasons, planner-signature freshness and stage-load replan check, `ARRIVED` 0 s handling without inventing a route, bounded active/last estimates, `referenceDuration` read model, reset/dispose; pure module not yet wired live; pure autonomous taxi route follower/anchor stop-dwell controller in `src/sim/autonomy/taxi-autopilot.js` (PBI 320): real assigned route/lane/TURN geometry following, 2.4 m/s? anchor approach with 0.01 m stop tolerance, real gate dwell, dropoff route from current lane, live-rules signals/STOP/priority/yield, explicit blocked-route planner reroute/recovery reporting without teleport, ambient resume on terminal, deterministic 120 Hz stepping and bounded frozen read model (browser probe `tools/probe-taxi-autopilot.mjs`); pure passenger phase/occupancy/visibility read model, stable P/S/D marker descriptors, duplicate-passenger guard and pooled marker controller in `src/sim/passengers.js` plus pooled Three.js marker sprites/indicator in `src/world/taxi-markers.js` (PBI 319, `tests/passenger.test.mjs`, `tools/probe-passenger.mjs`) minimally wired in `src/main.js` with `?test` handles, Home reset and HUD phase/occupancy strip. PBI 321 composes these contracts live in `src/sim/taxi-service.js` on the fixed 120 Hz loop in `src/main.js`: real demand, 10 Hz dispatch, ride FSM, physical gates, ETA/progress, live fleet actors/health, taxi autopilot, passenger/marker read-model sync, tariff/ledger terminal settlement, MANUAL/LEARNING telemetry segments, selected-taxi host takeover/manual driving/return, recovery (`RECOVERED_WITH_PASSENGER` once, zero revenue) and idempotent scenario reset (`SCENARIO_RESET`, no invented revenue), with `tests/live-rides.test.mjs` and `tools/probe-live-rides.mjs`. PBI 347 adds the accessible fleet/rides dialog (`src/ui/fleet-panel.js`), read-only mode/ride/ETA/passenger/service HUD strip and marker layer (`src/ui/taxi-hud.js`, `src/ui/hud.js`, `src/ui/atlas.js`; `tests/fleet-ui.test.mjs`, `tools/probe-fleet-ui.mjs`); full economy/KPI/review composition and live company/persistence wiring remain planned |
| Economy, reviews, KPI, company | Partial | Pure deterministic economic clock/calendar/epoch foundation in `src/sim/economy-clock.js` (PBI 322, `tests/economy-clock.test.mjs`): 1,200 s / 144,000-tick day and 30-day / 4,320,000-tick month at fixed 120 Hz, closed day/month rollover events, host pause/focus/visibility/offline/panel suspension gates with no offline or reload credit, history-preserving reporting epochs, separate explicit full reset, config-change reporting series and verified bounded snapshot/restore; pure module not yet wired live. PBI 323 adds pure versioned tariff schedules and frozen quotes in `src/sim/economy-tariff.js` and the idempotent commercial settlement ledger in `src/sim/economy-ledger.js` (`tests/tariffs.test.mjs`): integer SDA minor units, closed BigInt per-term rounding, planned-route distance from real lane IDs, frozen quote at accept, civilian rejection before quote, COMPLETED collection once, FAILED/passenger-less CANCELLED zero net revenue with explicit signed full-refund adjustments, passenger CANCELLED versioned service fee, `SCENARIO_RESET` skip, duplicate no-write, bounded FIFO registries (4096 settlements/adjustments, 8192 idempotency keys), incremental totals (`historyScans: 0`), explicit `applyAdjustment`, and verified snapshot/restore; composed live for taxi ride settlement since PBI 321. PBI 324 adds the pure simulated review store in `src/sim/reviews.js` (`tests/reviews.test.mjs`): versioned `reviews-v1` integer 0–5 rating from real delay, shared comfort snapshot (exclusions preserved, never re-derived), explicit incidents/blocked facts and closed outcomes with separate inspectable dimensions, deterministic FNV-1a preference seed from `(rideId, customerId)`, closed `review-reasons-v1` enum including resolved `BLOCKED_ROUTE`, one review per evaluable ride keyed `ride-review:<rideId>`, civilian/scenario-reset/no-passenger refusals, duplicate no-write, explicit acknowledged `reissueReview` with preserved history and delta-only aggregate/histogram updates, cumulative `ratingSum / reviewCount` aggregate with `UNAVAILABLE`/`NO_REVIEWS`, bounded 4096-review/8192-key FIFO registries, verified snapshot/restore, low-level reset and structural zero XP/profile/demand side effects. PBI 325 adds the pure incremental KPI foundation in `src/sim/kpi.js` (`tests/kpi.test.mjs`): economy-clock day/month buckets keyed by terminal/adjustment tick with exact revenue, completed/failed/cancelled rides, service route/evidence dimensions, review count/rating sum/histogram and `ratingSum / reviewCount` means, explicit `NO_DATA`/`NO_REVIEWS` vs real-zero/fixed-cost-negative-profit months, idempotent settlement/adjustment/cost/review/ride IDs, delta-only historical reissue updates, certified vs `NOT_CERTIFIED` exposure, bounded profile markers/control intervals, monthly projection with 10-ride/300-s thresholds and `INSUFFICIENT_DATA`/`FEW_RIDES`/`SHORT_EXPOSURE`/`NO_MONTH`, `PARTIAL` current months, 512-day/24-month FIFO capacity with eviction/deletion/`REFUSE` overflows, cumulative totals with structural `historyScans: 0`, and verified snapshot/restore. PBI 326 adds the pure separate company ledger foundation in `src/sim/company-finance.js` (`tests/company-finance.test.mjs`): read-only copied revenue from accepted settlement facts, immutable per-ride `ENERGY`/`MAINTENANCE`/`INCIDENT`/`SERVICE` cost entries keyed idempotently by `rideId` with versioned `costs-sda-v1` schedule and per-line `costModelVersion` history, signed explicit refunds/corrections and automatic `SERVICE_NOT_DELIVERED` cancellation adjustment linked to the original entry, idempotent monthly `INSURANCE`/`SALARIES`/`LICENSES` fixed costs, real `AVAILABLE` negative-profit zero-ride months vs missing `NO_DATA` months, incremental totals (`netCost = grossCost + adjustments`, `profit = revenue − netCost`), cash floor with separate `uncoveredLossMinorUnits`, separate versioned company investments that never reduce operating profit and count only in `investmentWrites`, structural zero `historyScans`/`xpWrites`/`economyWrites` and XP/profile/level path, bounded FIFO month/entry/adjustment/investment/idempotency capacity and verified tamper-rejecting snapshot/restore; PBI 349 composes a minimal real in-memory finance/evolution instance over the live fleet actors in `src/main.js` for the accessible Company panel, while live ride-cost ingestion, fixed-cost scheduling and persistence remain planned. PBI 348 adds the accessible live economy HUD (`src/ui/economy-hud.js`), KPI history dialog (`src/ui/kpi-panel.js`) and City dashboard/consequence feedback (`src/ui/city-panel.js`) composed in `src/main.js` over the real in-memory economy clock/tariff/ledger/review/KPI read models with native `KPIs`/`City` triggers and host-owned `K` hotkey (`tests/kpi-ui.test.mjs`, `tools/probe-kpi-city-ui.mjs`); PBI 321 freezes live ride tariff quotes and settles terminal rides through `src/sim/taxi-service.js` (COMPLETED once, FAILED full refund net zero, scenario reset skipped); PBI 327 adds the pure company evolution foundation in `src/sim/company-evolution.js` (`tests/company-evolution.test.mjs`): versioned `company-levels-v1` thresholds (0/5k/15k/35k/70k/120k SDA) computed only from monotonic `min(investmentMinorUnits, profitHighWaterMinorUnits)` (profit alone never raises level; losses never lower it; no XP/profile path), six one-time `company-vehicle-offers-v1` offers with real `sedan`/`compact` classes, five `company-cost-upgrades-v1` upgrades with declared 5,000–10,000 bp resolved to a 50% (5,000 bp) actual cap, pending next-month versioned `CompanyCostModifierEntry` derived schedules over company finance affecting new cost lines only without rewriting historical entries/months, closed atomic refusal vocabulary (`INSUFFICIENT_CASH`/`LEVEL_REQUIRED`/`ALREADY_OWNED`/`FLEET_UNAVAILABLE`/`FLEET_CAPACITY`/`FLEET_REFUSED`/`LEDGER_REJECTED`/`INVALID_OFFER`/`INVALID_INPUT`), same-registry purchase with preserved slot and real actor/lane-route composition adapters (`createFleetRegistryEvolutionPort`/`createFleetActorsEvolutionPort`/`createCompanyEvolutionComposition`, 30-taxi capacity), bounded investment journal/modifier registry, verified snapshot/restore checking finance cash/level/slot/actor route and tamper rejection, and structural zero `historyScans`/`xpWrites`/`profileWrites`/`economyWrites`/`revenueLedgerWrites` side effects; live composition into `src/main.js`/UI arrived in PBI 349 through a minimal real in-memory company finance/evolution composition over the live fleet actors plus the accessible Company panel (`src/ui/company-panel.js`), while durable persistence, live ride-cost ingestion/fixed-cost scheduling and full live economy/KPI/review producers remain planned |
| Campaign, tutorial, daily, XP, challenges | Partial | Pure mission tracker foundation in `src/sim/missions.js` (PBI 328, `tests/missions.test.mjs`): versioned closed definitions, `ACTIVE`/`COMPLETED`/`FAILED` FSM, eight objective types from validated events/ticks, authoritative tick windows, incident budget, replay/attempt identities, bounded event/reward registries and verified snapshot/restore; pure progression foundation in `src/sim/progress.js` (PBI 329, `tests/progress.test.mjs`): idempotent exact micro-XP ledger with fractional active-time carry and no debit path, versioned levels, pause/focus/background/AFK/offline/Chaos/replay exclusions, mission reward settlement (`mission-rewards-v1`), additive unlocks/base access, bounded registries and verified snapshot/restore; pure V1 challenge catalog/evaluators foundation in `src/sim/challenges.js` (PBI 334, `tests/challenge-catalog.test.mjs`): 12 templates in 6 families, closed objective vocabulary, fail-closed template/catalog/plan/observation validation, deterministic seeded planning, pure evaluators, named preflight refusals and the `challenge-daily-bridge-v1` constant; pure challenge director foundation in `src/sim/challenge-director.js` (PBI 335, `tests/challenge-director.test.mjs`): closed OFFERED/ACCEPTED/ACTIVE/COMPLETED/FAILED/CANCELLED/DECLINED/EXPIRED lifecycle, 120 Hz preflight/offer-window/cooldown/8-attempt scheduling, anti-repetition with bounded history, read-only offers and free-taxi acceptance with real `rideRequestId`, personal records with lexicographic rank vectors, family/day rewards integrated with PBI 329 without negative XP, daily-calendar rollback/timezone handling, fast retry, closed reactions, `challenge-panel-v1` read hooks and verified digest-protected snapshot/restore; pure daily mission foundation in `src/sim/daily.js` (PBI 333, `tests/daily.test.mjs`): explicit IANA timezone/day descriptors with 23/24/25-hour DST windows, deterministic `(playerId, dailyDate, versions)` three-mission generation with a MANUAL-without-learning guarantee and realizable fallbacks, capability snapshot/drift, live progress/mode/window/incident evaluation, day-boundary expiry with no offline/backlog XP, rollback/forward-jump rules, idempotent daily rewards and verified bounded snapshot/restore. Pure specialised evaluators for comfort (`comfort-objective-v1`), following-style comparison (`follow-objective-v1`) and STOP/signals (`signals-objective-v1`) in `src/sim/missions/` (PBI 330, `tests/mission-evaluators-1.test.mjs`), and for city-copies-you (`city-objective-v1`), changing-a-habit (`habit-objective-v1`) and fleet challenge (`fleet-objective-v1`) in `src/sim/missions/` (PBI 331, `tests/mission-evaluators-2.test.mjs`). PBI 350 adds the accessible read-only missions dialog (`src/ui/missions-panel.js`, `tests/missions-ui.test.mjs`, `tools/probe-missions-ui.mjs`, `F4`) composing campaign/tutorial/daily/progress/challenge projections over real in-memory domain instances in `src/main.js`; live world-event and durable persistence wiring remain planned |
| Durable persistence and transfer | Partial | Local IndexedDB repository foundation `src/core/persistence.js` (PBI 337), repository-persisted versioned settings/`ControlPreferences` with monotonic versions, validated checkpoint snapshot restore and accessible Settings dialog (`src/core/settings.js`, `src/ui/settings-panel.js`, PBI 345), `src/core/segment-storage.js` (PBI 339: segment manifest/chunk/seal writes with FNV-1a 64 digest verification, bounded FIFO write queue, incremental compactor and protected aggregate evidence rows), durable immutable profile version/activation persistence in `src/core/profile-store.js` (PBI 338: atomic version+activation transaction, checksum/chain verification, gap reporting, crash injection, non-destructive import/explicit replace, fail-closed restore; wired via PBI 344 persistence UI over durable rows), and coherent checkpoint/tick-autosave persistence in `src/core/checkpoints.js` (PBI 340, `tests/checkpoints.test.mjs`, `tools/probe-checkpoints.mjs`): frozen canonical envelope/snapshot records with SHA-256 envelope+slot digests, protected-facts registry, progression-row-first commits, newest-valid-generation selection with exact skip reasons, `PAUSED_AUTO` restore with `INCOMPLETE/RELOAD` segments, job relaunch/invalidation classification, zero reward/offline credit, 1,800-tick non-blocking autosave with one staged + one committing generation, `close`/`retryClose`; composed over the shared real IndexedDB repository in `src/main.js` with `sim.checkpoints`/`sim.persistence` under `?test`. PBI 341 adds pure retention quotas/inventory/export-before-delete/partial-clip cleanup in `src/core/retention.js` (`tests/retention.test.mjs`: separate byte-quota domains, validated inventories, canonical SHA-256 export and plan digests, deterministic criteria, protected/pinned `PROTECTED_OVERFLOW` and partial-clip `PARTIAL`/`RETENTION_EVICTED` declarations; not yet wired live). PBI 343 adds the pure driving-profile export/import/activation contract in `src/core/profile-transfer.js` (`tests/profile-transfer.test.mjs`: `self-driving-academy-profile-export` schema v1 builder/strict 1 MiB/depth-24 reader with canonical SHA-256 seals, recomputed aggregate counts/indicators/per-key evidence, reserved-key/catalog/unit/range/checksum/history validation, closed transfer codes, reference-only telemetry by default with explicit raw <=512 pure-builder opt-in and repository path rejecting raw telemetry, atomic validated import through the profile-store `profiles` transaction with no activation and zero progress/settings/economy access, separate explicit learning-epoch-barrier activation persisting active version+epoch only after barrier commit with `PROFILE_CHANGE` close/old-job invalidation/common fleet activation/no teleport/`TICK_NOT_REACHED` PENDING/`ALREADY_ACTIVE` no second barrier, and V1->V2 migration/rollback helpers with `MIGRATION_NOT_REPRESENTABLE`; wired live/UI by PBI 344 over durable profile rows plus a real barrier host over the live fleet activation/segment/physical/jobs ports, with live learning-panel barrier separation until reload/foreign profile host-pinned barrier limits; V2 runtime planned). PBI 344 adds the accessible persistence UI in `src/ui/persistence-panel.js` (`tests/persistence-ui.test.mjs`, `tools/probe-persistence-ui.mjs`): native Pit Lane pause rows for Save game to file / Load game from file / Export profile / Import profile (no duplicate trigger bar/hotkey), durable autosave truth (`SAVED` only after confirmed commit with zero unsaved ticks), savefile four-step export progress/cancel with `claimsBrowserWrite: false` wording, preview summary with exact `previewId`/explicit replacement confirmation/stale refusal, real closed-code errors and atomic outcome, profile aggregate/reference-only export and import without auto-activation or progress/settings/economy writes, separate explicit barrier-backed activation PENDING/COMMITTED/refusal reporting, focus trap/Escape/restore, closed zero reads and zero global listeners. PBI 342 adds the complete `.sdasave` savefile contract in `src/core/savefile.js` (`tests/sdasave.test.mjs`, `tools/probe-savefile.mjs`: `SDA-CJSON-1` canonical JSON/strict parser, SHA-256 envelope/checksum descriptor, separate `sessions.ACADEMY`/`CHAOS` archives and checksum-bound decor, optional replays <=4/<=4 MiB, canonical sizes and published budget table cap 12,285,272 bytes, exact read order/closed rejection codes, coherent four-step read-only export with cancel and `claimsBrowserWrite: false`, zero-write preview summary/replacement/`previewId`, staged atomic import with writer/preview/confirmation gates, fresh-domain prepare, one replacing transaction with in-transaction row/digest re-reads, post-commit publish, `xpDelta 0`/unchanged daily reward count/same economic revision on repeat, `PAUSED_AUTO`/`INCOMPLETE`/`RELOAD`/job-relaunch launch with zero reward/offline credit, and explicit legacy wrap; composed over the real repository/checkpoint adapters in `src/main.js` with same-tick hot publish and reload scheduling for mismatched/open-segment worlds). Full physical resume of live modes/fleet actors/taxi rides, existing UI panel service refresh after live import, derived profile-history restore and live retention wiring remain planned; PBI 344 provides the accessible save/load/profile transfer UI with documented durable-store/barrier limits; sprint best laps remain in `localStorage` |
| Free play / Chaos, destruction, sliders | Partial | PBI 351 implements the pure ACADEMY/CHAOS session foundation in `src/core/sessions.js` (`tests/sessions-chaos.test.mjs`): orthogonal `SessionKind` capability parity, isolation gates (XP/daily/campaign/economy), null-absent slots/duplicate ownership refusal, checksummed decor snapshots bound to `sessionId`/`worldEpoch`, independent profile copy/explicit style-copy barrier transfer and a checkpoint-committed single-world switcher with rollback/job invalidation/orphan audits. PBI 352 adds the pure separate recovery, fresh-city reset (keep style) and style-restore operations in `src/core/session-operations.js` (`tests/recovery-reset.test.mjs`): safe-point recovery/idempotent second `R`/zero-revenue `RECOVERED_WITH_PASSENGER`/`XP_WITHDRAWN`/`PROGRESS_MUTATED`, prepare-then-durable-`SCENARIO_RESET`-checkpoint-before-world-commit reset with `SCENARIO_RESET` closes, `WORLD_RESET` job invalidation, epoch increments, paused/`AUTO`, preserved profile/XP/daily/rewards/missions/new economy series, failed prepare/commit rollback/idempotent repeat, and barrier-only style restore with `TICK_NOT_REACHED`/`ALREADY_ACTIVE`/old-generation refusal and untouched world. PBI 353 adds the pure deterministic destructible runtime `src/sim/destructible.js` (`tests/destructible.test.mjs`, `tools/probe-destructible.mjs`): layout-derived skid parking/ramp/demolition alley zones with 35 objects/six archetypes/every-fourth chain packs, closed missing-layout refusals, `INTACT -> MOVED -> BROKEN` terminal-per-generation impulses and min(impulse, mass×12)/vehicleMass reaction, same outcome across `MANUAL`/`LEARNING`/`AUTO`, camera-independent moved obstacles in the fixed 96-obstacle registry (90 structural + 6 live colliders), structural building/road/intersection/STOP-line/signal-head refusals, real-bus idempotent `DESTRUCTIBLE_BROKEN` with real vehicle/chain instigator (AI never fabricates player credit), 2.6 m/<=8-neighbour/depth<=3/24-reaction chains, caps 96/192/6+90/24/256/4096/4 impact voices/14 total voices/8 buffers, cosmetic 120-tick fragments (3 vs LOW 1, drop counter), material playback-rate/AWAITING_GESTURE/SHOCK_RING feedback descriptors, checksummed decor snapshot/restore new generation, PBI 340 checkpoint `decor` slot and PBI 352 reset adapters, and sealed replay read path with zero artifacts; explicitly composed in `src/main.js` on the shared events bus/120 Hz loop and exposed as `sim.destructible`/`sim.decorCheckpointAdapter`/`sim.decorReset` under `/?test`. PBI 354 adds the pure destruction feedback controller and sealed replay projector `src/sim/destruction-feedback.js`, pooled hidden-until-event instanced fragments/shock rings `src/world/destruction-fx.js`, accessible `role="status"` destruction HUD `src/ui/destruction-hud.js` and procedural per-material impact voices on the existing single AudioContext in `src/fx/sound.js` (`tests/destruction-feedback.test.mjs`, `tools/probe-destruction-feedback.mjs`, `sim.destructionFeedback`/`sim.destructionReplay` under `/?test`): six material rates/intensity/light < 0.85, `AWAITING_GESTURE` + `SHOCK_RING` + visual-effect text before gesture, 4 impact/14 total/8 buffer caps after real gesture, duplicate suppression, 192-slot/120-tick cosmetic fragments LOW 1 vs HIGH 3 only, gesture-independent HUD copy without XP-loss/penalty wording, and read-only sealed replay projection of only `DESTRUCTIBLE_BROKEN`/`WORLD_RESET` in order with duplicate suppression, `WORLD_RESET` reset, absent-event no reaction, no live mutation and zero simulation/physics/policy/award/learning artifacts. Automatic physics/incident-driven impacts, decor-body meshes and savefile replay-slot UI remain planned (release integration). Confirmed `MANUAL_TUNING` style sliders exist in the accessible learning/profile UI (`src/ui/learning-panel.js`, PBI 346) with no-evidence/no-XP versions and cancel/no-diff/stale refusals |
| V2 extended catalog | Partial | PBI 355 implements the pure complete 80-key V2 catalog in `src/sim/parameters-v2.js` (24 unchanged V1 M definitions + 56 documented R definitions kept `RESERVED`/unimplemented/not estimable with `evidence: null`), closed validation/estimation boundary and full V1→V2 document migration/rollback/atomic meta-row commit in `src/core/profile-transfer.js` (`CATALOG_DEFAULTS`/`RESERVED_UNSET`, exact V1 rollback, `MIGRATION_NOT_REPRESENTABLE` edit refusal, `MIGRATION_FAILED` zero-write retry). PBI 356 adds the pure extended-context index/shared policy `src/sim/autonomy/v2-contexts.js` + `src/sim/autonomy/v2-policy-keys.js` consuming 32 covered R keys (pedestrians/hazards, advanced routing, extended signal/yield/STOP, service stops) with `compileV2ContextProfile`/`resolveV2SafetyCap`, fail-closed caps/floors, closed refusals, bounded frozen decision read models, immutable `055-decision-explanation-v1` explanations (shared builder extended only with closed V2 tokens/32 covered R influences), byte-identical V1-profile signal/stop/yield delegation and a read-only `?test` `sim.v2Contexts` browser handle over the real map/service zones (verified by `tests/v2-contexts.test.mjs`, `tools/probe-v2-contexts.mjs`); the V2 catalog capability registry/estimation boundary are unchanged (all 56 R keys remain `RESERVED`/not estimable/not learnable, 24 R keys remain unconsumed). PBI 357 adds `src/sim/challenges-v2.js` (`tests/v2-challenges.test.mjs`, `tools/probe-v2-challenges.mjs`): 15 validated extended challenge templates (three each pedestrians/routing/signals/hazards/service) over 15 of the 32 covered context R keys with catalog unit/default/range validation, closed V2 observations, pure deterministic evaluators/preflight and explanations, composed 12+15=27 `COMPOSED_CHALLENGE_CATALOG` preserving V1 templates/rewards/records, explicit 56-key coverage report (15 `CHALLENGE_COVERED`, 41 `NOT_YET_COVERED`/`NO_V2_CHALLENGE_TEMPLATE`), main composed-catalog director/checkpoint/savefile composition, 27 unique panel template rows and read-only `?test` `sim.v2Challenges` handle without XP loss/debit; R estimators/evidence/learning, live frame-loop/V2 runtime readers/writers, live challenge observation feeders and 3D/HUD challenge feedback remain planned |
| V3 walking | Deferred | Explicitly outside V1/V2 delivery |

## 3. Proposed module map

Proposed paths are ownership targets only; names may be refined when code is
added, but domain boundaries must remain:

| Domain | Proposed module(s) | Responsibility |
| --- | --- | --- |
| Events and telemetry | `src/sim/events.js` (implemented, PBI 289), `src/sim/telemetry.js` (implemented foundation, PBI 291: bounded 20 Hz tick recorder, artifact filter, class normalization), `src/sim/segments.js` (implemented, PBI 291: headers/lifecycle/dedup), `src/sim/opportunities.js` (implemented foundation, PBI 292: opportunity registry, eligibility/reaction windows, pure bounded read model), `src/sim/metrics.js` (implemented foundation, PBI 299: service/behavior/comfort meters, fixed-tick windows, comfort derivation, KPI/mission adapters) | Validated event bus, 20 Hz analysis sampling, unique opportunity identities, outcomes and denominators |
| Segments and learning | `src/sim/modes.js` (implemented, PBI 290: control authority, `PLAYER` seat, mode transition and segment open/close lifecycle), `src/sim/segments.js` (implemented, PBI 291: frozen segment headers, close states, dedup), `src/sim/parameters.js` (implemented, PBI 293: V1 parameter catalog, 80-key schema, validation), `src/sim/evidence.js` (implemented foundation, PBI 294: bounded per-key evidence ledger, sufficiency thresholds, effective episode count, confidence/uncertainty/contradictions; no jobs/profiles/publication), `src/sim/profiles.js` (implemented foundation, PBI 296: pure immutable profile store/history, blend/composition, atomic profile-delta validation, activation controller/continuity, learning-epoch barrier; live wiring remains planned), `src/sim/learning.js` (implemented foundation, PBI 297: bounded serial queue/worker, epoch-ledger recomposition, materialized closed-segment live adapter, activation publication coordination, explanations and bounded notifications with `candidate validat, nu publicat` RESULT and real-activation-only PUBLISHED; PBI 321 supplies live fleet-taxi MANUAL/LEARNING telemetry capture, while full telemetry/fleet-profile wiring remains planned), `src/sim/manual-tuning.js` (implemented foundation, PBI 298: immutable `MANUAL_TUNING` slider drafts bound to `baseVersionId`, no-evidence validation/version creation, cancel/zero-difference/stale-base refusals and two-call epoch invalidation through the shared barrier; zero XP/missions/evidence), `src/ui/learning-panel.js` (implemented, PBI 346: accessible explanations/profile-history/key-row + confirmed slider/restore/new/reset dialog on `panels.js`, transient notification view, pure projections, activation router/barrier host; UI flow composed in `src/main.js`) | Control segments, eligibility, evidence thresholds/confidence, serial learning jobs, immutable versioned profiles, activation barrier, manual tuning, learning/profile UI |
| Policy | `proposed: src/sim/policy.js`, `src/sim/autonomy/decision-explanation.js` (implemented foundation, PBI 307: immutable decision explanation builder and bounded per-actor cache), `src/sim/autonomy/scenarios.js` (implemented foundation, PBI 307: browser-free deterministic scenario/negative/mutation suite) | Shared taxi/civilian behaviour policy reading the applied profile; keeps `src/sim/autopilot.js` as base race/demo helper; reporting/acceptance fixtures stay pure until live actor/rules wiring |
| Fleet and service | `src/sim/fleet-registry.js` (implemented, PBI 308), `src/sim/service-zones.js` (implemented, PBI 313), `src/sim/ride-demand.js` (implemented, PBI 314), `src/sim/dispatcher.js` (implemented, PBI 315), `src/sim/ride-fsm.js` (implemented, PBI 316), `src/sim/pickup-dropoff.js` (implemented, PBI 317), `src/sim/eta-progress.js` (implemented, PBI 318), `src/sim/passengers.js` (implemented, PBI 319), `src/world/taxi-markers.js` (implemented, PBI 319), `src/sim/autonomy/taxi-autopilot.js` (implemented pure module, PBI 320), `proposed: src/sim/dispatch.js`, `proposed: src/sim/rides.js` | 24 taxi + 40 civilian registry/actors, service zones/anchors/routes, ride demand, dispatch, ride lifecycle, pickup/dropoff gates, ETA/progress, passenger state/markers, fleet health |
| Economy and company | `src/sim/economy-clock.js` (implemented foundation, PBI 322: simulated 120 Hz calendar, day/month rollovers, suspension gates, reporting epochs and verified snapshot/restore), `src/sim/economy-tariff.js` (implemented foundation, PBI 323: versioned SDA schedules, fixed-point rounding, planned-route distance, frozen quotes, service fee and verified snapshot/restore; not wired live), `src/sim/economy-ledger.js` (implemented foundation, PBI 323: idempotent terminal settlements, explicit signed refunds/adjustments, bounded FIFO registries, incremental totals and verified snapshot/restore; not wired live), `src/sim/reviews.js` (implemented foundation, PBI 324: versioned 0–5 simulated reviews from real delay/comfort/incident/failure facts, deterministic preference seed, closed reasons, explicit historical reissue, bounded registries, aggregates and verified snapshot/restore; not wired live), `src/sim/kpi.js` (implemented foundation, PBI 325: incremental day/month KPI buckets keyed to economy-clock periods/epochs, exact `ratingSum / reviewCount` means and six-bucket histograms, `NO_DATA` vs real-zero/negative-profit months, idempotent settlement/adjustment/cost/review ingestion, certified exposure, bounded projection thresholds/reasons, 512-day/24-month FIFO capacity with eviction/deletion, verified snapshot/restore and structural zero history scans; not wired live), `src/sim/company-finance.js` (implemented foundation, PBI 326: separate company ledger with immutable per-ride cost entries and versioned lines, signed adjustments, idempotent monthly fixed costs, real zero-ride negative-profit months vs `NO_DATA`, revenue-linked profit, cash floor/uncovered loss, separate versioned investments, bounded FIFO capacity and verified snapshot/restore; zero XP/profile/economy writes; composed minimally in-memory in `src/main.js` for the Company panel, PBI 349, with live ride-cost ingestion/fixed-cost scheduling/persistence planned), `src/sim/company-evolution.js` (implemented foundation, PBI 327: reinvested-profit company level, six one-time vehicle offers, five cost-reduction upgrades with 50% basis-point cap, pending next-month cost modifier entries and derived schedules, closed atomic refusals, real registry/actor-route composition adapters, verified finance/fleet snapshot/restore and zero XP/profile/tariff/KPI/revenue-ledger writes; composed minimally over the live fleet actors in `src/main.js` for the Company panel purchase/upgrade port, PBI 349, with live ride/settlement cost producers and persistence planned), `proposed: src/sim/economy.js` | Tariffs, settlements, reviews, KPI buckets, company ledger and company evolution foundation; minimal in-memory economy/company UI composition exists (PBI 348/349), live settlement/cost producers and persistence remain planned |
| Progression | `src/sim/missions.js` (implemented foundation, PBI 328: mission definitions/tracker, objectives, windows, incident budget, idempotency registries and snapshot/restore), `src/sim/progress.js` (implemented foundation, PBI 329: idempotent micro-XP ledger, versioned levels, active-time exclusions, mission reward settlement/unlocks and verified snapshots), `src/sim/campaign.js` (implemented pure foundation, PBI 332: 8-stage validated catalog + standalone comfort mission, specialised evaluator gates, sequential unlock, idempotent PBI 329 reward/XP settlement, journal and verified snapshot/restore), `src/sim/tutorial.js` (implemented pure foundation, PBI 332: separate 5-step ordered tutorial with attempt identity, LEARNING refusal and verified snapshot/restore), `src/sim/challenges.js` (implemented foundation, PBI 334: V1 challenge catalog, objective vocabulary, pure evaluators, validation, planning/preflight and daily bridge), `src/sim/challenges-v2.js` (implemented foundation, PBI 357: 15 V2 extended challenge templates in five families over real V2 R keys/units/ranges/defaults, closed V2 observations/evaluators/preflight, composed 27-template catalog preserving V1 identities and explicit 56-key coverage report; main director/panel composition), `src/sim/challenge-director.js` (implemented foundation, PBI 335: pure challenge director offer/instance lifecycle, 120 Hz scheduling/window/cooldown/attempt cap, preflight integration, anti-repetition, records/rank vectors, family/day rewards via PBI 329, calendar rollback, fast retry, reactions, panel read hooks and verified snapshots), `src/sim/daily.js` (implemented foundation, PBI 333: daily calendar/DST descriptors, deterministic three-mission generator, capability snapshot/fallbacks, progress/expiry/rollback and idempotent rewards) | Campaign/tracker/rewards, tutorial, daily calendar, XP ledger, V1/V2 challenge catalog/evaluators/preflight and pure challenge director/records/reactions; read-only challenge/daily/progress panels implemented in `src/ui/missions-panel.js` (PBI 350; PBI 357 lists 27 unique V1+V2 template rows), live observation/persistence wiring planned |
| Sessions and world play | `src/core/sessions.js` (implemented pure foundation, PBI 351: ACADEMY/CHAOS capability parity, isolation gates, null-absent slots/decor binding, independent profile copy/style-copy barrier transfer, per-session checkpoint validation and checkpoint-committed single-world switcher with `SAVE_FAILED` rollback/job invalidation/orphan audits; live `main.js`/UI wiring planned), `src/core/session-operations.js` (implemented pure foundation, PBI 352: separate safe-point recovery, fresh-city keep-style reset with staged durable `SCENARIO_RESET` checkpoint before world commit/activity closure/job invalidation/epochs/paused/`AUTO`/preserved profile/XP/daily/rewards/missions/economy series/replay discontinuity/rollback/idempotent repeat, and barrier-only style restore with `PENDING`/`TICK_NOT_REACHED`/`ALREADY_ACTIVE`/old-generation refusal/world untouched; not wired live), `src/sim/destructible.js` (implemented pure foundation + explicit `sim.destructible` composition, PBI 353: layout-derived skid parking/ramp/demolition alley zones, 35 objects/six archetypes/every-fourth chain packs, impulses/state machine/vehicle reaction, real obstacles/structural exclusions, real-bus idempotent `DESTRUCTIBLE_BROKEN`/chains/caps, cosmetic fragments, pure material feedback descriptors, checksummed decor snapshot/restore new generation, PBI 340 checkpoint `decor` slot + PBI 352 reset adapters and sealed replay read path), `src/sim/destruction-feedback.js` (PBI 354: pure material feedback/voice/fragment/HUD plan controller and read-only sealed replay projector), `src/world/destruction-fx.js` (PBI 354: pooled instanced fragments/shock rings), `src/ui/destruction-hud.js` (PBI 354: accessible destruction status strip), `src/fx/sound.js` (PBI 354: procedural material impact voices on the existing AudioContext; automatic live physics trigger/decor-body meshes/savefile replay UI remain planned) | Academy/Chaos isolation, profile copy, safe world switching, recovery/reset, play zones, destructible state, destruction feedback and sealed replay projection |
| Persistence | `src/core/settings.js` (implemented, PBI 345: versioned settings/`ControlPreferences`, remap and repository `settings` row service, validated checkpoint snapshot restore without writes), `src/core/persistence.js` (implemented foundation, PBI 337), `src/core/checkpoints.js` (implemented, PBI 340: coherent checkpoint build/validate, protected-fact registry, progression-before-checkpoint commit service, newest-valid restore planning, bounded 1,800-tick autosave with status/close/retry; real IndexedDB composition in `src/main.js` with partial physical world resume), `src/core/retention.js` (implemented pure contract, PBI 341: separate byte-quota domains with versioned proposal table and `QUOTA_MISSING`, validated artifact inventories, export-before-delete canonical SHA-256 export documents, deterministic criteria plans with `targetBytes`/`maxEvictions`, protected/pinned `PROTECTED_OVERFLOW`/`PROTECTED_EVICTION`, partial-clip `PARTIAL`/`RETENTION_EVICTED` `missingSequences` and versioned snapshot; not yet wired into repository/UI/schedules), `src/core/savefile.js` (implemented, PBI 342: `self-driving-academy-save` `.sdasave` envelope/versions/checksum, SDA-CJSON-1 strict parser/canonicalizer, separate ACADEMY/CHAOS session archives, checksum-bound decor, optional replays, canonical sizes/published budget table, exact read order/closed codes, four-step read-only export, preview/`previewId`, staged atomic import with transaction digest re-reads and post-commit publish, launch plan, legacy wrap; composed over real repository/checkpoint adapters in `src/main.js` with same-tick hot publish and reload scheduling for mismatched/open-segment worlds; accessible persistence UI added in `src/ui/persistence-panel.js` (PBI 344), while UI panel service refresh and full live physical rehydration remain partial), `src/core/profile-transfer.js` | IndexedDB repository, settings/defaults/versioned key remaps, coherent checkpoints/tick autosave, retention quotas/export-gated cleanup (pure contract implemented, live wiring planned), `.sdasave` export/preview/atomic import (implemented pure contract in `src/core/savefile.js`, PBI 342; minimally composed in `src/main.js`; UI panel service refresh and full physical rehydration remain Partial) and profile export/import/activation (implemented pure contract in `src/core/profile-transfer.js`, PBI 343: canonical schema-v1 export with aggregates + reference-only telemetry, strict 1 MiB/depth-24 reader, atomic validated import without activation or progress/settings/economy access, explicit barrier activation persisting pointer+epoch, V1->V2 migration/rollback helpers; wired live/UI by PBI 344 over durable profile rows plus real barrier host with learning-panel barrier separation until reload and foreign profile host-pinned barrier limits, V2 runtime catalog planned) |
| UI | `src/ui/settings-panel.js` (implemented, PBI 345: accessible settings dialog on `panels.js`), `src/ui/learning-panel.js` (implemented, PBI 346: accessible learning/profile explanations, history, restore/new/reset, confirmed `MANUAL_TUNING` sliders and transient notifications), `src/ui/missions-panel.js` (implemented, PBI 350: single accessible read-only campaign/tutorial/daily/progress/challenge dialog with semantic progress bars, real intent ports and refusal/duplicate codes, closed zero work and <=10 Hz open refresh), `src/ui/economy-hud.js` (implemented, PBI 348: single live simulated day/month role=status HUD strip, <=10 Hz changed-line writes, zero listeners, structural zero history/ledger scans/XP writes), `src/ui/kpi-panel.js` (implemented, PBI 348: accessible read-only KPI history dialog with six charts/captioned tables/th scopes/tooltips, exact ratingSum/reviewCount means, NO_DATA/NO_REVIEWS/PARTIAL, separate projection bar, visual-only 60/max-90 downsampling, 12/24 simulated-month selector and host-owned `K` hotkey), `src/ui/city-panel.js` (implemented, PBI 348: accessible City dashboard with UNAVAILABLE owner reasons, real planned-route distance, CERTIFIED/NOT_CERTIFIED exposure, exact copied day-over-day consequence states/directions, style fidelity, mission plan NONE/xpGranted 0 and hidden-until-event consequence HUD with structural zero historyRebuilds/xpLossMessages), `src/ui/company-panel.js` (implemented, PBI 349: accessible read-only Company finance/evolution dashboard dialog with indicators including explicitly marked negative profit, chronological 12/24 simulated months with NO_DATA vs real zero vs negative and exact sums, seven cost categories with last month/window/share and last costed ride detail, all versioned offers/upgrades with cost/effect/cap/state and real disabled reasons, explicit in-panel confirmation, real closed-code refusals with unchanged ledger/fleet, pending next-month modifiers, native `Company` trigger with no dedicated hotkey, host modal pause/focus/Escape, zero global listeners, closed zero reads and <=10 Hz open refresh), `src/ui/fleet-panel.js` (implemented, PBI 347: single accessible fleet/rides dialog with filters, stable vehicleId sorting, kept-by-filter rows, camera-only selection, host-port takeover/return refusals and closed zero reads), `src/ui/taxi-hud.js` (implemented, PBI 347: read-only mode/ride/ETA/passenger/service HUD projection and fleet/passenger marker layer with 10 Hz HUD throttle), `src/ui/persistence-panel.js` (implemented, PBI 344: accessible Save game to file / Load game from file / Export profile / Import profile dialogs on `panels.js` with pure projections, savefile/profile UI services, durable save truth, export progress/cancel with `claimsBrowserWrite: false`, exact-preview replacement confirmation, real closed-code alerts, profile import without auto-activation, explicit barrier activation, native pause-menu rows, closed zero reads/zero global listeners and ≤10 Hz open refresh; realised planned `proposed: src/ui/save-panel.js`) | Native, read-only projections and host intent ports; never owners of game state |

All proposed factories are wired by `src/main.js`. Cross-domain state
(`sim`, `city`, `skywellSources`, and future session/profile/fleet identity
handles needed across domains) belongs in `src/core/runtime.js` or is passed
explicitly to factories.

## 4. Phases, priorities and dependencies

| Phase | Priority | Depends on | Can start when |
| --- | --- | --- | --- |
| A — Simulation foundation and learning loop | P1 | Base loop/driver | Immediately |
| B — Fleet, service and shared behaviour | P1 | Phase A contracts; base world/driver | A event/segment/profile contracts are stable |
| C - Economy, KPIs, reviews and company | P2 | Phase B ride lifecycle/fleet | B produces terminal rides and fleet health |
| D — Missions, tutorial, daily, XP, challenges | P2 | A, B; C for reviews/comfort aggregates | Ride/service evaluators and profile activation exist |
| E — Durable persistence and transfer | P2 | A–D schemas; can prototype repository earlier | Domain snapshots stabilize |
| F - Free play/Chaos, destruction, sliders | P2 | A, B, E for isolation/checkpoints; base physics/world | Destructible runtime, procedural feedback/render/HUD and sealed replay exist; live collision producers/UI wiring remain |
| G — V2 extended behaviour and challenges | P3 | V1 phases complete and stable | V1 catalogs and migration path are frozen |

Priority P0 is preserving baseline invariants and `npm run verify` at every
step. P1 establishes the loop that makes the product unique; P2 completes the
game and its save path; P3 extends the behaviour catalog. Phases may overlap
only where their file ownership and contracts are disjoint.

### Phase A — Simulation foundation and learning loop

**Goal:** turn raw fixed-step driving into trustworthy, observable style
evidence and versioned shared profiles.

**Work:**

- Extend the fixed-step loop with a validated, identity-carrying event bus
  (`eventId`, tick, session, epoch, entities, typed payload). No consumer
  trusts unvalidated text or renderer data.
- Capture telemetry at 20 Hz (every 6 ticks at 120 Hz) for analysis while
  stamping discrete events at their exact authoritative tick. Retain raw
  telemetry only in the bounded recent window; store aggregate evidence
  separately.
- Implement opportunities with stable IDs and one outcome per episode:
  signals, STOP approach/line/full stop, leader acquisition, lane-change
  completion, collision, pickup/dropoff and manual interval boundaries.
- Implement control segments (`AUTO`/`MANUAL`/`LEARNING`), eligibility,
  profile identity, `learningEpoch`, close reasons, deduplication by segment
  ID and a serial job queue.
- Implement the versioned parameter registry (24 core parameters in the V1
  catalog; schema prepared for 80 keys), validated estimators, evidence per
  parameter, confidence/uncertainty rules, and immutable `DrivingProfile`
  versions with parent links and checksum.
- Implement activation: a justified delta becomes a new version; a closed
  segment without sufficient evidence yields no version. A profile change is
  a single activation at the next common tick through the
  `learningEpoch` barrier.
- Implement `MANUAL_TUNING` slider versions with separate provenance and no
  observations, confidence, job or mission progress. Slider validation binds
  a draft to `baseVersionId`, closes the open segment and invalidates the
  epoch; cancel or no-difference creates no version.
- Make stale-base learning results explicitly recomposed or refused; late
  results from an invalidated epoch are ignored and explained in UI.

**Acceptance:**

- Replaying the same seed, inputs and ticks yields byte-identical events,
  segments and profile versions; no wall clock, DOM or renderer enters the
  pipeline.
- A closed eligible `LEARNING` segment changes only data-supported keys and
  creates at most one version. Missing evidence creates no version and no
  fabricated values; `MANUAL` never changes learned parameters.
- Reloading or re-delivering the same segment/job result is a duplicate; a
  stale playhead, stale base or invalidated epoch cannot publish.
- In a deterministic 24-taxi + 40-civilian fixture, one activation reaches
  every taxi and civilian (including off-screen and future vehicles) at the
  same common tick. It does not teleport, reset speed or re-evaluate an
  already-decided traffic opportunity; in-progress lane changes finish by
  controller continuity.
- Profile history is capped at 128 versions per profile, versions are
  immutable, checksums verify on read, and history gaps are reported rather
  than filled.
- A/B style comparison in authored contexts separates time headway and
  minimum gap with the documented tolerances; insufficient contexts report
  `UNIDENTIFIED`, never a guessed coefficient.

### Phase B — Fleet, taxi service and shared behaviour

**Goal:** run the compact city as a real taxi/civilian service with one
shared, profile-driven behaviour policy.

**Work:**

- Build the authoritative fleet registry: 24 taxis (configuration range
  20–30) and 40 civilians (range 20–40), two vehicle classes, stable IDs,
  explicit driver kind, health and applied profile version. Keep base ambient
  instancing as optional visual traffic/performance fallback; authoritative
  fleet counts remain explicit and camera-independent.
- Replace pure-pursuit reliance with a lane-graph behaviour policy: route
  planning, lane following, leader following, lane change, signal/STOP rules,
  priority/yield, obstacles, pickup/dropoff approach and recovery. Taxis and
  civilians use the same compiled policy and active profile.
- Seed probabilistic choices per vehicle/opportunity so identical profiles
  produce reproducible behaviour without hidden fixed personalities. Civilians
  are presented as human-like drivers imitating the city style.
- Implement `AUTO`/`MANUAL`/`LEARNING` authority with at most one
  player-driven vehicle, selectable from any existing car or taxi from the
  start. Taking a vehicle suspends its route safely; leaving returns it to
  `AUTO` without teleporting.
- Implement ride demand, deterministic request schedule, dispatch (smallest
  real cost to pickup, stable ID tie-break), full ride lifecycle, pickup and
  dropoff zone/speed/dwell rules, passenger marker/state, ETA with interval
  and progress, and fleet health (`AVAILABLE`, `BLOCKED`, `DAMAGED`,
  `OFFLINE`) with explicit terminal reasons.
- Preserve ride ID, request/assignment, zones, route intent and passenger
  across mode changes and taxi selection. Handle blocked/damaged taxis,
  recovery with passenger and scenario reset idempotently.
- Expose a compact fleet/ride read model for HUD and panels: ID, mode, ride
  stage, pickup/dropoff, ETA, speed, applied profile, block reason.

**Acceptance:**

- Fleet capacity, duplicates, class compatibility and deterministic ordering
  are validated. Every actor's authoritative state is independent of camera,
  selection and renderer.
- A complete ride can be served in `AUTO`, `MANUAL` and `LEARNING` with the
  same physical pickup/dropoff rules. Mode switches preserve one ride and one
  passenger; visual arrival without slowing and dwelling cannot complete it.
- Dispatch never assigns a blocked/damaged/offline taxi or two taxis to one
  request. A takeover keeps the existing ride; another taxi selection does not
  steal it.
- Profile activation changes the next relevant decisions of all taxis and
  civilians. A missed red light or short following gap is reproduced when the
  learned parameter allows it; technical limits never silently sanitize it.
- Recovery (`R`) restores mobility at a validated safe point without XP or
  profile changes. With a passenger, the ride terminates once as
  `RECOVERED_WITH_PASSENGER`, revenue zero; repeating `R` does nothing more.
- ETA and health expose unavailable reasons explicitly; no `0 s` placeholder
  is shown when a route/estimate is missing.

### Phase C — Economy, reviews, KPIs and company

**Goal:** make service outcomes measurable without turning them into a
single hidden “good driver” score.

**Work:**

- Implement the simulated economy clock (proposal: 1,200 simulated seconds
  per day, 30 days per month), paused by pause/focus loss and never advanced
  offline (implemented as a pure foundation in `src/sim/economy-clock.js`,
  PBI 322, `tests/economy-clock.test.mjs`; live composition remains planned).
- Version tariffs. Quote and freeze the fare on ride acceptance from planned
  distance and reference duration. Settle each terminal ride once by ride ID;
  store accepted price, collection, refunds/adjustments, currency, tick and
  pricing version (implemented as pure foundations in
  `src/sim/economy-tariff.js` and `src/sim/economy-ledger.js`, PBI 323,
  `tests/tariffs.test.mjs`; PBI 321 composes tariff/ledger live for taxi ride
  quotes and terminal settlement through `src/sim/taxi-service.js`).
- Implement simulated 0–5 reviews with closed reason codes, versioned model,
  deterministic preference seed, one review per evaluable ride and explicit
  historical reissue only when acknowledged. Comfort uses real passenger
  telemetry and exclusion windows; incidents remain penalties even when
  filtered from style acceleration (implemented as a pure foundation in
  `src/sim/reviews.js`, PBI 324, `tests/reviews.test.mjs`; live composition and
  KPI bucket consumption remain planned).
- Aggregate day/month KPI buckets: revenue, completed/failed/cancelled rides,
  review count, `ratingSum`, histogram, exposure seconds, profile activation
  markers. Read models never rescan full history (implemented as a pure
  foundation in `src/sim/kpi.js`, PBI 325, `tests/kpi.test.mjs`; PBI 348 adds
  the accessible KPI/city/HUD projections in `src/ui/kpi-panel.js`,
  `src/ui/city-panel.js`, `src/ui/economy-hud.js`; live composition and
  persistence remain planned).
- Build the accessible KPI popup (charts, tables, tooltips, no-data vs real
  zero, partial current month, projection thresholds, keyboard access).
  Implemented in `src/ui/kpi-panel.js` (PBI 348, `tests/kpi-ui.test.mjs`,
  `tools/probe-kpi-city-ui.mjs`) together with the live economy HUD
  (`src/ui/economy-hud.js`) and the City dashboard/consequence HUD
  (`src/ui/city-panel.js`), composed in `src/main.js` over real in-memory
  economy clock/tariff/ledger/review/KPI read models; live ride-settlement
  producers and durable persistence remain planned.
- Add a separate company ledger with per-ride costs and fixed monthly costs,
  idempotent by ride ID, signed adjustments, `profit = revenue − netCost`,
  non-negative cash with uncovered loss reported (implemented as a pure
  foundation in `src/sim/company-finance.js`, PBI 326,
  `tests/company-finance.test.mjs`; PBI 349 composes a minimal real in-memory
  ledger/evolution instance over the live fleet actors in `src/main.js` for the
  Company panel, while live ride-cost ingestion, fixed-cost scheduling,
  persistence and full live composition remain planned).
- Add company level based on reinvested profit, acquisition offers and
  upgrades. Acquisitions spend cash and add a real taxi to the same registry
  (max 30 taxis, real actor/route). Upgrades apply versioned cost reductions
  from the next simulated month only (implemented pure foundation in
  `src/sim/company-evolution.js`, PBI 327, `tests/company-evolution.test.mjs`
  with versioned catalogs, closed atomic refusals, real registry/actor-route
  composition adapters, derived schedule application and verified
  finance/fleet snapshot/restore; PBI 349 composes it over the live fleet
  actors for the Company panel purchase/upgrade port, while live ride/settlement
  cost producers and persistence remain planned).
- Build the company dashboard from the same read models with explicit
  insufficient-cash/level/owned refusals. No mutation of XP, driving profile,
  physics, tariffs or historical cost entries (implemented in
  `src/ui/company-panel.js`, PBI 349, `tests/company-ui.test.mjs`,
  `tools/probe-company-panel.mjs`, with native `Company` trigger, explicit
  in-panel confirmation, real closed-code refusals and closed zero-read /
  <=10 Hz open refresh behavior).

**Acceptance:**

- Duplicate terminal delivery cannot double-collect, double-review or double-
  aggregate. Failed and passenger-less cancelled rides collect no full fare;
  passenger cancellation follows versioned service-fee rules; refunds refer
  to the original transaction/ride. Civilians are rejected before quoting.
- Total averages equal `ratingSum / reviewCount`; no-review averages are
  unavailable; empty months are no-data, while a month with fixed costs and no
  rides is a real negative result.
- KPI views, pause behavior, clock rollover and current-month partial markers
  work with zero history rescans; closed panels do zero reads/renders.
- Negative revenue/rating/incident outcomes leave XP and player level
  unchanged. Company loss also leaves XP, profile and existing vehicle access
  unchanged, and refused purchases leave cash, fleet and ledger byte-identical.
  The PBI 327 pure company-evolution foundation verifies these rules, the 30-taxi
  capacity and upgrade next-month/history rules deterministically; PBI 349
  adds live company UI/host wiring through a minimal real in-memory
  company composition over the live fleet actors, while live ride/settlement
  cost producers and durable persistence remain planned.

### Phase D — Missions, tutorial, daily missions, XP and challenges

**Goal:** provide structured teaching, loss-free progression and optional
varied goals using only simulation facts.

**Work:**

- Implement the mission tracker schema/state machine, objective vocabulary,
  bounded idempotency registries, windows in authoritative ticks, incident
  budgets, replay policies and attempt identities (implemented foundation in
  `src/sim/missions.js`, PBI 328, `tests/missions.test.mjs`).
- Implement the 8-stage campaign and 5-step tutorial, including the
  specialised comfort, following comparison, signal/STOP, city imitation,
  habit-change and fleet-service evaluators described in
  [MISSIONS.md](MISSIONS.md) (implemented foundation in `src/sim/campaign.js`
  and `src/sim/tutorial.js`, PBI 332, `tests/campaign.test.mjs`,
  `tools/probe-campaign.mjs`; UI panels and live main-loop wiring remain
  planned).
- Implement reward settlement and additive unlocks (implemented foundation in
  `src/sim/progress.js`: `createMissionRewards`, schema `mission-rewards-v1`,
  `tests/progress.test.mjs`). Base capabilities (drive any existing vehicle,
  select any taxi, all real vehicle classes) are always present; progression
  never blocks existing taxi access.
- Implement `PlayerProgress`: micro-XP ledger, idempotent causes, no debits,
  versioned level thresholds, active-time windows with pause/focus/visibility/
  AFK/scope exclusions and offline gaps never credited (implemented foundation
  in `src/sim/progress.js`; `tests/progress.test.mjs`).
- Implement the daily generator/calendar: exactly 3 missions per real local
  day, at least one `MANUAL` without learning, fixed IANA timezone, DST
  23/24/25-hour days, rollback/forward jump rules, capability snapshot and
  realizable fallbacks, immutable generated set (implemented pure foundation
  in `src/sim/daily.js`, PBI 333, `tests/daily.test.mjs`; daily panel and live
  wiring remain planned).
- Implement the V1 random challenge catalog (12 templates), pure evaluators,
  validator, director, offer/instance lifecycle, preflight feasibility,
  anti-repetition, record comparison, family/day reward idempotency, fast
  retry on failure and deterministic reactions (catalog, objective vocabulary,
  fail-closed validation, pure deterministic evaluators, seeded planning,
  named preflight refusals and the daily bridge implemented in
  `src/sim/challenges.js`, PBI 334, `tests/challenge-catalog.test.mjs`;
  director, offers/instance lifecycle, preflight integration, anti-repetition,
  records, family/day rewards, retry, reactions and verified snapshots
  implemented in `src/sim/challenge-director.js`, PBI 335,
  `tests/challenge-director.test.mjs`; challenge panels and live wiring remain
  planned).
- Build mission, tutorial, daily, progress and challenge panels as read-only
  projections with native controls, focus handling and open-only refresh
  (implemented in `src/ui/missions-panel.js`, PBI 350, as one accessible
  `missions` dialog over real in-memory domain instances composed in
  `src/main.js`; live world-event/persistence wiring remains planned).

**Acceptance:**

- Campaign stages advance only on real facts; stage failure has a closed
  reason and never erases learned profiles, XP or already granted rewards.
  Replaying a completed mission is `NO_REWARD`; a new attempt after failure is
  settled normally; a new definition version has its own reward identity.
- Comfort, follow, signals, city-copy, habit and fleet evaluators satisfy
  their dedicated acceptance criteria in [MISSIONS.md](MISSIONS.md) —
  including no style/comfort mixing, complete-fleet coverage, no camera
  omission, no incident compensation and no profile writes from evaluators.
- Daily set generation is deterministic for `(playerId, date, versions)`,
  never rerandomizes on reload/unlock/style change, expires incomplete tasks
  at the day boundary, awards no offline/backlog XP, and ignores rollback for
  rewards. Exactly one of the three missions is always playable in `MANUAL`
  without learning.
- XP balance equals the sum of entries in micro-XP with exact fractional
  carry. Pause, lost focus, background, AFK, offline time, Chaos, replay and
  experiments never credit academy XP. No operation can lower balance or
  level; import/replace is a separate confirmed save action, not a penalty.
- All 12 V1 challenge templates validate and have pure evaluators. Offers
  require a free taxi at acceptance, never interrupt a passenger, expire
  cleanly, never penalize decline, freeze in pause, retain identity across
  reload and are capped at 8 attempts per template. Demolition is Chaos-only
  and never grants academy XP. Personal records only improve on strictly
  better results.

### Phase E — Durable persistence and file transfer

**Goal:** make progression, world state and profiles survive reload and move
between browsers through explicit, verified files.

**Work:**

- Build the local IndexedDB repository (database `self-driving-academy`,
  schema v2 with `meta`, `profiles`, `profileActivations`, `segments`,
  `scenarios`, `progress`, `settings`, `checkpoints`), a single-writer Web
  Locks role, record validation limits, immutable profile storage and
  transactional multi-store commits.
- Implement profile store/activation transactions and import activation barrier
  persistence; profile writes and activation are one atomic commit.
- Implement segment storage (manifest, event chunks, seal digest), bounded
  write queue, full world checkpoints and coherent tick boundary capture.
- Implement bounded autosave pipeline: 1,800 ticks (15 s at 120 Hz) anchored
  to multiples, no save at tick 0, one preparing and one committing generation,
  latest-pending coalescing, protected facts, progress-then-checkpoint order,
  explicit close and retry.
- Implement data retention with separate telemetry and recorder quotas,
  export-before-delete, protected rows, partial-clip declaration and quota
  errors. **Implemented (PBI 341, pure module `src/core/retention.js`,
  `tests/retention.test.mjs`):** versioned proposal byte-quota table for
  `INTERVENTION_TELEMETRY`/`WORLD_RECORDER` (`QUOTA_MISSING`), validated
  inventory, canonical SHA-256 export-before-delete/plan digests,
  `OLDEST_FIRST`/`LARGEST_FIRST`/`WHOLE_DOMAIN` deterministic plans with
  `targetBytes`/`maxEvictions`, protected/pinned `PROTECTED_OVERFLOW` and
  direct `PROTECTED_EVICTION`, partial-clip `PARTIAL`/`RETENTION_EVICTED`
  `missingSequences`, and a versioned snapshot read model; live
  repository/UI/scheduling wiring remains planned.
- Implement `.sdasave` export/import with canonical JSON, SHA-256 over the
  envelope without its checksum field, explicit versioning, closed read order
  and rejection codes, preview summary, staging, atomic replacement and launch
  in `PAUSED_AUTO`. **Implemented (PBI 342, `src/core/savefile.js`,
  `tests/sdasave.test.mjs`, `tools/probe-savefile.mjs`):** versioned
  `self-driving-academy-save` envelope/checksum descriptor, `SDA-CJSON-1`
  strict parser/canonicalizer, separate ACADEMY/CHAOS sessions, checksum-bound
  decor, optional replays, canonical sizes/published budget table, exact read
  order and closed codes (§8 profile codes for contained profiles), four-step
  read-only export with cancel and `claimsBrowserWrite: false`, zero-write
  preview/`previewId`/replacement summary, staged atomic import with fresh
  pre-commit world, replacing transaction + in-transaction digest re-reads,
  post-commit publish, idempotent repeat import, `PAUSED_AUTO` launch plan and
  legacy wrap helper; composed over the real repository/checkpoint adapters in
  `src/main.js` with same-tick hot publish and reload scheduling for
  mismatched/open-segment worlds. Existing UI panel service refresh and full
  live physical rehydration remain Partial.
- Implement separate driving-profile export/import (aggregate evidence by
  default, optional raw telemetry only when explicitly requested within the
  hard cap), V1→V2 profile migration/rollback and explicit activation.
- Add save/load/export/profile UI with progress, cancel, preview and
  confirmation. Show pending/success/error only from real commit outcomes.

**Acceptance:**

- A second tab is read-only for writes (`WRITER_REQUIRED`); waiting for the
  writer lock is an explicit transfer, with no unsafe fallback.
- A crash before commit leaves the database byte-identical; a crash after
  commit leaves both profile and activation present. Same-tick/same-generation
  duplicate requests coalesce. Stale ticks/generations and concurrent commits
  are rejected.
- Autosave on a non-due tick performs one comparison and zero storage I/O.
  Failed progress prevents a newer checkpoint from being published over old
  rewards. UI never reports saved until durable commit with zero unsaved ticks.
- Restart restores the newest valid coherent checkpoint (falling back past
  invalid generations with reasons), launches paused/`AUTO`, releases input,
  marks open segments `INCOMPLETE/reload`, relaunches jobs only when
  `profileId` and `learningEpoch` match, invalidates others, never reapplies
  accepted rewards, and never credits offline time/revenue/XP.
- `.sdasave` read rejects tampering, duplicate keys, trailing content, invalid
  numbers, unsupported versions/schemas, wrong decor/session pairing, size
  mismatch and preview mismatch with the documented codes before any write.
  Import replaces rather than adds; a second identical import changes XP by 0.
- Profile export/import never touches progress/settings/economy and never
  activates implicitly. Import activation happens at the next tick boundary
  through the learning barrier; stale/foreign activation is refused.
- Migration is explicit and versioned; a failed migration leaves source
  rows/digests untouched and a pre-migration export is available for recovery.

### Phase F — Free play/Chaos, destructible decor, sliders and polish

**Goal:** deliver the sandbox, style-tuning controls and complete UI surface
without contaminating academy progression.

**Work:**

- Implement `SessionKind` (`ACADEMY`/`CHAOS`) orthogonal to control mode.
  Both expose the same capabilities: select any existing vehicle, free drive,
  `AUTO`/`MANUAL`/`LEARNING`, destructible decor, world reset, checkpoint
  restore and local session records.
- On first Chaos entry, explicitly copy the chosen profile into an independent
  Chaos profile (own IDs, regenerated checksum, base provenance, no source
  segments). Chaos learning/sliders modify only the copy. Implement isolation
  gates blocking daily/XP/campaign/economy operations from Chaos.
  **Implemented foundation (PBI 351):** `src/core/sessions.js` provides
  capability parity, isolation gates, session slot/decor contracts, profile
  copy/style-copy barrier transfer and a real-checkpoint single-active-world
  switcher with rollback/job invalidation/orphan audits (`tests/sessions-chaos.test.mjs`);
  live `src/main.js`/UI composition remains planned.
- Implement recovery, “Fresh city, keep style” reset and “Restore style” as
  separate operations: recovery moves one vehicle; world reset closes
  segments/rides/challenges, increments world/learning/economy epochs,
  preserves profile/XP/daily/rewards/missions and starts paused/`AUTO`; style
  restore activates a profile through the epoch barrier without repairing the
  world.
- Implement destructible playground zones (skid parking, ramp, demolition
  alley) and six decor archetypes with closed state transitions, impulse
  accumulation, vehicle reaction, physical obstacle queries, structural
  exclusions, deterministic `DESTRUCTIBLE_BROKEN`, material-based audio,
  bounded fragments and replay of sealed recordings. **Implemented foundation
  (PBI 353):** `src/sim/destructible.js` implements the pure deterministic
  zone generation (35 objects/six archetypes/every-fourth chain packs/3 intro
  points/2 routes/edge policies), `INTACT -> MOVED -> BROKEN` terminal
  impulses/reaction, camera-independent moved obstacles in the fixed
  96-obstacle registry (90 structural + 6 live colliders), structural
  refusals, real-bus idempotent `DESTRUCTIBLE_BROKEN`/real instigator, chain
  2.6 m/<=8/depth<=3/24 reactions, caps 96/192/256/4096/voices/buffers,
  cosmetic 120-tick 3-vs-LOW-1 fragments, material playback-rate/
  `AWAITING_GESTURE`/`SHOCK_RING` feedback descriptors, checksummed decor
  snapshot/restore new generation, PBI 340 checkpoint `decor` slot and PBI 352
  reset adapters, and sealed replay read path with zero artifacts; composed
  explicitly in `src/main.js` as `sim.destructible` (`tests/destructible.test.mjs`,
  `tools/probe-destructible.mjs`). **Implemented (PBI 354):**
  `src/sim/destruction-feedback.js` adds the pure deterministic feedback
  controller and sealed replay projector (six material rates, intensity/light <
  0.85, `AWAITING_GESTURE`/`SHOCK_RING`/visual-effect text before gesture,
  bounded 4 impact/14 total/8 buffer voices after real gesture, duplicate
  suppression, 192-slot/120-tick cosmetic fragments LOW 1 vs HIGH 3 only, HUD
  plan without XP-loss/penalty copy, replay of only
  `DESTRUCTIBLE_BROKEN`/`WORLD_RESET` in order with duplicate suppression,
  `WORLD_RESET` reset, absent-event no reaction, no live mutation and zero
  simulation/physics/policy/award/learning artifacts), `src/world/destruction-fx.js`
  renders two preallocated hidden-until-event instanced pools without per-frame
  mesh allocation, `src/ui/destruction-hud.js` exposes an accessible
  hidden-until-event `role="status"` strip with zero listeners and
  `src/fx/sound.js` extends the single AudioContext with procedural per-material
  impact buffers/4-voice playback and one-shot unlock; composed in
  `src/main.js` with `sim.destructionFeedback`/`sim.destructionReplay` under
  `/?test` (`tests/destruction-feedback.test.mjs`,
  `tools/probe-destruction-feedback.mjs`). Automatic live physics collision
  mounts, decor-body meshes and savefile replay-slot UI remain planned.
- Implement explicit validation of profile/style copy back from Chaos to
  Academy (new version with barrier, zero progress/records transfer) and
  save-failure behavior that keeps the current world.
- Implement style sliders and settings/HUD polish, first-person driver camera
  refinement, fleet/ride list, mode indicator and accessible panels. Persisted
  settings/`ControlPreferences`, remappable mode action keys and the Settings
  dialog are implemented in PBI 345 (`src/core/settings.js`,
  `src/ui/settings-panel.js`, `O` hotkey/pause row); style sliders and the
  learning/profile explanations/history/restore dialog are implemented in PBI
  346 (`src/ui/learning-panel.js`, `F2` hotkey/pause row, real transient
  notifications), and the read-only missions/tutorial/daily/progress/challenge
  panels are implemented in PBI 350 (`src/ui/missions-panel.js`, `F4`
  hotkey/pause row, real intent ports and refusal/duplicate codes), and the
  fleet/rides dialog, HUD mode/ride/ETA strip and map markers are implemented
  in PBI 347 (`src/ui/fleet-panel.js`, `src/ui/taxi-hud.js`, `src/ui/hud.js`,
  `src/ui/atlas.js`; `Fleet/Rides` trigger and host `N` hotkey with mode-remap
  precedence, active-ride `ACTIVE_RIDE_LOCK` fast-travel lock), while
  persistence wiring and full live rules/learned-profile consumption remain planned
  (PBI 321 supplies the live fleet-taxi service and host takeover). All UI panels use native
  buttons/dialogs, trap focus, close on Escape via the pause focus port, add no
  global listeners and do no tick work while closed.
- Mount the live destruction and recovery paths against real physics/incident
  events; no camera-dependent destruction. (PBI 353 mounts the real layout/
  events/checkpoint/reset handles with explicit `applyImpact`/`breakObject`
  path and camera-independent obstacle queries; PBI 354 mounts material impact
  audio on the existing AudioContext, pooled cosmetic fragments/shock rings,
  the accessible HUD strip and the read-only sealed replay projector/handles;
  automatic collision-event producers and decor-body meshes remain planned.)

**Acceptance:**

- 20 academy↔Chaos transitions produce one live world at a time, ordered
  checkpoint commits, no orphan jobs/checkpoints and identical Academy
  progression fingerprints before/after Chaos. A failed save leaves the
  current world, input and epochs unchanged.
- Same impact on an object produces identical state/event/reaction regardless
  of `MANUAL`/`LEARNING`/`AUTO`; repeated events deduplicate per object and
  generation; chain depth, neighbour count, fragments, colliders, voices and
  retained identities stay within caps. Structural buildings, roads,
  intersections, STOP lines and signal heads are never destructible.
  (PBI 353 pure contract + real `sim.destructible` handle verified by
  `tests/destructible.test.mjs` / `tools/probe-destructible.mjs`; PBI 354
  feedback controller/render/HUD/audio/sealed replay verified by
  `tests/destruction-feedback.test.mjs` / `tools/probe-destruction-feedback.mjs`;
  automatic live collision triggers and decor-body meshes remain planned.)
- `R` with passenger terminates the ride once (`RECOVERED_WITH_PASSENGER`,
  zero revenue, terminal). World reset produces no mission completion, no
  reward grant and no XP change; repeated resets are idempotent. Style restore
  changes only the active profile.
- Low quality reduces fragment presentation only; it never removes gameplay
  objects, events or obstacles. Replay reproduces only recorded destruction/
  reset events with zero simulation, physics, policy, reward or learning
  steps; absent recording means no reaction.
- Closed panels do zero reads/renders, open panels refresh at most at 10 Hz,
  and every HUD/panel text path never promises XP loss or penalty.

### Phase G — V2 extended behaviour and challenges

**Goal:** complete the 80-key behavior catalog and extended challenge content
without breaking V1 progress or access.

**Work:**

- Complete the 80-key parameter registry: 24 core + 56 V2 keys, with explicit
  units, ranges, defaults, evidence semantics and implementation status.
  V1 profiles migrate explicitly to V2: preserve values, units, provenance and
  evidence; fill missing keys with catalog defaults marked
  `DEFAULT`/`CATALOG_DEFAULT`; reserved keys may remain `null`
  `RESERVED_UNSET`; keep `migratedFrom` for exact V1 rollback. Refuse
  post-migration edits not representable in V1. (PBI 355 implements the pure
  80-key catalog metadata, closed validation/estimation boundary and explicit
  document migration/rollback/atomic meta-row commit in
  `src/sim/parameters-v2.js` and `src/core/profile-transfer.js`; R keys remain
  `RESERVED`/unimplemented; PBI 356 adds pure extended-context consumers for
  32 covered R keys in `src/sim/autonomy/v2-contexts.js` + `v2-policy-keys.js`
  with closed refusals/caps and `?test` `sim.v2Contexts` probe handle, while
  the remaining 24 R keys, R estimators/evidence/learning and live wiring
  remain planned; extended challenges are implemented as a foundation by PBI
  357 in `src/sim/challenges-v2.js` and covered by `tests/v2-challenges.test.mjs`.)
- Add extended behaviour contexts: pedestrians, hazards, advanced routing,
  extended signal/yield contexts and service stops, all driven by the same
  profile policy and fixed 120 Hz facts. (PBI 356 implements this as a pure
  module over the real semantic map/lane graph/service zones with a shared
  fail-closed policy for TAXI/CIVILIAN/PLAYER/GENERIC actors, covered by
  `tests/v2-contexts.test.mjs` and `tools/probe-v2-contexts.mjs`; live
  frame-loop/fleet consumption remains planned and no V1 capability depends
  on it.)
- Add 15 extended challenge templates (three each for pedestrians, routing,
  signals, hazards, service) with real V2 keys, authored values/ranges,
  closed threshold derivations, pure evaluators, fail-closed prerequisites and
  explanations linked to observation events. Publish a composed catalog of
  12 + 15 = 27 templates without ID collisions. (PBI 357 implements this
  foundation in `src/sim/challenges-v2.js` with 15 validated templates over
  15 real PBI 356 covered R keys/units/ranges/defaults, closed five-kind V2
  observations, pure deterministic evaluators/preflight/explanations,
  `challenge-catalog-v2` and composed `challenge-catalog-composed-v1`
  preserving V1 templates/rewards/records byte-for-byte, and an explicit
  56-key coverage report with 15 `CHALLENGE_COVERED` and 41
  `NOT_YET_COVERED`/`NO_V2_CHALLENGE_TEMPLATE`; covered by
  `tests/v2-challenges.test.mjs` and `tools/probe-v2-challenges.mjs`.)
- Integrate extended challenges with the existing director/experience/panel
  using the same attempt, reward and record policies. (PBI 357 composes the
  27-template catalog in `src/main.js` director/checkpoint/savefile paths,
  exposes 27 unique read-only template rows in `src/ui/missions-panel.js`, and
  verifies a real V2 offer/accept/evaluate/reward/record flow with no
  duplicate rows or XP loss/debit; live world observation feeders remain
  planned.)

**Acceptance:**

- V1 profiles, campaign progress, unlocks, vehicle access and XP are
  byte-identical before/after running V2 catalogs; all existing taxis remain
  selectable and all existing vehicles drivable (`blockedTaxis = 0`).
- V2 evaluator thresholds derive from the real key/unit; a mismatched unit or
  caller-supplied score/yield field is rejected. No template requires walking
  or a V3 capability.
- Only the 15 keys covered by the V2 challenge catalog are claimed as
  challenge-covered; the remaining V2 keys are reported explicitly as not yet
  covered by challenges, not hidden. (Implemented foundation PBI 357:
  `V2_CHALLENGE_KEY_COVERAGE` lists 15 `CHALLENGE_COVERED` keys with template
  provenance and all 41 remaining R keys as `NOT_YET_COVERED` /
  `NO_V2_CHALLENGE_TEMPLATE`, verified in `tests/v2-challenges.test.mjs` and
  `tools/probe-v2-challenges.mjs`; live observation feeders/R learning remain
  planned.)
- All V1 missions, dailies, challenges and saves continue to load through
  explicit migrations; no silent schema guessing.

**V2 release status (PBI 359, 2026-12-20):** candidate verification PASS with
documented Partial limitations; see [RELEASE_V2.md](RELEASE_V2.md) and the §1
`V2 release verification` row. The V2 catalog/contexts/challenges foundations
and V1 compatibility/migration/rollback are verified on the integrated candidate
(1138/1138 Node tests, 22/22 browser probes, zero console errors), while R
estimators/evidence/learning, live V2 runtime policy/profile/learning
consumption, live challenge observation feeders, 15/56 R-key challenge coverage
(41 explicitly not yet covered; 17 of 32 context keys not challenge-covered)
and V3 walking remain explicit deferred/planned boundaries.

### V3 — Deferred

Walking, character control and vehicle enter/exit are not part of this
roadmap. They require a separate scope decision and must preserve instant
taxi access and all V1/V2 progression if ever added.

## 5. Cross-phase acceptance gates

Every phase must leave the repository in a runnable, verified state:

1. `npm run verify` passes (syntax, imports/exports, banned globals, asset
   references, no unresolved pack references).
2. `npm run docs:map` is run when imports/exports/file headers change, and
   `Docs/CODE_MAP.md` is not edited by hand.
3. `npm run test:smoke` passes; `/?test` loads, the overlay disappears,
   `sim.data().frames` increases and no shader/console errors appear.
4. New deterministic domain tests use fixed ticks, explicit seeds and no real
   clock. Any UI check verifies open/closed read budgets, focus trap, Escape
   restoration, zero global listeners and no XP-loss wording.
5. Cross-domain additions update `src/core/runtime.js` only where state is
   genuinely shared; domain modules remain explicit factories.
6. New assets update packs + manifest through the asset pipeline and
   [ASSETS.md](ASSETS.md); new formats are documented in
   [DATA_FORMATS.md](DATA_FORMATS.md).
7. Every acceptance item in [MISSIONS.md](MISSIONS.md) and
   [PERSISTENCE.md](PERSISTENCE.md) that belongs to the phase has a
   deterministic check or a documented manual/browser probe when hardware
   behavior is involved. Performance claims require measurement; until then
   they remain labelled as proposals.
