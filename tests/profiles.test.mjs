/**
 * Deterministic tests for PBI 296: immutable, checksum-verified driving
 * profiles, chained bounded history, numeric blend and atomic delta validation,
 * common-tick fleet activation with atomic plan/rollback, opportunity decision
 * memo, maneuver continuity and the learning-epoch barrier with restore,
 * import, new-profile and style-reset paths.
 *
 * No DOM, renderer, wall clock, timers or unseeded randomness are used.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  PROFILES_VERSION,
  PROFILE_ACTIVATION_ORIGINS,
  PROFILE_BARRIER_PATHS,
  PROFILE_BARRIER_REASONS,
  PROFILE_BARRIER_STATUSES,
  PROFILE_BLEND_LIMITS,
  PROFILE_BLEND_STATES,
  PROFILE_COMMAND_STATUSES,
  PROFILE_CONTINUITY_VIOLATIONS,
  PROFILE_GENERATION_STATUSES,
  PROFILE_IMPORT_VALIDATOR_DEFAULT,
  PROFILE_LEARNING_VALIDATOR_DEFAULT,
  PROFILE_LIMITS,
  PROFILE_REASONS,
  PROFILE_SOURCE_CATEGORIES,
  PROFILE_VALUE_ORIGINS,
  ProfileValidationError,
  applyActivationWithContinuity,
  blendProfileUpdate,
  compareManeuverSnapshots,
  composeLearningDelta,
  computeExposureRecency,
  computeLearningWeight,
  computeProfileVersionChecksum,
  computeRecencyDecay,
  createActivationController,
  createManeuverSnapshot,
  createNewProfileBase,
  createOpportunityDecisionMemo,
  createProfileBarrier,
  createProfileStore,
  importValidatedProfile,
  resetStyleTarget,
  restoreProfileVersion,
  sealProfileVersionRecord,
  validateProfileDelta,
  verifyProfileVersionChecksum,
} from '../src/sim/profiles.js';
import {
  PARAMETER_DEFINITIONS,
  V1_PARAMETER_KEYS,
  getParameter,
} from '../src/sim/parameters.js';
import {
  assertCanonicalEqual,
  assertClose,
  assertDeterministic,
  canonicalClone,
} from './helpers/index.mjs';

const ENGINE = 'engine-1';
const PROFILE_ID = 'profile-1';
const OTHER_PROFILE = 'profile-2';

function copy(value) {
  return JSON.parse(JSON.stringify(value));
}

function assertFrozenDeep(value, seen = new Set()) {
  assert.equal(Object.isFrozen(value), true);
  if (value && typeof value === 'object' && !seen.has(value)) {
    seen.add(value);
    for (const key of Object.keys(value)) assertFrozenDeep(value[key], seen);
  }
}

function newStore(options = {}) {
  return createProfileStore({
    engineVersion: options.engineVersion ?? ENGINE,
    validateDelta: options.validateDelta ?? validateProfileDelta,
    ...(options.limits ? { limits: options.limits } : {}),
  });
}

function createBaseVersion(store, overrides = {}) {
  const result = store.createBase({
    profileId: PROFILE_ID,
    versionId: 'v1',
    reason: 'BASE',
    ...overrides,
  });
  assert.equal(result.ok, true, `createBase failed: ${result.code}`);
  return result.version;
}

function manualDelta(parent, overrides = {}) {
  const key = overrides.changedKey ?? 'speed_delta_urban';
  const definition = getParameter(key);
  const oldValue = overrides.oldValue ?? parent.parameters[key] ?? definition.default;
  const newValue = overrides.newValue ?? (key === 'speed_delta_urban' ? 2 : definition.max);
  const delta = {
    baseVersionId: parent.versionId,
    profileId: parent.profileId,
    profileVersionId: overrides.profileVersionId ?? 'v2',
    validator: { contract: 'manual-tuning-test', version: 1 },
    segmentId: overrides.segmentId ?? null,
    interventionId: overrides.interventionId ?? 'intervention-1',
    reason: overrides.reason ?? 'MANUAL_TUNING',
    origin: overrides.origin ?? PROFILE_VALUE_ORIGINS.MANUAL_TUNING,
    changes: overrides.changes ?? [{
      key,
      unit: definition.unit,
      oldValue,
      newValue,
    }],
  };
  for (const [name, value] of Object.entries(overrides)) {
    if (['profileVersionId', 'changedKey', 'oldValue', 'newValue', 'changes'].includes(name)) continue;
    delta[name] = value;
  }
  return delta;
}

function manualContext(parent, overrides = {}) {
  return {
    engineVersion: overrides.engineVersion ?? ENGINE,
    expectedEngineVersion: overrides.expectedEngineVersion ?? ENGINE,
    schemaVersion: 1,
    catalogVersion: 1,
    units: 'SI',
    parent,
    expectedBaseVersionId: parent.versionId,
    profileId: parent.profileId,
    expectedProfileId: parent.profileId,
    profileVersionId: overrides.profileVersionId ?? 'v2',
  };
}

/* -------------------------------------------------------------------------- */
/* Mock fleet registry and activation/barrier host ports                      */
/* -------------------------------------------------------------------------- */

function createMockFleet(vehicles, options = {}) {
  const states = new Map();
  for (const vehicle of vehicles) {
    states.set(vehicle.vehicleId, {
      tick: vehicle.tick ?? 0,
      controlMode: vehicle.controlMode ?? 'AUTO',
      appliedProfileVersion: vehicle.appliedProfileVersion ?? 'v1',
    });
  }
  const calls = [];
  let writeAttempt = 0;

  function stateFor(vehicleId) {
    if (options.unreadable && options.unreadable.has(vehicleId)) return null;
    if (options.stateThrows && options.stateThrows.has(vehicleId)) throw new Error('state boom');
    const state = states.get(vehicleId);
    return state ? { ...state } : undefined;
  }

  const registry = {
    list() {
      return [...states.keys()].sort().map((vehicleId) => ({ vehicleId }));
    },
    state(vehicleId) {
      return stateFor(vehicleId);
    },
    updateState(vehicleId, patch) {
      const attempt = writeAttempt;
      writeAttempt += 1;
      calls.push({ vehicleId, patch: { ...patch }, attempt });
      if (options.listThrows) throw new Error('list boom');
      if (options.writeFails && options.writeFails({ vehicleId, patch, attempt })) {
        throw new Error('write boom');
      }
      const state = states.get(vehicleId);
      if (!state) throw new Error('missing vehicle');
      if (options.rejectBackwardTick !== false && patch.tick < state.tick) {
        throw new Error('stale tick');
      }
      if (options.rollbackFails && options.rollbackFails({ vehicleId, patch, state })) {
        throw new Error('rollback boom');
      }
      for (const key of Object.keys(patch)) {
        if (key !== 'tick' && key !== 'controlMode' && key !== 'appliedProfileVersion') {
          throw new Error(`unknown patch field ${key}`);
        }
      }
      const next = { ...state, ...patch };
      states.set(vehicleId, next);
      return { ...next };
    },
  };
  if (options.listThrows) {
    registry.list = () => {
      throw new Error('list boom');
    };
  }
  return {
    registry,
    states,
    calls,
    state: (vehicleId) => states.get(vehicleId),
    getState: (vehicleId) => states.get(vehicleId),
  };
}

function defaultFleet() {
  return createMockFleet([
    { vehicleId: 'taxi-1', tick: 5, controlMode: 'AUTO', appliedProfileVersion: 'v1' },
    { vehicleId: 'taxi-2', tick: 4, controlMode: 'LEARNING', appliedProfileVersion: 'v1' },
    { vehicleId: 'civil-1', tick: 6, controlMode: 'MANUAL', appliedProfileVersion: 'v1' },
  ]);
}

function createHost(store, activation, config = {}) {
  const {
    profileId = PROFILE_ID,
    baseVersionId = 'v1',
    activeVersionId = baseVersionId,
    learningEpoch = 0,
    initialSegment = true,
    physicalState = { vehicles: { 'taxi-1': { x: 1, z: 2, speed: 3, heading: 0.5 } } },
    options = {},
  } = config;
  let currentSegment = initialSegment
    ? {
      segmentId: 'segment-0',
      profileId,
      learningEpoch,
      baseVersionId: activeVersionId,
      state: 'OPEN',
    }
    : null;
  let segmentSequence = 0;
  const segmentCalls = {
    current: 0,
    close: [],
    reopen: [],
    open: [],
  };
  const jobCalls = [];
  const segments = {
    current() {
      segmentCalls.current += 1;
      return currentSegment ? copy(currentSegment) : null;
    },
    close(context) {
      segmentCalls.close.push(copy(context));
      if (options.closeThrows) throw new Error('close boom');
      if (options.onClose) options.onClose();
      currentSegment = null;
      if (options.closeReceipt) return copy(options.closeReceipt);
      return { ok: true, segmentId: context.segmentId, reason: context.reason, tick: context.tick };
    },
    reopen(segment, context) {
      segmentCalls.reopen.push({ segment: copy(segment), context: copy(context) });
      if (options.reopenThrows) throw new Error('reopen boom');
      if (options.reopenMismatch) {
        return { ok: true, segmentId: 'wrong-segment', profileId: context.profileId, learningEpoch: context.learningEpoch };
      }
      currentSegment = copy(segment);
      return copy(segment);
    },
    open(context) {
      segmentCalls.open.push(copy(context));
      if (options.openFails) return false;
      if (options.openThrows) throw new Error('open boom');
      segmentSequence += 1;
      currentSegment = {
        segmentId: `segment-${segmentSequence}`,
        tick: context.tick,
        profileId: context.profileId,
        learningEpoch: context.learningEpoch,
        baseVersionId: context.baseVersionId,
        state: 'OPEN',
      };
      return copy(currentSegment);
    },
  };
  const physical = {
    snapshot() {
      if (options.snapshotThrows) throw new Error('snapshot boom');
      return copy(physicalState);
    },
  };
  const jobs = {
    cancelGeneration(context) {
      jobCalls.push(copy(context));
      if (options.cancelThrows) throw new Error('cancel boom');
      if (options.cancelRefused) return { ok: false, cancelled: 0 };
      return { ok: true, cancelled: options.cancelledCount ?? 2 };
    },
  };
  return {
    segments,
    physical,
    jobs,
    segmentCalls,
    jobCalls,
    physicalState,
    getCurrentSegment: () => currentSegment,
  };
}

function setupBarrierScenario(options = {}) {
  const store = newStore();
  const base = createBaseVersion(store);
  const headResult = store.derive(manualDelta(base, {
    profileVersionId: 'v2',
    interventionId: 'intervention-v2',
    newValue: 2,
  }));
  assert.equal(headResult.ok, true);
  const head = headResult.version;
  const fleet = defaultFleet();
  const activation = createActivationController({
    engineVersion: ENGINE,
    registry: fleet.registry,
    profileId: PROFILE_ID,
    initialTarget: { profileId: PROFILE_ID, versionId: 'v2' },
    initialTick: 6,
  });
  const host = createHost(store, activation, {
    profileId: PROFILE_ID,
    baseVersionId: 'v2',
    activeVersionId: 'v2',
    learningEpoch: 0,
    physicalState: options.physicalState ?? {
      vehicles: { 'taxi-1': { x: 1, z: 2, speed: 3, heading: 0.5 } },
    },
    options: options.hostOptions ?? {},
  });
  const spy = {
    calls: 0,
    reset() { this.calls += 1; return false; },
    spendXp() { this.calls += 1; return 0; },
    loseProgress() { this.calls += 1; return 0; },
  };
  const barrier = createProfileBarrier({
    store,
    activation,
    segments: host.segments,
    physical: host.physical,
    jobs: host.jobs,
    engineVersion: ENGINE,
    profileId: PROFILE_ID,
    baseVersionId: 'v2',
    activeVersionId: 'v2',
    learningEpoch: 0,
    progression: spy,
    ...(options.barrierOptions ?? {}),
  });
  return { store, base, head, fleet, activation, host, barrier, spy };
}

/* -------------------------------------------------------------------------- */
/* Checksum, immutability and store tests                                     */
/* -------------------------------------------------------------------------- */

test('base version has canonical defaults, provenance and verifiable fnv1a64 checksum', () => {
  const store = newStore();
  const result = store.createBase({ profileId: PROFILE_ID, versionId: 'v1', reason: 'BASE' });
  assert.equal(result.status, 'ACCEPTED');
  assert.equal(result.ok, true);
  assert.equal(result.created, true);
  assert.equal(result.deduplicated, false);
  const version = result.version;
  assertFrozenDeep(version);
  assert.match(version.checksum, /^[0-9a-f]{16}$/);
  assert.equal(version.profileId, PROFILE_ID);
  assert.equal(version.versionId, 'v1');
  assert.equal(version.parentVersionId, null);
  assert.equal(version.depth, 0);
  assert.equal(version.schemaVersion, 1);
  assert.equal(version.catalogVersion, 1);
  assert.equal(version.engineVersion, ENGINE);
  assert.equal(version.units, 'SI');
  assert.deepEqual(Object.keys(version.parameters), [...V1_PARAMETER_KEYS]);
  for (const key of V1_PARAMETER_KEYS) {
    assert.equal(version.parameters[key], getParameter(key).default);
    assert.equal(version.evidenceByParameter[key].origin, PROFILE_VALUE_ORIGINS.BASE);
    assert.equal(version.evidenceByParameter[key].evidence, null);
  }
  assert.equal(version.sourceCategory, PROFILE_SOURCE_CATEGORIES.BASE);
  assert.equal(version.delta, null);
  assert.equal(version.provenance.origin, PROFILE_VALUE_ORIGINS.BASE);
  assert.equal(version.provenance.operation, 'BASE');
  const checksum = verifyProfileVersionChecksum(version);
  assert.equal(checksum.ok, true);
  assert.equal(checksum.valid, true);
  assert.equal(checksum.actual, version.checksum);
  assert.equal(checksum.expected, version.checksum);
  assert.equal(version.checksum, computeProfileVersionChecksum(version));
  assert.equal(PROFILES_VERSION, '296-profiles-v1');
  assert.equal(PROFILE_LIMITS.maxVersionsTotal, 256);
  assert.equal(PROFILE_LIMITS.maxVersionsPerProfile, 128);
  assert.equal(PROFILE_LIMITS.maxInterventions, 512);
  assert.equal(PROFILE_LIMITS.maxHistory, 128);
});

test('checksum is canonical across key order and changes with value, engine, parent or provenance', () => {
  const base = {
    profileId: PROFILE_ID,
    versionId: 'v1',
    parentVersionId: null,
    depth: 0,
    schemaVersion: 1,
    catalogVersion: 1,
    engineVersion: ENGINE,
    units: 'SI',
    parameters: { speed_delta_urban: 0, following_min_gap: 3 },
    provenance: { origin: 'BASE', reason: 'BASE' },
  };
  const reordered = {
    provenance: { reason: 'BASE', origin: 'BASE' },
    parameters: { following_min_gap: 3, speed_delta_urban: 0 },
    units: 'SI',
    engineVersion: ENGINE,
    catalogVersion: 1,
    schemaVersion: 1,
    depth: 0,
    parentVersionId: null,
    versionId: 'v1',
    profileId: PROFILE_ID,
  };
  assert.equal(computeProfileVersionChecksum(base), computeProfileVersionChecksum(reordered));
  const variants = [
    { ...base, parameters: { ...base.parameters, speed_delta_urban: 1 } },
    { ...base, engineVersion: 'engine-2' },
    { ...base, parentVersionId: 'v0' },
    { ...base, provenance: { origin: 'BASE', reason: 'OTHER' } },
  ];
  for (const variant of variants) {
    assert.notEqual(computeProfileVersionChecksum(variant), computeProfileVersionChecksum(base));
  }
  const sealed = sealProfileVersionRecord(base);
  assert.equal(sealed.checksum, computeProfileVersionChecksum(base));
  assertFrozenDeep(sealed);
  const tampered = { ...sealed, parameters: { ...sealed.parameters, speed_delta_urban: 5 } };
  const mismatch = verifyProfileVersionChecksum(tampered);
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.valid, false);
  assert.equal(mismatch.reason, PROFILE_REASONS.CHECKSUM_MISMATCH);
  const missing = canonicalClone(sealed);
  delete missing.checksum;
  assert.equal(verifyProfileVersionChecksum(missing).reason, PROFILE_REASONS.CHECKSUM_MISSING);
  assert.equal(verifyProfileVersionChecksum({ ...sealed, checksum: 'NOTHEX' }).reason, PROFILE_REASONS.CHECKSUM_INVALID);
  assert.equal(verifyProfileVersionChecksum(null).reason, PROFILE_REASONS.NON_PLAIN_OBJECT);
});

test('profile reads return fresh deeply frozen copies and child versions never mutate parents', () => {
  const store = newStore();
  const baseResult = store.createBase({ profileId: PROFILE_ID, versionId: 'v1', reason: 'BASE' });
  const base = baseResult.version;
  const first = store.getVersion('v1');
  const second = store.getVersion('v1');
  assertFrozenDeep(first);
  assertFrozenDeep(second);
  assert.notEqual(first, second);
  assert.notEqual(first.parameters, second.parameters);
  assert.notEqual(first.evidenceByParameter, second.evidenceByParameter);
  assert.throws(() => { first.parameters.speed_delta_urban = 99; }, TypeError);
  assert.throws(() => { first.provenance.reason = 'HACKED'; }, TypeError);
  const list = store.listVersions(PROFILE_ID);
  assert.equal(list.length, 1);
  assert.notEqual(list[0], first);
  assertFrozenDeep(list);

  const delta = manualDelta(base, {
    profileVersionId: 'v2',
    segmentId: 'seg-1',
    interventionId: 'int-1',
    newValue: 2,
  });
  const derived = store.derive(delta);
  assert.equal(derived.ok, true);
  const parentAfter = store.getVersion('v1');
  assert.deepEqual(parentAfter.parameters, base.parameters);
  assert.equal(parentAfter.checksum, base.checksum);
  assert.equal(derived.version.parentVersionId, 'v1');
  assert.equal(derived.version.depth, 1);
  assert.equal(derived.version.parameters.speed_delta_urban, 2);
  assert.equal(derived.version.parameters.following_min_gap, base.parameters.following_min_gap);
  const unchangedOther = derived.version.evidenceByParameter.desired_acceleration;
  assert.equal(unchangedOther.origin, PROFILE_VALUE_ORIGINS.BASE);
  assert.equal(derived.version.evidenceByParameter.speed_delta_urban.origin, PROFILE_VALUE_ORIGINS.MANUAL_TUNING);
  assert.deepEqual(derived.version.sourceSegmentIds, ['seg-1']);
  assert.deepEqual(derived.version.sourceInterventionIds, ['int-1']);
  assert.equal(derived.version.provenance.parentVersionId, 'v1');
  assert.equal(derived.version.delta.baseVersionId, 'v1');
  assert.equal(derived.version.delta.changes.length, 1);
  assert.equal(verifyProfileVersionChecksum(derived.version).ok, true);
  assertFrozenDeep(derived.version);
  assert.equal(store.getInterventionVersion(PROFILE_ID, 'seg-1').versionId, 'v2');
  assert.equal(store.getInterventionVersion(PROFILE_ID, 'int-1').versionId, 'v2');
  assert.equal(store.getInterventionVersion(OTHER_PROFILE, 'seg-1'), null);

  const childDerived = store.derive(manualDelta(derived.version, {
    profileVersionId: 'v3',
    segmentId: 'seg-2',
    interventionId: 'int-2',
    changedKey: 'following_min_gap',
    newValue: 4,
  }));
  assert.equal(childDerived.ok, true);
  assert.deepEqual(childDerived.version.sourceSegmentIds, ['seg-1', 'seg-2']);
  assert.deepEqual(childDerived.version.sourceInterventionIds, ['int-1', 'int-2']);
  assert.equal(childDerived.version.depth, 2);
  assert.equal(store.getHistory(PROFILE_ID).map((v) => v.versionId).join(','), 'v1,v2,v3');
  assert.equal(store.getHistory(PROFILE_ID, 'v2').map((v) => v.versionId).join(','), 'v1,v2');
  const report = store.getHistoryReport(PROFILE_ID);
  assert.equal(report.ok, true);
  assert.equal(report.complete, true);
  assert.equal(report.baseVersionId, 'v1');
  assert.equal(report.headVersionId, 'v3');
  assert.deepEqual(report.gaps, []);
  assert.equal(store.getHistoryReport(PROFILE_ID, 'missing').code, PROFILE_REASONS.VERSION_NOT_FOUND);
});

