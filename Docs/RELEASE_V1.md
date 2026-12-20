# V1 Release Verification — PBI 358

Verification date: **2026-12-20**. Candidate branch: `loop-pbi/pbi-358`
(worktree `C:\Users\aandr\Sites\self-driving-academy\.worktrees\pbi-358`).

This report is the reproducible output of PBI 358: integrated checks, browser
flows and real budget measurements on the V1 candidate. It adds no product
capabilities and does not change `src/`; only verification tooling/docs are
added by this task. The board move and `PBI/evidence/358.json` remain owned by
the orchestrator; neither `PBI/` files nor the canonical checkout were modified.

## 1. Candidate state and scope

- Candidate code state: `586c9176` (`merge: PBI 354 destruction feedback and
  sealed replay`) plus PBI 358 verification artifacts (`tools/probe-release-v1.mjs`
  and release docs). No product/runtime code changes were made during PBI 358.
- Base stack: Three.js r160 UMD + ES modules, no bundler, no npm dependencies.
- V1 scope audited: PBI **288–354** (67 tasks). PBI 355–356 are V2 foundations;
  PBI 357/359 are V2 release work and are outside V1 release scope.
- Environment: Windows 11 Home (10.0.26300, 64-bit), Node **v24.19.0**, npm
  **11.17.0**, headless Chrome **156.0.0.0** (CDP `--headless=new`), 16 logical
  CPUs / 16 GB reported device memory, WebGL2 via
  `ANGLE (AMD, AMD Radeon(TM) Graphics (0x00001681) Direct3D11 vs_5_0 ps_5_0,
  D3D11)` with WebGPU post-processing active (`optics.mode = WebGPU`,
  `navigator.gpu` present), Three revision `160`, viewport **1264×569** at DPR 1
  (window 1280×720), render target **1264×568**.

## 2. Board and evidence audit

Audited in the integrated worktree (`PBI/Done`, `PBI/To Do`,
`PBI/In Progress`, `PBI/evidence`) by `tools/probe-release-v1.mjs`:

| Check | Observed | Result |
| --- | ---: | --- |
| V1 PBIs 288–354 physically in `PBI/Done` | **67 / 67** | PASS |
| V1 PBIs in `PBI/To Do` or `PBI/In Progress` | **0 / 0** | PASS |
| Frontmatter `status: "Done"` and ISO `completed_at` on V1 Done files | **67 / 67** | PASS |
| V1 evidence JSON files (`288`–`354`) present and valid (`id`, `criteriaSatisfied: true`, non-empty `result`, string `limitations`, non-empty argv `checks`) | **67 / 67** | PASS |
| All `PBI/Done` task files with matching evidence JSON | **69 / 69** (288–356) | PASS |
| Done tasks without evidence / evidence without Done task | **0 / 0** | PASS |
| Other Done tasks (outside V1 scope) | 355, 356 (V2) | reported only |
| Worktree `To Do` tasks (outside V1 scope) | 357, 358, 359 | not moved by this task |

Every V1 PBI claims Done only with an evidence record; there are no missing V1
tasks and no Done-without-evidence gaps. (Per the sub-agent brief, the
orchestrator handles the physical board move of 358 and its evidence file.)

## 3. Project verification commands and exact results

All commands ran in the candidate worktree on 2026-12-20.

| Command | Exit | Observed result |
| --- | ---: | --- |
| `npm run verify` | 0 | `✓ packs: 10 files match manifest`; `✓ modules: 128 files parse; imports resolved`; `✓ no implicit game globals outside src/main.js`; `✓ static asset references resolve against the pack manifest`; `All checks passed.` |
| `npm run docs:map` | 0 | `Docs/CODE_MAP.md: 128 modules`; regenerated file byte-identical to HEAD (`git hash-object` = `b43db923b9a22d78125a58c816b60c06cf10759b`, `git diff -- Docs/CODE_MAP.md` empty); no manual edit. |
| `npm test` | 0 | `ℹ tests 1128` · `ℹ pass 1128` · `ℹ fail 0` · `ℹ skipped 0` (deterministic Node runner from PBI 288, sorted files with concurrency 1). |
| `npm run test:smoke` | 0 | Boot overlay hidden, `boot.fail: null`, stage `FINISHING THE STARTING GRID`; `sim.data()` at first frame: `frames: 10`, `mode: "WebGPU"`, `width: 764`, `height: 428`, `draw: 391`, `tris: 1848719`, `race: "free"`, fleet 64 (24 taxis + 40 civilians), traffic source `actors`; interaction: `race: "racing"`, `speed: 6.4`, `cam: 1`, `started: true`, `paused: true`, `studio: true`, `atlas: true`, `studioAfter: false`; `✓ first frame reached`, screenshot `artifacts/smoke.png`. Two pre-existing Three.js shader *warnings* (see §6), zero console errors. |
| `node tools/probe-release-v1.mjs` | 0 | New cross-domain release probe passed: board/evidence gaps 0; manifest 10 packs / 192 meshes / 13,861,885 B; 8 cross-domain browser flow groups; real budgets recorded; zero console errors. JSON report written to `artifacts/release-v1.json` (git-ignored). |

