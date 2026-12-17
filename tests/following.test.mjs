/**
 * Deterministic tests for PBI 303: cruise targets, following policy and
 * longitudinal control (120 Hz).
 *
 * Covers profile parameter reading, cruise target formulas/ceilings/behavior
 * gating, following headway vs minimum gap separation, queue standstill
 * preference, current-snapshot leader changes, four-key profile differences,
 * longitudinal control law, jerk, reaction delay boundaries, 12-tick target
 * hold window, technical limits, reverse inhibition, neutral fail-closed
 * diagnostics, determinism and frozen immutable outputs.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  V1_PARAMETER_KEYS,
  getParameter,
} from '../src/sim/parameters.js';
import { sealProfileVersionRecord } from '../src/sim/profiles.js';
import {
  CRUISE_PARAMETER_KEYS,
  CRUISE_TARGET_REASON,
  CRUISE_TARGET_STATUS,
  CRUISE_TARGETS_DEFAULTS,
  CRUISE_TARGETS_VERSION,
  evaluateCruiseTarget,
  readCruiseParameters,
} from '../src/sim/autonomy/cruise-targets.js';
import {
  FOLLOWING_DEFAULTS,
  FOLLOWING_PARAMETER_KEYS,
  FOLLOWING_REASON,
  FOLLOWING_VERSION,
  evaluateFollowing,
  readFollowingParameters,
} from '../src/sim/autonomy/following.js';
import {
  LONGITUDINAL_DEFAULTS,
  LONGITUDINAL_DIAGNOSTIC,
  LONGITUDINAL_PARAMETER_KEYS,
  LONGITUDINAL_REASON,
  LONGITUDINAL_SERVICE_BRAKE_MPS2,
  LONGITUDINAL_VERSION,
  createLongitudinalController,
  readLongitudinalParameters,
} from '../src/sim/autonomy/longitudinal.js';
import {
  assertCanonicalEqual,
  assertClose,
  assertDeterministic,
  canonicalClone,
} from './helpers/index.mjs';

const SESSION = 'session-303';
const PROFILE_ID = 'profile-303';
const PROFILE_VERSION = 'v1';
const FULL_COMPLETENESS = Object.freeze({
  vehicles: true,
  intent: true,
  distances: true,
  obstacles: true,
  zones: true,
  signals: true,
  priority: true,
});

function makeProfile(overrides = {}, options = {}) {
  const parameters = {};
  for (const key of V1_PARAMETER_KEYS) parameters[key] = getParameter(key).default;
  Object.assign(parameters, overrides);
  return {
    profileId: options.profileId ?? PROFILE_ID,
    versionId: options.versionId ?? PROFILE_VERSION,
    schemaVersion: options.schemaVersion ?? 1,
    catalogVersion: options.catalogVersion ?? 1,
    units: options.units ?? 'SI',
    parameters,
  };
}

function makeContext(options = {}) {
  const tick = options.tick ?? 100;
  const lane = {
    status: options.laneStatus ?? 'ON_LANE',
    reason: 'OK',
    laneId: options.laneId ?? 'L1',
    segment: 0,
    fraction: 0.5,
    longitudeM: 50,
    distanceToEndM: 50,
    lateralOffsetM: 0,
    heightOffsetM: 0,
    headingErrorRad: 0,
    speedLimitMps: options.speedLimitMps ?? 13.89,
    category: options.category ?? 'urban',
    blocked: false,
  };
  return {
    sessionId: options.sessionId ?? SESSION,
    worldEpoch: options.worldEpoch ?? 1,
    tick,
    vehicles: [],
    intent: [],
    distances: [],
    obstacles: [],
    zones: [],
    signals: [],
    completeness: { ...FULL_COMPLETENESS },
    mapId: 'map-303',
    graphVersion: 'graph-v1',
    actor: {
      id: options.actorId ?? 'veh-1',
      incarnation: options.incarnation ?? 1,
      pos: [0, 0, 0],
      heading: 0,
      access: options.access ?? 'CIVIL',
      speed: options.speed ?? 10,
      radius: 2,
    },
    lane,
    neighbors: {},
    leader: options.leader ?? {
      status: 'NONE',
      reason: 'NO_LEADER',
      leaderId: null,
      leaderIncarnation: null,
      gapM: null,
      speedMps: null,
      distanceM: null,
      coverage: 'COMPLETE',
    },
    signal: {},
    conflicts: {},
    local: {},
    actorIntent: {},
    actorDistances: [],
    reasons: [],
    blockedLaneIds: [],
  };
}

function leaderFound(options = {}) {
  return {
    status: 'FOUND',
    reason: 'OK',
    leaderId: options.leaderId ?? 'lead-1',
    leaderIncarnation: options.incarnation ?? 1,
    gapM: options.gapM ?? 20,
    speedMps: options.speedMps ?? 10,
    distanceM: (options.gapM ?? 20) + 4,
    coverage: 'COMPLETE',
  };
}

function makeFacts(context, overrides = {}) {
  return {
    scope: { sessionId: context.sessionId, worldEpoch: context.worldEpoch },
    actor: { id: context.actor.id, incarnation: context.actor.incarnation },
    laneId: context.lane.laneId,
    sourceTick: context.tick,
    category: context.lane.category,
    curveRadiusM: null,
    intersectionApproach: false,
    ...overrides,
  };
}

function makeBehavior(context, options = {}) {
  const state = options.state ?? 'FOLLOW';
  const reason = options.reason ?? 'FOLLOW_LEADER';
  return {
    schemaVersion: '302-behavior-fsm-v1',
    sessionId: context.sessionId,
    worldEpoch: context.worldEpoch,
    actor: { id: context.actor.id, incarnation: context.actor.incarnation, access: 'CIVIL' },
    decisionTick: options.decisionTick ?? context.tick,
    sourceTick: options.sourceTick ?? context.tick,
    profileVersionId: options.profileVersionId ?? PROFILE_VERSION,
    state,
    reason,
    reasons: [reason],
    previousState: null,
    transitioned: false,
    authority: 'AUTO',
    targetLaneId: null,
    serviceOpportunityId: null,
  };
}

function cruiseInput(context, overrides = {}) {
  const decisionTick = overrides.decisionTick ?? context.tick;
  const profileVersionId = overrides.profileVersionId ?? PROFILE_VERSION;
  return {
    context,
    decisionTick,
    authority: overrides.authority ?? 'AUTO',
    profileVersionId,
    profile: overrides.profile ?? makeProfile(),
    behavior: overrides.behavior ?? makeBehavior(context, { decisionTick, profileVersionId }),
    facts: overrides.facts ?? makeFacts(context),
    vehicle: Object.prototype.hasOwnProperty.call(overrides, 'vehicle')
      ? overrides.vehicle
      : { fullLockRadiusM: 5.5 },
  };
}

function followingInput(context, overrides = {}) {
  const decisionTick = overrides.decisionTick ?? context.tick;
  return {
    context,
    decisionTick,
    authority: overrides.authority ?? 'AUTO',
    profileVersionId: overrides.profileVersionId ?? PROFILE_VERSION,
    profile: overrides.profile ?? makeProfile(),
    cruiseTargetMps: overrides.cruiseTargetMps ?? 30,
    ...(overrides.binding !== undefined ? { binding: overrides.binding } : {}),
  };
}

const SEDAN_VEHICLE = Object.freeze({
  classId: 'sedan',
  forceCapMps2: 4,
  powerMps3: 60,
});
const COMPACT_VEHICLE = Object.freeze({
  classId: 'compact',
  forceCapMps2: 4,
  powerMps3: 60,
});

function makeController(options = {}) {
  return createLongitudinalController({
    bodyToken: 'veh-1',
    incarnation: 1,
    ...options,
  });
}

function longitudinalInput(context, overrides = {}) {
  const tick = overrides.tick ?? context.tick;
  const profile = overrides.profile ?? makeProfile();
  const input = {
    tick,
    context: overrides.context ?? { ...context, tick },
    authority: overrides.authority ?? 'AUTO',
    profileVersionId: overrides.profileVersionId ?? PROFILE_VERSION,
    profile,
    vehicle: overrides.vehicle ?? SEDAN_VEHICLE,
  };
  if (overrides.target !== undefined) input.target = overrides.target;
  if (overrides.suspended !== undefined) input.suspended = overrides.suspended;
  if (overrides.dt !== undefined) input.dt = overrides.dt;
  return input;
}

function targetAt(targetMps, decisionTick, profileVersionId = PROFILE_VERSION) {
  return { targetMps, decisionTick, profileVersionId };
}

function assertDeepFrozen(value) {
  if (value === null || typeof value !== 'object') return;
  assert.ok(Object.isFrozen(value));
  for (const key of Object.keys(value)) assertDeepFrozen(value[key]);
}

/* ----------------------------------------------------------------------- */
/* Policy profile compilation                                              */
/* ----------------------------------------------------------------------- */

