/**
 * Changing a habit mission evaluator — schema `habit-objective-v1` (PBI 331,
 * Docs/MISSIONS.md §4.5).
 *
 * Contract: `evaluateHabitObjective(input)` reads the real published profile
 * history (`history`, base-to-head exactly as the profile store returns it) and
 * the demonstrated parameter key, and evaluates the sequence of accepted
 * demonstrations that produced those immutable versions. It never creates
 * versions, queues learning jobs or writes XP.
 *
 * `HABIT_POLICY`: three consecutive demonstrations in one direction establish
 * the new trend (`stepsToReplace = 3`); two consecutive contradictory
 * demonstrations reverse it (`stepsToReverse = 2`). A single contradictory
 * demonstration is absorbed: it is reported, it moved the real profile value
 * through the learning pipeline, but it never changes the reported tendency.
 * A reversed trend starts with the two counted contradictions and reaches the
 * replacement threshold with one more consistent demonstration.
 *
 * Every step is a real published version: `order`/`depth` are the real chain
 * depth, `parentVersionId` continues the chain, `checksum` is the verified
 * content checksum, `sourceSegmentIds` preserves accumulated segments, segment
 * and intervention IDs come from the delta, and previous/new/change values plus
 * `absorbed`/`reversal` flags and `totalChange` are retained. The comparison
 * reports base/head values, checksums, signed change, version and
 * demonstration counts. The state is `REPLACED`, `BUILDING`,
 * `NO_DEMONSTRATIONS` or `REJECTED`. Input inconsistencies are refused with a
 * closed code (`PROFILE_MISMATCH`, `MISSING_INTERMEDIATE_VERSION`,
 * `DEMONSTRATION_WITHOUT_EVIDENCE`, `INVALID_INPUT`, `HISTORY_LIMIT`,
 * `NO_BASE_VERSION`, `DUPLICATE_VERSION`, `ENGINE_VERSION_MISMATCH`,
 * `VERSION_WITHOUT_KEY`, `CHECKSUM_MISMATCH`, `VALUE_MISMATCH`); a refused
 * result has `trend: null`, zero steps and structural read-only counters.
 *
 * Invariants: pure CPU ES module; no DOM, renderer, wall clock, timers,
 * network, `Math.random`, profile store, learning job, XP or fleet write.
 * Inputs are never mutated; results are deeply frozen. Limits: 128 versions per
 * profile, identity/token 256 UTF-16 code units, value tolerance `1e-9`.
 *
 * Exports: `HABIT_OBJECTIVE_SCHEMA`, `HABIT_MISSION_ID`, `HABIT_OBJECTIVE`,
 * `HABIT_POLICY`, `HABIT_LIMITS`, `HABIT_DIRECTIONS`, `HABIT_OBJECTIVE_STATES`,
 * `HABIT_OBJECTIVE_REFUSAL_REASONS`, `HABIT_OBJECTIVE_MISSION_REASONS`,
 * `HABIT_OBJECTIVE_OUTCOMES`, `habitDirections`, `habitStatuses`,
 * `habitRejectionCodes`, `habitMissionReasons`, `habitMissionOutcomes`,
 * `evaluateHabitObjective`, `habitObjectiveGate`, `evaluateHabitMission`,
 * `habitMissionGate`.
 */
import { getParameter, validateParameterValue } from '../parameters.js';
import { verifyProfileVersionChecksum } from '../profiles.js';
import {
  COMMON_EVALUATOR_REASONS,
  MISSION_EVALUATORS_VERSION,
  cleanZero,
  compareIds,
  deepFreeze,
  inspectPlainRecord,
  isBoundedId,
  isFiniteNumber,
  isNonNegativeSafeInteger,
  readOnlyFields,
  validateSubRecord,
} from './common.js';

export const HABIT_OBJECTIVE_SCHEMA = 'habit-objective-v1';
export const HABIT_OBJECTIVE_SCHEMA_VERSION = 1;
export const HABIT_SCHEMA_VERSION = HABIT_OBJECTIVE_SCHEMA;
export const HABIT_MISSION_ID = 'campaign-7-changing-a-habit';

export const HABIT_OBJECTIVE = Object.freeze({
  objectiveId: 'distinct-versions',
  kind: 'DISTINCT_PROFILE_VERSIONS',
  target: 2,
});

export const HABIT_LIMITS = Object.freeze({
  version: HABIT_OBJECTIVE_SCHEMA,
  versions: 128,
  maxVersions: 128,
  idCodeUnits: 256,
  tokenCodeUnits: 256,
  valueEpsilon: 1e-9,
});

export const HABIT_POLICY = Object.freeze({
  stepsToReplace: 3,
  stepsToReverse: 2,
});

