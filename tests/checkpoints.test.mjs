/**
 * Deterministic tests for PBI 340: coherent checkpoint records, newest valid
 * generation selection, progression-before-checkpoint commits, bounded tick
 * autosave with slow-I/O coalescing, fail-closed restore (INCOMPLETE/RELOAD
 * segments, foreign job invalidation, PAUSED/AUTO launch, zero reward
 * reapplication/offline credit), closed/dispose behavior and structural purity.
 *
 * Uses real domain snapshot/restore contracts for settings, profiles, segments,
 * telemetry, modes, economy clock/tariff/ledger/reviews/KPI/company finance,
 * missions, progress, daily, challenges, campaign and tutorial over the real
 * in-memory repository adapter and fake repository wrappers for slow/failing
 * I/O. No wall clock, DOM, network, timers or unseeded randomness.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  AUTOSAVE_INTERVAL_TICKS,
  CHECKPOINT_CODES,
  CHECKPOINT_DEFAULT_VERSIONS,
  CHECKPOINT_FORMAT,
  CHECKPOINT_LIMITS,
  CHECKPOINT_RESTORE_ORDER,
  CHECKPOINT_SESSION_KINDS,
  CHECKPOINT_SLOT_NAMES,
  CHECKPOINT_TICK_HZ,
  CHECKPOINT_VERSION,
  buildCheckpointRecord,
  buildProgressionRows,
  canonicalCheckpointJSON,
  checkpointDigest,
  checkpointRecordId,
  classifyJobsForRestore,
  createCheckpointService,
  createProtectedFactRegistry,
  createTickAutosave,
  recoverOpenSegments,
  recoverOpenSegmentsFromCheckpoint,
  validateCheckpointRecord,
} from '../src/core/checkpoints.js';
import {
  TRANSACTION_STATUSES,
  createMemoryStorageAdapter,
  createPersistenceRepository,
} from '../src/core/persistence.js';
import {
  createSettings,
  restoreSettingsSnapshot,
  validateSettingsSnapshot,
} from '../src/core/settings.js';
import {
  createProfileStore,
  validateProfileDelta,
  verifyProfileVersionChecksum,
} from '../src/sim/profiles.js';
import {
  SEGMENT_CLOSE_REASONS,
  createSegmentLedger,
} from '../src/sim/segments.js';
import { createTickRecorder } from '../src/sim/telemetry.js';
import { createControlAuthority } from '../src/sim/modes.js';
import { createEconomyClock } from '../src/sim/economy-clock.js';
import {
  TARIFF_VEHICLE_KINDS,
  createTariffProgram,
} from '../src/sim/economy-tariff.js';
import { createSettlementLedger } from '../src/sim/economy-ledger.js';
import { createReviewStore } from '../src/sim/reviews.js';
import { createKpiStore } from '../src/sim/kpi.js';
import { createCompanyFinanceLedger } from '../src/sim/company-finance.js';
import { createPlayerProgress } from '../src/sim/progress.js';
import {
  createDailyMissions,
} from '../src/sim/daily.js';
import {
  createChallengeDirector,
  validateChallengeDirectorSnapshot,
} from '../src/sim/challenge-director.js';
import {
  CAMPAIGN_DEFINITIONS,
  createCampaign,
} from '../src/sim/campaign.js';
import {
  validateTutorialSnapshot,
  createTutorial,
} from '../src/sim/tutorial.js';
import { createMissionTracker, validateMissionSnapshot } from '../src/sim/missions.js';
import {
  assertCanonicalEqual,
  canonicalClone,
  canonicalJSON,
} from './helpers/index.mjs';

const PLAYER_ID = 'player:checkpoint-test';
const SESSION_ID = 'session:checkpoint-test';
const PROFILE_ID = 'profile-checkpoint';
const ENGINE_VERSION = 'engine-checkpoint-v1';
const VERSIONS = Object.freeze({
  engine: ENGINE_VERSION,
  physics: 'physics-checkpoint-v1',
  map: 'map-checkpoint-v1',
});
const DAY = Object.freeze({
  timeZone: 'UTC',
  localDate: '2026-12-17',
  dayStartMs: 1797465600000,
  dayLengthMs: 86_400_000,
  utcOffsetMinutes: 0,
  observedAtMs: 1797465600000 + 3_600_000,
});
const DAILY_CAPABILITIES = Object.freeze({
  controls: ['AUTO', 'MANUAL', 'LEARNING'],
  vehicleClasses: ['sedan', 'compact'],
  learningKeys: ['following_time_headway', 'speed_delta_urban'],
  campaignCompleted: [],
  zones: ['zone-hospital', 'zone-terminal'],
});

function assertFrozen(value, seen = new Set()) {
  assert.equal(Object.isFrozen(value), true);
  if (value && typeof value === 'object' && !seen.has(value)) {
    seen.add(value);
    for (const key of Object.keys(value)) assertFrozen(value[key], seen);
  }
}

async function openRepository(adapter = createMemoryStorageAdapter()) {
  const repository = createPersistenceRepository({ adapter });
  const opened = await repository.open();
  assert.equal(opened.ok, true, `open failed: ${opened.code}`);
  const claimed = await repository.claim();
  assert.equal(claimed.ok, true, `claim failed: ${claimed.code}`);
  assert.equal(repository.role, 'WRITER');
  return repository;
}

function segmentHeader(overrides = {}) {
  return {
    sessionId: SESSION_ID,
    worldEpoch: 0,
    playerId: PLAYER_ID,
    profileId: PROFILE_ID,
    learningEpoch: 0,
    baseVersionId: `${PROFILE_ID}-v1`,
    vehicleId: 'vehicle:hero:0',
    incarnation: 0,
    classId: 'sedan',
    inputSource: 'PLAYER',
    mode: 'MANUAL',
    learningEligible: false,
    engineVersion: ENGINE_VERSION,
    mapVersion: 'map-checkpoint-v1',
    catalogVersion: 'catalog-v1',
    controlPreferencesVersion: 'prefs-v1',
    openTick: 10,
    ...overrides,
  };
}

function makeOpenSegmentLedger(overrides = {}) {
  const ledger = createSegmentLedger({ maxRetained: 8 });
  const opened = ledger.openSegment(segmentHeader(overrides));
  assert.equal(opened.ok, true, `openSegment failed: ${opened.reason}`);
  return ledger;
}

function makeProfileSlot() {
  const store = createProfileStore({
    engineVersion: ENGINE_VERSION,
    validateDelta: validateProfileDelta,
  });
  const base = store.createBase({
    profileId: PROFILE_ID,
    versionId: `${PROFILE_ID}-v1`,
    reason: 'BASE',
  });
  assert.equal(base.ok, true, `createBase failed: ${base.code}`);
  const versions = store.listVersions(PROFILE_ID);
  return {
    version: '296-profiles-v1',
    profileId: PROFILE_ID,
    engineVersion: ENGINE_VERSION,
    activeVersionId: base.versionId,
    baseVersionId: base.versionId,
    learningEpoch: 0,
    versions: canonicalClone(versions),
  };
}

function makeRealSlots(tick, overrides = {}) {
  const settings = createSettings({ playerId: PLAYER_ID });
  const remapped = settings.remap('TAKE_MANUAL', 'F6');
  assert.equal(remapped.changed, true);
  const segmentLedger = makeOpenSegmentLedger();
  const recorder = createTickRecorder({
    maxSamples: 64,
    maxSegments: 4,
    anchorTick: 0,
    sampleCadenceTicks: 6,
  });
  const modes = createControlAuthority({
    sessionId: SESSION_ID,
    worldEpoch: 0,
    learningEpoch: 0,
    startTick: 0,
    vehicles: [{ vehicleId: 'vehicle:hero:0', classId: 'sedan', playerId: PLAYER_ID }],
  });
  modes.step(0);
  const clock = createEconomyClock({ startTick: 0 });
  clock.advance(tick);
  const tariff = createTariffProgram({ tick: 0 });
  const ledger = createSettlementLedger({ tariff, tick: 0 });
  const quote = tariff.quote({
    rideId: 'ride-1',
    requestId: 'request:ride-1',
    taxiId: 'taxi:1',
    vehicleKind: TARIFF_VEHICLE_KINDS.TAXI,
    plannedDistanceM: 2500,
    referenceDurationSeconds: 120,
    tick: 120,
  });
  assert.equal(quote.status, 'QUOTED', JSON.stringify(quote));
  const settled = ledger.settle({
    rideId: 'ride-1',
    state: 'COMPLETED',
    reason: null,
    tick: 130,
    passengerAboard: true,
  });
  assert.equal(settled.status, 'SETTLED', JSON.stringify(settled));
  const reviews = createReviewStore({ tick: 0 });
  const kpi = createKpiStore({ tick: 0 });
  kpi.applySettlement({ rideId: 'ride-1', state: 'COMPLETED', tick: 130, revenueMinorUnits: 100000 });
  const companyFinance = createCompanyFinanceLedger({ tick: 0 });
  companyFinance.recordRideCost({
    rideId: 'ride-1',
    tick: 130,
    terminalState: 'COMPLETED',
    passengerAboard: true,
    revenueMinorUnits: 100000,
    plannedDistanceM: 2500,
    incidentCount: 0,
    settlementId: 'ride-settlement:ride-1',
    pricingVersion: 'tariffs-sda-v1',
  });
  const progress = createPlayerProgress({ playerId: PLAYER_ID });
  const credited = progress.creditDaily({
    instanceId: 'daily-1',
    kind: 'XP',
    status: 'GRANTED',
    amountMicroXp: 100_000_000,
    tick: 120,
  });
  assert.equal(credited.ok, true, `creditDaily failed: ${credited.reason}`);
  const daily = createDailyMissions({ playerId: PLAYER_ID });
  assert.equal(daily.activate({ sessionId: SESSION_ID, worldEpoch: 0 }).ok, true);
  const calendar = daily.advanceCalendar(DAY, DAILY_CAPABILITIES);
  assert.equal(calendar.ok, true, `advanceCalendar failed: ${calendar.reason}`);
  const director = createChallengeDirector({ playerId: PLAYER_ID, seed: 20261217 });
  const campaign = createCampaign({ progress: createPlayerProgress({ playerId: PLAYER_ID }) });
  const startedCampaign = campaign.start({ missionId: 'campaign-1-first-taxi' });
  assert.equal(startedCampaign.ok, true, `campaign start failed: ${startedCampaign.reason}`);
  const tutorial = createTutorial();
  assert.equal(tutorial.start({ tick: 0 }).ok, true);
  const selected = tutorial.observeTaxiSelection({ vehicleId: 'taxi:1', driverKind: 'TAXI', tick: 1 });
  assert.equal(selected.ok, true);
  const tracker = createMissionTracker({
    namespace: 'campaign',
    definitions: CAMPAIGN_DEFINITIONS,
    tick: 0,
  });
  const trackerStart = tracker.start({ missionId: 'campaign-1-first-taxi' });
  assert.equal(trackerStart.ok, true, `tracker start failed: ${trackerStart.reason}`);
  const profileSlot = makeProfileSlot();

  return {
    settings: settings.snapshot(),
    profiles: profileSlot,
    segments: segmentLedger.snapshot(),
    telemetry: recorder.snapshot(),
    modes: modes.snapshot(),
    fleetActors: {
      version: '310-fleet-actors-v1',
      sessionId: SESSION_ID,
      tick,
      actors: [],
      playerSeat: null,
      selectedVehicleId: null,
    },
    taxiService: {
      version: '321-live-taxi-service-v1',
      tick,
      activeRides: [],
      stats: { activeRides: 0, revenueMinorUnits: 100000 },
    },
    economyClock: clock.snapshot(),
    economyTariff: tariff.snapshot(),
    economyLedger: ledger.snapshot(),
    economyReviews: reviews.snapshot(),
    kpi: kpi.snapshot(),
    companyFinance: companyFinance.snapshot(),
    missions: { tracker: tracker.snapshot() },
    progress: progress.snapshot(),
    daily: daily.snapshot(),
    challenges: director.snapshot(),
    campaign: campaign.snapshot(),
    tutorial: tutorial.snapshot(),
    jobs: {
      version: '340-checkpoint-jobs-v1',
      jobs: [
        {
          jobId: 'job-match',
          jobKey: 'job:segment-1:1',
          profileId: PROFILE_ID,
          learningEpoch: 0,
          segmentId: 'segment-1',
          order: 1,
          payload: { marker: 'match' },
        },
        {
          jobId: 'job-foreign-profile',
          jobKey: 'job:segment-2:1',
          profileId: 'profile-other',
          learningEpoch: 0,
          segmentId: 'segment-2',
          order: 1,
          payload: { marker: 'foreign-profile' },
        },
        {
          jobId: 'job-foreign-epoch',
          jobKey: 'job:segment-3:1',
          profileId: PROFILE_ID,
          learningEpoch: 4,
          segmentId: 'segment-3',
          order: 1,
          payload: { marker: 'foreign-epoch' },
        },
        {
          jobId: 'job-both-mismatch',
          jobKey: 'job:segment-4:1',
          profileId: 'profile-other',
          learningEpoch: 9,
          segmentId: 'segment-4',
          order: 1,
          payload: { marker: 'both' },
        },
      ],
    },
    world: {
      sessionId: SESSION_ID,
      sessionKind: CHECKPOINT_SESSION_KINDS.ACADEMY,
      tick,
      hero: { x: -3, z: 68, yaw: 0, speed: 0 },
    },
    ...canonicalClone(overrides),
  };
}

function makeCaptureAdapters(getSlots) {
  return CHECKPOINT_SLOT_NAMES.map((slot) => ({
    slot,
    capture: ({ tick }) => {
      const slots = typeof getSlots === 'function' ? getSlots(tick) : getSlots;
      return slots[slot] === undefined ? null : slots[slot];
    },
  }));
}

function makeContext(overrides = {}) {
  return {
    sessionId: SESSION_ID,
    sessionKind: CHECKPOINT_SESSION_KINDS.ACADEMY,
    playerId: PLAYER_ID,
    profileId: PROFILE_ID,
    activeVersionId: `${PROFILE_ID}-v1`,
    worldEpoch: 0,
    learningEpoch: 0,
    economyEpoch: 0,
    versions: VERSIONS,
    ...overrides,
  };
}

function buildRecord(tick, generation, overrides = {}, slotOverrides = {}) {
  const result = buildCheckpointRecord({
    context: makeContext(overrides),
    tick,
    generation,
    slots: makeRealSlots(tick, slotOverrides),
    protectedFacts: overrides.protectedFacts ?? [],
  });
  assert.equal(result.ok, true, `build failed: ${result.code} ${result.reason} ${JSON.stringify(result.details ?? {})}`);
  return result;
}

function resignRecord(record, mutate) {
  const copy = canonicalClone(record);
  mutate(copy);
  const { checksum: _old, ...withoutChecksum } = copy;
  return { ...withoutChecksum, checksum: checkpointDigest(withoutChecksum) };
}

function makeDomainAdapters(targets, events) {
  const record = () => () => ({ ok: true });
  const adapters = [];
  const add = (slot, validate, restore) => {
    adapters.push({
      slot,
      validate,
      restore: (snapshot, context) => {
        if (events) events.push({ slot, tick: context.tick, generation: context.generation });
        return restore(snapshot, context);
      },
    });
  };
  add(
    'settings',
    (snapshot) => validateSettingsSnapshot(snapshot, { playerId: PLAYER_ID }),
    (snapshot) => {
      const outcome = restoreSettingsSnapshot(targets.settings, snapshot, { playerId: PLAYER_ID });
      return { ok: outcome.ok, code: outcome.code, reason: outcome.reason };
    },
  );
  add(
    'progress',
    (snapshot) => {
      const temp = createPlayerProgress({ playerId: PLAYER_ID });
      const outcome = temp.restore(snapshot);
      return { ok: outcome.ok, code: outcome.reason, reason: outcome.reason };
    },
    (snapshot) => {
      const outcome = targets.progress.restore(snapshot);
      return { ok: outcome.ok, code: outcome.reason, reason: outcome.reason };
    },
  );
  add(
    'campaign',
    (snapshot) => {
      const temp = createCampaign({});
      const outcome = temp.restore(snapshot);
      return { ok: outcome.ok, code: outcome.reason, reason: outcome.reason };
    },
    (snapshot) => {
      const outcome = targets.campaign.restore(snapshot);
      return { ok: outcome.ok, code: outcome.reason, reason: outcome.reason };
    },
  );
  add(
    'tutorial',
    (snapshot) => validateTutorialSnapshot(snapshot),
    (snapshot) => {
      const outcome = targets.tutorial.restore(snapshot);
      return { ok: outcome.ok, code: outcome.reason, reason: outcome.reason };
    },
  );
  add(
    'daily',
    (snapshot) => {
      const temp = createDailyMissions({ playerId: PLAYER_ID });
      const outcome = temp.restore(snapshot);
      return { ok: outcome.ok, code: outcome.reason, reason: outcome.reason };
    },
    (snapshot) => {
      const outcome = targets.daily.restore(snapshot);
      return { ok: outcome.ok, code: outcome.reason, reason: outcome.reason };
    },
  );
  add(
    'challenges',
    (snapshot) => validateChallengeDirectorSnapshot(snapshot, { playerId: PLAYER_ID, seed: 20261217 }),
    (snapshot) => {
      const outcome = targets.challenges.restore(snapshot);
      return { ok: outcome.ok, code: outcome.reason, reason: outcome.reason };
    },
  );
  const economyRestore = (slot, factory, key) => add(
    slot,
    (snapshot) => {
      try {
        const temp = factory();
        temp.restore(snapshot);
        return { ok: true };
      } catch (error) {
        return { ok: false, code: CHECKPOINT_CODES.CHECKPOINT_INVALID, reason: error?.reason || error?.code || 'INVALID_SNAPSHOT' };
      }
    },
    (snapshot) => {
      try {
        targets[key].restore(snapshot);
        return { ok: true };
      } catch (error) {
        return { ok: false, code: CHECKPOINT_CODES.CHECKPOINT_INVALID, reason: error?.reason || error?.code || 'RESTORE_FAILED' };
      }
    },
  );
  economyRestore('economyClock', () => createEconomyClock({ startTick: 0 }), 'economyClock');
  economyRestore('economyTariff', () => createTariffProgram({ tick: 0 }), 'economyTariff');
  economyRestore('economyLedger', () => {
    const tariff = createTariffProgram({ tick: 0 });
    return createSettlementLedger({ tariff, tick: 0 });
  }, 'economyLedger');
  economyRestore('economyReviews', () => createReviewStore({ tick: 0 }), 'economyReviews');
  economyRestore('kpi', () => createKpiStore({ tick: 0 }), 'kpi');
  economyRestore('companyFinance', () => createCompanyFinanceLedger({ tick: 0 }), 'companyFinance');
  add(
    'segments',
    (snapshot) => {
      try {
        const temp = createSegmentLedger({ maxRetained: 8 });
        const outcome = temp.restore(snapshot);
        return { ok: outcome.ok, code: outcome.reason, reason: outcome.reason };
      } catch (error) {
        return { ok: false, code: CHECKPOINT_CODES.CHECKPOINT_INVALID, reason: 'SEGMENT_RESTORE_THREW' };
      }
    },
    (snapshot) => {
      const outcome = targets.segments.restore(snapshot);
      return { ok: outcome.ok, code: outcome.reason, reason: outcome.reason };
    },
  );
  add(
    'telemetry',
    (snapshot) => {
      const outcome = createTickRecorder({
        maxSamples: 64,
        maxSegments: 4,
        anchorTick: 0,
        sampleCadenceTicks: 6,
      }).restore(snapshot);
      return { ok: outcome.ok, code: outcome.reason, reason: outcome.reason };
    },
    (snapshot) => {
      const outcome = targets.telemetry.restore(snapshot);
      return { ok: outcome.ok, code: outcome.reason, reason: outcome.reason };
    },
  );
  add(
    'missions',
    (snapshot) => {
      if (!snapshot || !snapshot.tracker) return { ok: true };
      return validateMissionSnapshot(snapshot.tracker, { definitions: CAMPAIGN_DEFINITIONS });
    },
    (snapshot) => {
      if (!snapshot || !snapshot.tracker) return { ok: true };
      return targets.missions.restore(snapshot.tracker);
    },
  );
  add(
    'profiles',
    (snapshot) => {
      if (!snapshot || !Array.isArray(snapshot.versions)) return { ok: false, reason: 'INVALID_PROFILE_SLOT' };
      for (const version of snapshot.versions) {
        const check = verifyProfileVersionChecksum(version);
        if (!check.ok) return { ok: false, code: CHECKPOINT_CODES.CHECKPOINT_INVALID, reason: check.reason };
      }
      return { ok: true };
    },
    record('profiles'),
  );
  for (const slot of ['modes', 'fleetActors', 'taxiService', 'jobs', 'world']) {
    add(slot, () => ({ ok: true }), record(slot));
  }
  return adapters;
}

function makeFreshTargets() {
  return {
    settings: createSettings({ playerId: PLAYER_ID }),
    progress: createPlayerProgress({ playerId: PLAYER_ID }),
    campaign: createCampaign({}),
    tutorial: createTutorial(),
    daily: createDailyMissions({ playerId: PLAYER_ID }),
    challenges: createChallengeDirector({ playerId: PLAYER_ID, seed: 20261217 }),
    economyClock: createEconomyClock({ startTick: 0 }),
    economyTariff: createTariffProgram({ tick: 0 }),
    economyLedger: (() => {
      const tariff = createTariffProgram({ tick: 0 });
      return createSettlementLedger({ tariff, tick: 0 });
    })(),
    economyReviews: createReviewStore({ tick: 0 }),
    kpi: createKpiStore({ tick: 0 }),
    companyFinance: createCompanyFinanceLedger({ tick: 0 }),
    segments: createSegmentLedger({ maxRetained: 8 }),
    telemetry: createTickRecorder({
      maxSamples: 64,
      maxSegments: 4,
      anchorTick: 0,
      sampleCadenceTicks: 6,
    }),
    missions: createMissionTracker({
      namespace: 'campaign',
      definitions: CAMPAIGN_DEFINITIONS,
      tick: 0,
    }),
  };
}

/* -------------------------------------------------------------------------- */
/* Contract, capture and validation                                          */
/* -------------------------------------------------------------------------- */

