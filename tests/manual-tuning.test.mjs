/**
 * Deterministic tests for PBI 298: MANUAL_TUNING slider drafts bound to a base
 * profile version, atomic no-evidence delta validation, immutable version
 * creation through the shared store and learning-epoch barrier, cancel/zero
 * difference/stale-base refusals, and zero XP/mission/evidence side effects.
 *
 * No DOM, renderer, wall clock, timers or unseeded randomness are used.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  PROFILE_BARRIER_STATUSES,
  PROFILE_GENERATION_STATUSES,
  PROFILE_REASONS,
  PROFILE_SOURCE_CATEGORIES,
  PROFILE_VALUE_ORIGINS,
  ProfileValidationError,
  createActivationController,
  createProfileBarrier,
  createProfileStore,
  validateProfileDelta,
  verifyProfileVersionChecksum,
} from '../src/sim/profiles.js';
import { createEvidenceLedger } from '../src/sim/evidence.js';
import { getParameter, V1_PARAMETER_KEYS } from '../src/sim/parameters.js';
import {
  MANUAL_TUNING_DRAFT_STATES,
  MANUAL_TUNING_LIMITS,
  MANUAL_TUNING_REASONS,
  MANUAL_TUNING_STATUSES,
  MANUAL_TUNING_TICK_HZ,
  MANUAL_TUNING_VALIDATOR,
  MANUAL_TUNING_VERSION,
  bindManualTuningDraft,
  buildManualTuningDelta,
  cancelManualTuningDraft,
  createManualTuningController,
  resetManualTuningValue,
  setManualTuningValue,
  updateManualTuningDraft,
  validateManualTuningDraft,
  validateManualTuningValue,
} from '../src/sim/manual-tuning.js';
import {
  assertCanonicalEqual,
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

function assertZeroSideEffects(result) {
  assert.equal(result.xpGranted, 0);
  assert.equal(result.xpDelta, 0);
  assert.equal(result.missionsCompleted, 0);
  assert.equal(result.learningJobsCreated, 0);
  assert.equal(result.evidenceWrites, 0);
  assert.equal(result.observationEntries, 0);
  assert.equal(result.progressionCalls, 0);
}

function assertNoObservations(value, path = 'value') {
  if (value === null || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      assertNoObservations(value[index], `${path}[${index}]`);
    }
    return;
  }
  for (const key of Object.keys(value)) {
    assert.notEqual(key, 'observations', `${path} must not contain observations`);
    assert.notEqual(key, 'observationCount', `${path} must not contain observationCount`);
    assert.notEqual(key, 'observedValues', `${path} must not contain observedValues`);
    assertNoObservations(value[key], `${path}.${key}`);
  }
}

function newStore(options = {}) {
  return createProfileStore({
    engineVersion: options.engineVersion ?? ENGINE,
    validateDelta: options.validateDelta ?? validateProfileDelta,
    ...(options.limits ? { limits: options.limits } : {}),
  });
}

function newBase(store, overrides = {}) {
  const result = store.createBase({
    profileId: PROFILE_ID,
    versionId: 'v1',
    reason: 'BASE',
    ...overrides,
  });
  assert.equal(result.ok, true, `createBase failed: ${result.code}`);
  return result.version;
}

/* -------------------------------------------------------------------------- */
/* Mock fleet/barrier host ports (same contract as profiles.test.mjs)        */
/* -------------------------------------------------------------------------- */

function createMockFleet(vehicles) {
  const states = new Map();
  for (const vehicle of vehicles) {
    states.set(vehicle.vehicleId, {
      tick: vehicle.tick ?? 0,
      controlMode: vehicle.controlMode ?? 'AUTO',
      appliedProfileVersion: vehicle.appliedProfileVersion ?? 'v1',
    });
  }
  const registry = {
    list() {
      return [...states.keys()].sort().map((vehicleId) => ({ vehicleId }));
    },
    state(vehicleId) {
      const state = states.get(vehicleId);
      return state ? { ...state } : undefined;
    },
    updateState(vehicleId, patch) {
      const state = states.get(vehicleId);
      if (!state) throw new Error('missing vehicle');
      for (const key of Object.keys(patch)) {
        if (key !== 'tick' && key !== 'controlMode' && key !== 'appliedProfileVersion') {
          throw new Error(`unknown patch field ${key}`);
        }
      }
      if (patch.tick < state.tick) throw new Error('stale tick');
      const next = { ...state, ...patch };
      states.set(vehicleId, next);
      return { ...next };
    },
  };
  return {
    registry,
    states,
    state: (vehicleId) => states.get(vehicleId),
  };
}

function defaultFleet() {
  return createMockFleet([
    { vehicleId: 'taxi-1', tick: 5, controlMode: 'AUTO', appliedProfileVersion: 'v1' },
    { vehicleId: 'taxi-2', tick: 4, controlMode: 'LEARNING', appliedProfileVersion: 'v1' },
    { vehicleId: 'civil-1', tick: 6, controlMode: 'MANUAL', appliedProfileVersion: 'v1' },
  ]);
}

