# PERSISTENCE.md — Saves, profiles, integrity and recovery

Status: source of truth for the target persistence design. **Implemented
persistence UI (PBI 344):** `src/ui/persistence-panel.js` provides the
accessible Save game to file / Load game from file / Export profile / Import
profile dialogs on the shared PBI 336 panel host (`createPersistencePanels`,
`createSavefileUiService`, `createProfileTransferUiService` and pure
projections). `src/main.js` mounts four native Pit Lane pause-menu rows
(“Save game to file”, “Load game from file”, “Export profile”, “Import
profile”) without duplicating trigger-bar buttons or adding hotkeys; profile
export/import/activation is visibly distinct from savefile export/load. The UI
shows real durable autosave status (`SAVED` only when `claimsCompletedSave` is
true and `unsavedTicks` is 0, failed saves show closed code/message/tick),
savefile export progress (`CAPTURE`/`ASSEMBLE`/`CHECKSUM`/`READY`, fraction
0–1, cooperative Cancel, `claimsBrowserWrite: false` wording that never claims
a browser disk write), savefile preview summaries with the exact `previewId`
and a separate replacement confirmation (stale input/preview refused with
`PREVIEW_STALE`, staging/cancel/write errors shown with real closed
code/stage/reason and unchanged DB/world), import outcomes (`xpDelta`, daily
count, economic revision, `PAUSED_AUTO` launch plan) and profile
export/import previews (aggregates + reference-only telemetry by default; no
raw telemetry requested), import outcomes (`activated: false`,
`activation: null`, no progress/settings/economy writes) and separate explicit
barrier-backed activation (`PENDING`/`TICK_NOT_REACHED` → `COMMITTED` at the
tick boundary, persisted pointer/epoch, refusals shown with closed codes and
no teleport). Dialogs trap focus, close on Escape through the pause-focus
port, restore focus, install zero global listeners, do zero reads/renders
while closed and refresh open views at ≤10 Hz. **Partial limits (PBI 344):**
the durable profile store is seeded with real live profile versions before
export and mirrors real live versions non-destructively; existing live UI
panel/HUD service references and full physical world rehydration after
savefile import remain those of PBI 342 until reload; the profile-transfer
barrier is a real PBI 296 barrier host over the live fleet activation
controller/segment/physical/jobs ports and durable version cache, separate
from the in-memory PBI 346 learning-panel barrier until reload, so switching
to a foreign `profileId` requires a host-pinned barrier; raw telemetry export
remains a pure-builder explicit opt-in only (never exposed from the
repository/UI path); V2 runtime profile reading remains planned. Verified by
`tests/persistence-ui.test.mjs` and `tools/probe-persistence-ui.mjs`.
**Implemented `.sdasave` savefile format (PBI 342):** `src/core/savefile.js` implements the
pure deterministic `Docs/PERSISTENCE.md` §7 contract: envelope
`self-driving-academy-save` with explicit format/integrity/schema versions
and SHA-256 checksum descriptor (`SDA-CJSON-1` canonical JSON), payload
`versions` (`engine`/`physics`/`map`/`schema`), separate `sessions.ACADEMY`/
`sessions.CHAOS` archives (`null` = absent, never an empty session), checksum-
bound `decor.ACADEMY`/`decor.CHAOS` slots, optional base64 replays (<=4,
<=4 MiB decoded total, declared sizes), and canonical size balance per slot/
payload/envelope/cap; published versioned budget table
(`SAVEFILE_BUDGET_TABLE`, cap 12,285,272 bytes, record/body limits from
§4.3). The strict SDA-CJSON-1 parser rejects duplicate keys, trailing content,
truncated input, invalid literals, non-finite/unsafe numbers, dangerous keys
and depth overflow; exact read order is budget -> parse -> format versions ->
canonicalization/size -> checksum -> schema -> slots/ownership -> size
balance, with closed codes from §7.3 plus §8 profile codes for contained
profile failures. Export is a writer-gated four-step read-only job
(`CAPTURE`/`ASSEMBLE`/`CHECKSUM`/`READY`, fraction 0–1, cooperative cancel,
`claimsBrowserWrite: false`) that captures one coherent generation with
`buildCheckpointRecord`/`buildProgressionRows` and a published budget/rows
contract without writing live state. Preview validates the whole file and
returns summary/sizes/checksum, replacement state and a deterministic
`previewId`; writes nothing. Import requires the exact `previewId` +
explicit confirmation, prepares fresh domain instances before the
transaction (live state untouched), atomically replaces both sessions over
`meta`/`profiles`/`profileActivations`/`segments`/`scenarios`/`progress`/
`settings`/`checkpoints`, re-reads rows and compares archive digests
(slots/rows/XP/daily/settlements/economy revision) inside the same
transaction, publishes only after commit, and never calls
settle/creditMission/creditDaily/recordDailyReward. Launch plan is
`PAUSED_AUTO`, input released, zero `MANUAL` vehicles, open segments
`INCOMPLETE`/`RELOAD`, jobs `RELAUNCH` only on matching
`profileId`+`learningEpoch` else `INVALIDATED`, `rewardsReapplied: 0`,
`offlineTicksCredited: 0`, daily reconciled to real date. Legacy bare
checkpoint/session archives are refused `LEGACY_SAVEFILE`; explicit
`wrapLegacySessionArchive()` wraps them preserving inner document/checksum.
Verified by `tests/sdasave.test.mjs` and the real IndexedDB/browser
`tools/probe-savefile.mjs`. `src/main.js` composes export/preview/import over
the real checkpoint capture adapters, repository and fresh domain restores
(`sim.savefile` under `/?test`), with hot same-tick publish updating exposed
missions/economy/settings/hero/checkpoint-autosave state and a scheduled real
reload for mismatched/open-segment worlds; existing read-only UI panel
service references and full live physical/ui rehydration after import remain
a documented partial limit until reload. PBI 344 wires the accessible
persistence UI (`src/ui/persistence-panel.js`) over this service. Legacy sprint
best laps remain in `localStorage`. **Implemented checkpoints and tick autosave (PBI 340):**
`src/core/checkpoints.js` implements
the pure deterministic checkpoint contract and bounded autosave pipeline:
frozen envelope/snapshot/body records with a single deterministic generation
identity, canonical JSON + SHA-256 envelope and per-slot digests, bounded
protected-fact registry (`PROTECTED_OVERFLOW` suspension and explicit
`resume()`), progression rows committed in one `progress`+`settings`
transaction before the `checkpoints` row, newest-valid-generation selection
with exact skip reasons, fail-closed restore validation, and a non-blocking
1,800-tick autosave state machine that skips tick 0, coalesces slow I/O into
one staged generation plus one committing generation, and preserves the
previous durable generation on failed commits. `src/main.js` composes the
shared IndexedDB repository/settings with real checkpoint adapters: boot
preload aligns fresh world/tick/epoch start state, restoration launches
`PAUSED_AUTO` with input released, open segments reported
`INCOMPLETE/RELOAD`, foreign `profileId`/`learningEpoch` jobs classified
`INVALIDATED` (matching descriptors `RELAUNCH`), zero reward reapplication and
zero offline ticks credited, and restored progression/settings/economy/mission
snapshots verified by their real domain validators. **Partial limits:** live
physical world resume of modes/fleet actors/taxi rides is read-model capture
plus fresh aligned world state (full actor/ride/controller rehydration, raw
telemetry recorder slots, full derived profile-history restore and live job
request payload relaunch remain planned); the browser final `pagehide` close is
not guaranteed. The pure contract is verified by `tests/checkpoints.test.mjs`
and the real browser reload flow by `tools/probe-checkpoints.mjs`.
**Implemented retention (PBI 341):** `src/core/retention.js` implements the pure
deterministic §6.2 contract: a versioned proposal quota table for the two
separate byte-quota domains (`INTERVENTION_TELEMETRY` 32 MiB RAM / 16 MiB
durable; `WORLD_RECORDER` 32 MiB RAM / 128 MiB durable) with `QUOTA_MISSING`
for missing/null/infinite/negative/non-integer quotas; validated artifact
inventories with closed domains/kinds/protections/statuses; export-before-delete
(`self-driving-academy-retention-export` format version 1 with canonical JSON
SHA-256 export digests via the checkpoint helpers, `EXPORT_REQUIRED`/
`EXPORT_MISMATCH`); deterministic `OLDEST_FIRST`/`LARGEST_FIRST`/`WHOLE_DOMAIN`
plans with optional `targetBytes`/`maxEvictions` and plan-digest/stale checks;
protected and pinned rows that consume quota but never evict (explicit
`PROTECTED_OVERFLOW` state with `NOTHING_TO_EVICT`, direct
`PROTECTED_EVICTION`); partial-clip `PARTIAL`/`RETENTION_EVICTED` declarations
with exact sorted `missingSequences` in plan/result, updated inventory and next
export; and a versioned snapshot read model. Verified by
`tests/retention.test.mjs`. **Partial limits:** pure module only; it is not
wired into `src/main.js`, the live repository/migration transactions, retention
scheduling or UI, so runtime quota enforcement and cleanup offers remain
planned; quota values are proposal calibration values, not measured limits.
**Implemented session isolation foundation (PBI 351):** `src/core/sessions.js`
implements pure deterministic ACADEMY/CHAOS session contracts: identical
capability sets orthogonal to control modes, per-session isolation gates
(`SESSION_KIND_ISOLATED`/`FOREIGN_SESSION`), `null`-absent session slots with
`DUPLICATE_SESSION` refusal and separated pass-through balance reporting,
checksummed destructible-decor snapshots bound to `sessionId`/`sessionKind`/
`worldEpoch` (`DECOR_SESSION_MISMATCH`/`CHECKSUM_MISMATCH`), independent
Chaos profile copy with zero progression transfer, explicit style-copy back
through the PBI 296 learning barrier, and a single-active-world coordinator
over the real PBI 340 checkpoint service/repository (`SAVE_FAILED` rollback
with zero partial writes, ordered generations, old-job invalidation, orphan
audit). Verified by `tests/sessions-chaos.test.mjs`; the savefile `.sdasave`
envelope/read pipeline and `src/main.js` live composition remain planned.
**Implemented session operations (PBI 352):** `src/core/session-operations.js`
composes separate recovery, fresh-city keep-style reset and style-restore
operations over injected real domain/checkpoint/barrier ports. World reset
stages the next world first, captures and commits a durable `SCENARIO_RESET`
checkpoint through the PBI 340 checkpoint service/repository with the next
`worldEpoch`/`learningEpoch`/`economyEpoch` and staged world/decor slots
**before** activating the staged world; failed prepare/capture/commit leaves
the previous checkpoint, world, epochs and jobs unchanged, repeated reset at
the same tick is idempotent, active segments/rides/challenges close once with
`SCENARIO_RESET` (no invented revenue/mission completion/reward grant), old
jobs invalidate with `WORLD_RESET` (`validateJobResult` classifies late
results `STALE_EPOCH`/`INVALIDATED_JOB`), economy opens an explicit-reset
series keeping prior history, launch is paused/`AUTO`, and replay discontinuity
is marked. Style restore only opens/commits the real PBI 296 `learningEpoch`
barrier (`TICK_NOT_REACHED`/`PENDING`, `ALREADY_ACTIVE` no second barrier,
barrier refusal writes nothing, old-generation late results refused) without
repairing world/decor or writing progress/XP/daily/rewards/economy; recovery
validates zero-collider safe points, moves one controlled vehicle with zero
ticks to mobility, closes Academy passenger rides once as
`FAILED`/`RECOVERED_WITH_PASSENGER` with zero net revenue and idempotent
second `R`, and refuses `XP_WITHDRAWN`/`PROGRESS_MUTATED`. Verified by
`tests/recovery-reset.test.mjs`; live `src/main.js`/UI/reset-dialog wiring
remains planned.
**Implemented sealed destruction feedback replay (PBI 354):**
`src/sim/destruction-feedback.js` adds the pure `createDestructionReplay`
projector (plus `sim.destructionReplay` under `/?test` composed in `src/main.js`)
over the existing sealed PBI 353 recording chunk read path; it reads only
sealed chunk events, reproduces only `DESTRUCTIBLE_BROKEN`/`WORLD_RESET` in
original order, suppresses duplicate event IDs, clears replay presentation on
`WORLD_RESET`, returns no reaction for absent events, never emits on the live
bus or mutates live decor/state, and reports structural zero simulation/
physics/policy/award/learning artifacts. No repository store, savefile slot
format or replay persistence row is changed; the savefile `optional.replays`
base64 slots and `.sdasave` contract remain those of PBI 342, and a savefile
replay-slot UI/playback controls remain planned. Live feedback HUD/fragments/
shock rings are transient presentation state (not persisted) and reset on decor
generation/checkpoint/reset changes. Verified by
`tests/destruction-feedback.test.mjs` and `tools/probe-destruction-feedback.mjs`.
**Implemented foundation (PBI 337):** `src/core/persistence.js` provides the local IndexedDB
repository `self-driving-academy` (local format
`self-driving-academy-local`, schema v2 with explicit step 1/2 upgrades), the
Web Locks single-writer role, JSON record validation and size limits, atomic
multi-store transactions with deterministic crash injection, and migration
export/recovery. The base sprint best-lap storage in `localStorage` under
`shuto.sprint.v1.<routeIndex>` in `src/sim/race.js` remains. **Implemented
settings (PBI 345):** `src/core/settings.js` owns the documented defaults,
strict `ControlPreferences` validation, monotonic versions, key remapping with
base-key/duplicate refusal, and the repository `settings` row service
(`playerId` key, missing rows load defaults with `settingsSource: DEFAULTS`,
reset/version changes only on real differences, writes only on real changes).
When IndexedDB or the Web Locks writer role is unavailable, changes apply in
memory and report `SETTINGS_APPLIED_NOT_SAVED` with the real reason rather than
pretending durability; `src/ui/settings-panel.js` exposes the accessible
Settings dialog. **Implemented segment storage (PBI 339):**
`src/core/segment-storage.js` provides the three-step manifest/event-chunk/seal
segment write with FNV-1a 64 digest verification and incomplete-read reasons,
incremental 20 Hz segment compaction, the bounded FIFO write queue with
explicit `STORAGE_FULL` overflow reporting plus coalescing/retry/abandon, and
profile aggregate-evidence rows kept separate from raw telemetry. **Implemented
profile transfer (PBI 343):** `src/core/profile-transfer.js` implements the pure
deterministic §8.1-8.3 contract over the existing profile store, aggregate
evidence, checkpoint canonicalization and learning-epoch barrier contracts:
`self-driving-academy-profile-export` schema v1 export documents (profile
versions with full provenance/units/checksums, recomputed aggregate
counts/indicators/per-key evidence, reserved-key map, reference-only telemetry
by default), strict SDA-CJSON-1 parsing (1 MiB, depth 24, duplicate/trailing/
invalid-literal refusal), SHA-256 document/version checksum verification,
closed refusal vocabulary, atomic validated import through the injected
profile-store transaction (never activates and touches zero progress/settings/
economy rows), and separate explicit activation through the real
learning-epoch barrier that persists the activation pointer and resulting
`learningEpoch` only after barrier commit. Explicit raw telemetry is available
only through the pure builder with opt-in and is capped at 512 events; the
repository/default export path never exposes it. V1->V2 document migration and
rollback helpers (`migrateProfileDocumentV1ToV2`/`rollbackProfileV2ToV1`) are
implemented and tested for exact V1 preservation and
`MIGRATION_NOT_REPRESENTABLE` refusals. PBI 355 adds the complete 80-key V2
catalog in `src/sim/parameters-v2.js` (schema 2 / catalog 2; 24 unchanged V1 M
definitions + 56 documented R definitions that remain
`RESERVED`/unimplemented/not estimable with no fabricated evidence), full
V1→V2 catalog document migration with `CATALOG_DEFAULTS` default or
`RESERVED_UNSET` strategies, exact rollback for both catalog-2 and retained
catalog-1 PBI 343 documents, and atomic migration commit as one `meta` row
over an injected repository transaction (`MIGRATION_FAILED` pre-commit leaves
source byte-identical and retryable). V2 is still not a runtime reader/writer.
Verified by `tests/profile-transfer.test.mjs` and `tests/v2-catalog.test.mjs`;
the modules are pure over injected ports and not yet wired into `src/main.js`
or UI, and the V2 extended catalog runtime/policy consumers remain planned.
PBI 344 wires the real profile-transfer service through the accessible persistence UI/service (`src/ui/persistence-panel.js`, `src/main.js`, `tests/persistence-ui.test.mjs`, `tools/probe-persistence-ui.mjs`) over durable profile-store rows and a real barrier host over the live fleet activation/segment/physical/jobs ports; limitations: live learning-panel in-memory barrier remains separate until reload, switching to a foreign profile id requires a host-pinned barrier, and the V2 extended catalog runtime remains planned.
**Implemented
profile persistence (PBI 338):** `src/core/profile-store.js` persists immutable
profile versions and their activations in the dedicated `profiles` and
`profileActivations` stores through one checksum-verified transaction, with
monotonic activation sequence and learning epoch, deterministic
`beforeCommit`/`afterCommit` crash injection, read-time checksum/chain
verification with gap reporting, fail-closed restore, non-destructive import
and explicit replace; it is a factory over the repository port and is wired
through the PBI 344 persistence UI/profile-transfer service (with the live
learning-panel limit noted above). The remaining persistence runtime
composition (checkpoint domain writes beyond the composed adapters,
retention domain wiring) and their UI are **Planned**
and use proposed modules marked `proposed: src/...`; retention itself is
implemented as a pure contract in `src/core/retention.js` (PBI 341) and is not
yet wired live. Segment storage is not yet wired into the live `src/main.js`
loop. PBI 333
adds the pure daily progress/calendar domain with verified bounded
snapshot/restore in `src/sim/daily.js` (`tests/daily.test.mjs`); durable daily
row wiring through the repository/savefile remains planned. PBI 322 adds the
pure simulated economic clock/calendar and reporting-epoch domain with verified
bounded snapshot/restore in `src/sim/economy-clock.js`
(`tests/economy-clock.test.mjs`); durable economy row wiring remains planned.
PBI 323 adds the pure versioned tariff quote domain and idempotent commercial
settlement ledger with verified bounded snapshot/restore in
`src/sim/economy-tariff.js` and `src/sim/economy-ledger.js`
(`tests/tariffs.test.mjs`); durable economy row wiring remains planned.