test('checkpoint constants, pure record build, checksum and validation match the contract', () => {
  assert.equal(CHECKPOINT_VERSION, '340-checkpoints-v1');
  assert.equal(CHECKPOINT_TICK_HZ, 120);
  assert.equal(AUTOSAVE_INTERVAL_TICKS, 1800);
  assert.equal(AUTOSAVE_INTERVAL_TICKS / CHECKPOINT_TICK_HZ, 15);
  assert.equal(CHECKPOINT_FORMAT, 'self-driving-academy-checkpoint');
  assert.ok(CHECKPOINT_REQUIRED_SLOTS_PRESENT());

  const built = buildRecord(1800, 1);
  const record = built.record;
  assertFrozen(record);
  assert.equal(record.checkpointId, checkpointRecordId(SESSION_ID, 1));
  assert.equal(record.generation, 1);
  assert.equal(record.tick, 1800);
  assert.equal(record.sessionId, SESSION_ID);
  assert.equal(record.checksum.length, 64);
  assert.equal(record.body.totals.slotCount, CHECKPOINT_SLOT_NAMES.length);
  assert.equal(record.snapshot.session.tick, 1800);
  assert.equal(record.snapshot.slots.settings.controlPreferences.bindings.TAKE_MANUAL, 'F6');
  assert.equal(built.record, built.record);

  const validated = validateCheckpointRecord(record, {
    expectedVersions: VERSIONS,
    expectedSessionId: SESSION_ID,
    expectedPlayerId: PLAYER_ID,
  });
  assert.equal(validated.ok, true, JSON.stringify(validated));
  assertCanonicalEqual(validated.record, record);
  assert.equal(validated.tick, 1800);
  assert.equal(validated.generation, 1);

  // Tampering without re-signing fails closed with CHECKSUM_MISMATCH.
  const tampered = canonicalClone(record);
  tampered.snapshot.slots.settings.controlPreferences.preferences.cameraMode = 2;
  assert.equal(validateCheckpointRecord(tampered).code, CHECKPOINT_CODES.CHECKSUM_MISMATCH);

  // Tampering a slot and recomputing only the envelope checksum fails slot digest.
  const slotTampered = resignRecord(record, (copy) => {
    copy.snapshot.slots.settings.controlPreferences.preferences.cameraMode = 2;
  });
  const digestResult = validateCheckpointRecord(slotTampered);
  assert.equal(digestResult.ok, false);
  assert.equal(digestResult.code, CHECKPOINT_CODES.CHECKSUM_MISMATCH);
  assert.equal(digestResult.reason, 'SLOT_DIGEST_MISMATCH');

  // Envelope/snapshot tick mismatch is reported with TICK_MISMATCH after re-signing.
  const tickMismatch = resignRecord(record, (copy) => {
    copy.snapshot.session.tick = 1799;
  });
  const tickResult = validateCheckpointRecord(tickMismatch);
  assert.equal(tickResult.ok, false);
  assert.equal(tickResult.code, CHECKPOINT_CODES.TICK_MISMATCH);

  // Profile/epoch mismatch and foreign session/player/version skip reasons.
  assert.equal(
    validateCheckpointRecord(record, { expectedProfileId: 'profile-other' }).code,
    CHECKPOINT_CODES.PROFILE_MISMATCH,
  );
  assert.equal(
    validateCheckpointRecord(record, { expectedLearningEpoch: 3 }).code,
    CHECKPOINT_CODES.LEARNING_EPOCH_MISMATCH,
  );
  assert.equal(
    validateCheckpointRecord(record, { expectedSessionId: 'session:other' }).code,
    CHECKPOINT_CODES.FOREIGN_CHECKPOINT,
  );
  assert.equal(
    validateCheckpointRecord(record, { expectedVersions: { ...VERSIONS, engine: 'engine-newer' } }).code,
    CHECKPOINT_CODES.INCOMPATIBLE_VERSION,
  );

  // Unknown fields / missing slots / non-JSON values / oversized bodies fail closed.
  const missingSlot = resignRecord(record, (copy) => {
    delete copy.snapshot.slots.progress;
    delete copy.body.slotDigests.progress;
    delete copy.body.slotSizes.progress;
    copy.body.totals.slotCount -= 1;
    copy.body.totals.slotBytes -= record.body.slotSizes.progress;
  });
  assert.equal(validateCheckpointRecord(missingSlot).reason, 'MISSING_SLOT');

  const unknownField = resignRecord(record, (copy) => {
    copy.extra = true;
  });
  assert.equal(validateCheckpointRecord(unknownField).reason, 'UNKNOWN_FIELD');

  const nonPlain = buildCheckpointRecord({
    context: makeContext(),
    tick: 1,
    generation: 1,
    slots: { ...makeRealSlots(1), world: { sessionId: SESSION_ID, bad: Number.NaN } },
  });
  assert.equal(nonPlain.ok, false);
  assert.equal(nonPlain.code, CHECKPOINT_CODES.CHECKPOINT_INVALID);

  const big = buildCheckpointRecord({
    context: makeContext(),
    tick: 1,
    generation: 1,
    slots: { ...makeRealSlots(1), decor: { blob: 'x'.repeat(CHECKPOINT_LIMITS.maxBodyBytes + 1) } },
  });
  assert.equal(big.ok, false);
  assert.equal(big.code, CHECKPOINT_CODES.BODY_TOO_LARGE);
});

