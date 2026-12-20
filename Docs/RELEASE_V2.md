# V2 Release Verification — PBI 359

Verification date: **2026-12-20**. Candidate branch: `loop-pbi/pbi-359`
(worktree `C:\Users\aandr\Sites\self-driving-academy\.worktrees\pbi-359`).

This report is the reproducible output of PBI 359: the extended 80-key catalog,
V1→V2 migration/rollback, extended V2 contexts and the 15 V2 challenge templates
(composed 12+15=27 catalog), verified end-to-end alongside V1 compatibility on
the integrated candidate. It adds **no product/runtime code changes** and does
not change `src/`; only verification tooling/docs are added by this task
(`tools/probe-release-v2.mjs`, `Docs/RELEASE_V2.md`, and documentation links /
status). The board move and `PBI/evidence/359.json` remain owned by the
orchestrator; neither `PBI/` files nor the canonical checkout were modified by
this task.

## 1. Candidate state and scope

- Candidate code state: `a7fb56fa` (`feat(release): verify V1 integration,
  browser flows and budgets [PBI 358]`) plus PBI 359 verification artifacts
  (`tools/probe-release-v2.mjs` and release docs). No product/runtime code
  changes were made during PBI 359.
- Base stack: Three.js r160 UMD + ES modules, no bundler, no npm dependencies.
- V2 scope audited: PBI **355** (80-key catalog/migration/rollback), **356**
  (extended contexts/shared policy), **357** (15 V2 challenge templates and
  composed catalog), and release dependency **358** (V1 release verification).
  V1 scope **288–354** (67 tasks) remains Done/evidenced and was re-verified
  for compatibility alongside V2.
- Board snapshot note: the audit is truthful about wherever the current task's
  board file lives. In this candidate worktree the base snapshot still had
  `PBI/To Do/359-v2-release-verification.md` (the canonical checkout has it in
  `PBI/In Progress`, owned by the orchestrator); PBI 359 is the current release
  task and is **not** part of the Done-coverage gate. The probe also explicitly
  allows evidence files for tasks still physically in `In Progress` (see §2) so
  it runs cleanly through `finish` while `PBI/evidence/359.json` exists before
  the physical Done move.
- Environment: Windows 11 (Node `win32`), Node **v24.19.0**, 16 logical CPUs /
  16 GB reported device memory (Node `totalMemoryBytes` 14,702,026,752; page
  `deviceMemory` 16), headless Chrome **156.0.0.0** (`HeadlessChrome/156.0.0.0`,
  CDP `--headless=new`), WebGL2 via `ANGLE (AMD, AMD Radeon(TM) Graphics
  (0x00001681) Direct3D11 vs_5_0 ps_5_0, D3D11)` with WebGPU post-processing
  active (`optics.mode = WebGPU`, `navigator.gpu` present), Three revision
  `160`, viewport **1264×569** at DPR 1 (window 1280×720), render target
  **1264×568**. All browser probes use fresh temporary Chrome profiles/DBs and
  isolated local ports; the probe-report environment label is recorded in
  `artifacts/release-v2.json`.

## 2. Board and evidence audit

Audited in the integrated worktree (`PBI/Done`, `PBI/To Do`, `PBI/In Progress`,
`PBI/evidence`) by `tools/probe-release-v2.mjs`:

| Check | Observed | Result |
| --- | ---: | --- |
| V1 PBIs 288–354 physically in `PBI/Done` | **67 / 67** | PASS |
| V1 PBIs in `PBI/To Do` or `PBI/In Progress` | **0 / 0** | PASS |
| V2 PBIs 355–357 physically in `PBI/Done` | **3 / 3** | PASS |
| V2 PBIs 355–357 in `PBI/To Do` or `PBI/In Progress` | **0 / 0** | PASS |
| Release dependency PBI 358 physically in `PBI/Done` | **yes** | PASS |
| Frontmatter `status: "Done"` and ISO `completed_at` on Done files | **71 / 71** | PASS |
| V1 evidence JSON files (`288`–`354`) present and valid | **67 / 67** | PASS |
| V2 evidence JSON files (`355`–`357`) present and valid | **3 / 3** | PASS |
| PBI 358 evidence JSON present and valid | **1 / 1** | PASS |
| All `PBI/Done` task files (288–358) with valid matching evidence JSON | **71 / 71** | PASS |
| Done tasks without valid evidence / invalid evidence | **0 / 0** | PASS |
| Evidence without Done task / evidence for `In Progress` tasks | **0 / 0** (allowed and reported separately) | PASS |
| Worktree `To Do` / `In Progress` tasks | 359 (worktree snapshot; canonical has 359 In Progress) | reported only |
| Other Done tasks outside V1 scope | 355, 356, 357, 358 (V2/release) | reported only |

Evidence validity requires `id` matching the task, `criteriaSatisfied: true`,
non-empty `result`, string `limitations`, and non-empty `checks` arrays of real
argv strings. Evidence files for tasks still in `In Progress` are validated and
reported in `evidenceForInProgress` instead of being flagged as
`evidenceWithoutDone`, so the orchestrator can run the probe via `finish`
before/after the physical move of 359; once a task is physically Done, its
evidence becomes mandatory. Zero gaps were observed on the candidate.

### V2 PBI acceptance-criteria review

| PBI | Acceptance criteria | Verified evidence in this report |
| --- | --- | --- |
| 355 | Full 80-key catalog (24 M + 56 R) with real units/domains/defaults and R status; migration preserves V1 values/units/provenance; missing keys marked `DEFAULT`/`CATALOG_DEFAULT` or `RESERVED_UNSET`; unknown keys/wrong units refused; rollback exact; non-representable edits refused; failed migration leaves source untouched and retryable | §4.1 |
| 356 | Authoritative pedestrian/hazard/crosswalk/routing/signal-yield-STOP/service facts at 120 Hz independent of camera; shared policy across actor kinds; V1 profile/no-R baseline byte-identical; 32 covered R keys consumed and 24 unconsumed explicit; closed refusals/explanations; fail-closed caps/floors; no V1 dependency on V2 | §4.2 |
| 357 | 15 V2 templates validate with pure evaluators and real units, wrong unit/unknown key/caller score/yield/walking V3 refused; composed 27-template catalog preserves V1 IDs/reward/record keys; explicit 15 covered / 41 uncovered R-key report; director + F4 panel work without duplicates or XP loss; V1 panel/challenges untouched | §4.3 |
| 358 | V1 release dependency remains Done with valid evidence, and V1 flows/progress/access/saves remain compatible alongside V2 | §2, §5 |