test('policy profile reading uses the real catalog and fails closed without defaults', () => {
  const profile = makeProfile({
    speed_delta_urban: 2,
    following_min_gap: 4,
    following_time_headway: 2.2,
    queue_standstill_gap: 1.5,
    following_speed_gain: 1.1,
  });
  const before = canonicalClone(profile);
  const cruise = readCruiseParameters(profile, { profileVersionId: PROFILE_VERSION });
  assert.equal(cruise.ok, true);
  assert.equal(cruise.versionId, PROFILE_VERSION);
  assert.deepEqual(cruise.parameters, {
    speed_delta_urban: 2,
    speed_delta_residential: 0,
    curve_lateral_accel: 2.5,
    intersection_approach_speed: 6,
  });
  const following = readFollowingParameters(profile);
  assert.equal(following.ok, true);
  assert.deepEqual(following.parameters, {
    following_min_gap: 4,
    following_time_headway: 2.2,
    queue_standstill_gap: 1.5,
    following_speed_gain: 1.1,
  });
  const longitudinal = readLongitudinalParameters(profile);
  assert.equal(longitudinal.ok, true);
  assert.deepEqual(Object.keys(longitudinal.parameters), [...LONGITUDINAL_PARAMETER_KEYS]);
  assert.deepEqual(longitudinal.parameters.following_min_gap, undefined);
  assert.equal(longitudinal.parameters.desired_acceleration, 1.5);
  assert.deepEqual(canonicalClone(profile), before);
  assertDeepFrozen(cruise);
  assertDeepFrozen(following);
  assertDeepFrozen(longitudinal);

  const missing = makeProfile();
  delete missing.parameters.following_min_gap;
  const missingResult = readFollowingParameters(missing);
  assert.equal(missingResult.ok, false);
  assert.equal(missingResult.reason, 'PROFILE_INVALID');
  assert.equal(missingResult.profileReason, 'MISSING_PARAMETER');
  assert.equal(missingResult.key, 'following_min_gap');

  const unknown = makeProfile();
  unknown.parameters.unknown_key = 1;
  assert.equal(readFollowingParameters(unknown).profileReason, 'KEY_UNKNOWN');
  const reserved = makeProfile();
  reserved.parameters.speed_delta_arterial = 1;
  assert.equal(readFollowingParameters(reserved).profileReason, 'KEY_EXTENSION_STAGE');
  const outOfRange = makeProfile({ following_min_gap: 99 });
  assert.equal(readFollowingParameters(outOfRange).profileReason, 'VALUE_OUT_OF_RANGE');
  const notFinite = makeProfile({ following_min_gap: Number.NaN });
  assert.equal(readFollowingParameters(notFinite).profileReason, 'VALUE_NOT_FINITE');
  const wrongSchema = makeProfile({}, { schemaVersion: 2 });
  assert.equal(readFollowingParameters(wrongSchema).profileReason, 'SCHEMA_VERSION_UNSUPPORTED');
  const wrongCatalog = makeProfile({}, { catalogVersion: 2 });
  assert.equal(readFollowingParameters(wrongCatalog).profileReason, 'CATALOG_VERSION_UNSUPPORTED');
  const wrongUnits = makeProfile({}, { units: 'IMPERIAL' });
  assert.equal(readFollowingParameters(wrongUnits).profileReason, 'UNITS_UNSUPPORTED');

  const duplicate = makeProfile();
  duplicate.parameters = [
    { key: 'following_min_gap', value: 3 },
    { key: 'following_min_gap', value: 4 },
  ];
  assert.equal(readFollowingParameters(duplicate).profileReason, 'DUPLICATE_KEY');

  const tooMany = makeProfile();
  tooMany.parameters = {};
  for (let index = 0; index < 81; index++) {
    tooMany.parameters[`k${index}`] = index;
  }
  assert.equal(readFollowingParameters(tooMany).profileReason, 'PARAMETER_LIMIT');

  const versionMismatch = readFollowingParameters(profile, { profileVersionId: 'v2' });
  assert.equal(versionMismatch.ok, false);
  assert.equal(versionMismatch.reason, 'PROFILE_VERSION_MISMATCH');

  const sealed = sealProfileVersionRecord(makeProfile());
  const tampered = { ...sealed, parameters: { ...sealed.parameters, following_min_gap: 9 } };
  const tamperedResult = readFollowingParameters(tampered);
  assert.equal(tamperedResult.ok, false);
  assert.equal(tamperedResult.reason, 'PROFILE_INVALID');
  assert.equal(tamperedResult.profileReason, 'PROFILE_CHECKSUM_MISMATCH');

  const nullProfile = readFollowingParameters(null);
  assert.equal(nullProfile.ok, false);
  assert.equal(nullProfile.reason, 'PROFILE_INVALID');
  assert.equal(nullProfile.profileReason, 'PROFILE_MISSING');
});

/* ----------------------------------------------------------------------- */
/* Cruise targets                                                          */
/* ----------------------------------------------------------------------- */

test('cruise targets compute straight, curve, approach and ceiling minima', () => {
  assert.equal(CRUISE_TARGETS_VERSION, '303-cruise-targets-v1');
  assert.equal(CRUISE_TARGETS_DEFAULTS.coverageCeilingMps, 30);
  assert.deepEqual([...CRUISE_PARAMETER_KEYS], [
    'speed_delta_urban', 'speed_delta_residential', 'curve_lateral_accel', 'intersection_approach_speed',
  ]);

  const urbanContext = makeContext({ speedLimitMps: 13.89, category: 'urban' });
  const urbanProfile = makeProfile({ speed_delta_urban: 2 });
  const urban = evaluateCruiseTarget(cruiseInput(urbanContext, { profile: urbanProfile }));
  assert.equal(urban.ok, true);
  assert.equal(urban.status, CRUISE_TARGET_STATUS.OK);
  assert.equal(urban.reason, CRUISE_TARGET_REASON.OK);
  assertClose(urban.targetMps, 15.89);
  assertClose(urban.breakdown.straightMps, 15.89);
  assert.equal(urban.breakdown.minimumSource, 'STRAIGHT');
  assert.equal(urban.curve.present, false);
  assert.equal(urban.parameters.speed_delta_urban, 2);

  const residentialContext = makeContext({ speedLimitMps: 8.33, category: 'residential' });
  const residentialProfile = makeProfile({ speed_delta_residential: -1 });
  const residential = evaluateCruiseTarget(cruiseInput(residentialContext, { profile: residentialProfile }));
  assertClose(residential.targetMps, 7.33);

  const curveProfile = makeProfile({ curve_lateral_accel: 2.5 });
  const curveContext = makeContext({ speedLimitMps: 20, category: 'urban' });
  const curve = evaluateCruiseTarget(cruiseInput(curveContext, {
    profile: curveProfile,
    facts: makeFacts(curveContext, { curveRadiusM: 25 }),
    vehicle: { fullLockRadiusM: 5.5 },
  }));
  assert.equal(curve.ok, true);
  assertClose(curve.targetMps, Math.sqrt(2.5 * 25));
  assert.equal(curve.breakdown.minimumSource, 'CURVE');
  assert.equal(curve.curve.present, true);
  assert.equal(curve.curve.feasible, true);
  assertClose(curve.curve.targetMps, Math.sqrt(2.5 * 25));

  const approachProfile = makeProfile({ intersection_approach_speed: 6 });
  const approach = evaluateCruiseTarget(cruiseInput(urbanContext, {
    profile: approachProfile,
    facts: makeFacts(urbanContext, { intersectionApproach: true }),
  }));
  assertClose(approach.targetMps, 6);
  assert.equal(approach.breakdown.minimumSource, 'INTERSECTION_APPROACH');
  assert.equal(approach.breakdown.intersectionApproachMps, 6);

  const fastContext = makeContext({ speedLimitMps: 25, category: 'urban' });
  const fastProfile = makeProfile({ speed_delta_urban: 15 });
  const capped = evaluateCruiseTarget(cruiseInput(fastContext, { profile: fastProfile }));
  assert.equal(capped.targetMps, 30);
  assert.equal(capped.breakdown.minimumSource, 'COVERAGE_CEILING');
  assert.equal(capped.breakdown.coverageCeilingMps, 30);

  const infeasible = evaluateCruiseTarget(cruiseInput(urbanContext, {
    facts: makeFacts(urbanContext, { curveRadiusM: 3 }),
    vehicle: { fullLockRadiusM: 5.5 },
  }));
  assert.equal(infeasible.ok, false);
  assert.equal(infeasible.status, CRUISE_TARGET_STATUS.DIAGNOSTIC);
  assert.equal(infeasible.reason, CRUISE_TARGET_REASON.MECHANICALLY_INFEASIBLE_CURVE);
  assert.equal(infeasible.targetMps, 0);
  assert.equal(infeasible.curve.feasible, false);

  const geometryVehicle = { wheelbaseM: 2.72, maxSteerAngleRad: 0.586 };
  const fullLockRadiusM = 2.72 / Math.tan(0.586);
  const derivedInfeasible = evaluateCruiseTarget(cruiseInput(urbanContext, {
    facts: makeFacts(urbanContext, { curveRadiusM: fullLockRadiusM - 0.1 }),
    vehicle: geometryVehicle,
  }));
  assert.equal(derivedInfeasible.reason, CRUISE_TARGET_REASON.MECHANICALLY_INFEASIBLE_CURVE);
  const derivedFeasible = evaluateCruiseTarget(cruiseInput(urbanContext, {
    facts: makeFacts(urbanContext, { curveRadiusM: fullLockRadiusM + 0.1 }),
    vehicle: geometryVehicle,
  }));
  assert.equal(derivedFeasible.ok, true);

  const missingVehicle = evaluateCruiseTarget(cruiseInput(urbanContext, {
    facts: makeFacts(urbanContext, { curveRadiusM: 25 }),
    vehicle: undefined,
  }));
  assert.equal(missingVehicle.reason, CRUISE_TARGET_REASON.MISSING_VEHICLE_GEOMETRY);
  assert.equal(missingVehicle.targetMps, 0);
});