function CHECKPOINT_REQUIRED_SLOTS_PRESENT() {
  const built = buildCheckpointRecord({
    context: makeContext(),
    tick: 1,
    generation: 1,
    slots: makeRealSlots(1),
  });
  return built.ok === true
    && ['settings', 'profiles', 'segments', 'progress', 'daily', 'campaign'].every(
      (slot) => built.record.snapshot.slots[slot] !== null,
    );
}

test('protected-facts registry bounds overflow, retains on failure and releases only after durable ack', () => {
  const registry = createProtectedFactRegistry({ maxFacts: 2, maxBytes: 4096 });
  const a = registry.add({
    factId: 'fact-1',
    kind: 'REWARD_SETTLEMENT',
    tick: 10,
    payload: { reward: 'daily-1' },
  });
  assert.equal(a.ok, true);
  const dup = registry.add({
    factId: 'fact-1',
    kind: 'REWARD_SETTLEMENT',
    tick: 10,
    payload: { reward: 'daily-1' },
  });
  assert.equal(dup.ok, true);
  assert.equal(dup.duplicate, true);
  const conflict = registry.add({
    factId: 'fact-1',
    kind: 'REWARD_SETTLEMENT',
    tick: 10,
    payload: { reward: 'other' },
  });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.code, CHECKPOINT_CODES.DUPLICATE_FACT);
  assert.equal(registry.add({
    factId: 'fact-2', kind: 'COMMERCIAL_EVENT', tick: 11, payload: { fare: 100 },
  }).ok, true);
  const overflow = registry.add({
    factId: 'fact-3', kind: 'OPPORTUNITY_TICK', tick: 12, payload: {},
  });
  assert.equal(overflow.ok, false);
  assert.equal(overflow.code, CHECKPOINT_CODES.PROTECTED_OVERFLOW);
  assert.equal(registry.suspended, true);
  assert.equal(registry.stats().suspended, true);
  assert.equal(registry.add({
    factId: 'fact-4', kind: 'LEARNING_INVALIDATION', tick: 13, payload: {},
  }).code, CHECKPOINT_CODES.PROTECTED_OVERFLOW);
  // Facts are never dropped on overflow; explicit resume is required.
  assert.equal(registry.list().length, 2);
  assert.equal(registry.resume().resumed, true);
  assert.equal(registry.suspended, false);
  assert.equal(registry.acknowledge(['fact-1']).released, 1);
  assert.equal(registry.list().length, 1);
  const peeked = registry.peek(11);
  assert.equal(peeked.length, 1);
  assert.equal(peeked[0].factId, 'fact-2');
  registry.dispose();
  assert.equal(registry.disposed, true);
  assert.equal(registry.add({ factId: 'x', kind: 'OPPORTUNITY_TICK', tick: 1, payload: {} }).code, CHECKPOINT_CODES.DISPOSED);
});

