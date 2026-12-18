/**
 * Pure 5-step taxi-controls tutorial orchestration (PBI 332, Docs/MISSIONS.md §2.2).
 *
 * Invariants: pure CPU ES module with no DOM, renderer, Three.js, wall clock,
 * timers, network or unseeded randomness. The tutorial is separate from the
 * campaign and from learning: it exposes no API to create a learning job,
 * profile or version. Every input is a plain validated observation object.
 *
 * Stable tutorial ID `tutorial-first-taxi-controls`; instance identity derives
 * from `(namespace, tutorialId, attempt)` via `tutorialInstanceId`. Five fixed
 * ordered steps: `SELECT_TAXI`, `MODE_MANUAL`, `MODE_LEARNING`, `MODE_AUTO`,
 * `COMPLETE_RIDE`. A step advances only on its real fact:
 *   - taxi selection with `driverKind: 'TAXI'` (civilians are `NOT_A_TAXI`);
 *   - accepted mode projection `{ vehicleId, mode, learningEligible, tick }`
 *     for the selected taxi (`MANUAL`, ineligible `LEARNING`, `AUTO`);
 *   - real `PICKUP` then `DROPOFF` ride events for the selected taxi with the
 *     same `rideId`.
 * The host marks segments ineligible while the tutorial is unfinished; any
 * `LEARNING` observation with `learningEligible === true` or `null` is refused
 * for every step and counted in `refusedLearning`. Observing
 * `PROFILE_ACTIVATE` is recorded as evidence only and never advances a step.
 * Selecting another taxi in any step preserves satisfied steps and clears only
 * the active ride; taxi selection outside `SELECT_TAXI` returns `IGNORED` with
 * `WRONG_STEP` (not a refusal). States are `ACTIVE`, `PAUSED`, `COMPLETED`;
 * `completedBy` is `PLAY` or `SKIP`. Pause freezes observation progress
 * (`TUTORIAL_PAUSED`), resume continues from the retained step, ticks are
 * monotone and older ticks are discarded.
 *
 * Fixed limits: 5 steps, 4 evidence IDs per step, one live instance, 8
 * attempts, 16 evidence-only profile activations, identity length 256 UTF-16
 * code units. Snapshot/restore is verified and atomic; forged step indices,
 * evidence, attempt identities, completion facts or regressed ticks are
 * refused without changing state.
 *
 * Contract: `createTutorial(options)` returns a frozen controller with
 * `start`, `retry`, `pause`, `resume`, `skipStep`, `skipTutorial`,
 * `observeTaxiSelection`, `observeMode`, `observeRideEvent`,
 * `observeProfileActivate`, `readModel`, `snapshot`, `restore`, `stats`.
 * Exports also include `tutorialInstanceId`, `validateTutorialSnapshot`, the
 * closed vocabularies/limits and version constants; no learning/profile/job
 * creation API exists.
 */
import { TICK_HZ, FIXED_DT } from './events.js';
import {
  deepFreeze,
  isBoundedId,
  isNonNegativeSafeInteger,
  isPositiveSafeInteger,
} from './missions/common.js';

export const TUTORIAL_VERSION = '332-tutorial-v1';
export const TUTORIAL_SCHEMA_VERSION = 1;
export const TUTORIAL_UNITS = 'SI';
export const TUTORIAL_TICK_HZ = TICK_HZ;
export const TUTORIAL_FIXED_DT = FIXED_DT;
export const TUTORIAL_READ_MODEL_SCHEMA = 'tutorial-read-model-v1';
export const TUTORIAL_SNAPSHOT_VERSION = '332-tutorial-snapshot-v1';
export const TUTORIAL_ID = 'tutorial-first-taxi-controls';
export const TUTORIAL_NAMESPACE = 'tutorial';

export const TUTORIAL_STEPS = Object.freeze([
  'SELECT_TAXI',
  'MODE_MANUAL',
  'MODE_LEARNING',
  'MODE_AUTO',
  'COMPLETE_RIDE',
]);
export const TUTORIAL_STEP_COUNT = TUTORIAL_STEPS.length;

export const TUTORIAL_MODES = Object.freeze(['AUTO', 'MANUAL', 'LEARNING']);
const MODE_SET = new Set(TUTORIAL_MODES);

export const TUTORIAL_STATES = Object.freeze({
  ACTIVE: 'ACTIVE',
  PAUSED: 'PAUSED',
  COMPLETED: 'COMPLETED',
});
const STATE_SET = new Set(Object.values(TUTORIAL_STATES));

export const TUTORIAL_STEP_STATUSES = Object.freeze({
  PENDING: 'PENDING',
  SATISFIED: 'SATISFIED',
  SKIPPED: 'SKIPPED',
});
const STEP_STATUS_SET = new Set(Object.values(TUTORIAL_STEP_STATUSES));

export const TUTORIAL_COMPLETED_BY = Object.freeze({
  PLAY: 'PLAY',
  SKIP: 'SKIP',
});
const COMPLETED_BY_SET = new Set(Object.values(TUTORIAL_COMPLETED_BY));

export const TUTORIAL_DRIVER_KINDS = Object.freeze({
  TAXI: 'TAXI',
  CIVILIAN: 'CIVILIAN',
});

export const TUTORIAL_RIDE_EVENTS = Object.freeze({
  PICKUP: 'PICKUP',
  DROPOFF: 'DROPOFF',
});

export const TUTORIAL_OBSERVATION_STATUSES = Object.freeze({
  ACCEPTED: 'ACCEPTED',
  IGNORED: 'IGNORED',
  REFUSED: 'REFUSED',
  DUPLICATE: 'DUPLICATE',
  EVIDENCE_ONLY: 'EVIDENCE_ONLY',
  DISCARDED: 'DISCARDED',
});

export const TUTORIAL_REASONS = Object.freeze({
  OK: 'OK',
  NON_PLAIN_OBJECT: 'NON_PLAIN_OBJECT',
  ACCESSOR_FIELD: 'ACCESSOR_FIELD',
  SYMBOL_FIELD: 'SYMBOL_FIELD',
  NON_ENUMERABLE_FIELD: 'NON_ENUMERABLE_FIELD',
  UNKNOWN_FIELD: 'UNKNOWN_FIELD',
  MISSING_FIELD: 'MISSING_FIELD',
  INVALID_FIELD: 'INVALID_FIELD',
  INVALID_ID: 'INVALID_ID',
  INVALID_TICK: 'INVALID_TICK',
  INVALID_MODE: 'INVALID_MODE',
  INVALID_LEARNING_ELIGIBLE: 'INVALID_LEARNING_ELIGIBLE',
  INVALID_EVENT_TYPE: 'INVALID_EVENT_TYPE',
  INVALID_DRIVER_KIND: 'INVALID_DRIVER_KIND',
  INVALID_OPTIONS: 'INVALID_OPTIONS',
  INVALID_NAMESPACE: 'INVALID_NAMESPACE',
  INVALID_TUTORIAL_ID: 'INVALID_TUTORIAL_ID',
  INVALID_ATTEMPT: 'INVALID_ATTEMPT',
  IDENTITY_LIMIT: 'IDENTITY_LIMIT',
  STALE_TICK: 'STALE_TICK',
  TUTORIAL_NOT_STARTED: 'TUTORIAL_NOT_STARTED',
  TUTORIAL_ALREADY_ACTIVE: 'TUTORIAL_ALREADY_ACTIVE',
  TUTORIAL_ALREADY_COMPLETED: 'TUTORIAL_ALREADY_COMPLETED',
  TUTORIAL_PAUSED: 'TUTORIAL_PAUSED',
  TUTORIAL_NOT_PAUSED: 'TUTORIAL_NOT_PAUSED',
  TUTORIAL_COMPLETED: 'TUTORIAL_COMPLETED',
  ATTEMPT_LIMIT: 'ATTEMPT_LIMIT',
  NOT_A_TAXI: 'NOT_A_TAXI',
  WRONG_STEP: 'WRONG_STEP',
  NO_TAXI_SELECTED: 'NO_TAXI_SELECTED',
  WRONG_VEHICLE: 'WRONG_VEHICLE',
  WRONG_TAXI: 'WRONG_TAXI',
  LEARNING_ELIGIBLE_REFUSED: 'LEARNING_ELIGIBLE_REFUSED',
  LEARNING_ELIGIBILITY_NULL_REFUSED: 'LEARNING_ELIGIBILITY_NULL_REFUSED',
  WITHOUT_BOARDING: 'WITHOUT_BOARDING',
  RIDE_MISMATCH: 'RIDE_MISMATCH',
  RIDE_ALREADY_BOARDED: 'RIDE_ALREADY_BOARDED',
  DUPLICATE: 'DUPLICATE',
  STYLE_SCORE_INPUT_REJECTED: 'STYLE_SCORE_INPUT_REJECTED',
  PRESENTATION_INPUT_REJECTED: 'PRESENTATION_INPUT_REJECTED',
  SNAPSHOT_INVALID: 'SNAPSHOT_INVALID',
  STALE_SNAPSHOT: 'STALE_SNAPSHOT',
  STATE_REGRESSION: 'STATE_REGRESSION',
  RESTORED: 'RESTORED',
});