Numeric sizes, quotas and budgets are calibration/target proposals unless
explicitly stated as existing base facts. Related documents:
[PRODUCT.md](PRODUCT.md), [ROADMAP.md](ROADMAP.md), [MISSIONS.md](MISSIONS.md),
[ARCHITECTURE.md](ARCHITECTURE.md), [DATA_FORMATS.md](DATA_FORMATS.md).

## 1. Goals and principles

- **Local single-player.** Saves live in the browser's local storage and in
  user-managed export files. Clearing browser data or using another browser
  does not transfer progress; explicit export/import is the backup and transfer
  path. No server or account is required or claimed.
- **One coherent tick.** World state and progress are captured at an
  authoritative fixed-step boundary, never mid-step or from mixed ticks.
- **No offline simulation.** Loading/restarting never credits offline rides,
  revenue, reviews, daily progress or XP. The world resumes paused/`AUTO`.
- **Explicit layers, distinct actions.** Local autosave, complete savefile
  export/import (`.sdasave`) and driving-profile export/import are separate
  operations with separate documents and UI actions.
- **Replace, never add, on import.** A savefile load replaces the selected
  progression/state with the file's values after a summary and confirmation. It
  never calls reward/XP settlement; importing the same file twice changes XP
  and rewards by zero.
- **Detect corruption, not cheating.** Canonical JSON plus SHA-256 detects
  accidental or un-stamped edits. A checksum is not a signature or anti-cheat;
  a file rewritten and re-stamped must still satisfy schema, ownership and
  replay invariants.
- **Fail closed and preserve the old world.** Rejected reads, failed migrations,
  failed commits, quota exhaustion and cancelled imports leave the prior
  durable state intact. UI reports success only after a confirmed durable
  commit.

## 2. Persisted scope

| Category | Persisted data | Reset isolation |
| --- | --- | --- |
| Driving profiles | Immutable `DrivingProfile` versions (`profileId`, `versionId`, `parentVersionId`, schema/engine versions, parameters, `evidenceByParameter`, `sourceSegmentIds`, `createdAt`, checksum), `ProfileDelta`, value provenance (`LEARNED`, `MANUAL_TUNING`, `BASE`, `IMPORTED`), derived version source category (`BASE`, `LEARNING`, `MANUAL_TUNING`) and activation pointer/sequence. | Style reset/import does not clear XP, missions, daily or revenue. |
| Segments and telemetry | Closed control segments (identity, mode, eligibility, close reason, event order, chunk descriptors), scenario records, bounded raw telemetry and optional replay chunks. | Retention may evict old telemetry/replay; never active checkpoint/ledger. |
| Mission progress | Exact mission tracker snapshot, campaign journal, replay/attempt records and applied definition versions. | `PROGRESS`, `CAMPAIGN` and `SETTINGS` reset independently. |
| Daily and progression | Current daily set, calendar state (`highestObservedDate`), live rows/open rides/event registry, reward registry, `PlayerProgress` XP entries, active-time cursor and counters, daily record. | Profile reset/import never touches XP or daily credits. |
| Challenges | Director state (seed, offer/instance, attempt, deadline, session/world identity), experience records, reward keys, attempt/last result. | Chaos records stay local to Chaos; academy challenge records separate. |
| Economy and company | Economic epoch/clock, commercial ledger, review records, KPI day/month buckets, company ledger, investment journal, pending cost effects. | World reset opens a new economy epoch without deleting earlier history; company is separate from XP/profile. |
| World checkpoint | Session kind/ID, world/learning/economy epochs, coherent tick, vehicle/actor states, routes, controller/FSM memory, opportunities already evaluated, signals, dispatch, rides/passengers, RNG seeds/cursors, event dedup, active profile/learning jobs, daily/XP/challenge/economy slots and destructible decor. | Academy and Chaos checkpoints are separate records; one live world. |
| Settings | Key remaps, camera mode, `ControlPreferences` with monotonic version, units, quality, weather/scenario, audio/mute. | Settings reset writes only settings; missing row loads documented defaults. |
| Chaos local state | Chaos profile copy, session checkpoint, local records/challenges, destructible decor snapshot. | Never contributes to Academy daily/XP/campaign/economy; style copy back is explicit. |

### Current base persistence

`src/sim/race.js` stores best sprint lap times in `localStorage` under
`shuto.sprint.v1.<routeIndex>`. It remains an implementation detail of the
base sprint mode. The target game does not store missions, XP, profiles,
economy or world state there; those use the repository and file formats below.

## 3. Persistence modules