function createMockHost(options = {}) {
  const profileId = options.profileId ?? PROFILE_ID;
  const learningEpoch = options.learningEpoch ?? 0;
  const baseVersionId = options.baseVersionId ?? 'v1';
  const physicalState = options.physicalState ?? {
    vehicles: { 'taxi-1': { x: 1, z: 2, speed: 3, heading: 0.5 } },
  };
  let currentSegment = options.initialSegment === false
    ? null
    : {
        segmentId: options.initialSegmentId ?? 'segment-0',
        profileId,
        learningEpoch,
        baseVersionId,
        state: 'OPEN',
      };
  let segmentSequence = 0;
  const segmentCalls = { current: 0, close: [], reopen: [], open: [] };
  const jobCalls = [];

  const segments = {
    current() {
      segmentCalls.current += 1;
      return currentSegment ? copy(currentSegment) : null;
    },
    close(context) {
      segmentCalls.close.push(copy(context));
      if (options.closeThrows) throw new Error('close boom');
      if (options.closeReceipt) return copy(options.closeReceipt);
      currentSegment = null;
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
    getCurrentSegment: () => (currentSegment ? copy(currentSegment) : null),
  };
}

function setupScenario(options = {}) {
  const store = options.store ?? newStore();
  const base = options.base ?? newBase(store);
  const fleet = options.fleet ?? defaultFleet();
  const activation = createActivationController({
    engineVersion: ENGINE,
    registry: fleet.registry,
    profileId: PROFILE_ID,
    initialTarget: { profileId: PROFILE_ID, versionId: base.versionId },
    initialTick: options.initialTick ?? 6,
  });
  const host = createMockHost({
    profileId: PROFILE_ID,
    baseVersionId: base.versionId,
    learningEpoch: options.learningEpoch ?? 0,
    ...(options.hostOptions ?? {}),
  });
  const barrier = createProfileBarrier({
    store,
    activation,
    segments: host.segments,
    physical: host.physical,
    jobs: host.jobs,
    engineVersion: ENGINE,
    profileId: PROFILE_ID,
    baseVersionId: base.versionId,
    activeVersionId: base.versionId,
    learningEpoch: options.learningEpoch ?? 0,
    maxHistory: options.maxHistory ?? 16,
  });
  const controller = createManualTuningController({
    store,
    barrier,
    ...(options.controllerOptions ?? {}),
  });
  return { store, base, fleet, activation, host, barrier, controller };
}

/* -------------------------------------------------------------------------- */
/* Draft binding and catalog value validation                                 */
/* -------------------------------------------------------------------------- */

test('draft binding is immutable, deterministic, bound to baseVersionId and writes nothing', () => {
  const store = newStore();
  const base = newBase(store);
  const statsBefore = store.stats();

  const bound = bindManualTuningDraft({
    baseVersion: base,
    values: { speed_delta_urban: 2 },
  });
  assert.equal(bound.ok, true);
  assert.equal(bound.status, MANUAL_TUNING_STATUSES.DRAFT);
  assert.equal(bound.accepted, true);
  assert.equal(bound.code, null);
  assertZeroSideEffects(bound);
  assert.equal(bound.storeEffect, 'NONE');
  assert.equal(bound.versionCreated, false);
  assert.equal(bound.epochInvalidated, false);
  assert.equal(bound.baseVersionId, 'v1');
  assert.equal(bound.baseChecksum, base.checksum);
  assert.equal(bound.draftId, `manual-draft:${bound.draftId.split(':')[1]}`);
  const draft = bound.draft;
  assertFrozenDeep(draft);
  assert.equal(draft.version, MANUAL_TUNING_VERSION);
  assert.equal(draft.kind, 'MANUAL_TUNING_DRAFT');
  assert.equal(draft.origin, PROFILE_VALUE_ORIGINS.MANUAL_TUNING);
  assert.equal(draft.state, MANUAL_TUNING_DRAFT_STATES.DRAFT);
  assert.equal(draft.profileId, PROFILE_ID);
  assert.equal(draft.baseVersionId, 'v1');
  assert.equal(draft.baseChecksum, base.checksum);
  assert.deepEqual(draft.baseParameters, base.parameters);
  assert.equal(draft.values.speed_delta_urban, 2);
  assert.equal(draft.revision, 0);
  assert.equal(MANUAL_TUNING_TICK_HZ, 120);
  assert.equal(MANUAL_TUNING_VALIDATOR.contract, 'manual-tuning-v1');
  assert.equal(MANUAL_TUNING_LIMITS.maxValues, V1_PARAMETER_KEYS.length);
  assert.equal(bound.changeCount, 1);
  assert.equal(bound.hasDifferences, true);
  assert.deepEqual(store.stats(), statsBefore);
  assert.equal(store.getVersion('v1').checksum, base.checksum);

  const updated = setManualTuningValue(draft, 'following_min_gap', 4.5);
  assert.equal(updated.ok, true);
  assert.equal(updated.status, MANUAL_TUNING_STATUSES.DRAFT);
  assert.equal(updated.draft.revision, 1);
  assert.equal(updated.draft.values.following_min_gap, 4.5);
  assert.equal(updated.changeCount, 2);
  assertFrozenDeep(updated);
  assert.equal(Object.prototype.hasOwnProperty.call(draft.values, 'following_min_gap'), false);
  assert.equal(draft.revision, 0);
  assert.equal(updated.draft.baseVersionId, 'v1');

  const multi = updateManualTuningDraft(updated.draft, { following_min_gap: 5, comfort_deceleration: 2.25 });
  assert.equal(multi.ok, true);
  assert.equal(multi.draft.revision, 2);
  assert.equal(multi.draft.values.following_min_gap, 5);
  assert.equal(multi.draft.values.comfort_deceleration, 2.25);
  assert.equal(updated.draft.values.following_min_gap, 4.5);

  const reset = resetManualTuningValue(multi.draft, 'following_min_gap');
  assert.equal(reset.ok, true);
  assert.equal(reset.draft.revision, 3);
  assert.equal(Object.prototype.hasOwnProperty.call(reset.draft.values, 'following_min_gap'), false);
  const resetMissing = resetManualTuningValue(reset.draft, 'following_min_gap');
  assert.equal(resetMissing.ok, true);
  assert.equal(resetMissing.duplicate, true);
  assert.equal(resetMissing.draft.revision, 3);

  const repeated = bindManualTuningDraft({ baseVersion: base, values: { speed_delta_urban: 2 } });
  assertCanonicalEqual(canonicalClone(repeated), canonicalClone(bound));
  assert.equal(repeated.draft.draftId, bound.draft.draftId);
  assert.equal(repeated.draft.interventionId, bound.draft.interventionId);
  assert.deepEqual(store.stats(), statsBefore);

  const validValue = validateManualTuningValue('speed_delta_urban', 2);
  assert.equal(validValue.ok, true);
  assert.equal(validValue.unit, getParameter('speed_delta_urban').unit);
  assert.equal(validValue.min, getParameter('speed_delta_urban').min);
  assert.equal(validValue.max, getParameter('speed_delta_urban').max);
  assertZeroSideEffects(validValue);
  assert.equal(validateManualTuningValue('speed_delta_urban', Number.NaN).code, PROFILE_REASONS.VALUE_NOT_FINITE);
  assert.equal(validateManualTuningValue('speed_delta_urban', Number.POSITIVE_INFINITY).code, PROFILE_REASONS.VALUE_NOT_FINITE);
  assert.equal(validateManualTuningValue('speed_delta_urban', 999).code, PROFILE_REASONS.VALUE_OUT_OF_RANGE);
  assert.equal(validateManualTuningValue('speed_delta_arterial', 1).code, PROFILE_REASONS.KEY_EXTENSION_STAGE);
  assert.equal(validateManualTuningValue('not_a_key', 1).code, PROFILE_REASONS.KEY_UNKNOWN);

  const forgedUnknown = bindManualTuningDraft({
    baseVersion: base,
    values: { speed_delta_urban: 2 },
    observations: [],
  });
  assert.equal(forgedUnknown.ok, false);
  assert.equal(forgedUnknown.code, PROFILE_REASONS.UNKNOWN_FIELD);
  const tamperedBase = { ...copy(base), parameters: { ...copy(base.parameters), speed_delta_urban: 4 } };
  const rejectedBase = bindManualTuningDraft({ baseVersion: tamperedBase, values: {} });
  assert.equal(rejectedBase.ok, false);
  assert.equal(rejectedBase.code, PROFILE_REASONS.CHECKSUM_MISMATCH);
  assert.deepEqual(store.stats(), statsBefore);
});

/* -------------------------------------------------------------------------- */
/* Pure delta validation                                                      */
/* -------------------------------------------------------------------------- */

test('valid draft builds atomic MANUAL_TUNING delta with canonical units and no evidence/observations', () => {
  const store = newStore();
  const base = newBase(store);
  const bound = bindManualTuningDraft({
    baseVersion: base,
    values: {
      speed_delta_urban: 2,
      comfort_deceleration: 2.25,
      curve_lateral_accel: getParameter('curve_lateral_accel').max,
    },
  });
  assert.equal(bound.ok, true);
  const validation = validateManualTuningDraft(bound.draft);
  assert.equal(validation.ok, true);
  assert.equal(validation.status, MANUAL_TUNING_STATUSES.VALID);
  assert.equal(validation.valid, true);
  assert.equal(validation.accepted, true);
  assert.equal(validation.code, null);
  assertZeroSideEffects(validation);
  assert.equal(validation.storeEffect, 'NONE');
  assert.equal(validation.versionCreated, false);
  assert.equal(validation.epochInvalidated, false);
  assert.equal(validation.origin, PROFILE_VALUE_ORIGINS.MANUAL_TUNING);
  assert.equal(validation.operation, 'MANUAL_TUNING');
  assert.equal(validation.provenance, 'MANUAL_TUNING');
  assert.equal(validation.interventionId, bound.draft.interventionId);
  assert.equal(validation.requestedVersionId, null);
  assert.equal(validation.changeCount, 3);
  const delta = validation.delta;
  assertFrozenDeep(delta);
  assert.equal(delta.baseVersionId, 'v1');
  assert.equal(delta.profileId, PROFILE_ID);
  assert.equal(delta.origin, PROFILE_VALUE_ORIGINS.MANUAL_TUNING);
  assert.equal(delta.operation, 'MANUAL_TUNING');
  assert.deepEqual(delta.validator, MANUAL_TUNING_VALIDATOR);
  assert.equal(delta.reason, 'MANUAL_TUNING');
  assert.equal(delta.interventionId, bound.draft.interventionId);
  assert.equal(delta.schemaVersion, 1);
  assert.equal(delta.catalogVersion, 1);
  assert.equal(delta.units, 'SI');
  const expectedKeys = [
    'speed_delta_urban',
    'curve_lateral_accel',
    'comfort_deceleration',
  ];
  assert.deepEqual(
    delta.changes.map((change) => change.key),
    expectedKeys,
  );
  for (const change of delta.changes) {
    const definition = getParameter(change.key);
    assert.equal(change.unit, definition.unit);
    assert.equal(change.oldValue, base.parameters[change.key]);
    assert.equal(change.newValue, bound.draft.values[change.key]);
    assert.equal(change.origin, PROFILE_VALUE_ORIGINS.MANUAL_TUNING);
    assert.equal(change.reason, 'MANUAL_TUNING');
    assert.equal(change.evidence, null);
    assert.equal(change.interventionId, bound.draft.interventionId);
    assert.equal(Object.prototype.hasOwnProperty.call(change, 'observations'), false);
  }
  assertNoObservations(delta);
  assert.equal(validation.changes, delta.changes);
  assert.equal(buildManualTuningDelta(bound.draft).ok, true);
  assertCanonicalEqual(canonicalClone(buildManualTuningDelta(bound.draft)), canonicalClone(validation));
  assert.equal(store.stats().versions, 1);
  assert.equal(store.stats().interventions, 0);

  // A draft bound to a requested child id validates it against self-parent.
  const requested = bindManualTuningDraft({
    baseVersion: base,
    values: { speed_delta_urban: 3 },
    requestedVersionId: 'manual-child-1',
  });
  assert.equal(requested.ok, true);
  const requestedValidation = validateManualTuningDraft(requested.draft);
  assert.equal(requestedValidation.ok, true);
  assert.equal(requestedValidation.requestedVersionId, 'manual-child-1');
  const selfParent = bindManualTuningDraft({
    baseVersion: base,
    values: { speed_delta_urban: 3 },
    requestedVersionId: 'v1',
  });
  assert.equal(selfParent.ok, false);
  assert.equal(selfParent.code, PROFILE_REASONS.SELF_PARENT);
});

/* -------------------------------------------------------------------------- */
/* Apply + resolve: store, epoch barrier, no side effects                     */
/* -------------------------------------------------------------------------- */

test('valid apply creates MANUAL_TUNING version and resolve closes/invalidates epoch with zero side effects', () => {
  const scenario = setupScenario();
  const { store, base, fleet, host, barrier, controller } = scenario;
  const ledger = createEvidenceLedger({});
  const ledgerBefore = { stats: ledger.stats(), readModel: ledger.readModel() };

  const bound = controller.bindDraft({ values: { speed_delta_urban: 2 } });
  assert.equal(bound.ok, true);
  assert.equal(bound.draft.baseVersionId, 'v1');
  const applied = controller.applyDraft(bound.draft, { tick: 10 });
  assert.equal(applied.ok, true);
  assert.equal(applied.status, MANUAL_TUNING_STATUSES.PENDING);
  assert.equal(applied.pending, true);
  assert.equal(applied.committed, false);
  assert.equal(applied.applied, false);
  assert.equal(applied.created, true);
  assert.equal(applied.versionCreated, true);
  assert.equal(applied.epochInvalidated, false);
  assert.equal(applied.requestedAtTick, 10);
  assert.equal(applied.resolveAtTick, 11);
  assertZeroSideEffects(applied);
  const versionId = applied.versionId;
  assert.equal(typeof versionId, 'string');
  assert.notEqual(versionId, 'v1');
  assert.equal(applied.baseVersionId, 'v1');
  const version = applied.version;
  assertFrozenDeep(version);
  assertFrozenDeep(applied);
  assert.equal(verifyProfileVersionChecksum(version).ok, true);
  assert.equal(version.parentVersionId, 'v1');
  assert.equal(version.depth, 1);
  assert.equal(version.profileId, PROFILE_ID);
  assert.equal(version.engineVersion, ENGINE);
  assert.equal(version.schemaVersion, 1);
  assert.equal(version.catalogVersion, 1);
  assert.equal(version.units, 'SI');
  assert.equal(version.parameters.speed_delta_urban, 2);
  assert.equal(version.parameters.following_min_gap, base.parameters.following_min_gap);
  assert.equal(version.provenance.origin, PROFILE_VALUE_ORIGINS.MANUAL_TUNING);
  assert.equal(version.provenance.operation, 'MANUAL_TUNING');
  assert.equal(version.provenance.parentVersionId, 'v1');
  assert.equal(version.provenance.reason, 'MANUAL_TUNING');
  assert.equal(version.sourceCategory, PROFILE_SOURCE_CATEGORIES.MANUAL_TUNING);
  assert.deepEqual(version.sourceSegmentIds, []);
  assert.deepEqual(version.sourceInterventionIds, [bound.draft.interventionId]);
  assert.equal(version.delta.origin, PROFILE_VALUE_ORIGINS.MANUAL_TUNING);
  assert.equal(version.delta.baseVersionId, 'v1');
  assert.equal(version.delta.changes.length, 1);
  assert.equal(version.delta.changes[0].key, 'speed_delta_urban');
  assert.equal(version.delta.changes[0].oldValue, 0);
  assert.equal(version.delta.changes[0].newValue, 2);
  assert.equal(version.delta.changes[0].evidence, null);
  const changedEvidence = version.evidenceByParameter.speed_delta_urban;
  assert.equal(changedEvidence.origin, PROFILE_VALUE_ORIGINS.MANUAL_TUNING);
  assert.equal(changedEvidence.reason, 'MANUAL_TUNING');
  assert.equal(changedEvidence.segmentId, null);
  assert.equal(changedEvidence.interventionId, bound.draft.interventionId);
  assert.equal(changedEvidence.evidence, null);
  const unchangedEvidence = version.evidenceByParameter.following_min_gap;
  assert.equal(unchangedEvidence.origin, PROFILE_VALUE_ORIGINS.BASE);
  assert.equal(unchangedEvidence.evidence, null);
  for (const key of Object.keys(version.evidenceByParameter)) {
    assert.equal(version.evidenceByParameter[key].evidence, null);
  }
  assertNoObservations(version);
  assert.equal(store.stats().versions, 2);
  assert.equal(store.stats().interventions, 1);
  assert.equal(store.getVersion('v1').checksum, base.checksum);
  assert.deepEqual(store.getHistory(PROFILE_ID).map((entry) => entry.versionId), ['v1', versionId]);
  assert.equal(controller.getPendingApply().versionId, versionId);
  assert.equal(controller.getPendingApply().resolveAtTick, 11);
  assert.equal(barrier.getState().pending, true);
  assert.equal(barrier.getState().baseVersionId, 'v1');
  assert.equal(barrier.getState().learningEpoch, 0);
  assert.equal(host.segmentCalls.close.length, 0);
  assert.equal(host.segmentCalls.open.length, 0);
  assert.equal(host.jobCalls.length, 0);

  const early = controller.resolvePending(10);
  assert.equal(early.ok, true);
  assert.equal(early.status, MANUAL_TUNING_STATUSES.PENDING);
  assert.equal(early.early, true);
  assert.equal(barrier.getState().learningEpoch, 0);
  assert.equal(host.segmentCalls.close.length, 0);

  const resolved = controller.resolvePending(11);
  assert.equal(resolved.ok, true);
  assert.equal(resolved.status, MANUAL_TUNING_STATUSES.APPLIED);
  assert.equal(resolved.applied, true);
  assert.equal(resolved.committed, true);
  assert.equal(resolved.pending, false);
  assert.equal(resolved.created, true);
  assert.equal(resolved.versionCreated, true);
  assert.equal(resolved.epochInvalidated, true);
  assert.equal(resolved.versionId, versionId);
  assert.equal(resolved.version.checksum, version.checksum);
  assert.equal(resolved.previousLearningEpoch, 0);
  assert.equal(resolved.learningEpoch, 1);
  assert.equal(resolved.baseVersionId, 'v1');
  assert.equal(resolved.closedSegment.segmentId, 'segment-0');
  assert.equal(resolved.closeReceipt.segmentId, 'segment-0');
  assert.equal(resolved.closeReceipt.reason, 'PROFILE_CHANGE');
  assert.equal(resolved.closeReceipt.tick, 11);
  assert.equal(resolved.openedSegment.segmentId, 'segment-1');
  assert.equal(resolved.openedSegment.learningEpoch, 1);
  assert.equal(resolved.openedSegment.baseVersionId, versionId);
  assert.equal(resolved.oldGenerationMarked, true);
  assert.equal(resolved.oldGenerationStatus, PROFILE_GENERATION_STATUSES.CANCELLED_BY_PROFILE_CHANGE);
  assert.equal(resolved.oldGeneration.baseVersionId, 'v1');
  assert.equal(resolved.oldGeneration.learningEpoch, 0);
  assert.equal(resolved.cancelledJobs, 2);
  assert.equal(resolved.activation.status, 'PUBLISHED');
  assert.equal(resolved.activation.accepted, true);
  assert.equal(resolved.activation.command.status, 'PENDING');
  assert.equal(resolved.activation.command.profileId, PROFILE_ID);
  assert.equal(resolved.activation.command.versionId, versionId);
  assert.equal(resolved.activation.command.activateAtTick, 12);
  assert.equal(resolved.physicalStateUnchanged, true);
  assert.deepEqual(resolved.violations, []);
  assertZeroSideEffects(resolved);
  assertFrozenDeep(resolved);
  assertNoObservations(resolved);

  assert.equal(barrier.getState().pending, false);
  assert.equal(barrier.getState().baseVersionId, versionId);
  assert.equal(barrier.getState().activeVersionId, versionId);
  assert.equal(barrier.getState().learningEpoch, 1);
  assert.equal(controller.getPendingApply(), null);
  assert.equal(host.segmentCalls.close.length, 1);
  const closeContext = host.segmentCalls.close[0];
  assert.equal(closeContext.segmentId, 'segment-0');
  assert.equal(closeContext.reason, 'PROFILE_CHANGE');
  assert.equal(closeContext.tick, 11);
  assert.equal(closeContext.profileId, PROFILE_ID);
  assert.equal(closeContext.learningEpoch, 0);
  assert.equal(closeContext.baseVersionId, 'v1');
  assert.equal(closeContext.targetProfileId, PROFILE_ID);
  assert.equal(closeContext.targetVersionId, versionId);
  assert.equal(host.segmentCalls.open.length, 1);
  const openContext = host.segmentCalls.open[0];
  assert.equal(openContext.tick, 11);
  assert.equal(openContext.profileId, PROFILE_ID);
  assert.equal(openContext.learningEpoch, 1);
  assert.equal(openContext.baseVersionId, versionId);
  assert.equal(host.getCurrentSegment().segmentId, 'segment-1');
  assert.equal(host.getCurrentSegment().learningEpoch, 1);
  assert.equal(host.getCurrentSegment().baseVersionId, versionId);
  assert.equal(host.jobCalls.length, 1);
  const cancelContext = host.jobCalls[0];
  assert.equal(cancelContext.profileId, PROFILE_ID);
  assert.equal(cancelContext.learningEpoch, 0);
  assert.equal(cancelContext.baseVersionId, 'v1');
  assert.equal(cancelContext.reason, 'CANCELLED_BY_PROFILE_CHANGE');
  assert.equal(cancelContext.targetProfileId, PROFILE_ID);
  assert.equal(cancelContext.targetVersionId, versionId);
  assert.equal(cancelContext.tick, 11);

  const oldGeneration = barrier.checkGeneration({ profileId: PROFILE_ID, learningEpoch: 0, baseVersionId: 'v1' });
  assert.equal(oldGeneration.ok, false);
  assert.equal(oldGeneration.status, 'STALE_JOB');
  assert.equal(oldGeneration.code, PROFILE_REASONS.STALE_GENERATION);
  assert.equal(oldGeneration.late, true);
  assert.equal(oldGeneration.noVersionCreated, true);
  const currentGeneration = barrier.checkGeneration({ profileId: PROFILE_ID, learningEpoch: 1, baseVersionId: versionId });
  assert.equal(currentGeneration.ok, true);
  assert.equal(currentGeneration.current, true);

  const secondResolve = controller.resolvePending(12);
  assert.equal(secondResolve.ok, false);
  assert.equal(secondResolve.code, MANUAL_TUNING_REASONS.NO_PENDING_APPLY);
  assertZeroSideEffects(secondResolve);
  assert.equal(host.segmentCalls.close.length, 1);
  assert.equal(host.jobCalls.length, 1);

  // Host applies the published command at the next common tick; control modes
  // and unrelated fleet state are untouched.
  const activationApplied = scenario.activation.applyAt(12);
  assert.equal(activationApplied.status, 'APPLIED');
  assert.equal(activationApplied.tick, 12);
  for (const vehicleId of ['taxi-1', 'taxi-2', 'civil-1']) {
    assert.equal(fleet.state(vehicleId).appliedProfileVersion, versionId);
    assert.equal(fleet.state(vehicleId).tick, 12);
  }
  assert.equal(fleet.state('taxi-1').controlMode, 'AUTO');
  assert.equal(fleet.state('taxi-2').controlMode, 'LEARNING');
  assert.equal(fleet.state('civil-1').controlMode, 'MANUAL');

  assert.equal(store.getVersion('v1').checksum, base.checksum);
  assert.equal(store.getVersion(versionId).checksum, version.checksum);
  assert.deepEqual(ledger.stats(), ledgerBefore.stats);
  assertCanonicalEqual(canonicalClone(ledger.readModel()), canonicalClone(ledgerBefore.readModel));
  assert.equal(controller.stats().versionsCreated, 1);
  assert.equal(controller.stats().applied, 1);
  assert.equal(controller.stats().epochInvalidations, 1);
  assert.equal(controller.stats().pendingCreated, 1);
  assert.equal(controller.stats().segmentsClosed, 1);
  assert.equal(controller.stats().jobsCancelled, 2);
  assertZeroSideEffects(controller.stats());
});

/* -------------------------------------------------------------------------- */
/* Cancel and zero differences                                                 */
/* -------------------------------------------------------------------------- */

test('cancel and zero-difference apply create no version; cancel without differences is refused', () => {
  const scenario = setupScenario();
  const { store, host, barrier, controller } = scenario;
  const ledger = createEvidenceLedger({});
  const ledgerBefore = { stats: ledger.stats(), readModel: ledger.readModel() };
  const baseStats = store.stats();
  const barrierStats = barrier.stats();
  const activationStats = scenario.activation.stats();

  const empty = controller.bindDraft({ values: {} });
  assert.equal(empty.ok, true);
  assert.equal(empty.hasDifferences, false);
  const cancelEmpty = controller.cancelDraft(empty.draft);
  assert.equal(cancelEmpty.ok, false);
  assert.equal(cancelEmpty.status, MANUAL_TUNING_STATUSES.REJECTED);
  assert.equal(cancelEmpty.code, MANUAL_TUNING_REASONS.CANCEL_WITHOUT_DIFFERENCES);
  assert.equal(cancelEmpty.cancelled, false);
  assert.deepEqual(cancelEmpty.nestedReasons, [MANUAL_TUNING_REASONS.NO_DIFFERENCES]);
  assertZeroSideEffects(cancelEmpty);
  assert.equal(controller.stats().rejectedCancels, 1);

  const zeroApply = controller.applyDraft(empty.draft, { tick: 10 });
  assert.equal(zeroApply.ok, false);
  assert.equal(zeroApply.status, MANUAL_TUNING_STATUSES.NO_DIFFERENCES);
  assert.equal(zeroApply.code, MANUAL_TUNING_REASONS.NO_DIFFERENCES);
  assert.equal(zeroApply.valid, false);
  assert.equal(zeroApply.delta, null);
  assert.equal(zeroApply.versionCreated, false);
  assertZeroSideEffects(zeroApply);

  const sameValue = bindManualTuningDraft({
    baseVersion: scenario.base,
    values: { speed_delta_urban: scenario.base.parameters.speed_delta_urban },
  });
  assert.equal(sameValue.ok, true);
  assert.equal(sameValue.changeCount, 0);
  assert.equal(validateManualTuningDraft(sameValue.draft).code, MANUAL_TUNING_REASONS.NO_DIFFERENCES);

  const dirty = controller.bindDraft({ values: { speed_delta_urban: 2 } });
  assert.equal(dirty.hasDifferences, true);
  const resetDirty = controller.resetValue(dirty.draft, 'speed_delta_urban');
  assert.equal(resetDirty.ok, true);
  assert.equal(resetDirty.hasDifferences, false);
  assert.equal(controller.applyDraft(resetDirty.draft, { tick: 10 }).code, MANUAL_TUNING_REASONS.NO_DIFFERENCES);

  const cancelDirty = controller.cancelDraft(dirty.draft);
  assert.equal(cancelDirty.ok, true);
  assert.equal(cancelDirty.status, MANUAL_TUNING_STATUSES.CANCELLED);
  assert.equal(cancelDirty.cancelled, true);
  assert.equal(cancelDirty.draft.state, MANUAL_TUNING_DRAFT_STATES.CANCELLED);
  assert.equal(cancelDirty.versionCreated, false);
  assert.equal(cancelDirty.created, false);
  assert.equal(cancelDirty.versionId, null);
  assert.equal(cancelDirty.version, null);
  assert.equal(cancelDirty.storeEffect, 'NONE');
  assert.equal(cancelDirty.epochInvalidated, false);
  assertZeroSideEffects(cancelDirty);
  assertFrozenDeep(cancelDirty);
  assert.equal(controller.stats().cancelledDrafts, 1);

  const applyCancelled = controller.applyDraft(cancelDirty.draft, { tick: 10 });
  assert.equal(applyCancelled.ok, false);
  assert.equal(applyCancelled.code, MANUAL_TUNING_REASONS.DRAFT_CANCELLED);
  assert.equal(applyCancelled.versionCreated, false);
  const updateCancelled = controller.updateDraft(cancelDirty.draft, { following_min_gap: 4 });
  assert.equal(updateCancelled.ok, false);
  assert.equal(updateCancelled.code, MANUAL_TUNING_REASONS.DRAFT_CANCELLED);
  const cancelAgain = controller.cancelDraft(cancelDirty.draft);
  assert.equal(cancelAgain.ok, false);
  assert.equal(cancelAgain.code, MANUAL_TUNING_REASONS.DRAFT_CANCELLED);
  const pureCancelAgain = cancelManualTuningDraft(cancelDirty.draft);
  assert.equal(pureCancelAgain.ok, false);
  assert.equal(pureCancelAgain.code, MANUAL_TUNING_REASONS.DRAFT_CANCELLED);

  assert.deepEqual(store.stats(), baseStats);
  assert.deepEqual(barrier.stats(), barrierStats);
  assert.deepEqual(scenario.activation.stats(), activationStats);
  assert.equal(barrier.getState().pending, false);
  assert.equal(barrier.getState().learningEpoch, 0);
  assert.equal(barrier.getState().baseVersionId, 'v1');
  assert.equal(host.segmentCalls.close.length, 0);
  assert.equal(host.segmentCalls.open.length, 0);
  assert.equal(host.segmentCalls.reopen.length, 0);
  assert.equal(host.jobCalls.length, 0);
  assert.equal(controller.getPendingApply(), null);
  assert.deepEqual(ledger.stats(), ledgerBefore.stats);
  assertCanonicalEqual(canonicalClone(ledger.readModel()), canonicalClone(ledgerBefore.readModel));
});

/* -------------------------------------------------------------------------- */
/* Invalid values, keys and forged evidence                                   */
/* -------------------------------------------------------------------------- */

test('invalid values, unknown/R keys, absent base keys and evidence fields are rejected atomically', () => {
  const scenario = setupScenario();
  const { store, host, barrier, controller } = scenario;
  const ledger = createEvidenceLedger({});
  const ledgerBefore = { stats: ledger.stats(), readModel: ledger.readModel() };
  const baseStats = store.stats();

  const invalidDraft = controller.bindDraft({
    values: {
      speed_delta_urban: 999,
      following_min_gap: Number.NaN,
      curve_lateral_accel: 'fast',
      not_a_key: 1,
      speed_delta_arterial: 1,
    },
  });
  assert.equal(invalidDraft.ok, true, 'binding stages values; validation refuses them atomically');
  const invalidValidation = controller.validateDraft(invalidDraft.draft);
  assert.equal(invalidValidation.ok, false);
  assert.equal(invalidValidation.status, MANUAL_TUNING_STATUSES.INVALID);
  assert.equal(invalidValidation.code, PROFILE_REASONS.INVALID_DELTA);
  assert.equal(invalidValidation.valid, false);
  assert.equal(invalidValidation.delta, null);
  assert.deepEqual(invalidValidation.changes, []);
  assertZeroSideEffects(invalidValidation);
  for (const reason of [
    PROFILE_REASONS.VALUE_OUT_OF_RANGE,
    PROFILE_REASONS.VALUE_NOT_FINITE,
    PROFILE_REASONS.KEY_UNKNOWN,
    PROFILE_REASONS.KEY_EXTENSION_STAGE,
  ]) {
    assert.equal(invalidValidation.nestedReasons.includes(reason), true, `missing nested ${reason}`);
  }

  const invalidApply = controller.applyDraft(invalidDraft.draft, { tick: 10 });
  assert.equal(invalidApply.ok, false);
  assert.equal(invalidApply.code, PROFILE_REASONS.INVALID_DELTA);
  assert.equal(invalidApply.delta, null);
  assert.equal(invalidApply.versionCreated, false);

  const mixedDraft = controller.bindDraft({
    values: { speed_delta_urban: 2, following_min_gap: 999 },
  });
  const mixedApply = controller.applyDraft(mixedDraft.draft, { tick: 10 });
  assert.equal(mixedApply.ok, false);
  assert.equal(mixedApply.code, PROFILE_REASONS.INVALID_DELTA);
  assert.equal(mixedApply.nestedReasons.includes(PROFILE_REASONS.VALUE_OUT_OF_RANGE), true);

  const forgedWithEvidence = {
    ...copy(mixedDraft.draft),
    evidence: [{ key: 'speed_delta_urban', value: 2 }],
  };
  const forgedResult = validateManualTuningDraft(forgedWithEvidence);
  assert.equal(forgedResult.ok, false);
  assert.equal(forgedResult.code, MANUAL_TUNING_REASONS.INVALID_DRAFT);
  assert.equal(forgedResult.nestedReasons.includes(PROFILE_REASONS.UNKNOWN_FIELD), true);
  const forgedApply = controller.applyDraft(forgedWithEvidence, { tick: 10 });
  assert.equal(forgedApply.ok, false);
  assert.equal(forgedApply.versionCreated, false);

  // Even a direct shared-gate call cannot attach evidence to MANUAL_TUNING.
  const validDraft = controller.bindDraft({ values: { speed_delta_urban: 2 } });
  const validDelta = validateManualTuningDraft(validDraft.draft).delta;
  const evidenceDelta = {
    ...copy(validDelta),
    changes: [{ ...copy(validDelta.changes[0]), evidence: { observations: [1] } }],
  };
  const evidenceGate = validateProfileDelta(evidenceDelta, {
    engineVersion: ENGINE,
    expectedEngineVersion: ENGINE,
    parent: scenario.base,
    expectedBaseVersionId: 'v1',
    profileId: PROFILE_ID,
    expectedProfileId: PROFILE_ID,
    profileVersionId: 'manual-evidence-check',
  });
  assert.equal(evidenceGate.ok, false);
  assert.equal(evidenceGate.nestedReasons.includes(PROFILE_REASONS.MANUAL_TUNING_EVIDENCE_FORBIDDEN), true);

  // A key absent from the bound base is refused by the shared gate.
  const subsetStore = newStore();
  const subsetBase = newBase(subsetStore, {
    profileId: OTHER_PROFILE,
    versionId: 'subset-v1',
    parameters: { speed_delta_urban: 0 },
  });
  const absentKeyDraft = bindManualTuningDraft({
    baseVersion: subsetBase,
    values: { following_min_gap: 4 },
  });
  assert.equal(absentKeyDraft.ok, true);
  const absentResult = validateManualTuningDraft(absentKeyDraft.draft);
  assert.equal(absentResult.ok, false);
  assert.equal(absentResult.code, PROFILE_REASONS.INVALID_DELTA);
  assert.equal(absentResult.nestedReasons.includes(PROFILE_REASONS.DELTA_KEY_NOT_IN_BASE), true);
  assert.equal(subsetStore.stats().versions, 1);

  assert.deepEqual(store.stats(), baseStats);
  assert.equal(barrier.getState().pending, false);
  assert.equal(barrier.getState().learningEpoch, 0);
  assert.equal(host.segmentCalls.close.length, 0);
  assert.equal(host.segmentCalls.open.length, 0);
  assert.equal(host.jobCalls.length, 0);
  assert.deepEqual(ledger.stats(), ledgerBefore.stats);
  assertCanonicalEqual(canonicalClone(ledger.readModel()), canonicalClone(ledgerBefore.readModel));
  assertZeroSideEffects(controller.applyDraft(mixedDraft.draft, { tick: 10 }));
});

/* -------------------------------------------------------------------------- */
/* Stale base                                                                 */
/* -------------------------------------------------------------------------- */

test('a base changed between binding and apply is refused explicitly as STALE_BASE', () => {
  const scenario = setupScenario();
  const { store, base, host, barrier, controller } = scenario;
  const ledger = createEvidenceLedger({});
  const ledgerBefore = { stats: ledger.stats(), readModel: ledger.readModel() };

  const staleDraft = controller.bindDraft({
    draftId: 'draft-old',
    values: { speed_delta_urban: 2 },
  });
  assert.equal(staleDraft.ok, true);
  assert.equal(staleDraft.draft.baseVersionId, 'v1');

  const winnerDraft = controller.bindDraft({
    draftId: 'draft-winner',
    values: { following_min_gap: 4 },
  });
  assert.equal(winnerDraft.ok, true);
  const firstPending = controller.applyDraft(winnerDraft.draft, { tick: 10 });
  assert.equal(firstPending.status, MANUAL_TUNING_STATUSES.PENDING);
  const firstApplied = controller.resolvePending(11);
  assert.equal(firstApplied.status, MANUAL_TUNING_STATUSES.APPLIED);
  const winnerVersionId = firstApplied.versionId;
  assert.equal(barrier.getState().baseVersionId, winnerVersionId);
  assert.equal(barrier.getState().learningEpoch, 1);
  const versionsAfterFirst = store.stats().versions;
  const closeCallsAfterFirst = host.segmentCalls.close.length;
  const openCallsAfterFirst = host.segmentCalls.open.length;
  const jobCallsAfterFirst = host.jobCalls.length;
  const activationStatsAfterFirst = scenario.activation.stats();

  const rawStaleValidation = validateManualTuningDraft(staleDraft.draft, {
    currentBaseVersionId: winnerVersionId,
  });
  assert.equal(rawStaleValidation.ok, false);
  assert.equal(rawStaleValidation.status, MANUAL_TUNING_STATUSES.STALE_BASE);
  assert.equal(rawStaleValidation.code, MANUAL_TUNING_REASONS.STALE_BASE);
  assert.equal(rawStaleValidation.stale, true);
  assert.equal(rawStaleValidation.currentBaseVersionId, winnerVersionId);
  assert.equal(rawStaleValidation.baseVersionId, 'v1');
  assert.deepEqual(rawStaleValidation.nestedReasons, [PROFILE_REASONS.BASE_VERSION_MISMATCH]);
  assert.equal(rawStaleValidation.delta, null);

  const refused = controller.applyDraft(staleDraft.draft, { tick: 12 });
  assert.equal(refused.ok, false);
  assert.equal(refused.status, MANUAL_TUNING_STATUSES.STALE_BASE);
  assert.equal(refused.code, MANUAL_TUNING_REASONS.STALE_BASE);
  assert.equal(refused.stale, true);
  assert.equal(refused.baseVersionId, 'v1');
  assert.equal(refused.currentBaseVersionId, winnerVersionId);
  assert.deepEqual(refused.nestedReasons, [PROFILE_REASONS.BASE_VERSION_MISMATCH]);
  assert.equal(refused.versionCreated, false);
  assert.equal(refused.storeEffect, 'NONE');
  assert.equal(refused.epochInvalidated, false);
  assertZeroSideEffects(refused);
  assert.equal(controller.stats().staleRefusals, 1);

  assert.equal(store.stats().versions, versionsAfterFirst);
  assert.equal(barrier.getState().baseVersionId, winnerVersionId);
  assert.equal(barrier.getState().learningEpoch, 1);
  assert.equal(host.segmentCalls.close.length, closeCallsAfterFirst);
  assert.equal(host.segmentCalls.open.length, openCallsAfterFirst);
  assert.equal(host.jobCalls.length, jobCallsAfterFirst);
  assert.deepEqual(scenario.activation.stats(), activationStatsAfterFirst);
  assert.equal(store.getVersion('v1').checksum, base.checksum);
  assert.deepEqual(ledger.stats(), ledgerBefore.stats);
  assertCanonicalEqual(canonicalClone(ledger.readModel()), canonicalClone(ledgerBefore.readModel));

  // Explicit current-base getter also drives the stale check.
  const explicitScenario = setupScenario();
  const explicitController = createManualTuningController({
    store: explicitScenario.store,
    barrier: explicitScenario.barrier,
    getCurrentBaseVersionId: () => 'v999',
  });
  const bound = explicitController.bindDraft({ baseVersionId: 'v1', values: { speed_delta_urban: 2 } });
  const explicitStale = explicitController.applyDraft(bound.draft, { tick: 10 });
  assert.equal(explicitStale.ok, false);
  assert.equal(explicitStale.code, MANUAL_TUNING_REASONS.STALE_BASE);
  assert.equal(explicitStale.currentBaseVersionId, 'v999');
  assert.equal(explicitScenario.store.stats().versions, 1);
  assert.equal(explicitScenario.barrier.getState().pending, false);
});

/* -------------------------------------------------------------------------- */
/* Idempotency, pending conflicts, replay                                     */
/* -------------------------------------------------------------------------- */

test('pending duplicate, pending conflict and committed replay are idempotent without extra writes', () => {
  const scenario = setupScenario();
  const { store, host, barrier, controller } = scenario;
  const ledger = createEvidenceLedger({});
  const ledgerBefore = { stats: ledger.stats(), readModel: ledger.readModel() };

  const draft = controller.bindDraft({ values: { speed_delta_urban: 2 } });
  const first = controller.applyDraft(draft.draft, { tick: 10 });
  assert.equal(first.status, MANUAL_TUNING_STATUSES.PENDING);
  const pendingSummary = controller.getPendingApply();
  assert.equal(pendingSummary.draftId, draft.draftId);
  assert.equal(pendingSummary.profileId, PROFILE_ID);
  assert.equal(pendingSummary.baseVersionId, 'v1');
  assert.equal(pendingSummary.versionId, first.versionId);
  assert.equal(pendingSummary.resolveAtTick, 11);
  assertFrozenDeep(pendingSummary);

  const duplicate = controller.applyDraft(draft.draft, { tick: 10 });
  assert.equal(duplicate.ok, true);
  assert.equal(duplicate.status, MANUAL_TUNING_STATUSES.PENDING);
  assert.equal(duplicate.pending, true);
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.deduplicated, true);
  assert.equal(duplicate.versionId, first.versionId);
  assert.equal(store.stats().versions, 2);

  const otherDraft = controller.bindDraft({
    draftId: 'draft-other',
    values: { speed_delta_urban: 3 },
  });
  assert.equal(otherDraft.ok, true);
  const blocked = controller.applyDraft(otherDraft.draft, { tick: 10 });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.status, MANUAL_TUNING_STATUSES.REJECTED);
  assert.equal(blocked.code, MANUAL_TUNING_REASONS.APPLY_PENDING);
  assert.equal(blocked.nestedReasons.includes(PROFILE_REASONS.CHANGE_PENDING), true);
  assert.equal(blocked.pending, true);
  assert.equal(blocked.versionCreated, false);
  assert.equal(store.stats().versions, 2);
  assert.equal(store.stats().interventions, 1);

  const blockedUpdate = controller.updateDraft(draft.draft, { following_min_gap: 4 });
  assert.equal(blockedUpdate.ok, false);
  assert.equal(blockedUpdate.code, MANUAL_TUNING_REASONS.APPLY_PENDING);
  const blockedCancel = controller.cancelDraft(draft.draft);
  assert.equal(blockedCancel.ok, false);
  assert.equal(blockedCancel.code, MANUAL_TUNING_REASONS.APPLY_PENDING);
  assert.equal(blockedCancel.cancelled, false);
  assert.equal(blockedCancel.pending, true);

  const applied = controller.resolvePending(11);
  assert.equal(applied.status, MANUAL_TUNING_STATUSES.APPLIED);
  const versionId = applied.versionId;
  const storeStatsAfterApply = store.stats();
  const segmentCallsAfterApply = copy(host.segmentCalls);
  const jobCallsAfterApply = copy(host.jobCalls);
  const activationStatsAfterApply = scenario.activation.stats();
  const barrierStatsAfterApply = barrier.stats();

  const replay = controller.applyDraft(draft.draft, { tick: 12 });
  assert.equal(replay.ok, true);
  assert.equal(replay.status, MANUAL_TUNING_STATUSES.ALREADY_APPLIED);
  assert.equal(replay.applied, true);
  assert.equal(replay.alreadyApplied, true);
  assert.equal(replay.duplicate, true);
  assert.equal(replay.deduplicated, true);
  assert.equal(replay.created, false);
  assert.equal(replay.versionCreated, false);
  assert.equal(replay.versionId, versionId);
  assert.equal(replay.version.checksum, applied.version.checksum);
  assert.equal(replay.storeEffect, 'NONE');
  assert.equal(replay.epochInvalidated, false);
  assertZeroSideEffects(replay);

  assert.deepEqual(store.stats(), storeStatsAfterApply);
  assert.deepEqual(host.segmentCalls, segmentCallsAfterApply);
  assert.deepEqual(host.jobCalls, jobCallsAfterApply);
  assert.deepEqual(scenario.activation.stats(), activationStatsAfterApply);
  assert.deepEqual(barrier.stats(), barrierStatsAfterApply);
  assert.equal(barrier.getState().learningEpoch, 1);
  assert.equal(barrier.getState().baseVersionId, versionId);
  assert.equal(controller.getPendingApply(), null);

  const cancelApplied = controller.cancelDraft(draft.draft);
  assert.equal(cancelApplied.ok, false);
  assert.equal(cancelApplied.code, MANUAL_TUNING_REASONS.DRAFT_ALREADY_APPLIED);
  assert.equal(cancelApplied.cancelled, false);
  assert.equal(cancelApplied.existingVersionId, versionId);

  const oldOther = controller.applyDraft(otherDraft.draft, { tick: 12 });
  assert.equal(oldOther.ok, false);
  assert.equal(oldOther.code, MANUAL_TUNING_REASONS.STALE_BASE);
  assert.equal(oldOther.stale, true);
  assert.equal(store.stats().versions, 2);
  assert.deepEqual(ledger.stats(), ledgerBefore.stats);
  assertCanonicalEqual(canonicalClone(ledger.readModel()), canonicalClone(ledgerBefore.readModel));
});