export const TUTORIAL_LIMITS = Object.freeze({
  steps: 5,
  maxEvidencePerStep: 4,
  maxAttempts: 8,
  maxEvidenceOnlyProfileActivations: 16,
  namespaceCodeUnits: 128,
  tutorialIdCodeUnits: 128,
  idCodeUnits: 256,
  identityCodeUnits: 256,
});

const FORBIDDEN_SCORE_FIELDS = new Set([
  'styleScore', 'styleScores', 'styleFidelity', 'hudScore', 'hudScores',
  'hudText', 'score', 'scores', 'driverScore', 'overallScore', 'compositeScore',
  'rating', 'xp', 'reward', 'rewards', 'profileWrite', 'profileWrites',
  'learningJob', 'learningJobs', 'createJob', 'createVersion',
]);
const PRESENTATION_FIELDS = new Set([
  'camera', 'cameraMode', 'renderer', 'hud', 'frame', 'frameCount', 'fps',
]);

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function inspectPlainRecord(value) {
  if (!isPlainObject(value)) return { ok: false, reason: TUTORIAL_REASONS.NON_PLAIN_OBJECT, field: null };
  let names;
  try {
    if (Object.getOwnPropertySymbols(value).length > 0) {
      return { ok: false, reason: TUTORIAL_REASONS.SYMBOL_FIELD, field: null };
    }
    names = Object.getOwnPropertyNames(value);
  } catch {
    return { ok: false, reason: TUTORIAL_REASONS.NON_PLAIN_OBJECT, field: null };
  }
  const fields = new Map();
  for (const name of names) {
    let descriptor;
    try {
      descriptor = Object.getOwnPropertyDescriptor(value, name);
    } catch {
      return { ok: false, reason: TUTORIAL_REASONS.NON_PLAIN_OBJECT, field: name };
    }
    if (!descriptor) continue;
    if (descriptor.get || descriptor.set) {
      return { ok: false, reason: TUTORIAL_REASONS.ACCESSOR_FIELD, field: name };
    }
    if (!descriptor.enumerable) {
      return { ok: false, reason: TUTORIAL_REASONS.NON_ENUMERABLE_FIELD, field: name };
    }
    fields.set(name, descriptor.value);
  }
  return { ok: true, fields, names };
}

function refuse(reason, extras) {
  const out = { ok: false, status: 'REFUSED', reason };
  if (extras) {
    for (const key of Object.keys(extras)) {
      if (extras[key] !== undefined) out[key] = extras[key];
    }
  }
  return deepFreeze(out);
}

function allow(extras) {
  const out = { ok: true, status: 'OK', reason: null };
  if (extras) {
    for (const key of Object.keys(extras)) {
      if (extras[key] !== undefined) out[key] = extras[key];
    }
  }
  return deepFreeze(out);
}

function validateOperationInput(raw, allowedKeys, requiredKeys, label = 'input') {
  if (raw === undefined) {
    if (requiredKeys.length > 0) return { ok: false, reason: TUTORIAL_REASONS.MISSING_FIELD, field: requiredKeys[0] };
    return { ok: true, fields: new Map() };
  }
  const inspected = inspectPlainRecord(raw);
  if (!inspected.ok) return { ok: false, reason: inspected.reason, field: inspected.field ?? label };
  for (const name of inspected.names) {
    if (FORBIDDEN_SCORE_FIELDS.has(name)) {
      return { ok: false, reason: 'STYLE_SCORE_INPUT_REJECTED', field: name };
    }
    if (PRESENTATION_FIELDS.has(name)) {
      return { ok: false, reason: 'PRESENTATION_INPUT_REJECTED', field: name };
    }
    if (!allowedKeys.includes(name)) {
      return { ok: false, reason: TUTORIAL_REASONS.UNKNOWN_FIELD, field: name };
    }
  }
  for (const name of requiredKeys) {
    if (!inspected.fields.has(name) || inspected.fields.get(name) === undefined) {
      return { ok: false, reason: TUTORIAL_REASONS.MISSING_FIELD, field: name };
    }
  }
  return { ok: true, fields: inspected.fields };
}

/** Stable tutorial instance identity derived from `(namespace, tutorialId, attempt)`. */
export function tutorialInstanceId(namespace, tutorialId, attempt) {
  if (!isBoundedId(namespace, TUTORIAL_LIMITS.namespaceCodeUnits)) {
    throw makeConfigError('namespace must be a bounded non-empty identifier', TUTORIAL_REASONS.INVALID_NAMESPACE, 'namespace');
  }
  if (!isBoundedId(tutorialId, TUTORIAL_LIMITS.tutorialIdCodeUnits)) {
    throw makeConfigError('tutorialId must be a bounded non-empty identifier', TUTORIAL_REASONS.INVALID_TUTORIAL_ID, 'tutorialId');
  }
  if (!isPositiveSafeInteger(attempt) || attempt > TUTORIAL_LIMITS.maxAttempts) {
    throw makeConfigError(
      `attempt must be an integer in 1..${TUTORIAL_LIMITS.maxAttempts}`,
      TUTORIAL_REASONS.INVALID_ATTEMPT,
      'attempt',
      RangeError,
    );
  }
  const id = `ti1:${attempt}:${namespace.length}:${namespace}:${tutorialId.length}:${tutorialId}`;
  if (id.length > TUTORIAL_LIMITS.identityCodeUnits) {
    throw makeConfigError(
      `tutorial identity exceeds ${TUTORIAL_LIMITS.identityCodeUnits} code units`,
      TUTORIAL_REASONS.IDENTITY_LIMIT,
      'instanceId',
      RangeError,
    );
  }
  return id;
}

function makeConfigError(message, reason, field, Type = TypeError) {
  const error = new Type(`${message} (${reason})${field ? `: ${field}` : ''}`);
  error.reason = reason;
  if (field !== undefined) error.field = field;
  return error;
}

const COUNTER_KEYS = Object.freeze([
  'starts', 'retries', 'pauses', 'resumes', 'skipSteps', 'skipTutorials',
  'observationsAccepted', 'observationsIgnored', 'observationsRefused',
  'observationsDiscarded', 'observationsDuplicate', 'profileActivationsObserved',
  'refusedLearning', 'forgedSnapshotsRejected',
]);

function createCounters() {
  const counters = {};
  for (const key of COUNTER_KEYS) counters[key] = 0;
  return counters;
}

function cloneCounters(source) {
  const out = {};
  for (const key of COUNTER_KEYS) out[key] = source[key];
  return out;
}

function makeSteps() {
  return TUTORIAL_STEPS.map((stepId) => ({
    stepId,
    status: TUTORIAL_STEP_STATUSES.PENDING,
    evidenceIds: [],
  }));
}

function makeAttemptFromSnapshot(raw) {
  return {
    instanceId: raw.instanceId,
    attempt: raw.attempt,
    state: raw.state,
    steps: raw.steps.map((step) => ({
      stepId: step.stepId,
      status: step.status,
      evidenceIds: [...step.evidenceIds],
    })),
    currentStepIndex: raw.currentStepIndex,
    selectedTaxiId: raw.selectedTaxiId,
    selectedTaxiKind: raw.selectedTaxiKind,
    activeRide: raw.activeRide ? { ...raw.activeRide } : null,
    completedRide: raw.completedRide ? { ...raw.completedRide } : null,
    completedBy: raw.completedBy,
    completedTick: raw.completedTick,
    startedTick: raw.startedTick,
    refusedLearning: raw.refusedLearning,
    skippedAny: raw.skippedAny,
    evidenceOnlyProfileActivations: raw.evidenceOnlyProfileActivations.map((entry) => ({ ...entry })),
  };
}

function snapshotAttempt(attempt) {
  return {
    instanceId: attempt.instanceId,
    attempt: attempt.attempt,
    state: attempt.state,
    steps: attempt.steps.map((step) => ({
      stepId: step.stepId,
      status: step.status,
      evidenceIds: [...step.evidenceIds],
    })),
    currentStepIndex: attempt.currentStepIndex,
    selectedTaxiId: attempt.selectedTaxiId,
    selectedTaxiKind: attempt.selectedTaxiKind,
    activeRide: attempt.activeRide ? { ...attempt.activeRide } : null,
    completedRide: attempt.completedRide ? { ...attempt.completedRide } : null,
    completedBy: attempt.completedBy,
    completedTick: attempt.completedTick,
    startedTick: attempt.startedTick,
    refusedLearning: attempt.refusedLearning,
    skippedAny: attempt.skippedAny,
    evidenceOnlyProfileActivations: attempt.evidenceOnlyProfileActivations.map((entry) => ({ ...entry })),
  };
}

function addEvidence(step, evidenceId) {
  if (step.evidenceIds.includes(evidenceId)) return false;
  step.evidenceIds.push(evidenceId);
  while (step.evidenceIds.length > TUTORIAL_LIMITS.maxEvidencePerStep) {
    step.evidenceIds.shift();
  }
  return true;
}

/**
 * Validate a tutorial snapshot against optional module identity options.
 * Pure: never mutates or constructs live tutorial state.
 */