### Existing browser probes — sequential run

All 19 existing headless browser probes were run sequentially with isolated
temporary Chrome profiles/DBs and their default unique ports (final sequential
rerun after no product-code changes; every exit code 0):

| Probe | Exit | Duration |
| --- | ---: | ---: |
| `tools/probe-savefile.mjs` | 0 | 11,968 ms |
| `tools/probe-checkpoints.mjs` | 0 | 19,704 ms |
| `tools/probe-persistence-ui.mjs` | 0 | 12,798 ms |
| `tools/probe-destructible.mjs` | 0 | 10,746 ms |
| `tools/probe-destruction-feedback.mjs` | 0 | 11,607 ms |
| `tools/probe-v2-contexts.mjs` | 0 | 10,990 ms |
| `tools/probe-kpi-city-ui.mjs` | 0 | 13,000 ms |
| `tools/probe-fleet-ui.mjs` | 0 | 13,697 ms |
| `tools/probe-company-panel.mjs` | 0 | 12,024 ms |
| `tools/probe-missions-ui.mjs` | 0 | 11,698 ms |
| `tools/probe-panel-foundation.mjs` | 0 | 11,288 ms |
| `tools/probe-settings.mjs` | 0 | 14,432 ms |
| `tools/probe-learning-ui.mjs` | 0 | 12,579 ms |
| `tools/probe-passenger.mjs` | 0 | 11,239 ms |
| `tools/probe-fleet-actors.mjs` | 0 | 10,723 ms |
| `tools/probe-campaign.mjs` | 0 | 10,466 ms |
| `tools/probe-live-rides.mjs` | 0 | 36,329 ms |
| `tools/probe-taxi-autopilot.mjs` | 0 | 11,841 ms |
| `tools/probe-traffic-adapter.mjs` | 0 | 12,054 ms |

Note for transparency: in the first batched run of the existing probes,
`probe-destruction-feedback.mjs` exited 1 with an anomalous extra-reaction
state (19 fragments/7 rings instead of 3/1 after the first break). Isolated
reruns passed twice, and the probe passed in the final sequential run above.
No product code was changed; the failure was not reproducible.

## 4. V1 browser flow matrix

The new `tools/probe-release-v1.mjs` adds cross-domain integration checks and
measurements without duplicating the deep per-domain flows already covered by
the existing probes. Every flow below was verified against the real `/?test`
build and IndexedDB profile; no data was faked.