export const HABIT_DIRECTIONS = Object.freeze(['INCREASE', 'DECREASE', 'NONE']);
export const habitDirections = HABIT_DIRECTIONS;

export const HABIT_STATUSES = Object.freeze([
  'REPLACED', 'BUILDING', 'NO_DEMONSTRATIONS', 'REJECTED',
]);
export const habitStatuses = HABIT_STATUSES;
export const HABIT_OBJECTIVE_STATES = Object.freeze({
  REPLACED: 'REPLACED',
  BUILDING: 'BUILDING',
  NO_DEMONSTRATIONS: 'NO_DEMONSTRATIONS',
  REJECTED: 'REJECTED',
});

export const habitRejectionCodes = Object.freeze([
  'INVALID_INPUT',
  'HISTORY_LIMIT',
  'PROFILE_MISMATCH',
  'NO_BASE_VERSION',
  'DUPLICATE_VERSION',
  'MISSING_INTERMEDIATE_VERSION',
  'ENGINE_VERSION_MISMATCH',
  'VERSION_WITHOUT_KEY',
  'DEMONSTRATION_WITHOUT_EVIDENCE',
  'CHECKSUM_MISMATCH',
  'VALUE_MISMATCH',
]);
export const HABIT_OBJECTIVE_REFUSAL_REASONS = Object.freeze(
  Object.fromEntries(habitRejectionCodes.map((code) => [code, code])),
);
export const HABIT_REFUSAL_REASONS = HABIT_OBJECTIVE_REFUSAL_REASONS;

export const habitMissionReasons = Object.freeze(['NO_DEMONSTRATIONS', 'TENDENCY_NOT_REPLACED']);
export const HABIT_OBJECTIVE_MISSION_REASONS = habitMissionReasons;
export const habitMissionOutcomes = Object.freeze(['PROGRESS', 'NO_PROGRESS']);
export const HABIT_OBJECTIVE_OUTCOMES = habitMissionOutcomes;

const INPUT_KEYS = Object.freeze(['profileId', 'key', 'history']);
const VERSION_KEYS = Object.freeze([
  'schemaVersion', 'catalogVersion', 'units', 'profileId', 'versionId',
  'parentVersionId', 'engineVersion', 'parameters', 'evidenceByParameter',
  'provenance', 'sourceSegmentIds', 'sourceInterventionIds', 'depth',
  'createdAt', 'createdTick', 'sourceCategory', 'delta', 'checksum',
]);
const PROVENANCE_KEYS = Object.freeze([
  'origin', 'reason', 'operation', 'validatorContract', 'validatorVersion',
  'segmentId', 'interventionId', 'parentVersionId', 'sourceSegmentIds',
  'sourceInterventionIds', 'delta',
]);
const DELTA_KEYS = Object.freeze([
  'baseVersionId', 'profileId', 'schemaVersion', 'catalogVersion', 'engineVersion',
  'units', 'validator', 'segmentId', 'interventionId', 'reason', 'origin',
  'operation', 'sourceCategory', 'changes', 'validationVersion', 'keyCount',
]);
const CHANGE_KEYS = Object.freeze([
  'key', 'unit', 'oldValue', 'previousValue', 'fromValue', 'newValue', 'value',
  'origin', 'reason', 'evidence', 'segmentId', 'interventionId',
]);

/** Internal reason map: every common validation failure maps to INVALID_INPUT. */
const INTERNAL_REASONS = Object.freeze(
  Object.fromEntries(Object.keys(COMMON_EVALUATOR_REASONS).map((name) => [name, 'INVALID_INPUT'])),
);

class HabitRejection extends Error {
  constructor(code, detail, field = null) {
    super(detail);
    this.name = 'HabitRejection';
    this.code = code;
    this.detail = detail;
    this.field = field;
  }
}

function reject(code, detail, field = null) {
  throw new HabitRejection(code, detail, field);
}

function round(value, digits = 6) {
  if (!Number.isFinite(value)) return value;
  const factor = 10 ** digits;
  const rounded = Math.round(value * factor) / factor;
  return Object.is(rounded, -0) ? 0 : rounded;
}

function sameValue(left, right) {
  return isFiniteNumber(left) && isFiniteNumber(right)
    && Math.abs(left - right) <= HABIT_LIMITS.valueEpsilon;
}

function directionOf(change) {
  if (change > HABIT_LIMITS.valueEpsilon) return 'INCREASE';
  if (change < -HABIT_LIMITS.valueEpsilon) return 'DECREASE';
  return 'NONE';
}

function inspectRecord(value, allowedKeys, label) {
  const inspected = validateSubRecord(value, allowedKeys, INTERNAL_REASONS, label);
  if (!inspected.ok) {
    reject(inspected.reason, `${label} is not a valid contract object`, inspected.field);
  }
  return inspected.fields;
}