| Module | Responsibility |
| --- | --- |
| `src/core/persistence.js` | Implemented foundation (PBI 337): IndexedDB repository/ports, single-writer lock, schema steps, record validation, transactions and migration export/recovery. Checkpoint helpers and the bounded autosave pipeline live in `src/core/checkpoints.js` (PBI 340); retention lives in `src/core/retention.js` (PBI 341). |
| `src/core/checkpoints.js` | Implemented (PBI 340): pure deterministic checkpoint envelope/snapshot build, canonical SHA-256 checksum and slot digests, version/session/epoch validation, bounded protected-facts registry, `progress`+`settings` progression-row-first commit ordering, newest-valid-generation selection with exact skip reasons, fail-closed restore plan/launch (`PAUSED_AUTO`, `INCOMPLETE/RELOAD` segments, job relaunch/invalidation, zero reward/offline credit), and bounded non-blocking tick autosave with one staged + one committing generation, coalescing, `close()`/`retryClose()` and `status()`. |
| `src/core/retention.js` | Implemented (PBI 341): pure deterministic retention contract: versioned proposal byte-quota table for `INTERVENTION_TELEMETRY`/`WORLD_RECORDER` (`QUOTA_MISSING`, never unlimited), validated artifact inventory (`INVENTORY_INVALID`/`DOMAIN_UNKNOWN`), export-before-delete `self-driving-academy-retention-export` format version 1 with canonical SHA-256 digests (`EXPORT_REQUIRED`/`EXPORT_MISMATCH`), deterministic `OLDEST_FIRST`/`LARGEST_FIRST`/`WHOLE_DOMAIN` plans with `targetBytes`/`maxEvictions` and `PLAN_UNKNOWN`/`PLAN_STALE` refusals, protected/pinned rows with `PROTECTED_OVERFLOW`+`NOTHING_TO_EVICT` and direct `PROTECTED_EVICTION`, partial-clip `PARTIAL`/`RETENTION_EVICTED` declarations with sorted `missingSequences` in results/inventory/next exports, and a versioned snapshot read model. Not wired into `src/main.js`/repository/UI yet. |
| `src/core/segment-storage.js` | Implemented (PBI 339): manifest/event-chunk/seal segment writes with FNV-1a 64 digest verification, incomplete-read reasons, incremental 6-tick/4 KiB compaction (64 chunks / 4 MiB), bounded FIFO write queue with explicit overflow/retry/abandon, and aggregate evidence rows linked to profile/version identity and protected from telemetry deletion/eviction. |
| `src/core/profile-store.js` | Implemented foundation (PBI 338): immutable profile version/activation rows, atomic version+activation transaction with checksum/chain verification and deterministic crash injection, monotonic sequence/learning epoch, gap-reporting reads, fail-closed restore, non-destructive import and explicit replace over the repository port. |
| `src/core/sessions.js` | Implemented pure foundation (PBI 351): ACADEMY/CHAOS `SessionKind` capability parity, isolation gates, null-absent session slots with duplicate ownership refusal and separated XP reports, checksummed decor snapshots bound to `sessionId`/`worldEpoch`, profile copy/style-copy barrier transfer, session checkpoint validation and a single-active-world checkpoint-committed switcher with `SAVE_FAILED` rollback, job/epoch invalidation and orphan audits; `src/main.js`/UI and `.sdasave` wiring remain planned. |
| `src/core/session-operations.js` | Implemented pure foundation (PBI 352): separate validated safe-point recovery (`NO_SAFE_POINT`, idempotent second `R`, `RECOVERED_WITH_PASSENGER` once/zero net revenue, `XP_WITHDRAWN`/`PROGRESS_MUTATED`), fresh-city keep-style reset (staged world, durable `SCENARIO_RESET` checkpoint before world commit via PBI 340, once-only segment/ride/challenge closure, `WORLD_RESET` job invalidation/late-result validation, three epoch increments, paused/`AUTO`, preserved profile/XP/daily/rewards/missions/prior economy series, replay discontinuity, failed prepare/commit rollback, idempotent repeat) and barrier-only style restore (`TICK_NOT_REACHED` pending, `COMMITTED`, `ALREADY_ACTIVE` no second barrier, failure writes nothing, real `learningEpoch`/old-generation contract, world untouched); verified by `tests/recovery-reset.test.mjs`, live `src/main.js`/UI wiring remains planned. |
| `src/core/settings.js` | Implemented (PBI 345): versioned settings/`ControlPreferences`, key remap validation/resolution and repository `settings` row service with `DEFAULTS`/`REPOSITORY`/invalid/unavailable sources and honest applied-not-saved fallback. |
| `src/ui/settings-panel.js` | Implemented (PBI 345): native accessible Settings dialog on `panels.js`; sends remap/preference/reset intents to the settings service and renders real save/refusal status. |
| `src/core/savefile.js` | Implemented (PBI 342): pure deterministic §7 `.sdasave` format — `SDA-CJSON-1` canonical JSON and strict parser, SHA-256 envelope/checksum descriptor, decor/replay/size slots and published versioned budget table (`SAVEFILE_BUDGET_TABLE`, cap 12,285,272 bytes), exact read order/closed rejection codes, coherent four-step read-only export job with cancel and `claimsBrowserWrite: false`, zero-write preview with deterministic `previewId`/replacement summary, staged atomic import replacing both sessions in one transaction with in-transaction re-read digest verification and post-commit world publish, `PAUSED_AUTO`/`INCOMPLETE`/`RELOAD`/job-relaunch launch plan, and explicit legacy wrap. Composed over the real repository/checkpoint adapters in `src/main.js` with `sim.savefile` under `/?test`; verified by `tests/sdasave.test.mjs` and `tools/probe-savefile.mjs`. Existing UI panel service references and full live physical rehydration across a mismatched tick reload remain partial. |
| `proposed: src/core/profile-transfer.js` | Implemented pure contract (PBI 343/355) in `src/core/profile-transfer.js` with V2 catalog definitions in `src/sim/parameters-v2.js`: §8.1-8.3 profile export/import document builder/reader, strict limits/checksums/reserved/aggregate/telemetry validation, closed codes, atomic validated import without activation, explicit barrier activation handoff with activation-pointer/epoch persistence, legacy V1→V2 document helper plus full catalog-2 migration (`CATALOG_DEFAULTS`/`RESERVED_UNSET`, original V1 document/checksums in `migratedFrom`), exact `rollbackProfileV2ToV1` with `MIGRATION_NOT_REPRESENTABLE` edit refusal, and atomic one-`meta`-row `commitProfileDocumentV1ToV2Migration` over an injected transaction port (`MIGRATION_FAILED` zero writes/source untouched/retryable); wired through the PBI 344 persistence UI/service (`src/ui/persistence-panel.js`, `src/main.js`) over durable profile-store rows plus a real barrier host over the live fleet activation/segment/physical/jobs ports (limits: learning-panel barrier separate until reload, foreign profile id requires host-pinned barrier, V2 runtime remains planned). |
| `src/ui/persistence-panel.js` | Implemented accessible save/load/export/import dialogs (PBI 344) on `panels.js`: savefile export job progress/cancel/ready wording, preview summary with exact `previewId` and explicit replacement confirmation, import outcome, profile export aggregates/reference-only telemetry, profile preview/import without auto-activation and separate explicit activation, real closed-code alerts, focus/Escape/zero-listener/closed-zero-read discipline. The planned name `proposed: src/ui/save-panel.js` was realised as this path. |

Factories are wired by `src/main.js`; no module constructs storage at import
time. Cross-domain session/profile handles live in `src/core/runtime.js` or
are explicit factory arguments. Domain owners retain their own snapshot/restore
validation; persistence never invents a second domain model.

## 4. Local database and repository

### 4.1 Database and stores

- Database name: `self-driving-academy`.
- Local format identifier: `self-driving-academy-local`.
- Target schema version: `2`, with explicit versioned upgrade steps.

| Store | Primary key | Indexes | Contents |
| --- | --- | --- | --- |
| `meta` | `key` | — | Format/version markers and migrations. |
| `profiles` | `versionId` | `byProfile` → `profileId` | Immutable driving-profile versions with checksums. |
| `profileActivations` | `profileId` | — | Active version ID, activation sequence, tick/time, player/session identity. |
| `segments` | `recordId` | `bySession` → `sessionId`; `byStatus` → `status` | Control segment manifests/chunks/seals and scenarios. |
| `scenarios` | `recordId` | `bySession` → `sessionId` | Scenario records. |
| `progress` | `recordId` | `bySession` → `sessionId`; `byStatus` → `status` | Tracker, campaign journal, daily/XP/challenge/company/world progress rows by category. |
| `settings` | `playerId` | — | Runtime settings/control preferences. |
| `checkpoints` | `checkpointId` | `bySession` → `sessionId`; `byGeneration` → `generation` | Coherent world checkpoint envelopes and bodies. |

Schema step 1 creates `meta`, `profiles`, `profileActivations`, `segments`,
`scenarios`, `progress` and `settings`. Schema step 2 adds `checkpoints` and
the `byStatus` indexes on `segments` and `progress` without rewriting rows.
Migration rules are in §10.

### 4.2 One writer, explicit roles

- Write authority is an exclusive Web Lock named
  `self-driving-academy-persistence-writer`.
- `claim()` is non-blocking. If another tab holds the lock, this page becomes
  `READ_ONLY` with `WRITER_HELD_BY_OTHER_TAB`; every write is refused with
  `WRITER_REQUIRED`. There is no unsafe fallback when Web Locks are missing:
  the page stays read-only with `WEB_LOCKS_UNAVAILABLE`.
- `wait()` queues explicitly (`WAITING`) and becomes `WRITER` when the holder
  releases it; that is the supported transfer of writer authority. Reader
  pages may read but never write.
- Repository states: `CLOSED`, `OPENING`, `READY`, `BLOCKED_UPGRADE`,
  `RELEASED_FOR_UPGRADE`, `FAILED`, `DISPOSED`; roles: `NONE`, `WRITER`,
  `READ_ONLY`, `WAITING`, `RELEASED`.
- A blocked upgrade reports `BLOCKED_UPGRADE` / `UPGRADE_BLOCKED` and retries
  with `retryBlockedUpgrade()` after the blocking connection closes. If another
  tab requests a newer schema, the current page enters
  `RELEASED_FOR_UPGRADE` (`VERSION_CHANGE`), releases the writer lock and
  closes its connection.
- Open errors become `FAILED` (`OPEN_FAILED`/`OPEN_TIMEOUT`); a newer database
  becomes `SCHEMA_TOO_NEW`.

### 4.3 Record validation and transactions

- Records are plain JSON with finite values. Limits: depth ≤ 24, ≤ 20,000
  entries, body ≤ 262,144 bytes (256 KiB), complete record ≤ 1,048,576 bytes
  (1 MiB). List queries return at most 512 rows; more is `LIST_LIMIT`.
- Profile versions are immutable: overwriting an existing `versionId` with
  different content is `IMMUTABLE_RECORD`; an older revision cannot replace a
  newer one (`STALE_REVISION`); checksum is re-verified on read
  (`PROFILE_CHECKSUM_MISMATCH`).
- Multi-store commits are transactional. A failure mid-transaction leaves the
  database exactly as before. Each write validates and measures records before
  entering the transaction.
- Deterministic crash injection points are `beforeCommit` (inside the
  transaction after writes; an exception rolls back) and `afterCommit` (after
  durable commit; an exception models death after commit). Results are
  explicit: `COMMITTED`, `CRASHED_AFTER_COMMIT`, `REJECTED` with closed code.

### 4.4 Profile and activation transaction

- A profile version and its activation are written in one transaction over
  `profiles` and `profileActivations`.
- The activation must reference exactly the version written by the same
  transaction (`REFERENCE_MISSING` otherwise). A derived version's parent must
  already be stored (`REFERENCE_MISSING`): history has no gaps.
- Activation sequence never moves backwards and the same sequence cannot point
  to another version (`STALE_REVISION`). Repeating the exact same transaction
  is idempotent: no second version and no pointer move.
- Version source category is derived from stored provenance: `BASE` for a
  root version, `MANUAL_TUNING` for a version naming interventions and
  `LEARNING` for a version naming only driving segments. Individual values
  keep explicit provenance (`LEARNED`, `MANUAL_TUNING`, `BASE`, `IMPORTED`);
  import never rewrites learned values as manual tuning or vice versa.
- Profile history reconstructs base→tip through stored parent links and reports
  missing versions explicitly instead of filling gaps.

### 4.5 Segments, queue and checkpoints

- **Segment write:** three steps — manifest (declares chunk count and digest of
  ordered events), event chunks, seal (finishes manifest and confirms digest).
  Reading reconstructs reality from stored rows; an unsealed manifest, missing
  chunk, out-of-order sequence or digest mismatch returns `INCOMPLETE` with
  `UNSEALED_WRITE`, `MISSING_CHUNKS`, `ORDER_VIOLATION`, `DIGEST_MISMATCH` or
  `SOURCE_INCOMPLETE`. It never fabricates missing events. Sequence is
  monotonic and digest is FNV-1a 64 over the ordered list.
- **Write queue:** FIFO bounded by `maxPending`. `enqueue` returns immediately
  and writes off the tick hot path, one segment at a time. A full queue refuses
  with `STORAGE_FULL`; the caller chooses retry/export/abandon.
  Implemented (PBI 339) in `src/core/segment-storage.js`:
  `prepareSegmentStoragePayload`, `writeSegmentManifest`, `writeSegmentChunk`,
  `sealStoredSegment`, `writeStoredSegment`, `readStoredSegment`,
  `verifyStoredSegment`, `verifySegmentDigest`, `createSegmentCompactor` /
  `createRecorderCompactionSource` and `createSegmentWriteQueue` /
  `createSegmentStorage`. Segment rows live only in the `segments` store
  (`recordId` keys `segment:<id>:manifest`, `segment:<id>:chunk:<seq>` and
  `segment:<id>:seal`, indexed by `sessionId`/`status`). Aggregate evidence rows
  (`aggregate-evidence:<profileId>:<versionId>`, kind
  `profile-aggregate-evidence`, domain `PROFILE_EVIDENCE`, status `PROTECTED`)
  bind per-key summaries (effective counts, quality, uncertainty, source
  segments) to a profile/version identity without raw samples or events.
  `deleteStoredSegment` and `evictStoredSegments` only touch the `segments`
  store's segment rows and never profiles, progress, aggregate evidence or
  explicitly protected segments. Queue overflow is reported in the refusal
  result and in `stats().overflowCount`/`lastOverflow`; failed accepted writes
  stay retained for explicit `retry(ticket)`/`abandon(ticket)`; duplicate
  segment writes coalesce (`COALESCE`, default) or are refused (`REJECT`) by
  `duplicatePolicy` and sealed segments are written once.
- **Checkpoint write:** only the `READY` `WRITER` may capture; a second tab is
  refused `WRITER_REQUIRED`, a foreign writer token `WRITER_MISMATCH`. Same
  tick/generation requests coalesce; a newer generation replaces a pending
  preparation; older ticks/generations are `STALE_TICK`/`STALE_GENERATION`; a
  concurrent commit is `COMMIT_IN_PROGRESS`. Envelope and snapshot commit in a
  single transaction. A pre-transaction crash leaves no row; a post-commit
  exception is `CRASHED_AFTER_COMMIT` with the row durable.

## 5. Coherent checkpoints and resume

### 5.1 Checkpoint content and capture

A world checkpoint is a plain, frozen document containing at least:

- session kind/ID, player/profile identity, `worldEpoch`, `learningEpoch`,
  `economyEpoch`, objective tick and generation;
- active profile/version reference, vehicles/actors (position, rotation,
  velocities, class, control mode, FSM, route, segment, passengers), route and
  controller/FSM numeric memory;
- opportunities already evaluated, signals, dispatch jobs/pending claims and
  accepted results, rides/passengers, RNG streams (seed + cursor), event
  deduplication identities;
- learning jobs (relaunchable descriptions, observations, accepted result
  keys), economy clock/ledgers/reviews/KPI buckets, company ledger/investments,
  mission tracker/campaign journal, daily calendar/progress, XP ledger,
  challenge director/experience, settings reference and destructible decor
  state for that session;
- slot sizes, versions and checksum over canonical payload without the
  `checksum` field.

