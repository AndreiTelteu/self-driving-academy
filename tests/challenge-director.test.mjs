/**
 * Deterministic tests for PBI 335: pure challenge director lifecycle, offer
 * scheduling/expiry/cooldown, free-taxi acceptance with real rideRequestId,
 * PBI 334 preflight integration, 8-attempt cap, anti-repetition, personal
 * records, family/day reward idempotency through PBI 329 without negative XP,
 * daily-calendar rollback/roll-forward handling, fast retry, closed
 * reactions, bounded snapshots and forged-snapshot refusal.
 *
 * No DOM, wall clock, timers or unseeded randomness is used; all ticks are
 * authoritative 120 Hz ticks and all weekdays/dates are explicit descriptors.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  CHALLENGE_DIRECTOR_LIMITS,
  CHALLENGE_DIRECTOR_REASONS,
  CHALLENGE_DIRECTOR_STATES,
  CHALLENGE_DIRECTOR_TIMINGS,
  CHALLENGE_RECORD_OUTCOMES,
  CHALLENGE_REACTION_TONES,
  CHALLENGE_REWARD_SKIP_REASONS,
  CHALLENGE_REWARD_STATUSES,
  CHALLENGE_STATE_TRANSITIONS,
  CHALLENGE_SYSTEM_REACTIONS,
  CHALLENGE_TERMINAL_STATES,
  CHALLENGE_WORLD_EFFECT_NONE,
  ChallengeDirectorError,
  challengeDirectorSnapshotDigest,
  challengeFastRetry,
  challengeInstanceId,
  challengeOfferId,
  challengeRankVector,
  challengeRecordKey,
  challengeRewardId,
  challengeXpMicroForFamily,
  compareChallengeRankVectors,
  createChallengeDirector,
  parseChallengeReaction,
  validateChallengeDirectorSnapshot,
} from '../src/sim/challenge-director.js';
import {
  CHALLENGE_CAPABILITIES,
  CHALLENGE_PREFLIGHT_REASONS,
  CHALLENGE_TEMPLATES_SCHEMA_VERSION,
  CHALLENGE_VERDICT_STATUSES,
  V1_CHALLENGE_CATALOG,
  validateChallengeCatalog,
} from '../src/sim/challenges.js';
import { localDateFromEpochMs } from '../src/sim/daily.js';
import {
  MISSION_REWARD_TYPES,
  XP_CAUSE_TYPES,
  XP_MICRO_PER_XP,
  createPlayerProgress,
} from '../src/sim/progress.js';
import { randomUint32 } from '../src/sim/fleet-registry.js';
import {
  assertCanonicalEqual,
  assertDeterministic,
  canonicalJSON,
  createFixture,
  runTicks,
} from './helpers/index.mjs';

const ALL_ZONES = Object.freeze([
  { zoneId: 'zone-hospital', zoneType: 'HOSPITAL' },
  { zoneId: 'zone-toilet', zoneType: 'TOILET' },
  { zoneId: 'zone-service-1', zoneType: 'SERVICE', kind: 'DROPOFF' },
  { zoneId: 'zone-service-2', zoneType: 'SERVICE', kind: 'PICKUP' },
  { zoneId: 'zone-checkpoint-1', zoneType: 'CHECKPOINT' },
  { zoneId: 'zone-checkpoint-2', zoneType: 'CHECKPOINT' },
  { zoneId: 'zone-checkpoint-3', zoneType: 'CHECKPOINT' },
  { zoneId: 'zone-checkpoint-4', zoneType: 'CHECKPOINT' },
  { zoneId: 'zone-checkpoint-5', zoneType: 'CHECKPOINT' },
  { zoneId: 'zone-drift', zoneType: 'DRIFT_ZONE' },
  { zoneId: 'zone-alley', zoneType: 'DEMOLITION_ALLEY', capacity: 35 },
  { zoneId: 'zone-delivery', zoneType: 'DELIVERY' },
  { zoneId: 'zone-terminal', zoneType: 'TERMINAL' },
  { zoneId: 'zone-parking', zoneType: 'PARKING_ZONE', headingRad: 0.5 },
]);

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function dayStartFor(localDate, utcOffsetMinutes) {
  const [year, month, day] = localDate.split('-').map(Number);
  const y = year - (month <= 2 ? 1 : 0);
  const era = Math.floor(y / 400);
  const yoe = y - era * 400;
  const mp = month + (month > 2 ? -3 : 9);
  const doy = Math.floor((153 * mp + 2) / 5) + day - 1;
  const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy;
  const days = era * 146097 + doe - 719468;
  return days * 86_400_000 - utcOffsetMinutes * 60_000;
}

function addDays(localDate, offset) {
  const [year, month, day] = localDate.split('-').map(Number);
  const y = year - (month <= 2 ? 1 : 0);
  const era = Math.floor(y / 400);
  const yoe = y - era * 400;
  const mp = month + (month > 2 ? -3 : 9);
  const doy = Math.floor((153 * mp + 2) / 5) + day - 1;
  const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy;
  const totalDays = era * 146097 + doe - 719468 + offset;
  let z = totalDays + 719468;
  const eraOut = Math.floor(z / 146097);
  const doeOut = z - eraOut * 146097;
  const yoeOut = Math.floor((doeOut - Math.floor(doeOut / 1460) + Math.floor(doeOut / 36524) - Math.floor(doeOut / 146096)) / 365);
  let yearOut = yoeOut + eraOut * 400;
  const doyOut = doeOut - (365 * yoeOut + Math.floor(yoeOut / 4) - Math.floor(yoeOut / 100));
  const mpOut = Math.floor((5 * doyOut + 2) / 153);
  const dayOut = doyOut - Math.floor((153 * mpOut + 2) / 5) + 1;
  const monthOut = mpOut + (mpOut < 10 ? 3 : -9);
  yearOut += monthOut <= 2 ? 1 : 0;
  return `${String(yearOut).padStart(4, '0')}-${String(monthOut).padStart(2, '0')}-${String(dayOut).padStart(2, '0')}`;
}

function makeDay(localDate = '2026-12-17', {
  timeZone = 'Europe/Athens',
  utcOffsetMinutes = 120,
  dayLengthMs = 86_400_000,
  observedOffsetMs = 3_600_000,
} = {}) {
  const dayStartMs = dayStartFor(localDate, utcOffsetMinutes);
  const day = {
    timeZone,
    localDate,
    dayStartMs,
    dayLengthMs,
    utcOffsetMinutes,
    observedAtMs: dayStartMs + observedOffsetMs,
  };
  assert.equal(localDateFromEpochMs(dayStartMs, utcOffsetMinutes), localDate);
  return day;
}

function makeWorld(overrides = {}) {
  return {
    sessionId: 'session-main',
    sessionKind: 'ACADEMY',
    worldEpoch: 1,
    sessionTransferInProgress: false,
    playerTaxiId: 'taxi-01',
    playerTaxi: { driverKind: 'TAXI', status: 'AVAILABLE', controlMode: 'MANUAL' },
    dispatchClaim: null,
    passenger: null,
    rideRequestId: null,
    pickupZone: { zoneId: 'zone-pickup', zoneType: 'SERVICE' },
    zones: clone(ALL_ZONES),
    capabilities: [...Object.values(CHALLENGE_CAPABILITIES)],
    ...overrides,
  };
}

function singleEligibleWorld(kind, overrides = {}) {
  if (kind === 'maternity') {
    return makeWorld({
      capabilities: [CHALLENGE_CAPABILITIES.SERVICE_ZONES],
      zones: [{ zoneId: 'zone-hospital', zoneType: 'HOSPITAL' }],
      ...overrides,
    });
  }
  if (kind === 'toilet') {
    return makeWorld({
      capabilities: [CHALLENGE_CAPABILITIES.SERVICE_ZONES],
      zones: [{ zoneId: 'zone-toilet', zoneType: 'TOILET' }],
      ...overrides,
    });
  }
  if (kind === 'drift') {
    return makeWorld({
      sessionKind: 'CHAOS',
      capabilities: [CHALLENGE_CAPABILITIES.DRIFT_DETECTION],
      zones: [{ zoneId: 'zone-drift', zoneType: 'DRIFT_ZONE' }],
      ...overrides,
    });
  }
  if (kind === 'two-service') {
    return makeWorld({
      capabilities: [CHALLENGE_CAPABILITIES.SERVICE_ZONES],
      zones: [
        { zoneId: 'zone-hospital', zoneType: 'HOSPITAL' },
        { zoneId: 'zone-toilet', zoneType: 'TOILET' },
      ],
      ...overrides,
    });
  }
  throw new Error(`unknown world kind ${kind}`);
}

function makeRoutePort(handler = null) {
  const calls = [];
  const port = {
    calls,
    probeRoute(request) {
      calls.push(request);
      if (handler) return handler(request, calls.length);
      return { status: 'READY', laneCount: 12, costSeconds: 20 };
    },
  };
  return port;
}

function createDirector(overrides = {}) {
  const routePort = overrides.routePort ?? makeRoutePort();
  const progress = overrides.progress ?? createPlayerProgress({ playerId: 'player-1' });
  const director = createChallengeDirector({
    playerId: 'player-1',
    seed: overrides.seed ?? 20261217,
    routePort,
    progress,
    ...overrides.options,
  });
  return { director, routePort, progress };
}

function advanceTo(director, targetTick, options) {
  const res = director.advance(targetTick, options);
  assert.equal(res.ok, true, canonicalJSON(res));
  return res;
}

function advanceBy(director, deltaTicks) {
  return advanceTo(director, director.readModel().hostTick + deltaTicks);
}

function readyOffer(world, overrides = {}) {
  const ctx = createDirector(overrides);
  advanceTo(ctx.director, CHALLENGE_DIRECTOR_TIMINGS.initialOfferDelayTicks);
  const offered = ctx.director.requestOffer(world, overrides.offerOptions ?? {});
  assert.equal(offered.ok, true, canonicalJSON(offered));
  return { ...ctx, offered };
}

function acceptAndActivate(ctx, world, drive = true, offer = null) {
  const acceptWorld = { ...world, rideRequestId: world.rideRequestId ?? 'ride-request-real-1' };
  const accepted = ctx.director.acceptOffer(acceptWorld, offer ? { offerId: offer.offerId } : {});
  assert.equal(accepted.ok, true, canonicalJSON(accepted));
  assert.equal(accepted.state, CHALLENGE_DIRECTOR_STATES.ACCEPTED);
  const activated = ctx.director.activateInstance();
  assert.equal(activated.ok, true, canonicalJSON(activated));
  assert.equal(activated.state, CHALLENGE_DIRECTOR_STATES.ACTIVE);
  return { accepted, activated, acceptWorld };
}

function completeMaternity(ctx, world, day, relativeTicks = 60) {
  const offered = ctx.director.requestOffer(world);
  assert.equal(offered.ok, true, canonicalJSON(offered));
  const acceptedWorld = { ...world, rideRequestId: 'ride-request-real-1' };
  const accepted = ctx.director.acceptOffer(acceptedWorld);
  assert.equal(accepted.ok, true, canonicalJSON(accepted));
  const activated = ctx.director.activateInstance();
  assert.equal(activated.ok, true, canonicalJSON(activated));
  const plan = accepted.instance.plan;
  const activatedTick = activated.activatedAtTick;
  advanceTo(ctx.director, activatedTick + relativeTicks);
  const verdict = ctx.director.evaluateInstance([{
    kind: 'DROPOFF',
    tick: activatedTick + Math.max(1, relativeTicks - 1),
    zoneId: plan.zones[0].zoneId,
    rideId: 'ride-1',
  }], { calendarDay: day });
  return { offered, accepted, activated, verdict };
}

/* -------------------------------------------------------------------------- */
/* Vocabularies and constants                                                 */
/* -------------------------------------------------------------------------- */