test('cruise targets fail closed for unknown categories, missing facts, stale/foreign bindings and behavior', () => {
  const context = makeContext({ tick: 100, category: 'urban', speedLimitMps: 13.89 });
  const base = cruiseInput(context);
  const run = (overrides) => evaluateCruiseTarget(cruiseInput(context, overrides));

  const unknownCategoryContext = makeContext({ tick: 100, category: 'arterial' });
  const unknownCategoryFacts = makeFacts(unknownCategoryContext);
  const unknownCategory = evaluateCruiseTarget({
    ...cruiseInput(unknownCategoryContext),
    facts: unknownCategoryFacts,
  });
  assert.equal(unknownCategory.ok, false);
  assert.equal(unknownCategory.reason, CRUISE_TARGET_REASON.UNKNOWN_ROAD_CATEGORY);
  assert.equal(unknownCategory.targetMps, 0);

  const mismatchFacts = makeFacts(context, { category: 'residential' });
  const mismatch = run({ facts: mismatchFacts });
  assert.equal(mismatch.reason, CRUISE_TARGET_REASON.ROAD_CATEGORY_MISMATCH);
  assert.equal(mismatch.targetMps, 0);

  const missingFacts = evaluateCruiseTarget({ ...base, facts: undefined });
  assert.equal(missingFacts.reason, CRUISE_TARGET_REASON.MISSING_FACTS);
  assert.equal(missingFacts.targetMps, 0);
  const factsWithoutRadius = makeFacts(context);
  delete factsWithoutRadius.curveRadiusM;
  const missingRadius = run({ facts: factsWithoutRadius });
  assert.equal(missingRadius.reason, CRUISE_TARGET_REASON.MISSING_FACTS);
  const factsWithoutApproach = makeFacts(context);
  delete factsWithoutApproach.intersectionApproach;
  const missingApproach = run({ facts: factsWithoutApproach });
  assert.equal(missingApproach.reason, CRUISE_TARGET_REASON.MISSING_FACTS);
  const invalidCurve = run({ facts: makeFacts(context, { curveRadiusM: 0 }) });
  assert.equal(invalidCurve.reason, CRUISE_TARGET_REASON.INVALID_FACTS);

  const foreignActorFacts = makeFacts(context, { actor: { id: 'other', incarnation: 1 } });
  assert.equal(run({ facts: foreignActorFacts }).reason, CRUISE_TARGET_REASON.FOREIGN_CONTEXT);
  const foreignScopeFacts = makeFacts(context, { scope: { sessionId: 'other', worldEpoch: 1 } });
  assert.equal(run({ facts: foreignScopeFacts }).reason, CRUISE_TARGET_REASON.FOREIGN_CONTEXT);
  const foreignLaneFacts = makeFacts(context, { laneId: 'L2' });
  assert.equal(run({ facts: foreignLaneFacts }).reason, CRUISE_TARGET_REASON.FOREIGN_CONTEXT);
  const staleFacts = run({ facts: makeFacts(context, { sourceTick: 99 }) });
  assert.equal(staleFacts.reason, CRUISE_TARGET_REASON.STALE_ROAD_FACTS);

  const staleDecisionTick = 107;
  const staleContext = evaluateCruiseTarget({
    ...cruiseInput(context),
    decisionTick: staleDecisionTick,
    behavior: makeBehavior(context, { decisionTick: staleDecisionTick }),
  });
  assert.equal(staleContext.ok, false);
  assert.equal(staleContext.reason, CRUISE_TARGET_REASON.STALE_CONTEXT);
  assert.equal(staleContext.targetMps, 0);
  const futureContext = evaluateCruiseTarget({
    ...cruiseInput(context),
    decisionTick: 99,
    behavior: makeBehavior(context, { decisionTick: 99 }),
  });
  assert.equal(futureContext.reason, CRUISE_TARGET_REASON.STALE_CONTEXT);

  const manual = run({ authority: 'MANUAL' });
  assert.equal(manual.reason, CRUISE_TARGET_REASON.AUTHORITY_NOT_AUTO);
  assert.equal(manual.targetMps, 0);
  const profileMismatch = run({ profileVersionId: 'v2' });
  assert.equal(profileMismatch.reason, CRUISE_TARGET_REASON.PROFILE_VERSION_MISMATCH);
  assert.equal(profileMismatch.targetMps, 0);

  const missingBehavior = evaluateCruiseTarget({ ...base, behavior: undefined });
  assert.equal(missingBehavior.reason, CRUISE_TARGET_REASON.MISSING_BEHAVIOR);
  assert.equal(missingBehavior.targetMps, 0);
  const foreignBehaviorTick = run({ behavior: makeBehavior(context, { sourceTick: 99 }) });
  assert.equal(foreignBehaviorTick.reason, CRUISE_TARGET_REASON.FOREIGN_OR_STALE_BEHAVIOR);
  const foreignBehaviorDecisionTick = run({
    behavior: makeBehavior(context, { decisionTick: 99 }),
  });
  assert.equal(foreignBehaviorDecisionTick.reason, CRUISE_TARGET_REASON.FOREIGN_OR_STALE_BEHAVIOR);
  const foreignBehaviorProfile = run({
    behavior: makeBehavior(context, { profileVersionId: 'v2' }),
  });
  assert.equal(foreignBehaviorProfile.reason, CRUISE_TARGET_REASON.FOREIGN_OR_STALE_BEHAVIOR);

  const zeroCases = [
    ['STOP', 'WAIT_RED'],
    ['YIELD', 'YIELD_CONFLICT'],
    ['BLOCKED', 'BLOCKED_ROUTE'],
    ['SERVICE', 'SERVICE_REQUESTED'],
  ];
  for (const [state, reason] of zeroCases) {
    const result = run({ behavior: makeBehavior(context, { state, reason }) });
    assert.equal(result.ok, true);
    assert.equal(result.status, CRUISE_TARGET_STATUS.ZERO);
    assert.equal(result.reason, CRUISE_TARGET_REASON.BEHAVIOR_ZERO_REFERENCE);
    assert.equal(result.targetMps, 0);
    assert.equal(result.zeroedByBehavior, true);
    assert.equal(result.behavior.state, state);
    assert.equal(result.behavior.reason, reason);
  }
  const changeLane = run({ behavior: makeBehavior(context, { state: 'CHANGE_LANE', reason: 'LANE_CHANGE_VALIDATED' }) });
  assert.equal(changeLane.ok, true);
  assert.equal(changeLane.zeroedByBehavior, false);
  assertClose(changeLane.targetMps, 13.89);
  const crossRedFollow = run({ behavior: makeBehavior(context, { state: 'FOLLOW', reason: 'CROSS_RED_BY_PROFILE' }) });
  assert.equal(crossRedFollow.ok, true);
  assertClose(crossRedFollow.targetMps, 13.89);
});

test('cruise targets are deterministic, immutable and reflect profile values', () => {
  const context = makeContext({ tick: 120, speedLimitMps: 12, category: 'urban' });
  const input = cruiseInput(context, {
    profile: makeProfile({ speed_delta_urban: 3, curve_lateral_accel: 4 }),
    facts: makeFacts(context, { curveRadiusM: 20 }),
  });
  const before = canonicalClone(input);
  const first = evaluateCruiseTarget(input);
  const second = assertDeterministic(() => evaluateCruiseTarget(input));
  assertCanonicalEqual(first, second);
  assertDeepFrozen(first);
  assert.deepEqual(canonicalClone(input), before);
  assertClose(first.targetMps, Math.min(15, Math.sqrt(4 * 20)));
  const other = evaluateCruiseTarget(cruiseInput(context, {
    profile: makeProfile({ speed_delta_urban: 3, curve_lateral_accel: 1 }),
    facts: makeFacts(context, { curveRadiusM: 20 }),
  }));
  assert.ok(other.targetMps < first.targetMps);
});

/* ----------------------------------------------------------------------- */
/* Following policy                                                        */
/* ----------------------------------------------------------------------- */