Capture is synchronous at the tick boundary and defensive: later live-world
mutations do not alter the document. It is refused with `TICK_NOT_BOUNDARY` if
the fixed-step loop is inside a step, and `SUBSYSTEM_TICK_MISMATCH` if any
subsystem is not at the captured tick. Validation rejects missing/unknown
fields, duplicate identities, dangling references, non-finite numbers, size
overflow and incompatible versions; it never truncates a snapshot.

> Current base status (PBI 340): the checkpoint contract is implemented in
> `src/core/checkpoints.js` over explicit domain adapters and wired in
> `src/main.js` for the composed domains. Capture is synchronous at the fixed
> tick boundary and frozen; validation rejects non-boundary captures, mixed
> subsystem ticks, missing/unknown slots, non-finite values and size overflow.
> The live browser composition captures real progression/settings/economy/
> mission/mode/fleet/taxi read-model snapshots and restores the validated
> progression/economy/mission/settings domains (world hero pose and tick/epoch
> alignment; launch paused/AUTO). Full physical resume of live modes, fleet
> actors, taxi rides/autopilots/controllers, raw telemetry samples and derived
> profile history remains a documented **Partial** limitation: those domains
> are captured for identity/coherence and inspected on restore, while a fresh
> world starts at the restored tick with all vehicles `AUTO`; recreation of
> every actor/route/ride from the snapshot is planned.

### 5.2 Loading and launch

- `loadLatest` checks the envelope checksum, envelope↔snapshot consistency
  (tick, profile, epochs) and engine/physics/map/schema versions. A version
  mismatch returns `INCOMPATIBLE` with detail; the old world is not resumed
  silently, but its data can still be exported.
- If the newest generation is invalid, older generations are tried with exact
  reasons (`CHECKSUM_MISMATCH`, `TICK_MISMATCH`, `PROFILE_MISMATCH`,
  `LEARNING_EPOCH_MISMATCH`, `INCOMPATIBLE_VERSION`). If none is valid the
  result is `BLOCKED`/`CHECKPOINT_INVALID`, never an optimistic resume.
  Checkpoint age is reported in ticks, not inferred from wall time.
- Launch is always `PAUSED_AUTO`: paused, `AUTO`, input released, zero
  `MANUAL` vehicles. Previously open segments become `INCOMPLETE` with reason
  `RELOAD`; their IDs are reported.
- Pending learning jobs are `RELAUNCH` only when `profileId` and
  `learningEpoch` match the active profile/epoch. Otherwise they are
  `INVALIDATED` with `PROFILE_MISMATCH`, `LEARNING_EPOCH_MISMATCH` or both.
  Finished observations resume idempotently by `segmentId:observationId`;
  already accepted results are kept and never settled again
  (`rewardsReapplied: 0`).
- Ledgers are read with the world and verified by digest; an unreadable ledger
  blocks resume (`LEDGER_UNREADABLE`). Restore performs no writes. Daily set is
  reconciled to the real current date before play resumes; old sets expire,
  current sets persist, no offline XP/income is credited.
- A checkpoint from another session or with a bad checksum is refused
  (`FOREIGN_CHECKPOINT` / `CHECKPOINT_INVALID`), never accepted by name.
- **Implemented (PBI 340, `src/core/checkpoints.js` + `src/main.js`):**
  `loadLatest()` and `restoreLatest()` verify the envelope checksum, slot
  digests/sizes, session/player/profile/epoch consistency, versions, schema
  and optional real domain validators, try older generations with exact skip
  reasons (`CHECKSUM_MISMATCH`, `TICK_MISMATCH`, `PROFILE_MISMATCH`,
  `LEARNING_EPOCH_MISMATCH`, `INCOMPATIBLE_VERSION`, `CHECKPOINT_INVALID`),
  block with `CHECKPOINT_INVALID` when none is valid and mutate no target on
  refusal. Restore applies adapters in documented progression → economy →
  world order, returns `recoveredSegments` (`INCOMPLETE`/`RELOAD` with IDs and
  close ticks; real `segments` ledger snapshots restore with no open segment),
  classifies jobs (`RELAUNCH` only for matching `profileId`+`learningEpoch`,
  otherwise `INVALIDATED` with both mismatch reasons; descriptors without a
  relaunch payload are refused honestly), returns `PAUSED_AUTO` launch
  metadata with `rewardsReapplied: 0` and `offlineTicksCredited: 0`, and never
  calls reward settlement or offline catch-up. `src/main.js` boots with the
  restored generation tick/learning epoch on fresh aligned live domains,
  pauses/clears input, reconciles the daily calendar to the real current date
  without credit and exposes `sim.checkpoints`/`sim.persistence` under
  `/?test`. Cross-day daily snapshots reconcile by skipping a regressed old
  set; full profile version-history reconstruction remains partial.

### 5.3 Autosave pipeline

- **Interval:** 1,800 ticks = 15 s at 120 Hz, anchored to multiples
  (1,800, 3,600, …). A session starting at tick 0 never saves at tick 0. A
  non-due tick costs one comparison and zero clock reads, captures or storage
  writes. At most one synchronous snapshot is paid per interval.
- **Bounded concurrency:** at most one generation preparing and one
  committing. Overlapping due ticks are kept in a single newest-pending slot,
  not a queue. The state machine is `IDLE → PREPARING → COMMITTING → IDLE`
  (terminal `DISPOSED`); stages measured separately are capture, encode,
  copy, transfer and commit. Encode/copy/transfer/commit run outside the tick;
  the commit transaction is short and does not wait for worker messages.
- **Protected facts:** commercial events, reward settlements, learning
  invalidations and opportunity ticks live in a separate bounded registry,
  attached to the next generation with tick ≤ generation tick and released only
  after durable storage. A failed commit retains them. Overflow is
  `PROTECTED_OVERFLOW`, which suspends the pipeline; `resume()` is an explicit
  caller action after export/cleanup — facts are never silently dropped.
- **Cycle order:** in one generation, write progress/campaign/settings rows
  first (single transaction over `progress` + `settings`), then the checkpoint
  row/generation (protected facts before checkpoint). A failed progress write
  intentionally stops checkpoint publication so newer world state cannot sit on
  older rewards. If progress succeeds and checkpoint fails, the next cycle
  writes the checkpoint without losing progress.
- **Close:** `close()` freezes periodic windows, waits for any in-flight
  commit (never opens a second writer), writes progress, then requests and
  awaits the final checkpoint at the closing tick. Result: `SAVED`, `PARTIAL`,
  `FAILED`, `NOTHING_TO_SAVE` or `ALREADY_CLOSED`, with per-part states
  (`COMMITTED`, `ALREADY_DURABLE`, `REJECTED`, `SKIPPED`, `NOT_REQUESTED`),
  durable tick, `unsavedTicks`, code/message/retryable. A failed close remains
  in RAM with UI `ERROR`; `retryClose()` retries progress and missing
  checkpoint. Browser shutdown is not guaranteed; the last confirmed commit is
  the recovery base.
- **Status for UI:** simulated-time fields `tick`, `lastSavedTick`,
  `unsavedTicks`, `commitAgeTicks`, `nextDueTick`; save-time fields
  `lastAttemptAt`, `lastSuccessAt`, `lastErrorAt` and costs. View phases:
  `IDLE`, `PENDING`, `SUCCESS`, `ERROR`, `CLOSING`, `CLOSED`; labels
  `NOT_SAVED_YET`, `SAVING`, `SAVED`, `SAVE_FAILED`. `claimsCompletedSave` is
  true only after a confirmed durable commit with zero unsaved ticks.
- **Implemented (PBI 340, `src/core/checkpoints.js` + `src/main.js`):**
  `createTickAutosave()` performs one cheap due check (multiples of 1,800
  ticks; tick 0 skipped with zero wall-clock reads, captures or writes), runs
  the synchronous capture inside the `src/main.js` fixed-step loop and starts
  commit asynchronously off the tick. At most one generation commits and one
  newest staged generation is kept (no queue); a staged replacement supersedes
  older pending work, a failed commit leaves the older durable rows and
  retained protected facts intact (staged work discarded), progress rows and
  the checkpoint row commit in order with part statuses, `close()` waits for
  the in-flight commit and reports `SAVED`/`PARTIAL`/`FAILED`/
  `NOTHING_TO_SAVE`/`ALREADY_CLOSED` with per-part states, and `retryClose()`
  retries missing parts. Wall-clock fields come from an injected host clock;
  the deterministic module has no clock/timer/DOM/random dependency. The live
  browser composition verifies capture at tick 1800, durable IndexedDB
  generation 1 and reload restore; `pagehide` best-effort close remains a
  planned UI hook (the last confirmed commit is the recovery base).

### 5.4 Planning budgets (calibration target proposals)

| Budget | Target |
| --- | --- |
| Full record / checkpoint generation | 1 MiB (`maxRecordBytes`) |
| Record body (including protected-facts registry) | 256 KiB (`maxBodyBytes`) |
| Pending worker/transfer payload | 16 MiB (`pendingWorkerPayloadBytes`) |
| Optional replay storage window | 128 MiB (`optionalReplayStorageBytes`) |

Capture cost is bounded by one snapshot per interval; encode and commit do not
run in the tick. Slow storage never blocks tick progress; it increases
`unsavedTicks`/`commitAgeTicks` and coalesces newer state.

## 6. Progress rows and retention

### 6.1 Progress/campaign/settings rows

- Three save categories are isolated so a reset touches one: `PROGRESS`,
  `CAMPAIGN`, `SETTINGS`. Reset functions never touch `profiles` or
  `profileActivations`.
- `progress` row `tracker:<sessionId>` stores the exact real mission tracker
  snapshot (instances, objectives, verdicts, definition version, failure
  reason, event/reward registries, counters). Before write, the snapshot is
  passed through the real tracker restore; a state the tracker rejects becomes
  `TRACKER_SNAPSHOT_INVALID` and is not written. Row lifecycle state is
  derived from the snapshot, not accepted from the caller.
- `progress` row `campaign:<sessionId>` stores the ordered campaign ledger
  journal (`SETTLE` with real completion facts/paid verdict, `RESET` with
  mission/tick). On write the journal is replayed in a fresh rewards ledger
  and compared by canonical digest with live progress/rewards/unlocks/stats;
  mismatch is `LEDGER_REPLAY_MISMATCH` or `CATALOG_MISMATCH`. The journal is
  capped at 256 operations. It carries the catalog digest so another
  definition version is rejected rather than mixed.
- Settings row (`settings` store key `playerId`) is the runtime settings
  contract including `ControlPreferences` and its monotonic version. Missing
  rows load documented defaults with `settingsSource: DEFAULTS`; no preference
  is invented. Reset writes documented defaults and moves preference version
  only when values actually change. **Implemented (PBI 345,
  `src/core/settings.js`):** rows are `{ playerId, body: { settingsVersion: 1,
  controlPreferences } }` with `schemaVersion = 1`, monotonic `version`, the
  four remappable mode action bindings and preferences (`cameraMode`, `units`,
  `quality`, `weather`, `muted`); base keys (`M`, `L`, `G`, driving/menu keys
  and `O`) stay reserved, duplicates are refused, and no-op/refused mutations
  neither bump the version nor write. Invalid rows fail closed to defaults with
  `DEFAULTS_INVALID`; missing IndexedDB or Web Locks writer role keeps changes
  in memory and reports `applied not saved` instead of claiming a durable
  write. Settings writes touch only the `settings` store and never
  profile/progress rows.
- Daily, XP, challenges, economy/company and world state are persisted as
  coherent checkpoint slots/rows owned by their domains and validated by their
  real parsers. A row exceeding the body budget is refused (`BODY_TOO_LARGE`),
  never truncated. **Implemented (PBI 340):** the checkpoint default
  progression builder writes the settings row plus `progress` rows
  `tracker:<sessionId>`, `campaign:<sessionId>`, `xp:<sessionId>`,
  `daily:<sessionId>` and `challenges:<sessionId>` in one transaction before
  the checkpoint row; every row carries the same generation/tick identity and
  is validated against repository limits. Restoring uses the checkpoint slots
  and real domain validators; campaign-journal replay-digest comparison
  against live progression rows and cross-domain row reconciliation remain
  planned (`Partial`).

### 6.2 Retention, quotas and deletion

- Two separate domains with separate byte quotas:
  - `INTERVENTION_TELEMETRY`: closed control segments and compacted telemetry
    chunks. Proposed quotas: 32 MiB RAM and 16 MiB durable ingress; the
    durable telemetry DB quota must be published explicitly, never treated as
    unlimited.
  - `WORLD_RECORDER`: sealed replay chunks and anchored checkpoints. Proposed
    quotas: 32 MiB RAM (33,554,432 B) and 128 MiB durable optional replay
    storage (134,217,728 B).
- Quotas are bytes, never durations. Missing/null/infinite/non-integer quota
  is `QUOTA_MISSING`, not “unlimited”.
- Retention works on a validated inventory of artifacts with domain, kind,
  sequence, RAM/DB bytes, clip identity, protection and status. A segment in
  the recorder domain or unknown type is rejected.