test('director vocabularies, schemas, timings, limits and identities match Docs/MISSIONS.md', () => {
  assert.equal(CHALLENGE_DIRECTOR_TIMINGS.initialOfferDelayTicks, 1800);
  assert.equal(CHALLENGE_DIRECTOR_TIMINGS.offerWindowTicks, 5400);
  assert.equal(CHALLENGE_DIRECTOR_TIMINGS.cooldownTicks, 21600);
  assert.equal(CHALLENGE_DIRECTOR_TIMINGS.scheduleCadenceTicks, 12);
  assert.equal(CHALLENGE_DIRECTOR_TIMINGS.maxRouteProbesPerOffer, 8);
  assert.deepEqual(Object.values(CHALLENGE_DIRECTOR_STATES), [
    'OFFERED', 'ACCEPTED', 'ACTIVE', 'COMPLETED', 'FAILED', 'CANCELLED', 'DECLINED', 'EXPIRED',
  ]);
  assert.deepEqual([...CHALLENGE_TERMINAL_STATES], [
    'COMPLETED', 'FAILED', 'CANCELLED', 'DECLINED', 'EXPIRED',
  ]);
  assert.deepEqual(CHALLENGE_STATE_TRANSITIONS.OFFERED, ['ACCEPTED', 'DECLINED', 'EXPIRED']);
  assert.deepEqual(CHALLENGE_STATE_TRANSITIONS.ACCEPTED, ['ACTIVE', 'CANCELLED']);
  assert.deepEqual(CHALLENGE_STATE_TRANSITIONS.ACTIVE, ['COMPLETED', 'FAILED', 'CANCELLED']);
  for (const state of CHALLENGE_TERMINAL_STATES) {
    assert.deepEqual(CHALLENGE_STATE_TRANSITIONS[state], []);
  }
  assert.equal(CHALLENGE_DIRECTOR_LIMITS.maxAttemptsPerTemplate, 8);
  assert.equal(CHALLENGE_DIRECTOR_LIMITS.maxHistoryEntries, 24);
  assert.equal(CHALLENGE_DIRECTOR_LIMITS.maxHistoryCodeUnits, 4096);
  assert.equal(CHALLENGE_DIRECTOR_LIMITS.maxRecordRows, 32);
  assert.equal(CHALLENGE_DIRECTOR_LIMITS.maxRewardKeys, 64);
  assert.equal(CHALLENGE_DIRECTOR_LIMITS.maxReactionCodeUnits, 240);
  assert.equal(challengeRewardId('efficiency', '2026-12-17'), 'challenge-reward(efficiency,2026-12-17)');
  assert.equal(challengeOfferId('d1', 1, 1), 'challenge-offer(d1,1,1)');
  assert.equal(challengeInstanceId('d1', 1, 1), 'challenge-instance(d1,1,1)');
  assert.equal(challengeRecordKey('challenge-cake-delivery', 2), 'challenge-cake-delivery@v2');
  assert.equal(challengeXpMicroForFamily('efficiency'), 100 * XP_MICRO_PER_XP);
  assert.equal(challengeXpMicroForFamily('controlled-destruction'), 0);
  assert.deepEqual(Object.values(CHALLENGE_REACTION_TONES), [
    'CELEBRATION', 'COMMISERATION', 'SHRUG', 'NEUTRAL',
  ]);
  assert.deepEqual(CHALLENGE_WORLD_EFFECT_NONE, {
    rideCancelled: false,
    assignmentChanged: false,
    passengerMoved: false,
  });
  assert.equal(CHALLENGE_REWARD_STATUSES.GRANTED, 'GRANTED');
  assert.equal(CHALLENGE_REWARD_SKIP_REASONS.LOCAL_RECORD_ONLY, 'LOCAL_RECORD_ONLY');
  assert.equal(CHALLENGE_RECORD_OUTCOMES.NEW_RECORD, 'NEW_RECORD');
  assert.throws(
    () => createChallengeDirector({ playerId: 'p', routePort: 42 }),
    (error) => error instanceof ChallengeDirectorError
      && error.reason === CHALLENGE_DIRECTOR_REASONS.INVALID_ROUTE_PORT,
  );
});

test('rank vectors compare lexicographically and orient every family quality correctly', () => {
  const base = {
    objectiveKind: 'TIMED_DROPOFF',
    progress: 1,
    relativeTimeTicks: 100,
    incidents: 1,
    familyQuality: {},
  };
  const baseRank = challengeRankVector(base);
  assert.deepEqual(baseRank, [1, -100, -1]);
  assert.equal(compareChallengeRankVectors(baseRank, baseRank), 0);
  assert.equal(compareChallengeRankVectors(
    challengeRankVector({ ...base, relativeTimeTicks: 90 }),
    baseRank,
  ), 1);
  assert.equal(compareChallengeRankVectors(
    challengeRankVector({ ...base, incidents: 2 }),
    baseRank,
  ), -1);
  const driftBetter = challengeRankVector({
    objectiveKind: 'DRIFT',
    progress: 1,
    relativeTimeTicks: 100,
    incidents: 0,
    familyQuality: { validDriftTicks: 500 },
  });
  const driftWorse = challengeRankVector({
    objectiveKind: 'DRIFT',
    progress: 1,
    relativeTimeTicks: 100,
    incidents: 0,
    familyQuality: { validDriftTicks: 400 },
  });
  assert.equal(compareChallengeRankVectors(driftBetter, driftWorse), 1);
  const comfortBetter = challengeRankVector({
    objectiveKind: 'COMFORT',
    progress: 1,
    relativeTimeTicks: 100,
    incidents: 0,
    familyQuality: { peakAccelerationMps2: 1.0, peakJerkMps3: 1.0 },
  });
  const comfortWorse = challengeRankVector({
    objectiveKind: 'COMFORT',
    progress: 1,
    relativeTimeTicks: 100,
    incidents: 0,
    familyQuality: { peakAccelerationMps2: 1.5, peakJerkMps3: 1.0 },
  });
  assert.equal(compareChallengeRankVectors(comfortBetter, comfortWorse), 1);
  const checkpointBetter = challengeRankVector({
    objectiveKind: 'CHECKPOINTS',
    progress: 1,
    relativeTimeTicks: 100,
    incidents: 0,
    familyQuality: { orderViolations: 0 },
  });
  const checkpointWorse = challengeRankVector({
    objectiveKind: 'CHECKPOINTS',
    progress: 1,
    relativeTimeTicks: 100,
    incidents: 0,
    familyQuality: { orderViolations: 1 },
  });
  assert.equal(compareChallengeRankVectors(checkpointBetter, checkpointWorse), 1);
});

/* -------------------------------------------------------------------------- */
/* Offer creation, timing, preflight and anti-repetition                      */
/* -------------------------------------------------------------------------- */

test('offers wait for 15 s active play, are deterministic, read-only and persist their seed/plan', () => {
  const world = makeWorld();
  const routeOne = makeRoutePort();
  const { director } = createDirector({ routePort: routeOne });
  const early = director.requestOffer(world);
  assert.equal(early.ok, false);
  assert.equal(early.reason, CHALLENGE_DIRECTOR_REASONS.ACTIVE_PLAY_REQUIRED);
  assert.equal(routeOne.calls.length, 0);
  advanceTo(director, 1799);
  assert.equal(director.requestOffer(world).ok, false);
  advanceTo(director, 1800);
  const before = canonicalJSON(world);
  const first = director.requestOffer(world);
  assert.equal(first.ok, true, canonicalJSON(first));
  assert.equal(first.state, CHALLENGE_DIRECTOR_STATES.OFFERED);
  assert.equal(first.remainingTicks, 5400);
  assert.equal(first.deadlineTick, first.plan.deadlineTick);
  assert.equal(first.offer.state, 'OFFERED');
  assert.equal(first.offer.offerIndex, 1);
  assert.equal(first.offer.attempt, 1);
  assert.equal(first.offer.sessionId, world.sessionId);
  assert.equal(first.offer.sessionKind, world.sessionKind);
  assert.equal(first.offer.worldEpoch, world.worldEpoch);
  assert.equal(first.rideCancelled, false);
  assert.equal(first.assignmentChanged, false);
  assert.equal(first.passengerMoved, false);
  assert.equal(first.offer.rideCancelled, false);
  assert.equal(first.offer.assignmentChanged, false);
  assert.equal(first.offer.passengerMoved, false);
  assert.deepEqual(first.offer.seenPassenger, { aboard: false, rideId: null, rideRequestId: null });
  assert.equal(first.offer.seenRide.dispatched, false);
  assert.equal(first.offer.seenRide.passengerAboard, false);
  assert.equal(first.offer.seenRide.pickupZoneId, 'zone-pickup');
  assert.equal(first.plan.seed, first.offer.seed);
  assert.equal(first.plan.sessionKind, world.sessionKind);
  assert.equal(canonicalJSON(world), before, 'world snapshot is never mutated by an offer');
  assert.equal(routeOne.calls.length, 1);
  assert.equal(Object.isFrozen(first), true);
  assert.equal(Object.isFrozen(first.offer), true);

  const replay = assertDeterministic(() => {
    const ctx = createDirector();
    advanceTo(ctx.director, 1800);
    return ctx.director.requestOffer(world);
  }, 'offer generation');
  assertCanonicalEqual(first, replay);

  const snapshotAfterOffer = director.snapshot();
  assert.equal(snapshotAfterOffer.schemaVersion, 'challenge-director-state-v1');
  assert.equal(snapshotAfterOffer.experienceSchemaVersion, 'challenge-experience-state-v1');
  assert.equal(snapshotAfterOffer.activeOffer.remainingTicks, 5400);
});

test('requestOffer refuses without a free taxi or during session transfer/invalid session', () => {
  const { director } = createDirector();
  advanceTo(director, 1800);
  const base = makeWorld();
  for (const [overrides, expected] of [
    [{ passenger: { aboard: true, rideId: 'ride-p', rideRequestId: 'req-p' } }, CHALLENGE_DIRECTOR_REASONS.NO_FREE_TAXI],
    [{ dispatchClaim: { requestId: 'req-claim', assignmentId: 'asg-1' } }, CHALLENGE_DIRECTOR_REASONS.NO_FREE_TAXI],
    [{ playerTaxiId: null }, CHALLENGE_DIRECTOR_REASONS.NO_FREE_TAXI],
    [{ playerTaxi: { driverKind: 'CIVILIAN' } }, CHALLENGE_DIRECTOR_REASONS.NO_FREE_TAXI],
    [{ playerTaxi: { status: 'DAMAGED' } }, CHALLENGE_DIRECTOR_REASONS.NO_FREE_TAXI],
    [{ sessionTransferInProgress: true }, CHALLENGE_DIRECTOR_REASONS.SESSION_TRANSFER_IN_PROGRESS],
    [{ sessionKind: 'WALK' }, CHALLENGE_DIRECTOR_REASONS.SESSION_INVALID],
    [{ sessionId: '' }, CHALLENGE_DIRECTOR_REASONS.SESSION_INVALID],
    [{ pickupZone: null }, CHALLENGE_DIRECTOR_REASONS.PICKUP_ZONE_UNAVAILABLE],
  ]) {
    const res = director.requestOffer(makeWorld(overrides));
    assert.equal(res.ok, false, canonicalJSON(res));
    assert.equal(res.reason, expected, canonicalJSON(res));
    assert.equal(res.rideCancelled, false);
    assert.equal(res.assignmentChanged, false);
    assert.equal(res.passengerMoved, false);
  }
  assert.equal(director.readModel().activeOffer, null);
});