/* -------------------------------------------------------------------------- */
/* Due ticks, coalescing, staging and commit ordering                        */
/* -------------------------------------------------------------------------- */

test('autosave runs only on 1,800-tick multiples, skips tick 0 with zero clock/capture/write work', async () => {
  const repository = await openRepository();
  const events = [];
  const service = createCheckpointService({
    repository,
    context: makeContext(),
    versions: VERSIONS,
    domainAdapters: makeCaptureAdapters((tick) => makeRealSlots(tick)),
  });
  const captureCalls = [];
  const originalCapture = service.captureAtTick;
  const instrumented = {
    ...service,
    captureAtTick(tick, options) {
      captureCalls.push(tick);
      return originalCapture(tick, options);
    },
    commitCapture: service.commitCapture,
  };
  let clockReads = 0;
  const autosave = createTickAutosave({
    service: instrumented,
    wallClock: () => {
      clockReads += 1;
      return 1000 + clockReads;
    },
  });
  const zero = autosave.onTick(0);
  assert.equal(zero.status, CHECKPOINT_CODES.SKIPPED);
  assert.equal(zero.code, CHECKPOINT_CODES.TICK_ZERO);
  assert.equal(clockReads, 0);
  assert.equal(captureCalls.length, 0);
  assert.equal(autosave.status().lastAttemptAt, null);
  assert.equal(await repository.count('checkpoints'), 0);

  for (const tick of [1, 119, 1799]) {
    const result = autosave.onTick(tick);
    assert.equal(result.status, CHECKPOINT_CODES.SKIPPED);
    assert.equal(result.code, CHECKPOINT_CODES.NOT_DUE);
  }
  assert.equal(clockReads, 0);
  assert.equal(captureCalls.length, 0);
  assert.equal(autosave.status().nextDueTick, 1800);
  assert.equal(autosave.status().claimsCompletedSave, false);
  assert.equal(await repository.count('checkpoints'), 0);

  // Same due tick coalesces without a second capture; stale lower due tick is refused.
  const due = autosave.onTick(1800);
  assert.equal(due.ok, true);
  assert.equal(due.status, CHECKPOINT_CODES.COMMITTING);
  assert.equal(captureCalls.length, 1);
  const sameTick = autosave.onTick(1800);
  assert.equal(sameTick.status, CHECKPOINT_CODES.COALESCED);
  assert.equal(sameTick.code, CHECKPOINT_CODES.SAME_TICK);
  assert.equal(captureCalls.length, 1);
  // Lower non-due ticks are cheap skips, never captures or stale errors.
  const lowerTick = autosave.onTick(1790);
  assert.equal(lowerTick.code, CHECKPOINT_CODES.NOT_DUE);
  assert.equal(captureCalls.length, 1);

  await autosave.whenIdle();
  assert.equal(autosave.status().lastSavedTick, 1800);
  assert.equal(autosave.status().unsavedTicks, 0);
  assert.equal(autosave.status().claimsCompletedSave, true);
  assert.equal(autosave.status().label, 'SAVED');
  assert.equal(clockReads, 2);
  assert.equal(await repository.count('checkpoints'), 1);
  // A non-due tick after the save costs nothing and makes the save claim stale.
  const after = autosave.onTick(1801);
  assert.equal(after.code, CHECKPOINT_CODES.NOT_DUE);
  assert.equal(autosave.status().lastSavedTick, 1800);
  assert.equal(autosave.status().unsavedTicks, 1);
  assert.equal(autosave.status().claimsCompletedSave, false);
  assert.equal(clockReads, 2);
  assert.equal(captureCalls.length, 1);
  autosave.dispose();
  service.dispose();
});

test('slow I/O coalesces into one staged generation and one commit without overlap or unbounded queue', async () => {
  const baseAdapter = createMemoryStorageAdapter();
  let gateOpen = false;
  let resolveGate;
  const gate = new Promise((resolve) => { resolveGate = resolve; });
  const writes = [];
  let activeTransactions = 0;
  let maxActiveTransactions = 0;
  const adapter = {
    ...baseAdapter,
    async openDatabase(options) {
      const connection = await baseAdapter.openDatabase(options);
      return {
        get name() { return connection.name; },
        get version() { return connection.version; },
        get closed() { return connection.closed; },
        close() { return connection.close(); },
        async runTransaction(stores, mode, executor) {
          if (mode === 'readwrite') {
            activeTransactions += 1;
            maxActiveTransactions = Math.max(maxActiveTransactions, activeTransactions);
            writes.push({ stores: [...stores] });
            try {
              if (stores.includes('checkpoints') && !gateOpen) await gate;
              return await connection.runTransaction(stores, mode, executor);
            } finally {
              activeTransactions -= 1;
            }
          }
          return connection.runTransaction(stores, mode, executor);
        },
      };
    },
  };
  const repository = await openRepository(adapter);
  const events = [];
  const service = createCheckpointService({
    repository,
    context: makeContext(),
    versions: VERSIONS,
    domainAdapters: makeCaptureAdapters((tick) => makeRealSlots(tick)),
  });
  const originalCapture = service.captureAtTick;
  let captureCount = 0;
  const instrumented = {
    ...service,
    captureAtTick(tick, options) {
      captureCount += 1;
      return originalCapture(tick, options);
    },
    commitCapture: service.commitCapture,
  };
  const autosave = createTickAutosave({ service: instrumented });
  const first = autosave.onTick(1800);
  assert.equal(first.status, CHECKPOINT_CODES.COMMITTING);
  // Let the async progression transaction finish and the checkpoint transaction start waiting on the gate.
  for (let index = 0; index < 200 && !writes.some((entry) => entry.stores.includes('checkpoints')); index += 1) {
    await Promise.resolve();
  }
  // While the first commit is gated, two overlapping due ticks stage/replace one slot.
  const second = autosave.onTick(3600);
  assert.equal(second.status, CHECKPOINT_CODES.STAGED);
  assert.equal(second.generation, 2);
  const third = autosave.onTick(5400);
  assert.equal(third.status, CHECKPOINT_CODES.REPLACED_STAGED);
  assert.equal(third.generation, 3);
  const statusWhileSlow = autosave.status();
  assert.equal(statusWhileSlow.phase, 'COMMITTING');
  assert.equal(statusWhileSlow.stagedCount, 1);
  assert.equal(statusWhileSlow.staged.generation, 3);
  assert.equal(statusWhileSlow.committing.generation, 1);
  assert.equal(statusWhileSlow.commitAgeTicks, 3600);
  assert.equal(statusWhileSlow.claimsCompletedSave, false);
  assert.equal(captureCount, 3);
  assert.equal(maxActiveTransactions, 1);
  // Only the first commit began; the staged generation waits.
  assert.equal(writes.filter((entry) => entry.stores.includes('checkpoints')).length, 1);
  assert.equal(await repository.count('checkpoints'), 0);
  gateOpen = true;
  resolveGate();
  await autosave.whenIdle();
  const finalStatus = autosave.status();
  assert.equal(finalStatus.lastSavedTick, 5400);
  assert.equal(finalStatus.phase, 'IDLE');
  assert.equal(finalStatus.stagedCount, 0);
  assert.equal(finalStatus.costs.commitsStarted, 2);
  assert.equal(finalStatus.costs.commitsCommitted, 2);
  assert.equal(finalStatus.costs.replacedStaged, 1);
  assert.equal(maxActiveTransactions, 1);
  const rows = await repository.getAll('checkpoints', { index: 'bySession', key: SESSION_ID });
  assert.deepEqual(rows.map((row) => row.generation).sort(), [1, 3]);
  assert.equal(rows.some((row) => row.tick === 3600), false, 'superseded staged generation must not commit');
  autosave.dispose();
  service.dispose();
});

