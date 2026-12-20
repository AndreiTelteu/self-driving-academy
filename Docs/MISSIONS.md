# MISSIONS.md — Campaign, daily play, progression and challenges

Status: source of truth for the target mission and progression design. The
current base implements only four sprint race routes and best-lap storage
(`src/sim/race.js`). PBI 328 adds the pure mission tracker foundation in
`src/sim/missions.js` (versioned definitions, ACTIVE/COMPLETED/FAILED
instances, objective vocabulary from validated events/ticks, authoritative
tick windows, incident budget, bounded event/reward registries, replay and
attempt identities and verified snapshot/restore; `tests/missions.test.mjs`).
PBI 329 adds the pure progression foundation in `src/sim/progress.js`
(`tests/progress.test.mjs`): idempotent exact micro-XP ledger with fractional
active-time carry and no debit path, versioned levels, active-time window
exclusions, mission reward settlement (`mission-rewards-v1`) with additive
unlocks/base capabilities, bounded registries and verified snapshot/restore.
PBI 330 adds the pure specialised evaluators for comfort, following-style
comparison and STOP/signals in `src/sim/missions/` (`common.js`,
`comfort-objective.js`, `follow-objective.js`, `signals-objective.js`;
`tests/mission-evaluators-1.test.mjs`). PBI 331 adds the remaining pure
specialised evaluators for city-copies-you, changing-a-habit and the fleet
challenge in `src/sim/missions/` (`city-objective.js`, `habit-objective.js`,
`fleet-challenge-objective.js`; `tests/mission-evaluators-2.test.mjs`). PBI 334
adds the pure V1 challenge catalog/evaluators foundation in
`src/sim/challenges.js` (`tests/challenge-catalog.test.mjs`): 12 templates in 6
families, closed objective vocabulary, fail-closed template/catalog/plan/fact
validation, deterministic attempt planning, pure evaluators, named offer
preflight feasibility refusals and the `challenge-daily-bridge-v1` constant.
PBI 333 adds the pure daily mission foundation in `src/sim/daily.js`
(`tests/daily.test.mjs`): explicit IANA timezone/day descriptors with 23/24/25-hour
DST windows, deterministic three-mission generation keyed by
`(playerId, dailyDate, generatorVersion, templateCatalogVersion)` with a
MANUAL-without-learning guarantee and realizable fallbacks, capability
snapshot/drift, live progress/mode/window/incident evaluation,
day-boundary expiry with no offline/backlog XP, rollback/forward rules,
idempotent `dailyRewardId` rewards integrated with PBI 329 and the PBI 334
daily bridge, and verified bounded snapshot/restore.
PBI 335 adds the pure challenge director foundation in
`src/sim/challenge-director.js` (`tests/challenge-director.test.mjs`): closed
offer/instance lifecycle, 120 Hz scheduling/cooldowns/offer window, 8-attempt
cap, PBI 334 preflight integration, read-only offers and free-taxi acceptance
binding a real `rideRequestId`, anti-repetition and bounded history, personal
records with lexicographic rank vectors, family/day rewards integrated with
PBI 329 without negative XP, explicit-timezone day resolution with rollback
handling, fast retry, closed reactions, panel read hooks and verified
snapshot/restore. PBI 332 adds the pure campaign and tutorial layer in
`src/sim/campaign.js` and `src/sim/tutorial.js` (`tests/campaign.test.mjs`,
`tools/probe-campaign.mjs`): the validated 8-stage catalog plus standalone
comfort mission, specialised evaluator gate integration, PBI 329 reward
settlement/XP credit, bounded journal and verified snapshot/restore, and the
separate 5-step tutorial. PBI 350 adds the accessible read-only missions
dialog in `src/ui/missions-panel.js` (`tests/missions-ui.test.mjs`,
`tools/probe-missions-ui.mjs`, `F4` hotkey/pause row): campaign/tutorial, three
daily missions, progress/XP and challenge sections projected from the real
read models over in-memory domain instances composed in `src/main.js`, with
native intent buttons reporting real refusal/duplicate codes, closed zero work
and <=10 Hz open refresh. PBI 351 adds the pure ACADEMY/CHAOS session
foundation in `src/core/sessions.js` (`tests/sessions-chaos.test.mjs`):
orthogonal `SessionKind`/control-mode capability parity, isolation gates
blocking Academy XP/daily/campaign/economy writes from Chaos or foreign
sessions, null-absent session-slot validation with duplicate-ownership
refusal and separated reports, checksummed decor snapshots bound to
`sessionId`/`worldEpoch`, independent first-entry Chaos profile copy with
zero progression transfer, explicit style-copy transfer back through the
`learningEpoch` barrier and a single-active-world checkpoint-backed session
switcher with `SAVE_FAILED` rollback, job/epoch invalidation and orphan
audits. PBI 352 adds the pure separate operation composition in
`src/core/session-operations.js` (`tests/recovery-reset.test.mjs`):
validated safe-point recovery (`NO_SAFE_POINT`, one controlled vehicle, zero
ticks to mobility, Academy passenger ride closed once as terminal
`FAILED`/`RECOVERED_WITH_PASSENGER` with zero net revenue and one
service/review application, idempotent second `R`, `XP_WITHDRAWN`/
`PROGRESS_MUTATED` guards), fresh-city keep-style reset (prepare/stage,
durable `SCENARIO_RESET` checkpoint before world commit, once-only activity
closure with `SCENARIO_RESET`, `WORLD_RESET` job invalidation, world/learning/
economy epoch increments, paused/`AUTO` launch, preserved profile/XP/daily/
rewards/mission progress and prior economy series, replay discontinuity,
failed prepare/commit rollback and idempotent repeat) and barrier-only style
restore (`PENDING`/`TICK_NOT_REACHED`, `COMMITTED`, `ALREADY_ACTIVE` no second
barrier, failure writes nothing, world/decor/progress untouched, old-generation
late results refused), all over injected real PBI 296/291/316/321/322/323/
324/329/333/335/337/340/345/351 ports with structural side-effect counters.
Live world-event and durable persistence wiring for these systems remain
**Planned**. Proposed modules are marked `proposed: src/...`.

Authoritative ticks are 120 Hz. All tick windows and cooldowns below are
expressed at 120 Hz; real-time values are marked seconds/milliseconds.
Numeric values labelled *calibration proposal* are not measured truths.

Related: [PRODUCT.md](PRODUCT.md), [ROADMAP.md](ROADMAP.md),
[PERSISTENCE.md](PERSISTENCE.md), [ARCHITECTURE.md](ARCHITECTURE.md).

## 1. Ownership and principles

| Concern | Proposed owner | Rule |
| --- | --- | --- |
| Validated facts | `proposed: src/sim/events.js` | Events carry stable ID, authoritative tick, session/world/learning identity and entity IDs. Only validated simulation facts feed missions. |
| Mission definitions/tracker/rewards | `src/sim/missions.js` (implemented foundation, PBI 328) and `src/sim/progress.js` (implemented foundation, PBI 329) | Stable definition IDs/versions, instances, objective progress, failure reasons, idempotency registries; mission reward settlement (`mission-rewards-v1`), additive unlocks and XP credit rows. |
| Daily missions | `src/sim/daily.js` (implemented foundation, PBI 333); read-only panel in `src/ui/missions-panel.js` (PBI 350) | Calendar, deterministic set generation, live daily progress, family/day reward identity; live event/persistence wiring remains planned. |
| XP and levels | `src/sim/progress.js` (implemented foundation, PBI 329) | Separate `PlayerProgress` micro-XP ledger, versioned levels, active-time accounting; never embedded in `DrivingProfile`. |
| Challenges | `src/sim/challenges.js` (implemented catalog/evaluators/preflight foundation, PBI 334), `src/sim/challenges-v2.js` (implemented PBI 357: 15 V2 extended templates in five families, closed V2 validation/evaluators/preflight, composed 12+15=27 catalog and explicit 56-R-key coverage report), `src/sim/challenge-director.js` (implemented director foundation, PBI 335), read-only panel in `src/ui/missions-panel.js` (PBI 350; PBI 357 template rows) | Catalog, objective vocabulary, pure evaluators, planning and named preflight refusals; director/offers/lifecycle, personal records and reactions; direct V1/V2 offers/evaluation/records/rewards work in the composed in-memory director; live world observation feeders remain planned. |
| Free play/Chaos | `src/core/sessions.js` (implemented foundation, PBI 351: `SessionKind`/capability parity, isolation gates, session slots/decor snapshots, independent profile copy, explicit style-copy barrier transfer, checkpoint-committed world switch with rollback/job invalidation/audits; live `main.js`/UI composition remains planned), `src/sim/destructible.js` (implemented pure foundation, PBI 353: layout-derived play zones/objects, state machine, impacts/obstacles/structural exclusions, events/chains/caps, fragments, feedback descriptors, checksummed decor snapshot/restore, PBI 340 checkpoint slot and PBI 352 reset adapters, sealed replay read path; composed explicitly in `src/main.js` as `sim.destructible`), `src/sim/destruction-feedback.js` (implemented pure controller/projector, PBI 354: bounded material feedback/audio plans, cosmetic fragments/shock rings, HUD plan and sealed replay projection), `src/world/destruction-fx.js` (PBI 354 pooled instanced fragments/shock rings), `src/ui/destruction-hud.js` (PBI 354 accessible status strip) and `src/fx/sound.js` (PBI 354 procedural material impact voices on the existing AudioContext) | Session kinds, profile copy, accounting isolation, checkpoint switching; destructible decor zone generation, physics/state/events, procedural feedback/render/HUD and sealed replay projection; live automatic collision-driven impact producers remain planned |
| Destructible world | `src/sim/destructible.js` (implemented pure deterministic runtime, PBI 353; `tests/destructible.test.mjs`, `tools/probe-destructible.mjs`) | Decor state, play zones, impulses, structural exclusions, obstacle queries, feedback/replay descriptors. |
| UI | `src/ui/missions-panel.js` (implemented, PBI 350: single accessible read-only campaign/tutorial/daily/progress/challenge dialog, semantic progress bars, real intent ports and refusal/duplicate status, closed zero work and <=10 Hz open refresh; live event/persistence wiring remains planned); proposed mission/daily/progress/challenge micro-frontends are covered by the single `missions` dialog | Read-only projections; hosts perform actions through intent ports. |

Cross-cutting rules:

- Mission evaluators have no wall clock, DOM, renderer, profile store,
  learning job or `Math.random` dependency. They consume authoritative ticks,
  validated events and real evaluator outputs.
- HUD text, rendered frames, camera visibility and caller-supplied scores are
  never inputs.
- Mission outcome, style fidelity and service consequences remain separate
  results. No evaluator compresses them into one “good driver” score.
- Failure, refusal, incident, low revenue/rating, missed day, style reset and
  world reset never remove XP, lower level or erase learned profiles/rewards.
- Mission starts and replays are host decisions. Panels display replay policy
  and attempt state but never start, settle or reset by themselves.
- Only the player seat or a vehicle in an active `MANUAL`/`LEARNING` segment
  contributes to the player's campaign service objectives. AI taxi rides do
  not complete the player's campaign.
- Resets may close activities once with `SCENARIO_RESET`, but resets never
  grant a mission completion or reward.

## 2. Campaign and tutorial

### 2.1 Campaign stages

The campaign has exactly 8 stable mission IDs. Definition flags include
`missionId`, `version`, title, objectives, rewards, replay policy, evaluation
window in ticks, incident budget and prerequisites. `campaign-1-first-taxi`
starts available; each later stage unlocks after the previous real completion
settles. A failed mission is not auto-retried; the host may replay it when
allowed.

| Stage | Mission ID | Required real progress condition |
| --- | --- | --- |
| 1 | `campaign-1-first-taxi` | Select any taxi, switch to `MANUAL`, complete a real ride (`DROPOFF`). |
| 2 | `campaign-2-first-demonstration` | Close a `LEARNING` segment with at least one data-supported justified parameter delta and observe its publication/activation in the fleet. `NO_CHANGE` or `REJECTED` does not satisfy. |
| 3 | `campaign-3-following-distance` | Demonstrate two distinct following styles in authored comparable contexts and identify a measured difference between their profiles (`SEPARATED`). |
| 4 | `campaign-4-stops-and-signals` | Meet relevant STOP/signal opportunities: two full stops of at least 1.5 s each, zero attributable violations, plus inspect the learned behavior. |
| 5 | `campaign-5-passenger` | Complete a ride with a passenger and pass the explicit comfort objective (separate from style fidelity). |
| 6 | `campaign-6-city-copies-you` | Run a full-fleet scenario and inspect the effects of the player's published style; coverage must be complete and at least one terminal ride exists. |
| 7 | `campaign-7-changing-a-habit` | Create a new published version from repeated demonstrations and compare two profile versions (base and new trend). |
| 8 | `campaign-8-fleet-challenge` | Complete a full-fleet service scenario with displayed service objectives, comfort, exact fleet fidelity and an incident budget (0 for stage 8). |

**Stage 5 catalog note.** `campaign-5-passenger` is the campaign stage 5 ID.
The same comfort objective is also hosted as standalone mission
`campaign-5-comfort-ride` in namespace `campaign:comfort`: it requires one
`DROPOFFS` (target 1) plus the explicit comfort gate, and is not a ninth
campaign stage. Both use the single comfort evaluator in §4.1 and share KPI
ride aggregates when available.

**Implemented contract (PBI 332).** `src/sim/campaign.js` exports the frozen
`CAMPAIGN_CATALOG`/`CAMPAIGN_STAGES`/`CAMPAIGN_DEFINITIONS` (8 stable stage IDs
in order, definition version 1), the standalone `CAMPAIGN_COMFORT_DEFINITION`
(`campaign-5-comfort-ride`, namespace `campaign:comfort`, prerequisites `[]`,
included in `CAMPAIGN_ALL_DEFINITIONS` but not a stage), and
`createCampaignCatalog({ definitionVersion })` for a new authored definition
version (distinct catalog digest and reward identities). Every definition is
validated by PBI 328 `validateMissionDefinition`; stage 3 and stage 7 declare
`replay.profileSource: 'SNAPSHOT'` with non-null `snapshotId`/`scenarioId`
(`follow-authored-scenarios-v1` and `habit-history-v1`), all other stages and
the standalone comfort mission use `CURRENT` with null snapshot/scenario.
Unspecified window/incident-budget values are calibration proposals: windows
14,400 ticks (stages 1), 86,400 ticks (stages 2–4, 6–7), 28,800 ticks (stage 5
and standalone comfort) and 43,200 ticks (stage 8, six minutes at 120 Hz);
incident budgets 3 (stages 1–2), 2 (stages 3–7 and standalone comfort) and 0
(stage 8). Authored XP rewards are calibration proposals (100/150/200/200/200/
250/250/300 XP for stages 1–8; 150 XP standalone comfort), each reward
descriptor resolved through PBI 329 `createMissionRewards` with identity
`missionRewardId(namespace, missionId, definitionVersion, 'xp')`.
`createCampaign({ namespace?, tick?, definitionVersion?, progress? })` composes
one real PBI 328 tracker and one real PBI 329 reward ledger. Objectives/gates:
stage 1 `MANUAL_DROPOFFS` (target 1, mode `MANUAL`) plus `MANUAL_TAXI_RIDE`
(real `observeTaxiSelection` of `driverKind: 'TAXI'` with selection tick <=
dropoff tick); stage 2 `LEARNING_ACTIVATIONS` (target 1) plus
`learning-demonstration-proof-v1` (`evaluateLearningDemonstration`: closed
eligible `LEARNING` segment, `JUSTIFIED` delta with non-empty data-supported
`changes`, `PUBLISHED`, fleet `APPLIED`; the publication version must also be
observed by a real `PROFILE_ACTIVATE` event; `NO_CHANGE`, `REJECTED`,
unpublished or unactivated proofs return `NO_PROGRESS`); stage 3
`DISTINCT_PROFILE_VERSIONS` (target 2) plus `follow-objective-v1` (`SEPARATED`);
stage 4 `FULL_STOPS` (target 2, threshold 1.5) plus `signals-objective-v1`
(`PASSED`) plus a `LEARNED_BEHAVIOR` inspection observation; stage 5 `DROPOFFS`
(target 1) plus `comfort-objective-v1` (`PASSED`) (standalone comfort mission
has the same objective/gate); stage 6 `LEARNING_ACTIVATIONS` (target 1) plus
`city-objective-v1` (complete coverage and >= 1 terminal ride) plus a matching
`FLEET_EFFECTS` inspection whose `profileVersionId` equals the city result;
stage 7 `DISTINCT_PROFILE_VERSIONS` (target 2) plus `habit-objective-v1`
(`REPLACED`, >= 2 compared versions); stage 8 `DROPOFFS` (target 1) plus
`fleet-objective-v1` (`SUCCESS`, matching definition version/attempt/window
and budget 0). Evaluator results are re-verified by their own gate helper and
must be frozen with `ok: true` and zero read-only side effects; evaluator
schemas/mission/attempt/definition mismatches fail closed. Controller API:
`start`, `replay`, `advance`, `ingestEvent`, `observeTaxiSelection`,
`observeInspection`, `submitEvaluation`, `abandon`, `reset`, `readModel`,
`getStage`, `rewardProgress`, `rewardRows`, `unlocks`, `getGrantedReward`,
`isRewardGranted`, `hasCapability`, `journal`, `snapshot`, `restore`, `stats`.
Stage 1 is available and each later stage unlocks only after the previous
stage completed and settled; locked stages, unknown fields and score/HUD/slider
fields (e.g. `forceComplete`, `styleScore`, `hudText`, `slider`, `camera`) are
refused; there is no force-complete/skip API. A tracker completion whose gate
evidence is missing awaits the gate until `deadlineTick` and then fails with
`GATE_DEADLINE_EXPIRED`; tracker window expiry fails with
`EVALUATION_WINDOW_EXPIRED`; incident budget excess fails with
`INCIDENT_BUDGET_EXCEEDED`. Failed attempts are recorded with PBI 329
`recordAttemptFailure` and never erase XP, granted rewards or completed stage
flags; scenario `reset` closes only active attempts with `SCENARIO_RESET`.
Replaying a completed stage creates the next attempt identity (<= 8 attempts),
settles `NO_REWARD`/`REWARD_ALREADY_GRANTED` and grants no second reward or XP.
When `progress` (a real PBI 329 `PlayerProgress`) is provided, each granted XP
reward row is credited once through `creditMission({ rewardLedger, rewardIdentity })`;
replays/reloads add no new XP ledger rows. Evidence is bounded (16 selections/
dropoffs/activations/inspections per attempt, 8 attempts/mission, 256
`SETTLE`/`RESET` journal operations with catalog digest). `snapshot` stores the
real tracker/rewards snapshots plus campaign attempts/gates/journal/counters;
`restore` validates catalog digest, identities, tracker/rewards snapshots,
cross-checks attempts/failures/completions/journal, rejects stale ticks,
forged fields, mismatched rows and reward/completion regressions atomically,
and never mutates state on failure.