## 3. Project verification commands and exact results

All commands ran in the candidate worktree on 2026-12-20.

| Command | Exit | Observed result |
| --- | ---: | --- |
| `npm run verify` | 0 | `✓ packs: 10 files match manifest`; `✓ modules: 129 files parse; imports resolved`; `✓ no implicit game globals outside src/main.js`; `✓ static asset references resolve against the pack manifest`; `All checks passed.` |
| `npm run docs:map` | 0 | `Docs/CODE_MAP.md: 129 modules`; regenerated file byte-identical to HEAD (`git hash-object` = `7d4d18f314c8ff2437aadc577ffc141513957947`, empty diff); no manual edit. |
| `npm test` | 0 | `ℹ tests 1138` · `ℹ pass 1138` · `ℹ fail 0` · `ℹ skipped 0` (deterministic Node runner, sorted files, concurrency 1). |
| `npm run test:smoke` | 0 | Boot overlay hidden, `boot.fail: null`, stage `FINISHING THE STARTING GRID`; `sim.data()`: `frames: 9`, `mode: "WebGPU"`, `width: 764`, `height: 428`, `draw: 472`, `tris: 2265299`, `race: "free"`, fleet 64 (24 taxis + 40 civilians), traffic source `actors`; interaction: `race: "racing"`, `speed: 6.4`, `cam: 1`, `started: true`, `paused: true`, `studio: true`, `atlas: true`, `studioAfter: false`; `✓ first frame reached`; screenshot `artifacts/smoke.png`. Two known Three.js shader warnings, zero console errors. |
| `node tools/probe-release-v2.mjs` | 0 | New V2 release probe passed: board/evidence gaps 0; manifest exact; V2 355 catalog/migration/rollback/atomic checks; V2 356 120-tick + fresh-run determinism; V2 357 composed catalog/coverage/real panel flow; V1 compatibility flows; real budgets recorded; zero console errors. JSON report `artifacts/release-v2.json` (git-ignored). |
| `node tools/probe-release-v1.mjs` | 0 | V1 release probe still passes: V1 67/67 Done with 67 valid evidence files, all Done 71/71 evidenced, gaps 0; manifest 10 packs/192 meshes/13,861,885 B; free drive 135 frames/308 ticks at 53.1 avg fps p95 18.45 ms, 398 draws/1,964,153 tris; `.sdasave` 129,381 B vs cap 12,285,272 B; checkpoint row 106,152 B; IndexedDB JSON 127,774 B; flows race=racing/learning=true/fleet=64/economy=SETTLED/true/company=6/missions=FAILED/saveImport=true/destruction=BROKEN/35; zero console errors, 2 known shader warnings. |

### Existing browser probes — sequential run

All **22** browser probes (`tools/probe-*.mjs`, including the 21 existing probes
and the new `probe-release-v2.mjs`) were run sequentially with isolated
temporary Chrome profiles/DBs and their default unique ports. Every exit code
was 0; total run in this batch was 22 passed / 0 failed:

| Probe | Exit | Duration |
| --- | ---: | ---: |
| `tools/probe-campaign.mjs` | 0 | 10,431 ms |
| `tools/probe-checkpoints.mjs` | 0 | 19,614 ms |
| `tools/probe-company-panel.mjs` | 0 | 11,582 ms |
| `tools/probe-destructible.mjs` | 0 | 10,453 ms |
| `tools/probe-destruction-feedback.mjs` | 0 | 11,258 ms |
| `tools/probe-fleet-actors.mjs` | 0 | 10,549 ms |
| `tools/probe-fleet-ui.mjs` | 0 | 13,190 ms |
| `tools/probe-kpi-city-ui.mjs` | 0 | 12,650 ms |
| `tools/probe-learning-ui.mjs` | 0 | 12,256 ms |
| `tools/probe-live-rides.mjs` | 0 | 35,032 ms |
| `tools/probe-missions-ui.mjs` | 0 | 11,853 ms |
| `tools/probe-panel-foundation.mjs` | 0 | 11,283 ms |
| `tools/probe-passenger.mjs` | 0 | 10,074 ms |
| `tools/probe-persistence-ui.mjs` | 0 | 12,607 ms |
| `tools/probe-release-v1.mjs` | 0 | 21,707 ms |
| `tools/probe-release-v2.mjs` | 0 | 21,992 ms |
| `tools/probe-savefile.mjs` | 0 | 11,601 ms |
| `tools/probe-settings.mjs` | 0 | 14,538 ms |
| `tools/probe-taxi-autopilot.mjs` | 0 | 11,077 ms |
| `tools/probe-traffic-adapter.mjs` | 0 | 11,927 ms |
| `tools/probe-v2-challenges.mjs` | 0 | 11,533 ms |
| `tools/probe-v2-contexts.mjs` | 0 | 10,434 ms |

No probe failures occurred in this final sequential batch. The two pre-existing
Three.js shader *warnings* (`X3577`, `X3595`) are recorded separately from
console errors; zero console/runtime errors occurred.

## 4. V2 browser flow results

`tools/probe-release-v2.mjs` boots the real `/?test` build and uses the real
`?test` handles plus page dynamic imports of the pure domain modules over the
real map/service zones and IndexedDB profile. No values are faked.

### 4.1 PBI 355 — catalog, migration, rollback, atomic failure

