/**
 * Fleet challenge mission evaluator — schema `fleet-objective-v1` (PBI 331,
 * Docs/MISSIONS.md §4.6).
 *
 * Contract: two distinct inputs share this schema. `createFleetChallengeBriefing`
 * validates and freezes the pre-start briefing (`status: 'BEFORE_START'`),
 * rejecting any result field and structurally holding `evaluated.rides = 0`
 * and `evaluated.incidents = 0`. It displays the immutable window
 * (`[startTick, endTick]` inclusive, `durationTicks = windowTicks`, default
 * 43,200 ticks = 6 min at 120 Hz, maximum 10,368,000 ticks = 24 h), difficulty
 * target (`minimumServedRides` through `missionTargetFor`: EASY 2 / NORMAL 3 /
 * HARD 4), service, comfort, fidelity and incident-budget conditions, and a
 * deterministic `briefingDigest`. `evaluateFleetChallenge` evaluates facts
 * strictly against that exact briefing and embeds it in the result.
 *
 * The four dimensions keep separate verdicts and evidence and are never
 * compensated:
 * - SERVICE reads real ride request rows (`SERVED`, `FAILED`, `CANCELLED`,
 *   `PENDING`) with ride/taxi identity, `responseTicks` and `late`; all window
 *   requests must be served (`minimumServedFraction = 1`), at least the
 *   difficulty target served, and `maximumLateRides = 0`. All declared taxis
 *   are covered, not only visible ones.
 * - COMFORT reuses §4.1 (`evaluateComfortObjective`) per passenger ride with
 *   thresholds 2 m/s² / 2 m/s³, listing each ride/status/peaks; at least one
 *   evaluated passenger ride and zero failures are required and
 *   `NOT_EVALUATED` cannot succeed.
 * - FIDELITY reuses §4.4 (`city-objective-v1`): the city result must belong to
 *   the exact profile/version/epoch context of the attempt and cover the whole
 *   evaluated fleet; `minimumMatchedFraction = 1` and verdict `EXACT` are
 *   required (`PARTIAL` fails).
 * - INCIDENTS counts real `COLLISION` events inside the window deduplicated by
 *   `eventId`; duplicates are reported separately and a conflicting payload is
 *   refused; exceeding the declared budget fails.
 *
 * Composite rule `ALL_DIMENSIONS_WITHIN_BUDGET`: `SUCCESS` only when the
 * window is complete and service is `MET`, comfort `PASSED`, fidelity `MET`
 * and incidents `WITHIN_BUDGET`; `INCOMPLETE` when the window has not ended
 * and pending requests remain; `FAILURE` otherwise with `failingDimensions`
 * and closed reasons. `fleetMissionGate` returns `PROGRESS` only for
 * `SUCCESS`. Requests/incidents outside the window or for undeclared vehicles
 * and foreign/epoch-incompatible evidence are refused fail-closed.
 *
 * Invariants: pure CPU ES module; no DOM, renderer, wall clock, timers,
 * network, `Math.random`, profile store, learning job, XP or fleet write.
 * Inputs are never mutated; results are deeply frozen. Limits: 70 taxis,
 * 1,024 requests, 1,024 incidents, 64 comfort rides, window maximum
 * 10,368,000 ticks, identity length 256 UTF-16 code units.
 *
 * Exports: `FLEET_OBJECTIVE_SCHEMA`, `FLEET_OBJECTIVE_MISSION_ID`,
 * `FLEET_OBJECTIVE_LIMITS`, `FLEET_OBJECTIVE_DEFAULT_WINDOW_TICKS`,
 * `FLEET_OBJECTIVE_MAX_WINDOW_TICKS`, `MISSION_DIFFICULTY_TARGETS`,
 * `missionTargetFor`, `FLEET_SERVICE_TARGETS`, `FLEET_COMFORT_TARGETS`,
 * `FLEET_FIDELITY_TARGETS`, `FLEET_COMPOSITE_RULE` (`fleetCompositeRule`),
 * `ALL_DIMENSIONS_WITHIN_BUDGET`, `FLEET_OBJECTIVE_STATES`,
 * `FLEET_OBJECTIVE_REASONS`, `FLEET_OBJECTIVE_REFUSAL_REASONS`,
 * `createFleetChallengeBriefing` (`fleetChallengeBriefing`),
 * `evaluateFleetChallenge` (`evaluateFleetMission`), `fleetMissionGate`.
 */
import {
  missionInstanceId,
  validateMissionDefinition,
  validateMissionEvent,
} from '../missions.js';
import {
  COMFORT_OBJECTIVE_SCHEMA,
  COMFORT_OBJECTIVE_THRESHOLDS,
  evaluateComfortObjective,
} from './comfort-objective.js';
import {
  CITY_OBJECTIVE_SCHEMA,
  CITY_OBJECTIVE_LIMITS,
} from './city-objective.js';
import {
  COMMON_EVALUATOR_REASONS,
  MISSION_EVALUATORS_VERSION,
  MISSION_OBSERVATION_EVENT_TYPES,
  cleanZero,
  compareIds,
  deepFreeze,
  inspectPlainRecord,
  isBoundedId,
  isFiniteNumber,
  isNonNegativeSafeInteger,
  isPositiveSafeInteger,
  makeObservationLink,
  readOnlyFields,
  refusalResult,
  validateInputRecord,
  validateSubRecord,
} from './common.js';

export const FLEET_OBJECTIVE_SCHEMA = 'fleet-objective-v1';
export const FLEET_OBJECTIVE_SCHEMA_VERSION = 1;
export const FLEET_OBJECTIVE_MISSION_ID = 'campaign-8-fleet-challenge';
export const FLEET_SCHEMA_VERSION = FLEET_OBJECTIVE_SCHEMA;
export const FLEET_MISSION_ID = FLEET_OBJECTIVE_MISSION_ID;
export const FLEET_OBJECTIVE_ID = 'fleet-clean-dropoffs';
export const FLEET_NAMESPACE = 'campaign:331';

export const FLEET_OBJECTIVE_DEFAULT_WINDOW_TICKS = 43200;
export const FLEET_OBJECTIVE_MAX_WINDOW_TICKS = 10368000;

export const FLEET_OBJECTIVE_LIMITS = Object.freeze({
  taxis: 70,
  vehicles: 70,
  requests: 1024,
  rides: 1024,
  incidents: 1024,
  comfortRides: 64,
  windowTicks: FLEET_OBJECTIVE_MAX_WINDOW_TICKS,
  defaultWindowTicks: FLEET_OBJECTIVE_DEFAULT_WINDOW_TICKS,
  idCodeUnits: 256,
  fractionEpsilon: 1e-9,
});
export const FLEET_LIMITS = FLEET_OBJECTIVE_LIMITS;

export const MISSION_DIFFICULTY_TARGETS = Object.freeze({
  EASY: 2,
  NORMAL: 3,
  HARD: 4,
});

/** Stage objective threshold for the chosen difficulty (Docs/MISSIONS.md §4.6). */
export function missionTargetFor(difficulty) {
  if (typeof difficulty !== 'string' || !Object.prototype.hasOwnProperty.call(MISSION_DIFFICULTY_TARGETS, difficulty)) {
    throw new RangeError(`Unknown mission difficulty: ${String(difficulty)}`);
  }
  return MISSION_DIFFICULTY_TARGETS[difficulty];
}

export const FLEET_SERVICE_TARGETS = Object.freeze({
  minimumServedFraction: 1,
  maximumLateRides: 0,
});
export const FLEET_COMFORT_TARGETS = Object.freeze({
  minimumRides: 1,
  maximumFailedRides: 0,
  passengerRequired: true,
});
export const FLEET_FIDELITY_TARGETS = Object.freeze({
  minimumMatchedFraction: 1,
  requiredVerdict: 'EXACT',
});
export const FLEET_COMFORT_THRESHOLDS = Object.freeze({
  ...COMFORT_OBJECTIVE_THRESHOLDS,
  maxAccelerationMps2: COMFORT_OBJECTIVE_THRESHOLDS.comfortDecelerationMps2,
  maxJerkMps3: COMFORT_OBJECTIVE_THRESHOLDS.accelerationJerkMps3,
});

export const ALL_DIMENSIONS_WITHIN_BUDGET = 'ALL_DIMENSIONS_WITHIN_BUDGET';
export const FLEET_COMPOSITE_RULE = Object.freeze({
  id: ALL_DIMENSIONS_WITHIN_BUDGET,
  verdicts: Object.freeze(['SUCCESS', 'FAILURE', 'INCOMPLETE']),
  pass: 'SUCCESS only when the window is complete and service, comfort, fidelity and incident budget all pass.',
  noCompensation: 'A strong dimension never compensates a failing one; every dimension keeps its own value, threshold, verdict and evidence.',
});
export const fleetCompositeRule = FLEET_COMPOSITE_RULE;

export const FLEET_DIMENSIONS = Object.freeze([
  'SERVICE', 'COMFORT', 'FIDELITY', 'INCIDENTS', 'WINDOW',
]);
export const fleetDimensionIds = FLEET_DIMENSIONS;

export const FLEET_SERVICE_VERDICTS = Object.freeze(['MET', 'BELOW_TARGET']);
export const fleetServiceVerdicts = FLEET_SERVICE_VERDICTS;
export const FLEET_COMFORT_VERDICTS = Object.freeze(['PASSED', 'FAILED', 'NOT_EVALUATED']);
export const fleetComfortVerdicts = FLEET_COMFORT_VERDICTS;
export const FLEET_FIDELITY_VERDICTS = Object.freeze(['MET', 'BELOW_TARGET']);
export const fleetFidelityVerdicts = FLEET_FIDELITY_VERDICTS;
export const FLEET_INCIDENT_VERDICTS = Object.freeze(['WITHIN_BUDGET', 'EXCEEDED']);
export const FLEET_OBJECTIVE_STATES = Object.freeze(['SUCCESS', 'FAILURE', 'INCOMPLETE']);
export const fleetCompositeVerdicts = FLEET_OBJECTIVE_STATES;
export const FLEET_OBJECTIVE_OUTCOMES = Object.freeze(['PROGRESS', 'NO_PROGRESS']);
export const fleetMissionOutcomes = FLEET_OBJECTIVE_OUTCOMES;
export const FLEET_REQUEST_STATUSES = Object.freeze(['SERVED', 'FAILED', 'CANCELLED', 'PENDING']);
export const fleetRequestStatuses = FLEET_REQUEST_STATUSES;