test('base creation validates catalog, compatibility, identity and caps without partial writes', () => {
  const store = newStore();
  const cases = [
    [{ profileId: PROFILE_ID, parameters: { nope: 1 } }, PROFILE_REASONS.KEY_UNKNOWN],
    [{ profileId: PROFILE_ID, parameters: { speed_delta_arterial: 1 } }, PROFILE_REASONS.KEY_EXTENSION_STAGE],
    [{ profileId: PROFILE_ID, parameters: { speed_delta_urban: Number.NaN } }, PROFILE_REASONS.VALUE_NOT_FINITE],
    [{ profileId: PROFILE_ID, parameters: { speed_delta_urban: 999 } }, PROFILE_REASONS.VALUE_OUT_OF_RANGE],
    [{ profileId: PROFILE_ID, parameters: [{ key: 'speed_delta_urban', unit: 'furlong', value: 1 }] }, PROFILE_REASONS.UNIT_MISMATCH],
    [{ profileId: PROFILE_ID, schemaVersion: 2 }, PROFILE_REASONS.SCHEMA_VERSION_UNSUPPORTED],
    [{ profileId: PROFILE_ID, catalogVersion: 2 }, PROFILE_REASONS.CATALOG_VERSION_UNSUPPORTED],
    [{ profileId: PROFILE_ID, units: 'IMPERIAL' }, PROFILE_REASONS.UNITS_UNSUPPORTED],
    [{ profileId: PROFILE_ID, engineVersion: 'other' }, PROFILE_REASONS.ENGINE_MISMATCH],
    [{ profileId: '', versionId: 'v1' }, PROFILE_REASONS.INVALID_PROFILE_ID],
    [{ profileId: PROFILE_ID, parameters: {} }, PROFILE_REASONS.PARAMETERS_EMPTY],
    [{ profileId: PROFILE_ID, origin: PROFILE_VALUE_ORIGINS.LEARNED }, PROFILE_REASONS.PROVENANCE_INVALID],
  ];
  for (const [input, expectedCode] of cases) {
    const result = store.createBase(input);
    assert.equal(result.ok, false, `expected reject for ${JSON.stringify(input)}`);
    assert.equal(result.status, 'REJECTED');
    assert.equal(result.code, expectedCode);
  }
  assert.equal(store.stats().versions, 0);
  const subset = store.createBase({
    profileId: PROFILE_ID,
    versionId: 'v1',
    parameters: { speed_delta_urban: 1 },
    reason: 'SUBSET',
  });
  assert.equal(subset.ok, true);
  assert.deepEqual(Object.keys(subset.version.parameters), ['speed_delta_urban']);
  assert.equal(store.createBase({ profileId: PROFILE_ID, versionId: 'v2' }).code, PROFILE_REASONS.PROFILE_EXISTS);
  assert.equal(store.createBase({ profileId: OTHER_PROFILE, versionId: 'v1' }).code, PROFILE_REASONS.DUPLICATE_VERSION_ID);
  assert.equal(store.stats().versions, 1);
});

test('store derive enforces atomic validator gate, compatibility, justification and evidence rules', () => {
  const store = newStore();
  const base = createBaseVersion(store);
  const valid = manualDelta(base, { profileVersionId: 'v2' });
  const cases = [
    [{ ...valid, changes: [] }, PROFILE_REASONS.INVALID_DELTA],
    [{ ...valid, changes: [{ key: 'speed_delta_urban', unit: 'm/s', oldValue: 0, newValue: 1 }, { key: 'nope', unit: 'm/s', oldValue: 0, newValue: 1 }] }, PROFILE_REASONS.INVALID_DELTA],
    [{ ...valid, changes: [{ key: 'speed_delta_urban', unit: 'm/s', oldValue: 0, newValue: 999 }] }, PROFILE_REASONS.INVALID_DELTA],
    [{ ...valid, changes: [{ key: 'speed_delta_urban', unit: 'bad', oldValue: 0, newValue: 1 }] }, PROFILE_REASONS.INVALID_DELTA],
    [{ ...valid, changes: [{ key: 'speed_delta_arterial', unit: 'm/s', oldValue: 0, newValue: 1 }] }, PROFILE_REASONS.INVALID_DELTA],
    [{ ...valid, changes: [{ key: 'speed_delta_urban', unit: 'm/s', oldValue: 1, newValue: 1 }] }, PROFILE_REASONS.INVALID_DELTA],
    [{ ...valid, changes: [{ key: 'speed_delta_urban', unit: 'm/s', oldValue: 0, newValue: 1 }, { key: 'speed_delta_urban', unit: 'm/s', oldValue: 0, newValue: 2 }] }, PROFILE_REASONS.INVALID_DELTA],
    [{ ...valid, validator: undefined }, PROFILE_REASONS.INVALID_DELTA],
    [{ ...valid, reason: '' }, PROFILE_REASONS.INVALID_DELTA],
    [{ ...valid, segmentId: null, interventionId: null }, PROFILE_REASONS.INVALID_DELTA],
    [{ ...valid, origin: PROFILE_VALUE_ORIGINS.BASE }, PROFILE_REASONS.INVALID_DELTA],
    [{ ...valid, profileVersionId: 'v1' }, PROFILE_REASONS.SELF_PARENT],
    [{ ...valid, baseVersionId: 'nope' }, PROFILE_REASONS.PARENT_MISSING],
    [{ ...valid, baseVersionId: 'missing' }, PROFILE_REASONS.PARENT_MISSING],
    [{ ...valid, profileId: OTHER_PROFILE }, PROFILE_REASONS.FOREIGN_PROFILE_PARENT],
    [{ ...valid, engineVersion: 'other' }, PROFILE_REASONS.ENGINE_MISMATCH],
    [{ ...valid, schemaVersion: 2 }, PROFILE_REASONS.INVALID_DELTA],
    [{ ...valid, catalogVersion: 2 }, PROFILE_REASONS.INVALID_DELTA],
    [{ ...valid, units: 'IMPERIAL' }, PROFILE_REASONS.INVALID_DELTA],
    [{ ...valid, changes: [{ key: 'speed_delta_urban', unit: 'm/s', oldValue: 1, newValue: 2 }] }, PROFILE_REASONS.INVALID_DELTA],
    [{ ...valid, changes: [{ key: 'speed_delta_urban', unit: 'm/s', oldValue: 0, newValue: 1 }], origin: PROFILE_VALUE_ORIGINS.LEARNED }, PROFILE_REASONS.INVALID_DELTA],
    [{ ...valid, origin: PROFILE_VALUE_ORIGINS.MANUAL_TUNING, changes: [{ key: 'speed_delta_urban', unit: 'm/s', oldValue: 0, newValue: 1, evidence: { x: 1 } }] }, PROFILE_REASONS.INVALID_DELTA],
  ];
  for (const [delta, expectedCode] of cases) {
    const result = store.derive(delta);
    assert.equal(result.ok, false, `expected reject: ${JSON.stringify(delta)}`);
    assert.equal(result.status, 'REJECTED');
    assert.equal(result.code, expectedCode);
    assert.equal(result.version, undefined);
  }
  assert.equal(store.stats().versions, 1);
  assert.equal(store.stats().interventions, 0);
  assert.equal(store.getVersion('v1').checksum, base.checksum);

  const noChange = store.derive({
    ...valid,
    changes: [{ key: 'speed_delta_urban', unit: 'm/s', oldValue: 0, newValue: 0 }],
  });
  assert.equal(noChange.code, PROFILE_REASONS.INVALID_DELTA);

  const learnedMissingEvidence = store.derive({
    ...valid,
    origin: PROFILE_VALUE_ORIGINS.LEARNED,
    changes: [{ key: 'speed_delta_urban', unit: 'm/s', oldValue: 0, newValue: 1, origin: PROFILE_VALUE_ORIGINS.LEARNED }],
  });
  assert.equal(learnedMissingEvidence.code, PROFILE_REASONS.INVALID_DELTA);
  assert.equal(learnedMissingEvidence.nestedReasons.includes(PROFILE_REASONS.LEARNED_EVIDENCE_REQUIRED), true);

  const atomic = store.derive({
    ...valid,
    changes: [
      { key: 'speed_delta_urban', unit: 'm/s', oldValue: 0, newValue: 1 },
      { key: 'following_min_gap', unit: 'm', oldValue: 3, newValue: 999 },
    ],
  });
  assert.equal(atomic.ok, false);
  assert.equal(atomic.code, PROFILE_REASONS.INVALID_DELTA);
  assert.equal(store.getVersion('v2'), null);
  assert.equal(store.stats().versions, 1);
});

test('delta key absent from parent is rejected as DELTA_KEY_NOT_IN_BASE and unchanged values copy parent', () => {
  const store = newStore();
  const base = createBaseVersion(store, {
    parameters: { speed_delta_urban: 1, following_min_gap: 3 },
  });
  const result = store.derive(manualDelta(base, {
    profileVersionId: 'v2',
    changes: [{ key: 'curve_lateral_accel', unit: 'm/s²', oldValue: 2.5, newValue: 3 }],
  }));
  assert.equal(result.ok, false);
  assert.equal(result.code, PROFILE_REASONS.DELTA_KEY_NOT_IN_BASE);
  assert.equal(store.stats().versions, 1);
  assert.equal(base.parameters.speed_delta_urban, 1);
  const good = store.derive(manualDelta(base, {
    profileVersionId: 'v2',
    changes: [{ key: 'following_min_gap', unit: 'm', oldValue: 3, newValue: 4 }],
  }));
  assert.equal(good.ok, true);
  assert.equal(good.version.parameters.speed_delta_urban, 1);
  assert.equal(good.version.parameters.following_min_gap, 4);
});

test('store validator port is required, isolated and rejections keep nested reasons without writes', () => {
  assert.throws(
    () => createProfileStore({ engineVersion: ENGINE }),
    (error) => error instanceof ProfileValidationError && error.reason === PROFILE_REASONS.INVALID_OPTIONS,
  );
  const store = newStore();
  const base = createBaseVersion(store);
  const delta = manualDelta(base, { profileVersionId: 'v2' });
  const fakeStore = createProfileStore({
    engineVersion: ENGINE,
    validateDelta: (received, context) => {
      assert.equal(Object.isFrozen(received), true);
      assert.equal(Object.isFrozen(context), true);
      assert.equal(context.parent.versionId, 'v1');
      assert.equal(context.expectedBaseVersionId, 'v1');
      return {
        ok: false,
        status: 'REJECTED',
        reasons: [PROFILE_REASONS.VALUE_OUT_OF_RANGE, PROFILE_REASONS.UNIT_MISMATCH],
        errors: [{ reason: PROFILE_REASONS.VALUE_OUT_OF_RANGE }],
      };
    },
  });
  fakeStore.createBase({ profileId: PROFILE_ID, versionId: 'v1' });
  const rejected = fakeStore.derive(delta);
  assert.equal(rejected.ok, false);
  assert.equal(rejected.code, PROFILE_REASONS.INVALID_DELTA);
  assert.deepEqual(rejected.nestedReasons, [
    PROFILE_REASONS.VALUE_OUT_OF_RANGE,
    PROFILE_REASONS.UNIT_MISMATCH,
  ]);
  assert.equal(fakeStore.stats().versions, 1);

  const throwingStore = createProfileStore({
    engineVersion: ENGINE,
    validateDelta: () => { throw new Error('validator exploded'); },
  });
  throwingStore.createBase({ profileId: PROFILE_ID, versionId: 'v1' });
  const thrown = throwingStore.derive(delta);
  assert.equal(thrown.code, PROFILE_REASONS.INVALID_DELTA);
  assert.deepEqual(thrown.nestedReasons, [PROFILE_REASONS.DELTA_VALIDATOR_ERROR]);
  assert.equal(throwingStore.stats().versions, 1);

  const acceptingNoop = createProfileStore({
    engineVersion: ENGINE,
    validateDelta: () => ({ ok: true }),
  });
  acceptingNoop.createBase({ profileId: PROFILE_ID, versionId: 'v1' });
  const accepted = acceptingNoop.derive(delta);
  assert.equal(accepted.ok, true);
  assert.equal(accepted.versionId, 'v2');
});

test('store idempotency is scoped by profile and segment, ignores retry timestamp/id and rejects conflicts', () => {
  const store = newStore();
  const base = createBaseVersion(store);
  const delta = manualDelta(base, {
    profileVersionId: 'v2',
    segmentId: 'segment-1',
    interventionId: 'intervention-1',
    newValue: 2,
  });
  const first = store.derive(delta);
  assert.equal(first.ok, true);
  assert.equal(first.created, true);
  assert.equal(first.deduplicated, false);
  const retry = store.derive({
    ...delta,
    profileVersionId: 'different-requested-id',
    createdAt: 12345,
    createdTick: 77,
    reason: 'RETRY-REASON',
  });
  assert.equal(retry.ok, true);
  assert.equal(retry.created, false);
  assert.equal(retry.deduplicated, true);
  assert.equal(retry.duplicate, true);
  assert.equal(retry.versionId, 'v2');
  assert.equal(store.stats().versions, 2);
  assert.equal(store.stats().deduplicated, 1);
  const conflict = store.derive({
    ...delta,
    profileVersionId: 'v3',
    changes: [{ key: 'speed_delta_urban', unit: 'm/s', oldValue: 0, newValue: 3 }],
  });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.code, PROFILE_REASONS.INTERVENTION_CONFLICT);
  assert.equal(store.stats().versions, 2);
  const otherProfileBase = store.createBase({ profileId: OTHER_PROFILE, versionId: 'p2-v1' });
  assert.equal(otherProfileBase.ok, true);
  const other = store.derive(manualDelta(otherProfileBase.version, {
    profileVersionId: 'p2-v2',
    segmentId: 'segment-1',
    interventionId: 'intervention-1',
  }));
  assert.equal(other.ok, true);
  assert.equal(other.versionId, 'p2-v2');
  assert.equal(store.stats().versions, 4);
  assert.equal(store.stats().interventions, 2);
});

test('store caps refuse limits atomically without eviction and never add partial versions', () => {
  const store = newStore({
    limits: { maxVersionsTotal: 3, maxVersionsPerProfile: 2, maxInterventions: 1, maxSourceIds: 1 },
  });
  const base = createBaseVersion(store);
  const one = store.derive(manualDelta(base, {
    profileVersionId: 'v2',
    segmentId: 'segment-1',
    interventionId: 'intervention-1',
    newValue: 2,
  }));
  assert.equal(one.ok, true);
  const historyLimit = store.derive(manualDelta(one.version, {
    profileVersionId: 'v3',
    segmentId: 'segment-2',
    interventionId: 'intervention-2',
    newValue: 3,
  }));
  assert.equal(historyLimit.ok, false);
  assert.equal(historyLimit.code, PROFILE_REASONS.HISTORY_LIMIT);
  assert.equal(store.stats().versions, 2);

  const store2 = newStore({ limits: { maxInterventions: 1 } });
  const base2 = createBaseVersion(store2);
  const d1 = store2.derive(manualDelta(base2, {
    profileVersionId: 'v2',
    interventionId: 'i1',
    newValue: 2,
  }));
  assert.equal(d1.ok, true);
  const over = store2.derive(manualDelta(base2, {
    profileVersionId: 'v3',
    interventionId: 'i2',
    newValue: 3,
  }));
  assert.equal(over.ok, false);
  assert.equal(over.code, PROFILE_REASONS.INTERVENTION_LIMIT);
  assert.equal(store2.stats().versions, 2);

  const store3 = newStore({ limits: { maxVersionsTotal: 1 } });
  const base3 = createBaseVersion(store3);
  assert.equal(store3.derive(manualDelta(base3, { profileVersionId: 'v2' })).code, PROFILE_REASONS.VERSION_LIMIT);
  assert.equal(store3.createBase({ profileId: OTHER_PROFILE, versionId: 'x' }).code, PROFILE_REASONS.VERSION_LIMIT);

  const limited = newStore({ limits: { maxSourceIds: 1, maxVersionsPerProfile: 10 } });
  const limitedBase = createBaseVersion(limited);
  const firstLimited = limited.derive(manualDelta(limitedBase, {
    profileVersionId: 'v2', segmentId: 's1', interventionId: 'i1', newValue: 2,
  }));
  assert.equal(firstLimited.ok, true);
  const secondLimited = limited.derive(manualDelta(firstLimited.version, {
    profileVersionId: 'v3',
    changes: [{ key: 'speed_delta_urban', unit: 'm/s', oldValue: 2, newValue: 4 }],
    segmentId: 's2',
    interventionId: 'i2',
  }));
  assert.equal(secondLimited.ok, false);
  assert.equal(secondLimited.code, PROFILE_REASONS.PROVENANCE_LIMIT);
  assert.equal(limited.stats().versions, 2);
});

test('store clear and dispose are bounded and idempotent', () => {
  const store = newStore();
  const base = createBaseVersion(store);
  store.derive(manualDelta(base, { profileVersionId: 'v2', segmentId: 's1', interventionId: 'i1' }));
  const stats = store.stats();
  assert.equal(stats.versions, 2);
  assert.equal(stats.interventions, 1);
  assert.equal(stats.disposed, false);
  const cleared = store.clear();
  assert.equal(cleared.ok, true);
  assert.equal(cleared.removedVersions, 2);
  assert.equal(store.stats().versions, 0);
  assert.equal(store.stats().interventions, 0);
  assert.equal(store.stats().cleared, 1);
  assert.equal(store.getVersion('v1'), null);
  assert.deepEqual(store.listVersions(), []);
  assert.equal(store.getHistory(PROFILE_ID).length, 0);
  const disposed = store.dispose();
  assert.equal(disposed.disposed, true);
  assert.equal(store.stats().disposed, true);
  assert.equal(store.createBase({ profileId: PROFILE_ID, versionId: 'x' }).code, PROFILE_REASONS.DISPOSED);
  assert.equal(store.derive(manualDelta(base, { profileVersionId: 'v9' })).code, PROFILE_REASONS.DISPOSED);
  assert.equal(store.getVersion('v1'), null);
  assert.equal(store.dispose().disposed, true);
});

/* -------------------------------------------------------------------------- */
/* Blend formula, learning composition and delta validation                   */
/* -------------------------------------------------------------------------- */