- **80-key catalog:** `V2_PARAMETER_SCHEMA_KEYS` 80 unique keys, 24 M + 56 R,
  `validateCatalogV2(...).ok === true`, schema/catalog version 2, units `SI`.
  All 24 M definitions are identical to the V1 definitions. All 56 R definitions
  are `stage: R`, `status: RESERVED`, `implemented: false`, `estimable: false`,
  `learnable: false`, `reserved: true`, `initialLearningTarget: false`,
  `evidence: null`, with real unit/default/min/max inside range.
  `V2_PARAMETER_CAPABILITY_REGISTRY` contains only the 24 V1 M keys.
- **Estimation boundary:** all 56 R keys are refused by
  `getV2EstimationBoundary` with `ok: false`, `status: REFUSED`,
  `reason: NOT_IMPLEMENTED`, `code: RESERVED`, null value/evidence/confidence/
  estimator; M keys delegate to `V1_ESTIMATOR`; wrong unit is `UNIT_MISMATCH`,
  unknown key is `UNKNOWN_PARAMETER`; V2 value validation also refuses wrong
  units/unknown keys.
- **Real live V1 profile export:** exported `profile-academy-local` through the
  real `sim.profileTransfer.service.exportProfile` path — V1 document schema 1,
  version catalog 1, units `SI`, 1 version, **14,315 B**, checksum
  `9df27c9ae1ce772d60468f1a5b3d7ebcbfe061bc746079b2869325a7347d722b`;
  migrated to V2 and rolled back byte-identically.
- **Real module-built V1 chain fixture:** three real versions created through
  `createProfileStore` (`BASE` + `MANUAL_TUNING` `speed_delta_urban` + `LEARNED`
  `following_min_gap` with LEARNED evidence), exported through
  `buildProfileExportDocument` (24,715 B).
  - `migrateProfileDocumentV1ToV2Catalog` (`CATALOG_DEFAULTS`) succeeded with
    status `MIGRATED`, schema/catalog 2, source untouched; every V1 version
    preserved identity/depth/provenance/source lists/delta/values/units/evidence
    byte-identically; all 56 missing R keys were marked `DEFAULT`/
    `CATALOG_DEFAULT` with real catalog defaults, `evidence: null`,
    `defaulted: true` and **no** fabricated confidence/uncertainty/samples/
    episodes; `keyStates` = 80 keys (24 `SUPPORTED`/`INHERITED_V1` + 56
    `DEFAULT_ONLY`/`DEFAULT`); `migratedFrom` retained the exact V1 document,
    original checksum and version checksums.
  - `RESERVED_UNSET` strategy left all 56 R keys `null` with
    `reservedKeyStates`/`keyStates` = `RESERVED_UNSET`/`RESERVED`/`UNSET` and no
    invented values; rollback restored the exact V1 document/checksum.
  - `rollbackProfileV2ToV1` restored exact canonical V1 bytes/checksum for both
    strategies; a validly re-sealed post-migration edit (R parameter changed)
    was refused `MIGRATION_NOT_REPRESENTABLE` (`reason: POST_MIGRATION_EDIT`);
    corrupted V1 sources were refused `UNKNOWN_PARAMETER` (unknown key) and
    `UNIT_MISMATCH` (wrong unit).
  - **Atomic migration:** over the real in-page
    `createPersistenceRepository` + `createMemoryStorageAdapter` transaction
    port (with real `beforeCommit` crash injection), a pre-commit failure
    returned `MIGRATION_FAILED`/`FAILED`, `rowsWritten: 0`, `retryable: true`,
    `sourceUntouched: true`, `sourceUnchanged: true`, `rolledBack: true`,
    `committed: false`, no meta row, and `profiles`/`profileActivations`/source
    document byte-identical. Retrying the identical request succeeded
    `MIGRATED` with exactly one meta row (`rowsWritten: 1`), preserved V1 rows,
    and a stored `migratedDocument` that rolls back exactly; a repeated request
    reported `deduplicated: true`/`rowsWritten: 0`.
- **V1-state invariance:** V1 core snapshot digest `5114ce57` was identical
  before/after all V2 355 catalog/migration/rollback operations; tick stayed
  905; XP balance `0` micro, `blockedTaxis: 0`, fleet 64 (24 taxis + 40
  civilians).

### 4.2 PBI 356 — extended contexts, shared policy and determinism

- **Key coverage and compilation:** 32 covered R keys across groups
  pedestrians 6 / hazards 2 / routing 8 / signal-yield-STOP 8 / service stops 8,
  and 24 explicit unconsumed R keys. Every one of the 32 covered keys compiled
  from its real catalog default (`requiredKeys: [key]`), and every one of the
  24 unconsumed keys was refused `UNSUPPORTED_KEY`.
- **Fail-closed caps/floors:** `red_run_gap_acceptance` 1 s → 3 s (capped),
  `rolling_stop_speed` 4 → 2.5 m/s (capped),
  `blocked_intersection_entry_probability` 0.9 → 0.5 (capped),
  `reverse_recovery_duration` 1 → 2.5 s (capped, `minimumTicks: 300`),
  `pickup_stop_precision` 0.01 → 0.05 m (capped), `priority_assertiveness`
  inert with `yield_time_gap < 3 s` (`effectiveYieldGapFloorS: 3`), unsupported
  key refused `UNSUPPORTED_KEY`.
- **V1 baseline and independence:** V1 profile (`schemaVersion 1`,
  `catalogVersion 1`, 24 default M keys) has no covered R keys; compilation
  reports `isV1Profile: true`; V1 signal, STOP and yield-packet decisions are
  byte-identical to the existing V1 `signal-policy.js`, `stop-policy.js` and
  `yield-policy.js` modules (signal schema `305-signal-policy-v1`). The V1
  `parameters.js`, `signal-policy.js`, `stop-policy.js`, `yield-policy.js` and
  `challenges.js` source modules contain no V2 module dependency/reference;
  zero V1 capability depends on V2.