test('following separates headway from minimum gap and uses queue preference at standstill', () => {
  assert.equal(FOLLOWING_VERSION, '303-following-v1');
  assert.equal(FOLLOWING_DEFAULTS.standstillLeaderSpeedMps, 0.1);
  assert.equal(FOLLOWING_DEFAULTS.headwayHorizonS, 1);
  assert.deepEqual([...FOLLOWING_PARAMETER_KEYS], [
    'following_min_gap', 'following_time_headway', 'queue_standstill_gap', 'following_speed_gain',
  ]);

  const profile = makeProfile({
    following_min_gap: 3,
    following_time_headway: 1.8,
    queue_standstill_gap: 2,
    following_speed_gain: 0.7,
  });
  const movingContext = makeContext({
    tick: 200,
    speed: 15,
    leader: leaderFound({ gapM: 20, speedMps: 12 }),
  });
  const moving = evaluateFollowing(followingInput(movingContext, { profile, cruiseTargetMps: 30 }));
  assert.equal(moving.ok, true);
  assert.equal(moving.reason, FOLLOWING_REASON.OK_HEADWAY);
  assert.equal(moving.stationaryLeader, false);
  assert.equal(moving.minimumGapM, 3);
  assert.equal(moving.timeHeadwayS, 1.8);
  assertClose(moving.headwayDistanceM, 1.8 * 15);
  assertClose(moving.desiredGapM, 3 + 1.8 * 15);
  assert.equal(moving.queueStandstillGapM, 2);
  assert.equal(moving.speedGainPerS, 0.7);
  assertClose(moving.gapErrorM, 20 - (3 + 1.8 * 15));
  assertClose(moving.speedErrorMps, 12 - 15);
  const expectedPreferred = Math.max(0, 15 + 0.7 * (12 - 15) * 1 + 0.7 * (20 - (3 + 1.8 * 15)));
  assertClose(moving.preferredSpeedMps, expectedPreferred);
  assertClose(moving.targetMps, Math.min(30, expectedPreferred));
  assert.equal(moving.leaderId, 'lead-1');
  assert.equal(moving.leaderIncarnation, 1);

  const stationaryContext = makeContext({
    tick: 200,
    speed: 0,
    leader: leaderFound({ gapM: 5, speedMps: 0.1 }),
  });
  const stationary = evaluateFollowing(followingInput(stationaryContext, { profile, cruiseTargetMps: 30 }));
  assert.equal(stationary.reason, FOLLOWING_REASON.OK_QUEUE_STANDSTILL);
  assert.equal(stationary.stationaryLeader, true);
  assert.equal(stationary.desiredGapM, 2);
  assert.equal(stationary.headwayDistanceM, null);
  assertClose(stationary.preferredSpeedMps, 0.7 * (0.1 - 0) * 1 + 0.7 * (5 - 2));
  assertClose(stationary.targetMps, Math.min(30, 0.7 * 0.1 + 0.7 * 3));

  const justMovingContext = makeContext({
    tick: 200,
    speed: 0,
    leader: leaderFound({ gapM: 5, speedMps: 0.1001 }),
  });
  const justMoving = evaluateFollowing(followingInput(justMovingContext, { profile, cruiseTargetMps: 30 }));
  assert.equal(justMoving.reason, FOLLOWING_REASON.OK_HEADWAY);
  assert.equal(justMoving.stationaryLeader, false);
  assert.equal(justMoving.desiredGapM, 3);

  const cappedContext = makeContext({
    tick: 200,
    speed: 15,
    leader: leaderFound({ gapM: 60, speedMps: 15 }),
  });
  const capped = evaluateFollowing(followingInput(cappedContext, { profile, cruiseTargetMps: 4 }));
  assert.equal(capped.targetMps, 4);
  assert.ok(capped.preferredSpeedMps > 4);
});

test('four following keys produce observable differences with the same facts and different profiles', () => {
  const movingContext = makeContext({
    tick: 210,
    speed: 15,
    leader: leaderFound({ gapM: 20, speedMps: 12 }),
  });
  const baseProfile = makeProfile({
    following_min_gap: 3,
    following_time_headway: 1.8,
    queue_standstill_gap: 2,
    following_speed_gain: 0.7,
  });
  const baseline = evaluateFollowing(followingInput(movingContext, { profile: baseProfile, cruiseTargetMps: 30 }));

  const moreMinGap = evaluateFollowing(followingInput(movingContext, {
    profile: makeProfile({
      following_min_gap: 8,
      following_time_headway: 1.8,
      queue_standstill_gap: 2,
      following_speed_gain: 0.7,
    }),
    cruiseTargetMps: 30,
  }));
  assert.ok(moreMinGap.targetMps < baseline.targetMps);
  assert.ok(moreMinGap.desiredGapM > baseline.desiredGapM);

  const moreHeadway = evaluateFollowing(followingInput(movingContext, {
    profile: makeProfile({
      following_min_gap: 3,
      following_time_headway: 2.8,
      queue_standstill_gap: 2,
      following_speed_gain: 0.7,
    }),
    cruiseTargetMps: 30,
  }));
  assert.ok(moreHeadway.targetMps < baseline.targetMps);
  assert.ok(moreHeadway.headwayDistanceM > baseline.headwayDistanceM);

  const moreGain = evaluateFollowing(followingInput(movingContext, {
    profile: makeProfile({
      following_min_gap: 3,
      following_time_headway: 1.8,
      queue_standstill_gap: 2,
      following_speed_gain: 1.4,
    }),
    cruiseTargetMps: 30,
  }));
  assert.ok(moreGain.targetMps < baseline.targetMps);

  const queueContext = makeContext({
    tick: 210,
    speed: 0,
    leader: leaderFound({ gapM: 5, speedMps: 0 }),
  });
  const queueBase = evaluateFollowing(followingInput(queueContext, { profile: baseProfile, cruiseTargetMps: 30 }));
  const queueGapSmall = evaluateFollowing(followingInput(queueContext, {
    profile: makeProfile({
      following_min_gap: 3,
      following_time_headway: 1.8,
      queue_standstill_gap: 0.5,
      following_speed_gain: 0.7,
    }),
    cruiseTargetMps: 30,
  }));
  const queueGapLarge = evaluateFollowing(followingInput(queueContext, {
    profile: makeProfile({
      following_min_gap: 3,
      following_time_headway: 1.8,
      queue_standstill_gap: 6,
      following_speed_gain: 0.7,
    }),
    cruiseTargetMps: 30,
  }));
  assert.ok(queueGapSmall.targetMps > queueBase.targetMps);
  assert.ok(queueGapLarge.targetMps < queueBase.targetMps);
  assert.equal(queueGapLarge.targetMps, 0);
  const queueMinGapOnly = evaluateFollowing(followingInput(queueContext, {
    profile: makeProfile({
      following_min_gap: 15,
      following_time_headway: 5,
      queue_standstill_gap: 2,
      following_speed_gain: 0.7,
    }),
    cruiseTargetMps: 30,
  }));
  assert.equal(queueMinGapOnly.desiredGapM, queueBase.desiredGapM);
  assertClose(queueMinGapOnly.targetMps, queueBase.targetMps);

  for (const key of FOLLOWING_PARAMETER_KEYS) {
    const profile = makeProfile();
    const result = readFollowingParameters(profile);
    assert.equal(result.ok, true);
    assert.equal(result.parameters[key], getParameter(key).default);
  }
});

test('following resumes cruise target when leader disappears and treats changed leaders from current snapshot', () => {
  const profile = makeProfile({
    following_min_gap: 3,
    following_time_headway: 1.8,
    queue_standstill_gap: 2,
    following_speed_gain: 0.7,
  });
  const noLeaderContext = makeContext({
    tick: 220,
    speed: 12,
    leader: { status: 'NONE', reason: 'NO_LEADER', leaderId: null, leaderIncarnation: null, gapM: null, speedMps: null, distanceM: null, coverage: 'COMPLETE' },
  });
  const noLeader = evaluateFollowing(followingInput(noLeaderContext, { profile, cruiseTargetMps: 17 }));
  assert.equal(noLeader.ok, true);
  assert.equal(noLeader.reason, FOLLOWING_REASON.NO_LEADER_CRUISE_TARGET);
  assert.equal(noLeader.targetMps, 17);
  assert.equal(noLeader.preferredSpeedMps, null);
  assert.equal(noLeader.leaderStatus, 'NONE');

  const contextA = makeContext({
    tick: 220,
    speed: 12,
    leader: leaderFound({ leaderId: 'lead-a', incarnation: 1, gapM: 10, speedMps: 8 }),
  });
  const contextB = makeContext({
    tick: 220,
    speed: 12,
    leader: leaderFound({ leaderId: 'lead-b', incarnation: 2, gapM: 40, speedMps: 15 }),
  });
  const freshA = evaluateFollowing(followingInput(contextA, { profile, cruiseTargetMps: 30 }));
  const freshB = evaluateFollowing(followingInput(contextB, { profile, cruiseTargetMps: 30 }));
  const sequence = [
    evaluateFollowing(followingInput(contextA, { profile, cruiseTargetMps: 30 })),
    evaluateFollowing(followingInput(contextB, { profile, cruiseTargetMps: 30 })),
    evaluateFollowing(followingInput(contextA, { profile, cruiseTargetMps: 30 })),
  ];
  assertCanonicalEqual(sequence[0], freshA);
  assertCanonicalEqual(sequence[1], freshB);
  assertCanonicalEqual(sequence[2], freshA);
  assert.equal(sequence[0].leaderId, 'lead-a');
  assert.equal(sequence[1].leaderId, 'lead-b');
  assert.equal(sequence[1].leaderIncarnation, 2);
  assert.notEqual(sequence[0].preferredSpeedMps, sequence[1].preferredSpeedMps);
  assert.notEqual(sequence[0].leaderGapM, sequence[1].leaderGapM);
  assert.notEqual(sequence[0].targetMps, sequence[1].targetMps);
});