test('preflight refusals are named and a single offer uses at most 8 route probes', () => {
  const world = makeWorld();
  const routePort = makeRoutePort(() => ({ status: 'BLOCKED', laneCount: 0, costSeconds: 20 }));
  const { director } = createDirector({ routePort });
  advanceTo(director, 1800);
  const res = director.requestOffer(world);
  assert.equal(res.ok, false);
  assert.equal(res.reason, CHALLENGE_PREFLIGHT_REASONS.ROUTE_UNREACHABLE);
  assert.ok(res.reasons.includes(CHALLENGE_PREFLIGHT_REASONS.ROUTE_UNREACHABLE));
  assert.equal(res.probesUsed, CHALLENGE_DIRECTOR_TIMINGS.maxRouteProbesPerOffer);
  assert.equal(routePort.calls.length, CHALLENGE_DIRECTOR_TIMINGS.maxRouteProbesPerOffer);
  assert.ok(routePort.calls.length <= 8);
  assert.equal(director.readModel().activeOffer, null);

  const missingCapabilities = createDirector();
  advanceTo(missingCapabilities.director, 1800);
  const capabilityResult = missingCapabilities.director.requestOffer(makeWorld({ capabilities: [] }));
  assert.equal(capabilityResult.ok, false);
  assert.equal(capabilityResult.reason, CHALLENGE_PREFLIGHT_REASONS.CAPABILITY_MISSING);
  assert.ok(capabilityResult.gaps.includes('CAPABILITY:SERVICE_ZONES'));

  const slowPort = makeRoutePort(() => ({ status: 'READY', laneCount: 12, costSeconds: 10000 }));
  const deadlineDirector = createChallengeDirector({
    playerId: 'player-1', seed: 7, routePort: slowPort, progress: createPlayerProgress({ playerId: 'player-1' }),
  });
  advanceTo(deadlineDirector, 1800);
  const infeasible = deadlineDirector.requestOffer(world);
  assert.equal(infeasible.ok, false);
  assert.equal(infeasible.reason, CHALLENGE_PREFLIGHT_REASONS.DEADLINE_INFEASIBLE);
  assert.ok(slowPort.calls.length <= 8);
  assert.equal(slowPort.calls.length, 8);

  const noRoute = createChallengeDirector({ playerId: 'player-1', seed: 1, routePort: null });
  advanceTo(noRoute, 1800);
  const unreachable = noRoute.requestOffer(world);
  assert.equal(unreachable.ok, false);
  assert.equal(unreachable.reason, CHALLENGE_PREFLIGHT_REASONS.ROUTE_UNREACHABLE);

  const academyDemolition = createChallengeDirector({
    playerId: 'player-1',
    seed: 1,
    routePort: makeRoutePort(),
    progress: createPlayerProgress({ playerId: 'player-1' }),
  });
  advanceTo(academyDemolition, 1800);
  const onlyChaos = makeWorld({
    capabilities: [CHALLENGE_CAPABILITIES.DESTRUCTIBLE_DECOR],
    zones: [{ zoneId: 'zone-alley', zoneType: 'DEMOLITION_ALLEY', capacity: 35 }],
  });
  const excluded = academyDemolition.requestOffer(onlyChaos);
  assert.equal(excluded.ok, false);
  assert.ok(excluded.reasons.includes(CHALLENGE_PREFLIGHT_REASONS.SESSION_NOT_ALLOWED));
});

test('advance never re-plans or probes routes; pause freezes simulated time and offer window', () => {
  const { director, routePort } = readyOffer(makeWorld());
  advanceTo(director, 1800);
  const beforeCalls = routePort.calls.length;
  const beforeModel = director.readModel();
  const paused = director.advance(9999, { paused: true });
  assert.equal(paused.ok, true);
  assert.equal(paused.simulatedTick, 1800);
  assert.equal(paused.deltaTicks, 0);
  assert.equal(director.readModel().activeOffer.remainingTicks, 5400);
  assert.equal(director.readModel().simulatedTick, 1800);
  const resumed = director.advance(10000);
  assert.equal(resumed.ok, true);
  assert.equal(resumed.simulatedTick, 1801);
  assert.equal(director.readModel().activeOffer.remainingTicks, 5399);
  assert.equal(routePort.calls.length, beforeCalls);
  assert.equal(director.readModel().history.length, beforeModel.history.length);
  const stale = director.advance(10);
  assert.equal(stale.ok, false);
  assert.equal(stale.reason, CHALLENGE_DIRECTOR_REASONS.STALE_TICK);
});

test('visible offer expires at the 5,400 tick window and sets the 21,600 tick cooldown', () => {
  const { director } = readyOffer(singleEligibleWorld('maternity'));
  const offer = director.readModel().activeOffer;
  assert.equal(offer.remainingTicks, 5400);
  director.advance(1800 + 5399);
  assert.equal(director.readModel().activeOffer.state, 'OFFERED');
  assert.equal(director.readModel().activeOffer.remainingTicks, 1);
  const expireAdvance = director.advance(1800 + 5400);
  assert.equal(expireAdvance.offerExpired, true);
  assert.equal(expireAdvance.expiredOffer.state, 'EXPIRED');
  assert.equal(expireAdvance.expiredOffer.terminalReason, 'OFFER_WINDOW_EXPIRED');
  assert.equal(expireAdvance.expiredOffer.rewardGranted, false);
  assert.equal(expireAdvance.expiredOffer.xpDelta, 0);
  const model = director.readModel();
  assert.equal(model.activeOffer, null);
  assert.equal(model.lastResult.state, 'EXPIRED');
  assert.equal(model.lastResult.reaction.key, CHALLENGE_SYSTEM_REACTIONS.EXPIRED.key);
  assert.equal(model.lastResult.reaction.xpDelta, 0);
  assert.equal(model.lastResult.reaction.penalty, 'NONE');
  assert.equal(model.cooldownRemainingTicks, 21600);
  assert.equal(model.lastResult.xpStatement.includes('no XP'), true);
  const blocked = director.requestOffer(singleEligibleWorld('maternity'));
  assert.equal(blocked.ok, false);
  assert.equal(blocked.reason, CHALLENGE_DIRECTOR_REASONS.COOLDOWN_ACTIVE);
  director.advance(1800 + 5400 + 21599);
  assert.equal(director.requestOffer(singleEligibleWorld('maternity')).reason, CHALLENGE_DIRECTOR_REASONS.COOLDOWN_ACTIVE);
  director.advance(1800 + 5400 + 21600);
  const next = director.requestOffer(singleEligibleWorld('maternity'));
  assert.equal(next.ok, true, canonicalJSON(next));
});

test('decline is closed, penalty-free, creates no reward key and enforces cooldown', () => {
  const { director, progress } = readyOffer(singleEligibleWorld('maternity'));
  const offer = director.readModel().activeOffer;
  const declined = director.declineOffer({ offerId: offer.offerId });
  assert.equal(declined.ok, true, canonicalJSON(declined));
  assert.equal(declined.state, 'DECLINED');
  assert.equal(declined.penalty, 'NONE');
  assert.equal(declined.xpDelta, 0);
  assert.equal(declined.reputationDelta, 0);
  assert.equal(declined.rewardGranted, false);
  assert.equal(declined.rewardKey, null);
  assert.equal(declined.reaction.key, CHALLENGE_SYSTEM_REACTIONS.DECLINED.key);
  assert.equal(declined.reaction.tone, 'NEUTRAL');
  assert.equal(declined.reaction.xpDelta, 0);
  assert.equal(declined.reaction.penalty, 'NONE');
  assert.equal(declined.xpStatement.includes('no XP'), true);
  assert.equal(Object.isFrozen(declined), true);
  assert.equal(director.getRewardKey('challenge-reward(efficiency,2026-12-17)'), null);
  assert.equal(progress.entries.length, 0);
  assert.equal(progress.xpBalance, 0);
  assert.equal(director.readModel().rewardKeys.length, 0);
  assert.equal(director.readModel().cooldownRemainingTicks, 21600);
  const again = director.declineOffer();
  assert.equal(again.ok, false);
  assert.equal(again.reason, CHALLENGE_DIRECTOR_REASONS.NO_OFFER);
  const revive = director.acceptOffer({ ...singleEligibleWorld('maternity'), rideRequestId: 'ride-x' });
  assert.equal(revive.ok, false);
  assert.equal(revive.reason, CHALLENGE_DIRECTOR_REASONS.INVALID_STATE);
});

test('second offer/instance requests are refused nominally without overwriting', () => {
  const world = singleEligibleWorld('maternity');
  const { director } = readyOffer(world);
  const first = director.readModel().activeOffer;
  const second = director.requestOffer(world);
  assert.equal(second.ok, false);
  assert.equal(second.reason, CHALLENGE_DIRECTOR_REASONS.OFFER_ALREADY_ACTIVE);
  assert.equal(second.offerId, first.offerId);
  assertCanonicalEqual(director.readModel().activeOffer, first);
  const accepted = director.acceptOffer({ ...world, rideRequestId: 'ride-real' });
  assert.equal(accepted.ok, true);
  const third = director.requestOffer(world);
  assert.equal(third.ok, false);
  assert.equal(third.reason, CHALLENGE_DIRECTOR_REASONS.INSTANCE_ALREADY_ACTIVE);
  assert.equal(director.acceptOffer({ ...world, rideRequestId: 'ride-real' }).duplicate, true);
});

/* -------------------------------------------------------------------------- */
/* Acceptance / lifecycle / world safety                                      */
/* -------------------------------------------------------------------------- */

test('offer never interrupts a passenger ride and acceptance requires a free taxi + real rideRequestId', () => {
  const world = singleEligibleWorld('maternity');
  const { director } = readyOffer(world);
  const offerBefore = director.readModel().activeOffer;
  const busyPassenger = makeWorld({
    ...world,
    passenger: { aboard: true, rideId: 'ride-live', rideRequestId: 'req-live' },
  });
  const passengerRefusal = director.acceptOffer(busyPassenger, { rideRequestId: 'ride-challenge' });
  assert.equal(passengerRefusal.ok, false);
  assert.equal(passengerRefusal.reason, CHALLENGE_DIRECTOR_REASONS.PASSENGER_ABOARD);
  assert.equal(passengerRefusal.rideCancelled, false);
  assert.equal(passengerRefusal.assignmentChanged, false);
  assert.equal(passengerRefusal.passengerMoved, false);
  assertCanonicalEqual(director.readModel().activeOffer, offerBefore);
  assert.equal(director.readModel().activeOffer.state, 'OFFERED');

  const busyDispatch = makeWorld({
    ...world,
    dispatchClaim: { requestId: 'req-claimed', assignmentId: 'assign-1' },
  });
  const dispatchRefusal = director.acceptOffer(busyDispatch, { rideRequestId: 'ride-challenge' });
  assert.equal(dispatchRefusal.ok, false);
  assert.equal(dispatchRefusal.reason, CHALLENGE_DIRECTOR_REASONS.TAXI_ASSIGNED);
  assertCanonicalEqual(director.readModel().activeOffer, offerBefore);

  const otherTaxi = makeWorld({ ...world, playerTaxiId: 'taxi-02' });
  const boundRefusal = director.acceptOffer(otherTaxi, { rideRequestId: 'ride-challenge' });
  assert.equal(boundRefusal.ok, false);
  assert.equal(boundRefusal.reason, CHALLENGE_DIRECTOR_REASONS.BOUND_TO_TAXI);
  assertCanonicalEqual(director.readModel().activeOffer, offerBefore);

  const selectOther = director.changeTaxi('taxi-02');
  assert.equal(selectOther.ok, false);
  assert.equal(selectOther.reason, CHALLENGE_DIRECTOR_REASONS.BOUND_TO_TAXI);
  const selectSame = director.changeTaxi(world.playerTaxiId);
  assert.equal(selectSame.ok, true);
  assert.equal(selectSame.reason, CHALLENGE_DIRECTOR_REASONS.UNCHANGED);
  assert.equal(selectSame.changed, false);

  const missingRideRequest = director.acceptOffer(world);
  assert.equal(missingRideRequest.ok, false);
  assert.equal(missingRideRequest.reason, CHALLENGE_DIRECTOR_REASONS.RIDE_REQUEST_REQUIRED);
  assertCanonicalEqual(director.readModel().activeOffer, offerBefore);

  const accepted = director.acceptOffer(world, { rideRequestId: 'ride-request-real-1' });
  assert.equal(accepted.ok, true, canonicalJSON(accepted));
  assert.equal(accepted.state, 'ACCEPTED');
  assert.equal(accepted.dispatchSuspended, true);
  assert.equal(accepted.rideRequestId, 'ride-request-real-1');
  assert.equal(accepted.pickupZoneId, 'zone-pickup');
  assert.equal(accepted.dropoffZoneId, accepted.instance.plan.zones[0].zoneId);
  assert.equal(accepted.instance.binding ?? accepted.instance.rideRequestId, 'ride-request-real-1');
  assert.equal(accepted.taxiId, world.playerTaxiId);
  assert.equal(accepted.rideCancelled, false);
  const duplicateAccept = director.acceptOffer(world, { rideRequestId: 'ride-request-real-1' });
  assert.equal(duplicateAccept.ok, true);
  assert.equal(duplicateAccept.duplicate, true);
  assert.equal(duplicateAccept.reason, CHALLENGE_DIRECTOR_REASONS.DUPLICATE);
  assert.equal(director.declineOffer().ok, false);
  assert.equal(director.evaluateInstance([]).reason, CHALLENGE_DIRECTOR_REASONS.INVALID_STATE);
  const activated = director.activateInstance();
  assert.equal(activated.ok, true);
  assert.equal(activated.state, 'ACTIVE');
  assert.equal(activated.dispatchSuspended, true);
  assert.equal(director.activateInstance().reason, CHALLENGE_DIRECTOR_REASONS.INVALID_STATE);
  assert.equal(director.changeTaxi('taxi-02').reason, CHALLENGE_DIRECTOR_REASONS.BOUND_TO_TAXI);
  assert.equal(director.changeTaxi('taxi-01').reason, CHALLENGE_DIRECTOR_REASONS.UNCHANGED);
});

