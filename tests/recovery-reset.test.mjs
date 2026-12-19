/**
 * Deterministic tests for PBI 352: separate recovery, fresh-city world reset
 * (keep style) and style-restore operations.
 *
 * Uses real domain contracts and ports: PBI 296 profile store/activation
 * controller/learning-epoch barrier, PBI 321/PBI 316/PBI 323/PBI 324 ride FSM,
 * tariff/ledger/reviews contracts, PBI 291 segment ledger, PBI 322 economy
 * clock, PBI 335 challenge director, PBI 329/PBI 333/PBI 332 progress/daily/
 * campaign, PBI 351 decor snapshot, PBI 345 settings and the PBI 337/PBI 340
 * real repository + checkpoint service. No DOM, wall clock, timers, network or
 * unseeded randomness.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  RECOVERY_WITH_PASSENGER_REASON,
  SESSION_OPERATION_CODES,
  SESSION_OPERATIONS_VERSION,
  WORLD_JOB_INVALIDATION_REASON,
  WORLD_RESET_LAUNCH,
  WORLD_RESET_REASON,
  createRecoveryOperation,
  createSessionOperations,
  createStyleRestoreOperation,
  createWorldResetOperation,
} from '../src/core/session-operations.js';
import {
  CHECKPOINT_SLOT_NAMES,
  canonicalCheckpointJSON,
  createCheckpointService,
} from '../src/core/checkpoints.js';
import {
  createMemoryStorageAdapter,
  createPersistenceRepository,
} from '../src/core/persistence.js';
import {
  buildDecorSnapshot,
  DECOR_ARCHETYPES,
  DECOR_STATES,
  SESSION_KINDS,
} from '../src/core/sessions.js';
import {
  createSettings,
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
import {
  RIDE_EVENTS,
  RIDE_FAILURE_REASONS,
  RIDE_STATES,
  createRideFsm,
} from '../src/sim/ride-fsm.js';
import {
  TARIFF_VEHICLE_KINDS,
  createTariffProgram,
} from '../src/sim/economy-tariff.js';
import { createSettlementLedger } from '../src/sim/economy-ledger.js';
import { createReviewStore } from '../src/sim/reviews.js';
import {
  SEGMENT_CLOSE_REASONS,
  createSegmentLedger,
} from '../src/sim/segments.js';
import { createEconomyClock } from '../src/sim/economy-clock.js';
import {
  CHALLENGE_DIRECTOR_TIMINGS,
  createChallengeDirector,
} from '../src/sim/challenge-director.js';
import { CHALLENGE_CAPABILITIES } from '../src/sim/challenges.js';
import { createKpiStore } from '../src/sim/kpi.js';
import { createCompanyFinanceLedger } from '../src/sim/company-finance.js';
import { createPlayerProgress } from '../src/sim/progress.js';
import { createDailyMissions } from '../src/sim/daily.js';
import { createCampaign, CAMPAIGN_MISSION_IDS } from '../src/sim/campaign.js';
import { createTutorial } from '../src/sim/tutorial.js';
import {
  assertCanonicalEqual,
  canonicalClone,
  canonicalJSON,
} from './helpers/index.mjs';

const PLAYER_ID = 'player:pbi352';
const SESSION_ID = 'session:pbi352';
const PROFILE_ID = 'profile:pbi352';
const ENGINE = 'engine-pbi352-v1';
const VERSIONS = Object.freeze({
  engine: ENGINE,
  physics: 'physics-pbi352-v1',
  map: 'map-pbi352-v1',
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

function assertFrozenDeep(value, seen = new Set()) {
  assert.equal(Object.isFrozen(value), true);
  if (value && typeof value !== 'object' && typeof value !== 'function') return;
  if (value && typeof value === 'object' && !seen.has(value)) {
    seen.add(value);
    for (const key of Object.keys(value)) assertFrozenDeep(value[key], seen);
  }
}

function assertZeroSideEffects(sideEffects, overrides = {}) {
  const expected = {
    worldResets: 0, worldWrites: 0, vehicleMoves: 0, otherVehicleMoves: 0,
    vehicleResets: 0, decorWrites: 0, decorResets: 0, segmentCloses: 0,
    rideCloses: 0, challengeCloses: 0, jobInvalidations: 0, economyEpochOpens: 0,
    checkpointWrites: 0, profileWrites: 0, activationWrites: 0, progressWrites: 0,
    xpWrites: 0, xpWithdrawals: 0, dailyWrites: 0, rewardWrites: 0, rewardGrants: 0,
    missionWrites: 0, missionCompletions: 0, launchWrites: 0,
    ...overrides,
  };
  assert.deepEqual(sideEffects, expected);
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

/* -------------------------------------------------------------------------- */
/* Real domain fixtures and compact ports                                     */
/* -------------------------------------------------------------------------- */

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
    profileId: PROFILE_ID,
    versionId: 'v1',
    reason: 'BASE',
  });
  assert.equal(base.ok, true, `base failed: ${base.code}`);
  const derived = store.derive(manualDelta(base.version, {
    profileVersionId: 'v2',
    interventionId: 'int-v2',
    newValue: 2,
  }));
  assert.equal(derived.ok, true, `derive failed: ${derived.code}`);
  return { store, base: base.version, head: derived.version };
}

function makeAssignment({
  namespace = 'reset-test',
  requestId = 'req-1',
  taxiId = 'taxi-1',
  assignmentId = `assign:${taxiId}:${requestId}`,
} = {}) {
  const route = (destinationId, destinationKind, lanes) => ({
    status: 'READY',
    originLaneId: lanes[0],
    destinationKind,
    destinationId,
    destinationLaneId: null,
    path: [...lanes],
    laneCount: lanes.length,
    costSeconds: 10,
    distanceM: 100,
    expansions: 1,
    detail: null,
    graphVersion: 'graph-v1',
    costVersion: 'cost-v1',
    blockedSignature: null,
    trafficSignature: null,
  });
  return {
    assignmentId,
    requestId,
    taxiId,
    namespace,
    status: 'ASSIGNED',
    assignedTick: 0,
    originZoneId: 'zone:pickup',
    destinationZoneId: 'zone:dropoff',
    pickupZoneId: 'zone:pickup',
    dropoffZoneId: 'zone:dropoff',
    pickupRoute: route('zone:pickup', 'ZONE', ['A0', 'A1']),
    tripRoute: route('zone:dropoff', 'ZONE', ['A1', 'B0']),
    pickupCostSeconds: 10,
    tripCostSeconds: 10,
    totalCostSeconds: 20,
    graphVersion: 'graph-v1',
    costVersion: 'cost-v1',
  };
}

function createFakeDispatcher() {
  const claims = new Map();
  const releaseCalls = [];
  return {
    claims,
    releaseCalls,
    addClaim(assignment) {
      claims.set(assignment.taxiId, Object.freeze({ ...assignment }));
      return this;
    },
    claim(taxiId) {
      return claims.get(taxiId) ?? null;
    },
    release(taxiId, reason, tick) {
      const claim = claims.get(taxiId);
      releaseCalls.push({ taxiId, reason, tick });
      if (claim === undefined) return null;
      claims.delete(taxiId);
      return Object.freeze({
        ...claim,
        status: 'AVAILABLE',
        released: true,
        reason,
        releasedAtTick: tick,
        nextStatus: 'AVAILABLE',
        cause: null,
      });
    },
  };
}

function startPassengerRide(env, taxiId, requestId) {
  const assignment = makeAssignment({
    namespace: env.namespace,
    requestId,
    taxiId,
    assignmentId: `assign:${taxiId}:${requestId}`,
  });
  env.dispatcher.addClaim(assignment);
  const begin = env.fsm.begin({
    assignment,
    eventId: `begin:${requestId}`,
    tick: env.tick,
  });
  env.tick += 1;
  const arrived = env.fsm.applyEvent({
    rideId: begin.rideId,
    event: RIDE_EVENTS.ARRIVED_PICKUP,
    eventId: `arrived:${requestId}`,
    tick: env.tick,
  });
  assert.equal(arrived.state, RIDE_STATES.PICKUP);
  env.tick += 1;
  const boarded = env.fsm.applyEvent({
    rideId: begin.rideId,
    event: RIDE_EVENTS.PICKUP_COMPLETE,
    eventId: `boarded:${requestId}`,
    tick: env.tick,
  });
  assert.equal(boarded.state, RIDE_STATES.TO_DROPOFF);
  env.tick += 1;
  return { ...begin, assignment };
}

function createRecoveryFixture({
  sessionKind = SESSION_KINDS.ACADEMY,
  safePointResult = {
    ok: true,
    point: { x: 14, z: -6, yaw: 0.25, headingRad: 0.25, laneId: 'lane-safe' },
    colliders: 0,
    movementTicks: 0,
  },
  withPassenger = true,
  withActiveRide = true,
} = {}) {
  const progress = createPlayerProgress({ playerId: PLAYER_ID });
  const credited = progress.creditDaily({
    instanceId: 'recovery-initial',
    kind: 'XP',
    status: 'GRANTED',
    amountMicroXp: 100_000_000,
    tick: 1,
  });
  assert.equal(credited.ok, true);
  const settings = createSettings({ playerId: PLAYER_ID });
  const daily = createDailyMissions({ playerId: PLAYER_ID });
  const campaign = createCampaign({});
  const namespace = 'recovery-test';
  const dispatcher = createFakeDispatcher();
  const fsm = createRideFsm({ dispatcher, namespace, tick: 0 });
  const tariff = createTariffProgram({ tick: 0 });
  const ledger = createSettlementLedger({ tariff, tick: 0 });
  const reviews = createReviewStore({ tick: 0 });
  const env = { namespace, dispatcher, fsm, tick: 20 };
  let ride = null;
  if (withActiveRide) {
    ride = startPassengerRide(env, 'taxi-1', 'req-recover-1');
    if (!withPassenger) {
      // Reset the active ride to a passenger-less TO_PICKUP ride in a fresh FSM.
      const dispatcher2 = createFakeDispatcher();
      const fsm2 = createRideFsm({ dispatcher: dispatcher2, namespace, tick: 0 });
      const assignment = makeAssignment({
        namespace,
        requestId: 'req-recover-1',
        taxiId: 'taxi-1',
        assignmentId: 'assign:taxi-1:req-recover-1',
      });
      dispatcher2.addClaim(assignment);
      const begin = fsm2.begin({ assignment, eventId: 'begin:req-recover-1', tick: 0 });
      ride = { ...begin, assignment };
      env.dispatcher = dispatcher2;
      env.fsm = fsm2;
      env.tick = 20;
    }
  }
  const quote = tariff.quote({
    rideId: ride ? ride.rideId : 'ride-unused',
    requestId: ride ? ride.requestId : 'req-unused',
    taxiId: 'taxi-1',
    vehicleKind: TARIFF_VEHICLE_KINDS.TAXI,
    plannedDistanceM: 2500,
    referenceDurationSeconds: 120,
    tick: 20,
  });
  assert.equal(quote.status, 'QUOTED');

  const actors = new Map([
    ['taxi-1', { vehicleId: 'taxi-1', driverKind: 'TAXI', x: 30, z: 40, yaw: 0, speedMps: 7, controlMode: 'MANUAL' }],
    ['taxi-2', { vehicleId: 'taxi-2', driverKind: 'TAXI', x: -5, z: 12, yaw: 1.2, speedMps: 0, controlMode: 'AUTO' }],
  ]);
  const incidentRecord = Object.freeze({ incidentId: 'incident-1', severity: 'minor', tick: 4 });
  const placeCalls = [];
  const closeCalls = [];
  let closeOverride = null;
  let safePointCalls = 0;
  let safePointOverrideActive = false;
  let failSafePointResult = null;
  const holder = {
    progress,
    current() { return this.progress; },
    replace(fresh) { this.progress = fresh; },
  };
  const protectedFacts = {
    xpOffset: 0,
    xpWithdrawalSimulated: false,
    extraProgressMutation: null,
    holder,
    snapshot() {
      const current = holder.current();
      return {
        xpBalance: current.xpBalance + this.xpOffset,
        progress: current.snapshot(),
        daily: daily.snapshot(),
        campaign: campaign.snapshot(),
        profile: { profileId: PROFILE_ID, activeVersionId: 'v2', versions: ['v1', 'v2'] },
        history: { incidentRecord: canonicalClone(incidentRecord) },
        preferences: settings.snapshot(),
        ...(this.extraProgressMutation ? { extra: this.extraProgressMutation } : {}),
      };
    },
    restore(snapshot) {
      const fresh = createPlayerProgress({ playerId: PLAYER_ID });
      const restored = fresh.restore(snapshot.progress);
      assert.equal(restored.ok, true, `restore progress failed: ${restored.reason}`);
      holder.replace(fresh);
      this.xpOffset = 0;
      this.xpWithdrawalSimulated = false;
      this.extraProgressMutation = null;
      return { ok: true };
    },
    simulateXpWithdrawal() {
      this.xpOffset = -1;
      this.xpWithdrawalSimulated = true;
    },
    mutateProgressWithoutWithdraw() {
      this.extraProgressMutation = 'tampered-by-port';
    },
    realCreditProgress() {
      const outcome = holder.current().creditDaily({
        instanceId: 'bad-port-credit',
        kind: 'XP',
        status: 'GRANTED',
        amountMicroXp: 50_000_000,
        tick: 22,
      });
      assert.equal(outcome.ok, true);
    },
  };

  const safePointPort = {
    findSafePoint() {
      safePointCalls += 1;
      if (protectedFacts.xpWithdrawalSimulated) protectedFacts.simulateXpWithdrawal();
      if (safePointOverrideActive) return failSafePointResult;
      return safePointResult;
    },
  };
  const world = {
    isControlledVehicle(vehicleId) {
      return vehicleId === 'taxi-1';
    },
    placeVehicle(payload) {
      placeCalls.push(canonicalClone(payload));
      const actor = actors.get(payload.vehicleId);
      if (!actor) return { ok: false, reason: 'UNKNOWN_VEHICLE' };
      actor.x = payload.safePoint.x;
      actor.z = payload.safePoint.z;
      actor.yaw = payload.safePoint.yaw;
      actor.speedMps = 0;
      actor.mobilityRestored = true;
      return { ok: true };
    },
  };
  const rides = {
    activeRide(vehicleId) {
      if (vehicleId !== 'taxi-1') return null;
      const active = env.fsm.activeRides().find((entry) => entry.taxiId === 'taxi-1')
        ?? env.fsm.activeRides()[0]
        ?? null;
      if (active === null) return null;
      return {
        ...active,
        passengerAboard: active.state === RIDE_STATES.TO_DROPOFF
          || active.state === RIDE_STATES.DROPOFF,
        routeFeasible: true,
      };
    },
    routeFeasible() {
      return true;
    },
    netRevenueMinorUnits() {
      return ledger.totals().revenueMinorUnits;
    },
    closeWithPassenger(payload) {
      closeCalls.push(canonicalClone(payload));
      const current = holder.current();
      if (protectedFacts.xpWithdrawalSimulated) protectedFacts.simulateXpWithdrawal();
      if (protectedFacts.extraProgressMutation) protectedFacts.mutateProgressWithoutWithdraw();
      if (typeof closeOverride === 'function') return closeOverride(payload);
      const close = env.fsm.closeRide(payload.rideId, {
        event: RIDE_EVENTS.FAILED,
        reason: RIDE_FAILURE_REASONS.RECOVERED_WITH_PASSENGER,
        tick: payload.tick,
        eventId: payload.eventId,
      });
      const settled = ledger.settle({
        rideId: payload.rideId,
        state: RIDE_STATES.FAILED,
        reason: RIDE_FAILURE_REASONS.RECOVERED_WITH_PASSENGER,
        tick: payload.tick,
        passengerAboard: true,
        taxiId: payload.vehicleId,
        requestId: ride?.requestId ?? null,
      });
      assert.equal(settled.status, 'SETTLED');
      assert.equal(settled.netRevenueMinorUnits, 0);
      const review = reviews.recordReview({
        rideId: payload.rideId,
        customerId: 'customer-recovery-1',
        tick: payload.tick,
        state: RIDE_STATES.FAILED,
        reason: RIDE_FAILURE_REASONS.RECOVERED_WITH_PASSENGER,
        passengerAboard: true,
        actualDurationSeconds: 30,
        referenceDurationSeconds: 120,
      });
      assert.equal(review.status, 'RECORDED');
      assert.ok(current.xpBalance >= 100_000_000);
      return {
        ok: true,
        closed: true,
        state: RIDE_STATES.FAILED,
        reason: RIDE_FAILURE_REASONS.RECOVERED_WITH_PASSENGER,
        terminal: true,
        transition: {
          rideId: payload.rideId,
          event: close.event,
          state: close.state,
          reason: close.reason,
          terminal: true,
        },
        netRevenueMinorUnits: settled.netRevenueMinorUnits,
        revenueDeltaMinorUnits: 0,
        serviceReviewApplied: true,
        serviceReviewApplications: 1,
      };
    },
  };
  const operation = createRecoveryOperation({
    sessionId: SESSION_ID,
    sessionKind,
    playerId: PLAYER_ID,
    world,
    safePointPort,
    rides,
    protectedFacts,
  });
  return {
    operation,
    progress: holder,
    protectedFacts,
    settings,
    daily,
    campaign,
    namespace,
    dispatcher,
    fsm: env.fsm,
    ledger,
    tariff,
    reviews,
    ride,
    actors,
    incidentRecord,
    placeCalls,
    closeCalls,
    protectedFactsPort: protectedFacts,
    get safePointCalls() { return safePointCalls; },
    setSafePointResult(result) {
      safePointOverrideActive = true;
      failSafePointResult = result;
    },
    setCloseOverride(fn) { closeOverride = fn; },
    resetSafePointResult() {
      safePointOverrideActive = false;
      failSafePointResult = null;
    },
    get tick() { return env.tick; },
  };
}