- **Export before delete:** cleanup requires an export document
  (`self-driving-academy-retention-export`, format version 1) of the exact
  domain with totals and SHA-256 over canonical JSON. `planCleanup` refuses
  without the export digest (`EXPORT_REQUIRED`); `applyCleanup` recomputes and
  refuses if inventory changed (`EXPORT_MISMATCH`).
- Criteria: `OLDEST_FIRST` (ascending sequence, tie by artifact ID UTF-16
  order), `LARGEST_FIRST` (declared bytes descending), `WHOLE_DOMAIN`.
  Optional target bytes and `maxEvictions`. Plan/result expose before/after,
  evicted and retained. Plans are deterministic; applying an unknown, modified
  or twice-applied plan is refused (`PLAN_UNKNOWN`, `PLAN_STALE`).
- **Protected rows** (`PROFILE`, `PROGRESS`, `ACTIVE_CHECKPOINT`,
  `DEDUP_LEDGER`) consume quota but are never eviction candidates. If only
  protected rows exceed quota, state is `PROTECTED_OVERFLOW`; cleanup evicts
  nothing and returns `NOTHING_TO_EVICT`.
- **Partial clip:** if eviction touches only part of a sealed clip, retained
  rows are re-declared `PARTIAL` with reason `RETENTION_EVICTED` and exact
  `missingSequences` in result, inventory and next export.
- Closed codes: `QUOTA_MISSING`, `INVENTORY_INVALID`, `DOMAIN_UNKNOWN`,
  `CRITERION_UNKNOWN`, `REQUEST_INVALID`, `EXPORT_REQUIRED`,
  `EXPORT_MISMATCH`, `PLAN_UNKNOWN`, `PLAN_STALE`, `PROTECTED_EVICTION`,
  `NOTHING_TO_EVICT`.
- Raw telemetry retention target: recent 30 minutes of manual-driving
  telemetry, pinned segments retained, aggregate evidence kept separately.
  Retention may delete old replay chunks but never the active checkpoint,
  commercial ledger, XP dedup evidence or current profile/progress. On quota
  pressure the game offers export and deletion of old replays; it never
  auto-deletes current profile/progress.
- **Implemented (PBI 341, `src/core/retention.js` + `tests/retention.test.mjs`):**
  pure deterministic contract, not wired into `src/main.js`, repository
  transactions, timers/schedules or UI yet.
  - Versioned contract `RETENTION_VERSION = '341-retention-v1'`, schema version
    1, export format `self-driving-academy-retention-export` format version 1,
    plan format `self-driving-academy-retention-plan` format version 1 and
    `RETENTION_QUOTA_TABLE_VERSION = '341-retention-quotas-v1'`. The published
    byte quota table (`RETENTION_QUOTA_TABLE`, units `bytes`) proposes
    `INTERVENTION_TELEMETRY` `ramBytes: 32 MiB` / `durableBytes: 16 MiB` and
    `WORLD_RECORDER` `ramBytes: 32 MiB` / `durableBytes: 128 MiB`; `dbBytes` is
    accepted as an input alias for `durableBytes`. Quotas are bytes only:
    missing, null, infinite, NaN, negative, fractional, non-numeric or
    duration-named quota fields are `QUOTA_MISSING`, never unlimited (zero is
    an explicit byte quota). Omitted `request.quotas` uses the published table;
    an explicitly supplied invalid table/entry is refused.
  - Closed domains: `INTERVENTION_TELEMETRY` (kinds `SEGMENT`,
    `TELEMETRY_CHUNK`) and `WORLD_RECORDER` (kinds `REPLAY_CHUNK`,
    `ANCHORED_CHECKPOINT`). Protected kinds `PROFILE`, `PROGRESS`,
    `ACTIVE_CHECKPOINT`, `DEDUP_LEDGER`, `COMMERCIAL_LEDGER`,
    `AGGREGATE_EVIDENCE` are valid in either domain and must carry their
    matching protection token; evictable kinds carry `NONE` or `PINNED`.
    Inventory rows require `artifactId`, `domain`, `kind`, `sequence`,
    `ramBytes`, `dbBytes`, `clipId` (null or bounded ID), `protection`,
    `status` (`COMPLETE`/`SEALED`/`PARTIAL`/`ACTIVE`/`PROTECTED`) and optional
    `statusReason`/`missingSequences`; normalization is explicit (missing
    optional fields become `null`/`[]`) and sorted by `(domain, sequence,
    artifactId)`. Invalid rows/types/duplicates/clip inconsistencies are
    `INVENTORY_INVALID` with closed `reason` tokens from `RETENTION_REASONS`
    (e.g. `UNKNOWN_KIND`, `KIND_NOT_ALLOWED_IN_DOMAIN`,
    `PROTECTION_MISMATCH`, `DUPLICATE_CLIP_SEQUENCE`,
    `INCONSISTENT_PARTIAL_CLIP`, `MISSING_SEQUENCE_RETAINED`); unknown domains
    are `DOMAIN_UNKNOWN`. Bounds: `RETENTION_LIMITS` (`maxArtifacts` 65,536,
    ID 256 code units, `maxMissingSequences` 65,536) with byte-sum overflow
    refusal.
  - `createRetentionExport(inventory, domain)` returns the exact-domain
    document `{ format, formatVersion, schemaVersion, version, domain,
    artifacts, totals, checksum }` with deterministic artifacts/totals and
    `checksum` = SHA-256 over canonical JSON without `checksum` (reusing
    `canonicalCheckpointJSON`/`checkpointDigest` from `src/core/checkpoints.js`).
    `verifyRetentionExport(document)` validates shape/format/version/checksum/
    exact-domain inventory/order/totals; every verification failure is
    `EXPORT_MISMATCH` with a closed reason. `planCleanup(inventory, request)`
    requires `exportDigest` (`EXPORT_REQUIRED` when absent; malformed digest is
    `REQUEST_INVALID`) and verifies it against the current export
    (`EXPORT_MISMATCH`); `applyCleanup(inventory, plan)` recomputes the current
    export and refuses changed inventory (`EXPORT_MISMATCH`), unknown/modified
    plans (`PLAN_UNKNOWN`, including plan-digest mismatch or recomputed-plan
    mismatch) and twice-applied plans (`PLAN_STALE`, `ALREADY_APPLIED`).
    Export documents also embed `version`, `schemaVersion` and deterministic
    domain totals; verification rejects unsupported/newer versions before
    checksum interpretation.
  - Criteria: `OLDEST_FIRST` (ascending `sequence`, ties by `artifactId` UTF-16
    code-unit order), `LARGEST_FIRST` (declared `ramBytes + dbBytes` descending,
    ties by sequence then ID), `WHOLE_DOMAIN` (all evictable rows in oldest
    order, optional `maxEvictions` cap; `targetBytes` with `WHOLE_DOMAIN` is
    `REQUEST_INVALID`). Optional `targetBytes` caps retained combined RAM+DB
    bytes; `maxEvictions` caps evicted artifact count (an unreached after-state
    is reported honestly as `OVER_QUOTA`). Unknown criteria are
    `CRITERION_UNKNOWN`; invalid request shapes/types/fields are
    `REQUEST_INVALID`. Plans/results expose `before`/`after` totals/state,
    `evicted` artifacts in selection order, `evictedArtifactIds`/`evictedBytes`,
    `retained`, `partialClips` and the frozen plan document with
    `planDigest`; `applyCleanup` returns `updatedInventory`, `nextExport` and
    `nextExportDigest`.
  - Protected/non-evictable rows (protected kinds and `PINNED` rows) are never
    eviction candidates under any criterion; direct explicit eviction via
    `evictArtifacts(inventory, { domain, artifactIds, exportDigest })` refuses
    them with `PROTECTED_EVICTION` and changes nothing. If non-evictable rows
    alone exceed a quota (or target), cleanup returns `NOTHING_TO_EVICT` with
    explicit state `PROTECTED_OVERFLOW` and evicts nothing. States are
    `WITHIN_QUOTA`, `OVER_QUOTA` and `PROTECTED_OVERFLOW`; the closed refusal
    code vocabulary stays `QUOTA_MISSING`, `INVENTORY_INVALID`, `DOMAIN_UNKNOWN`,
    `CRITERION_UNKNOWN`, `REQUEST_INVALID`, `EXPORT_REQUIRED`,
    `EXPORT_MISMATCH`, `PLAN_UNKNOWN`, `PLAN_STALE`, `PROTECTED_EVICTION`,
    `NOTHING_TO_EVICT` (detailed deterministic reasons live in
    `RETENTION_REASONS`; `PROTECTED_OVERFLOW` is a state, not a refusal code).
  - Partial clips: artifacts sharing `(domain, clipId)` are clip rows keyed by
    unique `sequence`. If eviction removes only part of a clip, all retained
    rows are re-declared `status: 'PARTIAL'`, `statusReason: 'RETENTION_EVICTED'`
    with sorted unique `missingSequences` (previous missing sequences union
    evicted sequences) in plan/result, `updatedInventory` and `nextExport`;
    full-clip eviction leaves no partial rows; pinned retained rows survive and
    are declared `PARTIAL`; validation rejects inconsistent partial clips or
    missing sequences that are still retained.
  - `createRetentionSnapshot(inventory, { quotas? })` returns the versioned
    frozen read model (`format: 'self-driving-academy-retention-snapshot'`,
    format/schema version 1, quota table version, per-domain totals/quota
    state, combined totals and structural stats such as over-quota/protected-
    overflow domains). All returned plans/exports/results are frozen and inputs
    are never mutated; no clock, timer, DOM, renderer, randomness, repository
    or store is used or created.

## 7. Complete savefile `.sdasave`

> **Implemented (PBI 342, `src/core/savefile.js`):** the concrete format uses
> the envelope `{ format: 'self-driving-academy-save', formatVersion: 1,
> integrityVersion: 1, schemaVersion: 1, createdAt, payload, checksum }`
> where `checksum` is `{ algorithm: 'SHA-256', canonicalization:
> 'SDA-CJSON-1', value }` (the SHA-256 over canonical JSON of the envelope
> without the top-level `checksum` field; construction and reading share the
> same functions). `payload.versions` carries `engine`/`physics`/`map`/`schema`
> (`schema = '342-save-payload-v1'`); `sessions.ACADEMY`/`CHAOS` hold a
> validated session archive (`{ archiveVersion: 1, sessionId, sessionKind,
> playerId, profileId, activeVersionId, generation, tick, worldEpoch,
> learningEpoch, economyEpoch, versions, checkpoint, rows, digests }`) with
> the full checkpoint record (`checkpoint.snapshot.slots` = real domain
> snapshots), deterministic repository rows (`profiles`,
> `profileActivations`, `segments`, `scenarios`, `progress`, `settings`) and
> archive digests (`slots`, `rows`, `xp`, `daily`, `settlements`, `economy`);
> `decor.ACADEMY`/`CHAOS` are `null` or
> `{ version: 1, sessionId, worldEpoch, state, checksum }`; `optional.replays`
> is an array of `{ replayId, encoding: 'base64', decodedBytes, data }`;
> `sizes` is `{ slots, payloadBytes, totalBytes, capBytes }` where every slot
> key is in `SAVEFILE_SLOT_KEYS`, `payloadBytes` covers the payload without
> `sizes`, `totalBytes` covers the complete canonical envelope and `capBytes`
> equals the published 12,285,272-byte cap. `captureCoherentCheckpoint` /
> `buildSessionArchive` / `deriveSessionRows` / `buildSavefile` /
> `readSavefile` / `previewSavefile` / `exportSavefile` / `importSavefile` /
> `wrapLegacySessionArchive` implement the contract; `SAVEFILE_LIMITS` /
> `SAVEFILE_BUDGET_TABLE` publish depth 48, replay count 4, 4 MiB decoded
> total and the repository record/body limits. `importSavefile` requires the
> writer role, exact `previewId` and `confirmed: true`, prepares fresh domain
> instances before the transaction, replaces
> `meta`/`profiles`/`profileActivations`/`segments`/`scenarios`/`progress`/
> `settings`/`checkpoints` atomically, re-reads written rows + checkpoint and
> compares archive digests inside that transaction (rollback on mismatch),
> publishes only after commit and reports `xpDelta`, `dailyRewardCount` and
> `economicRevision`; a second identical import yields `xpDelta: 0`, unchanged
> daily reward count and same economic revision. `src/main.js` composes real
> export (host pause, read-only snapshot capture, no live writes), preview
> and confirmed import with fresh progression/daily/challenges/campaign/
> tutorial/economy/settings restores and post-import checkpoint generation/
> autosave resync; same-tick aligned imports hot-publish live domain handles,
> while mismatched-tick or open-segment imports schedule the real boot restore
> reload. **Partial limits (PBI 342):** full live physical rehydration of
> fleet/taxi/controllers, existing UI panel/HUD service references (which keep
> pre-import snapshots until reload) and derived profile-history restoration
> remain pending; PBI 353 composes the live checksummed `decor` checkpoint slot
> and restores the destructible decor snapshot on savefile publish (opening a
> new decor generation via `src/sim/destructible.js`; `sim.decorReset` exposes
> the PBI 352 reset slice), while automatic collision triggers, rendered decor/
> fragments, audio playback and replay/HUD UI remain pending PBI 354. The §8
> profile-transfer document and UI actions are unchanged. Verified by
> `tests/sdasave.test.mjs`, `tests/destructible.test.mjs`,
> `tools/probe-savefile.mjs` and `tools/probe-destructible.mjs`.