test('commit writes progression rows first in one transaction, then the checkpoint generation', async () => {
  const baseAdapter = createMemoryStorageAdapter();
  const order = [];
  const adapter = {
    ...baseAdapter,
    async openDatabase(options) {
      const connection = await baseAdapter.openDatabase(options);
      return {
        get name() { return connection.name; },
        get version() { return connection.version; },
        get closed() { return connection.closed; },
        close() { return connection.close(); },
        runTransaction(stores, mode, executor) {
          if (mode === 'readwrite') order.push({ stores: [...stores] });
          return connection.runTransaction(stores, mode, executor);
        },
      };
    },
  };
  const repository = await openRepository(adapter);
  const service = createCheckpointService({
    repository,
    context: makeContext(),
    versions: VERSIONS,
    domainAdapters: makeCaptureAdapters((tick) => makeRealSlots(tick)),
  });
  const capture = service.captureAtTick(1800);
  assert.equal(capture.ok, true);
  const result = await service.commitCapture(capture);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.durable, true);
  assert.equal(result.status, CHECKPOINT_CODES.COMMITTED);
  assert.equal(result.progression.status, 'COMMITTED');
  assert.equal(result.checkpoint.status, 'COMMITTED');
  assert.deepEqual(order, [
    { stores: ['progress', 'settings'] },
    { stores: ['checkpoints'] },
  ]);
  assert.ok(result.progressionRows.some((row) => row.store === 'settings' && row.key === PLAYER_ID));
  assert.ok(result.progressionRows.some((row) => row.store === 'progress' && row.key === `tracker:${SESSION_ID}`));
  assert.ok(result.progressionRows.some((row) => row.store === 'progress' && row.key === `campaign:${SESSION_ID}`));
  assert.ok(result.progressionRows.some((row) => row.store === 'progress' && row.key === `xp:${SESSION_ID}`));
  assert.ok(result.progressionRows.some((row) => row.store === 'progress' && row.key === `daily:${SESSION_ID}`));
  const settingsRow = await repository.get('settings', PLAYER_ID);
  assert.equal(settingsRow.body.controlPreferences.bindings.TAKE_MANUAL, 'F6');
  const trackerRow = await repository.get('progress', `tracker:${SESSION_ID}`);
  assert.equal(trackerRow.generation, 1);
  assert.equal(trackerRow.tick, 1800);
  assert.equal(trackerRow.body.generation, 1);
  assert.equal(trackerRow.body.tick, 1800);
  const campaignRow = await repository.get('progress', `campaign:${SESSION_ID}`);
  assert.equal(campaignRow.category, 'CAMPAIGN');
  assert.equal(campaignRow.body.generation, 1);
  const checkpointRow = await repository.get('checkpoints', checkpointRecordId(SESSION_ID, 1));
  assert.equal(checkpointRow.tick, 1800);
  assert.equal(checkpointRow.body.protectedFacts.length, 0);

  // Same generation/tick request coalesces as already durable without new writes.
  order.length = 0;
  const repeat = await service.commitCapture(capture);
  assert.equal(repeat.ok, true);
  assert.equal(repeat.status, CHECKPOINT_CODES.ALREADY_DURABLE);
  assert.equal(order.length, 0);

  // A failed progress transaction stops checkpoint publication entirely.
  const failedCapture = service.captureAtTick(3600);
  assert.equal(failedCapture.ok, true);
  const failed = await baseAdapterWithProgressFailure(repository, failedCapture);
  assert.equal(failed.ok, false);
  assert.equal(failed.part, 'PROGRESS');
  assert.equal(failed.checkpoint.status, 'NOT_REQUESTED');
  assert.equal(await repository.get('checkpoints', checkpointRecordId(SESSION_ID, 2)), undefined);
  service.dispose();
});

async function baseAdapterWithProgressFailure(repository, capture) {
  // Simulate a progress-storage refusal via the service's progression port.
  const service = createCheckpointService({
    repository,
    context: makeContext(),
    versions: VERSIONS,
    domainAdapters: makeCaptureAdapters((tick) => makeRealSlots(tick)),
  });
  // Inject a progression row that fails repository validation before any transaction.
  return service.commitCapture(capture, {
    progressRows: [{ store: 'progress', record: { recordId: '', sessionId: SESSION_ID } }],
  });
}

/* -------------------------------------------------------------------------- */
/* Commit failure and newest-valid selection                                 */
/* -------------------------------------------------------------------------- */

test('failed checkpoint commit leaves the previous valid generation as recovery base', async () => {
  const baseAdapter = createMemoryStorageAdapter();
  let failNextCheckpoint = false;
  const adapter = {
    ...baseAdapter,
    async openDatabase(options) {
      const connection = await baseAdapter.openDatabase(options);
      return {
        get name() { return connection.name; },
        get version() { return connection.version; },
        get closed() { return connection.closed; },
        close() { return connection.close(); },
        runTransaction(stores, mode, executor) {
          if (mode === 'readwrite' && stores.includes('checkpoints') && failNextCheckpoint) {
            failNextCheckpoint = false;
            return Promise.resolve(undefined).then(() => {
              throw new Error('injected checkpoint write failure');
            });
          }
          return connection.runTransaction(stores, mode, executor);
        },
      };
    },
  };
  const repository = await openRepository(adapter);
  const service = createCheckpointService({
    repository,
    context: makeContext(),
    versions: VERSIONS,
    domainAdapters: makeCaptureAdapters((tick) => makeRealSlots(tick)),
  });
  const firstCapture = service.captureAtTick(1800);
  const first = await service.commitCapture(firstCapture);
  assert.equal(first.ok, true);
  const rowsBefore = await repository.getAll('checkpoints');

  failNextCheckpoint = true;
  const secondCapture = service.captureAtTick(3600);
  const second = await service.commitCapture(secondCapture);
  assert.equal(second.ok, false);
  assert.equal(second.status, CHECKPOINT_CODES.REJECTED);
  assert.equal(second.durable, false);
  assert.equal(second.part, 'CHECKPOINT');
  assert.equal(second.progression.status, 'COMMITTED');
  assert.equal(second.checkpoint.status, 'REJECTED');
  const rowsAfter = await repository.getAll('checkpoints');
  assertCanonicalEqual(rowsAfter, rowsBefore);
  assert.equal(rowsAfter.length, 1);
  assert.equal(rowsAfter[0].generation, 1);

  const loaded = await service.loadLatest({ sessionId: SESSION_ID, sessionKind: CHECKPOINT_SESSION_KINDS.ACADEMY, playerId: PLAYER_ID });
  assert.equal(loaded.ok, true);
  assert.equal(loaded.generation, 1);
  assert.equal(loaded.tick, 1800);

  // Autosave surfaces the real error and retains protected facts for retry/cleanup.
  const registry = createProtectedFactRegistry();
  assert.equal(registry.add({
    factId: 'fact-reward-1', kind: 'REWARD_SETTLEMENT', tick: 10, payload: { xp: 100 },
  }).ok, true);
  const autosaveService = createCheckpointService({
    repository,
    context: makeContext(),
    versions: VERSIONS,
    domainAdapters: makeCaptureAdapters((tick) => makeRealSlots(tick)),
    protectedFactsRegistry: registry,
  });
  const autosave = createTickAutosave({ service: autosaveService });
  failNextCheckpoint = true;
  autosave.onTick(7200);
  await autosave.whenIdle();
  const status = autosave.status();
  assert.equal(status.viewPhase, 'ERROR');
  assert.equal(status.label, 'SAVE_FAILED');
  assert.equal(status.lastSavedTick, null);
  assert.equal(status.claimsCompletedSave, false);
  assert.ok(status.lastError && status.lastError.code);
  assert.equal(registry.list().length, 1, 'protected facts retained after failed commit');
  assert.equal((await repository.getAll('checkpoints')).length, 1, 'older durable generation preserved');
  autosave.dispose();
  autosaveService.dispose();
  service.dispose();
});