- **Authoritative 120 Hz facts (real service zones/map):**
  - Pedestrian inside the clearance floor for `TAXI`, `CIVILIAN`, `PLAYER` and
    `GENERIC` descriptors: all `DECIDED`, action `EMERGENCY_BRAKE`, primary
    reason `PEDESTRIAN_CLEARANCE_FLOOR`, target speed `0 m/s`, clearance floor
    `2.1 m` (`track 1.6 + 0.5`), immutable
    `055-decision-explanation-v1`; identical shared-policy semantics across
    actor kinds.
  - Hazard reaction delay: pending at `tick0` (`WAIT`/`HAZARD_REACTION_PENDING`),
    then at `tick0 + 60` (0.5 s at 120 Hz) `EVASIVE_STEER_BY_PROFILE`, target
    speed `0 m/s`, braking true.
  - Advanced routing: `ROUTE_SELECTED` over real lane alternatives (4 K-shortest
    alternatives computed).
  - Service stop: dwell satisfied with confirmed stop/ride/passenger state
    allowed `SERVICE_DEPART`/`SERVICE_DEPARTURE_ALLOWED`; occupied acceleration
    capped at `2 m/s²` (comfort limit) with `accelerationCapped: true`; real
    `occupied_acceleration_scale`/`pickup_dwell_time` influences recorded.
  - Extended signal/yield/STOP: yellow commit `SIGNAL_YELLOW_COMMIT_TIME`;
    red with unknown gap refused `SIGNAL_RED_RUN_GAP_UNKNOWN`
    (`gapAccepted: false`); all-way wait at 5/6 ticks → `ALLWAY_WAIT_PATIENCE`
    and proceed at 6/6 → `ALLWAY_PROCEED`; yield accept/refuse/inert cases
    (`YIELD_GAP_PRIORITY_CLAIM`/`YIELD_GAP_REFUSED`/`YIELD_GAP_ACCEPTED` with
    inert flag/`YIELD_GAP_UNKNOWN`); rolling stop capped at `2.5 m/s`
    (`ROLLING_STOP_BY_PROFILE`).
  - Camera independence: moving the real Three.js camera to a distant pose and
    restoring it did not change V2 contexts or pedestrian decision signatures
    (`cameraIndependent: true`).
  - Closed refusals: stale context at `tick0 + 7` → `STALE_CONTEXT`; wrong-unit
    frame `IMPERIAL` rejected `UNITS_UNSUPPORTED`; hidden caller `score` field
    rejected `UNKNOWN_FIELD`.
- **Determinism across ticks/runs:** over 120 consecutive 120 Hz ticks
  (5240→5359), publish + pedestrian evaluation ran cleanly, all 120 decisions
  `DECIDED`, unique semantic signature count **1**, timeline digest
  `a39cc61b`. An independent fresh `createServiceZones` + `createV2ContextIndex`
  + `createV2ContextPolicy` run produced the same decision digest `78abdf02`
  and timeline digest `a39cc61b` as the live `sim.v2Contexts` handle.
  `storedDecisions: 8` against cap `550`; 648 evaluations / 638 decisions /
  2 refusals / 8 V1 baseline delegations / 0 evictions. V1 core snapshot digest
  stayed `5114ce57` and simulation tick stayed unchanged.

### 4.3 PBI 357 — made-for-V2 challenges, composed catalog and panel flow

- **Composed catalog:** `challenge-catalog-composed-v1` has **27** templates =
  12 V1 + 15 V2 (`challenge-catalog-v2`), 27 unique IDs, 27 unique titles,
  27 unique objective signatures, 108 unique dialogue keys, 11 families
  (6 V1 + 5 V2). Every V1 template is preserved byte-for-byte in the composed
  catalog; all 12 V1 reward keys (`challenge-reward(family,dailyDate)`) and
  record keys (`templateId@vversion`) are preserved (11 XP-eligible V1
  templates; `challenge-influencer-demolition` remains Chaos-only
  `xpEligible: false`, unchanged).
- **15 V2 templates validated with real catalog metadata:** three each in
  `pedestrians`, `routing`, `signals`, `hazards`, `service`; each validates with
  its real R key/unit/default/range inside the V2 catalog range, carries
  `PARAMETER_KEY:<key>`, and has no walking/pedestrian/V3 capability
  prerequisite. Covered keys (15): `yellow_stop_probability`,
  `green_launch_acceleration`, `allway_stop_patience`, `route_turn_penalty`,
  `reroute_patience`, `reverse_recovery_duration`,
  `pedestrian_yield_probability`, `pedestrian_clearance`,
  `hazard_reaction_delay`, `obstacle_clearance`, `emergency_brake_intensity`,
  `crosswalk_approach_speed`, `pickup_approach_speed`, `pickup_dwell_time`,
  `occupied_acceleration_scale`.
- **Closed refusals:** wrong unit → `UNIT_MISMATCH`; unknown key →
  `UNKNOWN_PARAMETER_KEY`; uncovered R key and V1 key →
  `UNSUPPORTED_PARAMETER_KEY`; walking/V3 capability → `FORBIDDEN_CAPABILITY`;
  caller `score` and caller `yielded` fields → `CALLER_SCORE_FIELD`; evaluator
  with caller score → `EXCLUDED`/`CALLER_SCORE_FIELD`; wrong-unit plan →
  `EXCLUDED`/`INVALID_PLAN`.
- **Pure evaluators:** all 15 templates' plans validate; all 15 complete with
  real positive observations (`COMPLETED`, progress 1, fingerprint, measured
  target, threshold key/unit/value), fail closed on negative observations
  (`FAILED` with the documented closed failure reason), report `INCOMPLETE` on
  empty facts, `FAILED`/`DEADLINE_EXPIRED` on deadline facts, and are
  order-independent when observations are reversed.
- **Explicit coverage report:** `V2_CHALLENGE_KEY_COVERAGE` validates and lists
  all **56** R keys: **15** `CHALLENGE_COVERED`/`COVERED_BY_V2_CHALLENGE_TEMPLATE`
  with template provenance, and **41** `NOT_YET_COVERED`/
  `NO_V2_CHALLENGE_TEMPLATE` with `templateId: null`, including **17 of the 32**
  context-policy keys and all 24 unconsumed R keys. No unconsumed key is claimed
  covered; all 56 entries carry the real catalog unit/min/max/default and
  `isV2ParameterImplemented(key) === false`.