| Required V1 flow | Release probe check and observed result | Existing deeper probes |
| --- | --- | --- |
| Free drive, frames, interaction | Real CDP `KeyW` reached `sim.keys`; unpaused free drive advanced **134 frames / 305 ticks** in ~2.51 s, car reached **20.14 m/s** and moved **25.87 m**; end data `frames: 145`, `tick: 342`, `race: "free"`, `draw: 482`, `tris: 2,399,519`, `trafficSource: "actors"`, fleet `{vehicles:64,taxis:24,civilians:40}`; screenshot/interaction smoke also covers race/pause/atlas/photo. | `probe-settings`, `probe-fleet-actors`, `probe-traffic-adapter`, `test:smoke` |
| Race flow | Real `Enter` started `countdown → racing`; holding `W` reached `race: "racing"`, `rank: 2`, `started: true`, `speed: 8.87 m/s`; `Escape` paused (`paused: true`) and resumed (`paused: false`); `KeyX` returned to `race: "free"`. | `test:smoke`, `probe-fleet-actors` (race holds/rivals) |
| LEARNING/profile UI flow | Real `F2` opened the accessible paused `role="dialog"` (`aria-modal="true"`, focus inside) showing real profile `profile-academy-local`, active version `profile-academy-local-v1`, 2 sections, history row, version count 1, notifications container, no forbidden wording; `Escape` closed it (`active: null`) with XP `0 → 0`. | `probe-learning-ui.mjs` (closed eligible segment RESULT `candidate validat, nu publicat`, real APPLIED/PUBLISHED, MANUAL_TUNING sliders create/cancel/no-diff/stale, restore/style-reset/new-profile barrier refusals) |
| Fleet/taxi/economy/company flow | Live fleet 24 taxis + 40 civilians; `taxiService.stats().healthConsistent: true`; taxi HUD read model `ok: true`; native `Fleet/Rides` dialog opened paused with 64 rows (24 taxi + 40 civilian), 4 filters, accessible focus; real tariff quote `QUOTED` (fare 44,250 minor = 442.50 SDA), settlement `SETTLED`, duplicate `DUPLICATE`, KPI `ACCEPTED`, live economy `role="status"` HUD showed `442.50 SDA` for simulated day/month; real company fixed-cost + ride-cost facts produced `netCost 430,250`, `profit -330,250` minor (**−3,302.50 SDA**, explicit `NEGATIVE`) with zero XP/economy/history-scan writes; native `Company` dialog showed 6 offers, 5 upgrades, real SDA summary; both dialogs closed via Escape. | `probe-fleet-ui`, `probe-fleet-actors`, `probe-live-rides`, `probe-passenger`, `probe-taxi-autopilot`, `probe-traffic-adapter`, `probe-kpi-city-ui`, `probe-company-panel` |
| Missions/daily/challenges flow | Real `F4` opened accessible dialog with 5 sections, 8 campaign stages, 3 daily rows, claim/tutorial/challenge controls, no forbidden copy; daily claim before completion showed `NO_REWARDS_GRANTED` with XP `0 → 0`; early challenge offer refused `ACTIVE_PLAY_REQUIRED`; after host tick + 1800 real offer `challenge-offer(player:local,1,1)` was `OFFERED`, accept `ACCEPTED`, deadline failure `FAILED` with XP `0` unchanged throughout; tutorial start reported `STARTED` (`ACTIVE`, 5 steps, `xpWrites: 0`); Escape closed it with XP unchanged. | `probe-missions-ui.mjs`, `probe-campaign.mjs`, `probe-panel-foundation.mjs` |
| Save/load/export/import persistence flow | Real XP credit + settings remap seeded; checkpoint status `READY`/`WRITER`, `intervalTicks: 1800`, fresh boot `EMPTY`/`NO_CHECKPOINT`; read-only `.sdasave` export `FILE_READY`, `claimsBrowserWrite: false`, `writes: 0`, DB digest unchanged, **128,632 B** (`totalBytes`, payload 128,147 B) vs published cap **12,285,272 B**, filename `self-driving-academy-843df6c7a7ee.sdasave`; preview/read ok at tick 963, XP 100,000,000 micro, `replacesCurrentProgress: true`, `xpPenalty: false`; tampered checksum refused `CHECKSUM_MISMATCH` with DB unchanged; preview write-free; confirmed import `committed/durable/published`, `PAUSED_AUTO`, input released, 0 MANUAL vehicles, 0 rewards reapplied, 0 offline ticks/income, live XP 100,000,000 micro, settings restored to `F6`, hero restored, one checkpoint row / 5 progress rows / 1 settings row, hot-applied with `reloadScheduled: false`; second identical import `xpDelta: 0`; pause menu exposes exactly one native Save/Load/Export profile/Import profile button; Save dialog accessible and Escape closes it. | `probe-savefile`, `probe-checkpoints`, `probe-persistence-ui`, `probe-settings` |
| Chaos/decor/destruction flow | Real impact on intact non-chain object `decor:demolition-alley:02` (`LIGHT_FENCE`) returned `BROKEN`, published exactly one real `DESTRUCTIBLE_BROKEN` bus event; feedback reacted once (3 fragments + 1 shock ring, `worldAllocations: 0`, `SHOCK_RING`), accessible HUD visible `role="status"` with `visual effect: SHOCK_RING Light fence impact (WOOD, 100% intensity)`; sealed live replay chunk projected `DESTRUCTIBLE_BROKEN` with zero simulation/physics/policy/award/learning/XP/score/ledger/profile/live-mutation artifacts; progression/ledger snapshots unchanged across break and reset; world reset `RESET` generation 4 reopened 1 object back to 35 intact/0 broken, cleared feedback fragments and hid HUD; `sim.decorReset.worldReset` handle present. | `probe-destructible`, `probe-destruction-feedback` |
| `?test` API handles and backward compatibility | **84 / 84** required handles present (API, panel/handle groups, first-paint attached objects), all 9 required functions callable, all **35 / 35** `sim.data()` fields present, native triggers `KPIs`/`City`/`Fleet/Rides`/`Company`, `persistenceUi` and `v2Contexts` handles present; all probes and smoke exercised the bridge. | `probe-v2-contexts`, `probe-panel-foundation`, `test:smoke`, all probes |
| No console/shader errors | **0** console errors / runtime exceptions across boot, all flows and final resume; **2** pre-existing Three.js shader `warning` messages recorded (X3577 and X3595 program info logs); frames continued increasing after resume (`frames 400 -> 439`, `tick 965 -> 1047`) with no active panel. | Every probe/smoke asserts zero console errors |