function createStyleFixture() {
  const { store, base, head } = makeProfileFixture();
  const fleetStates = new Map([
    ['taxi-1', { tick: 0, controlMode: 'AUTO', appliedProfileVersion: head.versionId }],
  ]);
  const fleetWrites = [];
  const registry = {
    list: () => [{ vehicleId: 'taxi-1' }],
    state(vehicleId) {
      const state = fleetStates.get(vehicleId);
      return state ? { ...state } : undefined;
    },
    updateState(vehicleId, patch) {
      const state = fleetStates.get(vehicleId);
      if (!state) throw new Error('missing vehicle');
      const next = { ...state, ...patch };
      fleetStates.set(vehicleId, next);
      fleetWrites.push({ vehicleId, patch: { ...patch } });
      return { ...next };
    },
  };
  const activation = createActivationController({
    engineVersion: ENGINE,
    registry,
    profileId: PROFILE_ID,
    initialTarget: { profileId: PROFILE_ID, versionId: head.versionId },
    initialTick: 4,
  });
  let currentSegment = {
    segmentId: 'segment-0',
    profileId: PROFILE_ID,
    learningEpoch: 0,
    baseVersionId: head.versionId,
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
  const physicalState = {
    vehicles: { 'taxi-1': { x: 1, z: 2, speed: 3, heading: 0.5 } },
  };
  const physical = { snapshot: () => canonicalClone(physicalState) };
  const jobCalls = [];
  const jobs = {
    cancelGeneration(context) {
      jobCalls.push({ ...context });
      return { ok: true, cancelled: 2 };
    },
  };
  const barrier = createProfileBarrier({
    store,
    activation,
    segments,
    physical,
    jobs,
    engineVersion: ENGINE,
    profileId: PROFILE_ID,
    baseVersionId: head.versionId,
    activeVersionId: head.versionId,
    learningEpoch: 0,
  });
  const progress = createPlayerProgress({ playerId: PLAYER_ID });
  const credited = progress.creditDaily({
    instanceId: 'style-initial',
    kind: 'XP',
    status: 'GRANTED',
    amountMicroXp: 100_000_000,
    tick: 1,
  });
  assert.equal(credited.ok, true);
  const daily = createDailyMissions({ playerId: PLAYER_ID });
  const campaign = createCampaign({});
  const economyClock = createEconomyClock({ startTick: 0 });
  economyClock.advance(2400);
  const settings = createSettings({ playerId: PLAYER_ID });
  const worldState = {
    hero: { x: 42, z: -18, yaw: 0.75, speed: 6 },
    paused: false,
    mode: 'MANUAL',
    decorObjects: [
      {
        objectId: 'decor:cone',
        archetype: DECOR_ARCHETYPES.CONE,
        state: DECOR_STATES.BROKEN,
        x: 8,
        y: 0,
        z: 13,
        yaw: 0.2,
        damage: 1.5,
      },
    ],
  };
  const untouchedSnapshot = () => ({
    world: canonicalClone(worldState),
    progress: progress.snapshot(),
    daily: daily.snapshot(),
    campaign: campaign.snapshot(),
    economyClock: economyClock.snapshot(),
    settings: settings.snapshot(),
  });
  return {
    store,
    base,
    head,
    registry,
    activation,
    activationStats: () => activation.stats(),
    barrier,
    segmentCalls,
    physical,
    physicalState,
    jobCalls,
    jobs,
    progress,
    daily,
    campaign,
    economyClock,
    settings,
    world: worldState,
    fleetStates,
    fleetWrites,
    untouchedSnapshot,
  };
}

function createStyleOperation(fixture) {
  return createStyleRestoreOperation({
    sessionId: SESSION_ID,
    sessionKind: SESSION_KINDS.ACADEMY,
    playerId: PLAYER_ID,
    profileId: PROFILE_ID,
    barrier: fixture.barrier,
    untouchedFacts: {
      snapshot: fixture.untouchedSnapshot,
    },
  });
}

/* -------------------------------------------------------------------------- */
/* Recovery tests                                                             */
/* -------------------------------------------------------------------------- */

test('recovery module contract, purity and source-level forbidden API scan', async () => {
  assert.equal(SESSION_OPERATIONS_VERSION, '352-session-operations-v1');
  assert.equal(SESSION_OPERATION_CODES.NO_SAFE_POINT, 'NO_SAFE_POINT');
  assert.equal(SESSION_OPERATION_CODES.XP_WITHDRAWN, 'XP_WITHDRAWN');
  assert.equal(SESSION_OPERATION_CODES.PROGRESS_MUTATED, 'PROGRESS_MUTATED');
  assert.equal(SESSION_OPERATION_CODES.TICK_NOT_REACHED, 'TICK_NOT_REACHED');
  assert.equal(SESSION_OPERATION_CODES.ALREADY_ACTIVE, 'ALREADY_ACTIVE');
  assert.equal(RECOVERY_WITH_PASSENGER_REASON, 'RECOVERED_WITH_PASSENGER');
  assert.equal(WORLD_RESET_REASON, 'SCENARIO_RESET');
  assert.equal(WORLD_JOB_INVALIDATION_REASON, 'WORLD_RESET');
  assert.deepEqual(WORLD_RESET_LAUNCH, {
    paused: true,
    mode: 'AUTO',
    inputReleased: true,
    manualVehicles: 0,
  });
  assert.equal(SEGMENT_CLOSE_REASONS.SCENARIO_RESET, 'SCENARIO_RESET');

  const source = await readFile(new URL('../src/core/session-operations.js', import.meta.url), 'utf8');
  const stripped = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  for (const pattern of [
    /\bnew Date\b/, /\bDate\.now\b/, /\bperformance\.now\b/, /\bMath\.random\b/,
    /\bwindow\./, /\bdocument\./, /\blocalStorage\b/, /\bsessionStorage\b/,
    /\bsetTimeout\b/, /\bsetInterval\b/, /\bfetch\s*\(/, /from\s+['"]three['"]/,
  ]) {
    assert.equal(pattern.test(stripped), false, `forbidden API pattern ${pattern}`);
  }
  // No second ledger/store/clock/loop/renderer construction is embedded in the module.
  for (const pattern of [
    /createPlayerProgress\s*\(/, /createEconomyClock\s*\(/, /createCheckpointService\s*\(/,
    /createProfileStore\s*\(/, /createSettlementLedger\s*\(/, /createProfileBarrier\s*\(/,
    /requestAnimationFrame\s*\(/, /new\s+THREE\b/,
  ]) {
    assert.equal(pattern.test(stripped), false, `duplicate domain construction ${pattern}`);
  }
});

test('recovery validates safe point (zero colliders), refuses no-safe-point and arbitrary teleport, moves only the controlled vehicle', () => {
  const env = createRecoveryFixture({ withActiveRide: false });
  const beforeProgress = canonicalJSON(env.progress.current().snapshot());
  const beforeOther = canonicalJSON(env.actors.get('taxi-2'));
  const beforeIncident = canonicalJSON(env.incidentRecord);

  env.setSafePointResult(null);
  const noSafePoint = env.operation.recoverVehicle('taxi-1', { tick: 10 });
  assert.equal(noSafePoint.ok, false);
  assert.equal(noSafePoint.status, 'REJECTED');
  assert.equal(noSafePoint.code, SESSION_OPERATION_CODES.NO_SAFE_POINT);
  assert.equal(noSafePoint.reason, 'NO_CANDIDATE');
  assert.equal(env.placeCalls.length, 0);
  assertZeroSideEffects(noSafePoint.sideEffects);
  assertFrozenDeep(noSafePoint);
  env.resetSafePointResult();

  env.setSafePointResult({
    ok: true,
    point: { x: 14, z: -6, yaw: 0.25, headingRad: 0.25 },
    colliders: [{ vehicleId: 'blocker-1' }],
  });
  const occupied = env.operation.recoverVehicle('taxi-1', { tick: 10 });
  assert.equal(occupied.ok, false);
  assert.equal(occupied.code, SESSION_OPERATION_CODES.NO_SAFE_POINT);
  assert.equal(occupied.reason, 'COLLIDERS_PRESENT');
  assert.equal(occupied.colliders, 1);
  assert.equal(env.placeCalls.length, 0);

  env.setSafePointResult({
    ok: true,
    point: { x: 14, z: -6, yaw: 0.25 },
  });
  const unvalidated = env.operation.recoverVehicle('taxi-1', { tick: 10 });
  assert.equal(unvalidated.ok, false);
  assert.equal(unvalidated.code, SESSION_OPERATION_CODES.NO_SAFE_POINT);
  assert.equal(unvalidated.reason, 'COLLIDERS_UNVALIDATED');
  env.resetSafePointResult();

  // Arbitrary teleport fields are rejected; the only placement is the port's safe point.
  const teleport = env.operation.recoverVehicle('taxi-1', { tick: 10, x: 999, z: -999 });
  assert.equal(teleport.ok, false);
  assert.equal(teleport.code, SESSION_OPERATION_CODES.INVALID_INPUT);
  assert.equal(env.placeCalls.length, 0);
  const notControlled = env.operation.recoverVehicle('taxi-2', { tick: 10 });
  assert.equal(notControlled.ok, false);
  assert.equal(notControlled.code, SESSION_OPERATION_CODES.NOT_CONTROLLED_VEHICLE);
  assert.equal(env.placeCalls.length, 0);
  const midTick = env.operation.recoverVehicle('taxi-1', { tick: 10, atBoundary: false });
  assert.equal(midTick.ok, false);
  assert.equal(midTick.code, SESSION_OPERATION_CODES.TICK_NOT_BOUNDARY);
  assert.equal(env.placeCalls.length, 0);

  const first = env.operation.recoverVehicle('taxi-1', { tick: 10, requested: { x: 999, z: -999 } });
  assert.equal(first.ok, true, canonicalJSON(first));
  assert.equal(first.status, SESSION_OPERATION_CODES.RECOVERED);
  assert.equal(first.code, SESSION_OPERATION_CODES.RECOVERED);
  assert.equal(first.reason, null);
  assert.equal(first.closed, false);
  assert.equal(first.vehicleMoved, true);
  assert.equal(first.sameTickBoundary, true);
  assert.equal(first.movementTicks, 0);
  assert.equal(first.mobilityRestored, true);
  assert.equal(first.safePoint.x, 14);
  assert.equal(first.safePoint.z, -6);
  assert.equal(first.safePoint.colliders, 0);
  assert.equal(first.worldReset, false);
  assert.equal(first.challengesReset, false);
  assert.equal(first.segmentsClosed, 0);
  assertZeroSideEffects(first.sideEffects, { vehicleMoves: 1 });
  assertFrozenDeep(first);
  assert.equal(env.placeCalls.length, 1);
  assert.equal(env.placeCalls[0].vehicleId, 'taxi-1');
  assert.equal(env.placeCalls[0].tick, 10);
  assert.equal(env.placeCalls[0].safePoint.x, 14);
  assert.equal(env.placeCalls[0].movementTicks, 0);
  assert.equal(env.actors.get('taxi-1').x, 14);
  assert.equal(env.actors.get('taxi-1').z, -6);
  assert.equal(env.actors.get('taxi-1').speedMps, 0);
  assert.equal(canonicalJSON(env.actors.get('taxi-2')), beforeOther);
  assert.equal(canonicalJSON(env.progress.current().snapshot()), beforeProgress);
  assert.equal(canonicalJSON(env.incidentRecord), beforeIncident);

  // Repeated R at the same tick is a no-op: no second placement or closure.
  const second = env.operation.recoverVehicle('taxi-1', { tick: 10 });
  assert.equal(second.ok, true);
  assert.equal(second.status, SESSION_OPERATION_CODES.IDEMPOTENT);
  assert.equal(second.code, SESSION_OPERATION_CODES.IDEMPOTENT);
  assert.equal(second.idempotent, true);
  assert.equal(second.closed, false);
  assert.equal(second.vehicleMoved, false);
  assert.equal(second.rideId, null);
  assertZeroSideEffects(second.sideEffects);
  assert.equal(env.placeCalls.length, 1);
  assertFrozenDeep(second);

  const stale = env.operation.recoverVehicle('taxi-1', { tick: 9 });
  assert.equal(stale.ok, false);
  assert.equal(stale.code, SESSION_OPERATION_CODES.STALE_TICK);
});

test('recovery with an Academy passenger closes the ride once as FAILED/RECOVERED_WITH_PASSENGER with zero net revenue; second R closes nothing', () => {
  const env = createRecoveryFixture();
  const rideId = env.ride.rideId;
  assert.equal(env.fsm.getRide(rideId).state, RIDE_STATES.TO_DROPOFF);
  assert.equal(env.ledger.totals().revenueMinorUnits, 0);
  assert.equal(env.reviews.readModel().reviewCount, 0);
  const beforeProgress = canonicalJSON(env.progress.current().snapshot());
  const beforeOther = canonicalJSON(env.actors.get('taxi-2'));
  const recoverTick = env.tick;

  const first = env.operation.recoverVehicle('taxi-1', { tick: recoverTick });
  assert.equal(first.ok, true, canonicalJSON(first));
  assert.equal(first.status, RECOVERY_WITH_PASSENGER_REASON);
  assert.equal(first.code, RECOVERY_WITH_PASSENGER_REASON);
  assert.equal(first.reason, RECOVERY_WITH_PASSENGER_REASON);
  assert.equal(first.closed, true);
  assert.equal(first.rideId, rideId);
  assert.equal(first.rideState, 'FAILED');
  assert.equal(first.rideReason, RECOVERY_WITH_PASSENGER_REASON);
  assert.equal(first.terminal, true);
  assert.equal(first.netRevenueDeltaMinorUnits, 0);
  assert.equal(first.serviceReviewApplied, true);
  assert.equal(first.serviceReviewApplications, 1);
  assert.equal(first.vehicleMoved, true);
  assert.equal(first.movementTicks, 0);
  assertZeroSideEffects(first.sideEffects, { vehicleMoves: 1, rideCloses: 1 });
  assertFrozenDeep(first);

  const terminal = env.fsm.getRide(rideId);
  assert.equal(terminal.state, RIDE_STATES.FAILED);
  assert.equal(terminal.terminal, true);
  assert.equal(terminal.terminalReason, RECOVERY_WITH_PASSENGER_REASON);
  assert.equal(terminal.releaseReason, 'FAILED');
  assert.equal(terminal.history.length, 4);
  assert.equal(env.dispatcher.claim('taxi-1'), null);
  const totals = env.ledger.totals();
  assert.equal(totals.failedRides, 1);
  assert.equal(totals.settledRides, 1);
  assert.equal(totals.revenueMinorUnits, 0);
  assert.ok(totals.grossRevenueMinorUnits > 0);
  assert.equal(totals.refundMinorUnits, totals.grossRevenueMinorUnits);
  assert.equal(env.reviews.readModel().reviewCount, 1);
  assert.equal(env.closeCalls.length, 1);
  assert.equal(env.closeCalls[0].reason, RECOVERY_WITH_PASSENGER_REASON);
  assert.equal(env.closeCalls[0].eventId, `recover-with-passenger:${rideId}`);
  assert.equal(canonicalJSON(env.progress.current().snapshot()), beforeProgress);
  assert.equal(canonicalJSON(env.actors.get('taxi-2')), beforeOther);

  // Second R at the same tick is a strict no-op: nothing closed, no review/revenue/placement rewrite.
  const second = env.operation.recoverVehicle('taxi-1', { tick: recoverTick });
  assert.equal(second.ok, true);
  assert.equal(second.status, SESSION_OPERATION_CODES.IDEMPOTENT);
  assert.equal(second.idempotent, true);
  assert.equal(second.closed, false);
  assert.equal(second.rideId, null);
  assert.equal(second.vehicleMoved, false);
  assert.equal(second.serviceReviewApplications, 0);
  assertZeroSideEffects(second.sideEffects);
  assert.equal(env.closeCalls.length, 1);
  assert.equal(env.placeCalls.length, 1);
  assert.equal(env.fsm.getRide(rideId).history.length, 4);
  assert.equal(env.reviews.readModel().reviewCount, 1);
  assert.deepEqual(env.ledger.totals(), totals);
});

test('recovery keeps a passenger-less ride active when its route remains feasible', () => {
  const env = createRecoveryFixture({ withPassenger: false });
  const rideId = env.ride.rideId;
  assert.equal(env.fsm.getRide(rideId).state, RIDE_STATES.TO_PICKUP);
  const result = env.operation.recoverVehicle('taxi-1', { tick: env.tick });
  assert.equal(result.ok, true, canonicalJSON(result));
  assert.equal(result.closed, false);
  assert.equal(result.rideId, rideId);
  assert.equal(result.ridePreserved, true);
  assert.equal(result.claimPreserved, true);
  assert.equal(result.passengerLessRidePreserved, true);
  assert.equal(result.routeFeasible, true);
  assert.equal(env.closeCalls.length, 0);
  assert.equal(env.placeCalls.length, 1);
  const ride = env.fsm.getRide(rideId);
  assert.equal(ride.state, RIDE_STATES.TO_PICKUP);
  assert.equal(ride.terminal, false);
  assert.equal(ride.history.length, 1);
  assert.ok(env.dispatcher.claim('taxi-1'));
  assertZeroSideEffects(result.sideEffects, { vehicleMoves: 1 });
});

test('recovery refuses port XP withdrawal XP_WITHDRAWN and port progress mutation PROGRESS_MUTATED and restores protected facts', () => {
  const withdrawEnv = createRecoveryFixture();
  const beforeWithdraw = canonicalJSON(withdrawEnv.progress.current().snapshot());
  withdrawEnv.protectedFacts.xpWithdrawalSimulated = true;
  const withdrawn = withdrawEnv.operation.recoverVehicle('taxi-1', { tick: withdrawEnv.tick });
  assert.equal(withdrawn.ok, false);
  assert.equal(withdrawn.status, 'REJECTED');
  assert.equal(withdrawn.code, SESSION_OPERATION_CODES.XP_WITHDRAWN);
  assert.equal(withdrawn.reason, 'XP_BALANCE_DECREASED');
  assert.equal(withdrawn.xpDelta, -1);
  assert.equal(withdrawn.factsRestored, true);
  assertZeroSideEffects(withdrawn.sideEffects);
  assert.equal(withdrawEnv.placeCalls.length, 0);
  assert.equal(withdrawEnv.closeCalls.length, 0);
  assert.equal(withdrawEnv.protectedFacts.xpOffset, 0);
  assert.equal(canonicalJSON(withdrawEnv.progress.current().snapshot()), beforeWithdraw);
  assert.equal(withdrawEnv.fsm.getRide(withdrawEnv.ride.rideId).state, RIDE_STATES.TO_DROPOFF);
  assertFrozenDeep(withdrawn);

  const mutateEnv = createRecoveryFixture();
  const beforeMutate = canonicalJSON(mutateEnv.progress.current().snapshot());
  const xpBefore = mutateEnv.progress.current().xpBalance;
  mutateEnv.setCloseOverride(() => {
    mutateEnv.protectedFacts.realCreditProgress();
    return {
      ok: true,
      closed: true,
      state: 'FAILED',
      reason: RECOVERY_WITH_PASSENGER_REASON,
      terminal: true,
      netRevenueMinorUnits: 0,
      revenueDeltaMinorUnits: 0,
      serviceReviewApplied: true,
      serviceReviewApplications: 1,
    };
  });
  const mutated = mutateEnv.operation.recoverVehicle('taxi-1', { tick: mutateEnv.tick });
  assert.equal(mutated.ok, false);
  assert.equal(mutated.code, SESSION_OPERATION_CODES.PROGRESS_MUTATED);
  assert.equal(mutated.reason, 'XP_BALANCE_INCREASED_BY_OPERATION');
  assert.equal(mutated.factsRestored, true);
  assert.equal(mutated.xpDelta, 50_000_000);
  assert.equal(mutateEnv.placeCalls.length, 0);
  assert.equal(mutateEnv.progress.current().xpBalance, xpBefore);
  assert.equal(canonicalJSON(mutateEnv.progress.current().snapshot()), beforeMutate);
  assertZeroSideEffects(mutated.sideEffects);
  assert.equal(mutateEnv.fsm.getRide(mutateEnv.ride.rideId).state, RIDE_STATES.TO_DROPOFF);
  assertFrozenDeep(mutated);
});

test('recovery in Chaos moves the vehicle without applying Academy service/review closure', () => {
  const env = createRecoveryFixture({ sessionKind: SESSION_KINDS.CHAOS });
  const result = env.operation.recoverVehicle('taxi-1', { tick: env.tick });
  assert.equal(result.ok, true, canonicalJSON(result));
  assert.equal(result.closed, false);
  assert.equal(result.delegatedToChallenge, true);
  assert.equal(env.closeCalls.length, 0);
  assert.equal(env.reviews.readModel().reviewCount, 0);
  assert.equal(env.ledger.totals().revenueMinorUnits, 0);
  assert.equal(env.placeCalls.length, 1);
});

/* -------------------------------------------------------------------------- */
/* World reset fixture: staged transaction over real domain contracts         */
/* -------------------------------------------------------------------------- */

function makeChallengeWorld(worldEpoch) {
  return {
    sessionId: SESSION_ID,
    sessionKind: 'ACADEMY',
    worldEpoch,
    sessionTransferInProgress: false,
    playerTaxiId: 'taxi-player',
    playerTaxi: { driverKind: 'TAXI', status: 'AVAILABLE', controlMode: 'MANUAL' },
    dispatchClaim: null,
    passenger: null,
    rideRequestId: null,
    pickupZone: { zoneId: 'zone-pickup', zoneType: 'SERVICE' },
    zones: [{ zoneId: 'zone-hospital', zoneType: 'HOSPITAL' }],
    capabilities: [CHALLENGE_CAPABILITIES.SERVICE_ZONES],
  };
}

function makeChallengeRoutePort() {
  return {
    probeRoute() {
      return { status: 'READY', laneCount: 12, costSeconds: 20 };
    },
  };
}

function createChallengeRouteFixture() {
  const progress = createPlayerProgress({ playerId: PLAYER_ID });
  const routePort = makeChallengeRoutePort();
  const director = createChallengeDirector({
    playerId: PLAYER_ID,
    seed: 20261217,
    routePort,
    progress,
  });
  const world = makeChallengeWorld(0);
  assert.equal(director.advance(CHALLENGE_DIRECTOR_TIMINGS.initialOfferDelayTicks).ok, true);
  const offered = director.requestOffer(world);
  assert.equal(offered.ok, true, canonicalJSON(offered));
  const accepted = director.acceptOffer({ ...world, rideRequestId: 'ride-challenge-reset' });
  assert.equal(accepted.ok, true, canonicalJSON(accepted));
  const activated = director.activateInstance();
  assert.equal(activated.ok, true, canonicalJSON(activated));
  assert.ok(director.readModel().activeInstance);
  return { director, routePort, progress, world };
}

async function createResetFixture() {
  const { repository } = await openRepository();
  const { store, base, head } = makeProfileFixture();
  const settings = createSettings({ playerId: PLAYER_ID });
  const remapped = settings.remap('TAKE_MANUAL', 'F6');
  assert.equal(remapped.changed, true);

  const progress = createPlayerProgress({ playerId: PLAYER_ID });
  const daily = createDailyMissions({ playerId: PLAYER_ID });
  assert.equal(daily.activate({ sessionId: SESSION_ID, worldEpoch: 0 }).ok, true);
  const calendar = daily.advanceCalendar(DAY, DAILY_CAPABILITIES);
  assert.equal(calendar.ok, true, `advanceCalendar failed: ${calendar.reason}`);

  const campaign = createCampaign({ progress });
  assert.equal(campaign.start({ missionId: CAMPAIGN_MISSION_IDS[0] }).ok, true);
  const campaignAdvance = (tick) => {
    const advanced = campaign.advance(tick);
    assert.equal(advanced.ok, true, `campaign.advance(${tick}) failed: ${advanced.reason}`);
  };
  campaignAdvance(10);
  assert.equal(campaign.observeTaxiSelection({
    vehicleId: 'taxi:campaign',
    driverKind: 'TAXI',
    tick: 10,
  }).ok, true);
  const ingest = (tick, type, payload, eventId) => {
    campaignAdvance(tick);
    const result = campaign.ingestEvent({
      version: 1,
      eventId,
      type,
      tick,
      sessionId: SESSION_ID,
      worldEpoch: 0,
      learningEpoch: 0,
      entities: [],
      payload,
    });
    assert.equal(result.ok, true, `campaign event ${type} refused: ${result.reason}`);
  };
  ingest(20, 'MANUAL_START', { vehicleId: 'taxi:campaign', rideId: 'ride:campaign' }, 'campaign:manual');
  ingest(30, 'PICKUP', { vehicleId: 'taxi:campaign', rideId: 'ride:campaign' }, 'campaign:pickup');
  ingest(40, 'DROPOFF', { vehicleId: 'taxi:campaign', rideId: 'ride:campaign' }, 'campaign:dropoff');
  assert.equal(campaign.getStage(CAMPAIGN_MISSION_IDS[0]).state, 'COMPLETED');
  assert.equal(campaign.start({ missionId: CAMPAIGN_MISSION_IDS[1] }).ok, true);
  assert.ok(campaign.rewardRows().length >= 1);
  assert.ok(progress.xpBalance >= 100_000_000);

  const tutorial = createTutorial();
  const kpi = createKpiStore({ tick: 0 });
  const companyFinance = createCompanyFinanceLedger({ tick: 0 });

  const RESET_TICK = 2400;
  const segments = createSegmentLedger({ maxRetained: 8 });
  const openedSegment = segments.openSegment({
    sessionId: SESSION_ID,
    worldEpoch: 0,
    playerId: PLAYER_ID,
    profileId: PROFILE_ID,
    learningEpoch: 0,
    baseVersionId: head.versionId,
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
  assert.equal(openedSegment.ok, true, `segment open failed: ${openedSegment.reason}`);

  const namespace = 'reset-test';
  const dispatcher = createFakeDispatcher();
  const fsm = createRideFsm({ dispatcher, namespace, tick: 0 });
  const tariff = createTariffProgram({ tick: 0 });
  const ledger = createSettlementLedger({ tariff, tick: 0 });
  const reviews = createReviewStore({ tick: 0 });

  // Completed, settled ride preserved through reset (prior revenue/history).
  const completedAssignment = makeAssignment({
    namespace,
    requestId: 'req-completed',
    taxiId: 'taxi-completed',
    assignmentId: 'assign:completed',
  });
  dispatcher.addClaim(completedAssignment);
  const completedBegin = fsm.begin({
    assignment: completedAssignment,
    eventId: 'begin:completed',
    tick: 0,
  });
  for (const [tick, event, id] of [
    [2, RIDE_EVENTS.ARRIVED_PICKUP, 'evt:completed:arrived-pickup'],
    [4, RIDE_EVENTS.PICKUP_COMPLETE, 'evt:completed:pickup'],
    [6, RIDE_EVENTS.ARRIVED_DROPOFF, 'evt:completed:arrived-dropoff'],
    [8, RIDE_EVENTS.DROPOFF_COMPLETE, 'evt:completed:dropoff'],
  ]) {
    const applied = fsm.applyEvent({
      rideId: completedBegin.rideId,
      event,
      eventId: id,
      tick,
    });
    assert.ok(applied.state);
  }
  const completedQuote = tariff.quote({
    rideId: completedBegin.rideId,
    requestId: 'req-completed',
    taxiId: 'taxi-completed',
    vehicleKind: TARIFF_VEHICLE_KINDS.TAXI,
    plannedDistanceM: 2500,
    referenceDurationSeconds: 120,
    tick: 0,
  });
  assert.equal(completedQuote.status, 'QUOTED');
  const completedSettlement = ledger.settle({
    rideId: completedBegin.rideId,
    state: RIDE_STATES.COMPLETED,
    reason: null,
    tick: 8,
    passengerAboard: true,
    taxiId: 'taxi-completed',
    requestId: 'req-completed',
  });
  assert.equal(completedSettlement.status, 'SETTLED');
  assert.ok(completedSettlement.netRevenueMinorUnits > 0);

  // Active ride closed with SCENARIO_RESET (never settled into revenue).
  const activeAssignment = makeAssignment({
    namespace,
    requestId: 'req-active',
    taxiId: 'taxi-active',
    assignmentId: 'assign:active',
  });
  dispatcher.addClaim(activeAssignment);
  const activeBegin = fsm.begin({
    assignment: activeAssignment,
    eventId: 'begin:active',
    tick: 10,
  });
  assert.equal(fsm.applyEvent({
    rideId: activeBegin.rideId,
    event: RIDE_EVENTS.ARRIVED_PICKUP,
    eventId: 'evt:active:arrived-pickup',
    tick: 12,
  }).state, RIDE_STATES.PICKUP);
  assert.equal(fsm.applyEvent({
    rideId: activeBegin.rideId,
    event: RIDE_EVENTS.PICKUP_COMPLETE,
    eventId: 'evt:active:pickup',
    tick: 14,
  }).state, RIDE_STATES.TO_DROPOFF);
  assert.equal(tariff.quote({
    rideId: activeBegin.rideId,
    requestId: 'req-active',
    taxiId: 'taxi-active',
    vehicleKind: TARIFF_VEHICLE_KINDS.TAXI,
    plannedDistanceM: 2500,
    referenceDurationSeconds: 120,
    tick: 10,
  }).status, 'QUOTED');
  assert.equal(fsm.activeRides().length, 1);

  const challengeFixture = createChallengeRouteFixture();
  const liveDirector = challengeFixture.director;
  const liveClock = createEconomyClock({ startTick: 0 });
  liveClock.advance(RESET_TICK);
  assert.equal(liveClock.epochIndex, 0);
  assert.equal(liveClock.epochHistory().length, 1);

  const initialDecorObjects = [
    {
      objectId: 'decor:cone-1',
      archetype: DECOR_ARCHETYPES.CONE,
      state: DECOR_STATES.INTACT,
      x: 2,
      y: 0,
      z: 4,
      yaw: 0,
      damage: 0,
    },
    {
      objectId: 'decor:crate-1',
      archetype: DECOR_ARCHETYPES.CRATE,
      state: DECOR_STATES.INTACT,
      x: 10,
      y: 0,
      z: -4,
      yaw: 0,
      damage: 0,
    },
  ];
  const liveWorld = {
    tick: RESET_TICK,
    paused: false,
    mode: 'MANUAL',
    inputReleased: false,
    input: { gas: 1, brake: 0, turn: 0, handbrake: 0 },
    hero: { x: 55, z: -22, yaw: 1.1, speed: 9 },
    initialHero: { x: -3, z: 68, yaw: 0, speed: 0 },
    vehicles: {
      'taxi-completed': { x: 30, z: 60, yaw: 0, speedMps: 0 },
      'taxi-active': { x: 25, z: 0, yaw: 0, speedMps: 4 },
    },
    initialVehicles: {
      'taxi-completed': { x: 10, z: 0, yaw: 0, speedMps: 0 },
      'taxi-active': { x: 10, z: 0, yaw: 0, speedMps: 0 },
    },
    decorObjects: [
      { ...initialDecorObjects[0], state: DECOR_STATES.MOVED, damage: 0.4, x: 3 },
      { ...initialDecorObjects[1], state: DECOR_STATES.BROKEN, damage: 2.5, z: -2 },
    ],
    initialDecorObjects: canonicalClone(initialDecorObjects),
    launchCount: 0,
    vehicleResets: 0,
    replayDiscontinuity: null,
  };
  const liveJobs = [
    {
      jobId: 'job-old-1',
      jobKey: 'job:segment-old-1',
      state: 'QUEUED',
      sessionId: SESSION_ID,
      profileId: PROFILE_ID,
      worldEpoch: 0,
      learningEpoch: 0,
    },
    {
      jobId: 'job-old-2',
      jobKey: 'job:segment-old-2',
      state: 'RUNNING',
      sessionId: SESSION_ID,
      profileId: PROFILE_ID,
      worldEpoch: 0,
      learningEpoch: 0,
    },
    {
      jobId: 'job-done',
      jobKey: 'job:segment-old-3',
      state: 'DONE',
      sessionId: SESSION_ID,
      profileId: PROFILE_ID,
      worldEpoch: 0,
      learningEpoch: 0,
    },
  ];

  const flags = {
    failPrepare: false,
    failCapture: false,
    failCommit: false,
    xpWithdrawDuringPrepare: false,
  };
  const counts = {
    capture: 0,
    commit: 0,
    closeRideCalls: [],
    closeSegmentCalls: [],
    challengeChangeCalls: 0,
    economyOpenCalls: 0,
    jobInvalidationCalls: 0,
    aborts: 0,
  };
  const observations = [];
  let initialCheckpoint = null;
  let currentEpochs = { worldEpoch: 0, learningEpoch: 0, economyEpoch: 0 };

  function profileVersionsSlot(learningEpoch) {
    return {
      version: '296-profiles-v1',
      profileId: PROFILE_ID,
      engineVersion: ENGINE,
      activeVersionId: head.versionId,
      baseVersionId: base.versionId,
      learningEpoch,
      versions: canonicalClone(store.listVersions(PROFILE_ID)),
    };
  }

  function buildLiveSlots(tick, context) {
    const decor = buildDecorSnapshot({
      sessionId: SESSION_ID,
      sessionKind: SESSION_KINDS.ACADEMY,
      worldEpoch: context.worldEpoch,
      generation: Math.max(1, context.worldEpoch + 1),
      tick,
      objects: liveWorld.decorObjects,
    });
    assert.equal(decor.ok, true, `live decor snapshot failed: ${decor.reason}`);
    const slots = {
      settings: settings.snapshot(),
      profiles: profileVersionsSlot(context.learningEpoch),
      segments: segments.snapshot(),
      telemetry: {
        version: '291-telemetry-v1',
        tick,
        openSegmentId: openedSegment.segment?.segmentId ?? null,
        samples: [],
      },
      modes: {
        version: '290-control-authority-v1',
        sessionId: SESSION_ID,
        tick,
        worldEpoch: context.worldEpoch,
        learningEpoch: context.learningEpoch,
        mode: liveWorld.mode,
      },
      fleetActors: {
        version: '310-fleet-actors-v1',
        sessionId: SESSION_ID,
        tick,
        worldEpoch: context.worldEpoch,
        actors: canonicalClone(liveWorld.vehicles),
        playerSeat: null,
        selectedVehicleId: null,
      },
      taxiService: {
        version: '321-live-taxi-service-v1',
        tick,
        worldEpoch: context.worldEpoch,
        activeRides: fsm.activeRides().map((entry) => entry.rideId),
        stats: {
          activeRides: fsm.activeRides().length,
          revenueMinorUnits: ledger.totals().revenueMinorUnits,
        },
      },
      economyClock: liveClock.snapshot(),
      economyTariff: tariff.snapshot(),
      economyLedger: ledger.snapshot(),
      economyReviews: reviews.snapshot(),
      kpi: kpi.snapshot(),
      companyFinance: companyFinance.snapshot(),
      missions: null,
      progress: progress.snapshot(),
      daily: daily.snapshot(),
      challenges: liveDirector.snapshot(),
      campaign: campaign.snapshot(),
      tutorial: tutorial.snapshot(),
      jobs: {
        version: '340-checkpoint-jobs-v1',
        jobs: canonicalClone(liveJobs),
      },
      world: {
        version: '340-checkpoint-world-v1',
        sessionId: SESSION_ID,
        sessionKind: SESSION_KINDS.ACADEMY,
        tick,
        worldEpoch: context.worldEpoch,
        hero: canonicalClone(liveWorld.hero),
        paused: liveWorld.paused,
        mode: liveWorld.mode,
        inputReleased: liveWorld.inputReleased,
      },
      decor: decor.snapshot,
    };
    for (const [key, value] of Object.entries(slots)) {
      try {
        canonicalCheckpointJSON(value);
      } catch (error) {
        throw new Error(`slot ${key} is not canonical JSON: ${error.message}`);
      }
    }
    return slots;
  }

  function sessionContext(epochs) {
    return {
      sessionId: SESSION_ID,
      sessionKind: SESSION_KINDS.ACADEMY,
      playerId: PLAYER_ID,
      profileId: PROFILE_ID,
      activeVersionId: head.versionId,
      worldEpoch: epochs.worldEpoch,
      learningEpoch: epochs.learningEpoch,
      economyEpoch: epochs.economyEpoch,
      versions: VERSIONS,
    };
  }

  let captureSlotsProvider = null;
  const adapters = CHECKPOINT_SLOT_NAMES.map((slot) => ({
    slot,
    capture: ({ tick, context }) => {
      const slots = captureSlotsProvider === null
        ? buildLiveSlots(tick, context)
        : captureSlotsProvider(tick, context);
      return slots[slot] === undefined ? null : slots[slot];
    },
  }));
  const checkpointService = createCheckpointService({
    repository,
    versions: VERSIONS,
    getContext: () => sessionContext(currentEpochs),
    domainAdapters: adapters,
  });

  // Initial durable checkpoint (generation 1) before any reset attempt.
  const initialCapture = checkpointService.captureAtTick(RESET_TICK - 1, {
    context: sessionContext(currentEpochs),
    atBoundary: true,
  });
  assert.equal(initialCapture.ok, true, `initial capture failed: ${initialCapture.code} ${initialCapture.reason} ${canonicalJSON(initialCapture)}`);
  const initialCommit = await checkpointService.commitCapture(initialCapture, { progressRows: [] });
  assert.equal(initialCommit.ok, true, `initial commit failed: ${initialCommit.code}`);
  initialCheckpoint = {
    generation: initialCommit.generation,
    checksum: initialCommit.checksum,
    checkpointId: initialCommit.checkpointId,
  };

  function liveIsPreReset() {
    return liveWorld.mode === 'MANUAL'
      && liveWorld.paused === false
      && liveWorld.hero.x === 55
      && liveWorld.decorObjects[0].state === DECOR_STATES.MOVED
      && liveWorld.decorObjects[1].state === DECOR_STATES.BROKEN
      && segments.getOpenSegment() !== null
      && fsm.activeRides().length === 1
      && liveDirector.readModel().activeInstance !== null
      && liveClock.epochIndex === 0
      && liveClock.epochHistory().length === 1
      && liveJobs[0].state === 'QUEUED'
      && liveJobs[1].state === 'RUNNING'
      && currentEpochs.worldEpoch === 0
      && currentEpochs.learningEpoch === 0
      && currentEpochs.economyEpoch === 0;
  }

  function restoreLedgerSnapshot(snapshot) {
    const fresh = createSettlementLedger({ tariff, tick: 0 });
    const restored = fresh.restore(snapshot);
    assert.equal(restored.ok, true, `ledger clone restore failed: ${restored.reason}`);
    return fresh;
  }

  function restoreSegmentSnapshot(snapshot) {
    const fresh = createSegmentLedger({ maxRetained: 8 });
    const restored = fresh.restore(snapshot);
    assert.equal(restored.ok, true, `segment clone restore failed: ${restored.reason}`);
    return fresh;
  }

  function restoreClockSnapshot(snapshot) {
    const fresh = createEconomyClock({ startTick: 0 });
    const restored = fresh.restore(snapshot);
    assert.equal(restored.restored === true || restored.ok === true, true,
      `clock clone restore failed: ${restored.reason ?? restored.code ?? 'unknown'}`);
    return fresh;
  }

  function restoreDirectorSnapshot(snapshot) {
    const fresh = createChallengeDirector({
      playerId: PLAYER_ID,
      seed: 20261217,
      routePort: challengeFixture.routePort,
      progress: createPlayerProgress({ playerId: PLAYER_ID }),
    });
    const restored = fresh.restore(snapshot);
    assert.equal(restored.ok, true, `director clone restore failed: ${restored.reason}`);
    return fresh;
  }

  function buildStagedSlots(request, context) {
    const nextEpochs = request.nextEpochs;
    const nextContext = context ?? request.context;
    const segmentsClone = restoreSegmentSnapshot(segments.snapshot());
    if (segmentsClone.getOpenSegment() !== null) {
      const closed = segmentsClone.closeSegment(SEGMENT_CLOSE_REASONS.SCENARIO_RESET, request.tick);
      assert.equal(closed.ok, true, `staged segment close failed: ${closed.reason}`);
    }
    const clockClone = restoreClockSnapshot(liveClock.snapshot());
    const openedEpoch = clockClone.openEpoch({ reason: 'EXPLICIT_RESET' });
    const directorClone = restoreDirectorSnapshot(liveDirector.snapshot());
    const cancelled = directorClone.handleWorldChange(makeChallengeWorld(nextEpochs.worldEpoch));
    assert.equal(cancelled.ok, true, `staged challenge world change failed: ${cancelled.reason}`);
    const stagedWorld = {
      version: '340-checkpoint-world-v1',
      sessionId: SESSION_ID,
      sessionKind: SESSION_KINDS.ACADEMY,
      tick: request.tick,
      worldEpoch: nextEpochs.worldEpoch,
      hero: canonicalClone(liveWorld.initialHero),
      paused: true,
      mode: 'AUTO',
      inputReleased: true,
      resetReason: WORLD_RESET_REASON,
      replayDiscontinuity: canonicalClone(request.replayDiscontinuity),
      launch: canonicalClone(WORLD_RESET_LAUNCH),
    };
    const decor = buildDecorSnapshot({
      sessionId: SESSION_ID,
      sessionKind: SESSION_KINDS.ACADEMY,
      worldEpoch: nextEpochs.worldEpoch,
      generation: nextEpochs.worldEpoch + 1,
      tick: request.tick,
      objects: liveWorld.initialDecorObjects,
    });
    assert.equal(decor.ok, true, `staged decor snapshot failed: ${decor.reason}`);
    const stagedJobs = liveJobs.map((job) => {
      if (job.state === 'QUEUED' || job.state === 'RUNNING' || job.state === 'PENDING' || job.state === 'ACTIVE') {
        return { ...job, state: 'INVALIDATED', invalidatedBy: WORLD_JOB_INVALIDATION_REASON, invalidatedAtTick: request.tick };
      }
      return canonicalClone(job);
    });
    return {
      settings: settings.snapshot(),
      profiles: profileVersionsSlot(nextEpochs.learningEpoch),
      segments: segmentsClone.snapshot(),
      telemetry: { version: '291-telemetry-v1', tick: request.tick, openSegmentId: null, samples: [] },
      modes: {
        version: '290-control-authority-v1',
        sessionId: SESSION_ID,
        tick: request.tick,
        worldEpoch: nextEpochs.worldEpoch,
        learningEpoch: nextEpochs.learningEpoch,
        mode: 'AUTO',
        paused: true,
      },
      fleetActors: {
        version: '310-fleet-actors-v1',
        sessionId: SESSION_ID,
        tick: request.tick,
        worldEpoch: nextEpochs.worldEpoch,
        actors: canonicalClone(liveWorld.initialVehicles),
        playerSeat: null,
        selectedVehicleId: null,
      },
      taxiService: {
        version: '321-live-taxi-service-v1',
        tick: request.tick,
        worldEpoch: nextEpochs.worldEpoch,
        activeRides: [],
        stats: {
          activeRides: 0,
          revenueMinorUnits: ledger.totals().revenueMinorUnits,
        },
      },
      economyClock: clockClone.snapshot(),
      economyTariff: tariff.snapshot(),
      economyLedger: ledger.snapshot(),
      economyReviews: reviews.snapshot(),
      kpi: kpi.snapshot(),
      companyFinance: companyFinance.snapshot(),
      missions: null,
      progress: progress.snapshot(),
      daily: daily.snapshot(),
      challenges: directorClone.snapshot(),
      campaign: campaign.snapshot(),
      tutorial: tutorial.snapshot(),
      jobs: { version: '340-checkpoint-jobs-v1', jobs: stagedJobs },
      world: stagedWorld,
      decor: decor.snapshot,
      _stagedEconomy: {
        previousEpochIndex: openedEpoch.previousEpoch.index,
        epochIndex: openedEpoch.epoch.index,
        reason: 'EXPLICIT_RESET',
        historyPreserved: clockClone.epochHistory().length >= 2,
        epochCount: clockClone.epochHistory().length,
      },
    };
  }

  function prepareReset(request) {
    if (flags.failPrepare) {
      return { ok: false, code: 'TEST_PREPARE_FAILURE', reason: 'TEST_PREPARE_FAILURE' };
    }
    if (flags.xpWithdrawDuringPrepare) {
      flags.xpWithdrawDuringPrepare = false;
      protectedFacts.xpOffset -= 1;
    }
    assert.equal(liveIsPreReset(), true, 'prepare must not mutate live world/domains');
    const stagedSlots = buildStagedSlots(request, request.context);
    const stagedEconomy = stagedSlots._stagedEconomy;
    delete stagedSlots._stagedEconomy;
    return {
      ok: true,
      stage: {
        captureSlots() {
          return canonicalClone(stagedSlots);
        },
        abort() {
          counts.aborts += 1;
        },
        activate(activationRequest) {
          const tick = activationRequest.tick;
          const nextEpochs = activationRequest.nextEpochs;
          const closedSegmentIds = [];
          const openSegment = segments.getOpenSegment();
          if (openSegment !== null) {
            counts.closeSegmentCalls.push(openSegment.segmentId);
            const closed = segments.closeSegment('SCENARIO_RESET', tick);
            assert.equal(closed.ok, true, `segment close failed: ${closed.reason}`);
            closedSegmentIds.push(closed.segment.segmentId);
          }
          const closedRideIds = [];
          const revenueBefore = ledger.totals().revenueMinorUnits;
          for (const ride of fsm.activeRides()) {
            counts.closeRideCalls.push(ride.rideId);
            const close = fsm.closeRide(ride.rideId, {
              event: RIDE_EVENTS.FAILED,
              reason: RIDE_FAILURE_REASONS.SCENARIO_RESET,
              tick,
              eventId: `reset:${ride.rideId}`,
            });
            assert.equal(close.state, RIDE_STATES.FAILED);
            closedRideIds.push(ride.rideId);
            const settlement = ledger.settle({
              rideId: ride.rideId,
              state: RIDE_STATES.FAILED,
              reason: RIDE_FAILURE_REASONS.SCENARIO_RESET,
              tick,
              passengerAboard: true,
              taxiId: ride.taxiId,
            });
            assert.equal(settlement.status, 'SKIPPED');
            assert.equal(settlement.reason, 'SCENARIO_RESET');
            const review = reviews.recordReview({
              rideId: ride.rideId,
              customerId: 'customer-reset',
              tick,
              state: RIDE_STATES.FAILED,
              reason: RIDE_FAILURE_REASONS.SCENARIO_RESET,
              passengerAboard: true,
            });
            assert.equal(review.status, 'SKIPPED');
            assert.equal(review.reason, 'SCENARIO_RESET');
          }
          const revenueAfter = ledger.totals().revenueMinorUnits;
          assert.equal(revenueAfter, revenueBefore);
          counts.challengeChangeCalls += 1;
          const challengeChange = liveDirector.handleWorldChange(
            makeChallengeWorld(nextEpochs.worldEpoch),
          );
          assert.equal(challengeChange.ok, true, canonicalJSON(challengeChange));
          const closedChallengeIds = [];
          if (challengeChange.instanceCancelled) {
            assert.equal(challengeChange.instanceCancelled.terminalReason, 'SCENARIO_RESET');
            closedChallengeIds.push(challengeChange.instanceCancelled.instanceId);
          }
          counts.economyOpenCalls += 1;
          const opened = liveClock.openEpoch({ reason: 'EXPLICIT_RESET' });
          assert.equal(opened.previousEpoch.index, stagedEconomy.previousEpochIndex);
          assert.equal(opened.epoch.index, stagedEconomy.epochIndex);
          assert.equal(liveClock.epochHistory().length, 2);
          counts.jobInvalidationCalls += 1;
          const invalidatedJobIds = [];
          for (const job of liveJobs) {
            if (job.state === 'QUEUED' || job.state === 'RUNNING'
              || job.state === 'PENDING' || job.state === 'ACTIVE') {
              job.state = 'INVALIDATED';
              job.invalidatedBy = WORLD_JOB_INVALIDATION_REASON;
              job.invalidatedAtTick = tick;
              invalidatedJobIds.push(job.jobId);
            }
          }
          liveWorld.hero = canonicalClone(liveWorld.initialHero);
          liveWorld.vehicles = canonicalClone(liveWorld.initialVehicles);
          liveWorld.decorObjects = canonicalClone(liveWorld.initialDecorObjects);
          liveWorld.paused = true;
          liveWorld.mode = 'AUTO';
          liveWorld.inputReleased = true;
          liveWorld.input = { gas: 0, brake: 0, turn: 0, handbrake: 0 };
          liveWorld.launchCount += 1;
          liveWorld.vehicleResets += 1;
          liveWorld.replayDiscontinuity = canonicalClone(activationRequest.replayDiscontinuity);
          liveWorld.tick = tick;
          currentEpochs = { ...nextEpochs };
          return {
            ok: true,
            closed: {
              segments: { count: closedSegmentIds.length, ids: closedSegmentIds, reason: 'SCENARIO_RESET' },
              rides: {
                count: closedRideIds.length,
                ids: closedRideIds,
                reason: 'SCENARIO_RESET',
                revenueDeltaMinorUnits: revenueAfter - revenueBefore,
              },
              challenges: {
                count: closedChallengeIds.length,
                ids: closedChallengeIds,
                reason: 'SCENARIO_RESET',
              },
            },
            jobs: {
              reason: WORLD_JOB_INVALIDATION_REASON,
              cancelled: invalidatedJobIds.length,
              invalidatedJobIds,
            },
            economy: {
              previousEpochIndex: opened.previousEpoch.index,
              epochIndex: opened.epoch.index,
              reason: 'EXPLICIT_RESET',
              historyPreserved: liveClock.epochHistory().length >= 2,
              epochCount: liveClock.epochHistory().length,
            },
            launch: canonicalClone(activationRequest.launch),
            replayDiscontinuity: { marked: true },
            revenueDeltaMinorUnits: 0,
            inventedRevenueMinorUnits: 0,
            missionCompletions: 0,
            rewardGrants: 0,
            xpWrites: 0,
            profileWrites: 0,
            rewardWrites: 0,
            vehicleResets: 1,
          };
        },
      },
    };
  }

  const resetPort = { prepare: prepareReset };
  const checkpointPort = {
    async capture({ tick, context, stage }) {
      counts.capture += 1;
      if (flags.failCapture) {
        return { ok: false, code: 'TEST_CAPTURE_FAILURE', reason: 'TEST_CAPTURE_FAILURE' };
      }
      observations.push({ phase: 'capture', liveUnchanged: liveIsPreReset() });
      captureSlotsProvider = (tickArg, contextArg) => {
        assert.equal(tickArg, tick);
        assert.equal(contextArg.worldEpoch, context.worldEpoch);
        return stage.captureSlots(tickArg, contextArg);
      };
      try {
        return checkpointService.captureAtTick(tick, { context, atBoundary: true });
      } finally {
        captureSlotsProvider = null;
      }
    },
    async commit({ capture, crashAt }) {
      counts.commit += 1;
      if (flags.failCommit) {
        return { ok: false, code: 'TEST_COMMIT_FAILURE', reason: 'TEST_COMMIT_FAILURE', committed: false, durable: false };
      }
      observations.push({ phase: 'commit', liveUnchanged: liveIsPreReset() });
      return checkpointService.commitCapture(capture, {
        progressRows: [],
        crashAt: crashAt ?? null,
      });
    },
  };

  const protectedFacts = {
    xpOffset: 0,
    snapshot() {
      return {
        xpBalance: progress.xpBalance + this.xpOffset,
        progress: progress.snapshot(),
        daily: daily.snapshot(),
        campaign: campaign.snapshot(),
        rewards: campaign.rewardRows(),
        profile: {
          profileId: PROFILE_ID,
          activeVersionId: head.versionId,
          versions: canonicalClone(store.listVersions(PROFILE_ID)),
        },
        preferences: settings.snapshot(),
      };
    },
    restore() {
      this.xpOffset = 0;
      return { ok: true };
    },
  };

  const operation = createWorldResetOperation({
    sessionId: SESSION_ID,
    sessionKind: SESSION_KINDS.ACADEMY,
    playerId: PLAYER_ID,
    profileId: PROFILE_ID,
    activeVersionId: head.versionId,
    initialEpochs: { worldEpoch: 0, learningEpoch: 0, economyEpoch: 0 },
    resetPort,
    checkpointPort,
    protectedFacts,
    versions: VERSIONS,
  });

  async function loadLatestCheckpoint(tick = RESET_TICK) {
    return checkpointService.loadLatest({
      sessionId: SESSION_ID,
      sessionKind: SESSION_KINDS.ACADEMY,
      playerId: PLAYER_ID,
      expectedProfileId: PROFILE_ID,
      currentTick: tick,
      expectedVersions: VERSIONS,
    });
  }

  return {
    operation,
    resetPort,
    checkpointPort,
    checkpointService,
    repository,
    RESET_TICK,
    store,
    base,
    head,
    settings,
    progress,
    daily,
    campaign,
    tutorial,
    kpi,
    companyFinance,
    segments,
    fsm,
    dispatcher,
    tariff,
    ledger,
    reviews,
    liveDirector,
    liveClock,
    liveWorld,
    liveJobs,
    flags,
    counts,
    observations,
    initialCheckpoint,
    openedSegmentId: openedSegment.segment?.segmentId ?? null,
    completedRideId: completedBegin.rideId,
    activeRideId: activeBegin.rideId,
    loadLatestCheckpoint,
    getEpochs: () => operation.getEpochs(),
    getCurrentEpochs: () => ({ ...currentEpochs }),
    getProtectedFacts: () => protectedFacts,
    getInitialCheckpoint: () => initialCheckpoint,
  };
}

test('fresh-city reset prepares first, commits a durable SCENARIO_RESET checkpoint before world commit, closes activities once, invalidates WORLD_RESET jobs, bumps epochs, launches paused/AUTO and preserves profile/XP/daily/rewards/missions', async () => {
  const fx = await createResetFixture();
  const tick = fx.RESET_TICK;
  const beforeSnapshots = {
    progress: canonicalJSON(fx.progress.snapshot()),
    daily: canonicalJSON(fx.daily.snapshot()),
    campaign: canonicalJSON(fx.campaign.snapshot()),
    rewards: canonicalJSON(fx.campaign.rewardRows()),
    versions: canonicalJSON(fx.store.listVersions(PROFILE_ID)),
    settings: canonicalJSON(fx.settings.snapshot()),
    storeStats: canonicalJSON(fx.store.stats()),
  };
  const revenueBefore = fx.ledger.totals().revenueMinorUnits;
  assert.ok(revenueBefore > 0);
  const checkpointBefore = await fx.loadLatestCheckpoint();
  assert.equal(checkpointBefore.ok, true);
  assert.equal(checkpointBefore.generation, fx.initialCheckpoint.generation);
  assert.equal(checkpointBefore.checksum, fx.initialCheckpoint.checksum);

  const result = await fx.operation.resetWorld({ tick });
  assert.equal(result.ok, true, canonicalJSON(result));
  assert.equal(result.status, SESSION_OPERATION_CODES.RESET);
  assert.equal(result.code, null);
  assert.equal(result.reason, WORLD_RESET_REASON);
  assert.equal(result.idempotent, false);
  assert.equal(result.worldReset, true);
  assert.equal(result.freshCity, true);
  assert.deepEqual(result.epochs, { worldEpoch: 1, learningEpoch: 1, economyEpoch: 1 });
  assert.deepEqual(result.previousEpochs, { worldEpoch: 0, learningEpoch: 0, economyEpoch: 0 });
  assert.deepEqual(result.epochIncrements, { world: 1, learning: 1, economy: 1 });
  assert.equal(result.checkpointCommittedBeforeWorldCommit, true);
  assert.equal(result.checkpoint.durable, true);
  assert.equal(result.checkpoint.committed, true);
  assert.equal(result.checkpoint.reason, WORLD_RESET_REASON);
  assert.equal(result.checkpoint.writtenBeforeWorldCommit, true);
  assert.ok(result.checkpoint.generation > fx.initialCheckpoint.generation);
  assert.equal(result.checkpoint.worldEpoch, 1);
  assert.equal(result.checkpoint.learningEpoch, 1);
  assert.equal(result.checkpoint.economyEpoch, 1);
  assertFrozenDeep(result);

  // Checkpoint capture and commit both happened while the live world was still pre-reset.
  assert.equal(fx.observations.length, 2);
  assert.deepEqual(fx.observations.map((entry) => entry.phase), ['capture', 'commit']);
  for (const entry of fx.observations) {
    assert.equal(entry.liveUnchanged, true, `${entry.phase} observed mutated live world before commit`);
  }

  // Durable checkpoint row contains the staged reset world (new epochs, reset marker, paused/AUTO).
  const loaded = await fx.loadLatestCheckpoint();
  assert.equal(loaded.ok, true);
  assert.equal(loaded.generation, result.checkpoint.generation);
  assert.equal(loaded.checksum, result.checkpoint.checksum);
  assert.equal(loaded.record.worldEpoch, 1);
  assert.equal(loaded.record.learningEpoch, 1);
  assert.equal(loaded.record.economyEpoch, 1);
  assert.equal(loaded.record.snapshot.slots.world.resetReason, WORLD_RESET_REASON);
  assert.equal(loaded.record.snapshot.slots.world.replayDiscontinuity.marked, true);
  assert.equal(loaded.record.snapshot.slots.world.paused, true);
  assert.equal(loaded.record.snapshot.slots.world.mode, 'AUTO');
  assert.equal(loaded.record.snapshot.slots.world.hero.x, -3);
  assert.equal(loaded.record.snapshot.slots.economyClock.epoch.reason, 'EXPLICIT_RESET');
  assert.equal(loaded.record.snapshot.slots.segments.openSegmentId, null);
  assert.equal(loaded.record.snapshot.slots.taxiService.activeRides.length, 0);

  // Active activities close exactly once with SCENARIO_RESET; world rebuilds and launches paused/AUTO.
  assert.deepEqual(result.closed.segments.reason, 'SCENARIO_RESET');
  assert.equal(result.closed.segments.count, 1);
  assert.equal(result.closed.segments.ids.length, 1);
  assert.equal(result.closed.rides.reason, 'SCENARIO_RESET');
  assert.equal(result.closed.rides.count, 1);
  assert.equal(result.closed.rides.ids[0], fx.activeRideId);
  assert.equal(result.closed.rides.revenueDeltaMinorUnits, 0);
  assert.equal(result.closed.rides.inventedRevenueMinorUnits, 0);
  assert.equal(result.closed.challenges.reason, 'SCENARIO_RESET');
  assert.equal(result.closed.challenges.count, 1);
  assert.equal(fx.counts.closeSegmentCalls.length, 1);
  assert.equal(fx.counts.closeRideCalls.length, 1);
  assert.equal(fx.counts.challengeChangeCalls, 1);
  assert.equal(fx.ledger.totals().revenueMinorUnits, revenueBefore);
  assert.equal(fx.reviews.readModel().reviewCount, 0);
  assert.equal(fx.fsm.activeRides().length, 0);
  const activeRide = fx.fsm.terminalRides().find((ride) => ride.taxiId === 'taxi-active');
  if (activeRide) {
    assert.equal(activeRide.state, 'FAILED');
    assert.equal(activeRide.terminalReason, 'SCENARIO_RESET');
  }
  assert.equal(fx.segments.getOpenSegment(), null);
  assert.equal(fx.segments.listSegments().find((segment) => segment.segmentId === fx.openedSegmentId)
    .closeReason, 'SCENARIO_RESET');
  assert.equal(fx.liveDirector.readModel().activeInstance, null);
  assert.equal(fx.liveDirector.readModel().lastResult.terminalReason, 'SCENARIO_RESET');
  assert.equal(fx.liveDirector.readModel().lastResult.state, 'CANCELLED');
  assert.equal(fx.liveDirector.readModel().lastResult.rewardGranted, false);

  // Old-world jobs invalidated with WORLD_RESET; old jobs refuse late results.
  assert.equal(result.jobs.reason, WORLD_JOB_INVALIDATION_REASON);
  assert.equal(result.jobs.cancelled, 2);
  assert.deepEqual(result.jobs.invalidatedJobIds, ['job-old-1', 'job-old-2']);
  assert.equal(fx.liveJobs[0].state, 'INVALIDATED');
  assert.equal(fx.liveJobs[0].invalidatedBy, 'WORLD_RESET');
  assert.equal(fx.liveJobs[1].state, 'INVALIDATED');
  assert.equal(fx.liveJobs[2].state, 'DONE');
  const oldJob = { jobId: 'job-old-1', sessionId: SESSION_ID, sessionKind: 'ACADEMY', worldEpoch: 0, learningEpoch: 0 };
  const late = fx.operation.validateJobResult(oldJob);
  assert.equal(late.ok, false);
  assert.equal(late.code, 'LATE_RESULT');
  assert.equal(late.reason, 'STALE_EPOCH');
  const invalidatedCurrentEpochJob = {
    jobId: 'job-old-1', sessionId: SESSION_ID, sessionKind: 'ACADEMY', worldEpoch: 1, learningEpoch: 1,
  };
  const invalidated = fx.operation.validateJobResult(invalidatedCurrentEpochJob);
  assert.equal(invalidated.ok, false);
  assert.equal(invalidated.code, 'LATE_RESULT');
  assert.equal(invalidated.reason, 'INVALIDATED_JOB');

  // Economy series rotates with history preserved (new explicit-reset series, old series intact).
  assert.equal(fx.liveClock.epochHistory().length, 2);
  assert.equal(fx.liveClock.epochHistory()[0].index, 0);
  assert.equal(fx.liveClock.epochHistory()[0].resets, 0);
  assert.equal(fx.liveClock.epochHistory()[1].index, 1);
  assert.equal(fx.liveClock.epochHistory()[1].resets, 1);
  assert.equal(fx.liveClock.epochHistory()[1].reason, 'EXPLICIT_RESET');
  assert.equal(result.economySeries.reason, 'EXPLICIT_RESET');
  assert.equal(result.economySeries.previousEpochIndex, 0);
  assert.equal(result.economySeries.epochIndex, 1);
  assert.equal(result.economySeries.historyPreserved, true);
  assert.equal(result.economySeries.priorSeriesPreserved, true);

  // Replay discontinuity marked; paused/AUTO launch with cleared input.
  assert.equal(result.replayDiscontinuity.marked, true);
  assert.equal(result.replayDiscontinuity.reason, 'SCENARIO_RESET');
  assert.equal(result.replayDiscontinuity.previousWorldEpoch, 0);
  assert.equal(result.replayDiscontinuity.worldEpoch, 1);
  assert.deepEqual(result.launch, WORLD_RESET_LAUNCH);
  assert.equal(fx.liveWorld.paused, true);
  assert.equal(fx.liveWorld.mode, 'AUTO');
  assert.equal(fx.liveWorld.inputReleased, true);
  assert.deepEqual(fx.liveWorld.input, { gas: 0, brake: 0, turn: 0, handbrake: 0 });
  assert.deepEqual(fx.liveWorld.hero, { x: -3, z: 68, yaw: 0, speed: 0 });
  assert.equal(fx.liveWorld.decorObjects.every((object) => object.state === 'INTACT'), true);
  assert.equal(fx.liveWorld.launchCount, 1);
  assert.equal(fx.liveWorld.replayDiscontinuity.worldEpoch, 1);
  assert.equal(result.sideEffects.worldResets, 1);
  assert.equal(result.sideEffects.vehicleResets, 1);
  assert.equal(result.sideEffects.segmentCloses, 1);
  assert.equal(result.sideEffects.rideCloses, 1);
  assert.equal(result.sideEffects.challengeCloses, 1);
  assert.equal(result.sideEffects.jobInvalidations, 2);
  assert.equal(result.sideEffects.economyEpochOpens, 1);
  assert.equal(result.sideEffects.checkpointWrites, 1);
  assert.equal(result.sideEffects.profileWrites, 0);
  assert.equal(result.sideEffects.xpWrites, 0);
  assert.equal(result.sideEffects.rewardWrites, 0);
  assert.equal(result.sideEffects.rewardGrants, 0);
  assert.equal(result.sideEffects.missionWrites, 0);
  assert.equal(result.sideEffects.missionCompletions, 0);
  assert.equal(result.sideEffects.activationWrites, 0);
  assert.equal(result.sideEffects.dailyWrites, 0);
  assert.equal(result.inventedRevenueMinorUnits, 0);
  assert.equal(result.missionCompletions, 0);
  assert.equal(result.rewardGrants, 0);

  // Profile with evidence, preferences, XP/level, daily set, rewards and mission progress stay byte-identical.
  assert.equal(canonicalJSON(fx.progress.snapshot()), beforeSnapshots.progress);
  assert.equal(canonicalJSON(fx.daily.snapshot()), beforeSnapshots.daily);
  assert.equal(canonicalJSON(fx.campaign.snapshot()), beforeSnapshots.campaign);
  assert.equal(canonicalJSON(fx.campaign.rewardRows()), beforeSnapshots.rewards);
  assert.equal(canonicalJSON(fx.store.listVersions(PROFILE_ID)), beforeSnapshots.versions);
  assert.equal(canonicalJSON(fx.store.stats()), beforeSnapshots.storeStats);
  assert.equal(canonicalJSON(fx.settings.snapshot()), beforeSnapshots.settings);
  assert.equal(result.preserved.activeProfile, true);
  assert.equal(result.preserved.profileEvidence, true);
  assert.equal(result.preserved.preferences, true);
  assert.equal(result.preserved.xp, true);
  assert.equal(result.preserved.level, true);
  assert.equal(result.preserved.dailySet, true);
  assert.equal(result.preserved.rewards, true);
  assert.equal(result.preserved.missionProgress, true);
  assert.equal(result.profileWrites, 0);
  assert.equal(result.xpWrites, 0);
  assert.equal(result.rewardWrites, 0);
  assert.equal(result.missionWrites, 0);

  // Repeated reset at the same tick is idempotent: no new checkpoint, epoch bump or closure.
  const checkpointAfter = await fx.loadLatestCheckpoint();
  const beforeRepeat = {
    capture: fx.counts.capture,
    commit: fx.counts.commit,
    aborts: fx.counts.aborts,
    segments: fx.counts.closeSegmentCalls.length,
    rides: fx.counts.closeRideCalls.length,
    challenge: fx.counts.challengeChangeCalls,
    economy: fx.counts.economyOpenCalls,
    jobs: fx.counts.jobInvalidationCalls,
    clockEpochs: fx.liveClock.epochHistory().length,
  };
  const repeated = await fx.operation.resetWorld({ tick });
  assert.equal(repeated.ok, true);
  assert.equal(repeated.status, SESSION_OPERATION_CODES.IDEMPOTENT);
  assert.equal(repeated.code, SESSION_OPERATION_CODES.IDEMPOTENT);
  assert.equal(repeated.idempotent, true);
  assert.equal(repeated.duplicate, true);
  assert.equal(repeated.worldReset, false);
  assert.deepEqual(repeated.epochs, { worldEpoch: 1, learningEpoch: 1, economyEpoch: 1 });
  assert.equal(repeated.checkpoint.generation, result.checkpoint.generation);
  assert.equal(repeated.checkpoint.checksum, result.checkpoint.checksum);
  assert.equal(repeated.closed.segments.count, 0);
  assert.equal(repeated.closed.rides.count, 0);
  assert.equal(repeated.closed.challenges.count, 0);
  assert.deepEqual(repeated.jobs.invalidatedJobIds, []);
  assertZeroSideEffects(repeated.sideEffects);
  assert.equal(fx.counts.capture, beforeRepeat.capture);
  assert.equal(fx.counts.commit, beforeRepeat.commit);
  assert.equal(fx.counts.aborts, beforeRepeat.aborts);
  assert.equal(fx.counts.closeSegmentCalls.length, beforeRepeat.segments);
  assert.equal(fx.counts.closeRideCalls.length, beforeRepeat.rides);
  assert.equal(fx.counts.challengeChangeCalls, beforeRepeat.challenge);
  assert.equal(fx.counts.economyOpenCalls, beforeRepeat.economy);
  assert.equal(fx.counts.jobInvalidationCalls, beforeRepeat.jobs);
  assert.equal(fx.liveClock.epochHistory().length, beforeRepeat.clockEpochs);
  const loadedAfterRepeat = await fx.loadLatestCheckpoint();
  assert.equal(loadedAfterRepeat.generation, checkpointAfter.generation);
  assert.equal(loadedAfterRepeat.checksum, checkpointAfter.checksum);
  assert.deepEqual(fx.operation.readModel().epochs, { worldEpoch: 1, learningEpoch: 1, economyEpoch: 1 });
});

test('failed reset preparation or commit keeps the previous checkpoint, world, epochs and jobs unchanged; retry and idempotent reset work', async () => {
  const prepareFx = await createResetFixture();
  const tick = prepareFx.RESET_TICK;
  const checkpointBefore = await prepareFx.loadLatestCheckpoint();
  const beforePrepare = {
    clockEpochs: prepareFx.liveClock.epochHistory().length,
    jobsStates: prepareFx.liveJobs.map((job) => job.state),
    segmentOpen: prepareFx.segments.getOpenSegment() !== null,
    activeRides: prepareFx.fsm.activeRides().length,
    challengeActive: prepareFx.liveDirector.readModel().activeInstance !== null,
    world: canonicalJSON(prepareFx.liveWorld),
  };
  prepareFx.flags.failPrepare = true;
  const prepareFailed = await prepareFx.operation.resetWorld({ tick });
  assert.equal(prepareFailed.ok, false);
  assert.equal(prepareFailed.status, 'REJECTED');
  assert.equal(prepareFailed.code, SESSION_OPERATION_CODES.PREPARE_FAILED);
  assert.equal(prepareFailed.checkpointCommitted, false);
  assert.equal(prepareFailed.committed, false);
  assert.equal(prepareFailed.previousCheckpointPreserved, true);
  assert.deepEqual(prepareFailed.epochs, { worldEpoch: 0, learningEpoch: 0, economyEpoch: 0 });
  assertZeroSideEffects(prepareFailed.sideEffects);
  assertFrozenDeep(prepareFailed);
  assert.equal(prepareFx.counts.capture, 0);
  assert.equal(prepareFx.counts.commit, 0);
  const checkpointAfterPrepareFailure = await prepareFx.loadLatestCheckpoint();
  assert.equal(checkpointAfterPrepareFailure.generation, checkpointBefore.generation);
  assert.equal(checkpointAfterPrepareFailure.checksum, checkpointBefore.checksum);
  assert.equal(prepareFx.liveClock.epochHistory().length, beforePrepare.clockEpochs);
  assert.deepEqual(prepareFx.liveJobs.map((job) => job.state), beforePrepare.jobsStates);
  assert.equal((prepareFx.segments.getOpenSegment() !== null), beforePrepare.segmentOpen);
  assert.equal(prepareFx.fsm.activeRides().length, beforePrepare.activeRides);
  assert.equal(prepareFx.liveDirector.readModel().activeInstance !== null, beforePrepare.challengeActive);
  assert.equal(canonicalJSON(prepareFx.liveWorld), beforePrepare.world);
  assert.deepEqual(prepareFx.operation.readModel().epochs, { worldEpoch: 0, learningEpoch: 0, economyEpoch: 0 });

  prepareFx.flags.failPrepare = false;
  const retriedPrepare = await prepareFx.operation.resetWorld({ tick });
  assert.equal(retriedPrepare.ok, true, canonicalJSON(retriedPrepare));
  assert.equal(retriedPrepare.status, SESSION_OPERATION_CODES.RESET);
  assert.equal(retriedPrepare.closed.rides.count, 1);
  assert.equal(prepareFx.fsm.activeRides().length, 0);
  assert.equal(prepareFx.liveJobs[0].state, 'INVALIDATED');

  const commitFx = await createResetFixture();
  const commitCheckpointBefore = await commitFx.loadLatestCheckpoint();
  const beforeCommit = {
    clockEpochs: commitFx.liveClock.epochHistory().length,
    jobsStates: commitFx.liveJobs.map((job) => job.state),
    segmentOpen: commitFx.segments.getOpenSegment() !== null,
    activeRides: commitFx.fsm.activeRides().length,
    challengeActive: commitFx.liveDirector.readModel().activeInstance !== null,
    world: canonicalJSON(commitFx.liveWorld),
    progress: canonicalJSON(commitFx.progress.snapshot()),
  };
  const commitFailed = await commitFx.operation.resetWorld({ tick, crashAt: 'beforeCommit' });
  assert.equal(commitFailed.ok, false);
  assert.equal(commitFailed.status, 'REJECTED');
  assert.equal(commitFailed.code, SESSION_OPERATION_CODES.SAVE_FAILED);
  assert.equal(commitFailed.checkpointCommitted, false);
  assert.equal(commitFailed.committed, false);
  assert.equal(commitFailed.durable, false);
  assert.equal(commitFailed.previousCheckpointPreserved, true);
  assert.deepEqual(commitFailed.epochs, { worldEpoch: 0, learningEpoch: 0, economyEpoch: 0 });
  assertZeroSideEffects(commitFailed.sideEffects);
  assert.equal(commitFx.counts.capture, 1);
  assert.equal(commitFx.counts.commit, 1);
  assert.equal(commitFx.counts.aborts, 1);
  assert.equal(commitFx.counts.closeSegmentCalls.length, 0);
  assert.equal(commitFx.counts.closeRideCalls.length, 0);
  assert.equal(commitFx.counts.challengeChangeCalls, 0);
  assert.equal(commitFx.counts.economyOpenCalls, 0);
  assert.equal(commitFx.counts.jobInvalidationCalls, 0);
  const checkpointAfterCommitFailure = await commitFx.loadLatestCheckpoint();
  assert.equal(checkpointAfterCommitFailure.generation, commitCheckpointBefore.generation);
  assert.equal(checkpointAfterCommitFailure.checksum, commitCheckpointBefore.checksum);
  assert.equal(commitFx.liveClock.epochHistory().length, beforeCommit.clockEpochs);
  assert.deepEqual(commitFx.liveJobs.map((job) => job.state), beforeCommit.jobsStates);
  assert.equal((commitFx.segments.getOpenSegment() !== null), beforeCommit.segmentOpen);
  assert.equal(commitFx.fsm.activeRides().length, beforeCommit.activeRides);
  assert.equal(commitFx.liveDirector.readModel().activeInstance !== null, beforeCommit.challengeActive);
  assert.equal(canonicalJSON(commitFx.liveWorld), beforeCommit.world);
  assert.equal(canonicalJSON(commitFx.progress.snapshot()), beforeCommit.progress);
  assert.deepEqual(commitFx.operation.readModel().epochs, { worldEpoch: 0, learningEpoch: 0, economyEpoch: 0 });

  // Retry after a failed commit succeeds at the same tick; second call is idempotent.
  const retried = await commitFx.operation.resetWorld({ tick });
  assert.equal(retried.ok, true, canonicalJSON(retried));
  assert.equal(retried.status, SESSION_OPERATION_CODES.RESET);
  assert.equal(retried.closed.segments.count, 1);
  assert.equal(retried.closed.rides.count, 1);
  assert.equal(retried.closed.challenges.count, 1);
  assert.deepEqual(retried.epochs, { worldEpoch: 1, learningEpoch: 1, economyEpoch: 1 });
  const loadedRetry = await commitFx.loadLatestCheckpoint();
  assert.equal(loadedRetry.ok, true);
  assert.equal(loadedRetry.generation, retried.checkpoint.generation);
  assert.equal(loadedRetry.checksum, retried.checkpoint.checksum);
  const again = await commitFx.operation.resetWorld({ tick });
  assert.equal(again.ok, true);
  assert.equal(again.status, SESSION_OPERATION_CODES.IDEMPOTENT);
  assert.equal(again.checkpoint.generation, retried.checkpoint.generation);
  assert.equal(again.closed.rides.count, 0);
  assert.equal(commitFx.counts.commit, 2);
});

test('reset refuses protected fact withdrawal/mutation and never touches profile/XP/rewards/missions in its side-effect counters', async () => {
  const fx = await createResetFixture();
  const protectedFacts = fx.getProtectedFacts();
  const beforeProgress = canonicalJSON(fx.progress.snapshot());
  fx.flags.xpWithdrawDuringPrepare = true;
  const refusedPrepare = await fx.operation.resetWorld({ tick: fx.RESET_TICK });
  assert.equal(refusedPrepare.ok, false);
  assert.equal(refusedPrepare.code, SESSION_OPERATION_CODES.XP_WITHDRAWN);
  assert.equal(refusedPrepare.factsRestored, true);
  assert.equal(refusedPrepare.stageAborted, true);
  assert.equal(protectedFacts.xpOffset, 0);
  assert.equal(canonicalJSON(fx.progress.snapshot()), beforeProgress);
  assert.equal(fx.counts.capture, 0);
  assert.equal(fx.counts.commit, 0);
  assert.equal(fx.counts.aborts, 1);
  assert.equal(fx.segments.getOpenSegment() !== null, true);
  assert.equal(fx.fsm.activeRides().length, 1);
  assert.equal(fx.liveJobs[0].state, 'QUEUED');

  // A clean retry still succeeds after the refused attempt.
  const clean = await fx.operation.resetWorld({ tick: fx.RESET_TICK });
  assert.equal(clean.ok, true, canonicalJSON(clean));
  assert.equal(clean.status, SESSION_OPERATION_CODES.RESET);
  assert.equal(clean.sideEffects.profileWrites, 0);
  assert.equal(clean.sideEffects.xpWrites, 0);
  assert.equal(clean.sideEffects.rewardWrites, 0);
  assert.equal(clean.sideEffects.rewardGrants, 0);
  assert.equal(clean.sideEffects.missionWrites, 0);
  assert.equal(clean.sideEffects.missionCompletions, 0);
  assert.equal(clean.sideEffects.activationWrites, 0);
  assert.equal(clean.sideEffects.dailyWrites, 0);
  assert.equal(clean.sideEffects.progressWrites, 0);
  assert.equal(clean.sideEffects.otherVehicleMoves, 0);
});

/* -------------------------------------------------------------------------- */
/* Style restore tests                                                        */
/* -------------------------------------------------------------------------- */

test('style restore activates a chosen profile version only through the learningEpoch barrier: PENDING/TICK_NOT_REACHED, COMMITTED, ALREADY_ACTIVE, old-job invalidation, world/progress untouched', () => {
  const fx = createStyleFixture();
  const operation = createStyleOperation(fx);
  const untouchedBefore = canonicalJSON(fx.untouchedSnapshot());
  const versionsBefore = canonicalJSON(fx.store.listVersions(PROFILE_ID));
  const activationPublishedBefore = fx.activationStats().published;
  const initialPhysical = canonicalJSON(fx.physicalState);

  const pending = operation.restoreStyle({ tick: 10, versionId: 'v1' });
  assert.equal(pending.ok, true, canonicalJSON(pending));
  assert.equal(pending.status, SESSION_OPERATION_CODES.PENDING);
  assert.equal(pending.code, SESSION_OPERATION_CODES.TICK_NOT_REACHED);
  assert.equal(pending.reason, SESSION_OPERATION_CODES.TICK_NOT_REACHED);
  assert.equal(pending.pending, true);
  assert.equal(pending.duplicate, false);
  assert.equal(pending.committed, false);
  assert.equal(pending.activated, false);
  assert.equal(pending.noWrites, true);
  assert.equal(pending.writesNothing, true);
  assert.equal(pending.resolveAtTick, 11);
  assert.equal(pending.versionId, 'v1');
  assert.equal(pending.previousLearningEpoch, 0);
  assert.equal(pending.learningEpoch, 0);
  assert.equal(pending.progressionCalls, 0);
  assertZeroSideEffects(pending.sideEffects);
  assertFrozenDeep(pending);

  // Pending barrier state exists, but no segment/activation/store/world write happened yet.
  assert.equal(fx.barrier.getState().pending, true);
  assert.equal(fx.barrier.getState().activeVersionId, 'v2');
  assert.equal(fx.barrier.getState().learningEpoch, 0);
  assert.equal(fx.barrier.stats().pendingCreated, 1);
  assert.equal(fx.barrier.stats().committed, 0);
  assert.equal(fx.segmentCalls.close.length, 0);
  assert.equal(fx.segmentCalls.reopen.length, 0);
  assert.equal(fx.segmentCalls.open.length, 0);
  assert.equal(fx.jobCalls.length, 0);
  assert.equal(fx.activationStats().published, activationPublishedBefore);
  assert.equal(canonicalJSON(fx.store.listVersions(PROFILE_ID)), versionsBefore);
  assert.equal(canonicalJSON(fx.untouchedSnapshot()), untouchedBefore);
  assert.equal(canonicalJSON(fx.physicalState), initialPhysical);
  assert.deepEqual(fx.activation.activeProfile(), { profileId: PROFILE_ID, versionId: 'v2' });

  // Duplicate pending call at the same tick is duplicate/no-write.
  const pendingDuplicate = operation.restoreStyle({ tick: 10, versionId: 'v1' });
  assert.equal(pendingDuplicate.ok, true);
  assert.equal(pendingDuplicate.status, SESSION_OPERATION_CODES.PENDING);
  assert.equal(pendingDuplicate.code, SESSION_OPERATION_CODES.TICK_NOT_REACHED);
  assert.equal(pendingDuplicate.duplicate, true);
  assert.equal(pendingDuplicate.pending, true);
  assertZeroSideEffects(pendingDuplicate.sideEffects);
  assert.equal(fx.barrier.stats().pendingCreated, 1);
  assert.equal(fx.segmentCalls.close.length, 0);

  // A different target while pending is refused CHANGE_PENDING with zero writes.
  const changePending = operation.restoreStyle({ tick: 10, versionId: 'v2' });
  assert.equal(changePending.ok, false);
  assert.equal(changePending.status, 'REJECTED');
  assert.equal(changePending.code, PROFILE_REASONS.CHANGE_PENDING);
  assert.equal(changePending.committed, false);
  assert.equal(changePending.activated, false);
  assert.equal(changePending.writesNothing, true);
  assert.equal(changePending.noWrites, true);
  assertZeroSideEffects(changePending.sideEffects);
  assert.equal(fx.barrier.getState().pending, true);
  assert.equal(fx.barrier.getPendingBarrier().targetVersionId, 'v1');
  assert.equal(fx.segmentCalls.close.length, 0);
  assert.equal(fx.jobCalls.length, 0);
  assert.equal(canonicalJSON(fx.untouchedSnapshot()), untouchedBefore);

  const committed = operation.restoreStyle({ tick: 11, versionId: 'v1' });
  assert.equal(committed.ok, true, canonicalJSON(committed));
  assert.equal(committed.status, SESSION_OPERATION_CODES.COMMITTED);
  assert.equal(committed.code, null);
  assert.equal(committed.reason, null);
  assert.equal(committed.committed, true);
  assert.equal(committed.activated, true);
  assert.equal(committed.pending, false);
  assert.equal(committed.profileId, PROFILE_ID);
  assert.equal(committed.versionId, 'v1');
  assert.equal(committed.previousVersionId, 'v2');
  assert.equal(committed.previousLearningEpoch, 0);
  assert.equal(committed.learningEpoch, 1);
  assert.equal(committed.activatedVersionId, 'v1');
  assert.equal(committed.activationStatus, 'PUBLISHED');
  assert.equal(committed.activationActivateAtTick, 12);
  assert.equal(committed.storeEffect, 'NONE');
  assert.equal(committed.progressionCalls, 0);
  assert.equal(committed.closedSegmentId, 'segment-0');
  assert.equal(committed.closedSegmentReason, 'PROFILE_CHANGE');
  assert.equal(committed.openedSegmentId, 'segment-1');
  assert.equal(committed.cancelledJobs, 2);
  assert.equal(committed.jobInvalidations, 2);
  assert.equal(committed.physicalStateUnchanged, true);
  assert.equal(committed.versionMutationViolation, null);
  assert.equal(committed.worldUntouched, true);
  assert.equal(committed.progressUntouched, true);
  assertZeroSideEffects(committed.sideEffects, {
    activationWrites: 1,
    segmentCloses: 1,
    jobInvalidations: 2,
  });
  assertFrozenDeep(committed);

  // Real barrier committed: one epoch rotation, one segment close/open, old jobs invalidated, immutable store untouched.
  const stateAfter = fx.barrier.getState();
  assert.equal(stateAfter.activeVersionId, 'v1');
  assert.equal(stateAfter.baseVersionId, 'v1');
  assert.equal(stateAfter.learningEpoch, 1);
  assert.equal(stateAfter.pending, false);
  assert.equal(fx.barrier.stats().pendingCreated, 1);
  assert.equal(fx.barrier.stats().committed, 1);
  assert.equal(fx.segmentCalls.close.length, 1);
  assert.equal(fx.segmentCalls.close[0].reason, 'PROFILE_CHANGE');
  assert.equal(fx.segmentCalls.close[0].tick, 11);
  assert.equal(fx.segmentCalls.open.length, 1);
  assert.equal(fx.segmentCalls.open[0].learningEpoch, 1);
  assert.equal(fx.segmentCalls.open[0].baseVersionId, 'v1');
  assert.equal(fx.jobCalls.length, 1);
  assert.equal(fx.jobCalls[0].learningEpoch, 0);
  assert.equal(fx.jobCalls[0].reason, 'CANCELLED_BY_PROFILE_CHANGE');
  assert.equal(fx.activationStats().published, activationPublishedBefore + 1);
  assert.equal(canonicalJSON(fx.store.listVersions(PROFILE_ID)), versionsBefore);
  assert.equal(verifyProfileVersionChecksum(fx.store.getVersion('v1')).ok, true);
  assert.equal(verifyProfileVersionChecksum(fx.store.getVersion('v2')).ok, true);

  // Only the active profile changed: world, positions, decor, economy, progress, XP, daily, rewards, settings untouched.
  assert.equal(canonicalJSON(fx.untouchedSnapshot()), untouchedBefore);
  assert.equal(canonicalJSON(fx.physicalState), initialPhysical);
  assert.equal(fx.progress.xpBalance, 100_000_000);
  assert.equal(fx.world.hero.x, 42);
  assert.equal(fx.world.hero.z, -18);
  assert.equal(fx.world.decorObjects[0].state, DECOR_STATES.BROKEN);

  // Published activation applies at the common next tick without moving any vehicle.
  const applied = fx.activation.applyAt(12);
  assert.equal(applied.ok, true, canonicalJSON(applied));
  assert.equal(applied.status, 'APPLIED');
  assert.deepEqual(fx.activation.activeProfile(), { profileId: PROFILE_ID, versionId: 'v1' });
  assert.equal(fx.fleetStates.get('taxi-1').appliedProfileVersion, 'v1');
  assert.equal(fx.fleetWrites.every((write) => Object.keys(write.patch).every(
    (key) => key === 'appliedProfileVersion' || key === 'tick',
  )), true);
  assert.equal(canonicalJSON(fx.untouchedSnapshot()), untouchedBefore);

  // Old-epoch jobs/late results are refused by the real barrier generation contract.
  const oldGeneration = operation.checkGeneration({
    profileId: PROFILE_ID,
    learningEpoch: 0,
    baseVersionId: 'v2',
  });
  assert.equal(oldGeneration.ok, false);
  assert.equal(oldGeneration.current, false);
  assert.equal(oldGeneration.stale, true);
  assert.equal(oldGeneration.late, true);
  assert.equal(oldGeneration.code, PROFILE_REASONS.STALE_GENERATION);
  assert.equal(oldGeneration.noVersionCreated, true);
  assert.ok(oldGeneration.reasons.includes(PROFILE_REASONS.LATE_RESULT));
  const currentGeneration = operation.checkGeneration({
    profileId: PROFILE_ID,
    learningEpoch: 1,
    baseVersionId: 'v1',
  });
  assert.equal(currentGeneration.ok, true);
  assert.equal(currentGeneration.current, true);

  // ALREADY_ACTIVE opens no second barrier and writes nothing.
  const closeCallsBeforeAlready = fx.segmentCalls.close.length;
  const jobCallsBeforeAlready = fx.jobCalls.length;
  const publishedBeforeAlready = fx.activationStats().published;
  const already = operation.restoreStyle({ tick: 12, versionId: 'v1' });
  assert.equal(already.ok, true);
  assert.equal(already.status, SESSION_OPERATION_CODES.ALREADY_ACTIVE);
  assert.equal(already.code, SESSION_OPERATION_CODES.ALREADY_ACTIVE);
  assert.equal(already.reason, SESSION_OPERATION_CODES.ALREADY_ACTIVE);
  assert.equal(already.alreadyActive, true);
  assert.equal(already.noBarrier, true);
  assert.equal(already.noOp, true);
  assert.equal(already.committed, false);
  assert.equal(already.activated, false);
  assert.equal(already.pending, false);
  assert.equal(already.learningEpoch, 1);
  assert.equal(already.versionId, 'v1');
  assertZeroSideEffects(already.sideEffects);
  assertFrozenDeep(already);
  assert.equal(fx.barrier.stats().pendingCreated, 1);
  assert.equal(fx.barrier.stats().committed, 1);
  assert.equal(fx.segmentCalls.close.length, closeCallsBeforeAlready);
  assert.equal(fx.jobCalls.length, jobCallsBeforeAlready);
  assert.equal(fx.activationStats().published, publishedBeforeAlready);
  assert.equal(canonicalJSON(fx.untouchedSnapshot()), untouchedBefore);
  assert.equal(canonicalJSON(fx.store.listVersions(PROFILE_ID)), versionsBefore);
});

test('style restore barrier failure and invalid target write nothing; throwing barrier refused deterministically', () => {
  const fx = createStyleFixture();
  const operation = createStyleOperation(fx);
  const untouchedBefore = canonicalJSON(fx.untouchedSnapshot());
  const versionsBefore = canonicalJSON(fx.store.listVersions(PROFILE_ID));
  const activationPublishedBefore = fx.activationStats().published;

  const missing = operation.restoreStyle({ tick: 10, versionId: 'v-missing' });
  assert.equal(missing.ok, false);
  assert.equal(missing.status, 'REJECTED');
  assert.equal(missing.code, PROFILE_REASONS.VERSION_NOT_FOUND);
  assert.equal(missing.reason, PROFILE_REASONS.VERSION_NOT_FOUND);
  assert.equal(missing.committed, false);
  assert.equal(missing.activated, false);
  assert.equal(missing.pending, false);
  assert.equal(missing.writesNothing, true);
  assert.equal(missing.noWrites, true);
  assert.equal(missing.progressionCalls, 0);
  assertZeroSideEffects(missing.sideEffects);
  assertFrozenDeep(missing);
  assert.equal(fx.barrier.getState().pending, false);
  assert.equal(fx.barrier.getState().learningEpoch, 0);
  assert.equal(fx.barrier.getState().activeVersionId, 'v2');
  assert.equal(fx.barrier.stats().pendingCreated, 0);
  assert.equal(fx.segmentCalls.close.length, 0);
  assert.equal(fx.segmentCalls.reopen.length, 0);
  assert.equal(fx.segmentCalls.open.length, 0);
  assert.equal(fx.jobCalls.length, 0);
  assert.equal(fx.activationStats().published, activationPublishedBefore);
  assert.equal(canonicalJSON(fx.store.listVersions(PROFILE_ID)), versionsBefore);
  assert.equal(canonicalJSON(fx.untouchedSnapshot()), untouchedBefore);

  const foreign = operation.restoreStyle({ tick: 10, versionId: 'v1', profileId: 'other-profile' });
  assert.equal(foreign.ok, false);
  assert.equal(foreign.code, PROFILE_REASONS.PROFILE_MISMATCH);
  assert.equal(foreign.writesNothing, true);
  assertZeroSideEffects(foreign.sideEffects);
  assert.equal(fx.barrier.stats().pendingCreated, 0);
  assert.equal(fx.barrier.getState().activeVersionId, 'v2');

  const badTick = operation.restoreStyle({ tick: 10, versionId: 'v1', atBoundary: false });
  assert.equal(badTick.ok, false);
  assert.equal(badTick.code, SESSION_OPERATION_CODES.TICK_NOT_BOUNDARY);
  assertZeroSideEffects(badTick.sideEffects);

  const thrownBarrier = {
    getState: () => ({
      profileId: PROFILE_ID,
      baseVersionId: 'v2',
      activeVersionId: 'v2',
      learningEpoch: 0,
      pending: false,
    }),
    restore() {
      const error = new Error('barrier exploded');
      error.reason = 'TEST_BARRIER_THROW';
      throw error;
    },
  };
  const thrownOp = createStyleRestoreOperation({
    sessionId: SESSION_ID,
    sessionKind: SESSION_KINDS.ACADEMY,
    playerId: PLAYER_ID,
    profileId: PROFILE_ID,
    barrier: thrownBarrier,
  });
  const thrown = thrownOp.restoreStyle({ tick: 10, versionId: 'v1' });
  assert.equal(thrown.ok, false);
  assert.equal(thrown.code, SESSION_OPERATION_CODES.BARRIER_FAILED);
  assert.equal(thrown.reason, 'TEST_BARRIER_THROW');
  assert.equal(thrown.barrierCode, 'TEST_BARRIER_THROW');
  assert.equal(thrown.writesNothing, true);
  assert.equal(thrown.pending, false);
  assert.equal(thrown.committed, false);
  assertZeroSideEffects(thrown.sideEffects);
});

test('combined session operations keeps recovery, reset and style restore as separate methods; unconfigured operations refuse closed', async () => {
  const combined = createSessionOperations({
    sessionId: SESSION_ID,
    sessionKind: SESSION_KINDS.ACADEMY,
    playerId: PLAYER_ID,
  });
  assert.equal(combined.version, SESSION_OPERATIONS_VERSION);
  assert.equal(typeof combined.recoverVehicle, 'function');
  assert.equal(typeof combined.resetWorld, 'function');
  assert.equal(typeof combined.restoreStyle, 'function');
  const recoverRefusal = combined.recoverVehicle('taxi-1', { tick: 1 });
  assert.equal(recoverRefusal.ok, false);
  assert.equal(recoverRefusal.code, SESSION_OPERATION_CODES.OPERATION_NOT_CONFIGURED);
  const styleRefusal = combined.restoreStyle({ tick: 1, versionId: 'v1' });
  assert.equal(styleRefusal.ok, false);
  assert.equal(styleRefusal.code, SESSION_OPERATION_CODES.OPERATION_NOT_CONFIGURED);
  const resetRefusal = await combined.resetWorld({ tick: 1 });
  assert.equal(resetRefusal.ok, false);
  assert.equal(resetRefusal.code, SESSION_OPERATION_CODES.OPERATION_NOT_CONFIGURED);
});

test('style restore and reset/recovery results are deterministic across independent runs', async () => {
  const styleA = createStyleFixture();
  const styleB = createStyleFixture();
  const opA = createStyleOperation(styleA);
  const opB = createStyleOperation(styleB);
  assert.equal(canonicalJSON(opA.restoreStyle({ tick: 10, versionId: 'v1' })),
    canonicalJSON(opB.restoreStyle({ tick: 10, versionId: 'v1' })));
  assert.equal(canonicalJSON(opA.restoreStyle({ tick: 11, versionId: 'v1' })),
    canonicalJSON(opB.restoreStyle({ tick: 11, versionId: 'v1' })));

  const resetA = await createResetFixture();
  const resetB = await createResetFixture();
  const resultA = await resetA.operation.resetWorld({ tick: resetA.RESET_TICK });
  const resultB = await resetB.operation.resetWorld({ tick: resetB.RESET_TICK });
  assert.equal(resultA.ok, true, canonicalJSON(resultA));
  assert.equal(resultB.ok, true, canonicalJSON(resultB));
  assert.equal(canonicalJSON(resultA), canonicalJSON(resultB));
});