/* -------------------------------------------------------------------------- */
/* Chained manual tuning versions across epochs                               */
/* -------------------------------------------------------------------------- */

test('a second draft bound to the new base chains versions and rotates the epoch again', () => {
  const scenario = setupScenario();
  const { store, base, host, barrier, controller } = scenario;

  const first = controller.bindDraft({ values: { speed_delta_urban: 2 } });
  const firstPending = controller.applyDraft(first.draft, { tick: 10 });
  const firstApplied = controller.resolvePending(11);
  assert.equal(firstApplied.status, MANUAL_TUNING_STATUSES.APPLIED);
  const v2 = firstApplied.versionId;
  assert.equal(barrier.getState().baseVersionId, v2);
  assert.equal(barrier.getState().learningEpoch, 1);

  const second = controller.bindDraft({ values: { following_min_gap: 4 } });
  assert.equal(second.ok, true);
  assert.equal(second.draft.baseVersionId, v2);
  assert.equal(second.draft.baseChecksum, firstApplied.versionChecksum);
  const secondPending = controller.applyDraft(second.draft, { tick: 12 });
  assert.equal(secondPending.status, MANUAL_TUNING_STATUSES.PENDING);
  assert.equal(secondPending.resolveAtTick, 13);
  assert.equal(secondPending.version.parentVersionId, v2);
  assert.equal(secondPending.version.depth, 2);
  assert.equal(store.stats().versions, 3);
  assert.equal(barrier.getState().baseVersionId, v2);

  const secondApplied = controller.resolvePending(13);
  assert.equal(secondApplied.ok, true);
  assert.equal(secondApplied.status, MANUAL_TUNING_STATUSES.APPLIED);
  assert.equal(secondApplied.epochInvalidated, true);
  assert.equal(secondApplied.previousLearningEpoch, 1);
  assert.equal(secondApplied.learningEpoch, 2);
  assert.equal(secondApplied.previousBaseVersionId, v2);
  assert.equal(secondApplied.version.parentVersionId, v2);
  assert.equal(secondApplied.version.depth, 2);
  assert.equal(secondApplied.version.parameters.speed_delta_urban, 2);
  assert.equal(secondApplied.version.parameters.following_min_gap, 4);
  assert.equal(secondApplied.version.evidenceByParameter.speed_delta_urban.origin, PROFILE_VALUE_ORIGINS.MANUAL_TUNING);
  assert.equal(secondApplied.version.evidenceByParameter.speed_delta_urban.evidence, null);
  assert.equal(secondApplied.version.evidenceByParameter.following_min_gap.origin, PROFILE_VALUE_ORIGINS.MANUAL_TUNING);
  assert.equal(secondApplied.version.evidenceByParameter.following_min_gap.evidence, null);
  assert.equal(secondApplied.version.evidenceByParameter.comfort_deceleration.origin, PROFILE_VALUE_ORIGINS.BASE);
  assert.deepEqual(secondApplied.version.sourceInterventionIds, [
    first.draft.interventionId,
    second.draft.interventionId,
  ]);
  assert.deepEqual(secondApplied.version.sourceSegmentIds, []);
  assert.equal(secondApplied.invalidatedActivations, 1);
  assert.equal(secondApplied.oldActivationSettlement.status, 'APPLIED');
  assert.equal(secondApplied.oldActivationSettlement.tick, 12);
  assert.equal(secondApplied.activation.command.status, 'PENDING');
  assert.equal(secondApplied.activation.command.versionId, secondApplied.versionId);
  assert.equal(secondApplied.activation.command.activateAtTick, 14);
  assert.equal(secondApplied.oldGeneration.learningEpoch, 1);
  assert.equal(secondApplied.oldGeneration.baseVersionId, v2);
  assert.equal(secondApplied.oldGenerationStatus, PROFILE_GENERATION_STATUSES.CANCELLED_BY_PROFILE_CHANGE);
  assert.equal(secondApplied.closeReceipt.segmentId, 'segment-1');
  assert.equal(secondApplied.closeReceipt.reason, 'PROFILE_CHANGE');
  assert.equal(secondApplied.closeReceipt.tick, 13);
  assert.equal(secondApplied.openedSegment.segmentId, 'segment-2');
  assert.equal(secondApplied.openedSegment.learningEpoch, 2);
  assert.equal(secondApplied.openedSegment.baseVersionId, secondApplied.versionId);
  assert.equal(barrier.getState().learningEpoch, 2);
  assert.equal(barrier.getState().baseVersionId, secondApplied.versionId);
  assert.equal(barrier.getState().activeVersionId, secondApplied.versionId);
  assert.equal(host.segmentCalls.close.length, 2);
  assert.equal(host.segmentCalls.open.length, 2);
  assert.equal(host.jobCalls.length, 2);
  assert.equal(host.jobCalls[1].learningEpoch, 1);
  assert.equal(host.jobCalls[1].baseVersionId, v2);
  assert.deepEqual(store.getHistory(PROFILE_ID).map((entry) => entry.versionId), ['v1', v2, secondApplied.versionId]);
  assert.equal(store.getVersion('v1').checksum, base.checksum);
  assert.equal(store.getVersion(v2).checksum, firstApplied.versionChecksum);
  assert.equal(verifyProfileVersionChecksum(store.getVersion(secondApplied.versionId)).ok, true);
  assertNoObservations(secondApplied.version);
  assertZeroSideEffects(secondApplied);

  const appliedAt14 = scenario.activation.applyAt(14);
  assert.equal(appliedAt14.status, 'APPLIED');
  for (const vehicleId of ['taxi-1', 'taxi-2', 'civil-1']) {
    assert.equal(scenario.fleet.state(vehicleId).appliedProfileVersion, secondApplied.versionId);
    assert.equal(scenario.fleet.state(vehicleId).tick, 14);
  }
  assert.equal(scenario.fleet.state('taxi-1').controlMode, 'AUTO');
  assert.equal(scenario.fleet.state('taxi-2').controlMode, 'LEARNING');
  assert.equal(scenario.fleet.state('civil-1').controlMode, 'MANUAL');
});

