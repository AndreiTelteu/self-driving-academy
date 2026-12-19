/**
 * Deterministic tests for PBI 342: `.sdasave` format — SDA-CJSON-1 canonical
 * JSON, strict parser, SHA-256 envelope/checksum, published budget table,
 * exact read order and closed rejection codes, coherent export job,
 * preview/staging/atomic import with digest re-read, launch semantics, legacy
 * wrap and structural purity.
 *
 * Uses real domain snapshots/validators and the real in-memory repository
 * adapter plus fake ports for world preparation/publish and failure injection.
 * No wall clock, DOM, timers, network or unseeded randomness is used.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import {
  PROFILE_TRANSFER_CODES,
  SAVEFILE_BUDGET_TABLE,
  SAVEFILE_BUDGET_TABLE_VERSION,
  SAVEFILE_CODES,
  SAVEFILE_EXPORT_STEPS,
  SAVEFILE_IMPORT_CLEARED_STORES,
  SAVEFILE_IMPORT_STEPS,
  SAVEFILE_IMPORT_STORES,
  SAVEFILE_LIMITS,
  SAVEFILE_PAYLOAD_SCHEMA,
  SAVEFILE_ROW_STORES,
  SAVEFILE_SLOT_KEYS,
  SavefileError,
  buildDecorSlot,
  buildSavefile,
  buildSessionArchive,
  canonicalSavefileJSON,
  captureCoherentCheckpoint,
  computePreviewId,
  deriveSessionRows,
  exportSavefile,
  importSavefile,
  parseStrictSavefileJSON,
  previewSavefile,
  readSavefile,
  savefileDigest,
  summarizeSavefile,
  wrapLegacySessionArchive,
} from '../src/core/savefile.js';
import {
  CHECKPOINT_DEFAULT_VERSIONS,
  CHECKPOINT_FORMAT,
  CHECKPOINT_SESSION_KINDS,
  buildCheckpointRecord,
} from '../src/core/checkpoints.js';
import {
  createMemoryStorageAdapter,
  createPersistenceRepository,
} from '../src/core/persistence.js';
import { createSettings } from '../src/core/settings.js';
import {
  createProfileStore,
  validateProfileDelta,
} from '../src/sim/profiles.js';
import { createSegmentLedger } from '../src/sim/segments.js';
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
  DAILY_OBJECTIVE_TYPES,
  DAILY_ROW_STATES,
  createDailyMissions,
} from '../src/sim/daily.js';
import { createChallengeDirector } from '../src/sim/challenge-director.js';
import {
  CAMPAIGN_DEFINITIONS,
  createCampaign,
} from '../src/sim/campaign.js';
import { createTutorial } from '../src/sim/tutorial.js';
import { createMissionTracker } from '../src/sim/missions.js';

const VERSIONS = Object.freeze({
  engine: 'shuto-engine-v1',
  physics: CHECKPOINT_DEFAULT_VERSIONS.physics,
  map: 'map-sdasave-v1',
});
const DAY = Object.freeze({
  timeZone: 'UTC',
  localDate: '2026-12-17',
  dayStartMs: 1_797_465_600_000,
  dayLengthMs: 86_400_000,
  utcOffsetMinutes: 0,
  observedAtMs: 1_797_465_600_000 + 3_600_000,
});
const DAILY_CAPS = Object.freeze({
  controls: ['AUTO', 'MANUAL', 'LEARNING'],
  vehicleClasses: ['sedan', 'compact'],
  learningKeys: ['following_time_headway', 'speed_delta_urban'],
  campaignCompleted: [],
  zones: ['zone-hospital', 'zone-terminal'],
});
const CREATED_AT = '2026-12-19T12:00:00.000Z';
const encoder = new TextEncoder();

function utf8Bytes(text) {
  return encoder.encode(text).length;
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function makeDailyReward(daily, sessionId) {
  const row = daily.readModel().rows.find((entry) => entry.objectiveType === DAILY_OBJECTIVE_TYPES.DROPOFFS
    && entry.controlRequirement === 'ANY' && entry.allowsManual === true);
  if (!row) return false;
  const target = Number(row.target);
  for (let index = 0; index < target; index += 1) {
    const tick = daily.tick + 10;
    const rideId = `ride:daily-${index + 1}`;
    const advanced = daily.advance(tick);
    if (!advanced.ok) return false;
    const base = {
      version: 1,
      tick,
      sessionId,
      worldEpoch: 0,
      learningEpoch: 0,
      entities: [],
    };
    const pickup = daily.ingestEvent({
      ...base,
      eventId: `daily-pickup-${index + 1}`,
      type: 'PICKUP',
      payload: { vehicleId: `taxi:${index + 1}`, rideId },
    });
    const dropoffTick = tick + 2;
    if (!daily.advance(dropoffTick).ok) return false;
    const dropoff = daily.ingestEvent({
      ...base,
      tick: dropoffTick,
      eventId: `daily-dropoff-${index + 1}`,
      type: 'DROPOFF',
      payload: { vehicleId: `taxi:${index + 1}`, rideId },
    });
    if (!pickup.ok || !dropoff.ok) return false;
  }
  return daily.readModel().rows.some((entry) => entry.instanceId === row.instanceId
    && entry.state === DAILY_ROW_STATES.COMPLETED)
    && daily.readModel().rewards.length === 1;
}

/**
 * Build a complete coherent fixture from real domain modules. Every snapshot
 * is produced by the real domain factory; no gameplay value is invented.
 */
