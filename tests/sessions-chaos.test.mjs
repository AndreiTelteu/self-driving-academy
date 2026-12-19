/**
 * Deterministic tests for PBI 351: ACADEMY/CHAOS session kinds, capability
 * parity, isolation gates, session slots/decor snapshots, independent profile
 * copy, explicit style-copy barrier transfer and checkpoint-committed world
 * switching (20 transitions, rollback on commit failure, job/epoch
 * invalidation and orphan audits).
 *
 * Uses the real PBI 340 checkpoint service/repository, protected-fact registry,
 * real profile store/barrier and real domain snapshot/restore contracts where
 * practical. No DOM, wall clock, timers, network or unseeded randomness.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  DECOR_ARCHETYPES,
  DECOR_SNAPSHOT_KIND,
  DECOR_SNAPSHOT_VERSION,
  DECOR_STATES,
  SESSION_ACADEMY_ONLY_OPERATIONS,
  SESSION_CAPABILITIES,
  SESSION_CAPABILITIES_DIGEST,
  SESSION_CODES,
  SESSION_KINDS,
  SESSION_MODES,
  SESSION_OPERATIONS,
  SESSION_SWITCH_LAUNCH,
  SESSIONS_VERSION,
  buildDecorSnapshot,
  buildSessionReport,
  capabilitiesForSession,
  copyProfileForSession,
  createIsolationGate,
  createSessionCoordinator,
  deriveChaosProfileId,
  isSessionModeAllowed,
  sessionCapabilityMatrix,
  transferStyleToAcademy,
  validateDecorSlots,
  validateDecorSnapshot,
  validateSessionCheckpointRecord,
  validateSessionJobResult,
  validateSessionMode,
  validateSessionSavefileSlots,
  validateSessionSlots,
} from '../src/core/sessions.js';
import {
  CHECKPOINT_DEFAULT_VERSIONS,
  createProtectedFactRegistry,
  checkpointDigest,
} from '../src/core/checkpoints.js';
import {
  createMemoryStorageAdapter,
  createPersistenceRepository,
} from '../src/core/persistence.js';
import {
  createSettings,
  restoreSettingsSnapshot,
} from '../src/core/settings.js';
import {
  PROFILE_REASONS,
  PROFILE_VALUE_ORIGINS,
  createActivationController,
  createProfileBarrier,
  createProfileStore,
  validateProfileDelta,
  verifyProfileVersionChecksum,
} from '../src/sim/profiles.js';
import { getParameter } from '../src/sim/parameters.js';
import { createSegmentLedger } from '../src/sim/segments.js';
import { createTickRecorder } from '../src/sim/telemetry.js';
import { createControlAuthority } from '../src/sim/modes.js';
import { createEconomyClock } from '../src/sim/economy-clock.js';
import { createTariffProgram } from '../src/sim/economy-tariff.js';
import { createSettlementLedger } from '../src/sim/economy-ledger.js';
import { createReviewStore } from '../src/sim/reviews.js';
import { createKpiStore } from '../src/sim/kpi.js';
import { createCompanyFinanceLedger } from '../src/sim/company-finance.js';
import { createPlayerProgress } from '../src/sim/progress.js';
import { createDailyMissions } from '../src/sim/daily.js';
import { createChallengeDirector } from '../src/sim/challenge-director.js';
import { createCampaign } from '../src/sim/campaign.js';
import { createTutorial } from '../src/sim/tutorial.js';
import {
  assertCanonicalEqual,
  canonicalClone,
  canonicalJSON,
} from './helpers/index.mjs';

const PLAYER_ID = 'player:session-test';
const ACADEMY_SESSION = 'session:academy';
const CHAOS_SESSION = 'session:chaos';
const ENGINE = 'engine-sessions-v1';
const VERSIONS = Object.freeze({
  engine: ENGINE,
  physics: 'physics-sessions-v1',
  map: 'map-sessions-v1',
});
const PROFILE_ACADEMY = 'profile:academy';

function assertFrozenDeep(value, seen = new Set()) {
  assert.equal(Object.isFrozen(value), true);
  if (value && typeof value === 'object' && !seen.has(value)) {
    seen.add(value);
    for (const key of Object.keys(value)) assertFrozenDeep(value[key], seen);
  }
}

async function openRepository() {
  const adapter = createMemoryStorageAdapter();
  const repository = createPersistenceRepository({ adapter });
  const opened = await repository.open();
  assert.equal(opened.ok, true, `open failed: ${opened.code}`);
  const claimed = await repository.claim();
  assert.equal(claimed.ok, true, `claim failed: ${claimed.code}`);
  assert.equal(repository.role, 'WRITER');
  return { adapter, repository };
}

function manualDelta(parent, overrides = {}) {
  const key = overrides.key ?? 'speed_delta_urban';
  const definition = getParameter(key);
  return {
    baseVersionId: parent.versionId,
    profileId: parent.profileId,
    profileVersionId: overrides.profileVersionId ?? 'v2',
    validator: { contract: 'manual-tuning-test', version: 1 },
    segmentId: null,
    interventionId: overrides.interventionId ?? 'intervention-1',
    reason: overrides.reason ?? 'MANUAL_TUNING',
    origin: overrides.origin ?? PROFILE_VALUE_ORIGINS.MANUAL_TUNING,
    changes: [{
      key,
      unit: definition.unit,
      oldValue: parent.parameters[key],
      newValue: overrides.newValue ?? 2,
    }],
  };
}

function makeProfileFixture() {
  const store = createProfileStore({
    engineVersion: ENGINE,
    validateDelta: validateProfileDelta,
  });
  const base = store.createBase({
    profileId: PROFILE_ACADEMY,
    versionId: 'v1',
    reason: 'BASE',
  });
  assert.equal(base.ok, true, `base failed: ${base.code}`);
  const derived = store.derive(manualDelta(base.version, {
    profileVersionId: 'v2',
    interventionId: 'int-academy-v2',
    newValue: 2,
  }));
  assert.equal(derived.ok, true, `derive failed: ${derived.code}`);
  return { store, base: base.version, head: derived.version };
}

/* -------------------------------------------------------------------------- */
/* Purity / contract                                                          */
/* -------------------------------------------------------------------------- */