export const FLEET_OBJECTIVE_REASONS = Object.freeze([
  'SERVICE_BELOW_TARGET',
  'COMFORT_FAILED',
  'COMFORT_NOT_EVALUATED',
  'FIDELITY_BELOW_TARGET',
  'INCIDENT_BUDGET_EXCEEDED',
  'WINDOW_INCOMPLETE',
]);
export const fleetMissionReasons = FLEET_OBJECTIVE_REASONS;

export const FLEET_OBJECTIVE_REFUSAL_REASONS = Object.freeze({
  ...COMMON_EVALUATOR_REASONS,
  INVALID_BRIEFING: 'INVALID_BRIEFING',
  RESULT_FIELD_NOT_ALLOWED: 'RESULT_FIELD_NOT_ALLOWED',
  INVALID_DEFINITION: 'INVALID_DEFINITION',
  FOREIGN_MISSION_DEFINITION: 'FOREIGN_MISSION_DEFINITION',
  INVALID_DIFFICULTY: 'INVALID_DIFFICULTY',
  INVALID_PROFILE: 'INVALID_PROFILE',
  INVALID_CONTEXT: 'INVALID_CONTEXT',
  INVALID_WINDOW: 'INVALID_WINDOW',
  WINDOW_LIMIT: 'WINDOW_LIMIT',
  INVALID_INCIDENT_BUDGET: 'INVALID_INCIDENT_BUDGET',
  BRIEFING_MISMATCH: 'BRIEFING_MISMATCH',
  BRIEFING_DIGEST_MISMATCH: 'BRIEFING_DIGEST_MISMATCH',
  INCOMPATIBLE_SESSION: 'INCOMPATIBLE_SESSION',
  INCOMPATIBLE_EPOCH: 'INCOMPATIBLE_EPOCH',
  INVALID_FLEET: 'INVALID_FLEET',
  FLEET_LIMIT: 'FLEET_LIMIT',
  INVALID_TAXI_ID: 'INVALID_TAXI_ID',
  DUPLICATE_TAXI_ID: 'DUPLICATE_TAXI_ID',
  REQUEST_LIMIT: 'REQUEST_LIMIT',
  INVALID_REQUEST: 'INVALID_REQUEST',
  INVALID_REQUEST_STATUS: 'INVALID_REQUEST_STATUS',
  DUPLICATE_REQUEST_ID: 'DUPLICATE_REQUEST_ID',
  DUPLICATE_RIDE_ID: 'DUPLICATE_RIDE_ID',
  UNDECLARED_VEHICLE: 'UNDECLARED_VEHICLE',
  REQUEST_OUTSIDE_WINDOW: 'REQUEST_OUTSIDE_WINDOW',
  INVALID_RESPONSE_TICKS: 'INVALID_RESPONSE_TICKS',
  COMFORT_INPUT_INVALID: 'COMFORT_INPUT_INVALID',
  COMFORT_RIDE_UNKNOWN: 'COMFORT_RIDE_UNKNOWN',
  COMFORT_RIDE_LIMIT: 'COMFORT_RIDE_LIMIT',
  DUPLICATE_COMFORT_RIDE: 'DUPLICATE_COMFORT_RIDE',
  FIDELITY_RESULT_REQUIRED: 'FIDELITY_RESULT_REQUIRED',
  FIDELITY_INVALID: 'FIDELITY_INVALID',
  FIDELITY_PROFILE_MISMATCH: 'FIDELITY_PROFILE_MISMATCH',
  FIDELITY_VERSION_MISMATCH: 'FIDELITY_VERSION_MISMATCH',
  FIDELITY_CONTEXT_MISMATCH: 'FIDELITY_CONTEXT_MISMATCH',
  FIDELITY_COVERAGE_INCOMPLETE: 'FIDELITY_COVERAGE_INCOMPLETE',
  FIDELITY_FLEET_MISMATCH: 'FIDELITY_FLEET_MISMATCH',
  INCIDENT_LIMIT: 'INCIDENT_LIMIT',
  INVALID_INCIDENT: 'INVALID_INCIDENT',
  INCIDENT_OUTSIDE_WINDOW: 'INCIDENT_OUTSIDE_WINDOW',
  INCIDENT_ID_CONFLICT: 'INCIDENT_ID_CONFLICT',
  INVALID_ATTEMPT: 'INVALID_ATTEMPT',
  INVALID_END_TICK: 'INVALID_END_TICK',
});
const REASONS = FLEET_OBJECTIVE_REFUSAL_REASONS;

const INPUT_BRIEFING_KEYS = Object.freeze([
  'context', 'definition', 'difficulty', 'startTick', 'profile',
  'incidentBudget', 'windowTicks', 'status',
]);
const RESULT_FIELD_NAMES = Object.freeze([
  'result', 'verdict', 'outcome', 'evaluated', 'rides', 'requests', 'incidents',
  'comfort', 'fidelity', 'service', 'composite', 'failingDimensions', 'reasons',
  'dimensions', 'window', 'endedAtTick', 'evaluatedAtTick', 'gate', 'completed',
  'satisfied', 'success', 'failure',
]);
const RESULT_FIELD_SET = new Set(RESULT_FIELD_NAMES);
const BRIEFING_OUTPUT_KEYS = Object.freeze([
  'schema', 'schemaVersion', 'version', 'readOnly', 'profileWrites',
  'learningJobs', 'xpWrites', 'sideEffects', 'fleetWrites', 'ok', 'status',
  'missionId', 'definitionVersion', 'titleKey', 'difficulty', 'profile',
  'context', 'evaluationWindow', 'durationTicks', 'windowTicks', 'conditions',
  'serviceTargets', 'comfortTargets', 'fidelityTargets', 'incidentBudget',
  'compositeRule', 'evaluated', 'briefingDigest',
]);
const EVALUATION_INPUT_KEYS = Object.freeze([
  'briefing', 'briefingDigest', 'context', 'attempt', 'endedAtTick', 'fleet',
  'requests', 'comfort', 'incidents', 'city',
]);
const CONTEXT_KEYS = Object.freeze(['sessionId', 'worldEpoch', 'learningEpoch']);
const PROFILE_KEYS = Object.freeze(['profileId', 'versionId']);
const FLEET_KEYS = Object.freeze(['taxis']);
const REQUEST_KEYS = Object.freeze([
  'requestId', 'rideId', 'taxiId', 'status', 'spawnTick', 'responseTicks',
  'late', 'totalCostSeconds',
]);
const COMFORT_INPUT_KEYS = Object.freeze([
  'segments', 'artifactWindows', 'exclusionWindows', 'thresholds', 'thresholdSource',
]);
const SIMPLE_INCIDENT_KEYS = Object.freeze([
  'eventId', 'type', 'tick', 'vehicleId', 'otherVehicleId',
  'sessionId', 'worldEpoch', 'learningEpoch',
]);
const DIFFICULTIES = Object.freeze(Object.keys(MISSION_DIFFICULTY_TARGETS));
const DIFFICULTY_SET = new Set(DIFFICULTIES);
const REQUEST_STATUS_SET = new Set(FLEET_REQUEST_STATUSES);
const TERMINAL_STATUSES = Object.freeze(['SERVED', 'FAILED', 'CANCELLED']);

/* -------------------------------------------------------------------------- */
/* Canonical digest                                                           */
/* -------------------------------------------------------------------------- */

function canonicalStringify(value) {
  if (value === null) return 'null';
  const type = typeof value;
  if (type === 'boolean') return value ? 'true' : 'false';
  if (type === 'number') {
    if (!Number.isFinite(value)) throw new TypeError('canonical value must be finite');
    return Object.is(value, -0) ? '0' : String(value);
  }
  if (type === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) {
    const parts = [];
    for (let index = 0; index < value.length; index += 1) {
      parts.push(canonicalStringify(value[index]));
    }
    return `[${parts.join(',')}]`;
  }
  if (type === 'object') {
    const keys = Object.keys(value).sort(compareIds);
    const parts = [];
    for (const key of keys) {
      parts.push(`${JSON.stringify(key)}:${canonicalStringify(value[key])}`);
    }
    return `{${parts.join(',')}}`;
  }
  throw new TypeError('canonical value is not JSON-safe');
}

function fnv1a64Hex(text) {
  let hash = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= BigInt(text.charCodeAt(index));
    hash = (hash * prime) & mask;
  }
  return hash.toString(16).padStart(16, '0');
}

/* -------------------------------------------------------------------------- */
/* Result bases and refusals                                                  */
/* -------------------------------------------------------------------------- */

function baseBriefingResult() {
  return {
    schema: FLEET_OBJECTIVE_SCHEMA,
    schemaVersion: FLEET_OBJECTIVE_SCHEMA_VERSION,
    version: MISSION_EVALUATORS_VERSION,
    missionId: FLEET_OBJECTIVE_MISSION_ID,
    definitionVersion: null,
    titleKey: null,
    difficulty: null,
    profile: null,
    context: null,
    evaluationWindow: null,
    durationTicks: 0,
    windowTicks: 0,
    conditions: [],
    serviceTargets: null,
    comfortTargets: null,
    fidelityTargets: null,
    incidentBudget: null,
    compositeRule: null,
    evaluated: { rides: 0, incidents: 0 },
    briefingDigest: null,
    fleetWrites: 0,
  };
}