function requireFields(fields, names, label) {
  for (const name of names) {
    if (!fields.has(name)) {
      reject('INVALID_INPUT', `${label} is missing ${name}`, `${label}.${name}`);
    }
  }
}

function readIds(value, label) {
  if (!Array.isArray(value)) reject('INVALID_INPUT', `${label} must be an array`, label);
  if (value.length > HABIT_LIMITS.versions) {
    reject('INVALID_INPUT', `${label} exceeds its bound`, label);
  }
  const ids = [];
  const seen = new Set();
  for (let index = 0; index < value.length; index += 1) {
    if (!(index in value)) reject('INVALID_INPUT', `${label} has a hole`, `${label}[${index}]`);
    const id = value[index];
    if (!isBoundedId(id, HABIT_LIMITS.idCodeUnits)) {
      reject('INVALID_INPUT', `${label} contains an invalid identity`, `${label}[${index}]`);
    }
    if (seen.has(id)) {
      reject('INVALID_INPUT', `${label} repeats ${id}`, `${label}[${index}]`);
    }
    seen.add(id);
    ids.push(id);
  }
  return ids;
}

function readParameters(value, label) {
  const inspected = inspectPlainRecord(value, INTERNAL_REASONS);
  if (!inspected.ok) {
    reject(inspected.reason, `${label} must be a plain parameter map`, label);
  }
  if (inspected.names.length === 0) {
    reject('INVALID_INPUT', `${label} has no parameter values`, label);
  }
  if (inspected.names.length > 96) {
    reject('INVALID_INPUT', `${label} exceeds the parameter limit`, label);
  }
  const parameters = {};
  for (const key of inspected.names) {
    const definition = getParameter(key);
    if (definition === null || definition.stage !== 'M') {
      reject('INVALID_INPUT', `${label} has unknown parameter ${key}`, `${label}.${key}`);
    }
    const valueRaw = inspected.fields.get(key);
    if (!isFiniteNumber(valueRaw)) {
      reject('INVALID_INPUT', `${label}.${key} is not finite`, `${label}.${key}`);
    }
    const checked = validateParameterValue(key, valueRaw);
    if (!checked.ok) {
      reject('INVALID_INPUT', `${label}.${key} is invalid`, `${label}.${key}`);
    }
    parameters[key] = cleanZero(checked.value);
  }
  return parameters;
}

function readDeltaChanges(value, label) {
  if (!Array.isArray(value)) reject('INVALID_INPUT', `${label} must have changes`, label);
  if (value.length === 0) reject('INVALID_INPUT', `${label} is empty`, label);
  const changes = [];
  const seenKeys = new Set();
  for (let index = 0; index < value.length; index += 1) {
    const path = `${label}[${index}]`;
    const fields = inspectRecord(value[index], CHANGE_KEYS, path);
    requireFields(fields, ['key', 'unit', 'newValue'], path);
    const key = fields.get('key');
    if (!isBoundedId(key, HABIT_LIMITS.idCodeUnits)) {
      reject('INVALID_INPUT', `${path}.key is invalid`, `${path}.key`);
    }
    if (seenKeys.has(key)) reject('INVALID_INPUT', `${path} duplicates ${key}`, `${path}.key`);
    seenKeys.add(key);
    const definition = getParameter(key);
    if (definition === null || definition.stage !== 'M') {
      reject('INVALID_INPUT', `${path}.key is unknown`, `${path}.key`);
    }
    if (fields.get('unit') !== definition.unit) {
      reject('INVALID_INPUT', `${path}.unit does not match the catalog`, `${path}.unit`);
    }
    const previousRaw = fields.has('oldValue')
      ? fields.get('oldValue')
      : fields.has('previousValue')
        ? fields.get('previousValue')
        : fields.has('fromValue')
          ? fields.get('fromValue')
          : undefined;
    const newRaw = fields.has('newValue') ? fields.get('newValue') : fields.get('value');
    if (!isFiniteNumber(previousRaw) || !isFiniteNumber(newRaw)) {
      reject('INVALID_INPUT', `${path} has invalid values`, `${path}.newValue`);
    }
    const checkedPrev = validateParameterValue(key, previousRaw);
    const checkedNew = validateParameterValue(key, newRaw);
    if (!checkedPrev.ok || !checkedNew.ok) {
      reject('INVALID_INPUT', `${path} values are outside the catalog`, `${path}.newValue`);
    }
    let evidence = null;
    if (fields.has('evidence') && fields.get('evidence') !== undefined && fields.get('evidence') !== null) {
      const ev = inspectPlainRecord(fields.get('evidence'), INTERNAL_REASONS);
      if (!ev.ok) reject('INVALID_INPUT', `${path}.evidence is invalid`, `${path}.evidence`);
      evidence = fields.get('evidence');
    }
    let segmentId = null;
    if (fields.has('segmentId') && fields.get('segmentId') !== null) {
      segmentId = fields.get('segmentId');
      if (!isBoundedId(segmentId, HABIT_LIMITS.idCodeUnits)) {
        reject('INVALID_INPUT', `${path}.segmentId is invalid`, `${path}.segmentId`);
      }
    }
    let interventionId = null;
    if (fields.has('interventionId') && fields.get('interventionId') !== null) {
      interventionId = fields.get('interventionId');
      if (!isBoundedId(interventionId, HABIT_LIMITS.idCodeUnits)) {
        reject('INVALID_INPUT', `${path}.interventionId is invalid`, `${path}.interventionId`);
      }
    }
    changes.push({
      key,
      unit: definition.unit,
      previousValue: cleanZero(checkedPrev.value),
      newValue: cleanZero(checkedNew.value),
      evidence,
      segmentId,
      interventionId,
    });
  }
  return changes;
}

