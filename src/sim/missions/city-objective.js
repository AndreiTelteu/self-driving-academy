/**
 * City copies you mission evaluator — schema `city-objective-v1` (PBI 331,
 * Docs/MISSIONS.md §4.4).
 *
 * Contract: `evaluateCityObjective(input)` evaluates the whole fleet against
 * the player's published profile from real fleet registry/class/control-mode
 * facts, applied profile versions, versioned parameter values and terminal
 * rides. Camera visibility is an observation split only: a vehicle outside the
 * camera set is invisible, never excluded, so `coverage.complete` is true and
 * `coverage.omittedVehicles` is 0 by construction. Exposure is measured from
 * planned `totalCostSeconds` of real terminal rides (failed rides are still
 * exposure), not screen time.
 *
 * Fidelity compares every applied version parameter with the player's
 * published value key-by-key with tolerance `1e-9`: `EXACT`, `PARTIAL` or
 * `NONE`. Consequences are independent and read only real ride outcomes:
 * `HARMFUL` for attributable failures (`TAXI_DAMAGED`, `TAXI_BLOCKED`),
 * `NO_SERVICE` when nothing was delivered and `CLEAN` otherwise. Fidelity and
 * consequences are never offset or combined. The campaign gate requires the
 * full fleet evaluation and at least one terminal ride (`NO_RIDES` otherwise)
 * and never requires a good style.
 *
 * Activation evidence must be a real applied activation of the player's exact
 * profile version covering every evaluated fleet vehicle and matching the
 * supplied session/world/learning epoch context. Profile changes or epoch
 * resets make incompatible activation, version or ride evidence invalid and
 * are refused fail-closed. Inputs are refused when they could hide a vehicle or
 * a ride: declared counts must match the vehicle list, every applied version
 * must belong to the player's profile with the same parameter key set, every
 * ride must belong to an evaluated taxi and every visible ID must be in the
 * fleet.
 *
 * Invariants: pure CPU ES module; no DOM, renderer, wall clock, timers,
 * network, `Math.random`, profile store, learning job, XP or fleet write.
 * Inputs are never mutated; results are deeply frozen. Limits: 70 vehicles,
 * 1,024 rides, 96 parameters per version, evaluation window 10,368,000 ticks
 * (24 h at 120 Hz), identity length 256 UTF-16 code units.
 *
 * Exports: `CITY_OBJECTIVE_SCHEMA`, `CITY_OBJECTIVE_MISSION_ID`,
 * `CITY_OBJECTIVE_LIMITS`, `CITY_OBJECTIVE_FIDELITY_VERDICTS`,
 * `CITY_OBJECTIVE_CONSEQUENCE_VERDICTS`, `CITY_OBJECTIVE_STATES`,
 * `CITY_OBJECTIVE_OUTCOMES`, `CITY_OBJECTIVE_MISSION_REASONS`,
 * `CITY_OBJECTIVE_ATTRIBUTABLE_FAILURE_REASONS`,
 * `CITY_OBJECTIVE_REFUSAL_REASONS`, `evaluateCityObjective`,
 * `cityObjectiveGate`, `evaluateCityMission`, `cityMissionGate`.
 */
import { getParameter, validateParameterValue } from '../parameters.js';
import { verifyProfileVersionChecksum } from '../profiles.js';
import {
  FLEET_CLASS_IDS,
  FLEET_CONTROL_MODES,
  FLEET_DRIVER_KINDS,
} from '../fleet-registry.js';
import { RIDE_OUTCOMES } from '../metrics.js';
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

export const CITY_OBJECTIVE_SCHEMA = 'city-objective-v1';
export const CITY_OBJECTIVE_SCHEMA_VERSION = 1;
export const CITY_OBJECTIVE_MISSION_ID = 'campaign-6-city-copies-you';

/** Compatibility aliases with the historical contract names. */
export const CITY_SCHEMA_VERSION = CITY_OBJECTIVE_SCHEMA;
export const CITY_MISSION_ID = CITY_OBJECTIVE_MISSION_ID;

export const CITY_OBJECTIVE_LIMITS = Object.freeze({
  vehicles: 70,
  rides: 1024,
  parametersPerVersion: 96,
  idCodeUnits: 256,
  valueEpsilon: 1e-9,
  windowTicks: 10368000,
});

export const CITY_FIDELITY_VERDICTS = Object.freeze(['EXACT', 'PARTIAL', 'NONE']);
export const CITY_OBJECTIVE_FIDELITY_VERDICTS = CITY_FIDELITY_VERDICTS;
export const cityFidelityVerdicts = CITY_FIDELITY_VERDICTS;

export const CITY_CONSEQUENCE_VERDICTS = Object.freeze(['CLEAN', 'HARMFUL', 'NO_SERVICE']);
export const CITY_OBJECTIVE_CONSEQUENCE_VERDICTS = CITY_CONSEQUENCE_VERDICTS;
export const cityConsequenceVerdicts = CITY_CONSEQUENCE_VERDICTS;

export const CITY_OBJECTIVE_STATES = Object.freeze({
  EVALUATED: 'EVALUATED',
});

export const CITY_OBJECTIVE_OUTCOMES = Object.freeze(['PROGRESS', 'NO_PROGRESS']);
export const cityMissionOutcomes = CITY_OBJECTIVE_OUTCOMES;

export const CITY_OBJECTIVE_MISSION_REASONS = Object.freeze(['NO_RIDES']);
export const cityMissionReasons = CITY_OBJECTIVE_MISSION_REASONS;

export const CITY_OBJECTIVE_ATTRIBUTABLE_FAILURE_REASONS = Object.freeze([
  'TAXI_DAMAGED',
  'TAXI_BLOCKED',
]);
export const CITY_ATTRIBUTABLE_FAILURE_REASONS = CITY_OBJECTIVE_ATTRIBUTABLE_FAILURE_REASONS;