function makeFixture(options = {}) {
  const playerId = options.playerId ?? 'player:sdasave';
  const sessionId = options.sessionId ?? 'session:sdasave';
  const sessionKind = options.sessionKind ?? 'ACADEMY';
  const profileId = options.profileId ?? 'profile-sdasave';
  const engineVersion = VERSIONS.engine;
  const tick = options.tick ?? 120;
  const generation = options.generation ?? 1;
  const worldEpoch = options.worldEpoch ?? 0;
  const learningEpoch = options.learningEpoch ?? 0;
  const economyEpoch = options.economyEpoch ?? 0;
  const xpMicroXp = options.xpMicroXp ?? 100_000_000;
  const settings = createSettings({ playerId });
  if (options.remap) {
    const remapped = settings.remap('TAKE_MANUAL', options.remap);
    assert.equal(remapped.ok, true, `remap failed: ${remapped.reason}`);
  }
  const profileStore = createProfileStore({
    engineVersion,
    validateDelta: validateProfileDelta,
  });
  const base = profileStore.createBase({
    profileId,
    versionId: `${profileId}-v1`,
    reason: 'BASE',
  });
  assert.equal(base.ok, true, `profile base failed: ${base.code}`);
  const segmentLedger = createSegmentLedger({ maxRetained: 8 });
  if (options.openSegment !== false) {
    const opened = segmentLedger.openSegment({
      sessionId,
      worldEpoch,
      playerId,
      profileId,
      learningEpoch,
      baseVersionId: base.versionId,
      vehicleId: 'vehicle:hero:0',
      incarnation: 0,
      classId: 'sedan',
      inputSource: 'PLAYER',
      mode: 'MANUAL',
      learningEligible: false,
      engineVersion,
      mapVersion: VERSIONS.map,
      catalogVersion: 'catalog-v1',
      controlPreferencesVersion: 'prefs-v1',
      openTick: Math.max(0, tick - 10),
    });
    assert.equal(opened.ok, true, `openSegment failed: ${opened.reason}`);
  }
  const recorder = createTickRecorder({
    maxSamples: 64,
    maxSegments: 4,
    anchorTick: 0,
    sampleCadenceTicks: 6,
  });
  const modes = createControlAuthority({
    sessionId,
    worldEpoch,
    learningEpoch: 0,
    startTick: 0,
    vehicles: [
      { vehicleId: 'vehicle:hero:0', classId: 'sedan', playerId },
    ],
  });
  modes.step(0);
  const clock = createEconomyClock({ startTick: 0 });
  if (tick > 0) clock.advance(tick);
  const tariff = createTariffProgram({ tick: 0 });
  const ledger = createSettlementLedger({ tariff, tick: 0 });
  let settlement = null;
  if (options.settlement) {
    const quote = tariff.quote({
      rideId: `ride:${sessionId}`,
      requestId: `request:${sessionId}`,
      taxiId: 'taxi:1',
      vehicleKind: TARIFF_VEHICLE_KINDS.TAXI,
      plannedDistanceM: 2500,
      referenceDurationSeconds: 120,
      tick: 120,
    });
    assert.equal(quote.status, 'QUOTED', `quote failed: ${quote.status}`);
    settlement = ledger.settle({
      rideId: `ride:${sessionId}`,
      state: 'COMPLETED',
      reason: null,
      tick: 130,
      passengerAboard: true,
    });
    assert.equal(settlement.status, 'SETTLED', `settle failed: ${settlement.status}`);
  }
  const reviews = createReviewStore({ tick: 0 });
  const kpi = createKpiStore({ tick: 0 });
  if (settlement) {
    kpi.applySettlement({
      rideId: `ride:${sessionId}`,
      state: 'COMPLETED',
      tick: 130,
      revenueMinorUnits: settlement.totals?.driverNetMinorUnits ?? settlement.settlement?.fare?.totalMinorUnits ?? 100000,
    });
  }
  const companyFinance = createCompanyFinanceLedger({ tick: 0 });
  if (settlement) {
    companyFinance.recordRideCost({
      rideId: `ride:${sessionId}`,
      tick: 130,
      terminalState: 'COMPLETED',
      passengerAboard: true,
      revenueMinorUnits: settlement.totals?.driverNetMinorUnits ?? settlement.settlement?.fare?.totalMinorUnits ?? 100000,
      plannedDistanceM: 2500,
      incidentCount: 0,
      settlementId: `ride-settlement:ride:${sessionId}`,
      pricingVersion: 'tariffs-sda-v1',
    });
  }
  const progress = createPlayerProgress({ playerId });
  if (xpMicroXp > 0) {
    const credited = progress.creditDaily({
      instanceId: `fixture-daily-${xpMicroXp}`,
      kind: 'XP',
      status: 'GRANTED',
      amountMicroXp: xpMicroXp,
      tick: Math.min(tick, 120),
    });
    assert.equal(credited.ok, true, `creditDaily failed: ${credited.reason}`);
  }
  const daily = createDailyMissions({ playerId });
  const activated = daily.activate({ sessionId, worldEpoch });
  assert.equal(activated.ok, true, `daily activate failed: ${activated.reason}`);
  const calendar = daily.advanceCalendar(DAY, DAILY_CAPS);
  assert.equal(calendar.ok, true, `daily calendar failed: ${calendar.reason}`);
  if (options.dailyReward) {
    assert.equal(makeDailyReward(daily, sessionId), true, 'daily reward fixture failed');
  }
  const director = createChallengeDirector({ playerId, seed: 20261217 });
  const campaign = createCampaign({ progress: createPlayerProgress({ playerId }) });
  const campaignStarted = campaign.start({ missionId: 'campaign-1-first-taxi' });
  assert.equal(campaignStarted.ok, true, `campaign start failed: ${campaignStarted.reason}`);
  const tutorial = createTutorial();
  assert.equal(tutorial.start({ tick: 0 }).ok, true);
  const tracker = createMissionTracker({
    namespace: 'campaign',
    definitions: CAMPAIGN_DEFINITIONS,
    tick: 0,
  });
  const trackerStarted = tracker.start({ missionId: 'campaign-1-first-taxi' });
  assert.equal(trackerStarted.ok, true, `tracker start failed: ${trackerStarted.reason}`);
  const jobs = options.jobs ?? [];
  const slots = {
    settings: settings.snapshot(),
    profiles: {
      version: '296-profiles-v1',
      profileId,
      engineVersion,
      activeVersionId: base.versionId,
      baseVersionId: base.versionId,
      learningEpoch,
      versions: profileStore.listVersions(profileId),
    },
    segments: segmentLedger.snapshot(),
    telemetry: recorder.snapshot(),
    modes: modes.snapshot(),
    fleetActors: {
      version: '310-fleet-actors-v1',
      sessionId,
      tick,
      playerVehicleId: 'vehicle:hero:0',
      selectedVehicleId: null,
      actors: [],
    },
    taxiService: {
      version: '321-live-taxi-service-v1',
      tick,
      readModel: { tick, vehicles: [], activeRides: [], passenger: null, revenueMinorUnits: 0 },
      stats: { activeRides: 0, revenueMinorUnits: 0 },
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
    jobs: { version: '340-checkpoint-jobs-v1', jobs },
    world: {
      version: '340-checkpoint-world-v1',
      sessionId,
      sessionKind,
      tick,
      hero: { x: -3, z: 68, yaw: 0, speed: 0 },
      controls: { gas: 0, brake: 0, turn: 0, handbrake: 0 },
      raceMode: 'free',
      vehicle: 0,
    },
  };
  const context = {
    sessionId,
    sessionKind,
    playerId,
    profileId,
    activeVersionId: base.versionId,
    worldEpoch,
    learningEpoch,
    economyEpoch,
    versions: VERSIONS,
  };
  const recordResult = buildCheckpointRecord({
    context,
    tick,
    generation,
    slots,
    protectedFacts: options.protectedFacts ?? [],
  });
  assert.equal(recordResult.ok, true, `buildCheckpointRecord failed: ${recordResult.code} ${recordResult.reason}`);
  const archiveResult = buildSessionArchive({ record: recordResult.record });
  assert.equal(archiveResult.ok, true, `buildSessionArchive failed: ${archiveResult.code} ${archiveResult.reason} ${archiveResult.message}`);
  const defaultJobs = options.jobs === undefined ? [] : options.jobs;
  return {
    playerId,
    sessionId,
    sessionKind,
    profileId,
    engineVersion,
    tick,
    generation,
    worldEpoch,
    learningEpoch,
    economyEpoch,
    xpMicroXp,
    context,
    slots,
    record: recordResult.record,
    archive: archiveResult.archive,
    rows: archiveResult.rows,
    digests: archiveResult.digests,
    jobs: defaultJobs,
    dailySnapshot: slots.daily,
  };
}

function makeEnvelopeInput(fixture, options = {}) {
  return {
    createdAt: options.createdAt ?? CREATED_AT,
    versions: { ...VERSIONS, schema: SAVEFILE_PAYLOAD_SCHEMA },
    sessions: {
      ACADEMY: fixture.sessionKind === 'ACADEMY' ? fixture.archive : null,
      CHAOS: fixture.sessionKind === 'CHAOS' ? fixture.archive : null,
    },
    decor: options.decor ?? { ACADEMY: null, CHAOS: null },
    replays: options.replays ?? [],
    activeSessionKind: options.activeSessionKind,
  };
}

function buildFixtureSavefile(fixture, options = {}) {
  const built = buildSavefile(makeEnvelopeInput(fixture, options), {
    slotValidators: options.slotValidators,
  });
  assert.equal(built.ok, true, `buildSavefile failed: ${built.code} ${built.reason} ${built.message}`);
  return built;
}

function rechecksum(envelope) {
  const copy = clone(envelope);
  const { checksum, ...withoutChecksum } = copy;
  return {
    ...withoutChecksum,
    checksum: {
      algorithm: 'SHA-256',
      canonicalization: 'SDA-CJSON-1',
      value: savefileDigest(withoutChecksum),
    },
  };
}

/** Craft an envelope with accurate sizes/checksum around raw slot values. */
function craftEnvelope(parts) {
  const versions = parts.versions ?? { ...VERSIONS, schema: SAVEFILE_PAYLOAD_SCHEMA };
  const sessions = parts.sessions ?? { ACADEMY: null, CHAOS: null };
  const decor = parts.decor ?? { ACADEMY: null, CHAOS: null };
  const replays = parts.replays ?? [];
  const createdAt = parts.createdAt ?? CREATED_AT;
  const payloadBase = {
    versions,
    sessions,
    decor,
    optional: { replays },
  };
  const payloadBaseNoSizes = clone(payloadBase);
  const slotValues = {
    versions,
    'sessions.ACADEMY': sessions.ACADEMY,
    'sessions.CHAOS': sessions.CHAOS,
    'decor.ACADEMY': decor.ACADEMY,
    'decor.CHAOS': decor.CHAOS,
    'optional.replays': replays,
  };
  const slots = {};
  for (const key of SAVEFILE_SLOT_KEYS) {
    slots[key] = utf8Bytes(canonicalSavefileJSON(slotValues[key]));
  }
  const payloadBytes = utf8Bytes(canonicalSavefileJSON(payloadBaseNoSizes));
  let totalBytes = 0;
  let base = null;
  for (let index = 0; index < 8; index += 1) {
    const payload = {
      ...payloadBase,
      sizes: { slots, payloadBytes, totalBytes, capBytes: SAVEFILE_LIMITS.maxSavefileBytes },
    };
    base = {
      format: 'self-driving-academy-save',
      formatVersion: parts.formatVersion ?? 1,
      integrityVersion: parts.integrityVersion ?? 1,
      schemaVersion: parts.schemaVersion ?? 1,
      createdAt,
      payload,
    };
    const probe = {
      ...base,
      checksum: { algorithm: 'SHA-256', canonicalization: 'SDA-CJSON-1', value: '0'.repeat(64) },
    };
    const measured = utf8Bytes(canonicalSavefileJSON(probe));
    if (measured === totalBytes) break;
    totalBytes = measured;
  }
  return {
    ...base,
    checksum: {
      algorithm: 'SHA-256',
      canonicalization: 'SDA-CJSON-1',
      value: savefileDigest(base),
    },
  };
}

function canonicalClone(value) {
  return JSON.parse(canonicalSavefileJSON(value));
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

async function dbState(repository) {
  const stores = {};
  for (const store of ['meta', ...SAVEFILE_ROW_STORES, 'checkpoints']) {
    let rows = [];
    try {
      rows = await repository.getAll(store);
    } catch {
      rows = [];
    }
    stores[store] = rows;
  }
  return canonicalSavefileJSON(stores);
}

function makeWorldPort(options = {}) {
  const events = [];
  const state = {
    prepareCalls: 0,
    publishCalls: 0,
    discardCalls: 0,
    prepared: null,
    published: null,
    discarded: null,
    prepareDbDigest: null,
    publishContexts: [],
  };
  return {
    events,
    state,
    async prepare(plan) {
      state.prepareCalls += 1;
      events.push('prepare');
      if (options.onPrepare) await options.onPrepare(plan, state);
      if (options.throwPrepare) throw new Error('prepare exploded');
      if (options.failPrepare) return { ok: false, reason: options.failPrepare };
      state.prepared = { token: `prepared-${state.prepareCalls}`, plan };
      return { ok: true, prepared: state.prepared };
    },
    async publish(prepared, context) {
      state.publishCalls += 1;
      events.push('publish');
      state.published = { prepared, context };
      if (options.failPublish) return { ok: false, reason: options.failPublish };
      return { ok: true };
    },
    async discard(prepared, info) {
      state.discardCalls += 1;
      events.push('discard');
      state.discarded = { prepared, info };
      return { ok: true };
    },
  };
}

function makeSpyRepository(repository, options = {}) {
  const calls = { runTransaction: 0, order: [] };
  return {
    calls,
    get state() { return repository.state; },
    get role() { return options.role ?? repository.role; },
    get reason() { return repository.reason; },
    get: (...args) => repository.get(...args),
    getAll: (...args) => repository.getAll(...args),
    count: (...args) => repository.count(...args),
    put: (...args) => repository.put(...args),
    remove: (...args) => repository.remove(...args),
    runTransaction: async (request) => {
      calls.runTransaction += 1;
      calls.order.push('tx');
      if (options.tamperPut) {
        const res = await repository.runTransaction({
          ...request,
          execute: async (tx) => {
            const wrapped = {
              get: (...a) => tx.get(...a),
              getAll: (...a) => tx.getAll(...a),
              count: (...a) => tx.count(...a),
              delete: (...a) => tx.delete(...a),
              clear: (...a) => tx.clear(...a),
              put: async (store, record) => {
                if (store === options.tamperPut.store && record[options.tamperPut.keyPath] === options.tamperPut.key) {
                  const changed = clone(record);
                  if (options.tamperPut.mutate) options.tamperPut.mutate(changed);
                  else if (store === 'progress') changed.body.tick = (changed.body.tick ?? 0) + 1;
                  return tx.put(store, changed);
                }
                return tx.put(store, record);
              },
            };
            return request.execute(wrapped);
          },
        });
        calls.order.push(`tx:${res.status}`);
        return res;
      }
      const res = await repository.runTransaction(request);
      calls.order.push(`tx:${res.status}`);
      return res;
    },
  };
}

/* -------------------------------------------------------------------------- */
/* Canonical JSON, strict parser and checksum                                 */
/* -------------------------------------------------------------------------- */

test('SDA-CJSON-1 canonical JSON sorts keys by code units, preserves arrays, normalizes -0 and rejects invalid values', () => {
  assert.equal(canonicalSavefileJSON({ b: 1, a: 2, Z: 3 }), '{"Z":3,"a":2,"b":1}');
  assert.equal(canonicalSavefileJSON({ b: [2, 1], a: { d: -0, c: 'x' } }), '{"a":{"c":"x","d":0},"b":[2,1]}');
  assert.equal(canonicalSavefileJSON('\u00e9'), canonicalSavefileJSON('\u00e9'));
  assert.notEqual(canonicalSavefileJSON('\u00e9'), canonicalSavefileJSON('e\u0301'));
  assert.equal(canonicalSavefileJSON(1.5), '1.5');
  assert.equal(canonicalSavefileJSON(9007199254740991), '9007199254740991');

  assert.throws(() => canonicalSavefileJSON(NaN), (error) => error instanceof SavefileError && error.code === 'INVALID_NUMBER');
  assert.throws(() => canonicalSavefileJSON(Infinity), (error) => error.code === 'INVALID_NUMBER');
  assert.throws(() => canonicalSavefileJSON(9007199254740992), (error) => error.code === 'INVALID_NUMBER' && error.reason === 'UNSAFE_INTEGER');
  assert.throws(() => canonicalSavefileJSON(undefined), (error) => error.code === 'PARSE_ERROR');
  assert.throws(() => canonicalSavefileJSON({ a: undefined }), (error) => error.code === 'PARSE_ERROR');
  assert.throws(() => canonicalSavefileJSON(() => 1), (error) => error.code === 'PARSE_ERROR');
  assert.throws(() => canonicalSavefileJSON(JSON.parse('{"__proto__":1}')), (error) => error.code === 'PARSE_ERROR' && error.reason === 'DANGEROUS_KEY');
  assert.throws(() => canonicalSavefileJSON({ constructor: 1 }), (error) => error.reason === 'DANGEROUS_KEY');
  assert.throws(() => canonicalSavefileJSON({ prototype: 1 }), (error) => error.reason === 'DANGEROUS_KEY');
  const sparse = [];
  sparse[0] = 1;
  sparse[2] = 3;
  assert.throws(() => canonicalSavefileJSON(sparse), (error) => error.reason === 'SPARSE_ARRAY');
  const cyclic = {};
  cyclic.self = cyclic;
  assert.throws(() => canonicalSavefileJSON(cyclic), (error) => error.reason === 'CYCLIC_STRUCTURE');

  const expected = createHash('sha256').update(canonicalSavefileJSON('abc')).digest('hex');
  assert.equal(savefileDigest('abc'), expected);
  assert.match(savefileDigest({ b: 1, a: 2 }), /^[0-9a-f]{64}$/);
  assert.equal(savefileDigest({ a: 2, b: 1 }), savefileDigest({ b: 1, a: 2 }));
});

test('strict parser rejects duplicate keys, trailing content, invalid literals, dangerous keys, truncation and depth overflow', () => {
  assert.equal(parseStrictSavefileJSON('{"a":1,"b":[2,3]}').ok, true);
  const parsedNegZero = parseStrictSavefileJSON('{"x":-0}');
  assert.equal(parsedNegZero.ok, true);
  assert.equal(Object.is(parsedNegZero.value.x, -0), false);
  assert.equal(parsedNegZero.value.x, 0);
  assert.equal(parseStrictSavefileJSON('{"a":1,"a":2}').code, SAVEFILE_CODES.DUPLICATE_KEY);
  assert.equal(parseStrictSavefileJSON('{"x":{"k":1,"k":2}}').code, SAVEFILE_CODES.DUPLICATE_KEY);
  assert.equal(parseStrictSavefileJSON('{"a":1} trailing').code, SAVEFILE_CODES.TRAILING_CONTENT);
  assert.equal(parseStrictSavefileJSON('{"a":').code, SAVEFILE_CODES.PARSE_ERROR);
  assert.equal(parseStrictSavefileJSON('{"a":NaN}').code, SAVEFILE_CODES.PARSE_ERROR);
  assert.equal(parseStrictSavefileJSON('{"a":Infinity}').code, SAVEFILE_CODES.PARSE_ERROR);
  assert.equal(parseStrictSavefileJSON('{"a":01}').code, SAVEFILE_CODES.PARSE_ERROR);
  assert.equal(parseStrictSavefileJSON('{"a":1.}').code, SAVEFILE_CODES.PARSE_ERROR);
  assert.equal(parseStrictSavefileJSON('{"a":1e999}').code, SAVEFILE_CODES.INVALID_NUMBER);
  assert.equal(parseStrictSavefileJSON('{"a":1e999}').reason, 'NON_FINITE_NUMBER');
  assert.equal(parseStrictSavefileJSON('{"__proto__":1}').reason, 'DANGEROUS_KEY');
  assert.equal(parseStrictSavefileJSON('{"constructor":1}').reason, 'DANGEROUS_KEY');
  assert.equal(parseStrictSavefileJSON('{"prototype":1}').reason, 'DANGEROUS_KEY');
  assert.equal(parseStrictSavefileJSON('{"a":"\\ud800"}').code, SAVEFILE_CODES.PARSE_ERROR);
  assert.equal(parseStrictSavefileJSON('{"a":1,}').code, SAVEFILE_CODES.PARSE_ERROR);
  assert.equal(parseStrictSavefileJSON('["sparse",,]').code, SAVEFILE_CODES.PARSE_ERROR);
  const deep = `${'['.repeat(60)}0${']'.repeat(60)}`;
  assert.equal(parseStrictSavefileJSON(deep).code, SAVEFILE_CODES.PARSE_ERROR);
  assert.equal(parseStrictSavefileJSON(deep).reason, 'DEPTH_EXCEEDED');
});

/* -------------------------------------------------------------------------- */
/* Budget table, envelope, slots, decor, replays, sizes                      */
/* -------------------------------------------------------------------------- */

test('published budget table records the savefile cap, replay limits and record/body limits', () => {
  assert.equal(SAVEFILE_BUDGET_TABLE_VERSION, '342-savefile-budgets-v1');
  assert.equal(SAVEFILE_BUDGET_TABLE.version, SAVEFILE_BUDGET_TABLE_VERSION);
  assert.equal(SAVEFILE_BUDGET_TABLE.savefileCapBytes, 12_285_272);
  assert.equal(SAVEFILE_LIMITS.maxSavefileBytes, 12_285_272);
  assert.equal(SAVEFILE_BUDGET_TABLE.replays.maxCount, 4);
  assert.equal(SAVEFILE_BUDGET_TABLE.replays.maxDecodedBytes, 4 * 1024 * 1024);
  assert.equal(SAVEFILE_BUDGET_TABLE.replays.maxTotalDecodedBytes, 4 * 1024 * 1024);
  assert.equal(SAVEFILE_BUDGET_TABLE.record.maxBodyBytes, 262144);
  assert.equal(SAVEFILE_BUDGET_TABLE.record.maxRecordBytes, 1048576);
  assert.equal(SAVEFILE_BUDGET_TABLE.list.maxListRows, 512);
  assert.equal(Object.isFrozen(SAVEFILE_BUDGET_TABLE), true);
  assert.deepEqual(Object.keys(SAVEFILE_CODES), [
    'CHECKSUM_MISMATCH', 'DUPLICATE_KEY', 'PARSE_ERROR', 'TRAILING_CONTENT',
    'FILE_TOO_LARGE', 'MISSING_FIELD', 'UNSUPPORTED_ALGORITHM',
    'UNSUPPORTED_CANONICALIZATION', 'UNSUPPORTED_INTEGRITY',
    'FORMAT_VERSION_TOO_NEW', 'SCHEMA_TOO_NEW', 'UNSUPPORTED_SCHEMA',
    'REPLAY_INVALID', 'REPLAY_TOO_LARGE', 'INVALID_COUNTER', 'INVALID_NUMBER',
    'DECOR_SESSION_MISMATCH', 'DUPLICATE_SESSION', 'ACTIVE_SESSION_MISSING',
    'SAVEFILE_EMPTY', 'LEGACY_SAVEFILE', 'PREVIEW_REQUIRED', 'PREVIEW_STALE',
    'WRITER_REQUIRED', 'CANCELLED', 'WORLD_PREPARE_FAILED',
  ]);
  assert.equal(PROFILE_TRANSFER_CODES.PROFILE_CHECKSUM_MISMATCH, 'PROFILE_CHECKSUM_MISMATCH');
  assert.equal(PROFILE_TRANSFER_CODES.HISTORY_INCOMPLETE, 'HISTORY_INCOMPLETE');
});

test('envelope has exact format/versions, canonical sizes balance and round-trips through strict read', () => {
  const fixture = makeFixture({ settlement: true, dailyReward: true });
  const built = buildFixtureSavefile(fixture);
  const envelope = built.envelope;
  assert.equal(envelope.format, 'self-driving-academy-save');
  assert.equal(envelope.formatVersion, 1);
  assert.equal(envelope.integrityVersion, 1);
  assert.equal(envelope.schemaVersion, 1);
  assert.equal(envelope.createdAt, CREATED_AT);
  assert.deepEqual(envelope.payload.versions, {
    engine: VERSIONS.engine,
    physics: VERSIONS.physics,
    map: VERSIONS.map,
    schema: SAVEFILE_PAYLOAD_SCHEMA,
  });
  assert.deepEqual(
    { algorithm: envelope.checksum.algorithm, canonicalization: envelope.checksum.canonicalization },
    { algorithm: 'SHA-256', canonicalization: 'SDA-CJSON-1' },
  );
  assert.match(envelope.checksum.value, /^[0-9a-f]{64}$/);
  const { checksum, ...withoutChecksum } = envelope;
  assert.equal(checksum.value, savefileDigest(withoutChecksum));
  assert.equal(built.text, canonicalSavefileJSON(envelope));
  assert.equal(built.bytes.length, utf8Bytes(built.text));
  assert.equal(built.sizes.totalBytes, built.bytes.length);
  assert.equal(built.sizes.capBytes, SAVEFILE_LIMITS.maxSavefileBytes);
  assert.equal(built.sizes.payloadBytes, utf8Bytes(canonicalSavefileJSON({
    versions: envelope.payload.versions,
    sessions: envelope.payload.sessions,
    decor: envelope.payload.decor,
    optional: envelope.payload.optional,
  })));
  const slotValues = {
    versions: envelope.payload.versions,
    'sessions.ACADEMY': envelope.payload.sessions.ACADEMY,
    'sessions.CHAOS': envelope.payload.sessions.CHAOS,
    'decor.ACADEMY': envelope.payload.decor.ACADEMY,
    'decor.CHAOS': envelope.payload.decor.CHAOS,
    'optional.replays': envelope.payload.optional.replays,
  };
  for (const key of SAVEFILE_SLOT_KEYS) {
    assert.equal(built.sizes.slots[key], utf8Bytes(canonicalSavefileJSON(slotValues[key])), key);
  }
  assert.ok(built.bytes.length > 1000 && built.bytes.length < SAVEFILE_LIMITS.maxSavefileBytes);

  const read = readSavefile(built.text);
  assert.equal(read.ok, true, `${read.code} ${read.reason}`);
  assert.equal(read.checksum, envelope.checksum.value);
  assert.equal(read.activeSessionKind, 'ACADEMY');
  assert.deepEqual(canonicalClone(read.envelope), canonicalClone(envelope));
  assert.equal(read.summary.tick, fixture.tick);
  assert.equal(read.summary.xp.totalBalanceMicroXp, fixture.xpMicroXp);
  assert.equal(read.summary.xp.sumOfBalances, true);
  assert.equal(read.summary.xp.merged, false);
  assert.equal(read.summary.xp.active.balanceMicroXp, fixture.xpMicroXp);
  assert.equal(read.summary.daily.bySession.ACADEMY.rewardCount, 1);
  assert.equal(read.summary.daily.bySession.ACADEMY.dailyDate, DAY.localDate);
  assert.equal(read.summary.company.ACADEMY.present, true);
  assert.equal(read.summary.kpi.ACADEMY.present, true);
  assert.equal(read.summary.profile.ACADEMY.profileId, fixture.profileId);
  assert.equal(read.summary.profile.ACADEMY.versionCount, 1);
  assert.equal(read.summary.scenarios.bySession.ACADEMY, 0);
  assert.equal(read.summary.decor.ACADEMY, null);
  assert.equal(read.summary.replays.count, 0);
  assert.equal(read.launch.paused, true);
  assert.equal(read.launch.mode, 'AUTO');
  assert.equal(read.launch.inputReleased, true);
  assert.equal(read.launch.manualVehicles, 0);
  assert.equal(read.launch.rewardsReapplied, 0);
  assert.equal(read.launch.offlineTicksCredited, 0);
  assert.equal(read.launch.offlineIncomeMinorUnits, 0);
  assert.equal(read.launch.dailyReconcile, 'REAL_LOCAL_DATE');
  assert.equal(read.launch.recoveredSegments.length, 1);
  assert.equal(read.launch.recoveredSegments[0].state, 'INCOMPLETE');
  assert.equal(read.launch.recoveredSegments[0].closeReason, 'RELOAD');
  assert.deepEqual(read.launch.recoveredSegmentIds, read.launch.recoveredSegments.map((segment) => segment.segmentId));

  // Deterministic replay and timestamp participation.
  const again = buildFixtureSavefile(fixture);
  assert.equal(again.text, built.text);
  assert.equal(again.checksum, built.checksum);
  const later = buildFixtureSavefile(fixture, { createdAt: '2026-12-20T00:00:00.000Z' });
  assert.notEqual(later.checksum, built.checksum);
  assert.notEqual(later.text, built.text);
  const summary = summarizeSavefile(later.text);
  assert.equal(summary.ok, true);
  assert.equal(summary.summary.createdAt, '2026-12-20T00:00:00.000Z');
});

test('decor slots bind sessionId/worldEpoch with a checksum and reject mismatch/tampering', () => {
  const fixture = makeFixture();
  const decor = buildDecorSlot({
    sessionId: fixture.sessionId,
    worldEpoch: fixture.worldEpoch,
    state: { broken: ['lamp-1', 'sign-2'], seed: 7 },
  });
  assert.equal(decor.ok, true);
  assert.match(decor.slot.checksum, /^[0-9a-f]{64}$/);
  const built = buildFixtureSavefile(fixture, { decor: { ACADEMY: decor.slot, CHAOS: null } });
  const read = readSavefile(built.text);
  assert.equal(read.ok, true);
  assert.equal(read.summary.decor.ACADEMY.present, true);
  assert.equal(read.summary.decor.ACADEMY.sessionId, fixture.sessionId);
  assert.equal(read.summary.decor.ACADEMY.worldEpoch, fixture.worldEpoch);
  assert.equal(read.summary.decor.ACADEMY.checksum, decor.slot.checksum);

  const wrongSession = buildDecorSlot({
    sessionId: 'session:other',
    worldEpoch: fixture.worldEpoch,
    state: { broken: [] },
  });
  const mismatch = buildSavefile(makeEnvelopeInput(fixture, {
    decor: { ACADEMY: wrongSession.slot, CHAOS: null },
  }));
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.code, SAVEFILE_CODES.DECOR_SESSION_MISMATCH);

  const wrongEpoch = buildDecorSlot({
    sessionId: fixture.sessionId,
    worldEpoch: fixture.worldEpoch + 1,
    state: { broken: [] },
  });
  assert.equal(
    buildSavefile(makeEnvelopeInput(fixture, { decor: { ACADEMY: wrongEpoch.slot, CHAOS: null } })).code,
    SAVEFILE_CODES.DECOR_SESSION_MISMATCH,
  );

  const tampered = clone(decor.slot);
  tampered.state.broken.push('door-3');
  const tamperedEnv = craftEnvelope({
    sessions: { ACADEMY: fixture.archive, CHAOS: null },
    decor: { ACADEMY: tampered, CHAOS: null },
  });
  const tamperedRead = readSavefile(canonicalSavefileJSON(tamperedEnv));
  assert.equal(tamperedRead.code, SAVEFILE_CODES.CHECKSUM_MISMATCH);
  assert.equal(tamperedRead.reason, 'DECOR_CHECKSUM_MISMATCH');

  const noSession = buildDecorSlot({
    sessionId: 'session:no-session',
    worldEpoch: 0,
    state: {},
  });
  const orphanEnv = craftEnvelope({
    sessions: { ACADEMY: null, CHAOS: null },
    decor: { ACADEMY: noSession.slot, CHAOS: null },
  });
  assert.equal(readSavefile(canonicalSavefileJSON(orphanEnv)).code, SAVEFILE_CODES.SAVEFILE_EMPTY);
  const orphanWithChaos = craftEnvelope({
    sessions: { ACADEMY: fixture.archive, CHAOS: null },
    decor: { CHAOS: noSession.slot, ACADEMY: null },
  });
  assert.equal(
    readSavefile(canonicalSavefileJSON(orphanWithChaos)).code,
    SAVEFILE_CODES.DECOR_SESSION_MISMATCH,
  );
});

test('optional replays accept <=4 base64 entries with declared decoded sizes and reject invalid/oversized', () => {
  const fixture = makeFixture();
  const payload = Buffer.from('replay-bytes', 'utf8');
  const data = payload.toString('base64');
  const replay = {
    replayId: 'replay:1',
    encoding: 'base64',
    decodedBytes: payload.length,
    data,
  };
  const built = buildFixtureSavefile(fixture, { replays: [replay] });
  const read = readSavefile(built.text);
  assert.equal(read.ok, true);
  assert.equal(read.summary.replays.count, 1);
  assert.equal(read.summary.replays.decodedBytes[0], payload.length);
  assert.equal(read.summary.replays.totalDecodedBytes, payload.length);

  const badBase64 = { ...replay, data: 'not base64!' };
  assert.equal(buildSavefile(makeEnvelopeInput(fixture, { replays: [badBase64] })).code, SAVEFILE_CODES.REPLAY_INVALID);
  const badSize = { ...replay, decodedBytes: payload.length + 1 };
  assert.equal(buildSavefile(makeEnvelopeInput(fixture, { replays: [badSize] })).code, SAVEFILE_CODES.REPLAY_INVALID);
  const duplicate = [replay, { ...replay, data: '' , decodedBytes: 0 }];
  assert.equal(buildSavefile(makeEnvelopeInput(fixture, { replays: duplicate })).code, SAVEFILE_CODES.REPLAY_INVALID);
  const badEncoding = { ...replay, encoding: 'hex' };
  assert.equal(buildSavefile(makeEnvelopeInput(fixture, { replays: [badEncoding] })).code, SAVEFILE_CODES.REPLAY_INVALID);
  const five = [];
  for (let index = 0; index < 5; index += 1) {
    five.push({ replayId: `replay:${index}`, encoding: 'base64', decodedBytes: 0, data: '' });
  }
  assert.equal(buildSavefile(makeEnvelopeInput(fixture, { replays: five })).code, SAVEFILE_CODES.REPLAY_INVALID);

  const hugeDeclared = {
    replayId: 'replay:huge',
    encoding: 'base64',
    decodedBytes: 4 * 1024 * 1024 + 1,
    data: '',
  };
  assert.equal(buildSavefile(makeEnvelopeInput(fixture, { replays: [hugeDeclared] })).code, SAVEFILE_CODES.REPLAY_TOO_LARGE);

  // Total decoded >4 MiB across valid entries.
  const oneMiB = Buffer.alloc(1024 * 1024, 7);
  const oneMiBData = oneMiB.toString('base64');
  const overTotal = [];
  for (let index = 0; index < 4; index += 1) {
    overTotal.push({
      replayId: `replay:${index}`,
      encoding: 'base64',
      decodedBytes: oneMiB.length + (index === 3 ? 1 : 0),
      data: index === 3 ? Buffer.concat([oneMiB, Buffer.from([1])]).toString('base64') : oneMiBData,
    });
  }
  const overResult = buildSavefile(makeEnvelopeInput(fixture, { replays: overTotal }));
  assert.equal(overResult.code, SAVEFILE_CODES.REPLAY_TOO_LARGE);
  assert.equal(overResult.reason, 'REPLAY_TOTAL_LIMIT');
});

test('sessions stay separate: duplicate sessionId refused, XP sum is sum of balances, active session required', () => {
  const academy = makeFixture({ xpMicroXp: 100_000_000, sessionId: 'session:academy' });
  const chaos = makeFixture({
    sessionKind: 'CHAOS',
    sessionId: 'session:chaos',
    playerId: 'player:chaos',
    profileId: 'profile-chaos',
    xpMicroXp: 200_000_000,
    remap: 'F6',
  });
  const built = buildSavefile({
    createdAt: CREATED_AT,
    versions: { ...VERSIONS, schema: SAVEFILE_PAYLOAD_SCHEMA },
    sessions: { ACADEMY: academy.archive, CHAOS: chaos.archive },
    decor: { ACADEMY: null, CHAOS: null },
    replays: [],
  });
  assert.equal(built.ok, true, `${built.code} ${built.reason}`);
  const read = readSavefile(built.text);
  assert.equal(read.ok, true);
  assert.equal(read.summary.sessions.length, 2);
  assert.deepEqual(read.summary.sessions, ['ACADEMY', 'CHAOS']);
  assert.equal(read.summary.present.ACADEMY, true);
  assert.equal(read.summary.present.CHAOS, true);
  assert.equal(read.summary.xp.totalBalanceMicroXp, 300_000_000);
  assert.equal(read.summary.xp.balances.ACADEMY, 100_000_000);
  assert.equal(read.summary.xp.balances.CHAOS, 200_000_000);
  assert.notEqual(read.summary.xp.balances.ACADEMY, 300_000_000);
  assert.equal(read.summary.xp.sumOfBalances, true);
  assert.equal(read.summary.xp.merged, false);
  assert.equal(read.summary.profile.ACADEMY.profileId, 'profile-sdasave');
  assert.equal(read.summary.profile.CHAOS.profileId, 'profile-chaos');

  // Same sessionId in both slots -> DUPLICATE_SESSION.
  const chaosSameId = makeFixture({
    sessionKind: 'CHAOS',
    sessionId: academy.sessionId,
    playerId: 'player:chaos',
    profileId: 'profile-chaos',
    xpMicroXp: 1_000_000,
  });
  const dup = buildSavefile({
    createdAt: CREATED_AT,
    versions: { ...VERSIONS, schema: SAVEFILE_PAYLOAD_SCHEMA },
    sessions: { ACADEMY: academy.archive, CHAOS: chaosSameId.archive },
    decor: { ACADEMY: null, CHAOS: null },
    replays: [],
  });
  assert.equal(dup.ok, false);
  assert.equal(dup.code, SAVEFILE_CODES.DUPLICATE_SESSION);

  // Both absent -> SAVEFILE_EMPTY.
  const empty = buildSavefile({
    createdAt: CREATED_AT,
    versions: { ...VERSIONS, schema: SAVEFILE_PAYLOAD_SCHEMA },
    sessions: { ACADEMY: null, CHAOS: null },
    decor: { ACADEMY: null, CHAOS: null },
    replays: [],
  });
  assert.equal(empty.code, SAVEFILE_CODES.SAVEFILE_EMPTY);

  // Active session absent -> ACTIVE_SESSION_MISSING unless CHAOS explicitly active.
  const chaosOnly = buildSavefile({
    createdAt: CREATED_AT,
    versions: { ...VERSIONS, schema: SAVEFILE_PAYLOAD_SCHEMA },
    sessions: { ACADEMY: null, CHAOS: chaos.archive },
    decor: { ACADEMY: null, CHAOS: null },
    replays: [],
  });
  assert.equal(chaosOnly.code, SAVEFILE_CODES.ACTIVE_SESSION_MISSING);
  const chaosActive = buildSavefile({
    createdAt: CREATED_AT,
    versions: { ...VERSIONS, schema: SAVEFILE_PAYLOAD_SCHEMA },
    sessions: { ACADEMY: null, CHAOS: chaos.archive },
    decor: { ACADEMY: null, CHAOS: null },
    replays: [],
    activeSessionKind: 'CHAOS',
  });
  assert.equal(chaosActive.ok, true);
  assert.equal(readSavefile(chaosActive.text, { activeSessionKind: 'CHAOS' }).summary.tick, chaos.tick);
});

/* -------------------------------------------------------------------------- */
/* Read order, closed rejection codes and tampering                          */
/* -------------------------------------------------------------------------- */

test('read order rejects tampering, versions, schema, algorithm, canonicalization, sizes and legacy shapes with exact codes', () => {
  const fixture = makeFixture({ settlement: true });
  const built = buildFixtureSavefile(fixture);
  const envelope = built.envelope;
  const text = built.text;

  // Step 1: over-cap raw input.
  const huge = ' '.repeat(SAVEFILE_LIMITS.maxSavefileBytes + 1);
  assert.equal(readSavefile(huge).code, SAVEFILE_CODES.FILE_TOO_LARGE);
  // Step 1: depth budget.
  assert.equal(
    readSavefile(`${'['.repeat(60)}0${']'.repeat(60)}`).reason,
    'DEPTH_EXCEEDED',
  );
  // Step 2: strict parse.
  assert.equal(readSavefile('{"a":1,"a":2}').code, SAVEFILE_CODES.DUPLICATE_KEY);
  assert.equal(readSavefile(`${text}{}`).code, SAVEFILE_CODES.TRAILING_CONTENT);
  assert.equal(readSavefile(text.slice(0, text.length - 10)).code, SAVEFILE_CODES.PARSE_ERROR);
  assert.equal(readSavefile('{"format":NaN}').code, SAVEFILE_CODES.PARSE_ERROR);
  assert.equal(readSavefile('{"format":1e999}').code, SAVEFILE_CODES.INVALID_NUMBER);
  assert.equal(readSavefile('{"__proto__":1}').reason, 'DANGEROUS_KEY');

  // Step 3: format / formatVersion / integrityVersion before checksum.
  const badFormat = { ...clone(envelope), formatVersion: 2, checksum: { ...envelope.checksum, value: '0'.repeat(64) } };
  assert.equal(readSavefile(canonicalSavefileJSON(badFormat)).code, SAVEFILE_CODES.FORMAT_VERSION_TOO_NEW);
  const badIntegrity = { ...clone(envelope), integrityVersion: 2 };
  assert.equal(readSavefile(canonicalSavefileJSON(badIntegrity)).code, SAVEFILE_CODES.UNSUPPORTED_INTEGRITY);
  const missingFormatVersion = clone(envelope);
  delete missingFormatVersion.formatVersion;
  assert.equal(readSavefile(canonicalSavefileJSON(missingFormatVersion)).code, SAVEFILE_CODES.MISSING_FIELD);

  // Step 4: canonicalization rejects unsafe integers before checksum.
  const unsafeText = text.replace('"tick":120', '"tick":9007199254740992');
  assert.notEqual(unsafeText, text);
  assert.equal(readSavefile(unsafeText).code, SAVEFILE_CODES.INVALID_NUMBER);
  assert.equal(readSavefile(unsafeText).reason, 'UNSAFE_INTEGER');

  // Step 5: checksum descriptor and value.
  const noChecksum = clone(envelope);
  delete noChecksum.checksum;
  assert.equal(readSavefile(canonicalSavefileJSON(noChecksum)).code, SAVEFILE_CODES.MISSING_FIELD);
  assert.equal(
    readSavefile(canonicalSavefileJSON({ ...clone(envelope), checksum: { ...envelope.checksum, algorithm: 'MD5' } })).code,
    SAVEFILE_CODES.UNSUPPORTED_ALGORITHM,
  );
  assert.equal(
    readSavefile(canonicalSavefileJSON({ ...clone(envelope), checksum: { ...envelope.checksum, canonicalization: 'JCS' } })).code,
    SAVEFILE_CODES.UNSUPPORTED_CANONICALIZATION,
  );
  assert.equal(
    readSavefile(canonicalSavefileJSON({ ...clone(envelope), checksum: { ...envelope.checksum, value: 'ABC' } })).code,
    SAVEFILE_CODES.CHECKSUM_MISMATCH,
  );
  const editedXp = clone(envelope);
  editedXp.payload.sessions.ACADEMY.checkpoint.snapshot.slots.progress.xpBalance += 1;
  assert.equal(readSavefile(canonicalSavefileJSON(editedXp)).code, SAVEFILE_CODES.CHECKSUM_MISMATCH);

  // Step 6: schemaVersion/payload schema AFTER checksum passes.
  const newerSchemaBadChecksum = clone(envelope);
  newerSchemaBadChecksum.schemaVersion = 2;
  assert.equal(readSavefile(canonicalSavefileJSON(newerSchemaBadChecksum)).code, SAVEFILE_CODES.CHECKSUM_MISMATCH);
  assert.equal(
    readSavefile(canonicalSavefileJSON(rechecksum(newerSchemaBadChecksum))).code,
    SAVEFILE_CODES.SCHEMA_TOO_NEW,
  );
  const unsupportedSchema = rechecksum({ ...clone(envelope), schemaVersion: 0 });
  assert.equal(readSavefile(canonicalSavefileJSON(unsupportedSchema)).code, SAVEFILE_CODES.UNSUPPORTED_SCHEMA);

  const newerPayloadSchema = clone(envelope);
  newerPayloadSchema.payload.versions.schema = '342-save-payload-v2';
  assert.equal(
    readSavefile(canonicalSavefileJSON(rechecksum(newerPayloadSchema))).code,
    SAVEFILE_CODES.SCHEMA_TOO_NEW,
  );
  const unsupportedPayloadSchema = clone(envelope);
  unsupportedPayloadSchema.payload.versions.schema = 'unknown-schema';
  assert.equal(
    readSavefile(canonicalSavefileJSON(rechecksum(unsupportedPayloadSchema))).code,
    SAVEFILE_CODES.UNSUPPORTED_SCHEMA,
  );
  const missingField = clone(envelope);
  delete missingField.createdAt;
  assert.equal(readSavefile(canonicalSavefileJSON(rechecksum(missingField))).code, SAVEFILE_CODES.MISSING_FIELD);
  const invalidDate = clone(envelope);
  invalidDate.createdAt = '2026-12-19 12:00:00';
  assert.equal(readSavefile(canonicalSavefileJSON(rechecksum(invalidDate))).code, SAVEFILE_CODES.PARSE_ERROR);

  // Step 8: declared size balance (re-stamped checksum reaches size checks).
  const badSlotSize = clone(envelope);
  badSlotSize.payload.sizes.slots['sessions.ACADEMY'] += 1;
  const badSlotRead = readSavefile(canonicalSavefileJSON(rechecksum(badSlotSize)));
  assert.equal(badSlotRead.code, SAVEFILE_CODES.INVALID_COUNTER);
  assert.equal(badSlotRead.reason, 'SLOT_SIZE_MISMATCH');
  const badPayloadSize = clone(envelope);
  badPayloadSize.payload.sizes.payloadBytes += 1;
  assert.equal(
    readSavefile(canonicalSavefileJSON(rechecksum(badPayloadSize))).reason,
    'PAYLOAD_SIZE_MISMATCH',
  );
  const badTotalSize = clone(envelope);
  badTotalSize.payload.sizes.totalBytes += 1;
  const totalRead = readSavefile(canonicalSavefileJSON(rechecksum(badTotalSize)));
  assert.equal(totalRead.code, SAVEFILE_CODES.INVALID_COUNTER);
  assert.equal(totalRead.reason, 'TOTAL_SIZE_MISMATCH');
  const badCap = clone(envelope);
  badCap.payload.sizes.capBytes -= 1;
  const capRead = readSavefile(canonicalSavefileJSON(rechecksum(badCap)));
  assert.equal(capRead.code, SAVEFILE_CODES.INVALID_COUNTER);
  assert.equal(capRead.reason, 'CAP_MISMATCH');
  const overDeclared = clone(envelope);
  overDeclared.payload.sizes.totalBytes = SAVEFILE_LIMITS.maxSavefileBytes + 1;
  const overRead = readSavefile(canonicalSavefileJSON(rechecksum(overDeclared)));
  assert.equal(overRead.code, SAVEFILE_CODES.FILE_TOO_LARGE);

  // Structurally invalid counters.
  const negativeTick = clone(envelope);
  negativeTick.payload.sessions.ACADEMY.tick = -1;
  assert.equal(readSavefile(canonicalSavefileJSON(rechecksum(negativeTick))).code, SAVEFILE_CODES.INVALID_COUNTER);
  const fractionTick = clone(envelope);
  fractionTick.payload.sessions.ACADEMY.tick = 1.5;
  assert.equal(readSavefile(canonicalSavefileJSON(rechecksum(fractionTick))).code, SAVEFILE_CODES.INVALID_COUNTER);

  // Legacy bare checkpoint/session documents are refused explicitly.
  const legacyCheckpointText = canonicalSavefileJSON(fixture.record);
  assert.equal(readSavefile(legacyCheckpointText).code, SAVEFILE_CODES.LEGACY_SAVEFILE);
  const bareSessionText = canonicalSavefileJSON({
    sessionId: fixture.sessionId,
    sessionKind: fixture.sessionKind,
    checkpoint: fixture.record,
  });
  assert.equal(readSavefile(bareSessionText).code, SAVEFILE_CODES.LEGACY_SAVEFILE);
  const legacyFormatText = canonicalSavefileJSON({ format: CHECKPOINT_FORMAT, checkpointId: fixture.record.checkpointId });
  assert.equal(readSavefile(legacyFormatText).code, SAVEFILE_CODES.LEGACY_SAVEFILE);
});

test('contained profile validation produces §8 profile codes on checksum, history and row failures', () => {
  const fixture = makeFixture();
  // Invalid profile version checksum inside a structurally valid checkpoint record.
  const badSlots = clone(fixture.slots);
  badSlots.profiles.versions[0].parameters.speed_delta_urban += 1;
  const badRecord = buildCheckpointRecord({
    context: fixture.context,
    tick: fixture.tick,
    generation: fixture.generation,
    slots: badSlots,
    protectedFacts: [],
  });
  assert.equal(badRecord.ok, true);
  const badArchive = {
    ...clone(fixture.archive),
    checkpoint: badRecord.record,
  };
  const badEnvelope = craftEnvelope({
    sessions: { ACADEMY: badArchive, CHAOS: null },
  });
  const badRead = readSavefile(canonicalSavefileJSON(badEnvelope));
  assert.equal(badRead.code, PROFILE_TRANSFER_CODES.PROFILE_CHECKSUM_MISMATCH);

  // History gap: active version names an absent version.
  const gapContext = { ...fixture.context, activeVersionId: 'missing-version-id' };
  const gapSlots = clone(fixture.slots);
  gapSlots.profiles.activeVersionId = 'missing-version-id';
  const gapRecord = buildCheckpointRecord({
    context: gapContext,
    tick: fixture.tick,
    generation: fixture.generation,
    slots: gapSlots,
    protectedFacts: [],
  });
  assert.equal(gapRecord.ok, true);
  const gapEnvelope = craftEnvelope({
    sessions: { ACADEMY: { ...clone(fixture.archive), checkpoint: gapRecord.record }, CHAOS: null },
  });
  const gapRead = readSavefile(canonicalSavefileJSON(gapEnvelope));
  assert.equal(gapRead.code, PROFILE_TRANSFER_CODES.HISTORY_INCOMPLETE);

  // Missing profile versions in slot -> invalid/incomplete profile history.
  const emptySlots = clone(fixture.slots);
  emptySlots.profiles.versions = [];
  const emptyRecord = buildCheckpointRecord({
    context: fixture.context,
    tick: fixture.tick,
    generation: fixture.generation,
    slots: emptySlots,
    protectedFacts: [],
  });
  assert.equal(emptyRecord.ok, true);
  const emptyEnvelope = craftEnvelope({
    sessions: { ACADEMY: { ...clone(fixture.archive), checkpoint: emptyRecord.record }, CHAOS: null },
  });
  assert.equal(
    readSavefile(canonicalSavefileJSON(emptyEnvelope)).code,
    PROFILE_TRANSFER_CODES.HISTORY_INCOMPLETE,
  );

  // Invalid profile row body checksum inside rows.profiles.
  const badRows = clone(fixture.archive);
  badRows.rows.profiles[0].body.parameters.speed_delta_urban += 1;
  const rowEnvelope = craftEnvelope({ sessions: { ACADEMY: badRows, CHAOS: null } });
  const rowRead = readSavefile(canonicalSavefileJSON(rowEnvelope));
  assert.equal(rowRead.code, PROFILE_TRANSFER_CODES.PROFILE_CHECKSUM_MISMATCH);

  // Missing activation row -> IMPORT_ACTIVATION_MISSING.
  const missingActivation = clone(fixture.archive);
  missingActivation.rows.profileActivations = [];
  const activationEnvelope = craftEnvelope({ sessions: { ACADEMY: missingActivation, CHAOS: null } });
  const activationRead = readSavefile(canonicalSavefileJSON(activationEnvelope));
  assert.equal(activationRead.code, PROFILE_TRANSFER_CODES.IMPORT_ACTIVATION_MISSING);
});

/* -------------------------------------------------------------------------- */
/* Coherent capture, row derivation and extra durable rows                   */
/* -------------------------------------------------------------------------- */

test('captureCoherentCheckpoint uses real adapters read-only and enforces subsystem tick alignment', () => {
  const fixture = makeFixture();
  const adapters = Object.entries(fixture.slots).map(([slot, value]) => ({
    slot,
    capture: () => value,
  }));
  adapters.push({ slot: 'world', tick: () => fixture.tick, capture: () => fixture.slots.world });
  const captured = captureCoherentCheckpoint({
    context: fixture.context,
    tick: fixture.tick,
    generation: fixture.generation,
    adapters: adapters.filter((adapter, index, list) => list.findIndex((entry) => entry.slot === adapter.slot) === index),
    versions: VERSIONS,
  });
  assert.equal(captured.ok, true, `${captured.code} ${captured.reason}`);
  assert.equal(captured.record.format, CHECKPOINT_FORMAT);
  assert.equal(captured.record.tick, fixture.tick);
  assert.equal(captured.record.generation, fixture.generation);
  assert.equal(captured.slots.world.sessionId, fixture.sessionId);
  assert.equal(canonicalSavefileJSON(captured.slots.progress), canonicalSavefileJSON(fixture.slots.progress));

  const mismatched = captureCoherentCheckpoint({
    context: fixture.context,
    tick: fixture.tick,
    generation: fixture.generation,
    adapters: [
      ...adapters.filter((adapter) => adapter.slot !== 'world'),
      { slot: 'world', tick: () => fixture.tick + 1, capture: () => fixture.slots.world },
    ],
    versions: VERSIONS,
  });
  assert.equal(mismatched.ok, false);
  assert.equal(mismatched.code, SAVEFILE_CODES.WORLD_PREPARE_FAILED);
  assert.equal(mismatched.reason, 'SUBSYSTEM_TICK_MISMATCH');

  const builtFromCapture = buildSessionArchive({
    record: captured.record,
  });
  assert.equal(builtFromCapture.ok, true);
  assert.deepEqual(canonicalClone(builtFromCapture.digests), canonicalClone(fixture.digests));
});

test('deriveSessionRows keeps coherent generation rows and accepts validated durable scenario/segment rows', () => {
  const fixture = makeFixture();
  const derived = deriveSessionRows(fixture.record);
  assert.equal(derived.ok, true);
  assert.deepEqual(canonicalClone(derived.rows), canonicalClone(fixture.rows));
  for (const row of derived.rows.progress) {
    assert.equal(row.sessionId, fixture.sessionId);
    assert.equal(row.generation, fixture.generation);
    assert.equal(row.tick, fixture.tick);
  }
  const scenarios = [{ recordId: 'scenario:one', sessionId: fixture.sessionId, body: { kind: 'fixture', tick: fixture.tick } }];
  const segments = [{ recordId: 'segment:extra', sessionId: fixture.sessionId, status: 'CLOSED', body: { kind: 'segment' } }];
  const withExtra = deriveSessionRows(fixture.record, { extraRows: { scenarios, segments } });
  assert.equal(withExtra.ok, true);
  assert.equal(withExtra.rows.scenarios.length, 1);
  assert.equal(withExtra.rows.segments.length, 1);
  const archive = buildSessionArchive({
    record: fixture.record,
    extraRows: { scenarios, segments },
  });
  assert.equal(archive.ok, true, `${archive.code} ${archive.reason}`);
  const built = buildSavefile(makeEnvelopeInput({ ...fixture, archive: archive.archive }));
  assert.equal(built.ok, true, `${built.code} ${built.reason}`);
  const read = readSavefile(built.text);
  assert.equal(read.ok, true);
  assert.equal(read.summary.scenarios.bySession.ACADEMY, 1);
  assert.equal(read.summary.scenarios.total, 1);
  assert.equal(read.summary.sessionCount, 1);
});

/* -------------------------------------------------------------------------- */
/* Export job                                                                 */
/* -------------------------------------------------------------------------- */

test('export is a four-step read-only job with fraction 0-1, cancel support and claimsBrowserWrite false', async () => {
  const fixture = makeFixture({ settlement: true, dailyReward: true });
  const fakeRepository = {
    state: 'READY',
    role: 'WRITER',
    txCalls: 0,
    runTransaction() {
      this.txCalls += 1;
      throw new Error('export must not write');
    },
  };
  const events = [];
  const progress = [];
  const decorState = { broken: ['lamp-1'], seed: 11 };
  const result = await exportSavefile({
    repository: fakeRepository,
    createdAt: CREATED_AT,
    versions: { ...VERSIONS, schema: SAVEFILE_PAYLOAD_SCHEMA },
    captureSession(kind, info) {
      events.push(`capture:${kind}:${info.tick ?? 'null'}:${info.generation ?? 'null'}`);
      if (kind !== 'ACADEMY') return null;
      return { record: fixture.record };
    },
    decor: {
      ACADEMY: {
        sessionId: fixture.sessionId,
        worldEpoch: fixture.worldEpoch,
        state: decorState,
      },
      CHAOS: null,
    },
    replays: [],
  }, {
    onProgress(event) {
      progress.push(event);
    },
  });
  assert.equal(result.ok, true, `${result.code} ${result.reason}`);
  assert.equal(result.status, 'FILE_READY');
  assert.equal(result.fileReadyForDownload, true);
  assert.equal(result.claimsBrowserWrite, false);
  assert.equal(result.writes, 0);
  assert.equal(result.message, 'File ready for download');
  assert.equal(fakeRepository.txCalls, 0);
  assert.deepEqual(progress.map((entry) => entry.step), [...SAVEFILE_EXPORT_STEPS]);
  assert.deepEqual(progress.map((entry) => entry.fraction), [0.25, 0.5, 0.75, 1]);
  assert.equal(progress.every((entry) => entry.totalSteps === 4 && entry.fraction >= 0 && entry.fraction <= 1), true);
  assert.deepEqual(result.job.steps, [...SAVEFILE_EXPORT_STEPS]);
  assert.equal(result.job.fraction, 1);
  assert.equal(result.summary.decor.ACADEMY.present, true);
  assert.equal(result.summary.daily.bySession.ACADEMY.rewardCount, 1);
  assert.equal(result.summary.xp.totalBalanceMicroXp, fixture.xpMicroXp);
  assert.equal(result.launch.recoveredSegments[0].state, 'INCOMPLETE');
  assert.equal(result.launch.recoveredSegments[0].closeReason, 'RELOAD');
  assert.match(result.filename, /^self-driving-academy-[0-9a-f]{12}\.sdasave$/);
  const read = readSavefile(result.text);
  assert.equal(read.ok, true);
  assert.deepEqual(canonicalClone(read.envelope), canonicalClone(result.envelope));
  assert.equal(read.checksum, result.checksum);
  assert.equal(result.bytes.length, utf8Bytes(result.text));
  assert.equal(result.sizes.totalBytes, result.bytes.length);
  assert.ok(events.includes('capture:ACADEMY:null:null'));
  assert.ok(events.includes('capture:CHAOS:null:null'));

  // Deterministic repeated export.
  const again = await exportSavefile({
    repository: fakeRepository,
    createdAt: CREATED_AT,
    versions: { ...VERSIONS, schema: SAVEFILE_PAYLOAD_SCHEMA },
    captureSession(kind) {
      if (kind !== 'ACADEMY') return null;
      return { record: fixture.record };
    },
    decor: {
      ACADEMY: { sessionId: fixture.sessionId, worldEpoch: fixture.worldEpoch, state: decorState },
      CHAOS: null,
    },
    replays: [],
  });
  assert.equal(again.text, result.text);
  assert.equal(again.checksum, result.checksum);

  // Cooperative cancel between phases.
  for (const cancelAfter of [1, 2, 3]) {
    let seen = 0;
    const cancelled = await exportSavefile({
      repository: fakeRepository,
      createdAt: CREATED_AT,
      versions: { ...VERSIONS, schema: SAVEFILE_PAYLOAD_SCHEMA },
      captureSession(kind) {
        if (kind !== 'ACADEMY') return null;
        return { record: fixture.record };
      },
      decor: { ACADEMY: null, CHAOS: null },
      replays: [],
    }, {
      onProgress() { seen += 1; },
      isCancelled: () => seen >= cancelAfter,
    });
    assert.equal(cancelled.ok, false);
    assert.equal(cancelled.code, SAVEFILE_CODES.CANCELLED);
    assert.equal(cancelled.claimsBrowserWrite, false);
    assert.equal(cancelled.fileReadyForDownload, false);
    assert.equal(cancelled.writes, 0);
  }

  const noWriter = await exportSavefile({
    repository: { state: 'READY', role: 'READ_ONLY' },
    createdAt: CREATED_AT,
    versions: { ...VERSIONS, schema: SAVEFILE_PAYLOAD_SCHEMA },
    sessions: { ACADEMY: fixture.archive, CHAOS: null },
  });
  assert.equal(noWriter.ok, false);
  assert.equal(noWriter.code, SAVEFILE_CODES.WRITER_REQUIRED);
  assert.equal(noWriter.claimsBrowserWrite, false);

  const captureThrow = await exportSavefile({
    repository: fakeRepository,
    createdAt: CREATED_AT,
    versions: { ...VERSIONS, schema: SAVEFILE_PAYLOAD_SCHEMA },
    captureSession() { throw new Error('capture failed'); },
  });
  assert.equal(captureThrow.code, SAVEFILE_CODES.WORLD_PREPARE_FAILED);
  assert.equal(captureThrow.claimsBrowserWrite, false);

  const noSessions = await exportSavefile({
    repository: fakeRepository,
    createdAt: CREATED_AT,
    versions: { ...VERSIONS, schema: SAVEFILE_PAYLOAD_SCHEMA },
    sessions: { ACADEMY: null, CHAOS: null },
  });
  assert.equal(noSessions.code, SAVEFILE_CODES.SAVEFILE_EMPTY);
  assert.equal(noSessions.claimsBrowserWrite, false);
});

/* -------------------------------------------------------------------------- */
/* Preview and atomic import                                                 */
/* -------------------------------------------------------------------------- */

test('preview validates the whole file, writes nothing, returns summary/replacement and a deterministic previewId', async () => {
  const fixture = makeFixture({ settlement: true, dailyReward: true });
  const built = buildFixtureSavefile(fixture);
  const currentState = { tick: 900, xpBalanceMicroXp: 7, dailyRewardCount: 0, economicRevision: 'old' };
  const preview = previewSavefile(built.text, {
    currentState,
    targetDigest: 'target-a',
  });
  assert.equal(preview.ok, true, `${preview.code} ${preview.reason}`);
  assert.equal(preview.writes, 0);
  assert.match(preview.previewId, /^[0-9a-f]{64}$/);
  assert.equal(preview.previewId, computePreviewId(built.envelope, {
    activeSessionKind: 'ACADEMY',
    targetDigest: 'target-a',
  }));
  assert.equal(preview.confirmationRequired, true);
  assert.equal(preview.replaces.replacesCurrentProgress, true);
  assert.equal(preview.replaces.xpPenalty, false);
  assert.equal(preview.replaces.confirmationRequired, true);
  assert.deepEqual(preview.replaces.currentState, currentState);
  assert.match(preview.replaces.message, /replaces/i);
  assert.equal(preview.summary.sessions.length, 1);
  assert.deepEqual(preview.summary.sessions, ['ACADEMY']);
  assert.equal(preview.summary.tick, fixture.tick);
  assert.equal(preview.summary.xp.totalBalanceMicroXp, fixture.xpMicroXp);
  assert.equal(preview.summary.daily.bySession.ACADEMY.rewardCount, 1);
  assert.equal(preview.summary.company.ACADEMY.present, true);
  assert.equal(preview.summary.kpi.ACADEMY.present, true);
  assert.equal(preview.summary.profile.ACADEMY.profileId, fixture.profileId);
  assert.equal(preview.summary.scenarios.bySession.ACADEMY, 0);
  assert.equal(preview.summary.decor.ACADEMY, null);
  assert.equal(preview.summary.replays.count, 0);
  assert.equal(preview.summary.checksum, built.checksum);
  assert.deepEqual(preview.summary.sizes, built.sizes);
  assert.equal(preview.launch.paused, true);
  assert.equal(preview.launch.mode, 'AUTO');
  assert.equal(preview.launch.rewardsReapplied, 0);
  assert.equal(preview.launch.offlineTicksCredited, 0);

  const same = previewSavefile(built.text, { currentState, targetDigest: 'target-a' });
  assert.equal(same.previewId, preview.previewId);
  const differentTarget = previewSavefile(built.text, { currentState, targetDigest: 'target-b' });
  assert.notEqual(differentTarget.previewId, preview.previewId);
  const edited = clone(built.envelope);
  edited.payload.sessions.ACADEMY.checkpoint.snapshot.slots.progress.xpBalance += 1;
  const tamperedPreview = previewSavefile(canonicalSavefileJSON(edited));
  assert.equal(tamperedPreview.ok, false);
  assert.equal(tamperedPreview.code, SAVEFILE_CODES.CHECKSUM_MISMATCH);
  assert.equal(tamperedPreview.writes, undefined);

  // Empty isolated DB remains byte-identical after preview.
  const repository = await openRepository();
  const before = await dbState(repository);
  previewSavefile(built.text, { currentState });
  assert.equal(await dbState(repository), before);
});

test('import requires writer role, exact previewId and explicit confirmation before any write', async () => {
  const fixture = makeFixture();
  const built = buildFixtureSavefile(fixture);
  const repository = await openRepository();
  const before = await dbState(repository);
  const spy = makeSpyRepository(repository);
  const preview = previewSavefile(built.text, { targetDigest: 'target-1' });
  assert.equal(preview.ok, true);

  const noPreview = await importSavefile(built.text, {
    repository: spy,
    confirmed: true,
    slotValidators: undefined,
  });
  assert.equal(noPreview.ok, false);
  assert.equal(noPreview.code, SAVEFILE_CODES.PREVIEW_REQUIRED);
  assert.equal(spy.calls.runTransaction, 0);

  const noConfirm = await importSavefile(built.text, {
    repository: spy,
    previewId: preview.previewId,
    confirmed: false,
    targetDigest: 'target-1',
  });
  assert.equal(noConfirm.code, SAVEFILE_CODES.PREVIEW_REQUIRED);
  assert.equal(noConfirm.reason, 'CONFIRMATION_REQUIRED');
  assert.equal(spy.calls.runTransaction, 0);

  const staleId = await importSavefile(built.text, {
    repository: spy,
    previewId: '0'.repeat(64),
    confirmed: true,
    targetDigest: 'target-1',
  });
  assert.equal(staleId.code, SAVEFILE_CODES.PREVIEW_STALE);
  assert.equal(staleId.reason, 'PREVIEW_ID_MISMATCH');
  assert.equal(spy.calls.runTransaction, 0);

  const staleTarget = await importSavefile(built.text, {
    repository: spy,
    previewId: preview.previewId,
    confirmed: true,
    targetDigest: 'target-2',
  });
  assert.equal(staleTarget.code, SAVEFILE_CODES.PREVIEW_STALE);
  assert.equal(spy.calls.runTransaction, 0);

  const readOnly = await importSavefile(built.text, {
    repository: makeSpyRepository(repository, { role: 'READ_ONLY' }),
    previewId: preview.previewId,
    confirmed: true,
    targetDigest: 'target-1',
  });
  assert.equal(readOnly.code, SAVEFILE_CODES.WRITER_REQUIRED);

  const tampered = clone(built.envelope);
  tampered.payload.sessions.ACADEMY.checkpoint.snapshot.slots.progress.xpBalance += 1;
  const rejected = await importSavefile(canonicalSavefileJSON(tampered), {
    repository: spy,
    previewId: preview.previewId,
    confirmed: true,
    targetDigest: 'target-1',
  });
  assert.equal(rejected.code, SAVEFILE_CODES.CHECKSUM_MISMATCH);
  assert.equal(rejected.writes, 0);
  assert.equal(spy.calls.runTransaction, 0);
  assert.equal(await dbState(repository), before);
});

test('import prepares a fresh world before commit, cancels/discards on failure and leaves DB byte-identical', async () => {
  const fixture = makeFixture();
  const built = buildFixtureSavefile(fixture);
  const preview = previewSavefile(built.text);
  const repository = await openRepository();
  const before = await dbState(repository);

  // World prepare failure -> WORLD_PREPARE_FAILED, zero writes, no publish.
  const failPort = makeWorldPort({ failPrepare: 'NO_ROOM' });
  const spyFail = makeSpyRepository(repository);
  const failResult = await importSavefile(built.text, {
    repository: spyFail,
    previewId: preview.previewId,
    confirmed: true,
    worldPort: failPort,
  });
  assert.equal(failResult.ok, false);
  assert.equal(failResult.code, SAVEFILE_CODES.WORLD_PREPARE_FAILED);
  assert.equal(failResult.writes, 0);
  assert.equal(spyFail.calls.runTransaction, 0);
  assert.equal(failPort.state.prepareCalls, 1);
  assert.equal(failPort.state.publishCalls, 0);
  assert.equal(await dbState(repository), before);

  const throwPort = makeWorldPort({ throwPrepare: true });
  const throwResult = await importSavefile(built.text, {
    repository: makeSpyRepository(repository),
    previewId: preview.previewId,
    confirmed: true,
    worldPort: throwPort,
  });
  assert.equal(throwResult.code, SAVEFILE_CODES.WORLD_PREPARE_FAILED);
  assert.equal(throwPort.state.publishCalls, 0);
  assert.equal(await dbState(repository), before);

  // Cooperative cancel after prepare discards prepared world and writes nothing.
  let cancel = false;
  const cancelPort = makeWorldPort({
    onPrepare() { cancel = true; },
  });
  const spyCancel = makeSpyRepository(repository);
  const cancelResult = await importSavefile(built.text, {
    repository: spyCancel,
    previewId: preview.previewId,
    confirmed: true,
    worldPort: cancelPort,
    isCancelled: () => cancel,
  });
  assert.equal(cancelResult.ok, false);
  assert.equal(cancelResult.code, SAVEFILE_CODES.CANCELLED);
  assert.equal(cancelResult.cancelled, true);
  assert.equal(cancelPort.state.prepareCalls, 1);
  assert.equal(cancelPort.state.discardCalls, 1);
  assert.equal(cancelPort.state.publishCalls, 0);
  assert.equal(spyCancel.calls.runTransaction, 0);
  assert.equal(await dbState(repository), before);

  // Cancel before validation touches nothing.
  const preCancel = await importSavefile(built.text, {
    repository: makeSpyRepository(repository),
    previewId: preview.previewId,
    confirmed: true,
    isCancelled: () => true,
  });
  assert.equal(preCancel.code, SAVEFILE_CODES.CANCELLED);
  assert.equal(preCancel.writes, 0);
  assert.equal(await dbState(repository), before);

  // Crash before commit rolls back and discards prepared world.
  const crashPort = makeWorldPort();
  const spyCrash = makeSpyRepository(repository);
  const crashResult = await importSavefile(built.text, {
    repository: spyCrash,
    previewId: preview.previewId,
    confirmed: true,
    crashAt: 'beforeCommit',
    worldPort: crashPort,
  });
  assert.equal(crashResult.ok, false);
  assert.equal(crashResult.committed, false);
  assert.equal(spyCrash.calls.runTransaction, 1);
  assert.equal(crashPort.state.prepareCalls, 1);
  assert.equal(crashPort.state.discardCalls, 1);
  assert.equal(crashPort.state.publishCalls, 0);
  assert.equal(await dbState(repository), before);

  // A repository write failure (tx throws) rolls back / discards.
  const failingRepository = {
    state: 'READY',
    role: 'WRITER',
    runTransaction() { throw new Error('disk write failed'); },
  };
  const writeFailPort = makeWorldPort();
  const writeFail = await importSavefile(built.text, {
    repository: failingRepository,
    previewId: preview.previewId,
    confirmed: true,
    worldPort: writeFailPort,
  });
  assert.equal(writeFail.ok, false);
  assert.equal(writeFail.committed, false);
  assert.equal(writeFailPort.state.discardCalls, 1);
  assert.equal(writeFailPort.state.publishCalls, 0);

  // Corrupted write inside the transaction is detected by re-read digest check
  // and rolled back atomically.
  const tamperPort = makeWorldPort();
  const tamperSpy = makeSpyRepository(repository, {
    tamperPut: {
      store: 'progress',
      keyPath: 'recordId',
      key: `xp:${fixture.sessionId}`,
      mutate(record) {
        record.body.snapshot.xpBalance += 1;
      },
    },
  });
  const tamperResult = await importSavefile(built.text, {
    repository: tamperSpy,
    previewId: preview.previewId,
    confirmed: true,
    worldPort: tamperPort,
  });
  assert.equal(tamperResult.ok, false);
  assert.equal(tamperResult.code, SAVEFILE_CODES.CHECKSUM_MISMATCH);
  assert.equal(tamperResult.writes, 0);
  assert.equal(tamperPort.state.discardCalls, 1);
  assert.equal(tamperPort.state.publishCalls, 0);
  assert.equal(await dbState(repository), before);
});

test('atomic import replaces both sessions, re-reads digests, publishes after commit and is idempotent', async () => {
  const fixtureA = makeFixture({
    xpMicroXp: 100_000_000,
    generation: 1,
    dailyReward: false,
    settlement: false,
  });
  const fixtureB = makeFixture({
    xpMicroXp: 250_000_000,
    generation: 2,
    dailyReward: true,
    settlement: true,
    remap: 'F6',
  });
  const fileA = buildFixtureSavefile(fixtureA);
  const fileB = buildFixtureSavefile(fixtureB, { createdAt: '2026-12-19T12:05:00.000Z' });
  const repository = await openRepository();

  // Seed old state with file A.
  const previewA = previewSavefile(fileA.text);
  const portA = makeWorldPort();
  const importedA = await importSavefile(fileA.text, {
    repository,
    previewId: previewA.previewId,
    confirmed: true,
    worldPort: portA,
  });
  assert.equal(importedA.ok, true, `${importedA.code} ${importedA.reason}`);
  assert.equal(importedA.writes > 0, true);
  assert.equal(importedA.committed, true);
  assert.equal(importedA.durable, true);
  assert.equal(importedA.claimsBrowserWrite, false);
  assert.equal(importedA.xpBalanceMicroXp, 100_000_000);
  assert.equal(importedA.xpDelta, 100_000_000);
  assert.equal(importedA.previousXpBalanceMicroXp, null);
  assert.equal(importedA.dailyRewardCount, 0);
  assert.equal(importedA.dailyRewardCountUnchanged, false);
  assert.equal(importedA.rewardsReapplied, 0);
  assert.equal(importedA.offlineTicksCredited, 0);
  assert.equal(importedA.offlineIncomeMinorUnits, 0);
  assert.equal(importedA.replacesCurrentProgress, true);
  assert.equal(importedA.xpPenalty, false);
  assert.equal(portA.state.prepareCalls, 1);
  assert.equal(portA.state.publishCalls, 1);
  assert.equal(portA.state.discardCalls, 0);
  assert.equal(portA.state.published.context.imported.xpBalanceMicroXp, 100_000_000);
  assert.equal(portA.state.published.context.launch.paused, true);
  assert.equal(portA.state.published.context.launch.mode, 'AUTO');

  const stateAfterA = await dbState(repository);
  assert.equal(await repository.count('checkpoints'), 1);
  assert.equal(await repository.count('progress'), 5);
  assert.equal(await repository.count('settings'), 1);
  assert.equal(await repository.count('profiles'), 1);
  assert.equal(await repository.count('profileActivations'), 1);
  const xpRowA = await repository.get('progress', `xp:${fixtureA.sessionId}`);
  assert.equal(xpRowA.body.snapshot.xpBalance, 100_000_000);
  assert.equal(xpRowA.generation, 1);

  // Preview file B shows current state to be replaced and writes nothing.
  const currentStateB = {
    tick: fixtureA.tick,
    xpBalanceMicroXp: importedA.xpBalanceMicroXp,
    dailyRewardCount: importedA.dailyRewardCount,
    economicRevision: importedA.economicRevision,
  };
  const previewB = previewSavefile(fileB.text, { currentState: currentStateB });
  assert.equal(previewB.ok, true);
  assert.equal(previewB.summary.xp.totalBalanceMicroXp, 250_000_000);
  assert.equal(previewB.summary.daily.bySession.ACADEMY.rewardCount, 1);
  assert.deepEqual(previewB.replaces.currentState, currentStateB);
  assert.equal(await dbState(repository), stateAfterA);

  // Import B replaces (not adds): one generated checkpoint/progress set, old file A state gone.
  const eventsB = [];
  const portB = makeWorldPort({
    async onPrepare() {
      eventsB.push('prepare');
      assert.equal(await dbState(repository), stateAfterA, 'prepare must not touch live DB');
    },
  });
  const spyB = makeSpyRepository(repository);
  const originalRun = spyB.runTransaction;
  spyB.runTransaction = async (request) => {
    eventsB.push('tx');
    const res = await originalRun(request);
    eventsB.push(`tx:${res.status}`);
    return res;
  };
  const publishB = portB.publish;
  portB.publish = async (prepared, context) => {
    eventsB.push('publish');
    return publishB(prepared, context);
  };
  const importedB = await importSavefile(fileB.text, {
    repository: spyB,
    previewId: previewB.previewId,
    confirmed: true,
    worldPort: portB,
  });
  assert.equal(importedB.ok, true, `${importedB.code} ${importedB.reason}`);
  assert.deepEqual(eventsB.slice(0, 4), ['prepare', 'tx', 'tx:COMMITTED', 'publish']);
  assert.equal(importedB.committed, true);
  assert.equal(importedB.durable, true);
  assert.equal(importedB.status, 'IMPORTED');
  assert.equal(importedB.published, true);
  assert.equal(importedB.xpBalanceMicroXp, 250_000_000);
  assert.equal(importedB.xpDelta, 150_000_000);
  assert.equal(importedB.previousXpBalanceMicroXp, 100_000_000);
  assert.equal(importedB.dailyRewardCount, 1);
  assert.equal(importedB.previousDailyRewardCount, 0);
  assert.equal(importedB.dailyRewardCountUnchanged, false);
  assert.notEqual(importedB.economicRevision, importedB.previousEconomicRevision);
  assert.equal(importedB.economicRevisionUnchanged, false);
  assert.equal(importedB.rewardsReapplied, 0);
  assert.equal(importedB.offlineTicksCredited, 0);
  assert.equal(importedB.launch.profileId, fixtureB.profileId);
  assert.equal(importedB.launch.recoveredSegments.length, 1);
  assert.equal(importedB.launch.recoveredSegments[0].state, 'INCOMPLETE');
  assert.equal(importedB.launch.recoveredSegments[0].closeReason, 'RELOAD');

  assert.equal(await repository.count('checkpoints'), 1);
  assert.equal((await repository.get('checkpoints', fixtureB.record.checkpointId)).generation, 2);
  assert.equal(await repository.get('checkpoints', fixtureA.record.checkpointId), undefined);
  const xpRows = (await repository.getAll('progress')).filter((row) => row.recordId === `xp:${fixtureB.sessionId}`);
  assert.equal(xpRows.length, 1);
  assert.equal(xpRows[0].generation, 2);
  assert.equal(xpRows[0].body.snapshot.xpBalance, 250_000_000);
  assert.equal(xpRows[0].body.snapshot.entries.length, 1);
  assert.equal((await repository.get('settings', fixtureB.playerId)).body.controlPreferences.bindings.TAKE_MANUAL, 'F6');

  // Second identical import reports xpDelta 0, unchanged daily reward count and same economic revision.
  const previewAgain = previewSavefile(fileB.text, { currentState: currentStateB });
  assert.equal(previewAgain.previewId, previewB.previewId);
  const portAgain = makeWorldPort();
  const importedAgain = await importSavefile(fileB.text, {
    repository,
    previewId: previewAgain.previewId,
    confirmed: true,
    worldPort: portAgain,
  });
  assert.equal(importedAgain.ok, true, `${importedAgain.code} ${importedAgain.reason}`);
  assert.equal(importedAgain.xpDelta, 0);
  assert.equal(importedAgain.xpBalanceMicroXp, 250_000_000);
  assert.equal(importedAgain.previousXpBalanceMicroXp, 250_000_000);
  assert.equal(importedAgain.dailyRewardCount, 1);
  assert.equal(importedAgain.previousDailyRewardCount, 1);
  assert.equal(importedAgain.dailyRewardCountUnchanged, true);
  assert.equal(importedAgain.economicRevision, importedB.economicRevision);
  assert.equal(importedAgain.previousEconomicRevision, importedB.economicRevision);
  assert.equal(importedAgain.economicRevisionUnchanged, true);
  const dbAfterSecond = await dbState(repository);
  // Row contents equal the first import; only execution metadata is not persisted.
  assert.equal(await repository.count('checkpoints'), 1);
  assert.equal(await repository.count('progress'), 5);
  assert.match(dbAfterSecond, new RegExp(fixtureB.record.checkpointId));
});

test('import launch recovers open segments, relaunches only matching profile/epoch jobs and never replays rewards', async () => {
  const jobs = [
    {
      jobId: 'job-match',
      jobKey: 'job:seg-1:1',
      profileId: 'profile-sdasave',
      learningEpoch: 0,
      segmentId: 'seg-1',
      order: 1,
      payload: { marker: 'match' },
    },
    {
      jobId: 'job-foreign-profile',
      jobKey: 'job:seg-2:1',
      profileId: 'profile-other',
      learningEpoch: 0,
      segmentId: 'seg-2',
      order: 1,
      payload: { marker: 'foreign-profile' },
    },
    {
      jobId: 'job-foreign-epoch',
      jobKey: 'job:seg-3:1',
      profileId: 'profile-sdasave',
      learningEpoch: 3,
      segmentId: 'seg-3',
      order: 1,
      payload: { marker: 'foreign-epoch' },
    },
  ];
  const fixture = makeFixture({ jobs, openSegment: true });
  const built = buildFixtureSavefile(fixture);
  const preview = previewSavefile(built.text);
  assert.equal(preview.launch.paused, true);
  assert.equal(preview.launch.mode, 'AUTO');
  assert.equal(preview.launch.inputReleased, true);
  assert.equal(preview.launch.manualVehicles, 0);
  assert.equal(preview.launch.rewardsReapplied, 0);
  assert.equal(preview.launch.acceptedResultsReplayed, 0);
  assert.equal(preview.launch.offlineTicksCredited, 0);
  assert.equal(preview.launch.offlineIncomeMinorUnits, 0);
  assert.equal(preview.launch.xpCreditedOnLaunch, 0);
  assert.equal(preview.launch.dailyReconcile, 'REAL_LOCAL_DATE');
  assert.equal(preview.launch.dailyReconciled, true);
  assert.equal(preview.launch.recoveredSegments.length, 1);
  assert.equal(preview.launch.recoveredSegments[0].state, 'INCOMPLETE');
  assert.equal(preview.launch.recoveredSegments[0].closeReason, 'RELOAD');
  assert.equal(preview.launch.jobs.relaunch.length, 1);
  assert.equal(preview.launch.jobs.relaunch[0].jobId, 'job-match');
  assert.equal(preview.launch.jobs.relaunch[0].status, 'RELAUNCH');
  assert.equal(preview.launch.jobs.invalidated.length, 2);
  const reasonsById = Object.fromEntries(preview.launch.jobs.invalidated.map((entry) => [entry.jobId, entry.reasons]));
  assert.deepEqual(reasonsById['job-foreign-profile'], ['PROFILE_MISMATCH']);
  assert.deepEqual(reasonsById['job-foreign-epoch'], ['LEARNING_EPOCH_MISMATCH']);
  assert.equal(preview.launch.jobs.total, 3);

  const repository = await openRepository();
  const worldPort = makeWorldPort();
  const imported = await importSavefile(built.text, {
    repository,
    previewId: preview.previewId,
    confirmed: true,
    worldPort,
  });
  assert.equal(imported.ok, true);
  assert.equal(imported.launch.paused, true);
  assert.equal(imported.launch.mode, 'AUTO');
  assert.equal(imported.launch.recoveredSegments[0].state, 'INCOMPLETE');
  assert.equal(imported.launch.recoveredSegments[0].closeReason, 'RELOAD');
  assert.equal(imported.launch.jobs.relaunch[0].jobId, 'job-match');
  assert.equal(imported.launch.jobs.invalidated.length, 2);
  assert.equal(imported.rewardsReapplied, 0);
  assert.equal(imported.offlineTicksCredited, 0);
  assert.equal(worldPort.state.published.context.launch.jobs.relaunch.length, 1);
});

test('import preserves both sessions separately and honors activeSessionKind for the summary', async () => {
  const academy = makeFixture({
    sessionId: 'session:academy-save',
    playerId: 'player:academy-save',
    profileId: 'profile-academy-save',
    xpMicroXp: 100_000_000,
    remap: 'F6',
  });
  const chaos = makeFixture({
    sessionKind: 'CHAOS',
    sessionId: 'session:chaos-save',
    playerId: 'player:chaos-save',
    profileId: 'profile-chaos-save',
    xpMicroXp: 200_000_000,
    remap: 'F7',
  });
  const built = buildSavefile({
    createdAt: CREATED_AT,
    versions: { ...VERSIONS, schema: SAVEFILE_PAYLOAD_SCHEMA },
    sessions: { ACADEMY: academy.archive, CHAOS: chaos.archive },
    decor: { ACADEMY: null, CHAOS: null },
    replays: [],
  });
  assert.equal(built.ok, true, `${built.code} ${built.reason}`);
  const preview = previewSavefile(built.text, { activeSessionKind: 'CHAOS' });
  assert.equal(preview.ok, true);
  assert.equal(preview.activeSessionKind, 'CHAOS');
  assert.equal(preview.summary.activeSessionKind, 'CHAOS');
  assert.equal(preview.summary.tick, chaos.tick);
  assert.equal(preview.summary.xp.totalBalanceMicroXp, 300_000_000);
  assert.equal(preview.summary.xp.balances.ACADEMY, 100_000_000);
  assert.equal(preview.summary.xp.balances.CHAOS, 200_000_000);
  assert.equal(preview.summary.xp.active.balanceMicroXp, 200_000_000);
  assert.equal(preview.summary.sessions.length, 2);

  const repository = await openRepository();
  const worldPort = makeWorldPort();
  const imported = await importSavefile(built.text, {
    repository,
    previewId: preview.previewId,
    confirmed: true,
    activeSessionKind: 'CHAOS',
    worldPort,
  });
  assert.equal(imported.ok, true, `${imported.code} ${imported.reason}`);
  assert.equal(imported.activeSessionKind, 'CHAOS');
  assert.equal(imported.xpBalanceMicroXp, 200_000_000);
  assert.equal(imported.xpDelta, 200_000_000);
  assert.equal(imported.sessionKinds.length, 2);
  assert.equal(await repository.count('checkpoints'), 2);
  assert.equal((await repository.get('checkpoints', academy.record.checkpointId)).sessionKind, 'ACADEMY');
  assert.equal((await repository.get('checkpoints', chaos.record.checkpointId)).sessionKind, 'CHAOS');
  assert.equal(await repository.count('settings'), 2);
  assert.equal((await repository.get('settings', academy.playerId)).body.controlPreferences.bindings.TAKE_MANUAL, 'F6');
  assert.equal((await repository.get('settings', chaos.playerId)).body.controlPreferences.bindings.TAKE_MANUAL, 'F7');
  const allProgress = await repository.getAll('progress');
  assert.equal(allProgress.filter((row) => row.sessionId === academy.sessionId).length, 5);
  assert.equal(allProgress.filter((row) => row.sessionId === chaos.sessionId).length, 5);
  assert.equal(await repository.count('profiles'), 2);
  assert.equal(await repository.count('profileActivations'), 2);
  assert.equal((await repository.get('progress', `xp:${academy.sessionId}`)).body.snapshot.xpBalance, 100_000_000);
  assert.equal((await repository.get('progress', `xp:${chaos.sessionId}`)).body.snapshot.xpBalance, 200_000_000);
  // XP is stored separately, not merged into one progression row.
  assert.equal(allProgress.some((row) => row.body?.snapshot?.xpBalance === 300_000_000), false);

  // Active session option also works for ACADEMY on the same file preview.
  const academyPreview = previewSavefile(built.text);
  assert.equal(academyPreview.activeSessionKind, 'ACADEMY');
  assert.equal(academyPreview.summary.activeSessionKind, 'ACADEMY');
  assert.equal(academyPreview.launch.sessionKind, 'ACADEMY');
});

/* -------------------------------------------------------------------------- */
/* Legacy wrap                                                               */
/* -------------------------------------------------------------------------- */

test('legacy bare session/checkpoint archives are refused unless explicitly wrapped preserving inner checksum', () => {
  const fixture = makeFixture();
  const legacyCheckpointText = canonicalSavefileJSON(fixture.record);
  assert.equal(readSavefile(legacyCheckpointText).code, SAVEFILE_CODES.LEGACY_SAVEFILE);
  const wrapped = wrapLegacySessionArchive(fixture.record, { createdAt: CREATED_AT });
  assert.equal(wrapped.ok, true, `${wrapped.code} ${wrapped.reason} ${wrapped.message}`);
  assert.equal(wrapped.wrappedLegacy, true);
  assert.equal(wrapped.innerChecksum, fixture.record.checksum);
  assert.equal(wrapped.envelope.payload.sessions.ACADEMY.checkpoint.checksum, fixture.record.checksum);
  assert.deepEqual(
    canonicalClone(wrapped.envelope.payload.sessions.ACADEMY.checkpoint),
    canonicalClone(fixture.record),
  );
  const read = readSavefile(wrapped.text);
  assert.equal(read.ok, true, `${read.code} ${read.reason}`);
  assert.equal(read.checksum, wrapped.checksum);
  assert.equal(read.launch.paused, true);

  const bareSession = {
    format: 'self-driving-academy-session-archive',
    sessionId: fixture.sessionId,
    sessionKind: fixture.sessionKind,
    checkpoint: fixture.record,
  };
  assert.equal(readSavefile(canonicalSavefileJSON(bareSession)).code, SAVEFILE_CODES.LEGACY_SAVEFILE);
  const wrappedBare = wrapLegacySessionArchive(bareSession, { createdAt: CREATED_AT });
  assert.equal(wrappedBare.ok, true, `${wrappedBare.code} ${wrappedBare.reason}`);
  assert.equal(wrappedBare.innerChecksum, fixture.record.checksum);
  assert.deepEqual(
    canonicalClone(wrappedBare.envelope.payload.sessions.ACADEMY.checkpoint),
    canonicalClone(fixture.record),
  );

  const invalidLegacy = wrapLegacySessionArchive({ hello: 'world' }, { createdAt: CREATED_AT });
  assert.equal(invalidLegacy.ok, false);
  assert.equal(invalidLegacy.code, SAVEFILE_CODES.LEGACY_SAVEFILE);
  const built = buildFixtureSavefile(fixture);
  const already = wrapLegacySessionArchive(built.text, { createdAt: CREATED_AT });
  assert.equal(already.code, SAVEFILE_CODES.LEGACY_SAVEFILE);
  assert.equal(already.reason, 'ALREADY_SAVEFILE');
});

/* -------------------------------------------------------------------------- */
/* Determinism, bounds and structural purity                                 */
/* -------------------------------------------------------------------------- */

test('representative fixture measures well under the published cap and all results are frozen and deterministic', () => {
  const fixture = makeFixture({ settlement: true, dailyReward: true });
  const one = buildFixtureSavefile(fixture);
  const two = buildFixtureSavefile(fixture);
  assert.equal(one.text, two.text);
  assert.equal(one.checksum, two.checksum);
  assert.ok(one.sizes.totalBytes > 1000);
  assert.ok(one.sizes.totalBytes < SAVEFILE_LIMITS.maxSavefileBytes);
  assert.equal(Object.isFrozen(one), true);
  assert.equal(Object.isFrozen(one.envelope), true);
  assert.equal(Object.isFrozen(one.envelope.payload.sessions.ACADEMY), true);
  assert.equal(Object.isFrozen(one.sizes), true);
  assert.equal(Object.isFrozen(readSavefile(one.text).summary), true);
  const preview = previewSavefile(one.text);
  assert.equal(Object.isFrozen(preview), true);
  assert.equal(preview.writes, 0);
  assert.equal(Object.isFrozen(preview.replaces), true);

  // Representative large XP stays safe and canonical.
  const rich = makeFixture({ xpMicroXp: 10_000_000_000, settlement: true });
  const richBuilt = buildFixtureSavefile(rich);
  assert.ok(richBuilt.sizes.totalBytes < SAVEFILE_LIMITS.maxSavefileBytes);
  assert.equal(readSavefile(richBuilt.text).summary.xp.totalBalanceMicroXp, 10_000_000_000);
});

test('savefile module is structurally pure: no wall clock, DOM, randomness, renderer, duplicate stores or reward credit calls', async () => {
  const source = await readFile(new URL('../src/core/savefile.js', import.meta.url), 'utf8');
  const code = source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');
  for (const banned of [
    /\bDate\.now\b/,
    /\bnew Date\b/,
    /\bperformance\.now\b/,
    /\bMath\.random\b/,
    /\bwindow\b/,
    /\bdocument\b/,
    /\blocalStorage\b/,
    /\bsessionStorage\b/,
    /\bsetTimeout\b/,
    /\bsetInterval\b/,
    /\brequestAnimationFrame\b/,
    /\bfetch\s*\(/,
    /\bindexedDB\b/,
    /\bcreateObjectStore\b/,
    /\bcreditMission\s*\(/,
    /\bcreditDaily\s*\(/,
    /\brecordDailyReward\s*\(/,
    /\bsettle\s*\(/,
  ]) {
    assert.equal(banned.test(code), false, `forbidden pattern ${banned} in src/core/savefile.js`);
  }
  assert.match(source, /export function buildSavefile/);
  assert.match(source, /SDA-CJSON-1/);
  assert.equal(source.includes('Math.random'), false);
  assert.equal(source.includes('Date.now'), false);
  assert.equal(SAVEFILE_IMPORT_STORES.includes('meta'), true);
  assert.equal(SAVEFILE_IMPORT_STORES.includes('profiles'), true);
  assert.equal(SAVEFILE_IMPORT_STORES.includes('profileActivations'), true);
  assert.equal(SAVEFILE_IMPORT_STORES.includes('checkpoints'), true);
  assert.equal(SAVEFILE_IMPORT_STORES.includes('progress'), true);
  assert.equal(SAVEFILE_IMPORT_STORES.includes('settings'), true);
  assert.equal(SAVEFILE_IMPORT_STORES.includes('scenarios'), true);
  assert.ok(SAVEFILE_IMPORT_CLEARED_STORES.includes('profiles'));
  assert.ok(SAVEFILE_IMPORT_CLEARED_STORES.includes('profileActivations'));
  assert.ok(SAVEFILE_IMPORT_CLEARED_STORES.includes('checkpoints'));
  assert.ok(SAVEFILE_IMPORT_CLEARED_STORES.includes('progress'));
  assert.ok(SAVEFILE_IMPORT_CLEARED_STORES.includes('settings'));
  assert.ok(SAVEFILE_IMPORT_CLEARED_STORES.includes('scenarios'));
  assert.deepEqual(SAVEFILE_ROW_STORES, [
    'profiles', 'profileActivations', 'segments', 'scenarios', 'progress', 'settings',
  ].filter((store) => SAVEFILE_ROW_STORES.includes(store)));
});