test('blend limits, recency decay, exposure-weighted recency and learning weight are deterministic', () => {
  assert.equal(computeRecencyDecay(0), 1);
  assertClose(computeRecencyDecay(86400), 0.5, 1e-12);
  assert.equal(computeRecencyDecay(1e9), PROFILE_BLEND_LIMITS.recencyFloor);
  assert.throws(() => computeRecencyDecay(-1), (error) => error.reason === PROFILE_REASONS.INVALID_AGE);
  assertClose(computeRecencyDecay(120), 0.5 ** (120 / 86400), 1e-12);
  assert.equal(PROFILE_BLEND_LIMITS.maxUpdateWeight, 0.6);
  assert.equal(PROFILE_BLEND_LIMITS.novelEvidenceWeightCap, 0.15);
  assert.equal(PROFILE_BLEND_LIMITS.saturationEpisodes, 4);
  assert.equal(PROFILE_BLEND_LIMITS.recencyHalfLifeSeconds, 86400);
  assert.equal(PROFILE_BLEND_LIMITS.recencyFloor, 0.05);
  assert.equal(PROFILE_BLEND_LIMITS.moderateContradictionFactor, 0.5);

  const recency = computeExposureRecency([
    { opportunityId: 'o1', occurrence: 0, observedTicks: 120, ageSeconds: 0 },
    { opportunityId: 'o2', occurrence: 0, observedTicks: 120, ageSeconds: 86400 },
  ]);
  assertClose(recency.recency, 0.75, 1e-12);
  assert.equal(recency.distinctEpisodeCount, 2);
  assert.equal(recency.minAgeSeconds, 0);
  assert.equal(recency.maxAgeSeconds, 86400);
  const tickRecency = computeExposureRecency(
    [{ opportunityId: 'o1', occurrence: 0, observedTicks: 60, ageTicks: 120 }],
    { nowTick: 999 },
  );
  assertClose(tickRecency.recency, computeRecencyDecay(1), 1e-12);
  const nowRecency = computeExposureRecency(
    [{ opportunityId: 'o1', occurrence: 0, observedTicks: 60, lastObservedTick: 100 }],
    { nowTick: 220 },
  );
  assertClose(nowRecency.recency, computeRecencyDecay(1), 1e-12);
  assert.throws(() => computeExposureRecency([]), (error) => error.reason === PROFILE_REASONS.INVALID_EPISODE);
  assert.throws(
    () => computeExposureRecency([{ opportunityId: 'o1', occurrence: 0, observedTicks: 0, ageSeconds: 0 }]),
    (error) => error.reason === PROFILE_REASONS.INVALID_EPISODE,
  );

  const mid = computeLearningWeight({
    quality: 1,
    effectiveEpisodeCount: 3,
    recency: 1,
    contradictionSeverity: 'NONE',
  });
  assertClose(mid.learningWeight, 3 / 7, 1e-12);
  assert.equal(mid.maxWeightApplied, false);
  assert.equal(mid.novelCapApplied, false);
  const saturated = computeLearningWeight({
    quality: 1,
    effectiveEpisodeCount: 12,
    recency: 1,
    contradictionSeverity: 'NONE',
  });
  assertClose(saturated.learningWeight, 0.6, 1e-12);
  assert.equal(saturated.maxWeightApplied, true);
  const novel = computeLearningWeight({
    quality: 1,
    effectiveEpisodeCount: 1,
    recency: 1,
    contradictionSeverity: 'NONE',
  });
  assertClose(novel.learningWeight, 0.15, 1e-12);
  assert.equal(novel.novelCapApplied, true);
  const moderate = computeLearningWeight({
    quality: 0.8,
    effectiveEpisodeCount: 12,
    recency: 1,
    contradictionSeverity: 'MODERATE',
  });
  assertClose(moderate.learningWeight, 0.3, 1e-12);
  const severe = computeLearningWeight({
    quality: 1,
    effectiveEpisodeCount: 12,
    recency: 1,
    contradictionSeverity: 'SEVERE',
  });
  assert.equal(severe.learningWeight, 0);
});

test('blend profile update resolves APPLIED, APPLIED_WITH_INTERVAL and HELD states with full provenance', () => {
  const baseInput = {
    key: 'speed_delta_urban',
    oldValue: 0,
    estimate: 4,
    quality: 1,
    effectiveEpisodeCount: 3,
    distinctEpisodeCount: 3,
    recency: 1,
    confidenceState: 'OBSERVED',
    contradictionSeverity: 'NONE',
    episodes: [
      { opportunityId: 'o2', occurrence: 0, observedTicks: 60, ageSeconds: 0 },
      { opportunityId: 'o1', occurrence: 0, observedTicks: 60, ageSeconds: 0 },
    ],
  };
  const applied = blendProfileUpdate(baseInput);
  assertFrozenDeep(applied);
  assert.equal(applied.key, 'speed_delta_urban');
  assert.equal(applied.unit, 'm/s');
  assert.equal(applied.resolution, PROFILE_BLEND_STATES.APPLIED);
  assert.equal(applied.changed, true);
  assert.equal(applied.clampedToBounds, false);
  assertClose(applied.learningWeight, 3 / 7, 1e-12);
  assert.equal(applied.newValue, 1.7143);
  assert.equal(applied.newValue, Math.round(4 * (3 / 7) * 10000) / 10000);
  assert.deepEqual(applied.episodeIds, ['o1#0', 'o2#0']);
  assert.equal(applied.minAgeSeconds, 0);
  assert.equal(applied.maxAgeSeconds, 0);
  assert.equal(applied.behaviour, 'NOT_EVALUATED');
  for (const field of [
    'sequence', 'oldValue', 'estimate', 'newValue', 'learningWeight', 'quality', 'saturation',
    'effectiveEpisodeCount', 'distinctEpisodeCount', 'recency', 'evidenceState', 'confidenceState',
    'contradictionSeverity', 'contradictionInterval', 'resolution', 'changed', 'clampedToBounds',
    'episodeIds', 'minAgeSeconds', 'maxAgeSeconds',
  ]) {
    assert.equal(Object.prototype.hasOwnProperty.call(applied, field), true, `missing ${field}`);
  }
  assert.equal(applied.history.length, 1);
  assert.equal(applied.history[0].key, 'speed_delta_urban');
  assert.equal(applied.history[0].newValue, applied.newValue);
  assert.deepEqual(applied.history[0].episodeIds, ['o1#0', 'o2#0']);

  const next = blendProfileUpdate({
    ...baseInput,
    oldValue: applied.newValue,
    previousUpdates: applied.history,
    estimate: 0,
    effectiveEpisodeCount: 12,
    quality: 1,
    confidenceState: 'ZERO',
  });
  assert.equal(next.resolution, PROFILE_BLEND_STATES.APPLIED);
  assert.equal(next.sequence, 2);
  assert.equal(next.history.length, 2);
  assertClose(next.learningWeight, 0.6, 1e-12);
  assertClose(next.newValue, Math.round(0.4 * applied.newValue * 10000) / 10000, 1e-9);
  assert.equal(next.changed, true);

  const moderate = blendProfileUpdate({
    ...baseInput,
    contradictionSeverity: 'MODERATE',
    interval: [1, 3],
  });
  assert.equal(moderate.resolution, PROFILE_BLEND_STATES.APPLIED_WITH_INTERVAL);
  assert.deepEqual(moderate.contradictionInterval, [1, 3]);
  assertClose(moderate.learningWeight, 3 / 7 * 0.5, 1e-12);

  const severe = blendProfileUpdate({
    ...baseInput,
    contradictionSeverity: 'SEVERE',
    interval: [0, 5],
  });
  assert.equal(severe.resolution, PROFILE_BLEND_STATES.HELD_CONTRADICTION);
  assert.equal(severe.learningWeight, 0);
  assert.equal(severe.quality, 0);
  assert.equal(severe.changed, false);
  assert.equal(severe.newValue, 0);
  assert.deepEqual(severe.contradictionInterval, [0, 5]);

  const intervalOnly = blendProfileUpdate({
    ...baseInput,
    estimate: null,
    interval: [1, 2],
  });
  assert.equal(intervalOnly.resolution, PROFILE_BLEND_STATES.HELD_INTERVAL_ONLY);
  assert.equal(intervalOnly.learningWeight, 0);
  assert.equal(intervalOnly.changed, false);
  assert.deepEqual(intervalOnly.contradictionInterval, [1, 2]);

  const weak = blendProfileUpdate({
    ...baseInput,
    quality: 0,
    confidenceState: 'WEAK',
  });
  assert.equal(weak.resolution, PROFILE_BLEND_STATES.HELD_WEAK);
  assert.equal(weak.learningWeight, 0);
  assert.equal(weak.changed, false);

  const unobserved = blendProfileUpdate({
    key: 'speed_delta_urban',
    oldValue: 0,
    evidence: null,
    confidenceState: 'UNOBSERVED',
  });
  assert.equal(unobserved.resolution, PROFILE_BLEND_STATES.HELD_UNOBSERVED);
  assert.equal(unobserved.estimate, null);
  assert.equal(unobserved.changed, false);
  assert.equal(unobserved.newValue, 0);

  const clamped = blendProfileUpdate({
    ...baseInput,
    key: 'speed_delta_residential',
    oldValue: 0,
    estimate: 999,
    effectiveEpisodeCount: 12,
    quality: 1,
    recency: 1,
  });
  assert.equal(clamped.newValue, getParameter('speed_delta_residential').max);
  assert.equal(clamped.clampedToBounds, true);
  assert.equal(clamped.changed, true);

  const risky = blendProfileUpdate({
    ...baseInput,
    key: 'speed_delta_residential',
    oldValue: 0,
    estimate: 8,
    effectiveEpisodeCount: 12,
    quality: 1,
    recency: 1,
  });
  assert.equal(risky.newValue, 4.8);
  assert.equal(risky.changed, true);
});

test('blend rejects invalid keys, units, values and malformed episodes with closed reasons', () => {
  const base = {
    key: 'speed_delta_urban',
    oldValue: 0,
    estimate: 1,
    quality: 1,
    effectiveEpisodeCount: 3,
    distinctEpisodeCount: 3,
    recency: 1,
  };
  assert.throws(
    () => blendProfileUpdate({ ...base, key: 'nope' }),
    (error) => error instanceof ProfileValidationError && error.reason === PROFILE_REASONS.KEY_UNKNOWN,
  );
  assert.throws(
    () => blendProfileUpdate({ ...base, key: 'speed_delta_arterial' }),
    (error) => error.reason === PROFILE_REASONS.KEY_EXTENSION_STAGE,
  );
  assert.throws(
    () => blendProfileUpdate({ ...base, unit: 'bad' }),
    (error) => error.reason === PROFILE_REASONS.UNIT_MISMATCH,
  );
  assert.throws(
    () => blendProfileUpdate({ ...base, oldValue: Number.NaN }),
    (error) => error.reason === PROFILE_REASONS.INVALID_OLD_VALUE,
  );
  assert.throws(
    () => blendProfileUpdate({ ...base, quality: 2 }),
    (error) => error.reason === PROFILE_REASONS.INVALID_QUALITY,
  );
  assert.throws(
    () => blendProfileUpdate({ ...base, recency: undefined }),
    (error) => error.reason === PROFILE_REASONS.RECENCY_REQUIRED,
  );
  assert.throws(
    () => blendProfileUpdate({ ...base, contradictionSeverity: 'BAD' }),
    (error) => error.reason === PROFILE_REASONS.INVALID_CONTRADICTION,
  );
});

test('composeLearningDelta creates a justified learned delta only when evidence changes values', () => {
  const store = newStore();
  const base = createBaseVersion(store);
  const baseVersion = base;
  const noEvidence = composeLearningDelta({
    baseVersion,
    candidates: [{
      key: 'speed_delta_urban',
      evidence: null,
      confidenceState: 'UNOBSERVED',
    }],
    segmentId: 'segment-learn-1',
    reason: 'LEARNING',
  });
  assert.equal(noEvidence.ok, false);
  assert.equal(noEvidence.status, PROFILE_REASONS.INSUFFICIENT_EVIDENCE);
  assert.equal(noEvidence.delta, null);
  assert.equal(store.stats().versions, 1);

  const weak = composeLearningDelta({
    baseVersion,
    candidates: [{
      key: 'speed_delta_urban',
      estimate: 3,
      quality: 0,
      confidenceState: 'WEAK',
      effectiveEpisodeCount: 3,
      distinctEpisodeCount: 3,
      recency: 1,
    }],
    segmentId: 'segment-learn-2',
    reason: 'LEARNING',
  });
  assert.equal(weak.status, PROFILE_REASONS.INSUFFICIENT_EVIDENCE);
  assert.equal(weak.delta, null);

  const unchanged = composeLearningDelta({
    baseVersion,
    candidates: [{
      key: 'speed_delta_urban',
      estimate: 0,
      quality: 1,
      confidenceState: 'ZERO',
      effectiveEpisodeCount: 12,
      distinctEpisodeCount: 12,
      recency: 1,
      episodes: [{ opportunityId: 'o1', occurrence: 0, observedTicks: 120, ageSeconds: 0 }],
    }],
    segmentId: 'segment-learn-3',
    reason: 'LEARNING',
  });
  assert.equal(unchanged.status, PROFILE_REASONS.NO_CHANGE);
  assert.equal(unchanged.delta, null);
  assert.equal(unchanged.ok, true);

  const composed = composeLearningDelta({
    baseVersion,
    candidates: [{
      key: 'speed_delta_urban',
      oldValue: 0,
      estimate: 4,
      quality: 1,
      effectiveEpisodeCount: 3,
      distinctEpisodeCount: 3,
      recency: 1,
      confidenceState: 'OBSERVED',
      contradictions: undefined,
      episodes: [
        { opportunityId: 'o1', occurrence: 0, observedTicks: 60, ageSeconds: 0 },
        { opportunityId: 'o2', occurrence: 0, observedTicks: 60, ageSeconds: 0 },
      ],
    }],
    segmentId: 'segment-learn-4',
    interventionId: 'intervention-learn-4',
    reason: 'LEARNED_SPEED',
    profileVersionId: 'v-learn-1',
  });
  assert.equal(composed.ok, true);
  assert.equal(composed.status, 'COMPOSED');
  assert.equal(composed.accepted, true);
  assert.equal(composed.delta.origin, PROFILE_VALUE_ORIGINS.LEARNED);
  assert.equal(composed.delta.validator.contract, PROFILE_LEARNING_VALIDATOR_DEFAULT.contract);
  assert.equal(composed.delta.changes.length, 1);
  assert.equal(composed.delta.changes[0].origin, PROFILE_VALUE_ORIGINS.LEARNED);
  assert.equal(composed.delta.changes[0].evidence.resolution, PROFILE_BLEND_STATES.APPLIED);
  assert.deepEqual(composed.updates[0].episodeIds, ['o1#0', 'o2#0']);
  assertFrozenDeep(composed);

  const stored = store.derive(composed.delta);
  assert.equal(stored.ok, true);
  assert.equal(stored.versionId, 'v-learn-1');
  assert.equal(stored.version.provenance.origin, PROFILE_VALUE_ORIGINS.LEARNED);
  assert.equal(stored.version.sourceCategory, PROFILE_SOURCE_CATEGORIES.LEARNING);
  assert.equal(stored.version.evidenceByParameter.speed_delta_urban.origin, PROFILE_VALUE_ORIGINS.LEARNED);
  assert.equal(stored.version.evidenceByParameter.speed_delta_urban.evidence.resolution, PROFILE_BLEND_STATES.APPLIED);
  assert.equal(stored.version.parameters.speed_delta_urban, composed.updates[0].newValue);

  const duplicate = composeLearningDelta({
    baseVersion,
    candidates: [
      { key: 'speed_delta_urban', oldValue: 0, estimate: 1, quality: 1, confidenceState: 'OBSERVED', effectiveEpisodeCount: 3, distinctEpisodeCount: 3, recency: 1 },
      { key: 'speed_delta_urban', oldValue: 1, estimate: 1, quality: 1, confidenceState: 'OBSERVED', effectiveEpisodeCount: 3, distinctEpisodeCount: 3, recency: 1 },
    ],
    segmentId: 's',
    reason: 'R',
  });
  assert.equal(duplicate.ok, false);
  assert.equal(duplicate.code, PROFILE_REASONS.DUPLICATE_KEY);

  const missingReason = composeLearningDelta({
    baseVersion,
    candidates: [{ key: 'speed_delta_urban', oldValue: 0, estimate: 1, quality: 1, confidenceState: 'OBSERVED', effectiveEpisodeCount: 3, distinctEpisodeCount: 3, recency: 1 }],
    segmentId: 's',
  });
  assert.equal(missingReason.code, PROFILE_REASONS.REASON_MISSING);

  const extension = composeLearningDelta({
    baseVersion,
    candidates: [{ key: 'speed_delta_arterial', oldValue: 0, estimate: 1, quality: 1, confidenceState: 'OBSERVED', effectiveEpisodeCount: 3, distinctEpisodeCount: 3, recency: 1 }],
    segmentId: 's',
    reason: 'R',
  });
  assert.equal(extension.code, PROFILE_REASONS.KEY_EXTENSION_STAGE);
});

test('validateProfileDelta standalone is atomic, closed and keeps catalog metadata exact', () => {
  const parent = sealProfileVersionRecord({
    profileId: PROFILE_ID,
    versionId: 'v1',
    parentVersionId: null,
    depth: 0,
    schemaVersion: 1,
    catalogVersion: 1,
    engineVersion: ENGINE,
    units: 'SI',
    parameters: { speed_delta_urban: 1, following_min_gap: 3 },
    provenance: { origin: 'BASE', reason: 'BASE' },
  });
  const delta = {
    baseVersionId: 'v1',
    profileId: PROFILE_ID,
    profileVersionId: 'v2',
    validator: { contract: 'test', version: 1 },
    segmentId: 'seg',
    interventionId: 'int',
    reason: 'WHY',
    origin: PROFILE_VALUE_ORIGINS.MANUAL_TUNING,
    changes: [{ key: 'speed_delta_urban', unit: 'm/s', value: 2 }],
  };
  const context = manualContext(parent, { profileVersionId: 'v2' });
  const accepted = validateProfileDelta(delta, context);
  assert.equal(accepted.ok, true);
  assert.equal(accepted.status, 'ACCEPTED');
  assert.equal(accepted.acceptedKeys.join(','), 'speed_delta_urban');
  assert.equal(accepted.behaviour, 'NOT_EVALUATED');
  assert.equal(accepted.delta.changes[0].oldValue, 1);
  assert.equal(accepted.delta.changes[0].newValue, 2);
  assert.equal(accepted.delta.changes[0].evidence, null);
  assertFrozenDeep(accepted);
  const bad = validateProfileDelta({
    ...delta,
    changes: [
      { key: 'speed_delta_urban', unit: 'm/s', value: 2 },
      { key: 'following_min_gap', unit: 'm', value: 999 },
      { key: 'nope', unit: 'm', value: 1 },
      { key: 'speed_delta_arterial', unit: 'm/s', value: 1 },
      { key: 'speed_delta_urban', unit: 'm/s', value: 3 },
    ],
  }, context);
  assert.equal(bad.ok, false);
  assert.equal(bad.delta, null);
  assert.equal(bad.acceptedDelta, null);
  assert.deepEqual(bad.acceptedKeys, []);
  assert.equal(bad.reasons.includes(PROFILE_REASONS.VALUE_OUT_OF_RANGE), true);
  assert.equal(bad.reasons.includes(PROFILE_REASONS.KEY_UNKNOWN), true);
  assert.equal(bad.reasons.includes(PROFILE_REASONS.KEY_EXTENSION_STAGE), true);
  assert.equal(bad.reasons.includes(PROFILE_REASONS.DUPLICATE_KEY), true);
  assert.equal(bad.nestedReasons.includes(PROFILE_REASONS.DUPLICATE_KEY), true);
});

/* -------------------------------------------------------------------------- */
/* Activation controller and continuity                                       */
/* -------------------------------------------------------------------------- */