function baseFleetResult() {
  return {
    schema: FLEET_OBJECTIVE_SCHEMA,
    schemaVersion: FLEET_OBJECTIVE_SCHEMA_VERSION,
    version: MISSION_EVALUATORS_VERSION,
    missionId: FLEET_OBJECTIVE_MISSION_ID,
    definitionVersion: null,
    titleKey: null,
    instanceId: null,
    attempt: 0,
    difficulty: null,
    profile: null,
    context: null,
    briefing: null,
    briefingDigest: null,
    evaluationWindow: null,
    service: null,
    comfort: null,
    fidelity: null,
    incidents: null,
    composite: null,
    evaluated: { rides: 0, incidents: 0 },
    outcome: 'NO_PROGRESS',
    state: null,
    reasons: [],
    observationLinks: [],
    fleetWrites: 0,
    gate: 'NO_PROGRESS',
    gateReason: null,
  };
}

function briefingRefuse(reason, field = null, extras = {}) {
  return deepFreeze({
    ...refusalResult(FLEET_OBJECTIVE_SCHEMA, baseBriefingResult(), reason, field, extras),
    status: 'REJECTED',
    fleetWrites: 0,
  });
}

function fleetRefuse(reason, field = null, extras = {}) {
  return refusalResult(FLEET_OBJECTIVE_SCHEMA, baseFleetResult(), reason, field, {
    fleetWrites: 0,
    ...extras,
  });
}

function fail(reason, field = null) {
  return { ok: false, reason, field };
}

function requireFields(fields, names, path = null) {
  for (const name of names) {
    if (!fields.has(name)) {
      return fail(REASONS.MISSING_FIELD, path ? `${path}.${name}` : name);
    }
  }
  return { ok: true };
}

/* -------------------------------------------------------------------------- */
/* Briefing                                                                   */
/* -------------------------------------------------------------------------- */

function readContext(raw, path = 'context') {
  const inspected = validateSubRecord(raw, CONTEXT_KEYS, REASONS, path);
  if (!inspected.ok) return inspected;
  const fields = inspected.fields;
  const required = requireFields(fields, CONTEXT_KEYS, path);
  if (!required.ok) return required;
  const sessionId = fields.get('sessionId');
  if (!isBoundedId(sessionId, FLEET_OBJECTIVE_LIMITS.idCodeUnits)) {
    return fail(REASONS.INVALID_ID, `${path}.sessionId`);
  }
  const worldEpoch = fields.get('worldEpoch');
  if (!isNonNegativeSafeInteger(worldEpoch)) {
    return fail(REASONS.INVALID_CONTEXT, `${path}.worldEpoch`);
  }
  const learningEpoch = fields.get('learningEpoch');
  if (!isNonNegativeSafeInteger(learningEpoch)) {
    return fail(REASONS.INVALID_CONTEXT, `${path}.learningEpoch`);
  }
  return { ok: true, value: { sessionId, worldEpoch, learningEpoch } };
}

function readProfile(raw, path = 'profile') {
  const inspected = validateSubRecord(raw, PROFILE_KEYS, REASONS, path);
  if (!inspected.ok) return inspected;
  const fields = inspected.fields;
  const required = requireFields(fields, PROFILE_KEYS, path);
  if (!required.ok) return required;
  const profileId = fields.get('profileId');
  if (!isBoundedId(profileId, FLEET_OBJECTIVE_LIMITS.idCodeUnits)) {
    return fail(REASONS.INVALID_PROFILE, `${path}.profileId`);
  }
  const versionId = fields.get('versionId');
  if (!isBoundedId(versionId, FLEET_OBJECTIVE_LIMITS.idCodeUnits)) {
    return fail(REASONS.INVALID_PROFILE, `${path}.versionId`);
  }
  return { ok: true, value: { profileId, versionId } };
}

function briefingContentProjection(briefing) {
  return {
    schema: briefing.schema,
    schemaVersion: briefing.schemaVersion,
    missionId: briefing.missionId,
    definitionVersion: briefing.definitionVersion,
    titleKey: briefing.titleKey,
    difficulty: briefing.difficulty,
    profile: briefing.profile,
    context: briefing.context,
    evaluationWindow: briefing.evaluationWindow,
    durationTicks: briefing.durationTicks,
    windowTicks: briefing.windowTicks,
    conditions: briefing.conditions,
    serviceTargets: briefing.serviceTargets,
    comfortTargets: briefing.comfortTargets,
    fidelityTargets: briefing.fidelityTargets,
    incidentBudget: briefing.incidentBudget,
    compositeRule: briefing.compositeRule,
  };
}

function buildConditions(serviceTargets, comfortTargets, fidelityTargets, incidentBudget) {
  return [
    {
      dimension: 'SERVICE',
      statement: `Service: at least ${serviceTargets.minimumServedRides} served rides, ${Math.round(serviceTargets.minimumServedFraction * 100)}% of window requests served and at most ${serviceTargets.maximumLateRides} late rides.`,
      target: `${serviceTargets.minimumServedRides} rides / ${Math.round(serviceTargets.minimumServedFraction * 100)}% / ${serviceTargets.maximumLateRides} late`,
    },
    {
      dimension: 'COMFORT',
      statement: `Comfort: at least ${comfortTargets.minimumRides} evaluated passenger ride(s), each under ${comfortTargets.thresholds.comfortDecelerationMps2} m/s² acceleration and ${comfortTargets.thresholds.accelerationJerkMps3} m/s³ jerk, at most ${comfortTargets.maximumFailedRides} failure(s).`,
      target: `${comfortTargets.minimumRides} ride(s) / ${comfortTargets.thresholds.comfortDecelerationMps2} m/s² / ${comfortTargets.thresholds.accelerationJerkMps3} m/s³`,
    },
    {
      dimension: 'FIDELITY',
      statement: `Fidelity: the evaluated fleet reproduces the published profile at ${Math.round(fidelityTargets.minimumMatchedFraction * 100)}% (verdict ${fidelityTargets.requiredVerdict}).`,
      target: `${Math.round(fidelityTargets.minimumMatchedFraction * 100)}% / ${fidelityTargets.requiredVerdict}`,
    },
    {
      dimension: 'INCIDENTS',
      statement: `Incidents: at most ${incidentBudget} real COLLISION event(s) inside the evaluation window.`,
      target: `${incidentBudget} incident(s)`,
    },
  ];
}

function buildBriefingFromParts({
  missionId,
  definitionVersion,
  titleKey,
  difficulty,
  profile,
  context,
  startTick,
  windowTicks,
  incidentBudget,
}) {
  const minimumServedRides = missionTargetFor(difficulty);
  const durationTicks = windowTicks;
  const endTick = startTick + durationTicks;
  if (!Number.isSafeInteger(endTick)) {
    return fail(REASONS.INVALID_TICK, 'startTick');
  }
  const evaluationWindow = {
    startTick,
    endTick,
    durationTicks,
    bounds: 'INCLUSIVE',
  };
  const serviceTargets = {
    minimumServedRides,
    minimumServedFraction: FLEET_SERVICE_TARGETS.minimumServedFraction,
    maximumLateRides: FLEET_SERVICE_TARGETS.maximumLateRides,
  };
  const comfortTargets = {
    minimumRides: FLEET_COMFORT_TARGETS.minimumRides,
    maximumFailedRides: FLEET_COMFORT_TARGETS.maximumFailedRides,
    passengerRequired: true,
    thresholds: { ...FLEET_COMFORT_THRESHOLDS },
  };
  const fidelityTargets = {
    minimumMatchedFraction: FLEET_FIDELITY_TARGETS.minimumMatchedFraction,
    requiredVerdict: FLEET_FIDELITY_TARGETS.requiredVerdict,
  };
  const conditions = buildConditions(serviceTargets, comfortTargets, fidelityTargets, incidentBudget);
  const content = {
    schema: FLEET_OBJECTIVE_SCHEMA,
    schemaVersion: FLEET_OBJECTIVE_SCHEMA_VERSION,
    missionId,
    definitionVersion,
    titleKey,
    difficulty,
    profile: { ...profile },
    context: { ...context },
    evaluationWindow,
    durationTicks,
    windowTicks,
    conditions,
    serviceTargets,
    comfortTargets,
    fidelityTargets,
    incidentBudget,
    compositeRule: {
      id: FLEET_COMPOSITE_RULE.id,
      verdicts: [...FLEET_COMPOSITE_RULE.verdicts],
      pass: FLEET_COMPOSITE_RULE.pass,
      noCompensation: FLEET_COMPOSITE_RULE.noCompensation,
    },
  };
  let briefingDigest;
  try {
    briefingDigest = fnv1a64Hex(canonicalStringify(content));
  } catch {
    return fail(REASONS.INVALID_BRIEFING, null);
  }
  const briefing = {
    ...content,
    version: MISSION_EVALUATORS_VERSION,
    ...readOnlyFields(),
    fleetWrites: 0,
    ok: true,
    status: 'BEFORE_START',
    evaluated: { rides: 0, incidents: 0 },
    briefingDigest,
  };
  return { ok: true, value: deepFreeze(briefing), content };
}

/**
 * Create the immutable pre-start briefing. Any result field is refused.
 * Returns the frozen briefing (`ok: true, status: 'BEFORE_START'`) or a frozen
 * refusal result (`ok: false, status: 'REJECTED', reason`).
 */