test('accepted dropoff uses the first objective zone or the declared fallback', () => {
  const world = singleEligibleWorld('maternity', {
    fallbackDropoffZoneId: 'zone-fallback',
  });
  const { director, offered } = readyOffer(world);
  const accepted = director.acceptOffer({ ...world, rideRequestId: 'ride-1' });
  assert.equal(accepted.ok, true);
  assert.equal(accepted.dropoffZoneId, offered.plan.zones[0].zoneId);
  assert.notEqual(accepted.dropoffZoneId, 'zone-fallback');
});

test('setOffersEnabled(false) retracts only the visible offer and never touches an active instance', () => {
  const world = singleEligibleWorld('maternity');
  const { director } = readyOffer(world);
  const disabled = director.setOffersEnabled(false);
  assert.equal(disabled.ok, true);
  assert.equal(disabled.offersEnabled, false);
  assert.equal(disabled.retracted, true);
  assert.equal(disabled.state, 'EXPIRED');
  assert.equal(disabled.terminalReason, 'OFFERS_DISABLED');
  assert.equal(disabled.reaction.key, CHALLENGE_SYSTEM_REACTIONS.OFFERS_DISABLED.key);
  assert.equal(disabled.xpDelta, 0);
  assert.equal(disabled.rewardGranted, false);
  assert.equal(director.requestOffer(world).reason, CHALLENGE_DIRECTOR_REASONS.OFFERS_DISABLED);

  const active = createDirector();
  advanceTo(active.director, 1800);
  const offered = active.director.requestOffer(world);
  assert.equal(offered.ok, true);
  const accepted = active.director.acceptOffer({ ...world, rideRequestId: 'ride-active' });
  assert.equal(accepted.ok, true);
  active.director.activateInstance();
  const before = active.director.readModel().activeInstance;
  const disabledActive = active.director.setOffersEnabled(false);
  assert.equal(disabledActive.ok, true);
  assert.equal(disabledActive.retracted, false);
  assert.equal(disabledActive.activeInstanceUntouched, true);
  assertCanonicalEqual(active.director.readModel().activeInstance, before);
  assert.equal(active.director.readModel().activeInstance.state, 'ACTIVE');
});

test('evaluate lifecycle: incomplete keeps ACTIVE, invalid observations stay ACTIVE, complete settles once', () => {
  const world = singleEligibleWorld('maternity');
  const { director, progress } = readyOffer(world);
  const day = makeDay('2026-12-17');
  const accepted = director.acceptOffer({ ...world, rideRequestId: 'ride-real' });
  assert.equal(accepted.ok, true);
  director.activateInstance();
  const activatedTick = director.readModel().activeInstance.activatedAtTick;
  advanceTo(director, activatedTick + 30);
  const incomplete = director.evaluateInstance([], { calendarDay: day });
  assert.equal(incomplete.ok, true, canonicalJSON(incomplete));
  assert.equal(incomplete.status, 'INCOMPLETE');
  assert.equal(incomplete.state, 'ACTIVE');
  assert.equal(incomplete.progress, 0);
  assert.equal(director.readModel().activeInstance.verdict.status, 'INCOMPLETE');
  assert.equal(progress.entries.length, 0);

  const invalid = director.evaluateInstance([{ kind: 'DROPOFF', tick: activatedTick + 20, zoneId: 'zone-hospital', rideId: 'r', score: 10 }]);
  assert.equal(invalid.ok, false);
  assert.equal(invalid.reason, 'CALLER_SCORE_FIELD');
  assert.equal(director.readModel().activeInstance.state, 'ACTIVE');

  const missingCalendar = director.evaluateInstance([{
    kind: 'DROPOFF',
    tick: activatedTick + 29,
    zoneId: accepted.instance.plan.zones[0].zoneId,
    rideId: 'ride-real',
  }]);
  assert.equal(missingCalendar.ok, false);
  assert.equal(missingCalendar.reason, CHALLENGE_DIRECTOR_REASONS.CALENDAR_DAY_REQUIRED);
  assert.equal(director.readModel().activeInstance.state, 'ACTIVE');

  const completed = director.evaluateInstance([{
    kind: 'DROPOFF',
    tick: activatedTick + 29,
    zoneId: accepted.instance.plan.zones[0].zoneId,
    rideId: 'ride-real',
  }], { calendarDay: day });
  assert.equal(completed.ok, true, canonicalJSON(completed));
  assert.equal(completed.status, 'COMPLETED');
  assert.equal(completed.state, 'COMPLETED');
  assert.equal(completed.calendarOutcome, 'NEW_DAY');
  assert.equal(completed.reward.status, 'GRANTED');
  assert.equal(completed.rewardGranted, true);
  assert.equal(completed.rewardKey, 'challenge-reward(efficiency,2026-12-17)');
  assert.equal(completed.creditedMicroXp, 100 * XP_MICRO_PER_XP);
  assert.equal(completed.creditedXp, 100);
  assert.equal(completed.xpDelta, 100);
  assert.equal(progress.entries.length, 1);
  assert.equal(progress.entries[0].causeType, XP_CAUSE_TYPES.CHALLENGE);
  assert.equal(progress.entries[0].causeId, 'challenge-reward(efficiency,2026-12-17)');
  assert.equal(progress.xpBalance, 100 * XP_MICRO_PER_XP);
  assert.equal(completed.recordOutcome.comparison, 'BETTER');
  assert.equal(completed.recordOutcome.outcome, 'NEW_RECORD');
  assert.equal(completed.recordOutcome.updated, true);
  assert.equal(completed.record.recordKey, 'challenge-maternity-run@v1');
  assert.equal(completed.record.status, 'COMPLETED');
  assert.equal(completed.record.success, true);
  assert.equal(completed.record.verdictFingerprint, completed.verdictFingerprint);
  assert.equal(completed.reaction.key, 'challenge.maternity-run.success');
  assert.equal(completed.reaction.tone, 'CELEBRATION');
  assert.equal(completed.reaction.xpDelta, 0);
  assert.equal(completed.reaction.penalty, 'NONE');
  assert.equal(completed.xpStatement.includes('once'), true);
  assert.equal(completed.instance.dispatchSuspended, false);
  assert.equal(director.readModel().activeInstance, null);
  assert.equal(director.readModel().lastResult.state, 'COMPLETED');

  const duplicate = director.evaluateInstance([], { calendarDay: day });
  assert.equal(duplicate.ok, true);
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.reason, CHALLENGE_DIRECTOR_REASONS.DUPLICATE);
  assert.equal(duplicate.verdict.fingerprint, completed.verdict.fingerprint);
  assert.equal(duplicate.rewardKey, completed.rewardKey);
  assert.equal(progress.entries.length, 1);
  assert.equal(director.readModel().cooldownRemainingTicks, 21600);
});

test('failure and deadline expiry never produce negative XP and never create reward keys', () => {
  const world = singleEligibleWorld('maternity');
  const { director, progress } = readyOffer(world);
  const accepted = director.acceptOffer({ ...world, rideRequestId: 'ride-real' });
  assert.equal(accepted.ok, true);
  director.activateInstance();
  const plan = accepted.instance.plan;
  const failed = director.evaluateInstance([{
    kind: 'DEADLINE_EXPIRED',
    tick: plan.deadlineTick,
  }], { calendarDay: makeDay('2026-12-17') });
  assert.equal(failed.ok, true, canonicalJSON(failed));
  assert.equal(failed.state, 'FAILED');
  assert.equal(failed.terminalReason, 'DEADLINE_EXPIRED');
  assert.equal(failed.verdict.status, CHALLENGE_VERDICT_STATUSES.FAILED);
  assert.equal(failed.reward.status, 'SKIPPED');
  assert.equal(failed.reward.reason, 'NOT_COMPLETED');
  assert.equal(failed.rewardGranted, false);
  assert.equal(failed.rewardKey, null);
  assert.equal(failed.xpDelta, 0);
  assert.equal(failed.recordOutcome, null);
  assert.equal(failed.record, null);
  assert.equal(failed.reaction.key, 'challenge.maternity-run.failure');
  assert.equal(failed.reaction.tone, 'COMMISERATION');
  assert.equal(failed.reaction.xpDelta, 0);
  assert.equal(failed.xpStatement.includes('no XP'), true);
  assert.equal(progress.entries.length, 0);
  assert.equal(progress.xpBalance, 0);
  assert.equal(director.readModel().rewardKeys.length, 0);
  assert.equal(director.readModel().records.length, 0);
  assert.equal(director.readModel().lastResult.state, 'FAILED');
  assert.equal(director.readModel().cooldownRemainingTicks, 21600);

  const activeDirector = createDirector();
  advanceTo(activeDirector.director, 1800);
  const offer = activeDirector.director.requestOffer(world);
  assert.equal(offer.ok, true);
  activeDirector.director.acceptOffer({ ...world, rideRequestId: 'ride-deadline' });
  activeDirector.director.activateInstance();
  const deadlineTick = offer.plan.deadlineTick;
  activeDirector.director.advance(deadlineTick);
  assert.equal(activeDirector.director.readModel().activeInstance.state, 'ACTIVE');
  const expired = activeDirector.director.advance(deadlineTick + 1);
  assert.equal(expired.instanceFailed, true);
  assert.equal(expired.failedInstance.state, 'FAILED');
  assert.equal(expired.failedInstance.terminalReason, 'DEADLINE_EXPIRED');
  assert.equal(expired.failedInstance.verdictFingerprint.length, 16);
  assert.equal(expired.failedInstance.xpDelta, 0);
  assert.equal(expired.failedInstance.rewardGranted, false);
  assert.equal(activeDirector.progress.entries.length, 0);
  assert.equal(activeDirector.director.readModel().rewardKeys.length, 0);
  const duplicate = activeDirector.director.evaluateInstance([]);
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.verdict.fingerprint, expired.failedInstance.verdictFingerprint);
});

test('Chaos completion is xpEligible false, local record only, and never credits Academy XP', () => {
  const world = singleEligibleWorld('drift');
  const { director, progress } = readyOffer(world);
  const accepted = director.acceptOffer({ ...world, rideRequestId: 'ride-chaos' });
  assert.equal(accepted.ok, true);
  director.activateInstance();
  const plan = accepted.instance.plan;
  const activatedTick = director.readModel().activeInstance.activatedAtTick;
  advanceTo(director, activatedTick + 12);
  const driftSample = {
    kind: 'DRIFT_SAMPLE',
    tick: activatedTick + 6,
    zoneId: plan.zones[0].zoneId,
    speedMps: plan.thresholds.minSpeedMps + 2,
    yawRateRadS: plan.thresholds.minYawRateRadS + 0.2,
    slipAngleRad: plan.thresholds.minSlipAngleRad + 0.1,
    collisionImpulseNs: 0,
    durationTicks: plan.target,
  };
  const completed = director.evaluateInstance([driftSample], { calendarDay: makeDay('2026-12-17') });
  assert.equal(completed.ok, true, canonicalJSON(completed));
  assert.equal(completed.state, 'COMPLETED');
  assert.equal(completed.verdict.xpEligible, false);
  assert.equal(completed.reward.status, 'SKIPPED');
  assert.equal(completed.reward.reason, CHALLENGE_REWARD_SKIP_REASONS.LOCAL_RECORD_ONLY);
  assert.equal(completed.rewardGranted, false);
  assert.equal(completed.rewardKey, null);
  assert.equal(completed.creditedXp, 0);
  assert.equal(completed.xpDelta, 0);
  assert.equal(completed.recordOutcome.updated, true);
  assert.equal(completed.record.family, 'precision');
  assert.equal(completed.record.familyQuality.validDriftTicks >= plan.target, true);
  assert.equal(progress.entries.length, 0);
  assert.equal(progress.xpBalance, 0);
  assert.equal(director.readModel().rewardKeys.length, 0);
  assert.equal(completed.xpStatement.includes('Local record only'), true);
});

/* -------------------------------------------------------------------------- */
/* Rewards, calendar, records                                                 */
/* -------------------------------------------------------------------------- */