test('publish validates identity, profile, engine, ticks, idempotency and pending exclusivity', () => {
  const fleet = defaultFleet();
  const activation = createActivationController({
    engineVersion: ENGINE,
    registry: fleet.registry,
    profileId: PROFILE_ID,
    initialTarget: { profileId: PROFILE_ID, versionId: 'v1' },
    initialTick: 0,
  });
  assert.deepEqual(activation.profileSource.activeProfile(), { profileId: PROFILE_ID, versionId: 'v1' });
  assert.throws(
    () => activation.publish({ profileId: PROFILE_ID, versionId: 'v2', publishedAtTick: 5, activateAtTick: 'x' }),
    (error) => error instanceof ProfileValidationError && error.reason === PROFILE_REASONS.INVALID_TICK,
  );
  assert.equal(
    activation.publish({ versionId: 'v2', publishedAtTick: 5, activateAtTick: 6 }).code,
    PROFILE_REASONS.INVALID_VERSION_IDENTITY,
  );
  assert.equal(
    activation.publish({ profileId: PROFILE_ID, versionId: 'v2', engineVersion: 'other', publishedAtTick: 5, activateAtTick: 6 }).code,
    PROFILE_REASONS.ENGINE_MISMATCH,
  );
  assert.equal(
    activation.publish({ profileId: OTHER_PROFILE, versionId: 'v2', publishedAtTick: 5, activateAtTick: 6 }).code,
    PROFILE_REASONS.PROFILE_MISMATCH,
  );
  assert.equal(
    activation.publish({ profileId: PROFILE_ID, versionId: 'v2', origin: 'BAD', publishedAtTick: 5, activateAtTick: 6 }).code,
    PROFILE_REASONS.PROVENANCE_INVALID,
  );
  assert.equal(
    activation.publish({ profileId: PROFILE_ID, versionId: 'v2', publishedAtTick: 5, activateAtTick: 5 }).code,
    PROFILE_REASONS.NON_ADVANCING_TICK,
  );
  assert.equal(
    activation.publish({ profileId: PROFILE_ID, versionId: 'v1', publishedAtTick: 5, activateAtTick: 6 }).code,
    PROFILE_REASONS.STALE_VERSION,
  );
  const badChecksum = activation.publish({
    profileId: PROFILE_ID,
    versionId: 'v2',
    version: { profileId: PROFILE_ID, versionId: 'v2', engineVersion: ENGINE, checksum: '0000000000000000' },
    publishedAtTick: 5,
    activateAtTick: 6,
  });
  assert.equal(badChecksum.code, PROFILE_REASONS.CHECKSUM_MISMATCH);

  const published = activation.publish({
    profileId: PROFILE_ID,
    versionId: 'v2',
    origin: PROFILE_ACTIVATION_ORIGINS.LEARNING,
    publishedAtTick: 5,
    activateAtTick: 7,
    idempotencyKey: 'publish-key-1',
  });
  assert.equal(published.ok, true);
  assert.equal(published.status, 'PUBLISHED');
  assert.equal(published.duplicate, false);
  assert.equal(published.command.status, 'PENDING');
  assert.equal(published.command.activateAtTick, 7);
  assert.equal(activation.getPendingCommand().commandId, published.commandId);
  assert.deepEqual(activation.profileSource.activeProfile(), { profileId: PROFILE_ID, versionId: 'v2' });
  assert.equal(
    activation.publish({ profileId: PROFILE_ID, versionId: 'v3', publishedAtTick: 5, activateAtTick: 6 }).code,
    PROFILE_REASONS.ACTIVATION_PENDING,
  );
  const dup = activation.publish({
    profileId: PROFILE_ID,
    versionId: 'v2',
    publishedAtTick: 99,
    activateAtTick: 100,
    idempotencyKey: 'publish-key-1',
  });
  assert.equal(dup.ok, true);
  assert.equal(dup.duplicate, true);
  assert.equal(dup.command.commandId, published.commandId);
  const staleKey = activation.publish({
    profileId: PROFILE_ID,
    versionId: 'v3',
    publishedAtTick: 99,
    activateAtTick: 100,
    idempotencyKey: 'publish-key-1',
  });
  assert.equal(staleKey.code, PROFILE_REASONS.STALE_VERSION);
  assert.equal(activation.stats().published, 1);
});

test('applyAt is pending before activateAtTick, applies one common tick to every vehicle and only touches profile/tick', () => {
  const fleet = defaultFleet();
  const activation = createActivationController({
    engineVersion: ENGINE,
    registry: fleet.registry,
    profileId: PROFILE_ID,
    initialTarget: { profileId: PROFILE_ID, versionId: 'v1' },
    initialTick: 0,
  });
  const published = activation.publish({
    profileId: PROFILE_ID,
    versionId: 'v2',
    origin: PROFILE_ACTIVATION_ORIGINS.LEARNING,
    publishedAtTick: 5,
    activateAtTick: 10,
    idempotencyKey: 'activation-1',
  });
  assert.equal(published.ok, true);
  const pending = activation.applyAt(9);
  assert.equal(pending.status, 'PENDING');
  assert.equal(pending.applied, false);
  assert.equal(pending.writes, 0);
  assert.equal(fleet.calls.length, 0);
  assert.equal(fleet.state('taxi-1').appliedProfileVersion, 'v1');
  assert.deepEqual(activation.profileSource.activeProfile(), { profileId: PROFILE_ID, versionId: 'v2' });

  const applied = activation.applyAt(10);
  assert.equal(applied.status, 'APPLIED');
  assert.equal(applied.ok, true);
  assert.equal(applied.applied, true);
  assert.equal(applied.tick, 10);
  assert.equal(applied.appliedTick, 10);
  assert.equal(applied.activatedAtTick, 10);
  assert.equal(applied.late, false);
  assert.equal(applied.writes, 3);
  assert.deepEqual([...applied.vehicleIds], ['civil-1', 'taxi-1', 'taxi-2']);
  assert.equal(fleet.calls.length, 3);
  for (const call of fleet.calls) {
    assert.deepEqual(Object.keys(call.patch).sort(), ['appliedProfileVersion', 'tick']);
    assert.equal(call.patch.tick, 10);
    assert.equal(call.patch.appliedProfileVersion, 'v2');
  }
  assert.deepEqual(fleet.state('taxi-1'), { tick: 10, controlMode: 'AUTO', appliedProfileVersion: 'v2' });
  assert.deepEqual(fleet.state('taxi-2'), { tick: 10, controlMode: 'LEARNING', appliedProfileVersion: 'v2' });
  assert.deepEqual(fleet.state('civil-1'), { tick: 10, controlMode: 'MANUAL', appliedProfileVersion: 'v2' });
  assert.deepEqual(activation.profileSource.activeProfile(), { profileId: PROFILE_ID, versionId: 'v2' });
  const command = activation.getCommand(published.commandId);
  assert.equal(command.status, 'APPLIED');
  assert.equal(command.appliedAtTick, 10);
  assert.equal(command.rejectionCode, null);
  assert.equal(activation.getPendingCommand(), null);
  assert.deepEqual(activation.getLastAppliedTarget(), { profileId: PROFILE_ID, versionId: 'v2' });
  const idle = activation.applyAt(11);
  assert.equal(idle.status, 'IDLE');
  assert.equal(idle.applied, false);
  assert.equal(idle.writes, 0);
  assert.equal(fleet.calls.length, 3);
  assert.equal(activation.stats().applied, 1);
  assert.equal(activation.stats().idle, 1);
  assert.equal(
    activation.publish({ profileId: PROFILE_ID, versionId: 'v3', publishedAtTick: 11, activateAtTick: 11 }).code,
    PROFILE_REASONS.NON_ADVANCING_TICK,
  );
  assert.equal(
    activation.publish({ profileId: PROFILE_ID, versionId: 'v2', publishedAtTick: 11, activateAtTick: 12 }).code,
    PROFILE_REASONS.STALE_VERSION,
  );
});

test('late activation raises the common tick to the greatest fleet tick', () => {
  const fleet = createMockFleet([
    { vehicleId: 'taxi-1', tick: 4, controlMode: 'AUTO', appliedProfileVersion: 'v1' },
    { vehicleId: 'civil-1', tick: 20, controlMode: 'MANUAL', appliedProfileVersion: 'v1' },
  ]);
  const activation = createActivationController({
    engineVersion: ENGINE,
    registry: fleet.registry,
    profileId: PROFILE_ID,
    initialTarget: { profileId: PROFILE_ID, versionId: 'v1' },
    initialTick: 0,
  });
  activation.publish({
    profileId: PROFILE_ID,
    versionId: 'v2',
    publishedAtTick: 5,
    activateAtTick: 10,
  });
  const applied = activation.applyAt(12);
  assert.equal(applied.status, 'APPLIED');
  assert.equal(applied.tick, 20);
  assert.equal(applied.appliedTick, 20);
  assert.equal(applied.activatedAtTick, 10);
  assert.equal(applied.late, true);
  assert.equal(fleet.state('taxi-1').tick, 20);
  assert.equal(fleet.state('civil-1').tick, 20);
  assert.equal(fleet.state('taxi-1').appliedProfileVersion, 'v2');
  assert.equal(fleet.state('civil-1').appliedProfileVersion, 'v2');
  assert.equal(fleet.state('civil-1').controlMode, 'MANUAL');
});

test('activation plan validation refuses unreadable state before any write', () => {
  const fleet = createMockFleet(
    [
      { vehicleId: 'taxi-1', tick: 5, controlMode: 'AUTO', appliedProfileVersion: 'v1' },
      { vehicleId: 'taxi-2', tick: 5, controlMode: 'AUTO', appliedProfileVersion: 'v1' },
    ],
    { unreadable: new Set(['taxi-2']) },
  );
  const activation = createActivationController({
    engineVersion: ENGINE,
    registry: fleet.registry,
    profileId: PROFILE_ID,
    initialTarget: { profileId: PROFILE_ID, versionId: 'v1' },
    initialTick: 0,
  });
  const published = activation.publish({ profileId: PROFILE_ID, versionId: 'v2', publishedAtTick: 5, activateAtTick: 10 });
  const result = activation.applyAt(10);
  assert.equal(result.status, 'REJECTED');
  assert.equal(result.ok, false);
  assert.equal(result.code, PROFILE_REASONS.ACTIVATION_PLAN_INVALID);
  assert.equal(result.planReason, PROFILE_REASONS.FLEET_STATE_UNREADABLE);
  assert.equal(result.writes, 0);
  assert.equal(result.applied, false);
  assert.equal(fleet.calls.length, 0);
  assert.equal(fleet.state('taxi-1').appliedProfileVersion, 'v1');
  assert.equal(activation.getPendingCommand(), null);
  assert.equal(activation.getCommand(published.commandId).status, 'REJECTED');
  assert.equal(activation.getCommand(published.commandId).rejectionCode, PROFILE_REASONS.ACTIVATION_PLAN_INVALID);
  assert.deepEqual(activation.profileSource.activeProfile(), { profileId: PROFILE_ID, versionId: 'v1' });
  assert.equal(result.rolledBack, false);
  assert.equal(result.restored, 0);
  assert.equal(activation.stats().planInvalid, 1);

  const listFailFleet = defaultFleet();
  listFailFleet.registry.list = () => { throw new Error('list failed'); };
  const activation2 = createActivationController({
    engineVersion: ENGINE,
    registry: listFailFleet.registry,
    profileId: PROFILE_ID,
    initialTarget: { profileId: PROFILE_ID, versionId: 'v1' },
  });
  activation2.publish({ profileId: PROFILE_ID, versionId: 'v2', publishedAtTick: 5, activateAtTick: 10 });
  const listFail = activation2.applyAt(10);
  assert.equal(listFail.code, PROFILE_REASONS.ACTIVATION_PLAN_INVALID);
  assert.equal(listFail.planReason, PROFILE_REASONS.FLEET_PLAN_INVALID);
  assert.equal(listFailFleet.calls.length, 0);
});

test('write failure rolls back already-written vehicles, restores control mode and reports tick rollback honestly', () => {
  const fleet = createMockFleet(
    [
      { vehicleId: 'taxi-1', tick: 5, controlMode: 'AUTO', appliedProfileVersion: 'v1' },
      { vehicleId: 'taxi-2', tick: 4, controlMode: 'LEARNING', appliedProfileVersion: 'v1' },
      { vehicleId: 'civil-1', tick: 6, controlMode: 'MANUAL', appliedProfileVersion: 'v1' },
    ],
    { writeFails: ({ attempt }) => attempt === 1 },
  );
  const activation = createActivationController({
    engineVersion: ENGINE,
    registry: fleet.registry,
    profileId: PROFILE_ID,
    initialTarget: { profileId: PROFILE_ID, versionId: 'v1' },
    initialTick: 0,
  });
  const published = activation.publish({ profileId: PROFILE_ID, versionId: 'v2', publishedAtTick: 5, activateAtTick: 10 });
  const result = activation.applyAt(10);
  assert.equal(result.status, 'REJECTED');
  assert.equal(result.ok, false);
  assert.equal(result.code, PROFILE_REASONS.ACTIVATION_WRITE_FAILED);
  assert.equal(result.writes, 1);
  assert.equal(result.written, 1);
  assert.equal(result.rolledBack, true);
  assert.equal(result.restored, 1);
  assert.equal(result.restoredCount, 1);
  assert.equal(result.rollbackExact, false);
  assert.equal(result.tickRestored, false);
  assert.equal(result.rollback.rollbackExact, false);
  assert.equal(result.rollback.tickRestored, false);
  assert.equal(result.command.status, 'REJECTED');
  assert.equal(result.command.rejectionCode, PROFILE_REASONS.ACTIVATION_WRITE_FAILED);
  assert.equal(activation.getPendingCommand(), null);
  // No vehicle remains split across two profile versions; control modes stay.
  const versions = new Set([...fleet.states.values()].map((state) => state.appliedProfileVersion));
  assert.deepEqual([...versions], ['v1']);
  assert.equal(fleet.state('taxi-1').controlMode, 'AUTO');
  assert.equal(fleet.state('taxi-2').controlMode, 'LEARNING');
  assert.equal(fleet.state('civil-1').controlMode, 'MANUAL');
  assert.equal(fleet.state('taxi-1').tick, 5);
  assert.equal(fleet.state('taxi-2').tick, 4);
  assert.equal(fleet.state('civil-1').tick, 10);
  assert.deepEqual(activation.profileSource.activeProfile(), { profileId: PROFILE_ID, versionId: 'v1' });
  assert.equal(activation.stats().writeFailed, 1);
  assert.equal(activation.stats().applied, 0);

  const exactFleet = createMockFleet(
    [
      { vehicleId: 'taxi-1', tick: 10, controlMode: 'MANUAL', appliedProfileVersion: 'v1' },
      { vehicleId: 'taxi-2', tick: 10, controlMode: 'AUTO', appliedProfileVersion: 'v1' },
    ],
    { writeFails: ({ attempt }) => attempt === 1 },
  );
  const exactActivation = createActivationController({
    engineVersion: ENGINE,
    registry: exactFleet.registry,
    profileId: PROFILE_ID,
    initialTarget: { profileId: PROFILE_ID, versionId: 'v1' },
    initialTick: 5,
  });
  exactActivation.publish({ profileId: PROFILE_ID, versionId: 'v2', publishedAtTick: 5, activateAtTick: 10 });
  const exact = exactActivation.applyAt(10);
  assert.equal(exact.code, PROFILE_REASONS.ACTIVATION_WRITE_FAILED);
  assert.equal(exact.rolledBack, true);
  assert.equal(exact.restored, 1);
  assert.equal(exact.rollbackExact, true);
  assert.equal(exact.tickRestored, true);
  assert.equal(exactFleet.state('taxi-1').controlMode, 'MANUAL');
  assert.equal(exactFleet.state('taxi-1').tick, 10);
  assert.equal(exactFleet.state('taxi-1').appliedProfileVersion, 'v1');
  assert.equal(exactFleet.state('taxi-2').appliedProfileVersion, 'v1');
});

test('activation history is bounded, keeps a pending command and counts dropped older commands', () => {
  const fleet = createMockFleet([{ vehicleId: 'taxi-1', tick: 0, appliedProfileVersion: 'v1' }]);
  const activation = createActivationController({
    engineVersion: ENGINE,
    registry: fleet.registry,
    profileId: PROFILE_ID,
    initialTarget: { profileId: PROFILE_ID, versionId: 'v1' },
    initialTick: 0,
    maxHistory: 2,
  });
  const targets = ['v2', 'v3', 'v4'];
  let commandId;
  for (let index = 0; index < targets.length; index += 1) {
    const publish = activation.publish({
      profileId: PROFILE_ID,
      versionId: targets[index],
      publishedAtTick: 5 + index * 2,
      activateAtTick: 6 + index * 2,
      idempotencyKey: `key-${targets[index]}`,
    });
    commandId = publish.commandId;
    const applied = activation.applyAt(6 + index * 2);
    assert.equal(applied.status, 'APPLIED');
  }
  assert.equal(activation.listCommands().length, 2);
  assert.equal(activation.stats().history, 2);
  assert.equal(activation.stats().dropped, 1);
  assert.equal(activation.getCommand(commandId).versionId, 'v4');
  const pending = activation.publish({
    profileId: PROFILE_ID,
    versionId: 'v5',
    publishedAtTick: 20,
    activateAtTick: 21,
    idempotencyKey: 'key-v5',
  });
  assert.equal(pending.ok, true);
  assert.equal(activation.getPendingCommand().versionId, 'v5');
  assert.equal(activation.listCommands().length, 2);
  assert.equal(activation.listCommands().some((command) => command.status === PROFILE_COMMAND_STATUSES.PENDING), true);
  assert.equal(activation.stats().dropped, 2);
});

test('maneuver snapshots normalize missing parts to null and compare fields with exact Object.is equality', () => {
  const before = createManeuverSnapshot({
    vehicleId: 'taxi-1',
    tick: 10,
    position: { x: 1, z: 2 },
    speed: 5,
    heading: 0.25,
    controlMode: 'MANUAL',
    appliedProfileVersion: 'v1',
    laneChange: {
      phase: 'IN_PROGRESS',
      targetLane: 2,
      startedTick: 9,
      progress: 0.4,
      lastChangeTick: 8,
      cooldownTick: 2,
    },
    opportunity: {
      opportunityId: 'signal-1',
      occurrence: 1,
      decision: 'STOP',
      sampledTick: 9,
      profileVersion: 'v1',
    },
    manualAuthority: {
      seat: 'PLAYER',
      mode: 'MANUAL',
      heldCommand: { gas: 0.2, turn: -0.1 },
    },
  });
  assertFrozenDeep(before);
  const empty = createManeuverSnapshot({ vehicleId: 'taxi-1', tick: 0 });
  assert.equal(empty.position, null);
  assert.equal(empty.speed, null);
  assert.equal(empty.heading, null);
  assert.equal(empty.controlMode, null);
  assert.equal(empty.appliedProfileVersion, null);
  assert.equal(empty.laneChange, null);
  assert.equal(empty.opportunity, null);
  assert.equal(empty.manualAuthority, null);
  assert.throws(
    () => createManeuverSnapshot({ vehicleId: '', tick: 0 }),
    (error) => error instanceof ProfileValidationError && error.reason === PROFILE_REASONS.INVALID_SNAPSHOT,
  );

  const afterValid = { ...canonicalClone(before), tick: 11, appliedProfileVersion: 'v2' };
  const valid = compareManeuverSnapshots(before, afterValid, { expectedProfileVersion: 'v2' });
  assert.equal(valid.ok, true);
  assert.equal(valid.status, 'VALID');
  assert.deepEqual(valid.violations, []);
  assertFrozenDeep(valid);

  const mutations = [
    ['position', (value) => { value.position = { x: 2, z: 2 }; }, PROFILE_CONTINUITY_VIOLATIONS.POSITION_CHANGED],
    ['speed', (value) => { value.speed = 5.0000000001; }, PROFILE_CONTINUITY_VIOLATIONS.SPEED_CHANGED],
    ['heading', (value) => { value.heading = 0.2500000001; }, PROFILE_CONTINUITY_VIOLATIONS.HEADING_CHANGED],
    ['controlMode', (value) => { value.controlMode = 'AUTO'; }, PROFILE_CONTINUITY_VIOLATIONS.CONTROL_MODE_CHANGED],
    ['laneChange', (value) => { value.laneChange.phase = 'CANCELLED'; }, PROFILE_CONTINUITY_VIOLATIONS.LANE_CHANGE_CANCELLED],
    ['manualAuthority', (value) => { value.manualAuthority.heldCommand.gas = 0.9; }, PROFILE_CONTINUITY_VIOLATIONS.MANUAL_COMMAND_OVERRIDDEN],
    ['opportunity', (value) => { value.opportunity.profileVersion = 'v2'; }, PROFILE_CONTINUITY_VIOLATIONS.OPPORTUNITY_RESAMPLED],
    ['version', (value) => { value.appliedProfileVersion = 'v1'; }, PROFILE_CONTINUITY_VIOLATIONS.VERSION_NOT_APPLIED],
  ];
  for (const [label, mutate, expected] of mutations) {
    const after = canonicalClone(afterValid);
    mutate(after);
    const report = compareManeuverSnapshots(before, after, { expectedProfileVersion: 'v2' });
    assert.equal(report.ok, false, label);
    assert.equal(report.status, 'BLOCKED', label);
    assert.equal(report.violations.includes(expected), true, `${label}: ${report.violations.join(',')}`);
  }
  const combinedAfter = canonicalClone(afterValid);
  combinedAfter.position = { x: 9, z: 9 };
  combinedAfter.speed = 99;
  combinedAfter.opportunity.sampledTick = 10;
  combinedAfter.appliedProfileVersion = 'v1';
  const combined = compareManeuverSnapshots(before, combinedAfter, { expectedProfileVersion: 'v2' });
  assert.deepEqual(combined.violations, [
    PROFILE_CONTINUITY_VIOLATIONS.POSITION_CHANGED,
    PROFILE_CONTINUITY_VIOLATIONS.SPEED_CHANGED,
    PROFILE_CONTINUITY_VIOLATIONS.OPPORTUNITY_RESAMPLED,
    PROFILE_CONTINUITY_VIOLATIONS.VERSION_NOT_APPLIED,
  ]);
});