export function createFleetChallengeBriefing(input) {
  const inspectedRaw = inspectPlainRecord(input, REASONS);
  if (!inspectedRaw.ok) return briefingRefuse(inspectedRaw.reason, inspectedRaw.field);
  for (const name of inspectedRaw.names) {
    if (RESULT_FIELD_SET.has(name)) {
      return briefingRefuse(REASONS.RESULT_FIELD_NOT_ALLOWED, name);
    }
  }
  const inspected = validateInputRecord(input, INPUT_BRIEFING_KEYS, REASONS);
  if (!inspected.ok) return briefingRefuse(inspected.reason, inspected.field);
  const fields = inspected.fields;
  if (fields.has('status') && fields.get('status') !== 'BEFORE_START') {
    return briefingRefuse(REASONS.RESULT_FIELD_NOT_ALLOWED, 'status');
  }
  if (!fields.has('context')) return briefingRefuse(REASONS.MISSING_FIELD, 'context');
  if (!fields.has('difficulty')) return briefingRefuse(REASONS.MISSING_FIELD, 'difficulty');
  if (!fields.has('startTick')) return briefingRefuse(REASONS.MISSING_FIELD, 'startTick');
  if (!fields.has('profile')) return briefingRefuse(REASONS.MISSING_FIELD, 'profile');

  const contextResult = readContext(fields.get('context'), 'context');
  if (!contextResult.ok) return briefingRefuse(contextResult.reason, contextResult.field);
  const difficulty = fields.get('difficulty');
  if (typeof difficulty !== 'string' || !DIFFICULTY_SET.has(difficulty)) {
    return briefingRefuse(REASONS.INVALID_DIFFICULTY, 'difficulty');
  }
  const startTick = fields.get('startTick');
  if (!isNonNegativeSafeInteger(startTick)) {
    return briefingRefuse(REASONS.INVALID_TICK, 'startTick');
  }
  const profileResult = readProfile(fields.get('profile'), 'profile');
  if (!profileResult.ok) return briefingRefuse(profileResult.reason, profileResult.field);

  let missionId = FLEET_OBJECTIVE_MISSION_ID;
  let definitionVersion = null;
  let titleKey = null;
  let windowTicks = FLEET_OBJECTIVE_DEFAULT_WINDOW_TICKS;
  let incidentBudget = null;
  if (fields.has('definition')) {
    const checkedDefinition = validateMissionDefinition(fields.get('definition'));
    if (!checkedDefinition.ok) {
      return briefingRefuse(REASONS.INVALID_DEFINITION, 'definition');
    }
    const definition = checkedDefinition.definition;
    if (definition.missionId !== FLEET_OBJECTIVE_MISSION_ID) {
      return briefingRefuse(REASONS.FOREIGN_MISSION_DEFINITION, 'definition.missionId');
    }
    missionId = definition.missionId;
    definitionVersion = definition.definitionVersion;
    titleKey = definition.titleKey;
    windowTicks = definition.windowTicks;
    incidentBudget = definition.incidentBudget;
    if (!isPositiveSafeInteger(windowTicks) || windowTicks > FLEET_OBJECTIVE_LIMITS.windowTicks) {
      return briefingRefuse(REASONS.WINDOW_LIMIT, 'definition.windowTicks');
    }
    if (!isNonNegativeSafeInteger(incidentBudget)) {
      return briefingRefuse(REASONS.INVALID_INCIDENT_BUDGET, 'definition.incidentBudget');
    }
    if (fields.has('windowTicks') && fields.get('windowTicks') !== windowTicks) {
      return briefingRefuse(REASONS.BRIEFING_MISMATCH, 'windowTicks');
    }
    if (fields.has('incidentBudget') && fields.get('incidentBudget') !== incidentBudget) {
      return briefingRefuse(REASONS.BRIEFING_MISMATCH, 'incidentBudget');
    }
  } else {
    if (!fields.has('incidentBudget')) {
      return briefingRefuse(REASONS.MISSING_FIELD, 'incidentBudget');
    }
    incidentBudget = fields.get('incidentBudget');
    if (!isNonNegativeSafeInteger(incidentBudget)) {
      return briefingRefuse(REASONS.INVALID_INCIDENT_BUDGET, 'incidentBudget');
    }
    if (fields.has('windowTicks')) {
      windowTicks = fields.get('windowTicks');
      if (!isPositiveSafeInteger(windowTicks)) {
        return briefingRefuse(REASONS.INVALID_WINDOW, 'windowTicks');
      }
      if (windowTicks > FLEET_OBJECTIVE_LIMITS.windowTicks) {
        return briefingRefuse(REASONS.WINDOW_LIMIT, 'windowTicks');
      }
    }
  }

  const built = buildBriefingFromParts({
    missionId,
    definitionVersion,
    titleKey,
    difficulty,
    profile: profileResult.value,
    context: contextResult.value,
    startTick,
    windowTicks,
    incidentBudget,
  });
  if (!built.ok) return briefingRefuse(built.reason, built.field);
  return built.value;
}

export const fleetChallengeBriefing = createFleetChallengeBriefing;

function validateBriefingObject(raw) {
  const inspected = validateInputRecord(raw, BRIEFING_OUTPUT_KEYS, REASONS);
  if (!inspected.ok) return fail(REASONS.INVALID_BRIEFING, inspected.field ?? 'briefing');
  const fields = inspected.fields;
  const required = requireFields(
    fields,
    ['schema', 'schemaVersion', 'version', 'ok', 'status', 'missionId', 'difficulty',
      'profile', 'context', 'evaluationWindow', 'durationTicks', 'windowTicks', 'conditions',
      'serviceTargets', 'comfortTargets', 'fidelityTargets', 'incidentBudget', 'compositeRule',
      'evaluated', 'briefingDigest'],
    'briefing',
  );
  if (!required.ok) return fail(REASONS.INVALID_BRIEFING, required.field);
  if (fields.get('schema') !== FLEET_OBJECTIVE_SCHEMA
    || fields.get('schemaVersion') !== FLEET_OBJECTIVE_SCHEMA_VERSION
    || fields.get('ok') !== true
    || fields.get('status') !== 'BEFORE_START') {
    return fail(REASONS.INVALID_BRIEFING, 'briefing');
  }
  if (fields.get('readOnly') !== true
    || fields.get('profileWrites') !== 0
    || fields.get('learningJobs') !== 0
    || fields.get('xpWrites') !== 0
    || fields.get('fleetWrites') !== 0) {
    return fail(REASONS.INVALID_BRIEFING, 'briefing');
  }
  const evaluated = validateSubRecord(fields.get('evaluated'), ['rides', 'incidents'], REASONS, 'briefing.evaluated');
  if (!evaluated.ok) return fail(REASONS.INVALID_BRIEFING, 'briefing.evaluated');
  if (evaluated.fields.get('rides') !== 0 || evaluated.fields.get('incidents') !== 0) {
    return fail(REASONS.INVALID_BRIEFING, 'briefing.evaluated');
  }
  const contextResult = readContext(fields.get('context'), 'briefing.context');
  if (!contextResult.ok) return fail(REASONS.INVALID_BRIEFING, 'briefing.context');
  const profileResult = readProfile(fields.get('profile'), 'briefing.profile');
  if (!profileResult.ok) return fail(REASONS.INVALID_BRIEFING, 'briefing.profile');
  const difficulty = fields.get('difficulty');
  if (typeof difficulty !== 'string' || !DIFFICULTY_SET.has(difficulty)) {
    return fail(REASONS.INVALID_BRIEFING, 'briefing.difficulty');
  }
  const window = validateSubRecord(
    fields.get('evaluationWindow'),
    ['startTick', 'endTick', 'durationTicks', 'bounds'],
    REASONS,
    'briefing.evaluationWindow',
  );
  if (!window.ok) return fail(REASONS.INVALID_BRIEFING, 'briefing.evaluationWindow');
  const startTick = window.fields.get('startTick');
  const endTick = window.fields.get('endTick');
  const durationTicks = window.fields.get('durationTicks');
  if (!isNonNegativeSafeInteger(startTick) || !isPositiveSafeInteger(durationTicks)
    || !isNonNegativeSafeInteger(endTick) || endTick !== startTick + durationTicks
    || window.fields.get('bounds') !== 'INCLUSIVE'
    || durationTicks > FLEET_OBJECTIVE_LIMITS.windowTicks
    || fields.get('durationTicks') !== durationTicks
    || fields.get('windowTicks') !== durationTicks) {
    return fail(REASONS.INVALID_BRIEFING, 'briefing.evaluationWindow');
  }
  const incidentBudget = fields.get('incidentBudget');
  if (!isNonNegativeSafeInteger(incidentBudget)) {
    return fail(REASONS.INVALID_BRIEFING, 'briefing.incidentBudget');
  }
  const missionId = fields.get('missionId');
  if (missionId !== FLEET_OBJECTIVE_MISSION_ID) {
    return fail(REASONS.FOREIGN_MISSION_DEFINITION, 'briefing.missionId');
  }
  const definitionVersion = fields.has('definitionVersion') ? fields.get('definitionVersion') : null;
  if (definitionVersion !== null && !isPositiveSafeInteger(definitionVersion)) {
    return fail(REASONS.INVALID_BRIEFING, 'briefing.definitionVersion');
  }
  const titleKey = fields.has('titleKey') ? fields.get('titleKey') : null;
  if (titleKey !== null && !isBoundedId(titleKey, FLEET_OBJECTIVE_LIMITS.idCodeUnits)) {
    return fail(REASONS.INVALID_BRIEFING, 'briefing.titleKey');
  }
  const built = buildBriefingFromParts({
    missionId,
    definitionVersion,
    titleKey,
    difficulty,
    profile: profileResult.value,
    context: contextResult.value,
    startTick,
    windowTicks: durationTicks,
    incidentBudget,
  });
  if (!built.ok) return fail(REASONS.INVALID_BRIEFING, built.field);
  const digest = fields.get('briefingDigest');
  if (typeof digest !== 'string' || !/^[0-9a-f]{16}$/.test(digest)
    || digest !== built.value.briefingDigest) {
    return fail(REASONS.BRIEFING_DIGEST_MISMATCH, 'briefing.briefingDigest');
  }
  let rawProjection;
  try {
    rawProjection = canonicalStringify(briefingContentProjection(raw));
  } catch {
    return fail(REASONS.INVALID_BRIEFING, 'briefing');
  }
  if (rawProjection !== canonicalStringify(built.content)) {
    return fail(REASONS.BRIEFING_MISMATCH, 'briefing');
  }
  return { ok: true, value: built.value };
}