- **Determinism:** 8 repeated full passes over all 15 templates (120 plans +
  240 evaluations) produced identical iteration digests `066112de`; simulated
  ticks at fixed 120 Hz (plan start tick 1000, typed observation ticks).
- **Real F4 panel V2 flow:** the live F4 dialog opened modal/paused with focus
  inside, 5 sections, 27 unique template rows (12 V1 + 15 V2) with summary
  count 27/11 families, native `type="button"` controls, V2 row metadata
  (family `pedestrians`, key `pedestrian_clearance`, unit `m`), no forbidden
  XP-loss wording; campaign/daily/tutorial/challenge controls present.
  - V1 daily claim before completion → `NO_REWARDS_GRANTED` (XP unchanged);
    V1 tutorial start → `STARTED` (`ACTIVE`, 5 steps, `xpWrites: 0`).
  - Real V2 offer obtained from the live composed director:
    `challenge-v2-allway-patience` (`signals`, threshold key
    `allway_stop_patience`, unit `s`, value `1.412739`), rendered with Premise/
    Deadline tick/threshold metadata and matching `data-template-id`.
  - Panel Accept → `ACCEPTED` (XP unchanged); duplicate accept → `DUPLICATE`;
    `director.activateInstance()` → `ACTIVE`; `director.evaluateInstance(...)`
    with real observations → `COMPLETED`, verdict `COMPLETED` (threshold key
    `allway_stop_patience`/unit `s`), reward `GRANTED` with key
    `challenge-reward(signals,2026-12-17)`, `creditedXp: 100`,
    `xpDelta: 100`, reaction `CELEBRATION` with `xpDelta: 0`/`penalty: NONE`,
    record `NEW_RECORD` keyed `challenge-v2-allway-patience@v1`.
  - Post-flow state: XP `0 → 100,000,000` micro-XP (100 XP) via exactly one new
    progress entry (`causeType: CHALLENGE`, `causeId` = reward key, amount
    100,000,000 micro-XP, prior entries preserved), `debits: 0`; panel shows 1
    record row and 1 director reward key/record, 27 template rows retained,
    last result text contains `COMPLETED`/`Reward`/`Reaction:`; duplicate
    evaluation returns `duplicate: true` and leaves entries/balance unchanged;
    a cooldown offer request is refused in-panel with `COOLDOWN_ACTIVE` shown
    in status.
  - V1 progression/access untouched by the V2 completion: campaign, tutorial,
    daily, unlocks, reward rows, fleet actor list and mode vehicles unchanged;
    `blockedTaxis: 0`, `revoked: 0`; dialog text still contains no forbidden
    XP-loss wording. Escape closed the dialog (paused state restored); closed
    panel refresh returned `SKIPPED_CLOSED` with 0 reads/0 renders/0 service
    reads/0 render delta; both V2 diagnostic handles remained present.

## 5. V1 compatibility, migration/rollback and unchanged V1 state

- **Before/after V2 operations:** the real V1 state digest (progress read model,
  XP ledger snapshot, campaign/tutorial/daily snapshots, unlocks, reward rows,
  fleet actor identities/counts, mode vehicles, hero pose) stayed
  `5114ce57` across V2 355 catalog/migration operations, V2 356 context
  operations and V2 357 pure catalog/evaluator verification at fixed tick 905.
  V2 challenge completion then credited only its legitimate one-time +100 XP
  reward with zero debit/loss and left campaign/tutorial/daily/unlocks/fleet/
  modes unchanged (§4.3). The only persisted V1 state change after the full
  probe was the legitimate V2 challenge XP entry and the intentional V1 flows
  below.
- **Real V1 flows alongside V2 (all on the same `/?test` page):**
  - Free drive: real `KeyW` reached `sim.keys`; 133 wall frames / 308 fixed
    ticks in a ~2525.8 ms sample; speed 20.14 m/s, moved 25.89 m; end data
    `mode: WebGPU`, `draw: 398`, `tris: 1,960,459`, `trafficSource: actors`,
    fleet 64 (24 taxis + 40 civilians).
  - Race: real `Enter` → `countdown → racing`; holding `W` reached racing,
    `rank: 2`, `started: true`, speed `8.14 m/s`; `Escape` paused/resumed;
    `KeyX` returned to `free`.
  - Fleet/access: 24 taxis + 40 civilians, 64 unique IDs, **64/64 selected
    successfully** via real `sim.selectFleetVehicle`, zero failures,
    `blockedTaxis: 0`, `revoked: 0`, `allTaxisSelectable: true`,
    `allVehiclesDrivable: true`, `taxiHealthConsistent: true`, taxi HUD ok;
    repeated 64/64 after all V2/V1 flows with V2 handles still present.
  - Economy/company: real tariff quote `QUOTED` (fare 44,250 minor = 442.50
    SDA), settlement `SETTLED`, duplicate `DUPLICATE`, KPI `ACCEPTED`, live
    economy `role="status"` HUD displayed `442.50 SDA`; company fixed cost
    `APPLIED` + ride cost `RECORDED` produced revenue 100,000 / netCost 430,250
    / profit −330,250 minor (**−3,302.50 SDA**, `profitIsNegative: true`,
    cash 4,669,750) with `xpWrites: 0`, `economyWrites: 0`, `historyScans: 0`.
  - Persistence/savefile/checkpoint: settings remap to `F6` succeeded; read-only
    `.sdasave` export `FILE_READY`, `claimsBrowserWrite: false`, `writes: 0`,
    DB unchanged, **133,897 B** (`payloadBytes: 133,412`) vs cap
    **12,285,272 B**, summary tick 930 with XP `100,000,000` micro and profile
    `profile-academy-local`; preview/read ok; tampered checksum refused
    `CHECKSUM_MISMATCH` with DB unchanged; preview wrote nothing; after
    mutating remap to `F7` + hero pose, confirmed import committed/durable/
    published `PAUSED_AUTO` (input released, 0 MANUAL vehicles, 0 rewards
    reapplied, 0 offline ticks/income), restored `F6`/hero/XP, hot-applied with
    `reloadScheduled: false`, row counts meta 3 / profiles 1 /
    profileActivations 1 / segments 0 / scenarios 0 / progress 5 / settings 1 /
    checkpoints 1; second identical import `xpDelta: 0`; `loadLatest` returned
    `VALID` generation 2 tick 930; checkpoint storage `READY`/`WRITER` with
    `intervalTicks: 1800`.
  - Destruction: real impact on intact non-chain
    `decor:demolition-alley:02` (`LIGHT_FENCE`) returned `BROKEN`, published
    exactly one `DESTRUCTIBLE_BROKEN` bus event; feedback reacted once
    (3 fragments + 1 shock ring, `worldAllocations: 0`, visual `SHOCK_RING`);
    accessible HUD `role="status"` showed `visual effect: SHOCK_RING Light
    fence impact (WOOD, 100% intensity)` with no forbidden wording; sealed
    replay projected the live chunk with zero simulation/physics/policy/award/
    learning/XP/score/ledger/profile/live-mutation artifacts; progress/ledger
    snapshots unchanged across break and reset; world reset `RESET` generation
    4 reopened 1 object to 35 intact/0 broken, cleared feedback and hid HUD.
  - Resume/API: frames 380 → 420, tick 932 → 1015, paused false, no active
    panel, both V2 handles still present, XP balance 100,000,000 micro stable.
    **87/87** required `?test` handles present (V1 compatibility handles
    persistenceUi/profileTransfer/fleet64/data + V2 `sim.v2Contexts`/
    `sim.v2Challenges` versions/catalog/coverage shapes), **35/35**
    `sim.data()` keys present, native KPIs/City/Fleet-Rides/Company triggers
    present. Console errors: **0**; pre-existing Three.js shader warnings:
    **2** (`X3577`, `X3595`).