test('opportunity decision memo samples once per vehicle/opportunity/occurrence, ignores tick/profile and evicts FIFO', () => {
  assert.throws(
    () => createOpportunityDecisionMemo({ maxEntries: PROFILE_LIMITS.maxOpportunityMemoEntriesMax + 1 }),
    (error) => error.reason === PROFILE_REASONS.INVALID_OPTIONS,
  );
  assert.equal(PROFILE_LIMITS.maxOpportunityMemoEntries, 256);
  assert.equal(PROFILE_LIMITS.maxOpportunityMemoEntriesMax, 4096);
  const memo = createOpportunityDecisionMemo();
  assert.equal(memo.maxEntries, 256);
  let calls = 0;
  const sampler = (request) => {
    calls += 1;
    assert.equal(Object.isFrozen(request), true);
    return { action: 'STOP', sampledFor: request.profileVersion };
  };
  const first = memo.decide({
    vehicleId: 'taxi-1',
    opportunityId: 'signal-1',
    occurrence: 0,
    tick: 10,
    profileVersion: 'v1',
  }, sampler);
  assert.equal(first.hit, false);
  assert.equal(first.sampled, true);
  assert.equal(first.profileVersion, 'v1');
  assert.equal(first.tick, 10);
  assert.deepEqual(first.decision, { action: 'STOP', sampledFor: 'v1' });
  const hit = memo.decide({
    vehicleId: 'taxi-1',
    opportunityId: 'signal-1',
    occurrence: 0,
    tick: 99,
    profileVersion: 'v2',
  }, sampler);
  assert.equal(calls, 1);
  assert.equal(hit.hit, true);
  assert.equal(hit.sampled, false);
  assert.equal(hit.miss, false);
  assert.equal(hit.tick, 10);
  assert.equal(hit.profileVersion, 'v1');
  assert.deepEqual(hit.decision, { action: 'STOP', sampledFor: 'v1' });
  assert.equal(memo.get({ vehicleId: 'taxi-1', opportunityId: 'signal-1', occurrence: 0 }).profileVersion, 'v1');
  const newOccurrence = memo.decide({
    vehicleId: 'taxi-1',
    opportunityId: 'signal-1',
    occurrence: 1,
    tick: 100,
    profileVersion: 'v2',
  }, sampler);
  assert.equal(newOccurrence.hit, false);
  assert.equal(newOccurrence.profileVersion, 'v2');
  assert.equal(calls, 2);
  memo.decide({ vehicleId: 'taxi-2', opportunityId: 'signal-1', occurrence: 0, tick: 100, profileVersion: 'v2' }, sampler);
  memo.decide({ vehicleId: 'taxi-1', opportunityId: 'signal-2', occurrence: 0, tick: 100, profileVersion: 'v2' }, sampler);
  assert.equal(calls, 4);
  assert.equal(memo.stats().hits, 1);
  assert.equal(memo.stats().misses, 4);
  assert.equal(memo.stats().samples, 4);

  const bounded = createOpportunityDecisionMemo({ maxEntries: 2 });
  let boundedCalls = 0;
  const boundedSampler = () => { boundedCalls += 1; return boundedCalls; };
  bounded.decide({ vehicleId: 'v', opportunityId: 'a', occurrence: 0, tick: 1, profileVersion: 'p' }, boundedSampler);
  bounded.decide({ vehicleId: 'v', opportunityId: 'b', occurrence: 0, tick: 1, profileVersion: 'p' }, boundedSampler);
  bounded.decide({ vehicleId: 'v', opportunityId: 'c', occurrence: 0, tick: 1, profileVersion: 'p' }, boundedSampler);
  assert.equal(bounded.size(), 2);
  assert.equal(bounded.get({ vehicleId: 'v', opportunityId: 'a', occurrence: 0 }), null);
  const evictedMiss = bounded.decide({ vehicleId: 'v', opportunityId: 'a', occurrence: 0, tick: 2, profileVersion: 'p' }, boundedSampler);
  assert.equal(evictedMiss.hit, false);
  assert.equal(boundedCalls, 4);
  assert.equal(bounded.stats().evictions, 2);

  let throws = 0;
  assert.throws(
    () => memo.decide({ vehicleId: 'v', opportunityId: 'x', occurrence: 0, tick: 1, profileVersion: 'p' }, () => { throws += 1; throw new Error('sampler failed'); }),
    /sampler failed/,
  );
  assert.equal(throws, 1);
  assert.equal(memo.get({ vehicleId: 'v', opportunityId: 'x', occurrence: 0 }), null);
  assert.equal(typeof memo.clear().ok, 'boolean');
  assert.equal(memo.size(), 0);
  assert.equal(memo.dispose().disposed, true);
  assert.equal(memo.dispose().disposed, true);
});

test('applyActivationWithContinuity preserves manual authority, opportunities and real activation report on BLOCKED', () => {
  const fleet = createMockFleet([
    { vehicleId: 'taxi-1', tick: 5, controlMode: 'MANUAL', appliedProfileVersion: 'v1' },
  ]);
  const activation = createActivationController({
    engineVersion: ENGINE,
    registry: fleet.registry,
    profileId: PROFILE_ID,
    initialTarget: { profileId: PROFILE_ID, versionId: 'v1' },
    initialTick: 0,
  });
  const memo = createOpportunityDecisionMemo();
  let samplerCalls = 0;
  const actor = {
    vehicleId: 'taxi-1',
    position: { x: 4, z: 8 },
    speed: 6,
    heading: 0.1,
    laneChange: { phase: 'IN_PROGRESS', targetLane: 2, startedTick: 4, progress: 0.25, lastChangeTick: 3, cooldownTick: 5 },
    manualAuthority: { seat: 'PLAYER', mode: 'MANUAL', heldCommand: { gas: 0.4, turn: 0.1 } },
  };
  const sampled = memo.decide({
    vehicleId: 'taxi-1',
    opportunityId: 'signal-7',
    occurrence: 0,
    tick: 5,
    profileVersion: 'v1',
  }, () => {
    samplerCalls += 1;
    return 'STOP';
  });
  actor.opportunity = {
    opportunityId: 'signal-7',
    occurrence: 0,
    decision: sampled.decision,
    sampledTick: sampled.tick,
    profileVersion: sampled.profileVersion,
  };
  const snapshot = () => {
    const state = fleet.state('taxi-1');
    return {
      vehicleId: 'taxi-1',
      tick: state.tick,
      position: actor.position,
      speed: actor.speed,
      heading: actor.heading,
      controlMode: state.controlMode,
      appliedProfileVersion: state.appliedProfileVersion,
      laneChange: actor.laneChange,
      opportunity: actor.opportunity,
      manualAuthority: actor.manualAuthority,
    };
  };
  activation.publish({
    profileId: PROFILE_ID,
    versionId: 'v2',
    origin: PROFILE_ACTIVATION_ORIGINS.LEARNING,
    publishedAtTick: 5,
    activateAtTick: 10,
  });
  const result = applyActivationWithContinuity(activation, 10, snapshot);
  assert.equal(result.ok, true);
  assert.equal(result.status, 'APPLIED');
  assert.equal(result.applied, true);
  assert.equal(result.blocked, false);
  assert.equal(result.activation.status, 'APPLIED');
  assert.equal(result.activation.tick, 10);
  assert.equal(result.activation.late, false);
  assert.deepEqual(result.violations, []);
  assert.equal(result.snapshotsChecked, 1);
  assert.equal(fleet.state('taxi-1').controlMode, 'MANUAL');
  assert.equal(fleet.state('taxi-1').appliedProfileVersion, 'v2');
  assert.deepEqual(actor.manualAuthority, { seat: 'PLAYER', mode: 'MANUAL', heldCommand: { gas: 0.4, turn: 0.1 } });
  assert.deepEqual(actor.position, { x: 4, z: 8 });
  assert.equal(actor.speed, 6);
  assert.equal(samplerCalls, 1);
  const afterHit = memo.decide({
    vehicleId: 'taxi-1',
    opportunityId: 'signal-7',
    occurrence: 0,
    tick: 10,
    profileVersion: 'v2',
  }, () => {
    samplerCalls += 1;
    return 'GO';
  });
  assert.equal(samplerCalls, 1);
  assert.equal(afterHit.decision, 'STOP');
  assert.equal(afterHit.tick, 5);
  assert.equal(afterHit.profileVersion, 'v1');
  assert.equal(afterHit.hit, true);

  // Guard on a pending activation passes the real PENDING status through.
  const pendingFleet = createMockFleet([{ vehicleId: 'taxi-1', tick: 5, controlMode: 'AUTO', appliedProfileVersion: 'v1' }]);
  const pendingActivation = createActivationController({
    engineVersion: ENGINE,
    registry: pendingFleet.registry,
    profileId: PROFILE_ID,
    initialTarget: { profileId: PROFILE_ID, versionId: 'v1' },
  });
  pendingActivation.publish({ profileId: PROFILE_ID, versionId: 'v2', publishedAtTick: 5, activateAtTick: 10 });
  const pendingResult = applyActivationWithContinuity(
    pendingActivation,
    9,
    () => ({ vehicleId: 'taxi-1', tick: 5, controlMode: 'AUTO', appliedProfileVersion: 'v1' }),
  );
  assert.equal(pendingResult.status, 'PENDING');
  assert.equal(pendingResult.applied, false);
  assert.equal(pendingResult.activation.status, 'PENDING');
  assert.equal(pendingFleet.calls.length, 0);

  // Blocked guard does not undo or repair the real activation writes.
  const blockedFleet = createMockFleet([{ vehicleId: 'taxi-1', tick: 5, controlMode: 'AUTO', appliedProfileVersion: 'v1' }]);
  const realActivation = createActivationController({
    engineVersion: ENGINE,
    registry: blockedFleet.registry,
    profileId: PROFILE_ID,
    initialTarget: { profileId: PROFILE_ID, versionId: 'v1' },
  });
  realActivation.publish({ profileId: PROFILE_ID, versionId: 'v2', publishedAtTick: 5, activateAtTick: 10 });
  let speedReads = 0;
  const blockedActor = { position: { x: 0, z: 0 }, speed: 5, heading: 0, controlMode: 'AUTO' };
  const wrapper = {
    engineVersion: ENGINE,
    applyAt(tick) {
      const report = realActivation.applyAt(tick);
      blockedActor.speed = 99;
      return report;
    },
  };
  const blocked = applyActivationWithContinuity(
    wrapper,
    10,
    () => {
      speedReads += 1;
      const state = blockedFleet.state('taxi-1');
      return {
        vehicleId: 'taxi-1',
        tick: state.tick,
        position: blockedActor.position,
        speed: speedReads === 1 ? blockedActor.speed : blockedActor.speed,
        heading: blockedActor.heading,
        controlMode: state.controlMode,
        appliedProfileVersion: state.appliedProfileVersion,
      };
    },
  );
  assert.equal(blocked.ok, false);
  assert.equal(blocked.status, 'BLOCKED');
  assert.equal(blocked.applied, true);
  assert.equal(blocked.blocked, true);
  assert.equal(blocked.activation.status, 'APPLIED');
  assert.equal(blocked.violations.includes(PROFILE_CONTINUITY_VIOLATIONS.SPEED_CHANGED), true);
  assert.equal(blockedFleet.state('taxi-1').appliedProfileVersion, 'v2');
  assert.equal(blockedFleet.state('taxi-1').tick, 10);
});

/* -------------------------------------------------------------------------- */
/* Path helpers: restore, reset, import, new profile                          */
/* -------------------------------------------------------------------------- */

test('restore and reset-style helpers target immutable versions without cloning or touching progression', () => {
  const store = newStore();
  const base = createBaseVersion(store);
  const head = store.derive(manualDelta(base, {
    profileVersionId: 'v2',
    interventionId: 'int-v2',
    segmentId: 'seg-v2',
    newValue: 2,
  })).version;
  const before = {
    versions: store.listVersions(PROFILE_ID),
    stats: store.stats(),
  };
  const restore = restoreProfileVersion(store, {
    profileId: PROFILE_ID,
    versionId: 'v1',
    activeProfileId: PROFILE_ID,
    activeVersionId: 'v2',
    baseVersionId: 'v2',
  });
  assert.equal(restore.ok, true);
  assert.equal(restore.status, 'READY');
  assert.equal(restore.path, PROFILE_BARRIER_PATHS.RESTORE);
  assert.equal(restore.provenance, PROFILE_BARRIER_PATHS.RESTORE);
  assert.equal(restore.barrierReason, PROFILE_BARRIER_REASONS.RESTORE);
  assert.equal(restore.activationOrigin, PROFILE_ACTIVATION_ORIGINS.RESTORE);
  assert.equal(restore.storeEffect, 'NONE');
  assert.equal(restore.progressionCalls, 0);
  assert.equal(restore.version.checksum, base.checksum);
  assertFrozenDeep(restore);
  assert.deepEqual(store.listVersions(PROFILE_ID), before.versions);
  assert.equal(store.stats().versions, before.stats.versions);
  assert.equal(store.getVersion('v2').checksum, head.checksum);

  const already = restoreProfileVersion(store, {
    profileId: PROFILE_ID,
    versionId: 'v2',
    activeProfileId: PROFILE_ID,
    activeVersionId: 'v2',
    baseVersionId: 'v1',
  });
  assert.equal(already.status, PROFILE_REASONS.ALREADY_ACTIVE);
  assert.equal(already.alreadyActive, true);
  assert.equal(already.noBarrier, true);
  const sameTarget = restoreProfileVersion(store, {
    profileId: PROFILE_ID,
    versionId: 'v2',
    activeProfileId: PROFILE_ID,
    activeVersionId: 'v1',
    baseVersionId: 'v2',
  });
  assert.equal(sameTarget.status, PROFILE_REASONS.SAME_TARGET);
  assert.equal(sameTarget.noBarrier, true);
  assert.equal(restoreProfileVersion(store, { profileId: PROFILE_ID, versionId: 'missing' }).code, PROFILE_REASONS.VERSION_NOT_FOUND);
  assert.equal(restoreProfileVersion(store, { profileId: OTHER_PROFILE, versionId: 'v1' }).code, PROFILE_REASONS.PROFILE_MISMATCH);
  assert.equal(restoreProfileVersion(store, { profileId: PROFILE_ID, versionId: 'v1', engineVersion: 'other' }).code, PROFILE_REASONS.ENGINE_MISMATCH);
  assert.equal(store.stats().versions, before.stats.versions);

  // A tampered/foreign version from a fake store is refused by checksum.
  const tampered = { ...base, checksum: '0000000000000000' };
  const fakeStore = {
    engineVersion: ENGINE,
    getVersion: (id) => (id === 'v1' ? tampered : null),
    listVersions: () => [tampered],
  };
  assert.equal(restoreProfileVersion(fakeStore, { profileId: PROFILE_ID, versionId: 'v1' }).code, PROFILE_REASONS.CHECKSUM_MISMATCH);
  assert.equal(resetStyleTarget(fakeStore, { profileId: PROFILE_ID }).code, PROFILE_REASONS.CHECKSUM_MISMATCH);

  const reset = resetStyleTarget(store, {
    profileId: PROFILE_ID,
    activeProfileId: PROFILE_ID,
    activeVersionId: 'v2',
    baseVersionId: 'v2',
  });
  assert.equal(reset.ok, true);
  assert.equal(reset.status, 'READY');
  assert.equal(reset.path, PROFILE_BARRIER_PATHS.RESET_STYLE);
  assert.equal(reset.provenance, PROFILE_BARRIER_PATHS.RESET_STYLE);
  assert.equal(reset.barrierReason, PROFILE_BARRIER_REASONS.RESTORE);
  assert.equal(reset.activationOrigin, PROFILE_ACTIVATION_ORIGINS.RESTORE);
  assert.equal(reset.storeEffect, 'NONE');
  assert.equal(reset.progressionCalls, 0);
  assert.equal(reset.targetVersionId, 'v1');
  assert.equal(reset.version.checksum, base.checksum);
  const resetActive = resetStyleTarget(store, {
    profileId: PROFILE_ID,
    activeProfileId: PROFILE_ID,
    activeVersionId: 'v1',
    baseVersionId: 'v2',
  });
  assert.equal(resetActive.status, PROFILE_REASONS.ALREADY_ACTIVE);
  assert.equal(resetStyleTarget(store, { profileId: OTHER_PROFILE }).code, PROFILE_REASONS.BASE_NOT_FOUND);
  assert.deepEqual(store.listVersions(PROFILE_ID), before.versions);
  assert.equal(store.stats().versions, before.stats.versions);
});