export function validateTutorialSnapshot(rawInput, options = {}) {
  const optionsInspected = inspectPlainRecord(options);
  if (!optionsInspected.ok) return refuse(TUTORIAL_REASONS.INVALID_OPTIONS, { field: 'options' });
  for (const name of optionsInspected.names) {
    if (!['namespace', 'tutorialId', 'tick', 'attemptsStarted', 'completed'].includes(name)) {
      return refuse(TUTORIAL_REASONS.INVALID_OPTIONS, { field: `options.${name}` });
    }
  }
  const expectedNamespace = optionsInspected.fields.has('namespace') ? optionsInspected.fields.get('namespace') : null;
  const expectedTutorialId = optionsInspected.fields.has('tutorialId') ? optionsInspected.fields.get('tutorialId') : null;
  const minimumTick = optionsInspected.fields.has('tick') ? optionsInspected.fields.get('tick') : 0;
  if (!isNonNegativeSafeInteger(minimumTick)) return refuse(TUTORIAL_REASONS.INVALID_OPTIONS, { field: 'tick' });

  const inspected = inspectPlainRecord(rawInput);
  if (!inspected.ok) return refuse(TUTORIAL_REASONS.SNAPSHOT_INVALID, { field: inspected.field ?? 'snapshot' });
  const allowed = [
    'version', 'schemaVersion', 'kind', 'units', 'tickHz', 'fixedDt', 'tutorialId',
    'namespace', 'tick', 'attemptsStarted', 'counters', 'instance',
  ];
  for (const name of inspected.names) {
    if (!allowed.includes(name)) return refuse(TUTORIAL_REASONS.SNAPSHOT_INVALID, { field: name });
  }
  for (const name of allowed) {
    if (!inspected.fields.has(name) || inspected.fields.get(name) === undefined) {
      return refuse(TUTORIAL_REASONS.SNAPSHOT_INVALID, { field: name });
    }
  }
  const fields = inspected.fields;
  if (fields.get('version') !== TUTORIAL_VERSION
    || fields.get('schemaVersion') !== TUTORIAL_SCHEMA_VERSION
    || fields.get('kind') !== 'tutorial-snapshot'
    || fields.get('units') !== TUTORIAL_UNITS
    || fields.get('tickHz') !== TUTORIAL_TICK_HZ
    || fields.get('fixedDt') !== TUTORIAL_FIXED_DT) {
    return refuse(TUTORIAL_REASONS.SNAPSHOT_INVALID, { field: 'version' });
  }
  const namespace = fields.get('namespace');
  const tutorialId = fields.get('tutorialId');
  if (!isBoundedId(namespace, TUTORIAL_LIMITS.namespaceCodeUnits)) {
    return refuse(TUTORIAL_REASONS.INVALID_NAMESPACE, { field: 'namespace' });
  }
  if (!isBoundedId(tutorialId, TUTORIAL_LIMITS.tutorialIdCodeUnits)) {
    return refuse(TUTORIAL_REASONS.INVALID_TUTORIAL_ID, { field: 'tutorialId' });
  }
  if (expectedNamespace !== null && namespace !== expectedNamespace) {
    return refuse(TUTORIAL_REASONS.SNAPSHOT_INVALID, { field: 'namespace' });
  }
  if (expectedTutorialId !== null && tutorialId !== expectedTutorialId) {
    return refuse(TUTORIAL_REASONS.SNAPSHOT_INVALID, { field: 'tutorialId' });
  }
  const tick = fields.get('tick');
  if (!isNonNegativeSafeInteger(tick)) return refuse(TUTORIAL_REASONS.INVALID_TICK, { field: 'tick' });
  if (tick < minimumTick) return refuse(TUTORIAL_REASONS.STALE_SNAPSHOT, { field: 'tick' });
  const attemptsStarted = fields.get('attemptsStarted');
  if (!isNonNegativeSafeInteger(attemptsStarted) || attemptsStarted > TUTORIAL_LIMITS.maxAttempts) {
    return refuse(TUTORIAL_REASONS.INVALID_ATTEMPT, { field: 'attemptsStarted' });
  }
  if (optionsInspected.fields.has('attemptsStarted')
    && attemptsStarted < optionsInspected.fields.get('attemptsStarted')) {
    return refuse(TUTORIAL_REASONS.STATE_REGRESSION, { field: 'attemptsStarted' });
  }

  let counters;
  const rawCounters = fields.get('counters');
  const countersInspected = inspectPlainRecord(rawCounters);
  if (!countersInspected.ok || countersInspected.names.length !== COUNTER_KEYS.length) {
    return refuse(TUTORIAL_REASONS.SNAPSHOT_INVALID, { field: 'counters' });
  }
  counters = createCounters();
  for (const name of COUNTER_KEYS) {
    if (!countersInspected.fields.has(name)) {
      return refuse(TUTORIAL_REASONS.SNAPSHOT_INVALID, { field: `counters.${name}` });
    }
    const value = countersInspected.fields.get(name);
    if (!isNonNegativeSafeInteger(value)) {
      return refuse(TUTORIAL_REASONS.SNAPSHOT_INVALID, { field: `counters.${name}` });
    }
    counters[name] = value;
  }

  const rawInstance = fields.get('instance');
  if (rawInstance === null) {
    if (attemptsStarted !== 0) return refuse(TUTORIAL_REASONS.SNAPSHOT_INVALID, { field: 'attemptsStarted' });
    const normalized = deepFreeze({
      version: TUTORIAL_VERSION,
      schemaVersion: TUTORIAL_SCHEMA_VERSION,
      kind: 'tutorial-snapshot',
      units: TUTORIAL_UNITS,
      tickHz: TUTORIAL_TICK_HZ,
      fixedDt: TUTORIAL_FIXED_DT,
      tutorialId,
      namespace,
      tick,
      attemptsStarted,
      counters,
      instance: null,
    });
    return deepFreeze({ ok: true, reason: null, snapshot: normalized });
  }

  const instInspected = inspectPlainRecord(rawInstance);
  if (!instInspected.ok) return refuse(TUTORIAL_REASONS.SNAPSHOT_INVALID, { field: 'instance' });
  const instKeys = [
    'instanceId', 'attempt', 'state', 'steps', 'currentStepIndex', 'selectedTaxiId',
    'selectedTaxiKind', 'activeRide', 'completedRide', 'completedBy', 'completedTick',
    'startedTick', 'refusedLearning', 'skippedAny', 'evidenceOnlyProfileActivations',
  ];
  for (const name of instInspected.names) {
    if (!instKeys.includes(name)) return refuse(TUTORIAL_REASONS.SNAPSHOT_INVALID, { field: `instance.${name}` });
  }
  for (const name of instKeys) {
    if (!instInspected.fields.has(name) || instInspected.fields.get(name) === undefined) {
      return refuse(TUTORIAL_REASONS.SNAPSHOT_INVALID, { field: `instance.${name}` });
    }
  }
  const inst = instInspected.fields;
  const attemptNumber = inst.get('attempt');
  if (!isPositiveSafeInteger(attemptNumber) || attemptNumber > TUTORIAL_LIMITS.maxAttempts
    || attemptNumber !== attemptsStarted) {
    return refuse(TUTORIAL_REASONS.INVALID_ATTEMPT, { field: 'instance.attempt' });
  }
  let expectedId;
  try {
    expectedId = tutorialInstanceId(namespace, tutorialId, attemptNumber);
  } catch (error) {
    return refuse(error.reason ?? TUTORIAL_REASONS.IDENTITY_LIMIT, { field: 'instance.instanceId' });
  }
  if (inst.get('instanceId') !== expectedId) {
    return refuse(TUTORIAL_REASONS.SNAPSHOT_INVALID, { field: 'instance.instanceId' });
  }
  const state = inst.get('state');
  if (!STATE_SET.has(state)) return refuse(TUTORIAL_REASONS.SNAPSHOT_INVALID, { field: 'instance.state' });
  const startedTick = inst.get('startedTick');
  if (!isNonNegativeSafeInteger(startedTick) || startedTick > tick) {
    return refuse(TUTORIAL_REASONS.INVALID_TICK, { field: 'instance.startedTick' });
  }
  const currentStepIndex = inst.get('currentStepIndex');
  if (!isNonNegativeSafeInteger(currentStepIndex) || currentStepIndex > TUTORIAL_STEP_COUNT) {
    return refuse(TUTORIAL_REASONS.SNAPSHOT_INVALID, { field: 'instance.currentStepIndex' });
  }
  const rawSteps = inst.get('steps');
  if (!Array.isArray(rawSteps) || rawSteps.length !== TUTORIAL_STEP_COUNT) {
    return refuse(TUTORIAL_REASONS.SNAPSHOT_INVALID, { field: 'instance.steps' });
  }
  const steps = [];
  for (let index = 0; index < TUTORIAL_STEP_COUNT; index += 1) {
    const rawStep = rawSteps[index];
    const stepInspected = inspectPlainRecord(rawStep);
    if (!stepInspected.ok) return refuse(TUTORIAL_REASONS.SNAPSHOT_INVALID, { field: `instance.steps[${index}]` });
    for (const name of stepInspected.names) {
      if (!['stepId', 'status', 'evidenceIds'].includes(name)) {
        return refuse(TUTORIAL_REASONS.SNAPSHOT_INVALID, { field: `instance.steps[${index}].${name}` });
      }
    }
    for (const name of ['stepId', 'status', 'evidenceIds']) {
      if (!stepInspected.fields.has(name)) {
        return refuse(TUTORIAL_REASONS.SNAPSHOT_INVALID, { field: `instance.steps[${index}].${name}` });
      }
    }
    if (stepInspected.fields.get('stepId') !== TUTORIAL_STEPS[index]) {
      return refuse(TUTORIAL_REASONS.SNAPSHOT_INVALID, { field: `instance.steps[${index}].stepId` });
    }
    const status = stepInspected.fields.get('status');
    if (!STEP_STATUS_SET.has(status)) {
      return refuse(TUTORIAL_REASONS.SNAPSHOT_INVALID, { field: `instance.steps[${index}].status` });
    }
    if (index < currentStepIndex && status === TUTORIAL_STEP_STATUSES.PENDING) {
      return refuse(TUTORIAL_REASONS.SNAPSHOT_INVALID, { field: `instance.steps[${index}].status` });
    }
    if (index >= currentStepIndex && status !== TUTORIAL_STEP_STATUSES.PENDING) {
      return refuse(TUTORIAL_REASONS.SNAPSHOT_INVALID, { field: `instance.steps[${index}].status` });
    }
    const rawEvidence = stepInspected.fields.get('evidenceIds');
    if (!Array.isArray(rawEvidence) || rawEvidence.length > TUTORIAL_LIMITS.maxEvidencePerStep) {
      return refuse(TUTORIAL_REASONS.SNAPSHOT_INVALID, { field: `instance.steps[${index}].evidenceIds` });
    }
    const evidenceIds = [];
    const seenEvidence = new Set();
    for (let evidenceIndex = 0; evidenceIndex < rawEvidence.length; evidenceIndex += 1) {
      const evidenceId = rawEvidence[evidenceIndex];
      if (!isBoundedId(evidenceId, TUTORIAL_LIMITS.idCodeUnits) || seenEvidence.has(evidenceId)) {
        return refuse(TUTORIAL_REASONS.SNAPSHOT_INVALID, { field: `instance.steps[${index}].evidenceIds[${evidenceIndex}]` });
      }
      seenEvidence.add(evidenceId);
      evidenceIds.push(evidenceId);
    }
    steps.push({ stepId: TUTORIAL_STEPS[index], status, evidenceIds });
  }

  const completedBy = inst.get('completedBy');
  const completedTick = inst.get('completedTick');
  const skippedAny = inst.get('skippedAny');
  if (typeof skippedAny !== 'boolean') return refuse(TUTORIAL_REASONS.SNAPSHOT_INVALID, { field: 'instance.skippedAny' });
  const anySkipped = steps.some((step) => step.status === TUTORIAL_STEP_STATUSES.SKIPPED);
  if (skippedAny !== anySkipped) return refuse(TUTORIAL_REASONS.SNAPSHOT_INVALID, { field: 'instance.skippedAny' });
  if (state === TUTORIAL_STATES.COMPLETED) {
    if (currentStepIndex !== TUTORIAL_STEP_COUNT) {
      return refuse(TUTORIAL_REASONS.SNAPSHOT_INVALID, { field: 'instance.currentStepIndex' });
    }
    if (!COMPLETED_BY_SET.has(completedBy)) {
      return refuse(TUTORIAL_REASONS.SNAPSHOT_INVALID, { field: 'instance.completedBy' });
    }
    if (!isNonNegativeSafeInteger(completedTick) || completedTick < startedTick || completedTick > tick) {
      return refuse(TUTORIAL_REASONS.INVALID_TICK, { field: 'instance.completedTick' });
    }
    if (completedBy === TUTORIAL_COMPLETED_BY.PLAY && anySkipped) {
      return refuse(TUTORIAL_REASONS.SNAPSHOT_INVALID, { field: 'instance.completedBy' });
    }
    if (completedBy === TUTORIAL_COMPLETED_BY.SKIP && !anySkipped) {
      return refuse(TUTORIAL_REASONS.SNAPSHOT_INVALID, { field: 'instance.completedBy' });
    }
  } else {
    if (currentStepIndex >= TUTORIAL_STEP_COUNT) {
      return refuse(TUTORIAL_REASONS.SNAPSHOT_INVALID, { field: 'instance.currentStepIndex' });
    }
    if (completedBy !== null || completedTick !== null) {
      return refuse(TUTORIAL_REASONS.SNAPSHOT_INVALID, { field: 'instance.completedBy' });
    }
  }

  const selectedTaxiId = inst.get('selectedTaxiId');
  const selectedTaxiKind = inst.get('selectedTaxiKind');
  if (selectedTaxiId === null) {
    if (selectedTaxiKind !== null) return refuse(TUTORIAL_REASONS.SNAPSHOT_INVALID, { field: 'instance.selectedTaxiKind' });
  } else {
    if (!isBoundedId(selectedTaxiId, TUTORIAL_LIMITS.idCodeUnits) || selectedTaxiKind !== TUTORIAL_DRIVER_KINDS.TAXI) {
      return refuse(TUTORIAL_REASONS.SNAPSHOT_INVALID, { field: 'instance.selectedTaxiId' });
    }
  }

  const validateRide = (rawRide, path, allowDropoff) => {
    if (rawRide === null) return { ok: true, value: null };
    const rideInspected = inspectPlainObjectStrict(rawRide);
    if (!rideInspected.ok) return { ok: false, field: path };
    const allowedKeys = ['rideId', 'vehicleId', 'pickupTick', 'pickupEventId'];
    if (allowDropoff) allowedKeys.push('dropoffTick');
    for (const name of Object.keys(rideInspected.fields)) {
      if (!allowedKeys.includes(name)) return { ok: false, field: `${path}.${name}` };
    }
    if (!isBoundedId(rideInspected.fields.rideId, TUTORIAL_LIMITS.idCodeUnits)
      || !isBoundedId(rideInspected.fields.vehicleId, TUTORIAL_LIMITS.idCodeUnits)
      || !isNonNegativeSafeInteger(rideInspected.fields.pickupTick)
      || rideInspected.fields.pickupTick > tick
      || !isBoundedId(rideInspected.fields.pickupEventId, TUTORIAL_LIMITS.idCodeUnits)) {
      return { ok: false, field: path };
    }
    if (allowDropoff) {
      if (!isNonNegativeSafeInteger(rideInspected.fields.dropoffTick)
        || rideInspected.fields.dropoffTick < rideInspected.fields.pickupTick
        || rideInspected.fields.dropoffTick > tick) {
        return { ok: false, field: `${path}.dropoffTick` };
      }
    }
    return { ok: true, value: { ...rideInspected.fields } };
  };
  const activeRideResult = validateRide(inst.get('activeRide'), 'instance.activeRide', false);
  if (!activeRideResult.ok) return refuse(TUTORIAL_REASONS.SNAPSHOT_INVALID, { field: activeRideResult.field });
  const completedRideResult = validateRide(inst.get('completedRide'), 'instance.completedRide', true);
  if (!completedRideResult.ok) return refuse(TUTORIAL_REASONS.SNAPSHOT_INVALID, { field: completedRideResult.field });
  if (state === TUTORIAL_STATES.COMPLETED) {
    if (activeRideResult.value !== null) {
      return refuse(TUTORIAL_REASONS.SNAPSHOT_INVALID, { field: 'instance.activeRide' });
    }
    if (completedBy === TUTORIAL_COMPLETED_BY.PLAY) {
      if (completedRideResult.value === null) {
        return refuse(TUTORIAL_REASONS.SNAPSHOT_INVALID, { field: 'instance.completedRide' });
      }
      if (completedRideResult.value.vehicleId !== selectedTaxiId) {
        return refuse(TUTORIAL_REASONS.SNAPSHOT_INVALID, { field: 'instance.completedRide.vehicleId' });
      }
    }
  } else if (completedRideResult.value !== null) {
    return refuse(TUTORIAL_REASONS.SNAPSHOT_INVALID, { field: 'instance.completedRide' });
  }
  if (activeRideResult.value !== null) {
    if (selectedTaxiId === null || activeRideResult.value.vehicleId !== selectedTaxiId) {
      return refuse(TUTORIAL_REASONS.SNAPSHOT_INVALID, { field: 'instance.activeRide.vehicleId' });
    }
  }

  const refusedLearning = inst.get('refusedLearning');
  if (!isNonNegativeSafeInteger(refusedLearning)) {
    return refuse(TUTORIAL_REASONS.SNAPSHOT_INVALID, { field: 'instance.refusedLearning' });
  }
  const rawActivations = inst.get('evidenceOnlyProfileActivations');
  if (!Array.isArray(rawActivations)
    || rawActivations.length > TUTORIAL_LIMITS.maxEvidenceOnlyProfileActivations) {
    return refuse(TUTORIAL_REASONS.SNAPSHOT_INVALID, { field: 'instance.evidenceOnlyProfileActivations' });
  }
  const evidenceOnly = [];
  let previousTick = -1;
  for (let index = 0; index < rawActivations.length; index += 1) {
    const entryInspected = inspectPlainObjectStrict(rawActivations[index]);
    if (!entryInspected.ok) {
      return refuse(TUTORIAL_REASONS.SNAPSHOT_INVALID, { field: `instance.evidenceOnlyProfileActivations[${index}]` });
    }
    for (const name of Object.keys(entryInspected.fields)) {
      if (!['profileVersionId', 'tick'].includes(name)) {
        return refuse(TUTORIAL_REASONS.SNAPSHOT_INVALID, { field: `instance.evidenceOnlyProfileActivations[${index}].${name}` });
      }
    }
    const versionId = entryInspected.fields.profileVersionId;
    const activationTick = entryInspected.fields.tick;
    if (!isBoundedId(versionId, TUTORIAL_LIMITS.idCodeUnits)
      || !isNonNegativeSafeInteger(activationTick) || activationTick > tick || activationTick < previousTick) {
      return refuse(TUTORIAL_REASONS.SNAPSHOT_INVALID, { field: `instance.evidenceOnlyProfileActivations[${index}]` });
    }
    previousTick = activationTick;
    evidenceOnly.push({ profileVersionId: versionId, tick: activationTick });
  }

  const instance = {
    instanceId: expectedId,
    attempt: attemptNumber,
    state,
    steps,
    currentStepIndex,
    selectedTaxiId,
    selectedTaxiKind,
    activeRide: activeRideResult.value,
    completedRide: completedRideResult.value,
    completedBy: state === TUTORIAL_STATES.COMPLETED ? completedBy : null,
    completedTick: state === TUTORIAL_STATES.COMPLETED ? completedTick : null,
    startedTick,
    refusedLearning,
    skippedAny,
    evidenceOnlyProfileActivations: evidenceOnly,
  };
  const normalized = deepFreeze({
    version: TUTORIAL_VERSION,
    schemaVersion: TUTORIAL_SCHEMA_VERSION,
    kind: 'tutorial-snapshot',
    units: TUTORIAL_UNITS,
    tickHz: TUTORIAL_TICK_HZ,
    fixedDt: TUTORIAL_FIXED_DT,
    tutorialId,
    namespace,
    tick,
    attemptsStarted,
    counters,
    instance,
  });
  return deepFreeze({ ok: true, reason: null, snapshot: normalized });
}