### Zero XP-loss wording/regression checks

- Forbidden-copy regex checks passed (`false`) in the real learning, fleet,
  company, missions, economy HUD, destruction HUD and pause dialog text (does
  not match legitimate `micro-XP` labels; targets `- XP`, `XP loss`, `lost XP`,
  `will lose`, `penalt*`, `pierdere`, `penaliz*`, `negative XP`).
- Real XP balance was **0 micro-XP** before panel flows and stayed **0**
  through daily claim refusal, early challenge refusal, challenge accept, failed
  challenge, tutorial start and panel closes; after the intentional persistence
  seed it was **100,000,000 micro-XP** in the exported/imported state, with
  `rewardsReapplied: 0`, `offlineTicksCredited: 0`, `xpPenalty: false` in the
  preview and `xpDelta: 0` on the repeated import.
- Company finance totals reported `xpWrites: 0`, `economyWrites: 0`,
  `historyScans: 0`; tutorial reported `xpWrites: 0`; destruction reported
  progression/ledger unchanged on break and reset.

## 5. Budget measurements (real observed values)

Measured by `node tools/probe-release-v1.mjs` on 2026-12-20; raw JSON is in
`artifacts/release-v1.json` (git-ignored output of the run). Environment label:
Windows 11 / Node v24.19.0, headless Chrome 156.0.0.0 with `--headless=new
--enable-unsafe-swiftshader --window-size=1280,720`, CDP runtime metrics. Do not
treat this single headless run as a desktop-GPU FPS certificate.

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
| Boot wall time to ready (`frames > 2` and overlay hidden) | **8,586 ms** (Node stopwatch, 100 ms readiness poll quantization) | No documented boot-time target; includes app initialization after load. |
| Page readiness (`performance.now()` at first ready sample) | **8,610.04 ms** (frames at ready 6, tick 24) | First-paint/FCP entries at **646.76 ms**; navigation responseStart **7.53 ms**, DOMContentLoaded **347.77 ms**, loadEventEnd **348.45 ms**. |
| Renderer backend | `optics.mode = WebGPU`, `navigator.gpu` present, WebGL2 context via `ANGLE (AMD, AMD Radeon(TM) Graphics (0x00001681) Direct3D11 vs_5_0 ps_5_0, D3D11)`, max texture 16384 | WebGPU optional post + WebGL2 required base; matches documented fallback-capable architecture. |
| Viewport / render target | inner **1264×569**, DPR 1; render target **1264×568**; canvas CSS dimensions reported 0×0 in headless DOM measurement | Viewport is fixed by probe window 1280×720; not a variable-size desktop matrix. |
| Free-drive frame sample (2,508.3 ms wall) | **133 rAF intervals**, **53 avg fps**, frame ms avg **18.86**, p50 **17.80**, p95 **18.59**, p99 **53.61**, min **17.12**, max **89.34**; `sim.data().fps = 56`, `p99 = 0`; wall frames delta **134** | Deviation around the 60 Hz target is visible in p99/max; adaptive quality thresholds in base are 53/71, not a certified hardware budget. Headless/single-run sample only. |
| Fixed-step simulation progress | **305 ticks** in the same ~2.5 s sample (120 Hz fixed step) | Fixed 120 Hz invariant preserved. |
| Draw calls / triangles (free-drive end) | **482 calls**, **2,399,519 triangles** | No documented hard draw/triangle cap; reported as observed. |
| Gameplay telemetry in sample | speed **20.14 m/s**, moved **25.87 m**, traffic source `actors`, traffic drawn 1, fleet 64, 1 active taxi ride at tick 342 | Matches live actor fleet and taxi service composition. |