/* -------------------------------------------------------------------------- */
/* Evaluation parsing                                                         */
/* -------------------------------------------------------------------------- */

function readFleetTaxis(raw) {
  const inspected = validateSubRecord(raw, FLEET_KEYS, REASONS, 'fleet');
  if (!inspected.ok) return fail(REASONS.INVALID_FLEET, inspected.field ?? 'fleet');
  const fields = inspected.fields;
  const required = requireFields(fields, FLEET_KEYS, 'fleet');
  if (!required.ok) return fail(REASONS.INVALID_FLEET, required.field);
  const rawTaxis = fields.get('taxis');
  if (!Array.isArray(rawTaxis)) return fail(REASONS.INVALID_FLEET, 'fleet.taxis');
  if (rawTaxis.length < 1 || rawTaxis.length > FLEET_OBJECTIVE_LIMITS.taxis) {
    return fail(REASONS.FLEET_LIMIT, 'fleet.taxis');
  }
  const taxis = [];
  const seen = new Set();
  for (let index = 0; index < rawTaxis.length; index += 1) {
    const id = rawTaxis[index];
    if (!isBoundedId(id, FLEET_OBJECTIVE_LIMITS.idCodeUnits)) {
      return fail(REASONS.INVALID_TAXI_ID, `fleet.taxis[${index}]`);
    }
    if (seen.has(id)) return fail(REASONS.DUPLICATE_TAXI_ID, `fleet.taxis[${index}]`);
    seen.add(id);
    taxis.push(id);
  }
  taxis.sort(compareIds);
  return { ok: true, value: taxis };
}

function readRequestRow(raw, path, briefing, taxiSet, endedAtTick) {
  const inspected = validateSubRecord(raw, REQUEST_KEYS, REASONS, path);
  if (!inspected.ok) return inspected;
  const fields = inspected.fields;
  const required = requireFields(fields, ['requestId', 'rideId', 'taxiId', 'status', 'spawnTick', 'responseTicks', 'late'], path);
  if (!required.ok) return required;
  const requestId = fields.get('requestId');
  if (!isBoundedId(requestId, FLEET_OBJECTIVE_LIMITS.idCodeUnits)) {
    return fail(REASONS.INVALID_REQUEST, `${path}.requestId`);
  }
  const status = fields.get('status');
  if (typeof status !== 'string' || !REQUEST_STATUS_SET.has(status)) {
    return fail(REASONS.INVALID_REQUEST_STATUS, `${path}.status`);
  }
  const spawnTick = fields.get('spawnTick');
  if (!isNonNegativeSafeInteger(spawnTick)) {
    return fail(REASONS.INVALID_TICK, `${path}.spawnTick`);
  }
  const { startTick, endTick } = briefing.evaluationWindow;
  if (spawnTick < startTick || spawnTick > endTick || spawnTick > endedAtTick) {
    return fail(REASONS.REQUEST_OUTSIDE_WINDOW, `${path}.spawnTick`);
  }
  const rawRideId = fields.get('rideId');
  let rideId = null;
  if (status === 'PENDING') {
    if (rawRideId !== null) {
      if (!isBoundedId(rawRideId, FLEET_OBJECTIVE_LIMITS.idCodeUnits)) {
        return fail(REASONS.INVALID_REQUEST, `${path}.rideId`);
      }
      rideId = rawRideId;
    }
  } else {
    if (!isBoundedId(rawRideId, FLEET_OBJECTIVE_LIMITS.idCodeUnits)) {
      return fail(REASONS.INVALID_REQUEST, `${path}.rideId`);
    }
    rideId = rawRideId;
  }
  const rawTaxiId = fields.get('taxiId');
  let taxiId = null;
  if (status === 'PENDING') {
    if (rawTaxiId !== null) {
      if (!isBoundedId(rawTaxiId, FLEET_OBJECTIVE_LIMITS.idCodeUnits)) {
        return fail(REASONS.INVALID_REQUEST, `${path}.taxiId`);
      }
      if (!taxiSet.has(rawTaxiId)) {
        return fail(REASONS.UNDECLARED_VEHICLE, `${path}.taxiId`);
      }
      taxiId = rawTaxiId;
    }
  } else {
    if (!isBoundedId(rawTaxiId, FLEET_OBJECTIVE_LIMITS.idCodeUnits)) {
      return fail(REASONS.INVALID_REQUEST, `${path}.taxiId`);
    }
    if (!taxiSet.has(rawTaxiId)) {
      return fail(REASONS.UNDECLARED_VEHICLE, `${path}.taxiId`);
    }
    taxiId = rawTaxiId;
  }
  const rawResponse = fields.get('responseTicks');
  let responseTicks = null;
  if (status === 'PENDING') {
    if (rawResponse !== null) {
      if (!isNonNegativeSafeInteger(rawResponse)) {
        return fail(REASONS.INVALID_RESPONSE_TICKS, `${path}.responseTicks`);
      }
      responseTicks = rawResponse;
    }
  } else {
    if (!isNonNegativeSafeInteger(rawResponse)) {
      return fail(REASONS.INVALID_RESPONSE_TICKS, `${path}.responseTicks`);
    }
    responseTicks = rawResponse;
  }
  const late = fields.get('late');
  if (typeof late !== 'boolean') {
    return fail(REASONS.INVALID_REQUEST, `${path}.late`);
  }
  let totalCostSeconds = 0;
  if (fields.has('totalCostSeconds')) {
    totalCostSeconds = fields.get('totalCostSeconds');
    if (!isFiniteNumber(totalCostSeconds) || totalCostSeconds < 0 || totalCostSeconds > 1_000_000) {
      return fail(REASONS.INVALID_NUMBER, `${path}.totalCostSeconds`);
    }
  }
  return {
    ok: true,
    value: {
      requestId,
      rideId,
      taxiId,
      status,
      spawnTick,
      responseTicks,
      late,
      totalCostSeconds: cleanZero(totalCostSeconds),
    },
  };
}

function readComfortInput(raw, path) {
  const inspected = validateInputRecord(raw, COMFORT_INPUT_KEYS, REASONS);
  if (!inspected.ok) {
    if (inspected.reason === REASONS.STYLE_SCORE_INPUT_REJECTED
      || inspected.reason === REASONS.PRESENTATION_INPUT_REJECTED) {
      return inspected;
    }
    return fail(REASONS.COMFORT_INPUT_INVALID, `${path}${inspected.field ? `.${inspected.field}` : ''}`);
  }
  const fields = inspected.fields;
  if (!fields.has('segments') || !Array.isArray(fields.get('segments'))) {
    return fail(REASONS.COMFORT_INPUT_INVALID, `${path}.segments`);
  }
  return { ok: true, value: raw };
}

function readComfortGroups(comfort, briefing, terminalRideIds) {
  if (comfort === undefined || comfort === null) return { ok: true, value: [] };
  const inputs = [];
  if (Array.isArray(comfort)) {
    if (comfort.length === 0) return { ok: true, value: [] };
    if (comfort.length > FLEET_OBJECTIVE_LIMITS.comfortRides) {
      return fail(REASONS.COMFORT_RIDE_LIMIT, 'comfort');
    }
    for (let index = 0; index < comfort.length; index += 1) {
      if (!(index in comfort)) return fail(REASONS.COMFORT_INPUT_INVALID, `comfort[${index}]`);
      const checked = readComfortInput(comfort[index], `comfort[${index}]`);
      if (!checked.ok) return checked;
      inputs.push({ raw: checked.value, path: `comfort[${index}]` });
    }
  } else {
    const checked = readComfortInput(comfort, 'comfort');
    if (!checked.ok) return checked;
    inputs.push({ raw: checked.value, path: 'comfort' });
  }
  const groups = new Map();
  for (const input of inputs) {
    const fields = input.raw;
    const segments = fields.segments;
    if (segments.length === 0) continue;
    const byRide = new Map();
    for (let index = 0; index < segments.length; index += 1) {
      const segment = segments[index];
      if (!isPlainObjectSafe(segment)) {
        return fail(REASONS.COMFORT_INPUT_INVALID, `${input.path}.segments[${index}]`);
      }
      const rideId = segment.rideId;
      if (!isBoundedId(rideId, FLEET_OBJECTIVE_LIMITS.idCodeUnits)) {
        return fail(REASONS.COMFORT_INPUT_INVALID, `${input.path}.segments[${index}].rideId`);
      }
      let list = byRide.get(rideId);
      if (!list) {
        list = [];
        byRide.set(rideId, list);
      }
      list.push(segment);
    }
    const extra = {};
    for (const key of ['artifactWindows', 'exclusionWindows', 'thresholds', 'thresholdSource']) {
      if (Object.prototype.hasOwnProperty.call(fields, key)) extra[key] = fields[key];
    }
    for (const [rideId, rideSegments] of byRide.entries()) {
      if (groups.has(rideId)) {
        return fail(REASONS.DUPLICATE_COMFORT_RIDE, `${input.path}`);
      }
      if (!terminalRideIds.has(rideId)) {
        return fail(REASONS.COMFORT_RIDE_UNKNOWN, `${input.path}`);
      }
      groups.set(rideId, { rideSegments, extra, path: input.path });
    }
  }
  if (groups.size > FLEET_OBJECTIVE_LIMITS.comfortRides) {
    return fail(REASONS.COMFORT_RIDE_LIMIT, 'comfort');
  }
  const rows = [];
  for (const rideId of [...groups.keys()].sort(compareIds)) {
    const group = groups.get(rideId);
    const result = evaluateComfortObjective({
      segments: group.rideSegments,
      ...group.extra,
    });
    if (!result || result.ok !== true || result.schema !== COMFORT_OBJECTIVE_SCHEMA) {
      return {
        ok: false,
        reason: result && (result.reason === REASONS.STYLE_SCORE_INPUT_REJECTED
          || result.reason === REASONS.PRESENTATION_INPUT_REJECTED)
          ? result.reason
          : REASONS.COMFORT_INPUT_INVALID,
        field: group.path,
        nestedReason: result?.reason ?? null,
      };
    }
    rows.push({
      rideId,
      status: result.state,
      reason: result.reason ?? null,
      failureReason: result.failureReason ?? null,
      passengerAboard: result.passengerSegmentCount > 0,
      peakAccelerationMps2: result.peakAccelerationMps2,
      peakJerkMps3: result.peakJerkMps3,
      accelerationOverruns: result.accelerationOverruns,
      jerkOverruns: result.jerkOverruns,
      sampleCount: result.sampleCount,
      intervals: result.intervals,
    });
  }
  return { ok: true, value: rows };
}