## 6. Determinism and budget measurements (real observed values)

Measured by `node tools/probe-release-v2.mjs` on 2026-12-20; raw JSON is in
`artifacts/release-v2.json` (git-ignored). Environment label: Windows 11 /
Node v24.19.0, headless Chrome 156.0.0.0 (`--headless=new
--enable-unsafe-swiftshader --enable-precise-memory-info --window-size=1280,720`),
WebGPU post + ANGLE/AMD D3D11 WebGL2, viewport 1264×569 DPR 1, render target
1264×568. These are single headless-probe observations, not desktop-GPU
certificates; performance/storage/memory numbers without a published target are
recorded as observed, not certified.

### Asset/manifest footprint

| Metric | Observed | Published target (`Docs/ASSETS.md`) | Result |
| --- | ---: | ---: | --- |
| Packs | **10** | 10 | PASS |
| Meshes | **192** | 192 | PASS |
| Vertices | **524,227** | 524,227 | PASS |
| Triangles | **576,041** | 576,041 | PASS |
| Bytes | **13,861,885** | 13,861,885 (~13.9 MB) | PASS |

### Boot / first frame / renderer / free drive

| Measurement | Environment / observed value | Target / note |
| --- | --- | --- |
| Boot wall time to ready (`frames > 2`, overlay hidden, V2 handles present) | **8,831 ms** (Node stopwatch, 100 ms readiness poll quantization) | No documented boot-time target; page first paint/FCP **750.50 ms**; navigation responseStart 7.87 ms, DOMContentLoaded 340.15 ms, loadEventEnd 340.84 ms. |
| Page readiness (`performance.now()` at ready) | **8,875.31 ms** (frames at ready 8, tick 26) | Ready at first painted stage. |
| Renderer backend | `optics.mode = WebGPU`, `navigator.gpu` present, WebGL2 via `ANGLE (AMD, AMD Radeon(TM) Graphics (0x00001681) Direct3D11 vs_5_0 ps_5_0, D3D11)`, max texture 16384 | Optional WebGPU post + WebGL2 required base. |
| Viewport / render target | inner **1264×569**, DPR 1; render target **1264×568**; canvas CSS dimensions 0×0 in headless DOM | Fixed probe window 1280×720; not a variable-size desktop matrix. |
| Free-drive sample (~2,525.8 ms wall) | **132** usable rAF intervals, **52.3 avg fps**, frame ms avg **19.13**, p50 **17.80**, p95 **34.94**, p99 **35.80**, min **17.19**, max **89.68**; `sim.data().fps = 56`, `p99 = 0`; wall frames delta **133** | No published FPS target; single headless sample, p95 includes occasional frame spikes. |
| Fixed-step simulation progress | **308 ticks** in the same sample (fixed 120 Hz), speed 20.14 m/s, moved 25.89 m | Fixed 120 Hz invariant preserved. |
| Draw calls / triangles (free-drive end) | **398 calls**, **1,960,459 triangles** | Reported as observed; base adaptive quality thresholds are 53/71. |
| Gameplay telemetry | traffic source `actors`, fleet 64 (24 taxis + 40 civilians), traffic drawn 1 | Live actor fleet and taxi service composition. |

### V2 timings (page-level `performance.now()` measurements)

| V2 measurement | Observed |
| --- | --- |
| Context index publish + pedestrian decision across 120 consecutive 120 Hz ticks (`tick 5240..5359`) | total **85.495 ms**, avg **0.712 ms**, p50 **0.69 ms**, p95 **0.935 ms**, min **0.41 ms**, max **2.005 ms** (count 120) |
| Repeated V2 context decision queries on one fresh published context | 500 calls total **144.46 ms**, avg **0.289 ms**, p50 **0.305 ms**, p95 **0.38 ms**, min **0.155 ms**, max **1.04 ms** |
| Pure V2 challenge verification: 8 full runs × 15 templates (120 plans + 240 evaluations) | total **88.845 ms**, avg **11.106 ms** per 15-template run, p50 **10.23 ms**, p95 **15 ms**, min **8.84 ms**, max **15 ms**; avg **0.74 ms** per template positive+negative pair |
| `director.panelView()` (50 calls) | total **3.08 ms**, avg **0.062 ms**, p50 **0.045 ms**, p95 **0.145 ms** |
| `projectChallengesReadModel(director.panelView())` (50 calls) | total **10.935 ms**, avg **0.219 ms**, p50 **0.21 ms**, p95 **0.285 ms** |
| Open F4 panel `panel.refresh()` (10 DOM refreshes, 12-tick = 10 Hz cadence) | total **22.385 ms**, avg **2.238 ms**, p50 **2.13 ms**, p95 **3.035 ms**, min **1.95 ms**, max **3.035 ms** |
| `director.evaluateInstance(...)` real V2 completion settlement | **3.84 ms** |
| F4 open wall time (Node keydown → first polled open state) | **81 ms** (80 ms poll quantization) |