test('loadLatest selects newest valid generation and reports corrupt newer/older candidates exactly', async () => {
  const repository = await openRepository();
  const service = createCheckpointService({
    repository,
    context: makeContext(),
    versions: VERSIONS,
    domainAdapters: makeCaptureAdapters((tick) => makeRealSlots(tick)),
  });
  for (const [generation, tick] of [[1, 1800], [2, 3600], [3, 5400]]) {
    const capture = service.captureAtTick(tick, { generation });
    assert.equal(capture.ok, true, JSON.stringify(capture));
    const result = await service.commitCapture(capture);
    assert.equal(result.ok, true, JSON.stringify(result));
  }
  // Corrupt newest generation 3 with a bad checksum.
  const row3 = await repository.get('checkpoints', checkpointRecordId(SESSION_ID, 3));
  const corrupted3 = canonicalClone(row3);
  corrupted3.snapshot.slots.progress.xpBalance += 1;
  await repository.put('checkpoints', corrupted3);
  const selected2 = await service.loadLatest({
    sessionId: SESSION_ID,
    sessionKind: CHECKPOINT_SESSION_KINDS.ACADEMY,
    playerId: PLAYER_ID,
    currentTick: 6000,
  });
  assert.equal(selected2.ok, true, JSON.stringify(selected2));
  assert.equal(selected2.generation, 2);
  assert.equal(selected2.tick, 3600);
  assert.equal(selected2.ageTicks, 2400);
  assert.equal(selected2.skipped.length, 1);
  assert.equal(selected2.skipped[0].generation, 3);
  assert.equal(selected2.skipped[0].code, CHECKPOINT_CODES.CHECKSUM_MISMATCH);

  // Corrupt generation 2 too: generation 1 is selected.
  const row2 = await repository.get('checkpoints', checkpointRecordId(SESSION_ID, 2));
  const corrupted2 = canonicalClone(row2);
  corrupted2.checksum = '0'.repeat(64);
  await repository.put('checkpoints', corrupted2);
  const selected1 = await service.loadLatest({
    sessionId: SESSION_ID,
    sessionKind: CHECKPOINT_SESSION_KINDS.ACADEMY,
    playerId: PLAYER_ID,
  });
  assert.equal(selected1.ok, true);
  assert.equal(selected1.generation, 1);
  assert.equal(selected1.skipped.length, 2);
  assert.deepEqual(selected1.skipped.map((item) => item.generation), [3, 2]);

  // Corrupt the last valid generation: blocked, never optimistic resume.
  const row1 = await repository.get('checkpoints', checkpointRecordId(SESSION_ID, 1));
  const corrupted1 = canonicalClone(row1);
  corrupted1.checksum = 'f'.repeat(64);
  await repository.put('checkpoints', corrupted1);
  const blocked = await service.loadLatest({
    sessionId: SESSION_ID,
    sessionKind: CHECKPOINT_SESSION_KINDS.ACADEMY,
    playerId: PLAYER_ID,
  });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.status, CHECKPOINT_CODES.BLOCKED);
  assert.equal(blocked.code, CHECKPOINT_CODES.CHECKPOINT_INVALID);
  assert.equal(blocked.skipped.length, 3);
  assert.deepEqual(blocked.skipped.map((item) => item.generation), [3, 2, 1]);

  // Unreadable storage fails closed.
  const blockedService = createCheckpointService({
    repository: {
      state: 'READY',
      role: 'READER',
      get: async () => { throw new Error('read failed'); },
      getAll: async () => { throw Object.assign(new Error('read failed'), { code: 'STORAGE_FULL' }); },
      runTransaction: async () => ({ status: 'REJECTED', code: 'STORAGE_FULL' }),
    },
    context: makeContext(),
    versions: VERSIONS,
  });
  const readFailed = await blockedService.loadLatest({ sessionId: SESSION_ID });
  assert.equal(readFailed.ok, false);
  assert.equal(readFailed.code, 'STORAGE_FULL');

  // Empty session is EMPTY, not a corrupt block.
  const emptyService = createCheckpointService({
    repository,
    context: makeContext({ sessionId: 'session:empty' }),
    versions: VERSIONS,
  });
  const empty = await emptyService.loadLatest({ sessionId: 'session:empty' });
  assert.equal(empty.ok, false);
  assert.equal(empty.status, CHECKPOINT_CODES.EMPTY);

  // Read-only writer refusal happens on commit, while reads remain allowed.
  await repository.releaseWriter();
  const readOnly = await service.loadLatest({ sessionId: SESSION_ID });
  assert.ok(readOnly.status === CHECKPOINT_CODES.BLOCKED || readOnly.ok === false);
  service.dispose();
  blockedService.dispose();
  emptyService.dispose();
});

/* -------------------------------------------------------------------------- */
/* Restore coherence, order, segments and jobs                               */
/* -------------------------------------------------------------------------- */

test('capture rejects non-boundary and mixed subsystem ticks with explicit codes', async () => {
  const repository = await openRepository();
  const adapters = [
    {
      slot: 'settings',
      tick: () => 1800,
      capture: () => makeRealSlots(1800).settings,
    },
    {
      slot: 'segments',
      tick: () => 1799,
      capture: () => makeRealSlots(1799).segments,
    },
  ];
  const service = createCheckpointService({
    repository,
    context: makeContext(),
    versions: VERSIONS,
    domainAdapters: adapters,
  });
  const notBoundary = service.captureAtTick(1800, { atBoundary: false });
  assert.equal(notBoundary.ok, false);
  assert.equal(notBoundary.code, CHECKPOINT_CODES.TICK_NOT_BOUNDARY);

  const mismatch = service.captureAtTick(1800);
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.code, CHECKPOINT_CODES.SUBSYSTEM_TICK_MISMATCH);
  assert.equal(mismatch.subsystem, 'segments');
  assert.equal(mismatch.actualTick, 1799);

  // Matching ticks capture all configured slots; missing required slots fail closed.
  const goodService = createCheckpointService({
    repository,
    context: makeContext(),
    versions: VERSIONS,
    domainAdapters: [{ slot: 'settings', tick: () => 1800, capture: () => makeRealSlots(1800).settings }],
  });
  const missingRequired = goodService.captureAtTick(1800);
  assert.equal(missingRequired.ok, false);
  assert.equal(missingRequired.reason, 'MISSING_SLOT');
  assert.equal(missingRequired.slot, 'profiles');

  service.dispose();
  goodService.dispose();
});