test('following fails closed for missing/stale/foreign bindings and invalid leaders', () => {
  const profile = makeProfile();
  const context = makeContext({
    tick: 230,
    speed: 10,
    leader: leaderFound({ gapM: 20, speedMps: 10 }),
  });
  const base = followingInput(context, { profile });
  const run = (overrides) => evaluateFollowing({ ...base, ...overrides });

  const missingLeaderContext = { ...context };
  delete missingLeaderContext.leader;
  const missingLeader = evaluateFollowing({ ...base, context: missingLeaderContext });
  assert.equal(missingLeader.ok, false);
  assert.equal(missingLeader.reason, FOLLOWING_REASON.NO_LEADER);
  assert.equal(missingLeader.targetMps, 0);

  const unknownLeader = run({
    context: { ...context, leader: { status: 'UNKNOWN', reason: 'MISSING_OBSERVATION', leaderId: null, leaderIncarnation: null, gapM: null, speedMps: null, distanceM: null, coverage: 'UNKNOWN' } },
  });
  assert.equal(unknownLeader.reason, FOLLOWING_REASON.NO_LEADER);
  assert.equal(unknownLeader.targetMps, 0);

  const missingGap = run({
    context: { ...context, leader: { ...leaderFound(), gapM: null } },
  });
  assert.equal(missingGap.reason, FOLLOWING_REASON.MISSING_LEADER_GAP);
  assert.equal(missingGap.targetMps, 0);

  const invalidLeader = run({
    context: { ...context, leader: { ...leaderFound(), leaderId: '' } },
  });
  assert.equal(invalidLeader.reason, FOLLOWING_REASON.INVALID_LEADER);
  assert.equal(invalidLeader.targetMps, 0);

  const stale = run({ decisionTick: 237 });
  assert.equal(stale.reason, FOLLOWING_REASON.STALE_CONTEXT);
  assert.equal(stale.targetMps, 0);
  const future = run({ decisionTick: 229 });
  assert.equal(future.reason, FOLLOWING_REASON.STALE_CONTEXT);
  const foreign = run({ binding: { actorId: 'other-actor' } });
  assert.equal(foreign.reason, FOLLOWING_REASON.FOREIGN_CONTEXT);
  assert.equal(foreign.targetMps, 0);
  const manual = run({ authority: 'LEARNING' });
  assert.equal(manual.reason, FOLLOWING_REASON.AUTHORITY_NOT_AUTO);
  const mismatch = run({ profileVersionId: 'v2' });
  assert.equal(mismatch.reason, FOLLOWING_REASON.PROFILE_VERSION_MISMATCH);
  const missingCruise = evaluateFollowing({ ...base, cruiseTargetMps: undefined });
  assert.equal(missingCruise.reason, FOLLOWING_REASON.MISSING_CRUISE_TARGET);
  const invalidCruise = run({ cruiseTargetMps: -1 });
  assert.equal(invalidCruise.reason, FOLLOWING_REASON.INVALID_CRUISE_TARGET);
  const invalidProfile = run({ profile: { versionId: 'v1', parameters: {} } });
  assert.equal(invalidProfile.reason, FOLLOWING_REASON.PROFILE_INVALID);

  const before = canonicalClone(base);
  const first = evaluateFollowing(base);
  const second = assertDeterministic(() => evaluateFollowing(base));
  assertCanonicalEqual(first, second);
  assertDeepFrozen(first);
  assert.deepEqual(canonicalClone(base), before);
});

/* ----------------------------------------------------------------------- */
/* Longitudinal controller                                                 */
/* ----------------------------------------------------------------------- */

test('longitudinal control law applies deadband, jerk and style without hidden safety clamps', () => {
  assert.equal(LONGITUDINAL_VERSION, '303-longitudinal-v1');
  assert.equal(LONGITUDINAL_DEFAULTS.decisionWindowTicks, 12);
  assert.equal(LONGITUDINAL_DEFAULTS.deadbandMps, 0.1);
  assert.deepEqual(LONGITUDINAL_SERVICE_BRAKE_MPS2, { sedan: 8, compact: 9 });

  const profile = makeProfile({
    desired_acceleration: 1.5,
    comfort_deceleration: 2,
    acceleration_jerk: 2,
    brake_reaction_delay: 0,
  });
  const context = makeContext({ tick: 300, speed: 5 });
  const controller = makeController();
  const first = controller.step(longitudinalInput(context, {
    tick: 300,
    profile,
    target: targetAt(15, 300),
  }));
  assert.equal(first.ok, true);
  assert.equal(first.reason, LONGITUDINAL_REASON.ACCELERATING);
  assertClose(first.desiredAccelerationMps2, 1.5);
  assertClose(first.speedErrorMps, 10);
  const increment = profile.parameters.acceleration_jerk / 120;
  assertClose(first.accelerationMps2, increment);
  assert.ok(first.diagnostics.includes(LONGITUDINAL_DIAGNOSTIC.JERK_LIMITED));
  assertClose(first.throttle, increment / 4);
  assert.equal(first.brake, 0);
  assertClose(first.technicalLimits.positiveLimitMps2, 4);

  const second = controller.step(longitudinalInput(context, {
    tick: 301,
    profile,
    target: targetAt(15, 301),
  }));
  assertClose(second.accelerationMps2, 2 * increment);
  assertClose(second.jerkLimit.maxIncreaseMps2PerTick, increment);

  for (let tick = 302; tick <= 390; tick++) {
    const result = controller.step(longitudinalInput(context, {
      tick,
      profile,
      target: targetAt(15, tick),
    }));
    assert.ok(result.accelerationMps2 <= 1.5 + 1e-12);
  }
  const settled = controller.step(longitudinalInput(context, {
    tick: 391,
    profile,
    target: targetAt(15, 391),
  }));
  assertClose(settled.accelerationMps2, 1.5);

  const deadbandController = makeController();
  const deadbandContext = makeContext({ tick: 300, speed: 10 });
  const within = deadbandController.step(longitudinalInput(deadbandContext, {
    tick: 300,
    profile,
    target: targetAt(10.1, 300),
  }));
  assert.equal(within.reason, LONGITUDINAL_REASON.DEADBAND);
  assert.equal(within.accelerationMps2, 0);
  const justOutside = deadbandController.step(longitudinalInput(deadbandContext, {
    tick: 301,
    profile,
    target: targetAt(10.1001, 301),
  }));
  assert.equal(justOutside.reason, LONGITUDINAL_REASON.ACCELERATING);
  assert.ok(justOutside.desiredAccelerationMps2 > 0);

  const cautiousProfile = makeProfile({
    desired_acceleration: 0.5,
    comfort_deceleration: 0.3,
    acceleration_jerk: 15,
    brake_reaction_delay: 0,
  });
  const riskyProfile = makeProfile({
    desired_acceleration: 6,
    comfort_deceleration: 8,
    acceleration_jerk: 15,
    brake_reaction_delay: 0,
  });
  const strongVehicle = { classId: 'sedan', forceCapMps2: 8, powerMps3: 400 };
  const cautiousController = makeController();
  const riskyController = makeController();
  let cautiousResult;
  let riskyResult;
  for (let tick = 300; tick <= 420; tick++) {
    const ctx = makeContext({ tick, speed: 5 });
    cautiousResult = cautiousController.step(longitudinalInput(ctx, {
      tick,
      profile: cautiousProfile,
      vehicle: strongVehicle,
      target: targetAt(15, tick),
    }));
    riskyResult = riskyController.step(longitudinalInput(ctx, {
      tick,
      profile: riskyProfile,
      vehicle: strongVehicle,
      target: targetAt(15, tick),
    }));
  }
  assertClose(cautiousResult.accelerationMps2, 0.5);
  assertClose(riskyResult.accelerationMps2, 6);
  assert.ok(riskyResult.accelerationMps2 > cautiousResult.accelerationMps2);

  const brakingContext = makeContext({ tick: 300, speed: 15 });
  const cautiousBrake = makeController().step(longitudinalInput(brakingContext, {
    tick: 300,
    profile: cautiousProfile,
    vehicle: strongVehicle,
    target: targetAt(5, 300),
  }));
  const riskyBrake = makeController().step(longitudinalInput(brakingContext, {
    tick: 300,
    profile: riskyProfile,
    vehicle: strongVehicle,
    target: targetAt(5, 300),
  }));
  assertClose(cautiousBrake.accelerationMps2, -0.3);
  assertClose(riskyBrake.accelerationMps2, -8);
  assert.equal(cautiousBrake.reason, LONGITUDINAL_REASON.BRAKING);
  assert.equal(riskyBrake.reason, LONGITUDINAL_REASON.BRAKING);

  for (const key of LONGITUDINAL_PARAMETER_KEYS) {
    const read = readLongitudinalParameters(makeProfile());
    assert.equal(read.ok, true);
    assert.equal(read.parameters[key], getParameter(key).default);
  }
});