test('family/day reward pays once per family and day, then next day pays again for a new family', () => {
  const progress = createPlayerProgress({ playerId: 'player-1' });
  const day17 = makeDay('2026-12-17');
  const day18 = makeDay('2026-12-18');
  const ctx = createDirector({ progress });
  advanceTo(ctx.director, 1800);
  const first = completeMaternity(ctx, singleEligibleWorld('maternity'), day17);
  assert.equal(first.verdict.ok, true, canonicalJSON(first.verdict));
  assert.equal(first.verdict.reward.status, 'GRANTED');
  assert.equal(first.verdict.reward.creditedMicroXp, 100 * XP_MICRO_PER_XP);
  assert.equal(progress.entries.length, 1);

  advanceBy(ctx.director, CHALLENGE_DIRECTOR_TIMINGS.cooldownTicks);
  const second = completeMaternity(ctx, singleEligibleWorld('maternity'), day17);
  assert.equal(second.verdict.ok, true, canonicalJSON(second.verdict));
  assert.equal(second.verdict.reward.status, 'DUPLICATE');
  assert.equal(second.verdict.reward.reason, 'DUPLICATE');
  assert.equal(second.verdict.reward.creditedXp, 0);
  assert.equal(second.verdict.rewardKey, 'challenge-reward(efficiency,2026-12-17)');
  assert.equal(second.verdict.xpDelta, 0);
  assert.equal(progress.entries.length, 1);
  assert.equal(progress.xpBalance, 100 * XP_MICRO_PER_XP);

  // A second template in the same family on the same day also pays nothing.
  const sameDayProgress = createPlayerProgress({ playerId: 'player-1' });
  const sameDay = createDirector({ progress: sameDayProgress });
  advanceTo(sameDay.director, 1800);
  const m = completeMaternity(sameDay, singleEligibleWorld('maternity'), day17);
  assert.equal(m.verdict.reward.status, 'GRANTED');
  advanceBy(sameDay.director, CHALLENGE_DIRECTOR_TIMINGS.cooldownTicks + 100);
  const airportWorld = singleEligibleWorld('two-service', {
    zones: [
      { zoneId: 'zone-hospital', zoneType: 'HOSPITAL' },
      { zoneId: 'zone-terminal', zoneType: 'TERMINAL' },
    ],
  });
  const offer = sameDay.director.requestOffer(airportWorld);
  assert.equal(offer.ok, true, canonicalJSON(offer));
  assert.equal(offer.templateId, 'challenge-last-minute-airport');
  const acc = sameDay.director.acceptOffer({ ...airportWorld, rideRequestId: 'ride-air' });
  sameDay.director.activateInstance();
  const activatedTick = acc.acceptedAtTick;
  sameDay.director.advance(activatedTick + 50);
  const comp = sameDay.director.evaluateInstance([{
    kind: 'DROPOFF',
    tick: activatedTick + 40,
    zoneId: acc.instance.plan.zones[0].zoneId,
    rideId: 'ride-air',
  }], { calendarDay: day17 });
  assert.equal(comp.ok, true, canonicalJSON(comp));
  assert.equal(comp.reward.status, 'DUPLICATE');
  assert.equal(comp.reward.reason, 'DUPLICATE');
  assert.equal(comp.rewardKey, 'challenge-reward(efficiency,2026-12-17)');
  assert.equal(comp.xpDelta, 0);
  assert.equal(sameDayProgress.entries.length, 1);

  // Next day: an unrewarded family (exploration) pays once.
  const rollbackDirector = createDirector({ progress });
  advanceTo(rollbackDirector.director, 1800);
  const expDay17 = makeDay('2026-12-17');
  const expDay18 = makeDay('2026-12-18');
  const firstM = completeMaternity(rollbackDirector, singleEligibleWorld('maternity'), expDay17);
  assert.equal(firstM.verdict.ok, true);
  advanceBy(rollbackDirector.director, CHALLENGE_DIRECTOR_TIMINGS.cooldownTicks + 100);
  const world = singleEligibleWorld('two-service');
  const offerT = rollbackDirector.director.requestOffer(world);
  assert.equal(offerT.ok, true, canonicalJSON(offerT));
  assert.equal(offerT.templateId, 'challenge-toilet-sos');
  const accT = rollbackDirector.director.acceptOffer({ ...world, rideRequestId: 'ride-toilet' });
  assert.equal(accT.ok, true, canonicalJSON(accT));
  rollbackDirector.director.activateInstance();
  const act = accT.acceptedAtTick;
  rollbackDirector.director.advance(act + 40);
  const compT = rollbackDirector.director.evaluateInstance([{
    kind: 'DROPOFF',
    tick: act + 30,
    zoneId: accT.instance.plan.zones[0].zoneId,
    rideId: 'ride-toilet',
  }], { calendarDay: expDay18 });
  assert.equal(compT.ok, true, canonicalJSON(compT));
  assert.equal(compT.reward.status, 'GRANTED');
  assert.equal(compT.reward.reason, null);
  assert.equal(compT.rewardKey, 'challenge-reward(exploration,2026-12-18)');
  assert.equal(compT.creditedXp, 90);
  assert.equal(compT.calendarOutcome, 'NEW_DAY');
  assert.equal(progress.entries.length, 2);
  assert.equal(progress.xpBalance, 190 * XP_MICRO_PER_XP);
  assert.equal(progress.readModel().debits, 0);
});

test('calendar rollback and timezone moving backward never open a new credit; later day pays normally', () => {
  const progress = createPlayerProgress({ playerId: 'player-1' });
  const day17 = makeDay('2026-12-17');
  const day16 = makeDay('2026-12-16');
  const day18 = makeDay('2026-12-18');
  const ctx = createDirector({ progress });
  advanceTo(ctx.director, 1800);
  const m = completeMaternity(ctx, singleEligibleWorld('maternity'), day17);
  assert.equal(m.verdict.reward.status, 'GRANTED');
  ctx.director.advance(1800 + 21600 + 100);

  function findToiletSeed() {
    for (let seed = 1; seed <= 300; seed += 1) {
      const pool = ['challenge-maternity-run', 'challenge-toilet-sos'];
      const pick = pool[randomUint32(seed, 'challenge-director:offer-select', 0) % pool.length];
      if (pick === 'challenge-toilet-sos') return seed;
    }
    throw new Error('no seed');
  }
  const world = singleEligibleWorld('two-service');
  const toiletSeed = findToiletSeed();
  const offer = ctx.director.requestOffer(world, { seed: toiletSeed });
  assert.equal(offer.ok, true);
  assert.equal(offer.templateId, 'challenge-toilet-sos');
  const acc = ctx.director.acceptOffer({ ...world, rideRequestId: 'ride-rollback' });
  ctx.director.activateInstance();
  const activated = acc.acceptedAtTick;
  ctx.director.advance(activated + 30);
  const rollback = ctx.director.evaluateInstance([{
    kind: 'DROPOFF',
    tick: activated + 20,
    zoneId: acc.instance.plan.zones[0].zoneId,
    rideId: 'ride-rollback',
  }], { calendarDay: day16 });
  assert.equal(rollback.ok, true, canonicalJSON(rollback));
  assert.equal(rollback.state, 'COMPLETED');
  assert.equal(rollback.calendarOutcome, 'ROLLBACK');
  assert.equal(rollback.reward.status, 'SKIPPED');
  assert.equal(rollback.reward.reason, CHALLENGE_REWARD_SKIP_REASONS.ROLLBACK);
  assert.equal(rollback.rewardGranted, false);
  assert.equal(rollback.rewardKey, null);
  assert.equal(rollback.creditedXp, 0);
  assert.equal(rollback.xpDelta, 0);
  assert.equal(progress.entries.length, 1);
  assert.equal(ctx.director.readModel().calendar.highestObservedDate, '2026-12-17');
  assert.equal(rollback.recordOutcome.updated, true, 'local personal record still improves');

  // Now complete the same unrewarded family on a normal next day.
  ctx.director.advance(activated + 30 + 21600 + 100);
  const offer2 = ctx.director.requestOffer(world, { seed: toiletSeed });
  assert.equal(offer2.ok, true, canonicalJSON(offer2));
  const acc2 = ctx.director.acceptOffer({ ...world, rideRequestId: 'ride-rollback-2' });
  ctx.director.activateInstance();
  ctx.director.advance(acc2.acceptedAtTick + 25);
  const nextDay = ctx.director.evaluateInstance([{
    kind: 'DROPOFF',
    tick: acc2.acceptedAtTick + 15,
    zoneId: acc2.instance.plan.zones[0].zoneId,
    rideId: 'ride-rollback-2',
  }], { calendarDay: day18 });
  assert.equal(nextDay.ok, true, canonicalJSON(nextDay));
  assert.equal(nextDay.calendarOutcome, 'NEW_DAY');
  assert.equal(nextDay.reward.status, 'GRANTED');
  assert.equal(nextDay.rewardKey, 'challenge-reward(exploration,2026-12-18)');
  assert.equal(nextDay.creditedXp, 90);
  assert.equal(progress.entries.length, 2);

  // Timezone moving backward on the same local date is also a rollback.
  const tzProgress = createPlayerProgress({ playerId: 'player-1' });
  const tzCtx = createDirector({ progress: tzProgress });
  advanceTo(tzCtx.director, 1800);
  const athensDay = makeDay('2026-12-17', { timeZone: 'Europe/Athens', utcOffsetMinutes: 120 });
  const firstTz = completeMaternity(tzCtx, singleEligibleWorld('maternity'), athensDay);
  assert.equal(firstTz.verdict.reward.status, 'GRANTED');
  tzCtx.director.advance(1800 + 21600 + 100);
  const parisDay = makeDay('2026-12-17', { timeZone: 'Europe/Paris', utcOffsetMinutes: 60 });
  const offerTz = tzCtx.director.requestOffer(world, { seed: toiletSeed });
  assert.equal(offerTz.ok, true);
  const accTz = tzCtx.director.acceptOffer({ ...world, rideRequestId: 'ride-tz' });
  tzCtx.director.activateInstance();
  tzCtx.director.advance(accTz.acceptedAtTick + 20);
  const tzRollback = tzCtx.director.evaluateInstance([{
    kind: 'DROPOFF',
    tick: accTz.acceptedAtTick + 10,
    zoneId: accTz.instance.plan.zones[0].zoneId,
    rideId: 'ride-tz',
  }], { calendarDay: parisDay });
  assert.equal(tzRollback.ok, true, canonicalJSON(tzRollback));
  assert.equal(tzRollback.calendarOutcome, 'ROLLBACK');
  assert.equal(tzRollback.reward.reason, CHALLENGE_REWARD_SKIP_REASONS.ROLLBACK);
  assert.equal(tzRollback.xpDelta, 0);
  assert.equal(tzProgress.entries.length, 1);
  assert.equal(tzCtx.director.readModel().calendar.highestObservedDate, '2026-12-17');
});

test('personal records only improve on strictly better rank vectors and failures keep the best', () => {
  const world = singleEligibleWorld('maternity');
  const day = makeDay('2026-12-17');
  const { director, progress } = createDirector();
  advanceTo(director, 1800);
  const outcomes = [];
  const times = [100, 200, 100, 50];
  let current = 1800;
  for (const relative of times) {
    advanceTo(director, current, { paused: false });
    const res = completeMaternity({ director, progress }, world, day, relative);
    assert.equal(res.verdict.ok, true, canonicalJSON(res.verdict));
    outcomes.push({
      relative,
      comparison: res.verdict.recordOutcome.comparison,
      outcome: res.verdict.recordOutcome.outcome,
      updated: res.verdict.recordOutcome.updated,
      bestTime: res.verdict.record.relativeTimeTicks,
      bestRecord: director.getRecord('challenge-maternity-run', 1),
    });
    const lastCompleted = director.readModel().lastResult;
    current = lastCompleted.completedAtTick + 21600 + 1;
  }
  assert.deepEqual(outcomes.map((entry) => entry.outcome), [
    'NEW_RECORD', 'WORSE', 'EQUAL', 'NEW_RECORD',
  ]);
  assert.deepEqual(outcomes.map((entry) => entry.updated), [true, false, false, true]);
  assert.equal(outcomes[0].bestTime, 100);
  assert.equal(outcomes[1].bestTime, 100);
  assert.equal(outcomes[2].bestTime, 100);
  assert.equal(outcomes[3].bestTime, 50);
  assert.equal(progress.entries.length, 1, 'same family/day pays only once');

  // A later failure logs lastResult but leaves the best record untouched.
  const beforeBest = director.getRecord('challenge-maternity-run', 1);
  const advanceTick = current + 1800;
  director.advance(advanceTick);
  const offered = director.requestOffer(world);
  assert.equal(offered.ok, true, canonicalJSON(offered));
  const accepted = director.acceptOffer({ ...world, rideRequestId: 'ride-fail-after-best' });
  director.activateInstance();
  const failed = director.evaluateInstance([{
    kind: 'DEADLINE_EXPIRED',
    tick: accepted.instance.plan.deadlineTick,
  }], { calendarDay: day });
  assert.equal(failed.ok, true, canonicalJSON(failed));
  assert.equal(failed.state, 'FAILED');
  assert.equal(failed.recordOutcome, null);
  assertCanonicalEqual(director.getRecord('challenge-maternity-run', 1), beforeBest);
  assert.equal(director.readModel().lastResult.state, 'FAILED');
  assert.equal(director.readModel().lastResult.record, null);
  assert.equal(progress.entries.length, 1);
});

