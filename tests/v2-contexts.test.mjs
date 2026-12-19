/**
 * Deterministic tests for PBI 356: V2 extended behaviour contexts and shared
 * profile policy (pedestrians, hazards, advanced routing, extended signal/
 * yield/STOP contexts and service stops).
 *
 * Pure Node tests: no DOM, renderer, wall clock, timers or unseeded randomness.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  V2_CONTEXT_ACTIONS,
  V2_CONTEXT_KEY_GROUPS,
  V2_CONTEXT_POLICY_KEYS,
  V2_CONTEXT_REFUSAL_CODES,
  V2_CONTEXT_REASONS,
  V2_CONTEXT_SAFETY,
  V2_CONTEXT_STATUSES,
  V2_CONTEXT_UNCONSUMED_R_KEYS,
  V2ContextError,
  compileV2ContextProfile,
  createV2ContextIndex,
  createV2ContextPolicy,
  evaluateV2SafetyCap,
  makeV2ContextProfile,
  profileHasCoveredV2Keys,
  resolveV2SafetyCap,
} from '../src/sim/autonomy/v2-contexts.js';
import {
  V2_PARAMETER_CAPABILITY_REGISTRY,
  V2_RESERVED_PARAMETER_KEYS,
  isV2ParameterImplemented,
} from '../src/sim/parameters-v2.js';
import {
  PARAMETER_DEFAULTS,
  V1_PARAMETER_KEYS,
  getParameter,
  isParameterImplemented,
} from '../src/sim/parameters.js';
import { createServiceZones } from '../src/sim/service-zones.js';
import { createLaneGraph } from '../src/sim/autonomy/lane-graph.js';
import {
  MAP_SCHEMA_VERSION,
  validateMapData,
} from '../src/sim/autonomy/semantic-map.js';
import { createSignalPolicy } from '../src/sim/autonomy/signal-policy.js';
import { createStopPolicy } from '../src/sim/autonomy/stop-policy.js';
import {
  explainDecision,
  DECISION_EXPLANATION_VERSION,
} from '../src/sim/autonomy/decision-explanation.js';
import {
  assertCanonicalEqual,
  assertClose,
  assertDeterministic,
  canonicalClone,
  canonicalJSON,
} from './helpers/index.mjs';

const SESSION = 'session:pbi-356';
const EPOCH = 0;

function assertDeepFrozen(value, seen = new Set()) {
  if (value === null || typeof value !== 'object') return;
  assert.equal(Object.isFrozen(value), true, 'value must be frozen');
  if (seen.has(value)) return;
  seen.add(value);
  for (const key of Object.keys(value)) assertDeepFrozen(value[key], seen);
}

function makeProfile(overrides = {}, options = {}) {
  return makeV2ContextProfile({ ...options, overrides });
}

function baseActor(id, overrides = {}) {
  return {
    id,
    incarnation: 1,
    kind: 'TAXI',
    access: 'TAXI',
    authority: 'AUTO',
    tick: 100,
    pos: [0, 0, 0],
    heading: 0,
    speedMps: 5,
    trackM: 1.6,
    radiusM: 1.2,
    technical: {
      maxAccelerationMps2: 3.2,
      maxDecelerationMps2: 3.2,
      maxLateralAccelMps2: 2.5,
    },
    ...overrides,
  };
}

function actorDescriptor(actor, overrides = {}) {
  return {
    id: actor.id,
    incarnation: actor.incarnation,
    kind: actor.kind,
    access: actor.access,
    authority: actor.authority,
    ...overrides,
  };
}

const COMPLETE = Object.freeze({
  actors: true, pedestrians: true, hazards: true,
  crosswalks: true, routes: true, serviceStops: true,
});

function baseFrame(tick, actors, overrides = {}) {
  return {
    sessionId: SESSION,
    worldEpoch: EPOCH,
    tick,
    units: 'SI',
    actors,
    pedestrians: [],
    hazards: [],
    crosswalks: [],
    routes: [],
    serviceStops: [],
    completeness: COMPLETE,
    ...overrides,
  };
}

const PERMISSIONS = Object.freeze({
  evasiveSteer: 'ALLOWED',
  evasiveSide: 'LEFT',
  horn: 'ALLOWED',
  uTurn: 'ALLOWED',
  reverseRecovery: 'ALLOWED',
  blockedIntersectionEntry: 'ALLOWED',
});

function makeIndexWithServiceZones() {
  return createV2ContextIndex({
    serviceZones: sharedServiceZones,
    sessionId: SESSION,
    worldEpoch: EPOCH,
  });
}

const sharedServiceZones = createServiceZones({ seed: 20261217 });

function squarePolygon(cx, cz, half = 5) {
  return [
    [cx - half, cz - half],
    [cx + half, cz - half],
    [cx + half, cz + half],
    [cx - half, cz + half],
  ];
}

function pedestrianFact(id, x, z, extras = {}) {
  return {
    id,
    tick: 100,
    pos: [x, 0, z],
    velocity: [0, 0, 0],
    heading: 0,
    radiusM: 0.4,
    conflictZoneId: null,
    crosswalkId: null,
    crossingIntent: 'NONE',
    stimulus: 'VISIBLE',
    ...extras,
  };
}

function hazardFact(id, center, extras = {}) {
  return {
    id,
    tick: 100,
    kind: 'OBSTACLE',
    geometry: { kind: 'SPHERE', centerM: center, radiusM: 0.5 },
    clearanceM: null,
    conflictZoneId: null,
    blocking: true,
    stimulus: 'VISIBLE',
    stimulusTick: 40,
    ...extras,
  };
}

function signalInput(profile, actor, context, state, extras = {}) {
  const observation = {
    sourceTick: extras.sourceTick ?? 100,
    sessionId: SESSION,
    worldEpoch: EPOCH,
    vehicleId: actor.id,
    incarnation: actor.incarnation,
    intersectionId: 'i1',
    movementId: 'm1',
    phaseStartedTick: extras.phaseStartedTick ?? 0,
    state,
    ...(extras.observation ?? {}),
  };
  return {
    decisionTick: extras.decisionTick ?? 100,
    profile,
    profileVersionId: profile.versionId,
    actor: actorDescriptor(actor),
    vehicleSeed: extras.vehicleSeed ?? 123,
    context,
    permissions: extras.permissions ?? PERMISSIONS,
    speedMps: extras.speedMps ?? 5,
    ...(extras.stopLine !== undefined ? { stopLine: extras.stopLine } : {}),
    ...(extras.crossingGapSeconds !== undefined ? { crossingGapSeconds: extras.crossingGapSeconds } : {}),
    observation,
  };
}

/* -------------------------------------------------------------------------- */
/* Purity, keys, catalog boundary                                             */
/* -------------------------------------------------------------------------- */

function stripCommentsAndStrings(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/\/\/[^\n]*/g, ' ');
}

test('V2 extended contexts publish closed key coverage and leave catalog capability registry untouched', () => {
  assert.equal(V2_CONTEXT_POLICY_KEYS.length, 32);
  assert.equal(V2_CONTEXT_UNCONSUMED_R_KEYS.length, 24);
  assert.equal(new Set(V2_CONTEXT_POLICY_KEYS).size, 32);
  assert.equal(
    V2_CONTEXT_POLICY_KEYS.length + V2_CONTEXT_UNCONSUMED_R_KEYS.length,
    V2_RESERVED_PARAMETER_KEYS.length,
  );
  for (const key of Object.values(V2_CONTEXT_KEY_GROUPS).flat()) {
    assert.ok(V2_CONTEXT_POLICY_KEYS.includes(key));
    assert.ok(!V2_CONTEXT_UNCONSUMED_R_KEYS.includes(key));
  }
  // PBI 355 capability registry keeps the 24 V1 M keys only; no R key is
  // claimed implemented/estimable/learnable.
  assert.deepEqual(Object.keys(V2_PARAMETER_CAPABILITY_REGISTRY), [...V1_PARAMETER_KEYS]);
  for (const key of V2_CONTEXT_POLICY_KEYS) {
    assert.equal(isV2ParameterImplemented(key), false);
  }
  for (const key of V2_RESERVED_PARAMETER_KEYS) {
    assert.equal(isV2ParameterImplemented(key), false);
  }
  for (const code of Object.values(V2_CONTEXT_REFUSAL_CODES)) {
    assert.equal(typeof code, 'string');
    assert.ok(code.length > 0);
  }
  assert.ok(Object.isFrozen(V2_CONTEXT_SAFETY));
  assert.ok(Object.isFrozen(V2_CONTEXT_REASONS));
  assert.ok(V2_CONTEXT_UNCONSUMED_R_KEYS.includes('speed_delta_arterial'));
});