test('longitudinal command never exceeds vehicle technical limits', () => {
  const riskyProfile = makeProfile({
    desired_acceleration: 6,
    comfort_deceleration: 8,
    acceleration_jerk: 15,
    brake_reaction_delay: 0,
  });
  const weakVehicle = { classId: 'sedan', forceCapMps2: 1, powerMps3: 10 };
  const contextFast = makeContext({ tick: 400, speed: 20 });
  const weakController = makeController();
  let weak;
  for (let tick = 400; tick <= 405; tick++) {
    weak = weakController.step(longitudinalInput(makeContext({ tick, speed: 20 }), {
      tick,
      profile: riskyProfile,
      vehicle: weakVehicle,
      target: targetAt(40, tick),
    }));
  }
  assert.equal(weak.ok, true);
  assertClose(weak.technicalLimits.powerLimitMps2, 10 / 20);
  assertClose(weak.technicalLimits.positiveLimitMps2, 0.5);
  assertClose(weak.accelerationMps2, 0.5);
  assert.equal(weak.technicalLimits.applied, true);
  assert.ok(weak.diagnostics.includes(LONGITUDINAL_DIAGNOSTIC.TECHNICAL_LIMIT));
  assert.ok(weak.accelerationMps2 <= Math.min(1, 10 / 20) + 1e-12);
  assertClose(weak.throttle, 1);

  const contextZero = makeContext({ tick: 400, speed: 0 });
  const zeroSpeed = makeController().step(longitudinalInput(contextZero, {
    tick: 400,
    profile: riskyProfile,
    vehicle: weakVehicle,
    target: targetAt(40, 400),
  }));
  assert.equal(zeroSpeed.technicalLimits.powerLimitMps2, null);
  assertClose(zeroSpeed.technicalLimits.positiveLimitMps2, 1);

  for (const speed of [0, 2, 5, 10, 20, 40, 80]) {
    const ctx = makeContext({ tick: 400, speed });
    const controller = makeController();
    let result;
    for (let tick = 400; tick <= 520; tick++) {
      const tickCtx = makeContext({ tick, speed });
      result = controller.step(longitudinalInput(tickCtx, {
        tick,
        profile: riskyProfile,
        vehicle: weakVehicle,
        target: targetAt(80, tick),
      }));
    }
    const limit = speed > 0 ? Math.min(1, 10 / speed) : 1;
    assert.ok(result.accelerationMps2 <= limit + 1e-9, `speed ${speed}: ${result.accelerationMps2} <= ${limit}`);
  }

  const sedanBrake = makeController().step(longitudinalInput(contextFast, {
    tick: 400,
    profile: riskyProfile,
    vehicle: { classId: 'sedan', forceCapMps2: 4, powerMps3: 60 },
    target: targetAt(0, 400),
  }));
  const compactBrake = makeController().step(longitudinalInput(contextFast, {
    tick: 400,
    profile: riskyProfile,
    vehicle: { classId: 'compact', forceCapMps2: 4, powerMps3: 60 },
    target: targetAt(0, 400),
  }));
  assert.equal(sedanBrake.technicalLimits.serviceBrakeMps2, 8);
  assert.equal(compactBrake.technicalLimits.serviceBrakeMps2, 9);
  assertClose(sedanBrake.accelerationMps2, -8);
  assertClose(compactBrake.accelerationMps2, -8);
  assertClose(sedanBrake.brake, 1);
  assertClose(compactBrake.brake, 8 / 9);

  const limitedBrake = makeController().step(longitudinalInput(contextFast, {
    tick: 400,
    profile: riskyProfile,
    vehicle: { classId: 'sedan', forceCapMps2: 4, powerMps3: 60, serviceBrakeMps2: 4 },
    target: targetAt(0, 400),
  }));
  assertClose(limitedBrake.accelerationMps2, -4);
  assertClose(limitedBrake.technicalLimits.negativeLimitMps2, 4);
  assert.equal(limitedBrake.technicalLimits.applied, true);
});

test('longitudinal braking reaction delay rounds up to ticks and is not restarted by target refresh', () => {
  const profile = makeProfile({
    desired_acceleration: 1.5,
    comfort_deceleration: 2,
    acceleration_jerk: 2,
    brake_reaction_delay: 0.5,
  });
  const context = makeContext({ tick: 500, speed: 15 });
  const controller = makeController();
  const start = controller.step(longitudinalInput(context, {
    tick: 500,
    profile,
    target: targetAt(5, 500),
  }));
  assert.equal(start.reason, LONGITUDINAL_REASON.BRAKING_REACTION_DELAY);
  assert.equal(start.accelerationMps2, 0);
  assert.equal(start.brakingEpisode.delayTicks, 60);
  assert.equal(start.brakingEpisode.startTick, 500);
  assert.equal(start.brakingEpisode.inDelay, true);
  assert.equal(start.brake, 0);

  let last;
  for (let tick = 501; tick <= 559; tick++) {
    const ctx = makeContext({ tick, speed: 15 });
    last = controller.step(longitudinalInput(ctx, {
      tick,
      profile,
      target: targetAt(5, tick),
    }));
    assert.equal(last.reason, LONGITUDINAL_REASON.BRAKING_REACTION_DELAY);
    assert.equal(last.accelerationMps2, 0);
  }
  assert.equal(last.brakingEpisode.elapsedTicks, 59);
  const boundary = controller.step(longitudinalInput(makeContext({ tick: 560, speed: 15 }), {
    tick: 560,
    profile,
    target: targetAt(5, 560),
  }));
  assert.equal(boundary.reason, LONGITUDINAL_REASON.BRAKING);
  assertClose(boundary.accelerationMps2, -2);
  assert.equal(boundary.brakingEpisode.elapsedTicks, 60);
  assert.equal(boundary.brakingEpisode.inDelay, false);

  for (const [delaySeconds, expectedTicks] of [[0, 0], [0.001, 1], [0.1, 12], [0.5, 60], [0.501, 61], [1, 120]]) {
    const testProfile = makeProfile({
      desired_acceleration: 1.5,
      comfort_deceleration: 2,
      acceleration_jerk: 2,
      brake_reaction_delay: delaySeconds,
    });
    const testController = makeController();
    const result = testController.step(longitudinalInput(makeContext({ tick: 500, speed: 15 }), {
      tick: 500,
      profile: testProfile,
      target: targetAt(5, 500),
    }));
    assert.equal(result.brakingEpisode.delayTicks, expectedTicks, `delay ${delaySeconds}`);
    if (expectedTicks === 0) {
      assertClose(result.accelerationMps2, -2);
      assert.equal(result.reason, LONGITUDINAL_REASON.BRAKING);
    } else {
      assert.equal(result.accelerationMps2, 0);
      assert.equal(result.reason, LONGITUDINAL_REASON.BRAKING_REACTION_DELAY);
    }
  }

  const refreshController = makeController();
  let refreshed;
  for (let tick = 600; tick <= 670; tick++) {
    const ctx = makeContext({ tick, speed: 15 });
    const shouldRefresh = (tick - 600) % 12 === 0;
    refreshed = refreshController.step(longitudinalInput(ctx, {
      tick,
      profile,
      ...(shouldRefresh ? { target: targetAt(5, tick) } : {}),
    }));
    if (tick < 660) {
      assert.equal(refreshed.reason, LONGITUDINAL_REASON.BRAKING_REACTION_DELAY, `tick ${tick}`);
      assert.equal(refreshed.accelerationMps2, 0);
    }
  }
  assert.equal(refreshed.reason, LONGITUDINAL_REASON.BRAKING);
  assertClose(refreshed.accelerationMps2, -2);
  assert.equal(refreshed.brakingEpisode.startTick, 600);

  const holdController = makeController();
  let heldResult;
  for (let tick = 700; tick <= 729; tick++) {
    const ctx = makeContext({ tick, speed: 5 });
    heldResult = holdController.step(longitudinalInput(ctx, {
      tick,
      profile: makeProfile({
        desired_acceleration: 1.5,
        comfort_deceleration: 2,
        acceleration_jerk: 2,
        brake_reaction_delay: 0.5,
      }),
      target: targetAt(15, tick),
    }));
  }
  const priorAcceleration = heldResult.accelerationMps2;
  assert.ok(priorAcceleration > 0.4 && priorAcceleration < 0.5);
  let heldBrake;
  for (let tick = 730; tick <= 790; tick++) {
    const ctx = makeContext({ tick, speed: 5 });
    const refreshTarget = (tick - 730) % 12 === 0;
    heldBrake = holdController.step(longitudinalInput(ctx, {
      tick,
      profile: makeProfile({
        desired_acceleration: 1.5,
        comfort_deceleration: 2,
        acceleration_jerk: 2,
        brake_reaction_delay: 0.5,
      }),
      ...(refreshTarget ? { target: targetAt(0, tick) } : {}),
    }));
    if (tick < 790) {
      assertClose(heldBrake.accelerationMps2, priorAcceleration, 1e-9, `held at tick ${tick}`);
      assert.equal(heldBrake.reason, LONGITUDINAL_REASON.BRAKING_REACTION_DELAY);
    }
  }
  assert.equal(heldBrake.reason, LONGITUDINAL_REASON.BRAKING);
  assertClose(heldBrake.accelerationMps2, -2);

  const restartController = makeController();
  const zeroDelayProfile = makeProfile({
    desired_acceleration: 1.5,
    comfort_deceleration: 2,
    acceleration_jerk: 2,
    brake_reaction_delay: 0.5,
  });
  let restart;
  for (let tick = 800; tick <= 881; tick++) {
    let speed = 15;
    if (tick >= 810 && tick <= 820) speed = 5;
    const ctx = makeContext({ tick, speed });
    restart = restartController.step(longitudinalInput(ctx, {
      tick,
      profile: zeroDelayProfile,
      target: targetAt(5, tick),
    }));
  }
  assert.equal(restart.reason, LONGITUDINAL_REASON.BRAKING);
  assertClose(restart.accelerationMps2, -2);
  assert.equal(restart.brakingEpisode.startTick, 821);
});