function readDelta(value, label) {
  if (value === null || value === undefined) return null;
  const fields = inspectRecord(value, DELTA_KEYS, label);
  requireFields(fields, ['baseVersionId', 'changes'], label);
  const baseVersionId = fields.get('baseVersionId');
  if (!isBoundedId(baseVersionId, HABIT_LIMITS.idCodeUnits)) {
    reject('INVALID_INPUT', `${label}.baseVersionId is invalid`, `${label}.baseVersionId`);
  }
  let segmentId = null;
  if (fields.has('segmentId') && fields.get('segmentId') !== null) {
    segmentId = fields.get('segmentId');
    if (!isBoundedId(segmentId, HABIT_LIMITS.idCodeUnits)) {
      reject('INVALID_INPUT', `${label}.segmentId is invalid`, `${label}.segmentId`);
    }
  }
  let interventionId = null;
  if (fields.has('interventionId') && fields.get('interventionId') !== null) {
    interventionId = fields.get('interventionId');
    if (!isBoundedId(interventionId, HABIT_LIMITS.idCodeUnits)) {
      reject('INVALID_INPUT', `${label}.interventionId is invalid`, `${label}.interventionId`);
    }
  }
  const changes = readDeltaChanges(fields.get('changes'), `${label}.changes`);
  return { baseVersionId, segmentId, interventionId, changes };
}