### 2.2 Tutorial

The tutorial is separate from the campaign and from learning.

- Stable ID: `tutorial-first-taxi-controls`; instance identity derives from
  `(namespace, tutorialId, attempt)`.
- Five fixed ordered steps: `SELECT_TAXI`, `MODE_MANUAL`, `MODE_LEARNING`,
  `MODE_AUTO`, `COMPLETE_RIDE`.
- A step advances only on its real fact:
  - taxi selection of kind `TAXI`;
  - accepted mode projection containing mode and `learningEligible`;
  - real `PICKUP` and `DROPOFF` events for the selected taxi with the same
    ride.
- The tutorial produces no learning. The host marks segments ineligible while
  the tutorial is unfinished (`learningEligible = false`); a `LEARNING`
  observation with `learningEligible = true` or `null` is refused for every
  step and counted in `refusedLearning`. The tutorial has no API to create a
  job, version or profile; any observed `PROFILE_ACTIVATE` is evidence only,
  never progress.
- Any taxi can be selected in any step. Selecting another taxi preserves
  satisfied steps and clears only the active ride. A civilian selection is
  `NOT_A_TAXI`; taxi selection in another step is `IGNORED` with
  `WRONG_STEP`, not a refusal.
- `COMPLETE_RIDE` requires a real `PICKUP` then `DROPOFF` for the selected
  taxi; a dropoff with another taxi, without boarding or with another ride ID
  is refused with a closed reason.
- States: `ACTIVE`, `PAUSED`, `COMPLETED`. `completedBy` is `PLAY` or `SKIP`.
  `skip` marks the current step or all remaining steps; pause freezes progress
  (observations return `TUTORIAL_PAUSED`); resume continues from the retained
  step. Ticks are monotone; older ticks are discarded.
- Limits: 5 steps, 4 evidence IDs per step, one live instance.
- Panel: native buttons for Pause, Retry, Skip step, Skip tutorial; no global
  listeners; input keys remain game keys. Writes are throttled to 10 Hz,
  except immediate step/state changes.

**Implemented contract (PBI 332).** `src/sim/tutorial.js` exports
`createTutorial({ namespace?, tutorialId?, tick? })`, `tutorialInstanceId`,
`validateTutorialSnapshot`, `TUTORIAL_STEPS`, `TUTORIAL_STATES`,
`TUTORIAL_REASONS`, `TUTORIAL_LIMITS` and version/snapshot constants. The
closed observation shapes are `observeTaxiSelection({ vehicleId, driverKind,
tick })`, `observeMode({ vehicleId, mode, learningEligible, tick })`,
`observeRideEvent({ type, rideId, vehicleId, eventId?, tick })` and
`observeProfileActivate({ profileVersionId, tick })`; unknown, score/HUD and
presentation fields are refused. Statuses are `ACCEPTED`, `IGNORED`,
`REFUSED`, `DUPLICATE`, `EVIDENCE_ONLY` and `DISCARDED`; a real fact belonging
to another step returns `ok: true` with `IGNORED`/`WRONG_STEP` (not a refusal)
while taxi selection still updates the selected taxi and clears only the active
ride on a change. A civilian selection refuses `NOT_A_TAXI`. Any `LEARNING`
mode observation with `learningEligible: true` refuses
`LEARNING_ELIGIBLE_REFUSED` or with `null` refuses
`LEARNING_ELIGIBILITY_NULL_REFUSED`, increments `refusedLearning` for every
step and never advances. `observeRideEvent` refuses `WRONG_TAXI`,
`WITHOUT_BOARDING` and `RIDE_MISMATCH` closed. `pause` freezes observation
progress (`TUTORIAL_PAUSED`), `resume` continues from the retained step,
stale ticks return `DISCARDED`/`STALE_TICK`, and `skipStep`/`skipTutorial` mark
steps `SKIPPED` and complete with `completedBy: 'SKIP'` (a fully played run is
`'PLAY'`). `retry` creates the next `tutorialInstanceId` (attempt cap 8,
calibration proposal) and resets steps/taxi/ride; `start` creates attempt 1 and
refuses a second live instance. `readModel`, `snapshot`, `restore` and `stats`
are frozen and bounded; snapshot restore verifies identity, step order/status
consistency, evidence uniqueness/limit, completion facts and tick monotonicity
atomically. The module exports no learning job/profile/version API and reports
structural zero profile/job/XP writes. Verified in `tests/campaign.test.mjs`
and `tools/probe-campaign.mjs`.

## 3. Mission schema, lifecycle and idempotency

`Status: Partial` — PBI 328 implements the pure foundation in
`src/sim/missions.js` (`tests/missions.test.mjs`): versioned closed definition
validation, `ACTIVE`/`COMPLETED`/`FAILED` instances with stable
`(namespace, missionId, attempt)` identities, the eight objective types
computed only from validated events/ticks (mode/learning eligibility/zone
filters, strict FULL_STOP threshold, per-vehicle CLEAN_DROPOFF tracking),
authoritative `advance(tick)` windows and expiry, incident budget from real
`COLLISION` events, replay/attempt limits, bounded event-identity and reward
registries (idempotent at most once, preserved across `reset`) and verified
snapshot/restore rejecting forged identities, definition/catalog versions,
skipped attempts and stale ticks. PBI 329 implements reward settlement and
additive unlocks in `src/sim/progress.js` (`createMissionRewards`,
`validateMissionRewardsSnapshot`). Specialised evaluators for §4 exist as pure
modules in `src/sim/missions/` (PBI 330 and PBI 331); the stage catalog and
tutorial orchestration exist in `src/sim/campaign.js` and `src/sim/tutorial.js`
(PBI 332); daily/challenges foundations are noted above; UI and live
persistence wiring remain planned.

### 3.1 Definition and instance

A mission definition contains at least: stable mission ID, definition version,
title/localized text keys, objectives (types, targets, thresholds, zones),
rewards, `replay` policy, `windowTicks`, `incidentBudget` and prerequisites.

- Instances have a stable identity derived from
  `(namespace, missionId, attempt)` and state `ACTIVE`, `COMPLETED` or
  `FAILED`.
- Failure reasons are closed: `EVALUATION_WINDOW_EXPIRED`,
  `INCIDENT_BUDGET_EXCEEDED`, `SCENARIO_RESET`, `PLAYER_ABANDONED`.
- `advance(tick)` is the authoritative clock. Evaluation windows are measured
  in authoritative ticks. A terminal event arriving after the deadline cannot
  complete the mission.
- The incident budget counts real `COLLISION` events. Exceeding it fails the
  instance without reward.
- Completion is automatic when all objectives reach their thresholds. A
  terminal instance does not accept further progress.
- `start` creates the first/next attempt. `replay` starts the next attempt on
  a terminal instance and resets objectives to zero. A definition declares
  `replay.profileSource` as `CURRENT` or `SNAPSHOT`, plus `snapshotId` and
  `scenarioId`; the tracker reports the policy but never loads or alters
  profiles. Profile application remains the learning/activation pipeline's
  job.
- Tracker snapshot/restore preserves progress and both idempotency registries;
  forged identity, version, skipped attempt or old tick is rejected.

### 3.2 Idempotency and limits

Two bounded registries are explicit:

1. **Event identity registry:** `eventId` plus payload fingerprint. A second
   delivery returns `DUPLICATE` and changes nothing; reusing an `eventId`
   with a different payload is refused.
2. **Reward registry:** reward identity
   `missionRewardId(namespace, missionId, definitionVersion, rewardId)`,
   separate from event identity.

`reset` preserves both registries so a scenario reset cannot make a reward
payable twice.

Fixed limits:

- 8,192 event identities and 1,048,576 UTF-16 code units in the event
  registry.
- 4,096 reward identities.
- 16 active mission instances and 64 retained instances.
- 8 attempts per mission.
- 16 recent event IDs retained per instance.

### 3.3 Objective vocabulary

Objectives are computed only from validated events and their real values:

| Objective type | Source / predicate |
| --- | --- |
| `DROPOFFS` | `DROPOFF` events matching the declared mode/prerequisites. |
| `MANUAL_DROPOFFS` | `DROPOFF` after a real `MANUAL_START` for the same vehicle/ride interval. |
| `CLEAN_DROPOFFS` | `DROPOFF` with no `COLLISION` since that vehicle's previous `DROPOFF` (or since the declared start boundary). |
| `LEARNING_ACTIVATIONS` | Real `PROFILE_ACTIVATE` events. |
| `DISTINCT_PROFILE_VERSIONS` | Distinct activated profile version IDs from real activations. |
| `FULL_STOPS` | `FULL_STOP` whose `durationS` exceeds the declared threshold. |
| `LANE_CHANGES` | `LANE_CHANGE_COMPLETED`. |
| `LEADER_ACQUIRED` | `LEADER_ACQUIRED`. |

Core simulation event vocabulary consumed by missions:
`PICKUP`, `DROPOFF`, `MANUAL_START`, `MANUAL_END`, `COLLISION`,
`PROFILE_ACTIVATE`, `LEADER_ACQUIRED`, `LANE_CHANGE_COMPLETED`, `FULL_STOP`,
`SIGNAL_CHANGED`, `STOP_APPROACH`, `STOP_LINE_CROSSED`, plus challenge
observation facts in §7.1. Missions that require real passenger/rating
aggregates read the shared KPI/comfort read models, not a second calculation.

## 4. Specialised evaluators

All evaluators below are structurally read-only: `profileWrites: 0`,
`learningJobs: 0`; they do not create versions, load profiles or grant XP.

`Status: Partial` — PBI 330 implements the pure evaluator contracts for
§4.1–4.3 in `src/sim/missions/` (`common.js`, `comfort-objective.js`,
`follow-objective.js`, `signals-objective.js`; `tests/mission-evaluators-1.test.mjs`),
and PBI 331 implements §4.4–4.6 in `src/sim/missions/`
(`city-objective.js`, `habit-objective.js`, `fleet-challenge-objective.js`;
`tests/mission-evaluators-2.test.mjs`). Every result is deeply frozen with
`readOnly: true`, `profileWrites: 0`, `learningJobs: 0`, `xpWrites: 0`,
`fleetWrites: 0`, `sideEffects` and a `gate`/`gateReason`; style/HUD/score and
camera/renderer input fields are refused. Results carry `observationLinks` over
the closed observation-event vocabulary (including `CHECKPOINT_REACHED`,
`FULL_STOP`, `DROPOFF`, `INCIDENT`, `PROFILE_ACTIVATE` and `COMFORT_SAMPLE`)
and link only to real consumed facts. Campaign/tutorial gate integration is
implemented in `src/sim/campaign.js` (PBI 332); live main-loop wiring remains
planned.

### 4.1 Comfort objective — schema `comfort-objective-v1`

- Thresholds are fixed mission constants sourced from the parameter registry
  defaults: `comfort_deceleration.default = 2 m/s²` and
  `acceleration_jerk.default = 2 m/s³`. They are published through
  `COMFORT_THRESHOLD_SOURCE`; any other source is refused. Comfort is not a
  learnable/profile key and is not adjustable by sliders or read from the
  active profile at runtime.
- Evaluated only while a passenger is aboard, from the real ride cycle:
  passenger aboard in `TO_DROPOFF`/`DROPOFF`, not aboard in
  `TO_PICKUP`/`PICKUP`. Segment `controlMode` and `learningEligible` are fixed
  at segment open.
- Maximum window: 14,400 ticks = 120 s at 120 Hz. Minimum 8 usable
  acceleration intervals.
- Inputs come from real tick telemetry sampled at 120 Hz and real artifact
  exclusion windows. Acceleration is `Δv / Δt` per interval; jerk is derived
  between consecutive acceleration intervals. Threshold comparisons use
  tolerance `1e-9 m/s²`.
- Excluded spans (teleport/recovery/collision/pause artifact windows) are
  inclusive on both ends. Samples inside a span are excluded; any
  acceleration interval crossing a span is removed. Teleports, collisions and
  pauses remain visible as excluded evidence counters but cannot by themselves
  produce a comfort violation.
- States: `PASSED`, `FAILED`, `NO_PASSENGER`, `INSUFFICIENT_DATA`,
  `WINDOW_EXCEEDED`. Failure reasons: `ACCELERATION_LIMIT`, `JERK_LIMIT`,
  `BOTH_LIMITS`.
- Result reports acceleration/jerk peaks, mean `|a|`, sample count, overrun
  counts, segment facts and exclusion counters.
- Comfort is separate from style: `styleFidelity: NOT_USED`,
  `styleScoreUsed: false`; any style-score input field is rejected. Only
  `PASSED` completes a comfort mission gate.
- Limits: 20,000 samples, 64 artifact windows, 16 segments, 64 excluded spans,
  identity length ≤ 256 UTF-16 code units.
- **Implemented contract (PBI 330):**
  `evaluateComfortObjective({ segments, artifactWindows?, exclusionWindows?,
  thresholds?, thresholdSource? })` returns the frozen `comfort-objective-v1`
  result with `state`, `reason`/`failureReason`, thresholds and tolerance,
  acceleration/jerk peaks and mean `|a|`, sample/interval counts, overrun
  counts, per-segment facts (`controlMode` and `learningEligible` recorded,
  never used as filters), exclusion counters (`byKind` `TELEPORT`/`RECOVERY`/
  `COLLISION`/`PAUSE`), `observationLinks` (`COMFORT_SAMPLE`),
  `styleFidelity: 'NOT_USED'`, `styleScoreUsed: false` and `gate`.
  `comfortObjectiveGate(result)` returns `PROGRESS` only for `PASSED`.
  Segments require `segmentId`, `rideId`, `ridePhase`, `controlMode`,
  `learningEligible`, `startTick`, `endTick` and strictly increasing
  tick-stamped `samples`; thresholds may only repeat the catalog defaults and
  `COMFORT_THRESHOLD_SOURCE`. Missing/partial/invalid inputs, overrides, style
  scores and presentation fields return `ok: false` with a closed refusal code.