test('import validates schema, checksum, provenance, catalog and parent before writing one immutable version', () => {
  const store = newStore();
  const base = createBaseVersion(store);
  const sourceVersion = sealProfileVersionRecord({
    profileId: PROFILE_ID,
    versionId: 'imported-v2',
    parentVersionId: null,
    depth: 0,
    schemaVersion: 1,
    catalogVersion: 1,
    engineVersion: ENGINE,
    units: 'SI',
    parameters: { speed_delta_urban: 3, following_min_gap: 5 },
    evidenceByParameter: {
      speed_delta_urban: { origin: PROFILE_VALUE_ORIGINS.IMPORTED, evidence: { note: 'external' }, reason: 'IMPORTED' },
    },
    provenance: { origin: PROFILE_VALUE_ORIGINS.IMPORTED, reason: 'IMPORTED', operation: 'IMPORT' },
    sourceCategory: PROFILE_SOURCE_CATEGORIES.BASE,
    delta: null,
  });
  assert.equal(verifyProfileVersionChecksum(sourceVersion).ok, true);
  const beforeStats = store.stats();
  const beforeVersions = store.listVersions(PROFILE_ID);
  const resign = (patch) => {
    const next = { ...sourceVersion, ...patch };
    delete next.checksum;
    return sealProfileVersionRecord(next);
  };
  const invalidCases = [
    [{ ...sourceVersion, checksum: '0'.repeat(16) }, PROFILE_REASONS.CHECKSUM_MISMATCH],
    [resign({ schemaVersion: 2 }), PROFILE_REASONS.SCHEMA_VERSION_UNSUPPORTED],
    [resign({ schemaVersion: 0 }), PROFILE_REASONS.MIGRATION_UNAVAILABLE],
    [resign({ catalogVersion: 2 }), PROFILE_REASONS.CATALOG_VERSION_UNSUPPORTED],
    [resign({ catalogVersion: 0 }), PROFILE_REASONS.MIGRATION_UNAVAILABLE],
    [resign({ units: 'IMPERIAL' }), PROFILE_REASONS.UNITS_UNSUPPORTED],
    [resign({ engineVersion: 'other' }), PROFILE_REASONS.ENGINE_MISMATCH],
    [resign({ profileId: OTHER_PROFILE }), PROFILE_REASONS.FOREIGN_PROFILE_PARENT],
    [resign({ parameters: { speed_delta_urban: 999 } }), PROFILE_REASONS.VALUE_OUT_OF_RANGE],
    [resign({ parameters: { speed_delta_urban: 1, speed_delta_arterial: 1 } }), PROFILE_REASONS.KEY_EXTENSION_STAGE],
    [resign({ parameters: { unknown_key: 1 } }), PROFILE_REASONS.KEY_UNKNOWN],
    [resign({ provenance: { origin: PROFILE_VALUE_ORIGINS.LEARNED, reason: 'LEARNED', operation: 'LEARNED' } }), PROFILE_REASONS.SOURCE_PROVENANCE_INVALID],
    [resign({ evidenceByParameter: {
      speed_delta_urban: { origin: PROFILE_VALUE_ORIGINS.LEARNED, evidence: { note: 'fake' } },
    } }), PROFILE_REASONS.PROVENANCE_INVALID],
    [resign({ parentVersionId: 'missing-parent' }), PROFILE_REASONS.PARENT_MISSING],
  ];
  for (const [source, expectedCode] of invalidCases) {
    const request = {
      sourceVersion: source,
      profileId: source.profileId,
      parentVersionId: source.parentVersionId === 'missing-parent' ? 'missing-parent' : 'v1',
      versionId: source.versionId,
    };
    const result = importValidatedProfile(store, request);
    assert.equal(result.ok, false, JSON.stringify(expectedCode));
    assert.equal(result.code, expectedCode, JSON.stringify({
      expectedCode,
      actual: result.code,
      reasons: result.reasons,
    }));
    assert.equal(result.created, false);
  }
  assert.equal(store.stats().versions, beforeStats.versions);
  assert.equal(store.stats().interventions, beforeStats.interventions);
  assert.deepEqual(store.listVersions(PROFILE_ID), beforeVersions);
  assert.equal(base.checksum, store.getVersion('v1').checksum);

  const noParent = importValidatedProfile(store, {
    parameters: { speed_delta_urban: 3 },
    profileId: PROFILE_ID,
    versionId: 'direct-v2',
  });
  assert.equal(noParent.code, PROFILE_REASONS.PARENT_MISSING);
  const subsetStore = newStore();
  createBaseVersion(subsetStore, { parameters: { speed_delta_urban: 0 } });
  const missingKey = importValidatedProfile(subsetStore, {
    parameters: { curve_lateral_accel: 4 },
    profileId: PROFILE_ID,
    parentVersionId: 'v1',
    versionId: 'direct-missing-key',
  });
  assert.equal(missingKey.code, PROFILE_REASONS.DELTA_KEY_NOT_IN_BASE);
  assert.equal(subsetStore.stats().versions, 1);
  const noChange = importValidatedProfile(store, {
    parameters: { speed_delta_urban: 0 },
    profileId: PROFILE_ID,
    parentVersionId: 'v1',
    versionId: 'direct-no-change',
  });
  assert.equal(noChange.status, PROFILE_REASONS.NO_CHANGE);
  assert.equal(noChange.versionId, null);
  assert.equal(store.stats().versions, beforeStats.versions);

  const imported = importValidatedProfile(store, {
    sourceVersion,
    profileId: PROFILE_ID,
    parentVersionId: 'v1',
    versionId: 'imported-v2',
    activeVersionId: 'v1',
  });
  assert.equal(imported.ok, true);
  assert.equal(imported.status, 'IMPORTED');
  assert.equal(imported.created, true);
  assert.equal(imported.deduplicated, false);
  assert.equal(imported.storeEffect, 'NEW_VERSION');
  assert.equal(imported.provenance, PROFILE_BARRIER_PATHS.IMPORT);
  assert.equal(imported.progressionCalls, 0);
  assert.equal(imported.version.parentVersionId, 'v1');
  assert.equal(imported.version.parameters.speed_delta_urban, 3);
  assert.equal(imported.version.parameters.following_min_gap, 5);
  assert.equal(imported.version.parameters.desired_acceleration, base.parameters.desired_acceleration);
  assert.equal(imported.version.provenance.origin, PROFILE_VALUE_ORIGINS.IMPORTED);
  assert.equal(imported.version.delta.changes.every((change) => change.origin === PROFILE_VALUE_ORIGINS.IMPORTED), true);
  assert.equal(Object.values(imported.version.evidenceByParameter)
    .every((entry) => entry.origin !== PROFILE_VALUE_ORIGINS.LEARNED), true);
  assert.equal(imported.version.evidenceByParameter.speed_delta_urban.evidence.note, 'external');
  assert.equal(verifyProfileVersionChecksum(imported.version).ok, true);
  assert.deepEqual(store.getHistory(PROFILE_ID).map((version) => version.versionId), ['v1', 'imported-v2']);
  assert.equal(store.getVersion('v1').checksum, base.checksum);

  const statsAfter = store.stats();
  const reimport = importValidatedProfile(store, {
    sourceVersion,
    profileId: PROFILE_ID,
    parentVersionId: 'v1',
    versionId: 'imported-v2',
  });
  assert.equal(reimport.ok, true);
  assert.equal(reimport.status, 'IDEMPOTENT');
  assert.equal(reimport.created, false);
  assert.equal(reimport.deduplicated, true);
  assert.equal(reimport.existing, true);
  assert.equal(reimport.versionId, 'imported-v2');
  assert.equal(store.stats().versions, statsAfter.versions);
  const already = importValidatedProfile(store, {
    sourceVersion,
    profileId: PROFILE_ID,
    parentVersionId: 'v1',
    versionId: 'imported-v2',
    activeProfileId: PROFILE_ID,
    activeVersionId: 'imported-v2',
  });
  assert.equal(already.status, PROFILE_REASONS.ALREADY_ACTIVE);
  assert.equal(already.alreadyActive, true);
  const tamperedImport = importValidatedProfile(store, {
    sourceVersion: { ...sourceVersion, parameters: { speed_delta_urban: 5 } },
    profileId: PROFILE_ID,
    parentVersionId: 'v1',
    versionId: 'imported-v2',
  });
  assert.equal(tamperedImport.ok, false);
  assert.equal(tamperedImport.code, PROFILE_REASONS.CHECKSUM_MISMATCH);
  assert.equal(store.stats().versions, statsAfter.versions);
});

test('createNewProfileBase creates an independent base without altering other profiles or progression', () => {
  const store = newStore();
  const base = createBaseVersion(store);
  const existingHistory = store.listVersions(PROFILE_ID);
  const created = createNewProfileBase(store, {
    profileId: OTHER_PROFILE,
    versionId: 'other-v1',
    reason: 'NEW_PROFILE',
    provenance: { origin: PROFILE_BARRIER_PATHS.NEW_PROFILE, reason: 'NEW_PROFILE' },
  });
  assert.equal(created.ok, true);
  assert.equal(created.status, 'CREATED');
  assert.equal(created.created, true);
  assert.equal(created.storeEffect, 'NEW_BASE_VERSION');
  assert.equal(created.provenance, PROFILE_BARRIER_PATHS.NEW_PROFILE);
  assert.equal(created.barrierReason, PROFILE_BARRIER_REASONS.NEW_PROFILE);
  assert.equal(created.activationOrigin, PROFILE_ACTIVATION_ORIGINS.MANUAL_TUNING);
  assert.equal(created.progressionCalls, 0);
  assert.equal(created.version.profileId, OTHER_PROFILE);
  assert.equal(created.version.parentVersionId, null);
  assert.equal(created.version.depth, 0);
  assert.equal(created.version.provenance.origin, PROFILE_VALUE_ORIGINS.BASE);
  assert.equal(Object.keys(created.version.parameters).length, V1_PARAMETER_KEYS.length);
  assert.equal(verifyProfileVersionChecksum(created.version).ok, true);
  assert.deepEqual(store.listVersions(PROFILE_ID), existingHistory);
  assert.equal(store.getVersion('v1').checksum, base.checksum);
  assert.equal(created.progressionCalls, 0);

  const subset = createNewProfileBase(store, {
    profileId: 'profile-3',
    parameters: { speed_delta_urban: 2 },
  });
  assert.equal(subset.ok, true);
  assert.deepEqual(Object.keys(subset.version.parameters), ['speed_delta_urban']);
  assert.equal(
    createNewProfileBase(store, { profileId: OTHER_PROFILE }).code,
    PROFILE_REASONS.PROFILE_EXISTS,
  );
  assert.equal(
    createNewProfileBase(store, { profileId: 'profile-4', origin: PROFILE_VALUE_ORIGINS.LEARNED }).code,
    PROFILE_REASONS.PROVENANCE_INVALID,
  );
  assert.equal(
    createNewProfileBase(store, { profileId: 'profile-5', parameters: { nope: 1 } }).code,
    PROFILE_REASONS.KEY_UNKNOWN,
  );
  assert.equal(store.listVersions('profile-4').length, 0);
  assert.equal(store.listVersions('profile-5').length, 0);
});

/* -------------------------------------------------------------------------- */
/* Learning-epoch barrier                                                     */
/* -------------------------------------------------------------------------- */

test('restore barrier is two-call, duplicates pending, refuses CHANGE_PENDING and commits with one epoch rotation', () => {
  const s = setupBarrierScenario();
  const beforeVersions = s.store.listVersions(PROFILE_ID);
  const beforeActivation = s.activation.stats();
  const pending = s.barrier.restore({ tick: 10, versionId: 'v1' });
  assert.equal(pending.ok, true);
  assert.equal(pending.status, 'PENDING');
  assert.equal(pending.duplicate, false);
  assert.equal(pending.resolveAtTick, 11);
  assert.equal(pending.path, PROFILE_BARRIER_PATHS.RESTORE);
  assert.equal(pending.provenance, PROFILE_BARRIER_PATHS.RESTORE);
  assert.equal(pending.barrierReason, PROFILE_BARRIER_REASONS.RESTORE);
  assert.equal(pending.activationOrigin, PROFILE_ACTIVATION_ORIGINS.RESTORE);
  assert.equal(pending.storeEffect, 'NONE');
  assert.equal(pending.progressionCalls, 0);
  assert.equal(s.spy.calls, 0);
  assert.equal(s.host.segmentCalls.close.length, 0);
  assert.equal(s.host.jobCalls.length, 0);
  assert.equal(s.activation.stats().published, beforeActivation.published);
  assert.deepEqual(s.store.listVersions(PROFILE_ID), beforeVersions);
  assert.equal(s.barrier.getState().pending, true);
  assert.equal(s.barrier.getPendingBarrier().status, 'PENDING');

  const duplicate = s.barrier.restore({ tick: 10, versionId: 'v1', createdAt: 123 });
  assert.equal(duplicate.status, 'PENDING');
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.barrier.barrierId, pending.barrier.barrierId);
  assert.equal(s.host.segmentCalls.close.length, 0);
  assert.equal(s.activation.stats().published, beforeActivation.published);

  const diff = s.barrier.resetStyle({ tick: 10 });
  assert.equal(diff.ok, false);
  assert.equal(diff.status, 'REJECTED');
  assert.equal(diff.code, PROFILE_REASONS.CHANGE_PENDING);
  assert.equal(s.barrier.getState().pending, true);
  assert.equal(s.host.segmentCalls.close.length, 0);

  const committed = s.barrier.restore({ tick: 11, versionId: 'v1' });
  assert.equal(committed.ok, true);
  assert.equal(committed.status, 'COMMITTED');
  assert.equal(committed.committed, true);
  assert.equal(committed.duplicate, false);
  assert.equal(committed.path, PROFILE_BARRIER_PATHS.RESTORE);
  assert.equal(committed.provenance, PROFILE_BARRIER_PATHS.RESTORE);
  assert.equal(committed.barrierReason, PROFILE_BARRIER_REASONS.RESTORE);
  assert.equal(committed.activationOrigin, PROFILE_ACTIVATION_ORIGINS.RESTORE);
  assert.equal(committed.profileId, PROFILE_ID);
  assert.equal(committed.targetVersionId, 'v1');
  assert.equal(committed.previousLearningEpoch, 0);
  assert.equal(committed.learningEpoch, 1);
  assert.equal(committed.baseVersionId, 'v1');
  assert.equal(committed.activeVersionId, 'v1');
  assert.equal(committed.storeEffect, 'NONE');
  assert.equal(committed.progressionCalls, 0);
  assert.equal(s.spy.calls, 0);
  assert.equal(committed.activation.status, 'PUBLISHED');
  assert.equal(committed.activation.duplicate, false);
  assert.equal(committed.activation.command.status, 'PENDING');
  assert.equal(committed.activation.command.versionId, 'v1');
  assert.equal(committed.activation.command.activateAtTick, 12);
  assert.equal(committed.activation.command.origin, PROFILE_ACTIVATION_ORIGINS.RESTORE);
  assert.equal(committed.activationReused, false);
  assert.equal(committed.invalidatedActivations, 0);
  assert.equal(committed.cancelled, 2);
  assert.equal(committed.cancelledJobs, 2);
  assert.equal(committed.oldGeneration.status, PROFILE_GENERATION_STATUSES.CANCELLED_BY_PROFILE_CHANGE);
  assert.equal(committed.oldGeneration.learningEpoch, 0);
  assert.equal(committed.oldGeneration.baseVersionId, 'v2');
  assert.equal(committed.closedSegment.segmentId, 'segment-0');
  assert.equal(committed.openedSegment.segmentId, 'segment-1');
  assert.equal(committed.openedSegment.tick, 11);
  assert.equal(committed.openedSegment.profileId, PROFILE_ID);
  assert.equal(committed.openedSegment.learningEpoch, 1);
  assert.equal(committed.openedSegment.baseVersionId, 'v1');
  assert.equal(committed.physicalStateUnchanged, true);
  assert.equal(committed.versionMutationViolation, null);
  assert.deepEqual(committed.violations, []);
  assertFrozenDeep(committed);
  assert.equal(s.host.segmentCalls.close.length, 1);
  assert.equal(s.host.segmentCalls.close[0].reason, 'PROFILE_CHANGE');
  assert.equal(s.host.segmentCalls.close[0].tick, 11);
  assert.equal(s.host.segmentCalls.close[0].segmentId, 'segment-0');
  assert.equal(s.host.segmentCalls.reopen.length, 0);
  assert.equal(s.host.segmentCalls.open.length, 1);
  assert.equal(s.host.segmentCalls.open[0].tick, 11);
  assert.equal(s.host.segmentCalls.open[0].learningEpoch, 1);
  assert.equal(s.host.segmentCalls.open[0].baseVersionId, 'v1');
  assert.equal(s.host.jobCalls.length, 1);
  assert.equal(s.host.jobCalls[0].learningEpoch, 0);
  assert.equal(s.host.jobCalls[0].reason, 'CANCELLED_BY_PROFILE_CHANGE');
  assert.equal(s.host.getCurrentSegment().segmentId, 'segment-1');
  assert.equal(s.spy.calls, 0);

  const state = s.barrier.getState();
  assert.deepEqual(state, {
    profileId: PROFILE_ID,
    baseVersionId: 'v1',
    activeVersionId: 'v1',
    learningEpoch: 1,
    pending: false,
    pendingBarrierId: null,
    disposed: false,
  });
  const current = s.barrier.getCurrentGeneration();
  assert.equal(current.status, PROFILE_GENERATION_STATUSES.ACTIVE);
  assert.equal(current.learningEpoch, 1);
  assert.equal(current.baseVersionId, 'v1');
  const staleCheck = s.barrier.checkGeneration({ profileId: PROFILE_ID, learningEpoch: 0, baseVersionId: 'v2' });
  assert.equal(staleCheck.ok, false);
  assert.equal(staleCheck.stale, true);
  assert.equal(staleCheck.status, 'STALE_JOB');
  assert.equal(staleCheck.code, PROFILE_REASONS.STALE_GENERATION);
  assert.equal(staleCheck.reasons.includes(PROFILE_REASONS.LATE_RESULT), true);
  assert.equal(staleCheck.late, true);
  assert.equal(staleCheck.noVersionCreated, true);
  const currentCheck = s.barrier.checkGeneration({ profileId: PROFILE_ID, learningEpoch: 1, baseVersionId: 'v1' });
  assert.equal(currentCheck.ok, true);
  assert.equal(currentCheck.current, true);
  assert.equal(currentCheck.late, false);

  assert.deepEqual(s.activation.profileSource.activeProfile(), { profileId: PROFILE_ID, versionId: 'v1' });
  const applied = s.activation.applyAt(12);
  assert.equal(applied.status, 'APPLIED');
  assert.equal(applied.tick, 12);
  assert.equal(applied.writes, 3);
  assert.equal(s.fleet.state('taxi-1').appliedProfileVersion, 'v1');
  assert.equal(s.fleet.state('taxi-1').controlMode, 'AUTO');
  assert.equal(s.fleet.state('taxi-2').controlMode, 'LEARNING');
  assert.equal(s.fleet.state('civil-1').controlMode, 'MANUAL');
  assert.deepEqual(s.activation.profileSource.activeProfile(), { profileId: PROFILE_ID, versionId: 'v1' });

  const repeated = s.barrier.restore({ tick: 12, versionId: 'v1' });
  assert.equal(repeated.status, PROFILE_REASONS.ALREADY_ACTIVE);
  assert.equal(repeated.alreadyActive, true);
  assert.equal(repeated.duplicate, true);
  assert.equal(repeated.noBarrier, true);
  assert.deepEqual(s.barrier.listBarriers().length, 1);
  assert.equal(s.barrier.stats().committed, 1);
  assert.equal(s.barrier.stats().progressionCalls, 0);
  assert.equal(s.spy.calls, 0);

  const resetAlready = s.barrier.resetStyle({ tick: 12 });
  assert.equal(resetAlready.status, PROFILE_REASONS.ALREADY_ACTIVE);
  assert.equal(resetAlready.noBarrier, true);
  assert.equal(s.barrier.stats().pendingCreated, 1);
  assert.equal(s.spy.calls, 0);

  // A target equal to the current base (when base is not the active version)
  // is SAME_TARGET and opens no barrier.
  const sameStore = newStore();
  const sameBase = createBaseVersion(sameStore);
  const sameHead = sameStore.derive(manualDelta(sameBase, { profileVersionId: 'v2' })).version;
  const sameFleet = defaultFleet();
  const sameActivation = createActivationController({
    engineVersion: ENGINE,
    registry: sameFleet.registry,
    profileId: PROFILE_ID,
    initialTarget: { profileId: PROFILE_ID, versionId: 'v2' },
  });
  const sameHost = createHost(sameStore, sameActivation);
  const sameBarrier = createProfileBarrier({
    store: sameStore,
    activation: sameActivation,
    segments: sameHost.segments,
    physical: sameHost.physical,
    jobs: sameHost.jobs,
    engineVersion: ENGINE,
    profileId: PROFILE_ID,
    baseVersionId: 'v1',
    activeVersionId: 'v2',
    learningEpoch: 0,
  });
  const sameTarget = sameBarrier.restore({ tick: 10, versionId: 'v1' });
  assert.equal(sameTarget.status, PROFILE_REASONS.SAME_TARGET);
  assert.equal(sameTarget.sameTarget, true);
  assert.equal(sameTarget.noBarrier, true);
  assert.equal(sameBarrier.stats().pendingCreated, 0);
  assert.equal(sameHost.segmentCalls.close.length, 0);
  assert.equal(sameHead.profileId, sameBase.profileId);
});

test('restore barrier rolls back the old segment and keeps epoch/base when activation refuses', () => {
  const store = newStore();
  const base = createBaseVersion(store);
  const head = store.derive(manualDelta(base, {
    profileVersionId: 'v2',
    interventionId: 'int-v2',
    newValue: 2,
  })).version;
  const fleet = defaultFleet();
  const host = createHost(store, null, {
    profileId: PROFILE_ID,
    activeVersionId: 'v2',
    physicalState: { vehicles: { 'taxi-1': { x: 1, z: 2, speed: 3 } } },
  });
  const refusingActivation = {
    engineVersion: ENGINE,
    getPendingCommand: () => null,
    applyAt: () => { throw new Error('should not apply'); },
    publish: () => ({
      ok: false,
      status: 'REJECTED',
      accepted: false,
      code: PROFILE_REASONS.STALE_VERSION,
      reason: PROFILE_REASONS.STALE_VERSION,
      reasons: [PROFILE_REASONS.STALE_VERSION],
    }),
  };
  const barrier = createProfileBarrier({
    store,
    activation: refusingActivation,
    segments: host.segments,
    physical: host.physical,
    jobs: host.jobs,
    engineVersion: ENGINE,
    profileId: PROFILE_ID,
    baseVersionId: 'v2',
    activeVersionId: 'v2',
    learningEpoch: 0,
    progression: { calls: 0 },
  });
  const beforeVersions = store.listVersions(PROFILE_ID);
  const pending = barrier.restore({ tick: 10, versionId: 'v1' });
  assert.equal(pending.status, 'PENDING');
  const refused = barrier.restore({ tick: 11, versionId: 'v1' });
  assert.equal(refused.ok, false);
  assert.equal(refused.status, 'REJECTED');
  assert.equal(refused.code, PROFILE_REASONS.STALE_VERSION);
  assert.equal(refused.rolledBack, true);
  assert.equal(refused.rollbackExact, true);
  assert.equal(refused.restoredOldSegment.segmentId, 'segment-0');
  assert.equal(refused.restoredOldSegment.profileId, PROFILE_ID);
  assert.equal(refused.restoredOldSegment.learningEpoch, 0);
  assert.equal(refused.restoredOldSegment.baseVersionId, 'v2');
  assert.equal(refused.closedSegment.segmentId, 'segment-0');
  assert.equal(refused.openedSegment, null);
  assert.equal(refused.activation.ok, false);
  assert.equal(refused.activation.code, PROFILE_REASONS.STALE_VERSION);
  assert.equal(refused.learningEpoch, 0);
  assert.equal(refused.baseVersionId, 'v2');
  assert.equal(refused.activeVersionId, 'v2');
  assert.equal(host.segmentCalls.close.length, 1);
  assert.equal(host.segmentCalls.reopen.length, 1);
  assert.equal(host.segmentCalls.reopen[0].context.learningEpoch, 0);
  assert.equal(host.segmentCalls.reopen[0].context.baseVersionId, 'v2');
  assert.equal(host.segmentCalls.open.length, 0);
  assert.equal(host.jobCalls.length, 0);
  assert.equal(host.getCurrentSegment().segmentId, 'segment-0');
  assert.equal(barrier.getState().learningEpoch, 0);
  assert.equal(barrier.getState().pending, false);
  assert.equal(barrier.getLastBarrier().status, 'REJECTED');
  assert.deepEqual(store.listVersions(PROFILE_ID), beforeVersions);
  assert.equal(store.getVersion('v2').checksum, head.checksum);
  assert.equal(barrier.stats().rejected, 1);
  assert.equal(barrier.stats().rolledBack, 1);
  assert.equal(barrier.stats().rollbackExact, 1);
  assert.equal(barrier.stats().progressionCalls, 0);
});