function readVersion(raw, label) {
  const fields = inspectRecord(raw, VERSION_KEYS, label);
  requireFields(
    fields,
    ['schemaVersion', 'units', 'profileId', 'versionId', 'parentVersionId', 'engineVersion',
      'parameters', 'provenance', 'sourceSegmentIds', 'depth', 'checksum'],
    label,
  );
  if (fields.get('schemaVersion') !== 1) {
    reject('INVALID_INPUT', `${label}.schemaVersion is unsupported`, `${label}.schemaVersion`);
  }
  if (fields.get('units') !== 'SI') {
    reject('INVALID_INPUT', `${label}.units must be SI`, `${label}.units`);
  }
  const profileId = fields.get('profileId');
  if (!isBoundedId(profileId, HABIT_LIMITS.idCodeUnits)) {
    reject('INVALID_INPUT', `${label}.profileId is invalid`, `${label}.profileId`);
  }
  const versionId = fields.get('versionId');
  if (!isBoundedId(versionId, HABIT_LIMITS.idCodeUnits)) {
    reject('INVALID_INPUT', `${label}.versionId is invalid`, `${label}.versionId`);
  }
  const parentRaw = fields.get('parentVersionId');
  let parentVersionId = null;
  if (parentRaw !== null) {
    if (!isBoundedId(parentRaw, HABIT_LIMITS.idCodeUnits)) {
      reject('INVALID_INPUT', `${label}.parentVersionId is invalid`, `${label}.parentVersionId`);
    }
    parentVersionId = parentRaw;
  }
  const engineVersion = fields.get('engineVersion');
  if (!isBoundedId(engineVersion, HABIT_LIMITS.tokenCodeUnits)) {
    reject('INVALID_INPUT', `${label}.engineVersion is invalid`, `${label}.engineVersion`);
  }
  const parameters = readParameters(fields.get('parameters'), `${label}.parameters`);
  const provenanceFields = inspectRecord(fields.get('provenance'), PROVENANCE_KEYS, `${label}.provenance`);
  requireFields(provenanceFields, ['origin'], `${label}.provenance`);
  const origin = provenanceFields.get('origin');
  if (!isBoundedId(origin, HABIT_LIMITS.tokenCodeUnits)) {
    reject('INVALID_INPUT', `${label}.provenance.origin is invalid`, `${label}.provenance.origin`);
  }
  let provenanceDelta = null;
  if (provenanceFields.has('delta')) {
    provenanceDelta = readDelta(provenanceFields.get('delta'), `${label}.provenance.delta`);
  }
  let topLevelDelta = null;
  if (fields.has('delta')) {
    topLevelDelta = readDelta(fields.get('delta'), `${label}.delta`);
  }
  const delta = topLevelDelta ?? provenanceDelta;
  const sourceSegmentIds = readIds(fields.get('sourceSegmentIds'), `${label}.sourceSegmentIds`);
  let sourceInterventionIds = [];
  if (fields.has('sourceInterventionIds')) {
    sourceInterventionIds = readIds(
      fields.get('sourceInterventionIds'),
      `${label}.sourceInterventionIds`,
    );
  }
  const depth = fields.get('depth');
  if (!isNonNegativeSafeInteger(depth)) {
    reject('INVALID_INPUT', `${label}.depth is invalid`, `${label}.depth`);
  }
  let createdAt = null;
  if (fields.has('createdAt')) {
    createdAt = fields.get('createdAt');
    if (createdAt !== null
      && !(typeof createdAt === 'string' && isBoundedId(createdAt, HABIT_LIMITS.tokenCodeUnits))
      && !(typeof createdAt === 'number' && Number.isFinite(createdAt))) {
      reject('INVALID_INPUT', `${label}.createdAt is invalid`, `${label}.createdAt`);
    }
  }
  const checksum = fields.get('checksum');
  if (typeof checksum !== 'string' || !/^[0-9a-f]{16}$/.test(checksum)) {
    reject('CHECKSUM_MISMATCH', `${label}.checksum is not a profile content checksum`, `${label}.checksum`);
  }
  let sourceCategory = null;
  if (fields.has('sourceCategory') && fields.get('sourceCategory') !== null) {
    sourceCategory = fields.get('sourceCategory');
    if (typeof sourceCategory !== 'string' || !isBoundedId(sourceCategory, HABIT_LIMITS.tokenCodeUnits)) {
      reject('INVALID_INPUT', `${label}.sourceCategory is invalid`, `${label}.sourceCategory`);
    }
  }
  return {
    raw,
    profileId,
    versionId,
    parentVersionId,
    engineVersion,
    parameters,
    provenanceOrigin: origin,
    sourceCategory,
    sourceSegmentIds,
    sourceInterventionIds,
    depth,
    createdAt,
    checksum,
    delta,
  };
}

function versionFact(version, key) {
  return {
    versionId: version.versionId,
    parentVersionId: version.parentVersionId,
    checksum: version.checksum,
    depth: version.depth,
    createdAt: version.createdAt,
    value: version.parameters[key],
  };
}

function rejectedResult(code, detail, field, context = {}) {
  return deepFreeze({
    schema: HABIT_OBJECTIVE_SCHEMA,
    schemaVersion: HABIT_OBJECTIVE_SCHEMA_VERSION,
    version: MISSION_EVALUATORS_VERSION,
    ...readOnlyFields(),
    fleetWrites: 0,
    ok: false,
    state: HABIT_OBJECTIVE_STATES.REJECTED,
    status: HABIT_OBJECTIVE_STATES.REJECTED,
    missionId: HABIT_MISSION_ID,
    profileId: context.profileId ?? null,
    key: context.key ?? null,
    unit: null,
    reason: code,
    detail,
    field: field ?? null,
    trend: null,
    base: null,
    head: null,
    comparison: null,
    steps: [],
    observationLinks: [],
    gate: 'NO_PROGRESS',
    gateReason: code,
  });
}

function checkSourceAccumulation(parent, version, delta) {
  if (version.sourceSegmentIds.length < parent.sourceSegmentIds.length
    || parent.sourceSegmentIds.some((id, index) => version.sourceSegmentIds[index] !== id)) {
    reject(
      'VALUE_MISMATCH',
      `Version ${version.versionId} does not preserve accumulated source segments`,
      'history',
    );
  }
  if (version.sourceInterventionIds.length < parent.sourceInterventionIds.length
    || parent.sourceInterventionIds.some((id, index) => version.sourceInterventionIds[index] !== id)) {
    reject(
      'VALUE_MISMATCH',
      `Version ${version.versionId} does not preserve accumulated source interventions`,
      'history',
    );
  }
  if (delta.segmentId !== null && !version.sourceSegmentIds.includes(delta.segmentId)) {
    reject(
      'VALUE_MISMATCH',
      `Version ${version.versionId} does not carry its delta segment`,
      'history',
    );
  }
  if (delta.interventionId !== null && !version.sourceInterventionIds.includes(delta.interventionId)) {
    reject(
      'VALUE_MISMATCH',
      `Version ${version.versionId} does not carry its delta intervention`,
      'history',
    );
  }
}