### 4.2 Following-style comparison — schema `follow-objective-v1`

- Compares exactly two distinct profile IDs on authored, known contexts.
- Four scenarios: speeds 4, 8, 12 and 20 m/s with authored gap distances 12,
  14, 16 and 30 m; each scenario has its own leader.
- For every observation, both styles must encounter identical observed facts
  (ego speed, leader speed, leader ID). The comparison requires the same
  scenario IDs and same observation count per scenario in both profiles; a
  foreign context is refused, not silently compared.
- Result states: `SEPARATED`, `IDENTICAL`, `UNIDENTIFIED`. Separation:
  `HEADWAY` (slope differs only), `MINIMUM_GAP` (intercept differs only),
  `BOTH`, `NONE` or `UNIDENTIFIED`.
- Tolerances: 0.1 s time headway and 0.5 m minimum gap.
- Campaign gate completes only on `SEPARATED` (`PROGRESS`). `IDENTICAL`
  reports `PROFILE_VALUES_MATCH`; `UNIDENTIFIED` preserves the estimator's
  reason. A single-speed scenario set at 8 m/s must return `UNIDENTIFIED`
  with `SINGLE_SPEED_CANNOT_IDENTIFY`, never a guessed split.
- `desiredGapM` comes from the real policy; headway slope and minimum-gap
  intercept are derived by the real following estimator, not reimplemented in
  the mission.
- Limits: 6 scenarios, 2 profiles, 8 observations per scenario, 32 per
  profile, identity ≤ 256 UTF-16 code units.
- **Implemented contract (PBI 330):**
  `evaluateFollowObjective({ profiles, scenarios? })` takes exactly two profile
  entries `{ profileId, profileVersionId?, profile, observations }` (published
  profile versions validated with `readFollowingParameters`) and optional
  authored scenarios (default `FOLLOW_AUTHORED_SCENARIOS`: 4/8/12/20 m/s with
  12/14/16/30 m gaps and distinct leaders). Observations reference a scenario
  and may only repeat identical facts; every observation is evaluated through
  `evaluateFollowing` and both `following_time_headway`/`following_min_gap`
  estimators. The frozen result reports fitted profiles, deltas, `separation`,
  `state`, `reason` (`PROFILE_VALUES_MATCH`, `SINGLE_SPEED_CANNOT_IDENTIFY` or
  the preserved estimator reason), `observationLinks` (`LEADER_ACQUIRED`) and
  `gate`; `followObjectiveGate(result)` returns `PROGRESS` only for
  `SEPARATED`. Missing/partial data, non-distinct profiles, mismatched/foreign
  contexts and limits return `ok: false` with a closed refusal code.

### 4.3 STOP and signals — schema `signals-objective-v1`

- Objective: two full stops of at least 1.5 s each and zero attributable
  violations. A real `FULL_STOP` shorter than 1.5 s remains a real
  `FULL_STOP` but does not satisfy the objective; the result reports
  `INSUFFICIENT_FULL_STOPS` rather than converting it into a violation.
- A violation has two observable halves: the real opportunity outcome is a
  certain `FAILURE`, and the episode enters the corresponding learned
  estimator. `RED_CROSSED` links to `red_stop_probability`;
  `STOP_LINE_CROSSED` links to `stop_full_probability`.
  `SignalConsequence` reports the same estimator value, never recalculates it
  and never publishes a profile.
- Non-violations:
  - A traffic-forced stop (`cause` `LEADER`, `QUEUE` or `BLOCKED`) is a real
    opportunity failure but an `EXTERNAL_CONSTRAINT` eligibility window. The
    mission reports `TRAFFIC_STOP` and excludes it from the
    `stop_full_probability` denominator.
  - A blocked green (`BLOCKED_GREEN`, source `FOLLOWING_QUEUE`) is an
    `EXTERNAL_CONSTRAINT`; `respond` refuses it, `reaction.applicable = false`
    and its delay is not included in `green_start_delay`.
- Closed verdict vocabulary: `VIOLATION`, `COMPLIANT`, `TRAFFIC_STOP`,
  `BLOCKED_GREEN`, `EXTERNAL_CONSTRAINT`.
- Explanations cover every case: `RED_HELD`, `RED_CROSSED`,
  `STOP_LINE_HELD`, `STOP_LINE_CROSSED`, `GREEN_RELEASED`, `GREEN_MISSED`,
  `TRAFFIC_STOP_NOT_VIOLATION`, `BLOCKED_GREEN_NOT_VIOLATION`,
  `EXTERNAL_CONSTRAINT_NOT_VIOLATION`.
- Contradictory, duplicate, foreign-window or foreign-opportunity inputs and
  accepted reactions on constrained windows are refused.
- Limits: 32 episodes per run, identity ≤ 256 UTF-16 code units.
- **Implemented contract (PBI 330):**
  `evaluateSignalsObjective({ episodes, fullStops?, estimators? })` pairs each
  certain `RESOLVED` `STOP`/`RED`/`GREEN` opportunity record with its matching
  eligibility window (identity fields matched field-by-field; foreign,
  duplicate and contradictory records refused). The frozen result reports
  `state` (`PASSED`/`FAILED`/`INSUFFICIENT_FULL_STOPS`), `counts`, per-episode
  verdicts/explanations, `violations` with `SignalConsequence` copying the
  exact supplied estimator value (`recalculated: false`, no publication),
  `fullStops` qualification (`durationS >= 1.5`), `estimatorCoverage`
  (traffic stops excluded from the `stop_full_probability` denominator),
  `greenReactions`, `observationLinks` (`FULL_STOP`) and
  `validatedOpportunities`; `signalsObjectiveGate(result)` returns `PROGRESS`
  only for `PASSED`. Any attributable violation fails the objective even when
  full-stop totals are met. Missing estimator values, non-learning eligible
  failures and accepted reactions on constrained windows fail closed.

### 4.4 City copies you — schema `city-objective-v1`

- Evaluates the **whole fleet** with the player's profile, using real fleet
  registry/class/control-mode entries, applied profile versions, versioned
  parameter values and terminal rides. The camera set is observation only: an
  off-screen vehicle is *invisible*, never *excluded*. Coverage is
  `complete: true` and `omittedVehicles: 0` by construction.
- Exposure is measured in planned service seconds of real ride requests/rides
  (`totalCostSeconds`), not screen time. Failed rides count as exposure
  because the taxi was still exposed to the city. The result reports visible/
  invisible service seconds and ride proportions, and how many invisible taxis
  actually served.
- Fidelity compares every applied version parameter to the player's published
  value key-by-key with tolerance `1e-9`: `EXACT` (all match), `PARTIAL` (some
  match), `NONE` (none match).
- Consequences read only real ride outcomes: `HARMFUL` when attributable
  failures exist (`TAXI_DAMAGED`, `TAXI_BLOCKED`), `NO_SERVICE` when nothing
  was delivered, `CLEAN` otherwise.
- Imitation and consequences are never offset or combined. A risky profile can
  be `EXACT` + `HARMFUL`; a partially updated fleet can be `PARTIAL` + `CLEAN`.
- Campaign gate requires the full-fleet scenario to run and at least one
  terminal ride (`NO_RIDES` otherwise); it does not require good style.
- Input is refused if vehicle counts do not match the registry, any applied
  version belongs to another profile or key set, a ride belongs to an
  unevaluated taxi, activation identity differs from the player's version, or
  an extra visible ID is not in the fleet.
- Limits: 70 vehicles, 1,024 rides, 96 parameters per version, evaluation
  window 10,368,000 ticks = 24 h at 120 Hz.
- **Implemented contract (PBI 331):**
  `evaluateCityObjective({ context, profile, versions, fleet, observation,
  activation, rides })` returns the frozen `city-objective-v1` result. `context`
  (`sessionId`, `worldEpoch`, `learningEpoch`) binds the activation and optional
  ride epoch/tick facts; profile/version facts may be minimal
  `{ profileId, versionId, parameters }` or full checksum-verified immutable
  store records. `fleet` carries declared `taxis`/`civilians` counts and every
  vehicle (`vehicleId`, `driverKind`, `classId`, `controlMode`,
  `appliedProfileVersion`); `observation` carries `windowTicks` (max
  10,368,000) and the camera-only `visibleVehicleIds`; `activation` requires
  the player's exact profile/version, complete `vehiclesUpdated` count and
  matching epoch context; `rides` are terminal (`COMPLETED`/`FAILED`/
  `CANCELLED`) facts with `totalCostSeconds` and optional epoch/tick context.
  The result reports `coverage`, `fidelity` (`EXACT`/`PARTIAL`/`NONE`,
  `matchedFraction`, per-parameter deviations, version adoption),
  `exposure` (visible/invisible seconds and ride fractions, invisible served
  taxis), `consequences` (`CLEAN`/`HARMFUL`/`NO_SERVICE` with attributed
  `TAXI_DAMAGED`/`TAXI_BLOCKED` counts and visible/invisible splits), per-vehicle
  facts, `observationLinks` and `gate`; `cityObjectiveGate(result)` returns
  `PROGRESS` only for a complete full-fleet evaluation with at least one
  terminal ride and real activation (`NO_RIDES` otherwise). Foreign profile
  versions/key sets, bad activation identity/count, epoch/session mismatches,
  out-of-window observations, fleet/ride hiding and style/HUD/camera inputs
  return `ok: false` with closed refusal codes.

### 4.5 Changing a habit — schema `habit-objective-v1`

- Objective: compare two published profile versions (`distinct-versions` /
  `DISTINCT_PROFILE_VERSIONS`, target 2), reading the real profile history and
  demonstrated key. It does not create versions.
- `HABIT_POLICY`: `stepsToReplace = 3` consecutive demonstrations in the same
  direction establish a new trend; `stepsToReverse = 2` consecutive
  contradictory demonstrations reverse it. A single contradictory
  demonstration is `absorbed`: it is reported, moves the real value through
  the learning pipeline, but does not change the reported direction. A
  reversed trend starts with the two counted contradictions and reaches the
  threshold of 3 with one more consistent demonstration.
- Each step is a real published version: `order` is real chain depth,
  `parentVersionId` continues the chain, `checksum` is the version content
  `fnv1a64` checksum, `sourceSegmentIds` preserves accumulated segments,
  segment/intervention IDs come from the delta, previous/new/change values
  show what changed, and flags `absorbed`/`reversal` plus `totalChange` are
  retained.
- Comparison reports base and head values, checksums, signed change, version
  and demonstration counts. Gate requires `REPLACED` trend and at least 2
  compared versions; absorbed-only demonstrations are not progress; no
  demonstrations yields `NO_DEMONSTRATIONS`.
- States: `REPLACED`, `BUILDING`, `NO_DEMONSTRATIONS`, `REJECTED`.
- Closed refusal codes: `PROFILE_MISMATCH`, `MISSING_INTERMEDIATE_VERSION`,
  `DEMONSTRATION_WITHOUT_EVIDENCE`, `INVALID_INPUT`, `HISTORY_LIMIT`,
  `NO_BASE_VERSION`, `DUPLICATE_VERSION`, `ENGINE_VERSION_MISMATCH`,
  `VERSION_WITHOUT_KEY`, `CHECKSUM_MISMATCH`, `VALUE_MISMATCH`. A refused
  result has `trend: null`, zero steps and structural read-only counters.
- Limits: 128 versions per profile, identity/token ≤ 256 UTF-16 code units,
  value tolerance `1e-9`.
- **Implemented contract (PBI 331):**
  `evaluateHabitObjective({ profileId, key, history })` reads the real
  base-to-head immutable profile history (accepted as returned by the profile
  store) and returns the frozen `habit-objective-v1` result with `state`/`status`
  (`REPLACED`/`BUILDING`/`NO_DEMONSTRATIONS`/`REJECTED`), `trend`
  (`direction` `INCREASE`/`DECREASE`/`NONE`, consecutive steps, longest run,
  progress, replaced, contradictions, absorbed contradictions, reversals),
  `base`/`head` facts, `comparison` (base/head values, checksums, `change`/
  `signedChange`, version and demonstration counts), per-step facts
  (`order`/`depth`, `versionId`, `parentVersionId`, verified `checksum`,
  accumulated `sourceSegmentIds`, `segmentId`/`interventionId`,
  `previousValue`/`newValue`/`change`/`totalChange`, `direction`,
  `trendDirection`, `consecutiveSteps`, `absorbed`, `reversal`) and `gate`.
  `habitObjectiveGate(result)` returns `PROGRESS` only for `REPLACED` with at
  least two compared versions; `BUILDING` reports `TENDENCY_NOT_REPLACED` and an
  empty history reports `NO_DEMONSTRATIONS`. Every refused input returns
  `ok: false`, `state: 'REJECTED'`, `trend: null`, zero steps and one of the
  closed refusal codes above.

### 4.6 Fleet challenge — schema `fleet-objective-v1`

- Two distinct inputs: a pre-start briefing (`status: BEFORE_START`, rejects
  any result field, `evaluated.rides = 0`, `evaluated.incidents = 0`) and an
  evaluation against that exact briefing.
- Window: `[startTick, endTick]` inclusive,
  `durationTicks = windowTicks` = 43,200 ticks = 6 min at 120 Hz and
  `endTick = startTick + durationTicks` (maximum 10,368,000 ticks = 24 h).
  Start and exact conditions are displayed and immutable. An attempt may end
  early only when all requests have terminal `RIDE` states.
- Request rows come from real ride requests: status `SERVED`, `FAILED`,
  `CANCELLED` or `PENDING`, plus ride/taxi identity, `responseTicks` and
  `late`. Requests/incidents outside the window or for undeclared vehicles are
  refused.
- **Service targets:** `minimumServedRides` is the stage objective threshold
  for the chosen difficulty (`EASY` 2, `NORMAL` 3, `HARD` 4, through
  `missionTargetFor`), `minimumServedFraction = 1` (all window requests
  served), `maximumLateRides = 0`.
- **Comfort dimension:** reuses §4.1; requires at least one evaluated passenger
  ride and zero failures, with thresholds 2 m/s² and 2 m/s³, and lists each
  ride/status/peaks. `NOT_EVALUATED` cannot succeed; no style score is read.
- **Fidelity dimension:** reuses §4.4; the result must belong to the exact
  profile/version of the attempt and cover the whole evaluated fleet.
  `minimumMatchedFraction = 1` and verdict `EXACT`; `PARTIAL` fails.
- **Incident budget:** declared by the definition (`0` for stage 8). Counts
  real `COLLISION` events in the window, deduplicated by `eventId`; duplicates
  are reported separately. Over budget fails.
- Composite rule `ALL_DIMENSIONS_WITHIN_BUDGET`:
  - `SUCCESS` only when the window is complete and service is `MET`, comfort
    `PASSED`, fidelity `MET`, and incidents `WITHIN_BUDGET`.
  - `INCOMPLETE` when the window has not ended and pending requests remain.
  - `FAILURE` otherwise, with `failingDimensions` and closed reasons.
  Dimensions keep individual verdicts and are never compensated by another
  passing dimension. Campaign gate `fleetMissionGate` returns `PROGRESS` only
  for `SUCCESS`.
- Limits: 70 taxis, 1,024 requests/rides/incidents, 64 comfort rides, window
  max 10,368,000 ticks, identity ≤ 256 UTF-16 code units.
- **Implemented contract (PBI 331):**
  `createFleetChallengeBriefing({ context, difficulty, startTick, profile,
  incidentBudget?, windowTicks?, definition? })` returns the frozen pre-start
  briefing (`ok: true`, `status: 'BEFORE_START'`, `evaluated: { rides: 0,
  incidents: 0 }`, immutable `evaluationWindow`, four `conditions`,
  `serviceTargets`/`comfortTargets`/`fidelityTargets`, composite rule,
  `briefingDigest`, and read-only counters). A real stage-8 mission definition
  (`campaign-8-fleet-challenge`) supplies definition version, title key, window
  and incident budget; direct `incidentBudget`/`windowTicks` are accepted when no
  definition is supplied. Any result field returns `RESULT_FIELD_NOT_ALLOWED`.
  `evaluateFleetChallenge({ briefing, context, attempt?, endedAtTick, fleet,
  requests, comfort?, incidents?, city })` validates the exact briefing digest
  and context and returns the frozen result with `service` (request rows, counts,
  late rides, fraction, documented targets, all declared taxis),
  `comfort` (per-ride §4.1 evaluation results, status/peaks, thresholds 2 m/s²
  and 2 m/s³), `fidelity` (§4.4 city result linked to the exact
  profile/version/context and whole declared fleet, `EXACT` required), `incidents`
  (budget, used, remaining, duplicates, normalized `COLLISION` events),
  `evaluationWindow`, `composite` (`ALL_DIMENSIONS_WITHIN_BUDGET`),
  `failingDimensions`, closed `reasons`, `observationLinks`, `state`/`verdict`,
  `outcome` and `gate`; `missionTargetFor(difficulty)` maps EASY/NORMAL/HARD to
  2/3/4 and `fleetMissionGate(result)` returns `PROGRESS` only for `SUCCESS`.
  Foreign/epoch-mismatched briefing or city evidence, out-of-window or
  undeclared request/incident facts, conflicting incident IDs, malformed comfort
  rides and style/HUD/camera inputs return `ok: false` with closed refusal codes.