test('longitudinal jerk bounds positive changes and recovery from braking but allows immediate comfort braking', () => {
  const profile = makeProfile({
    desired_acceleration: 1.5,
    comfort_deceleration: 2,
    acceleration_jerk: 2,
    brake_reaction_delay: 0,
  });
  const controller = makeController();
  const context = makeContext({ tick: 900, speed: 5 });
  const first = controller.step(longitudinalInput(context, {
    tick: 900,
    profile,
    target: targetAt(15, 900),
  }));
  const step = 2 / 120;
  assertClose(first.accelerationMps2, step);
  assert.equal(first.jerkLimit.applied, true);

  let brake = controller.step(longitudinalInput(makeContext({ tick: 901, speed: 5 }), {
    tick: 901,
    profile,
    target: targetAt(0, 901),
  }));
  assert.equal(brake.reason, LONGITUDINAL_REASON.BRAKING);
  assertClose(brake.accelerationMps2, -2);
  assert.equal(brake.jerkLimit.applied, false);

  let recovery = controller.step(longitudinalInput(makeContext({ tick: 902, speed: 5 }), {
    tick: 902,
    profile,
    target: targetAt(15, 902),
  }));
  assert.equal(recovery.reason, LONGITUDINAL_REASON.BRAKING);
  assertClose(recovery.accelerationMps2, -2 + step);
  assert.equal(recovery.jerkLimit.applied, true);
  assert.ok(recovery.diagnostics.includes(LONGITUDINAL_DIAGNOSTIC.JERK_LIMITED));
  recovery = controller.step(longitudinalInput(makeContext({ tick: 903, speed: 5 }), {
    tick: 903,
    profile,
    target: targetAt(15, 903),
  }));
  assertClose(recovery.accelerationMps2, -2 + 2 * step);

  const decreasingController = makeController();
  const up = decreasingController.step(longitudinalInput(context, {
    tick: 900,
    profile,
    target: targetAt(15, 900),
  }));
  assertClose(up.accelerationMps2, step);
  const down = decreasingController.step(longitudinalInput(context, {
    tick: 901,
    profile,
    target: targetAt(0, 901),
  }));
  assert.equal(down.reason, LONGITUDINAL_REASON.BRAKING);
  assertClose(down.accelerationMps2, -2);
});

test('longitudinal target hold window is decisionTick..decisionTick+11 inclusive at 120 Hz', () => {
  const profile = makeProfile({
    desired_acceleration: 1.5,
    comfort_deceleration: 2,
    acceleration_jerk: 2,
    brake_reaction_delay: 0,
  });
  const controller = makeController();
  let result;
  for (let tick = 1000; tick <= 1011; tick++) {
    const ctx = makeContext({ tick, speed: 5 });
    result = controller.step(longitudinalInput(ctx, {
      tick,
      profile,
      ...(tick === 1000 ? { target: targetAt(10, 1000) } : {}),
    }));
    assert.equal(result.ok, true, `tick ${tick}`);
    assert.equal(result.target.ageTicks, tick - 1000);
    assert.equal(result.target.held, tick !== 1000);
  }
  assert.equal(result.target.ageTicks, 11);
  const expired = controller.step(longitudinalInput(makeContext({ tick: 1012, speed: 5 }), {
    tick: 1012,
    profile,
  }));
  assert.equal(expired.ok, false);
  assert.equal(expired.neutral, true);
  assert.equal(expired.reason, LONGITUDINAL_REASON.TARGET_EXPIRED);
  assert.equal(expired.accelerationMps2, 0);
  assert.equal(expired.throttle, 0);
  assert.equal(expired.brake, 0);

  const explicitExpired = makeController();
  let staleWindow;
  for (let tick = 2000; tick <= 2012; tick++) {
    staleWindow = explicitExpired.step(longitudinalInput(makeContext({ tick, speed: 5 }), {
      tick,
      profile,
      ...(tick === 2000 || tick === 2012 ? { target: targetAt(10, 2000) } : {}),
    }));
  }
  assert.equal(staleWindow.reason, LONGITUDINAL_REASON.TARGET_EXPIRED);

  const refresh = makeController();
  refresh.step(longitudinalInput(makeContext({ tick: 3000, speed: 5 }), {
    tick: 3000,
    profile,
    target: targetAt(10, 3000),
  }));
  let refreshed;
  for (let tick = 3001; tick <= 3023; tick++) {
    const ctx = makeContext({ tick, speed: 5 });
    refreshed = refresh.step(longitudinalInput(ctx, {
      tick,
      profile,
      ...(tick === 3012 ? { target: targetAt(12, 3012) } : {}),
    }));
    assert.equal(refreshed.ok, true, `refreshed tick ${tick}`);
  }
  assert.equal(refreshed.target.targetMps, 12);
  assert.equal(refreshed.target.ageTicks, 11);

  const conflict = makeController();
  conflict.step(longitudinalInput(makeContext({ tick: 4000, speed: 5 }), {
    tick: 4000,
    profile,
    target: targetAt(10, 4000),
  }));
  const conflicting = conflict.step(longitudinalInput(makeContext({ tick: 4001, speed: 5 }), {
    tick: 4001,
    profile,
    target: targetAt(11, 4000),
  }));
  assert.equal(conflicting.reason, LONGITUDINAL_REASON.CONFLICTING_TARGET);
  assert.equal(conflicting.neutral, true);
  const staleTarget = makeController();
  staleTarget.step(longitudinalInput(makeContext({ tick: 4100, speed: 5 }), {
    tick: 4100,
    profile,
    target: targetAt(10, 4100),
  }));
  const older = staleTarget.step(longitudinalInput(makeContext({ tick: 4101, speed: 5 }), {
    tick: 4101,
    profile,
    target: targetAt(10, 4099),
  }));
  assert.equal(older.reason, LONGITUDINAL_REASON.STALE_TARGET);
  const futureTarget = makeController().step(longitudinalInput(makeContext({ tick: 4200, speed: 5 }), {
    tick: 4200,
    profile,
    target: targetAt(10, 4201),
  }));
  assert.equal(futureTarget.reason, LONGITUDINAL_REASON.FUTURE_TARGET);
  const missingTarget = makeController().step(longitudinalInput(makeContext({ tick: 4300, speed: 5 }), {
    tick: 4300,
    profile,
  }));
  assert.equal(missingTarget.reason, LONGITUDINAL_REASON.MISSING_TARGET);
  const mismatchedTarget = makeController().step(longitudinalInput(makeContext({ tick: 4400, speed: 5 }), {
    tick: 4400,
    profile,
    target: targetAt(10, 4400, 'v2'),
  }));
  assert.equal(mismatchedTarget.reason, LONGITUDINAL_REASON.PROFILE_VERSION_MISMATCH);
});

test('longitudinal returns neutral control with diagnostics on invalid/stale context, authority, suspension and profile loss', () => {
  const profile = makeProfile({ brake_reaction_delay: 0 });
  const vehicle = SEDAN_VEHICLE;
  const context = makeContext({ tick: 5000, speed: 10 });
  const base = longitudinalInput(context, {
    tick: 5000,
    profile,
    vehicle,
    target: targetAt(15, 5000),
  });

  const stale = makeController().step({ ...base, context: { ...context, tick: 4993 } });
  assert.equal(stale.neutral, true);
  assert.equal(stale.reason, LONGITUDINAL_REASON.STALE_CONTEXT);
  assert.equal(stale.accelerationMps2, 0);
  assert.equal(stale.throttle, 0);
  assert.equal(stale.brake, 0);
  assert.equal(stale.ok, false);

  const futureContext = makeController().step({ ...base, context: { ...context, tick: 5001 } });
  assert.equal(futureContext.reason, LONGITUDINAL_REASON.STALE_CONTEXT);
  const invalidContext = makeController().step({ ...base, context: null });
  assert.equal(invalidContext.reason, LONGITUDINAL_REASON.INVALID_CONTEXT);
  const foreignBody = makeController({ bodyToken: 'veh-2' }).step(base);
  assert.equal(foreignBody.reason, LONGITUDINAL_REASON.FOREIGN_BODY);
  const foreignSession = makeController({ sessionId: 'other-session' }).step(base);
  assert.equal(foreignSession.reason, LONGITUDINAL_REASON.FOREIGN_CONTEXT);
  const incarnation = makeController({ incarnation: 1 }).step({
    ...base,
    context: { ...context, actor: { ...context.actor, incarnation: 2 } },
  });
  assert.equal(incarnation.reason, LONGITUDINAL_REASON.INCARNATION_CHANGED);

  for (const authority of ['MANUAL', 'LEARNING']) {
    const result = makeController().step({ ...base, authority });
    assert.equal(result.neutral, true);
    assert.equal(result.reason, LONGITUDINAL_REASON.AUTHORITY_NOT_AUTO);
    assert.equal(result.accelerationMps2, 0);
  }
  const suspended = makeController().step({ ...base, suspended: true });
  assert.equal(suspended.neutral, true);
  assert.equal(suspended.reason, LONGITUDINAL_REASON.SUSPENDED);
  assert.equal(suspended.accelerationMps2, 0);
  const badSuspended = makeController().step({ ...base, suspended: 'yes' });
  assert.equal(badSuspended.reason, LONGITUDINAL_REASON.INVALID_INPUT);
  const badDt = makeController().step({ ...base, dt: 1 / 60 });
  assert.equal(badDt.reason, LONGITUDINAL_REASON.INVALID_INPUT);
  const badInput = makeController().step({ ...base, unknown: 1 });
  assert.equal(badInput.reason, LONGITUDINAL_REASON.INVALID_INPUT);

  const profileMismatch = makeController().step({ ...base, profileVersionId: 'v2' });
  assert.equal(profileMismatch.reason, LONGITUDINAL_REASON.PROFILE_VERSION_MISMATCH);
  assert.equal(profileMismatch.neutral, true);
  const invalidProfile = makeController().step({
    ...base,
    profile: { versionId: 'v1', parameters: {} },
  });
  assert.equal(invalidProfile.reason, LONGITUDINAL_REASON.PROFILE_INVALID);
  const invalidVehicle = makeController().step({
    ...base,
    vehicle: { classId: 'truck', forceCapMps2: 4, powerMps3: 60 },
  });
  assert.equal(invalidVehicle.reason, LONGITUDINAL_REASON.INVALID_VEHICLE);
  const invalidTarget = makeController().step({
    ...base,
    target: targetAt(-1, 5000),
  });
  assert.equal(invalidTarget.reason, LONGITUDINAL_REASON.INVALID_TARGET);
  const hugeTarget = makeController().step({
    ...base,
    target: targetAt(101, 5000),
  });
  assert.equal(hugeTarget.reason, LONGITUDINAL_REASON.INVALID_TARGET);

  const continuity = makeController();
  const first = continuity.step(base);
  assert.equal(first.ok, true);
  const skipped = continuity.step(longitudinalInput(makeContext({ tick: 5002, speed: 10 }), {
    tick: 5002,
    profile,
    target: targetAt(15, 5002),
  }));
  assert.equal(skipped.reason, LONGITUDINAL_REASON.TICK_NOT_CONSECUTIVE);
  assert.equal(skipped.neutral, true);
  const resumed = continuity.step(longitudinalInput(makeContext({ tick: 5002, speed: 10 }), {
    tick: 5002,
    profile,
    target: targetAt(15, 5002),
  }));
  assert.equal(resumed.ok, true);

  const authoritySwitch = makeController();
  authoritySwitch.step(base);
  const manual = authoritySwitch.step({
    ...base,
    tick: 5001,
    context: { ...context, tick: 5001 },
    authority: 'MANUAL',
    target: targetAt(15, 5001),
  });
  assert.equal(manual.reason, LONGITUDINAL_REASON.AUTHORITY_NOT_AUTO);
  const backAuto = authoritySwitch.step({
    ...base,
    tick: 5002,
    context: { ...context, tick: 5002 },
    target: targetAt(15, 5002),
  });
  assert.equal(backAuto.ok, true);
  assert.equal(backAuto.reason, LONGITUDINAL_REASON.ACCELERATING);

  const profileChangeController = makeController();
  profileChangeController.step(base);
  const changedProfile = makeProfile({
    desired_acceleration: 3,
    comfort_deceleration: 2,
    acceleration_jerk: 2,
    brake_reaction_delay: 0,
  }, { versionId: 'v2' });
  const changed = profileChangeController.step(longitudinalInput(makeContext({ tick: 5001, speed: 10 }), {
    tick: 5001,
    profile: changedProfile,
    profileVersionId: 'v2',
    target: targetAt(15, 5001, 'v2'),
  }));
  assert.equal(changed.ok, true);
  assert.ok(changed.diagnostics.includes(LONGITUDINAL_DIAGNOSTIC.PROFILE_CHANGED));
  assert.equal(changed.profileVersionId, 'v2');
});