function verifyChecksum(version) {
  let result;
  try {
    result = verifyProfileVersionChecksum(version.raw);
  } catch {
    reject('CHECKSUM_MISMATCH', `The checksum of ${version.versionId} is invalid`, 'history');
  }
  if (!result || result.ok !== true) {
    reject(
      'CHECKSUM_MISMATCH',
      `The checksum of ${version.versionId} does not match its content`,
      'history',
    );
  }
}

/**
 * Evaluate the changing-a-habit objective over the real published profile
 * history. Pure and deterministic; never mutates input or writes profiles.
 */
export function evaluateHabitObjective(input) {
  let profileId = null;
  let key = null;
  try {
    const fields = inspectRecord(input, INPUT_KEYS, 'habit objective');
    requireFields(fields, INPUT_KEYS, 'habit objective');
    const rawProfileId = fields.get('profileId');
    if (!isBoundedId(rawProfileId, HABIT_LIMITS.idCodeUnits)) {
      reject('INVALID_INPUT', 'profileId is invalid', 'profileId');
    }
    profileId = rawProfileId;
    const rawKey = fields.get('key');
    if (!isBoundedId(rawKey, HABIT_LIMITS.idCodeUnits)) {
      reject('INVALID_INPUT', 'key is invalid', 'key');
    }
    key = rawKey;
    const definition = getParameter(key);
    if (definition === null || definition.stage !== 'M') {
      reject('INVALID_INPUT', `Unknown habit parameter key: ${key}`, 'key');
    }
    const rawHistory = fields.get('history');
    if (!Array.isArray(rawHistory)) {
      reject('INVALID_INPUT', 'history must be an array', 'history');
    }
    if (rawHistory.length === 0) {
      reject('NO_BASE_VERSION', 'The habit history has no base version to inspect', 'history');
    }
    if (rawHistory.length > HABIT_LIMITS.versions) {
      reject(
        'HISTORY_LIMIT',
        `The habit history holds ${rawHistory.length} versions and exceeds the profile capacity`,
        'history',
      );
    }
    const versions = [];
    const seen = new Set();
    for (let index = 0; index < rawHistory.length; index += 1) {
      if (!(index in rawHistory)) {
        reject('INVALID_INPUT', 'history has a hole', `history[${index}]`);
      }
      const version = readVersion(rawHistory[index], `history[${index}]`);
      if (seen.has(version.versionId)) {
        reject('DUPLICATE_VERSION', `The habit history repeats ${version.versionId}`, 'history');
      }
      seen.add(version.versionId);
      versions.push(version);
    }
    for (const version of versions) {
      if (version.profileId !== profileId) {
        reject(
          'PROFILE_MISMATCH',
          `Version ${version.versionId} belongs to ${version.profileId}, not ${profileId}`,
          'history',
        );
      }
    }
    const base = versions[0];
    if (base.parentVersionId !== null || base.depth !== 0
      || (base.provenanceOrigin !== 'BASE' && base.sourceCategory !== 'BASE')) {
      reject('NO_BASE_VERSION', `Version ${base.versionId} is not a base version`, 'history');
    }
    if (!Object.prototype.hasOwnProperty.call(base.parameters, key)) {
      reject('VERSION_WITHOUT_KEY', `Base version ${base.versionId} has no ${key} value`, 'history');
    }
    for (let index = 0; index < versions.length; index += 1) {
      const version = versions[index];
      if (version.engineVersion !== base.engineVersion) {
        reject(
          'ENGINE_VERSION_MISMATCH',
          `Version ${version.versionId} targets ${version.engineVersion}, not ${base.engineVersion}`,
          'history',
        );
      }
      if (version.depth !== index) {
        reject(
          'MISSING_INTERMEDIATE_VERSION',
          `Version ${version.versionId} sits at depth ${version.depth} instead of ${index}`,
          'history',
        );
      }
      if (!Object.prototype.hasOwnProperty.call(version.parameters, key)) {
        reject(
          'VERSION_WITHOUT_KEY',
          `Version ${version.versionId} has no ${key} value`,
          'history',
        );
      }
      if (index === 0) continue;
      const parent = versions[index - 1];
      if (version.parentVersionId !== parent.versionId || version.provenanceOrigin === 'BASE') {
        reject(
          'MISSING_INTERMEDIATE_VERSION',
          `Version ${version.versionId} does not continue ${parent.versionId}`,
          'history',
        );
      }
      const delta = version.delta;
      if (delta === null
        || delta.baseVersionId !== parent.versionId
        || delta.changes.length === 0
        || (delta.segmentId === null && delta.interventionId === null)
        || (version.sourceSegmentIds.length === 0 && version.sourceInterventionIds.length === 0)) {
        reject(
          'DEMONSTRATION_WITHOUT_EVIDENCE',
          `Version ${version.versionId} carries no demonstrated segment for ${key}`,
          'history',
        );
      }
      checkSourceAccumulation(parent, version, delta);
      const keyChange = delta.changes.find((change) => change.key === key);
      if (keyChange === undefined) {
        reject(
          'DEMONSTRATION_WITHOUT_EVIDENCE',
          `Version ${version.versionId} does not demonstrate ${key}`,
          'history',
        );
      }
      if (keyChange.evidence === null) {
        reject(
          'DEMONSTRATION_WITHOUT_EVIDENCE',
          `Version ${version.versionId} demonstrates ${key} without evidence`,
          'history',
        );
      }
    }
    for (const version of versions) verifyChecksum(version);

    const baseValue = base.parameters[key];
    const steps = [];
    let direction = 'NONE';
    let consecutive = 0;
    let contradictions = 0;
    let consecutiveContradictions = 0;
    let absorbedContradictions = 0;
    let reversals = 0;
    let longestRun = 0;
    for (let index = 1; index < versions.length; index += 1) {
      const parent = versions[index - 1];
      const version = versions[index];
      const delta = version.delta;
      const keyChange = delta.changes.find((change) => change.key === key);
      const parentValue = parent.parameters[key];
      const value = version.parameters[key];
      if (!sameValue(keyChange.previousValue, parentValue) || !sameValue(keyChange.newValue, value)) {
        reject(
          'VALUE_MISMATCH',
          `Version ${version.versionId} does not match its recorded ${key} delta`,
          'history',
        );
      }
      const stepDirection = directionOf(value - parentValue);
      if (stepDirection === 'NONE') {
        reject(
          'DEMONSTRATION_WITHOUT_EVIDENCE',
          `Version ${version.versionId} demonstrates no ${key} change`,
          'history',
        );
      }
      let absorbed = false;
      let reversal = false;
      if (direction === 'NONE') {
        direction = stepDirection;
        consecutive = 1;
      } else if (stepDirection === direction) {
        consecutive += 1;
        consecutiveContradictions = 0;
      } else {
        contradictions += 1;
        consecutiveContradictions += 1;
        if (consecutiveContradictions >= HABIT_POLICY.stepsToReverse) {
          direction = stepDirection;
          consecutive = consecutiveContradictions;
          consecutiveContradictions = 0;
          reversals += 1;
          reversal = true;
        } else {
          absorbedContradictions += 1;
          absorbed = true;
        }
      }
      longestRun = Math.max(longestRun, consecutive);
      const segmentId = delta.segmentId ?? keyChange.segmentId ?? null;
      const interventionId = delta.interventionId ?? keyChange.interventionId ?? null;
      steps.push({
        order: version.depth,
        versionId: version.versionId,
        parentVersionId: parent.versionId,
        checksum: version.checksum,
        checksumVerified: true,
        depth: version.depth,
        createdAt: version.createdAt,
        segmentId,
        interventionId,
        sourceSegmentIds: [...version.sourceSegmentIds].sort(compareIds),
        key,
        unit: definition.unit,
        previousValue: cleanZero(parentValue),
        newValue: cleanZero(value),
        change: round(value - parentValue),
        direction: stepDirection,
        trendDirection: direction,
        consecutiveSteps: consecutive,
        absorbed,
        reversal,
        totalChange: round(value - baseValue),
      });
    }

    const head = versions[versions.length - 1];
    const headValue = head.parameters[key];
    const replaced = steps.length > 0 && consecutive >= HABIT_POLICY.stepsToReplace;
    const trend = {
      direction,
      consecutiveSteps: consecutive,
      longestRun,
      progress: Math.min(1, consecutive / HABIT_POLICY.stepsToReplace),
      stepsToReplace: HABIT_POLICY.stepsToReplace,
      stepsToReverse: HABIT_POLICY.stepsToReverse,
      replaced,
      contradictions,
      absorbedContradictions,
      reversals,
    };
    const status = steps.length === 0
      ? HABIT_OBJECTIVE_STATES.NO_DEMONSTRATIONS
      : replaced
        ? HABIT_OBJECTIVE_STATES.REPLACED
        : HABIT_OBJECTIVE_STATES.BUILDING;
    const signedChange = round(headValue - baseValue);
    const comparison = {
      baseVersionId: base.versionId,
      baseValue: cleanZero(baseValue),
      baseChecksum: base.checksum,
      headVersionId: head.versionId,
      headValue: cleanZero(headValue),
      headChecksum: head.checksum,
      change: signedChange,
      signedChange,
      direction: directionOf(headValue - baseValue),
      versions: versions.length,
      versionsCompared: versions.length,
      demonstrations: steps.length,
      demonstrationCount: steps.length,
      replaced,
    };
    const gateProgress = status === HABIT_OBJECTIVE_STATES.REPLACED
      && versions.length >= HABIT_OBJECTIVE.target;
    const gateReason = gateProgress
      ? null
      : status === HABIT_OBJECTIVE_STATES.NO_DEMONSTRATIONS
        ? 'NO_DEMONSTRATIONS'
        : 'TENDENCY_NOT_REPLACED';
    return deepFreeze({
      schema: HABIT_OBJECTIVE_SCHEMA,
      schemaVersion: HABIT_OBJECTIVE_SCHEMA_VERSION,
      version: MISSION_EVALUATORS_VERSION,
      ...readOnlyFields(),
      fleetWrites: 0,
      ok: true,
      state: status,
      status,
      missionId: HABIT_MISSION_ID,
      profileId,
      key,
      unit: definition.unit,
      reason: status === HABIT_OBJECTIVE_STATES.NO_DEMONSTRATIONS ? 'NO_DEMONSTRATIONS' : null,
      detail: status === HABIT_OBJECTIVE_STATES.NO_DEMONSTRATIONS
        ? 'The profile history holds no accepted demonstration to inspect'
        : null,
      trend,
      base: versionFact(base, key),
      head: versionFact(head, key),
      comparison,
      steps,
      observationLinks: [],
      gate: gateProgress ? 'PROGRESS' : 'NO_PROGRESS',
      gateReason,
    });
  } catch (error) {
    if (error instanceof HabitRejection) {
      return rejectedResult(error.code, error.detail, error.field, { profileId, key });
    }
    return rejectedResult(
      'INVALID_INPUT',
      error instanceof Error ? error.message : 'The habit input is not a contract object',
      null,
      { profileId, key },
    );
  }
}