## 5. Rewards, unlocks, replay and difficulty

### 5.1 Rewards and unlocks — schema `mission-rewards-v1`

`Status: Implemented foundation (PBI 329)` — `src/sim/progress.js`
(`createMissionRewards`, `validateMissionRewardsSnapshot`,
`tests/progress.test.mjs`). Exposes separate `progress()`, `unlocks()` and
`rewards()` read models plus `settle`, `recordAttemptFailure`, `resetMission`,
`getGrantedReward`, `isRewardGranted`, `hasCapability`, `snapshot`/`restore`
and `stats`. Settlement verifies the real frozen tracker catalog digest and
re-queries the current COMPLETED instance; definition/catalog/reward caps fail
closed atomically, unlocked capabilities are derived from granted reward rows
and base capabilities are always first. Mission row `kind` equals the
definition reward type (`XP`, `UNLOCK_CHALLENGE`, `UNLOCK_VEHICLE_CLASS`,
`UNLOCK_ANALYSIS_TOOL`), with `status: 'GRANTED'`; unlock rows carry
`capability`, `capabilityKind`, `targetId` and mission/version/reward
provenance. `UNLOCK_*` capabilities map to `challenge:<id>`,
`vehicle-class:<id>` and `analysis:<id>`. Live campaign/tracker wiring remains
planned.

- Three separate responses, never one opaque object:
  - `progress()` — per mission `LOCKED` / `AVAILABLE` / `COMPLETED`, missing
    prerequisites, attempts, `nextAttempt`, `playable`, `lastCompletedTick`,
    reset count, `rewardsGranted`.
  - `unlocks()` — monotonically additive capabilities.
  - `rewards()` — rewards granted once per identity.
- `settle` accepts only a real tracker instance in `COMPLETED` state and
  validates stable instance identity, definition version and completion tick.
  Forged, skipped-attempt or old-tick inputs are refused.
- Completion key: `missionInstanceId(namespace, missionId, attempt)`.
  Reward key: `missionRewardId(namespace, missionId, definitionVersion, rewardId)`.
- Duplicate settlement of the same completion returns `DUPLICATE` /
  `COMPLETION_ALREADY_SETTLED`. A real replay creates a new completion but
  hits the same reward key: `NO_REWARD` / `REWARD_ALREADY_GRANTED` (0 XP).
  A new definition version has a new reward identity and pays normally.
- Failed attempts are recorded separately with
  `recordAttemptFailure(missionId, attempt, tick)`: consumes attempt number,
  never a completion or reward. After failure, the next attempt can complete
  and settle normally.
- Base capabilities are always first: `access:drive-existing-vehicles`,
  `access:select-any-taxi`, and `vehicle-class:<id>` for every real class.
  Reward types `UNLOCK_CHALLENGE`, `UNLOCK_VEHICLE_CLASS` and
  `UNLOCK_ANALYSIS_TOOL` become `CHALLENGE`, `VEHICLE_CLASS` and
  `ANALYSIS_TOOL` capabilities with mission/version/reward provenance. After
  any unlock all taxis remain selectable and all existing vehicles drivable:
  `revoked = 0`, `blockedTaxis = 0`.
- Mission reset clears only that mission's completion records and attempt
  counter (`AVAILABLE`, `attempts: 0`, `nextAttempt: 1`), preserves all
  rewards/unlocks/profiles, increments `resets`. Dependants that required it
  return `LOCKED` until recompletion; recompletion grants `NO_REWARD`. Reset
  is used together with tracker reset.
- Limits: 32 missions, 8 attempts/mission, 256 completions, 256 rewards, 128
  capabilities, 70 vehicles, identity ≤ 256 UTF-16 code units. Rewards and
  unlocks never mutate XP directly; XP credits read real granted reward rows.

### 5.2 Replay and difficulty

- Replay uses the definition's `profileSource`: `CURRENT` keeps the live
  profile; `SNAPSHOT` pins compare profiles/scenario. Comparison missions
  declare both profiles and the scenario.
- A replay shows next attempt `n` of 8 and the profile policy; host starts it
  through the tracker.
- Difficulty (`EASY`/`NORMAL`/`HARD`) adjusts demand and objective thresholds
  (for example fleet stage targets 2/3/4), never the learned style or physics
  silently.
- Reward amounts are authored per mission definition version. Numeric XP
  amounts used in examples (e.g. 100 XP) are calibration proposals.

## 6. XP and player progression

`Status: Implemented foundation (PBI 329)` — `src/sim/progress.js`
(`tests/progress.test.mjs`) implements `createPlayerProgress`, `xpEntryId`,
`dailyRewardId`, `microXpForMs`, `levelThresholdMicroXp`, `levelForMicroXp`,
`levelProgressForMicroXp`, `parsePlayerProgress` and
`validatePlayerProgressSnapshot`. The pure controller exposes
`creditMission`, `creditDaily`, `observeActiveTime`, `recordInput`,
`readModel`, `snapshot`, `restore` and `stats`; live tick/input/persistence
wiring and UI remain planned. Limits: 16,384 entries, 16,384 retained window
keys, 1,000,000,000,000 micro-XP max amount per entry, 128 UTF-16 code units
for `playerId`/namespace/instance IDs, 512 for cause IDs, 1,024 for entry IDs
and 256 for mission reward identities/capabilities. Restore refuses
`PLAYER_MISMATCH`, `XP_REGRESSION`, `LEVEL_REGRESSION`, `LEDGER_DIVERGED`
and `STALE_CURSOR` before committing anything.

### 6.1 Separation from driving profile

`PlayerProgress` belongs to the player, not to a `DrivingProfile`. It has its
own `playerId` and ledger. Resetting, clearing, replacing or importing a
driving profile never resets XP, missions, daily set or revenue; the progress
read model reports `profileWrites: 0`.

### 6.2 Ledger and idempotency

- An `XpEntry` contains `entryId`, `ruleVersion`, `causeType`, `causeId`,
  non-negative integer `amountMicroXp`, authoritative `tick`/`realTimeMs`,
  `evidence` and the running balance after the entry.
- `PlayerProgress` contains `playerId`, `xpBalance`, `lifetimeXpEarned`,
  `activePlaySeconds`, `level`, `xpRuleVersion` and entries.
- Entry identity: `xpEntryId(playerId, causeType, causeId)`.
  - Campaign/mission: `causeId = missionRewardId(...)`; pays only when the
    real reward ledger has `kind: 'XP'` and `status: 'GRANTED'`. Duplicate or
    replay pays 0 XP.
  - Daily: `causeId = dailyRewardId(playerId, instanceId)`; verifies identity
    and authored amount. Proposed calibration: 100 XP per daily mission.
  - Challenge: `causeId = challenge-reward(family, dailyDate)` (see §7.4),
    credited through the same ledger.
- `1 XP = 1,000,000 micro-XP`.
- Only mutators are `creditMission`, `creditDaily`, `observeActiveTime` (and
  the challenge credit path through the mission credit rule). No debit,
  negative credit, refund or reset-XP operation exists. `amount ≥ 0`, bounded
  integer; `debits: 0`, `negativeCredits: false`.
- Balance equals the sum of entries (`balanceIsSumOfEntries: true`).
  On read/restore, balance, level and totals are recomputed from entries;
  `parsePlayerProgress` re-verifies each entry identity, running balance and
  cursor/credited time. A checkpoint with an invented balance or entry is
  rejected.

### 6.3 Active time

- Policy (calibration proposals): `xpPerActiveMinute = 1`,
  `maxObservationWindowMs = 30,000`, `maxObservationGapMs = 30,000`,
  `afkThresholdMs = 120,000`.
- `microXp(ms) = floor(ms × 50 / 3)` using integer arithmetic. Window credit
  is `microXp(totalBefore + window) − microXp(totalBefore)`; sub-micro-XP
  remainder stays in accumulated milliseconds and is paid in a later window.
  Examples: 30 s = 0.5 XP (500,000 micro-XP); 70 s = 1.166666 XP
  (1,166,666 micro-XP); 160,000 ms = 2.666666 XP (2,666,666 micro-XP).
- A window is credited only when: `scope = ACADEMY`, not paused, window
  focused and visible, and AFK verdict is negative. Refusals are counted with
  closed reasons `PAUSED`, `NOT_FOCUSED`, `BACKGROUND`, `AFK`,
  `OUTSIDE_ACADEMY` and grant 0 XP.
- Scopes: `ACADEMY`, `REPLAY`, `EXPERIMENT`, `HAOS`. Only `ACADEMY` credits.
  `controlMode` is stored as evidence, not a filter: active observation in
  `AUTO`, `MANUAL` or `LEARNING` all count.
- Window identity is real `[startedAtMs, endedAtMs)`. Reload re-delivering a
  window is `DUPLICATE`; counting resumes from the restored cursor. Windows
  longer than `maxObservationWindowMs` are refused (`WINDOW_TOO_LONG`).
  Offline gaps are counted as `unobservedMs`/`offlineGaps` and never credited.
- Activity detection comes from real input activity (keyboard, pointer,
  wheel) through host listeners; AFK panels do not add listeners.
- Implementation contract (PBI 329): `recordInput(realTimeMs)` records the
  monotone activity fact and windows before any input fact are `AFK`; refusal
  precedence is `OUTSIDE_ACADEMY`, `PAUSED`, `NOT_FOCUSED`, `BACKGROUND`,
  `AFK`. `HAOS` (documented spelling) and `CHAOS` are both accepted
  non-academy scopes and neither credits. Refused/duplicate windows advance
  the cursor once and are retained in a bounded seen-window registry; gaps
  add `unobservedMs`/`unobservedGaps`, and gaps above `maxObservationGapMs`
  add `offlineGaps`. `controlMode` is stored in entry evidence only.

### 6.4 Levels and no-loss invariant

- Level is a pure monotone function of balance over a versioned table:
  level 2 = 100 XP, level 3 = 300 XP, level 50 = 122,500 XP (calibration
  proposal; formula table versioned).
- KPI/revenue/rating decrease, incidents, failed/refused missions, daily
  expiry, missed days, style reset and world reset have no write path to the
  XP ledger. They can change service outcomes but never lower balance/level.
- Explicit savefile load or new-game reset replaces progress only after a
  summary and confirmation; that is a separate user action, not a gameplay
  XP penalty.

## 7. Daily missions

`Status: Implemented foundation (PBI 333)` — `src/sim/daily.js`
(`tests/daily.test.mjs`) implements the pure daily calendar, deterministic
three-mission generator, capability snapshot and realizable fallbacks, live
daily progress/mode/window/incident evaluation, day-boundary expiry, rollback
and forward-jump rules, idempotent reward identities and verified bounded
snapshot/restore. PBI 350 implements the read-only daily/progress/challenge
panels in `src/ui/missions-panel.js`; live persistence/main event wiring
remains planned.

### 7.1 Daily set and calendar

- `DailyMissionSet`: `playerId`, `dailyDate`, `calendarTimeZone` (IANA,
  fixed for the player from profile creation; defaults to browser timezone),
  `generatorVersion`, `seed`, `generatedAt`, `expiresAt`,
  `capabilitySnapshot`, and exactly three instances with distinct IDs and
  slots 1–3.
- At least one of the three must be playable in `MANUAL` without learning
  (`allowsManual`, `learningKey: null`). Learning objectives require
  `controlRequirement: LEARNING` and name a concrete implemented parameter.
- Date is the real local calendar date in the stored IANA zone. UI shows reset
  time and timezone. Timezone change applies at the next day boundary and
  never grants a second set for the same local date.
- Deterministic generation:
  `hash(playerId, dailyDate, generatorVersion, templateCatalogVersion)` and
  keyed `randomUint32`; no `Math.random`. Same inputs produce the same bytes.
  Different day produces new seed/signature/instance IDs. The generator tries
  to avoid identical repetition of the previous day within at most 8
  deterministic attempts and reports `distinctFromPrevious` truthfully. The
  same template may return on another day only as a new instance.
- The set is persisted on first generation. Reload, profile change or a later
  unlock never rerandomizes it; capability differences are reported as
  `capabilityDrift`.
- Capability snapshot is built from real implemented keys/classes/campaign:
  `capabilityGaps` (`LEARNING_KEYS`, `LEARNING_MODE`, `CAMPAIGN_PROGRESS`,
  `ZONES`) and `excludedFamilies` are reported. A snapshot without `MANUAL` is
  refused: removing the learning-free path is not a capability gap.
- With fewer than three eligible families, fallback repeats a family using a
  different `(family, target, zone)` combination, counted in `fallbacks`.
  Missing capabilities replace a task with a normal realizable activity, never
  an impossible task. Missing zones yield `zone: null`, never invented.
- Day window is half-open `[dayStartMs, expiresAtMs)`. Last millisecond is
  active; exactly at `expiresAtMs` the set is `EXPIRED` and the next day is
  generated. DST days of 23 h (82,800 s), 24 h (86,400 s) and 25 h (90,000 s)
  are supplied explicitly by the caller with their UTC offset/length; adjacent
  days touch with gap 0. An unsupported transition (not 23/24/25 h) reports
  `supported: false` and uses the maximum supported window without inventing a
  day.
- `advanceDailyCalendar` returns one of `NEW_DAY`, `SAME_DAY`, `ROLLBACK`,
  `FORWARD_JUMP`. `DailyCalendarState.highestObservedDate` never decreases:
  rollback does not regenerate, reactivate or re-pay; a forward jump generates
  only the current day, reports skipped days and grants no offline XP or
  backlog. Missed days have no backlog. The local clock can be manipulated;
  the game explains clock changes and never claims server verification.

### 7.2 Daily progress and rewards

- Consumes validated live events after instance activation, with event ID,
  ride ID and control intervals. Events with another `sessionId` are
  `FOREIGN_SESSION`; another `worldEpoch` is `STALE_EPOCH`; both are counted
  and reported. A world reset renews the binding while keeping the set, rows
  and credits.
- A ride interval is `PICKUP`..`DROPOFF` of the same `rideId`. Mode is the mode
  in force (`MANUAL_START`/`MANUAL_END`, otherwise `AUTO`); a mode change
  inside the interval makes it `MIXED`. `MANUAL_DROPOFFS` requires `MANUAL`;
  `CLEAN_DROPOFFS` requires no `COLLISION`; `DROPOFFS` accepts the declared
  control requirement. Vehicle-less `PROFILE_ACTIVATE` is attributed to
  `LEARNING`. Matching event types refused on mode are counted in
  `modeMismatches`.
- Duration displays `dropoffTick − pickupTick` in authoritative ticks. A
  declared `windowTicks` starts at the first contributing event and closes
  with `WINDOW_CLOSED`; `incidentBudget` counts real collisions and closes
  with `INCIDENT_BUDGET_EXCEEDED`.
- A `COMPLETED` row accepts no further progress or events
  (`afterCompletionEvents`). Checkpoints preserve rows, open rides, event
  ledger and reward registry.
- Reward identity is `dailyRewardId(playerId, instanceId)`, recorded once.
  Duplicate/reload/replay/rollback grants 0 XP. Calibration proposal: 100 XP
  per completed daily.
- Base daily catalog `daily-templates-v1` has six families, including:
  two `MANUAL` rides; an incident-free passenger ride with minimum rating;
  a number of rides in a simulated window with incident budget; two eligible
  `LEARNING` departures for an implemented key; and inspecting a fleet review.
  Comfort/rating objectives use the shared KPI/comfort aggregates. Mixed rides
  count only when the objective explicitly declares the required proportion.