/* -------------------------------------------------------------------------- */
/* Options, lifecycle, dispose and zero-side-effect structure                 */
/* -------------------------------------------------------------------------- */

test('controller options reject side-effect ports, stats stay zeroed and dispose is bounded', () => {
  const scenario = setupScenario();
  const { store, barrier } = scenario;
  const progressionSpy = { calls: 0, grant() { this.calls += 1; return 1; } };
  assert.throws(
    () => createManualTuningController({ store, barrier, progression: progressionSpy }),
    (error) => error instanceof ProfileValidationError && error.reason === MANUAL_TUNING_REASONS.INVALID_OPTIONS,
  );
  assert.throws(
    () => createManualTuningController({ store, barrier, evidenceLedger: createEvidenceLedger({}) }),
    (error) => error instanceof ProfileValidationError && error.reason === MANUAL_TUNING_REASONS.INVALID_OPTIONS,
  );
  assert.throws(
    () => createManualTuningController({}),
    (error) => error instanceof ProfileValidationError && error.reason === MANUAL_TUNING_REASONS.INVALID_OPTIONS,
  );
  assert.throws(
    () => createManualTuningController({ store, barrier, engineVersion: 'other-engine' }),
    (error) => error instanceof ProfileValidationError && error.reason === MANUAL_TUNING_REASONS.INVALID_OPTIONS,
  );
  assert.equal(progressionSpy.calls, 0);

  const controller = scenario.controller;
  assert.equal(controller.version, MANUAL_TUNING_VERSION);
  assert.equal(controller.engineVersion, ENGINE);
  assert.equal(controller.isDisposed(), false);
  assert.equal(controller.getPendingApply(), null);
  assertZeroSideEffects(controller.stats());
  assert.equal(controller.stats().disposed, false);

  const bound = controller.bindDraft({ values: { speed_delta_urban: 2 } });
  assert.equal(bound.ok, true);
  const invalidRequest = controller.applyDraft(bound.draft, { tick: -1 });
  assert.equal(invalidRequest.ok, false);
  assert.equal(invalidRequest.code, MANUAL_TUNING_REASONS.INVALID_TICK);
  const unknownRequest = controller.applyDraft(bound.draft, { tick: 10, xpReward: 50 });
  assert.equal(unknownRequest.ok, false);
  assert.equal(unknownRequest.code, PROFILE_REASONS.UNKNOWN_FIELD);
  assert.equal(store.stats().versions, 1);
  assert.equal(barrier.getState().pending, false);

  const pending = controller.applyDraft(bound.draft, { tick: 10 });
  assert.equal(pending.status, MANUAL_TUNING_STATUSES.PENDING);
  assert.equal(controller.stats().boundDrafts, 1);
  assert.equal(controller.stats().pendingCreated, 1);
  assert.equal(controller.stats().versionsCreated, 1);
  assertZeroSideEffects(controller.stats());
  assertFrozenDeep(controller.stats());
  assertFrozenDeep(controller.getPendingApply());

  const disposed = controller.dispose();
  assert.equal(disposed.ok, true);
  assert.equal(disposed.status, MANUAL_TUNING_STATUSES.DISPOSED);
  assert.equal(disposed.disposed, true);
  assert.equal(disposed.alreadyDisposed, false);
  assert.equal(disposed.removedPending, 1);
  assertZeroSideEffects(disposed);
  assert.equal(controller.isDisposed(), true);
  assert.equal(controller.getPendingApply(), null);
  const disposedAgain = controller.dispose();
  assert.equal(disposedAgain.disposed, true);
  assert.equal(disposedAgain.alreadyDisposed, true);
  assert.equal(disposedAgain.removedPending, 0);
  assert.equal(controller.bindDraft({ values: { speed_delta_urban: 2 } }).code, MANUAL_TUNING_REASONS.DISPOSED);
  assert.equal(controller.validateDraft(bound.draft).code, MANUAL_TUNING_REASONS.DISPOSED);
  assert.equal(controller.cancelDraft(bound.draft).code, MANUAL_TUNING_REASONS.DISPOSED);
  assert.equal(controller.applyDraft(bound.draft, { tick: 11 }).code, MANUAL_TUNING_REASONS.DISPOSED);
  assert.equal(controller.resolvePending(11).code, MANUAL_TUNING_REASONS.DISPOSED);
  assert.equal(controller.updateDraft(bound.draft, { following_min_gap: 4 }).code, MANUAL_TUNING_REASONS.DISPOSED);
  assert.equal(progressionSpy.calls, 0);
  assert.equal(store.stats().versions, 2);
});