### Memory

| Measurement | Observed |
| --- | ---: |
| `performance.memory.usedJSHeapSize` after boot | **108,818,007 B** (~103.8 MiB) |
| `performance.memory.totalJSHeapSize` after boot | **174,336,939 B** (~166.3 MiB) |
| `performance.memory.jsHeapSizeLimit` | **4,395,630,592 B** (~4.09 GiB) |
| `performance.memory.usedJSHeapSize` after all flows | **153,637,835 B** (~146.5 MiB) |
| `performance.memory.totalJSHeapSize` after all flows | **217,869,091 B** (~207.8 MiB) |
| CDP `Performance.getMetrics` after flows: `JSHeapUsedSize` / `JSHeapTotalSize` | **79,728,068 B** (~76.0 MiB) / **143,958,016 B** (~137.3 MiB) |
| CDP DOM/script counters after flows | `Documents: 1`, `Nodes: 5,802`, `JSEventListeners: 1,403`, `LayoutCount: 48`, `RecalcStyleCount: 87`, `ScriptDuration: 11.13652 s`, `TaskDuration: 17.548964 s` |

No documented V1 memory target exists; values are real Chrome measurements and
should be compared on target hardware before making product performance claims.
`performance.memory` and CDP heap counters differ in scope/rounding; both are
reported as observed.

### Durable storage footprint

| Measurement | Observed | Published target / budget | Result |
| --- | ---: | ---: | --- |
| `.sdasave` export total UTF-8 bytes | **128,632 B** (payload 128,147 B; slots: versions 118 B, `sessions.ACADEMY` 127,915 B, `sessions.CHAOS` 4 B, decor 4+4 B, optional replays 2 B) | Cap **12,285,272 B** (`SAVEFILE_BUDGET_TABLE`; ~1.05% of cap used) | PASS |
| Largest checkpoint row stored in IndexedDB | **105,775 B** (~103.3 KiB) | Checkpoint generation record budget **1 MiB** (`1,048,576 B`; ~10.1% used) | PASS |
| IndexedDB rows after confirmed import | `meta 3`, `profiles 1`, `profileActivations 1`, `segments 0`, `scenarios 0`, `progress 5`, `settings 1`, `checkpoints 1` | Documented stores; empty optional segments/scenarios in this fresh-session flow | observed |
| Sum of JSON bytes per store (`TextEncoder(JSON.stringify(rows))`) | **127,025 B** total: meta 170, profiles 4,931, profileActivations 388, segments 2, scenarios 2, progress 15,454, settings 301, checkpoints 105,777 | No single target; checkpoint/row budgets apply | observed |
| `navigator.storage.estimate()` | `usage: 118,784 B` (`usageDetails.indexedDB: 118,784 B`), `quota: 10,737,537,024 B` (~10.0 GiB) | No documented quota target; browser estimate differs from JSON byte sum due to Chromium accounting | observed |
| Telemetry / segment totals accessible in probe | `segments: 0`, `scenarios: 0` persisted rows in this fresh flow; taxi service telemetry segment is opened/closed for MANUAL/LEARNING segments and no persisted telemetry samples are written in this flow | Segment storage pipeline/compaction persistence wiring remains documented partial (`probe-checkpoints` and deterministic tests cover live autosave/restore and segment storage separately) | observed limitation |

### Budget comparison summary

- **Passes against published limits:** asset manifest exact (10/192/13,861,885
  B); `.sdasave` export far below the 12,285,272 B cap; checkpoint row below
  the 1 MiB generation record budget.
- **No documented numeric target:** boot wall time, free-drive FPS/frame p95,
  draw calls/triangles, heap memory, browser storage quota/usage. The
  `<8 ms p95` fleet subsystem figure in `FLEET.md` is a provisional calibration
  target for the fleet subsystem and is **not measured** by this end-to-end
  headless probe; it must not be reported as certified.