const ATTRIBUTABLE_REASON_SET = new Set(CITY_OBJECTIVE_ATTRIBUTABLE_FAILURE_REASONS);
const TERMINAL_RIDE_STATES = Object.freeze(Object.values(RIDE_OUTCOMES));
const TERMINAL_RIDE_STATE_SET = new Set(TERMINAL_RIDE_STATES);
const DRIVER_KIND_SET = new Set(FLEET_DRIVER_KINDS);
const CLASS_ID_SET = new Set(FLEET_CLASS_IDS);
const CONTROL_MODE_SET = new Set(FLEET_CONTROL_MODES);

export const CITY_OBJECTIVE_REFUSAL_REASONS = Object.freeze({
  ...COMMON_EVALUATOR_REASONS,
  INVALID_PROFILE: 'INVALID_PROFILE',
  PARAMETER_LIMIT: 'PARAMETER_LIMIT',
  UNKNOWN_PARAMETER: 'UNKNOWN_PARAMETER',
  PARAMETER_VALUE_INVALID: 'PARAMETER_VALUE_INVALID',
  FOREIGN_PROFILE_VERSION: 'FOREIGN_PROFILE_VERSION',
  PARAMETER_SET_MISMATCH: 'PARAMETER_SET_MISMATCH',
  CHECKSUM_MISMATCH: 'CHECKSUM_MISMATCH',
  DUPLICATE_VERSION: 'DUPLICATE_VERSION',
  PLAYER_VERSION_MISSING: 'PLAYER_VERSION_MISSING',
  FLEET_EMPTY: 'FLEET_EMPTY',
  NO_TAXIS: 'NO_TAXIS',
  FLEET_LIMIT: 'FLEET_LIMIT',
  FLEET_COUNTS_MISMATCH: 'FLEET_COUNTS_MISMATCH',
  DUPLICATE_VEHICLE: 'DUPLICATE_VEHICLE',
  INVALID_DRIVER_KIND: 'INVALID_DRIVER_KIND',
  INVALID_CLASS_ID: 'INVALID_CLASS_ID',
  INVALID_CONTROL_MODE: 'INVALID_CONTROL_MODE',
  APPLIED_VERSION_MISSING: 'APPLIED_VERSION_MISSING',
  INVALID_WINDOW: 'INVALID_WINDOW',
  WINDOW_LIMIT: 'WINDOW_LIMIT',
  DUPLICATE_VISIBLE_VEHICLE: 'DUPLICATE_VISIBLE_VEHICLE',
  VISIBLE_VEHICLE_UNKNOWN: 'VISIBLE_VEHICLE_UNKNOWN',
  ACTIVATION_PROFILE_MISMATCH: 'ACTIVATION_PROFILE_MISMATCH',
  ACTIVATION_VERSION_MISMATCH: 'ACTIVATION_VERSION_MISMATCH',
  ACTIVATION_INCOMPLETE: 'ACTIVATION_INCOMPLETE',
  INCOMPATIBLE_SESSION: 'INCOMPATIBLE_SESSION',
  INCOMPATIBLE_EPOCH: 'INCOMPATIBLE_EPOCH',
  INCOMPATIBLE_EVIDENCE: 'INCOMPATIBLE_EVIDENCE',
  EVIDENCE_OUTSIDE_WINDOW: 'EVIDENCE_OUTSIDE_WINDOW',
  RIDE_LIMIT: 'RIDE_LIMIT',
  DUPLICATE_RIDE: 'DUPLICATE_RIDE',
  RIDE_NOT_TERMINAL: 'RIDE_NOT_TERMINAL',
  RIDE_TAXI_UNKNOWN: 'RIDE_TAXI_UNKNOWN',
  INVALID_RIDE_REASON: 'INVALID_RIDE_REASON',
  INVALID_STATE: 'INVALID_STATE',
});

const REASONS = CITY_OBJECTIVE_REFUSAL_REASONS;

const INPUT_KEYS = Object.freeze([
  'context', 'profile', 'versions', 'fleet', 'observation', 'activation', 'rides',
]);
const CONTEXT_KEYS = Object.freeze(['sessionId', 'worldEpoch', 'learningEpoch']);
const PROFILE_KEYS = Object.freeze([
  'profileId', 'versionId', 'parameters',
  // Full immutable store records are accepted as version facts when present.
  'parentVersionId', 'depth', 'schemaVersion', 'catalogVersion', 'engineVersion',
  'units', 'evidenceByParameter', 'sourceSegmentIds', 'sourceInterventionIds',
  'createdAt', 'createdTick', 'provenance', 'sourceCategory', 'delta', 'checksum',
]);
const FLEET_KEYS = Object.freeze(['taxis', 'civilians', 'vehicles']);
const VEHICLE_KEYS = Object.freeze([
  'vehicleId', 'driverKind', 'classId', 'controlMode', 'appliedProfileVersion',
]);
const OBSERVATION_KEYS = Object.freeze(['windowTicks', 'visibleVehicleIds']);
const ACTIVATION_KEYS = Object.freeze([
  'profileId', 'versionId', 'appliedTick', 'vehiclesUpdated',
  'sessionId', 'worldEpoch', 'learningEpoch',
]);
const RIDE_KEYS = Object.freeze([
  'rideId', 'taxiId', 'state', 'reason', 'totalCostSeconds',
  'sessionId', 'worldEpoch', 'learningEpoch', 'tick',
]);

function emptySplit() {
  return {
    vehicles: 0,
    rides: 0,
    completedRides: 0,
    failedRides: 0,
    cancelledRides: 0,
    attributableFailures: 0,
    exposureSeconds: 0,
    deliveredSeconds: 0,
    missedSeconds: 0,
  };
}

function baseCityResult() {
  return {
    schema: CITY_OBJECTIVE_SCHEMA,
    schemaVersion: CITY_OBJECTIVE_SCHEMA_VERSION,
    version: MISSION_EVALUATORS_VERSION,
    missionId: CITY_OBJECTIVE_MISSION_ID,
    profileId: null,
    profileVersionId: null,
    context: null,
    activation: null,
    observation: null,
    coverage: {
      evaluatedVehicles: 0,
      taxis: 0,
      civilians: 0,
      complete: false,
      omittedVehicles: 0,
    },
    fidelity: null,
    exposure: null,
    consequences: null,
    vehicles: [],
    observationLinks: [],
    fleetWrites: 0,
    gate: null,
    gateReason: null,
  };
}