/** Pure campaign gate helper: only a REPLACED trend with >= 2 compared versions progresses. */
export function habitObjectiveGate(result) {
  if (result === null || typeof result !== 'object') {
    return deepFreeze({
      gate: 'NO_PROGRESS',
      reason: 'INVALID_RESULT',
      completed: false,
      missionId: HABIT_MISSION_ID,
      objectiveId: HABIT_OBJECTIVE.objectiveId,
      outcome: 'NO_PROGRESS',
      satisfied: false,
      replaced: false,
      comparedVersions: 0,
      demonstrations: 0,
      direction: 'NONE',
    });
  }
  const comparedVersions = result.comparison !== null
    && typeof result.comparison === 'object'
    && isNonNegativeSafeInteger(result.comparison.versions)
    ? result.comparison.versions
    : 0;
  const replaced = result.ok === true
    && result.schema === HABIT_OBJECTIVE_SCHEMA
    && result.state === HABIT_OBJECTIVE_STATES.REPLACED;
  const satisfied = replaced && comparedVersions >= HABIT_OBJECTIVE.target;
  let reason = null;
  if (!satisfied) {
    if (result.ok === true && result.state === HABIT_OBJECTIVE_STATES.NO_DEMONSTRATIONS) {
      reason = 'NO_DEMONSTRATIONS';
    } else if (result.ok === true && result.state === HABIT_OBJECTIVE_STATES.BUILDING) {
      reason = 'TENDENCY_NOT_REPLACED';
    } else {
      reason = result.reason ?? (result.state ?? 'REJECTED');
    }
  }
  return deepFreeze({
    gate: satisfied ? 'PROGRESS' : 'NO_PROGRESS',
    reason,
    completed: satisfied,
    missionId: HABIT_MISSION_ID,
    objectiveId: HABIT_OBJECTIVE.objectiveId,
    outcome: satisfied ? 'PROGRESS' : 'NO_PROGRESS',
    satisfied,
    replaced,
    comparedVersions,
    demonstrations: result.comparison !== null
      && typeof result.comparison === 'object'
      && isNonNegativeSafeInteger(result.comparison.demonstrations)
      ? result.comparison.demonstrations
      : 0,
    direction: result.trend !== null
      && typeof result.trend === 'object'
      && typeof result.trend.direction === 'string'
      ? result.trend.direction
      : 'NONE',
  });
}

/** Historical aliases kept for later campaign consumers. */
export const evaluateHabitMission = evaluateHabitObjective;
export const habitMissionGate = habitObjectiveGate;