test('old pending activation is refused when scheduled later, reused for same target and invalidated when settled', () => {
  // Different pending target scheduled later -> refuse and roll back.
  {
    const store = newStore();
    const base = createBaseVersion(store);
    const head = store.derive(manualDelta(base, { profileVersionId: 'v2' })).version;
    const targetV3 = store.derive(manualDelta(head, {
      profileVersionId: 'v3',
      interventionId: 'intervention-v3',
      newValue: 3,
    })).version;
    const fleet = defaultFleet();
    const activation = createActivationController({
      engineVersion: ENGINE,
      registry: fleet.registry,
      profileId: PROFILE_ID,
      initialTarget: { profileId: PROFILE_ID, versionId: 'v1' },
      initialTick: 0,
    });
    const oldPending = activation.publish({
      profileId: PROFILE_ID,
      versionId: 'v2',
      publishedAtTick: 5,
      activateAtTick: 100,
    });
    assert.equal(oldPending.ok, true);
    const host = createHost(store, activation, { profileId: PROFILE_ID, activeVersionId: 'v1', learningEpoch: 0 });
    const barrier = createProfileBarrier({
      store,
      activation,
      segments: host.segments,
      physical: host.physical,
      jobs: host.jobs,
      engineVersion: ENGINE,
      profileId: PROFILE_ID,
      baseVersionId: 'v1',
      activeVersionId: 'v1',
      learningEpoch: 0,
    });
    assert.equal(barrier.restore({ tick: 10, versionId: 'v3' }).status, 'PENDING');
    const refused = barrier.restore({ tick: 11, versionId: 'v3' });
    assert.equal(refused.status, 'REJECTED');
    assert.equal(refused.code, PROFILE_REASONS.OLD_ACTIVATION_PENDING);
    assert.equal(refused.rolledBack, true);
    assert.equal(refused.rollbackExact, true);
    assert.equal(refused.activation.status, 'PENDING');
    assert.equal(refused.openedSegment, null);
    assert.equal(barrier.getState().learningEpoch, 0);
    assert.equal(barrier.getState().baseVersionId, 'v1');
    assert.equal(activation.getPendingCommand().versionId, 'v2');
    assert.equal(host.jobCalls.length, 0);
    assert.equal(targetV3.versionId, 'v3');
  }
  // Same pending target is reused without publishing a second command.
  {
    const store = newStore();
    const base = createBaseVersion(store);
    const head = store.derive(manualDelta(base, { profileVersionId: 'v2' })).version;
    const fleet = defaultFleet();
    const activation = createActivationController({
      engineVersion: ENGINE,
      registry: fleet.registry,
      profileId: PROFILE_ID,
      initialTarget: { profileId: PROFILE_ID, versionId: 'v1' },
      initialTick: 0,
    });
    activation.publish({
      profileId: PROFILE_ID,
      versionId: 'v2',
      origin: PROFILE_ACTIVATION_ORIGINS.RESTORE,
      publishedAtTick: 5,
      activateAtTick: 20,
    });
    assert.equal(activation.stats().published, 1);
    const host = createHost(store, activation, {
      profileId: PROFILE_ID,
      activeVersionId: 'v1',
      learningEpoch: 0,
      baseVersionId: 'v1',
    });
    const barrier = createProfileBarrier({
      store,
      activation,
      segments: host.segments,
      physical: host.physical,
      jobs: host.jobs,
      engineVersion: ENGINE,
      profileId: PROFILE_ID,
      baseVersionId: 'v1',
      activeVersionId: 'v1',
      learningEpoch: 0,
    });
    assert.equal(barrier.restore({ tick: 10, versionId: 'v2' }).status, 'PENDING');
    const committed = barrier.restore({ tick: 11, versionId: 'v2' });
    assert.equal(committed.status, 'COMMITTED');
    assert.equal(committed.activationReused, true);
    assert.equal(committed.invalidatedActivations, 0);
    assert.equal(committed.activation.status, 'PENDING');
    assert.equal(committed.activation.command.versionId, 'v2');
    assert.equal(activation.stats().published, 1);
    assert.equal(activation.getPendingCommand().versionId, 'v2');
    assert.equal(committed.learningEpoch, 1);
    assert.equal(committed.baseVersionId, 'v2');
    assert.equal(head.versionId, 'v2');
  }
  // Different pending activation scheduled at the current tick is applied and
  // counted as invalidated; the new target is then published for the next tick.
  {
    const store = newStore();
    const base = createBaseVersion(store);
    const oldTarget = store.derive(manualDelta(base, { profileVersionId: 'v2' })).version;
    const newTarget = store.derive(manualDelta(oldTarget, {
      profileVersionId: 'v3',
      interventionId: 'intervention-v3',
      newValue: 3,
    })).version;
    const fleet = defaultFleet();
    const activation = createActivationController({
      engineVersion: ENGINE,
      registry: fleet.registry,
      profileId: PROFILE_ID,
      initialTarget: { profileId: PROFILE_ID, versionId: 'v1' },
      initialTick: 0,
    });
    activation.publish({
      profileId: PROFILE_ID,
      versionId: 'v2',
      publishedAtTick: 5,
      activateAtTick: 10,
    });
    const host = createHost(store, activation, { profileId: PROFILE_ID, activeVersionId: 'v1' });
    const barrier = createProfileBarrier({
      store,
      activation,
      segments: host.segments,
      physical: host.physical,
      jobs: host.jobs,
      engineVersion: ENGINE,
      profileId: PROFILE_ID,
      baseVersionId: 'v1',
      activeVersionId: 'v1',
      learningEpoch: 0,
    });
    assert.equal(barrier.restore({ tick: 10, versionId: 'v3' }).status, 'PENDING');
    const committed = barrier.restore({ tick: 11, versionId: 'v3' });
    assert.equal(committed.status, 'COMMITTED');
    assert.equal(committed.invalidatedActivations, 1);
    assert.equal(committed.oldActivationSettlement.status, 'APPLIED');
    assert.equal(committed.oldActivationSettlement.command.versionId, 'v2');
    assert.equal(committed.activation.status, 'PUBLISHED');
    assert.equal(committed.activation.command.versionId, 'v3');
    assert.equal(committed.activation.command.activateAtTick, 12);
    assert.equal(committed.activationReused, false);
    assert.equal(fleet.state('taxi-1').appliedProfileVersion, 'v2');
    assert.equal(fleet.state('taxi-1').tick, 10);
    assert.equal(newTarget.versionId, 'v3');
    const after = activation.applyAt(12);
    assert.equal(after.status, 'APPLIED');
    assert.equal(fleet.state('taxi-1').appliedProfileVersion, 'v3');
  }
});

test('barrier physical-state change and close receipt mismatch refuse before activation and reopen old segment', () => {
  const store = newStore();
  const base = createBaseVersion(store);
  store.derive(manualDelta(base, { profileVersionId: 'v2' })).version;
  const fleet = defaultFleet();
  const activation = createActivationController({
    engineVersion: ENGINE,
    registry: fleet.registry,
    profileId: PROFILE_ID,
    initialTarget: { profileId: PROFILE_ID, versionId: 'v2' },
    initialTick: 0,
  });
  const physicalState = { vehicles: { 'taxi-1': { x: 1, z: 2, speed: 3 } } };
  const host = createHost(store, activation, {
    profileId: PROFILE_ID,
    activeVersionId: 'v2',
    physicalState,
    options: {
      onClose: () => { physicalState.vehicles['taxi-1'].speed = 99; },
    },
  });
  const barrier = createProfileBarrier({
    store,
    activation,
    segments: host.segments,
    physical: host.physical,
    jobs: host.jobs,
    engineVersion: ENGINE,
    profileId: PROFILE_ID,
    baseVersionId: 'v2',
    activeVersionId: 'v2',
    learningEpoch: 0,
  });
  assert.equal(barrier.restore({ tick: 10, versionId: 'v1' }).status, 'PENDING');
  const violated = barrier.restore({ tick: 11, versionId: 'v1' });
  assert.equal(violated.status, 'REJECTED');
  assert.equal(violated.code, PROFILE_REASONS.PHYSICAL_STATE_CHANGED);
  assert.equal(violated.physicalStateUnchanged, false);
  assert.equal(violated.rolledBack, true);
  assert.equal(violated.rollbackExact, false);
  assert.equal(violated.activation, null);
  assert.equal(violated.openedSegment, null);
  assert.equal(host.jobCalls.length, 0);
  assert.equal(host.segmentCalls.open.length, 0);
  assert.equal(host.segmentCalls.reopen.length, 1);
  assert.equal(barrier.getState().learningEpoch, 0);
  assert.equal(barrier.getState().baseVersionId, 'v2');
  assert.equal(activation.stats().published, 0);

  const mismatchStore = newStore();
  const mismatchBase = createBaseVersion(mismatchStore);
  mismatchStore.derive(manualDelta(mismatchBase, { profileVersionId: 'v2' }));
  const mismatchFleet = defaultFleet();
  const mismatchActivation = createActivationController({
    engineVersion: ENGINE,
    registry: mismatchFleet.registry,
    profileId: PROFILE_ID,
    initialTarget: { profileId: PROFILE_ID, versionId: 'v2' },
  });
  const mismatchHost = createHost(mismatchStore, mismatchActivation, {
    profileId: PROFILE_ID,
    activeVersionId: 'v2',
    options: {
      closeReceipt: { ok: true, segmentId: 'other-segment', reason: 'PROFILE_CHANGE', tick: 11 },
    },
  });
  const mismatchBarrier = createProfileBarrier({
    store: mismatchStore,
    activation: mismatchActivation,
    segments: mismatchHost.segments,
    physical: mismatchHost.physical,
    jobs: mismatchHost.jobs,
    engineVersion: ENGINE,
    profileId: PROFILE_ID,
    baseVersionId: 'v2',
    activeVersionId: 'v2',
    learningEpoch: 0,
  });
  assert.equal(mismatchBarrier.restore({ tick: 10, versionId: 'v1' }).status, 'PENDING');
  const mismatch = mismatchBarrier.restore({ tick: 11, versionId: 'v1' });
  assert.equal(mismatch.status, 'REJECTED');
  assert.equal(mismatch.code, PROFILE_REASONS.SEGMENT_CLOSE_MISMATCH);
  assert.equal(mismatch.rolledBack, true);
  assert.equal(mismatch.rollbackExact, true);
  assert.equal(mismatch.activation, null);
  assert.equal(mismatchHost.jobCalls.length, 0);
  assert.equal(mismatchHost.segmentCalls.reopen.length, 1);
  assert.equal(mismatchBarrier.getState().learningEpoch, 0);
  assert.equal(mismatchBarrier.getState().baseVersionId, 'v2');
});

test('import barrier rejects invalid imports before any effect and commits a validated version without LEARNED fabrication', () => {
  const s = setupBarrierScenario();
  const initialState = s.barrier.getState();
  const initialVersions = s.store.listVersions(PROFILE_ID);
  const initialStats = s.store.stats();
  const initialActivation = s.activation.stats();
  const badRequests = [
    [{ tick: 10, parentVersionId: 'v1', versionId: 'bad-schema', parameters: { speed_delta_urban: 3 }, schemaVersion: 2 }, PROFILE_REASONS.SCHEMA_VERSION_UNSUPPORTED],
    [{ tick: 10, parentVersionId: 'v1', versionId: 'bad-r', parameters: { speed_delta_arterial: 1 } }, PROFILE_REASONS.KEY_EXTENSION_STAGE],
    [{ tick: 10, parentVersionId: 'missing', versionId: 'bad-parent', parameters: { speed_delta_urban: 3 } }, PROFILE_REASONS.PARENT_MISSING],
    [{ tick: 10, versionId: 'bad-migration', parameters: { speed_delta_urban: 3 }, schemaVersion: 0 }, PROFILE_REASONS.MIGRATION_UNAVAILABLE],
    [{ tick: 10, parentVersionId: 'v1', versionId: 'bad-range', parameters: { speed_delta_urban: 999 } }, PROFILE_REASONS.VALUE_OUT_OF_RANGE],
  ];
  for (const [request, expectedCode] of badRequests) {
    const result = s.barrier.importProfile(request);
    assert.equal(result.ok, false, JSON.stringify(expectedCode));
    assert.equal(result.status, 'REJECTED');
    assert.equal(result.code, expectedCode);
    assert.equal(result.noBarrier, true);
    assert.equal(result.progressionCalls, 0);
    assert.equal(s.barrier.getState().pending, false);
    assert.equal(s.host.segmentCalls.close.length, 0);
    assert.equal(s.host.jobCalls.length, 0);
    assert.equal(s.activation.stats().published, initialActivation.published);
  }
  assert.deepEqual(s.barrier.getState(), initialState);
  assert.equal(s.store.stats().versions, initialStats.versions);
  assert.equal(s.store.stats().interventions, initialStats.interventions);
  assert.equal(s.host.jobCalls.length, 0);
  assert.deepEqual(s.store.listVersions(PROFILE_ID), initialVersions);
  assert.equal(s.barrier.stats().pendingCreated, 0);
  assert.equal(s.spy.calls, 0);

  // Invalid source checksum/migration leaves existing history untouched.
  const sourceVersion = sealProfileVersionRecord({
    profileId: PROFILE_ID,
    versionId: 'imported-v3',
    parentVersionId: null,
    depth: 0,
    schemaVersion: 1,
    catalogVersion: 1,
    engineVersion: ENGINE,
    units: 'SI',
    parameters: { speed_delta_urban: 4 },
    evidenceByParameter: { speed_delta_urban: { origin: PROFILE_VALUE_ORIGINS.IMPORTED, evidence: { source: 'file' } } },
    provenance: { origin: PROFILE_VALUE_ORIGINS.IMPORTED, reason: 'IMPORTED', operation: 'IMPORT' },
    sourceCategory: PROFILE_SOURCE_CATEGORIES.BASE,
    delta: null,
  });
  const tampered = { ...sourceVersion, checksum: '0'.repeat(16) };
  const badChecksum = s.barrier.importProfile({
    tick: 10,
    sourceVersion: tampered,
    parentVersionId: 'v1',
    versionId: 'imported-v3',
  });
  assert.equal(badChecksum.ok, false);
  assert.equal(badChecksum.code, PROFILE_REASONS.CHECKSUM_MISMATCH);
  assert.equal(s.store.stats().versions, initialStats.versions);

  const rejectedSource = sealProfileVersionRecord({
    ...sourceVersion,
    provenance: { origin: PROFILE_VALUE_ORIGINS.LEARNED, reason: 'LEARNED', operation: 'LEARNED' },
  });
  const badProvenance = s.barrier.importProfile({
    tick: 10,
    sourceVersion: rejectedSource,
    parentVersionId: 'v1',
    versionId: 'imported-v3',
  });
  assert.equal(badProvenance.ok, false);
  assert.equal(badProvenance.code, PROFILE_REASONS.SOURCE_PROVENANCE_INVALID);
  assert.equal(s.store.stats().versions, initialStats.versions);

  const pending = s.barrier.importProfile({
    tick: 10,
    sourceVersion,
    parentVersionId: 'v1',
    versionId: 'imported-v3',
    reason: 'IMPORTED',
  });
  assert.equal(pending.ok, true);
  assert.equal(pending.status, 'PENDING');
  assert.equal(pending.path, PROFILE_BARRIER_PATHS.IMPORT);
  assert.equal(pending.activationOrigin, PROFILE_ACTIVATION_ORIGINS.IMPORT);
  const changePending = s.barrier.importProfile({
    tick: 10,
    parentVersionId: 'v1',
    versionId: 'imported-other',
    parameters: { speed_delta_urban: 5 },
  });
  assert.equal(changePending.code, PROFILE_REASONS.CHANGE_PENDING);
  assert.equal(s.store.getVersion('imported-other'), null);

  const committed = s.barrier.importProfile({
    tick: 11,
    sourceVersion,
    parentVersionId: 'v1',
    versionId: 'imported-v3',
    reason: 'IMPORTED',
  });
  assert.equal(committed.ok, true);
  assert.equal(committed.status, 'COMMITTED');
  assert.equal(committed.path, PROFILE_BARRIER_PATHS.IMPORT);
  assert.equal(committed.provenance, PROFILE_BARRIER_PATHS.IMPORT);
  assert.equal(committed.barrierReason, PROFILE_BARRIER_REASONS.IMPORT);
  assert.equal(committed.activationOrigin, PROFILE_ACTIVATION_ORIGINS.IMPORT);
  assert.equal(committed.storeEffect, 'NEW_VERSION');
  assert.equal(committed.progressionCalls, 0);
  assert.equal(s.spy.calls, 0);
  assert.equal(committed.profileId, PROFILE_ID);
  assert.equal(committed.targetVersionId, 'imported-v3');
  assert.equal(committed.learningEpoch, 1);
  assert.equal(committed.activation.status, 'PUBLISHED');
  assert.equal(committed.activation.command.origin, PROFILE_ACTIVATION_ORIGINS.IMPORT);
  assert.equal(committed.activation.command.versionId, 'imported-v3');
  assert.equal(committed.versionMutationViolation, null);
  assert.equal(committed.physicalStateUnchanged, true);
  assert.equal(committed.oldGeneration.status, PROFILE_GENERATION_STATUSES.CANCELLED_BY_PROFILE_CHANGE);
  assert.equal(s.store.getVersion('imported-v3').parentVersionId, 'v1');
  assert.equal(s.store.getVersion('imported-v3').provenance.origin, PROFILE_VALUE_ORIGINS.IMPORTED);
  assert.equal(
    Object.values(s.store.getVersion('imported-v3').evidenceByParameter)
      .every((entry) => entry.origin !== PROFILE_VALUE_ORIGINS.LEARNED),
    true,
  );
  assert.equal(s.store.getVersion('v1').checksum, s.base.checksum);
  assert.deepEqual(
    s.store.getHistory(PROFILE_ID).map((version) => version.versionId),
    ['v1', 'imported-v3'],
  );
  assert.equal(
    s.store.listVersions(PROFILE_ID).some((version) => version.versionId === 'v2'),
    true,
  );
  const repeated = s.barrier.importProfile({
    tick: 12,
    sourceVersion,
    parentVersionId: 'v1',
    versionId: 'imported-v3',
    reason: 'IMPORTED',
  });
  assert.equal(repeated.status, PROFILE_REASONS.ALREADY_ACTIVE);
  assert.equal(repeated.duplicate, true);
  assert.equal(s.barrier.stats().committed, 1);
  assert.equal(s.barrier.stats().progressionCalls, 0);
  assert.equal(s.spy.calls, 0);
});