function isPlainObjectSafe(value) {
  const inspected = inspectPlainRecord(value, REASONS);
  return inspected.ok;
}

function readIncident(raw, path, briefing, endedAtTick, taxiSet) {
  const inspected = inspectPlainRecord(raw, REASONS);
  if (!inspected.ok) return fail(REASONS.INVALID_INCIDENT, path);
  const looksLikeEnvelope = inspected.fields.has('payload')
    || inspected.fields.has('version')
    || inspected.fields.has('entities')
    || (inspected.fields.has('type') && inspected.fields.has('payload'));
  if (looksLikeEnvelope) {
    const validated = validateMissionEvent(raw);
    if (!validated.ok) return fail(REASONS.INVALID_INCIDENT, path);
    const event = validated.event;
    if (event.type !== 'COLLISION') return fail(REASONS.INVALID_INCIDENT, `${path}.type`);
    const { startTick, endTick } = briefing.evaluationWindow;
    if (event.tick < startTick || event.tick > endTick || event.tick > endedAtTick) {
      return fail(REASONS.INCIDENT_OUTSIDE_WINDOW, `${path}.tick`);
    }
    if (event.sessionId !== briefing.context.sessionId) {
      return fail(REASONS.INCOMPATIBLE_SESSION, `${path}.sessionId`);
    }
    if (event.worldEpoch !== briefing.context.worldEpoch
      || event.learningEpoch !== briefing.context.learningEpoch) {
      return fail(REASONS.INCOMPATIBLE_EPOCH, `${path}.worldEpoch`);
    }
    const vehicleId = event.payload?.vehicleId;
    if (!isBoundedId(vehicleId, FLEET_OBJECTIVE_LIMITS.idCodeUnits)) {
      return fail(REASONS.INVALID_INCIDENT, `${path}.payload.vehicleId`);
    }
    if (!taxiSet.has(vehicleId)) {
      return fail(REASONS.UNDECLARED_VEHICLE, `${path}.payload.vehicleId`);
    }
    return {
      ok: true,
      value: {
        eventId: event.eventId,
        tick: event.tick,
        vehicleId,
        otherVehicleId: typeof event.payload?.otherVehicleId === 'string'
          ? event.payload.otherVehicleId
          : null,
      },
    };
  }
  const fieldsInspected = validateSubRecord(raw, SIMPLE_INCIDENT_KEYS, REASONS, path);
  if (!fieldsInspected.ok) return fail(REASONS.INVALID_INCIDENT, `${path}${fieldsInspected.field ? `.${fieldsInspected.field}` : ''}`);
  const fields = fieldsInspected.fields;
  const required = requireFields(fields, ['eventId', 'tick', 'vehicleId'], path);
  if (!required.ok) return fail(REASONS.INVALID_INCIDENT, required.field);
  if (fields.has('type') && fields.get('type') !== 'COLLISION') {
    return fail(REASONS.INVALID_INCIDENT, `${path}.type`);
  }
  const eventId = fields.get('eventId');
  if (!isBoundedId(eventId, FLEET_OBJECTIVE_LIMITS.idCodeUnits)) {
    return fail(REASONS.INVALID_INCIDENT, `${path}.eventId`);
  }
  const tick = fields.get('tick');
  if (!isNonNegativeSafeInteger(tick)) {
    return fail(REASONS.INVALID_TICK, `${path}.tick`);
  }
  const { startTick, endTick } = briefing.evaluationWindow;
  if (tick < startTick || tick > endTick || tick > endedAtTick) {
    return fail(REASONS.INCIDENT_OUTSIDE_WINDOW, `${path}.tick`);
  }
  const vehicleId = fields.get('vehicleId');
  if (!isBoundedId(vehicleId, FLEET_OBJECTIVE_LIMITS.idCodeUnits)) {
    return fail(REASONS.INVALID_INCIDENT, `${path}.vehicleId`);
  }
  if (!taxiSet.has(vehicleId)) {
    return fail(REASONS.UNDECLARED_VEHICLE, `${path}.vehicleId`);
  }
  let otherVehicleId = null;
  if (fields.has('otherVehicleId') && fields.get('otherVehicleId') !== null) {
    otherVehicleId = fields.get('otherVehicleId');
    if (!isBoundedId(otherVehicleId, FLEET_OBJECTIVE_LIMITS.idCodeUnits)) {
      return fail(REASONS.INVALID_INCIDENT, `${path}.otherVehicleId`);
    }
  }
  if (fields.has('sessionId') && fields.get('sessionId') !== briefing.context.sessionId) {
    return fail(REASONS.INCOMPATIBLE_SESSION, `${path}.sessionId`);
  }
  if (fields.has('worldEpoch') && fields.get('worldEpoch') !== briefing.context.worldEpoch) {
    return fail(REASONS.INCOMPATIBLE_EPOCH, `${path}.worldEpoch`);
  }
  if (fields.has('learningEpoch') && fields.get('learningEpoch') !== briefing.context.learningEpoch) {
    return fail(REASONS.INCOMPATIBLE_EPOCH, `${path}.learningEpoch`);
  }
  return {
    ok: true,
    value: { eventId, tick, vehicleId, otherVehicleId },
  };
}

function readCityFidelity(raw, briefing, taxiIds) {
  if (raw === undefined || raw === null) {
    return fail(REASONS.FIDELITY_RESULT_REQUIRED, 'city');
  }
  const inspected = inspectPlainRecord(raw, REASONS);
  if (!inspected.ok) return fail(REASONS.FIDELITY_INVALID, 'city');
  if (inspected.fields.get('schema') !== CITY_OBJECTIVE_SCHEMA || inspected.fields.get('ok') !== true) {
    return fail(REASONS.FIDELITY_INVALID, 'city');
  }
  if (inspected.fields.get('profileId') !== briefing.profile.profileId) {
    return fail(REASONS.FIDELITY_PROFILE_MISMATCH, 'city.profileId');
  }
  if (inspected.fields.get('profileVersionId') !== briefing.profile.versionId) {
    return fail(REASONS.FIDELITY_VERSION_MISMATCH, 'city.profileVersionId');
  }
  const cityContext = inspected.fields.get('context');
  if (!isPlainObjectSafe(cityContext)
    || cityContext.sessionId !== briefing.context.sessionId
    || cityContext.worldEpoch !== briefing.context.worldEpoch
    || cityContext.learningEpoch !== briefing.context.learningEpoch) {
    return fail(REASONS.FIDELITY_CONTEXT_MISMATCH, 'city.context');
  }
  const activation = inspected.fields.get('activation');
  if (!isPlainObjectSafe(activation)
    || activation.profileId !== briefing.profile.profileId
    || activation.versionId !== briefing.profile.versionId) {
    return fail(REASONS.FIDELITY_PROFILE_MISMATCH, 'city.activation');
  }
  const coverage = inspected.fields.get('coverage');
  if (!isPlainObjectSafe(coverage)
    || coverage.complete !== true
    || coverage.omittedVehicles !== 0) {
    return fail(REASONS.FIDELITY_COVERAGE_INCOMPLETE, 'city.coverage');
  }
  const evaluatedVehicles = coverage.evaluatedVehicles;
  if (!isPositiveSafeInteger(evaluatedVehicles)) {
    return fail(REASONS.FIDELITY_COVERAGE_INCOMPLETE, 'city.coverage.evaluatedVehicles');
  }
  const vehicles = inspected.fields.get('vehicles');
  if (!Array.isArray(vehicles) || vehicles.length !== evaluatedVehicles) {
    return fail(REASONS.FIDELITY_COVERAGE_INCOMPLETE, 'city.vehicles');
  }
  const cityTaxiIds = new Set();
  let cityTaxis = 0;
  let cityCivilians = 0;
  const seenVehicleIds = new Set();
  for (let index = 0; index < vehicles.length; index += 1) {
    const vehicle = vehicles[index];
    if (!isPlainObjectSafe(vehicle)) return fail(REASONS.FIDELITY_INVALID, `city.vehicles[${index}]`);
    const vehicleId = vehicle.vehicleId;
    if (!isBoundedId(vehicleId, FLEET_OBJECTIVE_LIMITS.idCodeUnits)
      || seenVehicleIds.has(vehicleId)) {
      return fail(REASONS.FIDELITY_INVALID, `city.vehicles[${index}].vehicleId`);
    }
    seenVehicleIds.add(vehicleId);
    if (vehicle.driverKind === 'TAXI') {
      cityTaxis += 1;
      cityTaxiIds.add(vehicleId);
    } else if (vehicle.driverKind === 'CIVILIAN') {
      cityCivilians += 1;
    } else {
      return fail(REASONS.FIDELITY_INVALID, `city.vehicles[${index}].driverKind`);
    }
  }
  if (coverage.taxis !== cityTaxis || coverage.civilians !== cityCivilians) {
    return fail(REASONS.FIDELITY_INVALID, 'city.coverage');
  }
  for (const taxiId of taxiIds) {
    if (!cityTaxiIds.has(taxiId)) {
      return fail(REASONS.FIDELITY_FLEET_MISMATCH, 'city.vehicles');
    }
  }
  const fidelity = inspected.fields.get('fidelity');
  if (!isPlainObjectSafe(fidelity)) return fail(REASONS.FIDELITY_INVALID, 'city.fidelity');
  const verdict = fidelity.verdict;
  if (verdict !== 'EXACT' && verdict !== 'PARTIAL' && verdict !== 'NONE') {
    return fail(REASONS.FIDELITY_INVALID, 'city.fidelity.verdict');
  }
  if (fidelity.evaluatedVehicles !== evaluatedVehicles) {
    return fail(REASONS.FIDELITY_INVALID, 'city.fidelity.evaluatedVehicles');
  }
  const matchedCells = fidelity.matchedCells;
  const totalCells = fidelity.totalCells;
  if (!isNonNegativeSafeInteger(matchedCells) || !isPositiveSafeInteger(totalCells)
    || matchedCells > totalCells) {
    return fail(REASONS.FIDELITY_INVALID, 'city.fidelity.matchedCells');
  }
  const matchedFraction = fidelity.matchedFraction;
  if (!isFiniteNumber(matchedFraction) || matchedFraction < 0 || matchedFraction > 1
    || Math.abs(matchedFraction - matchedCells / totalCells) > FLEET_OBJECTIVE_LIMITS.fractionEpsilon) {
    return fail(REASONS.FIDELITY_INVALID, 'city.fidelity.matchedFraction');
  }
  const expectedVerdict = matchedCells === totalCells ? 'EXACT' : matchedCells === 0 ? 'NONE' : 'PARTIAL';
  if (verdict !== expectedVerdict) {
    return fail(REASONS.FIDELITY_INVALID, 'city.fidelity.verdict');
  }
  return {
    ok: true,
    value: {
      cityVerdict: verdict,
      evaluatedVehicles,
      matchedCells,
      totalCells,
      matchedFraction,
    },
  };
}