### Determinism

| Check | Observed | Result |
| --- | --- | --- |
| V2 contexts: 120 consecutive fixed ticks, all decisions `DECIDED` | unique semantic signatures **1**, timeline digest **`a39cc61b`** | PASS |
| V2 contexts: independent fresh module-built index/policy run vs live `sim.v2Contexts` | decision digest **`78abdf02`** live = fresh; timeline digest **`a39cc61b`** live = fresh | PASS |
| V2 challenges: 8 repeated full 15-template plan/evaluate runs | all 8 iteration digests **`066112de`**; repeatedStable true | PASS |
| V1 baseline compatibility / unchanged V1 core state | signal/stop/yield byte-identical; V1 core snapshot digest **`5114ce57`** before/after pure V2 operations | PASS |

### Memory

| Measurement | Observed |
| --- | ---: |
| `performance.memory.usedJSHeapSize` after boot | **110,566,418 B** (~105.4 MiB) |
| `performance.memory.totalJSHeapSize` after boot | **175,209,814 B** (~167.1 MiB) |
| `performance.memory.jsHeapSizeLimit` | **4,395,630,592 B** (~4.09 GiB) |
| `performance.memory.usedJSHeapSize` after all flows | **154,987,655 B** (~147.8 MiB) |
| `performance.memory.totalJSHeapSize` after all flows | **211,820,379 B** (~202.0 MiB) |
| CDP `Performance.getMetrics` after flows: `JSHeapUsedSize` / `JSHeapTotalSize` | **80,961,740 B** (~77.2 MiB) / **137,793,536 B** (~131.4 MiB) |
| CDP DOM/script counters after flows | `Documents: 1`, `Nodes: 3,649`, `JSEventListeners: 1,026`, `LayoutCount: 31`, `RecalcStyleCount: 60`, `ScriptDuration: 10.765119 s`, `TaskDuration: 18.533524 s` |

No documented V2 memory target exists; values are real Chrome measurements and
should be compared on target hardware before product performance claims.
`performance.memory` and CDP heap counters differ in scope/rounding.

### Durable storage footprint

| Measurement | Observed | Published target / budget | Result |
| --- | --- | --- | --- |
| `.sdasave` export total UTF-8 bytes | **133,897 B** (payload 133,412 B; slots: versions 118 B, `sessions.ACADEMY` 133,180 B, `sessions.CHAOS` 4 B, decor 4+4 B, optional replays 2 B) | Cap **12,285,272 B** (`SAVEFILE_BUDGET_TABLE`; ~1.09% of cap used) | PASS |
| Largest checkpoint row stored in IndexedDB | **108,369 B** (~105.8 KiB) | Checkpoint generation record budget **1 MiB** (`1,048,576 B`; ~10.34% used) | PASS |
| IndexedDB rows after confirmed import | `meta 3`, `profiles 1`, `profileActivations 1`, `segments 0`, `scenarios 0`, `progress 5`, `settings 1`, `checkpoints 1` | Documented stores; fresh-session flow | observed |
| Sum of JSON bytes per store (`TextEncoder(JSON.stringify(rows))`) | **132,290 B**: meta 170, profiles 4,931, profileActivations 388, segments 2, scenarios 2, progress 18,125, settings 301, checkpoints 108,371 | No single target; checkpoint/row budgets apply | observed |
| `navigator.storage.estimate()` | `usage: 118,784 B` (`usageDetails.indexedDB: 118,784 B`), `quota: 10,737,537,024 B` (~10.0 GiB) | No documented quota target; browser estimate differs from JSON byte sum | observed |
| V1 live profile export / module-built fixture document bytes | **14,315 B** / **24,715 B** | Pure document/cap limits (1 MiB profile cap) | observed |

### Bounded handles and caps observed

- `sim.v2Contexts` limits: `maxActors: 110`, `maxPedestrians: 128`,
  `maxHazards: 96`, `maxCrosswalks: 128`, `maxRoutes: 64`,
  `maxRouteAlternatives: 4`, `maxRouteExpansions: 4096`,
  `maxServiceStops: 64`, `maxStoredDecisions: 550`, `maxContextAgeTicks: 6`.
  Observed policy stats after scenario: `storedDecisions: 8/550`,
  evaluations 648, decisions 638, refusals 2, `v1BaselineDelegated: 8`,
  evictions 0, index frame counts `{actors: 4, pedestrians: 1, hazards: 0,
  crosswalks: 1, routes: 0, serviceStops: 0}`.
- `sim.v2Challenges` / director / panel caps: 27 composed templates (12 V1 +
  15 V2), 15 native V2 templates, 15 covered / 41 uncovered R keys (56 coverage
  entries), `maxAttemptsPerTemplate: 8`, `maxRetainedAttempts: 32`,
  `maxRecordRows: 32`, `maxRewardKeys: 64`, `maxWorkZones: 256`,
  `MISSIONS_PANEL_MAX_CHALLENGE_RECORDS: 32`, panel refresh 12 ticks (10 Hz),
  hotkey `F4`; observed F4 panel rows 27, record rows 1, director records 1,
  reward keys 1; `xpMicroPerXp: 1,000,000` (100 XP = 100,000,000 micro-XP).
- API surface: 87 required `?test` handles present, 35 `sim.data()` keys
  present, 0 missing; `v1CompatibilityHandles` all true; `v2ContextsShape` and
  `v2ChallengesShape` both true.

## 7. Known limitations and Partial capabilities (honest V2 status)