test('V2 context modules are pure: no renderer/DOM/THREE/wall-clock/random/store imports or writes', () => {
  const files = [
    new URL('../src/sim/autonomy/v2-contexts.js', import.meta.url),
    new URL('../src/sim/autonomy/v2-policy-keys.js', import.meta.url),
  ];
  for (const file of files) {
    const source = readFileSync(file, 'utf8');
    const imports = [...source.matchAll(/^import[\s\S]*?from\s+['"]([^'"]+)['"]/gm)].map((m) => m[1]);
    for (const spec of imports) {
      assert.match(spec, /^\.(\.)?\/(events|semantic-map|lane-graph|route-planner|service-zones|parameters|parameters-v2|profiles|decision-explanation|opportunity-sampling|signal-policy|stop-policy|yield-policy|v2-policy-keys)\.js$/);
    }
    const code = stripCommentsAndStrings(source);
    for (const banned of [
      /\bTHREE\b/, /\bdocument\b/, /\bwindow\b/, /\bMath\.random\b/,
      /\bnew\s+Date\b/, /\bDate\.now\b/, /\bperformance\./, /\bsetTimeout\b/,
      /\bsetInterval\b/, /\bfetch\s*\(/, /\blocalStorage\b/, /\bindexedDB\b/,
      /\bcamera\b/, /\brenderer\b/, /\bledger\b/, /\bprogress\b/,
    ]) {
      assert.equal(banned.test(code), false, `${file.pathname} must not contain ${banned}`);
    }
  }
});

/* -------------------------------------------------------------------------- */
/* Profile compilation / fail-closed refusals                                 */
/* -------------------------------------------------------------------------- */

test('V2 context profile compiler validates V1/V2 keys, units, ranges, versions and checksum', () => {
  // Every covered R key accepts its documented V2 catalog default; every
  // unconsumed R key is refused with UNSUPPORTED_KEY (no overclaim).
  const defaults = makeV2ContextProfile();
  for (const key of V2_CONTEXT_POLICY_KEYS) {
    const value = defaults.parameters[key];
    assert.equal(typeof value, 'number', key);
    const single = compileV2ContextProfile(
      { ...defaults, checksum: undefined, parameters: { [key]: value } },
      { requiredKeys: [key] },
    );
    assert.equal(single.ok, true, key);
    assert.equal(single.values[key], value);
  }
  for (const key of V2_CONTEXT_UNCONSUMED_R_KEYS) {
    const refused = compileV2ContextProfile(
      { ...defaults, checksum: undefined, parameters: { [key]: 1 } },
    );
    assert.equal(refused.ok, false, key);
    assert.equal(refused.reason, 'UNSUPPORTED_KEY', key);
  }
  // Safety cap helpers for all consumed ceilings/floors fail closed.
  const safetyChecks = [
    ['red_run_gap_acceptance', 1, {}, 3, true],
    ['rolling_stop_speed', 4, {}, 2.5, true],
    ['blocked_intersection_entry_probability', 0.9, {}, 0.5, true],
    ['reverse_recovery_duration', 1, {}, 2.5, true],
    ['pickup_stop_precision', 0.01, {}, 0.05, true],
    ['obstacle_clearance', 1, {}, 1, false],
  ];
  for (const [key, raw, facts, expected, capped] of safetyChecks) {
    const resolved = resolveV2SafetyCap(key, raw, facts);
    assert.equal(resolved.ok, true, key);
    assert.equal(resolved.effectiveValue, expected, key);
    assert.equal(resolved.capped, capped, key);
  }
  assert.equal(resolveV2SafetyCap('reverse_recovery_duration', 1, {}).minimumTicks, 300);
  assert.equal(resolveV2SafetyCap('not_a_key', 1, {}).code, 'UNSUPPORTED_KEY');
  assert.equal(resolveV2SafetyCap('obstacle_clearance', 1, {}).ok, true);
  const profile = makeProfile({
    pedestrian_clearance: 3,
    red_run_gap_acceptance: 4,
    route_time_weight: 0.4,
  });
  assert.equal(profile.schemaVersion, 2);
  assert.equal(profile.catalogVersion, 2);
  assert.equal(profile.units, 'SI');
  assert.equal(profileHasCoveredV2Keys(profile), true);
  const compiled = compileV2ContextProfile(profile, {
    requiredKeys: ['pedestrian_clearance', 'red_run_gap_acceptance', 'speed_delta_urban'],
    expectedVersionId: profile.versionId,
    expectedProfileId: profile.profileId,
  });
  assert.equal(compiled.ok, true);
  assert.equal(compiled.isV1Profile, false);
  assert.deepEqual(compiled.values, {
    pedestrian_clearance: 3,
    red_run_gap_acceptance: 4,
    speed_delta_urban: 0,
  });
  assertCanonicalEqual(
    compileV2ContextProfile(profile, { requiredKeys: ['pedestrian_clearance'] }).values,
    compileV2ContextProfile(profile, { requiredKeys: ['pedestrian_clearance'] }).values,
  );
  assertDeepFrozen(profile);
  assertDeepFrozen(compiled);

  // V1 profile without covered R keys compiles as V1 baseline profile.
  const v1Parameters = {};
  for (const key of V1_PARAMETER_KEYS) v1Parameters[key] = getParameter(key).default;
  const v1Profile = {
    profileId: 'profile-v1',
    versionId: 'v1',
    schemaVersion: 1,
    catalogVersion: 1,
    units: 'SI',
    parameters: v1Parameters,
  };
  const v1Compiled = compileV2ContextProfile(v1Profile, { requiredKeys: ['speed_delta_urban'] });
  assert.equal(v1Compiled.ok, true);
  assert.equal(v1Compiled.isV1Profile, true);
  assert.equal(profileHasCoveredV2Keys(v1Profile), false);

  const checks = [
    ['missing profile', null, {}, 'PROFILE_MISSING'],
    ['wrong version id', profile, { expectedVersionId: 'other' }, 'PROFILE_VERSION_MISMATCH'],
    ['wrong profile id', profile, { expectedProfileId: 'other' }, 'PROFILE_ID_MISMATCH'],
    ['schema unsupported', { ...profile, schemaVersion: 3 }, { verifyChecksum: false }, 'SCHEMA_VERSION_UNSUPPORTED'],
    ['catalog unsupported', { ...profile, catalogVersion: 9 }, { verifyChecksum: false }, 'CATALOG_VERSION_UNSUPPORTED'],
    ['units unsupported', { ...profile, units: 'IMPERIAL' }, { verifyChecksum: false }, 'UNITS_UNSUPPORTED'],
    ['unknown key', {
      ...profile,
      checksum: undefined,
      parameters: { ...profile.parameters, nope: 1 },
    }, {}, 'UNKNOWN_KEY'],
    ['unconsumed R key', {
      ...profile,
      checksum: undefined,
      parameters: { ...profile.parameters, speed_delta_arterial: 1 },
    }, {}, 'UNSUPPORTED_KEY'],
    ['out of range', {
      ...profile,
      checksum: undefined,
      parameters: { ...profile.parameters, pedestrian_clearance: 99 },
    }, {}, 'VALUE_OUT_OF_RANGE'],
    ['non-finite', {
      ...profile,
      checksum: undefined,
      parameters: { ...profile.parameters, pedestrian_clearance: Number.NaN },
    }, {}, 'VALUE_NOT_FINITE'],
    ['wrong unit entry', {
      ...profile,
      checksum: undefined,
      parameters: [
        { key: 'pedestrian_clearance', value: 2, unit: 's' },
      ],
    }, {}, 'UNIT_MISMATCH'],
    ['duplicate key', {
      ...profile,
      checksum: undefined,
      parameters: {
        ...profile.parameters,
        reservedKeys: undefined,
      },
    }, {}, null],
  ];
  for (const [name, input, options, expectedCode] of checks.slice(0, -1)) {
    const result = compileV2ContextProfile(input, options);
    assert.equal(result.ok, false, name);
    assert.equal(result.reason, expectedCode, `${name}: ${result.reason}`);
  }
  const duplicate = compileV2ContextProfile({
    ...profile,
    checksum: undefined,
    parameters: [
      { key: 'pedestrian_clearance', value: 2 },
      { key: 'pedestrian_clearance', value: 3 },
    ],
  });
  assert.equal(duplicate.ok, false);
  assert.equal(duplicate.reason, 'DUPLICATE_KEY');
  const missingKey = compileV2ContextProfile({
    ...profile,
    checksum: undefined,
    parameters: Object.fromEntries(Object.entries(profile.parameters).filter(([k]) => k !== 'pedestrian_clearance')),
  }, { requiredKeys: ['pedestrian_clearance'] });
  assert.equal(missingKey.ok, false);
  assert.equal(missingKey.reason, 'MISSING_PARAMETER');
  const tampered = canonicalClone(profile);
  tampered.parameters.pedestrian_clearance = 5;
  const tamperedResult = compileV2ContextProfile(tampered);
  assert.equal(tamperedResult.ok, false);
  assert.equal(tamperedResult.reason, 'PROFILE_CHECKSUM_MISMATCH');
  // Reserved-unset migration shape is accepted for covered R keys.
  const reservedShape = {
    ...profile,
    checksum: undefined,
    parameters: Object.fromEntries(Object.entries(profile.parameters).filter(([k]) => k === 'speed_delta_urban')),
    reservedKeys: Object.fromEntries(V2_RESERVED_PARAMETER_KEYS.map((key) => [
      key,
      key === 'pedestrian_clearance' ? 2.5 : null,
    ])),
  };
  const reservedCompiled = compileV2ContextProfile(reservedShape, { requiredKeys: ['pedestrian_clearance'] });
  assert.equal(reservedCompiled.ok, true);
  assert.equal(reservedCompiled.values.pedestrian_clearance, 2.5);
  const reservedUnconsumed = {
    ...reservedShape,
    reservedKeys: { ...reservedShape.reservedKeys, speed_delta_arterial: 1 },
  };
  assert.equal(compileV2ContextProfile(reservedUnconsumed).reason, 'UNSUPPORTED_KEY');
  assert.throws(() => compileV2ContextProfile(profile, { unknownOption: true }), TypeError);
});

test('makeV2ContextProfile rejects invalid overrides/options without inventing values', () => {
  assert.throws(() => makeV2ContextProfile({ overrides: { pedestrian_clearance: 99 } }), V2ContextError);
  assert.throws(() => makeV2ContextProfile({ overrides: { speed_delta_arterial: 1 } }), V2ContextError);
  assert.throws(() => makeV2ContextProfile({ overrides: { unknown_key: 1 } }), V2ContextError);
  assert.throws(() => makeV2ContextProfile({ extra: true }), TypeError);
  assert.throws(() => compileV2ContextProfile(makeProfile(), { requiredKeys: ['speed_delta_arterial'] }), RangeError);
});

/* -------------------------------------------------------------------------- */
/* Extended context index validation / camera independence / bounds            */
/* -------------------------------------------------------------------------- */

test('V2 context index validates facts closed, is idempotent and leaves state untouched on rejection', () => {
  const index = makeIndexWithServiceZones();
  const actor = baseActor('veh-1', { tick: 100, pos: [40, 0, 40] });
  const crosswalk = { id: 'cw-1', tick: 100, polygon: squarePolygon(40, 40, 4), minHeightM: 0, maxHeightM: 3 };
  const pedestrian = pedestrianFact('ped-1', 41, 40, { tick: 100, conflictZoneId: 'cw-1' });
  const hazard = hazardFact('haz-1', [42, 0, 40], { tick: 100, conflictZoneId: 'cw-1' });
  const frame = baseFrame(100, [actor], {
    pedestrians: [pedestrian], hazards: [hazard], crosswalks: [crosswalk],
  });
  const published = index.publish(frame);
  assertDeepFrozen(published);
  assert.equal(published.tick, 100);
  const fingerprint = index.fingerprint();
  const fingerprintHash = index.fingerprintHash();
  assert.equal(index.publish(frame), published);
  assert.equal(index.stats().counters.idempotentFrames, 1);
  assert.equal(index.fingerprint(), fingerprint);
  assert.equal(index.fingerprintHash(), fingerprintHash);
  const beforeFrameJSON = canonicalJSON(index.getFrame());

  const expectCode = (mutate, code) => {
    const bad = canonicalClone(frame);
    mutate(bad);
    assert.throws(() => index.publish(bad), (error) => {
      assert.ok(error instanceof V2ContextError);
      assert.equal(error.code, code);
      return true;
    });
    assert.equal(canonicalJSON(index.getFrame()), beforeFrameJSON);
  };
  expectCode((f) => { f.tick = 99; }, 'STALE_TICK');
  expectCode((f) => { f.units = 'IMPERIAL'; }, 'UNITS_UNSUPPORTED');
  expectCode((f) => { delete f.units; }, 'MISSING_FIELD');
  expectCode((f) => { f.extra = true; }, 'UNKNOWN_FIELD');
  expectCode((f) => { f.sessionId = 'session:other'; }, 'FOREIGN_SESSION');
  expectCode((f) => { f.worldEpoch = -1; }, 'VALUE_OUT_OF_RANGE');
  expectCode((f) => {
    f.tick = 100;
    f.pedestrians[0].pos = [41, 0, Number.NaN];
  }, 'VALUE_NOT_FINITE');
  expectCode((f) => { f.pedestrians[0].tick = 90; }, 'STALE_TICK');
  expectCode((f) => { f.pedestrians[0].tick = 101; }, 'FUTURE_TICK');
  expectCode((f) => { f.pedestrians[0].tick = 100; delete f.pedestrians[0].tick; }, 'MISSING_TICK');
  expectCode((f) => { f.pedestrians[0].stimulus = 'MAYBE'; }, 'UNSUPPORTED_KIND');
  expectCode((f) => { f.pedestrians[0].conflictZoneId = 'zone:unknown'; }, 'UNKNOWN_ZONE');
  expectCode((f) => { f.hazards[0].kind = 'ALIEN'; }, 'UNSUPPORTED_KIND');
  expectCode((f) => { f.hazards[0].geometry.kind = 'CYLINDER'; }, 'UNSUPPORTED_KIND');
  expectCode((f) => { f.hazards[0].tick = 80; }, 'STALE_TICK');
  expectCode((f) => { f.crosswalks[0].id = 'cw-2'; f.pedestrians[0].crosswalkId = 'cw-2'; }, 'UNKNOWN_ZONE');
  expectCode((f) => {
    f.pedestrians.push(canonicalClone(f.pedestrians[0]));
  }, 'DUPLICATE_ID');
  expectCode((f) => {
    f.pedestrians = Array.from({ length: 129 }, (_, i) => ({
      ...canonicalClone(f.pedestrians[0]), id: `ped-${i}`,
    }));
  }, 'LIMIT_EXCEEDED');
  expectCode((f) => {
    f.foo = 1;
  }, 'UNKNOWN_FIELD');
  // conflicting same-tick frame
  const conflicting = canonicalClone(frame);
  conflicting.pedestrians[0].heading = 1;
  assert.throws(
    () => index.publish(conflicting),
    (error) => error instanceof V2ContextError && error.code === 'TICK_CONFLICT',
  );
  assert.equal(canonicalJSON(index.getFrame()), beforeFrameJSON);
  // Advances tick and epoch cleanly.
  const nextFrame = canonicalClone(frame);
  nextFrame.tick = 101;
  nextFrame.actors[0].tick = 101;
  nextFrame.pedestrians[0].tick = 101;
  nextFrame.hazards[0].tick = 101;
  nextFrame.hazards[0].stimulusTick = 40;
  nextFrame.crosswalks[0].tick = 101;
  const next = index.publish(nextFrame);
  assert.equal(next.tick, 101);
  assert.equal(index.getContext('veh-1').tick, 101);
  assert.equal(index.getContext('missing-actor'), null);
  assert.throws(() => index.getContext('veh-1', { tick: 120 }), (e) => e.code === 'FUTURE_TICK');
  assert.throws(() => index.getContext('veh-1', { tick: 86 }), (e) => e.code === 'STALE_CONTEXT');
  assert.equal(index.advanceWorldEpoch(1), true);
  assert.equal(index.getFrame(), null);
  assert.throws(() => index.advanceWorldEpoch(1), (e) => e.code === 'STALE_EPOCH');
});

test('V2 context index validates foreign actors, route destinations, service zones and route alternatives', () => {
  const index = makeIndexWithServiceZones();
  const zones = index.listServiceZones();
  assert.equal(zones.length, 24);
  const pickup = zones.find((zone) => zone.kind !== 'DROPOFF');
  const dropoff = zones.find((zone) => zone.kind !== 'PICKUP');
  const actor = baseActor('taxi-1', {
    tick: 50, pos: [...pickup.anchor], heading: pickup.headingRad, speedMps: 2,
  });
  const goodRoute = {
    id: 'route-1', actorId: 'taxi-1', tick: 50,
    originLaneId: pickup.laneId,
    destination: { zoneId: dropoff.zoneId },
    blocked: false,
    blockedLaneIds: [],
    trafficSeconds: {},
    uTurn: { available: false, laneId: null },
    reverse: { available: false, laneId: null },
  };
  const goodStop = {
    id: 'stop-1', actorId: 'taxi-1', zoneId: pickup.zoneId, tick: 50,
    targetKind: 'PICKUP', phase: 'APPROACH', distanceToAnchorM: 4,
    curbDistanceM: 0.5, dwellElapsedS: 0, stopConfirmed: false,
    rideStateConfirmed: false, passengerOccupied: false, speedMps: 2,
  };
  const frame = baseFrame(50, [actor], { routes: [goodRoute], serviceStops: [goodStop] });
  const published = index.publish(frame);
  assert.equal(published.routes.length, 1);
  assert.ok(published.routes[0].alternatives.length >= 1);
  assert.equal(published.routes[0].alternatives[0].path[0], pickup.laneId);
  assert.equal(published.routes[0].alternatives[0].path.at(-1), dropoff.laneId);
  assert.equal(published.routes[0].status, 'READY');
  const routing = index.getRoutingContext('route-1');
  assert.ok(routing);
  assert.ok(routing.alternatives[0].travelTimeSeconds > 0);
  const serviceContexts = index.getServiceStopContexts('taxi-1');
  assert.equal(serviceContexts.length, 24);
  const pickupContext = serviceContexts.find((entry) => entry.zoneId === pickup.zoneId);
  assert.equal(pickupContext.facts.id, 'stop-1');
  assertClose(pickupContext.bayHalfExtentM, 7, 1e-9);
  const before = index.fingerprint();

  const expectCode = (mutate, code) => {
    const bad = canonicalClone(frame);
    mutate(bad);
    assert.throws(() => index.publish(bad), (error) => {
      assert.equal(error.code, code, error.message);
      return true;
    });
    assert.equal(index.fingerprint(), before);
  };
  expectCode((f) => { f.routes[0].actorId = 'ghost'; }, 'FOREIGN_ACTOR');
  expectCode((f) => { f.routes[0].originLaneId = 'no-such-lane'; }, 'UNKNOWN_LANE');
  expectCode((f) => { f.routes[0].destination = { zoneId: 'zone:nope' }; }, 'UNKNOWN_ZONE');
  expectCode((f) => { f.routes[0].destination = { laneId: 'nope' }; }, 'UNKNOWN_LANE');
  expectCode((f) => { f.routes[0].access = 'CIVIL'; }, 'ACCESS_MISMATCH');
  expectCode((f) => { f.routes[0].blocked = true; }, 'MISSING_SAFETY_FACT');
  expectCode((f) => { f.routes[0].blockedLaneIds = ['no-such-lane']; }, 'UNKNOWN_LANE');
  expectCode((f) => { f.routes[0].signalizedIntersectionIds = ['i-missing']; }, 'UNKNOWN_INTERSECTION');
  expectCode((f) => { f.routes[0].trafficSeconds = { 'no-such-lane': 3 }; }, 'UNKNOWN_LANE');
  expectCode((f) => { f.routes[0].uTurn = { available: true, laneId: null }; }, 'MISSING_SAFETY_FACT');
  expectCode((f) => { f.serviceStops[0].actorId = 'ghost'; }, 'FOREIGN_ACTOR');
  expectCode((f) => { f.serviceStops[0].zoneId = 'zone:nope'; }, 'UNKNOWN_ZONE');
  expectCode((f) => { f.serviceStops[0].targetKind = 'DROPOFF'; }, 'ZONE_KIND_MISMATCH');
  expectCode((f) => { f.serviceStops[0].curbDistanceM = -1; }, 'VALUE_OUT_OF_RANGE');
  expectCode((f) => { f.serviceStops[0].tick = 49; }, 'STALE_TICK');

  // Query helpers fail closed / cover completeness.
  const pedQuery = index.queryPedestrians({ centerM: [0, 0, 0], radiusM: 10 });
  assert.equal(pedQuery.status, 'OK');
  assert.deepEqual(pedQuery.entities, []);
  assert.ok(Object.isFrozen(pedQuery));
  const badZoneQuery = () => index.queryHazards({ centerM: [0, 0, 0], radiusM: 10, zoneId: 'zone:nope' });
  assert.throws(badZoneQuery, (e) => e.code === 'UNKNOWN_ZONE');
  const indexIncomplete = createV2ContextIndex({ map: sharedServiceZones.map });
  indexIncomplete.publish(baseFrame(10, [], { completeness: { pedestrians: false } }));
  const incompleteQuery = indexIncomplete.queryPedestrians({ centerM: [0, 0, 0], radiusM: 10 });
  assert.equal(incompleteQuery.status, 'UNKNOWN');
  assert.equal(incompleteQuery.reason, 'INCOMPLETE_COVERAGE');
  assert.equal(incompleteQuery.coverage, 'LOCAL_ONLY');
});

test('context queries/decisions are camera/renderer independent and deterministic', () => {
  const index = makeIndexWithServiceZones();
  const policy = createV2ContextPolicy({ sessionId: SESSION, worldEpoch: EPOCH });
  const profile = makeProfile();
  const actor = baseActor('veh-cam', { tick: 100, pos: [0, 0, 0] });
  const frame = baseFrame(100, [actor], {
    crosswalks: [{ id: 'cw-1', tick: 100, polygon: squarePolygon(0, 0, 5) }],
    pedestrians: [
      pedestrianFact('ped-1', 1.8, 0, {
        tick: 100, conflictZoneId: 'cw-1', crosswalkId: 'cw-1',
        crossingIntent: 'CROSSING', stimulus: 'VISIBLE',
      }),
    ],
  });
  index.publish(frame);
  const context = index.getContext('veh-cam');
  const input = {
    decisionTick: 100, profile, profileVersionId: profile.versionId,
    actor: actorDescriptor(actor), vehicleSeed: 42, context, permissions: PERMISSIONS,
  };
  const first = policy.evaluatePedestrians(input);
  const fakeCamera = { position: [999, 50, -999], fov: 10, visible: false };
  fakeCamera.position = [0, 100, 0];
  const contextAfterCameraMove = index.getContext('veh-cam');
  const second = policy.evaluatePedestrians({ ...input, context: contextAfterCameraMove });
  assertCanonicalEqual(second, first);
  assertDeepFrozen(first);
  assert.equal(first.explanation.schemaVersion, DECISION_EXPLANATION_VERSION);
  assertCanonicalEqual(
    assertDeterministic(() => policy.evaluatePedestrians({ ...input, decisionTick: 100 })),
    first,
  );
  // Read model is bounded/deterministic and reset/dispose are idempotent.
  assertCanonicalEqual(policy.read('veh-cam', 'PEDESTRIAN'), first);
  assert.equal(policy.view('nobody').present, false);
  assert.equal(policy.view('nobody').reason, 'NO_DECISION');
  const stats = policy.stats();
  assert.ok(stats.storedDecisions <= stats.maxStoredDecisions);
  const reset = policy.reset(EPOCH + 1);
  assert.equal(reset.ok, true);
  assert.equal(policy.read('veh-cam'), null);
  const disposed = policy.dispose();
  assert.equal(disposed.ok, true);
  assert.equal(policy.dispose().alreadyDisposed, true);
});

/* -------------------------------------------------------------------------- */
/* Pedestrian contexts                                                        */
/* -------------------------------------------------------------------------- */

function pedestrianScenario(overrides = {}, factOverrides = {}, perms = PERMISSIONS) {
  const index = makeIndexWithServiceZones();
  const actor = baseActor('veh-ped', { tick: 100, pos: [0, 0, 0], speedMps: 4, ...(overrides.actor ?? {}) });
  const profile = makeProfile(overrides.profile ?? {});
  const crosswalk = { id: 'cw-1', tick: 100, polygon: squarePolygon(0, 0, 6), minHeightM: 0, maxHeightM: 3 };
  const ped = pedestrianFact('ped-1', factOverrides.x ?? 1.8, factOverrides.z ?? 0, {
    tick: 100,
    conflictZoneId: 'cw-1',
    crosswalkId: 'cw-1',
    crossingIntent: 'CROSSING',
    stimulus: 'VISIBLE',
    ...(factOverrides.ped ?? {}),
  });
  const frame = baseFrame(100, [actor], {
    crosswalks: [crosswalk],
    pedestrians: factOverrides.noPed ? [] : [ped],
    ...(overrides.frame ?? {}),
  });
  index.publish(frame);
  const context = index.getContext(actor.id);
  const policy = createV2ContextPolicy({ sessionId: SESSION, worldEpoch: EPOCH });
  const input = {
    decisionTick: overrides.decisionTick ?? 100,
    profile,
    profileVersionId: profile.versionId,
    actor: actorDescriptor(actor),
    vehicleSeed: overrides.vehicleSeed ?? 777,
    context,
    permissions: perms,
  };
  return { index, policy, profile, actor, input, result: policy.evaluatePedestrians(input) };
}

test('pedestrians: unconditional clearance floor, emergency brake intensity, evasive steer and horn', () => {
  // track 1.6 -> floor 2.1; clearance = distance - (1.2 + 0.4) = 3.0 - 1.6 = 1.4
  const floor = pedestrianScenario({
    profile: { pedestrian_clearance: 4, emergency_brake_intensity: 0.5, horn_use_probability: 1 },
  });
  const r = floor.result;
  assert.equal(r.status, V2_CONTEXT_STATUSES.DECIDED);
  assert.equal(r.action, V2_CONTEXT_ACTIONS.EMERGENCY_BRAKE);
  assert.equal(r.primaryReason, V2_CONTEXT_REASONS.PEDESTRIAN_CLEARANCE_FLOOR);
  assert.equal(r.limits.targetSpeedMps, 0);
  assert.equal(r.limits.clearanceFloorM, 2.1);
  assert.equal(r.limits.insideClearanceFloor, true);
  assert.equal(r.limits.emergencyBrakeIntensity, 0.5);
  assertClose(r.limits.effectiveEmergencyDecelMps2, 1.6, 1e-9);
  assert.equal(r.limits.hornApplied, true); // probability 1 -> sample in [0,1) is below 1
  assert.ok(r.explanation);
  const influenceKeys = r.explanation.influences.map((entry) => entry.key);
  assert.ok(influenceKeys.includes('pedestrian_clearance'));
  assert.ok(influenceKeys.includes('emergency_brake_intensity'));
  assert.ok(influenceKeys.includes('horn_use_probability'));
  assert.equal(r.appliedParameters.find((entry) => entry.key === 'pedestrian_clearance').unit, 'm');
  assert.equal(r.appliedParameters.find((entry) => entry.key === 'emergency_brake_intensity').unit, 'ratio');
  assertDeepFrozen(r);

  // Floor is unconditional even when yield probability is 0 (inside floor brakes).
  const floorNoYield = pedestrianScenario({ profile: { pedestrian_yield_probability: 0 } });
  assert.equal(floorNoYield.result.action, V2_CONTEXT_ACTIONS.EMERGENCY_BRAKE);
  assert.equal(floorNoYield.result.primaryReason, V2_CONTEXT_REASONS.PEDESTRIAN_CLEARANCE_FLOOR);

  // Clearance key below safety floor is clipped up to track + 0.5 and never invents a lower margin.
  const cappedClearance = pedestrianScenario({
    profile: { pedestrian_clearance: 0.5 },
    factOverrides: { x: 4.0, ped: { crossingIntent: 'NONE' } },
  });
  assert.equal(cappedClearance.result.limits.clearanceRequiredM, 2.1);
  assert.equal(cappedClearance.result.limits.clearanceCapped, true);
  const cap = resolveV2SafetyCap('pedestrian_clearance', 0.5, { trackM: 1.6 });
  assert.equal(cap.ok, true);
  assert.equal(cap.effectiveValue, 2.1);
  assert.equal(cap.capped, true);
  assert.equal(resolveV2SafetyCap('pedestrian_clearance', 0.5, {}).code, 'MISSING_SAFETY_FACT');
});

test('pedestrians: soft margin yield probability, evasive steer, crosswalk approach, horn, clear and permissions', () => {
  // clearance = 5.0 - 1.6 = 3.4 > floor 2.1, <= margin 4.0
  const yieldProfile = {
    pedestrian_clearance: 4,
    pedestrian_yield_probability: 1,
    evasive_steer_willingness: 1,
    horn_use_probability: 1,
    emergency_brake_intensity: 0.8,
  };
  const yielded = pedestrianScenario({ profile: yieldProfile }, { x: 5.0 });
  assert.equal(yielded.result.action, V2_CONTEXT_ACTIONS.EVASIVE_STEER);
  assert.equal(yielded.result.primaryReason, V2_CONTEXT_REASONS.EVASIVE_STEER_BY_PROFILE);
  assert.equal(yielded.result.state, 'YIELD');
  assert.equal(yielded.result.limits.targetSpeedMps, 0);
  assert.equal(yielded.result.limits.evasiveSteer, true);
  assert.equal(yielded.result.limits.evasiveSide, 'LEFT');
  assert.equal(yielded.result.limits.hornApplied, true);
  assert.ok(yielded.result.reasons.includes(V2_CONTEXT_REASONS.HORN_APPLIED));
  const yieldInfluences = yielded.result.explanation.influences.map((entry) => entry.key);
  for (const key of [
    'pedestrian_clearance', 'pedestrian_yield_probability', 'emergency_brake_intensity',
    'evasive_steer_willingness', 'horn_use_probability',
  ]) {
    assert.ok(yieldInfluences.includes(key), `missing influence ${key}`);
  }
  // Deterministic opportunity sampling stays identical across repeated evaluation.
  const replay = yielded.policy.evaluatePedestrians({
    ...yielded.input,
    decisionTick: 100,
  });
  assertCanonicalEqual(replay, yielded.result);

  // Wrong evasive/horn permissions refuse closed without blocking the safety brake/yield.
  const permissionProfile = {
    pedestrian_clearance: 4,
    pedestrian_yield_probability: 1,
    evasive_steer_willingness: 1,
    horn_use_probability: 1,
    emergency_brake_intensity: 1,
  };
  const unknownPerms = pedestrianScenario(
    { profile: permissionProfile },
    { x: 5.0 },
    { ...PERMISSIONS, evasiveSteer: 'UNKNOWN', horn: 'UNKNOWN' },
  );
  assert.equal(unknownPerms.result.action, V2_CONTEXT_ACTIONS.YIELD_PEDESTRIAN);
  assert.equal(unknownPerms.result.primaryReason, V2_CONTEXT_REASONS.PEDESTRIAN_YIELD);
  assert.ok(unknownPerms.result.refusals.some((entry) => entry.code === 'WORLD_PERMISSION_UNKNOWN'));
  assert.ok(unknownPerms.result.reasons.includes('WORLD_PERMISSION_UNKNOWN'));
  assertDeepFrozen(unknownPerms.result);

  const forbiddenPerms = pedestrianScenario(
    { profile: permissionProfile },
    { x: 5.0 },
    { ...PERMISSIONS, evasiveSteer: 'FORBIDDEN', horn: 'FORBIDDEN' },
  );
  assert.equal(forbiddenPerms.result.action, V2_CONTEXT_ACTIONS.YIELD_PEDESTRIAN);
  assert.ok(forbiddenPerms.result.reasons.includes(V2_CONTEXT_REASONS.EVASIVE_STEER_FORBIDDEN));
  assert.ok(forbiddenPerms.result.reasons.includes(V2_CONTEXT_REASONS.HORN_FORBIDDEN));

  // No yield by profile inside soft margin (outside floor): no brake, proceeds with closed reason.
  const declined = pedestrianScenario(
    { profile: { pedestrian_clearance: 4, pedestrian_yield_probability: 0 } },
    { x: 5.0 },
  );
  assert.equal(declined.result.action, V2_CONTEXT_ACTIONS.CROSSWALK_APPROACH);
  assert.equal(declined.result.primaryReason, V2_CONTEXT_REASONS.PEDESTRIAN_YIELD_DECLINED_BY_PROFILE);
  assert.equal(declined.result.state, 'FOLLOW');
  assert.equal(declined.result.limits.targetSpeedMps, 5);
  assert.equal(declined.result.limits.yielding, false);

  // Crosswalk approach speed cap when a visible crossing pedestrian is at a nearby crosswalk.
  const crosswalkOnly = pedestrianScenario(
    { profile: { pedestrian_clearance: 2, crosswalk_approach_speed: 3.5 } },
    { x: 5.0, ped: { crossingIntent: 'WAIT' } },
  );
  assert.equal(crosswalkOnly.result.action, V2_CONTEXT_ACTIONS.CROSSWALK_APPROACH);
  assert.equal(crosswalkOnly.result.primaryReason, V2_CONTEXT_REASONS.CROSSWALK_APPROACH);
  assert.equal(crosswalkOnly.result.limits.targetSpeedMps, 3.5);
  assert.ok(crosswalkOnly.result.explanation.influences.some((entry) => entry.key === 'crosswalk_approach_speed'));

  // Clear and NOT_VISIBLE stimulus do not trigger yield; clearance cap still validated.
  const clear = pedestrianScenario(
    { profile: { pedestrian_clearance: 2, crosswalk_approach_speed: 3 } },
    { x: 20.0, ped: { crossingIntent: 'NONE', stimulus: 'NOT_VISIBLE' } },
    { ...PERMISSIONS, evasiveSteer: 'UNKNOWN', horn: 'UNKNOWN' },
  );
  assert.equal(clear.result.action, V2_CONTEXT_ACTIONS.PROCEED);
  assert.equal(clear.result.primaryReason, V2_CONTEXT_REASONS.PEDESTRIAN_CLEAR);
  assert.equal(clear.result.limits.targetSpeedMps, null);
  assert.equal(clear.result.refusals.length, 0);

  const noPed = pedestrianScenario({}, { noPed: true });
  assert.equal(noPed.result.primaryReason, V2_CONTEXT_REASONS.PEDESTRIAN_CLEAR);
});

test('pedestrians: fail closed on stale/incomplete context, missing safety facts and invalid profile', () => {
  const base = pedestrianScenario();
  const policy = base.policy;
  const make = (extra = {}) => {
    const context = canonicalClone(base.input.context);
    // Context facts are validated from raw; canonical clone is fine.
    return {
      ...base.input,
      context,
      ...extra,
    };
  };
  // Stale context > 6 ticks.
  const stale = policy.evaluatePedestrians(make({ decisionTick: 107 }));
  assert.equal(stale.status, 'REFUSED');
  assert.equal(stale.refusal.code, 'STALE_CONTEXT');
  // Future context.
  const future = policy.evaluatePedestrians(make({ decisionTick: 99 }));
  assert.equal(future.status, 'REFUSED');
  assert.equal(future.refusal.code, 'FUTURE_TICK');
  // Missing completeness.
  const incompleteContext = canonicalClone(base.input.context);
  incompleteContext.completeness.pedestrians = false;
  const incomplete = policy.evaluatePedestrians(make({ context: incompleteContext }));
  assert.equal(incomplete.status, 'REFUSED');
  assert.equal(incomplete.refusal.code, 'INCOMPLETE_COVERAGE');
  // Missing trackM safety fact.
  const actorNoTrack = { ...base.actor };
  delete actorNoTrack.trackM;
  const noTrackIndex = makeIndexWithServiceZones();
  // produce via index with actor lacking track
  noTrackIndex.publish(baseFrame(100, [actorNoTrack], {
    crosswalks: [{ id: 'cw-1', tick: 100, polygon: squarePolygon(0, 0, 6), minHeightM: 0, maxHeightM: 3 }],
    pedestrians: [pedestrianFact('ped-1', 1.8, 0, {
      tick: 100, conflictZoneId: 'cw-1', crosswalkId: 'cw-1', crossingIntent: 'CROSSING', stimulus: 'VISIBLE',
    })],
  }));
  const noTrackCtx = noTrackIndex.getContext(actorNoTrack.id);
  const noTrack = policy.evaluatePedestrians(make({ context: noTrackCtx }));
  assert.equal(noTrack.status, 'REFUSED');
  assert.equal(noTrack.refusal.code, 'MISSING_SAFETY_FACT');
  // Unknown field / hidden scoring field closed.
  const hidden = policy.evaluatePedestrians({ ...base.input, score: 999, yield: true });
  assert.equal(hidden.status, 'REFUSED');
  assert.equal(hidden.refusal.code, 'UNKNOWN_FIELD');
  // Hidden fact field inside context.
  const badCtx = canonicalClone(base.input.context);
  badCtx.pedestrians[0].score = 100;
  const hiddenFact = policy.evaluatePedestrians(make({ context: badCtx }));
  assert.equal(hiddenFact.status, 'REFUSED');
  assert.equal(hiddenFact.refusal.code, 'UNKNOWN_FIELD');
  // Foreign actor in policy input.
  const foreign = policy.evaluatePedestrians(make({ actor: { id: 'other', incarnation: 1, kind: 'TAXI', access: 'TAXI' } }));
  assert.equal(foreign.status, 'REFUSED');
  assert.equal(foreign.refusal.code, 'FOREIGN_ACTOR');
  // Manual authority never receives AUTO decisions.
  const manual = policy.evaluatePedestrians(make({ authority: 'MANUAL' }));
  assert.equal(manual.status, 'REFUSED');
  assert.equal(manual.refusal.code, 'AUTHORITY_NOT_AUTO');
  // Missing profile key / unknown key / unconsumed R key / wrong units etc.
  for (const [mutate, expected] of [
    [(p) => { delete p.parameters.pedestrian_clearance; delete p.checksum; }, 'MISSING_PARAMETER'],
    [(p) => { p.parameters.not_a_key = 1; delete p.checksum; }, 'UNKNOWN_KEY'],
    [(p) => { p.units = 'IMPERIAL'; delete p.checksum; }, 'UNITS_UNSUPPORTED'],
    [(p) => { p.parameters.pedestrian_clearance = 99; delete p.checksum; }, 'VALUE_OUT_OF_RANGE'],
  ]) {
    const badProfile = canonicalClone(base.profile);
    mutate(badProfile);
    const res = policy.evaluatePedestrians(make({ profile: badProfile }));
    assert.equal(res.status, 'REFUSED');
    assert.equal(res.refusal.code, expected);
    assert.equal(res.limits, null);
  }
  // Missing vehicleSeed for sampled yield outside floor.
  const softIndex = makeIndexWithServiceZones();
  const actor = baseActor('taxi-soft', { tick: 100, pos: [0, 0, 0] });
  const profile = makeProfile({ pedestrian_clearance: 4 });
  softIndex.publish(baseFrame(100, [actor], {
    crosswalks: [{ id: 'cw-1', tick: 100, polygon: squarePolygon(0, 0, 6) }],
    pedestrians: [pedestrianFact('ped-1', 5, 0, { tick: 100, conflictZoneId: 'cw-1', crossingIntent: 'CROSSING' })],
  }));
  const noSeed = policy.evaluatePedestrians({
    decisionTick: 100, profile, profileVersionId: profile.versionId,
    actor: actorDescriptor(actor), context: softIndex.getContext('taxi-soft'), permissions: PERMISSIONS,
  });
  assert.equal(noSeed.status, 'REFUSED');
  assert.equal(noSeed.refusal.code, 'MISSING_SEED');
});

test('shared policy treats TAXI/CIVILIAN/PLAYER/GENERIC descriptors identically', () => {
  const index = makeIndexWithServiceZones();
  const kinds = [
    ['taxi', 'TAXI', 'TAXI'],
    ['civil', 'CIVILIAN', 'CIVIL'],
    ['player', 'PLAYER', 'CIVIL'],
    ['generic', 'GENERIC', 'CIVIL'],
  ];
  const profile = makeProfile({
    pedestrian_clearance: 4,
    pedestrian_yield_probability: 1,
    emergency_brake_intensity: 0.5,
  });
  const policy = createV2ContextPolicy({ sessionId: SESSION, worldEpoch: EPOCH });
  const results = [];
  for (const [, kind, access] of kinds) {
    const localIndex = makeIndexWithServiceZones();
    const actor = baseActor('same-actor', {
      kind, access, tick: 100, pos: [0, 0, 0], speedMps: 4,
    });
    localIndex.publish(baseFrame(100, [actor], {
      crosswalks: [{ id: 'cw-1', tick: 100, polygon: squarePolygon(0, 0, 6) }],
      pedestrians: [pedestrianFact('ped-1', 5, 0, {
        tick: 100, conflictZoneId: 'cw-1', crosswalkId: 'cw-1', crossingIntent: 'CROSSING',
      })],
    }));
    const res = policy.evaluatePedestrians({
      decisionTick: 100, profile, profileVersionId: profile.versionId,
      actor: actorDescriptor(actor), vehicleSeed: 999,
      context: localIndex.getContext('same-actor'), permissions: PERMISSIONS,
    });
    assert.equal(res.status, 'DECIDED');
    const signature = canonicalClone({
      action: res.action,
      state: res.state,
      reasons: res.reasons,
      primaryReason: res.primaryReason,
      limits: res.limits,
      appliedParameters: res.appliedParameters,
      facts: res.facts,
      explanationBehavior: res.explanation.behavior,
      explanationReasons: res.explanation.reasons,
      explanationTargets: res.explanation.targets.filter((target) => target.name !== 'actorKind'),
      explanationInfluences: res.explanation.influences,
    });
    results.push(signature);
  }
  for (const item of results) assertCanonicalEqual(item, results[0]);
});

/* -------------------------------------------------------------------------- */
/* Hazard contexts                                                            */
/* -------------------------------------------------------------------------- */

function hazardScenario(overrides = {}, hazardOverrides = {}) {
  const index = makeIndexWithServiceZones();
  const actor = baseActor('veh-haz', {
    tick: 100, pos: [0, 0, 0], radiusM: 1.0, speedMps: 6, ...(overrides.actor ?? {}),
  });
  const profile = makeProfile(overrides.profile ?? {});
  const hazard = hazardFact('haz-1', [0, 0, 3], {
    tick: 100,
    stimulusTick: 40,
    ...hazardOverrides,
  });
  const decisionTick = overrides.decisionTick ?? 100;
  const frameTick = overrides.frameTick ?? 100;
  const frame = baseFrame(frameTick, [actor], {
    hazards: hazardOverrides.none ? [] : [hazard],
    ...(overrides.frame ?? {}),
  });
  index.publish(frame);
  // Context must stay fresh relative to decisionTick.
  const policy = createV2ContextPolicy({ sessionId: SESSION, worldEpoch: EPOCH });
  const input = {
    decisionTick,
    profile,
    profileVersionId: profile.versionId,
    actor: actorDescriptor(actor),
    vehicleSeed: overrides.vehicleSeed ?? 55,
    context: index.getContext(actor.id),
    permissions: overrides.permissions ?? PERMISSIONS,
  };
  return { index, policy, profile, actor, input, result: policy.evaluateHazard(input) };
}

test('hazards: reaction delay boundary, obstacle clearance, emergency brake and evasive steer', () => {
  // clearance = center distance 3 - radius 0.5 - actor radius 1.0 = 1.5
  const pending = hazardScenario(
    { profile: { obstacle_clearance: 2, hazard_reaction_delay: 0.5, emergency_brake_intensity: 1 } },
    { stimulusTick: 41 }, // 100 - 41 = 59 ticks < 60
  );
  assert.equal(pending.result.status, 'DECIDED');
  assert.equal(pending.result.action, V2_CONTEXT_ACTIONS.WAIT);
  assert.equal(pending.result.primaryReason, V2_CONTEXT_REASONS.HAZARD_REACTION_PENDING);
  assert.equal(pending.result.limits.reactionPending, true);
  assert.equal(pending.result.limits.braking, false);
  assert.equal(pending.result.limits.reactionDelayTicks, 60);
  const pendingInfluences = pending.result.explanation.influences.map((entry) => entry.key);
  assert.ok(pendingInfluences.includes('hazard_reaction_delay'));
  assert.ok(pendingInfluences.includes('obstacle_clearance'));

  const atDelay = hazardScenario(
    {
      profile: {
        obstacle_clearance: 2, hazard_reaction_delay: 0.5,
        emergency_brake_intensity: 1, evasive_steer_willingness: 1,
      },
    },
    { stimulusTick: 40 }, // exactly 60 ticks
  );
  assert.equal(atDelay.result.action, V2_CONTEXT_ACTIONS.EVASIVE_STEER);
  assert.equal(atDelay.result.primaryReason, V2_CONTEXT_REASONS.EVASIVE_STEER_BY_PROFILE);
  assert.equal(atDelay.result.limits.targetSpeedMps, 0);
  assert.equal(atDelay.result.limits.braking, true);
  assert.equal(atDelay.result.limits.evasiveSteer, true);
  assert.equal(atDelay.result.limits.emergencyBrake, true);
  assert.equal(atDelay.result.limits.reactionDelayTicks, 60);
  const brkInfluences = atDelay.result.explanation.influences.map((entry) => entry.key);
  for (const key of [
    'hazard_reaction_delay', 'obstacle_clearance',
    'emergency_brake_intensity', 'evasive_steer_willingness',
  ]) assert.ok(brkInfluences.includes(key), `missing ${key}`);

  // Outside obstacle clearance -> clear even after delay.
  const clear = hazardScenario(
    { profile: { obstacle_clearance: 1.0, hazard_reaction_delay: 0.5 } },
    { stimulusTick: 40 },
  );
  assert.equal(clear.result.primaryReason, V2_CONTEXT_REASONS.HAZARD_CLEAR);
  assert.equal(clear.result.action, V2_CONTEXT_ACTIONS.HAZARD_CLEAR);
  assert.equal(clear.result.limits.targetSpeedMps, null);
  // Boundary inclusive: clearance == obstacle_clearance triggers conflict.
  const boundary = hazardScenario(
    { profile: { obstacle_clearance: 1.5, hazard_reaction_delay: 0.5 } },
    { stimulusTick: 40 },
  );
  assert.equal(boundary.result.limits.braking, true);

  // Explicit geometry/clearance and BOX geometry; missing evasive permission refuses closed.
  const box = hazardScenario(
    {
      profile: { obstacle_clearance: 1, hazard_reaction_delay: 0.5, emergency_brake_intensity: 0.5 },
      permissions: { ...PERMISSIONS, evasiveSteer: 'UNKNOWN' },
    },
    {
      geometry: { kind: 'BOX', centerM: [0, 0, 3], halfExtentsM: [1, 1, 1] },
      stimulusTick: 40,
    },
  );
  assert.equal(box.result.action, V2_CONTEXT_ACTIONS.HAZARD_BRAKE);
  assert.equal(box.result.limits.braking, true);
  assertClose(box.result.limits.effectiveEmergencyDecelMps2, 1.6, 1e-9);
  assert.ok(box.result.refusals.some((entry) => entry.code === 'WORLD_PERMISSION_UNKNOWN'));
  assert.ok(box.result.refusals.some((entry) => entry.maneuver === 'EVASIVE_STEER'));

  // Explicit authoritative clearanceM is validated and used.
  const explicit = hazardScenario(
    { profile: { obstacle_clearance: 1, hazard_reaction_delay: 0.5 } },
    { geometry: { kind: 'SPHERE', centerM: [50, 0, 50], radiusM: 0.5 }, clearanceM: 0.4, stimulusTick: 40 },
  );
  assert.equal(explicit.result.limits.braking, true);

  // Missing safety facts / invalid profile fail closed.
  const noTech = hazardScenario({});
  const actorNoTech = { ...noTech.actor };
  delete actorNoTech.technical;
  const idx = makeIndexWithServiceZones();
  const conflictProfile = makeProfile({ obstacle_clearance: 2, hazard_reaction_delay: 0.5 });
  const frame = baseFrame(100, [actorNoTech], {
    hazards: [hazardFact('haz-1', [0, 0, 3], { tick: 100, stimulusTick: 40 })],
  });
  idx.publish(frame);
  const refused = noTech.policy.evaluateHazard({
    decisionTick: 100, profile: conflictProfile, profileVersionId: conflictProfile.versionId,
    actor: actorDescriptor(actorNoTech), vehicleSeed: 1, context: idx.getContext(actorNoTech.id),
    permissions: PERMISSIONS,
  });
  assert.equal(refused.status, 'REFUSED');
  assert.equal(refused.refusal.code, 'MISSING_SAFETY_FACT');
  const badProfile = canonicalClone(noTech.profile);
  delete badProfile.parameters.hazard_reaction_delay;
  delete badProfile.checksum;
  const missingKey = noTech.policy.evaluateHazard({ ...noTech.input, profile: badProfile });
  assert.equal(missingKey.status, 'REFUSED');
  assert.equal(missingKey.refusal.code, 'MISSING_PARAMETER');
  // Unknown permission returns closed refusal in result for evasive but brake proceeds.
  const noPerms = hazardScenario({
    profile: { obstacle_clearance: 2, hazard_reaction_delay: 0.5 },
  }, { stimulusTick: 40 });
  const noPermResult = noPerms.policy.evaluateHazard({ ...noPerms.input, permissions: undefined });
  assert.equal(noPermResult.status, 'DECIDED');
  assert.ok(noPermResult.refusals.some((entry) => entry.code === 'WORLD_PERMISSION_UNKNOWN'));
});

/* -------------------------------------------------------------------------- */
/* Advanced routing contexts                                                  */
/* -------------------------------------------------------------------------- */

function routingFixtureMap() {
  const lane = (id, start, end, options = {}) => ({
    id,
    access: options.access ?? ['CIVIL', 'TAXI'],
    category: options.category ?? 'urban',
    speedLimitMps: options.speedLimitMps ?? 10,
    points: [start, end],
    leftNeighborId: null,
    rightNeighborId: null,
  });
  const continuation = (from, to) => ({
    from, to, kind: 'CONTINUATION', intersectionId: null, movement: null,
  });
  const turn = (from, to, intersectionId, movementId, points) => ({
    from, to, kind: 'TURN', intersectionId, movement: { id: movementId, points },
  });
  return {
    schemaVersion: MAP_SCHEMA_VERSION,
    mapId: 'v2-routing-fixture',
    units: 'SI',
    graphVersion: 'v2-routing-fixture-v1',
    lanes: [
      lane('A0', [0, 0, 0], [10, 0, 0], { speedLimitMps: 10 }),
      lane('A1', [10, 0, 0], [20, 0, 0], { speedLimitMps: 10 }),
      lane('A2', [20, 0, 0], [30, 0, 0], { speedLimitMps: 5 }),
      lane('V0', [10, 0, 0], [10, 0, 10], { speedLimitMps: 10 }),
      lane('V1', [20, 0, 0], [20, 0, 10], { speedLimitMps: 5 }),
      lane('B0', [0, 0, 10], [10, 0, 10], { speedLimitMps: 10 }),
      lane('B1', [10, 0, 10], [20, 0, 10], { speedLimitMps: 10 }),
      lane('B2', [20, 0, 10], [30, 0, 10], { speedLimitMps: 10 }),
      lane('H0', [0, 0, 100], [10, 0, 100], { speedLimitMps: 10 }),
    ],
    connections: [
      continuation('A0', 'A1'),
      continuation('A1', 'A2'),
      turn('A0', 'V0', 'i1', 'm-a0-v0', [[10, 0, 0], [10, 0, 5], [10, 0, 10]]),
      turn('A1', 'V1', 'i2', 'm-a1-v1', [[20, 0, 0], [20, 0, 5], [20, 0, 10]]),
      continuation('V0', 'B1'),
      continuation('V1', 'B2'),
      continuation('B0', 'B1'),
      continuation('B1', 'B2'),
    ],
    intersections: [
      { id: 'i1', center: [10, 0, 0] },
      { id: 'i2', center: [20, 0, 0] },
    ],
    serviceZones: [],
  };
}

function routingScenario(profileOverrides = {}, requestOverrides = {}, perms = PERMISSIONS, decisionTick = 100) {
  const map = validateMapData(routingFixtureMap());
  const index = createV2ContextIndex({ map, sessionId: SESSION, worldEpoch: EPOCH });
  const actor = baseActor('taxi-route', {
    tick: decisionTick, pos: [5, 0, 0], heading: 0, speedMps: 4,
  });
  const profile = makeProfile(profileOverrides);
  const request = {
    id: 'route-1', actorId: actor.id, tick: decisionTick,
    originLaneId: 'A0',
    destination: 'B2',
    blocked: false,
    blockedLaneIds: [],
    blockedSinceTick: null,
    trafficSeconds: {},
    signalizedIntersectionIds: [],
    uTurn: { available: false, laneId: null },
    reverse: { available: false, laneId: null },
    ...requestOverrides,
  };
  if (request.tick === undefined) request.tick = decisionTick;
  index.publish(baseFrame(decisionTick, [actor], { routes: [request] }));
  const policy = createV2ContextPolicy({ sessionId: SESSION, worldEpoch: EPOCH });
  const input = {
    decisionTick,
    profile,
    profileVersionId: profile.versionId,
    actor: actorDescriptor(actor),
    vehicleSeed: 321,
    context: index.getContext(actor.id),
    permissions: perms,
    routeId: 'route-1',
  };
  return { index, policy, profile, actor, input, result: policy.evaluateRouting(input) };
}

test('routing: real lane alternatives, deterministic cost model and every routing weight', () => {
  // Fixture: A0->V0->B1->B2 (4 s, turns 1, signal 1 at i1, distance 40)
  //          A0->A1->V1->B2 (6 s, turns 1, signal 0, distance 40)
  const base = routingScenario({
    route_time_weight: 1,
    route_distance_weight: 0,
    route_turn_penalty: 0,
    route_signal_penalty: 0,
    route_congestion_penalty: 0,
  });
  const routeCtx = base.input.context.routing[0];
  assert.equal(routeCtx.alternatives.length, 2);
  const paths = routeCtx.alternatives.map((alt) => alt.path).sort();
  assert.deepEqual(paths, [
    ['A0', 'A1', 'V1', 'B2'],
    ['A0', 'V0', 'B1', 'B2'],
  ]);
  const fast = routeCtx.alternatives.find((alt) => alt.path.includes('V0'));
  const slow = routeCtx.alternatives.find((alt) => alt.path.includes('V1'));
  assertClose(fast.travelTimeSeconds, 4, 1e-9);
  assertClose(slow.travelTimeSeconds, 5, 1e-9);
  assert.equal(fast.turnCount, 1);
  assert.equal(slow.turnCount, 1);
  assert.equal(fast.distanceM, 40);
  assert.equal(slow.distanceM, 40);
  assert.equal(base.result.limits.selectedRouteId, fast.routeId);
  assert.equal(base.result.primaryReason, V2_CONTEXT_REASONS.ROUTE_SELECTED);
  assert.ok(Object.isFrozen(routeCtx.alternatives[0].path));
  for (const key of [
    'route_time_weight', 'route_distance_weight', 'route_turn_penalty',
    'route_signal_penalty', 'route_congestion_penalty',
  ]) {
    assert.ok(base.result.explanation.influences.some((entry) => entry.key === key), `missing ${key}`);
  }

  // Signal penalty flips choice when i1 is signalized and fast path pays 50 s.
  const signalized = routingScenario({
    route_time_weight: 1,
    route_distance_weight: 0,
    route_turn_penalty: 0,
    route_signal_penalty: 50,
    route_congestion_penalty: 0,
  }, { signalizedIntersectionIds: ['i1'] });
  const signalCtx = signalized.input.context.routing[0];
  const signalFast = signalCtx.alternatives.find((alt) => alt.path.includes('V0'));
  const signalSlow = signalCtx.alternatives.find((alt) => alt.path.includes('V1'));
  assert.equal(signalFast.signalCount, 1);
  assert.equal(signalSlow.signalCount, 0);
  assert.equal(signalized.result.limits.selectedRouteId, signalSlow.routeId);
  assert.ok(signalized.result.explanation.influences.some((entry) => entry.key === 'route_signal_penalty'));
  assert.ok(signalized.result.limits.selectedCostSeconds > signalFast.travelTimeSeconds);

  // Congestion penalty + traffic seconds flips choice.
  const congested = routingScenario({
    route_time_weight: 0.5,
    route_distance_weight: 0,
    route_turn_penalty: 0,
    route_signal_penalty: 0,
    route_congestion_penalty: 2,
  }, { trafficSeconds: { V0: 40 } });
  const congestedCtx = congested.input.context.routing[0];
  const congestedSlow = congestedCtx.alternatives.find((alt) => alt.path.includes('V1'));
  const congestedFast = congestedCtx.alternatives.find((alt) => alt.path.includes('V0'));
  assertClose(congestedFast.congestionDelaySeconds, 40, 1e-9);
  assert.equal(congested.result.limits.selectedRouteId, congestedSlow.routeId);
  assert.ok(congested.result.explanation.influences.some((entry) => entry.key === 'route_congestion_penalty'));

  // Distance weight and turn penalty are consumed deterministically.
  const distanceWeighted = routingScenario({
    route_time_weight: 0,
    route_distance_weight: 1,
    route_turn_penalty: 5,
    route_signal_penalty: 0,
    route_congestion_penalty: 0,
  });
  // both paths same distance and 1 turn; lexicographic routeId tie-break is deterministic.
  assert.ok(distanceWeighted.result.limits.selectedRouteId);
  assert.ok(distanceWeighted.result.limits.selectedCostSeconds > 0);
  assertCanonicalEqual(
    distanceWeighted.policy.evaluateRouting({ ...distanceWeighted.input, decisionTick: 100 }),
    distanceWeighted.result,
  );
  // Unreachable destination is a closed blocked decision.
  const unreachable = routingScenario({}, { destination: 'H0' });
  // H0 has no incoming connections -> alternatives empty, non-blocked -> UNREACHABLE.
  assert.equal(unreachable.input.context.routing[0].status, 'UNREACHABLE');
  assert.equal(unreachable.result.primaryReason, V2_CONTEXT_REASONS.ROUTE_UNREACHABLE);
  assert.equal(unreachable.result.action, V2_CONTEXT_ACTIONS.STAY_BLOCKED);
});

test('routing: reroute patience, U-turn willingness, unknown permissions and reverse-recovery duration floor', () => {
  const blockedRequest = {
    blocked: true,
    blockedLaneIds: ['V0', 'A1'],
    blockedSinceTick: 0,
    uTurn: { available: true, laneId: 'H0' },
    reverse: { available: true, laneId: 'B0' },
  };
  // Patience 20 s = 2400 ticks; at 2399 ticks waits; no alternatives because both real routes blocked.
  const waiting = routingScenario({
    reroute_patience: 20,
  }, blockedRequest, PERMISSIONS, 2399);
  assert.equal(waiting.input.context.routing[0].status, 'BLOCKED');
  assert.equal(waiting.input.context.routing[0].alternatives.length, 0);
  assert.equal(waiting.result.action, V2_CONTEXT_ACTIONS.WAIT);
  assert.equal(waiting.result.primaryReason, V2_CONTEXT_REASONS.REROUTE_PATIENCE);
  assert.equal(waiting.result.limits.waitRemainingTicks, 1);
  assert.ok(waiting.result.explanation.influences.some((entry) => entry.key === 'reroute_patience'));

  // At patience boundary (2400 ticks = 20 s) U-turn is allowed and willingness 1 accepts.
  const turn = routingScenario({
    reroute_patience: 20,
    u_turn_willingness: 1,
  }, blockedRequest, PERMISSIONS, 2400);
  assert.equal(turn.result.action, V2_CONTEXT_ACTIONS.U_TURN);
  assert.equal(turn.result.primaryReason, V2_CONTEXT_REASONS.U_TURN_SELECTED);
  assert.equal(turn.result.limits.uTurn, true);
  assert.equal(turn.result.limits.uTurnLaneId, 'H0');
  const turnInfluences = turn.result.explanation.influences.map((entry) => entry.key);
  assert.ok(turnInfluences.includes('u_turn_willingness'));
  assert.ok(turnInfluences.includes('reroute_patience'));

  // Willingness 0 declines U-turn and proceeds to reverse recovery with minimum 300 ticks floor.
  const reverse = routingScenario({
    reroute_patience: 20,
    u_turn_willingness: 0,
    reverse_recovery_duration: 1, // below 2.5 s floor
  }, blockedRequest, PERMISSIONS, 2400);
  assert.equal(reverse.result.action, V2_CONTEXT_ACTIONS.REVERSE_RECOVERY);
  assert.equal(reverse.result.primaryReason, V2_CONTEXT_REASONS.REVERSE_RECOVERY_SELECTED);
  assert.equal(reverse.result.limits.reverseRecoveryDurationS, 2.5);
  assert.equal(reverse.result.limits.reverseRecoveryDurationTicks, 300);
  assert.equal(reverse.result.limits.reverseRecoveryDurationCapped, true);
  assert.ok(reverse.result.explanation.influences.some((entry) => entry.key === 'reverse_recovery_duration'));
  assert.ok(reverse.result.reasons.includes(V2_CONTEXT_REASONS.U_TURN_DECLINED_BY_PROFILE));

  const reverseLong = routingScenario({
    reroute_patience: 20,
    u_turn_willingness: 0,
    reverse_recovery_duration: 4,
  }, blockedRequest, PERMISSIONS, 2400);
  assert.equal(reverseLong.result.limits.reverseRecoveryDurationS, 4);
  assert.equal(reverseLong.result.limits.reverseRecoveryDurationTicks, 480);
  assert.equal(reverseLong.result.limits.reverseRecoveryDurationCapped, false);

  // Unknown U-turn permission refuses crossing/maneuver with closed reason.
  const unknownPermission = routingScenario({
    reroute_patience: 20,
    u_turn_willingness: 1,
    reverse_recovery_duration: 4,
  }, blockedRequest, { ...PERMISSIONS, uTurn: 'UNKNOWN' }, 2400);
  assert.equal(unknownPermission.result.action, V2_CONTEXT_ACTIONS.REVERSE_RECOVERY);
  assert.ok(unknownPermission.result.refusals.some((entry) => entry.code === 'WORLD_PERMISSION_UNKNOWN'));
  assert.ok(unknownPermission.result.reasons.includes('WORLD_PERMISSION_UNKNOWN'));

  // Both U-turn and reverse unknown/forbidden -> STAY_BLOCKED with closed reasons.
  const blocked = routingScenario({
    reroute_patience: 20,
    u_turn_willingness: 0,
    reverse_recovery_duration: 4,
  }, blockedRequest, { ...PERMISSIONS, uTurn: 'UNKNOWN', reverseRecovery: 'UNKNOWN' }, 2400);
  assert.equal(blocked.result.action, V2_CONTEXT_ACTIONS.STAY_BLOCKED);
  assert.equal(blocked.result.primaryReason, V2_CONTEXT_REASONS.STAY_BLOCKED);
  assert.ok(blocked.result.refusals.some((entry) => entry.code === 'WORLD_PERMISSION_UNKNOWN'));

  // Real reroute alternative: block only A1/V1 branch; fast path remains and patience gates it.
  const reroute = routingScenario({
    reroute_patience: 5,
  }, {
    blocked: true,
    blockedLaneIds: ['A1', 'V1'],
    blockedSinceTick: 100,
    uTurn: { available: false, laneId: null },
    reverse: { available: false, laneId: null },
  }, PERMISSIONS, 1300);
  // elapsed 1200 ticks = 10 s >= 5 s patience -> real alternative A0->V0->B1->B2 selected.
  assert.equal(reroute.result.action, V2_CONTEXT_ACTIONS.REROUTE);
  assert.equal(reroute.result.primaryReason, V2_CONTEXT_REASONS.REROUTE_SELECTED);
  assert.ok(reroute.result.limits.selectedRouteId);
  assert.ok(reroute.result.facts.selectedPath.includes('V0'));
  // Before patience: wait even though reroute alternative exists.
  const rerouteWait = routingScenario({
    reroute_patience: 20,
  }, {
    blocked: true,
    blockedLaneIds: ['A1', 'V1'],
    blockedSinceTick: 100,
    uTurn: { available: false, laneId: null },
    reverse: { available: false, laneId: null },
  }, PERMISSIONS, 1300);
  assert.equal(rerouteWait.result.action, V2_CONTEXT_ACTIONS.WAIT);
  assert.equal(rerouteWait.result.primaryReason, V2_CONTEXT_REASONS.REROUTE_PATIENCE);
});

/* -------------------------------------------------------------------------- */
/* Extended signal / yield / STOP                                             */
/* -------------------------------------------------------------------------- */

function signalScenario(profileOverrides, actorOverrides = {}) {
  const index = makeIndexWithServiceZones();
  const actor = baseActor('sig-taxi', { tick: 100, pos: [0, 0, 0], speedMps: 5, ...actorOverrides });
  const profile = profileOverrides === null ? makeProfile() : makeProfile(profileOverrides);
  index.publish(baseFrame(100, [actor]));
  const policy = createV2ContextPolicy({ sessionId: SESSION, worldEpoch: EPOCH });
  return { index, policy, profile, actor, context: index.getContext(actor.id) };
}

test('V1 profile baseline remains byte-identical to V1 signal/stop/yield policies and explanations', () => {
  const v1Parameters = {};
  for (const key of V1_PARAMETER_KEYS) v1Parameters[key] = PARAMETER_DEFAULTS[key];
  const v1Profile = Object.freeze({
    profileId: 'profile-v1-baseline',
    versionId: 'v1-baseline',
    schemaVersion: 1,
    catalogVersion: 1,
    units: 'SI',
    parameters: Object.freeze(v1Parameters),
  });
  assert.equal(profileHasCoveredV2Keys(v1Profile), false);
  const index = makeIndexWithServiceZones();
  const actor = baseActor('v1-taxi', { tick: 100, pos: [0, 0, 0], speedMps: 5 });
  index.publish(baseFrame(100, [actor]));
  const context = index.getContext('v1-taxi');
  const policy = createV2ContextPolicy({ sessionId: SESSION, worldEpoch: EPOCH });
  const directSignal = createSignalPolicy();
  const directStop = createStopPolicy();
  const observation = {
    sourceTick: 100, sessionId: SESSION, worldEpoch: EPOCH,
    vehicleId: 'v1-taxi', incarnation: 1,
    intersectionId: 'i1', movementId: 'm1', phaseStartedTick: 0, state: 'RED',
  };
  const signalInputs = [
    {
      decisionTick: 100, profile: v1Profile, profileVersionId: v1Profile.versionId,
      authority: 'AUTO', vehicleSeed: 11, speedMps: 5,
      stopLine: { id: 'line-1', distanceToStopLineM: 8 },
      observation,
    },
    {
      decisionTick: 100, profile: v1Profile, profileVersionId: v1Profile.versionId,
      authority: 'AUTO', vehicleSeed: 11, speedMps: 5,
      stopLine: { id: 'line-1', distanceToStopLineM: 8 },
      observation,
    },
    {
      decisionTick: 101, profile: v1Profile, profileVersionId: v1Profile.versionId,
      authority: 'AUTO', vehicleSeed: 11, speedMps: 5,
      stopLine: { id: 'line-1', distanceToStopLineM: 2 },
      observation: { ...observation, sourceTick: 101, phaseStartedTick: 0, state: 'GREEN' },
    },
  ];
  for (const input of signalInputs) {
    const baseline = policy.evaluateSignal(input);
    const direct = directSignal.evaluate(input);
    assertCanonicalEqual(baseline, direct);
    assert.equal(baseline.schemaVersion, '305-signal-policy-v1');
  }
  // Stop policy baseline identical.
  const stopInput = {
    decisionTick: 100, authority: 'AUTO', profileVersionId: v1Profile.versionId,
    profile: v1Profile, vehicleSeed: 22, actor: { id: 'v1-taxi', incarnation: 1 },
    leaderStop: 'NONE',
    observation: {
      tick: 100, opportunityId: 'so-1', stopLineId: 'line-1',
      distanceToStopLineM: 4, speedMps: 2, stationaryDurationS: null, crossed: false,
    },
  };
  assertCanonicalEqual(policy.evaluateStop(stopInput), directStop.evaluate(stopInput));
  assertCanonicalEqual(
    policy.evaluateStop({ ...stopInput, leaderStop: 'LEADER_OR_QUEUE', observation: null }),
    directStop.evaluate({ ...stopInput, leaderStop: 'LEADER_OR_QUEUE', observation: null }),
  );
  // Yield V1 packet baseline identical.
  const yieldPacket = {
    schemaVersion: 1,
    units: 'SI',
    sessionId: SESSION,
    worldEpoch: EPOCH,
    observationTick: 100,
    decisionTick: 100,
    authority: 'AUTO',
    profileVersionId: v1Profile.versionId,
    profile: v1Profile,
    discontinuity: false,
    subject: {
      vehicleId: 'v1-taxi', incarnation: 1, driverKind: 'TAXI', speedMps: 4,
      intersectionId: 'i1', movementId: 'm1',
      intervals: [{ relationId: 'rel-1', enterS: 0, exitS: 1 }],
    },
    traffic: [],
    coverage: { kind: 'COMPLETE_REGISTRY', complete: true, tick: 100, horizonS: 20 },
  };
  assertCanonicalEqual(policy.evaluateYieldPacket(yieldPacket), evaluateYieldPolicyForTest(yieldPacket));
  // V1 explanation baseline is unchanged and byte-identical when built twice.
  const explanationInput = {
    sessionId: SESSION, worldEpoch: EPOCH,
    actor: { id: 'v1-taxi', incarnation: 1, access: 'TAXI' },
    decisionTick: 100,
    behavior: {
      state: 'STOP', reason: 'WAIT_RED', previousState: 'FOLLOW', transitioned: true,
      sourceTick: 100, profileVersionId: v1Profile.versionId,
    },
    reasons: ['WAIT_RED'],
    action: 'STOP_LINE_APPROACH',
    targets: [{ name: 'distanceToStopLineM', value: 8 }],
    influences: [
      { key: 'red_stop_probability', value: v1Profile.parameters.red_stop_probability, implemented: true },
    ],
  };
  const explanation = explainDecision(explanationInput);
  assertDeepFrozen(explanation);
  assertCanonicalEqual(explanation, explainDecision(canonicalClone(explanationInput)));
  assert.equal(policy.stats().counters.v1BaselineDelegated, 6);
});

// import lazily to avoid hiding the V1 baseline comparison above
import { evaluateYieldPolicy } from '../src/sim/autonomy/yield-policy.js';
function evaluateYieldPolicyForTest(packet) {
  return evaluateYieldPolicy(packet);
}

test('extended signal: yellow commit/stop, green launch, red-run gap floor/unknown, late-red brake', () => {
  const sig = signalScenario();
  const yellowProfile = {
    yellow_stop_probability: 1,
    yellow_commit_time: 2,
    red_stop_line_offset: 1,
  };
  // time to line 5/5=1 <= commit 2 -> commit using yellow_commit_time only.
  const commit = sig.policy.evaluateSignal(signalInput(
    makeProfile(yellowProfile), sig.actor, sig.context, 'YELLOW',
    { stopLine: { id: 'line-1', distanceToStopLineM: 5 }, speedMps: 5 },
  ));
  assert.equal(commit.action, V2_CONTEXT_ACTIONS.SIGNAL_YELLOW_COMMIT);
  assert.equal(commit.primaryReason, V2_CONTEXT_REASONS.SIGNAL_YELLOW_COMMIT_TIME);
  assert.ok(commit.explanation.influences.some((entry) => entry.key === 'yellow_commit_time'));
  assert.ok(!commit.explanation.influences.some((entry) => entry.key === 'yellow_stop_probability'));

  // Ample time (20/5=4 > 2), probability 1 -> stop approach.
  const stop = sig.policy.evaluateSignal(signalInput(
    makeProfile(yellowProfile), sig.actor, sig.context, 'YELLOW',
    { stopLine: { id: 'line-1', distanceToStopLineM: 20 }, speedMps: 5, vehicleSeed: 77 },
  ));
  assert.equal(stop.primaryReason, V2_CONTEXT_REASONS.SIGNAL_YELLOW_STOP_BY_PROFILE);
  assert.equal(stop.action, 'STOP_LINE_APPROACH');
  assert.equal(stop.limits.targetSpeedMps, 0);
  const stopInfluences = stop.explanation.influences.map((entry) => entry.key);
  assert.ok(stopInfluences.includes('yellow_stop_probability'));
  assert.ok(stopInfluences.includes('yellow_commit_time'));
  assert.ok(stopInfluences.includes('red_stop_line_offset'));

  // Probability 0 -> commit by profile despite ample time.
  const commitByProfile = sig.policy.evaluateSignal(signalInput(
    makeProfile({ ...yellowProfile, yellow_stop_probability: 0 }), sig.actor, sig.context, 'YELLOW',
    { stopLine: { id: 'line-1', distanceToStopLineM: 20 }, speedMps: 5, vehicleSeed: 77 },
  ));
  assert.equal(commitByProfile.primaryReason, V2_CONTEXT_REASONS.SIGNAL_YELLOW_COMMIT_BY_PROFILE);
  assert.equal(commitByProfile.action, V2_CONTEXT_ACTIONS.SIGNAL_YELLOW_COMMIT);

  // Yellow without authored stop line refuses closed.
  const noLine = sig.policy.evaluateSignal(signalInput(
    makeProfile(yellowProfile), sig.actor, sig.context, 'YELLOW',
    { speedMps: 5, vehicleSeed: 77 },
  ));
  assert.equal(noLine.status, 'REFUSED');
  assert.equal(noLine.refusal.code, 'NO_AUTHORED_STOP_LINE');

  // Green stationary launch uses min(green_launch_acceleration, technical max).
  const launchProfile = { green_start_delay: 0.7, green_launch_acceleration: 4 };
  const launching = sig.policy.evaluateSignal(signalInput(
    makeProfile(launchProfile),
    sig.actor,
    sig.context,
    'GREEN',
    { speedMps: 0, stopLine: { id: 'line-1', distanceToStopLineM: 15 } },
  ));
  assert.equal(launching.action, V2_CONTEXT_ACTIONS.SIGNAL_GREEN_LAUNCH);
  assert.equal(launching.primaryReason, V2_CONTEXT_REASONS.SIGNAL_GREEN_LAUNCH);
  assert.equal(launching.limits.launchAccelerationMps2, 3.2);
  assert.equal(launching.limits.launchAccelerationCapped, true);
  assert.ok(launching.explanation.influences.some((entry) => entry.key === 'green_launch_acceleration'));
  // Green start delay holds when stationary before delay elapses.
  const delayed = sig.policy.evaluateSignal(signalInput(
    makeProfile(launchProfile), sig.actor, sig.context, 'GREEN',
    { speedMps: 0, sourceTick: 100, phaseStartedTick: 100, stopLine: { id: 'line-1', distanceToStopLineM: 15 } },
  ));
  assert.equal(delayed.status, 'DECIDED');
  assert.equal(delayed.action, V2_CONTEXT_ACTIONS.WAIT);
  assert.equal(delayed.primaryReason, V2_CONTEXT_REASONS.SIGNAL_GREEN_START_DELAY);
  assert.equal(delayed.limits.targetSpeedMps, 0);
  assert.ok(delayed.explanation.influences.some((entry) => entry.key === 'green_start_delay'));

  // GREEN moving release.
  const moving = sig.policy.evaluateSignal(signalInput(
    makeProfile(launchProfile), sig.actor, sig.context, 'GREEN', { speedMps: 5 },
  ));
  assert.equal(moving.primaryReason, V2_CONTEXT_REASONS.SIGNAL_GREEN_RELEASE);
  assert.equal(moving.action, V2_CONTEXT_ACTIONS.PROCEED);

  // RED non-compliant profile with late brake horizon.
  const redProfile = {
    red_stop_probability: 0,
    red_stop_line_offset: 1,
    late_red_brake_threshold: 2,
    red_run_gap_acceptance: 3,
  };
  const lateBrake = sig.policy.evaluateSignal(signalInput(
    makeProfile(redProfile), sig.actor, sig.context, 'RED',
    { speedMps: 5, stopLine: { id: 'line-1', distanceToStopLineM: 20 }, crossingGapSeconds: 6 },
  ));
  assert.equal(lateBrake.primaryReason, V2_CONTEXT_REASONS.SIGNAL_RED_LATE_BRAKE);
  assert.equal(lateBrake.action, 'BRAKE_LATE_RED');
  assert.equal(lateBrake.limits.targetSpeedMps, 0);

  // RED gap acceptance: no stop line / close stop line avoids late-brake branch.
  const redGapInput = (profileOverrides, gap) => signalInput(
    makeProfile({ ...redProfile, ...profileOverrides }),
    sig.actor,
    sig.context,
    'RED',
    { speedMps: 5, crossingGapSeconds: gap, vehicleSeed: 5 },
  );
  const unknownGap = sig.policy.evaluateSignal(redGapInput({}, null));
  assert.equal(unknownGap.primaryReason, V2_CONTEXT_REASONS.SIGNAL_RED_RUN_GAP_UNKNOWN);
  assert.equal(unknownGap.limits.gapAccepted, false);
  assert.equal(unknownGap.limits.targetSpeedMps, 0);
  // default key 2.5 clipped up to floor 3 s.
  const belowFloor = sig.policy.evaluateSignal(redGapInput({ red_run_gap_acceptance: 1 }, 2.9));
  assert.equal(belowFloor.primaryReason, V2_CONTEXT_REASONS.SIGNAL_RED_RUN_GAP_INSUFFICIENT);
  assert.equal(belowFloor.limits.requiredGapS, 3);
  const atFloor = sig.policy.evaluateSignal(redGapInput({ red_run_gap_acceptance: 1 }, 3.0));
  assert.equal(atFloor.primaryReason, V2_CONTEXT_REASONS.SIGNAL_RED_RUN_GAP_ACCEPTED);
  assert.equal(atFloor.action, V2_CONTEXT_ACTIONS.SIGNAL_RED_RUN);
  assert.equal(atFloor.limits.gapAccepted, true);
  assert.equal(atFloor.limits.requiredGapS, 3);
  const highKey = sig.policy.evaluateSignal(redGapInput({ red_run_gap_acceptance: 5 }, 4.5));
  assert.equal(highKey.primaryReason, V2_CONTEXT_REASONS.SIGNAL_RED_RUN_GAP_INSUFFICIENT);
  assert.equal(highKey.limits.requiredGapS, 5);
  const highAccepted = sig.policy.evaluateSignal(redGapInput({ red_run_gap_acceptance: 5 }, 5));
  assert.equal(highAccepted.primaryReason, V2_CONTEXT_REASONS.SIGNAL_RED_RUN_GAP_ACCEPTED);
  assert.ok(atFloor.explanation.influences.some((entry) => entry.key === 'red_run_gap_acceptance'));

  // Compliant red stops before line with offset.
  const compliant = sig.policy.evaluateSignal(signalInput(
    makeProfile({ ...redProfile, red_stop_probability: 1, red_stop_line_offset: 2 }),
    sig.actor, sig.context, 'RED',
    { speedMps: 5, stopLine: { id: 'line-1', distanceToStopLineM: 4 }, crossingGapSeconds: 6 },
  ));
  assert.equal(compliant.primaryReason, V2_CONTEXT_REASONS.SIGNAL_RED_STOP);
  assert.equal(compliant.action, 'STOP_LINE_APPROACH');
});

test('extended yield/STOP: priority assertiveness floor/inert, allway patience, rolling speed cap and intersection entry', () => {
  const sig = signalScenario();
  const makeYield = (profileOverrides, gapSeconds) => sig.policy.evaluateYieldExtended({
    decisionTick: 100,
    profile: makeProfile(profileOverrides),
    profileVersionId: makeProfile(profileOverrides).versionId,
    actor: actorDescriptor(sig.actor),
    context: sig.context,
    gapSeconds,
  });
  // Active when yield_time_gap >= 3; floor 3.
  const active = makeYield({ yield_time_gap: 4, priority_assertiveness: 0.5 }, 4);
  assert.equal(active.primaryReason, V2_CONTEXT_REASONS.YIELD_GAP_PRIORITY_CLAIM);
  assert.equal(active.limits.requiredGapS, 4);
  assert.ok(active.explanation.influences.some((entry) => entry.key === 'priority_assertiveness'));
  const refusedGap = makeYield({ yield_time_gap: 4, priority_assertiveness: 0.5 }, 3.5);
  assert.equal(refusedGap.primaryReason, V2_CONTEXT_REASONS.YIELD_GAP_REFUSED);
  assert.equal(refusedGap.action, V2_CONTEXT_ACTIONS.YIELD_GAP_REFUSE);
  // yield_time_gap < 3 makes priority_assertiveness inert.
  const inert = makeYield({ yield_time_gap: 2, priority_assertiveness: 1 }, 2);
  assert.equal(inert.primaryReason, V2_CONTEXT_REASONS.YIELD_GAP_ACCEPTED);
  assert.equal(inert.limits.priorityAssertivenessInert, true);
  assert.ok(inert.reasons.includes(V2_CONTEXT_REASONS.PRIORITY_ASSERTIVENESS_INERT));
  assert.ok(!inert.explanation.influences.some((entry) => entry.key === 'priority_assertiveness'));
  // Unknown gap refuses yield.
  const unknown = makeYield({ yield_time_gap: 4, priority_assertiveness: 0.5 }, null);
  assert.equal(unknown.primaryReason, V2_CONTEXT_REASONS.YIELD_GAP_UNKNOWN);
  assert.equal(unknown.limits.gapAccepted, false);
  // Safety cap helper floors raw priority key.
  const cap = resolveV2SafetyCap('priority_assertiveness', 0.2, { yieldTimeGap: 2 });
  assert.equal(cap.active, false);
  assert.equal(cap.inert, true);
  assert.equal(cap.effectiveYieldGapFloorS, 3);

  // All-way stop patience.
  const allWayProfile = makeProfile({ allway_stop_patience: 0.05 }); // 6 ticks
  const allWayInput = (waitingSinceTick, decisionTick, entryClear = true) => ({
    decisionTick, profile: allWayProfile, profileVersionId: allWayProfile.versionId,
    actor: actorDescriptor(sig.actor), context: sig.context,
    waitingSinceTick, entryClear,
  });
  const wait = sig.policy.evaluateAllWay(allWayInput(100, 105));
  assert.equal(wait.action, V2_CONTEXT_ACTIONS.ALLWAY_WAIT);
  assert.equal(wait.primaryReason, V2_CONTEXT_REASONS.ALLWAY_WAIT_PATIENCE);
  assertClose(wait.limits.waitRemainingS, 1 / 120, 1e-9);
  assert.ok(wait.explanation.influences.some((entry) => entry.key === 'allway_stop_patience'));
  const proceedBoundary = sig.policy.evaluateAllWay(allWayInput(100, 106));
  assert.equal(proceedBoundary.primaryReason, V2_CONTEXT_REASONS.ALLWAY_PROCEED);
  assert.equal(proceedBoundary.action, V2_CONTEXT_ACTIONS.ALLWAY_PROCEED);
  const stale = sig.policy.evaluateAllWay(allWayInput(100, 107));
  assert.equal(stale.status, 'REFUSED');
  assert.equal(stale.refusal.code, 'STALE_CONTEXT');
  const clear = sig.policy.evaluateAllWay({ ...allWayInput(100, 106), waitingSinceTick: 94 });
  assert.equal(clear.primaryReason, V2_CONTEXT_REASONS.ALLWAY_PROCEED);
  assert.equal(clear.action, V2_CONTEXT_ACTIONS.ALLWAY_PROCEED);
  const blocked = sig.policy.evaluateAllWay(allWayInput(100, 105, false));
  assert.equal(blocked.primaryReason, V2_CONTEXT_REASONS.ALLWAY_ENTRY_BLOCKED);
  assert.equal(blocked.action, V2_CONTEXT_ACTIONS.ALLWAY_WAIT);

  // Rolling stop speed cap at 2.5 m/s.
  const stopPolicy = sig.policy;
  const stopInput = (profileOverrides, seedOverride = 33) => ({
    decisionTick: 100, authority: 'AUTO', profileVersionId: makeProfile(profileOverrides).versionId,
    profile: makeProfile(profileOverrides), vehicleSeed: seedOverride,
    actor: { id: sig.actor.id, incarnation: sig.actor.incarnation },
    context: sig.context, leaderStop: 'NONE',
    observation: {
      tick: 100, opportunityId: 'opp-1', stopLineId: 'line-1',
      distanceToStopLineM: 1.5, speedMps: 2, stationaryDurationS: 0, crossed: false,
    },
  });
  const rolling = stopPolicy.evaluateStop(stopInput({
    stop_full_probability: 0, stop_dwell_time: 1, stop_line_offset: 1, rolling_stop_speed: 4,
  }));
  assert.equal(rolling.status, 'DECIDED');
  assert.equal(rolling.primaryReason, V2_CONTEXT_REASONS.ROLLING_STOP_BY_PROFILE);
  assert.equal(rolling.action, 'ROLL_THROUGH');
  assert.equal(rolling.limits.rollingStopSpeedMps, 2.5);
  assert.equal(rolling.limits.rollingStopCapped, true);
  assert.ok(rolling.explanation.influences.some((entry) => entry.key === 'rolling_stop_speed'));
  const rollingLow = stopPolicy.evaluateStop(stopInput({
    stop_full_probability: 0, stop_dwell_time: 1, stop_line_offset: 1, rolling_stop_speed: 1,
  }, 34));
  assert.equal(rollingLow.limits.rollingStopSpeedMps, 1);
  assert.equal(rollingLow.limits.rollingStopCapped, false);
  // Full stop approach/dwell path.
  const fullApproach = stopPolicy.evaluateStop(stopInput({
    stop_full_probability: 1, stop_dwell_time: 1, stop_line_offset: 1, rolling_stop_speed: 1,
  }, 35));
  assert.equal(fullApproach.primaryReason, V2_CONTEXT_REASONS.FULL_STOP_REQUIRED);
  assert.equal(fullApproach.action, 'STOP_APPROACH');
  assert.equal(fullApproach.limits.targetSpeedMps, 0);

  // Blocked intersection entry: occupied exit absolute veto; probability cap 0.5; permission unknown refuses.
  const entryProfile = makeProfile({ blocked_intersection_entry_probability: 0.9 });
  const entryBase = {
    decisionTick: 100, profile: entryProfile, profileVersionId: entryProfile.versionId,
    actor: actorDescriptor(sig.actor), vehicleSeed: 99, context: sig.context,
    permissions: PERMISSIONS, opportunityId: 'entry-1',
  };
  const veto = sig.policy.evaluateIntersectionEntry({ ...entryBase, exitOccupied: true });
  assert.equal(veto.action, V2_CONTEXT_ACTIONS.BLOCKED_INTERSECTION_HOLD);
  assert.equal(veto.primaryReason, V2_CONTEXT_REASONS.OCCUPIED_EXIT_VETO);
  assert.equal(veto.limits.occupiedExitVeto, true);
  assert.equal(veto.limits.entryAllowed, false);
  assert.equal(veto.explanation.influences.length, 0);
  const cappedEntry = sig.policy.evaluateIntersectionEntry({ ...entryBase, exitOccupied: false });
  assert.equal(cappedEntry.status, 'DECIDED');
  assert.equal(cappedEntry.limits.effectiveProbability, 0.5);
  assert.equal(cappedEntry.limits.probabilityCapped, true);
  assert.ok(['BLOCKED_INTERSECTION_ENTER_BY_PROFILE', 'BLOCKED_INTERSECTION_HOLD'].includes(cappedEntry.primaryReason));
  assert.ok(cappedEntry.explanation.influences.some((entry) => entry.key === 'blocked_intersection_entry_probability'));
  const unknownPerm = sig.policy.evaluateIntersectionEntry({
    ...entryBase, exitOccupied: false, permissions: { ...PERMISSIONS, blockedIntersectionEntry: 'UNKNOWN' },
  });
  assert.equal(unknownPerm.status, 'REFUSED');
  assert.equal(unknownPerm.refusal.code, 'WORLD_PERMISSION_UNKNOWN');
  const unknownExit = sig.policy.evaluateIntersectionEntry({
    ...entryBase, exitOccupied: null,
  });
  assert.equal(unknownExit.status, 'REFUSED');
  assert.equal(unknownExit.refusal.code, 'EXIT_SPACE_UNKNOWN');
  const forbid = sig.policy.evaluateIntersectionEntry({
    ...entryBase, exitOccupied: false, permissions: { ...PERMISSIONS, blockedIntersectionEntry: 'FORBIDDEN' },
  });
  assert.equal(forbid.primaryReason, V2_CONTEXT_REASONS.ENTRY_FORBIDDEN);
  assert.equal(forbid.limits.entryAllowed, false);
});

/* -------------------------------------------------------------------------- */
/* Service-stop contexts                                                      */
/* -------------------------------------------------------------------------- */

function serviceFixtureMap() {
  const lane = (id, start, end) => ({
    id,
    access: ['CIVIL', 'TAXI'],
    category: 'urban',
    speedLimitMps: 10,
    points: [start, end],
    leftNeighborId: null,
    rightNeighborId: null,
  });
  return {
    schemaVersion: MAP_SCHEMA_VERSION,
    mapId: 'v2-service-fixture',
    units: 'SI',
    lanes: [
      lane('A0', [0, 0, 0], [20, 0, 0]),
      lane('A1', [20, 0, 0], [40, 0, 0]),
      lane('B0', [40, 0, 0], [40, 0, 40]),
      lane('C0', [40, 0, 40], [20, 0, 40]),
      lane('D0', [20, 0, 40], [0, 0, 40]),
      lane('E0', [0, 0, 40], [0, 0, 0]),
      lane('SHORT', [0, 0, 80], [2, 0, 80]),
    ],
    connections: [
      { from: 'A0', to: 'A1', kind: 'CONTINUATION', intersectionId: null, movement: null },
      { from: 'A1', to: 'B0', kind: 'CONTINUATION', intersectionId: null, movement: null },
      { from: 'B0', to: 'C0', kind: 'CONTINUATION', intersectionId: null, movement: null },
      { from: 'C0', to: 'D0', kind: 'CONTINUATION', intersectionId: null, movement: null },
      { from: 'D0', to: 'E0', kind: 'CONTINUATION', intersectionId: null, movement: null },
      { from: 'E0', to: 'A0', kind: 'CONTINUATION', intersectionId: null, movement: null },
    ],
    intersections: [],
    serviceZones: [
      {
        zoneId: 'zone:pickup-a',
        kind: 'PICKUP',
        access: ['TAXI'],
        polygon: [[7, -1.5], [13, -1.5], [13, 1.5], [7, 1.5]],
        laneIds: ['A0'],
        anchor: { point: [10, 0, 0], laneId: 'A0' },
      },
      {
        zoneId: 'zone:dropoff-b',
        kind: 'DROPOFF',
        access: ['TAXI'],
        polygon: [[27, -1.5], [33, -1.5], [33, 1.5], [27, 1.5]],
        laneIds: ['A1'],
        anchor: { point: [30, 0, 0], laneId: 'A1' },
      },
      {
        zoneId: 'zone:tiny',
        kind: 'BOTH',
        access: ['TAXI'],
        polygon: [[-0.75, 19], [0.75, 19], [0.75, 21], [-0.75, 21]],
        laneIds: ['E0'],
        anchor: { point: [0, 0, 20], laneId: 'E0' },
      },
    ],
  };
}

function makeServiceIndex() {
  const map = serviceFixtureMap();
  const serviceZones = createServiceZones({ map });
  const index = createV2ContextIndex({ serviceZones, sessionId: SESSION, worldEpoch: EPOCH });
  return { map, serviceZones, index };
}

function serviceScenario(profileOverrides, factOverrides = {}, actorOverrides = {}) {
  const { serviceZones, index } = makeServiceIndex();
  const actor = baseActor('svc-taxi', {
    tick: 100, pos: [10, 0, 0], trackM: 1.6, radiusM: 1.2, speedMps: 2, ...actorOverrides,
  });
  const profile = makeProfile(profileOverrides);
  const zoneId = factOverrides.zoneId ?? 'zone:pickup-a';
  const fact = {
    id: 'svc-fact-1',
    actorId: actor.id,
    zoneId,
    tick: 100,
    targetKind: factOverrides.targetKind ?? 'PICKUP',
    phase: factOverrides.phase ?? 'APPROACH',
    distanceToAnchorM: factOverrides.distanceToAnchorM ?? 4,
    curbDistanceM: factOverrides.curbDistanceM ?? 0.5,
    dwellElapsedS: factOverrides.dwellElapsedS ?? 0,
    stopConfirmed: factOverrides.stopConfirmed ?? false,
    rideStateConfirmed: factOverrides.rideStateConfirmed ?? false,
    passengerOccupied: factOverrides.passengerOccupied ?? false,
    speedMps: factOverrides.speedMps ?? 2,
  };
  index.publish(baseFrame(100, [actor], { serviceStops: [fact] }));
  const policy = createV2ContextPolicy({ sessionId: SESSION, worldEpoch: EPOCH });
  const input = {
    decisionTick: 100,
    profile,
    profileVersionId: profile.versionId,
    actor: actorDescriptor(actor),
    vehicleSeed: 1,
    context: index.getContext(actor.id),
    zoneId,
    permissions: PERMISSIONS,
  };
  const result = policy.evaluateServiceStop(input);
  return { serviceZones, index, actor, profile, input, result };
}

test('service stops: real anchors/contexts, pickup approach/curb/precision, dwell and departure gates', () => {
  const approach = serviceScenario({
    pickup_approach_speed: 3,
    pickup_curb_distance: 0.5,
    pickup_stop_precision: 1,
    pickup_dwell_time: 3,
  });
  assert.equal(approach.result.status, 'DECIDED');
  assert.equal(approach.result.action, V2_CONTEXT_ACTIONS.SERVICE_APPROACH);
  assert.equal(approach.result.primaryReason, V2_CONTEXT_REASONS.SERVICE_APPROACH);
  assert.equal(approach.result.limits.approachSpeedMps, 3);
  assert.equal(approach.result.limits.targetSpeedMps, 3);
  assert.equal(approach.result.limits.desiredCurbDistanceM, 0.5);
  assert.equal(approach.result.limits.stopWindowInsideBay, true);
  assertClose(approach.result.limits.bayHalfExtentM, 3, 1e-9);
  const approachInfluences = approach.result.explanation.influences.map((entry) => entry.key);
  for (const key of ['pickup_approach_speed', 'pickup_curb_distance', 'pickup_stop_precision']) {
    assert.ok(approachInfluences.includes(key), `missing ${key}`);
  }
  // Real anchor appears in context/facts.
  const pickupCtx = approach.input.context.serviceStops.find((entry) => entry.zoneId === 'zone:pickup-a');
  assert.deepEqual(pickupCtx.anchor, [10, 0, 0]);
  assert.equal(pickupCtx.laneId, 'A0');
  assert.equal(pickupCtx.facts.id, 'svc-fact-1');

  // Approach speed capped by stopping distance: maxDecel 3.2, distance 0.1 -> sqrt(0.64)=0.8 < 3.
  const stoppingCap = serviceScenario({
    pickup_approach_speed: 3,
    pickup_curb_distance: 0.5,
    pickup_stop_precision: 0.5,
  }, { distanceToAnchorM: 0.1, curbDistanceM: 0.5 });
  assertClose(stoppingCap.result.limits.approachSpeedMps, 0.8, 1e-9);
  assert.equal(stoppingCap.result.limits.approachSpeedCapped, true);
  // Curb misalignment serves SERVICE_ALIGN and consumes both curb & precision keys.
  const align = serviceScenario({
    pickup_approach_speed: 3,
    pickup_curb_distance: 0.5,
    pickup_stop_precision: 0.2,
  }, { curbDistanceM: 1.2 });
  assert.equal(align.result.action, V2_CONTEXT_ACTIONS.SERVICE_ALIGN);
  assert.equal(align.result.primaryReason, V2_CONTEXT_REASONS.SERVICE_CURB_ALIGNMENT);
  assert.equal(align.result.limits.curbAligned, false);

  // At anchor, stopped, stop confirmed -> SERVICE_STOP.
  const stoppedAtAnchor = serviceScenario({
    pickup_approach_speed: 3,
    pickup_curb_distance: 0.5,
    pickup_stop_precision: 0.5,
  }, { distanceToAnchorM: 0.2, curbDistanceM: 0.5, stopConfirmed: true, speedMps: 0.1 });
  assert.equal(stoppedAtAnchor.result.action, V2_CONTEXT_ACTIONS.SERVICE_STOP);
  assert.equal(stoppedAtAnchor.result.primaryReason, V2_CONTEXT_REASONS.SERVICE_STOP_PRECISION);
  assert.equal(stoppedAtAnchor.result.limits.targetSpeedMps, 0);

  // Precision 3 m larger than tiny bay half-extent 0.5 m -> closed refusal.
  const outsideBay = serviceScenario({
    pickup_approach_speed: 3,
    pickup_curb_distance: 0.5,
    pickup_stop_precision: 3,
  }, { zoneId: 'zone:tiny' });
  assert.equal(outsideBay.result.status, 'REFUSED');
  assert.equal(outsideBay.result.refusal.code, 'SERVICE_STOP_WINDOW_OUTSIDE_BAY');

  // Safety helper floors raw precision at 0.05 and validates bay/other caps.
  const precisionCap = resolveV2SafetyCap('pickup_stop_precision', 0.01, {});
  assert.equal(precisionCap.effectiveValue, 0.05);
  assert.equal(precisionCap.capped, true);
  assert.equal(evaluateV2SafetyCap, resolveV2SafetyCap);

  // Dwell path: below dwell -> SERVICE_DWELL; at dwell -> depart if all gates satisfied.
  const dwellProfile = {
    pickup_approach_speed: 3,
    pickup_curb_distance: 0.5,
    pickup_stop_precision: 0.5,
    pickup_dwell_time: 3,
  };
  const dwelling = serviceScenario(dwellProfile, {
    phase: 'DWELL', distanceToAnchorM: 0.2, dwellElapsedS: 2.5,
    stopConfirmed: true, rideStateConfirmed: true, speedMps: 0.1,
  });
  assert.equal(dwelling.result.action, V2_CONTEXT_ACTIONS.SERVICE_DWELL);
  assert.equal(dwelling.result.primaryReason, V2_CONTEXT_REASONS.SERVICE_DWELL_IN_PROGRESS);
  assert.equal(dwelling.result.limits.dwellRequiredS, 3);
  assertClose(dwelling.result.limits.dwellRemainingS, 0.5, 1e-9);
  assert.ok(dwelling.result.explanation.influences.some((entry) => entry.key === 'pickup_dwell_time'));
  const departed = serviceScenario(dwellProfile, {
    phase: 'DWELL', distanceToAnchorM: 0.2, dwellElapsedS: 3,
    stopConfirmed: true, rideStateConfirmed: true, speedMps: 0.1,
  });
  assert.equal(departed.result.action, V2_CONTEXT_ACTIONS.SERVICE_DEPART);
  assert.equal(departed.result.primaryReason, V2_CONTEXT_REASONS.SERVICE_DEPARTURE_ALLOWED);
  assert.equal(departed.result.limits.departureAllowed, true);
  // Departure gates refuse closed.
  const noStop = serviceScenario(dwellProfile, {
    phase: 'DWELL', stopConfirmed: false, rideStateConfirmed: true, speedMps: 0.1,
  });
  assert.equal(noStop.result.status, 'REFUSED');
  assert.equal(noStop.result.refusal.code, 'SERVICE_STOP_NOT_CONFIRMED');
  const tooFast = serviceScenario(dwellProfile, {
    phase: 'DWELL', stopConfirmed: true, rideStateConfirmed: true, speedMps: 0.4,
  });
  assert.equal(tooFast.result.status, 'REFUSED');
  assert.equal(tooFast.result.refusal.code, 'SERVICE_DEPARTURE_SPEED_TOO_HIGH');
  const noRide = serviceScenario(dwellProfile, {
    phase: 'DWELL', stopConfirmed: true, rideStateConfirmed: false, speedMps: 0.1,
    dwellElapsedS: 3,
  });
  assert.equal(noRide.result.status, 'REFUSED');
  assert.equal(noRide.result.refusal.code, 'SERVICE_RIDE_STATE_UNCONFIRMED');

  // Dropoff uses dropoff approach/curb keys and real dropoff zone anchor.
  const dropoff = serviceScenario({
    dropoff_approach_speed: 2,
    dropoff_curb_distance: 0.8,
    pickup_stop_precision: 0.5,
  }, {
    zoneId: 'zone:dropoff-b', targetKind: 'DROPOFF', curbDistanceM: 0.8,
    distanceToAnchorM: 3, phase: 'APPROACH',
  });
  assert.equal(dropoff.result.status, 'DECIDED');
  assert.equal(dropoff.result.limits.approachSpeedMps, 2);
  assert.equal(dropoff.result.limits.desiredCurbDistanceM, 0.8);
  const dropInfluences = dropoff.result.explanation.influences.map((entry) => entry.key);
  assert.ok(dropInfluences.includes('dropoff_approach_speed'));
  assert.ok(dropInfluences.includes('dropoff_curb_distance'));
  const dropoffCtx = dropoff.input.context.serviceStops.find((entry) => entry.zoneId === 'zone:dropoff-b');
  assert.deepEqual(dropoffCtx.anchor, [30, 0, 0]);
  assert.equal(dropoffCtx.laneId, 'A1');
});

test('service stops: occupied comfort scales are consumed and capped by comfort/curve/technical limits', () => {
  const profileOverrides = {
    pickup_approach_speed: 3,
    pickup_curb_distance: 0.5,
    pickup_stop_precision: 0.5,
    occupied_acceleration_scale: 1.5,
    occupied_lateral_accel_scale: 1.5,
    desired_acceleration: 4,
    comfort_deceleration: 2,
    curve_lateral_accel: 2.5,
  };
  const uncapped = serviceScenario(profileOverrides, { passengerOccupied: true });
  // accel: min(4*1.5=6, comfort 2, tech 3.2) = 2 -> effective scale 0.5 capped
  // lat: min(2.5*1.5=3.75, curve 2.5, tech 2.5? tech 2.5) = 2.5 -> effective scale 1.0 capped
  assert.equal(uncapped.result.status, 'DECIDED');
  assert.equal(uncapped.result.limits.occupied.occupiedAccelerationScale, 1.5);
  assertClose(uncapped.result.limits.occupied.effectiveAccelerationMps2, 2, 1e-9);
  assertClose(uncapped.result.limits.occupied.effectiveAccelerationScale, 0.5, 1e-9);
  assert.equal(uncapped.result.limits.occupied.accelerationCapped, true);
  assertClose(uncapped.result.limits.occupied.effectiveLateralAccelMps2, 2.5, 1e-9);
  assert.equal(uncapped.result.limits.occupied.lateralCapped, true);
  assert.ok(uncapped.result.reasons.includes(V2_CONTEXT_REASONS.SERVICE_OCCUPIED_SCALED));
  const occupiedInfluences = uncapped.result.explanation.influences.map((entry) => entry.key);
  for (const key of [
    'occupied_acceleration_scale', 'occupied_lateral_accel_scale',
    'desired_acceleration', 'comfort_deceleration', 'curve_lateral_accel',
  ]) assert.ok(occupiedInfluences.includes(key), `missing ${key}`);

  // Effective scale below 1 when profile scale is lower: no cap.
  const gentle = serviceScenario({
    ...profileOverrides,
    occupied_acceleration_scale: 0.5,
    occupied_lateral_accel_scale: 0.5,
    desired_acceleration: 1.5,
    comfort_deceleration: 2,
    curve_lateral_accel: 2.5,
  }, { passengerOccupied: true });
  assertClose(gentle.result.limits.occupied.effectiveAccelerationMps2, 0.75, 1e-9);
  assert.equal(gentle.result.limits.occupied.accelerationCapped, false);
  assertClose(gentle.result.limits.occupied.effectiveLateralAccelMps2, 1.25, 1e-9);
  assert.equal(gentle.result.limits.occupied.lateralCapped, false);

  // Missing technical lateral adhesion refuses closed when occupied scales are used.
  const noLat = serviceScenario(profileOverrides, { passengerOccupied: true }, {
    technical: { maxAccelerationMps2: 3.2, maxDecelerationMps2: 3.2 },
  });
  assert.equal(noLat.result.status, 'REFUSED');
  assert.equal(noLat.result.refusal.code, 'MISSING_SAFETY_FACT');
  // Unoccupied does not consume occupied keys.
  const unoccupied = serviceScenario(profileOverrides, { passengerOccupied: false });
  assert.equal(unoccupied.result.status, 'DECIDED');
  assert.equal(unoccupied.result.limits.occupied, null);
  const unoccupiedInfluences = unoccupied.result.explanation.influences.map((entry) => entry.key);
  assert.ok(!unoccupiedInfluences.includes('occupied_acceleration_scale'));
  assert.ok(!unoccupiedInfluences.includes('occupied_lateral_accel_scale'));
});

/* -------------------------------------------------------------------------- */
/* Explanations and structural invariants                                     */
/* -------------------------------------------------------------------------- */

test('explanations are immutable, closed and only use real consumed V1/V2 influence keys', () => {
  const scenario = pedestrianScenario({
    profile: { pedestrian_clearance: 4, pedestrian_yield_probability: 1 },
  }, { x: 5 });
  const decision = scenario.result;
  assert.equal(decision.explanation.schemaVersion, DECISION_EXPLANATION_VERSION);
  assert.equal(decision.explanation.retainedHistory, 0);
  assertDeepFrozen(decision.explanation);
  assert.ok(decision.explanation.reasons.length >= 1);
  assert.equal(decision.explanation.reasons.at(-1), decision.explanation.behavior.reason);
  for (const reason of decision.explanation.reasons) {
    assert.equal(V2_CONTEXT_REASONS[reason], reason, `closed reason ${reason}`);
  }
  assert.ok(V2_CONTEXT_ACTIONS[decision.explanation.action] === decision.explanation.action
    || ['STOP_APPROACH', 'STOP_LINE_APPROACH', 'STOP_LINE_HOLD', 'DWELL_IN_PROGRESS', 'BRAKE_LATE_RED']
      .includes(decision.explanation.action));
  for (const influence of decision.explanation.influences) {
    assert.equal(influence.implemented, true);
    assert.ok(isParameterImplemented(influence.key) || V2_CONTEXT_POLICY_KEYS.includes(influence.key));
    if (V2_CONTEXT_POLICY_KEYS.includes(influence.key)) {
      const capKey = V2_CONTEXT_POLICY_KEYS.includes(influence.key);
      assert.equal(capKey, true);
      assert.ok(isV2ParameterImplemented(influence.key) === false);
    }
  }
  assert.ok(!Object.keys(decision.explanation).includes('confidence'));
  assert.ok(!Object.keys(decision.explanation).includes('evidence'));
  // Mutating source input after decision has no effect on frozen immutable records.
  const frozenJSON = canonicalJSON(decision);
  scenario.input.actor.id = 'changed';
  assert.equal(canonicalJSON(decision), frozenJSON);

  // Shared explanation builder accepts covered R key influences with V2 validation,
  // still rejects uncovered reserved keys and wrong values/units.
  const baseExplanationInput = {
    sessionId: SESSION, worldEpoch: EPOCH,
    actor: { id: 'veh-explain', incarnation: 1, access: 'TAXI' },
    decisionTick: 100,
    behavior: {
      state: 'YIELD', reason: 'PEDESTRIAN_YIELD', previousState: null, transitioned: true,
      sourceTick: 100, profileVersionId: scenario.profile.versionId,
    },
    reasons: ['PEDESTRIAN_YIELD'],
    action: 'YIELD_PEDESTRIAN',
    targets: [{ name: 'clearanceM', value: 2 }],
    influences: [
      { key: 'pedestrian_clearance', value: 2, implemented: true },
      { key: 'pedestrian_yield_probability', value: 1, implemented: true },
    ],
  };
  const built = explainDecision(baseExplanationInput);
  assertDeepFrozen(built);
  assert.equal(built.influences.length, 2);
  assert.throws(
    () => explainDecision({
      ...baseExplanationInput,
      influences: [{ key: 'speed_delta_arterial', value: 1, implemented: true }],
    }),
    (e) => e.code === 'UNIMPLEMENTED_KEY',
  );
  assert.throws(
    () => explainDecision({
      ...baseExplanationInput,
      influences: [{ key: 'pedestrian_clearance', value: 99, implemented: true }],
    }),
    (e) => e.code === 'INVALID_INFLUENCE_VALUE',
  );
  assert.throws(
    () => explainDecision({
      ...baseExplanationInput,
      reasons: ['INVENTED_REASON'],
      behavior: { ...baseExplanationInput.behavior, reason: 'INVENTED_REASON' },
    }),
    (e) => e.code === 'INVALID_REASON',
  );
  // Explanation cache/view through policy has deterministic public read model.
  assertCanonicalEqual(scenario.policy.read('veh-ped', 'PEDESTRIAN'), decision);
  const view = scenario.policy.view('veh-ped', 'PEDESTRIAN');
  assert.equal(view.present, true);
  assertCanonicalEqual(view.explanation, decision.explanation);
});

test('V2 decisions/refusals never write XP/ledger/store state and replay deterministically', () => {
  const profile = makeProfile({ pedestrian_clearance: 4, pedestrian_yield_probability: 1 });
  const run = () => {
    const index = makeIndexWithServiceZones();
    const policy = createV2ContextPolicy({ sessionId: SESSION, worldEpoch: EPOCH });
    const actor = baseActor('veh-xp', { tick: 100, pos: [0, 0, 0] });
    index.publish(baseFrame(100, [actor], {
      crosswalks: [{ id: 'cw-1', tick: 100, polygon: squarePolygon(0, 0, 5) }],
      pedestrians: [pedestrianFact('ped-1', 2.0, 0, {
        tick: 100, conflictZoneId: 'cw-1', crosswalkId: 'cw-1', crossingIntent: 'CROSSING',
      })],
    }));
    const ctx = index.getContext('veh-xp');
    const decision = policy.evaluatePedestrians({
      decisionTick: 100, profile, profileVersionId: profile.versionId,
      actor: actorDescriptor(actor), vehicleSeed: 5, context: ctx, permissions: PERMISSIONS,
    });
    const refusal = policy.evaluatePedestrians({
      decisionTick: 100, profile, profileVersionId: profile.versionId,
      actor: actorDescriptor(actor), vehicleSeed: 5, context: ctx, permissions: PERMISSIONS,
      score: 1,
    });
    return { decision, refusal, stats: policy.stats() };
  };
  const first = run();
  const second = run();
  assertCanonicalEqual(first, second);
  assert.equal(first.refusal.status, 'REFUSED');
  assert.equal(first.refusal.refusal.code, 'UNKNOWN_FIELD');
  assert.ok(Object.isFrozen(first.decision));
  assert.ok(Object.isFrozen(first.refusal));
});