test('new-profile barrier performs initial activation without a generation and epoch rotation with one', () => {
  // No existing generation -> first activation is INITIAL_ACTIVATION, epoch unchanged.
  {
    const store = newStore();
    const fleet = defaultFleet();
    const activation = createActivationController({
      engineVersion: ENGINE,
      registry: fleet.registry,
    });
    const host = createHost(store, activation, { profileId: null, activeVersionId: null, initialSegment: false });
    const barrier = createProfileBarrier({
      store,
      activation,
      segments: host.segments,
      physical: host.physical,
      jobs: host.jobs,
      engineVersion: ENGINE,
      progression: { calls: 0 },
    });
    const initial = barrier.createNewProfile({
      tick: 10,
      profileId: 'profile-new',
      versionId: 'new-v1',
      reason: 'NEW_PROFILE',
    });
    assert.equal(initial.ok, true);
    assert.equal(initial.status, 'INITIAL_ACTIVATION');
    assert.equal(initial.initial, true);
    assert.equal(initial.learningEpoch, 0);
    assert.equal(initial.progressionCalls, 0);
    assert.equal(initial.storeEffect, 'NEW_BASE_VERSION');
    assert.equal(initial.provenance, PROFILE_BARRIER_PATHS.NEW_PROFILE);
    assert.equal(initial.barrierReason, PROFILE_BARRIER_REASONS.NEW_PROFILE);
    assert.equal(initial.activationOrigin, PROFILE_ACTIVATION_ORIGINS.MANUAL_TUNING);
    assert.equal(initial.activation.status, 'PUBLISHED');
    assert.equal(initial.activation.command.activateAtTick, 11);
    assert.equal(initial.activation.command.versionId, 'new-v1');
    assert.equal(initial.activation.command.origin, PROFILE_ACTIVATION_ORIGINS.MANUAL_TUNING);
    assert.equal(initial.oldGeneration, null);
    assert.equal(initial.closedSegment, null);
    assert.equal(initial.openedSegment, null);
    assert.equal(host.segmentCalls.close.length, 0);
    assert.equal(host.jobCalls.length, 0);
    assert.equal(barrier.getState().profileId, 'profile-new');
    assert.equal(barrier.getState().baseVersionId, 'new-v1');
    assert.equal(barrier.getState().activeVersionId, 'new-v1');
    assert.equal(barrier.getState().learningEpoch, 0);
    assert.equal(barrier.stats().initialActivation, 1);
    assert.equal(barrier.stats().pendingCreated, 0);
    assert.equal(store.getVersion('new-v1').provenance.origin, PROFILE_VALUE_ORIGINS.BASE);
    assert.equal(verifyProfileVersionChecksum(store.getVersion('new-v1')).ok, true);
    assert.equal(Object.keys(store.getVersion('new-v1').parameters).length, V1_PARAMETER_KEYS.length);
  }
  // Existing generation -> NEW_PROFILE barrier rotates epoch and leaves old history untouched.
  {
    const store = newStore();
    const base = createBaseVersion(store);
    const head = store.derive(manualDelta(base, { profileVersionId: 'v2' })).version;
    const oldHistory = store.listVersions(PROFILE_ID);
    const fleet = defaultFleet();
    const activation = createActivationController({
      engineVersion: ENGINE,
      registry: fleet.registry,
    });
    const host = createHost(store, activation, { profileId: PROFILE_ID, activeVersionId: 'v2' });
    const spy = {
      calls: 0,
      loseProgress() { this.calls += 1; return 0; },
    };
    const barrier = createProfileBarrier({
      store,
      activation,
      segments: host.segments,
      physical: host.physical,
      jobs: host.jobs,
      engineVersion: ENGINE,
      profileId: PROFILE_ID,
      baseVersionId: 'v2',
      activeVersionId: 'v2',
      learningEpoch: 0,
      progression: spy,
    });
    const pending = barrier.createNewProfile({
      tick: 10,
      profileId: 'profile-new',
      versionId: 'new-v1',
      reason: 'NEW_PROFILE',
    });
    assert.equal(pending.status, 'PENDING');
    assert.equal(pending.path, PROFILE_BARRIER_PATHS.NEW_PROFILE);
    assert.equal(pending.barrierReason, PROFILE_BARRIER_REASONS.NEW_PROFILE);
    const committed = barrier.createNewProfile({
      tick: 11,
      profileId: 'profile-new',
      versionId: 'new-v1',
      reason: 'NEW_PROFILE',
    });
    assert.equal(committed.status, 'COMMITTED');
    assert.equal(committed.profileId, 'profile-new');
    assert.equal(committed.targetVersionId, 'new-v1');
    assert.equal(committed.previousProfileId, PROFILE_ID);
    assert.equal(committed.learningEpoch, 1);
    assert.equal(committed.activationOrigin, PROFILE_ACTIVATION_ORIGINS.MANUAL_TUNING);
    assert.equal(committed.storeEffect, 'NEW_BASE_VERSION');
    assert.equal(committed.progressionCalls, 0);
    assert.equal(spy.calls, 0);
    assert.equal(committed.openedSegment.profileId, 'profile-new');
    assert.equal(committed.openedSegment.learningEpoch, 1);
    assert.equal(committed.openedSegment.baseVersionId, 'new-v1');
    assert.equal(committed.oldGeneration.profileId, PROFILE_ID);
    assert.equal(committed.oldGeneration.status, PROFILE_GENERATION_STATUSES.CANCELLED_BY_PROFILE_CHANGE);
    assert.equal(committed.activation.command.origin, PROFILE_ACTIVATION_ORIGINS.MANUAL_TUNING);
    assert.equal(committed.activation.command.profileId, 'profile-new');
    assert.deepEqual(store.listVersions(PROFILE_ID), oldHistory);
    assert.equal(store.getVersion('new-v1').profileId, 'profile-new');
    assert.equal(store.getVersion('new-v1').parentVersionId, null);
    assert.equal(store.getVersion('new-v1').provenance.origin, PROFILE_VALUE_ORIGINS.BASE);
    assert.equal(verifyProfileVersionChecksum(store.getVersion('new-v1')).ok, true);
    assert.equal(head.versionId, 'v2');
  }
});

test('reset-style barrier targets the base version without progression calls or history change', () => {
  const s = setupBarrierScenario();
  const beforeHistory = s.store.listVersions(PROFILE_ID);
  const pending = s.barrier.resetStyle({ tick: 10 });
  assert.equal(pending.status, 'PENDING');
  assert.equal(pending.path, PROFILE_BARRIER_PATHS.RESET_STYLE);
  assert.equal(pending.provenance, PROFILE_BARRIER_PATHS.RESET_STYLE);
  assert.equal(pending.barrierReason, PROFILE_BARRIER_REASONS.RESTORE);
  assert.equal(pending.activationOrigin, PROFILE_ACTIVATION_ORIGINS.RESTORE);
  assert.equal(pending.storeEffect, 'NONE');
  assert.equal(pending.progressionCalls, 0);
  assert.equal(s.spy.calls, 0);
  const committed = s.barrier.resetStyle({ tick: 11 });
  assert.equal(committed.status, 'COMMITTED');
  assert.equal(committed.path, PROFILE_BARRIER_PATHS.RESET_STYLE);
  assert.equal(committed.provenance, PROFILE_BARRIER_PATHS.RESET_STYLE);
  assert.equal(committed.barrierReason, PROFILE_BARRIER_REASONS.RESTORE);
  assert.equal(committed.activationOrigin, PROFILE_ACTIVATION_ORIGINS.RESTORE);
  assert.equal(committed.targetVersionId, 'v1');
  assert.equal(committed.storeEffect, 'NONE');
  assert.equal(committed.progressionCalls, 0);
  assert.equal(s.spy.calls, 0);
  assert.equal(committed.learningEpoch, 1);
  assert.equal(committed.activation.command.origin, PROFILE_ACTIVATION_ORIGINS.RESTORE);
  assert.equal(committed.activation.command.versionId, 'v1');
  assert.deepEqual(s.store.listVersions(PROFILE_ID), beforeHistory);
  assert.equal(s.store.getVersion('v1').checksum, s.base.checksum);
  assert.equal(s.store.getVersion('v2').checksum, s.head.checksum);
  assert.equal(committed.storeEffect, 'NONE');
  const state = s.barrier.getState();
  assert.equal(state.baseVersionId, 'v1');
  assert.equal(state.activeVersionId, 'v1');
  assert.equal(s.barrier.stats().committed, 1);
  assert.equal(s.barrier.stats().progressionCalls, 0);
  assert.equal(s.spy.calls, 0);
});

test('barrier refuses profile switches without host pinning and epoch requests without a generation', () => {
  const store = newStore();
  const base = createBaseVersion(store);
  const otherBase = store.createBase({
    profileId: OTHER_PROFILE,
    versionId: 'other-v1',
    reason: 'BASE',
  });
  assert.equal(otherBase.ok, true);
  const fleet = defaultFleet();
  const activation = createActivationController({
    engineVersion: ENGINE,
    registry: fleet.registry,
    profileId: PROFILE_ID,
    initialTarget: { profileId: PROFILE_ID, versionId: 'v1' },
    initialTick: 0,
  });
  const host = createHost(store, activation, { profileId: PROFILE_ID, activeVersionId: 'v1' });
  const barrier = createProfileBarrier({
    store,
    activation,
    segments: host.segments,
    physical: host.physical,
    jobs: host.jobs,
    engineVersion: ENGINE,
    profileId: PROFILE_ID,
    baseVersionId: 'v1',
    activeVersionId: 'v1',
    learningEpoch: 0,
  });
  const beforeVersions = store.listVersions();
  const beforeStats = store.stats();
  const switchResult = barrier.restore({ tick: 10, profileId: OTHER_PROFILE, versionId: 'other-v1' });
  assert.equal(switchResult.ok, false);
  assert.equal(switchResult.code, PROFILE_REASONS.HOST_PINNED_BARRIER_REQUIRED);
  assert.equal(switchResult.noBarrier, true);
  assert.equal(barrier.getState().pending, false);
  assert.equal(barrier.getState().profileId, PROFILE_ID);
  assert.equal(host.segmentCalls.close.length, 0);
  assert.equal(host.jobCalls.length, 0);
  assert.equal(activation.stats().published, 0);
  assert.deepEqual(store.listVersions(), beforeVersions);
  assert.equal(store.stats().versions, beforeStats.versions);
  assert.equal(base.versionId, 'v1');

  const emptyStore = newStore();
  createBaseVersion(emptyStore);
  const emptyFleet = defaultFleet();
  const emptyActivation = createActivationController({ engineVersion: ENGINE, registry: emptyFleet.registry });
  const emptyHost = createHost(emptyStore, emptyActivation, { profileId: null, activeVersionId: null, initialSegment: false });
  const emptyBarrier = createProfileBarrier({
    store: emptyStore,
    activation: emptyActivation,
    segments: emptyHost.segments,
    physical: emptyHost.physical,
    jobs: emptyHost.jobs,
    engineVersion: ENGINE,
  });
  const restoreNoGeneration = emptyBarrier.restore({ tick: 10, profileId: PROFILE_ID, versionId: 'v1' });
  assert.equal(restoreNoGeneration.code, PROFILE_REASONS.BASE_NOT_FOUND);
  const resetNoGeneration = emptyBarrier.resetStyle({ tick: 10, profileId: PROFILE_ID });
  assert.equal(resetNoGeneration.code, PROFILE_REASONS.BASE_NOT_FOUND);
  const importNoGeneration = emptyBarrier.importProfile({
    tick: 10,
    profileId: PROFILE_ID,
    parentVersionId: 'v1',
    versionId: 'imported-x',
    parameters: { speed_delta_urban: 3 },
  });
  assert.equal(importNoGeneration.code, PROFILE_REASONS.BASE_NOT_FOUND);
  assert.equal(emptyStore.stats().versions, 1);
  assert.equal(emptyStore.getVersion('imported-x'), null);
  assert.equal(emptyHost.segmentCalls.close.length, 0);
  assert.equal(emptyActivation.stats().published, 0);
  assert.equal(emptyBarrier.stats().pendingCreated, 0);
});

test('barrier reports failures after publication without silently rolling back the published activation', () => {
  const s1 = setupBarrierScenario({ hostOptions: { cancelThrows: true } });
  assert.equal(s1.barrier.restore({ tick: 10, versionId: 'v1' }).status, 'PENDING');
  const cancelFail = s1.barrier.restore({ tick: 11, versionId: 'v1' });
  assert.equal(cancelFail.ok, false);
  assert.equal(cancelFail.status, 'FAILED');
  assert.equal(cancelFail.failedAfterPublication, true);
  assert.equal(cancelFail.code, PROFILE_REASONS.CANCEL_JOBS_FAILED);
  assert.equal(cancelFail.activation.status, 'PUBLISHED');
  assert.equal(cancelFail.activation.command.status, 'PENDING');
  assert.equal(cancelFail.activation.command.versionId, 'v1');
  assert.equal(cancelFail.rolledBack, false);
  assert.equal(cancelFail.rollbackExact, false);
  assert.equal(cancelFail.openedSegment, null);
  assert.equal(cancelFail.closedSegment.segmentId, 'segment-0');
  assert.equal(cancelFail.oldGenerationMarked, false);
  assert.equal(cancelFail.learningEpoch, 0);
  assert.equal(cancelFail.baseVersionId, 'v2');
  assert.equal(cancelFail.progressionCalls, 0);
  assert.equal(s1.spy.calls, 0);
  assert.equal(s1.barrier.getState().learningEpoch, 0);
  assert.equal(s1.barrier.getState().baseVersionId, 'v2');
  assert.equal(s1.barrier.getState().pending, false);
  assert.equal(s1.barrier.getLastBarrier().status, 'FAILED');
  assert.equal(s1.activation.getPendingCommand().versionId, 'v1');
  assert.equal(s1.activation.applyAt(12).status, 'APPLIED');
  assert.equal(s1.fleet.state('taxi-1').appliedProfileVersion, 'v1');

  const s2 = setupBarrierScenario({ hostOptions: { openFails: true } });
  assert.equal(s2.barrier.restore({ tick: 10, versionId: 'v1' }).status, 'PENDING');
  const openFail = s2.barrier.restore({ tick: 11, versionId: 'v1' });
  assert.equal(openFail.ok, false);
  assert.equal(openFail.status, 'FAILED');
  assert.equal(openFail.failedAfterPublication, true);
  assert.equal(openFail.code, PROFILE_REASONS.SEGMENT_OPEN_FAILED);
  assert.equal(openFail.activation.status, 'PUBLISHED');
  assert.equal(openFail.cancelled, 2);
  assert.equal(openFail.cancelledJobs, 2);
  assert.equal(openFail.oldGenerationMarked, true);
  assert.equal(openFail.oldGenerationStatus, PROFILE_GENERATION_STATUSES.CANCELLED_BY_PROFILE_CHANGE);
  assert.equal(openFail.openedSegment, null);
  assert.equal(openFail.rolledBack, false);
  assert.equal(openFail.learningEpoch, 0);
  assert.equal(openFail.baseVersionId, 'v2');
  assert.equal(openFail.progressionCalls, 0);
  assert.equal(s2.barrier.getState().learningEpoch, 0);
  assert.equal(s2.barrier.getState().pending, false);
  const stale = s2.barrier.checkGeneration({ profileId: PROFILE_ID, learningEpoch: 0, baseVersionId: 'v2' });
  assert.equal(stale.status, 'STALE_JOB');
  assert.equal(stale.late, true);
});

test('barrier structural request errors throw validation errors and clear/dispose are bounded', () => {
  const s = setupBarrierScenario();
  assert.throws(
    () => s.barrier.restore(null),
    (error) => error instanceof ProfileValidationError && error.reason === PROFILE_REASONS.INVALID_REQUEST,
  );
  assert.throws(
    () => s.barrier.restore({ versionId: 'v1' }),
    (error) => error instanceof ProfileValidationError && error.reason === PROFILE_REASONS.INVALID_TICK,
  );
  assert.throws(
    () => s.barrier.requestChange({ tick: 10, path: 'BAD' }),
    (error) => error instanceof ProfileValidationError && error.reason === PROFILE_REASONS.INVALID_REQUEST,
  );
  assert.equal(s.barrier.stats().progressionCalls, 0);
  assert.equal(s.barrier.clear().ok, true);
  assert.equal(s.barrier.getState().learningEpoch, 0);
  assert.equal(s.barrier.getState().profileId, PROFILE_ID);
  assert.equal(s.barrier.getPendingBarrier(), null);
  const disposed = s.barrier.dispose();
  assert.equal(disposed.disposed, true);
  assert.equal(s.barrier.dispose().disposed, true);
  assert.equal(s.barrier.getState().disposed, true);
  assert.equal(s.barrier.restore({ tick: 10, versionId: 'v1' }).code, PROFILE_REASONS.DISPOSED);
  assert.equal(s.barrier.getPendingBarrier(), null);
  assert.deepEqual(s.barrier.listBarriers(), []);
  assert.equal(s.barrier.getCurrentGeneration(), null);
  assert.equal(s.barrier.stats().progressionCalls, 0);
  assert.equal(s.spy.calls, 0);
});

test('full profile, learning composition, activation and barrier scenario replays deterministically', () => {
  const run = () => {
    const store = newStore();
    const base = createBaseVersion(store);
    const composed = composeLearningDelta({
      baseVersion: base,
      candidates: [{
        key: 'speed_delta_urban',
        oldValue: 0,
        estimate: 4,
        quality: 1,
        effectiveEpisodeCount: 3,
        distinctEpisodeCount: 3,
        recency: 1,
        confidenceState: 'OBSERVED',
        episodes: [
          { opportunityId: 'opp-1', occurrence: 0, observedTicks: 120, ageSeconds: 120 },
          { opportunityId: 'opp-2', occurrence: 0, observedTicks: 60, ageSeconds: 240 },
        ],
      }],
      segmentId: 'segment-run-1',
      interventionId: 'intervention-run-1',
      reason: 'LEARNED_SPEED',
      profileVersionId: 'v2',
    });
    assert.equal(composed.ok, true);
    const learned = store.derive({ ...composed.delta, createdAt: 'audit', createdTick: 7 });
    assert.equal(learned.ok, true);
    const fleet = defaultFleet();
    const activation = createActivationController({
      engineVersion: ENGINE,
      registry: fleet.registry,
      profileId: PROFILE_ID,
      initialTarget: { profileId: PROFILE_ID, versionId: 'v2' },
      initialTick: 6,
    });
    const host = createHost(store, activation, {
      profileId: PROFILE_ID,
      activeVersionId: 'v2',
      physicalState: { vehicles: { 'taxi-1': { x: 1, z: 2, speed: 3 } } },
    });
    const barrier = createProfileBarrier({
      store,
      activation,
      segments: host.segments,
      physical: host.physical,
      jobs: host.jobs,
      engineVersion: ENGINE,
      profileId: PROFILE_ID,
      baseVersionId: 'v2',
      activeVersionId: 'v2',
      learningEpoch: 0,
    });
    const pending = barrier.restore({ tick: 10, versionId: 'v1' });
    const committed = barrier.restore({ tick: 11, versionId: 'v1' });
    const applied = activation.applyAt(12);
    const blend = blendProfileUpdate({
      key: 'speed_delta_urban',
      oldValue: 0,
      estimate: 4,
      quality: 1,
      effectiveEpisodeCount: 3,
      distinctEpisodeCount: 3,
      recency: 1,
      episodes: [{ opportunityId: 'opp-1', occurrence: 0 }],
      confidenceState: 'OBSERVED',
    });
    return {
      baseChecksum: base.checksum,
      learnedChecksum: learned.version.checksum,
      learnedVersion: learned.version,
      blend,
      pending,
      committed,
      applied,
      fleetStates: {
        'taxi-1': fleet.state('taxi-1'),
        'taxi-2': fleet.state('taxi-2'),
        'civil-1': fleet.state('civil-1'),
      },
      storeStats: store.stats(),
      barrierStats: barrier.stats(),
      activationStats: activation.stats(),
      segments: host.segmentCalls,
      jobs: host.jobCalls,
    };
  };
  const first = assertDeterministic(run, 'profiles scenario');
  assert.equal(first.pending.status, 'PENDING');
  assert.equal(first.committed.status, 'COMMITTED');
  assert.equal(first.applied.status, 'APPLIED');
  assert.equal(verifyProfileVersionChecksum(first.learnedVersion).ok, true);
  assertCanonicalEqual(canonicalClone(first), first);
});