test('deterministic manual tuning scenario replays with identical canonical output', () => {
  const run = () => {
    const scenario = setupScenario();
    const ledger = createEvidenceLedger({});
    const ledgerBefore = { stats: ledger.stats(), readModel: ledger.readModel() };
    const first = scenario.controller.bindDraft({ values: { speed_delta_urban: 2, comfort_deceleration: 2.25 } });
    const pending = scenario.controller.applyDraft(first.draft, { tick: 10 });
    const applied = scenario.controller.resolvePending(11);
    const duplicate = scenario.controller.applyDraft(first.draft, { tick: 12 });
    const ledgerAfter = { stats: ledger.stats(), readModel: ledger.readModel() };
    const invalidDraft = bindManualTuningDraft({
      baseVersion: scenario.base,
      values: { speed_delta_urban: 999 },
    });
    const invalid = validateManualTuningDraft(invalidDraft.draft);
    const zero = cancelManualTuningDraft(boundZeroDraft(scenario.base));
    return {
      bound: first,
      pending,
      applied,
      duplicate,
      invalid,
      zero,
      history: scenario.store.getHistory(PROFILE_ID),
      storeStats: scenario.store.stats(),
      barrierStats: scenario.barrier.stats(),
      activationStats: scenario.activation.stats(),
      controllerStats: scenario.controller.stats(),
      segmentCalls: scenario.host.segmentCalls,
      jobCalls: scenario.host.jobCalls,
      ledgerBefore,
      ledgerAfter,
    };
  };
  function boundZeroDraft(base) {
    return bindManualTuningDraft({ baseVersion: base, values: {} }).draft;
  }
  const result = assertDeterministic(run, 'manual-tuning');
  assert.equal(result.pending.status, MANUAL_TUNING_STATUSES.PENDING);
  assert.equal(result.applied.status, MANUAL_TUNING_STATUSES.APPLIED);
  assert.equal(result.duplicate.status, MANUAL_TUNING_STATUSES.ALREADY_APPLIED);
  assert.equal(result.invalid.status, MANUAL_TUNING_STATUSES.INVALID);
  assert.equal(result.zero.ok, false);
  assertCanonicalEqual(result.ledgerAfter.stats, result.ledgerBefore.stats);
  assertZeroSideEffects(result.controllerStats);
});