- Challenge bridge `challenge-daily-bridge-v1` contributes only the three
  challenge templates expressible through base objective types:
  `challenge-maternity-run` and `challenge-last-minute-airport` via
  `DROPOFFS`, and `challenge-city-copies-me` via `LEARNING_ACTIVATIONS`. The
  other nine challenge templates keep their own evaluators and are not forced
  into daily sets. The frozen bridge record is exported as
  `CHALLENGE_DAILY_BRIDGE` by `src/sim/challenges.js` (PBI 334).
- Panel: native “Daily missions” button and accessible dialog showing the
  three objectives, numeric/bar progress, XP promised/granted, required and
  observed modes, last ride interval, window, incident budget, IANA timezone
  and offset, reset from `expiresAt`, and eligibility/refusal reason. No retry
  button. It refreshes at most at 10 Hz while open and does zero tick work
  when closed.

## 8. Random challenges

### 8.1 V1 catalog — 12 templates, 6 families

`Status: Partial` — PBI 334 implements the validated frozen catalog
`V1_CHALLENGE_CATALOG` in `src/sim/challenges.js`
(`tests/challenge-catalog.test.mjs`): the 12 templates in the 6 documented
families, closed objective/zone/capability/observation vocabularies, unique
titles and objective signatures, and fail-closed template/catalog validation.
PBI 335 implements the pure director foundation in
`src/sim/challenge-director.js` (`tests/challenge-director.test.mjs`) over that
catalog. PBI 350 implements the accessible challenge panel in
`src/ui/missions-panel.js`; PBI 357 adds the separate V2 module
(`src/sim/challenges-v2.js`, §8.5) and composes V1 12 + V2 15 = 27 templates
without modifying any V1 template or vocabulary; live world observation
feeders remain **Planned**.

Catalog schema `challenge-templates-v1` / catalog
`challenge-catalog-v1` / evaluators `challenge-evaluators-v1` /
capabilities `challenge-capabilities-v1`. Titles and objective signatures
are unique. Each template declares: `templateId`, `version`, family,
`sessionKinds`, prerequisites, zones, `evaluatorId`, `parameterRanges`,
`dialogueKeys`, `feasibilityRules`, `replayRules`, `rewardPolicy`.

| Template ID | Family | Premise / observable objective | Session |
| --- | --- | --- | --- |
| `challenge-maternity-run` | Efficiency | Reach the hospital zone before deadline with displayed incident budget. Text “You reached the hospital”; no medical/birth simulation. | Academy |
| `challenge-toilet-sos` | Exploration | Choose and reach the nearest eligible toilet zone before deadline. | Academy |
| `challenge-influencer-no-spill` | Discipline | Ride with acceleration/jerk under comfort thresholds. | Academy |
| `challenge-influencer-single-frame` | Precision | Hit ordered checkpoints without stops beyond displayed tolerance. | Academy |
| `challenge-influencer-parking-drift` | Precision | Accumulate valid drift time in a marked drift zone. | Academy or Chaos |
| `challenge-influencer-demolition` | Controlled destruction | In 90 s, break N distinct eligible objects in the demolition alley. | Chaos only |
| `challenge-cake-delivery` | Discipline | Arrive before deadline with displayed comfort budget. | Academy |
| `challenge-forgot-something` | Exploration | Visit two zones in the required order, per displayed premise. | Academy |
| `challenge-last-minute-airport` | Efficiency | Fast run to the fictional terminal before deadline. | Academy |
| `challenge-city-tour-backwards` | Exploration | Hit 3 accessible checkpoints in an unusual order. | Academy |
| `challenge-valet-with-style` | Precision | Stop in the parking zone at required heading/speed tolerances. | Academy |
| `challenge-city-copies-me` | Experiment | Eligible `LEARNING` publish and observe a supported style effect. | Academy |

Objective kinds are a closed vocabulary: `CHECKPOINTS`, `ZONE_ORDER`,
`TIMED_DROPOFF`, `COMFORT`, `PARKING`, `DRIFT`, `DISTRUCTION`, `LEARNING`.
`DISTRUCTION` is the exact V1 identifier and is retained as a legacy spelling
until a versioned schema explicitly renames it.

### 8.2 Evaluator and validation rules

`Status: Partial` — PBI 334 implements `validateChallengeTemplate`,
`validateChallengeCatalog`, `planChallengeAttempt`, `preflightChallenge`,
`validateChallengeObservation`, `validateChallengePlan` and
`evaluateChallenge` in `src/sim/challenges.js`
(`tests/challenge-catalog.test.mjs`): deterministic seeded plans, pure
evaluators with closed reasons and order-independent fingerprints, fail-closed
validation and named preflight refusals. PBI 335 implements the pure director
contract in `src/sim/challenge-director.js`
(`tests/challenge-director.test.mjs`); the read-only challenge panel is
implemented in `src/ui/missions-panel.js` (PBI 350); live world wiring remains
**Planned**.

- Evaluators are pure over real facts: checkpoint crossings, zone entries,
  dropoff, comfort telemetry samples, stop heading/speed, valid drift samples
  and distinct destroyed objects, and `LEARNING` activation plus observed
  effect. No HUD score, caller `score`/`yielded` field or wall clock.
- `planChallengeAttempt(seed)` derives target, deadline margin, incident
  budget, concrete zones and thresholds. `evaluateChallenge` returns a frozen
  verdict with progress, measured value, closed reason and deterministic
  fingerprint independent of list order.
- Prerequisites fail closed and name each gap: `SESSION:`, `CONTROL:`,
  `VEHICLE_CLASS:`, `ZONE:`, `CAPABILITY:`, `LEARNING_KEY:`, `CAMPAIGN:`.
  Capability vocabulary excludes V2 pedestrians and V3 walking.
- Validator rejects: unknown/mismatched evaluator; incompatible zone type;
  missing/short route plan; target greater than declared zones; deadline
  outside the 1–4 minute window; comfort thresholds looser than the comfort
  source; drift thresholds below the anti-exploit floor; R/retry rules that
  reuse an identity; XP on retry; missing dialogue or dialogue not linked to
  a real observation event; external publishing promises; pedestrian/walking
  capabilities; demolition in Academy; fewer than 12 templates, missing family
  or duplicate objective signature.
- **Drift:** counts only inside the declared zone, above minimum speed and
  yaw/slip-angle threshold, on ticks with no collision impulse. Stationary
  spinning and collision impulses are reported separately and never
  accumulate drift.
- **Demolition:** only `challenge-influencer-demolition` uses `CHAOS`, requires
  `DESTRUCTIBLE_DECOR`, counts distinct objects in the demolition alley and
  never grants Academy XP. Evaluated in Academy it returns `EXCLUDED` with
  `SESSION_NOT_ALLOWED`, not a gameplay failure.
- Dialogue: four lines per template (offer, progress, success, failure), with
  progress/success/failure linked to real observation events:
  `CHECKPOINT_REACHED`, `ZONE_ENTERED`, `DROPOFF`, `FULL_STOP`, `DRIFT_SAMPLE`,
  `DESTRUCTIBLE_BROKEN`, `PROFILE_ACTIVATE`, `COMFORT_SAMPLE`,
  `DEADLINE_EXPIRED`, `INCIDENT`. Filming premises are `INTERNAL_REPLAY` and
  `socialUpload = false`.
- Templates are offered only when their evaluator, prerequisites, zones and
  session capabilities are live. An unavailable template is excluded before
  offer with a nominal reason; it is never completed from HUD text.

### 8.3 Challenge director and offer lifecycle

`Status: Implemented foundation (PBI 335)` — `src/sim/challenge-director.js`
(`createChallengeDirector`, `challengeFastRetry`,
`parseChallengeReaction`, `validateChallengeDirectorSnapshot`,
`challengeDirectorSnapshotDigest`; `tests/challenge-director.test.mjs`).
The pure state machine exposes `requestOffer`, `acceptOffer`,
`activateInstance`, `declineOffer`, `expireOffer`, `setOffersEnabled`,
`evaluateInstance`, `cancelInstance`, `handleWorldChange`, `restart`,
`fastRetry`, `changeTaxi`, `advance`, `offerDue`, read models and verified
snapshot/restore. Acceptance binds a real caller-supplied `rideRequestId`,
pickup is the world's real pickup zone and dropoff is the first objective zone
or declared fallback; the read-only challenge panel and intent ports are
implemented in `src/ui/missions-panel.js` (PBI 350); live world wiring remains
planned.

- Director schema `challenge-director-v1`, persistable snapshot
  `challenge-director-state-v1`. It is a pure state machine over the
  catalog, an explicit world snapshot (session ID, player taxi, real dispatch
  claim, passenger, pickup zone, accessible zones) and a bounded route port.
  It has no wall clock, renderer, DOM, dispatcher ownership or XP ledger.
- **Offer is read-only.** It echoes the seen ride/passenger and reports
  `rideCancelled: false`, `assignmentChanged: false`, `passengerMoved: false`.
  An offer may appear during a ride, but acceptance requires a free taxi:
  dispatched → `TAXI_ASSIGNED`; passenger aboard → `PASSENGER_ABOARD`; the
  offer and passenger remain untouched.
- Acceptance reserves the player taxi (`dispatchSuspended: true`) and uses the
  same real `rideRequestId` through pickup/dropoff. Pickup is the player's real
  zone; dropoff is the first objective zone or declared fallback.
- At most one visible offer and one live instance. A second request in the
  same window is refused nominally (`OFFER_ALREADY_ACTIVE`,
  `INSTANCE_ALREADY_ACTIVE`) and never overwrites.
- Scheduler timings at 120 Hz: offers only after 15 s of active play and only
  for a free taxi with no assignment/passenger; after any terminal result,
  including decline, cooldown is 21,600 ticks = 3 min active; visible offer
  window is 5,400 ticks = 45 s at 120 Hz.
  Pause freezes simulated time/deadline.
- Anti-repetition avoids the last 3 templates while alternatives exist;
  history is capped at 24 entries and 4,096 UTF-16 code units with a
  dropped-entry counter.
- Preflight checks: session valid (`SESSION_INVALID`), no session transfer in
  progress (`SESSION_TRANSFER_IN_PROGRESS`), free taxi (`NO_FREE_TAXI`),
  capability eligibility, concrete zone accessibility (`ROUTE_UNREACHABLE`),
  real route via port, and deadline feasibility — authored duration + margin
  must cover real estimate + 5 s reserve (`DEADLINE_INFEASIBLE`). All refusal
  reasons are named. Small catalog uses one deterministic pass from a
  seed-derived index, no rerandomization loop. Eight attempts per template
  exhaustion → `ATTEMPT_LIMIT`, no new offer.
- Each offer has its own uint32 seed derived from director seed + offer index
  (or explicit seed). Persist seed, attempt, objective snapshot, deadline,
  `sessionId`, `worldEpoch`; target/margin/incident budget/zones derive from
  the same seed. Reload snapshot/restore preserves remaining simulated time,
  verdict fingerprint and reward identity; forged snapshot →
  `SNAPSHOT_INVALID`, no state change.
- Deadline expiry → `FAILED` / `DEADLINE_EXPIRED`, no penalty.
- `R` cancels the current instance (`RESTART`) and starts a new identity/seed/
  attempt, capped at 8 per template. Changing car returns `BOUND_TO_TAXI` for
  another taxi and `UNCHANGED` for the same one. City reset/session leave
  cancels without XP. Duplicate accept/evaluate returns
  `duplicate: true`/`DUPLICATE`.
- `setOffersEnabled(false)` stops new offers and retracts the visible offer
  (`EXPIRED`/`OFFERS_DISABLED`) without touching an active instance. Decline →
  `DECLINED` with `penalty: 'NONE'`, `xpDelta: 0`, `reputationDelta: 0`,
  `rewardGranted: false`; no reward key is created.
- Lifecycle is closed: `OFFERED → ACCEPTED → ACTIVE →
  COMPLETED/FAILED/CANCELLED`, plus `OFFERED → DECLINED/EXPIRED`. Invalid
  transition → `INVALID_STATE`; terminal states never revive.
- Cost is bounded: offers generated on demand; `advance` does not re-plan or
  probe routes; at most 8 route probes per offer. Live scheduling consumes
  tick facts at most at 10 Hz and owns no second director/XP ledger/store.

### 8.4 Challenge records, rewards, retry and reactions

`Status: Implemented foundation (PBI 335)` — `src/sim/challenge-director.js`
(`tests/challenge-director.test.mjs`) implements personal records with
lexicographic rank vectors, family/day reward settlement through the injected
PBI 329 `PlayerProgress.creditMission` path without negative XP, explicit
PBI 333 daily-calendar day resolution (rollback/timezone-backward handling,
64 reward keys oldest-first eviction with counter), `challengeFastRetry`,
closed deterministic reaction lines with `parseChallengeReaction`, and the
`challenge-experience-v1`/`challenge-panel-v1` read hooks. The single
read-only challenge dialog is implemented in `src/ui/missions-panel.js`
(PBI 350: real reactions/xpStatement/records/action disabled reasons with
duplicate/refusal codes); live world wiring remains planned.

- Experience schema `challenge-experience-v1`, snapshot
  `challenge-experience-state-v1`, panel `challenge-panel-v1`.
- **Reward:** key `challenge-reward(family, dailyDate)` — stable ID with no
  `instanceId`, credited through `PlayerProgress.creditMission`. Same family
  and local day pays once; reload/import/rerun/duplicate returns
  `DUPLICATE` and `creditedXp: 0`. Nominal challenge XP amounts are authored
  calibration proposals. Decline/offer expiry/failure/cancel/reset returns
  `SKIPPED` (`NOT_COMPLETED`/`LOCAL_RECORD_ONLY`) with no balance change or
  debit. Chaos completion is `xpEligible: false` and local record only.
- Terminal calendar resolves via the daily calendar contract with explicit
  timezone, `observedAtMs`, offset and day length. `highestObservedDate` is
  monotonic: `SAME_DAY`, `NEW_DAY`, `ROLLBACK`. Rollback never opens a new
  credit even if that family was unrewarded, and timezone moving backward is a
  rollback. Missed days cause no XP loss/streak.
- **Personal records** keyed by `(templateId, templateVersion)`; revised
  template version is a new row. Rank vector compared lexicographically:
  progress → relative time `completedAtTick − activatedAtTick` (not absolute
  session tick) → incidents → family quality (valid drift, distinct objects,
  comfort peaks, order violations, LEARNING observation). Better replaces;
  equal returns `EQUAL` unchanged; worse returns `WORSE` unchanged. Only
  `COMPLETED` is eligible; failures are logged in attempts/lastResult while
  `best` stays null or keeps the prior record. Snapshot rejects derived-rank
  mismatch or a record without a success.
- **Retry:** `challengeFastRetry` delegates to director `restart`. Only a
  `FAILED` instance gets an immediate new instance (`instanceId`, seed,
  `attempt` new; `newIdentity: true`, `xpDelta: 0`, same reward key). Cap:
  8 attempts (`ATTEMPT_LIMIT`). After success the director closes and refuses
  restart; “Try again” is disabled with a reason and the next attempt comes
  from a future offer. The experience module invents no transition.
- **Reactions:** deterministic authored line plus closed lines for
  decline/expire/cancel. Tone/effect vocabulary: `CELEBRATION`,
  `COMMISERATION`, `SHRUG`, `NEUTRAL`. Text capped at 240 UTF-16 code units;
  rejects external upload promises, XP-loss promises and insults. Every
  reaction has `xpDelta: 0`, `penalty: 'NONE'`; parser rejects invented or
  wrong-tone reactions.
- **Panel:** native “Challenges” button + single dialog showing premise,
  objective, reward, deadline, incidents, session, offer toggle, active
  attempt, last result + reaction + record + XP statement, discovered records
  and the three daily missions. Native action buttons Accept, Decline, Try
  again, Continue driving show explicit disabled reasons; the panel sends
  intent through the host port and never executes state changes. It reads
  once on open + `refresh()`; closed returns `SKIPPED_CLOSED`, unchanged
  returns `SKIPPED_UNCHANGED`; live reads at most 10 Hz only while open; no
  3D-loop work, no global listeners.
- Budgets: 32 record rows, 64 reward keys (oldest evicted with counter while
  XP ledger still deduplicates), 240 UTF-16 units per reaction, zero global
  listeners. The history-entry count is a provisional finite cap until
  playtest calibration.