### 7.1 Envelope and payload

Envelope fields: `format = "self-driving-academy-save"`, `formatVersion = 1`,
`integrityVersion = 1`, `schemaVersion = 1`, `createdAt`, `payload`,
`checksum`.

| Payload slot | Content |
| --- | --- |
| `versions` | `engine`, `physics`, `map`, `schema` identities for the payload. |
| `sessions.ACADEMY` / `sessions.CHAOS` | Session archive for each kind: checkpoint/envelope, progress/tracker, campaign journal, settings, profile reference, scenarios, daily/XP, economic ledger/reviews/KPI and company/challenge slots as applicable. `null` means absent, not an empty session. |
| `decor.ACADEMY` / `decor.CHAOS` | Destructible decor snapshot bound to `sessionId`/`worldEpoch` with its checksum. |
| `optional.replays` | Up to 4 optional replay files encoded in base64 with declared decoded sizes. Missing replays do not invalidate the save. |
| `sizes` | Canonical byte size per slot, total and cap. |

The two sessions stay separate: the same `sessionId` in both slots is
`DUPLICATE_SESSION`; reported total XP is the sum of balances, never a merge.
Versions are explicit: `formatVersion` describes file layout,
`integrityVersion` describes integrity rules, `schemaVersion` describes the
payload, and `payload.versions.schema` names the payload schema. A newer
format is refused before checksum interpretation; a newer schema is refused
after checksum passes. **Implemented pure validation foundation (PBI 351):**
`src/core/sessions.js` exports `validateSessionSlots`/
`validateSessionSavefileSlots`/`validateDecorSlots`/`buildSessionReport`
covering `null`-absent slots, `DUPLICATE_SESSION`, `SAVEFILE_EMPTY`,
`ACTIVE_SESSION_MISSING`, decor `sessionId`/`worldEpoch` binding
(`DECOR_SESSION_MISMATCH`) and separated per-session XP reports; the
`.sdasave` parser/writer itself remains planned.

Planning budgets (reconciled calibration target proposals, not current
measurements): body/record limits from §4.3; optional replays ≤ 4 and ≤ 4 MiB
decoded total; savefile cap 12,285,272 bytes, under the 16 MiB ingress budget.
The implementation must publish one versioned budget table and measure files
with a representative fixture rather than inherit conflicting legacy sizes.

### 7.2 Canonical JSON and checksum

- Checksum algorithm: SHA-256 over the UTF-8 bytes of canonical form
  `SDA-CJSON-1` of the envelope **without** the top-level `checksum` field. It
  covers metadata, versions, both sessions, both decor slots, replays and the
  size balance; it never includes itself. Construction and reading use the
  same function.
- `SDA-CJSON-1`: only finite JSON values; reject duplicate keys before
  hashing; sort object keys lexicographically by UTF-16 code units at every
  level; preserve array order; no Unicode normalization; `JSON.stringify`
  tokens with no whitespace; `-0` becomes `0`; safe integers only; base64 is
  syntactically validated and decoded length must match declared size; dates
  are ISO-8601 UTC strings; SHA-256 is 64 lowercase hex characters; dangerous
  keys (`__proto__`, `constructor`, `prototype`) are rejected.
- Strict parsing rejects duplicate keys, trailing content, `NaN`/`Infinity`,
  truncated input and invalid literals before any value is used.

### 7.3 Read order and closed rejections

Read order is:
1. byte/depth/size budget;
2. strict JSON parse (duplicate key, trailing content, invalid literal);
3. `format`, `formatVersion`, `integrityVersion`;
4. canonicalization and canonical size budget;
5. checksum (algorithm, canonicalization, value);
6. `schemaVersion` and payload schema;
7. session/decor/replay slots and ownership;
8. size balance.

Checksum passes before schema/migration checks, so a re-stamped invalid schema
is still rejected. A rejected file causes zero writes.

| Case | Closed code |
| --- | --- |
| Edit without updated checksum (including XP) | `CHECKSUM_MISMATCH` |
| Duplicate key | `DUPLICATE_KEY` |
| Truncated file / content after document | `PARSE_ERROR` / `TRAILING_CONTENT` |
| File over cap | `FILE_TOO_LARGE` |
| Missing checksum / unknown algorithm / canonicalization | `MISSING_FIELD` / `UNSUPPORTED_ALGORITHM` / `UNSUPPORTED_CANONICALIZATION` |
| Unknown integrity rules | `UNSUPPORTED_INTEGRITY` |
| Newer file format | `FORMAT_VERSION_TOO_NEW` |
| Newer/unknown schema after checksum passed | `SCHEMA_TOO_NEW` / `UNSUPPORTED_SCHEMA` |
| Invalid/oversized replay | `REPLAY_INVALID` / `REPLAY_TOO_LARGE` |
| Unsafe counter / invalid number | `INVALID_COUNTER` / `INVALID_NUMBER` |
| Decor belongs to another session/epoch | `DECOR_SESSION_MISMATCH` |
| Same session ID in both slots | `DUPLICATE_SESSION` |
| Active session absent / no sessions | `ACTIVE_SESSION_MISSING` / `SAVEFILE_EMPTY` |
| Bare legacy session archive, not savefile | `LEGACY_SAVEFILE` |
| Missing or stale preview confirmation | `PREVIEW_REQUIRED` / `PREVIEW_STALE` |
| Non-writer tab | `WRITER_REQUIRED` |
| User cancel / world cannot be staged | `CANCELLED` / `WORLD_PREPARE_FAILED` |

Additional profile/slot-level rejection codes from §8 apply when a contained
profile fails validation.

### 7.4 Export flow

- Export pauses the session, closes the open segment with an explicit capture
  reason, captures one coherent generation and reads only durable stores plus
  the owner's current decor snapshot. It never invents values or writes.
- Payload never combines the world checkpoint of one generation with rewards or
  economy rows of another. Snapshot and base64 conversion enforce byte caps;
  hashing/encoding obey the bounded pipeline.
- Export/import are a four-step job with fraction 0–1 and cooperative
  `cancel()` between phases and before commit. UI shows “Preparing file”,
  then “File ready for download”; this is distinct from `AUTOSAVE_SAVED`.
  `claimsBrowserWrite` is always false: the browser cannot confirm that a file
  reached disk.
- File save/load actions are available from start/pause menus. A corrupt or
  incompatible file never touches the live session; export remains available
  even if the renderer cannot start.

### 7.5 Preview, staging and atomic import

- `preview` validates the whole file and returns a summary (sessions, tick,
  XP/level, daily, company/KPI, profile, scenarios, decor, replays, checksum,
  sizes) plus current state it would replace. Preview writes nothing.
- Import requires the exact `previewId` of the displayed summary
  (`PREVIEW_REQUIRED`/`PREVIEW_STALE` otherwise). The player confirms
  replacement after seeing that save loading replaces current progress (this is
  a separate choice, not a gameplay XP penalty).
- Before the transaction, a world port prepares a fresh generation/decor
  without touching the live world. Then one transaction over `profiles`,
  `profileActivations`, `checkpoints`, `progress`, `settings`, `scenarios` and
  `meta` (plus domain rows) replaces both sessions' data. In the same
  transaction rows are re-read and compared with the archive digests: XP
  totals, micro-XP balance, daily rewards and settlements.
- Only after commit is the prepared world published. Refusal, cancel or
  staging failure discards it and leaves the DB byte-identical. No
  `settle`, `creditMission`, `creditDaily` or `recordDailyReward` is called on
  import; rewards are replaced, not added. A second import of the same file
  reports `xpDelta: 0`, unchanged daily reward count and same economic revision.
- Launch after replacement: `PAUSED_AUTO`, input released, zero `MANUAL`
  vehicles. Open segments become `INCOMPLETE` (`RELOAD`); jobs relaunch only on
  matching `profileId` + `learningEpoch`, otherwise invalidated; already
  accepted results are not replayed (`rewardsReapplied: 0`); daily set is
  reconciled to real date; no offline income/XP.
- Import/export always requires writer role (`WRITER_REQUIRED` in a second
  tab). A legacy session archive must be explicitly wrapped into a savefile
  slot, preserving its inner document/checksum; it is never guessed as a
  savefile.

## 8. Driving-profile export and import

### 8.1 Export document

Envelope: `format = "self-driving-academy-profile-export"`,
`formatVersion = 1`, `schemaVersion = 1`, `units = "SI"`, `createdAt`,
`engineVersion`, and `checksum` (SHA-256 over canonical `SDA-CJSON-1` of the
whole document without `checksum`). Sections: `profile`, `aggregates`,
`telemetry`, `checksum`.

- `profile`: `profileId`, version source category (`BASE`, `LEARNING` or
  `MANUAL_TUNING`), `activeVersionId`, activation metadata, list of versions
  and reserved-key map. Values inside versions retain provenance including
  `IMPORTED` where applicable. Every version retains `versionId`,
  `parentVersionId`, `depth`, `createdAt`, `engineVersion`, source, version
  checksum, parameters with units and full provenance (origin, source
  segments/interventions, delta changes). Reader recomputes every version
  checksum (`PROFILE_CHECKSUM_MISMATCH`); a history gap is
  `HISTORY_INCOMPLETE`.
- Reserved keys remain `null`: a reserved key with a value (`RESERVED_KEY_SET`),
  missing (`RESERVED_KEY_MISSING`) or usable key placed in the reserved map
  (`RESERVED_KEY_INVALID`) is refused. Unknown parameters are
  `UNKNOWN_PARAMETER`. In V1, reserved keys cannot receive values
  (`RESERVED_KEY_IN_V1`).
- `aggregates`: recomputed counts (versions, base/derived/manual-tuning/learning
  versions, parameters, reserved parameters, source segments/interventions),
  indicator rows (id, unit, state, value, sample size, reason) and per-key
  aggregate evidence (effective count, quality, uncertainty, source segments).
  Reader recalculates counts and refuses mismatch (`AGGREGATE_MISMATCH`).
- `telemetry`: references to segment IDs only by default (`included = false`,
  `rawEventCount = 0`). Raw events are included only when the caller explicitly
  requests them, capped at 512 events (`TELEMETRY_LIMIT_EXCEEDED` above cap).
  The repository export path never exposes raw telemetry; raw evidence is not
  included automatically.
- Reader limits: 1 MiB and depth 24 (`FILE_TOO_LARGE`, `DEPTH_EXCEEDED`);
  strict parse rejects duplicate key, trailing content and invalid literals.
  Active values, reserved keys and all versions are returned only after full
  validation; no partial activation occurs.
- Export/import of a profile never includes or changes campaign progress, XP,
  daily, settings, economy or company.