test('restoreLatest validates every generation, restores progression before world in order, and launches PAUSED/AUTO', async () => {
  const repository = await openRepository();
  const captureService = createCheckpointService({
    repository,
    context: makeContext(),
    versions: VERSIONS,
    domainAdapters: makeCaptureAdapters((tick) => makeRealSlots(tick)),
  });
  const gen1 = captureService.captureAtTick(1800);
  assert.equal((await captureService.commitCapture(gen1)).ok, true);
  const gen2 = captureService.captureAtTick(3600);
  assert.equal((await captureService.commitCapture(gen2)).ok, true);
  // Corrupt newest generation with tampered domain snapshot after re-signing + digest update.
  const row2 = await repository.get('checkpoints', checkpointRecordId(SESSION_ID, 2));
  const tampered2 = canonicalClone(row2);
  tampered2.snapshot.slots.progress.xpBalance += 1;
  tampered2.body.slotDigests.progress = checkpointDigest(tampered2.snapshot.slots.progress);
  tampered2.body.slotSizes.progress = new TextEncoder().encode(
    canonicalCheckpointJSON(tampered2.snapshot.slots.progress),
  ).length;
  const { checksum: _c2, ...without2 } = tampered2;
  tampered2.checksum = checkpointDigest(without2);
  await repository.put('checkpoints', tampered2);

  const targets = makeFreshTargets();
  const events = [];
  const adapters = makeDomainAdapters(targets, events);
  const jobCalls = [];
  const jobPort = {
    relaunch(job) {
      jobCalls.push({ action: 'relaunch', jobId: job.jobId });
      return { ok: true, resumed: true };
    },
    invalidate(job, reasons) {
      jobCalls.push({ action: 'invalidate', jobId: job.jobId, reasons });
      return { ok: true, invalidated: true };
    },
  };
  const restoreService = createCheckpointService({
    repository,
    context: makeContext(),
    versions: VERSIONS,
    domainAdapters: adapters,
    jobPort,
  });
  const restored = await restoreService.restoreLatest({
    sessionId: SESSION_ID,
    sessionKind: CHECKPOINT_SESSION_KINDS.ACADEMY,
    playerId: PLAYER_ID,
    currentTick: 7200,
  });
  assert.equal(restored.ok, true, JSON.stringify(restored));
  assert.equal(restored.status, CHECKPOINT_CODES.RESTORED);
  assert.equal(restored.generation, 1);
  assert.equal(restored.tick, 1800);
  assert.equal(restored.ageTicks, 5400);
  assert.equal(restored.skipped.length, 1);
  assert.equal(restored.skipped[0].generation, 2);
  assert.equal(restored.skipped[0].code, CHECKPOINT_CODES.CHECKPOINT_INVALID);
  assert.equal(restored.skipped[0].reason, 'BALANCE_MISMATCH');
  assert.equal(restored.launch.paused, true);
  assert.equal(restored.launch.mode, 'AUTO');
  assert.equal(restored.launch.inputReleased, true);
  assert.equal(restored.launch.manualVehicles, 0);
  assert.equal(restored.rewardsReapplied, 0);
  assert.equal(restored.offlineTicksCredited, 0);

  // Restore adapter order follows documented progression -> economy -> world order.
  const restoredOrder = events.map((event) => event.slot);
  const expectedOrder = CHECKPOINT_RESTORE_ORDER.filter((slot) => restoredOrder.includes(slot));
  assert.deepEqual(restoredOrder, expectedOrder);
  assert.ok(restoredOrder.indexOf('settings') < restoredOrder.indexOf('progress'));
  assert.ok(restoredOrder.indexOf('progress') < restoredOrder.indexOf('economyClock'));
  assert.ok(restoredOrder.indexOf('economyClock') < restoredOrder.indexOf('segments'));
  assert.ok(restoredOrder.indexOf('segments') < restoredOrder.indexOf('world'));
  for (const event of events) {
    assert.equal(event.tick, 1800, 'all domains come from one coherent generation tick');
    assert.equal(event.generation, 1);
  }

  // Real domain snapshots restored into fresh targets and remain canonical with the stored generation.
  const expectedGen1 = canonicalClone(row1Of(await repository.getAll('checkpoints')));
  assertCanonicalEqual(targets.settings.snapshot().controlPreferences, expectedGen1.snapshot.slots.settings.controlPreferences);
  assertCanonicalEqual(targets.progress.snapshot(), expectedGen1.snapshot.slots.progress);
  assertCanonicalEqual(targets.campaign.snapshot(), expectedGen1.snapshot.slots.campaign);
  assertCanonicalEqual(targets.daily.readModel(), createDailyFromSnapshot(expectedGen1.snapshot.slots.daily).readModel());
  assertCanonicalEqual(targets.economyClock.snapshot(), expectedGen1.snapshot.slots.economyClock);
  assertCanonicalEqual(targets.economyTariff.snapshot(), expectedGen1.snapshot.slots.economyTariff);
  assertCanonicalEqual(targets.economyLedger.snapshot(), expectedGen1.snapshot.slots.economyLedger);
  assertCanonicalEqual(targets.kpi.snapshot(), expectedGen1.snapshot.slots.kpi);
  assertCanonicalEqual(targets.companyFinance.snapshot(), expectedGen1.snapshot.slots.companyFinance);

  // Jobs: matching profileId + learningEpoch relaunch; foreign ones invalidate with exact reasons.
  assert.deepEqual(jobCalls, [
    { action: 'relaunch', jobId: 'job-match' },
    { action: 'invalidate', jobId: 'job-foreign-profile', reasons: ['PROFILE_MISMATCH'] },
    { action: 'invalidate', jobId: 'job-foreign-epoch', reasons: ['LEARNING_EPOCH_MISMATCH'] },
    { action: 'invalidate', jobId: 'job-both-mismatch', reasons: ['PROFILE_MISMATCH', 'LEARNING_EPOCH_MISMATCH'] },
  ]);
  assert.equal(restored.jobs.relaunch.length, 1);
  assert.equal(restored.jobs.relaunch[0].jobId, 'job-match');
  assert.equal(restored.jobs.invalidated.length, 3);
  assert.deepEqual(restored.jobs.invalidated.map((item) => item.jobId), [
    'job-foreign-profile', 'job-foreign-epoch', 'job-both-mismatch',
  ]);
  const unlaunchable = classifyJobsForRestore({
    jobs: [{
      jobId: 'job-no-payload', profileId: PROFILE_ID, learningEpoch: 0, relaunchable: false,
    }],
  }, { profileId: PROFILE_ID, learningEpoch: 0 });
  assert.equal(unlaunchable.ok, true);
  assert.equal(unlaunchable.relaunch.length, 0);
  assert.equal(unlaunchable.invalidated.length, 1);
  assert.deepEqual(unlaunchable.invalidated[0].reasons, ['JOB_NOT_RELAUNCHABLE']);

  // Open segment from the checkpoint is reported INCOMPLETE/RELOAD and its ledger has no open segment.
  assert.equal(restored.recoveredSegmentIds.length, 1);
  const recoveredId = restored.recoveredSegmentIds[0];
  const recovered = targets.segments.getSegment(recoveredId);
  assert.ok(recovered, 'segment recovered into restored ledger');
  assert.equal(recovered.state, 'INCOMPLETE');
  assert.equal(recovered.closeReason, 'RELOAD');
  assert.equal(targets.segments.getOpenSegment(), null);
  assert.equal(restored.recoveredSegments[0].state, 'INCOMPLETE');
  assert.equal(restored.recoveredSegments[0].closeReason, 'RELOAD');

  // Attempting to apply reward credit after restore is a duplicate and does not add XP.
  const balanceAfterRestore = targets.progress.xpBalance;
  const entryCountAfterRestore = targets.progress.readModel().entries.length;
  const duplicate = targets.progress.creditDaily({
    instanceId: 'daily-1', kind: 'XP', status: 'GRANTED', amountMicroXp: 100_000_000, tick: 1800,
  });
  assert.equal(duplicate.ok, true);
  assert.equal(duplicate.duplicate, true);
  assert.equal(targets.progress.xpBalance, balanceAfterRestore);
  assert.equal(targets.progress.readModel().entries.length, entryCountAfterRestore);
  // Economy clock restored exactly at the checkpoint tick: no offline ticks credited.
  assert.equal(targets.economyClock.tick, 1800);
  assert.equal(restored.offlineTicksCredited, 0);
  captureService.dispose();
  restoreService.dispose();
});

function row1Of(rows) {
  return rows.find((row) => row.generation === 1);
}

function createDailyFromSnapshot(snapshot) {
  const daily = createDailyMissions({ playerId: PLAYER_ID });
  assert.equal(daily.restore(snapshot).ok, true);
  return daily;
}

test('restore blocks when all generations are corrupt and mutates no domain target', async () => {
  const repository = await openRepository();
  const service = createCheckpointService({
    repository,
    context: makeContext(),
    versions: VERSIONS,
    domainAdapters: makeCaptureAdapters((tick) => makeRealSlots(tick)),
  });
  const capture = service.captureAtTick(1800);
  assert.equal((await service.commitCapture(capture)).ok, true);
  const row = await repository.get('checkpoints', checkpointRecordId(SESSION_ID, 1));
  const damaged = canonicalClone(row);
  damaged.checksum = 'a'.repeat(64);
  await repository.put('checkpoints', damaged);
  const targets = makeFreshTargets();
  const before = canonicalJSON({
    settings: targets.settings.snapshot(),
    progress: targets.progress.snapshot(),
    clock: targets.economyClock.snapshot(),
  });
  const events = [];
  const restoreService = createCheckpointService({
    repository,
    context: makeContext(),
    versions: VERSIONS,
    domainAdapters: makeDomainAdapters(targets, events),
  });
  const blocked = await restoreService.restoreLatest({
    sessionId: SESSION_ID,
    sessionKind: CHECKPOINT_SESSION_KINDS.ACADEMY,
    playerId: PLAYER_ID,
  });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.status, CHECKPOINT_CODES.BLOCKED);
  assert.equal(blocked.code, CHECKPOINT_CODES.CHECKPOINT_INVALID);
  assert.equal(blocked.skipped.length, 1);
  assert.equal(blocked.skipped[0].code, CHECKPOINT_CODES.CHECKSUM_MISMATCH);
  assert.equal(events.length, 0);
  const after = canonicalJSON({
    settings: targets.settings.snapshot(),
    progress: targets.progress.snapshot(),
    clock: targets.economyClock.snapshot(),
  });
  assert.equal(after, before);
  service.dispose();
  restoreService.dispose();
});