test('sessions contract constants, capability parity and control-mode orthogonality', async () => {
  assert.equal(SESSIONS_VERSION, '351-sessions-v1');
  assert.deepEqual(SESSION_KINDS, { ACADEMY: 'ACADEMY', CHAOS: 'CHAOS' });
  assert.equal(SESSION_SWITCH_LAUNCH.paused, true);
  assert.equal(SESSION_SWITCH_LAUNCH.mode, 'AUTO');
  assert.equal(SESSION_SWITCH_LAUNCH.inputReleased, true);
  assert.equal(SESSION_SWITCH_LAUNCH.manualVehicles, 0);

  const academyCaps = capabilitiesForSession('ACADEMY');
  const chaosCaps = capabilitiesForSession('CHAOS');
  assert.equal(academyCaps, SESSION_CAPABILITIES);
  assert.equal(chaosCaps, SESSION_CAPABILITIES);
  assertCanonicalEqual(academyCaps, chaosCaps);
  assert.equal(SESSION_CAPABILITIES_DIGEST, checkpointDigest(academyCaps));
  assert.deepEqual(Object.keys(SESSION_CAPABILITIES).sort(), [
    'checkpointRestore', 'controlModes', 'destructibleDecor', 'freeDrive',
    'selectAnyVehicle', 'sessionRecords', 'worldReset',
  ]);
  assert.deepEqual([...SESSION_CAPABILITIES.controlModes], ['AUTO', 'MANUAL', 'LEARNING']);
  assert.equal(capabilitiesForSession('UNKNOWN'), null);

  // SessionKind is orthogonal to AUTO/MANUAL/LEARNING: all modes exist in both.
  assert.deepEqual(SESSION_MODES, ['AUTO', 'MANUAL', 'LEARNING']);
  const matrix = sessionCapabilityMatrix();
  for (const kind of ['ACADEMY', 'CHAOS']) {
    for (const mode of SESSION_MODES) {
      assert.equal(matrix[kind][mode], true);
      assert.equal(isSessionModeAllowed(kind, mode), true);
      const validated = validateSessionMode(kind, mode);
      assert.equal(validated.ok, true);
      assert.equal(validated.sessionKind, kind);
      assert.equal(validated.mode, mode);
      assert.equal(validated.learningAvailable, true);
      assertFrozenDeep(validated);
    }
  }
  for (const mode of ['AUTO', 'MANUAL', 'LEARNING']) {
    const a = validateSessionMode('ACADEMY', mode);
    const c = validateSessionMode('CHAOS', mode);
    assertCanonicalEqual(
      { learning: a.learningAvailable, manual: a.manualAvailable, auto: a.autoAvailable, caps: a.capabilities },
      { learning: c.learningAvailable, manual: c.manualAvailable, auto: c.autoAvailable, caps: c.capabilities },
    );
  }
  assert.equal(validateSessionMode('CHAOS', 'SPORT').ok, false);
  assert.equal(validateSessionMode('OTHER', 'AUTO').code, SESSION_CODES.INVALID_SESSION);

  // Pure module source scan: no forbidden nondeterministic/DOM/storage APIs.
  const source = await readFile(new URL('../src/core/sessions.js', import.meta.url), 'utf8');
  const stripped = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  for (const pattern of [
    /\bnew Date\b/, /\bDate\.now\b/, /\bperformance\.now\b/, /\bMath\.random\b/,
    /\bwindow\./, /\bdocument\./, /\blocalStorage\b/, /\bsessionStorage\b/,
    /\bsetTimeout\b/, /\bsetInterval\b/, /\bfetch\s*\(/,
  ]) {
    assert.equal(pattern.test(stripped), false, `forbidden API pattern ${pattern}`);
  }
  assert.ok(!stripped.includes("from 'three'"));
});

/* -------------------------------------------------------------------------- */
/* Isolation gate with real domain writers                                    */
/* -------------------------------------------------------------------------- */

test('isolation gates block Academy XP/daily/campaign/economy writes from Chaos and foreign sessions', () => {
  const academyProgress = createPlayerProgress({ playerId: PLAYER_ID });
  const chaosProgress = createPlayerProgress({ playerId: PLAYER_ID });
  const academyGate = createIsolationGate({
    sessionId: ACADEMY_SESSION,
    sessionKind: 'ACADEMY',
    playerId: PLAYER_ID,
  });
  const chaosGate = createIsolationGate({
    sessionId: CHAOS_SESSION,
    sessionKind: 'CHAOS',
    playerId: PLAYER_ID,
  });
  const academyScope = { sessionId: ACADEMY_SESSION, sessionKind: 'ACADEMY', playerId: PLAYER_ID };
  const chaosScope = { sessionId: CHAOS_SESSION, sessionKind: 'CHAOS', playerId: PLAYER_ID };

  const requiredIsolated = [
    SESSION_OPERATIONS.DAILY_INGEST,
    SESSION_OPERATIONS.DAILY_ADVANCE,
    SESSION_OPERATIONS.XP_MISSION,
    SESSION_OPERATIONS.XP_DAILY,
    SESSION_OPERATIONS.XP_ACTIVE_TIME,
    SESSION_OPERATIONS.CAMPAIGN_SETTLE,
  ];
  for (const operation of requiredIsolated) {
    const blocked = chaosGate.authorize(operation, chaosScope);
    assert.equal(blocked.ok, false);
    assert.equal(blocked.code, SESSION_CODES.SESSION_KIND_ISOLATED, `${operation} must be isolated`);
    assertFrozenDeep(blocked);
  }
  for (const operation of SESSION_ACADEMY_ONLY_OPERATIONS) {
    assert.equal(chaosGate.authorize(operation, chaosScope).code, SESSION_CODES.SESSION_KIND_ISOLATED);
    assert.equal(academyGate.authorize(operation, academyScope).ok, true);
  }
  for (const operation of [
    SESSION_OPERATIONS.ECONOMY_CLOCK_ADVANCE,
    SESSION_OPERATIONS.ECONOMY_TARIFF_QUOTE,
    SESSION_OPERATIONS.ECONOMY_LEDGER_SETTLE,
    SESSION_OPERATIONS.KPI_INGEST,
    SESSION_OPERATIONS.COMPANY_FINANCE_WRITE,
    SESSION_OPERATIONS.COMPANY_EVOLUTION_WRITE,
  ]) {
    assert.equal(chaosGate.authorize(operation, chaosScope).code, SESSION_CODES.SESSION_KIND_ISOLATED);
  }

  // A refused guarded action must not execute the real domain writer.
  let ran = 0;
  const blockedRun = chaosGate.run(SESSION_OPERATIONS.XP_DAILY, chaosScope, () => {
    ran += 1;
    return chaosProgress.creditDaily({
      instanceId: 'chaos-daily-1',
      kind: 'XP',
      status: 'GRANTED',
      amountMicroXp: 100_000_000,
      tick: 10,
    });
  });
  assert.equal(blockedRun.ok, false);
  assert.equal(blockedRun.code, SESSION_CODES.SESSION_KIND_ISOLATED);
  assert.equal(ran, 0);
  assert.equal(chaosProgress.xpBalance, 0);

  // Academy's own gate allows the real write and only Academy XP changes.
  const credited = academyGate.run(SESSION_OPERATIONS.XP_DAILY, academyScope, () => academyProgress.creditDaily({
    instanceId: 'academy-daily-1',
    kind: 'XP',
    status: 'GRANTED',
    amountMicroXp: 100_000_000,
    tick: 10,
  }));
  assert.equal(credited.ok, true);
  assert.equal(academyProgress.xpBalance, 100_000_000);
  assert.equal(chaosProgress.xpBalance, 0);

  // Events are scoped by both sessionId and sessionKind; cross-session fails.
  assert.equal(academyGate.authorize(SESSION_OPERATIONS.EVENT_INGEST, {
    sessionId: CHAOS_SESSION, sessionKind: 'CHAOS',
  }).code, SESSION_CODES.FOREIGN_SESSION);
  assert.equal(chaosGate.authorize(SESSION_OPERATIONS.EVENT_INGEST, {
    sessionId: ACADEMY_SESSION, sessionKind: 'ACADEMY',
  }).code, SESSION_CODES.FOREIGN_SESSION);
  assert.equal(chaosGate.authorize(SESSION_OPERATIONS.EVENT_INGEST, {
    sessionId: CHAOS_SESSION, sessionKind: 'ACADEMY',
  }).code, SESSION_CODES.FOREIGN_SESSION);
  assert.equal(chaosGate.authorize(SESSION_OPERATIONS.EVENT_INGEST, chaosScope).ok, true);
  assert.equal(chaosGate.authorize(SESSION_OPERATIONS.CHALLENGE_INGEST, chaosScope).ok, true);
  assert.equal(chaosGate.authorize(SESSION_OPERATIONS.CHALLENGE_REWARD_SETTLE, chaosScope).code,
    SESSION_CODES.SESSION_KIND_ISOLATED);
  assert.equal(chaosGate.run(SESSION_OPERATIONS.EVENT_INGEST, chaosScope, () => ({ ok: true, local: true })).local, true);

  // Real Academy-only campaign/daily/economy domains stay untouched in Chaos.
  const daily = createDailyMissions({ playerId: PLAYER_ID });
  const activated = daily.activate({ sessionId: ACADEMY_SESSION, worldEpoch: 0 });
  assert.equal(activated.ok, true);
  const dailyBefore = canonicalJSON(daily.snapshot());
  const blockedDaily = chaosGate.run(SESSION_OPERATIONS.DAILY_INGEST, chaosScope, () => daily.ingestEvent({
    eventId: 'evt-1',
    type: 'DROPOFF',
    tick: 10,
    sessionId: CHAOS_SESSION,
    worldEpoch: 0,
  }));
  assert.equal(blockedDaily.code, SESSION_CODES.SESSION_KIND_ISOLATED);
  assert.equal(canonicalJSON(daily.snapshot()), dailyBefore);

  assert.equal(academyGate.authorize(SESSION_OPERATIONS.EVENT_INGEST, {
    sessionId: ACADEMY_SESSION,
    sessionKind: 'ACADEMY',
  }, 'extra').ok, true);
  assert.equal(academyGate.authorize('UNKNOWN_OP', academyScope).code, SESSION_CODES.INVALID_OPERATION);
  assert.equal(academyGate.run(SESSION_OPERATIONS.EVENT_INGEST, academyScope, null).code, SESSION_CODES.INVALID_ACTION);
  assert.throws(() => createIsolationGate({ sessionId: ACADEMY_SESSION, sessionKind: 'OTHER' }), TypeError);
});

/* -------------------------------------------------------------------------- */
/* Slots, decor and checkpoint validation                                     */
/* -------------------------------------------------------------------------- */

function sessionArchive(kind, overrides = {}) {
  const isAcademy = kind === 'ACADEMY';
  return {
    sessionKind: kind,
    sessionId: isAcademy ? ACADEMY_SESSION : CHAOS_SESSION,
    playerId: PLAYER_ID,
    profileId: isAcademy ? PROFILE_ACADEMY : 'profile:chaos-copy',
    activeVersionId: isAcademy ? 'v2' : 'chaos-v1',
    worldEpoch: isAcademy ? 3 : 1,
    learningEpoch: 2,
    economyEpoch: 1,
    tick: 120,
    xpBalance: isAcademy ? 250_000_000 : 0,
    ...overrides,
  };
}

function makeDecor(kind, overrides = {}) {
  const isAcademy = kind === 'ACADEMY';
  const result = buildDecorSnapshot({
    sessionId: isAcademy ? ACADEMY_SESSION : CHAOS_SESSION,
    sessionKind: kind,
    worldEpoch: isAcademy ? 3 : 1,
    generation: 1,
    tick: 120,
    objects: [
      {
        objectId: 'decor:cone:1',
        archetype: DECOR_ARCHETYPES.CONE,
        state: DECOR_STATES.MOVED,
        x: 1,
        y: 0,
        z: 2,
        yaw: 0.25,
        damage: 0.4,
      },
      {
        objectId: 'decor:crate:2',
        archetype: DECOR_ARCHETYPES.CRATE,
        state: DECOR_STATES.INTACT,
        x: -3,
        y: 0,
        z: 4,
        yaw: 0,
        damage: 0,
      },
      ...(overrides.objects ?? []),
    ],
    ...overrides,
  });
  if (overrides.objects) return result;
  assert.equal(result.ok, true, `decor build failed: ${result.code} ${result.reason}`);
  return result;
}

test('decor snapshots are checksummed and bound to sessionId/worldEpoch; tampering fails closed', () => {
  const academyDecor = makeDecor('ACADEMY');
  const chaosDecor = makeDecor('CHAOS');
  assert.equal(academyDecor.snapshot.version, DECOR_SNAPSHOT_VERSION);
  assert.equal(academyDecor.snapshot.kind, DECOR_SNAPSHOT_KIND);
  assert.equal(academyDecor.snapshot.totals.objects, 2);
  assert.equal(academyDecor.snapshot.totals.moved, 1);
  assert.equal(academyDecor.snapshot.totals.intact, 1);
  assertFrozenDeep(academyDecor.snapshot);

  const validA = validateDecorSnapshot(academyDecor.snapshot, {
    sessionId: ACADEMY_SESSION,
    sessionKind: 'ACADEMY',
    worldEpoch: 3,
  });
  assert.equal(validA.ok, true);
  assertCanonicalEqual(validA.snapshot, academyDecor.snapshot);
  assert.equal(validateDecorSnapshot(chaosDecor.snapshot, {
    sessionId: CHAOS_SESSION, sessionKind: 'CHAOS', worldEpoch: 1,
  }).ok, true);

  assert.equal(validateDecorSnapshot(academyDecor.snapshot, {
    sessionId: CHAOS_SESSION,
  }).code, SESSION_CODES.DECOR_SESSION_MISMATCH);
  assert.equal(validateDecorSnapshot(academyDecor.snapshot, {
    sessionKind: 'CHAOS',
  }).code, SESSION_CODES.DECOR_SESSION_MISMATCH);
  assert.equal(validateDecorSnapshot(academyDecor.snapshot, {
    worldEpoch: 4,
  }).code, SESSION_CODES.DECOR_SESSION_MISMATCH);

  const tampered = canonicalClone(academyDecor.snapshot);
  tampered.objects[0].damage = 0.9;
  assert.equal(validateDecorSnapshot(tampered).code, SESSION_CODES.CHECKSUM_MISMATCH);
  const badState = canonicalClone(academyDecor.snapshot);
  badState.objects[1].state = 'EXPLODED';
  assert.equal(validateDecorSnapshot(badState).code, SESSION_CODES.INVALID_DECOR);
  assert.equal(validateDecorSnapshot({
    ...academyDecor.snapshot,
    objects: [...academyDecor.snapshot.objects].reverse(),
  }).code, SESSION_CODES.INVALID_DECOR);

  assert.equal(buildDecorSnapshot({
    sessionId: ACADEMY_SESSION,
    sessionKind: 'ACADEMY',
    worldEpoch: 3,
    generation: 1,
    tick: 1,
    objects: [{
      objectId: 'a', archetype: 'CONE', state: 'BROKEN', x: 0, y: 0, z: 0, yaw: 0, damage: 1,
    }, {
      objectId: 'a', archetype: 'CONE', state: 'INTACT', x: 0, y: 0, z: 0, yaw: 0, damage: 0,
    }],
  }).code, SESSION_CODES.INVALID_DECOR);

  const slots = validateSessionSlots({
    ACADEMY: sessionArchive('ACADEMY'),
    CHAOS: sessionArchive('CHAOS'),
  });
  assert.equal(slots.ok, true);
  const decorSlots = validateDecorSlots({
    ACADEMY: academyDecor.snapshot,
    CHAOS: chaosDecor.snapshot,
  }, slots);
  assert.equal(decorSlots.ok, true);
  assert.equal(decorSlots.decor.ACADEMY.sessionId, ACADEMY_SESSION);
  assert.equal(decorSlots.decor.CHAOS.sessionId, CHAOS_SESSION);
  assert.equal(validateDecorSlots({
    ACADEMY: chaosDecor.snapshot,
  }, slots).code, SESSION_CODES.DECOR_SESSION_MISMATCH);
  assert.equal(validateDecorSlots({
    ACADEMY: academyDecor.snapshot,
  }, {
    ACADEMY: null,
    CHAOS: sessionArchive('CHAOS'),
  }).code, SESSION_CODES.DECOR_SESSION_MISMATCH);
  assert.equal(validateDecorSlots({ ACADEMY: null, CHAOS: null }, slots).ok, true);
});

test('session slots null-absent, duplicate ownership refused and reports keep XP/progress separated', () => {
  const onlyAcademy = validateSessionSlots({
    ACADEMY: sessionArchive('ACADEMY'),
  });
  assert.equal(onlyAcademy.ok, true);
  assert.equal(onlyAcademy.slots.ACADEMY.sessionId, ACADEMY_SESSION);
  assert.equal(onlyAcademy.slots.CHAOS, null);
  assert.deepEqual(onlyAcademy.presentKinds, ['ACADEMY']);
  assert.deepEqual(onlyAcademy.absentKinds, ['CHAOS']);
  assert.equal(onlyAcademy.xpBySession.ACADEMY, 250_000_000);
  assert.equal(onlyAcademy.xpBySession.CHAOS, null);
  assert.equal(onlyAcademy.totalXpBalance, 250_000_000);

  const explicitNull = validateSessionSlots({ ACADEMY: null, CHAOS: null });
  assert.equal(explicitNull.ok, true);
  assert.deepEqual(explicitNull.presentKinds, []);
  assert.deepEqual(explicitNull.absentKinds, ['ACADEMY', 'CHAOS']);

  const duplicate = validateSessionSlots({
    ACADEMY: sessionArchive('ACADEMY'),
    CHAOS: sessionArchive('CHAOS', { sessionId: ACADEMY_SESSION }),
  });
  assert.equal(duplicate.ok, false);
  assert.equal(duplicate.code, SESSION_CODES.DUPLICATE_SESSION);

  const wrongKind = validateSessionSlots({
    ACADEMY: sessionArchive('CHAOS'),
  });
  assert.equal(wrongKind.ok, false);
  assert.equal(wrongKind.code, SESSION_CODES.INVALID_SESSION);

  const unknownSlot = validateSessionSlots({
    ACADEMY: sessionArchive('ACADEMY'),
    CHAOS: sessionArchive('CHAOS'),
    EXTRA: null,
  });
  assert.equal(unknownSlot.ok, false);
  assert.equal(unknownSlot.code, SESSION_CODES.INVALID_SESSION_SLOTS);

  assert.equal(validateSessionSavefileSlots({ sessions: {} }).code, SESSION_CODES.SAVEFILE_EMPTY);
  assert.equal(validateSessionSavefileSlots({
    sessions: { ACADEMY: sessionArchive('ACADEMY'), CHAOS: null },
    activeSessionKind: 'CHAOS',
  }).code, SESSION_CODES.ACTIVE_SESSION_MISSING);

  const academyDecor = makeDecor('ACADEMY').snapshot;
  const chaosDecor = makeDecor('CHAOS').snapshot;
  const report = buildSessionReport({
    sessions: {
      ACADEMY: sessionArchive('ACADEMY'),
      CHAOS: sessionArchive('CHAOS'),
    },
    decor: { ACADEMY: academyDecor, CHAOS: chaosDecor },
    activeSessionKind: 'ACADEMY',
  });
  assert.equal(report.ok, true);
  assert.equal(report.activeSessionKind, 'ACADEMY');
  assert.equal(report.activeSessionId, ACADEMY_SESSION);
  assert.equal(report.sessions.ACADEMY.sessionId, ACADEMY_SESSION);
  assert.equal(report.sessions.CHAOS.sessionId, CHAOS_SESSION);
  assert.equal(report.sessions.ACADEMY.xpBalance, 250_000_000);
  assert.equal(report.sessions.CHAOS.xpBalance, 0);
  assert.equal(report.sessions.ACADEMY.separate, true);
  assert.equal(report.sessions.CHAOS.separate, true);
  assert.equal(report.sessions.ACADEMY.mergedWithOtherSession, false);
  assert.equal(report.xpBySession.ACADEMY, 250_000_000);
  assert.equal(report.xpBySession.CHAOS, 0);
  assert.equal(report.totalXpBalance, 250_000_000);
  assert.equal(report.isolation.separateSessions, true);
  assert.equal(report.isolation.mergedProgress, false);
  assert.equal(report.isolation.crossSessionXpMerge, false);
  assert.equal(report.sessions.ACADEMY.decor.checksum, academyDecor.checksum);
  assert.equal(report.sessions.CHAOS.decor.checksum, chaosDecor.checksum);
  assertFrozenDeep(report);

  const badDecorReport = buildSessionReport({
    sessions: { ACADEMY: sessionArchive('ACADEMY'), CHAOS: null },
    decor: { ACADEMY: chaosDecor, CHAOS: null },
  });
  assert.equal(badDecorReport.ok, false);
  assert.equal(badDecorReport.code, SESSION_CODES.DECOR_SESSION_MISMATCH);
});

test('both sessions validate the shared checkpoint snapshot contract with per-session decor binding', () => {
  const { store, head } = makeProfileFixture();
  const copy = copyProfileForSession({
    sourceStore: store,
    targetStore: store,
    sessionId: CHAOS_SESSION,
    sourceProfileId: PROFILE_ACADEMY,
    sourceVersionId: head.versionId,
    tick: 5,
  });
  assert.equal(copy.ok, true);
  const academyDecor = makeDecor('ACADEMY').snapshot;
  const chaosDecor = makeDecor('CHAOS').snapshot;
  const makeSlots = (dec) => ({
    settings: { controlPreferences: { cameraMode: 0 } },
    profiles: { profileId: PROFILE_ACADEMY, versions: [] },
    segments: { openSegments: [] },
    telemetry: {},
    modes: {},
    fleetActors: {},
    taxiService: {},
    economyClock: {},
    economyTariff: {},
    economyLedger: {},
    economyReviews: {},
    kpi: {},
    companyFinance: {},
    missions: null,
    progress: {},
    daily: {},
    challenges: {},
    campaign: {},
    tutorial: {},
    jobs: { jobs: [] },
    world: { sessionId: ACADEMY_SESSION },
    decor: dec,
  });
  // Build real records through real checkpoint builder for both kinds.
  const profileSlot = {
    profileId: PROFILE_ACADEMY,
    activeVersionId: head.versionId,
    versions: store.listVersions(PROFILE_ACADEMY).map((v) => canonicalClone(v)),
  };
  const baseSlots = makeSlots(academyDecor);
  baseSlots.profiles = profileSlot;
  const chaosSlots = {
    ...makeSlots(chaosDecor),
    profiles: {
      profileId: copy.profileId,
      activeVersionId: copy.versionId,
      versions: store.listVersions(copy.profileId).map((v) => canonicalClone(v)),
    },
    world: { sessionId: CHAOS_SESSION },
  };
  const build = async (kind, slots, context) => {
    const { buildCheckpointRecord } = await import('../src/core/checkpoints.js');
    return buildCheckpointRecord({
      context,
      tick: 42,
      generation: kind === 'ACADEMY' ? 1 : 2,
      slots,
      protectedFacts: [],
    });
  };
  const academyContext = {
    sessionId: ACADEMY_SESSION,
    sessionKind: 'ACADEMY',
    playerId: PLAYER_ID,
    profileId: PROFILE_ACADEMY,
    activeVersionId: head.versionId,
    worldEpoch: 3,
    learningEpoch: 2,
    economyEpoch: 1,
    versions: VERSIONS,
  };
  const chaosContext = {
    sessionId: CHAOS_SESSION,
    sessionKind: 'CHAOS',
    playerId: PLAYER_ID,
    profileId: copy.profileId,
    activeVersionId: copy.versionId,
    worldEpoch: 1,
    learningEpoch: 0,
    economyEpoch: 0,
    versions: VERSIONS,
  };
  return (async () => {
    const builtA = await build('ACADEMY', baseSlots, academyContext);
    assert.equal(builtA.ok, true, `A record failed: ${builtA.code} ${builtA.reason}`);
    const builtC = await build('CHAOS', chaosSlots, chaosContext);
    assert.equal(builtC.ok, true, `C record failed: ${builtC.code} ${builtC.reason}`);

    const validatedA = validateSessionCheckpointRecord(builtA.record, {
      sessionId: ACADEMY_SESSION,
      sessionKind: 'ACADEMY',
      playerId: PLAYER_ID,
      profileId: PROFILE_ACADEMY,
      worldEpoch: 3,
    }, { expectedVersions: VERSIONS });
    assert.equal(validatedA.ok, true, JSON.stringify(validatedA));
    const validatedC = validateSessionCheckpointRecord(builtC.record, {
      sessionId: CHAOS_SESSION,
      sessionKind: 'CHAOS',
      playerId: PLAYER_ID,
      profileId: copy.profileId,
      worldEpoch: 1,
    }, { expectedVersions: VERSIONS });
    assert.equal(validatedC.ok, true, JSON.stringify(validatedC));

    // Foreign session binding rejected by the real validator.
    assert.equal(validateSessionCheckpointRecord(builtA.record, {
      sessionId: CHAOS_SESSION, sessionKind: 'CHAOS', playerId: PLAYER_ID,
    }).code, 'FOREIGN_CHECKPOINT');

    // Decor bound to another session inside the checkpoint fails slot validation.
    const foreignDecorSlots = { ...baseSlots, decor: chaosDecor };
    const foreignBuilt = await build('ACADEMY', foreignDecorSlots, academyContext);
    // Build doesn't run slot validators; validateSessionCheckpointRecord does.
    assert.equal(foreignBuilt.ok, true);
    const foreignChecked = validateSessionCheckpointRecord(foreignBuilt.record, {
      sessionId: ACADEMY_SESSION,
      sessionKind: 'ACADEMY',
      playerId: PLAYER_ID,
      profileId: PROFILE_ACADEMY,
      worldEpoch: 3,
    }, { expectedVersions: VERSIONS });
    assert.equal(foreignChecked.ok, false);
    assert.equal(foreignChecked.code, SESSION_CODES.DECOR_SESSION_MISMATCH);

    // Both sessions expose the same checkpoint slot contract.
    assert.deepEqual(
      builtA.record.snapshot.slots && Object.keys(builtA.record.snapshot.slots).sort(),
      Object.keys(builtC.record.snapshot.slots).sort(),
    );
  })();
});

/* -------------------------------------------------------------------------- */
/* Profile copy and style-copy transfers                                     */
/* -------------------------------------------------------------------------- */

test('first Chaos entry copies profile independently without progression and source stays byte-identical', () => {
  const { store, base, head } = makeProfileFixture();
  const sourceBefore = canonicalJSON(store.getVersion(head.versionId));
  const result = copyProfileForSession({
    sourceStore: store,
    targetStore: store,
    sessionId: CHAOS_SESSION,
    sourceProfileId: PROFILE_ACADEMY,
    sourceVersionId: head.versionId,
    tick: 12,
  });
  assert.equal(result.ok, true, `${result.code} ${result.reason}`);
  assert.equal(result.status, SESSION_CODES.COPIED);
  assert.notEqual(result.profileId, PROFILE_ACADEMY);
  assert.equal(result.profileId, deriveChaosProfileId(CHAOS_SESSION));
  assert.notEqual(result.versionId, head.versionId);
  assert.equal(result.progressTransferred, false);
  assert.equal(result.sourceSegmentsTransferred, 0);
  assert.equal(result.segmentsCopied, 0);
  assert.equal(result.telemetryCopied, 0);
  assert.equal(result.dailyCopied, false);
  assert.equal(result.xpCopied, 0);
  assert.equal(result.economyCopied, false);
  assert.equal(result.recordsCopied, 0);
  assert.equal(result.rewardsCopied, 0);
  assert.equal(result.unlocksCopied, 0);
  assert.equal(result.version.provenance.origin, PROFILE_VALUE_ORIGINS.BASE);
  assert.equal(result.version.sourceCategory, 'BASE');
  assert.equal(result.version.parentVersionId, null);
  assert.equal(result.version.depth, 0);
  assert.deepEqual(result.version.sourceSegmentIds, []);
  assert.deepEqual(result.version.sourceInterventionIds, []);
  assert.equal(result.version.profileId, result.profileId);
  assert.equal(result.provenance.copiedFromProfileId, PROFILE_ACADEMY);
  assert.equal(result.provenance.copiedFromVersionId, head.versionId);
  assert.equal(result.provenance.copiedFromChecksum, head.checksum);
  assertCanonicalEqual(result.version.parameters, head.parameters);
  assert.equal(verifyProfileVersionChecksum(result.version).ok, true);
  assert.notEqual(result.checksum, head.checksum);

  // Source profile version bytes remain byte-identical and source history intact.
  assert.equal(canonicalJSON(store.getVersion('v1')), canonicalJSON(base));
  assert.equal(canonicalJSON(store.getVersion(head.versionId)), sourceBefore);

  // Second copy refuses overwrite/no-op; direction and progress fields refused.
  const again = copyProfileForSession({
    sourceStore: store,
    targetStore: store,
    sessionId: CHAOS_SESSION,
    sourceProfileId: PROFILE_ACADEMY,
    sourceVersionId: head.versionId,
  });
  assert.equal(again.ok, false);
  assert.equal(again.code, SESSION_CODES.PROFILE_COPY_TARGET_EXISTS);
  const reverse = copyProfileForSession({
    sourceStore: store,
    targetStore: store,
    sessionId: CHAOS_SESSION,
    sourceSessionKind: 'CHAOS',
    targetSessionKind: 'ACADEMY',
    sourceProfileId: result.profileId,
    sourceVersionId: result.versionId,
  });
  assert.equal(reverse.ok, false);
  assert.equal(reverse.code, SESSION_CODES.PROMOTION_REFUSED);
  const progressAttempt = copyProfileForSession({
    sourceStore: store,
    targetStore: store,
    sessionId: CHAOS_SESSION,
    sourceProfileId: PROFILE_ACADEMY,
    sourceVersionId: head.versionId,
    progress: { xpBalance: 999 },
  });
  assert.equal(progressAttempt.ok, false);
  assert.equal(progressAttempt.code, SESSION_CODES.PROGRESS_TRANSFER_REFUSED);
  const sameIdAttempt = copyProfileForSession({
    sourceStore: store,
    targetStore: store,
    sessionId: CHAOS_SESSION,
    sourceProfileId: PROFILE_ACADEMY,
    sourceVersionId: head.versionId,
    targetProfileId: PROFILE_ACADEMY,
  });
  assert.equal(sameIdAttempt.ok, false);
  assert.equal(sameIdAttempt.code, SESSION_CODES.PROFILE_COPY_TARGET_EXISTS);

  // Chaos edits only its copy; Academy edits do not alter Chaos copy either.
  const chaosEdit = store.derive(manualDelta(result.version, {
    profileVersionId: 'chaos-v2',
    interventionId: 'int-chaos-v2',
    newValue: 3,
  }));
  assert.equal(chaosEdit.ok, true, `${chaosEdit.code} ${chaosEdit.reason}`);
  assert.equal(store.getVersion(result.versionId).parameters.speed_delta_urban, 2);
  assert.equal(chaosEdit.version.parameters.speed_delta_urban, 3);
  const sourceAfterChaos = canonicalJSON(store.getVersion(head.versionId));
  assert.equal(sourceAfterChaos, sourceBefore);
  const academyEdit = store.derive(manualDelta(store.getVersion(head.versionId), {
    profileVersionId: 'v3',
    interventionId: 'int-academy-v3',
    newValue: 4,
  }));
  assert.equal(academyEdit.ok, true, `${academyEdit.code} ${academyEdit.reason}`);
  assert.equal(store.getVersion('chaos-v2').parameters.speed_delta_urban, 3);
  assert.equal(store.getVersion(result.versionId).parameters.speed_delta_urban, 2);
  assert.equal(store.getVersion(academyEdit.version.versionId).parameters.speed_delta_urban, 4);

  // Independent histories/checksums validate on their own.
  const academyHistory = store.getHistoryReport(PROFILE_ACADEMY, 'v3');
  assert.equal(academyHistory.ok, true);
  assert.equal(academyHistory.complete, true);
  assert.deepEqual(academyHistory.chain.map((v) => v.versionId), ['v1', 'v2', 'v3']);
  const chaosHistory = store.getHistoryReport(result.profileId, 'chaos-v2');
  assert.equal(chaosHistory.ok, true);
  assert.equal(chaosHistory.complete, true);
  assert.deepEqual(chaosHistory.chain.map((v) => v.versionId), [result.versionId, 'chaos-v2']);
  for (const version of [...academyHistory.chain, ...chaosHistory.chain]) {
    assert.equal(verifyProfileVersionChecksum(version).ok, true);
  }

  // Activation controllers pinned to each session profile refuse foreign
  // versions and stay independent (Chaos activation cannot activate Academy
  // and vice versa).
  const makeRegistry = (initialVersion) => {
    const states = new Map([['taxi-1', {
      tick: 20,
      controlMode: 'AUTO',
      appliedProfileVersion: initialVersion,
    }]]);
    return {
      list: () => [{ vehicleId: 'taxi-1' }],
      state: (vehicleId) => ({ ...states.get(vehicleId) }),
      updateState: (vehicleId, patch) => {
        const next = { ...states.get(vehicleId), ...patch };
        states.set(vehicleId, next);
        return { ...next };
      },
    };
  };
  const academyRegistry = makeRegistry(academyEdit.version.versionId);
  const chaosRegistry = makeRegistry('chaos-v2');
  const academyActivation = createActivationController({
    engineVersion: ENGINE,
    registry: academyRegistry,
    profileId: PROFILE_ACADEMY,
    initialTarget: { profileId: PROFILE_ACADEMY, versionId: academyEdit.version.versionId },
    initialTick: 20,
  });
  const chaosActivation = createActivationController({
    engineVersion: ENGINE,
    registry: chaosRegistry,
    profileId: result.profileId,
    initialTarget: { profileId: result.profileId, versionId: 'chaos-v2' },
    initialTick: 20,
  });
  const chaosForeign = chaosActivation.publish({
    profileId: PROFILE_ACADEMY,
    versionId: academyEdit.version.versionId,
    publishedAtTick: 20,
    activateAtTick: 21,
  });
  assert.equal(chaosForeign.ok, false);
  assert.equal(chaosForeign.code, PROFILE_REASONS.PROFILE_MISMATCH);
  const academyForeign = academyActivation.publish({
    profileId: result.profileId,
    versionId: 'chaos-v2',
    publishedAtTick: 20,
    activateAtTick: 21,
  });
  assert.equal(academyForeign.ok, false);
  assert.equal(academyForeign.code, PROFILE_REASONS.PROFILE_MISMATCH);
  const chaosNext = store.derive(manualDelta(store.getVersion('chaos-v2'), {
    profileVersionId: 'chaos-v3',
    interventionId: 'int-chaos-v3',
    newValue: 5,
  }));
  assert.equal(chaosNext.ok, true);
  const publishedChaos = chaosActivation.publish({
    version: chaosNext.version,
    publishedAtTick: 20,
    activateAtTick: 21,
  });
  assert.equal(publishedChaos.ok, true);
  const appliedChaos = chaosActivation.applyAt(21);
  assert.equal(appliedChaos.ok, true, `${appliedChaos.code} ${appliedChaos.reason}`);
  assert.deepEqual(chaosActivation.activeProfile(), { profileId: result.profileId, versionId: 'chaos-v3' });
  assert.deepEqual(academyActivation.activeProfile(), {
    profileId: PROFILE_ACADEMY,
    versionId: academyEdit.version.versionId,
  });
  assert.equal(store.getVersion('chaos-v3').parameters.speed_delta_urban, 5);
});

function createStyleBarrierFixture(store, activeVersionId) {
  const fleetStates = new Map([
    ['taxi-1', { tick: 0, controlMode: 'AUTO', appliedProfileVersion: activeVersionId }],
  ]);
  const registry = {
    list: () => [{ vehicleId: 'taxi-1' }],
    state: (vehicleId) => {
      const state = fleetStates.get(vehicleId);
      return state ? { ...state } : undefined;
    },
    updateState: (vehicleId, patch) => {
      const state = fleetStates.get(vehicleId);
      if (!state) throw new Error('missing vehicle');
      const next = { ...state, ...patch };
      fleetStates.set(vehicleId, next);
      return { ...next };
    },
  };
  const activation = createActivationController({
    engineVersion: ENGINE,
    registry,
    profileId: PROFILE_ACADEMY,
    initialTarget: { profileId: PROFILE_ACADEMY, versionId: activeVersionId },
    initialTick: 4,
  });
  let currentSegment = {
    segmentId: 'segment-0',
    profileId: PROFILE_ACADEMY,
    learningEpoch: 0,
    baseVersionId: activeVersionId,
    state: 'OPEN',
  };
  let segmentSequence = 0;
  const segmentCalls = { close: [], reopen: [], open: [] };
  const segments = {
    current: () => (currentSegment ? { ...currentSegment } : null),
    close(context) {
      segmentCalls.close.push({ ...context });
      currentSegment = null;
      return { ok: true, segmentId: context.segmentId, reason: context.reason, tick: context.tick };
    },
    reopen(segment, context) {
      segmentCalls.reopen.push({ segmentId: segment.segmentId, context: { ...context } });
      currentSegment = { ...segment };
      return { ...segment };
    },
    open(context) {
      segmentCalls.open.push({ ...context });
      segmentSequence += 1;
      currentSegment = {
        segmentId: `segment-${segmentSequence}`,
        tick: context.tick,
        profileId: context.profileId,
        learningEpoch: context.learningEpoch,
        baseVersionId: context.baseVersionId,
        state: 'OPEN',
      };
      return { ...currentSegment };
    },
  };
  const physicalState = { vehicles: { 'taxi-1': { x: 1, z: 2, speed: 3, heading: 0.5 } } };
  const physical = { snapshot: () => canonicalClone(physicalState) };
  const jobCalls = [];
  const jobs = {
    cancelGeneration: (context) => {
      jobCalls.push({ ...context });
      return { ok: true, cancelled: 1 };
    },
  };
  const barrier = createProfileBarrier({
    store,
    activation,
    segments,
    physical,
    jobs,
    engineVersion: ENGINE,
    profileId: PROFILE_ACADEMY,
    baseVersionId: activeVersionId,
    activeVersionId,
    learningEpoch: 0,
  });
  return { barrier, activation, segmentCalls, jobCalls, physicalState };
}

test('explicit style copy Chaos->Academy validates checksum, uses barrier and transfers zero progress', () => {
  const { store, head } = makeProfileFixture();
  const proxy = copyProfileForSession({
    sourceStore: store,
    targetStore: store,
    sessionId: CHAOS_SESSION,
    sourceProfileId: PROFILE_ACADEMY,
    sourceVersionId: head.versionId,
    tick: 5,
  });
  assert.equal(proxy.ok, true);
  const chaosStyle = store.derive(manualDelta(proxy.version, {
    profileVersionId: 'chaos-style-v2',
    interventionId: 'int-chaos-style-v2',
    newValue: 3,
  }));
  assert.equal(chaosStyle.ok, true);
  const chaosBefore = canonicalJSON(store.getVersion(chaosStyle.version.versionId));
  const { barrier, segmentCalls, jobCalls } = createStyleBarrierFixture(store, head.versionId);

  const baseRequest = {
    sourceStore: store,
    targetStore: store,
    sourceSessionKind: 'CHAOS',
    targetSessionKind: 'ACADEMY',
    sourceProfileId: proxy.profileId,
    sourceVersionId: chaosStyle.version.versionId,
    targetProfileId: PROFILE_ACADEMY,
    barrier,
    tick: 10,
  };
  const pending = transferStyleToAcademy(baseRequest);
  assert.equal(pending.ok, true, `${pending.code} ${pending.reason}`);
  assert.equal(pending.status, 'PENDING');
  assert.equal(pending.pending, true);
  assert.equal(pending.transfer.progressTransferred, false);
  assert.equal(pending.transfer.xpTransferred, 0);
  assert.equal(pending.transfer.dailyTransferred, 0);
  assert.equal(pending.transfer.campaignTransferred, 0);
  assert.equal(pending.transfer.checkpointsTransferred, 0);
  assert.equal(pending.transfer.recordsTransferred, 0);
  assert.equal(pending.transfer.unlocksTransferred, 0);
  assert.equal(pending.transfer.segmentsTransferred, 0);
  assert.equal(segmentCalls.close.length, 0);
  assert.equal(barrier.getState().learningEpoch, 0);
  const committed = transferStyleToAcademy({ ...baseRequest, tick: 11 });
  assert.equal(committed.ok, true, `${committed.code} ${committed.reason}`);
  assert.equal(committed.status, 'COMMITTED');
  assert.equal(committed.committed, true);
  assert.equal(committed.learningEpoch, 1);
  assert.equal(barrier.getState().learningEpoch, 1);
  assert.equal(segmentCalls.close.length, 1);
  assert.equal(segmentCalls.open.length, 1);
  assert.equal(jobCalls.length, 1);
  assert.equal(committed.transfer.progressTransferred, false);
  assert.equal(committed.transfer.xpTransferred, 0);
  assert.equal(committed.transfer.segmentsTransferred, 0);
  assert.equal(committed.transfer.economyTransferred, 0);
  assert.notEqual(committed.versionId, head.versionId);
  assert.equal(committed.profileId, PROFILE_ACADEMY);
  const imported = store.getVersion(committed.versionId);
  assert.equal(imported.parameters.speed_delta_urban, 3);
  assert.equal(imported.provenance.origin, PROFILE_VALUE_ORIGINS.IMPORTED);
  assert.equal(verifyProfileVersionChecksum(imported).ok, true);
  assert.equal(canonicalJSON(store.getVersion(chaosStyle.version.versionId)), chaosBefore);

  // Refusals: any progress field, reverse direction, same profile, bad checksum.
  const progressAttempt = transferStyleToAcademy({ ...baseRequest, xp: 500 });
  assert.equal(progressAttempt.ok, false);
  assert.equal(progressAttempt.code, SESSION_CODES.PROGRESS_TRANSFER_REFUSED);
  const reverse = transferStyleToAcademy({ ...baseRequest, sourceSessionKind: 'ACADEMY', targetSessionKind: 'CHAOS' });
  assert.equal(reverse.ok, false);
  assert.equal(reverse.code, SESSION_CODES.PROMOTION_REFUSED);
  const sameProfile = transferStyleToAcademy({
    ...baseRequest,
    sourceProfileId: PROFILE_ACADEMY,
    sourceVersionId: head.versionId,
  });
  assert.equal(sameProfile.ok, false);
  assert.equal(sameProfile.code, SESSION_CODES.PROMOTION_REFUSED);
  const copyBack = copyProfileForSession({
    sourceStore: store,
    targetStore: store,
    sessionId: CHAOS_SESSION,
    sourceSessionKind: 'CHAOS',
    targetSessionKind: 'ACADEMY',
    sourceProfileId: proxy.profileId,
    sourceVersionId: chaosStyle.version.versionId,
  });
  assert.equal(copyBack.ok, false);
  assert.equal(copyBack.code, SESSION_CODES.PROMOTION_REFUSED);
});

/* -------------------------------------------------------------------------- */
/* Coordinator fixture over real repository and real domains                  */
/* -------------------------------------------------------------------------- */

function createSessionDomains({ sessionId, sessionKind, playerId, initialXpMicro = 0, openSegment = true }) {
  const progress = createPlayerProgress({ playerId });
  if (initialXpMicro > 0) {
    const credited = progress.creditDaily({
      instanceId: `${sessionKind}-initial`,
      kind: 'XP',
      status: 'GRANTED',
      amountMicroXp: initialXpMicro,
      tick: 1,
    });
    assert.equal(credited.ok, true, `creditDaily failed: ${credited.code}`);
  }
  const daily = createDailyMissions({ playerId });
  const campaign = createCampaign({});
  const tutorial = createTutorial();
  const challenges = createChallengeDirector({ playerId, seed: 20261217 });
  const economyClock = createEconomyClock({ startTick: 0 });
  const economyTariff = createTariffProgram({ tick: 0 });
  const economyLedger = createSettlementLedger({ tariff: economyTariff, tick: 0 });
  const economyReviews = createReviewStore({ tick: 0 });
  const kpi = createKpiStore({ tick: 0 });
  const companyFinance = createCompanyFinanceLedger({ tick: 0 });
  const settings = createSettings({ playerId });
  const segments = createSegmentLedger({ maxRetained: 8 });
  if (openSegment) {
    const opened = segments.openSegment({
      sessionId,
      worldEpoch: 0,
      playerId,
      profileId: sessionKind === 'ACADEMY' ? PROFILE_ACADEMY : 'profile:chaos-copy',
      learningEpoch: 0,
      baseVersionId: sessionKind === 'ACADEMY' ? 'v2' : 'chaos-v1',
      vehicleId: 'vehicle:hero:0',
      incarnation: 0,
      classId: 'sedan',
      inputSource: 'PLAYER',
      mode: 'MANUAL',
      learningEligible: false,
      engineVersion: ENGINE,
      mapVersion: VERSIONS.map,
      catalogVersion: 'catalog-v1',
      controlPreferencesVersion: 'prefs-v1',
      openTick: 0,
    });
    assert.equal(opened.ok, true, `segment open failed: ${opened.reason}`);
  }
  const telemetry = createTickRecorder({
    maxSamples: 64,
    maxSegments: 4,
    anchorTick: 0,
    sampleCadenceTicks: 6,
  });
  const modes = createControlAuthority({
    sessionId,
    worldEpoch: 0,
    learningEpoch: 0,
    startTick: 0,
    vehicles: [{ vehicleId: 'vehicle:hero:0', classId: 'sedan', playerId }],
  });
  modes.step(0);
  return {
    progress,
    daily,
    campaign,
    tutorial,
    challenges,
    economyClock,
    economyTariff,
    economyLedger,
    economyReviews,
    kpi,
    companyFinance,
    settings,
    segments,
    telemetry,
    modes,
  };
}

function createSessionWorld(sessionId, sessionKind, profileId, activeVersionId, options = {}) {
  const world = {
    sessionId,
    sessionKind,
    profileId,
    activeVersionId,
    hero: { x: sessionKind === 'ACADEMY' ? -3 : 10, z: sessionKind === 'ACADEMY' ? 68 : 20, yaw: 0, speed: 0 },
    paused: false,
    mode: 'MANUAL',
    inputReleased: false,
    input: { gas: sessionKind === 'ACADEMY' ? 1 : 0, brake: 0, turn: 0, handbrake: 0 },
    launchCount: 0,
    segmentCloses: 0,
    jobs: [],
    decorObjects: [
      {
        objectId: `decor:${sessionKind}:cone`,
        archetype: DECOR_ARCHETYPES.CONE,
        state: DECOR_STATES.INTACT,
        x: sessionKind === 'ACADEMY' ? 1 : 5,
        y: 0,
        z: sessionKind === 'ACADEMY' ? 2 : 6,
        yaw: 0,
        damage: 0,
      },
    ],
    domains: createSessionDomains({
      sessionId,
      sessionKind,
      playerId: PLAYER_ID,
      initialXpMicro: options.initialXpMicro ?? 0,
      openSegment: options.openSegment !== false,
    }),
  };
  return world;
}

function makeSessionDef(world, profileStore) {
  return {
    sessionId: world.sessionId,
    sessionKind: world.sessionKind,
    profileId: world.profileId,
    activeVersionId: world.activeVersionId,
    worldEpoch: 0,
    learningEpoch: 0,
    economyEpoch: 0,
    tick: 0,
    captureSlots(tick, context) {
      const d = world.domains;
      const versions = profileStore.listVersions(world.profileId).map((version) => canonicalClone(version));
      const decor = buildDecorSnapshot({
        sessionId: world.sessionId,
        sessionKind: world.sessionKind,
        worldEpoch: context.worldEpoch,
        generation: Math.max(1, context.worldEpoch + 1),
        tick,
        objects: world.decorObjects,
      });
      if (!decor.ok) throw new Error(`decor build failed: ${decor.reason}`);
      return {
        settings: d.settings.snapshot(),
        profiles: {
          version: '296-profiles-v1',
          profileId: world.profileId,
          engineVersion: ENGINE,
          activeVersionId: context.activeVersionId,
          baseVersionId: versions.length > 0 ? versions[0].versionId : context.activeVersionId,
          learningEpoch: context.learningEpoch,
          versions,
        },
        segments: d.segments.snapshot(),
        telemetry: d.telemetry.snapshot(),
        modes: d.modes.snapshot(),
        fleetActors: {
          version: '310-fleet-actors-v1',
          sessionId: world.sessionId,
          tick,
          actors: [],
          playerSeat: null,
          selectedVehicleId: null,
        },
        taxiService: {
          version: '321-live-taxi-service-v1',
          tick,
          activeRides: [],
          stats: { activeRides: 0, revenueMinorUnits: 0 },
        },
        economyClock: d.economyClock.snapshot(),
        economyTariff: d.economyTariff.snapshot(),
        economyLedger: d.economyLedger.snapshot(),
        economyReviews: d.economyReviews.snapshot(),
        kpi: d.kpi.snapshot(),
        companyFinance: d.companyFinance.snapshot(),
        missions: null,
        progress: d.progress.snapshot(),
        daily: d.daily.snapshot(),
        challenges: d.challenges.snapshot(),
        campaign: d.campaign.snapshot(),
        tutorial: d.tutorial.snapshot(),
        jobs: { version: '340-checkpoint-jobs-v1', jobs: [] },
        world: {
          version: '340-checkpoint-world-v1',
          sessionId: world.sessionId,
          sessionKind: world.sessionKind,
          tick,
          hero: canonicalClone(world.hero),
          paused: world.paused,
          mode: world.mode,
        },
        decor: decor.snapshot,
      };
    },
    restoreSlot(slot, snapshot) {
      const d = world.domains;
      const restoreWith = (factory, targetKey) => {
        const fresh = factory();
        const restored = fresh.restore(snapshot);
        if (!restored || restored.ok === false) {
          return { ok: false, code: restored?.reason ?? SESSION_CODES.RESTORE_FAILED, reason: 'RESTORE_REJECTED' };
        }
        d[targetKey] = fresh;
        return { ok: true };
      };
      switch (slot) {
        case 'settings': {
          const outcome = restoreSettingsSnapshot(d.settings, snapshot, { playerId: PLAYER_ID });
          return { ok: outcome.ok, code: outcome.code, reason: outcome.reason };
        }
        case 'progress':
          return restoreWith(() => createPlayerProgress({ playerId: PLAYER_ID }), 'progress');
        case 'daily':
          return restoreWith(() => createDailyMissions({ playerId: PLAYER_ID }), 'daily');
        case 'campaign':
          return restoreWith(() => createCampaign({}), 'campaign');
        case 'tutorial':
          return restoreWith(() => createTutorial(), 'tutorial');
        case 'challenges':
          return restoreWith(() => createChallengeDirector({ playerId: PLAYER_ID, seed: 20261217 }), 'challenges');
        case 'economyClock':
          return restoreWith(() => createEconomyClock({ startTick: 0 }), 'economyClock');
        case 'economyTariff':
          return restoreWith(() => createTariffProgram({ tick: 0 }), 'economyTariff');
        case 'economyLedger': {
          const fresh = createSettlementLedger({ tariff: createTariffProgram({ tick: 0 }), tick: 0 });
          const restored = fresh.restore(snapshot);
          if (!restored || restored.ok === false) return { ok: false, reason: 'LEDGER_RESTORE_FAILED' };
          d.economyLedger = fresh;
          return { ok: true };
        }
        case 'economyReviews':
          return restoreWith(() => createReviewStore({ tick: 0 }), 'economyReviews');
        case 'kpi':
          return restoreWith(() => createKpiStore({ tick: 0 }), 'kpi');
        case 'companyFinance':
          return restoreWith(() => createCompanyFinanceLedger({ tick: 0 }), 'companyFinance');
        case 'segments':
          return restoreWith(() => createSegmentLedger({ maxRetained: 8 }), 'segments');
        case 'telemetry':
          return restoreWith(() => createTickRecorder({
            maxSamples: 64,
            maxSegments: 4,
            anchorTick: 0,
            sampleCadenceTicks: 6,
          }), 'telemetry');
        case 'decor':
          if (snapshot !== null && snapshot !== undefined) {
            const checked = validateDecorSnapshot(snapshot, {
              sessionId: world.sessionId,
              sessionKind: world.sessionKind,
            });
            if (!checked.ok) return { ok: false, code: checked.code, reason: checked.reason };
            world.decorObjects = canonicalClone(snapshot.objects);
          }
          return { ok: true };
        case 'world':
          if (snapshot && typeof snapshot === 'object') {
            world.hero = canonicalClone(snapshot.hero);
            world.paused = snapshot.paused === true;
            world.mode = typeof snapshot.mode === 'string' ? snapshot.mode : world.mode;
          }
          return { ok: true };
        case 'profiles':
        case 'modes':
        case 'fleetActors':
        case 'taxiService':
        case 'missions':
        case 'jobs':
          return { ok: true };
        default:
          return { ok: true };
      }
    },
    closeSegment(tick) {
      const open = world.domains.segments.getOpenSegment();
      if (!open) return { ok: true, hadOpen: false, segment: null };
      const snapshot = world.domains.segments.snapshot();
      const closed = world.domains.segments.closeSegment('SESSION_CHANGE', tick);
      if (!closed.ok) return { ok: false, reason: closed.reason };
      world.segmentCloses += 1;
      return {
        ok: true,
        hadOpen: true,
        segment: closed.segment,
        undo: () => {
          const restored = world.domains.segments.restore(snapshot);
          if (!restored.ok) throw new Error('segment undo failed');
          world.segmentCloses -= 1;
        },
      };
    },
    invalidateJobs(info) {
      const invalidatedJobIds = [];
      for (const job of world.jobs) {
        const status = job.state;
        if (status !== 'QUEUED' && status !== 'RUNNING' && status !== 'PENDING' && status !== 'ACTIVE') continue;
        if (job.sessionId !== undefined && job.sessionId !== info.sessionId) continue;
        job.state = 'INVALIDATED';
        job.invalidatedAtTick = info.tick;
        job.invalidatedBy = info.reason;
        invalidatedJobIds.push(job.jobId);
      }
      return { ok: true, cancelled: invalidatedJobIds.length, invalidatedJobIds };
    },
    listJobs() {
      return world.jobs.map((job) => canonicalClone(job));
    },
    launch(info) {
      world.launchCount += 1;
      world.paused = info.launch.paused;
      world.mode = info.launch.mode;
      world.inputReleased = info.launch.inputReleased;
      world.input = { gas: 0, brake: 0, turn: 0, handbrake: 0 };
    },
    fingerprint() {
      const d = world.domains;
      return {
        progress: d.progress.snapshot(),
        daily: d.daily.snapshot(),
        campaign: d.campaign.snapshot(),
        challenges: d.challenges.snapshot(),
        economyClock: d.economyClock.snapshot(),
        economyTariff: d.economyTariff.snapshot(),
        economyLedger: d.economyLedger.snapshot(),
        economyReviews: d.economyReviews.snapshot(),
        kpi: d.kpi.snapshot(),
        companyFinance: d.companyFinance.snapshot(),
      };
    },
  };
}

async function createCoordinatorFixture(options = {}) {
  const { repository } = await openRepository();
  const { store, head } = makeProfileFixture();
  const copy = copyProfileForSession({
    sourceStore: store,
    targetStore: store,
    sessionId: CHAOS_SESSION,
    sourceProfileId: PROFILE_ACADEMY,
    sourceVersionId: head.versionId,
    tick: 5,
  });
  assert.equal(copy.ok, true);
  const academyWorld = createSessionWorld(
    ACADEMY_SESSION,
    'ACADEMY',
    PROFILE_ACADEMY,
    head.versionId,
    { initialXpMicro: options.academyInitialXpMicro ?? 100_000_000, openSegment: true },
  );
  const chaosWorld = createSessionWorld(
    CHAOS_SESSION,
    'CHAOS',
    copy.profileId,
    copy.versionId,
    { initialXpMicro: 0, openSegment: true },
  );
  const registry = createProtectedFactRegistry();
  const coordinator = createSessionCoordinator({
    repository,
    playerId: PLAYER_ID,
    versions: VERSIONS,
    protectedFactsRegistry: registry,
    sessions: {
      ACADEMY: makeSessionDef(academyWorld, store),
      CHAOS: makeSessionDef(chaosWorld, store),
    },
    initialActiveKind: 'ACADEMY',
  });
  return {
    repository,
    registry,
    coordinator,
    academyWorld,
    chaosWorld,
    store,
    copy,
    academyProfileId: PROFILE_ACADEMY,
    chaosProfileId: copy.profileId,
    academyVersionId: head.versionId,
    chaosVersionId: copy.versionId,
  };
}

/* -------------------------------------------------------------------------- */
/* 20 transitions and orphan audits                                           */
/* -------------------------------------------------------------------------- */

test('20 ACADEMY<->CHAOS transitions preserve Academy progress fingerprint and leave no orphan checkpoints/jobs/decor', async () => {
  const fixture = await createCoordinatorFixture();
  const {
    coordinator, repository, academyWorld, chaosWorld,
  } = fixture;
  const initialLaunch = coordinator.readModel().launch;
  assert.deepEqual(initialLaunch, { ...SESSION_SWITCH_LAUNCH });

  const initialAcademyFingerprint = coordinator.fingerprint('ACADEMY');
  assert.equal(initialAcademyFingerprint.ok, true);
  const initialProgressCanonical = canonicalJSON(academyWorld.domains.progress.snapshot());
  const initialXp = academyWorld.domains.progress.xpBalance;
  assert.equal(initialXp, 100_000_000);
  assert.equal(chaosWorld.domains.progress.xpBalance, 0);

  // Seed jobs in both sessions; old sessions' jobs must be invalidated.
  const academyJob0 = {
    jobId: 'job:academy:0',
    sessionId: ACADEMY_SESSION,
    sessionKind: 'ACADEMY',
    worldEpoch: 0,
    learningEpoch: 0,
    state: 'QUEUED',
  };
  const chaosJob0 = {
    jobId: 'job:chaos:0',
    sessionId: CHAOS_SESSION,
    sessionKind: 'CHAOS',
    worldEpoch: 0,
    learningEpoch: 0,
    state: 'QUEUED',
  };
  academyWorld.jobs.push(canonicalClone(academyJob0));
  chaosWorld.jobs.push(canonicalClone(chaosJob0));

  const transitions = [];
  let target = 'CHAOS';
  for (let index = 0; index < 20; index += 1) {
    const tick = 100 + index * 12;
    const before = coordinator.readModel();
    const otherWorld = before.activeSessionKind === 'ACADEMY' ? chaosWorld : academyWorld;
    const launchBefore = otherWorld.launchCount;
    const result = await coordinator.switchSession(target, { tick });
    assert.equal(result.ok, true, `transition ${index} failed: ${result.code} ${result.reason}`);
    assert.equal(result.status, SESSION_CODES.SWITCHED);
    assert.equal(result.previousSessionKind, before.activeSessionKind);
    assert.equal(result.activeSessionKind, target);
    assert.deepEqual(result.launch, { ...SESSION_SWITCH_LAUNCH });
    assert.equal(result.rewardsReapplied, 0);
    assert.equal(result.offlineTicksCredited, 0);
    assert.equal(result.checkpointsCommitted, 1);
    assert.equal(result.restoredTarget, index > 0);
    assert.equal(otherWorld.launchCount, launchBefore + 1);
    const after = coordinator.readModel();
    assert.equal(after.activeSessionKind, target);
    assert.equal(after.launch.paused, true);
    assert.equal(after.launch.mode, 'AUTO');
    assert.equal(after.launch.inputReleased, true);
    assert.equal(after.transitions, index + 1);
    assert.deepEqual(after.sessions[target].capabilities, after.sessions[before.activeSessionKind].capabilities);
    transitions.push({
      tick,
      previous: result.previousSessionKind,
      active: result.activeSessionKind,
      generation: result.checkpoint.generation,
      sessionId: result.checkpoint.sessionId,
      restored: result.restoredTarget,
    });
    target = result.previousSessionKind;
  }

  // Ended back on ACADEMY after even number of transitions.
  assert.equal(coordinator.activeSessionKind, 'ACADEMY');
  assert.equal(coordinator.readModel().activeSessionId, ACADEMY_SESSION);

  // Generation order strictly increasing, one row per transition, no orphans.
  const generations = transitions.map((entry) => entry.generation);
  for (let index = 1; index < generations.length; index += 1) {
    assert.ok(generations[index] > generations[index - 1], 'checkpoint generations must be ordered');
  }
  const rows = await repository.getAll('checkpoints');
  assert.equal(rows.length, 20);
  const audit = await coordinator.audit();
  assert.equal(audit.ok, true, JSON.stringify(audit));
  assert.equal(audit.status, 'CLEAN');
  assert.equal(audit.checkpointsTotal, 20);
  assert.equal(audit.checkpointsBySession.ACADEMY, 10);
  assert.equal(audit.checkpointsBySession.CHAOS, 10);
  assert.deepEqual(audit.orphanCheckpoints, []);
  assert.deepEqual(audit.orphanJobs, []);
  assert.deepEqual(audit.orphanDecor, []);

  // No old pending jobs remain; both first jobs were invalidated on their
  // respective first leaves and stayed invalidated.
  assert.equal(academyWorld.jobs[0].state, 'INVALIDATED');
  assert.equal(chaosWorld.jobs[0].state, 'INVALIDATED');
  assert.equal(academyWorld.jobs.filter((job) => job.state === 'QUEUED').length, 0);
  assert.equal(chaosWorld.jobs.filter((job) => job.state === 'QUEUED').length, 0);

  // Academy progress fingerprint/bytes and XP unchanged; Chaos got no XP.
  const finalAcademyFingerprint = coordinator.fingerprint('ACADEMY');
  assert.equal(finalAcademyFingerprint.ok, true);
  assert.equal(finalAcademyFingerprint.digest, initialAcademyFingerprint.digest);
  assert.equal(finalAcademyFingerprint.canonical, initialAcademyFingerprint.canonical);
  assert.equal(canonicalJSON(academyWorld.domains.progress.snapshot()), initialProgressCanonical);
  assert.equal(academyWorld.domains.progress.xpBalance, initialXp);
  assert.equal(chaosWorld.domains.progress.xpBalance, 0);

  // Single active world; old-epoch Academy job is a late result after return.
  const activeMarker = coordinator.readModel();
  assert.equal(activeMarker.activeSessionKind, 'ACADEMY');
  const lateAcademy = coordinator.acceptJobResult(academyJob0);
  assert.equal(lateAcademy.ok, false);
  assert.equal(lateAcademy.code, SESSION_CODES.LATE_RESULT);
  assert.equal(lateAcademy.reason, 'STALE_EPOCH');
  const lateChaos = coordinator.acceptJobResult(chaosJob0);
  assert.equal(lateChaos.ok, false);
  assert.equal(lateChaos.code, SESSION_CODES.LATE_RESULT);
  assert.equal(lateChaos.reason, 'FOREIGN_SESSION');
  const currentJob = {
    jobId: 'job:academy:current',
    sessionId: ACADEMY_SESSION,
    sessionKind: 'ACADEMY',
    worldEpoch: activeMarker.sessions.ACADEMY.worldEpoch,
    learningEpoch: activeMarker.sessions.ACADEMY.learningEpoch,
  };
  assert.equal(coordinator.acceptJobResult(currentJob).ok, true);

  // Deterministic replay: run the same 20 transitions on a fresh fixture and
  // compare the complete transition transcript + audit.
  const second = await createCoordinatorFixture();
  const academyFp2 = second.coordinator.fingerprint('ACADEMY');
  let target2 = 'CHAOS';
  const transcript2 = [];
  for (let index = 0; index < 20; index += 1) {
    const result = await second.coordinator.switchSession(target2, { tick: 100 + index * 12 });
    assert.equal(result.ok, true);
    transcript2.push({
      tick: 100 + index * 12,
      previous: result.previousSessionKind,
      active: result.activeSessionKind,
      generation: result.checkpoint.generation,
      sessionId: result.checkpoint.sessionId,
      restored: result.restoredTarget,
    });
    target2 = result.previousSessionKind;
  }
  assert.deepEqual(transcript2, transitions);
  assert.equal(second.coordinator.fingerprint('ACADEMY').digest, academyFp2.digest);
  assert.equal(academyFp2.digest, initialAcademyFingerprint.digest);
  assert.equal((await second.coordinator.audit()).ok, true);
});

/* -------------------------------------------------------------------------- */
/* Commit failure rollback                                                    */
/* -------------------------------------------------------------------------- */

test('failed switch commit returns SAVE_FAILED and leaves world, input, segment, active session, epochs, jobs and rows unchanged', async () => {
  const fixture = await createCoordinatorFixture();
  const { coordinator, repository, academyWorld, chaosWorld } = fixture;
  const rowsBefore = await repository.getAll('checkpoints');
  const modelBefore = coordinator.readModel();
  const academyFingerprintBefore = coordinator.fingerprint('ACADEMY');
  const worldBefore = canonicalJSON({
    hero: academyWorld.hero,
    paused: academyWorld.paused,
    mode: academyWorld.mode,
    input: academyWorld.input,
    inputReleased: academyWorld.inputReleased,
    pausedCoordinator: modelBefore.launch.paused,
    inputReleasedCoordinator: modelBefore.launch.inputReleased,
    activeKind: modelBefore.activeSessionKind,
    epochs: {
      worldEpoch: modelBefore.sessions.ACADEMY.worldEpoch,
      learningEpoch: modelBefore.sessions.ACADEMY.learningEpoch,
      economyEpoch: modelBefore.sessions.ACADEMY.economyEpoch,
    },
  });
  const segmentBefore = canonicalJSON(academyWorld.domains.segments.snapshot());
  const pendingJob = {
    jobId: 'job:academy:keep',
    sessionId: ACADEMY_SESSION,
    sessionKind: 'ACADEMY',
    worldEpoch: 0,
    learningEpoch: 0,
    state: 'QUEUED',
  };
  academyWorld.jobs.push(canonicalClone(pendingJob));
  const chaosLaunchBefore = chaosWorld.launchCount;

  const failed = await coordinator.switchSession('CHAOS', { tick: 500, crashAt: 'beforeCommit' });
  assert.equal(failed.ok, false);
  assert.equal(failed.status, SESSION_CODES.SAVE_FAILED);
  assert.equal(failed.code, SESSION_CODES.SAVE_FAILED);
  assert.equal(failed.rolledBack, true);
  assert.equal(failed.wroteCheckpoint, false);
  assert.equal(failed.activeSessionKind, 'ACADEMY');
  assert.equal(failed.activeSessionId, ACADEMY_SESSION);
  assert.equal(failed.segmentRestored, true);

  const rowsAfter = await repository.getAll('checkpoints');
  assert.equal(rowsAfter.length, rowsBefore.length);
  assert.equal(canonicalJSON(rowsAfter), canonicalJSON(rowsBefore));
  const modelAfter = coordinator.readModel();
  assert.equal(modelAfter.activeSessionKind, 'ACADEMY');
  assert.equal(modelAfter.switching, false);
  assert.equal(modelAfter.transitions, 0);
  assert.deepEqual(modelAfter.launch, modelBefore.launch);
  assert.equal(
    canonicalJSON({
      hero: academyWorld.hero,
      paused: academyWorld.paused,
      mode: academyWorld.mode,
      input: academyWorld.input,
      inputReleased: academyWorld.inputReleased,
      pausedCoordinator: modelAfter.launch.paused,
      inputReleasedCoordinator: modelAfter.launch.inputReleased,
      activeKind: modelAfter.activeSessionKind,
      epochs: {
        worldEpoch: modelAfter.sessions.ACADEMY.worldEpoch,
        learningEpoch: modelAfter.sessions.ACADEMY.learningEpoch,
        economyEpoch: modelAfter.sessions.ACADEMY.economyEpoch,
      },
    }),
    worldBefore,
  );
  assert.equal(canonicalJSON(academyWorld.domains.segments.snapshot()), segmentBefore);
  assert.equal(academyWorld.jobs[0].state, 'QUEUED');
  assert.equal(chaosWorld.launchCount, chaosLaunchBefore);
  assert.equal(coordinator.fingerprint('ACADEMY').digest, academyFingerprintBefore.digest);

  // Failed capture/crash leaves no checkpoint row; a retry succeeds cleanly.
  const retried = await coordinator.switchSession('CHAOS', { tick: 506 });
  assert.equal(retried.ok, true, `${retried.code} ${retried.reason}`);
  assert.equal(retried.activeSessionKind, 'CHAOS');
  assert.equal(retried.restoredTarget, false);
  assert.equal((await repository.getAll('checkpoints')).length, 1);
  assert.equal(academyWorld.jobs[0].state, 'INVALIDATED');
  assert.equal(coordinator.readModel().sessions.ACADEMY.worldEpoch, 1);
  assert.equal(coordinator.readModel().sessions.ACADEMY.learningEpoch, 1);
  assert.equal(chaosWorld.paused, true);
  assert.equal(chaosWorld.mode, 'AUTO');
  assert.equal(chaosWorld.inputReleased, true);
  assert.equal((await coordinator.audit()).ok, true);
});

/* -------------------------------------------------------------------------- */
/* Job/epoch invalidation and foreign late results                            */
/* -------------------------------------------------------------------------- */

test('session switch invalidates old-session/old-epoch jobs and rejects foreign late results', async () => {
  const fixture = await createCoordinatorFixture();
  const { coordinator, academyWorld, chaosWorld } = fixture;
  const academyJob = {
    jobId: 'job:academy:pending',
    sessionId: ACADEMY_SESSION,
    sessionKind: 'ACADEMY',
    worldEpoch: 0,
    learningEpoch: 0,
    state: 'QUEUED',
  };
  const chaosJob = {
    jobId: 'job:chaos:pending',
    sessionId: CHAOS_SESSION,
    sessionKind: 'CHAOS',
    worldEpoch: 0,
    learningEpoch: 0,
    state: 'QUEUED',
  };
  academyWorld.jobs.push(canonicalClone(academyJob));
  chaosWorld.jobs.push(canonicalClone(chaosJob));

  const toChaos = await coordinator.switchSession('CHAOS', { tick: 200 });
  assert.equal(toChaos.ok, true);
  assert.equal(toChaos.invalidatedJobs.cancelled, 1);
  assert.deepEqual(toChaos.invalidatedJobIds, ['job:academy:pending']);
  assert.equal(academyWorld.jobs[0].state, 'INVALIDATED');
  assert.equal(chaosWorld.jobs[0].state, 'QUEUED');
  assert.equal(coordinator.acceptJobResult(academyJob).reason, 'FOREIGN_SESSION');
  assert.equal(coordinator.acceptJobResult(chaosJob).ok, true);

  const toAcademy = await coordinator.switchSession('ACADEMY', { tick: 212 });
  assert.equal(toAcademy.ok, true);
  assert.deepEqual(toAcademy.invalidatedJobIds, ['job:chaos:pending']);
  assert.equal(chaosWorld.jobs[0].state, 'INVALIDATED');
  assert.equal(academyWorld.jobs[0].state, 'INVALIDATED');
  assert.equal(coordinator.readModel().sessions.ACADEMY.worldEpoch, 1);
  assert.equal(coordinator.readModel().sessions.ACADEMY.learningEpoch, 1);
  assert.equal(coordinator.readModel().sessions.CHAOS.worldEpoch, 1);
  assert.equal(coordinator.readModel().sessions.CHAOS.learningEpoch, 1);

  // Returning to Academy with old-epoch job identity is a late result.
  const late = coordinator.acceptJobResult(academyJob);
  assert.equal(late.ok, false);
  assert.equal(late.code, SESSION_CODES.LATE_RESULT);
  assert.equal(late.reason, 'STALE_EPOCH');
  assert.equal(late.late, true);

  // A job that claims the active identity but mismatched learning epoch fails.
  const staleLearning = coordinator.acceptJobResult({
    ...academyJob,
    jobId: 'job:academy:stale-learning',
    worldEpoch: 1,
    learningEpoch: 0,
  });
  assert.equal(staleLearning.ok, false);
  assert.equal(staleLearning.code, SESSION_CODES.LATE_RESULT);
  assert.equal(staleLearning.reason, 'STALE_EPOCH');

  // An explicit invalidated job id is rejected even if identity looks current.
  const invalidatedId = coordinator.acceptJobResult({
    ...academyJob,
    jobId: 'job:chaos:pending',
    sessionId: ACADEMY_SESSION,
    sessionKind: 'ACADEMY',
    worldEpoch: 1,
    learningEpoch: 1,
  });
  assert.equal(invalidatedId.ok, false);
  assert.equal(invalidatedId.reason, 'INVALIDATED_JOB');

  // Pure validator agrees with coordinator.
  const marker = coordinator.readModel().sessions.ACADEMY;
  assert.equal(validateSessionJobResult({
    ...academyJob,
    worldEpoch: marker.worldEpoch,
    learningEpoch: marker.learningEpoch,
  }, marker).ok, true);
  assert.equal(validateSessionJobResult({
    ...academyJob,
    sessionId: CHAOS_SESSION,
    sessionKind: 'CHAOS',
  }, marker).code, SESSION_CODES.LATE_RESULT);

  // No pending jobs remain in either session; audit still clean.
  assert.equal(academyWorld.jobs.filter((job) => job.state === 'QUEUED').length, 0);
  assert.equal(chaosWorld.jobs.filter((job) => job.state === 'QUEUED').length, 0);
  const audit = await coordinator.audit();
  assert.equal(audit.ok, true, JSON.stringify(audit));
});

/* -------------------------------------------------------------------------- */
/* Coordinator boundary / late switch guards                                  */
/* -------------------------------------------------------------------------- */

test('coordinator enforces tick boundary, same-session no-op, concurrency guard and target preflight', async () => {
  const fixture = await createCoordinatorFixture();
  const { coordinator, repository } = fixture;
  const rowsBefore = await repository.getAll('checkpoints');

  assert.equal((await coordinator.switchSession('CHAOS', { tick: 10, atBoundary: false })).code,
    SESSION_CODES.TICK_NOT_BOUNDARY);
  assert.equal((await coordinator.switchSession('CHAOS', { tick: -1 })).code, SESSION_CODES.INVALID_TICK);
  assert.equal((await coordinator.switchSession('OTHER', { tick: 10 })).code, SESSION_CODES.INVALID_SESSION);

  const same = await coordinator.switchSession('ACADEMY', { tick: 10 });
  assert.equal(same.ok, true);
  assert.equal(same.status, SESSION_CODES.ALREADY_ACTIVE);
  assert.equal(same.switched, false);
  assert.equal((await repository.getAll('checkpoints')).length, rowsBefore.length);

  // Concurrent switch refused while one is in flight.
  const firstPromise = coordinator.switchSession('CHAOS', { tick: 20 });
  const concurrent = await coordinator.switchSession('ACADEMY', { tick: 21 });
  assert.equal(concurrent.ok, false);
  assert.equal(concurrent.code, SESSION_CODES.SWITCH_IN_PROGRESS);
  const first = await firstPromise;
  assert.equal(first.ok, true);
  assert.equal(coordinator.readModel().activeSessionKind, 'CHAOS');
  assert.equal(coordinator.readModel().switching, false);
  const audit = await coordinator.audit();
  assert.equal(audit.ok, true, JSON.stringify(audit));

  // Duplicate sessionId ownership is refused at coordinator construction.
  const duplicateAcademyWorld = createSessionWorld(
    ACADEMY_SESSION, 'ACADEMY', PROFILE_ACADEMY, 'v2', { openSegment: false },
  );
  const duplicateChaosWorld = createSessionWorld(
    ACADEMY_SESSION, 'CHAOS', fixture.copy.profileId, fixture.copy.versionId, { openSegment: false },
  );
  assert.throws(() => createSessionCoordinator({
    repository,
    playerId: PLAYER_ID,
    versions: VERSIONS,
    sessions: {
      ACADEMY: makeSessionDef(duplicateAcademyWorld, fixture.store),
      CHAOS: makeSessionDef(duplicateChaosWorld, fixture.store),
    },
  }), /same sessionId/);
});