### 8.5 V2 extended challenges — 15 templates, composed 27 catalog and key coverage (PBI 357)

`Status: Implemented foundation (PBI 357; pure module + main director/panel
composition; live observation feeders/evaluation wiring from world ticks and R
estimators/evidence/learning remain Planned)` — `src/sim/challenges-v2.js`
(`tests/v2-challenges.test.mjs`, `tools/probe-v2-challenges.mjs`) adds 15
validated extended challenge templates, three in each of five V2 families:
`pedestrians`, `routing`, `signals`, `hazards` and `service`. V1
`CHALLENGE_OBJECTIVE_KINDS`, `CHALLENGE_CAPABILITIES`, `CHALLENGE_ZONE_TYPES`,
`CHALLENGE_OBSERVATION_KINDS`, `CHALLENGE_FAMILY_IDS`, `V1_CHALLENGE_CATALOG`
and every V1 template/reward/record identity are unchanged; the core
`src/sim/challenges.js` keeps its five V1-only imports and delegates real V2
key/unit/range/default/covered-key lookups to an adapter registered by the V2
module.

- **Template schema.** Each V2 template is a normal frozen
  `challenge-templates-v1` template validated by `validateChallengeTemplate`
  and `validateChallengeCatalog` (`challenge-catalog-v2`): unique template ID
  `challenge-v2-*`, version 1, unique title/premise/objective signature
  (`PEDESTRIAN:...`, `ROUTING:...`, `SIGNAL:...`, `HAZARD:...`, `SERVICE:...`),
  four unique dialogue keys (`INTERNAL_REPLAY`, `socialUpload: false`),
  `sessionKinds: ['ACADEMY']`, Academy XP reward policy (no Chaos XP, no XP on
  retry), replay rules (`maxAttempts: 8`, new identity on retry, no identity
  reuse), feasibility rules (route plan, 600-tick reserve), one `SERVICE` zone
  slot and closed prerequisites:
  `ZONE:SERVICE`, `CAPABILITY:SERVICE_ZONES`, one V2 context capability
  (`CROSSING_CONTEXT`, `ROUTING_CONTEXT`, `SIGNAL_CONTEXT`, `HAZARD_CONTEXT`
  or `SERVICE_STOP_CONTEXT`) and exactly one
  `PARAMETER_KEY:<thresholdKey>` prerequisite matching `criteria.thresholdKey`.
- **Real V2 key/unit/default/range derivation.** `criteria` is closed to
  `{ thresholdKey, thresholdUnit, thresholdDefault }`; the key must be a V2
  `RESERVED` R key with a real PBI 356 extended-context consumer
  (`V2_CONTEXT_POLICY_KEYS`), `thresholdUnit` must equal the key's canonical
  unit from `src/sim/parameters-v2.js`, `thresholdDefault` must equal its
  documented catalog default and `parameterRanges.threshold` must lie inside
  the catalog `[min, max]` range and contain the default. Wrong units
  (`UNIT_MISMATCH`), unknown keys (`UNKNOWN_PARAMETER_KEY`), V1/uncovered keys
  (`UNSUPPORTED_PARAMETER_KEY`), mismatched evaluator/key (`THRESHOLD_KEY_MISMATCH`),
  wrong defaults (`THRESHOLD_DEFAULT_MISMATCH`), out-of-range thresholds
  (`THRESHOLD_OUT_OF_RANGE`), unknown schema versions/catalog versions,
  unknown fields and pedestrian/walking/V3 capability tokens
  (`PEDESTRIAN_*`, `WALK*`, `V3*`) are refused fail-closed. `planChallengeAttempt`
  derives a frozen plan from the seed whose
  `thresholds = { thresholdKey, thresholdUnit, thresholdDefault, thresholdValue }`
  has `thresholdValue` inside both the template range and the real V2 catalog
  range; `validateChallengePlan` revalidates key/unit/default/range and
  evaluator compatibility.
- **15 templates / covered keys.** Exactly 15 real PBI 356 covered R keys are
  used (one per template): pedestrians — `pedestrian_clearance` (m,
  `challenge-v2-pedestrian-clearance`), `crosswalk_approach_speed` (m/s,
  `challenge-v2-crosswalk-approach`), `pedestrian_yield_probability`
  (probability, `challenge-v2-pedestrian-yield`); hazards —
  `hazard_reaction_delay` (s, `challenge-v2-hazard-reaction`),
  `obstacle_clearance` (m, `challenge-v2-obstacle-clearance`),
  `emergency_brake_intensity` (ratio, `challenge-v2-emergency-brake`);
  routing — `reroute_patience` (s, `challenge-v2-reroute-patience`),
  `reverse_recovery_duration` (s, `challenge-v2-reverse-recovery`),
  `route_turn_penalty` (s/turn, `challenge-v2-route-turn-budget`); signals —
  `yellow_stop_probability` (probability, `challenge-v2-yellow-stop`),
  `green_launch_acceleration` (m/s², `challenge-v2-green-launch`),
  `allway_stop_patience` (s, `challenge-v2-allway-patience`); service —
  `pickup_approach_speed` (m/s, `challenge-v2-pickup-approach`),
  `pickup_dwell_time` (s, `challenge-v2-pickup-dwell`),
  `occupied_acceleration_scale` (ratio, `challenge-v2-occupied-comfort`).
- **Closed V2 observations and pure evaluators.** Five closed observation
  kinds extend validation without changing V1 vocabulary:
  `PEDESTRIAN_INTERACTION` (`clearanceM`, `speedMps`, `yieldObserved`),
  `HAZARD_SAMPLE` (`reactionDelayS`, `clearanceM`, `brakeIntensity`),
  `ROUTE_SAMPLE` (`phase` `ROUTE`/`REROUTE`/`RECOVERY`, `waitS`, `durationS`,
  `turnCount`, `travelTimeS`), `SIGNAL_SAMPLE` (`state`
  `RED`/`YELLOW`/`GREEN`/`ALLWAY_STOP`, `stopped`, `launchAccelerationMps2`,
  `waitS`) and `SERVICE_STOP_SAMPLE` (`phase`
  `APPROACH`/`DWELL`/`DEPART`, `speedMps`, `dwellS`, `accelScale`). Caller
  `score`/`yielded`/points/XP fields, unknown fields, non-finite values and
  out-of-range values are refused. Each of the 15 evaluators is a pure
  deterministic function of the frozen plan and validated observations:
  threshold samples must meet/lower-bound the plan's `thresholdValue` in the
  declared unit (e.g. clearance ≥ threshold, approach speed ≤ threshold,
  reaction delay ≤ threshold, dwell ≥ threshold) and the two probability
  templates require `matched / opportunities >= threshold` over `target`
  observed opportunities. Non-applicable phases/states and samples outside the
  declared zone are reported and ignored; incident deduplication/budget,
  deadline tick (including `DEADLINE_EXPIRED`), incident failure, early
  violation failure, completion at target and exclusion on invalid/unsupported
  observations follow the V1 contract. Verdicts are frozen with closed
  statuses/reasons, `measuredValue`, `progress`, `fingerprint` independent of
  observation order, threshold key/unit/default/value details and `explanations`
  linked to the consumed observation kind/tick/reference ID (`V2_*` closed
  explanation codes). No template requires walking or V3 capability.
- **Preflight.** Context adds closed optional `parameterKeys` (only real
  covered V2 keys; unknown/malformed context is `INVALID_CONTEXT`); missing
  parameter keys produce gap `PARAMETER_KEY:<key>` and
  `PARAMETER_KEY_UNAVAILABLE`, missing V2 capabilities produce
  `CAPABILITY_MISSING` gaps, forbidden capability tokens produce
  `FORBIDDEN_CAPABILITY`, and sessions/zones/evaluators/routes/deadlines use
  the existing closed preflight refusals.
- **Composed catalog.** `COMPOSED_CHALLENGE_CATALOG`
  (`challenge-catalog-composed-v1`) merges `V1_CHALLENGE_CATALOG` (12) and
  `V2_CHALLENGE_CATALOG` (15) through `composeChallengeCatalogs` into 27
  templates across 11 families with unique IDs, titles, objective signatures
  and dialogue keys. V1 templates, versions, families, reward policies,
  family/day reward identities `challenge-reward(family, dailyDate)` and
  record identities `<templateId>@v<version>` are preserved byte-for-byte;
  collisions are refused closed.
- **Explicit V2 R-key coverage.** `V2_CHALLENGE_KEY_COVERAGE` (aliases
  `V2_CHALLENGE_COVERAGE`/`V2_CHALLENGE_COVERAGE_ENTRIES`,
  `getV2ChallengeCoverage`, `getV2ChallengeKeyCoverage`,
  `validateV2ChallengeCoverage`) reports all 56 V2 R keys explicitly:
  exactly the 15 template keys are `covered: true` /
  `status: 'CHALLENGE_COVERED'` / `reason: 'COVERED_BY_V2_CHALLENGE_TEMPLATE'`
  with real unit/range/default and template/evaluator provenance; all 41
  remaining R keys (including 17 of the 32 PBI 356 covered-context keys and
  all 24 unconsumed R keys) are `covered: false` /
  `status: 'NOT_YET_COVERED'` / `reason: 'NO_V2_CHALLENGE_TEMPLATE'` with
  null template fields. No key is hidden or falsely claimed covered; V2
  catalog statuses/capability registry remain `RESERVED`/unimplemented/not
  estimable/not learnable (`evidence: null`).
- **Director, panel and main composition.** `src/main.js` constructs the live
  in-memory challenge director with `COMPOSED_CHALLENGE_CATALOG`, adds V2
  context capabilities and covered parameter keys to its real service-zone
  world, and passes the composed catalog to checkpoint/savefile director
  restore and snapshot validation. V2 attempts use the same director
  offer/accept/activate/evaluate/complete/fail/retry/cooldown/snapshot
  lifecycle, personal records, family/day reward settlement through
  `PlayerProgress.creditMission`, reactions (`xpDelta: 0`, `penalty: 'NONE'`)
  and no negative/debit XP path. `director.readModel()`/`panelView()` expose
  `templateCount`, `families` and 27 unique `templates` rows;
  `projectChallengesReadModel` copies/deduplicates them, and the missions
  dialog renders 27 template rows (V1+V2) plus existing offer/attempt/result/
  records sections without adding listeners, reads while closed or >10 Hz
  refresh. Under `/?test`, `sim.v2Challenges` exposes the composed/V2 catalogs,
  coverage report, templates, pure validation/planning/preflight/evaluation
  helpers and coverage lookup (read-only; no normal-driving state writes).
- **Limits / follow-up.** Live world-event/observation producers feeding V2
  observation facts from the fixed 120 Hz loop (beyond deterministic probe/
  test facts), R estimators/evidence/learning, live persistence of V2
  attempt observations and 3D/HUD feedback remain Planned. Only 15 of the 56 R
  keys (15 of 32 with PBI 356 context consumers) are challenge-covered; the
  remaining 41 are explicitly reported as not yet covered. The V2 module is a
  pure CPU ES module with no DOM, renderer, wall clock, timers, network,
  unseeded randomness, second ledger/store or XP debit path.

## 9. Free play, Chaos, recovery and destruction

### 9.1 Session kinds and isolation

- `SessionKind` is `ACADEMY` or `CHAOS`, independent of `AUTO`, `MANUAL` and
  `LEARNING`. Both publish identical capabilities: select any vehicle, free
  drive, all control modes, destructible decor, world reset, checkpoint
  restore and session records. No base vehicle/taxi access is gated.
- Chaos starts an isolated world (`sessionKind = CHAOS`) with its own
  checkpoint. On first entry, the chosen Academy driving profile is copied
  explicitly: independent `profileId`/`versionId`, `BASE` provenance, no
  source segments, recomputed checksum. `progressTransferred = false`,
  `sourceSegmentsTransferred = 0`. Chaos `LEARNING` and sliders modify only
  the copy; later Academy versions do not alter Chaos and vice versa.
- Academy campaign, daily, XP, rewards and economic ledger are suspended in
  Chaos and receive no events. The isolation gate rejects `DAILY_INGEST`,
  `DAILY_ADVANCE`, `XP_MISSION`, `XP_DAILY`, `XP_ACTIVE_TIME` and
  `CAMPAIGN_SETTLE` with `SESSION_KIND_ISOLATED`. Chaos statistics, records
  and profiles save separately.
- Only two transfers are permitted: profile copy Academy→Chaos and explicit
  style copy Chaos→Academy. Style copy validates the profile/checksum,
  creates a new Academy version through the `learningEpoch` barrier, and
  transfers zero progress, daily rewards, XP, campaign rewards, checkpoints,
  records or unlocks. Other promotion attempts return `PROMOTION_REFUSED`;
  a progress field in a transfer request is `PROGRESS_TRANSFER_REFUSED`.
- Session switch closes the current segment, captures the world, commits one
  checkpoint, then invalidates the old world's jobs. Late results check
  `sessionId`, `worldEpoch`, `learningEpoch`. If commit fails, return
  `SAVE_FAILED` without advancing epochs, writing a checkpoint, cancelling
  jobs or releasing input; the current world remains. Only one live world
  exists. Returning to Academy resumes its checkpoint paused/`AUTO`, with no
  offline time or income.
- **Implemented contract (PBI 351).** `src/core/sessions.js` exports
  `SESSION_KINDS`, `SESSION_MODES`, `SESSION_CAPABILITIES` (identical frozen
  capability record and digest for both kinds; `capabilitiesForSession`,
  `validateSessionMode`, `sessionCapabilityMatrix`), `createIsolationGate`
  (closed operations; `DAILY_INGEST`, `DAILY_ADVANCE`, `XP_MISSION`,
  `XP_DAILY`, `XP_ACTIVE_TIME`, `CAMPAIGN_SETTLE`, mission/economy/KPI/company
  writes reject with `SESSION_KIND_ISOLATED` in Chaos; foreign
  `sessionId`/`sessionKind` reject with `FOREIGN_SESSION`; allowed guarded
  actions run only after authorization), `validateSessionSlots` (missing/null
  slots normalize to `null`, `DUPLICATE_SESSION` for the same `sessionId` in
  both slots, per-session `xpBySession` and sum-only `totalXpBalance`),
  `validateDecorSlots`, `validateSessionSavefileSlots` and
  `buildSessionReport` (separated per-session read model, `SAVEFILE_EMPTY`,
  `ACTIVE_SESSION_MISSING`). `buildDecorSnapshot`/`validateDecorSnapshot`
  checksum sorted `INTACT`/`MOVED`/`BROKEN` object states (`damage`,
  transforms, totals, `sessionId`/`sessionKind`/`worldEpoch`) with
  `CHECKSUM_MISMATCH`, `DECOR_SESSION_MISMATCH` and `INVALID_DECOR` refusals.
  `validateSessionCheckpointRecord` delegates to the real PBI 340 validator
  with expected session identity and decor slot binding.
  `copyProfileForSession` (`copyProfileToChaos`) validates the source
  checksum and creates an independent BASE-provenance copy in the injected
  profile store (new deterministic profile/version IDs, no parent/segments/
  interventions, recomputed checksum, byte-identical source, zero progress
  fields accepted: `PROGRESS_TRANSFER_REFUSED`; reverse copies
  `PROMOTION_REFUSED`). `transferStyleToAcademy` permits only explicit
  Chaos->Academy style copy through the real
  `createProfileBarrier().importProfile` pending/commit path with zero
  progress/daily/XP/campaign/checkpoint/record/unlock/segment/economy transfer
  and the same closed refusal codes. `createSessionCoordinator` composes the
  real `createCheckpointService` over the injected repository and protected
  fact registry with adapter ports: `switchSession` closes the current
  segment, advances `worldEpoch`/`learningEpoch`, captures and commits one
  checkpoint transaction (`progressRows: []` for zero partial writes),
  invalidates old-session jobs, restores or starts the target session and
  launches `PAUSED`/`AUTO`/input released with `rewardsReapplied: 0` and
  `offlineTicksCredited: 0`; commit failure returns `SAVE_FAILED`, restores
  epochs/segment and leaves active session, input, jobs and repository rows
  untouched. `validateSessionJobResult`/`acceptJobResult` reject late results
  (`LATE_RESULT`: `FOREIGN_SESSION`, `STALE_EPOCH`, `INVALIDATED_JOB`).
  `audit()` validates stored checkpoints/decor/jobs for orphan detection.
  Verified by `tests/sessions-chaos.test.mjs` (20 deterministic transitions,
  commit failure rollback, profile isolation and gate/refusal coverage).
  **Partial limits:** pure foundation only; `src/main.js`/UI live composition,
  first-entry dialog, savefile slot wiring and network/server concerns remain
  planned (PBI 352/353 and release integration).