/* -------------------------------------------------------------------------- */
/* Evaluation                                                                 */
/* -------------------------------------------------------------------------- */

/**
 * Evaluate a fleet-challenge attempt against its exact pre-start briefing.
 * Pure and deterministic; never mutates input.
 */
export function evaluateFleetChallenge(input) {
  const inspected = validateInputRecord(input, EVALUATION_INPUT_KEYS, REASONS);
  if (!inspected.ok) return fleetRefuse(inspected.reason, inspected.field);
  const fields = inspected.fields;
  const required = requireFields(fields, ['briefing', 'context', 'endedAtTick', 'fleet', 'requests', 'city']);
  if (!required.ok) return fleetRefuse(required.reason, required.field);

  const briefingResult = validateBriefingObject(fields.get('briefing'));
  if (!briefingResult.ok) return fleetRefuse(briefingResult.reason, briefingResult.field);
  const briefing = briefingResult.value;
  if (fields.has('briefingDigest')) {
    if (fields.get('briefingDigest') !== briefing.briefingDigest) {
      return fleetRefuse(REASONS.BRIEFING_DIGEST_MISMATCH, 'briefingDigest');
    }
  }
  const contextResult = readContext(fields.get('context'), 'context');
  if (!contextResult.ok) return fleetRefuse(contextResult.reason, contextResult.field);
  const context = contextResult.value;
  if (context.sessionId !== briefing.context.sessionId) {
    return fleetRefuse(REASONS.INCOMPATIBLE_SESSION, 'context.sessionId');
  }
  if (context.worldEpoch !== briefing.context.worldEpoch
    || context.learningEpoch !== briefing.context.learningEpoch) {
    return fleetRefuse(REASONS.INCOMPATIBLE_EPOCH, 'context.worldEpoch');
  }
  const endedAtTick = fields.get('endedAtTick');
  if (!isNonNegativeSafeInteger(endedAtTick)) {
    return fleetRefuse(REASONS.INVALID_END_TICK, 'endedAtTick');
  }
  const { startTick, endTick, durationTicks } = briefing.evaluationWindow;
  if (endedAtTick < startTick || endedAtTick > endTick) {
    return fleetRefuse(REASONS.INVALID_END_TICK, 'endedAtTick');
  }
  let attempt = 1;
  if (fields.has('attempt')) {
    attempt = fields.get('attempt');
    if (!isPositiveSafeInteger(attempt) || attempt > 8) {
      return fleetRefuse(REASONS.INVALID_ATTEMPT, 'attempt');
    }
  }

  const fleetResult = readFleetTaxis(fields.get('fleet'));
  if (!fleetResult.ok) return fleetRefuse(fleetResult.reason, fleetResult.field);
  const taxiIds = fleetResult.value;
  const taxiSet = new Set(taxiIds);

  const rawRequests = fields.get('requests');
  if (!Array.isArray(rawRequests)) return fleetRefuse(REASONS.INVALID_REQUEST, 'requests');
  if (rawRequests.length < 1 || rawRequests.length > FLEET_OBJECTIVE_LIMITS.requests) {
    return fleetRefuse(REASONS.REQUEST_LIMIT, 'requests');
  }
  const requests = [];
  const seenRequestIds = new Set();
  const seenRideIds = new Set();
  const terminalRideIds = new Set();
  for (let index = 0; index < rawRequests.length; index += 1) {
    if (!(index in rawRequests)) return fleetRefuse(REASONS.INVALID_REQUEST, `requests[${index}]`);
    const rowResult = readRequestRow(rawRequests[index], `requests[${index}]`, briefing, taxiSet, endedAtTick);
    if (!rowResult.ok) return fleetRefuse(rowResult.reason, rowResult.field);
    const row = rowResult.value;
    if (seenRequestIds.has(row.requestId)) {
      return fleetRefuse(REASONS.DUPLICATE_REQUEST_ID, `requests[${index}].requestId`);
    }
    seenRequestIds.add(row.requestId);
    if (row.rideId !== null) {
      if (seenRideIds.has(row.rideId)) {
        return fleetRefuse(REASONS.DUPLICATE_RIDE_ID, `requests[${index}].rideId`);
      }
      seenRideIds.add(row.rideId);
      if (TERMINAL_STATUSES.includes(row.status)) terminalRideIds.add(row.rideId);
    }
    requests.push(row);
  }

  const comfortResult = readComfortGroups(
    fields.has('comfort') ? fields.get('comfort') : undefined,
    briefing,
    terminalRideIds,
  );
  if (!comfortResult.ok) {
    return fleetRefuse(comfortResult.reason, comfortResult.field, comfortResult.nestedReason
      ? { nestedReason: comfortResult.nestedReason }
      : {});
  }
  const comfortRows = comfortResult.value;

  const rawIncidents = fields.has('incidents') ? fields.get('incidents') : [];
  if (!Array.isArray(rawIncidents)) return fleetRefuse(REASONS.INVALID_INCIDENT, 'incidents');
  if (rawIncidents.length > FLEET_OBJECTIVE_LIMITS.incidents) {
    return fleetRefuse(REASONS.INCIDENT_LIMIT, 'incidents');
  }
  const incidentsById = new Map();
  const incidentFingerprint = new Map();
  let duplicateIncidents = 0;
  for (let index = 0; index < rawIncidents.length; index += 1) {
    if (!(index in rawIncidents)) return fleetRefuse(REASONS.INVALID_INCIDENT, `incidents[${index}]`);
    const incidentResult = readIncident(
      rawIncidents[index],
      `incidents[${index}]`,
      briefing,
      endedAtTick,
      taxiSet,
    );
    if (!incidentResult.ok) return fleetRefuse(incidentResult.reason, incidentResult.field);
    const incident = incidentResult.value;
    let fingerprint;
    try {
      fingerprint = canonicalStringify(incident);
    } catch {
      return fleetRefuse(REASONS.INVALID_INCIDENT, `incidents[${index}]`);
    }
    if (incidentsById.has(incident.eventId)) {
      if (incidentFingerprint.get(incident.eventId) !== fingerprint) {
        return fleetRefuse(REASONS.INCIDENT_ID_CONFLICT, `incidents[${index}].eventId`);
      }
      duplicateIncidents += 1;
      continue;
    }
    incidentsById.set(incident.eventId, incident);
    incidentFingerprint.set(incident.eventId, fingerprint);
  }
  const incidents = [...incidentsById.values()].sort(
    (left, right) => left.tick - right.tick || compareIds(left.eventId, right.eventId),
  );

  const cityResult = readCityFidelity(fields.get('city'), briefing, taxiIds);
  if (!cityResult.ok) return fleetRefuse(cityResult.reason, cityResult.field);
  const city = cityResult.value;

  /* Service dimension */
  const sortedRequests = [...requests].sort((left, right) => compareIds(left.requestId, right.requestId));
  let served = 0;
  let failed = 0;
  let cancelled = 0;
  let pending = 0;
  let late = 0;
  let plannedSeconds = 0;
  let deliveredSeconds = 0;
  const serviceRows = [];
  for (const request of sortedRequests) {
    if (request.status === 'SERVED') served += 1;
    else if (request.status === 'FAILED') failed += 1;
    else if (request.status === 'CANCELLED') cancelled += 1;
    else pending += 1;
    if (request.late) late += 1;
    plannedSeconds += request.totalCostSeconds;
    const deliverySeconds = request.status === 'SERVED' ? request.totalCostSeconds : 0;
    deliveredSeconds += deliverySeconds;
    serviceRows.push({
      requestId: request.requestId,
      spawnTick: request.spawnTick,
      status: request.status,
      rideId: request.rideId,
      taxiId: request.taxiId,
      responseTicks: request.responseTicks,
      late: request.late,
      deliverySeconds: cleanZero(deliverySeconds),
    });
  }
  const servedFraction = requests.length === 0 ? null : served / requests.length;
  const serviceTargets = briefing.serviceTargets;
  const servicePass = served >= serviceTargets.minimumServedRides
    && servedFraction !== null
    && servedFraction >= serviceTargets.minimumServedFraction - FLEET_OBJECTIVE_LIMITS.fractionEpsilon
    && late <= serviceTargets.maximumLateRides;
  const service = {
    verdict: servicePass ? 'MET' : 'BELOW_TARGET',
    pass: servicePass,
    targets: serviceTargets,
    requests: requests.length,
    served,
    failed,
    cancelled,
    pending,
    late,
    servedFraction,
    plannedSeconds: cleanZero(plannedSeconds),
    deliveredSeconds: cleanZero(deliveredSeconds),
    missedSeconds: cleanZero(plannedSeconds - deliveredSeconds),
    declaredTaxis: taxiIds,
    taxisWithRequests: new Set(
      sortedRequests.map((row) => row.taxiId).filter((id) => typeof id === 'string'),
    ).size,
    rows: serviceRows,
  };

  /* Comfort dimension */
  const comfortTargets = briefing.comfortTargets;
  let comfortPassed = 0;
  let comfortPeakAcceleration = 0;
  let comfortPeakJerk = 0;
  for (const row of comfortRows) {
    if (row.status === 'PASSED') comfortPassed += 1;
    if (isFiniteNumber(row.peakAccelerationMps2)) {
      comfortPeakAcceleration = Math.max(comfortPeakAcceleration, row.peakAccelerationMps2);
    }
    if (isFiniteNumber(row.peakJerkMps3)) {
      comfortPeakJerk = Math.max(comfortPeakJerk, row.peakJerkMps3);
    }
  }
  const comfortFailed = comfortRows.length - comfortPassed;
  const comfortVerdict = comfortRows.length === 0
    ? 'NOT_EVALUATED'
    : comfortFailed > 0
      ? 'FAILED'
      : 'PASSED';
  const comfortPass = comfortVerdict === 'PASSED'
    && comfortRows.length >= comfortTargets.minimumRides
    && comfortFailed <= comfortTargets.maximumFailedRides;
  const comfort = {
    verdict: comfortVerdict,
    pass: comfortPass,
    targets: comfortTargets,
    rides: comfortRows.length,
    passed: comfortPassed,
    failed: comfortFailed,
    peakAccelerationMps2: cleanZero(comfortPeakAcceleration),
    peakJerkMps3: cleanZero(comfortPeakJerk),
    results: comfortRows,
    styleScoreUsed: false,
  };

  /* Fidelity dimension */
  const fidelityTargets = briefing.fidelityTargets;
  const fidelityPass = city.matchedFraction !== null
    && city.matchedFraction >= fidelityTargets.minimumMatchedFraction - FLEET_OBJECTIVE_LIMITS.fractionEpsilon
    && city.cityVerdict === fidelityTargets.requiredVerdict;
  const fidelity = {
    verdict: fidelityPass ? 'MET' : 'BELOW_TARGET',
    pass: fidelityPass,
    targets: fidelityTargets,
    cityVerdict: city.cityVerdict,
    evaluatedVehicles: city.evaluatedVehicles,
    matchedCells: city.matchedCells,
    totalCells: city.totalCells,
    matchedFraction: city.matchedFraction,
  };

  /* Incidents dimension */
  const budget = briefing.incidentBudget;
  const withinBudget = incidents.length <= budget;
  const incidentBudget = {
    limit: budget,
    used: incidents.length,
    remaining: budget - incidents.length,
    withinBudget,
    verdict: withinBudget ? 'WITHIN_BUDGET' : 'EXCEEDED',
    duplicates: duplicateIncidents,
    incidents,
  };

  /* Composite dimensions (no compensation) */
  const windowComplete = endedAtTick >= endTick || pending === 0;
  const dimensionPass = {
    SERVICE: service.pass,
    COMFORT: comfort.pass,
    FIDELITY: fidelity.pass,
    INCIDENTS: incidentBudget.withinBudget,
  };
  const failingDimensions = [];
  if (!windowComplete) failingDimensions.push('WINDOW');
  if (!dimensionPass.SERVICE) failingDimensions.push('SERVICE');
  if (!dimensionPass.COMFORT) failingDimensions.push('COMFORT');
  if (!dimensionPass.FIDELITY) failingDimensions.push('FIDELITY');
  if (!dimensionPass.INCIDENTS) failingDimensions.push('INCIDENTS');
  const verdict = !windowComplete
    ? 'INCOMPLETE'
    : failingDimensions.length > 0
      ? 'FAILURE'
      : 'SUCCESS';
  const composite = {
    verdict,
    ruleId: ALL_DIMENSIONS_WITHIN_BUDGET,
    noCompensation: FLEET_COMPOSITE_RULE.noCompensation,
    dimensions: dimensionPass,
    windowComplete,
    failingDimensions,
  };
  const reasons = [];
  for (const dimension of failingDimensions) {
    if (dimension === 'WINDOW') reasons.push('WINDOW_INCOMPLETE');
    else if (dimension === 'SERVICE') reasons.push('SERVICE_BELOW_TARGET');
    else if (dimension === 'COMFORT') {
      reasons.push(comfort.verdict === 'NOT_EVALUATED' ? 'COMFORT_NOT_EVALUATED' : 'COMFORT_FAILED');
    } else if (dimension === 'FIDELITY') reasons.push('FIDELITY_BELOW_TARGET');
    else reasons.push('INCIDENT_BUDGET_EXCEEDED');
  }
  const outcome = verdict === 'SUCCESS' ? 'PROGRESS' : 'NO_PROGRESS';

  const observationLinks = [];
  for (const row of serviceRows) {
    if (row.status === 'SERVED' && row.rideId !== null) {
      observationLinks.push(makeObservationLink(MISSION_OBSERVATION_EVENT_TYPES.DROPOFF, {
        requestId: row.requestId,
        rideId: row.rideId,
        taxiId: row.taxiId,
      }));
    }
  }
  for (const row of comfortRows) {
    observationLinks.push(makeObservationLink(MISSION_OBSERVATION_EVENT_TYPES.COMFORT_SAMPLE, {
      rideId: row.rideId,
      status: row.status,
      peakAccelerationMps2: row.peakAccelerationMps2,
      peakJerkMps3: row.peakJerkMps3,
    }));
  }
  for (const incident of incidents) {
    observationLinks.push(makeObservationLink(MISSION_OBSERVATION_EVENT_TYPES.INCIDENT, {
      eventId: incident.eventId,
      vehicleId: incident.vehicleId,
      tick: incident.tick,
    }));
  }

  const gateReason = verdict === 'SUCCESS' ? null : (reasons[0] ?? null);
  return deepFreeze({
    schema: FLEET_OBJECTIVE_SCHEMA,
    schemaVersion: FLEET_OBJECTIVE_SCHEMA_VERSION,
    version: MISSION_EVALUATORS_VERSION,
    ...readOnlyFields(),
    fleetWrites: 0,
    ok: true,
    state: verdict,
    verdict,
    missionId: briefing.missionId,
    definitionVersion: briefing.definitionVersion,
    titleKey: briefing.titleKey,
    instanceId: missionInstanceId(FLEET_NAMESPACE, briefing.missionId, attempt),
    attempt,
    difficulty: briefing.difficulty,
    profile: briefing.profile,
    context,
    briefing,
    briefingDigest: briefing.briefingDigest,
    evaluationWindow: {
      ...briefing.evaluationWindow,
      endedAtTick,
      complete: windowComplete,
      elapsedTicks: endedAtTick - startTick,
      durationTicks,
    },
    service,
    comfort,
    fidelity,
    incidents: incidentBudget,
    composite,
    evaluated: {
      rides: served + failed + cancelled,
      incidents: incidents.length,
    },
    outcome,
    reasons,
    observationLinks,
    gate: outcome,
    gateReason,
  });
}