test('anti-repetition avoids the last 3 templates and history is capped at 24 entries / 4096 code units', () => {
  const world = makeWorld();
  const { director, routePort } = createDirector();
  advanceTo(director, 1800);
  const offeredTemplates = [];
  for (let index = 0; index < 26; index += 1) {
    const offered = director.requestOffer(world);
    assert.equal(offered.ok, true, `offer ${index}: ${canonicalJSON(offered)}`);
    if (offeredTemplates.length >= 3) {
      assert.equal(
        offeredTemplates.slice(-3).includes(offered.templateId),
        false,
        `offer ${index} repeated a recent template ${offered.templateId}`,
      );
    }
    offeredTemplates.push(offered.templateId);
    const declined = director.declineOffer();
    assert.equal(declined.ok, true);
    advanceBy(director, CHALLENGE_DIRECTOR_TIMINGS.cooldownTicks);
  }
  const model = director.readModel();
  assert.equal(model.history.length, 24);
  assert.equal(model.historyDropped, 2);
  assert.equal(model.counters.historyDropped, 2);
  assert.ok(model.historyCodeUnits > 0 && model.historyCodeUnits <= 4096);
  assert.equal(model.history.length + model.historyDropped, 26);
  assert.equal(routePort.calls.length, 26);
  assert.equal(model.history[model.history.length - 1].templateId, offeredTemplates[25]);
  assert.equal(model.schemaVersion, 'challenge-experience-v1');
  const panel = director.panelView();
  assert.equal(panel.schemaVersion, 'challenge-panel-v1');
  assert.equal(panel.actions.accept.enabled, false);
  assert.equal(panel.actions.tryAgain.enabled, false);
  assert.equal(panel.actions.continueDriving.enabled, true);
});

test('challenge director source imports only deterministic domain contracts and stays pure', async () => {
  // The full source guard lives at the end of this file; this small test keeps
  // the public read model contract explicit near the integration tests.
  const { director } = readyOffer(singleEligibleWorld('maternity'));
  const model = director.readModel();
  assert.equal(model.schemaVersion, 'challenge-experience-v1');
  assert.equal(model.activeOffer.state, 'OFFERED');
  const panel = director.panelView();
  assert.equal(panel.schemaVersion, 'challenge-panel-v1');
  assert.equal(panel.actions.accept.enabled, true);
  assert.equal(panel.actions.decline.enabled, true);
  assert.equal(panel.actions.tryAgain.enabled, false);
  assert.equal(panel.actions.tryAgain.disabledReason, CHALLENGE_DIRECTOR_REASONS.NO_ACTIVE_INSTANCE);
  assert.equal(panel.actions.continueDriving.enabled, true);
});

/* -------------------------------------------------------------------------- */
/* Retry and cancellation                                                     */
/* -------------------------------------------------------------------------- */

test('fast retry is allowed only after failure, creates a new identity/seed/attempt at zero XP and respects caps', () => {
  const world = singleEligibleWorld('maternity');
  const day = makeDay('2026-12-17');
  const { director, progress } = createDirector();
  advanceTo(director, 1800);
  const offered = director.requestOffer(world, { seed: 99 });
  assert.equal(offered.ok, true, canonicalJSON(offered));
  const firstSeed = offered.offer.seed;
  const firstInstanceId = offered.offer.instanceId;
  const firstOfferId = offered.offer.offerId;
  const activeFastRetry = challengeFastRetry(director, { world: { ...world, rideRequestId: 'ride-r1' } });
  assert.equal(activeFastRetry.ok, false);
  assert.equal(activeFastRetry.reason, CHALLENGE_DIRECTOR_REASONS.NOT_FAILED);
  assert.equal(activeFastRetry.retryAllowed, false);

  const accepted = director.acceptOffer({ ...world, rideRequestId: 'ride-r1' });
  director.activateInstance();
  const failed = director.evaluateInstance([{
    kind: 'DEADLINE_EXPIRED',
    tick: accepted.instance.plan.deadlineTick,
  }], { calendarDay: day });
  assert.equal(failed.ok, true);
  assert.equal(failed.state, 'FAILED');

  const retried = challengeFastRetry(director, { world: { ...world, rideRequestId: 'ride-r2' } });
  assert.equal(retried.ok, true, canonicalJSON(retried));
  assert.equal(retried.newIdentity, true);
  assert.equal(retried.state, 'ACTIVE');
  assert.equal(retried.xpDelta, 0);
  assert.equal(retried.rewardGranted, false);
  assert.equal(retried.attempt, 2);
  assert.notEqual(retried.instanceId, firstInstanceId);
  assert.notEqual(retried.offerId, firstOfferId);
  assert.notEqual(retried.seed, firstSeed);
  assert.equal(retried.rewardKey, 'challenge-reward(efficiency,2026-12-17)');
  assert.equal(retried.rewardIdentityRule, 'FAMILY_DAY');
  assert.equal(retried.previousInstanceId, firstInstanceId);
  assert.equal(retried.previousState, 'FAILED');
  assert.equal(director.readModel().activeInstance.attempt, 2);
  assert.equal(director.readModel().retainedAttempts.length, 1);
  assert.equal(director.readModel().retainedAttempts[0].state, 'FAILED');
  assert.equal(progress.entries.length, 0);

  // Complete the second attempt, then verify success refuses restart.
  const plan = retried.plan;
  advanceTo(director, retried.newAttempt.activatedAtTick + 40);
  const completed = director.evaluateInstance([{
    kind: 'DROPOFF',
    tick: retried.newAttempt.activatedAtTick + 30,
    zoneId: plan.zones[0].zoneId,
    rideId: 'ride-r2',
  }], { calendarDay: day });
  assert.equal(completed.ok, true, canonicalJSON(completed));
  assert.equal(completed.reward.status, 'GRANTED');
  const refused = challengeFastRetry(director, { world: { ...world, rideRequestId: 'ride-r3' } });
  assert.equal(refused.ok, false);
  assert.equal(refused.reason, CHALLENGE_DIRECTOR_REASONS.NOT_FAILED);
  assert.equal(refused.retryAllowed, false);
  assert.equal(refused.disabledReason, 'CHALLENGE_COMPLETED');
  const panel = director.panelView();
  assert.equal(panel.actions.tryAgain.enabled, false);
  assert.equal(panel.actions.tryAgain.disabledReason, CHALLENGE_DIRECTOR_REASONS.NOT_FAILED);
  assert.equal(panel.schemaVersion, 'challenge-panel-v1');
  assert.equal(progress.entries.length, 1);
});

test('attempt cap is 8 per template; exhaustion yields ATTEMPT_LIMIT on restart and new offers', () => {
  const world = singleEligibleWorld('maternity');
  const day = makeDay('2026-12-17');
  const { director, progress } = createDirector();
  advanceTo(director, 1800);
  for (let attempt = 1; attempt <= 8; attempt += 1) {
    let offered;
    if (attempt === 1) {
      offered = director.requestOffer(world);
    } else {
      const last = director.readModel().lastResult;
      // advance past cooldown using host ticks relative to current simulated tick
      director.advance(director.simulatedTick + 21600);
      offered = director.requestOffer(world);
    }
    assert.equal(offered.ok, true, canonicalJSON(offered));
    const accepted = director.acceptOffer({ ...world, rideRequestId: `ride-attempt-${attempt}` });
    assert.equal(accepted.ok, true);
    director.activateInstance();
    const failed = director.evaluateInstance([{
      kind: 'DEADLINE_EXPIRED',
      tick: accepted.instance.plan.deadlineTick,
    }], { calendarDay: day });
    assert.equal(failed.ok, true);
  }
  advanceBy(director, CHALLENGE_DIRECTOR_TIMINGS.cooldownTicks);
  const exhausted = director.requestOffer(world);
  assert.equal(exhausted.ok, false);
  assert.equal(exhausted.reason, CHALLENGE_DIRECTOR_REASONS.ATTEMPT_LIMIT);
  assert.equal(director.readModel().attemptsByTemplate['challenge-maternity-run'], 8);
  const fast = challengeFastRetry(director, { world: { ...world, rideRequestId: 'ride-too-many' } });
  assert.equal(fast.ok, false);
  assert.equal(fast.reason, CHALLENGE_DIRECTOR_REASONS.ATTEMPT_LIMIT);
  assert.equal(fast.retryAllowed, false);
  assert.equal(fast.newIdentity, false);
  assert.equal(fast.xpDelta, 0);
  assert.equal(director.declineOffer().ok, false);
  assert.equal(progress.entries.length, 0);
});

test('R restart cancels an active instance with RESTART and starts a new identity/seed/attempt', () => {
  const world = singleEligibleWorld('maternity');
  const { director, progress } = createDirector();
  advanceTo(director, 1800);
  const offer = director.requestOffer(world);
  assert.equal(offer.ok, true);
  const acc = director.acceptOffer({ ...world, rideRequestId: 'ride-restart-1' });
  assert.equal(acc.ok, true);
  director.activateInstance();
  advanceTo(director, 1900);
  const restart = director.restart({
    world: { ...world, rideRequestId: 'ride-restart-2' },
  });
  assert.equal(restart.ok, true, canonicalJSON(restart));
  assert.equal(restart.cancelledPrevious, true);
  assert.equal(restart.cancellationReason, 'RESTART');
  assert.equal(restart.previousInstanceId, acc.instanceId);
  assert.equal(restart.previousState, 'ACTIVE');
  assert.equal(restart.previousOutcome, 'CANCELLED');
  assert.equal(restart.newIdentity, true);
  assert.equal(restart.state, 'ACTIVE');
  assert.equal(restart.xpDelta, 0);
  assert.equal(restart.attempt, 2);
  assert.notEqual(restart.instanceId, acc.instanceId);
  const retained = director.readModel().retainedAttempts;
  assert.equal(retained.length, 1);
  assert.equal(retained[0].state, 'CANCELLED');
  assert.equal(retained[0].terminalReason, 'RESTART');
  assert.equal(retained[0].reward.reason, 'NOT_COMPLETED');
  assert.equal(retained[0].reaction.key, CHALLENGE_SYSTEM_REACTIONS.CANCELLED.key);
  assert.equal(retained[0].dispatchSuspended, false);
  assert.equal(progress.entries.length, 0);
  assert.equal(director.readModel().activeInstance.instanceId, restart.instanceId);
});

test('city reset, session leave and explicit cancellation close active instances without XP', () => {
  const world = singleEligibleWorld('maternity');
  const day = makeDay('2026-12-17');
  for (const [kind, overrides, expectedReason] of [
    ['worldEpoch', { worldEpoch: 2 }, 'SCENARIO_RESET'],
    ['sessionId', { sessionId: 'session-other' }, 'SESSION_LEFT'],
    ['sessionKind', { sessionKind: 'CHAOS' }, 'SESSION_LEFT'],
  ]) {
    const { director, progress } = createDirector();
    advanceTo(director, 1800);
    director.requestOffer(world);
    director.acceptOffer({ ...world, rideRequestId: `ride-${kind}` });
    director.activateInstance();
    const res = director.advance(1850, { world: makeWorld({ ...overrides }) });
    assert.equal(res.ok, true, canonicalJSON(res));
    assert.equal(res.worldChange.changed, true);
    assert.equal(res.worldChange.instanceCancelled.terminalReason, expectedReason);
    assert.equal(res.worldChange.instanceCancelled.state, 'CANCELLED');
    assert.equal(res.worldChange.instanceCancelled.xpDelta, 0);
    assert.equal(res.worldChange.instanceCancelled.rewardGranted, false);
    assert.equal(progress.entries.length, 0);
    assert.equal(director.readModel().activeInstance, null);
    assert.equal(director.readModel().lastResult.state, 'CANCELLED');
    assert.equal(director.readModel().lastResult.reaction.key, CHALLENGE_SYSTEM_REACTIONS.CANCELLED.key);
  }
  const { director, progress } = createDirector();
  advanceTo(director, 1800);
  director.requestOffer(world);
  director.acceptOffer({ ...world, rideRequestId: 'ride-cancel' });
  director.activateInstance();
  const cancelled = director.cancelInstance('SCENARIO_RESET');
  assert.equal(cancelled.ok, true);
  assert.equal(cancelled.state, 'CANCELLED');
  assert.equal(cancelled.terminalReason, 'SCENARIO_RESET');
  assert.equal(cancelled.xpDelta, 0);
  assert.equal(cancelled.rewardGranted, false);
  assert.equal(cancelled.rewardKey, null);
  assert.equal(progress.entries.length, 0);
  assert.equal(director.cancelInstance('SCENARIO_RESET').ok, false);
});