function refuse(reason, field = null, extras = {}) {
  return refusalResult(CITY_OBJECTIVE_SCHEMA, baseCityResult(), reason, field, {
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

function readContext(raw, path = 'context') {
  const inspected = validateSubRecord(raw, CONTEXT_KEYS, REASONS, path);
  if (!inspected.ok) return inspected;
  const fields = inspected.fields;
  const required = requireFields(fields, CONTEXT_KEYS, path);
  if (!required.ok) return required;
  const sessionId = fields.get('sessionId');
  if (!isBoundedId(sessionId, CITY_OBJECTIVE_LIMITS.idCodeUnits)) {
    return fail(REASONS.INVALID_ID, `${path}.sessionId`);
  }
  const worldEpoch = fields.get('worldEpoch');
  if (!isNonNegativeSafeInteger(worldEpoch)) {
    return fail(REASONS.INVALID_TICK, `${path}.worldEpoch`);
  }
  const learningEpoch = fields.get('learningEpoch');
  if (!isNonNegativeSafeInteger(learningEpoch)) {
    return fail(REASONS.INVALID_TICK, `${path}.learningEpoch`);
  }
  return {
    ok: true,
    value: {
      sessionId,
      worldEpoch,
      learningEpoch,
    },
  };
}

function readParameters(raw, path) {
  const inspected = inspectPlainRecord(raw, REASONS);
  if (!inspected.ok) return fail(inspected.reason, path);
  const names = inspected.names;
  if (names.length === 0) return fail(REASONS.INVALID_FIELD, path);
  if (names.length > CITY_OBJECTIVE_LIMITS.parametersPerVersion) {
    return fail(REASONS.PARAMETER_LIMIT, path);
  }
  const parameters = {};
  for (const key of names) {
    if (!isBoundedId(key, CITY_OBJECTIVE_LIMITS.idCodeUnits)) {
      return fail(REASONS.INVALID_ID, path);
    }
    const definition = getParameter(key);
    if (definition === null || definition.stage !== 'M') {
      return fail(REASONS.UNKNOWN_PARAMETER, `${path}.${key}`);
    }
    const value = inspected.fields.get(key);
    const checked = validateParameterValue(key, value);
    if (!checked.ok) {
      return fail(
        checked.reason === 'KEY_UNKNOWN' || checked.reason === 'KEY_EXTENSION_STAGE'
          ? REASONS.UNKNOWN_PARAMETER
          : REASONS.PARAMETER_VALUE_INVALID,
        `${path}.${key}`,
      );
    }
    parameters[key] = cleanZero(checked.value);
  }
  return { ok: true, value: parameters };
}

function readProfileFact(raw, path) {
  const inspected = validateSubRecord(raw, PROFILE_KEYS, REASONS, path);
  if (!inspected.ok) return inspected;
  const fields = inspected.fields;
  const required = requireFields(fields, ['profileId', 'versionId', 'parameters'], path);
  if (!required.ok) return required;
  const profileId = fields.get('profileId');
  if (!isBoundedId(profileId, CITY_OBJECTIVE_LIMITS.idCodeUnits)) {
    return fail(REASONS.INVALID_ID, `${path}.profileId`);
  }
  const versionId = fields.get('versionId');
  if (!isBoundedId(versionId, CITY_OBJECTIVE_LIMITS.idCodeUnits)) {
    return fail(REASONS.INVALID_ID, `${path}.versionId`);
  }
  const parameters = readParameters(fields.get('parameters'), `${path}.parameters`);
  if (!parameters.ok) return parameters;
  if (fields.has('checksum')) {
    let verified;
    try {
      verified = verifyProfileVersionChecksum(raw);
    } catch {
      verified = { ok: false };
    }
    if (!verified || verified.ok !== true) {
      return fail(REASONS.CHECKSUM_MISMATCH, `${path}.checksum`);
    }
  }
  return {
    ok: true,
    value: { profileId, versionId, parameters: parameters.value },
  };
}

function readVehicle(raw, path) {
  const inspected = validateSubRecord(raw, VEHICLE_KEYS, REASONS, path);
  if (!inspected.ok) return inspected;
  const fields = inspected.fields;
  const required = requireFields(fields, VEHICLE_KEYS, path);
  if (!required.ok) return required;
  const vehicleId = fields.get('vehicleId');
  if (!isBoundedId(vehicleId, CITY_OBJECTIVE_LIMITS.idCodeUnits)) {
    return fail(REASONS.INVALID_ID, `${path}.vehicleId`);
  }
  const driverKind = fields.get('driverKind');
  if (typeof driverKind !== 'string' || !DRIVER_KIND_SET.has(driverKind)) {
    return fail(REASONS.INVALID_DRIVER_KIND, `${path}.driverKind`);
  }
  const classId = fields.get('classId');
  if (typeof classId !== 'string' || !CLASS_ID_SET.has(classId)) {
    return fail(REASONS.INVALID_CLASS_ID, `${path}.classId`);
  }
  const controlMode = fields.get('controlMode');
  if (typeof controlMode !== 'string' || !CONTROL_MODE_SET.has(controlMode)) {
    return fail(REASONS.INVALID_CONTROL_MODE, `${path}.controlMode`);
  }
  const appliedProfileVersion = fields.get('appliedProfileVersion');
  if (!isBoundedId(appliedProfileVersion, CITY_OBJECTIVE_LIMITS.idCodeUnits)) {
    return fail(REASONS.INVALID_ID, `${path}.appliedProfileVersion`);
  }
  return {
    ok: true,
    value: {
      vehicleId,
      driverKind,
      classId,
      controlMode,
      appliedProfileVersion,
    },
  };
}

function readActivation(raw, path = 'activation') {
  const inspected = validateSubRecord(raw, ACTIVATION_KEYS, REASONS, path);
  if (!inspected.ok) return inspected;
  const fields = inspected.fields;
  const required = requireFields(fields, ACTIVATION_KEYS, path);
  if (!required.ok) return required;
  const profileId = fields.get('profileId');
  if (!isBoundedId(profileId, CITY_OBJECTIVE_LIMITS.idCodeUnits)) {
    return fail(REASONS.INVALID_ID, `${path}.profileId`);
  }
  const versionId = fields.get('versionId');
  if (!isBoundedId(versionId, CITY_OBJECTIVE_LIMITS.idCodeUnits)) {
    return fail(REASONS.INVALID_ID, `${path}.versionId`);
  }
  const appliedTick = fields.get('appliedTick');
  if (!isNonNegativeSafeInteger(appliedTick)) {
    return fail(REASONS.INVALID_TICK, `${path}.appliedTick`);
  }
  const vehiclesUpdated = fields.get('vehiclesUpdated');
  if (!isNonNegativeSafeInteger(vehiclesUpdated)) {
    return fail(REASONS.INVALID_TICK, `${path}.vehiclesUpdated`);
  }
  const sessionId = fields.get('sessionId');
  if (!isBoundedId(sessionId, CITY_OBJECTIVE_LIMITS.idCodeUnits)) {
    return fail(REASONS.INVALID_ID, `${path}.sessionId`);
  }
  const worldEpoch = fields.get('worldEpoch');
  if (!isNonNegativeSafeInteger(worldEpoch)) {
    return fail(REASONS.INVALID_TICK, `${path}.worldEpoch`);
  }
  const learningEpoch = fields.get('learningEpoch');
  if (!isNonNegativeSafeInteger(learningEpoch)) {
    return fail(REASONS.INVALID_TICK, `${path}.learningEpoch`);
  }
  return {
    ok: true,
    value: {
      profileId,
      versionId,
      appliedTick,
      vehiclesUpdated,
      sessionId,
      worldEpoch,
      learningEpoch,
    },
  };
}

function readRide(raw, path) {
  const inspected = validateSubRecord(raw, RIDE_KEYS, REASONS, path);
  if (!inspected.ok) return inspected;
  const fields = inspected.fields;
  const required = requireFields(fields, ['rideId', 'taxiId', 'state', 'reason', 'totalCostSeconds'], path);
  if (!required.ok) return required;
  const rideId = fields.get('rideId');
  if (!isBoundedId(rideId, CITY_OBJECTIVE_LIMITS.idCodeUnits)) {
    return fail(REASONS.INVALID_ID, `${path}.rideId`);
  }
  const taxiId = fields.get('taxiId');
  if (!isBoundedId(taxiId, CITY_OBJECTIVE_LIMITS.idCodeUnits)) {
    return fail(REASONS.INVALID_ID, `${path}.taxiId`);
  }
  const state = fields.get('state');
  if (typeof state !== 'string' || !TERMINAL_RIDE_STATE_SET.has(state)) {
    return fail(REASONS.RIDE_NOT_TERMINAL, `${path}.state`);
  }
  if (!fields.has('reason')) {
    return fail(REASONS.MISSING_FIELD, `${path}.reason`);
  }
  const rawReason = fields.get('reason');
  let reason = null;
  if (state === 'COMPLETED') {
    if (rawReason !== null) return fail(REASONS.INVALID_RIDE_REASON, `${path}.reason`);
  } else {
    if (!isBoundedId(rawReason, CITY_OBJECTIVE_LIMITS.idCodeUnits)) {
      return fail(REASONS.INVALID_RIDE_REASON, `${path}.reason`);
    }
    reason = rawReason;
  }
  const totalCostSeconds = fields.get('totalCostSeconds');
  if (!isFiniteNumber(totalCostSeconds) || totalCostSeconds < 0 || totalCostSeconds > 1_000_000) {
    return fail(REASONS.INVALID_NUMBER, `${path}.totalCostSeconds`);
  }
  let sessionId = null;
  if (fields.has('sessionId')) {
    sessionId = fields.get('sessionId');
    if (!isBoundedId(sessionId, CITY_OBJECTIVE_LIMITS.idCodeUnits)) {
      return fail(REASONS.INVALID_ID, `${path}.sessionId`);
    }
  }
  let worldEpoch = null;
  if (fields.has('worldEpoch')) {
    worldEpoch = fields.get('worldEpoch');
    if (!isNonNegativeSafeInteger(worldEpoch)) {
      return fail(REASONS.INVALID_TICK, `${path}.worldEpoch`);
    }
  }
  let learningEpoch = null;
  if (fields.has('learningEpoch')) {
    learningEpoch = fields.get('learningEpoch');
    if (!isNonNegativeSafeInteger(learningEpoch)) {
      return fail(REASONS.INVALID_TICK, `${path}.learningEpoch`);
    }
  }
  let tick = null;
  if (fields.has('tick')) {
    tick = fields.get('tick');
    if (!isNonNegativeSafeInteger(tick)) {
      return fail(REASONS.INVALID_TICK, `${path}.tick`);
    }
  }
  return {
    ok: true,
    value: {
      rideId,
      taxiId,
      state,
      reason,
      totalCostSeconds: cleanZero(totalCostSeconds),
      sessionId,
      worldEpoch,
      learningEpoch,
      tick,
    },
  };
}

function sameKeys(left, right) {
  const leftKeys = Object.keys(left).sort(compareIds);
  const rightKeys = Object.keys(right).sort(compareIds);
  return leftKeys.length === rightKeys.length
    && leftKeys.every((key, index) => key === rightKeys[index]);
}

function fidelityOf(profileParameters, appliedParameters) {
  let matchedKeys = 0;
  let maxAbsoluteDeviation = 0;
  const mismatchedKeys = [];
  for (const key of Object.keys(profileParameters).sort(compareIds)) {
    const expected = profileParameters[key];
    const actual = appliedParameters[key];
    const deviation = Math.abs(actual - expected);
    maxAbsoluteDeviation = Math.max(maxAbsoluteDeviation, deviation);
    if (deviation <= CITY_OBJECTIVE_LIMITS.valueEpsilon) matchedKeys += 1;
    else mismatchedKeys.push(key);
  }
  const totalKeys = Object.keys(profileParameters).length;
  return {
    matched: matchedKeys === totalKeys,
    matchedKeys,
    totalKeys,
    mismatchedKeys,
    maxAbsoluteDeviation,
  };
}

function freezeSplit(split) {
  return deepFreeze({
    vehicles: split.vehicles,
    rides: split.rides,
    completedRides: split.completedRides,
    failedRides: split.failedRides,
    cancelledRides: split.cancelledRides,
    attributableFailures: split.attributableFailures,
    exposureSeconds: split.exposureSeconds,
    deliveredSeconds: split.deliveredSeconds,
    missedSeconds: split.exposureSeconds - split.deliveredSeconds,
  });
}

function contextMatches(context, activation) {
  if (activation.sessionId !== context.sessionId) return 'session';
  if (activation.worldEpoch !== context.worldEpoch) return 'epoch';
  if (activation.learningEpoch !== context.learningEpoch) return 'epoch';
  return null;
}

/**
 * Evaluate the whole-fleet city-copies-you objective. Pure and deterministic;
 * never mutates input.
 */
export function evaluateCityObjective(input) {
  const inspected = validateInputRecord(input, INPUT_KEYS, REASONS);
  if (!inspected.ok) return refuse(inspected.reason, inspected.field);
  const fields = inspected.fields;
  const required = requireFields(fields, INPUT_KEYS);
  if (!required.ok) return refuse(required.reason, required.field);

  const contextResult = readContext(fields.get('context'), 'context');
  if (!contextResult.ok) return refuse(contextResult.reason, contextResult.field);
  const context = contextResult.value;

  const profileResult = readProfileFact(fields.get('profile'), 'profile');
  if (!profileResult.ok) return refuse(profileResult.reason, profileResult.field);
  const profile = profileResult.value;

  const rawVersions = fields.get('versions');
  if (!Array.isArray(rawVersions)) return refuse(REASONS.INVALID_FIELD, 'versions');
  const versions = new Map();
  for (let index = 0; index < rawVersions.length; index += 1) {
    const versionResult = readProfileFact(rawVersions[index], `versions[${index}]`);
    if (!versionResult.ok) return refuse(versionResult.reason, versionResult.field);
    const version = versionResult.value;
    if (version.profileId !== profile.profileId) {
      return refuse(REASONS.FOREIGN_PROFILE_VERSION, `versions[${index}].profileId`);
    }
    if (!sameKeys(version.parameters, profile.parameters)) {
      return refuse(REASONS.PARAMETER_SET_MISMATCH, `versions[${index}].parameters`);
    }
    if (versions.has(version.versionId)) {
      return refuse(REASONS.DUPLICATE_VERSION, `versions[${index}].versionId`);
    }
    versions.set(version.versionId, version);
  }
  if (!versions.has(profile.versionId)) {
    return refuse(REASONS.PLAYER_VERSION_MISSING, 'versions');
  }

  const fleetInspected = validateSubRecord(fields.get('fleet'), FLEET_KEYS, REASONS, 'fleet');
  if (!fleetInspected.ok) return refuse(fleetInspected.reason, fleetInspected.field);
  const fleetFields = fleetInspected.fields;
  const fleetRequired = requireFields(fleetFields, FLEET_KEYS, 'fleet');
  if (!fleetRequired.ok) return refuse(fleetRequired.reason, fleetRequired.field);
  const taxis = fleetFields.get('taxis');
  const civilians = fleetFields.get('civilians');
  if (!isNonNegativeSafeInteger(taxis)) return refuse(REASONS.INVALID_NUMBER, 'fleet.taxis');
  if (!isNonNegativeSafeInteger(civilians)) return refuse(REASONS.INVALID_NUMBER, 'fleet.civilians');
  if (taxis === 0) return refuse(REASONS.NO_TAXIS, 'fleet.taxis');
  if (taxis + civilians > CITY_OBJECTIVE_LIMITS.vehicles) {
    return refuse(REASONS.FLEET_LIMIT, 'fleet.vehicles');
  }
  const rawVehicles = fleetFields.get('vehicles');
  if (!Array.isArray(rawVehicles)) return refuse(REASONS.INVALID_FIELD, 'fleet.vehicles');
  if (rawVehicles.length === 0) return refuse(REASONS.FLEET_EMPTY, 'fleet.vehicles');
  const vehicles = [];
  const seenVehicles = new Set();
  let taxiCount = 0;
  let civilianCount = 0;
  for (let index = 0; index < rawVehicles.length; index += 1) {
    const vehicleResult = readVehicle(rawVehicles[index], `fleet.vehicles[${index}]`);
    if (!vehicleResult.ok) return refuse(vehicleResult.reason, vehicleResult.field);
    const vehicle = vehicleResult.value;
    if (seenVehicles.has(vehicle.vehicleId)) {
      return refuse(REASONS.DUPLICATE_VEHICLE, `fleet.vehicles[${index}].vehicleId`);
    }
    seenVehicles.add(vehicle.vehicleId);
    if (!versions.has(vehicle.appliedProfileVersion)) {
      return refuse(
        REASONS.APPLIED_VERSION_MISSING,
        `fleet.vehicles[${index}].appliedProfileVersion`,
      );
    }
    if (vehicle.driverKind === 'TAXI') taxiCount += 1;
    else civilianCount += 1;
    vehicles.push(vehicle);
  }
  if (vehicles.length !== taxis + civilians) {
    return refuse(REASONS.FLEET_COUNTS_MISMATCH, 'fleet.vehicles');
  }
  if (taxiCount !== taxis) return refuse(REASONS.FLEET_COUNTS_MISMATCH, 'fleet.taxis');
  if (civilianCount !== civilians) return refuse(REASONS.FLEET_COUNTS_MISMATCH, 'fleet.civilians');

  const observationInspected = validateSubRecord(
    fields.get('observation'),
    OBSERVATION_KEYS,
    REASONS,
    'observation',
  );
  if (!observationInspected.ok) return refuse(observationInspected.reason, observationInspected.field);
  const observationFields = observationInspected.fields;
  const observationRequired = requireFields(observationFields, OBSERVATION_KEYS, 'observation');
  if (!observationRequired.ok) return refuse(observationRequired.reason, observationRequired.field);
  const windowTicks = observationFields.get('windowTicks');
  if (!isNonNegativeSafeInteger(windowTicks) || windowTicks <= 0) {
    return refuse(REASONS.INVALID_WINDOW, 'observation.windowTicks');
  }
  if (windowTicks > CITY_OBJECTIVE_LIMITS.windowTicks) {
    return refuse(REASONS.WINDOW_LIMIT, 'observation.windowTicks');
  }
  const visibleIds = [];
  const seenVisible = new Set();
  const rawVisible = observationFields.get('visibleVehicleIds');
  if (!Array.isArray(rawVisible)) {
    return refuse(REASONS.INVALID_FIELD, 'observation.visibleVehicleIds');
  }
  for (let index = 0; index < rawVisible.length; index += 1) {
    const id = rawVisible[index];
    if (!isBoundedId(id, CITY_OBJECTIVE_LIMITS.idCodeUnits)) {
      return refuse(REASONS.INVALID_ID, `observation.visibleVehicleIds[${index}]`);
    }
    if (seenVisible.has(id)) {
      return refuse(REASONS.DUPLICATE_VISIBLE_VEHICLE, `observation.visibleVehicleIds[${index}]`);
    }
    if (!seenVehicles.has(id)) {
      return refuse(REASONS.VISIBLE_VEHICLE_UNKNOWN, `observation.visibleVehicleIds[${index}]`);
    }
    seenVisible.add(id);
    visibleIds.push(id);
  }
  visibleIds.sort(compareIds);
  const visibleSet = new Set(visibleIds);

  const activationResult = readActivation(fields.get('activation'), 'activation');
  if (!activationResult.ok) return refuse(activationResult.reason, activationResult.field);
  const activation = activationResult.value;
  if (activation.profileId !== profile.profileId) {
    return refuse(REASONS.ACTIVATION_PROFILE_MISMATCH, 'activation.profileId');
  }
  if (activation.versionId !== profile.versionId) {
    return refuse(REASONS.ACTIVATION_VERSION_MISMATCH, 'activation.versionId');
  }
  const contextMismatch = contextMatches(context, activation);
  if (contextMismatch === 'session') {
    return refuse(REASONS.INCOMPATIBLE_SESSION, 'activation.sessionId');
  }
  if (contextMismatch === 'epoch') {
    return refuse(REASONS.INCOMPATIBLE_EPOCH, 'activation.worldEpoch');
  }
  if (activation.vehiclesUpdated !== vehicles.length) {
    return refuse(REASONS.ACTIVATION_INCOMPLETE, 'activation.vehiclesUpdated');
  }
  const activationEndTick = activation.appliedTick + windowTicks;
  if (!Number.isSafeInteger(activationEndTick)) {
    return refuse(REASONS.INVALID_WINDOW, 'activation.appliedTick');
  }

  const rawRides = fields.get('rides');
  if (!Array.isArray(rawRides)) return refuse(REASONS.INVALID_FIELD, 'rides');
  if (rawRides.length > CITY_OBJECTIVE_LIMITS.rides) {
    return refuse(REASONS.RIDE_LIMIT, 'rides');
  }
  const taxiIds = new Set(
    vehicles.filter((vehicle) => vehicle.driverKind === 'TAXI').map((vehicle) => vehicle.vehicleId),
  );
  const perVehicle = new Map();
  const seenRides = new Set();
  const reasonCounts = new Map();
  const rides = [];
  for (let index = 0; index < rawRides.length; index += 1) {
    const rideResult = readRide(rawRides[index], `rides[${index}]`);
    if (!rideResult.ok) return refuse(rideResult.reason, rideResult.field);
    const ride = rideResult.value;
    if (seenRides.has(ride.rideId)) {
      return refuse(REASONS.DUPLICATE_RIDE, `rides[${index}].rideId`);
    }
    seenRides.add(ride.rideId);
    if (!taxiIds.has(ride.taxiId)) {
      return refuse(REASONS.RIDE_TAXI_UNKNOWN, `rides[${index}].taxiId`);
    }
    if (ride.sessionId !== null && ride.sessionId !== context.sessionId) {
      return refuse(REASONS.INCOMPATIBLE_SESSION, `rides[${index}].sessionId`);
    }
    if (ride.worldEpoch !== null && ride.worldEpoch !== context.worldEpoch) {
      return refuse(REASONS.INCOMPATIBLE_EPOCH, `rides[${index}].worldEpoch`);
    }
    if (ride.learningEpoch !== null && ride.learningEpoch !== context.learningEpoch) {
      return refuse(REASONS.INCOMPATIBLE_EPOCH, `rides[${index}].learningEpoch`);
    }
    if (ride.tick !== null) {
      if (ride.tick < activation.appliedTick || ride.tick > activationEndTick) {
        return refuse(REASONS.EVIDENCE_OUTSIDE_WINDOW, `rides[${index}].tick`);
      }
    }
    rides.push(ride);
    const row = perVehicle.get(ride.taxiId) ?? {
      rides: 0,
      completedRides: 0,
      failedRides: 0,
      cancelledRides: 0,
      attributableFailures: 0,
      exposureSeconds: 0,
      deliveredSeconds: 0,
      failureReasons: new Set(),
    };
    row.rides += 1;
    row.exposureSeconds += ride.totalCostSeconds;
    if (ride.state === 'COMPLETED') {
      row.completedRides += 1;
      row.deliveredSeconds += ride.totalCostSeconds;
    } else if (ride.state === 'FAILED') {
      row.failedRides += 1;
      if (ride.reason !== null && ATTRIBUTABLE_REASON_SET.has(ride.reason)) {
        row.attributableFailures += 1;
      }
    } else {
      row.cancelledRides += 1;
    }
    if (ride.reason !== null) {
      row.failureReasons.add(ride.reason);
      reasonCounts.set(ride.reason, (reasonCounts.get(ride.reason) ?? 0) + 1);
    }
    perVehicle.set(ride.taxiId, row);
  }

  const visibleSplit = emptySplit();
  const invisibleSplit = emptySplit();
  const parameterAggregate = new Map();
  for (const key of Object.keys(profile.parameters).sort(compareIds)) {
    parameterAggregate.set(key, {
      expected: profile.parameters[key],
      matchedVehicles: 0,
      totalDeviation: 0,
      maxDeviation: 0,
    });
  }
  const resolved = [];
  let matchedVehicles = 0;
  let matchedCells = 0;
  let invisibleServedTaxis = 0;
  const adoption = new Map();
  const byKind = {
    TAXI: { evaluated: 0, matchedVehicles: 0 },
    CIVILIAN: { evaluated: 0, matchedVehicles: 0 },
  };
  for (const vehicle of vehicles) {
    const version = versions.get(vehicle.appliedProfileVersion);
    const fidelity = fidelityOf(profile.parameters, version.parameters);
    const row = perVehicle.get(vehicle.vehicleId);
    const outcome = {
      rides: row?.rides ?? 0,
      completedRides: row?.completedRides ?? 0,
      failedRides: row?.failedRides ?? 0,
      cancelledRides: row?.cancelledRides ?? 0,
      attributableFailures: row?.attributableFailures ?? 0,
      exposureSeconds: row?.exposureSeconds ?? 0,
      deliveredSeconds: row?.deliveredSeconds ?? 0,
      missedSeconds: (row?.exposureSeconds ?? 0) - (row?.deliveredSeconds ?? 0),
      failureReasons: [...(row?.failureReasons ?? [])].sort(compareIds),
    };
    const visible = visibleSet.has(vehicle.vehicleId);
    if (fidelity.matched) matchedVehicles += 1;
    matchedCells += fidelity.matchedKeys;
    byKind[vehicle.driverKind].evaluated += 1;
    if (fidelity.matched) byKind[vehicle.driverKind].matchedVehicles += 1;
    adoption.set(
      vehicle.appliedProfileVersion,
      (adoption.get(vehicle.appliedProfileVersion) ?? 0) + 1,
    );
    for (const key of Object.keys(profile.parameters)) {
      const aggregate = parameterAggregate.get(key);
      const actual = version.parameters[key];
      const deviation = Math.abs(actual - aggregate.expected);
      if (deviation <= CITY_OBJECTIVE_LIMITS.valueEpsilon) aggregate.matchedVehicles += 1;
      aggregate.totalDeviation += deviation;
      aggregate.maxDeviation = Math.max(aggregate.maxDeviation, deviation);
    }
    const split = visible ? visibleSplit : invisibleSplit;
    split.vehicles += 1;
    split.rides += outcome.rides;
    split.completedRides += outcome.completedRides;
    split.failedRides += outcome.failedRides;
    split.cancelledRides += outcome.cancelledRides;
    split.attributableFailures += outcome.attributableFailures;
    split.exposureSeconds += outcome.exposureSeconds;
    split.deliveredSeconds += outcome.deliveredSeconds;
    if (!visible && vehicle.driverKind === 'TAXI' && outcome.rides > 0) invisibleServedTaxis += 1;
    resolved.push({
      ...vehicle,
      visible,
      fidelity,
      outcome,
    });
  }

  const totalSeconds = visibleSplit.exposureSeconds + invisibleSplit.exposureSeconds;
  const totalRides = visibleSplit.rides + invisibleSplit.rides;
  const deliveredSeconds = visibleSplit.deliveredSeconds + invisibleSplit.deliveredSeconds;
  const totalCells = vehicles.length * Object.keys(profile.parameters).length;
  const verdict = matchedCells === totalCells ? 'EXACT' : matchedCells === 0 ? 'NONE' : 'PARTIAL';
  const otherVersions = [...adoption.entries()]
    .filter(([versionId]) => versionId !== profile.versionId)
    .sort((left, right) => compareIds(left[0], right[0]))
    .map(([versionId, count]) => ({ versionId, vehicles: count }));
  const fidelity = {
    verdict,
    parameters: [...parameterAggregate.entries()].map(([key, aggregate]) => ({
      key,
      expected: aggregate.expected,
      matchedVehicles: aggregate.matchedVehicles,
      meanAbsoluteDeviation: aggregate.totalDeviation / vehicles.length,
      maxAbsoluteDeviation: aggregate.maxDeviation,
    })),
    evaluatedVehicles: vehicles.length,
    matchedVehicles,
    matchedCells,
    totalCells,
    matchedFraction: totalCells === 0 ? null : matchedCells / totalCells,
    versionAdoption: {
      activeVersionVehicles: adoption.get(profile.versionId) ?? 0,
      otherVersions,
    },
    byDriverKind: {
      TAXI: { ...byKind.TAXI },
      CIVILIAN: { ...byKind.CIVILIAN },
    },
    profileWrites: 0,
    learningJobs: 0,
  };

  const visibleExposure = freezeSplit(visibleSplit);
  const invisibleExposure = freezeSplit(invisibleSplit);
  const attributableFailures = visibleSplit.attributableFailures + invisibleSplit.attributableFailures;
  const completedRides = visibleSplit.completedRides + invisibleSplit.completedRides;
  const consequenceVerdict = attributableFailures > 0
    ? 'HARMFUL'
    : completedRides === 0
      ? 'NO_SERVICE'
      : 'CLEAN';
  const exposure = {
    totalSeconds,
    visibleSeconds: visibleSplit.exposureSeconds,
    invisibleSeconds: invisibleSplit.exposureSeconds,
    visibleFraction: totalSeconds === 0 ? null : visibleSplit.exposureSeconds / totalSeconds,
    invisibleFraction: totalSeconds === 0 ? null : invisibleSplit.exposureSeconds / totalSeconds,
    totalRides,
    visibleRides: visibleSplit.rides,
    invisibleRides: invisibleSplit.rides,
    invisibleRideFraction: totalRides === 0 ? null : invisibleSplit.rides / totalRides,
    deliveredSeconds,
    missedSeconds: totalSeconds - deliveredSeconds,
    servedVehicles: resolved.filter((vehicle) => vehicle.outcome.rides > 0).length,
    unservedVehicles: resolved.filter((vehicle) => vehicle.outcome.rides === 0).length,
    visibleVehicles: visibleSplit.vehicles,
    invisibleVehicles: invisibleSplit.vehicles,
    invisibleServedTaxis,
  };

  const consequences = {
    verdict: consequenceVerdict,
    completedRides,
    failedRides: visibleSplit.failedRides + invisibleSplit.failedRides,
    cancelledRides: visibleSplit.cancelledRides + invisibleSplit.cancelledRides,
    attributableFailures,
    harmRate: attributableFailures + completedRides === 0
      ? null
      : attributableFailures / (attributableFailures + completedRides),
    exposureSeconds: totalSeconds,
    deliveredSeconds,
    missedSeconds: totalSeconds - deliveredSeconds,
    failureReasons: [...reasonCounts.entries()]
      .sort((left, right) => compareIds(left[0], right[0]))
      .map(([reason, count]) => ({ reason, count })),
    visible: visibleExposure,
    invisible: invisibleExposure,
  };

  const observationLinks = [
    makeObservationLink(MISSION_OBSERVATION_EVENT_TYPES.PROFILE_ACTIVATE, {
      profileId: activation.profileId,
      versionId: activation.versionId,
      appliedTick: activation.appliedTick,
      vehiclesUpdated: activation.vehiclesUpdated,
      sessionId: activation.sessionId,
      worldEpoch: activation.worldEpoch,
      learningEpoch: activation.learningEpoch,
    }),
  ];
  const sortedRides = [...rides].sort((left, right) => compareIds(left.rideId, right.rideId));
  for (const ride of sortedRides) {
    if (ride.state === 'COMPLETED') {
      observationLinks.push(makeObservationLink(MISSION_OBSERVATION_EVENT_TYPES.DROPOFF, {
        rideId: ride.rideId,
        taxiId: ride.taxiId,
        totalCostSeconds: ride.totalCostSeconds,
      }));
    } else if (ride.reason !== null && ATTRIBUTABLE_REASON_SET.has(ride.reason)) {
      observationLinks.push(makeObservationLink(MISSION_OBSERVATION_EVENT_TYPES.INCIDENT, {
        rideId: ride.rideId,
        taxiId: ride.taxiId,
        reason: ride.reason,
      }));
    }
  }

  const gate = totalRides > 0 ? 'PROGRESS' : 'NO_PROGRESS';
  const gateReason = gate === 'PROGRESS' ? null : 'NO_RIDES';

  return deepFreeze({
    schema: CITY_OBJECTIVE_SCHEMA,
    schemaVersion: CITY_OBJECTIVE_SCHEMA_VERSION,
    version: MISSION_EVALUATORS_VERSION,
    ...readOnlyFields(),
    fleetWrites: 0,
    ok: true,
    state: CITY_OBJECTIVE_STATES.EVALUATED,
    missionId: CITY_OBJECTIVE_MISSION_ID,
    profileId: profile.profileId,
    profileVersionId: profile.versionId,
    context,
    activation: {
      profileId: activation.profileId,
      versionId: activation.versionId,
      appliedTick: activation.appliedTick,
      vehiclesUpdated: activation.vehiclesUpdated,
      sessionId: activation.sessionId,
      worldEpoch: activation.worldEpoch,
      learningEpoch: activation.learningEpoch,
    },
    observation: {
      windowTicks,
      visibleVehicles: visibleSplit.vehicles,
      invisibleVehicles: invisibleSplit.vehicles,
      visibleVehicleIds: visibleIds,
    },
    coverage: {
      evaluatedVehicles: resolved.length,
      taxis: taxiCount,
      civilians: civilianCount,
      complete: true,
      omittedVehicles: 0,
    },
    fidelity,
    exposure,
    consequences,
    vehicles: resolved,
    observationLinks,
    gate,
    gateReason,
  });
}

/** Pure campaign gate helper: full fleet evaluation with at least one terminal ride. */
export function cityObjectiveGate(result) {
  if (result === null || typeof result !== 'object') {
    return deepFreeze({
      gate: 'NO_PROGRESS',
      reason: 'INVALID_RESULT',
      completed: false,
      satisfied: false,
      outcome: 'NO_PROGRESS',
    });
  }
  const hasRealActivation = result.activation !== null
    && typeof result.activation === 'object'
    && result.activation.profileId === result.profileId
    && result.activation.versionId === result.profileVersionId
    && isNonNegativeSafeInteger(result.activation.appliedTick);
  const completed = result.ok === true
    && result.schema === CITY_OBJECTIVE_SCHEMA
    && hasRealActivation
    && result.coverage !== null
    && typeof result.coverage === 'object'
    && result.coverage.complete === true
    && result.coverage.omittedVehicles === 0
    && result.exposure !== null
    && typeof result.exposure === 'object'
    && isNonNegativeSafeInteger(result.exposure.totalRides)
    && result.exposure.totalRides > 0;
  return deepFreeze({
    gate: completed ? 'PROGRESS' : 'NO_PROGRESS',
    reason: completed ? null : 'NO_RIDES',
    completed,
    missionId: CITY_OBJECTIVE_MISSION_ID,
    objectiveId: 'distinct-versions',
    outcome: completed ? 'PROGRESS' : 'NO_PROGRESS',
    satisfied: completed,
    fidelityVerdict: result.fidelity?.verdict ?? null,
    consequenceVerdict: result.consequences?.verdict ?? null,
  });
}

/** Historical alias kept for later campaign consumers. */
export const evaluateCityMission = evaluateCityObjective;
export const cityMissionGate = cityObjectiveGate;