test('segment recovery helper converts real ledger and modes open segments to INCOMPLETE/RELOAD', () => {
  const ledger = makeOpenSegmentLedger();
  const snapshot = ledger.snapshot();
  const segmentId = snapshot.openSegmentId;
  const recovered = recoverOpenSegments(snapshot, 1800);
  assert.equal(recovered.ok, true);
  assert.deepEqual(recovered.recoveredIds, [segmentId]);
  assert.equal(recovered.snapshot.openSegmentId, null);
  const closed = recovered.snapshot.entries.find((entry) => entry.segmentId === segmentId);
  assert.equal(closed.state, 'INCOMPLETE');
  assert.equal(closed.closeReason, 'RELOAD');
  assert.equal(closed.closeTick, 1800);
  assert.equal(recovered.snapshot.counters.segmentsIncomplete, 1);
  const target = createSegmentLedger({ maxRetained: 8 });
  const restored = target.restore(recovered.snapshot);
  assert.equal(restored.ok, true, `restore failed: ${restored.reason}`);
  assert.equal(target.getSegment(segmentId).state, 'INCOMPLETE');
  assert.equal(target.getSegment(segmentId).closeReason, 'RELOAD');
  assert.equal(target.getOpenSegment(), null);

  // The source snapshot is untouched.
  assert.equal(snapshot.openSegmentId, segmentId);
  assert.equal(snapshot.entries.find((entry) => entry.segmentId === segmentId).state, 'OPEN');

  // Generic recovery-list shape plus modes openSegments dedupes IDs and marks all INCOMPLETE.
  const generic = {
    version: '340-checkpoint-segments-v1',
    openSegments: [
      { segmentId: 'seg:a', state: 'OPEN', openTick: 5, mode: 'MANUAL' },
      { segmentId: 'seg:b', state: 'OPEN', openTick: 9, mode: 'LEARNING' },
    ],
  };
  const discovered = recoverOpenSegmentsFromCheckpoint({
    segments: generic,
    modes: { openSegments: [{ segmentId: 'seg:b', state: 'OPEN', openTick: 9 }, { segmentId: 'seg:c', state: 'OPEN', openTick: 12 }] },
  }, 1800);
  assert.equal(discovered.ok, true);
  assert.deepEqual(discovered.recoveredIds, ['seg:a', 'seg:b', 'seg:c']);
  assert.deepEqual(discovered.segmentsSnapshot.openSegments, []);
  for (const item of discovered.recoveredSegments) {
    assert.equal(item.state, 'INCOMPLETE');
    assert.equal(item.closeReason, 'RELOAD');
    assert.equal(item.closeTick, 1800);
  }
});

/* -------------------------------------------------------------------------- */
/* Close/retry, protected facts, reset/dispose and structural purity          */
/* -------------------------------------------------------------------------- */

test('close writes progress then final checkpoint, reports per-part status and retryClose retries failures', async () => {
  const baseAdapter = createMemoryStorageAdapter();
  let failProgress = false;
  const adapter = {
    ...baseAdapter,
    async openDatabase(options) {
      const connection = await baseAdapter.openDatabase(options);
      return {
        get name() { return connection.name; },
        get version() { return connection.version; },
        get closed() { return connection.closed; },
        close() { return connection.close(); },
        runTransaction(stores, mode, executor) {
          if (mode === 'readwrite' && stores.includes('progress') && failProgress) {
            failProgress = false;
            const error = new Error('Injected quota rejection');
            error.name = 'QuotaExceededError';
            return Promise.reject(error);
          }
          return connection.runTransaction(stores, mode, executor);
        },
      };
    },
  };
  const repository = await openRepository(adapter);
  const service = createCheckpointService({
    repository,
    context: makeContext(),
    versions: VERSIONS,
    domainAdapters: makeCaptureAdapters((tick) => makeRealSlots(tick)),
  });
  const autosave = createTickAutosave({ service });
  const zeroClose = await autosave.close({ tick: 0 });
  assert.equal(zeroClose.status, CHECKPOINT_CODES.NOTHING_TO_SAVE);
  autosave.dispose();
  service.dispose();
  await repository.close();

  // New lifecycle for failed -> retry successful close on an isolated adapter.
  failProgress = true;
  const repo2 = await openRepository(adapter);
  const service2 = createCheckpointService({
    repository: repo2,
    context: makeContext(),
    versions: VERSIONS,
    domainAdapters: makeCaptureAdapters((tick) => makeRealSlots(tick)),
  });
  const autosave2 = createTickAutosave({ service: service2 });
  const failedClose = await autosave2.close({ tick: 1800 });
  assert.equal(failedClose.ok, false, JSON.stringify(failedClose));
  assert.equal(failedClose.status, CHECKPOINT_CODES.FAILED, JSON.stringify(failedClose));
  assert.equal(failedClose.retryable, true);
  assert.equal(failedClose.parts.progression.status, 'REJECTED');
  assert.equal(failedClose.parts.checkpoint.status, 'NOT_REQUESTED');
  assert.equal(await repo2.count('checkpoints'), 0);
  assert.equal(autosave2.status().label, 'SAVE_FAILED');
  assert.equal(autosave2.status().periodicFrozen, true);
  const tickAfterClose = autosave2.onTick(3600);
  assert.equal(tickAfterClose.ok, false);
  assert.equal(tickAfterClose.code, CHECKPOINT_CODES.CLOSING);
  const retried = await autosave2.retryClose();
  assert.equal(retried.ok, true, JSON.stringify(retried));
  assert.equal(retried.status, CHECKPOINT_CODES.SAVED);
  assert.equal(retried.parts.progression.status, 'COMMITTED');
  assert.equal(retried.parts.checkpoint.status, 'COMMITTED');
  assert.equal(retried.unsavedTicks, 0);
  assert.equal(retried.durableTick, 1800);
  assert.equal(await repo2.count('checkpoints'), 1);
  const secondClose = await autosave2.close({ tick: 1800 });
  assert.equal(secondClose.status, CHECKPOINT_CODES.CLOSED_ALREADY);
  assert.equal(autosave2.status().viewPhase, 'CLOSED');
  assert.equal(autosave2.status().claimsCompletedSave, true);
  autosave2.dispose();
  service2.dispose();
  await repo2.close();
});

test('stop/resume, flow control, registry and service dispose are explicit and idempotent', async () => {
  const repository = await openRepository();
  const registry = createProtectedFactRegistry({ maxFacts: 1 });
  const service = createCheckpointService({
    repository,
    context: makeContext(),
    versions: VERSIONS,
    domainAdapters: makeCaptureAdapters((tick) => makeRealSlots(tick)),
    protectedFactsRegistry: registry,
  });
  const autosave = createTickAutosave({ service });
  assert.equal(registry.add({ factId: 'f1', kind: 'COMMERCIAL_EVENT', tick: 1, payload: { fare: 1 } }).ok, true);
  const overflow = registry.add({ factId: 'f2', kind: 'COMMERCIAL_EVENT', tick: 2, payload: { fare: 2 } });
  assert.equal(overflow.code, CHECKPOINT_CODES.PROTECTED_OVERFLOW);
  // Triggering a capture while registry is suspended does not add new facts; explicit resume controls suspension.
  const resumed = autosave.resume();
  assert.equal(resumed.ok, true);
  assert.equal(autosave.status().suspended, false);
  const due = autosave.onTick(1800);
  assert.equal(due.ok, true);
  await autosave.whenIdle();
  assert.equal(autosave.status().lastSavedTick, 1800);
  const committed = await repository.get('checkpoints', checkpointRecordId(SESSION_ID, 1));
  assert.equal(committed.body.protectedFacts.length, 1);
  assert.equal(committed.body.protectedFacts[0].factId, 'f1');
  assert.equal(registry.list().length, 0, 'durably committed protected facts are released');
  assert.equal(autosave.status().lastProtectedFactsReleased, 1);

  // dispose transitions are terminal/idempotent.
  assert.equal(autosave.dispose().disposed, true);
  assert.equal(autosave.dispose().alreadyDisposed, true);
  assert.equal(autosave.onTick(3600).code, CHECKPOINT_CODES.DISPOSED);
  assert.equal(autosave.status().phase, 'DISPOSED');
  service.dispose();
  assert.equal(service.dispose().alreadyDisposed, true);
  assert.equal(service.captureAtTick(3600).code, CHECKPOINT_CODES.DISPOSED);
  assert.equal(await service.loadLatest({ sessionId: SESSION_ID }).then((result) => result.code), CHECKPOINT_CODES.DISPOSED);
  assert.equal(registry.dispose().disposed, true);
  assert.equal(registry.dispose().alreadyDisposed, true);
});

test('deterministic layer avoids wall clock, timers, DOM, randomness and global storage APIs', async () => {
  const source = await readFile(new URL('../src/core/checkpoints.js', import.meta.url), 'utf8');
  const stripped = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  const forbidden = [
    /\bnew\s+Date\b/,
    /\bDate\.now\b/,
    /\bperformance\.now\b/,
    /\bMath\.random\b/,
    /\bsetTimeout\b/,
    /\bsetInterval\b/,
    /\brequestAnimationFrame\b/,
    /\bwindow\b/,
    /\bdocument\b/,
    /\blocalStorage\b/,
    /\bsessionStorage\b/,
    /\bindexedDB\b/,
    /\bWebSocket\b/,
    /\bfetch\s*\(/,
  ];
  for (const pattern of forbidden) {
    assert.equal(pattern.test(stripped), false, `forbidden token ${pattern} in checkpoints.js`);
  }
  assert.equal(/from\s+['"]\.\.\/(?:render|ui|world)\//.test(source), false);
});