/* -------------------------------------------------------------------------- */
/* Reactions                                                                  */
/* -------------------------------------------------------------------------- */

function makeEvictionCatalog() {
  const templates = clone(V1_CHALLENGE_CATALOG.templates);
  const base = templates.find((template) => template.templateId === 'challenge-toilet-sos');
  for (let index = 0; index < 8; index += 1) {
    const extra = clone(base);
    extra.templateId = `challenge-extra-${index}`;
    extra.title = `Extra SOS ${index}`;
    extra.objectiveSignature = `TIMED_DROPOFF:EXTRA_SOS_${index}`;
    extra.dialogueKeys = {
      offer: { ...extra.dialogueKeys.offer, key: `challenge.extra-${index}.offer` },
      progress: { ...extra.dialogueKeys.progress, key: `challenge.extra-${index}.progress` },
      success: { ...extra.dialogueKeys.success, key: `challenge.extra-${index}.success` },
      failure: { ...extra.dialogueKeys.failure, key: `challenge.extra-${index}.failure` },
      filmingPremise: 'INTERNAL_REPLAY',
      socialUpload: false,
    };
    templates.push(extra);
  }
  const validated = validateChallengeCatalog({
    schemaVersion: CHALLENGE_TEMPLATES_SCHEMA_VERSION,
    catalogId: 'challenge-catalog-v1',
    templates,
  });
  assert.equal(validated.ok, true, canonicalJSON(validated));
  return validated.catalog;
}

test('reward keys cap at 64 oldest-first with counter while the XP ledger still deduplicates', () => {
  const catalog = makeEvictionCatalog();
  const progress = createPlayerProgress({ playerId: 'player-1' });
  const { director } = createDirector({ progress, options: { catalog } });
  const world = singleEligibleWorld('toilet');
  advanceTo(director, 1800);
  const days = [];
  for (let index = 0; index < 65; index += 1) {
    const day = addDays('2026-12-17', index);
    days.push(day);
    const offered = director.requestOffer(world);
    assert.equal(offered.ok, true, `offer ${index}: ${canonicalJSON(offered)}`);
    const accepted = director.acceptOffer({ ...world, rideRequestId: `ride-cap-${index}` });
    assert.equal(accepted.ok, true, canonicalJSON(accepted));
    director.activateInstance();
    const activatedTick = accepted.acceptedAtTick;
    director.advance(activatedTick + 11);
    const completed = director.evaluateInstance([{
      kind: 'DROPOFF',
      tick: activatedTick + 10,
      zoneId: accepted.instance.plan.zones[0].zoneId,
      rideId: `ride-cap-${index}`,
    }], { calendarDay: makeDay(day) });
    assert.equal(completed.ok, true, `complete ${index}: ${canonicalJSON(completed)}`);
    assert.equal(completed.reward.status, 'GRANTED');
    assert.equal(completed.rewardKey, `challenge-reward(exploration,${day})`);
    advanceBy(director, CHALLENGE_DIRECTOR_TIMINGS.cooldownTicks + 1);
  }
  const model = director.readModel();
  assert.equal(model.rewardKeys.length, 64);
  assert.equal(model.rewardKeysEvicted, 1);
  assert.equal(model.counters.rewardKeysEvicted, 1);
  assert.equal(director.getRewardKey(`challenge-reward(exploration,${days[0]})`), null);
  assert.ok(director.getRewardKey(`challenge-reward(exploration,${days[64]})`));
  assert.equal(progress.entries.length, 65);
  assert.equal(progress.xpBalance, 65 * 90 * XP_MICRO_PER_XP);

  // Reloading with the real ledger after eviction still deduplicates the old
  // family/day identity and never credits XP twice.
  const reload = createDirector({ progress, options: { catalog } });
  advanceTo(reload.director, 1800);
  const offered = reload.director.requestOffer(world);
  assert.equal(offered.ok, true, canonicalJSON(offered));
  const accepted = reload.director.acceptOffer({ ...world, rideRequestId: 'ride-reload-dup' });
  reload.director.activateInstance();
  reload.director.advance(accepted.acceptedAtTick + 11);
  const duplicate = reload.director.evaluateInstance([{
    kind: 'DROPOFF',
    tick: accepted.acceptedAtTick + 10,
    zoneId: accepted.instance.plan.zones[0].zoneId,
    rideId: 'ride-reload-dup',
  }], { calendarDay: makeDay(days[0]) });
  assert.equal(duplicate.ok, true, canonicalJSON(duplicate));
  assert.equal(duplicate.reward.status, 'DUPLICATE');
  assert.equal(duplicate.reward.reason, 'DUPLICATE');
  assert.equal(duplicate.reward.creditedXp, 0);
  assert.equal(duplicate.xpDelta, 0);
  assert.equal(progress.entries.length, 65);
  assert.equal(progress.xpBalance, 65 * 90 * XP_MICRO_PER_XP);
  assert.equal(reload.director.readModel().rewardKeys.length, 1);
  assert.equal(
    reload.director.getRewardKey(`challenge-reward(exploration,${days[0]})`).status,
    'DUPLICATE',
  );
});

test('records are keyed by templateId and templateVersion and snapshots bind to the catalog', () => {
  const templates = clone(V1_CHALLENGE_CATALOG.templates);
  const maternity = templates.find((template) => template.templateId === 'challenge-maternity-run');
  maternity.version = 2;
  const validated = validateChallengeCatalog({
    schemaVersion: CHALLENGE_TEMPLATES_SCHEMA_VERSION,
    catalogId: 'challenge-catalog-v1',
    templates,
  });
  assert.equal(validated.ok, true, canonicalJSON(validated));
  const routePort = makeRoutePort();
  const progress = createPlayerProgress({ playerId: 'player-1' });
  const director = createChallengeDirector({
    playerId: 'player-1',
    seed: 20261217,
    catalog: validated.catalog,
    routePort,
    progress,
  });
  advanceTo(director, 1800);
  const day = makeDay('2026-12-17');
  const world = singleEligibleWorld('maternity');
  const offered = director.requestOffer(world);
  assert.equal(offered.ok, true, canonicalJSON(offered));
  assert.equal(offered.offer.templateVersion, 2);
  const accepted = director.acceptOffer({ ...world, rideRequestId: 'ride-v2' });
  assert.equal(accepted.ok, true);
  director.activateInstance();
  director.advance(accepted.acceptedAtTick + 30);
  const completed = director.evaluateInstance([{
    kind: 'DROPOFF',
    tick: accepted.acceptedAtTick + 20,
    zoneId: accepted.instance.plan.zones[0].zoneId,
    rideId: 'ride-v2',
  }], { calendarDay: day });
  assert.equal(completed.ok, true, canonicalJSON(completed));
  assert.equal(completed.recordOutcome.recordKey, 'challenge-maternity-run@v2');
  assert.equal(completed.record.templateVersion, 2);
  assert.equal(director.getRecord('challenge-maternity-run', 2).recordKey, 'challenge-maternity-run@v2');
  assert.equal(director.getRecord('challenge-maternity-run', 1), null);
  const snapshot = director.snapshot();
  assert.equal(validateChallengeDirectorSnapshot(snapshot, { catalog: validated.catalog }).ok, true);
  assert.equal(validateChallengeDirectorSnapshot(snapshot).ok, false, 'default V1 catalog mismatch is refused');
  const restored = createChallengeDirector({
    playerId: 'player-1',
    seed: 20261217,
    catalog: validated.catalog,
    routePort,
    progress: createPlayerProgress({ playerId: 'player-1' }),
  });
  assert.equal(restored.restore(snapshot).ok, true);
  assert.equal(restored.getRecord('challenge-maternity-run', 2).relativeTimeTicks, 30);
});

test('reactions are deterministic, bounded, penalty-free and parser rejects forged or toxic lines', () => {
  const world = singleEligibleWorld('maternity');
  const { director } = readyOffer(world);
  const declined = director.declineOffer();
  const reaction = declined.reaction;
  assert.equal(reaction.xpDelta, 0);
  assert.equal(reaction.penalty, 'NONE');
  assert.equal(reaction.text.length <= 240, true);
  assert.equal(parseChallengeReaction(reaction).ok, true);
  assert.equal(declined.reaction.key, CHALLENGE_SYSTEM_REACTIONS.DECLINED.key);
  assert.equal(declined.reaction.tone, 'NEUTRAL');
  assert.equal(Object.isFrozen(reaction), true);

  const wrongTone = { ...reaction, tone: 'CELEBRATION' };
  assert.equal(parseChallengeReaction(wrongTone).reason, CHALLENGE_DIRECTOR_REASONS.WRONG_TONE);
  const inventedText = { ...reaction, text: 'A new invented line for you.' };
  assert.equal(parseChallengeReaction(inventedText).reason, CHALLENGE_DIRECTOR_REASONS.INVENTED_REACTION);
  const inventedKey = { ...reaction, key: 'challenge.system.madeUp' };
  assert.equal(parseChallengeReaction(inventedKey).reason, CHALLENGE_DIRECTOR_REASONS.INVENTED_REACTION);
  const xpPromise = { ...reaction, text: 'You will lose 50 XP for declining.' };
  assert.equal(parseChallengeReaction(xpPromise).reason, CHALLENGE_DIRECTOR_REASONS.XP_LOSS_PROMISE);
  const upload = { ...reaction, text: 'Upload this run to social media for views.' };
  assert.equal(parseChallengeReaction(upload).reason, CHALLENGE_DIRECTOR_REASONS.EXTERNAL_UPLOAD_PROMISE);
  const insult = { ...reaction, text: 'You are an idiot for declining.' };
  assert.equal(parseChallengeReaction(insult).reason, CHALLENGE_DIRECTOR_REASONS.INSULT);
  const tooLong = { ...reaction, text: 'A'.repeat(241) };
  assert.equal(parseChallengeReaction(tooLong).reason, CHALLENGE_DIRECTOR_REASONS.REACTION_TOO_LONG);
  const penalty = { ...reaction, xpDelta: -5 };
  assert.equal(parseChallengeReaction(penalty).ok, false);
  const wrongPenalty = { ...reaction, penalty: 'XP_LOSS' };
  assert.equal(parseChallengeReaction(wrongPenalty).ok, false);

  const templateReaction = {
    key: 'challenge.maternity-run.success',
    text: 'You reached the hospital.',
    tone: 'CELEBRATION',
    effect: 'CELEBRATION',
    xpDelta: 0,
    penalty: 'NONE',
    templateId: 'challenge-maternity-run',
    line: 'success',
    observationEvent: 'DROPOFF',
  };
  assert.equal(parseChallengeReaction(templateReaction).ok, true);
  assert.equal(parseChallengeReaction({ ...templateReaction, tone: 'SHRUG' }).reason, CHALLENGE_DIRECTOR_REASONS.WRONG_TONE);
  assert.equal(parseChallengeReaction({ ...templateReaction, templateId: null }).reason, CHALLENGE_DIRECTOR_REASONS.INVENTED_REACTION);

  const forbiddenStrings = [
    /\byou\s+(?:will\s+)?lose\s+\d*\s*xp\b/i,
    /\bxp\s+(?:penalty|loss|deduction)\b/i,
  ];
  const model = director.readModel();
  for (const candidate of [declined.xpStatement, declined.reaction.text, model.lastResult.xpStatement]) {
    assert.equal(typeof candidate, 'string');
    for (const pattern of forbiddenStrings) assert.equal(pattern.test(candidate), false, candidate);
  }
});

/* -------------------------------------------------------------------------- */
/* Snapshots and determinism                                                  */
/* -------------------------------------------------------------------------- */