These are documented Partial/Planned boundaries; they are not hidden failures
and are not presented as completed:

- **V2 catalog/R-key runtime (PBI 355 Partial).** All 56 R keys remain
  `RESERVED`/`implemented: false`/`estimable: false`/`learnable: false` with
  `evidence: null`; there is no R estimator, evidence/learning path, driver
  physics coupling, live V2 profile reader/writer, or live UI/export-import
  wiring. The atomic migration check was exercised over the real in-page
  memory persistence transaction port (with real `beforeCommit` crash
  injection) to keep zero live IndexedDB mutations; deterministic tests cover
  the same port behavior, while live IndexedDB catalog migration/runtime
  reading remains planned. V1 profile export documents carry implicit catalog 1
  via version rows (schema/catalog 1).
- **V2 extended contexts (PBI 356 Partial).** 32 of 56 R keys have pure policy
  consumers in `src/sim/autonomy/v2-contexts.js`; the remaining 24 stay
  unconsumed/reserved. Live frame-loop/fleet/rules composition remains planned
  and `src/main.js` only exposes the read-only `?test` `sim.v2Contexts`
  diagnostic handle over real service zones. Route alternatives are bounded
  deterministic K-shortest (max 4 alternatives, 4096 expansions); pickup dwell
  uses `pickup_dwell_time` (no dropoff-dwell key, so dropoff dwell
  requirement is 0); `pickup_stop_precision` floor 0.05 m applies to
  pickup/dropoff; malformed inputs without valid actor/scope carry a closed
  refusal reason but may have `explanation: null`.
- **V2 challenges (PBI 357 Partial).** Live 120 Hz world observation feeders
  feeding V2 challenge facts from actual gameplay (beyond deterministic
  test/probe facts), R estimators/evidence/learning, live V2 runtime
  profile/persistence wiring and 3D/HUD challenge feedback remain planned. Only
  **15 of the 56 R keys** are challenge-covered (15 of the 32 PBI 356
  context-consumer keys); **17 of the 32 context keys** and the 24 unconsumed R
  keys (**41 total**) are explicitly reported `NOT_YET_COVERED`/
  `NO_V2_CHALLENGE_TEMPLATE`, not hidden. V3/walking is explicitly deferred and
  no walking/V3 capability is required by V1/V2 or any V2 challenge template.
- **Inherited V1 Partial limitations (reported in `Docs/RELEASE_V1.md` §6 and
  source PBI evidence).** Live physical world resume is Partial (checkpoint
  reload restores progression/economy/settings/hero pose at the restored
  tick/epoch and starts fresh actors/rides/autopilots; job payload relaunch and
  `pagehide` close hook remain planned); savefile import/UI refresh is Partial
  (aligned imports hot-publish, mismatched/open-segment schedules reload,
  existing panel refs/in-memory learning history are not hot-swapped); live
  destruction impacts are handle-driven (no automatic collision producer;
  cosmetic fragments/shock rings only; replay read-only); economy/company live
  producers are minimal in-memory compositions (live ride-cost ingestion,
  monthly fixed-cost scheduling, durable company persistence and full
  live settlement/review/KPI producers remain planned); live world-event
  mission/daily/challenge progression and full fleet learned-profile
  consumption remain planned; retention (PBI 341), ACADEMY/CHAOS session
  switcher/UI (PBI 351) and live reset/Chaos session operations (PBI 352) are
  pure foundations not wired live. Performance/memory/storage without a
  documented target are recorded as single-run observations; the `<8 ms p95`
  fleet subsystem figure is a provisional unmeasured calibration target; the
  two pre-existing Three.js shader program warnings (`X3577`, `X3595`) are not
  console errors.
- **Board ownership:** PBI 359's own board file/evidence and physical move to
  `PBI/Done` are owned by the orchestrator; this task did not edit `PBI/` or
  the canonical checkout.

## 8. Release verdict

**V2 candidate verification: PASS, with documented Partial limitations.**

- Board/evidence coverage: V1 **67/67** (288–354), V2 foundation **3/3**
  (355–357), release dependency **358** Done, all **71/71** Done tasks
  (288–358) evidenced with zero gaps; the probe's board audit permits and
  reports evidence files for `In Progress` tasks separately for clean
  `finish` execution.
- Integrated project checks: `npm run verify` clean, stable
  `npm run docs:map` (129 modules, unchanged blob), `npm test`
  (**1138/1138** pass), `npm run test:smoke` pass, **22/22** browser probes
  sequentially pass (including new `tools/probe-release-v2.mjs` and
  `tools/probe-release-v1.mjs`) with zero console errors (2 known shader
  warnings recorded separately).
- V2 functional verification: 80-key catalog (24 M + 56 R reserved), real
  live V1 export + 3-version fixture migration with exact V1 preservation,
  `CATALOG_DEFAULT`/`RESERVED_UNSET` markers, exact rollback,
  `MIGRATION_NOT_REPRESENTABLE` edit refusal, and atomic zero-write failure/
  retry; 32 consumed / 24 unconsumed R context keys, shared policy, fail-closed
  caps/floors, V1 signal/stop/yield byte-identical baseline and V1 module
  independence; 120 consecutive deterministic 120 Hz ticks matching an
  independent fresh module run; 15 validated V2 templates/27 composed catalog
  preserving V1 IDs/reward/record keys, explicit 15-covered/41-uncovered key
  report, and a real F4 offer/accept/complete/reward/record flow (+100 XP once,
  zero debit/loss, 1 record, no duplicates).
- V1 compatibility: V1 core state digest unchanged across all pure V2
  operations; real V1 free-drive/race/fleet (64/64 selectable,
  `blockedTaxis = 0`)/economy/company/savefile/checkpoint/destruction flows
  pass alongside V2; `.sdasave` 133,897 B under the 12,285,272 B cap;
  checkpoint row 108,369 B under the 1 MiB budget; zero console errors.
- No product-code regressions were found and no product code was changed.
  Remaining Partial/planned boundaries are listed in §7 and in their source
  PBI evidence; none is claimed Done without evidence.