### 9.2 Recovery, world reset and style restore

| Action | Effect | Preserved |
| --- | --- | --- |
| `R` / recover vehicle | Moves the controlled vehicle to a validated `SAFE` point and restores mobility at the same tick boundary. Target: zero ticks to mobility; ≤2 s return-to-driving is a target contract, not a playtest claim. | Profile, XP, history, other vehicles, incident record. |
| Fresh city, keep style | Rebuilds vehicles, traffic and decor from initial scenario state. Closes segments/rides/challenges once with `SCENARIO_RESET`; invalidates old-world jobs `WORLD_RESET`; increments `worldEpoch`, `learningEpoch`, `economyEpoch`; starts paused/`AUTO`. | Active profile with evidence, preferences, XP/level, daily set, rewards, mission progress; history closes as a new economy series without deleting prior series. |
| Restore style | Activates a chosen profile version through the `learningEpoch` barrier. | Current physical world and progress; does not repair the world. |

- `R` validates placement and zero colliders; no safe point → `NO_SAFE_POINT`.
  It does not close a passenger-less ride if the route remains feasible.
- In Academy, a ride with a passenger ends once as `FAILED` /
  `RECOVERED_WITH_PASSENGER`, revenue 0, terminal, applying service/review
  rules once. A second `R` closes nothing. In Chaos, the challenge declares
  whether `R` invalidates the attempt; retry is immediately available.
- A port that withdraws XP is refused with `XP_WITHDRAWN`; any mutation of
  progress/profile/rewards by recovery is refused with `PROGRESS_MUTATED`.
- World reset prepares first, writes a durable `SCENARIO_RESET` checkpoint
  before committing world changes, closes each active activity once (no invented
  revenue, no mission completion, no reward grant), invalidates old jobs,
  starts a new economy epoch and marks replay discontinuity. A failed commit
  keeps the previous checkpoint, world and epochs; repeated reset is
  idempotent. History/daily/rewards/missions/profiles/XP stay intact.
- The reset dialog is short and explicit. Failed preparation/commit keeps the
  previous checkpoint.

**Implemented contract (PBI 352).** `src/core/session-operations.js` exports
`createRecoveryOperation`, `createWorldResetOperation`,
`createStyleRestoreOperation`, `createSessionOperations` and frozen contracts
(`SESSION_OPERATIONS_VERSION = '352-session-operations-v1'`,
`SESSION_OPERATION_CODES`, `WORLD_RESET_LAUNCH`, `WORLD_RESET_REASON = 'SCENARIO_RESET'`,
`WORLD_JOB_INVALIDATION_REASON = 'WORLD_RESET'`,
`RECOVERY_WITH_PASSENGER_REASON = 'RECOVERED_WITH_PASSENGER'`). All results
are deep-frozen closed-code records carrying structural `sideEffects` counters
and the module creates no second ledger, store, clock, queue, loop or renderer
(no wall clock, timers, DOM, renderer or `Math.random`). Verified by
`tests/recovery-reset.test.mjs` using real domain contracts/ports.

- **Recovery.** `createRecoveryOperation({ sessionId, sessionKind, world,
  safePointPort, rides, protectedFacts? }).recoverVehicle(vehicleId, { tick,
  atBoundary?, requested? })` is synchronous at one tick boundary. Unknown
  placement fields (`x`, `z`, `safePoint`, …) are refused `INVALID_INPUT` (no
  arbitrary teleport); only the port's validated candidate with explicit zero
  colliders is placed (`NO_SAFE_POINT` for no candidate, occupied colliders
  or unvalidated colliders). Only the controlled vehicle is moved via
  `world.placeVehicle` (`mobilityRestored: true`, `movementTicks: 0`) and no
  world repair/reset/challenge/segment/checkpoint/job API is called. A
  passenger-less ride remains active/claimed when feasible. In Academy a
  passenger-carrying ride calls `rides.closeWithPassenger` once with reason
  `RECOVERED_WITH_PASSENGER`, validates terminal `FAILED` state, zero net
  revenue delta (and unchanged ledger revenue port), and one
  service/review application; duplicate closure is refused
  `SERVICE_RULES_DUPLICATED`. A second `R` at the same tick returns
  `IDEMPOTENT` with zero side effects and closes/moves nothing. In Chaos the
  ride is left to the challenge declaration (`delegatedToChallenge: true`).
  Optional `protectedFacts.snapshot()` (with `xpBalance` plus
  profile/progress/reward/history facts, and optional `restore`) guards every
  port stage: a lower XP balance refuses `XP_WITHDRAWN`; any other protected
  mutation refuses `PROGRESS_MUTATED`, restoring when possible and never
  placing the vehicle after a violation.
- **Fresh city, keep style.** `createWorldResetOperation({ sessionId,
  sessionKind, playerId, profileId, activeVersionId, initialEpochs?, resetPort,
  checkpointPort, protectedFacts?, versions? }).resetWorld({ tick, atBoundary?,
  crashAt? })` is async. It computes `worldEpoch+1`/`learningEpoch+1`/
  `economyEpoch+1`, frozen `WORLD_RESET_LAUNCH` (`paused: true`, `mode: 'AUTO'`,
  `inputReleased: true`, `manualVehicles: 0`), a marked replay-discontinuity
  record and the next checkpoint context; calls `resetPort.prepare(request)`
  with zero live mutation expected; captures the staged reset record through
  `checkpointPort.capture` (validating record session/profile/tick/epochs) and
  commits it durably through `checkpointPort.commit` with `progressRows: []`
  **before** calling `stage.activate`. `stage.activate` applies the staged
  world/activities and must report `closed.segments`/`closed.rides`/
  `closed.challenges` once with `SCENARIO_RESET` (rides zero revenue delta),
  `jobs` with `reason: 'WORLD_RESET'` plus invalidated job IDs, `economy` with
  `EXPLICIT_RESET` series `previousEpochIndex + 1` and preserved history,
  `launch` paused/`AUTO`, and zero mission completions/reward grants/XP writes.
  The result exposes `checkpointCommittedBeforeWorldCommit: true`, normalized
  `closed`/`jobs`/`economySeries`/`launch`/`replayDiscontinuity`, preserved
  facts (`activeProfile`, `profileEvidence`, `preferences`, `xp`, `level`,
  `dailySet`, `rewards`, `missionProgress`, `history`, `priorEconomySeries`),
  `inventedRevenueMinorUnits: 0`, zero profile/XP/reward/mission writes and
  side-effect counters for world/vehicle/decor resets, segment/ride/challenge
  closes, job invalidations, economy epoch open, checkpoint and launch. Failed
  prepare returns `PREPARE_FAILED`; failed capture/commit returns `SAVE_FAILED`
  with `checkpointCommitted: false`, `previousCheckpointPreserved: true`, zero
  side effects and previous checkpoint/world/epochs/jobs unchanged (stage
  `abort()` called). A captured checkpoint whose context/epochs do not match
  the next staged context is refused before commit. Optional `protectedFacts`
  guards profile/XP/daily/campaign/reward/preferences snapshots (withdraw ->
  `XP_WITHDRAWN`, other mutation -> `PROGRESS_MUTATED`). Repeated reset at the
  same tick returns `IDEMPOTENT` with zero side effects, no new checkpoint,
  epoch bump or closure; a later tick may reset again. `validateJobResult`
  delegates late old-world results to the real PBI 351
  `validateSessionJobResult` (`STALE_EPOCH`/`INVALIDATED_JOB`); the injected
  reset stage composes real segment ledger (`SCENARIO_RESET` close reason
  added in `src/sim/segments.js`), ride FSM + tariff/ledger/reviews,
  challenge-director `handleWorldChange`, economy-clock `openEpoch
  EXPLICIT_RESET`, jobs and PBI 340 checkpoint service in tests.
- **Restore style.** `createStyleRestoreOperation({ sessionId, sessionKind,
  playerId?, profileId?, barrier, untouchedFacts? }).restoreStyle({ tick,
  versionId, profileId?, atBoundary? })` calls only the injected real PBI 296
  `barrier.restore({ tick, versionId, profileId? })`. Pending first call returns
  `ok: true`, `status: 'PENDING'`, `code: 'TICK_NOT_REACHED'`,
  `resolveAtTick = tick + 1`, `noWrites: true` and zero side effects; duplicate
  pending calls report `duplicate: true`. Committed barrier returns `COMMITTED`
  with `learningEpoch`/`previousLearningEpoch`, closed/opened segment IDs and
  `PROFILE_CHANGE` reason, cancelled old-generation jobs, activation version/
  tick, physical-state/version-mutation verification, `storeEffect: 'NONE'` and
  side-effect counters limited to one activation publish, one segment close and
  cancelled job count while world/vehicle/decor/economy/progress/XP/daily/
  reward/mission writes remain zero. `ALREADY_ACTIVE` (and `SAME_TARGET`) open
  no second barrier and write nothing. Barrier refusal or throw returns
  `BARRIER_REJECTED`/`BARRIER_FAILED` with `writesNothing: true` and zero side
  effects (post-publication failure reports actual preserved counts honestly);
  `checkGeneration` delegates old-generation/late-result refusal to the real
  barrier (`STALE_GENERATION`/`LATE_RESULT`). Optional `untouchedFacts` guards
  world/progress/economy snapshots and refuses mutation.
  **Partial limits:** pure module only; live `src/main.js`/UI composition,
  reset dialog, first-entry Chaos dialog and durable profile activation pointer
  wiring remain planned (PBI 353/release integration). `src/sim/segments.js`
  now accepts `SCENARIO_RESET` as a closed segment close reason; modes-owned
  `SEGMENT_CLOSE_REASONS` remains unchanged.

### 9.3 Destructible decor and play zones

- Six archetypes (calibration proposals for thresholds): light fence, cone,
  crate, bin, decorative sign, street furniture. Three playground zones
  derived from real layout data: skid parking (largest intersection inset),
  ramp (longest lane ≥ 60 m; ramp 12 m × 3.2 m × 0.6 m), demolition alley
  (longest sidewalk ≥ 24 m) with 35 objects covering all six archetypes and
  packs every fourth slot for chain reactions. Each zone has 3 intro points on
  drivable surface and 2 routes. Edge policies: `REDIRECT_TO_ENTRY` (skid
  parking), `CONTINUE_IN_LANE` (ramp), `STOP_AT_EDGE` (alley).
- State machine `INTACT → MOVED → BROKEN`; `BROKEN` is terminal per
  generation; only `restore`/`reset`/new generation reopens it. Impulses
  accumulate per object; thresholds are `moveImpulseNs = mass × vMove` and
  `breakImpulseNs = mass × vBreak` (provisional). Same impact path for
  `MANUAL`, `LEARNING` and `AUTO`; source is counted, never used to alter
  outcome.
- Vehicle reaction: `min(impulse, mass × 12 m/s)` (e.g. 60 N·s on 1400 kg
  changes velocity by 0.0429 m/s). Light objects do not act as invisible walls.
  Displaced blocking objects remain physical obstacles and are reported to
  the autonomous context via `queryObstacles` regardless of camera. Structural
  buildings, road surfaces, intersections, STOP lines and signal heads are
  never destructible; layout rules remain intact.
- Event `DESTRUCTIBLE_BROKEN` carries stable event identity once per object +
  generation with real instigator (vehicle or physical chain object); AI
  impacts do not fabricate player credit. Chain depth ≤ 3, max 8 neighbours,
  radius 2.6 m.
- Caps: 96 objects/colliders, 192 active fragments, 6 live physical colliders
  in the fixed 96-obstacle registry (90 may be buildings), 24 reactions per
  incident, 256 retained identities, 4,096 replay events, 4 impact voices,
  14 total voices, 8 audio buffers.
- Feedback: 6 material playback rates — fence WOOD 0.82, crate WOOD 0.70,
  cone PLASTIC 1.25, bin METAL 1.05, furniture METAL 0.60, decorative sign
  GLASS 1.45; normalized intensity `min(1, impulse / breakImpulseNs)` with
  light < 0.85. Before an audio user gesture, reaction is `AWAITING_GESTURE`
  with visual `SHOCK_RING` and explicit “visual effect” text; visual feedback
  never depends on audio. LOW quality reduces fragments (1 vs 3) only, never
  state, events or obstacles.
- Fragments are cosmetic: lifetime 120 ticks, `blocksTraffic: false`,
  `producesScore: false`, `createsCollisions: false`; a full pool drops
  excess fragments with a counter, never gameplay events.
- Replay reads only the sealed recording chunk and keeps
  `DESTRUCTIBLE_BROKEN`/`WORLD_RESET` in order; zero simulation, physics,
  policy, award or learning artifacts. An absent event produces no reaction.
- Checkpoint stores decor state, damage, transforms, session/world epoch and
  checksum. Restore rejects foreign/corrupt/inconsistent snapshots and opens
  a new generation. HUD shows short material/impact feedback without XP-loss
  messaging. **Implemented snapshot foundation (PBI 351):**
  `buildDecorSnapshot`/`validateDecorSnapshot` in `src/core/sessions.js`
  provide the checksummed decor slot bound to `sessionId`/`sessionKind`/
  `worldEpoch` with closed `INTACT`/`MOVED`/`BROKEN` states and object limit.