/** Pure campaign gate helper: only an explicit SUCCESS composite progresses. */
export function fleetMissionGate(result) {
  if (result === null || typeof result !== 'object') {
    return deepFreeze({
      gate: 'NO_PROGRESS',
      reason: 'INVALID_RESULT',
      completed: false,
      missionId: FLEET_OBJECTIVE_MISSION_ID,
      objectiveId: FLEET_OBJECTIVE_ID,
      outcome: 'NO_PROGRESS',
      satisfied: false,
      verdict: null,
      reasons: [],
      failingDimensions: [],
      dimensions: {},
    });
  }
  const satisfied = result.ok === true
    && result.schema === FLEET_OBJECTIVE_SCHEMA
    && result.composite !== null
    && typeof result.composite === 'object'
    && result.composite.verdict === 'SUCCESS';
  const reasons = Array.isArray(result.reasons) ? result.reasons : [];
  const failingDimensions = result.composite !== null
    && typeof result.composite === 'object'
    && Array.isArray(result.composite.failingDimensions)
    ? result.composite.failingDimensions
    : [];
  return deepFreeze({
    gate: satisfied ? 'PROGRESS' : 'NO_PROGRESS',
    reason: satisfied ? null : (reasons[0] ?? result.gateReason ?? result.state ?? 'NOT_SUCCESS'),
    completed: satisfied,
    missionId: FLEET_OBJECTIVE_MISSION_ID,
    objectiveId: FLEET_OBJECTIVE_ID,
    outcome: satisfied ? 'PROGRESS' : 'NO_PROGRESS',
    satisfied,
    verdict: result.composite?.verdict ?? null,
    reasons,
    failingDimensions,
    dimensions: {
      SERVICE: result.service?.verdict ?? 'NOT_EVALUATED',
      COMFORT: result.comfort?.verdict ?? 'NOT_EVALUATED',
      FIDELITY: result.fidelity?.verdict ?? 'NOT_EVALUATED',
      INCIDENTS: result.incidents?.verdict ?? 'NOT_EVALUATED',
      WINDOW: result.evaluationWindow?.complete ? 'COMPLETE' : 'INCOMPLETE',
    },
  });
}

/** Historical aliases kept for later campaign consumers. */
export const evaluateFleetMission = evaluateFleetChallenge;