- **Implemented (PBI 343, `src/core/profile-transfer.js`):** constants
  `PROFILE_TRANSFER_VERSION = '343-profile-transfer-v1'`,
  `PROFILE_EXPORT_FORMAT = 'self-driving-academy-profile-export'`,
  format/schema/units `1`/`1`/`SI`, `PROFILE_TRANSFER_LIMITS` (`maxFileBytes`
  1 MiB, `maxDepth` 24, `maxTelemetryEvents` 512, `maxVersions` 128,
  `maxHistoryDepth` 127, evidence bounds) and the closed
  `PROFILE_TRANSFER_CODES` vocabulary (`CHECKSUM_MISMATCH`, `DUPLICATE_KEY`,
  `PARSE_ERROR`, `TRAILING_CONTENT`, `FILE_TOO_LARGE`, `DEPTH_EXCEEDED`,
  `INVALID_LITERAL`, `MISSING_FIELD`, `UNSUPPORTED_ALGORITHM`,
  `UNSUPPORTED_CANONICALIZATION`, `UNSUPPORTED_INTEGRITY`,
  `FORMAT_VERSION_TOO_NEW`, `SCHEMA_TOO_NEW`, `CATALOG_TOO_NEW`,
  `CATALOG_UNSUPPORTED`, `INVALID_PROFILE`, `UNKNOWN_KEY`,
  `UNKNOWN_PARAMETER`, `UNIT_MISMATCH`, `VALUE_OUT_OF_RANGE`,
  `ENGINE_INCOMPATIBLE`, `IMPORT_PROFILE_MISMATCH`, `IMPORT_PLAYER_MISMATCH`,
  `HISTORY_TOO_DEEP`, `IMPORT_TARGET_NOT_FOUND`, `IMPORT_TARGET_MISMATCH`,
  `IMPORT_STORE_REJECTED`, `IMPORT_WRITE_FAILED`, `IMPORT_STALE_ACTIVATION`,
  `IMPORT_BARRIER_REJECTED`, `IMPORT_ACTIVATION_MISSING`,
  `IMPORT_ACTIVATION_STALE_TICK`, `PROFILE_CHECKSUM_MISMATCH`,
  `HISTORY_INCOMPLETE`, `RESERVED_KEY_SET`, `RESERVED_KEY_MISSING`,
  `RESERVED_KEY_INVALID`, `RESERVED_KEY_IN_V1`, `AGGREGATE_MISMATCH`,
  `TELEMETRY_LIMIT_EXCEEDED`, `TICK_NOT_REACHED`, `ALREADY_ACTIVE`,
  `LATE_RESULT`, `STALE_GENERATION`, `MIGRATION_NOT_REPRESENTABLE`).
  `buildProfileExportDocument`/`createProfileTransfer().exportProfile` build
  canonical SHA-256-sealed documents (reusing checkpoint canonical JSON/digest)
  with the profile section (`profileId`, `sourceCategory`, `activeVersionId`,
  activation metadata, optional `playerId`, full real version records including
  `versionId`/`parentVersionId`/`depth`/`createdAt`/`engineVersion`/
  `sourceCategory`/version checksum/parameters + per-key units/provenance/
  evidence and delta changes, and the complete 56-key `reservedKeys` null map).
  `aggregates.counts` are recomputed and compared on read
  (`versions`, `baseVersions`, `derivedVersions`, `manualTuningVersions`,
  `learningVersions`, `parameters` = total parameter values across versions,
  `reservedParameters`, distinct `sourceSegments`, distinct
  `sourceInterventions`); `aggregates.evidence` has one row per V1 key
  (`key`, `unit`, `versionId` of the active version, `state`, `effectiveCount`,
  `quality`, `uncertainty`, `sourceSegments`, `reason`) sourced from real
  aggregate-evidence summaries (zero/no-evidence rows when absent);
  `aggregates.indicators` has one row per V1 key (`id` = key, `unit`, `state`,
  `value` = active version parameter value, `sampleSize` = effective count,
  `reason`) recomputed on read. `telemetry` is
  `{ included: false, rawEventCount: 0, segmentIds, events: [] }` by default;
  raw events are included only by `buildProfileExportDocument` when
  `includeRawTelemetry === true` with `rawTelemetryEvents` (over 512 refused
  with `TELEMETRY_LIMIT_EXCEEDED`, never truncated), and the repository/store
  `exportProfile` path rejects raw-telemetry requests with
  `INVALID_PROFILE`/`RAW_TELEMETRY_NOT_ALLOWED`. Aggregated evidence containing
  raw telemetry or exceeding evidence segment limits is refused with closed
  codes. `readProfileExport` enforces UTF-8 1 MiB, a strict JSON parser (custom
  recursive descent: duplicate keys `DUPLICATE_KEY`, trailing content
  `TRAILING_CONTENT`, invalid literals `INVALID_LITERAL`, malformed/truncated
  `PARSE_ERROR`, depth 24 `DEPTH_EXCEEDED`), format/schema-newer refusals before
  checksum interpretation, optional `integrityVersion`/`checksumAlgorithm`/
  `canonicalization` checks, document SHA-256, then version checksums, catalog
  schema/catalog/units/ranges/unknown/reserved-key rules, complete ordered
  history, aggregates, telemetry and identity checks. Refusals carry closed
  code/reason/message/path and expose no versions/active values/reserved keys.
- **Implemented import and explicit activation (PBI 343, same module):**
  `createProfileTransfer({ store, engineVersion, barrier?, repository?,
  aggregateEvidenceReader? }).importProfile(textOrDocument, options)` validates
  fully before any write, performs identity checks (`expectedProfileId`,
  `engineVersion`, optional `playerId`), and writes all reconstructed versions
  through one `store.importProfileVersions` (`profiles` transaction) so
  `REFERENCE_MISSING`/`INVALID_RECORD`/`IMMUTABLE_RECORD` rejections and
  before-commit failures roll back (`IMPORT_STORE_REJECTED` vs
  `IMPORT_WRITE_FAILED`); it never activates (`activated: false`,
  `activation: null`, `documentActiveVersionId` informational only), is
  idempotent on repeat (no duplicate rows), and never accesses progress/
  settings/economy/company stores. `activateImportedProfile` is separate and
  explicit: it requires the stored version to match profile/engine, refuses
  missing/mismatched/stale targets (`IMPORT_TARGET_NOT_FOUND`,
  `IMPORT_TARGET_MISMATCH`, `IMPORT_ACTIVATION_STALE_TICK`,
  `IMPORT_STALE_ACTIVATION`), returns `ALREADY_ACTIVE` without a second barrier
  when the durable activation and barrier already target the version, opens
  `barrier.restore` for the next tick boundary returning `PENDING` with
  `TICK_NOT_REACHED` and zero writes, maps barrier rejection/rollback to
  `IMPORT_BARRIER_REJECTED` with zero durable writes, and only after a
  committed barrier (segment closed `PROFILE_CHANGE`, old learning jobs
  cancelled, one common fleet activation published for the next tick) writes
  `sequence+1`, active version, resulting `learningEpoch` and tick atomically
  through `store.activateVersion` (failure is `IMPORT_WRITE_FAILED` with no
  durable pointer/epoch write). Physical snapshot continuity is verified by the
  barrier and fleet activation patches only tick/profile version (no teleport);
  old-epoch late results are refused by the real barrier/worker contracts
  (`STALE_GENERATION`/`LATE_RESULT`). **Limitations (PBI 344 update):** the
  module remains pure over injected ports; it is now wired through
  `src/ui/persistence-panel.js` and `src/main.js` over real durable
  `createProfilePersistence` rows and a real PBI 296 barrier host with the live
  fleet activation/segment/physical/jobs ports. Exact activation persists via
  the profile/activation transaction and is verified in the browser probe;
  the live learning-panel in-memory barrier/epoch stays separate until reload,
  foreign profile ids require a host-pinned barrier, and raw telemetry remains
  a pure-builder opt-in only (never exposed by the repository/UI path).

### 8.2 Validated import and explicit activation

- Import order: size/format/schema version checks; strict parse; full document
  validation (units, ranges, unknown/reserved keys, every version checksum,
  document checksum, provenance, complete history, depth); identity checks
  (`profileId`, `engineVersion`, optional `playerId`); history budget. Any
  refusal is a closed code with message/path and leaves profile, versions and
  activation byte-identical.
- Version newer than build: `FORMAT_VERSION_TOO_NEW` or `SCHEMA_TOO_NEW` before
  checksum interpretation; `ENGINE_INCOMPATIBLE` for engine mismatch. A
  version cannot be guessed from a newer schema.
- Import writes all reconstructed versions in one `profiles` transaction:
  every row belongs to the imported profile (`REFERENCE_MISSING`), version IDs
  are unique (`INVALID_RECORD`), stored rows are immutable
  (`IMMUTABLE_RECORD`), and every parent is stored earlier or already present.
  A failure rolls back (`IMPORT_WRITE_FAILED`). Import **never activates**:
  `activated: false`, `activation: null`, even if the document names an active
  version.
- Activation is a separate explicit step: the version must already exist in
  the store and match profile/engine/tick. It opens the `learningEpoch` barrier
  at the next tick boundary, closes the current segment with `PROFILE_CHANGE`,
  invalidates old-epoch learning jobs and publishes one common activation for
  all taxis/civilians. Only after the barrier resolves does it persist the
  activation pointer and resulting `learningEpoch` together through the atomic
  profile/activation transaction, so reload cannot reuse an old epoch or
  reapply accepted segments. `TICK_NOT_REACHED` is `PENDING` with no
  activation write; barrier refusal writes nothing; `ALREADY_ACTIVE` creates
  no second barrier. Old-epoch late results are refused
  (`LATE_RESULT`/`STALE_GENERATION`).
- Import never reads or writes `progress`, `settings` or economy rows.
- Profile-transfer codes include: `CHECKSUM_MISMATCH`, `DUPLICATE_KEY`,
  `PARSE_ERROR`, `TRAILING_CONTENT`, `FILE_TOO_LARGE`, `DEPTH_EXCEEDED`,
  `INVALID_LITERAL`, `MISSING_FIELD`, `UNSUPPORTED_ALGORITHM`,
  `UNSUPPORTED_CANONICALIZATION`, `UNSUPPORTED_INTEGRITY`,
  `FORMAT_VERSION_TOO_NEW`, `SCHEMA_TOO_NEW`, `CATALOG_TOO_NEW`,
  `CATALOG_UNSUPPORTED`, `INVALID_PROFILE`, `UNKNOWN_KEY`,
  `UNKNOWN_PARAMETER`, `UNIT_MISMATCH`, `VALUE_OUT_OF_RANGE`,
  `ENGINE_INCOMPATIBLE`, `IMPORT_PROFILE_MISMATCH`, `IMPORT_PLAYER_MISMATCH`,
  `HISTORY_TOO_DEEP`, `IMPORT_TARGET_NOT_FOUND`, `IMPORT_TARGET_MISMATCH`,
  `IMPORT_STORE_REJECTED`, `IMPORT_WRITE_FAILED`, `IMPORT_STALE_ACTIVATION`,
  `IMPORT_BARRIER_REJECTED`, `IMPORT_ACTIVATION_MISSING`,
  `IMPORT_ACTIVATION_STALE_TICK`, `PROFILE_CHECKSUM_MISMATCH`,
  `HISTORY_INCOMPLETE`, `RESERVED_KEY_SET`, `RESERVED_KEY_MISSING`,
  `RESERVED_KEY_INVALID`, `RESERVED_KEY_IN_V1`, `AGGREGATE_MISMATCH`,
  `TELEMETRY_LIMIT_EXCEEDED`.

### 8.3 V1→V2 profile document migration

- Separate version axes remain explicit: profile `schemaVersion`, catalog
  version (e.g. a versioned catalog identifier), and engine version. V2 uses
  `schemaVersion = 2` plus `catalogVersion`.
- Explicit V1→V2 migration preserves every V1 value, unit, provenance and
  historical evidence. Missing keys receive the catalog default marked
  `DEFAULT`/`CATALOG_DEFAULT` with no fabricated evidence/confidence/
  uncertainty. Reserved V2 keys may remain `null` with `RESERVED_UNSET`.
- The migrated document keeps `migratedFrom` containing the full V1 document
  and original checksum; `rollbackProfileV2ToV1` restores it exactly. A
  post-migration V2 edit that cannot be represented in V1 is refused with
  `MIGRATION_NOT_REPRESENTABLE`.
- UI labels support state (`SUPPORTED`, `DEFAULT_ONLY`, `RESERVED`) and origin
  (`PLAYER_SET`, `INHERITED_V1`, `DEFAULT`, `UNSET`). V2 parser rejects newer
  or unsupported schema/catalog before interpreting values. The V2 read model
  does not replace immutable stored V1 profile rows.
- **Implemented full V2 catalog and migration (PBI 355,
  `src/sim/parameters-v2.js` + `src/core/profile-transfer.js`):**
  `V2_PARAMETER_CATALOG` publishes `schemaVersion = 2`, `catalogVersion = 2`
  and the complete 80-key catalog (unchanged 24 V1 M definitions plus all 56
  documented R definitions with category, unit, range, default and
  description); R keys stay `RESERVED`, `implemented: false`,
  `estimable: false`, `learnable: false`, `evidence: null` with no estimator,
  policy, physics or evidence consumer and defaults are documented proposal
  values only. `migrateProfileDocumentV1ToV2Catalog(document, options)` (also
  reachable by `migrateProfileDocumentV1ToV2(document, { catalogVersion: 2 })`)
  validates the V1 document first (unknown keys `UNKNOWN_PARAMETER`, wrong
  units `UNIT_MISMATCH`, checksum/schema/catalog refusals) and preserves every
  V1 value, unit, provenance, evidence entry, delta, source list, version ID,
  depth and history while setting schema/catalog version 2 on a new document.
  Default strategy `CATALOG_DEFAULTS` fills all missing V2 keys with documented
  catalog defaults marked `origin: DEFAULT`/`reason: CATALOG_DEFAULT` with
  `defaulted: true`, `evidence: null` and no confidence/uncertainty/samples;
  `RESERVED_UNSET` leaves R keys out of parameters with null `reservedKeys` +
  `RESERVED_UNSET` state and `RESERVED`/`UNSET` key labels (an optional
  `v2CatalogDefaults` map may open listed R keys only when its unit/value match
  the documented catalog default exactly; unknown keys/wrong units/invented
  values are refused closed). `migratedFrom` keeps the full original V1
  document, original checksum, source version checksums and resolved strategy;
  `keyStates` uses `SUPPORTED`/`INHERITED_V1`, `DEFAULT_ONLY`/`DEFAULT` and
  `RESERVED`/`UNSET`, aggregates are recomputed, and stored V1 rows are never
  rewritten. `rollbackProfileV2ToV1(document)` verifies format, integrity/
  algorithm/canonicalization headers when present, units, top-level + profile
  schema/catalog axes, document and embedded V1 checksums, refuses newer schema
  (`SCHEMA_TOO_NEW`) or newer/unsupported catalog
  (`CATALOG_TOO_NEW`/`CATALOG_UNSUPPORTED`) before values, then deterministically
  re-derives the migration and restores the exact original V1 document/checksum
  byte-for-byte; any post-migration edit/metadata change is refused with
  `MIGRATION_NOT_REPRESENTABLE` (including `POST_MIGRATION_EDIT`).
  `commitProfileDocumentV1ToV2Migration` (alias
  `migrateProfileDocumentV1ToV2Atomic`) runs the pure migration before touching
  the injected repository-style transaction port, writes exactly one
  `meta` row `{ key: 'profile-v2-migration:<profileId>', kind:
  'profile-v2-migration', profileId, sourceChecksum, targetChecksum, strategy,
  migratedDocument, ... }` (never `profiles`/`profileActivations`), deduplicates
  an identical retry, refuses a conflicting target without overwrite, and on a
  pre-commit failure returns closed `MIGRATION_FAILED` with `rolledBack: true`,
  `rowsWritten: 0`, `sourceUntouched: true` and `retryable: true`; the source
  document/store rows remain byte-identical and the retry succeeds.
  **Retained legacy helper (PBI 343):**
  `migrateProfileDocumentV1ToV2(document, { v2CatalogDefaults? })` remains the
  schema-2/catalog-1 export-document helper with its original behavior and
  `rollbackProfileV2ToV1` still rolls those legacy documents back exactly.
  Limitation: these are pure document/transaction helpers, not a wired V2
  runtime profile reader/writer, V2 policy consumers or live import/export
  UI; export/import remains V1 schema version 1.