- **Implemented contract (PBI 353).** `src/sim/destructible.js` exports
  `createDestructible(options)`, `derivePlayZonesFromLayout(layout)`,
  `createWorldLayoutPorts({ map, graph, sidewalkSections })`,
  `computeVehicleReaction`, `evaluateImpactFeedback`,
  `destructibleBrokenEventId`, `readSealedReplayChunk`,
  `isStructuralObjectId`, `createDecorCheckpointAdapter`,
  `createDecorWorldResetAdapter` and frozen constants (`DESTRUCTIBLE_VERSION
  = '353-destructible-v1'`, `DESTRUCTIBLE_LIMITS`, `DESTRUCTIBLE_STATES`,
  `DESTRUCTIBLE_ARCHETYPES`, `DESTRUCTIBLE_ZONES`, `EDGE_POLICIES`,
  `ZONE_EDGE_POLICIES`, `STRUCTURAL_CATEGORIES`, `RAMP_DIMENSIONS`,
  `DESTRUCTIBLE_MATERIAL_RATES`, `DESTRUCTIBLE_ARCHETYPE_DEFS`,
  `DESTRUCTIBLE_REASONS` closed vocabulary, `DESTRUCTIBLE_BROKEN_EVENT`
  schema). The module is pure deterministic CPU ES code with no DOM,
  renderer, Three.js, wall clock, timers, network, storage or `Math.random`;
  structural side-effect counters `xpWrites`/`scoreWrites`/`ledgerWrites`/
  `profileWrites` remain zero.

  - **Layout-derived zones.** Injected `map`, `lanePort`, `intersectionPort`
    and `sidewalkPort` facts are validated closed (`LAYOUT_*_MISSING`,
    `LAYOUT_*_EMPTY`, `LAYOUT_*_INVALID`, `INVALID_LAYOUT_MAP`,
    `NO_RAMP_LANE_60M`, `NO_SIDEWALK_24M`) without inventing geometry.
    `SKID_PARKING` uses the largest intersection inset (with
    `REDIRECT_TO_ENTRY`), `RAMP` uses the longest lane >= 60 m with the
    documented 12 m x 3.2 m x 0.6 m `RAMP_DIMENSIONS` (`CONTINUE_IN_LANE`) and
    `DEMOLITION_ALLEY` uses the longest sidewalk >= 24 m (`STOP_AT_EDGE`).
    Each zone carries 3 intro points on drivable surface (intersection inset
    or real lane centerlines) and 2 routes. 35 deterministic objects cover
    all six archetypes (`LIGHT_FENCE`, `CONE`, `CRATE`, `BIN`,
    `DECORATIVE_SIGN`, `STREET_FURNITURE`) and every fourth global slot
    (`4,8,...,32`; 8 packs) carries `chainPack` for chain reactions. The
    `createWorldLayoutPorts` adapter derives real map/graph lanes, computed
    intersection insets and the authored 5 m x 90 m `streets.sections`
    sidewalk frames; `resolveEdge` applies the declared policies.
  - **State machine, impulses and reaction.** `INTACT -> MOVED -> BROKEN`;
    `BROKEN` is terminal per generation and further/late/replayed impacts
    return `IGNORED_TERMINAL`/`BROKEN_TERMINAL` without events. Impulses
    accumulate per object; provisional calibration thresholds are
    `moveImpulseNs = massKg * vMoveMps` and
    `breakImpulseNs = massKg * vBreakMps` (definitions per archetype are
    documented proposals). `computeVehicleReaction` applies
    `min(impulse, objectMassKg * 12 m/s) / vehicleMassKg` to the vehicle
    (60 N·s on 1400 kg = 0.042857 m/s; light caps included). The same path
    runs for `MANUAL`/`LEARNING`/`AUTO`: mode and source are counted in
    `stats().impacts.byMode/bySource`, never used to change state, event
    payload, feedback or reaction. `MOVED` objects enter the fixed 96-obstacle
    registry (<= 90 structural/building entries + <= 6 live physical
    colliders) and are returned by `queryObstacles`/`obstacleFrame` in
    road-context-compatible obstacle shape independently of camera/renderer;
    `BROKEN` removes the collider. Structural buildings, roads, intersections,
    STOP lines and signal heads are refused with `STRUCTURAL_NOT_DESTRUCTIBLE`
    on impact/break/registration and layout stays intact.
  - **Events, chains and caps.** `DESTRUCTIBLE_BROKEN` is published on the
    real validated event bus with stable
    `destructible-broken:<generation>:<objectId>` identity once per object +
    generation and real instigator (`VEHICLE` or `CHAIN_OBJECT`); only direct
    `PLAYER` vehicle impacts set `creditPlayer: true`, so AI impacts never
    fabricate player credit. Chains use radius 2.6 m, <= 8 neighbours, depth
    <= 3, provisional full break-impulse transfer (`CHAIN_IMPULSE_FACTOR = 1`)
    and <= 24 reactions/incident; overflow returns
    `INCIDENT_REACTION_LIMIT`. Enforced caps: 96 objects, 192 active
    fragments, 6 live physical colliders + 90 structural obstacle slots in the
    fixed 96-obstacle registry, 256 retained identities (FIFO with eviction
    counter), 4,096 replay events (FIFO with counter), 4 impact voices, 14
    total voices and 8 audio buffers, each with closed reasons/counters.
  - **Fragments and feedback descriptors.** Broken objects spawn cosmetic
    fragments (120-tick lifetime, `blocksTraffic: false`,
    `producesScore: false`, `createsCollisions: false`); `HIGH` spawns 3 and
    `LOW` quality spawns 1 only (never state/events/obstacles); full pool
    drops excess fragments with `droppedFragments` and no gameplay events.
    `evaluateImpactFeedback` publishes pure descriptors/states with six
    material playback rates (`LIGHT_FENCE` WOOD 0.82, `CRATE` WOOD 0.70,
    `CONE` PLASTIC 1.25, `BIN` METAL 1.05, `STREET_FURNITURE` METAL 0.60,
    `DECORATIVE_SIGN` GLASS 1.45), intensity `min(1, impulse / breakImpulseNs)`,
    `light = intensity < 0.85`, and before an audio user gesture
    `AWAITING_GESTURE` with visual `SHOCK_RING` plus explicit “visual effect”
    text; visual feedback never depends on audio. Playback states are pure
    data (`AWAITING_GESTURE`/`PLAYBACK`/`VOICE_LIMIT`) with voice/buffer caps.
  - **Snapshot, adapters and replay.** `captureDecorSnapshot`/
    `restoreDecorSnapshot` reuse PBI 351 `buildDecorSnapshot`/
    `validateDecorSnapshot` bound to `sessionId`/`sessionKind`/`worldEpoch`;
    tampered (`CHECKSUM_MISMATCH`), foreign (`DECOR_SESSION_MISMATCH`) and
    inconsistent (`INCONSISTENT_DECOR_SNAPSHOT`: object set/archetype/order,
    > 6 `MOVED`) snapshots are refused without mutation, and valid restore
    opens a new monotonic generation and rebuilds `MOVED` colliders.
    `createDecorCheckpointAdapter` supplies the PBI 340 `decor` slot
    (capture/validate/restore). `worldReset`/`sessionReset`/`reset` increment
    generation deterministically, reopen only `INTACT` objects/fresh world,
    clear fragments/colliders/current-generation identity and incident state
    within caps, append a `WORLD_RESET` marker to replay, advance the real
    event bus world epoch when given, are idempotent at the same tick and
    never write XP/score/ledger/profile. `createDecorWorldResetAdapter`
    publishes a PBI 352 `prepare`/stage `activate`/`abort` decor slice.
    `sealReplayChunk`/`readSealedReplayChunk` keep only
    `DESTRUCTIBLE_BROKEN`/`WORLD_RESET` in recorded order with checksummed
    read-back, zero simulation/physics/policy/award/learning artifacts, no
    live mutation and no reaction for absent events.
  - **Composition and limits.** `src/main.js` builds the real layout ports
    from `serviceZones.map`/`graph` and `streets.sections`, creates the
    destructible runtime on the shared real `events` bus and fixed 120 Hz
    loop, registers the `decor` checkpoint adapter (including savefile import
    restore), and exposes `sim.destructible`, `sim.decorCheckpointAdapter`
    and `sim.decorReset` under `/?test`. Verified by
    `tests/destructible.test.mjs` (16 deterministic tests) and
    `tools/probe-destructible.mjs` (impact, moved obstacle independent of
    camera, structural refusal, reset idempotency, snapshot/restore,
    checkpoint slot and replay with zero console errors). **Partial limits:**
    automatic live physics/incident-driven impacts from the driving/fleet
    controller are not yet mounted (the real `applyImpact`/`breakObject`
    handle path is composed); PBI 353 predated the render/audio/HUD/replay
    consumers completed by PBI 354 below; live PBI 352 reset operation/UI
    control wiring remains planned.
  - **Implemented contract (PBI 354).** `src/sim/destruction-feedback.js`
    exports the pure deterministic `createDestructionFeedback` controller,
    `createDestructionReplay` projector and `projectSealedReplayChunk` helper
    with `DESTRUCTION_FEEDBACK_VERSION = '354-destruction-feedback-v1'`,
    `DESTRUCTION_REPLAY_VERSION = '354-destruction-replay-v1'`,
    `DESTRUCTION_FEEDBACK_LIMITS` and closed reason/state vocabularies.
    Material playback rates, normalized intensity `min(1, impulse /
    breakImpulseNs)`, light `< 0.85`, `AWAITING_GESTURE`/`PLAYBACK` and
    `SHOCK_RING` visual-effect text derive from the real PBI 353
    `evaluateImpactFeedback`/archetype definitions. Subscribed to the real
    validated event bus in `src/main.js`, the controller emits a frozen reaction
    descriptor and short HUD copy for every unique `DESTRUCTIBLE_BROKEN`: before
    an audio gesture `AWAITING_GESTURE` + `SHOCK_RING` + "visual effect" text
    with zero voices, after a real gesture up to 4 impact voices / 14 total
    voices / 8 audio buffers, with duplicate event IDs suppressed (no second
    ring, fragment, HUD update or voice) and bounded 192-slot / 120-tick
    cosmetic fragments (LOW 1 vs HIGH 3 only, `blocksTraffic`/
    `producesScore`/`createsCollisions` false, excess drop counter). Visual
    ring/fragment/HUD output is produced before and independently of audio
    allocation; ring-pool overflow never blocks audio and voice-limit refusal
    never hides visuals. `src/fx/sound.js` extends the existing single
    AudioContext with procedural per-material AudioBuffers (WOOD/PLASTIC/METAL/
    GLASS, no files), six carried playback rates, bounded 4-voice polyphony and
    one-shot unlock notification; existing engine/road/rain/worklet behavior is
    unchanged. `src/world/destruction-fx.js` owns two preallocated
    hidden-until-event `InstancedMesh` pools (192 fragments, 32 shock rings) in
    the procedural scene with no per-frame mesh allocation, external assets,
    physics or collision; `src/ui/destruction-hud.js` owns a hidden-until-event
    `role="status"` (`aria-live="polite"`, non-colour material/visual/audio
    data attributes) strip whose text is identical before/after gesture, has
    zero listeners and rejects XP-loss/penalty wording. `src/main.js` steps the
    controller at 120 Hz, resets presentation on decor generation/reset/restore,
    updates the world/HUD from the single frame loop and exposes
    `sim.destructionFeedback` / `sim.destructionReplay` under `/?test`; the
    replay projector reads only sealed PBI 353 chunks, reproduces only
    `DESTRUCTIBLE_BROKEN`/`WORLD_RESET` in original order, suppresses
    duplicates, clears replay presentation on `WORLD_RESET`, returns `null` for
    absent events, fails closed on tampered/unsealed/unsupported sealed chunks
    through the PBI 353 read path, never calls simulation/physics/policy/award/
    learning code, mutates no live decor/controller/bus state and reports
    structural zero artifacts. Verified by `tests/destruction-feedback.test.mjs` (9 tests) and
    `tools/probe-destruction-feedback.mjs` (headless Chrome pre-gesture
    visuals/HUD, LOW/HIGH fragments, real gesture unlock, procedural voice
    playback/caps, duplicate suppression, sealed replay and zero console
    errors). **Partial limits:** automatic live collision/incident producers
    that call the real PBI 353 `applyImpact` path from driving/fleet physics
    remain planned; only cosmetic fragments/shock rings are rendered (decor
    object bodies keep their existing world representation); replay is a
    read-only projector/handle without a savefile replay-slot UI or playback
    controls; audio is verified by procedural buffer/voice/context stats and
    scheduling in headless Chrome, not by subjective waveform or audible
    listening tests.

## 10. UI, panels and persistence interactions

- All panels are read-only projections over domain read models; none keeps a
  second source of truth or recalculates objectives/KPIs/XP.
- Native `<button type="button">` triggers and `role="dialog"`
  (`aria-modal="true"`, labelled/described). Focus enters the dialog;
  `Tab`/`Shift+Tab` stay inside; `Escape` closes through the pause focus port
  and restores previous focus. No listeners on `window`/`document` from
  panels; driving keys remain game keys.
- Closed panel refresh returns `SKIPPED_CLOSED` with zero reads/renders;
  open panels refresh at most at 10 Hz and unchanged state returns
  `SKIPPED_UNCHANGED`. Mission panel exposes `data-state`,
  `data-attempt-state`, `data-failure`, `data-replay`; progress bars use
  semantics, not colour alone.
- Mission panel states: available, active, completed, failed (closed reason,
  tick, reached progress), locked (missing prerequisites), inspected (no
  attempts/writes), replay available (`attempt n of 8` + profile policy);
  applied definition version is displayed, never the newest definition by
  mistake. It never starts replay.
- Progress panel shows balance, level, level progress, active time, at most
  12 visible history rows, the three daily objectives, window, reset time,
  timezone and expiry reason; no retry button.
- Feedback after a consequence keeps mission outcome, style fidelity and
  service consequence in separate lines and never shows XP-loss/penalty
  promises. KPI/review decreases may be visible without touching XP.
- Persistence interfaces are specified in [PERSISTENCE.md](PERSISTENCE.md).
  Checkpoints store mission tracker snapshots, campaign journal, daily/XP
  state, challenge/director state, Chaos decor/records and session epochs.
  Restore re-verifies snapshots via real owners, never reapplies rewards, and
  keeps Chaos and Academy progress separate.
- **Implemented (PBI 350).** `src/ui/missions-panel.js` mounts the single
  accessible `missions` dialog (`F4` hotkey/pause row) on the PBI 336 panel
  host, with campaign/tutorial, daily, progress/XP and challenge sections
  projected read-only from the real domain read models (`campaign.readModel`,
  `tutorial.readModel`, `daily.readModel`, `progress.readModel`,
  `director.panelView`). Mission rows expose `data-state`,
  `data-attempt-state`, `data-failure`, `data-replay` and the applied
  definition version; objectives, rewards, windows, gates, settlements,
  `levelProgress`, active time, newest 12 ledger rows, daily timezone/offset/
  reset/expiry/window/reward fields and challenge records/reactions/XP
  statements are displayed verbatim (semantic `role="progressbar"` bars, no
  local objective/XP/verdict computation). Native `type="button"` controls
  send intents through the panel host (`campaignStart/Replay`,
  `tutorialStart/Pause/Resume/Retry/SkipStep/SkipTutorial`, `dailyClaim`,
  `challengeRequestOffer/SetOffersEnabled/Accept/Decline/Retry/ContinueDriving`)
  to the real in-memory domains composed in `src/main.js`, displaying the
  real returned status/refusal/duplicate codes; text never promises lost XP,
  penalties or ungranted rewards. Closed panels do zero reads/renders, open
  refresh is capped at 10 Hz, focus traps/restores through the pause port and
  no global listeners are added. Verified by `tests/missions-ui.test.mjs` and
  `tools/probe-missions-ui.mjs`; live world-event mapping and durable
  persistence remain planned.

## 11. Acceptance checklist (target)

- [x] 8 campaign stages, 5-step tutorial, 8 stable mission IDs and standalone
      comfort catalog behave as specified; stage completion needs real facts
      (PBI 332, `src/sim/campaign.js`, `src/sim/tutorial.js`,
      `tests/campaign.test.mjs`, `tools/probe-campaign.mjs`).
- [x] Mission schema states/failures/windows/budgets and both idempotency
      registries satisfy fixed limits and snapshot/restore rules (PBI 328,
      `src/sim/missions.js`, `tests/missions.test.mjs`).
- [x] Campaign/tutorial/daily/progress/challenge panels are accessible read-only
      projections with real intent ports, closed zero work, <=10 Hz open
      refresh and zero global listeners (PBI 350, `src/ui/missions-panel.js`,
      `tests/missions-ui.test.mjs`, `tools/probe-missions-ui.mjs`).
- [x] Comfort, follow, signals, city-copy, habit and fleet evaluators pass
      their dedicated pass/fail/refusal cases with structural read-only
      counters and 120 Hz windows (PBI 330, `tests/mission-evaluators-1.test.mjs`;
      PBI 331, `tests/mission-evaluators-2.test.mjs`).
- [x] Rewards settle once per identity, failed attempts consume attempt
      numbers, unlocks are additive, base access never blocks existing taxis
      (PBI 329, `src/sim/progress.js`, `tests/progress.test.mjs`).
- [x] XP ledger sums exactly in micro-XP, carries fractional time, never
      debits/lowers level, and rejects forged checkpoints (PBI 329,
      `src/sim/progress.js`, `tests/progress.test.mjs`).
- [ ] Daily set has exactly 3 missions, at least one manual without learning,
      stable seed/reload, DST 23/24/25 h, rollback/forward rules and no
      offline/backlog XP.
- [ ] All 12 V1 challenges validate; pure evaluators ignore HUD/caller
      scores; director enforces offer/cooldown/deadline/free-taxi/attempt
      rules; records only improve; demolition is Chaos-only.
- [x] Academy/Chaos isolation preserves fingerprints across 20 transitions;
      recovery, reset and style restore have separate effects; no XP loss.
      (PBI 351 verifies session isolation/transitions/profile copy and safe
      switch foundation in `tests/sessions-chaos.test.mjs`; PBI 352 verifies
      separate recovery/reset/style-restore operations in
      `src/core/session-operations.js` + `tests/recovery-reset.test.mjs`;
      live composition remains planned.)
- [x] Destruction obeys one impact path, caps, structural exclusions, material
      feedback and replay truth; Low quality never changes gameplay facts.
      (PBI 353 pure deterministic module `src/sim/destructible.js` +
      `tests/destructible.test.mjs` + real `/?test` `sim.destructible`
      composition/probe verify the runtime contract; PBI 354 adds the pure
      feedback controller and sealed replay projector
      `src/sim/destruction-feedback.js`, pooled instanced fragments/shock rings
      `src/world/destruction-fx.js`, accessible `src/ui/destruction-hud.js`,
      procedural material impact voices in `src/fx/sound.js` and
      `sim.destructionFeedback`/`sim.destructionReplay` under `/?test`, verified
      by `tests/destruction-feedback.test.mjs` and
      `tools/probe-destruction-feedback.mjs`; automatic live physics triggers,
      decor-body meshes and savefile replay-slot UI remain planned.)
- [ ] Every panel passes focus/Escape/no-global-listener/closed-panel-zero-work
      checks and uses no XP-loss wording.