function inspectPlainObjectStrict(value) {
  if (!isPlainObject(value)) return { ok: false, fields: {} };
  const names = Object.getOwnPropertyNames(value);
  if (Object.getOwnPropertySymbols(value).length > 0) return { ok: false, fields: {} };
  const fields = {};
  for (const name of names) {
    const descriptor = Object.getOwnPropertyDescriptor(value, name);
    if (!descriptor || descriptor.get || descriptor.set || !descriptor.enumerable) {
      return { ok: false, fields: {} };
    }
    fields[name] = descriptor.value;
  }
  return { ok: true, fields };
}

/**
 * Create a pure tutorial controller. Options accept `{ namespace?, tutorialId?,
 * tick? }`; unknown options throw with a closed reason. At most one live
 * instance exists; the module never creates profiles, learning jobs or XP.
 */
export function createTutorial(options = {}) {
  const inspected = inspectPlainRecord(options);
  if (!inspected.ok) {
    throw makeConfigError('tutorial options must be a plain object', inspected.reason, inspected.field);
  }
  for (const name of inspected.names) {
    if (!['namespace', 'tutorialId', 'tick'].includes(name)) {
      throw makeConfigError(`unknown tutorial option "${name}"`, TUTORIAL_REASONS.INVALID_OPTIONS, name);
    }
  }
  const namespace = inspected.fields.has('namespace') ? inspected.fields.get('namespace') : TUTORIAL_NAMESPACE;
  if (!isBoundedId(namespace, TUTORIAL_LIMITS.namespaceCodeUnits)) {
    throw makeConfigError('namespace must be a bounded non-empty identifier', TUTORIAL_REASONS.INVALID_NAMESPACE, 'namespace');
  }
  const tutorialId = inspected.fields.has('tutorialId') ? inspected.fields.get('tutorialId') : TUTORIAL_ID;
  if (!isBoundedId(tutorialId, TUTORIAL_LIMITS.tutorialIdCodeUnits)) {
    throw makeConfigError('tutorialId must be a bounded non-empty identifier', TUTORIAL_REASONS.INVALID_TUTORIAL_ID, 'tutorialId');
  }
  let clock = 0;
  if (inspected.fields.has('tick')) {
    clock = inspected.fields.get('tick');
    if (!isNonNegativeSafeInteger(clock)) {
      throw makeConfigError('tick must be a non-negative safe integer', TUTORIAL_REASONS.INVALID_TICK, 'tick');
    }
  }
  let attemptsStarted = 0;
  let current = null;
  const counters = createCounters();

  function newAttempt(attempt, tick) {
    return {
      instanceId: tutorialInstanceId(namespace, tutorialId, attempt),
      attempt,
      state: TUTORIAL_STATES.ACTIVE,
      steps: makeSteps(),
      currentStepIndex: 0,
      selectedTaxiId: null,
      selectedTaxiKind: null,
      activeRide: null,
      completedRide: null,
      completedBy: null,
      completedTick: null,
      startedTick: tick,
      refusedLearning: 0,
      skippedAny: false,
      evidenceOnlyProfileActivations: [],
    };
  }

  function currentStepId() {
    if (!current || current.currentStepIndex >= TUTORIAL_STEP_COUNT) return null;
    return TUTORIAL_STEPS[current.currentStepIndex];
  }

  function stepState() {
    return current ? current.steps[current.currentStepIndex] : null;
  }

  function resultBase(extra) {
    const out = {
      instanceId: current ? current.instanceId : null,
      attempt: current ? current.attempt : 0,
      state: current ? current.state : null,
      currentStep: currentStepId(),
      stepIndex: current ? current.currentStepIndex : 0,
      tick: clock,
      ...extra,
    };
    return deepFreeze(out);
  }

  function parseTickInput(input, label) {
    const checked = validateOperationInput(input, ['tick'], [], label);
    if (!checked.ok) return checked;
    let tick = clock;
    if (checked.fields.has('tick')) {
      tick = checked.fields.get('tick');
      if (!isNonNegativeSafeInteger(tick)) {
        return { ok: false, reason: TUTORIAL_REASONS.INVALID_TICK, field: 'tick' };
      }
    }
    return { ok: true, tick };
  }

  function handleObservationStart(raw, allowed, required, label) {
    const checked = validateOperationInput(raw, allowed, required, label);
    if (!checked.ok) return { ok: false, response: refuse(checked.reason, { field: checked.field }) };
    const tick = checked.fields.get('tick');
    if (!isNonNegativeSafeInteger(tick)) {
      return { ok: false, response: refuse(TUTORIAL_REASONS.INVALID_TICK, { field: 'tick' }) };
    }
    if (current === null) {
      return { ok: false, response: refuse(TUTORIAL_REASONS.TUTORIAL_NOT_STARTED) };
    }
    if (tick < clock) {
      counters.observationsDiscarded += 1;
      return {
        ok: false,
        response: resultBase({
          ok: true,
          discarded: true,
          applied: false,
          advanced: false,
          status: TUTORIAL_OBSERVATION_STATUSES.DISCARDED,
          reason: TUTORIAL_REASONS.STALE_TICK,
        }),
      };
    }
    clock = tick;
    if (current.state === TUTORIAL_STATES.PAUSED) {
      counters.observationsRefused += 1;
      return {
        ok: false,
        response: resultBase({
          ok: false,
          status: TUTORIAL_OBSERVATION_STATUSES.REFUSED,
          reason: TUTORIAL_REASONS.TUTORIAL_PAUSED,
          applied: false,
          advanced: false,
        }),
      };
    }
    if (current.state === TUTORIAL_STATES.COMPLETED) {
      counters.observationsRefused += 1;
      return {
        ok: false,
        response: resultBase({
          ok: false,
          status: TUTORIAL_OBSERVATION_STATUSES.REFUSED,
          reason: TUTORIAL_REASONS.TUTORIAL_COMPLETED,
          applied: false,
          advanced: false,
        }),
      };
    }
    return { ok: true, fields: checked.fields, tick };
  }

  function completeAttempt(tick, completedBy) {
    current.state = TUTORIAL_STATES.COMPLETED;
    current.currentStepIndex = TUTORIAL_STEP_COUNT;
    current.completedBy = completedBy;
    current.completedTick = tick;
    if (completedBy === TUTORIAL_COMPLETED_BY.PLAY) current.skippedAny = false;
    else current.skippedAny = true;
  }

  function start(raw) {
    const parsed = parseTickInput(raw, 'start');
    if (!parsed.ok) return refuse(parsed.reason, { field: parsed.field });
    const tick = parsed.tick;
    if (tick < clock) return refuse(TUTORIAL_REASONS.STALE_TICK, { field: 'tick' });
    if (current !== null) {
      return refuse(
        current.state === TUTORIAL_STATES.COMPLETED
          ? TUTORIAL_REASONS.TUTORIAL_ALREADY_COMPLETED
          : TUTORIAL_REASONS.TUTORIAL_ALREADY_ACTIVE,
        { instanceId: current.instanceId, state: current.state },
      );
    }
    clock = tick;
    attemptsStarted = 1;
    current = newAttempt(1, tick);
    counters.starts += 1;
    return resultBase({
      ok: true,
      status: 'STARTED',
      reason: null,
      step: TUTORIAL_STEPS[0],
    });
  }

  function retry(raw) {
    const parsed = parseTickInput(raw, 'retry');
    if (!parsed.ok) return refuse(parsed.reason, { field: parsed.field });
    const tick = parsed.tick;
    if (current === null) return refuse(TUTORIAL_REASONS.TUTORIAL_NOT_STARTED);
    if (tick < clock) return refuse(TUTORIAL_REASONS.STALE_TICK, { field: 'tick' });
    clock = tick;
    if (current.state === TUTORIAL_STATES.COMPLETED) {
      return refuse(TUTORIAL_REASONS.TUTORIAL_COMPLETED, { instanceId: current.instanceId });
    }
    if (attemptsStarted >= TUTORIAL_LIMITS.maxAttempts) {
      return refuse(TUTORIAL_REASONS.ATTEMPT_LIMIT, { attemptsStarted });
    }
    const previousInstanceId = current.instanceId;
    attemptsStarted += 1;
    current = newAttempt(attemptsStarted, tick);
    counters.retries += 1;
    return resultBase({
      ok: true,
      status: 'RETRIED',
      reason: null,
      previousInstanceId,
      step: TUTORIAL_STEPS[0],
    });
  }

  function pause(raw) {
    const parsed = parseTickInput(raw, 'pause');
    if (!parsed.ok) return refuse(parsed.reason, { field: parsed.field });
    const tick = parsed.tick;
    if (current === null) return refuse(TUTORIAL_REASONS.TUTORIAL_NOT_STARTED);
    if (tick < clock) return refuse(TUTORIAL_REASONS.STALE_TICK, { field: 'tick' });
    clock = tick;
    if (current.state === TUTORIAL_STATES.COMPLETED) {
      return refuse(TUTORIAL_REASONS.TUTORIAL_COMPLETED, { instanceId: current.instanceId });
    }
    if (current.state === TUTORIAL_STATES.PAUSED) {
      return resultBase({ ok: true, status: 'PAUSED', reason: null, alreadyPaused: true });
    }
    current.state = TUTORIAL_STATES.PAUSED;
    counters.pauses += 1;
    return resultBase({ ok: true, status: 'PAUSED', reason: null, alreadyPaused: false });
  }

  function resume(raw) {
    const parsed = parseTickInput(raw, 'resume');
    if (!parsed.ok) return refuse(parsed.reason, { field: parsed.field });
    const tick = parsed.tick;
    if (current === null) return refuse(TUTORIAL_REASONS.TUTORIAL_NOT_STARTED);
    if (tick < clock) return refuse(TUTORIAL_REASONS.STALE_TICK, { field: 'tick' });
    clock = tick;
    if (current.state === TUTORIAL_STATES.COMPLETED) {
      return refuse(TUTORIAL_REASONS.TUTORIAL_COMPLETED, { instanceId: current.instanceId });
    }
    if (current.state !== TUTORIAL_STATES.PAUSED) {
      return resultBase({ ok: true, status: 'ACTIVE', reason: null, alreadyActive: true });
    }
    current.state = TUTORIAL_STATES.ACTIVE;
    counters.resumes += 1;
    return resultBase({ ok: true, status: 'ACTIVE', reason: null, alreadyActive: false });
  }

  function skipStep(raw) {
    const parsed = parseTickInput(raw, 'skipStep');
    if (!parsed.ok) return refuse(parsed.reason, { field: parsed.field });
    const tick = parsed.tick;
    if (current === null) return refuse(TUTORIAL_REASONS.TUTORIAL_NOT_STARTED);
    if (tick < clock) return refuse(TUTORIAL_REASONS.STALE_TICK, { field: 'tick' });
    clock = tick;
    if (current.state === TUTORIAL_STATES.COMPLETED) {
      return refuse(TUTORIAL_REASONS.TUTORIAL_COMPLETED, { instanceId: current.instanceId });
    }
    const step = stepState();
    const skippedStep = step.stepId;
    step.status = TUTORIAL_STEP_STATUSES.SKIPPED;
    addEvidence(step, `skip-step:${skippedStep}:${tick}`);
    current.skippedAny = true;
    current.currentStepIndex += 1;
    let completed = false;
    if (current.currentStepIndex >= TUTORIAL_STEP_COUNT) {
      completeAttempt(tick, TUTORIAL_COMPLETED_BY.SKIP);
      completed = true;
    }
    counters.skipSteps += 1;
    return resultBase({
      ok: true,
      status: 'STEP_SKIPPED',
      reason: null,
      skippedStep,
      nextStep: currentStepId(),
      completed,
      completedBy: current.completedBy,
    });
  }

  function skipTutorial(raw) {
    const parsed = parseTickInput(raw, 'skipTutorial');
    if (!parsed.ok) return refuse(parsed.reason, { field: parsed.field });
    const tick = parsed.tick;
    if (current === null) return refuse(TUTORIAL_REASONS.TUTORIAL_NOT_STARTED);
    if (tick < clock) return refuse(TUTORIAL_REASONS.STALE_TICK, { field: 'tick' });
    clock = tick;
    if (current.state === TUTORIAL_STATES.COMPLETED) {
      return refuse(TUTORIAL_REASONS.TUTORIAL_COMPLETED, { instanceId: current.instanceId });
    }
    const skippedSteps = [];
    for (let index = current.currentStepIndex; index < TUTORIAL_STEP_COUNT; index += 1) {
      const step = current.steps[index];
      if (step.status === TUTORIAL_STEP_STATUSES.PENDING) {
        step.status = TUTORIAL_STEP_STATUSES.SKIPPED;
        addEvidence(step, `skip-tutorial:${step.stepId}:${tick}`);
        skippedSteps.push(step.stepId);
      }
    }
    current.skippedAny = true;
    current.currentStepIndex = TUTORIAL_STEP_COUNT;
    completeAttempt(tick, TUTORIAL_COMPLETED_BY.SKIP);
    counters.skipTutorials += 1;
    return resultBase({
      ok: true,
      status: 'TUTORIAL_SKIPPED',
      reason: null,
      skippedSteps,
      completed: true,
      completedBy: TUTORIAL_COMPLETED_BY.SKIP,
    });
  }

  function observeTaxiSelection(raw) {
    const start = handleObservationStart(
      raw,
      ['vehicleId', 'driverKind', 'tick'],
      ['vehicleId', 'driverKind', 'tick'],
      'taxiSelection',
    );
    if (!start.ok) return start.response;
    const { fields, tick } = start;
    const vehicleId = fields.get('vehicleId');
    const driverKind = fields.get('driverKind');
    if (!isBoundedId(vehicleId, TUTORIAL_LIMITS.idCodeUnits)) {
      counters.observationsRefused += 1;
      return resultBase({ ok: false, status: 'REFUSED', reason: TUTORIAL_REASONS.INVALID_ID, field: 'vehicleId' });
    }
    if (typeof driverKind !== 'string' || !isBoundedId(driverKind, TUTORIAL_LIMITS.idCodeUnits)) {
      counters.observationsRefused += 1;
      return resultBase({ ok: false, status: 'REFUSED', reason: TUTORIAL_REASONS.INVALID_DRIVER_KIND, field: 'driverKind' });
    }
    if (driverKind !== TUTORIAL_DRIVER_KINDS.TAXI) {
      counters.observationsRefused += 1;
      return resultBase({
        ok: false,
        status: 'REFUSED',
        reason: TUTORIAL_REASONS.NOT_A_TAXI,
        driverKind,
        applied: false,
        advanced: false,
      });
    }
    const changed = current.selectedTaxiId !== null && current.selectedTaxiId !== vehicleId;
    let clearedRideId = null;
    if (changed && current.activeRide !== null) {
      clearedRideId = current.activeRide.rideId;
      current.activeRide = null;
    }
    const previousTaxiId = current.selectedTaxiId;
    current.selectedTaxiId = vehicleId;
    current.selectedTaxiKind = TUTORIAL_DRIVER_KINDS.TAXI;
    const step = stepState();
    if (step.stepId === 'SELECT_TAXI') {
      step.status = TUTORIAL_STEP_STATUSES.SATISFIED;
      addEvidence(step, `taxi:${vehicleId}:${tick}`);
      current.currentStepIndex += 1;
      counters.observationsAccepted += 1;
      return resultBase({
        ok: true,
        status: TUTORIAL_OBSERVATION_STATUSES.ACCEPTED,
        accepted: true,
        applied: true,
        advanced: true,
        completedStep: 'SELECT_TAXI',
        nextStep: currentStepId(),
        vehicleId,
        selectedTaxiId: current.selectedTaxiId,
        clearedRideId,
        previousTaxiId,
      });
    }
    counters.observationsIgnored += 1;
    return resultBase({
      ok: true,
      status: TUTORIAL_OBSERVATION_STATUSES.IGNORED,
      ignored: true,
      accepted: false,
      applied: true,
      advanced: false,
      reason: TUTORIAL_REASONS.WRONG_STEP,
      vehicleId,
      selectedTaxiId: current.selectedTaxiId,
      clearedRideId,
      previousTaxiId,
      currentStep: step.stepId,
      expectedStep: step.stepId,
    });
  }

  const MODE_TO_STEP = Object.freeze({
    MANUAL: 'MODE_MANUAL',
    LEARNING: 'MODE_LEARNING',
    AUTO: 'MODE_AUTO',
  });

  function observeMode(raw) {
    const start = handleObservationStart(
      raw,
      ['vehicleId', 'mode', 'learningEligible', 'tick'],
      ['vehicleId', 'mode', 'learningEligible', 'tick'],
      'modeObservation',
    );
    if (!start.ok) return start.response;
    const { fields, tick } = start;
    const vehicleId = fields.get('vehicleId');
    const mode = fields.get('mode');
    const learningEligible = fields.get('learningEligible');
    if (!isBoundedId(vehicleId, TUTORIAL_LIMITS.idCodeUnits)) {
      counters.observationsRefused += 1;
      return resultBase({ ok: false, status: 'REFUSED', reason: TUTORIAL_REASONS.INVALID_ID, field: 'vehicleId' });
    }
    if (typeof mode !== 'string' || !MODE_SET.has(mode)) {
      counters.observationsRefused += 1;
      return resultBase({ ok: false, status: 'REFUSED', reason: TUTORIAL_REASONS.INVALID_MODE, field: 'mode' });
    }
    if (learningEligible !== null && typeof learningEligible !== 'boolean') {
      counters.observationsRefused += 1;
      return resultBase({
        ok: false,
        status: 'REFUSED',
        reason: TUTORIAL_REASONS.INVALID_LEARNING_ELIGIBLE,
        field: 'learningEligible',
      });
    }
    if (mode === 'LEARNING' && learningEligible !== false) {
      current.refusedLearning += 1;
      counters.refusedLearning += 1;
      counters.observationsRefused += 1;
      return resultBase({
        ok: false,
        status: 'REFUSED',
        reason: learningEligible === true
          ? TUTORIAL_REASONS.LEARNING_ELIGIBLE_REFUSED
          : TUTORIAL_REASONS.LEARNING_ELIGIBILITY_NULL_REFUSED,
        refusedLearning: current.refusedLearning,
        mode,
        learningEligible,
        applied: false,
        advanced: false,
      });
    }
    if (learningEligible !== false) {
      counters.observationsRefused += 1;
      return resultBase({
        ok: false,
        status: 'REFUSED',
        reason: TUTORIAL_REASONS.INVALID_LEARNING_ELIGIBLE,
        field: 'learningEligible',
        applied: false,
        advanced: false,
      });
    }
    const expectedStep = MODE_TO_STEP[mode];
    const step = stepState();
    if (step.stepId !== expectedStep) {
      counters.observationsIgnored += 1;
      return resultBase({
        ok: true,
        status: TUTORIAL_OBSERVATION_STATUSES.IGNORED,
        ignored: true,
        accepted: false,
        applied: false,
        advanced: false,
        reason: TUTORIAL_REASONS.WRONG_STEP,
        mode,
        learningEligible,
        expectedStep,
        currentStep: step.stepId,
      });
    }
    if (current.selectedTaxiId === null) {
      counters.observationsRefused += 1;
      return resultBase({
        ok: false,
        status: 'REFUSED',
        reason: TUTORIAL_REASONS.NO_TAXI_SELECTED,
        mode,
        applied: false,
        advanced: false,
      });
    }
    if (vehicleId !== current.selectedTaxiId) {
      counters.observationsRefused += 1;
      return resultBase({
        ok: false,
        status: 'REFUSED',
        reason: TUTORIAL_REASONS.WRONG_VEHICLE,
        vehicleId,
        selectedTaxiId: current.selectedTaxiId,
        applied: false,
        advanced: false,
      });
    }
    step.status = TUTORIAL_STEP_STATUSES.SATISFIED;
    addEvidence(step, `mode:${mode}:${tick}`);
    current.currentStepIndex += 1;
    counters.observationsAccepted += 1;
    return resultBase({
      ok: true,
      status: TUTORIAL_OBSERVATION_STATUSES.ACCEPTED,
      accepted: true,
      applied: true,
      advanced: true,
      completedStep: expectedStep,
      nextStep: currentStepId(),
      mode,
      learningEligible,
      vehicleId,
    });
  }

  function observeRideEvent(raw) {
    const start = handleObservationStart(
      raw,
      ['type', 'rideId', 'vehicleId', 'eventId', 'tick'],
      ['type', 'rideId', 'vehicleId', 'tick'],
      'rideEvent',
    );
    if (!start.ok) return start.response;
    const { fields, tick } = start;
    const type = fields.get('type');
    const rideId = fields.get('rideId');
    const vehicleId = fields.get('vehicleId');
    const rawEventId = fields.has('eventId') ? fields.get('eventId') : undefined;
    if (typeof type !== 'string' || !Object.values(TUTORIAL_RIDE_EVENTS).includes(type)) {
      counters.observationsRefused += 1;
      return resultBase({ ok: false, status: 'REFUSED', reason: TUTORIAL_REASONS.INVALID_EVENT_TYPE, field: 'type' });
    }
    if (!isBoundedId(rideId, TUTORIAL_LIMITS.idCodeUnits)) {
      counters.observationsRefused += 1;
      return resultBase({ ok: false, status: 'REFUSED', reason: TUTORIAL_REASONS.INVALID_ID, field: 'rideId' });
    }
    if (!isBoundedId(vehicleId, TUTORIAL_LIMITS.idCodeUnits)) {
      counters.observationsRefused += 1;
      return resultBase({ ok: false, status: 'REFUSED', reason: TUTORIAL_REASONS.INVALID_ID, field: 'vehicleId' });
    }
    if (rawEventId !== undefined && !isBoundedId(rawEventId, TUTORIAL_LIMITS.idCodeUnits)) {
      counters.observationsRefused += 1;
      return resultBase({ ok: false, status: 'REFUSED', reason: TUTORIAL_REASONS.INVALID_ID, field: 'eventId' });
    }
    const step = stepState();
    if (step.stepId !== 'COMPLETE_RIDE') {
      counters.observationsIgnored += 1;
      return resultBase({
        ok: true,
        status: TUTORIAL_OBSERVATION_STATUSES.IGNORED,
        ignored: true,
        accepted: false,
        applied: false,
        advanced: false,
        reason: TUTORIAL_REASONS.WRONG_STEP,
        eventType: type,
        currentStep: step.stepId,
      });
    }
    if (current.selectedTaxiId === null) {
      counters.observationsRefused += 1;
      return resultBase({
        ok: false,
        status: 'REFUSED',
        reason: TUTORIAL_REASONS.NO_TAXI_SELECTED,
        eventType: type,
        applied: false,
        advanced: false,
      });
    }
    if (vehicleId !== current.selectedTaxiId) {
      counters.observationsRefused += 1;
      return resultBase({
        ok: false,
        status: 'REFUSED',
        reason: TUTORIAL_REASONS.WRONG_TAXI,
        eventType: type,
        vehicleId,
        selectedTaxiId: current.selectedTaxiId,
        applied: false,
        advanced: false,
      });
    }
    const evidenceId = rawEventId ?? `ride:${type}:${rideId}:${vehicleId}:${tick}`;
    if (type === TUTORIAL_RIDE_EVENTS.PICKUP) {
      if (current.activeRide !== null) {
        if (current.activeRide.rideId === rideId) {
          counters.observationsDuplicate += 1;
          return resultBase({
            ok: true,
            status: TUTORIAL_OBSERVATION_STATUSES.DUPLICATE,
            duplicate: true,
            accepted: false,
            applied: false,
            advanced: false,
            reason: TUTORIAL_REASONS.DUPLICATE,
            eventType: type,
            rideId,
          });
        }
        counters.observationsRefused += 1;
        return resultBase({
          ok: false,
          status: 'REFUSED',
          reason: TUTORIAL_REASONS.RIDE_ALREADY_BOARDED,
          eventType: type,
          rideId,
          activeRideId: current.activeRide.rideId,
          applied: false,
          advanced: false,
        });
      }
      current.activeRide = {
        rideId,
        vehicleId,
        pickupTick: tick,
        pickupEventId: evidenceId,
      };
      addEvidence(step, evidenceId);
      counters.observationsAccepted += 1;
      return resultBase({
        ok: true,
        status: TUTORIAL_OBSERVATION_STATUSES.ACCEPTED,
        accepted: true,
        applied: true,
        advanced: false,
        boarded: true,
        completed: false,
        eventType: type,
        rideId,
        vehicleId,
        activeRide: { ...current.activeRide },
      });
    }
    if (current.activeRide === null) {
      counters.observationsRefused += 1;
      return resultBase({
        ok: false,
        status: 'REFUSED',
        reason: TUTORIAL_REASONS.WITHOUT_BOARDING,
        eventType: type,
        rideId,
        applied: false,
        advanced: false,
      });
    }
    if (current.activeRide.rideId !== rideId) {
      counters.observationsRefused += 1;
      return resultBase({
        ok: false,
        status: 'REFUSED',
        reason: TUTORIAL_REASONS.RIDE_MISMATCH,
        eventType: type,
        rideId,
        activeRideId: current.activeRide.rideId,
        applied: false,
        advanced: false,
      });
    }
    addEvidence(step, evidenceId);
    step.status = TUTORIAL_STEP_STATUSES.SATISFIED;
    const completedRide = {
      rideId,
      vehicleId,
      pickupTick: current.activeRide.pickupTick,
      pickupEventId: current.activeRide.pickupEventId,
      dropoffTick: tick,
    };
    current.completedRide = completedRide;
    current.activeRide = null;
    current.currentStepIndex = TUTORIAL_STEP_COUNT;
    const completedBy = current.skippedAny ? TUTORIAL_COMPLETED_BY.SKIP : TUTORIAL_COMPLETED_BY.PLAY;
    completeAttempt(tick, completedBy);
    counters.observationsAccepted += 1;
    return resultBase({
      ok: true,
      status: TUTORIAL_OBSERVATION_STATUSES.ACCEPTED,
      accepted: true,
      applied: true,
      advanced: true,
      boarded: false,
      completed: true,
      completedStep: 'COMPLETE_RIDE',
      completedBy: current.completedBy,
      eventType: type,
      rideId,
      vehicleId,
      completedRide: { ...completedRide },
    });
  }

  function observeProfileActivate(raw) {
    const start = handleObservationStart(
      raw,
      ['profileVersionId', 'tick'],
      ['profileVersionId', 'tick'],
      'profileActivate',
    );
    if (!start.ok) return start.response;
    const { fields, tick } = start;
    const profileVersionId = fields.get('profileVersionId');
    if (!isBoundedId(profileVersionId, TUTORIAL_LIMITS.idCodeUnits)) {
      counters.observationsRefused += 1;
      return resultBase({ ok: false, status: 'REFUSED', reason: TUTORIAL_REASONS.INVALID_ID, field: 'profileVersionId' });
    }
    current.evidenceOnlyProfileActivations.push({ profileVersionId, tick });
    while (current.evidenceOnlyProfileActivations.length > TUTORIAL_LIMITS.maxEvidenceOnlyProfileActivations) {
      current.evidenceOnlyProfileActivations.shift();
    }
    counters.profileActivationsObserved += 1;
    counters.observationsAccepted += 1;
    return resultBase({
      ok: true,
      status: TUTORIAL_OBSERVATION_STATUSES.EVIDENCE_ONLY,
      evidenceOnly: true,
      advanced: false,
      applied: false,
      recorded: true,
      profileVersionId,
      evidenceCount: current.evidenceOnlyProfileActivations.length,
    });
  }

  function readModel() {
    const instance = current;
    if (!instance) {
      return deepFreeze({
        schema: TUTORIAL_READ_MODEL_SCHEMA,
        version: TUTORIAL_VERSION,
        tutorialId,
        namespace,
        started: false,
        instanceId: null,
        attempt: 0,
        attemptsStarted: 0,
        maxAttempts: TUTORIAL_LIMITS.maxAttempts,
        state: null,
        currentStep: null,
        stepIndex: 0,
        stepCount: TUTORIAL_STEP_COUNT,
        steps: [],
        completed: false,
        completedBy: null,
        selectedTaxiId: null,
        selectedTaxiKind: null,
        activeRide: null,
        completedRide: null,
        refusedLearning: 0,
        evidenceOnlyProfileActivations: [],
        startedTick: null,
        completedTick: null,
        tick: clock,
        profileWrites: 0,
        learningJobs: 0,
        xpWrites: 0,
        sideEffects: { profileWrites: 0, learningJobs: 0, xpWrites: 0 },
      });
    }
    return deepFreeze({
      schema: TUTORIAL_READ_MODEL_SCHEMA,
      version: TUTORIAL_VERSION,
      tutorialId,
      namespace,
      started: true,
      instanceId: instance.instanceId,
      attempt: instance.attempt,
      attemptsStarted,
      maxAttempts: TUTORIAL_LIMITS.maxAttempts,
      state: instance.state,
      currentStep: currentStepId(),
      stepIndex: instance.currentStepIndex,
      stepCount: TUTORIAL_STEP_COUNT,
      steps: instance.steps.map((step) => ({
        stepId: step.stepId,
        status: step.status,
        evidenceIds: [...step.evidenceIds],
      })),
      completed: instance.state === TUTORIAL_STATES.COMPLETED,
      completedBy: instance.completedBy,
      selectedTaxiId: instance.selectedTaxiId,
      selectedTaxiKind: instance.selectedTaxiKind,
      activeRide: instance.activeRide ? { ...instance.activeRide } : null,
      completedRide: instance.completedRide ? { ...instance.completedRide } : null,
      refusedLearning: instance.refusedLearning,
      evidenceOnlyProfileActivations: instance.evidenceOnlyProfileActivations.map((entry) => ({ ...entry })),
      startedTick: instance.startedTick,
      completedTick: instance.completedTick,
      tick: clock,
      profileWrites: 0,
      learningJobs: 0,
      xpWrites: 0,
      sideEffects: { profileWrites: 0, learningJobs: 0, xpWrites: 0 },
    });
  }

  function snapshot() {
    return deepFreeze({
      version: TUTORIAL_VERSION,
      schemaVersion: TUTORIAL_SCHEMA_VERSION,
      kind: 'tutorial-snapshot',
      units: TUTORIAL_UNITS,
      tickHz: TUTORIAL_TICK_HZ,
      fixedDt: TUTORIAL_FIXED_DT,
      tutorialId,
      namespace,
      tick: clock,
      attemptsStarted,
      counters: cloneCounters(counters),
      instance: current ? snapshotAttempt(current) : null,
    });
  }

  function restore(rawSnapshot) {
    const validated = validateTutorialSnapshot(rawSnapshot, {
      namespace,
      tutorialId,
      tick: clock,
      attemptsStarted,
    });
    if (!validated.ok) {
      return refuse(validated.reason, {
        restored: false,
        field: validated.field,
      });
    }
    const snap = validated.snapshot;
    if (current && current.state === TUTORIAL_STATES.COMPLETED
      && (snap.instance === null || snap.instance.state !== TUTORIAL_STATES.COMPLETED)) {
      return refuse(TUTORIAL_REASONS.STATE_REGRESSION, { restored: false, field: 'instance.state' });
    }
    clock = snap.tick;
    attemptsStarted = snap.attemptsStarted;
    current = snap.instance ? makeAttemptFromSnapshot(snap.instance) : null;
    for (const key of COUNTER_KEYS) counters[key] = snap.counters[key];
    return deepFreeze({
      ok: true,
      restored: true,
      reason: null,
      status: TUTORIAL_REASONS.RESTORED,
      tick: clock,
      instanceId: current ? current.instanceId : null,
      attempt: current ? current.attempt : 0,
      state: current ? current.state : null,
      currentStep: currentStepId(),
    });
  }

  function stats() {
    return deepFreeze({
      version: TUTORIAL_VERSION,
      schemaVersion: TUTORIAL_SCHEMA_VERSION,
      tickHz: TUTORIAL_TICK_HZ,
      fixedDt: TUTORIAL_FIXED_DT,
      tutorialId,
      namespace,
      tick: clock,
      attemptsStarted,
      started: current !== null,
      state: current ? current.state : null,
      currentStep: currentStepId(),
      completedBy: current ? current.completedBy : null,
      refusedLearning: current ? current.refusedLearning : 0,
      counters: cloneCounters(counters),
      profileWrites: 0,
      learningJobs: 0,
      xpWrites: 0,
    });
  }

  return Object.freeze({
    get namespace() { return namespace; },
    get tutorialId() { return tutorialId; },
    get tick() { return clock; },
    get instanceId() { return current ? current.instanceId : null; },
    get attempt() { return current ? current.attempt : 0; },
    get state() { return current ? current.state : null; },
    get currentStep() { return currentStepId(); },
    start,
    retry,
    pause,
    resume,
    skipStep,
    skipTutorial,
    observeTaxiSelection,
    observeMode,
    observeRideEvent,
    observeProfileActivate,
    readModel,
    snapshot,
    restore,
    stats,
  });
}

export const TUTORIAL_STEP_VALUES = TUTORIAL_STEPS;
export const TUTORIAL_STATE_VALUES = Object.freeze(Object.values(TUTORIAL_STATES));
export const TUTORIAL_REASON_VALUES = Object.freeze(Object.values(TUTORIAL_REASONS));