test('longitudinal inhibits forward throttle at negative speed and has no AUTO reverse maneuver', () => {
  const profile = makeProfile({
    desired_acceleration: 6,
    comfort_deceleration: 2,
    acceleration_jerk: 15,
    brake_reaction_delay: 0,
  });
  const context = makeContext({ tick: 6000, speed: -2 });
  const controller = makeController();
  const result = controller.step(longitudinalInput(context, {
    tick: 6000,
    profile,
    vehicle: { classId: 'sedan', forceCapMps2: 8, powerMps3: 400 },
    target: targetAt(10, 6000),
  }));
  assert.equal(result.ok, true);
  assert.equal(result.accelerationMps2, 0);
  assert.equal(result.throttle, 0);
  assert.equal(result.brake, 0);
  assert.ok(result.requestedAccelerationMps2 > 0);
  assert.ok(result.diagnostics.includes(LONGITUDINAL_DIAGNOSTIC.REVERSE_INHIBITED));
  assert.equal(result.reason, LONGITUDINAL_REASON.COASTING);

  const reverseTarget = makeController().step(longitudinalInput(makeContext({ tick: 6000, speed: 0 }), {
    tick: 6000,
    profile,
    target: targetAt(-5, 6000),
  }));
  assert.equal(reverseTarget.reason, LONGITUDINAL_REASON.INVALID_TARGET);
  assert.equal(reverseTarget.neutral, true);
});

test('longitudinal controller replay is deterministic, frozen, resettable and disposable', () => {
  const profile = makeProfile({
    desired_acceleration: 1.5,
    comfort_deceleration: 2,
    acceleration_jerk: 2,
    brake_reaction_delay: 0.5,
  });
  const vehicle = SEDAN_VEHICLE;

  function runScenario() {
    const controller = makeController();
    const outputs = [];
    for (let tick = 7000; tick <= 7090; tick++) {
      const speed = tick < 7030 ? 15 : 8;
      const targetMps = tick < 7030 ? 5 : 12;
      const context = makeContext({ tick, speed });
      const input = longitudinalInput(context, {
        tick,
        profile,
        vehicle,
        ...(tick === 7000 || (tick - 7000) % 12 === 0 ? { target: targetAt(targetMps, tick) } : {}),
      });
      const snapshot = canonicalClone(input);
      const result = controller.step(input);
      assertDeepFrozen(result);
      assert.deepEqual(canonicalClone(input), snapshot);
      outputs.push(result);
    }
    return { outputs, stats: controller.stats() };
  }

  const first = assertDeterministic(runScenario);
  assert.equal(first.outputs.length, 91);
  assert.ok(first.outputs.some((entry) => entry.ok));
  assert.ok(first.outputs.every((entry) => entry.accelerationMps2 >= -8 && entry.accelerationMps2 <= 4));
  assert.equal(first.stats.steps, 91);
  assert.equal(first.stats.okSteps + first.stats.neutralSteps, 91);

  const controller = makeController();
  controller.step(longitudinalInput(makeContext({ tick: 8000, speed: 5 }), {
    tick: 8000,
    profile,
    target: targetAt(15, 8000),
  }));
  assert.equal(controller.stats().steps, 1);
  assert.equal(controller.reset(), true);
  assert.equal(controller.stats().steps, 0);
  assert.equal(controller.stats().lastTick, null);
  assert.equal(controller.dispose(), undefined);
  assert.equal(controller.disposed, true);
  controller.dispose();
  assert.throws(() => controller.step(longitudinalInput(makeContext({ tick: 8001, speed: 5 }), {
    tick: 8001,
    profile,
    target: targetAt(15, 8001),
  })), /disposed/);
});

/* ----------------------------------------------------------------------- */
/* End-to-end policy chain                                                 */
/* ----------------------------------------------------------------------- */

test('cruise -> following -> longitudinal chain is deterministic and bounded by limits', () => {
  const profile = makeProfile({
    speed_delta_urban: 2,
    curve_lateral_accel: 2.5,
    intersection_approach_speed: 6,
    following_min_gap: 3,
    following_time_headway: 1.8,
    queue_standstill_gap: 2,
    following_speed_gain: 0.7,
    desired_acceleration: 1.5,
    comfort_deceleration: 2,
    acceleration_jerk: 2,
    brake_reaction_delay: 0.5,
  });
  const vehicle = { classId: 'compact', forceCapMps2: 4, powerMps3: 60 };
  const context = makeContext({
    tick: 9000,
    speed: 12,
    category: 'urban',
    speedLimitMps: 13.89,
    leader: leaderFound({ gapM: 25, speedMps: 9 }),
  });

  function runChain() {
    const cruise = evaluateCruiseTarget(cruiseInput(context, { profile, vehicle }));
    const following = evaluateFollowing(followingInput(context, {
      profile,
      cruiseTargetMps: cruise.targetMps,
    }));
    const controller = makeController();
    const command = controller.step(longitudinalInput(context, {
      tick: 9000,
      profile,
      vehicle,
      target: targetAt(following.targetMps, 9000),
    }));
    return { cruise, following, command };
  }
  const result = assertDeterministic(runChain);
  assert.equal(result.cruise.ok, true);
  assertClose(result.cruise.targetMps, 15.89);
  assert.equal(result.following.ok, true);
  assert.ok(result.following.targetMps <= result.cruise.targetMps);
  assert.equal(result.command.ok, true);
  assert.equal(result.command.reason, LONGITUDINAL_REASON.BRAKING_REACTION_DELAY);
  assert.ok(result.command.accelerationMps2 <= result.command.technicalLimits.positiveLimitMps2);
  assert.ok(result.command.accelerationMps2 >= -result.command.technicalLimits.negativeLimitMps2);
  assert.ok(Math.abs(result.command.accelerationMps2) <= Math.abs(2 * (result.following.targetMps - 12)));
});

test('cruise, following and longitudinal modules stay pure ES modules without renderer, DOM or wall clock', () => {
  const files = ['policy-profile.js', 'cruise-targets.js', 'following.js', 'longitudinal.js'];
  const forbidden = [
    /\bfrom\s+['"][^'"]*three[^'"]*['"]/,
    /\bimport\s*\(/,
    /\bdocument\b/,
    /\bwindow\b/,
    /\bperformance\s*\.\s*now\b/,
    /\bDate\s*\.\s*now\b/,
    /\bnew\s+Date\b/,
    /\bMath\s*\.\s*random\b/,
    /\bsetTimeout\b/,
    /\bsetInterval\b/,
    /\brequestAnimationFrame\b/,
    /\bAudioContext\b/,
  ];
  for (const file of files) {
    const url = new URL(`../src/sim/autonomy/${file}`, import.meta.url);
    const source = readFileSync(url, 'utf8');
    const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    for (const pattern of forbidden) {
      assert.equal(pattern.test(code), false, `${file} must not match ${pattern}`);
    }
  }
});