### 8.4 Implementation status (PBI 343)

- **Implemented (PBI 343, `src/core/profile-transfer.js`):**
  `buildProfileExportDocument`/`createProfileTransfer().exportProfile`,
  `validateProfileExportDocument`/`readProfileExport`,
  `createProfileTransfer().importProfile` and
  `createProfileTransfer().activateImportedProfile` implement §8.1-8.2 over
  injected profile-store/barrier/repository ports. The module is pure,
  deterministic and has no wall-clock/DOM/random/second-store dependency,
  leaving the existing profile store and barrier as the only state owners.
- **Implemented UI wiring (PBI 344):** `src/ui/persistence-panel.js` +
  `src/main.js` compose the real transfer service over durable profile rows,
  show aggregate/reference-only telemetry previews, require explicit import
  confirmation without auto-activation, and provide a separate confirmed
  activation action through the real barrier/epoch port with PENDING/
  COMMITTED/refusal reporting. Limits: durable profile rows and the live
  in-memory learning-panel barrier are reconciled on export/import/activation
  only as documented above; V2 runtime catalog remains planned.

## 9. Savefile/profile UX and accessibility

- **Implemented UI (PBI 344, `src/ui/persistence-panel.js`,
  `tests/persistence-ui.test.mjs`, `tools/probe-persistence-ui.mjs`):** the
  existing Pit Lane pause/start menu exposes four separate native `type=button`
  rows — “Save game to file”, “Load game from file”, “Export profile” and
  “Import profile” — without duplicating trigger-bar buttons or adding global
  hotkeys. Closing/closed dialogs do zero reads/renders, add zero
  `window`/`document` listeners and never intercept driving keys; open views
  use the PBI 336 host (`role="dialog"`, `aria-modal`, labelled/described,
  focus entry/trap, Escape through the pause-focus port, restored focus, ≤10 Hz
  refresh). Save status shows `SAVED` only after a durable commit with zero
  unsaved ticks and renders closed code/message/tick errors. Savefile export
  shows real `CAPTURE`→`ASSEMBLE`→`CHECKSUM`→`READY` steps, fraction 0–1,
  cooperative Cancel and “File ready for download” with
  `claimsBrowserWrite: false` wording. Load shows the validated preview
  summary, exact `previewId`, explicit replacement confirmation (distinct from
  XP penalty), refuses stale previews with `PREVIEW_STALE`, surfaces real
  closed errors/stages and reports real outcome fields/launch plan. Profile
  export/import previews/summaries are visibly distinct from game saves,
  import states no activation and no progress/settings/economy change, and
  activation is a separate confirmed action with PENDING/COMMITTED/refusal
  reporting. Quota/replay cleanup UI remains planned (PBI 341 pure contract).
- Start and pause menus expose separate “Save game to file”, “Load game from
  file”, and profile export/import actions. Exporting a profile is visibly
  distinct from saving the whole game.
- Save/load dialogs use native buttons and `role="dialog"`, labelled/described,
  focus entering and trapped (`Tab`/`Shift+Tab`), `Escape` cancelling through
  the pause focus port with focus restored, and no global listeners added by
  the dialog.
- Export/import jobs show step, fraction/indeterminate state and Cancel while
  running. Results are shown only after real outcomes: pending, success, or
  error with closed code/stage/tick. For file export, “file ready for download”
  never claims the browser wrote to disk.
- Import shows a summary preview and requires explicit confirmation of that
  exact preview. For a complete savefile, the summary states that loading
  replaces current progress; for a profile import, it states that import does
  not activate and does not change progress/economy.
- Quota/failure UI offers export and deletion of old replays, with checksum
  verification, rather than automatically deleting current data. A save
  failure keeps the current world interactive or safely paused according to the
  operation; session switching does not abandon unsaved state on `SAVE_FAILED`.
- A load/import/world restore starts paused/`AUTO` with input released, so the
  player sees the restored mode/tick/health before driving.

## 10. Versioning and migrations

Version axes are independent and stored explicitly; none is inferred from data
shape:

- local DB schema (`self-driving-academy` version 2);
- local record envelope/format (e.g. `self-driving-academy-local` record
  format);
- savefile format, integrity and payload schema (`formatVersion`,
  `integrityVersion`, `schemaVersion`, `payload.versions.schema`);
- payload engine/physics/map versions;
- driving-profile schema, engine and parameter-catalog versions;
- economy clock, pricing, review model and cost schedule versions;
- daily generator/template catalog versions, challenge template versions, XP
  rule and level table versions.

Rules:

- Each supported upgrade is an explicit versioned step; no step is deduced from
  row presence. Requesting/migrating from a version newer than the build is
  `SCHEMA_TOO_NEW` before opening with fewer stores.
- Local DB migration runs inside the adapter upgrade transaction. Before
  changing anything, create a pre-migration export document
  (`self-driving-academy-save-migration-export`, format version 1) containing
  all source rows, source/target schema versions, a document checksum and a
  separate row digest. The schema marker in `meta` is declared as
  source/target, not copied as user data.
- A failed migration reopens the source version and reports `untouched` only
  if row digest equals the pre-migration digest. Recovery refuses a non-empty
  target (`RECOVERY_TARGET_NOT_EMPTY`), writes all exported rows in one
  transaction and recomputes the digest in that transaction; mismatch rolls
  back (`RECOVERY_WRITE_FAILED`). An edited export is refused
  (`EXPORT_CHECKSUM_MISMATCH`) before any write.
- Version-specific profile/document migrations preserve provenance; missing
  evidence stays missing, never becomes zero. An incompatible world checkpoint
  can be exported but is not silently loaded (`INCOMPATIBLE`).
- Historical entries (costs, reviews, KPI buckets, tariff settlements) keep the
  model/pricing version that produced them; changing a model creates a new
  version and does not rewrite stored history.

## 11. Error handling and recovery summary

| Failure | Behavior |
| --- | --- |
| `STORAGE_FULL` / quota pressure | Commit refused; world/current data kept; facts remain pending for retry; UI offers export + old-replay cleanup; never auto-deletes current profile/progress/checkpoint/ledger. |
| `SAVE_FAILED` during session switch/reset | Epochs, checkpoints, jobs, input and current world unchanged; switch/reset can be retried. |
| Failed autosave/progress write | Previous coherent generation remains recovery base; no newer checkpoint published over older rewards; status shows real error. |
| Failed checkpoint commit | World keeps running/paused safely; previous checkpoint remains; retry at next due tick or explicit close retry. |
| Invalid newest checkpoint | Try older generations, report each skipped identity/tick/generation/reason; all invalid → blocked restore, not optimistic. |
| Duplicate/stale tab writer | Read-only until explicit writer wait/transfer; stale token/tick/generation refused. |
| Corrupt savefile/profile | Rejected with closed code before any write; live session untouched; export of current state still available. |
| Failed migration | Source DB byte-identical, pre-migration export available, recovery runs atomically. |
| Incompatible version | Export/backup allowed; old world not resumed silently; new scenario can use retained/exported progress where schema permits. |
| `PROTECTED_OVERFLOW` | Checkpoint pipeline suspends and retention reports explicit overflow (`NOTHING_TO_EVICT`, zero evictions); no silent loss of protected/commercial/reward/learning facts; resume after export/cleanup. |
| Checkpointing while GPU/device lost | Prepared capture stays in RAM as a consistent copy; durable commit refused with `DEVICE_LOST` until recovery integration, then published from RAM. |

Core storage/integrity codes (closed vocabulary extended by domain-specific
codes above): `STORAGE_FULL`, `SAVE_FAILED`, `WRITER_HELD_BY_OTHER_TAB`,
`WRITER_REQUIRED`, `WEB_LOCKS_UNAVAILABLE`, `MIGRATION_FAILED`, `OPEN_FAILED`,
`OPEN_TIMEOUT`, `SCHEMA_TOO_NEW`, `LIST_LIMIT`, `IMMUTABLE_RECORD`,
`STALE_REVISION`, `REFERENCE_MISSING`, `SNAPSHOT_INVALID`,
`FOREIGN_CHECKPOINT`, `CHECKPOINT_INVALID`, `TICK_NOT_BOUNDARY`,
`SUBSYSTEM_TICK_MISMATCH`, `STALE_TICK`, `STALE_GENERATION`,
`COMMIT_IN_PROGRESS`, `PROTECTED_OVERFLOW`, `CHUNK_TOO_LARGE`,
`CHECKPOINT_COMMIT_FAILED`, `SCENARIO_RESET`, `WORLD_RESET`,
`SESSION_SWITCH`, `PROFILE_MISMATCH`, `LEARNING_EPOCH_MISMATCH`.

## 12. Acceptance criteria

- [ ] Only the four target documents are not part of runtime; target code adds
      no storage outside the documented repository/file paths and keeps
      `shuto.sprint.v1.<routeIndex>` only as base sprint best-lap storage.
- [ ] Local DB opens at version 2, creates/upgrades through explicit steps,
      refuses newer versions without destructive open, and leaves a failed
      migration byte-identical (`untouched`) with a verifiable pre-migration
      export/recovery path.
- [ ] Single writer via Web Locks: second tab read-only, writes
      `WRITER_REQUIRED`, explicit wait transfer, no fallback without Web Locks.
- [ ] Record limits, immutability, profile checksum re-verification, atomic
      profile+activation with parent/sequence rules and crash injection
      (`beforeCommit` rollback, `afterCommit` durable) are verified.
- [ ] Segment three-step write reports every incomplete reason without
      inventing events; bounded FIFO queue refuses overflow with `STORAGE_FULL`.
- [ ] Coherent checkpoint capture rejects non-boundary/mixed ticks; envelope and
      snapshot commit atomically; load verifies checksum/consistency/versions
      and falls back past invalid generations with reasons.
- [ ] Autosave runs at 1,800-tick multiples, skips tick 0, costs nothing on
      non-due ticks, bounds one preparing + one committing generation, coalesces
      newest pending, protects facts, writes progress before checkpoint, and
      reports saved only after durable commit with zero unsaved ticks.
- [ ] Close succeeds/partially fails/fails with exact statuses and retry;
      world switch/reset on failed save leaves world/epochs/input unchanged.
- [ ] Restore launches `PAUSED_AUTO`, releases input, sets zero `MANUAL`, marks
      open segments `INCOMPLETE/RELOAD`, relaunches only matching-epoch jobs,
      invalidates others, reapplies zero accepted rewards and credits zero
      offline time/income/XP.
- [ ] Progress resets are isolated; tracker snapshots round-trip through real
      restore; campaign journal replay digest rejects mismatches; settings
      defaults are explicit.
- [ ] Retention uses separate byte-quota domains, export-before-delete,
      deterministic criteria, protected rows, partial-clip declaration and
      closed failure codes; no current profile/progress is auto-deleted.
- [ ] `.sdasave` envelope/checksum matches `SDA-CJSON-1`; every rejection case
      is refused in the documented order before any write; round-trip preserves
      both sessions/decor/optional replays separately; import preview requires
      exact confirmation; failed/cancelled staging leaves DB byte-identical.
- [ ] Import replaces rather than adds; a second identical import yields
      `xpDelta: 0` and no duplicate reward; no settlement path runs on import;
      post-import launch is `PAUSED_AUTO` with no offline credit.
- [ ] Profile export uses aggregate evidence, never raw telemetry from the
      repository path, caps explicit raw telemetry at 512 events, validates all
      versions/checksums/history, and never touches progress/settings/economy.
- [ ] Profile import writes all versions atomically without activation; explicit
      activation waits for the next tick boundary through the learning barrier
      and persists with the activation transaction; stale/foreign activation is
      refused.
- [ ] V1→V2 profile migration preserves values/units/provenance/evidence, marks
      defaults/reserved keys correctly, retains exact V1 rollback and refuses
      non-representable edits.
- [ ] Save/load/export/profile UI provides progress, cancel, summary, exact
      preview confirmation, real error/success reporting, accessible focus
      handling and no claim that the browser confirmed a disk write.