- **Environment limitations:** headless Chrome with software-enable flag and
  ANGLE/AMD D3D11 renderer, fixed 1264×569 viewport, single 2.5 s free-drive
  sample, no sustained thermal/desktop-GPU profiling, no subjective audio
  measurement (procedural audio stats only), and storage measurements are from
  one deterministic fresh-session flow at tick 963.

## 6. Known limitations and Partial capabilities (honest V1 status)

These are documented Partial/Planned boundaries in the V1 evidence and design
docs; they are not hidden failures and are not presented as completed:

- **Live physical world resume is Partial (PBI 340/342).** Checkpoint reload
  restores the newest coherent generation `PAUSED/AUTO` with recovered
  `INCOMPLETE/RELOAD` segments, restored progression/economy/settings/hero pose
  and zero offline/reward credit, but starts a fresh world aligned to the
  restored tick/epoch instead of physically rehydrating every fleet actor, taxi
  ride and autopilot. Pending job payloads are not relaunchable in live
  `main.js` (descriptor relaunch is pure/tested); `pagehide` final close hook is
  pending; raw telemetry/derived profile-history restore remain planned.
- **Savefile import/UI refresh is Partial (PBI 342/344).** Aligned same-tick
  imports hot-publish progression/economy/settings/hero state; mismatched-tick
  or open-segment worlds schedule a reload. Existing UI panel/HUD service
  references may keep pre-import values until reload; live in-memory
  learning/profile history is not hot-swapped; company evolution state is not
  separately snapshotted beyond finance/KPI; retention cleanup UI is planned.
- **Destruction is handle-driven, not collision-driven (PBI 353/354).**
  `sim.destructible.applyImpact` and the real event bus drive the verified
  break/chain/feedback/replay path; automatic live physics/incident collision
  producers from driving/fleet impacts remain planned. Decor bodies keep the
  existing world representation (only cosmetic fragments/shock rings are
  rendered); sealed replay is a read-only projector/handle without savefile
  replay-slot UI or playback controls. Audio verification covers procedural
  buffer/voice/context stats and scheduling, not subjective listening.
- **Economy/company live producers are minimal in-memory compositions (PBI
  322–327, 348/349).** Live ride-cost ingestion, monthly fixed-cost scheduling,
  durable company persistence and full live settlement/review/KPI producers
  remain planned. City truthfully reports ride/ETA owners unavailable
  (`NO_RIDE_LIFECYCLE_OWNER`/`NO_ETA_OWNER`) until producers are wired; the
  release probe exercises the real quote → settlement → KPI → HUD pipeline and
  real company ledger/evolution API over live fleet actors, while
  `probe-company-panel` exercises real purchase/upgrade/refusal UI. Fleet value
  remains `UNAVAILABLE [INITIAL_FLEET_ACQUISITION_BASIS_OPEN]` until an initial
  basis is configured.
- **Missions/daily/challenges live world wiring is Partial (PBI 328–335, 350).**
  Campaign/tutorial/daily/progress/challenge panels project real in-memory
  domains with real intents/refusals/duplicate handling; live world-event
  progression mapping and durable persistence composition remain planned.
  Challenge/daily XP is loss-free and failure/decline credits nothing (verified
  by tests, probes and the release probe).
- **Learning/profile UI is composed over the two hero vehicles in memory (PBI
  297/298/346);** full live fleet-actor learned-profile consumption and
  persistence/export-import barrier separation until reload remain planned, as
  do full live telemetry compaction/storage and multi-key live learning
  composition. Pure-only foundations not yet wired live include retention
  quotas (PBI 341), ACADEMY/CHAOS session switcher/UI (PBI 351), live reset/
  first-entry Chaos dialog/session operations (PBI 352), and V2 extended
  contexts (PBI 356, diagnostic `?test` handle only).
- **Fleet/taxi limits (PBI 310–321, 347).** Civilian rows are listed and
  camera-selectable but takeover/release is refused `NOT_TAXI` (civilian host
  physics planned); live fleet persistence/save-restore and full live
  learning-profile consumption remain planned; host takeover physics uses the
  provisional hero class mapping until a vehicle-class catalog; the `<8 ms p95`
  fleet budget is provisional and unmeasured; pre-existing Three.js shader
  program *warnings* X3577/X3595 are emitted in headless Chrome and are not
  console errors.