test('snapshot/restore preserves identity, remaining time, verdict fingerprint, records and reward', () => {
  const world = singleEligibleWorld('maternity');
  const day = makeDay('2026-12-17');
  const { director, progress, routePort } = createDirector();
  advanceTo(director, 1800);
  const offered = director.requestOffer(world);
  assert.equal(offered.ok, true);
  const accepted = director.acceptOffer({ ...world, rideRequestId: 'ride-snapshot' });
  director.activateInstance();
  advanceTo(director, 1875);
  const modelBefore = director.readModel();
  assert.equal(modelBefore.activeInstance.remainingTicks, accepted.instance.deadlineTick - 1875);
  const snapshot = director.snapshot();
  const snapshotCanonical = canonicalJSON(snapshot);
  assert.equal(validateChallengeDirectorSnapshot(snapshot).ok, true);
  assert.equal(validateChallengeDirectorSnapshot(snapshot, {
    directorId: 'player-1', playerId: 'player-1', seed: 20261217,
  }).ok, true);

  const restoredCtx = createDirector({ routePort, progress });
  assert.equal(restoredCtx.director.restore(snapshot).ok, true);
  assertCanonicalEqual(restoredCtx.director.readModel(), modelBefore);
  assertCanonicalEqual(restoredCtx.director.snapshot(), snapshot);
  assert.equal(restoredCtx.director.readModel().activeInstance.remainingTicks, modelBefore.activeInstance.remainingTicks);
  assert.equal(restoredCtx.director.simulatedTick, 1875);

  // Remaining simulated time continues from the restored deadline.
  restoredCtx.director.advance(1876);
  assert.equal(
    restoredCtx.director.readModel().activeInstance.remainingTicks,
    accepted.instance.deadlineTick - 1876,
  );
  const completed = restoredCtx.director.evaluateInstance([{
    kind: 'DROPOFF',
    tick: 1900,
    zoneId: accepted.instance.plan.zones[0].zoneId,
    rideId: 'ride-snapshot',
  }], { calendarDay: day });
  assert.equal(completed.ok, true, canonicalJSON(completed));
  assert.equal(completed.reward.status, 'GRANTED');
  assert.equal(completed.rewardKey, 'challenge-reward(efficiency,2026-12-17)');
  assert.equal(progress.entries.length, 1);

  // Terminal snapshot restores the verdict fingerprint, record and reward identity.
  const terminalSnapshot = restoredCtx.director.snapshot();
  const finalBefore = restoredCtx.director.readModel();
  const restoredTerminal = createDirector({
    routePort: makeRoutePort(),
    progress: createPlayerProgress({ playerId: 'player-1' }),
  });
  const restoreTerminal = restoredTerminal.director.restore(terminalSnapshot);
  assert.equal(restoreTerminal.ok, true, canonicalJSON(restoreTerminal));
  assertCanonicalEqual(restoredTerminal.director.readModel(), finalBefore);
  assert.equal(
    restoredTerminal.director.readModel().lastResult.verdictFingerprint,
    completed.verdictFingerprint,
  );
  assert.equal(
    restoredTerminal.director.readModel().lastResult.rewardKey,
    'challenge-reward(efficiency,2026-12-17)',
  );
  const duplicate = restoredTerminal.director.evaluateInstance([], { calendarDay: day });
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.verdict.fingerprint, completed.verdictFingerprint);
  assert.equal(duplicate.rewardKey, 'challenge-reward(efficiency,2026-12-17)');
  assert.equal(restoredTerminal.progress.entries.length, 0, 'restore never re-credits XP');
  assert.equal(canonicalJSON(snapshot), snapshotCanonical);
});

test('forged/tampered snapshots are refused with SNAPSHOT_INVALID and leave state unchanged', () => {
  const world = singleEligibleWorld('maternity');
  const day = makeDay('2026-12-17');
  const { director, progress, routePort } = createDirector();
  advanceTo(director, 1800);
  director.requestOffer(world);
  director.acceptOffer({ ...world, rideRequestId: 'ride-forge' });
  director.activateInstance();
  advanceTo(director, 1860);
  director.evaluateInstance([{
    kind: 'DROPOFF',
    tick: 1850,
    zoneId: director.readModel().activeInstance.plan.zones[0].zoneId,
    rideId: 'ride-forge',
  }], { calendarDay: day });
  const good = director.snapshot();
  const modelBefore = director.readModel();
  const target = createDirector({ routePort, progress });
  advanceTo(target.director, 100);

  const tamperedCases = [];
  // Plain tamper without re-stamping.
  const plain = clone(good);
  plain.simulatedTick += 1;
  tamperedCases.push({ label: 'tick edit', snapshot: plain });
  // Re-stamped tick/deadline tamper caught by derived remaining time.
  const tick = clone(good);
  tick.retainedAttempts[0].remainingTicks = 5;
  tick.snapshotDigest = challengeDirectorSnapshotDigest(tick);
  tamperedCases.push({ label: 'stale derived remaining', snapshot: tick });
  // Re-stamped record rank mismatch and record without success.
  const badRank = clone(good);
  badRank.records[0].rankVector = [1, 0, 0, 0];
  badRank.snapshotDigest = challengeDirectorSnapshotDigest(badRank);
  tamperedCases.push({ label: 'rank mismatch', snapshot: badRank });
  const noSuccess = clone(good);
  noSuccess.records[0].success = false;
  noSuccess.snapshotDigest = challengeDirectorSnapshotDigest(noSuccess);
  tamperedCases.push({ label: 'record without success', snapshot: noSuccess });
  const badReward = clone(good);
  badReward.rewardKeys[0].creditedMicroXp = 1;
  badReward.rewardKeys[0].creditedXp = 0.000001;
  badReward.rewardKeys[0].xpDelta = 0.000001;
  badReward.snapshotDigest = challengeDirectorSnapshotDigest(badReward);
  tamperedCases.push({ label: 'bad reward row', snapshot: badReward });
  // Foreign identity/catalog.
  const foreign = clone(good);
  foreign.playerId = 'someone-else';
  foreign.snapshotDigest = challengeDirectorSnapshotDigest(foreign);
  tamperedCases.push({ label: 'foreign identity', snapshot: foreign, identityCheck: true });
  const badVersion = clone(good);
  badVersion.directorVersion = 'other-version';
  badVersion.snapshotDigest = challengeDirectorSnapshotDigest(badVersion);
  tamperedCases.push({ label: 'version mismatch', snapshot: badVersion });

  for (const testCase of tamperedCases) {
    const res = target.director.restore(testCase.snapshot);
    assert.equal(res.ok, false, `${testCase.label}: ${canonicalJSON(res)}`);
    assert.equal(res.reason, CHALLENGE_DIRECTOR_REASONS.SNAPSHOT_INVALID, testCase.label);
    assert.equal(res.restored, false);
    if (testCase.identityCheck) {
      assert.equal(
        validateChallengeDirectorSnapshot(testCase.snapshot, { playerId: 'player-1' }).ok,
        false,
        testCase.label,
      );
    } else {
      assert.equal(validateChallengeDirectorSnapshot(testCase.snapshot).ok, false, testCase.label);
    }
  }
  assertCanonicalEqual(director.readModel(), modelBefore);

  // Active offer remaining time is derived and tampering is rejected.
  const activeCtx = createDirector();
  advanceTo(activeCtx.director, 1800);
  const activeOfferResult = activeCtx.director.requestOffer(world);
  assert.equal(activeOfferResult.ok, true);
  const activeSnapshot = activeCtx.director.snapshot();
  assert.equal(validateChallengeDirectorSnapshot(activeSnapshot).ok, true);
  const tamperedActive = clone(activeSnapshot);
  tamperedActive.activeOffer.remainingTicks = 1234;
  tamperedActive.snapshotDigest = challengeDirectorSnapshotDigest(tamperedActive);
  assert.equal(target.director.restore(tamperedActive).reason, CHALLENGE_DIRECTOR_REASONS.SNAPSHOT_INVALID);
  assert.equal(validateChallengeDirectorSnapshot(tamperedActive).ok, false);
  const activeRestored = createDirector();
  const restoreActive = activeRestored.director.restore(activeSnapshot);
  assert.equal(restoreActive.ok, true, canonicalJSON(restoreActive));
  assertCanonicalEqual(activeRestored.director.readModel(), activeCtx.director.readModel());
  assert.equal(activeRestored.director.readModel().activeOffer.remainingTicks, 5400);

  // A valid earlier snapshot cannot roll a progressed director backwards.
  const staleDirector = createDirector({ routePort, progress });
  advanceTo(staleDirector.director, 2000);
  const staleModel = staleDirector.director.readModel();
  const staleRefusal = staleDirector.director.restore(good);
  assert.equal(staleRefusal.ok, false);
  assert.equal(staleRefusal.reason, CHALLENGE_DIRECTOR_REASONS.SNAPSHOT_INVALID);
  assert.equal(staleRefusal.restored, false);
  assertCanonicalEqual(staleDirector.director.readModel(), staleModel);

  // Restoring a valid snapshot with a mismatched constructor identity fails.
  const otherPlayer = createChallengeDirector({
    playerId: 'other-player', seed: 20261217, routePort, progress,
  });
  const wrongIdentity = otherPlayer.restore(good);
  assert.equal(wrongIdentity.ok, false);
  assert.equal(wrongIdentity.reason, CHALLENGE_DIRECTOR_REASONS.SNAPSHOT_INVALID);
  assert.equal(otherPlayer.readModel().lastResult, null);
});

test('deterministic scripted scenario replays byte-identically with no route probes in advance', () => {
  const run = () => {
    const fixture = createFixture({ seed: 'director-replay', tick: 0 });
    const routePort = makeRoutePort();
    const progress = createPlayerProgress({ playerId: 'player-replay' });
    const director = createChallengeDirector({
      playerId: 'player-replay',
      seed: 424242,
      routePort,
      progress,
    });
    const world = singleEligibleWorld('maternity');
    let hostTick = 0;
    runTicks(CHALLENGE_DIRECTOR_TIMINGS.initialOfferDelayTicks, (tick) => {
      hostTick = tick + 1;
    }, { tick: 0 });
    advanceTo(director, hostTick);
    assert.equal(routePort.calls.length, 0, 'advance does not probe routes');
    const offered = director.requestOffer(world);
    assert.equal(offered.ok, true, canonicalJSON(offered));
    const accepted = director.acceptOffer({ ...world, rideRequestId: 'ride-replay' });
    director.activateInstance();
    const plan = accepted.instance.plan;
    fixture.advance(120);
    director.advance(hostTick + 120);
    const day = makeDay('2026-12-17');
    const completed = director.evaluateInstance([{
      kind: 'DROPOFF',
      tick: hostTick + 100,
      zoneId: plan.zones[0].zoneId,
      rideId: 'ride-replay',
    }], { calendarDay: day });
    assert.equal(completed.ok, true, canonicalJSON(completed));
    const result = {
      model: director.readModel(),
      snapshot: director.snapshot(),
      progress: progress.readModel(),
      routeCalls: routePort.calls.length,
      fixtureTick: fixture.tick,
    };
    return result;
  };
  const first = assertDeterministic(run, 'challenge director replay');
  assert.equal(first.routeCalls, 1);
  assert.equal(first.fixtureTick, 120);
  assert.equal(first.model.lastResult.state, 'COMPLETED');
  assert.equal(first.progress.entries.length, 1);
});

/* -------------------------------------------------------------------------- */
/* Pure source guard                                                          */
/* -------------------------------------------------------------------------- */

test('challenge director module is pure and imports only deterministic domain contracts', async () => {
  const source = await readFile(new URL('../src/sim/challenge-director.js', import.meta.url), 'utf8');
  const code = source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .filter((line) => !line.trim().startsWith('//'))
    .join('\n');
  for (const pattern of [
    /\bDate\b/, /\bperformance\b/, /Math\.random/, /\bsetTimeout\b/, /\bsetInterval\b/,
    /\brequestAnimationFrame\b/, /\bwindow\s*[.[]/, /\bdocument\b/, /\bnavigator\b/,
    /\blocalStorage\b/, /\bTHREE\b/, /\bWebGL\b/, /\brenderer\b/, /\bHUD\b/,
  ]) {
    assert.equal(pattern.test(code), false, `unexpected forbidden token ${pattern}`);
  }
  const importPaths = [...source.matchAll(/from\s+['"]([^'"]+)['"]/g)].map((match) => match[1]);
  assert.deepEqual(importPaths, [
    './events.js',
    './challenges.js',
    './daily.js',
    './fleet-registry.js',
    './progress.js',
  ]);
});