- **V2 items are out of V1 release scope.** PBI 355/356 are Done V2 foundations
  with their own partial boundaries; PBI 357 (V2 challenges) and PBI 359 (V2
  release verification) are not V1 scope. V3 walking is explicitly deferred.

## 7. Release verdict

**V1 candidate verification: PASS, with documented Partial limitations.**

- Board/evidence coverage: **67/67** V1 PBIs (288–354) physically Done with
  **67/67** valid evidence records; all **69/69** Done tasks (288–356) have
  evidence; zero gaps.
- Integrated project checks: `npm run verify`, stable `npm run docs:map`,
  `npm test` (**1128/1128** pass), `npm run test:smoke`, all **19/19** existing
  browser probes, and `node tools/probe-release-v1.mjs` pass with zero console
  errors (2 known shader warnings recorded).
- Real browser flows and budgets measured on the integrated candidate; budgets
  with documented targets pass (assets exact, savefile ≤ cap, checkpoint record
  ≤ 1 MiB), while performance/memory/storage values without documented targets
  are recorded as observed with explicit environment limitations.
- No base regressions found in physics/frame loop, renderer/WebGPU/WebGL2,
  procedural sound handles, immutable assets, or the `?test` API/`sim.data()`
  compatibility surface. Remaining Partial/planned boundaries are listed in §6
  and in their original PBI evidence; none is claimed Done without evidence.


## 8. Post-merge integration re-verification (main candidate including PBI 357)

After PBI 358 was merged, the canonical main line also contained PBI 357 (V2
challenge templates / composed 12+15 catalog). The V1 release candidate was
therefore re-verified on the actual integrated main state (merge commit
`06b393f5`, including PBI 357 merge `9342ddac` and its commit `24de3506`)
without changing product code:

| Check on integrated main | Observed | Result |
| --- | --- | --- |
| `node tools/verify.mjs` | 10 packs match manifest; **129** modules parse/imports resolve; no forbidden globals; assets resolve | PASS |
| `npm run docs:map` | `Docs/CODE_MAP.md: 129 modules` | PASS |
| `npm test` | **1138 / 1138** pass, 0 fail, 0 skipped | PASS |
| `npm run test:smoke` | First frame reached (WebGPU, 764x428); 2 known Three.js warnings, 0 errors | PASS |
| `node tools/probe-release-v1.mjs` | V1 board/evidence **67/67**, all Done **70/70** evidenced, gaps 0; manifest 10 packs/192 meshes/13,861,885 B; zero console errors | PASS |
| `node tools/probe-v2-challenges.mjs` | 27 unique templates (12 V1 + 15 V2), 15 covered / 41 uncovered R keys, zero console errors | PASS |
| `node tools/probe-missions-ui.mjs`, `probe-savefile.mjs`, `probe-persistence-ui.mjs` | exit 0, zero failures/console errors | PASS |

All 19 existing browser probes were also run sequentially on the PBI 357
branch (based on the same integrated code state) and passed; the key
cross-domain V1 probes and the release probe were re-run on merged main after
the merge commit above.

Observed integrated-main release probe budgets: boot wall **8,918 ms** (page
ready 8,942 ms; DCL 344.98 ms; load 346.77 ms); free-drive sample 132 rAF
intervals / 305 ticks, 52 avg fps, 18.67 ms p95, 20.07 m/s, 25.7 m moved, 392
draw calls, 1,885,753 triangles on the WebGPU / ANGLE AMD Radeon Direct3D11
headless environment; `.sdasave` **129,370 B** vs cap 12,285,272 B (~1.05%);
checkpoint row **106,141 B** vs 1 MiB (~10.1%); IndexedDB JSON total
**127,763 B**; rows `{meta:3, profiles:1, profileActivations:1, segments:0,
scenarios:0, progress:5, settings:1, checkpoints:1}`; `storage.estimate`
usage 118,784 B / quota 10,737,537,024 B. Browser flows on integrated main:
race=racing, learning=true, fleet=64, economy=SETTLED/true, company=6,
missions=FAILED, saveImport=true, destruction=BROKEN/reset=35; 2 known shader
warnings, 0 console errors. Artifact: `artifacts/release-v1.json`.

Verdict on integrated main remains **V1 candidate verification PASS, with the
same documented Partial limitations**; PBI 357 adds only out-of-V1-scope V2
challenge catalog/policy composition and did not regress the V1 verification.
